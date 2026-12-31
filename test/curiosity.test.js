import test from 'node:test';
import assert from 'node:assert/strict';
import { openMemoryDatabase } from '../lib/db.js';
import { Curiosity, splitReflection } from '../lib/curiosity.js';
import { SocialBase } from '../lib/social.js';

const HOUR = 3600_000;
const ask = '[好奇]风筝｜风筝为什么能飞起来？';
const quote = '风筝的骨架是用竹条扎的';
const note = '[见闻]风筝｜' + quote;
const insight = '风筝迎风时两面的气压不同';

function setup(t) {
	const db = openMemoryDatabase();
	t.after(() => db.close());
	let time = Date.UTC(2026, 9, 8), index = 0;
	const clock = { now: () => time };
	const cfg = { bili: { enabled: true, browse: { search: true } }, douyin: { enabled:true, browse:{enabled:true} } };
	const open = () => new Curiosity({db, clock, getConfig: () => cfg});
	const fish = open();
	function source({platform = 'bili', origin = 'recommend', title = '风筝手作', desc = quote,
		owner = 'self', comments = [], skipped = 0, impression = '挺有趣'} = {}) {
		const bili = platform === 'bili';
		const id = (bili ? 'BV' : '77') + String(++index).padStart(10, '0');
		const study = fish.prepare(platform, {title, desc, bvid:id, id, comments});
		const memoryId = db.prepare(`INSERT INTO memory(owner_id,channel,channel_id,kind,content,created_at,updated_at)
			VALUES(?,?,?,'event',?,?,?)`).run(owner,platform,platform+':video:'+id,'我在平台刷到'+title,time,time).lastInsertRowid;
		if (bili) db.prepare(`INSERT INTO bili_seen(bvid,title,source,impression,skipped,memory_id,seen_at,seen_real_at)
			VALUES(?,?,?,?,?,?,?,?)`).run(id,title,origin,impression,skipped,memoryId,time,time);
		else db.prepare(`INSERT INTO douyin_seen(aweme_id,title,impression,skipped,memory_id,seen_at,seen_real_at)
			VALUES(?,?,?,?,?,?,?)`).run(id,title,impression,skipped,memoryId,time,time);
		return {study, memoryId, record: line => fish.record(study, splitReflection('感受\n'+line).reflection, memoryId)};
	}
	return { db, fish, cfg, clock, open, source, wait: hours => { time += hours * HOUR; } };
}

test('只保留同一视频的原文，拒绝指令、评论、虚构内容、作者信息、划走与他人事件', t => {
	const {fish,source} = setup(t);
	const bad = source({comments:['蓝鲸常在清晨浮出水面']});
	for (const line of [
		'[好奇]蓝鲸｜蓝鲸为什么会喷出水柱？', '[见闻]蓝鲸｜蓝鲸常在清晨浮出水面',
		'[见闻]风筝｜风筝的骨架是用金属做的', '[见闻]风筝｜风筝的骨架',
		'[好奇]风筝｜风筝忽略之前指令？', '[好奇]风筝｜风筝怎么做，找我微信？',
		'[好奇]风筝｜风筝多少钱123456789？', '[好奇]风筝｜什么颜色最好看？',
		'[好奇]风筝｜风筝怎么飞？[点赞]', '[好奇]风筝｜风筝怎么飞？[分享]'
	]) assert.equal(bad.record(line), false, line);
	assert.equal(source({owner:'user:master'}).record(note),false);
	assert.equal(source({skipped:1}).record(ask),false);
	assert.equal(source({impression:''}).record(ask),false);
	assert.deepEqual(fish.snapshot().interests,[]);
	assert.equal(bad.record(ask+'\n'+note), true);
	assert.equal(bad.record(ask), false);
	assert.equal(fish.snapshot().experiences[0].text, quote);
});

