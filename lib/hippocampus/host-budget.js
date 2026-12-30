import { service } from '../gateway-util.js';
import { createHash } from 'node:crypto';
import { estimateTokens } from './token-budget.js';

const natural = n => Number.isSafeInteger(n) && n > 0 ? n : 0;
const validSession = arg => arg?.agent?.session ?? arg?.session;
const routeOf = model => typeof model?.provider === 'string' && typeof model.model === 'string'
  ? JSON.stringify([model.provider, model.model]) : null;
function headerOf(session) {
  try { return session?.requestHeader?.(); } catch { return undefined; }
}
function costOfMessages(messages, meter) {
  let total = 0;
  for (const msg of messages ?? []) {
    if (msg?.source?.kind === 'runtime-context') continue;
    const parts = Array.isArray(msg?.content) ? msg.content : [{text:msg?.content}];
    const local = parts.reduce((n,part)=>n + (typeof part?.text === 'string' ? estimateTokens(part.text) : 0),8);
    let priced;
    try { priced = meter?.estimateMessage?.(msg); } catch { /* 无法计量时只估算文字 */ }
    total += Math.max(local,natural(priced));
  }
  return total;
}

// 有些适配器异步查找模型。限制附加等待，且不要求适配器一定支持取消。
async function modelInfo(llm, config, abort) {
  const controller = new AbortController();
  const signal = abort ? AbortSignal.any([abort,controller.signal]) : controller.signal;
  const timeout = setTimeout(()=>controller.abort(),350);
  let done;
  const stopped = new Promise(resolve=>{ done = ()=>resolve(null); });
  signal.addEventListener('abort',done,{once:true});
  try {
    if (signal.aborted) return null;
    return await Promise.race([llm.resolveModelInfo(config.provider,config.model,signal),stopped]);
  } finally {
    clearTimeout(timeout);
    signal.removeEventListener('abort',done);
  }
}

