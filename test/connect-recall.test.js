import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { fixture, scope, now } from '../scripts/scenarios.js';
import { seedWiki } from '../lib/hippocampus/wiki.js';
import { estimateTokens } from '../lib/hippocampus/token-budget.js';
import { connections, suggestConnections, unlinkMemories, linkMemories, initConnect, inspectConnection } from '../lib/hippocampus/connect.js';

function setup(t) {
	const f = fixture();
	t.after(()=>f.db.close());
	const topic = (text, name = '资格考试', opts = {}) => {
		const id = f.add(text, opts);
		seedWiki(f.db,id,{topic:name, eventState:opts.state},now);
		return id;
	};
	const plan = (opts={}) => f.hip.plan(scope,{mode:'enhanced',text:'准考证',...opts});
	const edge = (fromId,toId) => ({fromId,toId,now});
	return {...f,topic,plan,edge};
}

test('现有 Wiki 主题须有独立正文依据才形成强关联，按召回方向标注，主题单独只能弱提示', t=>{
	const {topic,db,plan,edge} = setup(t);
	const root = topic('资格考试的准考证放在抽屉。');
	const goal = topic('希望这次资格考试顺利通过。','资格考试',{kind:'fact',evidence:'不应附带的聊天原话'});
	const free = topic('周五记得带薄外套。');
	const before = db.prepare('SELECT total_changes() n').get().n;
	db.exec('PRAGMA query_only=ON');
	const opts = {tokens:{connect:160}};
	const rows = plan(opts).items;
	assert.deepEqual(rows.map(r=>r.id),[root,goal,free]);
	assert.deepEqual(rows.map(r=>r.layer),['direct','connect','suggestion']);
	assert.deepEqual(rows.slice(1).map(r=>r.basis),['topic_text','topic']);
	assert.match(rows[1].line,/相关目标.*勿推因果/);
	assert.doesNotMatch(rows[1].line,/不应附带|手动确认/);
	assert.match(rows[2].line,/未经确认.*勿主动提及/);
	assert.equal(connections(db,scope,[goal],{now})[0].relation,'event');
	assert.equal(inspectConnection(db,scope,edge(root,free)).weak,true);
	assert.deepEqual(plan({...opts,mode:'hybrid'}).items.map(r=>r.id),[root,goal]);
	assert.equal(db.prepare('SELECT total_changes() n').get().n,before);
	assert.equal(db.prepare('SELECT count(*) n FROM hip_connect').get().n,0);
	db.exec('PRAGMA query_only=OFF');
	db.prepare("UPDATE memory SET wiki_topic='出行' WHERE id=?").run(goal);
	assert.deepEqual(connections(db,scope,[root],{now}),[]);
});

test('弱联想可以只有一个具体专名，也可以从第二个命中发散，但不能靠伪造关键词', t=>{
	const {add,db,plan} = setup(t);
	add('准考证放在抽屉。');
	const seed = add('准考证背面印有北极星图案。');
	const hit = add('北极星是夜航时的好帮手。');
	const fake = add('穿好外套再出门。');
	db.prepare("UPDATE memory SET keywords='北极星 夜航 准考证' WHERE id=?").run(fake);
	const weak = suggestConnections(db,scope,[1,seed],{now,limit:10});
	assert.deepEqual(weak.map(m=>[m.id,m.viaId]),[[hit,seed]]);
	assert.equal(plan().items.at(-1).layer,'suggestion');
	assert.equal(unlinkMemories(db,scope,{fromId:seed,toId:hit,now}),true);
	assert.deepEqual(suggestConnections(db,scope,[seed],{now,excludeIds:new Set([1])}),[]);
});

test('手动优先，类型仅用固定词展示，预算含整行和换行，超长条目不截断为另一层意思', t=>{
	const {db,topic,add,plan,edge} = setup(t);
	const root = topic('准考证是参加资格考试的凭证。');
	const event = topic('资格考试正在进行中。','资格考试',{state:'ongoing'});
	const promise = topic('约好周五复习资格考试的错题。');
	const manual = add('记得吃早餐。',{evidence:'额外原话'});
	linkMemories(db,scope,{...edge(root,manual),weight:0.1,relation:'任意标签不可指挥回复'});
	const hits = connections(db,scope,[root],{limit:8,now});
	assert.deepEqual(hits.map(m=>m.id),[manual,event,promise]);
	assert.deepEqual(hits.slice(1).map(m=>m.relation),['status','promise']);
	const row = plan({mode:'hybrid'}).items[1];
	assert.match(row.line,/手动确认/);
	assert.doesNotMatch(row.line,/任意标签|额外原话/);
	const cost = estimateTokens('\n'+row.line);
	assert.deepEqual(plan({tokens:{connect:cost}}).items.map(m=>m.id),[root,manual]);
	assert.deepEqual(plan({tokens:{connect:cost-1}}).items.map(m=>m.id),[root]);
	assert.deepEqual(plan({tokens:{connect:0}}).items.map(m=>m.id),[root]);
	assert.deepEqual(plan({tokens:{direct:0}}).items,[]);
	assert.equal(plan({text:'我有哪些待办？'}).items.some(m=>m.viaId),false);
});

