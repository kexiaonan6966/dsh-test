import assert from 'node:assert/strict';
import test from 'node:test';
import { BiliBrowser, recentSearchKeywords } from '../lib/browse.js';
import { Curiosity } from '../lib/curiosity.js';
import { openMemoryDatabase } from '../lib/db.js';
import { DouyinBrowser } from '../lib/douyin-browse.js';

const first = { bvid:'BV0000000001', title:'糖油粑粑的两种做法', source:'recommend' };
const next = { bvid:'BV0000000002', title:'糖油粑粑的做法详解', source:'search' };
const other = { bvid:'BV0000000003', title:'纸飞机', source:'recommend' };
const question = '糖油粑粑为什么有两种口感？';
const excerpt = '糖油粑粑刚炸好会有脆壳';
const ask = '看起来很好吃。\n[好奇]糖油粑粑｜' + question;

function setup(t) {
	const db = openMemoryDatabase();
	t.after(() => db.close());
	let now = Date.UTC(2026, 11, 15, 0);
	const clock = { now:() => now, getRoleDateParts:() => ({dateStr:'2026-12-15'}) };
	const cfg = {
		bili:{ enabled:true, browse:{ enabled:true, search:true, searchPerDay:1, videosPerSession:2 } },
		douyin:{ enabled:true, browse:{ enabled:true } }
	};
	const curiosity = new Curiosity({ db, clock, getConfig:() => cfg });
	const prompts = [], searches = [], outputs = [], writes = [], shares = [];
	const callLlm = async prompt => { prompts.push(prompt); return outputs.shift(); };
	const client = {
		followingVideos:async () => [], recommend:async () => [other],
		search:async word => { searches.push(word); return [first, other, next]; },
		view:async bvid => ({ ...[first, next, other].find(x => x.bvid === bvid), aid:'55', cid:'42', owner:'阿云' }),
		subtitleText:async id => id === next.bvid ? excerpt : '',
		hotComments:async () => [], danmaku:async () => [],
		like:async () => writes.push('like'), favorite:async () => writes.push('favorite'),
		replyComment:async () => writes.push('comment'), commentList:async () => { writes.push('replies'); return []; }
	};
	const bili = new BiliBrowser({
		db, clock, curiosity, client, getConfig:() => cfg.bili, callLlm, watchDelayMs:[0,0],
		playback:{ start:() => { writes.push('playback'); return null; } },
		share:arg => shares.push(arg), shareFallback:arg => shares.push(arg)
	});
	const douyin = new DouyinBrowser({
		db, clock, curiosity, getConfig:() => cfg.douyin, callLlm,
		http:{
			detail:async () => ({ ok:true, detail:{ desc:first.title } }),
			comments:async () => ({ok:true, list:[]}), isLoggedIn:() => true,
			digg:async () => writes.push('digg'), collect:async () => writes.push('collect')
		},
		host:{ browser:{}, running:true, loggedIn:true }, readDetail:async () => ({ ok:true, desc:excerpt })
	});
	const later = () => { now += 2 * 3_600_000; };
	return { db, cfg, curiosity, bili, douyin, client, prompts, searches, outputs, writes, shares, later };
}

test('从一次感受生疑，空闲时追查一条相关新视频，保留推荐、不动群聊兴趣词', async t => {
	const { db, curiosity, bili, prompts, searches, outputs, shares, later } = setup(t);
	outputs.push(ask, '我明白一点了。\n[解惑]糖油粑粑｜' + excerpt, '折得真好。');
	const watched = await bili.watch(first, false);
	assert.equal(watched.impression, '看起来很好吃。');
	assert.equal(curiosity.snapshot().questions[0].question, question);
	bili.noteKeyword('画画');
	later();
	const result = await bili.run({idle:true});
	assert.deepEqual(searches, ['糖油粑粑']);
	assert.equal(bili.searchedToday(), 1);
	assert.deepEqual(result.watched.map(w => w.bvid), [next.bvid, other.bvid]);
	assert.equal(prompts.length, 3);
	assert.ok(prompts[1].includes(question));
	assert.ok(!prompts[2].includes(question));
	const snap = curiosity.snapshot();
	assert.equal(snap.questions[0].status, 'answered');
	assert.equal(snap.experiences[0].text, excerpt);
	assert.ok(snap.experiences[0].sources[0].url.endsWith(next.bvid));
	assert.deepEqual(recentSearchKeywords(db), ['画画']);
	assert.ok(!bili.recentTitles().includes(next.title));
	assert.ok(bili.recent().some(v => v.source === 'curiosity' && v.bvid === next.bvid));
	assert.ok(!bili.contextLines().join('').includes(next.bvid));
	assert.ok(bili.contextLines().join('').includes(other.bvid));
	assert.equal(shares.length, 1);
	assert.deepEqual(shares[0].candidates.map(c => c.title), [other.title]);
	assert.doesNotMatch(JSON.stringify(db.prepare('SELECT content FROM memory').all()), /好奇|解惑|为什么/);
});

