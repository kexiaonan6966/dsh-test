import { estimateTokens, LAYERS, tokenSettings } from './token-budget.js';
// 计入最终展示的换行、分组标题与引用标记。绝不把字符数当作宿主实测 token。
const ranges = { budget:[3000,500,6000], keepTurns:[8,0,16], briefItems:[4,0,8], coldHours:[24,1,72] };
export function layerSettings(raw, strict = false) {
  const settings = {};
  if (strict && (!raw || typeof raw !== 'object' || Array.isArray(raw) ||
      Object.keys(raw).some(k => !Object.hasOwn(ranges,k)))) throw new Error('请提交完整的分层设置');
  for (const [name,[fallback,min,max]] of Object.entries(ranges)) {
    const n = raw?.[name];
    const valid = Number.isSafeInteger(n) && n >= min && n <= max;
    if (strict && !valid) throw new Error('分层设置需填写范围内的整数');
    settings[name] = valid ? n : fallback;
  }
  return settings;
}
const flat = s => String(s ?? '').replace(/[\s\x00-\x1f]+/gu,' ').trim();
const clip = (s,n) => s.length <= n ? s : s.slice(0,n-1).replace(/[\uD800-\uDBFF]$/u,'') + '…';
const title = name => name ? '[关于 ' + clip(flat(name),26) + ' 的记忆]' : '[相关记忆]';

