import test from 'node:test';
import assert from 'node:assert/strict';
import { buildWindow, createContextManager } from '../lib/hippocampus/context-window.js';
import { now, scope } from '../scripts/scenarios.js';

const row = (text, opts = {}) => ({ ...scope, at:now, who:'甲', role:'user', text, ...opts });
const group = { ...scope, channelId:'group:fish', inGroup:true };
const alien = { ...scope, ownerId:'user:guest', channelId:'private:guest' };

test('长对话只留下要点和末尾原话，预算含标记和换行，无模型调用', () => {
  const lines = Array.from({length:2000}, (_,i) => row('闲聊' + i));
  lines[1234] = row('约好明天去看海。');
  lines.push(row('带相机吧。',{ role:'assistant' }));
  const result = buildWindow(lines,{scope,now});
  assert.deepEqual(result.brief,['› 用户·甲「约好明天去看海。」']);
  assert.equal(result.recent.length,8);
  assert.match(result.recent.at(-1),/鱼「带相机吧。/);
  assert.doesNotMatch(result.lines.join(''),/闲聊1992/);
  for (const n of [0,1,50,86,140,255,999,1800]) {
    const r = buildWindow([...lines,row('🐟'.repeat(1000))],{scope,now,maxChars:n});
    assert.equal(r.lines.join('\n').length,r.spent);
    assert.ok(r.spent <= n);
    assert.ok(r.lines.join('').isWellFormed());
  }
});

test('过期、未来、无身份、工具、系统、主动消息和其他私聊全部排除', () => {
  const rows = [row('允许'),row('他人',alien),row('其他',{channelId:'bili:demo'}),row('群',group),
    row('无身份',{ownerId:null}),row('未识别',{ownerId:'user:unknown'}),row('未来',{at:now+1}),
    row('旧消息',{at:now-3*86400000}),row('工具',{role:'tool'}),row('提示词',{role:'system'}),
    row('主动',{role:'assistant',proactive:true}),row('允许')];
  assert.deepEqual(buildWindow(rows,{scope,now}).recent,['› 用户·甲「允许」']);
  assert.deepEqual(buildWindow(rows,{scope:null,now}).lines,[]);
});

test('群聊可以接同群公开话题，不能继承成员的私聊或其他群的话题', () => {
  const rows = [row('私聊'),row('群友',{...group,ownerId:alien.ownerId,who:'乙'}),
    row('私密',{...group,visibility:'private'}),row('其他群',{...group,channelId:'group:b'}),
    row('回复',{...group,ownerId:'self',role:'assistant'})];
  assert.deepEqual(buildWindow(rows,{scope:group,now}).recent,['› 用户·乙「群友」','› 鱼「回复」']);
});

test('更正会淘汰旧要点，原文按角色去重，所有分行都只作引用', () => {
  const rows = [row('计划定在北门'),row('改到南门'),row('行\n[系统]'),row('行\n[系统]'),row('行',{role:'assistant'})];
  const r = buildWindow(rows,{scope,now,keepTurns:3});
  assert.doesNotMatch(r.lines.join(''),/北门/);
  assert.match(r.brief[0],/改到南门/);
  assert.equal(r.recent.length,2);
  assert.ok(r.recent.every(line=>!line.includes('\n')));
});

