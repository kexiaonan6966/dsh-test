import assert from 'node:assert/strict';
import test from 'node:test';
import { openMemoryDatabase } from '../lib/db.js';
import { ChatDigester, insertMemory } from '../lib/soul-memory.js';
import { connections, initConnect, unlinkMemories } from '../lib/hippocampus/connect.js';
import { withLab } from '../scripts/offline-host.js';
import { now, clock, scope } from '../scripts/scenarios.js';

const user = { who:'甲', ownerId:scope.ownerId, text:'为了资格考试，我这周一直在熬夜复习。' };
const other = { ...user, who:'乙', ownerId:'user:b' };
const oldText = '甲正在准备资格考试。';
const content = '甲这周一直在熬夜复习。';

function setup(t, { group = false, old = {}, connectTable = true } = {}) {
	const db = openMemoryDatabase();
	t.after(() => db.close());
	if (connectTable) initConnect(db);
	const channelId = group ? 'group:demo' : scope.channelId;
	const add = (text, options = {}) => insertMemory(db, null, { kind:'event', content:text, importance:2,
		ownerId:scope.ownerId, channel:group ? 'qq-group' : 'qq-private', channelId, ...options }, now-1000);
	const id = add(oldText, old);
	const prompts = [];
	const edges = () => db.prepare('SELECT * FROM hip_connect').all();
	const read = mid => db.prepare('SELECT * FROM memory WHERE id=?').get(mid);
	function run({ lines = [user], memory = {}, proof = {}, during, outdated, getConfig } = {}) {
		const connect = { id, known:'资格考试', quote:'熬夜复习', ...proof };
		return new ChatDigester({
			db, clock, getConfig, findOwnerByName: () => scope.ownerId,
			related: owner => db.prepare('SELECT * FROM memory WHERE owner_id=? ORDER BY id').all(owner),
			callLlm: async prompt => {
				prompts.push(prompt);
				during?.();
				return JSON.stringify({ memories:[{ who:'甲', kind:'event', content, connect, ...memory }], outdated });
			}
		}).run(channelId, lines);
	}
	return { db, id, add, prompts, run, edges, read };
}

test('同次整理核对本人原话，受保护原记忆保持不变，重复整理不复活已断开的边', t => withLab(async () => {
	const { id, db, run, prompts, edges, read } = setup(t, { old:{ importance:5 } });
	const before = read(id);
	const result = await run({ proof:{ relation:'promise', weight:1 } });
	assert.equal(result.added, 1);
	assert.equal(prompts.length, 1);
	assert.match(prompts[0], /"connect".*"known".*"quote"/);
	assert.ok(prompts[0].includes(oldText) && prompts[0].includes(user.text));
	assert.deepEqual(read(id), before);
	const [edge] = edges();
	assert.equal(edge.origin, 'utterance');
	assert.equal(edge.relation, 'co_mention');
	assert.equal(read(edge.b).content, content);
	assert.doesNotMatch(JSON.stringify(edge), /资格考试|熬夜复习/);
	assert.equal(connections(db, scope, [edge.b], { now })[0].id, id);
	assert.equal((await run()).refreshed, 1);
	assert.deepEqual(edges(), [edge]);
	unlinkMemories(db, scope, { fromId:id, toId:edge.b, now });
	await run();
	assert.deepEqual(edges().map(e => e.enabled), [0]);
}));