test('常规推荐仍能按设置分享，只有干净的感受进入分享和原记忆', async t => {
	const { cfg, bili, outputs, client, shares, db } = setup(t);
	client.recommend = async () => [first];
	cfg.bili.browse.like = true;
	outputs.push('看起来很好吃。[分享]\n[好奇]糖油粑粑｜' + question + '\n[点赞]');
	const result = await bili.run({count:1});
	assert.equal(result.watched[0].liked, false);
	assert.equal(result.watched[0].share, true);
	assert.equal(shares.length, 1);
	assert.equal(shares[0].impression, '看起来很好吃。');
	assert.doesNotMatch(db.prepare('SELECT content FROM memory').get().content, /好奇|分享|点赞|为什么/);
});

test('追查视频仅阅读，显式动作标记也不触发点赞、评论、收藏、播放和两种分享', async t => {
	const { cfg, bili, outputs, client, prompts, writes, shares, later } = setup(t);
	outputs.push(ask, '学到了。[分享][收藏][点赞]\n[见闻]糖油粑粑｜' + excerpt);
	await bili.watch(first, false);
	later();
	Object.assign(cfg.bili.browse, { like:true, favorite:true, comment:true, commentReply:true, playback:{enabled:true} });
	client.recommend = async () => [];
	const result = await bili.run({idle:true});
	assert.equal(result.watched.length, 1);
	assert.equal(result.watched[0].impression, '学到了。');
	assert.equal(prompts.length, 2);
	assert.deepEqual(writes, []);
	assert.deepEqual(shares, []);
});

test('抖音两条浏览路径各复用一次模型，链接预览、元数据里的动作、重复观看不能写阅历或触发动作', async t => {
	const { cfg, bili, douyin, curiosity, outputs, prompts, writes } = setup(t);
	const item = { id:'7000000000000000001', title:first.title };
	await bili.describe({ bvids:[first.bvid] });
	await douyin.describe({ ids:[item.id] });
	assert.equal(prompts.length, 0);
	assert.equal(curiosity.snapshot().questions.length, 0);
	Object.assign(cfg.douyin.browse, { collect:true, likeApi:true });
	outputs.push(ask + '\n[点赞][收藏][分享]', '重复。\n[放下]糖油粑粑', '原来如此。\n[解惑]糖油粑粑｜' + excerpt);
	const result = await douyin.httpWatch(item, true, true);
	assert.equal(result.impression, '看起来很好吃。');
	assert.equal(result.share, false);
	assert.deepEqual(writes, []);
	await douyin.httpWatch(item, false);
	assert.equal(curiosity.snapshot().questions[0].status, 'open');
	await douyin.browserWatch({ ...item, id:'7000000000000000002' }, false);
	assert.equal(prompts.length, 3);
	assert.equal(curiosity.snapshot().questions[0].status, 'answered');
	assert.equal(curiosity.snapshot().experiences[0].sources[0].platform, 'douyin');
});

test('手动浏览、名额不足、无额度、关闭搜索、预设词均不消耗追查机会', async t => {
	const { cfg, bili, douyin, curiosity, outputs, searches, later } = setup(t);
	outputs.push(ask);
	await douyin.httpWatch({id:'7000000000000000001'}, false);
	later();
	await bili.candidates(2);
	await bili.candidates(1, {idle:true});
	for (const patch of [{searchPerDay:0}, {search:false}, {enabled:false}, {perDay:0}, {searchKeywords:['预设词']}]) {
		const base = cfg.bili.browse;
		cfg.bili.browse = { ...base, ...patch };
		await bili.candidates(2, {idle:true});
		cfg.bili.browse = base;
	}
	assert.equal(curiosity.snapshot().questions[0].attempts, 0);
	assert.deepEqual(searches, ['预设词']);
	assert.deepEqual(bili.recentKeywords(), ['预设词']);
});

test('搜索失败、为空或在途忘记均消耗一次额度，不再补搜', async t => {
	for (const mode of ['failed', 'empty', 'forgotten']) {
		const { curiosity, bili, outputs, client, later } = setup(t);
		outputs.push(ask);
		await bili.watch(first, false);
		later();
		let count = 0;
		client.search = async () => {
			count++;
			if (mode === 'failed') throw new Error('offline');
			if (mode === 'empty') return [];
			curiosity.manage('forget', curiosity.snapshot().questions[0].id);
			return [next];
		};
		const items = await bili.candidates(2, {idle:true});
		assert.deepEqual(items, [other]);
		await bili.candidates(2, {idle:true});
		assert.equal(bili.searchedToday(), 1);
		assert.equal(count, 1);
	}
});

test('划走、只有元数据、模型返回前关闭都不留疑问，附加模块故障仍保留原感受', async t => {
	const { cfg, bili, curiosity, outputs } = setup(t);
	outputs.push('[划走]\n' + ask, ask.slice(ask.indexOf('[')));
	await bili.watch(first, false);
	await bili.watch(next, false);
	bili.callLlm = async () => { cfg.curiosity = {enabled:false}; return '感受。\n[好奇]纸飞机｜纸飞机为什么会飞？'; };
	await bili.watch(other, false);
	assert.equal(curiosity.snapshot().questions.length, 0);
	bili.curiosity = { prepare:() => { throw new Error('unavailable'); } };
	assert.equal((await bili.watch(first, false)).impression, '感受。');
});
