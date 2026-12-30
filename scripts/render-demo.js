// Build a self-contained report. All case content is escaped HTML, never executable JS.
const escape = value => String(value ?? '').replace(/[&<>"']/g, ch => ({
  '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;'
})[ch]);

const modes = [
  ['original', '原始模式', '原有排序和小结，限定当前聊天'],
  ['hybrid', '混合模式', '最多补一条手动确认或有证据的关联'],
  ['enhanced', '增强模式', '最多补两条，其中弱联想最多一条']
];
const layers = new Map([
  ['direct', '直接匹配'], ['episode', '聊天小结'], ['handoff', '会话交接'],
  ['brief', '较早要点'], ['quote', '近期原话'], ['recent', '最近重要'], ['connect', '已确认关联'], ['suggestion', '可能相关']
]);

const relationLabels = new Map([['goal','相关目标'],['event','相关事件'],['promise','相关约定'],['status','状态更新']]);
function entry({ layer, id, text, viaId, basis, relation, bridgeId }) {
  const tag = basis === 'two_hop' ? '两跳 · 未确认' : basis === 'topic' ? '同主题 · 未确认' :
    basis === 'topic_text' ? '自动 · ' + (relationLabels.get(relation) ?? '主题与正文') :
    basis === 'utterance' ? '同句提及' : layers.get(layer) ?? '记忆';
  const via = viaId == null ? '' : `<span class="via">#${escape(viaId)} → ${bridgeId ? '#'+escape(bridgeId)+' → ' : ''}</span>`;
  return `<li><button type="button" class="memory ${layers.has(layer) ? layer : ''}"
    data-id="${escape(id)}" aria-pressed="false">
    <span class="meta"><span class="tag">${tag}</span><span class="path">${via}#${escape(id)}</span></span>
    <span class="text">${escape(text)}</span>
  </button></li>`;
}

function scenario(item, i) {
  const columns = modes.map(([mode, title, hint]) => {
    const rows = item.modes[mode] ?? [];
    return `<article class="${mode}">
      <header><h3>${title}</h3><span>${rows.length} 条</span></header>
      <p class="hint">${hint}</p>
      ${rows.length ? `<ol>${rows.map(entry).join('')}</ol>` : '<p class="empty">这次没有选中记忆</p>'}
    </article>`;
  }).join('');
  return `<section class="scenario" id="case-${i}" aria-label="${escape(item.title)}">
    <h2 class="fallback">${escape(item.title)}</h2>
    <div class="prompt"><span>你说</span><div><h2>${escape(item.query)}</h2>
      ${item.note ? `<p>${escape(item.note)}</p>` : ''}</div></div>
    <div class="grid">${columns}</div>
  </section>`;
}

const koi = `<svg aria-hidden="true" viewBox="0 0 330 138" width="330" height="138" fill="none">
  <g stroke="#97bfb5" stroke-width="1.2">
    <ellipse cx="175" cy="83" rx="121" ry="36" transform="rotate(-9 175 83)" opacity=".35"/>
    <ellipse cx="175" cy="83" rx="95" ry="27" transform="rotate(-9 175 83)" opacity=".65"/>
    <circle cx="65" cy="65" r="4"/><circle cx="46" cy="47" r="7"/><circle cx="64" cy="29" r="2" fill="#97bfb5"/>
  </g>
  <g transform="translate(12 -4) rotate(-13 160 70)">
    <path fill="#eca167" d="M202 89 Q239 65 288 63 Q277 81 248 89 Q275 100 277 122 Q232 112 202 89"/>
    <path fill="#d97143" d="M153 57 Q156 32 193 33 L175 68 M124 90 Q132 121 163 123 L154 96"/>
    <path fill="#fffdf6" stroke="#e7d9be" d="M80 63 Q99 36 140 47 C181 52 191 85 233 85 Q195 102 152 97 Q107 94 80 73 Q75 68 80 63Z"/>
    <path fill="#e87b43" d="M83 60 Q107 35 146 48 Q128 53 125 71 Q109 85 94 71Z M153 50 Q172 57 190 70 Q193 90 165 88 Q149 74 153 50Z M197 76 Q215 85 233 85 Q215 93 198 94 Q203 86 197 76Z"/>
    <path fill="#1d504b" d="M138 62 Q149 62 150 77 Q142 86 127 80Z M173 88 Q188 89 190 96 L162 96Z"/>
    <circle cx="95" cy="62" r="3.6" fill="#173e3a"/><circle cx="94" cy="61" r="1.2" fill="white"/>
    <path d="M110 58 Q121 76 109 83 M228 88 L264 76 M228 90 L264 108" stroke="#b1502a" opacity=".65"/>
  </g>
</svg>`;

