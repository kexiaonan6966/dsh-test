import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdirSync, mkdtempSync, realpathSync, rmdirSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { ChatDigester, sameMeaning } from '../lib/soul-memory.js';
import { seedWiki, listWiki } from '../lib/hippocampus/wiki.js';
import { fixture, now, clock, scope } from '../scripts/scenarios.js';

const user = { who: '甲', ownerId: scope.ownerId, text: '准备参加周末的植物观察活动。', at: now };
const event = { who: '甲', kind: 'event', content: '甲参加周末的植物观察活动。', topic: '植物观察' };
const dueAt = now + 3600000;

function setup(t) {
	const top = fileURLToPath(new URL('../.test-labs', import.meta.url));
	mkdirSync(top, { recursive: true });
	const home = mkdtempSync(join(realpathSync.native(top), 'fish-plus-lab-'));
	t.after(() => rmdirSync(home));
	for (const key of ['DSH_HOME', 'FISH_SOUL_PLUS_HOME']) {
		const saved = process.env[key];
		process.env[key] = home;
		t.after(() => { if (saved === undefined) delete process.env[key]; else process.env[key] = saved; });
	}
	const { db, add } = fixture();
	t.after(() => db.close());
	const prompts = [];
	const read = id => db.prepare('SELECT * FROM memory WHERE id=?').get(id);
	function planned() {
		const id = add(event.content);
		seedWiki(db, id, { topic: event.topic, eventState: 'planned', dueAt }, now);
		db.prepare(`INSERT INTO pending(owner_id,channel_id,channel,memory_id,due_at,reason,created_at)
			VALUES(?,?,'qq-private',?,?,'植物观察',?)`).run(scope.ownerId, scope.channelId, id, dueAt, now);
		return id;
	}
	function run(result, { channel = scope.channelId, lines = [user], during } = {}) {
		return new ChatDigester({
			db, clock,
			// 故意放回所有聊天和状态，验证生成提示前仍会重新过滤。
			related: owner => db.prepare('SELECT * FROM memory WHERE owner_id=? ORDER BY id').all(owner),
			callLlm: async prompt => { prompts.push(prompt); during?.(); return JSON.stringify(result); }
		}).run(channel, lines);
	}
	return { db, add, prompts, run, read, planned };
}

test('一次整理提取主题与事件进展，不能写核实标记、计划时间或提醒，兼容旧输出', async t => {
	const { run, db, prompts } = setup(t);
	const result = await run({ memories: [
		{ ...event, eventState: 'planned', dueAt },
		{ kind: 'fact', content: '甲的家乡有很多竹林。', topic: '故乡', eventState: 'completed', verifiedAt: now },
		{ kind: 'feeling', content: '甲非常期待。', topic: '长期偏好' },
		{ kind: 'event', content: '甲买了望远镜。', topic: '错误\n格式', eventState: 'done' },
		{ kind: 'fact', content: '甲住在北区。' }
	] });
	assert.equal(result.added, 5);
	assert.equal(prompts.length, 1);
	assert.match(prompts[0], /eventState/);
	assert.match(prompts[0], /topic/);
	const rows = db.prepare('SELECT * FROM memory ORDER BY id').all();
	assert.deepEqual(rows.map(x => x.wiki_topic), ['植物观察','故乡','','','']);
	assert.deepEqual(rows.map(x => x.event_state), ['planned','','','','']);
	assert.ok(rows.every(x => x.event_due_at === null && x.verified_at === null && x.wiki_locked === 0));
	assert.equal(db.prepare('SELECT count(*) n FROM pending').get().n, 0);
});

test('同文进展保留主题、时间和来源链，仅未改期的在途事项继承提醒，下一期可独立结案', async t => {
	const { db, planned, run, read, prompts } = setup(t);
	const initial = planned();
	const pending = () => db.prepare('SELECT * FROM pending').get();
	const progress = (replaces, eventState) => run({ memories: [{ ...event, topic: '另一个主题', replaces, eventState }] });
	assert.equal((await progress(initial, 'ongoing')).replaced, 1);
	assert.match(prompts[0], /主题「植物观察」.*计划中/);
	const ongoing = read(initial).superseded_by;
	assert.equal(read(ongoing).event_due_at, dueAt);
	assert.equal(read(ongoing).wiki_topic, event.topic);
	assert.equal(pending().memory_id, ongoing);
	assert.equal(pending().status, 'pending');
	assert.equal((await progress(ongoing, 'completed')).replaced, 1);
	const [current] = listWiki(db, scope, now).items;
	assert.equal(current.eventState, 'completed');
	assert.deepEqual(current.versions.map(v => v.eventState), ['ongoing', 'planned']);
	assert.equal(pending().status, 'dropped');
	assert.equal((await progress(null, 'planned')).added, 1);
	const [next] = listWiki(db, { ...scope, filter:'open' }, now).items;
	assert.equal((await progress(next.id, 'cancelled')).replaced, 1);
	assert.equal(listWiki(db, { ...scope, filter:'closed' }, now).total, 2);
});

test('改期清除旧计划时间，旧提醒不能继续投递', async t => {
	const { db, run, planned, read } = setup(t);
	const id = planned();
	await run({ memories: [{ ...event, replaces: id, timeChanged: true, content: '甲改在下周末参加活动。' }] });
	const next = read(read(id).superseded_by);
	assert.equal(next.event_due_at, null);
	assert.equal(next.event_state, 'planned');
	assert.equal(db.prepare('SELECT status FROM pending').get().status, 'dropped');
});

