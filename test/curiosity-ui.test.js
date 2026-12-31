import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
import { fixture, clock, now } from '../scripts/scenarios.js';
import { Curiosity } from '../lib/curiosity.js';

// 用内存库生成页面数据。只模拟 React、宿主加载器和 HTTP 传输。
async function panel(t, { noData = false, failFirst = false } = {}) {
	const { add, db } = fixture();
	t.after(() => db.close());
	const cfg = { curiosity: { enabled: true }, bili: { enabled: true, browse: { search: true } } };
	const service = new Curiosity({ db, clock, getConfig: () => cfg });
	function watch(bvid, topic, title, question) {
		const memory = add('看了' + topic, { ownerId: 'self', channel: 'bili', channelId: 'bili:video:' + bvid });
		db.prepare('INSERT INTO bili_seen(bvid,title,impression,memory_id,seen_at,seen_real_at) VALUES(?,?,?,?,?,?)')
			.run(bvid, title, '有点意思', memory, now, now);
		const reflection = [{ type: '见闻', topic, text: title }];
		if (question) reflection.push({ type: '好奇', topic, text: question });
		assert.equal(service.record(service.prepare('bili', { bvid, title }), reflection, memory), true);
	}
	if (!noData) {
		watch('BV0000000001', '风筝', '风筝的骨架用竹条制作', '风筝为什么能飞起来？');
		watch('BV0000000002', '纸船', '纸船的两边要对齐', '');
	}
	const posts = [], prompts = [], notices = [], jumps = [], state = [];
	let index, nodes, mount, render, consent = false, rejectSave = false;
	const h = (type, props, ...kids) => ({ type, props: props ?? {}, kids: kids.flat(Infinity) });
	const react = {
		Fragment: Symbol(),
		useRef(value) { return state[index++] ??= { current: value }; },
		useState(value) {
			const i = index++;
			if (!(i in state)) state[i] = value;
			return [state[i], v => { state[i] = typeof v === 'function' ? v(state[i]) : v; }];
		},
		useEffect(fn) { mount = fn; }
	};
	const window = { __ModuleLoader__: { load({ id, chunk, factory }) {
		assert.equal(id, 'dsh-fish-soul-plus');
		assert.equal(chunk, 'client.curiosity.js');
		render = factory(() => react).CuriosityPane;
	} } };
	runInNewContext(readFileSync(new URL('../lib/client.curiosity.js', import.meta.url), 'utf8'), { window });
	const ui = {
		h, Button: (p, ...kids) => h('button', p, ...kids), Switch: 'switch', Tag: s => s, Muted: s => s,
		Group: ({ title, aside }, ...kids) => h('section', {}, title, aside, ...kids),
		Row: ({ title, hint }, ...kids) => h('div', {}, title, hint, ...kids),
		Empty: x => typeof x === 'string' ? x : h('div', {}, x.title, x.action),
		Notice: x => h('button', { onClick: x.onRetry }, '重试'), Skeleton: () => '加载中',
		useConfirm: () => [async p => { prompts.push(p); return consent; }, null]
	};
	async function api(method, path, body) {
		assert.equal(path, '/curiosity');
		if (failFirst) { failFirst = false; throw new Error('测试离线'); }
		if (method === 'POST') {
			posts.push(structuredClone(body));
			if (rejectSave) return { ok: false, error: '未保存' };
			if (body.action === 'settings') cfg.curiosity.enabled = body.enabled;
			else assert.equal(service.manage(body.action, body.id), true);
		}
		return { ok: true, ...service.snapshot() };
	}
	function draw() {
		index = 0;
		nodes = [];
		function visit(n) {
			if (n == null || typeof n === 'boolean') return;
			nodes.push(n);
			n.kids?.forEach(visit);
		}
		visit(render({ api, ui, notify: msg => notices.push(msg), goSetting: id => jumps.push(id) }));
	}
	draw(); mount(); await new Promise(r => setImmediate(r)); draw();
	const toggle = () => nodes.find(n => n.type === 'switch').props;
	return {
		service, db, posts, prompts, notices, jumps, toggle,
		text: () => nodes.filter(n => typeof n === 'string').join(''),
		links: () => nodes.filter(n => n.type === 'a').map(n => n.props.href),
		approve() { consent = true; },
		reject() { rejectSave = true; },
		async flip() { await toggle().onChange(!toggle().checked); draw(); },
		async click(name, i = 0) {
			const button = nodes.filter(n => n.type === 'button' && n.kids.includes(name))[i];
			assert.ok(button && !button.props.disabled, name);
			await button.props.onClick();
			draw();
		}
	};
}

test('兴趣筛选只改视图，疑问可放下和恢复，按主题确认后从阅历忘记', async t => {
	const p = await panel(t);
	assert.match(p.text(), /在惦记.*2026-11-02 20:00.*风筝为什么能飞起来？.*未经核实.*纸船的两边要对齐/);
	assert.ok(p.links().includes('https://www.bilibili.com/video/BV0000000001'));
	await p.click('风筝');
	assert.doesNotMatch(p.text(), /纸船的两边/);
	assert.equal(p.posts.length, 0);
	const { questions, experiences } = p.service.snapshot();
	await p.click('先放下');
	assert.match(p.text(), /暂时放下/);
	await p.click('恢复问题');
	assert.match(p.text(), /在惦记/);
	await p.click('忘记主题', 1);
	assert.equal(p.posts.length, 2);
	assert.match(p.prompts[0].description, /疑问和所有阅历摘录/);
	p.approve();
	await p.click('忘记主题', 1);
	assert.deepEqual(p.posts, [
		{ action: 'pause', id: questions[0].id }, { action: 'resume', id: questions[0].id },
		{ action: 'forget', id: experiences.find(e => e.topic === '风筝').id }
	]);
	assert.doesNotMatch(p.text(), /风筝/);
	assert.match(p.text(), /纸船的两边/);
	assert.equal(p.db.prepare('SELECT count(*) n FROM bili_seen').get().n, 2);
});

test('开关遵循返回结果，失败不清除记录，也不回传问题和摘录', async t => {
	const p = await panel(t);
	await p.flip();
	assert.deepEqual(p.posts[0], { action: 'settings', enabled: false });
	assert.equal(p.toggle().checked, false);
	p.reject();
	await p.flip();
	assert.equal(p.toggle().checked, false);
	assert.equal(p.notices.at(-1), '未保存');
	assert.match(p.text(), /风筝为什么能飞起来/);
});

test('加载失败可重试，空白页能打开两个平台的设置', async t => {
	const p = await panel(t, { noData: true, failFirst: true });
	await p.click('重试');
	assert.match(p.text(), /还没有探索记录/);
	await p.click('B站设置');
	await p.click('抖音设置');
	assert.deepEqual(p.jumps, ['bili', 'douyin']);
});