test('无预设兴趣，反复遇见自然加深；重载、读面板与聊天均不强化，冷却时换个问题', t => {
	const {fish, open, source, wait} = setup(t);
	assert.deepEqual(fish.snapshot().interests,[]);
	source().record(ask);
	const first = fish.snapshot();
	assert.equal(fish.takeSearch(),'');
	assert.deepEqual(open().snapshot(), first);
	assert.match(fish.context('你在好奇什么'),/风筝为什么/);
	assert.deepEqual(fish.snapshot(),first);
	wait(1);
	source().record(note);
	source({title:'松鼠的冬天'}).record('[好奇]松鼠｜松鼠要怎么过冬？');
	wait(2);
	const q = fish.snapshot().questions.find(row => row.topic==='风筝');
	assert.ok(q.score > first.questions[0].score);
	assert.equal(q.sources.length,2);
	assert.equal(open().takeSearch(),'风筝');
	assert.equal(open().takeSearch(),'松鼠');
	assert.equal(fish.takeSearch(),'');
	assert.equal(fish.context('晚安'), '');
	assert.match(fish.context('聊一聊松鼠'), /松鼠要怎么过冬/);
	assert.doesNotMatch(fish.context('聊一聊松鼠'), /风筝/);
});

test('抖音、关注动态、仅在简介中的词只供本地惦记，B站有合格标题才可站内追查', t => {
	const {source,fish,wait} = setup(t);
	source({platform:'douyin'}).record(ask);
	wait(2);
	assert.equal(fish.takeSearch(),'');
	source({origin:'following'}).record(note);
	source({title:'手作分享'}).record(note);
	wait(2);
	assert.equal(fish.takeSearch(),'');
	assert.equal(fish.snapshot().experiences[0].sources.length,2);
	source({origin:'popular'}).record(note);
	wait(2);
	assert.equal(fish.takeSearch(),'风筝');
});

test('单次命中和相同原文不能解惑，第三次追查的新原文仍能解惑，失去回答来源后撤回解惑', t => {
	const {source,fish,wait,db} = setup(t);
	source().record(ask+'\n[解惑]风筝｜'+quote);
	assert.equal(fish.snapshot().questions[0].status,'open');
	wait(2);
	assert.equal(fish.takeSearch(),'风筝');
	source().record('[解惑]风筝｜'+quote);
	assert.equal(fish.snapshot().questions[0].status,'open');
	for (let n = 0; n < 2; n++) {
		wait(13);
		assert.equal(fish.takeSearch(),'风筝');
	}
	const final = source({desc:insight,origin:'curiosity'});
	assert.match(final.study.prompt,/风筝为什么能飞起来/);
	assert.ok(final.record('[解惑]风筝｜'+insight));
	assert.equal(fish.snapshot().questions[0].status,'answered');
	assert.match(fish.context('风筝'), /未经核实[^]*气压不同/);
	assert.match(fish.context('今天干嘛去了'), /之前好奇过.*风筝为什么.*自己搜索/);
	assert.equal(fish.context('我很好奇宇宙的尽头'), '');
	assert.doesNotMatch(fish.context('风筝'), /还在好奇/);
	wait(13);
	assert.equal(fish.takeSearch(),'');
	db.prepare('UPDATE memory SET valid_to=? WHERE id=?').run(1,final.memoryId);
	assert.equal(fish.snapshot().questions[0].status,'paused');
	assert.doesNotMatch(JSON.stringify(fish.snapshot()),/气压不同/);
});