const css = `
*{box-sizing:border-box}
:root{font:16px/1.65 "PingFang SC","Microsoft YaHei",system-ui,sans-serif;color:#223e3b;background:#faf8f1;--ink:#154e47;--muted:#586a67;--line:#d8dfd6}
body,h1,h2,h3,p,ol,fieldset{margin:0}
body{background:radial-gradient(ellipse at 90% 0,#e8f3eb,transparent 36rem);min-height:100vh}
main{width:min(1160px,92%);margin:auto;padding:25px 0 34px}
.top,.brand,.hero,header,.meta,.guide{display:flex;align-items:center;justify-content:space-between;gap:10px}
.top{font-size:13px;flex-wrap:wrap}
.brand{font-size:16px;font-weight:700;letter-spacing:.04em}
.brand svg{width:32px;height:32px}
.version,.path,.num{font:13px/1.5 ui-monospace,Consolas,monospace;letter-spacing:0;color:var(--muted)}
.offline{color:var(--ink);font-weight:600;display:flex;align-items:center;gap:8px}
.offline:before{content:"";background:#388570;border-radius:50%;width:8px;height:8px}
.hero{margin:18px 0 14px}
.hero svg{width:28%;max-width:330px;height:auto;flex:none}
h1{font:700 clamp(25px,3.4vw,42px)/1.4 "Songti SC","STSong","SimSun",serif;color:#133d39}
.hero p{color:var(--muted);font-size:15px;margin-top:8px}
fieldset{display:none;border:0;padding:0;min-width:0;flex-wrap:wrap;gap:7px}
.ready fieldset{display:flex}
legend,.sr{position:absolute;width:1px;height:1px;overflow:hidden;clip-path:inset(50%);white-space:nowrap}
label{max-width:100%;cursor:pointer;position:relative}
label span{display:flex;align-items:center;gap:9px;border:1px solid var(--line);padding:8px 15px;border-radius:9px;background:#fffdf8;font-size:15px;overflow-wrap:anywhere}
label:hover span{border-color:var(--ink)}
input:checked+span{color:white;background:var(--ink);border-color:var(--ink)}
input:checked+span .num{color:#afe0d1}
input:focus-visible+span,button:focus-visible{outline:3px solid #ae5328;outline-offset:3px}
.prompt{display:flex;gap:16px;align-items:baseline;margin:18px 0;padding:19px 24px;background:#e7f0e9;border-radius:14px;overflow-wrap:anywhere}
.prompt>span{color:var(--ink);font-size:14px;flex:none}
.prompt h2{font-size:21px;line-height:1.5}
.prompt p{color:#405c55;font-size:15px;margin-top:4px}
.grid{display:grid;grid-template-columns:repeat(3,minmax(0,1fr));gap:16px}
article{border-radius:16px;background:#fffefa;border:1px solid #dfe3d9;padding:20px;--tone:#526477;--light:#edf1f4}
.hybrid{--tone:#21665f;--light:#e4f3ea}
.enhanced{--tone:#9b481d;--light:#fcebdc}
header h3{font-size:19px;display:flex;align-items:center;gap:10px}
header h3:before{content:"";width:5px;height:18px;border-radius:5px;background:var(--tone)}
header>span{font-size:13px;color:var(--tone);background:var(--light);border-radius:7px;padding:2px 9px}
.hint,.empty,.guide,footer{color:var(--muted);font-size:14px}
.hint{margin:3px 0 14px}
.empty{text-align:center;padding:25px 0;border-top:1px solid var(--line)}
ol{list-style:none;padding:0;display:grid;gap:10px}
.memory{width:100%;font:inherit;color:inherit;text-align:left;border:1px solid #e6e7e0;border-radius:11px;padding:13px 14px;background:#fbfaf6;display:block}
.ready .memory{cursor:pointer}
.ready .memory:hover{border-color:#8ba59d}
.tag{font-size:13px;color:#4b605e;font-weight:600}
.tag:before{content:"";display:inline-block;margin-right:7px;border-radius:50%;width:7px;height:7px;background:currentColor}
.connect,.suggestion{background:#fff5e9;border-color:#f2dec7}
.suggestion{border-style:dashed}
.connect .tag,.suggestion .tag{color:#924518}
.brief .tag,.quote .tag,.handoff .tag,.recent .tag{color:#176c5f}
.text{margin-top:6px;display:block;white-space:pre-wrap;overflow-wrap:anywhere;font-size:15px}
.path{overflow-wrap:anywhere;text-align:right}
.via{color:#924518}
.memory[aria-pressed="true"]{outline:2px solid var(--ink);outline-offset:-2px;background:#ecf6ed}
.memory[aria-pressed="true"]:focus-visible{box-shadow:0 0 0 3px #f6cbaa}
.guide{margin:15px 0;flex-wrap:wrap}
.interactive,.ready .fallback{display:none}
.ready .interactive{display:block}
.fallback{font-size:17px;margin-top:20px}
footer{border-top:1px solid var(--line);padding-top:14px}
footer strong{color:#304e49}
@media(max-width:850px){
  main{max-width:680px;padding-top:18px}
  .grid{grid-template-columns:1fr;gap:12px}
  .hero svg{width:24%}
  .prompt{padding:16px;gap:10px}
  article{padding:15px}
  .hero{margin:24px 0}
}
@media(max-width:560px){
  .hero svg,.version{display:none}
  .hero p,.prompt p,.hint{font-size:14px}
  label span{font-size:14px;gap:5px;padding:8px 11px}
  .prompt{display:block}
  .prompt h2{font-size:18px}
}
@media print{
  body{background:white}
  main{width:100%;padding:0}
  .ready .fallback,.scenario[hidden]{display:block}
  .ready fieldset,.hero svg,.ready .interactive{display:none}
  .grid{grid-template-columns:repeat(3,minmax(0,1fr));gap:6px}
  article{padding:7px}
  .memory{break-inside:avoid;padding:7px}
  .text,.hint,.guide{font-size:12px}
  .scenario+.scenario{break-before:page}
}`;

