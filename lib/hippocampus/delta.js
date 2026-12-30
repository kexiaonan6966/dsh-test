import { createHash, randomBytes } from 'node:crypto';
import { normalizeScope, scopedIds } from './catalog.js';

// 只保存签名，不在进程里另存一份记忆正文，也不强引用宿主的完整事件日志。
const MAX_SESSIONS = 96, MAX_IDS = 64, MAX_NODES = 128;
const hash = text => createHash('sha256').update(text).digest('hex');
const validId = id => Number.isSafeInteger(id) && id > 0;
const empty = (invalidated = 0) => ({
  excludeIds: new Set(), invalidated, restored:0, reuse:()=>false, tag: () => '', reference: () => '', record() {}, current: () => true
});

// 仅业务字段决定版本。刷新上次召回时间、升星等不会使同一原文反复进入上下文。
const fields = ['id','owner_id','channel_id','channel','kind','visibility','content','evidence','about','created_at',
  'source_session','source_message_id','wiki_topic','verified_at','event_state','event_due_at'];
// 跨过计划时间后要重新展示「结果待确认」，不能继续引用未到期的旧行。
const versionOf = (row, now) => hash(JSON.stringify([...fields.map(field=>row[field]),
  row.event_due_at != null && row.event_due_at <= now && ['planned','ongoing'].includes(row.event_state)]));
const flat = text => text.replace(/[\r\n]+/g,' ');

function versions(db, scopes, ids, now) {
  const result = new Map();
  if (!ids.size) return result;
  const wanted = JSON.stringify([...ids]);
  for (const scope of scopes) {
    const filter = scopedIds(scope, now);
    // 先按主键取这几个候选，再逐条复核范围，避免每个工具步扫描全部有效记忆。
    const rows = db.prepare(`SELECT ${fields.join(',')} FROM memory m
      WHERE id IN (SELECT value FROM json_each(?)) AND EXISTS (${filter.sql} AND i.id=m.id)`)
      .all(wanted, ...filter.args);
    for (const row of rows) result.set(row.id, { version: versionOf(row,now), text: row.content });
  }
  return result;
}

// 必须来自宿主提交的飞鱼快照，且分区中的原文仍出现在模型可见正文里。
// 单独的来源元数据、用户复述的标号和压缩后的摘要都不足以证明这一点。
function snapshotText(message, restart = false) {
  const source = message?.source;
  if (message?.role !== 'user' || source?.kind !== 'runtime-context' || source.form !== 'snapshot' ||
      !Array.isArray(source.sections) || !Array.isArray(message.content)) return;
  const sections = source.sections.filter(section => section?.name === 'fish-soul');
  const text = sections[0]?.text;
  if (sections.length !== 1 || typeof text !== 'string' || (restart && text.length > 65536) || !text.includes('〔忆')) return;
  const escaped = text.replace(/<\/system-reminder\s*>/gi, tag => `<\\${tag.slice(1)}`);
  if (message.content.some(part => part?.type === 'text' && typeof part.text === 'string' &&
      part.text.includes(escaped))) return text;
}

function* snapshots(session, restartNodes) {
  const restart = !!restartNodes;
  const nodes = session.surface?.nodes;
  const events = Array.isArray(nodes) && typeof session.eventAt === 'function' &&
    (typeof session.deriveEventMessage === 'function' || typeof session.deriveMessages !== 'function');
  // 进程内已有整段签名，旧版派生接口也可核验。重启后需要同时核实原始事件、投影和继承边界。
  if (restart && (!events || typeof session.deriveEventMessage !== 'function')) return;
  const list = events ? nodes : session.deriveMessages();
  if (!Array.isArray(list)) return;
  const inherited = session.inheritedEventCount ?? 0;
  if (!Number.isSafeInteger(inherited) || inherited < 0) return;
  for (let i = list.length - 1; i >= Math.max(0, list.length - MAX_NODES); --i) {
    let message = list[i], original;
    if (events) {
      const seq = list[i];
      if (!Number.isSafeInteger(seq) || seq < inherited) continue;
      if (restart && !restartNodes.has(seq)) continue;
      const event = session.eventAt(seq);
      if (event?.type !== 'user/message' || event.data?.source?.kind !== 'runtime-context') continue;
      if (restart && (event.surfaceOp !== 'append' || (event.seq != null && event.seq !== seq) ||
          event.sourceEventSeqs?.length)) continue;
      original = event.data;
      message = typeof session.deriveEventMessage === 'function' ? session.deriveEventMessage(event) : event.data;
    }
    const text = snapshotText(message,restart);
    if (text && (!restart || message === original || text === snapshotText(original,true))) {
      yield {text, seq:events ? list[i] : undefined};
    }
  }
}

