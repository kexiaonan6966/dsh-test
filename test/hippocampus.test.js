import test from 'node:test';
import assert from 'node:assert/strict';
import { clock, fixture, scope, scenarios, now } from '../scripts/scenarios.js';
import { createHippocampus, parseMode } from '../lib/hippocampus/index.js';
import { previewModes } from '../lib/hippocampus/preview.js';
import { setProfile } from '../lib/db.js';
import { buildPersonLines } from '../lib/routes.js';
import { renderDemo } from '../scripts/render-demo.js';

function setup(t) {
  const f = fixture();
  t.after(() => f.db.close());
  return f;
}

test('主索引随原文更正和删除即时生效，USER、SELF、RELATION 分区可追溯', t => {
  const { db, add } = setup(t);
  const id = add('第一次见面', { kind:'event' });
  add('共同经历', { kind:'episode' });
  add('鱼的日记', { kind:'diary', ownerId:'self' });
  add('这次很开心', { kind:'feeling' });
  const rows = () => db.prepare('SELECT section FROM hip_memory_index ORDER BY id').all().map(x => x.section);
  assert.deepEqual(rows(), ['USER','RELATION','SELF','RELATION']);
  db.prepare("UPDATE memory SET status='outdated' WHERE id=?").run(id);
  db.exec('DELETE FROM memory WHERE id=4');
  assert.deepEqual(rows(), ['RELATION','SELF']);
  createHippocampus(db, { clock });
  assert.equal(db.prepare('SELECT COUNT(*) n FROM memory').get().n, 3);
});

test('独立档案保留锁定字段和关系，群聊不携带个人印象', t => {
  const { db, hip } = setup(t);
  setProfile(db, scope.ownerId, { text:'个人称呼', by:'user', locked:true });
  assert.equal(hip.user(scope).profile.locked, true);
  assert.equal(hip.user(scope).person.relation_stage, 'close');
  assert.equal(hip.user({...scope,channelId:'group:7'}), null);
  assert.equal(hip.user({...scope, ownerId:'user:unknown'}), null);
  const lines = buildPersonLines(db, {}, {}, { ...scope, displayName:'主人' }, now, true);
  assert.doesNotMatch(lines.join(''), /个人称呼/);
});

test('未知身份不回忆，私聊、不同会话、其他人的内容不会通过主题或向量泄漏', t => {
  const { hip, add } = setup(t);
  add('橘子 私聊', { private:true });
  add('橘子 别的平台', { channelId:'bili:other' });
  add('橘子 另一位朋友', { ownerId:'user:other' });
  add('橘子 群内私密', { channelId:'group:a', private:true, channel:'qq-group' });
  const allowed = add('橘子 群内公开', { channelId:'group:a', channel:'qq-group' });
  const vec = { ranks:new Map([[1,1],[2,2],[3,3],[4,4]]), vectorizedIds:new Set([1,2,3,4]) };
  for (const mode of ['hybrid','enhanced']) {
    const opts = { mode, text:'橘子', vec };
    assert.deepEqual(hip.plan({...scope, channelId:'group:a'}, opts).directIds, [allowed]);
    assert.deepEqual(hip.plan({...scope, ownerId:'user:unknown'}, opts).items, []);
    assert.deepEqual(hip.plan({...scope, channelId:''}, opts).items, []);
    assert.deepEqual(hip.plan(scope, opts).directIds, [1]);
  }
});

test('共享群聊小结只交接本群，主人的日记不提供给其他人', t => {
  const { hip, add } = setup(t);
  add('月光下的日记', { kind:'diary', channel:'self', channelId:'', ownerId:'self', private:true });
  add('开会小结', { kind:'episode', channel:'qq-group', channelId:'group:a', ownerId:'group:a' });
  const group = { ...scope, channelId:'group:a', inGroup:true };
  hip.capture(group);
  assert.equal(hip.plan(group, {text:'月光'}).items[0].layer, 'handoff');
  assert.deepEqual(hip.plan({...group,channelId:'group:b'}, {text:'月光'}).items, []);
  assert.deepEqual(hip.plan({...scope,ownerId:'user:other'}, {text:'月光'}).items, []);
  assert.deepEqual(hip.plan(scope, {text:'月光'}).directIds, [1]);
});