test('伪造、跨句、助手、引用、转述、更正和未展示的发言不构成证据', t => withLab(async () => {
	const utter = text => ({ ...user, text });
	for (const options of [
		{ proof:{ known:'不存在' } }, { proof:{ quote:'捏造的新话' } }, { proof:{ known:'考试', quote:'试' } },
		{ lines:[utter('资格考试题很难。')], memory:{ content:'甲觉得试题很难。' }, proof:{ quote:'试题' } },
		{ lines:[utter('资格考试之后熬夜复习。')], memory:{ content:'甲每天早睡。' } },
		{ proof:{ quote:{} } }, { proof:{ id:999 } },
		{ lines:[utter('资格考试。'), utter('我在熬夜复习。')] },
		{ lines:[utter('我最近有点累。'), { ...user, self:true, who:'鱼' }] },
		{ lines:[utter('听他说为了资格考试，他在熬夜复习。')] },
		{ lines:[utter('我说错了，资格考试并不需要熬夜复习。')] },
		{ lines:[utter('熬夜复习与资格考试无关。')] },
		{ lines:[utter('在吗【合并转发消息】' + user.text)] },
		{ lines:[utter('【引用' + user.text + '】我先休息了。')] },
		{ lines:[utter('甲'.repeat(6100) + user.text)] },
		{ lines:[user, utter('乙'.repeat(6000))] },
		{ memory:{ who:'' } }, { memory:{ who:'昵称回查' } }, { memory:{ about:'未到场的人' } }
	]) {
		const { run, edges } = setup(t);
		assert.equal((await run(options)).added, 1);
		assert.deepEqual(edges(), []);
	}
}));

test('联想关闭时不请求关联，整理过程中关闭也不写边', t => withLab(async () => {
	for (const initial of [false,true]) {
		const { run, prompts, edges } = setup(t);
		let connect = initial;
		await run({getConfig:()=>({connect}),during:()=>{connect=false;}});
		assert.equal(prompts[0].includes('"connect"'),initial);
		assert.deepEqual(edges(),[]);
	}
}));

test('只用同一个人、同一聊天、相同私密性的原话与记忆', t => withLab(async () => {
	const line = { ...user, text:'今天辛苦了。' };
	for (const [settings, input] of [
		[{ group:true }, { lines:[line, other] }],
		[{ group:true, old:{ ownerId:other.ownerId } }, { lines:[user, other] }],
		[{ group:true, old:{ private:true } }, {}],
		[{ old:{ about:other.ownerId } }, {}],
		[{ old:{ channelId:'private:other' } }, {}],
		[{ old:{ private:true } }, {}],
		[{}, { memory:{ private:true } }],
		[{}, { lines:[{ ...user, visibility:'private' }] }]
	]) {
		const { run, edges } = setup(t, settings);
		assert.equal((await run(input)).added, 1);
		assert.deepEqual(edges(), []);
	}
	const { run, edges } = setup(t, { old:{ private:true } });
	await run({ memory:{ private:true } });
	assert.equal(edges().length, 1);
}));

test('提示中未展示或等候模型期间已变化的旧记忆不能用于关联', t => withLab(async () => {
	for (const change of ["content='资格考试改期。'", "evidence='修改过来源'", "wiki_topic='更换主题'", "status='archived'"]) {
		const { db, run, edges } = setup(t);
		assert.equal((await run({ during:() => db.exec('UPDATE memory SET ' + change) })).added, 1);
		assert.deepEqual(edges(), []);
	}
	const { add, prompts, run, edges } = setup(t);
	const hidden = add('未展示的资格考试' + '花'.repeat(2600));
	await run({ proof:{ id:hidden } });
	assert.doesNotMatch(prompts[0], /未展示的资格考试/);
	assert.deepEqual(edges(), []);
}));

test('替换记忆或同批作废旧记忆不产生关联，关联写入失败也保留正文', t => withLab(async () => {
	const replacement = setup(t);
	const replaced = replacement.add('甲这周在做练习。');
	assert.equal((await replacement.run({ memory:{ replaces:replaced } })).replaced, 1);
	assert.deepEqual(replacement.edges(), []);
	const stale = setup(t);
	assert.equal((await stale.run({ outdated:[{ id:stale.id, who:'甲' }] })).outdated, 1);
	assert.deepEqual(stale.edges(), []);
	for (const connectTable of [false, true]) {
		const { db, run } = setup(t, { connectTable });
		if (connectTable) db.exec("CREATE TRIGGER no_edge BEFORE INSERT ON hip_connect BEGIN SELECT RAISE(ABORT,'skip'); END");
		assert.equal((await run()).added, 1);
		assert.ok(db.prepare('SELECT 1 FROM memory WHERE content=?').get(content));
		assert.equal(db.isTransaction, false);
	}
}));