test('同轮结案与新计划可同文，并且不会与不同类别的事实合并', async t => {
	const { db, add, run, planned } = setup(t);
	add(event.content, { kind:'fact' });
	const current = planned();
	const result = await run({ memories:[
		{ ...event, replaces:String(current), eventState:'completed' },
		{ ...event, eventState:'planned' }
	] });
	assert.equal(result.added, 2);
	assert.equal(result.replaced, 1);
	assert.equal(listWiki(db, { ...scope, filter:'open' }, now).total, 1);
	assert.equal(listWiki(db, { ...scope, filter:'closed' }, now).total, 1);
	assert.equal(db.prepare('SELECT status FROM pending').get().status, 'dropped');
});

test('更正事务失败后不留下半条进展、状态历史或迁移过的提醒', async t => {
	const { db, run, planned, read } = setup(t);
	const id = planned();
	db.exec(`CREATE TRIGGER abort_replace BEFORE UPDATE OF status ON memory
		WHEN NEW.status='superseded' BEGIN SELECT RAISE(ABORT,'stop replace'); END`);
	await assert.rejects(run({ memories:[{ ...event, replaces:id, eventState:'ongoing' }] }), /stop replace/);
	assert.equal(db.isTransaction, false);
	assert.equal(read(id).status, 'active');
	assert.equal(db.prepare('SELECT count(*) n FROM memory').get().n, 1);
	assert.equal(db.prepare('SELECT count(*) n FROM wiki_history').get().n, 1);
	assert.equal(db.prepare('SELECT memory_id FROM pending').get().memory_id, id);
});

test('已核实、手动设置、五星或等待模型时被编辑的资料不能被自动替换、判旧或另写冲突版', async t => {
	const { run, db, add, read } = setup(t);
	const fact = add('喜欢葡萄。', { kind: 'fact' });
	const locked = add('参加合唱。');
	const star = add('看展览。', { importance: 5 });
	const edited = add('去老街。');
	db.prepare('UPDATE memory SET verified_at=? WHERE id=?').run(now, fact);
	db.prepare("UPDATE memory SET wiki_locked=1,event_state='completed' WHERE id=?").run(locked);
	const ids = [fact, locked, star, edited];
	const result = await run({ memories: ids.map(id => ({ kind: read(id).kind, content: '冲突新记忆' + id, replaces: id })),
		outdated: ids.slice(0,3).map(id => ({ id })) },
	{ during: () => db.prepare("UPDATE memory SET wiki_topic='新主题' WHERE id=?").run(edited) });
	assert.equal(result.added, 0);
	assert.equal(result.outdated, 0);
	await run({ outdated: ids.slice(0,3).map(id => ({ id })) });
	assert.ok(ids.every(id => read(id).status === 'active'));
});

test('不能改写提示之外、他人、不同可见性或不同聊天的记录，群内作废必须有明确署名', async t => {
	const { run, prompts, add, read } = setup(t);
	const channel = 'group:demo';
	const group = { channelId: channel, channel: 'qq-group' };
	const other = { ...user, who:'乙', ownerId:'user:b', text:'我不参加了。' };
	const ids = [add('排除私聊'), add('排除群内私密', { ...group, private: true }),
		add('排除超长' + '花'.repeat(2600), group), add('乙的活动', { ...group, ownerId:other.ownerId })];
	const req = { channel, lines:[user, other] };
	const result = await run({ memories: ids.map(replaces => ({ ...event, replaces })),
		outdated: ids.slice(0,3).map(id => ({ id, who:'甲' })) }, req);
	assert.equal(result.added, 0);
	assert.doesNotMatch(prompts[0], /排除/);
	assert.match(prompts[0], /乙的活动/);
	assert.equal((await run({ outdated:ids.slice(1).map(id => ({id})) }, req)).outdated, 0);
	assert.ok(ids.every(id => read(id).status === 'active'));
	assert.equal((await run({ outdated:[{ id:ids[3], who:'乙' }] }, req)).outdated, 1);
});

test('相似事实可明确更正，Wiki 归档阻止同范围自动回填', async t => {
	const { run, db, add, read } = setup(t);
	const before = '甲家附近的图书馆固定每周三下午在一楼大厅举办读书活动。';
	const content = before.replace('周三', '周五');
	assert.ok(sameMeaning(before, content));
	const id = add(before, { kind: 'fact', private: true });
	seedWiki(db, id, { topic: '图书馆' }, now);
	const correction = { kind:'fact', content, private:true, replaces:id };
	assert.equal((await run({ memories:[{ ...correction, private:false }] })).added, 0);
	assert.equal((await run({ memories:[correction] })).replaced, 1);
	const next = read(id).superseded_by;
	assert.equal(read(next).wiki_topic, '图书馆');
	db.prepare("UPDATE memory SET status='wiki_archived',valid_to=? WHERE id=?").run(now, next);
	const repeat = { memories:[{ ...correction, replaces:null }] };
	assert.equal((await run(repeat)).tombstoneSkipped, 1);
	assert.equal((await run(repeat, { channel:'private:other' })).added, 1);
});
