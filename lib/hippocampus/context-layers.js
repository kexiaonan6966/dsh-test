// 计入最终展示的换行、分组标题与引用标记。绝不把字符数当作宿主实测 token。
const ranges = { budget:[3000,500,6000], keepTurns:[8,0,16], briefItems:[4,0,8], coldHours:[24,1,72] };
export function layerSettings(raw, strict = false) {
  const settings = {};
  if (strict && (!raw || typeof raw !== 'object' || Array.isArray(raw) ||
      Object.keys(raw).some(k => !Object.hasOwn(ranges,k)))) throw new Error('请提交完整的分层设置');
  for (const [name,[fallback,min,max]] of Object.entries(ranges)) {
    const n = raw?.[name];
    const valid = Number.isSafeInteger(n) && n >= min && n <= max;
    if (strict && !valid) throw new Error('分层设置需填写范围内的整数');
    settings[name] = valid ? n : fallback;
  }
  return settings;
}
const flat = s => String(s ?? '').replace(/[\s\x00-\x1f]+/gu,' ').trim();
const clip = (s,n) => s.length <= n ? s : s.slice(0,n-1).replace(/[\uD800-\uDBFF]$/u,'') + '…';
const title = name => name ? '[关于 ' + clip(flat(name),26) + ' 的记忆]' : '[相关记忆]';

// 先按层竞争空间，再按上下文顺序排版。未展示的记录不会影响权重或成为联想依据。
export function assembleLayers({ settings, window, plans, hint = '', group = [], backlog = [], reason }) {
  const budget = settings.budget;
  const counts = { recentLines:0,brief:0,direct:0,handoff:0,recent:0,connect:0,suggestion:0,group:0 };
  const lines = [];
  const selected = [];
  const ids = new Set(), contents = new Set();
  const offered = plans.flatMap(({plan, name}, speaker) =>
    plan.items.map(item => ({...item, speaker, name})));
  const direct = offered.filter(x => x.layer === 'direct');
  const who = new Set();
  const cost = (n, lines) => lines.join('\n').length + Number(n > 0 && lines.length > 0);
  const header = item => title(item.name) + (who.size ? '' : hint);
  // 直接命中和交接均有机会入选，某层没有内容时让出额度。
  const priority = direct[0] ?? offered.find(x => x.layer === 'handoff');
  const reserve = priority ? Math.min(Math.floor(budget * .55),cost(1,[header(priority),priority.line])) : 0;
  let snap = window;
  if (window?.fit && window.spent > budget-reserve) snap = window.fit(budget-reserve);
  if (snap?.lines?.length && snap.spent <= budget-reserve) {
    lines.push(...snap.lines);
    counts.recentLines = snap.recentLines.length;
    counts.brief = snap.brief.length;
  }
  let spent = lines.join('\n').length;
  let truncated = !!snap?.truncated || plans.some(p => p.plan.truncated);
  for (const layer of ['direct','handoff','recent','connect','suggestion']) {
    for (const item of offered) {
      if (item.layer !== layer || ids.has(item.id) || contents.has(flat(item.text))) continue;
      if ((layer === 'connect' || layer === 'suggestion') &&
          !selected.some(s => s.layer === 'direct' && s.id === item.viaId && s.speaker === item.speaker)) continue;
      const add = who.has(item.speaker) ? [item.line] : [header(item),item.line];
      const size = cost(spent,add);
      if (spent + size > budget) { truncated = true; continue; }
      spent += size;
      who.add(item.speaker);
      selected.push(item);
      counts[layer]++;
      ids.add(item.id);
      contents.add(flat(item.text));
    }
  }
  for (const speaker of who) {
    const list = selected.filter(s => s.speaker === speaker);
    lines.push(title(list[0].name) + (speaker === who.values().next().value ? hint : ''), ...list.map(i=>i.line));
  }
  function addGroup(label, entries, max, latestFirst) {
    const picked = [];
    for (const value of entries) {
      const text = flat(value);
      if (!text || contents.has(text)) continue;
      if (picked.length >= max) { truncated = true; break; }
      const line = '- ' + clip(text,150);
      const size = cost(spent,picked.length ? [line] : [label,line]);
      if (spent+size > budget) { truncated = true; continue; }
      spent += size;
      if (line.length < text.length+2) truncated = true;
      counts.group++;
      contents.add(text);
      picked.push(line);
    }
    if (picked.length) lines.push(label,...(latestFirst ? picked.reverse() : picked));
  }
  // 群内新消息优先于旧群记忆。只读本群，防止旁听记录无限增长。
  addGroup('[刚才群里在聊（没叫你，只作参考）]',backlog.slice(-11).reverse(),10,true);
  addGroup('[本群近期]',group.filter(g=>!ids.has(g.id)).map(g=>g.content),3,false);
  return { lines, selected, fitted:snap, stats:{reason, budget, spent, truncated, counts} };
}
