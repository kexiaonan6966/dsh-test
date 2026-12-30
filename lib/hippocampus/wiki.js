import { createHash } from 'node:crypto';
import { normalizeScope } from './catalog.js';
import { sessionChannelOf } from '../gateway-util.js';
import { tokenizeForBm25 } from '../segment.js';

const STATES = new Map([['', ''], ['planned', '计划中'], ['ongoing', '进行中'],
  ['completed', '已完成'], ['cancelled', '已取消']]);
const PAGE_SIZE = 12;
export const isEventState = value => STATES.has(value);
const open = state => state === 'planned' || state === 'ongoing';
const dateOK = ms => Number.isSafeInteger(ms) && ms >= 0 && ms < 253402272000000;
const overdue = (m, now) => open(m.event_state) && m.event_due_at != null && m.event_due_at <= now;
export class WikiError extends Error {}
function check(value, message = '参数无效') {
  if (!value) throw new WikiError(message);
}

// 主题还会显示在模型的单行标签中，不接受控制符、标记分隔符或多行文本。
function cleanTopic(value) {
  if (typeof value !== 'string' || /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}<>〔〕]/u.test(value)) return null;
  const name = value.trim().replace(/ +/g, ' ');
  return name.length <= 32 && name.isWellFormed() ? name : null;
}

export function wikiLabel(m, now) {
  const tags = [];
  const topic = cleanTopic(m.wiki_topic);
  if (topic) tags.push('主题「' + topic + '」');
  if (m.kind === 'fact' && m.verified_at != null) tags.push('已核实');
  if (m.kind === 'event' && STATES.get(m.event_state)) {
    tags.push(STATES.get(m.event_state));
    if (dateOK(m.event_due_at)) {
      tags.push('计划时间 ' + new Date(m.event_due_at + 28800000).toISOString().slice(0, 16).replace('T', ' '));
      if (overdue(m, now)) tags.push('已到期，结果待确认');
    }
  }
  return tags.join(' · ');
}

// 只识别本轮明确询问清单的短句。拼接的上文可能含有旧问题，不能据此切换本轮意图。
export function wikiIntent(query) {
  const ask = String(query ?? '').split('\n',1)[0].trim();
  if (!ask || ask.length > 80) return '';
  if (!/哪些|有啥|有什么|还有什么|列出|清单|一览|查看|查一下|帮我看看|^(?:我的)?(?:待办|未完成|已完成|已取消|已逾期|进行中)[？?]?$/.test(ask)) return '';
  if (/逾期|过期的(?:计划|待办|事)|到期没/.test(ask)) return 'overdue';
  if (/进行中/.test(ask)) return 'ongoing';
  if (/已取消|取消了/.test(ask)) return 'cancelled';
  if (/已完成|完成了|做完了/.test(ask)) return 'completed';
  if (/待办|未完成|还没(?:做|办|完成)|没做完|没办完|待处理|没做的|没完成/.test(ask)) return 'open';
  if (/已核实|核实过的/.test(ask)) return 'verified';
  return '';
}

// 此处只接收已按权限过滤过的记忆。清单不混入角色自己的材料或别人的转述。
export function wikiSelection(rows, ownerId, intent, query, now) {
  const ask = query.split('\n',1)[0].toLowerCase();
  const mine = rows.filter(m => m.owner_id === ownerId && !m.about);
  const topics = new Set(mine.map(m => m.wiki_topic).filter(t => t && ask.includes(t.toLowerCase())));
  const matches = mine.filter(m => {
    if (topics.size && !topics.has(m.wiki_topic)) return false;
    if (intent === 'verified') return m.kind === 'fact' && m.verified_at != null;
    if (m.kind !== 'event') return false;
    if (intent === 'open') return open(m.event_state);
    if (intent === 'overdue') return overdue(m,now);
    return m.event_state === intent;
  });
  const next = m => open(m.event_state) && m.event_due_at != null ? m.event_due_at : Infinity;
  return matches.sort((a,b) => next(a)-next(b) || b.updated_at-a.updated_at || b.id-a.id);
}

function logChange(db, id, action, now) {
  db.prepare("INSERT INTO wiki_history(memory_id,at,action,event_state,due_at) SELECT id,?,?,event_state,event_due_at FROM memory WHERE id=?")
    .run(now, action, id);
}

