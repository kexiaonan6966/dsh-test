import test from 'node:test';
import assert from 'node:assert/strict';
import { assembleLayers, layerSettings } from '../lib/hippocampus/context-layers.js';
import { estimateTokens } from '../lib/hippocampus/token-budget.js';

const item = (id, layer, line, viaId = null) => ({ id, layer, line, text:line, viaId });
const plan = (name, ...items) => ({ name, plan:{ items } });
const ids = result => result.selected.map(row => row.id);
function assemble(plans, tokens, extra = {}) {
  const result = assembleLayers({ settings:layerSettings(), plans, tokens, ...extra });
  const { lines, stats } = result;
  assert.equal(stats.spent, lines.join('\n').length);
  assert.equal(stats.tokens.spent, estimateTokens(lines.join('\n')));
  assert.ok(stats.tokens.spent <= stats.tokens.limit);
  return result;
}

test('跨说话人先选强关联，总共最多两条，弱联想至多一条', () => {
  const a = plan('甲', item(1,'direct','备考'), item(2,'suggestion','熬夜',1));
  const b = plan('乙', item(3,'direct','旅行'), item(4,'suggestion','露营',3));
  const c = plan('丙', item(5,'direct','聚会'), item(6,'connect','聚会时间',5));
  const d = plan('丁', item(7,'direct','工作'), item(8,'connect','工作进度',7));
  assert.deepEqual(ids(assemble([a,b])), [1,3,2]);
  assert.deepEqual(ids(assemble([a,b,c])), [1,3,5,6,2]);
  const all = assemble([a,b,c,d]);
  assert.deepEqual(ids(all), [1,3,5,7,6,8]);
  assert.equal(all.stats.truncated, true);
});

test('关联和候选的换行、正文共用硬上限，其他层有余量也不能超出', () => {
  const plans = [plan('甲', item(1,'direct','考试'), item(2,'suggestion','🐟',1)),
    plan('乙', item(3,'direct','约定'), item(4,'connect','周五复习',3))];
  const strong = estimateTokens('\n周五复习');
  const both = strong + estimateTokens('\n🐟');
  for (const [connect, expected, spent] of [
    [0,[1,3],0], [strong,[1,3,4],strong], [both-1,[1,3,4],strong], [both,[1,3,4,2],both]
  ]) {
    const result = assemble(plans, {connect});
    assert.deepEqual(ids(result), expected);
    assert.equal(result.stats.tokens.byLayer.connect, spent);
  }
});

test('本轮直接命中需要借额时，联想不能先占位置', () => {
  const first = item(1,'direct','复习');
  const next = item(2,'direct','考试时间已确定');
  const base = assemble([plan('甲', first, next)], {direct:1});
  const result = assemble([plan('甲', first, item(3,'connect','周六',1), next)],
    {direct:1, connect:500}, {pressure:{limit:base.stats.tokens.spent}});
  assert.deepEqual(ids(result), [1,2]);
  assert.equal(result.stats.tokens.byLayer.connect, 0);
});

test('两跳依赖同一说话人的直接命中，不能借用中间联想或从群近期绕过', () => {
  const plans = [plan('甲', item(1,'direct','旅行'), item(2,'connect','露营',1),
    item(3,'suggestion','绕过根节点',2)),
    plan('乙', item(4,'direct','计划'), item(5,'suggestion','借用别人的依据',1),
      item(6,'suggestion','可能和考试有关',4))];
  const group = [{id:3,content:'没有直接依据'}, {id:5,content:'跨人'}];
  assert.deepEqual(ids(assemble(plans, {}, {group})), [1,4,2,6]);
  for (const tokens of [{direct:0},{connect:0}]) {
    const result = assemble(plans, tokens, {group});
    assert.equal(result.stats.tokens.byLayer.connect, 0);
    assert.equal(result.stats.counts.group, 0);
  }
});
