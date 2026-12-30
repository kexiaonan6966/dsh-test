import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { initContinuity, captureHandoff, readHandoff, recentImportant, shortContext } from '../lib/hippocampus/continuity.js';

const DAY = 86_400_000;
const now = 30 * DAY;
const me = { ownerId: 'user:master', channelId: 'private:1', inGroup: false };
const group = { ownerId: 'group:7', channelId: 'group:7', inGroup: true };

function fixture(t) {
	const db = new DatabaseSync(':memory:');
	t.after(() => db.close());
	db.exec(`CREATE TABLE memory (
		id INTEGER PRIMARY KEY, character_id TEXT, owner_id TEXT, channel_id TEXT,
		visibility TEXT, kind TEXT, status TEXT, valid_to INTEGER, superseded_by INTEGER, created_at INTEGER,
		importance INTEGER, content TEXT, recall_count INTEGER DEFAULT 0, event_state TEXT NOT NULL DEFAULT ''
	)`);
	initContinuity(db);
	const insert = db.prepare(`INSERT INTO memory
		(character_id, owner_id, channel_id, visibility, kind, status, valid_to, created_at, importance, content)
		VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`);
	function put({ character = 'feiyu', scope = me, visibility = 'normal', kind = 'episode', status = 'active',
		validTo = null, age = 0, importance = 3, content = '上次聊到手工课' } = {}) {
		return insert.run(character, scope.ownerId, scope.channelId, visibility, kind, status,
			validTo, now - age, importance, content).lastInsertRowid;
	}
	return { db, put };
}

test('Handoff resumes existing summaries read-only, then stores one pointer per scope', t => {
	const { db, put } = fixture(t);
	put({ age: DAY });
	const first = put({ visibility: 'private' });
	const before = db.prepare('SELECT * FROM memory').all();
	assert.equal(readHandoff(db, me, { now }).id, first);
	assert.equal(db.prepare('SELECT count(*) n FROM hip_handoff').get().n, 0);
	assert.equal(captureHandoff(db, me, { now }).id, first);
	initContinuity(db);
	assert.equal(readHandoff(db, me, { now }).id, first);
	assert.deepEqual(db.prepare('SELECT * FROM memory').all(), before);
	const latest = put();
	captureHandoff(db, me, { now });
	captureHandoff(db, me, { now });
	assert.equal(readHandoff(db, me, { now }).id, latest);
	assert.deepEqual(db.prepare('SELECT * FROM hip_handoff').all().map(row => ({ ...row })), [
		{ owner_id: me.ownerId, channel_id: me.channelId, in_group: 0, memory_id: latest }
	]);
});

test('Handoff revalidates source edits, owner, channel, visibility, status, kind, deletion and age', t => {
	const { db, put } = fixture(t);
	put({ scope: group });
	captureHandoff(db, group, { now });
	db.exec("UPDATE memory SET content = '更新的小结'");
	assert.equal(readHandoff(db, group, { now }).content, '更新的小结');
	for (const patch of [
		"owner_id = 'user:other'", "channel_id = 'group:9'", "visibility = 'private'",
		"status = 'superseded'", 'valid_to = 3', 'superseded_by = 11', "kind = 'event'", "character_id = 'other'"
	]) {
		db.exec('SAVEPOINT invalid');
		db.exec('UPDATE memory SET ' + patch);
		assert.equal(readHandoff(db, group, { now }), null);
		db.exec('ROLLBACK TO invalid; RELEASE invalid');
	}
	captureHandoff(db, group, { now: now + 2 * DAY });
	assert.equal(readHandoff(db, group, { now: now + 3 * DAY }), null);
	assert.equal(readHandoff(db, group, { now: now - 1 }), null);
	db.exec('DELETE FROM memory');
	assert.equal(readHandoff(db, group, { now }), null);
	captureHandoff(db, group, { now });
	assert.equal(db.prepare('SELECT count(*) n FROM hip_handoff').get().n, 0);
});

test('Missing or unknown scope and missing virtual clock fail closed', t => {
	const { db, put } = fixture(t);
	for (const scope of [undefined, null, {}, { ...me, inGroup: undefined }, { ...me, channelId: '' },
		{ ...me, ownerId: 'user:unknown' }, { ...me, ownerId: 'unknown' }, { ...me, channelId: 'unknown' }]) {
		if (scope?.ownerId) {
			put({ scope });
			put({ scope, kind: 'fact' });
		}
		assert.equal(captureHandoff(db, scope, { now }), null);
		assert.equal(readHandoff(db, scope, { now }), null);
		assert.deepEqual(recentImportant(db, scope, { now }), []);
	}
	assert.equal(captureHandoff(db, me), null);
	assert.equal(readHandoff(db, me), null);
	assert.deepEqual(recentImportant(db, me), []);
});

test('Group, owner and channel isolation applies equally to Recent and Handoff', t => {
	const { db, put } = fixture(t);
	for (const channelId of ['group:7', 'douyin-group:7', 'ext:sample:group:7']) {
		const scope = { ...me, channelId, inGroup: true };
		for (const kind of ['episode', 'fact']) {
			put({ scope, kind, visibility: 'private' });
			put({ scope, kind, character: 'another' });
			put({ scope: { ...scope, ownerId: 'user:someone' }, kind });
			put({ scope: { ...scope, channelId: channelId + '0' }, kind });
		}
		assert.equal(captureHandoff(db, scope, { now }), null);
		assert.equal(readHandoff(db, scope, { now }), null);
		assert.deepEqual(recentImportant(db, scope, { now }), []);
		assert.equal(readHandoff(db, { ...scope, inGroup: false }, { now }), null);
		assert.deepEqual(recentImportant(db, { ...scope, inGroup: false }, { now }), []);
		const shared = put({ scope, kind: 'fact' });
		assert.equal(recentImportant(db, scope, { now })[0].id, shared);
	}
});

test('Recent ranks by importance and creation time, excludes before limiting, without reinforcement', t => {
	const { db, put } = fixture(t);
	const fact = put({ kind: 'fact', importance: 4, age: DAY, visibility: 'private' });
	const event = put({ kind: 'event', importance: 4 });
	const feeling = put({ kind: 'feeling', importance: 5, age: 6 * DAY });
	put({ kind: 'fact', importance: 5, age: 7 * DAY });
	put({ kind: 'fact', importance: 5, age: -1 });
	put({ kind: 'fact', importance: 5, status: 'outdated' });
	put({ kind: 'fact', importance: 5, validTo: now });
	put({ kind: 'fact', importance: 2 });
	for (const kind of ['episode', 'diary', 'weekly']) put({ kind, importance: 5 });
	const ids = options => recentImportant(db, me, { now, ...options }).map(row => row.id);
	assert.deepEqual(ids(), [feeling, event]);
	assert.deepEqual(ids({ excludeIds: new Set([feeling]) }), [event, fact]);
	assert.deepEqual(ids({ limit: 9 }), [feeling, event, fact]);
	assert.deepEqual(ids({ limit: 0 }), []);
	for (let i = 0; i < 7; i++) put({ kind: 'event' });
	assert.equal(ids({ limit: 100 }).length, 5);
	assert.equal(db.prepare('SELECT sum(recall_count) n FROM memory').get().n, 0);
});

test('Context preserves the latest four lines in order and clips Unicode safely', () => {
	assert.deepEqual(shortContext(undefined), []);
	const lines = ['older', 'A', 'B\nC', null, '  ', 'D', '🐟'.repeat(200)];
	assert.deepEqual(shortContext(lines), ['A', 'B C', 'D', '🐟'.repeat(159) + '…']);
	assert.equal(lines[2], 'B\nC');
});