// 聊天工具只按确切的编号和原文推进事件，模糊命中不得变更状态、改提醒或覆盖面板保护。
export function advanceEvent(db, scope, {id,content,eventState,dueAt}, now) {
  if (!Number.isSafeInteger(id) || id<=0 || !eventState || !isEventState(eventState) ||
      (dueAt != null && !dateOK(dueAt))) return false;
  const args = scopeArgs(scope,now);
  db.exec('BEGIN IMMEDIATE');
  try {
    const row = db.prepare('SELECT m.* FROM memory m WHERE ' + VISIBLE +
      " AND m.status='active' AND m.kind='event' AND m.id=? AND m.content=? AND m.about IS NULL AND m.importance<5 AND m.wiki_locked=0")
      .get(...args,id,content);
    if (row) {
      const reopen = open(eventState) && !open(row.event_state);
      const next = dueAt ?? (reopen ? null : row.event_due_at);
      if (row.event_state !== eventState || row.event_due_at !== next) {
        db.prepare('UPDATE memory SET event_state=?,event_due_at=?,updated_at=? WHERE id=?').run(eventState,next,now,id);
        logChange(db,id,'event',now);
      }
    }
    db.exec('COMMIT');
    return !!row;
  } catch (error) {
    db.exec('ROLLBACK');
    throw error;
  }
}

// 仅供新记忆写入事务调用。模型没有核实、锁定、归档权限，异常元数据不影响保存正文。
export function seedWiki(db, id, { topic, eventState, dueAt } = {}, now) {
  const title = cleanTopic(topic) ?? '';
  const state = STATES.has(eventState) ? eventState : '';
  if (!title && !state) return;
  const result = db.prepare("UPDATE memory SET wiki_topic=?, event_state=CASE WHEN kind='event' THEN ? ELSE '' END, " +
    "event_due_at=CASE WHEN kind='event' THEN ? END WHERE id=? AND kind IN ('fact','event') AND status='active' " +
    "AND wiki_topic='' AND verified_at IS NULL AND event_state='' AND wiki_locked=0 RETURNING event_state")
    .get(title, state, state && dateOK(dueAt) ? dueAt : null, id);
  if (result?.event_state) logChange(db, id, 'event', now);
}

// 受管理的数据只来自有效的本人记忆和本页主动归档的记忆。旧的删除/纠错记录不可在这里恢复。
const BASE = "m.character_id='feiyu' AND m.kind IN ('fact','event') AND m.superseded_by IS NULL " +
  "AND ((m.status='active' AND m.valid_to IS NULL) OR m.status='wiki_archived') AND m.created_at<=?";
const VISIBLE = BASE + " AND m.owner_id=? AND m.channel_id=? AND (m.visibility='normal' OR (? AND m.visibility='private'))" +
  " AND NOT EXISTS (SELECT 1 FROM person WHERE canonical_id=substr(m.owner_id,6) AND deleted_at IS NOT NULL)";
function scopeArgs(input, now) {
  const scope = normalizeScope({ownerId:input?.ownerId, channelId:input?.channelId, inGroup:false});
  check(scope && Number.isSafeInteger(now), '请选择有效的人物和聊天');
  return [now,scope.ownerId,scope.channelId,Number(!scope.inGroup)];
}

export function wikiScopes(db, now) {
  const rows = db.prepare(
    "SELECT m.owner_id AS ownerId, m.channel_id AS channelId, p.display_name AS displayName, " +
    "count(*) AS count, sum(m.visibility='normal') AS publicCount FROM memory m " +
    "LEFT JOIN person p ON p.canonical_id=substr(m.owner_id,6) WHERE " + BASE +
    " AND m.owner_id LIKE 'user:%' AND m.visibility IN ('normal','private') AND p.deleted_at IS NULL " +
    "GROUP BY m.owner_id,m.channel_id ORDER BY m.owner_id='user:master' DESC, max(m.updated_at) DESC,m.owner_id,m.channel_id"
  ).all(now);
  return rows.flatMap(({ ownerId,channelId,displayName,count,publicCount }) => {
    const scope = normalizeScope({ownerId,channelId,inGroup:false});
    if (!scope) return [];
    if (scope.inGroup) count = publicCount;
    return count ? [{ownerId,channelId,displayName: displayName || ownerId.slice(5),count,inGroup:scope.inGroup}] : [];
  });
}

const ACTIVE = "m.status='active'";
const OPEN = "m.event_state IN ('planned','ongoing')";
const FILTERS = {
  all: ACTIVE,
  unfiled: ACTIVE + " AND m.wiki_topic=''",
  verified: ACTIVE + ' AND m.verified_at IS NOT NULL',
  open: ACTIVE + ' AND ' + OPEN,
  overdue: ACTIVE + ' AND ' + OPEN + ' AND m.event_due_at<=?',
  closed: ACTIVE + " AND m.event_state IN ('completed','cancelled')",
  archived: "m.status='wiki_archived'"
};
const CHANGE_ID = '(SELECT max(h.id) FROM wiki_history h WHERE h.memory_id=m.id) AS last_change';
// 乐观并发只看内容和业务状态，不因召回次数或自动升星拒绝保存。
function revision(m) {
  return createHash('sha256').update(JSON.stringify([m.id,m.owner_id,m.channel_id,m.about,m.visibility,m.kind,
    m.content,m.status,m.wiki_topic,m.verified_at,m.event_state,m.event_due_at,m.wiki_locked,m.last_change])).digest('hex');
}