test('三模式只读对比，直接命中优先，超长关联不得挤走原始命中', t => {
  const { db, hip, add, link } = setup(t);
  const a = add('鸢尾花');
  const b = add('一段非常长的记忆'.repeat(60));
  const c = add('窗边的蓝花盆。');
  link(a,b);
  link(a,c,0.7);
  const before = db.prepare('SELECT total_changes() n').get().n;
  const options = { text:'鸢尾花', config:{ tokenBudget:100 } };
  const modes = previewModes(db, hip, clock, scope, options);
  assert.deepEqual(modes.original.map(m=>m.id), [a]);
  assert.deepEqual(modes.enhanced.map(m=>m.id), [a,c]);
  const plan = hip.plan(scope, {...options,mode:'enhanced'});
  assert.equal(plan.spent, plan.items.map(v=>v.line).join('\n').length);
  assert.equal(plan.truncated, true);
  assert.ok(plan.spent <= 100);
  assert.deepEqual(plan.directIds, [a]);
  assert.deepEqual(hip.plan(scope,{...options,config:{tokenBudget:0}}).items, []);
  assert.equal(db.prepare('SELECT total_changes() n').get().n,before);
});

test('短期上下文支持追问，候选关联不得升星、持久化或多跳传播', t => {
  const { db, hip, add } = setup(t);
  const a = add('相机拍了海边的灯塔。');
  add('海边画了灯塔。');
  const changes = db.prepare('SELECT total_changes() n').get().n;
  const opts = { mode:'enhanced', text:'后来呢', context:['主人：相机'] };
  const rows = hip.plan(scope,opts).items;
  assert.deepEqual(rows.map(x=>x.layer),['direct','suggestion']);
  assert.equal(rows[1].viaId,a);
  assert.match(rows[1].line,/未经确认/);
  assert.equal(db.prepare('SELECT total_changes() n').get().n,changes);
  assert.equal(db.prepare('SELECT COUNT(*) n FROM hip_connect').get().n,0);
  assert.deepEqual(hip.plan(scope, { ...opts, excludeIds:new Set([a]) }).items, []);
});

test('高频称呼不触发自动联想，过期、未来记录和无效模式不进入计划', t => {
  const { add, hip, db } = setup(t);
  add('紫荆花 称呼 测试');
  for (let i = 0; i < 20; i++) add('称呼 测试 记录' + i);
  add('紫荆花 明天', { hours:-12 });
  const id = add('紫荆花 旧记录');
  db.prepare('UPDATE memory SET valid_to=? WHERE id=?').run(now,id);
  assert.deepEqual(hip.plan(scope,{text:'紫荆花',mode:'enhanced'}).items.map(x=>x.id),[1]);
  assert.equal(parseMode(), 'hybrid');
  assert.throws(() => parseMode('custom'));
});

test('九个演示场景取自三种真实检索结果，页面转义文本，未引入外部资源', () => {
  const cases = scenarios();
  assert.deepEqual(cases.map(c=>Object.values(c.modes).map(arr=>arr.length)),[[1,2,3],[2,1,1],[0,1,2],[1,1,2],[2,2,2],[0,0,0],[0,9,9],[1,2,3],[1,2,3]]);
  assert.equal(cases[7].modes.hybrid[1].relation,'goal');
  assert.equal(cases[7].modes.enhanced[2].layer,'suggestion');
  assert.equal(cases[8].modes.enhanced[2].basis,'two_hop');
  assert.match(cases[6].modes.hybrid[0].text,/五点半/);
  assert.doesNotMatch(JSON.stringify(cases[6].modes),/随便聊聊/);
  assert.ok(cases[4].modes.enhanced.every(v => !v.text.includes('北岸')));
  cases[0].query = '<img src="https://invalid.test">';
  const html = renderDemo({version:'test',cases});
  assert.doesNotMatch(html, /<img|<script\s+src|<link\s/i);
  assert.match(html, /&lt;img/);
});
