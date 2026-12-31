// 在内存中走真实的观察、选词、淡忘和召回，网页只切换预先生成的快照。
import assert from 'node:assert/strict';
import { readFileSync, writeFileSync } from 'node:fs';
import { openMemoryDatabase } from '../lib/db.js';
import { insertMemory } from '../lib/soul-memory.js';
import { Curiosity, splitReflection } from '../lib/curiosity.js';

const topic = '糖油粑粑';
const question = '糖油粑粑刚出锅，为什么有的脆，有的软？';
const first = '两份糖油粑粑刚出锅，一份脆，一份软。';
const second = '这锅糖油粑粑炸得久一点，外皮就脆了。';
const third = '糖油粑粑放凉之后，外皮还能有多脆？';
const DAY = 86_400_000;

function simulate() {
	const db = openMemoryDatabase();
	const start = Date.UTC(2026, 10, 2, 6);
	let now = start;
	const cfg = { bili: { enabled: true, browse: { enabled: true, search: true, perDay: 2, videosPerSession: 3, searchPerDay: 1 } } };
	const fish = new Curiosity({ db, clock: { now: () => now }, getConfig: () => cfg });
	function watch(no, source, title, subtitle, output) {
		const bvid = 'BV' + String(no).padStart(10, '0');
		const study = fish.prepare('bili', { bvid, title, subtitle });
		const { raw, reflection } = splitReflection(output);
		const id = insertMemory(db, null, { ownerId: 'self', kind: 'event', channel: 'bili',
			channelId: 'bili:video:' + bvid, content: raw, importance: 2 }, now);
		db.prepare('INSERT INTO bili_seen(bvid,title,source,impression,memory_id,seen_at,seen_real_at) VALUES(?,?,?,?,?,?,?)')
			.run(bvid, title, source, raw, id, now, now);
		assert.equal(fish.record(study, reflection, id), true);
	}
	const scenes = [];
	function capture(status, label, title, story) {
		const { questions, interests, experiences } = fish.snapshot();
		const q = questions[0];
		assert.equal(q.status, status);
		assert.equal(q.question, question);
		assert.equal(interests[0].topic, topic);
		const context = fish.context('你最近在研究什么？');
		if (status === 'paused') assert.equal(context, '');
		else assert.ok(context.includes(status === 'answered' ? second : question));
		scenes.push({ label, title, story, q, interest: interests[0].score, experiences });
	}
	try {
		watch(1, 'recommend', '街边两家糖油粑粑', first, '看起来好像，咬下去的声音却不一样。\n[好奇]' + topic + '｜' + question + '\n[见闻]' + topic + '｜' + first);
		assert.equal(fish.takeSearch(), '');
		capture('open', '今天', '留下一个问号', '她刷到两家小摊。一边咬下去咔嚓一声，一边却软软的。她记下这个问题，接着去忙自己的事。');
		now += DAY;
		assert.equal(fish.takeSearch(), topic);
		db.exec('SAVEPOINT next_video');
		watch(2, 'curiosity', '同一锅糖油粑粑，分两次捞出', second, '原来还可以对比出锅的时间呀。\n[解惑]' + topic + '｜' + second);
		capture('answered', '隔天', '找到一条线索', '空闲时，她挑了“糖油粑粑”去搜。另一段视频提到了油炸时间。她暂时不再追问，反而对这道小吃更感兴趣了。');
		assert.equal(scenes[1].experiences[0].text, second);
		assert.ok(scenes[1].interest > scenes[0].interest);
		db.exec('ROLLBACK TO next_video; RELEASE next_video');
		now = start + 14 * DAY;
		assert.equal(fish.takeSearch(), '');
		capture('paused', '另一种可能', '两周没有新线索', '假如隔天那次搜索没什么收获，接下来两周也没再碰到这道小吃，她就慢慢放下了。以前摘下的那句话还在。');
		assert.ok(scenes[2].interest < scenes[0].interest);
		now += DAY;
		watch(3, 'recommend', '放凉的糖油粑粑还脆吗', third, '又听见那声咔嚓了。\n[好奇]' + topic + '｜' + question);
		capture('open', '放下以后', '偶遇又想起', '又过了一天，她偶然刷到有人对比放凉前后的口感。那声咔嚓让她想起了原来的问题。这回，她还想再看看。');
		assert.ok(scenes[3].interest > scenes[2].interest);
		assert.equal(scenes[3].q.attempts, 0);
		return scenes;
	} finally {
		db.close();
	}
}