test('两跳只在明确启用的增强模式出现，保留根命中、桥与降权，禁止第三跳、弱链、环与断开绕路', t=>{
	const {db,add,plan,link,edge} = setup(t);
	const a = add('准考证'), b = add('考场路线'), c = add('山顶车站'), d = add('柠檬糖');
	link(a,b,0.8); link(b,c,0.5); link(c,d);
	const options = {connectTwoHop:true,tokens:{connect:150}};
	const read = opts => plan({...options,...opts}).items;
	for (const opts of [{mode:'hybrid'},{connectTwoHop:false},{connectTwoHop:'true'}]) {
		assert.deepEqual(read(opts).map(m=>m.id),[a,b]);
	}
	const rows = read();
	assert.deepEqual(rows.map(m=>m.id),[a,b,c]);
	assert.deepEqual([rows[2].viaId,rows[2].bridgeId,rows[2].layer,rows[2].hops],[a,b,'suggestion',2]);
	assert.match(rows[2].line,/两跳未经确认/);
	assert.equal(suggestConnections(db,scope,[a],{twoHop:true,now})[0].weight,0.2);
	assert.deepEqual(read({excludeIds:new Set([b])}).map(m=>m.id),[a]);
	assert.deepEqual(read({excludeIds:new Set([c])}).map(m=>m.id),[a,b]);
	assert.equal(unlinkMemories(db,scope,edge(a,c)),true);
	assert.equal(unlinkMemories(db,scope,edge(c,a)),false);
	assert.deepEqual(read().map(m=>m.id),[a,b]);
	link(c,a);
	assert.deepEqual(read().map(m=>m.id),[a,c,b]);
	assert.equal(db.prepare('SELECT sum(recall_count) AS n FROM memory').get().n,0);
});

test('更正、私密、转述、跨人物和通道、删除、未来时间及计划到期均不能通过隐藏桥或自动候选', t=>{
	const {db,topic,add,link,edge} = setup(t);
	const a = topic('准考证用来参加资格考试');
	const b = topic('周五参加资格考试');
	const c = add('湖畔旅店');
	link(b,c);
	const indirect = () => suggestConnections(db,scope,[a],{twoHop:true,now}).map(r=>r.id);
	assert.deepEqual(indirect(),[c]);
	for (const field of ["about='user:other'", "visibility='private'", "owner_id='user:b'", "channel_id='private:b'",
		"channel='qq-group'", "character_id='other'", "status='archived'", "kind='weekly'", "invalid_kind='corrected'",
		'valid_to=1', 'superseded_by=3', 'created_at='+(now+1), "event_state='completed'", "event_state='cancelled'",
		"event_state='planned',event_due_at="+now]) {
		db.exec('SAVEPOINT trial; UPDATE memory SET '+field+' WHERE id='+b);
		assert.deepEqual(connections(db,scope,[a],{now}),[],field);
		assert.deepEqual(indirect(),[],field);
		db.exec('ROLLBACK TO trial; RELEASE trial');
	}
	db.exec("UPDATE person SET deleted_at=1 WHERE canonical_id='master'");
	assert.deepEqual(indirect(),[]);
	assert.throws(()=>linkMemories(db,scope,edge(a,b)));
	db.exec("UPDATE person SET deleted_at=NULL WHERE canonical_id='master'");
	db.prepare('DELETE FROM memory WHERE id=?').run(b);
	assert.deepEqual(indirect(),[]);
	assert.equal(db.prepare('SELECT count(*) n FROM hip_connect').get().n,0);
});

test('两端业务字段更换后又还原也不能复活，正常升星不撤销，截止时间用虚拟钟', t=>{
	const {db,add,link} = setup(t);
	const a = add('准考证'), b = add('复习用的书',{evidence:'初始来源'});
	const hits = (time=now) => connections(db,scope,[a],{now:time}).map(r=>r.id);
	link(a,b);
	db.exec('UPDATE memory SET updated_at=updated_at+1,importance=4,recall_count=recall_count+1');
	assert.deepEqual(hits(),[b]);
	for (const [key,value] of [['evidence','新来源'],['source_session','改来源'],['source_message_id','新编号'],
		['status','archived'],['event_state','completed'],['wiki_topic','新主题'],['verified_at',now],['about','user:other']]) {
		const prev = db.prepare('SELECT * FROM memory WHERE id=?').get(b)[key];
		const set = db.prepare('UPDATE memory SET '+key+'=? WHERE id=?');
		set.run(value,b);
		set.run(prev,b);
		assert.deepEqual(hits(),[],key);
		link(a,b);
	}
	db.prepare("UPDATE memory SET event_state='planned',event_due_at=? WHERE id=?").run(now+500,b);
	link(a,b);
	assert.deepEqual(hits(now+499),[b]);
	assert.deepEqual(hits(now+500),[]);
});

test('Plus.7 旧边迁移保留有效确认，错误指纹和禁用项不会升级为新证据', t=>{
	const {db,add} = setup(t);
	for (const s of ['水杯','铁盒','铅笔','橡皮']) add(s);
	const legacy = id => {
		const m = db.prepare('SELECT * FROM memory WHERE id=?').get(id);
		return createHash('sha256').update(JSON.stringify([m.owner_id,m.channel_id,m.kind,m.created_at,m.about,m.visibility,m.content])).digest('hex');
	};
	db.exec('ALTER TABLE hip_connect DROP COLUMN origin');
	const put = db.prepare("INSERT INTO hip_connect(a,b,a_hash,b_hash,relation,weight,linked_at,enabled) VALUES(1,?,?,?,'related',1,?,?)");
	put.run(2,legacy(1),legacy(2),now,1);
	put.run(3,legacy(1),'incorrect',now,1);
	put.run(4,legacy(1),legacy(4),now,0);
	initConnect(db);
	initConnect(db);
	assert.deepEqual(connections(db,scope,[1],{now}).map(m=>m.id),[2]);
	assert.deepEqual(db.prepare('SELECT enabled FROM hip_connect ORDER BY b').all().map(m=>m.enabled),[1,0,0]);
});
