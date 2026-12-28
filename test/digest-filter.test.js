import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdirSync, mkdtempSync, realpathSync, rmdirSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { getKv, openMemoryDatabase, setKv } from '../lib/db.js';
import { ChatDigester, ChatJournal } from '../lib/soul-memory.js';

const channel = 'private:demo';
const queue = 'journal.pending.' + channel;
const now = 1_780_000_000_000;
const user = { who: '甲', ownerId: 'user:a', text: '周五去图书馆还书。', at: now };
const reply = { ...user, self: true, who: '鱼', text: '别忘了带上借书证。' };
const proactive = { ...reply, proactive: true, text: '排除主动提醒', at: now + 500_000 };
const ignored = [
	proactive,
	{ ...user, role: 'system', text: '排除系统提示' },
	{ ...user, source: { kind: 'fish-soul/proactive' }, text: '排除自动唤醒' },
	{ ...reply, source: { kind: 'assistant', proactive: true }, text: '排除主动回复' },
	{ ...user, source: { kind: 'tool' }, text: '排除工具来源' },
	{ ...user, role: 'tool', text: '排除工具结果' },
	{ ...user, type: 'reasoning', text: '排除思考过程' },
	{ ...user, channelId: 'private:other', text: '排除别的通道' },
	{ ...user, ownerId: 'user:unknown', text: '排除未知身份' },
	{ ...user, ownerId: null, text: '排除未绑定身份' },
	{ ...user, text: '  ' },
	{ ...user, text: [{ type: 'tool', text: '排除结构化工具结果' }] }
];

function fixture(t) {
	const db = openMemoryDatabase();
	t.after(() => db.close());
	return db;
}

function runtime(t) {
	const top = fileURLToPath(new URL('../.test-labs', import.meta.url));
	mkdirSync(top, { recursive: true });
	const dir = mkdtempSync(join(realpathSync.native(top), 'fish-plus-lab-'));
	const names = ['DSH_HOME', 'FISH_SOUL_PLUS_HOME'];
	for (const name of names) {
		const saved = process.env[name];
		t.after(() => {
			if (saved === undefined) delete process.env[name];
			else process.env[name] = saved;
		});
		process.env[name] = dir;
	}
	t.after(() => rmdirSync(dir));
	const db = fixture(t);
	const journal = new ChatJournal({ db });
	const queries = [], prompts = [];
	let real = now + 60_000;
	const digester = new ChatDigester({
		db, journal, getConfig: () => ({ idleMinutes: 1 }), now: () => real,
		clock: { now: () => now + 30 * 86_400_000 },
		related: (_, text) => { queries.push(text); return []; },
		callLlm: async prompt => {
			prompts.push(prompt);
			return JSON.stringify({ summary: '甲计划周五还书。' });
		}
	});
	return { db, journal, digester, queries, prompts, tick: ms => { real += ms; } };
}

test('主动消息仅送可选归档，不影响短期最近、待整理行数、游标和空闲判定', t => {
	const db = fixture(t);
	const seen = [];
	const journal = new ChatJournal({ db, onAdd: (_, line) => seen.push(line.text) });
	assert.equal(journal.add(channel, user), 1);
	assert.equal(journal.add(channel, reply), 2);
	for (const line of ignored) assert.equal(journal.add(channel, line), undefined);
	assert.deepEqual(seen, [user.text, reply.text, proactive.text]);
	assert.equal(journal.lastSpokeAt(channel), now);
	assert.equal(journal.pendingCount(), 2);
	assert.deepEqual(journal.recent(channel), ['甲：' + user.text, '我：' + reply.text]);
	assert.deepEqual(journal.due(now + 60_000, 60_000, 3), [channel]);
	journal.flush();
	assert.deepEqual(getKv(db, queue).map(l => l.text), [user.text, reply.text]);
});