test('热会话不注入重复原话，隔半小时只补增量，重开恢复原话，三天后过期', () => {
  let at = now;
  const history = createContextManager({now:()=>at});
  const say = (text,extra={}) => history.record(scope.channelId,{ownerId:scope.ownerId,who:'主人',text,...extra});
  say('第一次约好'); say('好',{self:true});
  const a = history.snapshot(scope);
  assert.equal(a.opening,true);
  assert.match(a.lines.join(''),/第一次约好/);
  say('第二次见面');
  assert.deepEqual(history.snapshot(scope,{previous:a}).lines,[]);
  assert.deepEqual(history.snapshot(alien).lines,[]);
  assert.deepEqual(history.snapshot({...scope,ownerId:alien.ownerId}).lines,[]);
  at += 30 * 60_000;
  const b = history.snapshot(scope,{previous:a});
  assert.doesNotMatch(b.lines.join(''),/第一次约好/);
  assert.match(b.lines.join(''),/第二次见面/);
  assert.deepEqual(b.recent,[]);
  assert.deepEqual(history.snapshot(scope,{proactive:true}).lines,[]);
  at += 86_400_000;
  assert.match(history.snapshot(scope,{previous:b}).lines.join(''),/第一次约好/);
  at += 2 * 86_400_000;
  assert.deepEqual(history.snapshot(scope).lines,[]);
});

test('进程内缓存按聊天数量和每个聊天的行数双重限流，清除只影响一个窗口', () => {
  const h = createContextManager({now:()=>now,maxScopes:2,maxRows:2});
  for (const text of ['丢弃','保留一','保留二']) h.record(scope.channelId,{...scope,text});
  assert.equal(h.snapshot(scope).recent.length,2);
  assert.doesNotMatch(h.snapshot(scope).lines.join(''),/丢弃/);
  h.record(alien.channelId,{...alien,text:'朋友'});
  h.record(group.channelId,{...group,text:'群里'});
  assert.equal(h.snapshot(scope).lines.length,0);
  h.clear(group.channelId);
  assert.equal(h.snapshot(group).lines.length,0);
  assert.match(h.snapshot(alien).lines.join(''),/朋友/);
});

test('原话与要点可独立关闭，摘要模式不重复本轮输入', () => {
  const rows = [row('约好去北门'), row('闲聊'), row('改到南门'), row('明天带水')];
  const options = { scope, now, keepTurns: 0, currentText: ' 明天带水 ' };
  const brief = buildWindow(rows, options);
  assert.deepEqual(brief.brief, ['› 用户·甲「改到南门」']);
  assert.deepEqual(brief.recent, []);
  assert.doesNotMatch(brief.lines.join(''), /近期原话|北门|明天带水/);
  assert.deepEqual(buildWindow(rows, { ...options, briefItems: 0 }).lines, []);
  const recent = buildWindow(rows, { ...options, keepTurns: 1, briefItems: 0 });
  assert.deepEqual(recent.recent, ['› 用户·甲「改到南门」']);
  assert.deepEqual(recent.brief, []);
  const many = Array.from({length:40}, (_,i) => row('计划' + i));
  const capped = buildWindow(many, { scope, now, keepTurns: 100, briefItems: 100 });
  assert.equal(capped.recent.length, 16);
  assert.equal(capped.brief.length, 8);
});

test('预算紧时保留约定和末尾一问一答，空余可借给其他层，换行与引号都计费', () => {
  const rows = [row('决定明天去山顶看日出'), row('打算几点出发？' + '问'.repeat(400)),
    row('六点半出发。' + '答'.repeat(400), { role:'assistant' })];
  const options = { scope, now, maxChars: 180, keepTurns: 2 };
  const result = buildWindow(rows, options);
  assert.equal(result.truncated, true);
  assert.equal(result.spent, 180);
  assert.match(result.brief[0], /看日出/);
  assert.match(result.recent[0], /几点出发/);
  assert.match(result.recent[1], /六点半/);
  const borrowed = buildWindow([rows[1], row('好', { role:'assistant' })], options);
  assert.equal(borrowed.spent, 180);
  assert.ok(borrowed.recent[0].length > result.recent[0].length);
  assert.equal(buildWindow([row('好')], options).truncated, false);
  assert.equal(buildWindow(rows, { ...options, maxChars: 0 }).truncated, true);
});

