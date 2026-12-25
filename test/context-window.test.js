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