function visibleBlocks(session, entries) {
  const needed = new Set([...entries.values()].map(item => item.block));
  const found = new Set();
  if (!needed.size) return found;
  for (const {text} of snapshots(session)) {
    const block = hash(text);
    if (needed.delete(block)) found.add(block);
    if (!needed.size) break;
  }
  return found;
}

// 只读取记忆小节内独占一行的原文。旧引用、原话摘录、旁听、用户转述都不是原文证据。
// 这些候选只用到本次组装完成，不写盘，也不进入下一轮的 states。
function restartLines(session, nodes) {
  const lines = [];
  for (const {text,seq} of snapshots(session,nodes)) {
    let section = false, block;
    for (const line of text.split('\n')) {
      if (line.length > 6000) { section = false; continue; }
      if (/^\[(?:相关记忆|关于 .{1,26} 的记忆)\](?:（.*）)?$/u.test(line)) {
        section = true;
        continue;
      }
      if (!section) continue;
      const match = /^(〔忆[a-f0-9]{8}〕)((?:\[近期重要，未必与当前话题有关\] )?- （.+）.+)$/u.exec(line);
      if (match) {
        block ??= hash(text);
        lines.push({label:match[1],body:match[2],block,seq});
        if (lines.length === MAX_IDS) return lines;
      } else if (!/^\[(?:沿用旧快照记忆行|会话交接，|关联回忆，|可能相关，)/u.test(line)) section = false;
    }
  }
  return lines;
}

// 来源标签和记忆正文都可能包含右括号。最后一段的签名只用来缩小查找范围，
// 真正复用前仍会重新读取可见原文，核对完整正文、业务版本、标号和整块签名。
const tailHash = text => hash(text.slice(text.lastIndexOf('）')+1));
const generation = session => session.surface?.contentGeneration ?? session.surface?.replaceGeneration;

export function createMemoryDelta(db) {
  const states = new Map();
  function clear(id) {
    if (id === undefined) states.clear();
    else states.delete(String(id));
  }
  function clearChannel(channelId) {
    for (const [id, state] of states) if (state.channelId === channelId) clear(id);
  }
  function open({ sessionId, session, scopes, now, mode = 'hybrid', restore = false } = {}) {
    const id = String(sessionId ?? '');
    const previous = states.get(id);
    const count = previous?.entries.size ?? 0;
    states.delete(id);
    // 失去有效身份或模式后，即使随后切回也不能误判为首次冷启动。
    function invalid() {
      if (previous) states.set(id,{channelId:previous.channelId,entries:new Map()});
      return empty(count);
    }
    try {
      if (!id || session?.id !== id || !['hybrid', 'enhanced'].includes(mode) ||
          !Number.isSafeInteger(now) || !Array.isArray(scopes) || !scopes.length || scopes.length > 3 ||
          (!(Array.isArray(session.surface?.nodes) && typeof session.eventAt === 'function') &&
           typeof session.deriveMessages !== 'function')) return invalid();
      const audience = scopes.map(normalizeScope);
      const first = audience[0];
      if (!first || audience.some(s => !s || s.channelId !== first.channelId) ||
          (!first.inGroup && audience.length !== 1)) return invalid();
      const key = JSON.stringify([mode, first.channelId, first.inGroup, audience.map(s => s.ownerId).sort()]);
      const epoch = generation(session);
      const entries = new Map();
      const same = previous?.key === key && previous.host.deref() === session && previous.epoch === epoch;
      if (same) {
        const found = visibleBlocks(session, previous.entries);
        const candidates = new Map([...previous.entries].filter(([, item]) => found.has(item.block)));
        const rows = versions(db, audience, new Set(candidates.keys()), now);
        for (const [mid, item] of candidates) {
          if (item.version === rows.get(mid)?.version) entries.set(mid, item);
        }
      }
      const hasEpoch = Number.isSafeInteger(epoch) && epoch >= 0;
      // 冷启动时固定候选节点边界。中途关闭恢复、换会话对象、换代或换受众后不重新开启。
      let resume = null;
      if (restore === true && hasEpoch && Array.isArray(session.surface?.nodes)) {
        if (!previous) resume = {nodes:new Set(session.surface.nodes.slice(-MAX_NODES).filter(Number.isSafeInteger))};
        else if (same && previous.resume) {
          const visible = new Set(session.surface.nodes.slice(-MAX_NODES));
          if (previous.resume.hints) {
            const hints = previous.resume.hints.filter(h=>visible.has(h.seq));
            if (hints.length) resume = {hints};
          } else {
            const nodes = new Set([...previous.resume.nodes].filter(seq=>visible.has(seq)));
            if (nodes.size) resume = {nodes};
          }
        }
      }
      const state = { key, epoch, channelId: first.channelId, host: new WeakRef(session), entries, resume };
      states.set(id, state);
      if (states.size > MAX_SESSIONS) clear(states.keys().next().value);
      const excludeIds = new Set(entries.keys());
      const labels = new Map();
      const referenced = new Map();
      const live = () => states.get(id) === state && session.id === id && generation(session) === epoch;
      // 可重建的短标号同时绑定会话、受众、宿主投影版本、业务版本和当时的完整渲染行。
      const stable = (version,body) => '〔忆' + hash(JSON.stringify([id,key,epoch,version,body])).slice(0,8) + '〕';
      let pending;
      let restored = 0;
      function reuse(mid) {
        if (!validId(mid) || !live()) return false;
        if (excludeIds.has(mid)) return true;
        if (!resume || entries.size >= MAX_IDS) return false;
        try {
          if (!resume.hints) {
            pending = restartLines(session,resume.nodes);
            resume.hints = pending.map(({seq,block,label,body})=>({seq,block,label,tail:tailHash(body)}));
            resume.nodes = null;
          }
          if (!resume.hints.length) return false;
          const row = versions(db, audience, new Set([mid]), now).get(mid);
          if (!row?.text) return false;
          const suffix = '）' + flat(row.text);
          const tail = tailHash(suffix);
          const hints = resume.hints.filter(item=>item.tail === tail);
          if (!hints.length) return false;
          const lines = pending ?? restartLines(session,new Set(hints.map(item=>item.seq)));
          const hit = lines.find(item => item.body.endsWith(suffix) && item.label === stable(row.version,item.body) &&
            hints.some(h=>h.seq === item.seq && h.block === item.block && h.label === item.label));
          if (!hit || !live()) return false;
          resume.hints = resume.hints.filter(h=>h.label !== hit.label || h.block !== hit.block);
          entries.set(mid,{version:row.version,label:hit.label,block:hit.block});
          excludeIds.add(mid);
          ++restored;
          return true;
        } catch { pending = resume = state.resume = null; return false; }
      }
      function tag(mid, body, row) {
        if (!validId(mid)) return '';
        if (!labels.has(mid)) {
          let label = entries.get(mid)?.label;
          if (!label && hasEpoch && typeof body === 'string' && row?.id === mid &&
              fields.every(field=>row[field] !== undefined) && typeof row.content === 'string' &&
              body.endsWith('）'+flat(row.content))) label = stable(versionOf(row,now),body);
          labels.set(mid,label ?? '〔忆' + randomBytes(4).toString('hex') + '〕');
        }
        return labels.get(mid);
      }
      function reference(ids) {
        if (!live()) return '';
        const refs = [];
        for (const mid of new Set(ids)) {
          if (!excludeIds.has(mid) || !entries.has(mid)) continue;
          const item = entries.get(mid);
          referenced.set(mid, item);
          refs.push(item.label);
        }
        // 宿主的新运行时快照会替代旧快照。只重新确认本轮命中的行，不恢复旧指令或整个旧块。
        return refs.length ? '[沿用旧快照记忆行' + refs.join('') + '，更正优先]' : '';
      }
      function record(block, selected) {
        pending = resume = null;
        try {
          if (!live() || !labels.size) return;
          const offered = selected.filter(item => labels.has(item.id) && ['direct', 'recent'].includes(item.layer));
          const rows = versions(db, audience, new Set(offered.map(item => item.id)), now);
          const lines = new Set(block.split('\n'));
          const signature = hash(block);
          for (const { id: mid, text, line } of offered) {
            const label = labels.get(mid), row = rows.get(mid);
            if (!row || row.text !== text || !text || !lines.has(line) || !line.includes(label) ||
                !line.includes(flat(text))) continue;
            entries.set(mid, { label, block: signature, version: row.version });
            if (entries.size > MAX_IDS) entries.delete(entries.keys().next().value);
          }
        } catch { if (states.get(id) === state) clear(id); }
      }
      function current() {
        try {
          if (!live()) return false;
          const found = visibleBlocks(session, referenced);
          const rows = versions(db, audience, new Set([...referenced.keys(), ...entries.keys()]), now);
          for (const [mid, item] of referenced) {
            if (!found.has(item.block) || rows.get(mid)?.version !== item.version) return false;
          }
          for (const [mid, item] of entries) if (rows.get(mid)?.version !== item.version) return false;
          return true;
        } catch { return false; }
      }
      return { excludeIds, invalidated: count - excludeIds.size, get restored() { return restored; },
        reuse, tag, reference, record, current };
    } catch { clear(id); return invalid(); }
  }
  return { open, clear, clearChannel };
}