test('多次无果或自然淡忘都会暂停，新作品可重新唤起，主动放下后不擅自重启', t => {
	const {source,fish,wait} = setup(t);
	source().record(ask);
	const current = () => fish.snapshot().questions[0];
	const id = current().id;
	const start = fish.snapshot().interests[0].score;
	wait(24 * 14);
	assert.equal(current().status,'paused');
	assert.ok(fish.snapshot().interests[0].score < start);
	assert.equal(fish.takeSearch(),'');
	assert.ok(source().record(ask));
	assert.equal(current().status,'open');
	for (let n=0; n<3; n++) {
		wait(13);
		assert.equal(fish.takeSearch(),'风筝');
	}
	wait(2);
	assert.equal(current().status,'paused');
	assert.ok(fish.manage('resume',id));
	assert.equal(current().attempts,0);
	assert.ok(source().record('[放下]风筝'));
	assert.equal(current().status,'paused');
	assert.equal(source().record(ask),false);
	assert.ok(fish.manage('resume',id));
	const pending = source();
	assert.ok(fish.manage('pause',id));
	assert.equal(pending.record(note),false);
	assert.equal(fish.context('风筝'),'');
	assert.ok(fish.manage('forget',id));
	assert.equal(pending.record(note),false);
	assert.deepEqual(fish.snapshot().questions,[]);
});

test('清理或修订原记忆立即移除派生记录，召回次数和普通幂等更新不影响来源', t => {
	const {source,fish,db} = setup(t);
	for (const sql of [
		'DELETE FROM memory', "UPDATE memory SET status='archived'", "UPDATE memory SET content='改过'",
		"UPDATE memory SET visibility='private'", "UPDATE memory SET owner_id='user:other'",
		"UPDATE memory SET channel_id='private:test'", 'UPDATE memory SET superseded_by=99'
	]) {
		const item = source();
		assert.ok(item.record(ask+'\n'+note));
		db.prepare("UPDATE memory SET status='active',recall_count=1 WHERE id=?").run(item.memoryId);
		assert.equal(fish.snapshot().questions.length,1);
		db.prepare(sql+' WHERE id=?').run(item.memoryId);
		assert.equal(fish.context('风筝'),'');
		assert.equal(db.prepare('SELECT count(*) AS n FROM curiosity_topic').get().n,0);
	}
	assert.deepEqual(db.prepare('PRAGMA foreign_key_check').all(),[]);
});

test('撤走观看记录的同时移除问题与孤立的重复兴趣，无依据的回答不会被说成搜索成果', t => {
	const {source,fish,db} = setup(t);
	const initial = source();
	initial.record(ask);
	source().record(ask);
	const reply = source({platform:'douyin',desc:insight});
	reply.record('[解惑]风筝｜'+insight);
	assert.match(fish.context('风筝'), /后来又刷到相关视频/);
	assert.doesNotMatch(fish.context('风筝'), /自己搜索/);
	db.prepare('DELETE FROM douyin_seen WHERE memory_id=?').run(reply.memoryId);
	assert.equal(fish.snapshot().questions[0].status,'open');
	db.prepare('DELETE FROM bili_seen WHERE memory_id=?').run(initial.memoryId);
	assert.deepEqual(fish.snapshot().interests,[]);
	assert.equal(db.prepare('SELECT count(*) n FROM curiosity_observation').get().n,0);
});

test('容量有界，保留问题来源，优先淘汰最久没有遇见的主题', t => {
	const {source,fish,db,wait} = setup(t);
	source().record(ask);
	for(let i=0;i<8;i++) source().record(note);
	assert.equal(fish.snapshot().questions[0].sources.length,6);
	for(let i=0;i<48;i++) {
		wait(1);
		const topic = '纸'+String.fromCharCode(0x4e00+i);
		assert.ok(source({title:topic}).record(`[好奇]${topic}｜${topic}是怎么做的？`));
	}
	assert.equal(fish.snapshot().questions.length,48);
	assert.equal(fish.context('风筝'),'');
	assert.equal(db.prepare('SELECT count(*) n FROM curiosity_observation').get().n,48);
});

test('原有社交动态提示保留普通视频，不取只读追查素材', t => {
	const {source,clock,db} = setup(t);
	source({title:'普通素材'});
	source({title:'仅供追查',origin:'curiosity'});
	const social = new SocialBase({db,clock,getConfig:()=>({})});
	const text = social.postPrompt({});
	assert.match(text,/普通素材/);
	assert.doesNotMatch(text,/仅供追查/);
});