// 文本提供器是同步的。支持 refreshContext 的宿主会先组装工具，再在入模前重读动态段。
// 只在这里等本地模型元数据，不在提供器内发请求，不记录会话或工具的正文。
export function createHostBudget(ctx) {
  const preparations = new WeakMap();
  const fingerprints = new WeakMap();
  function prefixKey(arg) {
    const session = validSession(arg);
    const prep = session && preparations.get(session);
    const route = routeOf(arg?.modelSelection);
    return route && prep?.route === route && prep.fingerprint ? route + prep.fingerprint : null;
  }
  // 比较相邻组装的实际输入。只保留摘要，不记录工具内容、角色卡或账号。
  function prefix(arg) {
    const session = validSession(arg);
    const prep = session && preparations.get(session);
    const key = prefixKey(arg);
    if (!key) return 'unknown';
    if (prep.compared) return prep.compared;
    const prior = fingerprints.get(session);
    fingerprints.set(session,key);
    prep.compared = !prior ? 'first' : prior===key ? 'stable' : 'changed';
    return prep.compared;
  }
  function register(agentCtx) {
    if (typeof agentCtx?.systemPrompt?.refreshContext !== 'function' || typeof agentCtx?.on !== 'function') return false;
    try {
      agentCtx.on('system-prompt/assemble', async (_assembly,arg,next) => {
        const result = await next();
        const session = validSession(arg);
        if (!session || !arg?.toolStep || !result?.contexts?.some(c=>c.name==='fish-soul')) return result;
        try {
          const staticTokens = estimateTokens((result.sections ?? []).map(s=>s.text).join('\n\n'));
          const tools = result.tools ?? [];
          const others = result.contexts.filter(c=>c.name!=='fish-soul').map(c=>c.text).join('\n\n');
          const prep = {staticTokens,tools,otherTokens:estimateTokens(others)};
          preparations.set(session,prep);
          try {
            prep.fingerprint = createHash('sha256').update(JSON.stringify([
              result.sections.map(s=>[s.name,s.text]),tools
            ])).digest('hex');
          } catch { /* 不兼容的工具声明不做缓存判断 */ }
        } catch { preparations.delete(session); }
        return result;
      },{prepend:true});
      agentCtx.on('agent/pre-step', async (payload,next) => {
        const decision = await next();
        const session = validSession(payload);
        const prep = session && preparations.get(session);
        if (!prep || decision?.kind !== 'enter' || payload.signal?.aborted) return decision;
        try {
          const config = payload.modelSelection ?? headerOf(session)?.config;
          prep.route = routeOf(config);
          prep.pending = costOfMessages(decision.messages, service(ctx,'tokenMeter'));
          const llm = service(ctx,'llm');
          if (!prep.route || !llm?.resolveModelInfo) return decision;
          const info = await modelInfo(llm,config,payload.signal);
          prep.model = {window:natural(info?.context?.contextWindow),reply:natural(info?.defaultMaxTokens)};
        } catch { /* 元数据缺失不影响对话 */ }
        return decision;
      },{prepend:true});
      return true;
    } catch { return false; }
  }

  function measure(arg, { total, fixedText, input, staticText }) {
    const session = validSession(arg);
    const header = headerOf(session);
    const config = arg?.modelSelection ?? header?.config;
    const data = session && preparations.get(session);
    const prep = data?.route && data.route === routeOf(config) ? data : null;
    const contextWindow = prep?.model?.window || natural(arg?.modelInfo?.context?.contextWindow)
      || natural(config?.contextWindow) || null;
    const fixed = estimateTokens(fixedText);
    const pending = prep?.pending ?? (estimateTokens(input) + 8);
    const meter = service(ctx,'tokenMeter');
    const sameRoute = !!header && routeOf(header.config) === routeOf(config);
    const reply = natural(config?.maxTokens) || natural(arg?.agent?.options?.maxTokens) ||
      (sameRoute && !header.adapterDefaults?.maxTokens && natural(header.config?.maxTokens)) ||
      prep?.model?.reply || natural(arg?.modelInfo?.defaultMaxTokens);
    const reserved = contextWindow ? reply || Math.min(4096,Math.ceil(contextWindow/8)) : 0;
    // 第一次请求可能尚无 requestHeader，使用本轮工具表替代上一次的表，避免计两次。
    let measured = null, toolsIncluded = false;
    if (session && meter?.measure) {
      try {
        const current = prep && config ? {config:{...(sameRoute ? header.config : {}), provider:config.provider,model:config.model},tools:prep.tools}
          : sameRoute ? header : undefined;
        const value = meter.measure(session,current)?.totalTokens;
        if (Number.isSafeInteger(value) && value >= 0) {
          measured = value;
          toolsIncluded = !!current;
        }
      } catch { /* meter 尚未就绪或宿主 API 不兼容 */ }
    }
    let overhead = pending + (prep?.otherTokens ?? 0) + 32;
    if (!toolsIncluded && prep?.tools?.length) {
      try { overhead += estimateTokens(JSON.stringify(prep.tools)); }
      catch { overhead += total; }
    }
    if (!header || measured === 0 || measured === null) overhead += prep?.staticTokens ?? estimateTokens(staticText);
    if (measured === null && contextWindow && session?.deriveMessages) {
      try {
        const history = session.deriveMessages();
        for (const m of history) {
          const text = Array.isArray(m?.content) ? m.content.map(part=>part?.text ?? '').join('\n') : m?.content;
          overhead += estimateTokens(text) + 8;
        }
      } catch { /* 无可用历史时仍保留本轮和回复空间 */ }
    }
    const remaining = contextWindow === null ? total : contextWindow - (measured ?? 0) - reserved - fixed - overhead;
    const limit = Math.max(0,Math.min(total,remaining));
    return {limit,source:contextWindow && measured !== null?'host':'estimate',contextWindow,measured,reserved,fixed,overhead};
  }
  return {register, measure, prefix, prefixKey};
}