export function listWiki(db, input, now) {
  const args = scopeArgs(input, now);
  const { filter = 'all', q = '', topic = '', page = 1 } = input;
  check(Object.hasOwn(FILTERS, filter) && typeof q === 'string' && q.length <= 100 && cleanTopic(topic) != null);
  check(Number.isSafeInteger(Number(page)) && Number(page) >= 1);
  const topics = db.prepare("SELECT m.wiki_topic AS topic,count(*) AS count FROM memory m WHERE " +
    VISIBLE + " AND m.wiki_topic<>'' GROUP BY m.wiki_topic ORDER BY count DESC,topic").all(...args);
  let where = ' FROM memory m WHERE ' + VISIBLE;
  if (topic) { where += ' AND m.wiki_topic=?'; args.push(topic); }
  if (q.trim()) {
    where += ' AND (instr(lower(m.content),lower(?)) OR instr(lower(m.wiki_topic),lower(?)) OR m.id=?)';
    args.push(q.trim(),q.trim(),q.trim().replace(/^#/,''));
  }
  const counts = db.prepare('SELECT ' + Object.entries(FILTERS).map(([key,sql]) =>
    'count(*) FILTER (WHERE ' + sql + ') AS "' + key + '"').join(',') + where).get(now,...args);
  const total = counts[filter], pages = Math.max(1,Math.ceil(total/PAGE_SIZE));
  const current = Math.min(Number(page),pages);
  const order = filter === 'open' || filter === 'overdue' ? 'm.event_due_at IS NULL,m.event_due_at,' : '';
  const rows = db.prepare('SELECT m.*,' + CHANGE_ID + where + ' AND ' + FILTERS[filter] +
    ' ORDER BY ' + order + 'm.updated_at DESC,m.id DESC LIMIT ? OFFSET ?')
    .all(...args, ...(filter === 'overdue' ? [now] : []), PAGE_SIZE, (current-1)*PAGE_SIZE);
  const historyOf = db.prepare('SELECT at,action,event_state AS eventState,due_at AS dueAt FROM wiki_history WHERE memory_id=? ORDER BY id DESC LIMIT 12');
  // 沿 superseded_by 反查，不暴露已删除、判错或当前范围以外的旧内容。只追溯直接修订链。
  const prev = db.prepare("SELECT id,content,created_at AS createdAt,event_state AS eventState FROM memory " +
    "WHERE superseded_by=? AND character_id='feiyu' AND owner_id=? AND channel_id=? AND visibility=? AND kind=? " +
    "AND about IS ? AND status='superseded' AND invalid_kind IS NOT 'corrected' AND created_at<=? ORDER BY id DESC LIMIT 1");
  const items = rows.map(m => {
    const versions = [], visited = new Set([m.id]);
    let id = m.id;
    while (versions.length < 8) {
      const old = prev.get(id,m.owner_id,m.channel_id,m.visibility,m.kind,m.about,now);
      if (!old || visited.has(old.id)) break;
      versions.push(old);
      visited.add(old.id);
      id = old.id;
    }
    return { id:m.id,kind:m.kind,content:m.content,topic:m.wiki_topic,verifiedAt:m.verified_at,
      eventState:m.event_state,dueAt:m.event_due_at,overdue:m.status==='active' && overdue(m,now),
      archived:m.status==='wiki_archived',locked:!!m.wiki_locked,visibility:m.visibility,evidence:m.evidence,createdAt:m.created_at,
      revision:revision(m),history:historyOf.all(m.id),versions };
  });
  return {topics,counts,total,pages,page:current,items};
}

// 与原有记忆编辑器共用。修订不重算日期或提醒文案，事实需要重新核实。
export function inheritWiki(db, row, id, kind) {
  if (row.kind !== kind || !['event','fact'].includes(kind)) return;
  db.prepare('UPDATE memory SET wiki_topic=?,event_state=?,event_due_at=?,wiki_locked=? WHERE id=?')
    .run(row.wiki_topic,row.event_state,row.event_due_at,row.wiki_locked,id);
  db.prepare("UPDATE pending SET memory_id=? WHERE memory_id=? AND owner_id=? AND channel_id=? AND status IN ('pending','surfaced')")
    .run(id,row.id,row.owner_id,row.channel_id);
}

function writeEntry(db, input, now, old) {
  const {ownerId,channelId} = input;
  const {kind,visibility} = old ?? input;
  const topic = old ? old.wiki_topic : cleanTopic(input.topic ?? '');
  const content = typeof input.content === 'string' ? input.content.trim() : '';
  check(content && content.length <= 500 && !content.includes('\0') && content.isWellFormed(), '正文限 1 至 500 字');
  check(topic != null && ['fact','event'].includes(kind), '类型或主题无效');
  const args = scopeArgs(input,now);
  if (!old) {
    check(visibility === 'normal' || (visibility === 'private' && args[3]), '群聊不能创建私密条目');
    check(db.prepare('SELECT 1 FROM memory m WHERE ' + VISIBLE + ' LIMIT 1').get(...args), '请选择已有的聊天');
  }
  const dup = db.prepare('SELECT 1 FROM memory m WHERE ' + VISIBLE +
    " AND m.status='active' AND m.content=? AND m.kind=? AND m.visibility=? AND m.event_state NOT IN ('completed','cancelled') LIMIT 1");
  check(content !== old?.content && !dup.get(...args,content,kind,visibility), '已存在同样内容，请检查原条目');
  const {lastInsertRowid:id} = db.prepare(`INSERT INTO memory(owner_id,channel,channel_id,kind,content,keywords,
    importance,emotion,visibility,about,source_session,evidence,created_at,updated_at,importance_locked,sort_date,wiki_topic)
    VALUES (?,?,?,?,?,?,?,?,?,?,'manual',?,?,?,?,?,?)`).run(ownerId,old?.channel ?? sessionChannelOf(channelId),channelId,
      kind,content,tokenizeForBm25(content),old?.importance ?? 3,old?.emotion ?? 0,visibility,old?.about ?? null,
      old ? 'Wiki 手动修订，旧版 #' + old.id : 'Wiki 手动添加',now,now,old?.importance_locked ?? 0,old?.sort_date ?? null,topic);
  if (old) {
    inheritWiki(db,old,id,kind);
    db.prepare("UPDATE memory SET status='superseded',valid_to=?,superseded_by=?,updated_at=? WHERE id=?")
      .run(now,id,now,old.id);
    db.prepare('DELETE FROM vec WHERE memory_id=?').run(old.id);
  }
  return {id,content};
}

export function updateWiki(db, input, now) {
  const args = scopeArgs(input,now);
  const {id,action,eventState,dueAt} = input;
  check(action === 'create' || (Number.isSafeInteger(id) && id > 0));
  db.exec('BEGIN IMMEDIATE');
  try {
    if (action === 'create') {
      const created = writeEntry(db,input,now);
      db.exec('COMMIT');
      return created;
    }
    const row = db.prepare('SELECT m.*,' + CHANGE_ID + ' FROM memory m WHERE ' + VISIBLE + ' AND m.id=?').get(...args,id);
    check(row && revision(row) === input.revision, '这条记忆已变化，请刷新后重试');
    check((row.status === 'wiki_archived') === (action === 'restore'), '归档后请先恢复');
    const set = (sql,...values) => db.prepare('UPDATE memory SET ' + sql + ',updated_at=? WHERE id=?').run(...values,now,id);
    switch (action) {
      case 'revise': {
        const created = writeEntry(db,input,now,row);
        db.exec('COMMIT');
        return created;
      }
      case 'topic': {
        const topic = cleanTopic(input.topic);
        check(topic != null, '主题限 32 个字符，不能包含换行或标记符');
        set('wiki_topic=?',topic);
        break;
      }
      case 'verify':
      case 'unverify':
        check(row.kind === 'fact', '只能核实事实');
        set('verified_at=?',action === 'verify' ? now : null);
        break;
      case 'event':
        check(row.kind === 'event' && STATES.has(eventState), '事件状态无效');
        check(dueAt === null || (eventState && dateOK(dueAt)), '计划时间无效');
        set('event_state=?,event_due_at=?,wiki_locked=?',eventState,dueAt,Number(!!eventState));
        break;
      case 'archive':
        set("status='wiki_archived',valid_to=?",now);
        db.prepare('DELETE FROM vec WHERE memory_id=?').run(id);
        break;
      case 'restore':
        set("status='active',valid_to=NULL");
        break;
      default: throw new WikiError('操作无效');
    }
    logChange(db,id,action,now);
    db.exec('COMMIT');
    return {id,content:row.content};
  } catch (error) {
    db.exec('ROLLBACK');
    throw error;
  }
}
