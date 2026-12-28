import { createHash, randomBytes } from 'node:crypto';
import { normalizeScope, scopedIds } from './catalog.js';

// 只保存签名，不在进程里另存一份记忆正文，也不强引用宿主的完整事件日志。
const MAX_SESSIONS = 96, MAX_IDS = 64, MAX_NODES = 128;
const hash = text => createHash('sha256').update(text).digest('hex');
const validId = id => Number.isSafeInteger(id) && id > 0;
const empty = (invalidated = 0) => ({
  excludeIds: new Set(), invalidated, tag: () => '', reference: () => '', record() {}, current: () => true
});

// 仅业务字段决定版本。刷新上次召回时间、升星等不会使同一原文反复进入上下文。
function versions(db, scopes, ids, now) {
  const result = new Map();
  if (!ids.size) return result;
  const wanted = JSON.stringify([...ids]);
  for (const scope of scopes) {
    const filter = scopedIds(scope, now);
    // 先按主键取这几个候选，再逐条复核范围，避免每个工具步扫描全部有效记忆。
    const rows = db.prepare(`SELECT id, owner_id, channel_id, channel, kind, visibility, content,
        evidence, about, created_at, source_session FROM memory m
      WHERE id IN (SELECT value FROM json_each(?)) AND EXISTS (${filter.sql} AND i.id=m.id)`)
      .all(wanted, ...filter.args);
    for (const row of rows) result.set(row.id, { version: hash(JSON.stringify(row)), text: row.content });
  }
  return result;
}

// 必须来自宿主提交的飞鱼快照，且分区中的原文仍出现在模型可见正文里。
// 单独的来源元数据、用户复述的标号和压缩后的摘要都不足以证明这一点。
function snapshot(message) {
  const source = message?.source;
  if (message?.role !== 'user' || source?.kind !== 'runtime-context' || source.form !== 'snapshot' ||
      !Array.isArray(source.sections) || !Array.isArray(message.content)) return;
  const sections = source.sections.filter(section => section?.name === 'fish-soul');
  const text = sections[0]?.text;
  if (sections.length !== 1 || typeof text !== 'string' || !text.includes('〔忆')) return;
  const escaped = text.replace(/<\/system-reminder\s*>/gi, tag => `<\\${tag.slice(1)}`);
  if (message.content.some(part => part?.type === 'text' && typeof part.text === 'string' &&
      part.text.includes(escaped))) return hash(text);
}

function visibleBlocks(session, entries) {
  const needed = new Set([...entries.values()].map(item => item.block));
  const found = new Set();
  if (!needed.size) return found;
  const nodes = session.surface?.nodes;
  const events = Array.isArray(nodes) && typeof session.eventAt === 'function' &&
    (typeof session.deriveEventMessage === 'function' || typeof session.deriveMessages !== 'function');
  const list = events ? nodes : session.deriveMessages();
  if (!Array.isArray(list)) return found;
  for (let i = list.length - 1; i >= Math.max(0, list.length - MAX_NODES) && needed.size; --i) {
    let message = list[i];
    if (events) {
      const seq = list[i];
      if (seq < (session.inheritedEventCount ?? 0)) continue;
      const event = session.eventAt(seq);
      if (event?.type !== 'user/message' || event.data?.source?.kind !== 'runtime-context') continue;
      message = typeof session.deriveEventMessage === 'function' ? session.deriveEventMessage(event) : event.data;
    }
    const block = snapshot(message);
    if (needed.delete(block)) found.add(block);
  }
  return found;
}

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
  function open({ sessionId, session, scopes, now, mode = 'hybrid' } = {}) {
    const id = String(sessionId ?? '');
    const previous = states.get(id);
    const count = previous?.entries.size ?? 0;
    states.delete(id);
    try {
      if (!id || session?.id !== id || !['hybrid', 'enhanced'].includes(mode) ||
          !Number.isSafeInteger(now) || !Array.isArray(scopes) || !scopes.length || scopes.length > 3 ||
          (!(Array.isArray(session.surface?.nodes) && typeof session.eventAt === 'function') &&
           typeof session.deriveMessages !== 'function')) return empty(count);
      const audience = scopes.map(normalizeScope);
      const first = audience[0];
      if (!first || audience.some(s => !s || s.channelId !== first.channelId) ||
          (!first.inGroup && audience.length !== 1)) return empty(count);
      const key = JSON.stringify([mode, first.channelId, first.inGroup, audience.map(s => s.ownerId).sort()]);
      const epoch = generation(session);
      const entries = new Map();
      if (previous?.key === key && previous.host.deref() === session && previous.epoch === epoch) {
        const found = visibleBlocks(session, previous.entries);
        const candidates = new Map([...previous.entries].filter(([, item]) => found.has(item.block)));
        const rows = versions(db, audience, new Set(candidates.keys()), now);
        for (const [mid, item] of candidates) {
          if (item.version === rows.get(mid)?.version) entries.set(mid, item);
        }
      }
      const state = { key, epoch, channelId: first.channelId, host: new WeakRef(session), entries };
      states.set(id, state);
      if (states.size > MAX_SESSIONS) clear(states.keys().next().value);
      const excludeIds = new Set(entries.keys());
      const labels = new Map();
      const referenced = new Map();
      const live = () => states.get(id) === state && session.id === id && generation(session) === epoch;
      function tag(mid) {
        if (!validId(mid)) return '';
        if (!labels.has(mid)) labels.set(mid, entries.get(mid)?.label ?? '〔忆' + randomBytes(4).toString('hex') + '〕');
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
        try {
          if (!live() || !labels.size) return;
          const offered = selected.filter(item => labels.has(item.id) && ['direct', 'recent'].includes(item.layer));
          const rows = versions(db, audience, new Set(offered.map(item => item.id)), now);
          const lines = new Set(block.split('\n'));
          const signature = hash(block);
          for (const { id: mid, text, line } of offered) {
            const label = labels.get(mid), row = rows.get(mid);
            if (!row || row.text !== text || !text || !lines.has(line) || !line.includes(label) ||
                !line.includes(text.replace(/[\r\n]+/g, ' '))) continue;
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
      return { excludeIds, invalidated: count - excludeIds.size, tag, reference, record, current };
    } catch { clear(id); return empty(count); }
  }
  return { open, clear, clearChannel };
}
