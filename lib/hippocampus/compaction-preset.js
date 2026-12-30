import { createRequire } from 'node:module';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { candidateRoots } from '../hostdeps.mjs';
import { presetDocumentText } from '../preset-doc.js';
import { isGroupChannelId } from '../gateway-util.js';
import { layerSettings } from './context-layers.js';
import { dialogueText } from './dialogue.js';
import { tokenSettings } from './token-budget.js';

// 和宿主共用同一套 Cordis、YAML 方言与压缩协议。独立 Node 测试不需要安装这些包。
export async function hostImport(name) {
  const roots = [];
  if (process.resourcesPath) roots.push(join(process.resourcesPath,'app.asar','dsh','package.json'));
  for (const root of candidateRoots()) roots.push(join(root,'..','package.json'));
  roots.push(import.meta.url);
  for (const from of roots) {
    try { return await import(pathToFileURL(createRequire(from).resolve(name)).href); } catch {}
  }
  throw new Error('宿主依赖不可用');
}
async function readEntries(text) {
  const { entryListSchema } = await hostImport('@deepseek-ai/cordis-plugin-include');
  const { load } = await hostImport('js-yaml');
  if (!entryListSchema) throw new Error('预设格式不可用');
  return load(text,{schema:entryListSchema});
}

export function fishPlugins(rows) {
  let matches = 0;
  function visit(entries, isolated=false) {
    if (!Array.isArray(entries)) throw new Error('预设格式错误');
    return entries.map(row=>{
      if (!row || typeof row.name !== 'string') throw new Error('预设条目错误');
      if (row.disabled) return row;
      const own = isolated || row.isolate?.compaction === true;
      if (row.name === '@deepseek-ai/dsh-compaction-basic') {
        if (!own) throw new Error('压缩服务未隔离');
        matches++;
        return {...row, name:'dsh-fish-soul-plus/compaction'};
      }
      if (row.group === true) return {...row,config:visit(row.config,own)};
      return row;
    });
  }
  const result = visit(rows);
  if (matches !== 1) throw new Error('需要唯一的独立基础压缩服务');
  return result;
}

// 只新增内存中的预设声明，原预设、profile 和其他插件的压缩服务不变。
export function createFishPresets({ ctx, getConfig, gateway, log, parse = readEntries, receipt }) {
  const pending = new Map(), proofs = new Map();
  let state = 'unavailable', runs = 0;
  async function prepare(registry,base) {
    const id = 'fish-soul-plus-' + base;
    let dispose;
    try {
      const entries = await parse(presetDocumentText(await registry.readDocument(base)));
      const plugins = fishPlugins(entries);
      dispose = await registry.register({id, name:'飞鱼 Plus · '+base, plugins});
      const candidate = await registry.resolve(id);
      if (candidate?.broken || candidate?.id !== id) throw new Error('预设未激活');
      ctx.effect(()=>dispose,'dsh-fish-soul-plus: isolated compaction');
      state='ready';
      return id;
    } catch {
      try { await dispose?.(); } catch {}
      state='fallback';
      log('warn','[fish-soul-plus] 专用压缩预设不可用，沿用宿主设置');
      return base;
    }
  }
  function select(registry,base) {
    if (!base || base.startsWith('fish-soul-plus-') || !registry?.serviceFor || !registry.register || !registry.readDocument) return base;
    if (!pending.has(base)) pending.set(base,prepare(registry,base));
    return pending.get(base);
  }
  function bind(registry,agent,channelId) {
    if (!agent?.session || !registry?.serviceFor || !channelId) return;
    try {
      const service = registry.serviceFor(agent,'compaction');
      if (!service?.bindFishSession) { state='fallback'; return; }
      const id = String(agent.id);
      service.bindFishSession(agent,()=>{
        const row = gateway.db ? gateway.db.prepare('SELECT status,channel_id FROM chat_session WHERE session_id=?').get(id)
          : gateway.chatForSession(id);
        if (row?.status !== 'active' || row.channel_id !== channelId ||
            (gateway.bound.get(id) && gateway.bound.get(id).channel_id !== channelId)) return null;
        const config = getConfig().hippocampus;
        return {
          sessionId:id, channelId, master:!isGroupChannelId(channelId) && gateway.isMasterPrivateChat(channelId),
          settings:{ ...layerSettings(config?.mode === 'original' ? undefined : config?.layers),
            summaryTokens: tokenSettings(config?.mode === 'original' ? undefined : config?.tokens).summary },
          delivered: key => {
            const proof = proofs.get(JSON.stringify([id,channelId,key]));
            if (proof && Date.now() - proof.at < 72*3600_000) return proof.text;
            if (config?.mode !== 'original' && config?.restart !== false) return receipt?.(id,channelId,key);
          },
          note:()=>{runs++;}
        };
      });
      state='active';
    } catch { state='fallback'; }
  }
  function delivered(sessionId,channelId,messageId,text) {
    const spoken = dialogueText(text);
    if (!sessionId || !messageId || !spoken) return;
    const key = JSON.stringify([String(sessionId),channelId,messageId]);
    proofs.set(key,{channelId, at:Date.now(), text:spoken.slice(0,600).toWellFormed()});
    if (proofs.size>512) proofs.delete(proofs.keys().next().value);
  }
  function clear(channelId) {
    if (channelId === undefined) return proofs.clear();
    for (const [key,proof] of proofs) if (proof.channelId === channelId) proofs.delete(key);
  }
  return { select,bind,delivered,clear,status:()=>({state,runs}) };
}
