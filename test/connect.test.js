import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import assert from 'node:assert/strict';
import { initConnect, linkMemories, unlinkMemories, connections, suggestConnections } from '../lib/hippocampus/connect.js';

const me = { ownerId: 'user:master', channelId: 'private:1', inGroup: false };
const edge = { fromId: 1, toId: 2, relation: '共同话题', weight: 0.6, now: 100 };
const ids = hits => hits.map(m => m.id);

function fixture(t, scope = me) {
	const db = new DatabaseSync(':memory:');
	t.after(() => db.close());
	db.exec(`PRAGMA foreign_keys=ON;
		CREATE TABLE memory (
			id INTEGER PRIMARY KEY, owner_id TEXT, channel_id TEXT, content TEXT,
			keywords TEXT DEFAULT '', kind TEXT DEFAULT 'event', visibility TEXT DEFAULT 'normal',
			character_id TEXT DEFAULT 'feiyu', created_at INTEGER DEFAULT 1, valid_to INTEGER,
			superseded_by INTEGER, status TEXT DEFAULT 'active', importance INTEGER DEFAULT 3,
			recall_count INTEGER DEFAULT 0
		)`);
	initConnect(db);
	const add = db.prepare('INSERT INTO memory(owner_id,channel_id,content) VALUES(?,?,?)');
	for (const text of ['加班 火锅 奶茶', '加班 火锅 冰淇淋', '登山 旅行', '森林 露营']) {
		add.run(scope.ownerId, scope.channelId, text);
	}
	return db;
}

test('Connect 双向一跳、重连改权重、按目标去重，不动原记忆', t => {
	const db = fixture(t);
	const before = db.prepare('SELECT * FROM memory').all();
	linkMemories(db, me, edge);
	linkMemories(db, me, { fromId: 2, toId: 3, weight: 0.8 });
	initConnect(db);
	assert.deepEqual(connections(db, me, [1]), [{ ...before[1], viaId: 1, relation: '共同话题', weight: 0.6 }]);
	assert.deepEqual(ids(connections(db, me, [2])), [3,1]);
	assert.deepEqual(ids(connections(db, me, [2], { limit: 1 })), [3]);
	assert.deepEqual(ids(connections(db, me, [2], { excludeIds: new Set([3]) })), [1]);
	assert.deepEqual(ids(connections(db, me, [2,3])), [1]);
	assert.equal(connections(db, me, [1,3])[0].viaId, 3);
	linkMemories(db, me, { fromId: 2, toId: 1, weight: 0.9 });
	assert.equal(connections(db, me, [1,3])[0].viaId, 1);
	assert.equal(db.prepare('SELECT count(*) n FROM hip_connect').get().n, 2);
	assert.deepEqual(db.prepare('SELECT * FROM memory').all(), before);
});

test('Connect 两端都须在当前人物、角色和会话内，任何缺失的范围一律拒绝', t => {
	const db = fixture(t);
	linkMemories(db, me, edge);
	for (const scope of [null, {}, { ...me, inGroup: undefined }, { ...me, ownerId: 'user:unknown' },
		{ ...me, ownerId: 'user:other' }, { ...me, channelId: '' }, { ...me, channelId: 'private:2' }]) {
		assert.deepEqual(connections(db, scope, [1]), []);
		assert.deepEqual(suggestConnections(db, scope, [2]), []);
		assert.throws(() => linkMemories(db, scope, edge));
		assert.throws(() => unlinkMemories(db, scope, edge));
	}
	for (const field of ["owner_id='user:other'", "channel_id='private:2'", "character_id='another'",
		"status='archived'", "status='superseded'", 'valid_to=500', 'superseded_by=4']) {
		db.exec(`SAVEPOINT move; UPDATE memory SET ${field} WHERE id=2`);
		assert.deepEqual(connections(db, me, [1]), []);
		assert.deepEqual(connections(db, me, [2]), []);
		assert.throws(() => linkMemories(db, me, edge));
		db.exec('ROLLBACK TO move; RELEASE move');
	}
});