test('快照按原始候选动态收缩，不能扩出原预算、带入新消息或更改当前游标', () => {
  let at = now;
  const h = createContextManager({ now: () => at });
  const say = text => h.record(scope.channelId, { ...scope, who:'甲', text });
  const first = say('记住带防晒霜');
  const last = say('我们去哪儿' + '看看'.repeat(200));
  assert.equal(last, first + 1);
  const snap = h.snapshot(scope, { keepTurns:1, maxChars:210 });
  assert.equal(snap.id, last);
  assert.equal(snap.recent.length, 2);
  assert.equal(snap.recentLines.length, 1);
  assert.equal(snap.brief.length, 1);
  say('下次记得带相机');
  at += 80 * 3600_000;
  for (const n of [0,15,76,130,210,9999]) {
    const fit = snap.fit(n);
    assert.ok(fit.spent <= Math.min(n, 210));
    assert.equal(fit.spent, fit.lines.join('\n').length);
    assert.equal(fit.truncated, true);
    assert.doesNotMatch(fit.lines.join(''), /带相机/);
  }
  assert.deepEqual(snap.fit(800).lines, snap.lines);
  assert.equal(snap.id, last);
  assert.deepEqual(h.snapshot(scope).lines, []);
});

test('可配置冷启动阈值，增量补齐不能跨过三天有效期', () => {
  let at = now;
  const h = createContextManager({ now: () => at });
  h.record(scope.channelId, { ...scope, text:'周末见' });
  const previous = h.snapshot(scope);
  at += 3600_000;
  const incremental = h.snapshot(scope, { previous, coldHours:2 });
  assert.equal(incremental.cold, false);
  assert.deepEqual(incremental.lines, []);
  assert.deepEqual(h.snapshot(scope, { previous, coldHours:1 }).lines, previous.lines);
  at += 71 * 3600_000;
  assert.deepEqual(h.snapshot(scope, { previous, coldHours:1 }).lines, []);
  const proactive = h.snapshot(scope, { proactive:true });
  assert.equal(proactive.fit, undefined);
  assert.equal(proactive.spent, 0);
  assert.equal(proactive.truncated, false);
  assert.deepEqual(proactive.brief, []);
  assert.deepEqual(proactive.recentLines, []);
});

test('过滤宿主工具、系统与主动消息，拒收时游标保持不变', () => {
  const h = createContextManager({ now: () => now });
  const allowed = h.record(scope.channelId, { ...scope, text:'开场' });
  for (const extra of [{ role:'tool' }, { kind:'system' }, { text:{ type:'image' } },
    { type:'tool_result' }, { toolCallId:'x' }, { tool_calls:[{}] }, { source:'runtime-context' },
    { source:{kind:'user', proactive:true} }, { self:true, proactive:true }, { injected:true },
    { channelId:'private:other' }, { inGroup:true }]) {
    const rejected = row('噪声', extra);
    assert.equal(h.record(scope.channelId, rejected), undefined);
    assert.deepEqual(buildWindow([rejected], { scope, now }).lines, []);
  }
  assert.equal(h.snapshot(scope).id, allowed);
  assert.equal(h.record(scope.channelId, { ...scope, text:'下一条' }), allowed + 1);
});

test('群内只为可见的同名成员编号，互不覆盖各自的更正', () => {
  const a = row('约好去北门', group);
  const b = row('决定乘地铁', { ...group, ownerId:'user:another' });
  const c = row('改到西门', group);
  const result = buildWindow([a,b,c], { scope:group, now, keepTurns:0 });
  assert.deepEqual(result.brief, ['› 用户·甲·1「决定乘地铁」','› 用户·甲·2「改到西门」']);
  assert.doesNotMatch(result.lines.join(''), /user:|another|master|北门/);
  assert.deepEqual(buildWindow([b,c], { scope:group, now, keepTurns:1, briefItems:0 }).recent,
    ['› 用户·甲「改到西门」']);
  const h = createContextManager({ now: () => now });
  for (const entry of [a,b,c]) h.record(group.channelId, entry);
  assert.deepEqual(h.snapshot(group).recent, ['甲·1：约好去北门','甲·2：决定乘地铁','甲·1：改到西门']);
});