function controls() {
  const all = selector => [...document.querySelectorAll(selector)];
  const cases = all('.scenario');
  const status = document.querySelector('[role=status]');
  function show(i) {
    cases.forEach((block, n) => {
      block.hidden = i !== n;
      for (const b of block.querySelectorAll('.memory')) b.setAttribute('aria-pressed', 'false');
    });
    status.textContent = cases[i].querySelector('.prompt h2').textContent;
  }
  for (const radio of all('input[name=scenario]')) {
    radio.addEventListener('change', () => show(Number(radio.value)));
    if (radio.checked) show(Number(radio.value));
  }
  for (const row of all('.memory')) {
    row.addEventListener('click', () => {
      const id = row.dataset.id;
      const on = row.getAttribute('aria-pressed') !== 'true';
      let count = 0;
      for (const b of row.closest('.scenario').querySelectorAll('.memory')) {
        const match = on && b.dataset.id === id;
        if (match) count++;
        b.setAttribute('aria-pressed', String(match));
      }
      status.textContent = on ? '已标出记忆 #' + id + '，共 ' + count + ' 处' : '已取消标记';
    });
  }
  document.body.classList.add('ready');
}

export function renderDemo({ version, cases }) {
  const first = Math.max(0,cases.findIndex(c=>c.title==='终于结束了'));
  const tabs = cases.map((item, i) => `<label>
    <input class="sr" type="radio" name="scenario" value="${i}" aria-controls="case-${i}" ${i === first ? 'checked' : ''}>
    <span><b class="num">${String(i + 1).padStart(2, '0')}</b>${escape(item.title)}</span>
  </label>`).join('');
  return `<!doctype html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; base-uri 'none'; form-action 'none'">
  <title>飞鱼 · 记忆模式对比</title>
  <style>${css}</style>
</head>
<body>
<main>
  <div class="top">
    <div class="brand">
      <svg aria-hidden="true" viewBox="0 0 36 36" fill="none"><rect width="36" height="36" rx="11" fill="#154e47"/>
      <path d="M6 18Q14 7 24 17L30 12L29 24L24 19Q14 29 6 18" fill="#ffe3b9"/><circle cx="12" cy="17" r="1.4" fill="#154e47"/>
      <circle cx="8" cy="10" r="2" fill="#f18b56"/></svg>
      飞鱼 · 记忆实验室 <span class="version">v${escape(version)}</span>
    </div>
    <span class="offline">独立离线演示</span>
  </div>
  <div class="hero"><div><h1>同一句话，鱼会想起什么？</h1>
    <p>用虚构的对话和记忆，对比三种模式选出的记录。演示没有接入你的鱼，也没有生成聊天回复。</p>
  </div>${koi}</div>
  <fieldset><legend>选择对话场景</legend>${tabs}</fieldset>
  <span class="sr" role="status" aria-live="polite"></span>
  ${cases.map(scenario).join('') || '<p>还没有可展示的场景。</p>'}
  <div class="guide"><span class="interactive">选中一条记忆，可在各模式中同时标出它。再次点击即可取消。</span>
  <span>箭头从触发联想的记忆指向关联记录。</span></div>
  <footer><strong>怎么看联想？</strong>实线卡片显示直接命中和强关联。虚线卡片是本轮的弱联想，不用它断定事实或主动提起。两跳默认关闭，只有最后一个场景开启。任何关联都不表示因果关系。</footer>
</main>
<script>(${controls.toString()})();</script>
</body>
</html>`;
}