test('旧队列逐通道恢复，先过滤后取末尾，清理只有主动消息的键', t => {
	const db = fixture(t);
	db.prepare('INSERT INTO kv (key,value) VALUES (?,?)').run('journal.pending.private:bad', '{oops');
	setKv(db, queue, [user, reply, ...ignored]);
	setKv(db, 'journal.pending.private:other', [proactive]);
	const journal = new ChatJournal({ db, maxPending: 2 });
	assert.equal(journal.pendingCount(), 2);
	assert.deepEqual(getKv(db, queue), [user, reply]);
	assert.equal(getKv(db, 'journal.pending.private:other'), null);
	assert.deepEqual(journal.due(now + 10, 10, 5), [channel]);
	assert.deepEqual(journal.take(channel), [user, reply]);
	journal.putBack(channel, [...ignored, user, ...ignored]);
	assert.deepEqual(getKv(db, queue), [user]);
	assert.deepEqual(journal.take(channel), [user]);
});

test('手动和定时整理均先过滤，再做检索和摘要。纯自动输入不会调用模型', async t => {
	const { db, journal, digester, queries, prompts } = runtime(t);
	await digester.run(channel, [reply, ...ignored]);
	digester.recordDropped(channel, [reply, ...ignored], 5);
	assert.equal(getKv(db, 'digest.dropped'), null);
	for (const line of ignored) journal.add(channel, line);
	await digester.check();
	assert.equal(queries.length, 0);
	assert.equal(prompts.length, 0);
	assert.equal(db.prepare('SELECT count(*) n FROM memory').get().n, 0);
	await digester.run(channel, [user, ...ignored, reply]);
	assert.equal(prompts.length, 1);
	for (const v of [...queries, ...prompts]) {
		assert.match(v, /周五去图书馆还书/);
		assert.match(v, /我：别忘了带上借书证/);
		assert.doesNotMatch(v, /排除/);
	}
	assert.equal(getKv(db, 'digest.last').lines, 2);
	assert.equal(db.prepare('SELECT content FROM memory').get().content, '甲计划周五还书。');
});

test('失败重试只保留真实交流，退避用真实时钟，新消息不被旧批次覆盖', async t => {
	const { db, journal, digester, prompts, queries, tick } = runtime(t);
	const original = digester.callLlm;
	digester.callLlm = async prompt => {
		prompts.push(prompt);
		journal.add(channel, proactive);
		journal.add(channel, { ...user, text: '周五改成周六。', at: now + 60_000 });
		return null;
	};
	for (const line of [user, ...ignored, reply]) journal.add(channel, line);
	await digester.check();
	assert.deepEqual(getKv(db, queue).map(l => l.text), [user.text, reply.text, '周五改成周六。']);
	digester.callLlm = original;
	tick(299_999);
	await digester.check();
	assert.equal(prompts.length, 1);
	tick(1);
	await digester.check();
	assert.equal(prompts.length, 2);
	assert.match(prompts[1], /周五改成周六/);
	assert.doesNotMatch(JSON.stringify([queries, prompts]), /排除/);
	assert.equal(getKv(db, queue), null);
});

test('私聊混合身份拒绝整理，群内保留公开回复并剔除标记私密的内容', async t => {
	const { digester, queries, prompts } = runtime(t);
	const other = { ...user, who: '乙', ownerId: 'user:b', text: '我也去。' };
	await digester.run(channel, [user, other]);
	await digester.run(channel, [user, { ...reply, ownerId: other.ownerId }]);
	assert.equal(queries.length, 0);
	assert.equal(prompts.length, 0);
	await digester.run('group:public', [user, ...ignored,
		{ ...other, visibility: 'private', text: '排除群内私密记录' },
		other, { ...reply, ownerId: null }
	]);
	assert.equal(prompts.length, 1);
	assert.match(prompts[0], /乙：我也去/);
	assert.match(prompts[0], /我：别忘了带上借书证/);
	assert.doesNotMatch(JSON.stringify([queries, prompts]), /排除/);
});