test('Connect 两端校验更正与隐私变动，即使时间戳未变也拒绝旧边', t => {
	const db = fixture(t);
	linkMemories(db, me, edge);
	db.exec('UPDATE memory SET recall_count=99, importance=4 WHERE id=2');
	assert.deepEqual(ids(connections(db, me, [1])), [2]);
	db.exec("UPDATE memory SET content='更正后的事件' WHERE id=2");
	assert.deepEqual(connections(db, me, [1]), []);
	assert.deepEqual(connections(db, me, [2]), []);
	linkMemories(db, me, edge);
	db.exec("UPDATE memory SET visibility='private' WHERE id=1");
	assert.deepEqual(connections(db, me, [2]), []);
	linkMemories(db, me, edge);
	assert.deepEqual(ids(connections(db, me, [2])), [1]);
	assert.deepEqual(connections(db, { ...me, inGroup: true }, [2]), []);
	db.exec('DELETE FROM memory WHERE id=1');
	assert.equal(db.prepare('SELECT count(*) n FROM hip_connect').get().n, 0);
});

test('Connect 防御群聊标记遗漏，群组候选和手动关联都排除私密记录', t => {
	for (const channelId of ['group:1', 'douyin-group:test', 'ext:demo:group:1']) {
		const scope = { ...me, channelId };
		const db = fixture(t, scope);
		assert.deepEqual(ids(suggestConnections(db, scope, [1])), [2]);
		db.exec("UPDATE memory SET visibility='private' WHERE id=2");
		assert.deepEqual(suggestConnections(db, scope, [1]), []);
		assert.deepEqual(suggestConnections(db, scope, [2]), []);
		assert.throws(() => linkMemories(db, scope, edge));
	}
});

test('Connect 主题联想只读，排除同义重复、单词巧合、周记、跨人物与跨会话', t => {
	const db = fixture(t);
	db.exec(`INSERT INTO memory(owner_id,channel_id,content,kind) VALUES
		('user:master','private:1','加班 火锅 奶茶','event'),
		('user:master','private:1','加班 火锅 烧烤','weekly'),
		('user:master','private:1','火锅 烧烤','event'),
		('user:master','private:2','加班 火锅 烧烤','event'),
		('user:other','private:1','加班 火锅 烧烤','event')`);
	const before = db.prepare('SELECT total_changes() AS n').get().n;
	const hits = suggestConnections(db, me, [1], { limit: 10 });
	assert.deepEqual(ids(hits), [2]);
	assert.equal(hits[0].relation, 'shared_topic');
	assert.equal(hits[0].weight, 0.5);
	assert.deepEqual(suggestConnections(db, me, [1], { excludeIds: new Set([2]) }), []);
	assert.deepEqual(connections(db, me, [1]), []);
	assert.equal(db.prepare('SELECT total_changes() AS n').get().n, before);
	linkMemories(db, me, edge);
	assert.deepEqual(suggestConnections(db, me, [1]), []);
	assert.equal(unlinkMemories(db, me, { fromId: 2, toId: 1 }), true);
	assert.deepEqual(connections(db, me, [1]), []);
	assert.deepEqual(suggestConnections(db, me, [1]), []);
	linkMemories(db, me, edge);
	assert.deepEqual(ids(connections(db, me, [2])), [1]);
});

test('Connect 拒绝异常边、非法权重与无效限额', t => {
	const db = fixture(t);
	for (const patch of [{ fromId: 2 }, { toId: 88 }, { weight: 0 }, { weight: 1.1 }, { weight: NaN },
		{ relation: ' ' }, { relation: '标签\n模拟指令' }, { now: -1 }]) {
		assert.throws(() => linkMemories(db, me, { ...edge, ...patch }));
	}
	assert.equal(db.prepare('SELECT count(*) n FROM hip_connect').get().n, 0);
	linkMemories(db, me, edge);
	for (const limit of [0, -1, NaN, Infinity]) assert.deepEqual(connections(db, me, [1], { limit }), []);
});