const escape = value => String(value).replace(/[<>&"']/g, c => ({ '<':'&lt;', '>':'&gt;', '&':'&amp;', '"':'&quot;', "'":'&#39;' })[c]);
const state = { open: '在惦记', answered: '有了头绪', paused: '暂时放下' };
const meter = (label, n) => `<div class="name">${label}<strong>${n} <small>/ 100</small></strong></div>
<div class="bar" role="meter" aria-label="${label}" aria-valuenow="${n}" aria-valuemin="0" aria-valuemax="100"><i style="width:${n}%"></i></div>`;
function scene({ q, interest, experiences, story, title }, index) {
	const extra = q.sources.filter(source => !experiences.some(e => e.sources.some(s => s.title === source.title)));
	return `<article id="scene-${index}" aria-label="${escape(title)}">
	<div class="story">
		<div class="status">${state[q.status]}</div>
		<h2>${escape(title)}</h2>
		<p>${escape(story)}</p>
		<div class="numbers">${meter('这个问题的好奇度', q.score)}${meter('对' + q.topic + '的兴趣', interest)}</div>
	</div>
	<section><header><h3>她的阅历</h3><span>${experiences.length} 条摘录</span></header>
		${experiences.map(e => `<blockquote>${escape(e.text)}<cite>《${escape(e.sources[0].title)}》</cite></blockquote>`).join('')}
		${extra.map(s => `<p class="extra">又刷到《${escape(s.title)}》，暂时没留下新摘录。</p>`).join('')}
		<footer>视频内容为虚构示例，摘录未经核实。</footer>
	</section></article>`;
}

// 页面为纯 HTML 与 CSS，连离线脚本也不需要。
const koi = `<svg viewBox="0 0 405 200" fill="none" aria-hidden="true">
<defs><linearGradient id="pearl" x2="0" y2="1"><stop stop-color="#fffdf2"/><stop offset=".65" stop-color="#fff9e5"/><stop offset="1" stop-color="#ffd3b9"/></linearGradient>
<linearGradient id="fire" x2=".4" y2="1"><stop stop-color="#ffb251"/><stop offset="1" stop-color="#f05030"/></linearGradient>
<linearGradient id="fin"><stop stop-color="#ff9261"/><stop offset="1" stop-color="#fff9dc"/></linearGradient></defs>
<g transform="rotate(-16 170 117)" stroke="white" stroke-width="1.6" opacity=".78">
<ellipse cx="166" cy="112" rx="99" ry="42"/><ellipse cx="166" cy="112" rx="122" ry="53"/><ellipse cx="166" cy="112" rx="82" ry="35"/>
<ellipse cx="350" cy="101" rx="49" ry="17"/><ellipse cx="350" cy="101" rx="65" ry="24"/></g>
<g transform="translate(96 102) rotate(15)">
<path fill="#19776a" opacity=".12" transform="translate(4 14)" d="M0 0Q28-48 90-42C153-34 176 9 238-25L276-16Q235 0 266 23C187-14 157 20 80 30Q18 47 0 0Z"/>
<path fill="url(#fin)" d="M159-15C213 4 229-58 286-51Q259-17 226-12Q271-14 294 13C240 21 229-6 170 1ZM41-27Q57-76 111-68Q87-49 92-26ZM32 27Q74 69 115 38Q85 32 77 8Z"/>
<path stroke="white" opacity=".8" stroke-width="2" d="M174-6Q239-9 275-43M171-5Q233-18 278 8M44-20Q66-55 100-64M47 28Q70 47 98 39"/>
<path fill="url(#pearl)" d="M0 0C6-32 62-58 113-40Q181-11 206-13L206-6Q163-3 113 18C47 53 1 28 0 0Z"/>
<path fill="url(#fire)" d="M5-6Q13-26 38-31Q61-17 40-8T12 9Q3 6 5-6ZM41 34C43 0 69 13 67-12Q61-24 76-25T95-44L125-34Q99-29 112-13T88 5Q78 33 59 33ZM130-26Q143-27 166-17L174-8Q134 9 141-10Z"/>
<path stroke="#fff" opacity=".6" stroke-width="4" d="M40-26Q85-58 144-23M54 26Q121 5 161-4"/>
<path stroke="#ba6949" d="M36-21Q49-5 39 15M2-5Q-9-5-10-16M1 6Q-8 5-11 13"/>
<g fill="#173e42" stroke="#fff9e7" stroke-width="2"><circle cx="18" cy="-19" r="5"/><circle cx="19" cy="18" r="5"/></g>
<g fill="white"><circle cx="17" cy="-20" r="1.4"/><circle cx="18" cy="17" r="1.4"/></g></g>
<g fill="#fff" opacity=".83"><circle cx="68" cy="94" r="4"/><circle cx="55" cy="84" r="7"/><circle cx="48" cy="54" r="20"/><circle cx="219" cy="25" r="3"/><circle cx="337" cy="62" r="4"/></g>
<path d="M42 49C42 39 59 41 54 51Q53 53 48 56V58M48 64V64.3" stroke="#137d70" stroke-width="3.4" stroke-linecap="round"/>
<path fill="#f89a6a" d="M120 33Q125 27 135 34Q123 42 120 33ZM268 139Q283 145 278 151Q270 154 268 139Z"/>
</svg>`;

const scenes = simulate();
const { version } = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
const html = `<!doctype html>
<html lang="zh-CN"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'">
<title>好奇心与阅历 · 飞鱼 Plus</title>
<style>
*{box-sizing:border-box}body,h1,h2,h3,p,blockquote{margin:0}
body{background:#f3f8f6;color:#173e3b;font:15px/1.75 "Segoe UI","PingFang SC","Microsoft YaHei",sans-serif}
main{max-width:1050px;margin:auto;padding:24px 32px}
header,.name{display:flex;align-items:center;justify-content:space-between;gap:12px}
header{font-size:14px;color:#486b66}header b{font-size:18px;color:#087264}header small{margin:0 .8em;color:#92aaa4}
.hero{display:flex;align-items:center;position:relative;isolation:isolate;margin:20px 0 24px;overflow:hidden;border-radius:24px;padding:32px 4%;background:linear-gradient(103deg,#e4f5ed 20%,#b0e5da)}
svg{position:absolute;right:1%;width:42%;z-index:-1}h1{font:700 clamp(25px,3.65vw,40px)/1.42 "Songti SC","STSong","SimSun",serif;letter-spacing:.02em}
.hero p{color:#14685f;font-size:14px;font-weight:600;margin-bottom:9px}
fieldset{min-width:0;border:0;margin:0;padding:0}legend{font-size:14px;padding:0 0 10px;color:#456963}
input{position:absolute;width:1px;height:1px;opacity:0}
.choices{display:grid;grid-template-columns:repeat(4,1fr);gap:10px}
label{cursor:pointer;display:block;border:1px solid #d3e4df;background:white;border-radius:14px;padding:11px 16px;position:relative}
label span{display:block;font-size:13px;color:#53746e}label b{font-size:16px;font-weight:600}
label:hover{border-color:#159784}
${scenes.map((_,i) => `#s${i}:checked~.choices [for="s${i}"]`).join(',')}{color:white;background:#087568;border-color:#087568}
${scenes.map((_,i) => `#s${i}:checked~.choices [for="s${i}"] span`).join(',')}{color:#d7fbf2}
${scenes.map((_,i) => `#s${i}:focus-visible~.choices [for="s${i}"]`).join(',')}{outline:3px solid #c55e37;outline-offset:3px}
article{display:none;gap:28px 5%;grid-template-columns:1.1fr 1fr;background:white;border:1px solid #dce9e6;border-radius:20px;margin-top:14px;padding:28px 4%}
${scenes.map((_,i) => `#s${i}:checked~.results #scene-${i}`).join(',')}{display:grid}
.status{display:inline-block;color:#087568;background:#e7f7f1;font-size:13px;padding:2px 10px;border-radius:16px;font-weight:600}
h2{font-size:24px;margin:7px 0}p{color:#476561}
.numbers{margin-top:18px}.name{font-size:14px;margin-top:11px}strong{color:#087568;font:600 19px/1.4 "Segoe UI",sans-serif;font-variant-numeric:tabular-nums}
strong small{font-size:12px;font-weight:400;color:#557670}.bar{margin-top:4px;background:#edf4f1;height:8px;border-radius:8px;overflow:hidden}.bar i{display:block;height:100%;background:#108b7b;border-radius:inherit}
.bar:last-child i{background:#eb9865}
section{display:flex;flex-direction:column;gap:14px}h3{font-size:17px;color:#163d39}
blockquote{padding:13px 18px;border-left:3px solid #94cdc0;border-radius:0 12px 12px 0;background:#f3f8f6}
cite,footer,.extra{display:block;font-size:13px;color:#55756e;font-style:normal}cite{margin-top:4px}section footer{margin-top:auto}
main>footer{display:flex;flex-wrap:wrap;justify-content:space-between;gap:6px 12px;margin:18px 2px}
@media(max-width:760px){main{padding:18px}article,.choices{gap:9px}article{grid-template-columns:1fr;gap:26px;padding:20px}
.choices{grid-template-columns:repeat(2,minmax(0,1fr))}label{padding:9px 12px}label b{font-size:14px}.hero{padding:22px 5%;margin:16px 0}svg{width:38%;right:-2%}header{font-size:12px}header b{font-size:15px}}
@media(max-width:520px){.hero{padding-bottom:76px}svg{width:194px;right:1%;bottom:-8px}.hero p{font-size:13px}h1{font-size:clamp(19px,5.6vw,26px)}header small{margin:0 4px}h2{font-size:21px}}
</style></head>
<body><main>
<header><span><b>飞鱼 Plus</b><small>/</small>好奇心与阅历</span><span>离线演示</span></header>
<div class="hero"><div><p>她刷视频时想到的一个问题</p><h1>${escape(scenes[0].q.question).replace('，','，<br>')}</h1></div>${koi}</div>
<fieldset><legend>选一种发展，看看她还惦不惦记。</legend>
${scenes.map((s,i) => `<input type="radio" name="scene" id="s${i}" aria-controls="scene-${i}"${i === 0 ? ' checked' : ''}>`).join('')}
<div class="choices">${scenes.map((s,i) => `<label for="s${i}"><span>${escape(s.label)}</span><b>${escape(s.title)}</b></label>`).join('')}</div>
<div class="results" aria-live="polite">${scenes.map(scene).join('')}</div></fieldset>
<footer><span>分数由飞鱼根据模拟记录计算。切换情节不会联网或修改你的数据。</span><span>飞鱼 Plus · ${escape(version)}</span></footer>
</main></body></html>`;

assert.equal(html.match(/<article /g).length, scenes.length);
assert.doesNotMatch(html, /<script|https?:|\s(?:src|href)=/i);
const file = new URL('../好奇心与阅历.html', import.meta.url);
writeFileSync(file, html, 'utf8');
assert.equal(readFileSync(file, 'utf8'), html);
for (const s of scenes) console.log(s.title, state[s.q.status], '好奇度', s.q.score, '兴趣', s.interest, '摘录', s.experiences.length);
