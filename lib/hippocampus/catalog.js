import { CHANNEL_ID_RE, isGroupChannelId } from '../gateway-util.js';
import { getProfile } from '../db.js';

// 分类索引只引用原记忆。改写、失效、删除和周记作废都会立即在视图中生效。
export function initCatalog(db) {
  db.exec(`
    CREATE INDEX IF NOT EXISTS hip_memory_lookup ON memory
      (character_id, owner_id, channel_id, kind, created_at DESC)
      WHERE status='active' AND valid_to IS NULL AND superseded_by IS NULL;
    CREATE VIEW IF NOT EXISTS hip_memory_index AS
      SELECT id, owner_id, channel_id, channel, kind, visibility, importance, created_at,
        CASE WHEN owner_id='self' THEN 'SELF'
             WHEN kind IN ('episode','feeling') OR owner_id LIKE 'group:%' THEN 'RELATION'
             ELSE 'USER' END AS section
      FROM memory WHERE character_id='feiyu' AND status='active'
        AND valid_to IS NULL AND superseded_by IS NULL;
  `);
}

export function normalizeScope(input) {
  const { ownerId, channelId, inGroup } = input ?? {};
  if (typeof inGroup !== 'boolean' || typeof ownerId !== 'string' ||
      !/^user:[^\s]+$/.test(ownerId) || /(?:^|:)(?:unknown|undefined|null)$/i.test(ownerId) ||
      typeof channelId !== 'string' || !CHANNEL_ID_RE.test(channelId) || channelId !== channelId.trim() ||
      /(?:^|:)(?:unknown|undefined|null)?$/i.test(channelId)) return null;
  if (inGroup && !isGroupChannelId(channelId)) return null;
  return { ownerId, channelId, inGroup: isGroupChannelId(channelId) };
}

// 仅在私聊中访问独立的 USER 档案和双方关系，沿用旧版称呼、锁定项、关系与好感。
export function userContext(db, input) {
  const scope = normalizeScope(input);
  if (!scope || scope.inGroup) return null;
  const person = db.prepare(`SELECT canonical_id, display_name, relation_stage, affinity, stage_locked
    FROM person WHERE canonical_id=? AND deleted_at IS NULL`).get(scope.ownerId.slice(5));
  return person ? { person, profile: getProfile(db, scope.ownerId) } : null;
}

// 所有聊天入口在排序前使用同一套可见性条件，向量分数也只在此范围内计算。
// 日记、生活记录只对主人私聊开放，不能通过 about 或其他窗口的 self 绕过。
export function scopedIds(input, now) {
  const scope = normalizeScope(input);
  if (!scope || !Number.isFinite(now)) return null;
  const { ownerId, channelId, inGroup } = scope;
  const master = !inGroup && ownerId === 'user:master';
  return {
    sql: `SELECT i.id FROM hip_memory_index i WHERE i.created_at <= ? AND (
      (i.channel_id = ? AND (i.owner_id = ? OR (? AND i.owner_id = 'self'))
        AND (i.visibility='normal' OR (? AND i.visibility='private')))
      OR (? AND i.section='SELF' AND i.channel='self' AND i.channel_id=''
         AND i.visibility IN ('normal','private')))`,
    args: [now, channelId, ownerId, Number(master || inGroup), Number(!inGroup), Number(master)]
  };
}

export function scopedCandidates(db, input, now) {
  const filter = scopedIds(input, now);
  if (!filter) return [];
  return db.prepare(`SELECT * FROM memory WHERE id IN (${filter.sql}) ORDER BY id`).all(...filter.args);
}
