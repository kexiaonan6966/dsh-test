import { isGroupChannelId } from '../gateway-util.js';

const DAY = 86_400_000;
const HANDOFF_TTL = 3 * DAY;
const RECENT_TTL = 7 * DAY;

/** Only references are stored. The source memory remains the authority on edits and privacy. */
export function initContinuity(db) {
	db.exec(`CREATE TABLE IF NOT EXISTS hip_handoff (
		owner_id TEXT NOT NULL,
		channel_id TEXT NOT NULL,
		in_group INTEGER NOT NULL,
		memory_id INTEGER NOT NULL REFERENCES memory(id) ON DELETE CASCADE,
		PRIMARY KEY(owner_id, channel_id, in_group)
	) WITHOUT ROWID`);
}

function scopeKey(scope, now) {
	const { ownerId, channelId, inGroup } = scope ?? {};
	if (!Number.isSafeInteger(now) || typeof inGroup !== 'boolean') return null;
	for (const id of [ownerId, channelId]) {
		if (typeof id !== 'string' || id !== id.trim() || !id || /(?:^|:)(?:unknown)?$/i.test(id)) return null;
	}
	// A stale caller flag must not reveal private content in a group.
	return [ownerId, channelId, Number(inGroup || isGroupChannelId(channelId) || ownerId.startsWith('group:'))];
}

const VISIBLE = `character_id = 'feiyu' AND owner_id = ? AND channel_id = ?
	AND (visibility = 'normal' OR (? = 0 AND visibility = 'private'))
	AND status = 'active' AND valid_to IS NULL AND superseded_by IS NULL
	AND created_at > ? AND created_at <= ?`;

function episode(db, key, now, memoryId) {
	return db.prepare(`SELECT * FROM memory WHERE ${VISIBLE} AND kind = 'episode'
		AND (? IS NULL OR id = ?) ORDER BY created_at DESC, id DESC LIMIT 1`)
		.get(...key, now - HANDOFF_TTL, now, memoryId, memoryId) ?? null;
}

/** Call after a digest. Re-capturing an old summary never extends its lifetime. */
export function captureHandoff(db, scope, { now } = {}) {
	const key = scopeKey(scope, now);
	if (!key) return null;
	const row = episode(db, key, now, null);
	if (row) {
		db.prepare(`INSERT INTO hip_handoff(owner_id, channel_id, in_group, memory_id) VALUES(?, ?, ?, ?)
			ON CONFLICT(owner_id, channel_id, in_group) DO UPDATE SET memory_id = excluded.memory_id
			WHERE memory_id <> excluded.memory_id`).run(...key, row.id);
	} else {
		db.prepare('DELETE FROM hip_handoff WHERE owner_id = ? AND channel_id = ? AND in_group = ?').run(...key);
	}
	return row;
}

/** A fresh fork can resume the latest eligible episode without backfilling or writing anything. */
export function readHandoff(db, scope, { now } = {}) {
	const key = scopeKey(scope, now);
	if (!key) return null;
	const pointer = db.prepare('SELECT memory_id FROM hip_handoff WHERE owner_id = ? AND channel_id = ? AND in_group = ?').get(...key);
	return episode(db, key, now, pointer?.memory_id ?? null);
}

/** Rank only recent, significant first-hand records. No automatic reinforcement. */
export function recentImportant(db, scope, { now, limit = 2, excludeIds = new Set() } = {}) {
	const key = scopeKey(scope, now);
	if (!key || !Number.isSafeInteger(limit) || limit <= 0) return [];
	const excluded = JSON.stringify(Array.from(excludeIds).filter(Number.isSafeInteger));
	return db.prepare(`SELECT * FROM memory WHERE ${VISIBLE}
		AND kind IN ('fact', 'event', 'feeling') AND importance >= 3
		AND event_state NOT IN ('completed','cancelled')
		AND id NOT IN (SELECT value FROM json_each(?))
		ORDER BY importance DESC, created_at DESC, id DESC LIMIT ?`)
		.all(...key, now - RECENT_TTL, now, excluded, Math.min(limit, 5));
}

/** ChatJournal.recent() strings, clipped before composeQuery; never persisted. */
export function shortContext(lines) {
	if (!Array.isArray(lines)) return [];
	const result = [];
	for (let i = lines.length - 1; i >= 0 && result.length < 4; i--) {
		if (typeof lines[i] !== 'string') continue;
		const text = lines[i].replace(/\s+/gu, ' ').trim();
		if (!text) continue;
		const chars = Array.from(text);
		result.unshift(chars.length > 160 ? chars.slice(0, 159).join('') + '…' : text);
	}
	return result;
}