// 同时计入标题、标点、换行和引用。第一轮各层按配额取，第二轮让出未使用额度。
// 最高相关的完整直接命中先试放，避免长原话挤掉它。0 配额明确关闭，不能借用。
export function assembleLayers({ settings, window, plans, hint = '', group = [], backlog = [], reason,
    tokens: rawTokens, pressure, invalidated = 0 }) {
  const tokens = tokenSettings(rawTokens);
  const budget = settings.budget;
  const limit = Math.min(tokens.total,Math.max(0,pressure?.limit ?? tokens.total));
  const counts = {recentLines:0,brief:0,direct:0,handoff:0,recent:0,connect:0,suggestion:0,group:0};
  const byLayer = Object.fromEntries(LAYERS.map(k=>[k,0]));
  const scale = Math.min(1,limit / Math.max(1,LAYERS.reduce((s,k)=>s+tokens[k],0)));
  const ids = new Set(), contents = new Set(), headings = new Map(), selected = [];
  let chars = 0, used = 0, snap;
  const offered = plans.flatMap(({plan,name},speaker)=>plan.items.map(item=>({
    ...item, speaker:item.groupSummary ? -1 : speaker, name
  })));
  // 群近期不能抢走尚待借额的个人命中，也不能绕过联想依据或把短引用补回原文。
  const plannedIds = new Set(offered.map(item=>item.id));
  const key = item => JSON.stringify([item.speaker,flat(item.text)]);
  const bucket = item => item.layer==='suggestion' ? 'connect' : item.layer;
  const eligible = item => !ids.has(item.id) && !contents.has(key(item)) &&
    (bucket(item)!=='connect' || (item.viaId!=null &&
      selected.some(s=>s.layer==='direct' && s.id===item.viaId && s.speaker===item.speaker)));
  function room(kind, borrow) {
    if (!tokens[kind]) return 0;
    if (kind==='connect') return Math.min(limit-used,tokens.connect-byLayer.connect);
    return borrow ? limit-used : Math.min(limit-used,Math.floor(tokens[kind]*scale)-byLayer[kind]);
  }
  function admit(kind, text, borrow) {
    if (!text) return false;
    const added = Number(chars>0);
    const n = estimateTokens(text)+added;
    if (text.length+added > budget-chars || n > room(kind,borrow)) return false;
    used+=n;
    byLayer[kind]+=n;
    chars+=text.length+added;
    return true;
  }
  function addItem(item, borrow) {
    if (!eligible(item)) return false;
    const header = (item.groupSummary ? '[本群上次聊天]' : title(item.name)) + (headings.size ? '' : hint);
    const first = !headings.has(item.speaker);
    if (!admit(bucket(item),(first ? header+'\n' : '')+item.line,borrow)) return false;
    if (first) headings.set(item.speaker,header);
    selected.push(item);
    counts[item.layer]++;
    ids.add(item.id);
    contents.add(key(item));
    return true;
  }

  function addWindow(borrow) {
    if (!window?.lines?.length || !tokens.window) return;
    // 第一次竞争时可能只分到一个小窗口。借用时从原始快照重排，不再读取会话。
    const prior = snap?.lines.join('\n') ?? '';
    const gap = Number(chars > prior.length);
    const charCap = Math.min(window.spent,budget - chars + prior.length - (prior ? 0 : gap));
    const tokenCap = room('window',borrow) + (prior ? estimateTokens(prior) : -gap);
    if (charCap <= prior.length || tokenCap <= 0) return;
    let best;
    if (window.spent<=charCap && estimateTokens(window.lines.join('\n'))<=tokenCap) best=window;
    else if (window.fit) {
      let lo=prior.length+1, hi=charCap;
      while (lo<=hi) {
        const n=Math.floor((lo+hi)/2);
        const trial=window.fit(n);
        if (estimateTokens(trial.lines.join('\n'))<=tokenCap) {
          if (trial.spent>prior.length) best=trial;
          lo=n+1;
        } else hi=n-1;
      }
    }
    if (!best) return;
    const text=best.lines.join('\n');
    if (!text || text.length<=prior.length) return;
    const extra=prior ? 0 : gap;
    const change=estimateTokens(text)-estimateTokens(prior)+extra;
    if (chars+text.length-prior.length+extra>budget || used+change>limit) return;
    chars+=text.length-prior.length+extra;
    used+=change;
    byLayer.window+=change;
    snap=best;
    counts.recentLines=best.recentLines.length;
    counts.brief=best.brief.length;
  }
  const groups = [
    {label:'[刚才群里在聊（没叫你，只作参考）]', rows:backlog.slice(-11).reverse().map(content=>({content})), max:10, reverse:true},
    {label:'[本群近期]', rows:group, max:3, reverse:false}
  ].map(part=>({...part,picked:[]}));
  const groupTexts = new Set();
  let cutGroup = false;
  function addGroup(borrow) {
    for (const part of groups) {
      for (const row of part.rows) {
        const value=flat(row.content);
        if (!value || ids.has(row.id) || (row.id!=null && plannedIds.has(row.id)) || groupTexts.has(value)) continue;
        if (part.picked.length>=part.max) { cutGroup=true; break; }
        const line='- '+clip(value,150);
        if (!admit('group',(part.picked.length ? '' : part.label+'\n')+line,borrow)) {
          if (borrow) cutGroup=true;
          continue;
        }
        if (line.length<value.length+2) cutGroup=true;
        groupTexts.add(value);
        if (row.id!=null) ids.add(row.id);
        part.picked.push({row,line});
        counts.group++;
      }
    }
  }

  offered.some(item=>item.layer==='direct' && addItem(item,true));
  for (const borrow of [false,true]) {
    for (const layer of ['direct','window','handoff','recent','group']) {
      if (layer==='window') addWindow(borrow);
      else if (layer==='group') addGroup(borrow);
      else for (const item of offered) if (item.layer===layer) addItem(item,borrow);
    }
  }
  // 直接命中借额结束后，才按已展示的依据选联想。所有说话人共用两条和同一份硬上限。
  const maxLinks = plans.some(({plan})=>plan.mode==='hybrid') ? 1 : 2;
  for (const layer of ['connect','suggestion']) {
    for (const item of offered) {
      if (counts.connect+counts.suggestion>=maxLinks || (layer==='suggestion' && counts.suggestion>=1)) break;
      if (item.layer===layer) addItem(item,false);
    }
  }
  const lines = [...(snap?.lines ?? [])];
  for (const [speaker,header] of headings) {
    lines.push(header,...selected.filter(s=>s.speaker===speaker).map(item=>item.line));
  }
  for (const {label,rows,picked,reverse} of groups) {
    if (!picked.length) continue;
    picked.sort((a,b)=>rows.indexOf(a.row)-rows.indexOf(b.row));
    if (reverse) picked.reverse();
    lines.push(label,...picked.map(p=>p.line));
  }
  const truncated = !!(window?.lines?.length && (!snap || snap.truncated)) || !!window?.truncated ||
    cutGroup || offered.some(eligible) || plans.some(({plan})=>plan.truncated);
  const fitted = snap ?? {lines:[],brief:[],recentLines:[],spent:0,truncated:!!window?.lines?.length};
  return { lines, selected, fitted, stats:{reason,budget,spent:chars,truncated,counts,
    tokens:{...pressure,limit,spent:used,byLayer,skipped:selected.filter(item=>item.reused).length,invalidated}} };
}
