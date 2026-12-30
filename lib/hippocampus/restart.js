import { findChatSessionBySessionId, findPersonByQq, findPersonByBili, findPersonByExternal } from '../db.js';
import { parseExtChannelId } from '../ext-platform-bridge.js';
import { isGroupChannelId, platformOf, splitChannelId } from '../gateway-util.js';
import { checkpointLabel } from './compaction-engine.js';
import { fishSource, isDialogueEnvelope } from './dialogue.js';

const cap = 512;

// 只按当前会话已提交的原消息 ID 去重，不拿用户引用的一句话当作历史。
// 合批的多位用户共享一个宿主 ID。投影里确有这一批时，整批均不重放。
export function projectedDialogue(session, sessionId, channelId) {
  const covered = new Set();
  const shadowed = [];
  const marker = checkpointLabel({sessionId, channelId});
  function inspect(msg, event) {
    const kind = msg?.source?.kind;
    if (msg?.role === 'user' && kind === 'compact-checkpoint') {
      const text = msg.content?.[1]?.text;
      const op = event?.surfaceOp, sources = event?.sourceEventSeqs;
      // DSH 的来源为开始事件、摘要事件及实际替换的节点。压缩时间无法证明某条消息已入模。
      // 重复压缩时旧检查点的序号可能大于后续消息，不能按序号区间猜测。
      if (typeof text === 'string' && text.startsWith(marker+'\n') && op?.op === 'replace' &&
          Array.isArray(sources) && sources.length >= 3 && sources[2] === op.startSeq &&
          sources.at(-1) === op.endSeq && Number.isSafeInteger(event.seq)) {
        for (let i=sources.length-1; i>=2 && shadowed.length<cap; --i) {
          const seq = sources[i];
          if (Number.isSafeInteger(seq) && seq >= 0 && seq < event.seq) shadowed.push(seq);
        }
      }
      return;
    }
    if (!msg?.id || !isDialogueEnvelope(msg,msg.role,channelId)) return;
    if (msg.role === 'assistant' && kind === 'model') covered.add('assistant:'+msg.id);
    if (msg.role === 'user') {
      if (kind === 'user' && !isGroupChannelId(channelId)) covered.add('desktop:'+msg.id);
      if (fishSource(kind,channelId) && msg.source.channelId === channelId) covered.add('gateway:'+msg.id);
    }
  }
  try {
    if (session?.id === sessionId) {
      const nodes = session.surface?.nodes;
      if (Array.isArray(nodes) && session.eventAt && session.deriveEventMessage) {
        const inherited = session.inheritedEventCount ?? 0;
        const checked = new Set();
        function visit(seq) {
          if (!Number.isSafeInteger(seq) || seq < inherited || checked.has(seq)) return;
          checked.add(seq);
          const event = session.eventAt(seq);
          if (!['user/message','assistant/message'].includes(event?.type) ||
              (event.seq != null && event.seq !== seq)) return;
          inspect(session.deriveEventMessage(event),event);
        }
        for (const seq of nodes.slice(-cap).reverse()) visit(seq);
        for (const seq of shadowed) visit(seq);
      } else if (!session.inheritedEventCount && !session.header?.parentSessionId) {
        for (const msg of session.deriveMessages?.().slice(-cap) ?? []) inspect(msg);
      }
    }
  } catch { /* 未能核对的消息仍按存档权限和额度恢复 */ }
  return row => row.role === 'assistant' ? covered.has('assistant:'+row.messageId) :
    row.role === 'user' && (row.origin ? covered.has(row.origin+':'+row.messageId) :
      covered.has('desktop:'+row.messageId) || covered.has('gateway:'+row.messageId));
}

// 在持久绑定与当前网关两侧核实。绝不按昵称或最新一条同通道消息猜归属。
export function createRecovery({ db, archive, gateway }) {
  function active(id, channel) {
    if (!id || !archive.recoverable(channel)) return false;
    const row = findChatSessionBySessionId(db,id);
    const live = gateway.bound?.get(id);
    return row?.status === 'active' && !row.merged_into && row.channel_id === channel &&
      row.channel === platformOf(channel) && (!live || (live.channel_id===channel && (!live.status || live.status==='active')));
  }
  function owner(channel) {
    const [kind, uid] = splitChannelId(channel);
    const ext = parseExtChannelId(channel);
    const p = kind === 'private' ? findPersonByQq(db,uid) : kind === 'bili' ? findPersonByBili(db,uid)
      : ext?.chatType==='private' ? findPersonByExternal(db,ext.platform,ext.targetId) : null;
    if (p?.deleted_at != null) return null;
    const master = gateway.isMasterPrivateChat?.(channel) === true;
    if (master) return !p || p.canonical_id === 'master' ? 'user:master' : null;
    return p && p.canonical_id !== 'master' ? 'user:'+p.canonical_id : null;
  }
  function allowed(row, group, who) {
    if (row.origin === 'desktop' && (group || who !== 'user:master')) return false;
    if (!group) return !!who && row.ownerId === who;
    if (row.visibility !== 'normal') return false;
    if (row.self) return row.ownerId === 'self';
    return !!db.prepare('SELECT 1 FROM person WHERE canonical_id=? AND deleted_at IS NULL').get(row.ownerId.slice(5));
  }

  function valid(id,scope,proof) {
    try {
      if (!scope || !active(id,scope.channelId) || (scope.inGroup ? !isGroupChannelId(scope.channelId)
        : scope.ownerId !== owner(scope.channelId))) return false;
      if (!proof?.length) return true;
      if (!archive.current(id,scope.channelId,proof)) return false;
      if (!scope.inGroup) return true;
      const people = new Set(proof.filter(r=>r.ownerId!=='self').map(r=>r.ownerId.slice(5)));
      return !people.size || db.prepare(`SELECT count(*) n FROM person WHERE deleted_at IS NULL AND
        canonical_id IN (SELECT value FROM json_each(?))`).get(JSON.stringify([...people])).n===people.size;
    } catch { return false; }
  }

  function load(id, scope, incoming) {
    if (!valid(id,scope)) return [];
    try {
      return archive.recover(id,scope.channelId).filter(row =>
        (row.self || row.messageId!==String(incoming ?? '')) && allowed(row,scope.inGroup,scope.ownerId));
    } catch { return []; }
  }

  function receipt(id,channel,messageId) {
    try {
      if (!active(id,channel)) return;
      const row = archive.receipt(id,channel,messageId);
      const group = isGroupChannelId(channel);
      if (row && allowed(row,group,group ? null : owner(channel))) return row.text;
    } catch { /* 恢复凭据失败就跳过，不使用模型草稿 */ }
  }
  return { valid, load, receipt };
}
