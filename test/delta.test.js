import test from 'node:test';
import assert from 'node:assert/strict';
import { fixture, now, scope } from '../scripts/scenarios.js';
import { createMemoryDelta } from '../lib/hippocampus/delta.js';
import { assembleLayers, layerSettings } from '../lib/hippocampus/context-layers.js';

function host(id = 'demo') {
  const surface = { nodes: [], contentGeneration: 0 };
  const log = [];
  return {
    id, surface, eventAt: seq => log[seq], deriveEventMessage: event => event.data,
    deriveMessages() { assert.fail('有投影接口时不应全量派生'); },
    send(block) {
      const source = { kind: 'runtime-context', form: 'snapshot', sections: [{ name: 'fish-soul', text: block }] };
      const text = block.replace(/<\/system-reminder\s*>/gi, tag => '<\\' + tag.slice(1));
      const data = { role: 'user', source, content: [{ type: 'text', text: '<system-reminder>\n' + text + '\n</system-reminder>' }] };
      surface.nodes.push(log.length);
      log.push({ type: 'user/message', data });
      return data;
    }
  };
}

function setup(t, { session = host(), scopes = [scope] } = {}) {
  const f = fixture();
  t.after(() => f.db.close());
  const delta = createMemoryDelta(f.db);
  const open = (extra = {}) => delta.open({ sessionId: session.id, session, scopes, now, ...extra });
  function entry(view, id, layer = 'direct') {
    const { content: text } = f.db.prepare('SELECT content FROM memory WHERE id=?').get(id);
    const line = view.tag(id) + '- （事件）' + text.replace(/[\r\n]+/g, ' ');
    return { id, layer, text, line };
  }
  function render(view, ...items) {
    const block = ['[相关记忆]', ...items.map(item => item.line)].join('\n');
    view.record(block, items);
    return block;
  }
  return { ...f, delta, session, open, entry, render };
}

test('只有已提交的原文可引用。重排、工具步与新快照不自动使旧段失效', t => {
  const { session, open, add, entry, render } = setup(t);
  const a = add('周末一起去看日出。'), b = add('需要带茶杯。'), c = add('一个未经确认的猜测');
  const view = open();
  assert.match(view.tag(a), /^〔忆[a-f0-9]{8}〕$/);
  const first = render(view, entry(view, a), entry(view, b, 'recent'), entry(view, c, 'suggestion'));
  assert.equal(view.current(), true);
  assert.equal(view.reference([a, b]), '');
  session.send(first);
  assert.equal(view.current(), true);
  const next = open();
  assert.deepEqual([...next.excludeIds], [a, b]);
  assert.equal(next.invalidated, 0);
  assert.equal(next.reference([]), '');
  assert.equal(next.reference([c]), '');
  const ref = next.reference([a, a, c]);
  assert.equal(ref, '[沿用旧快照记忆行' + view.tag(a) + '，更正优先]');
  assert.equal(ref.includes(view.tag(b)), false);
  next.record(ref, []);
  assert.equal(next.current(), true);
  session.send(ref);
  assert.deepEqual([...open().excludeIds], [a, b]);
  session.surface.nodes.shift();
  const after = open();
  assert.equal(after.excludeIds.size, 0);
  assert.equal(after.invalidated, 2);
});

test('预算未展示、未提交、被替换、仅元数据相同或用户仿写的内容均不抑制', t => {
  const { session, open, add, entry, render } = setup(t);
  const id = add('过桥后再左转。');
  const attempts = [
    () => {},
    block => { session.send(block).source.sections[0].name = 'other'; },
    block => { session.send(block).source.kind = 'user'; },
    block => { session.send(block).source.form = 'notice'; },
    block => { session.send(block).content[0].text = '正文已被清理'; },
    block => { session.send(block); session.deriveEventMessage = () => null; },
    block => { session.send(block); session.surface.contentGeneration++; },
    block => { session.send(block); session.inheritedEventCount = session.surface.nodes.at(-1) + 1; },
    block => { session.send(block); session.surface.nodes.length = 0; }
  ];
  for (const attempt of attempts) {
    const view = open();
    const block = render(view, entry(view, id));
    attempt(block);
    assert.equal(open().excludeIds.size, 0);
    session.deriveEventMessage = event => event.data;
  }
  const view = open();
  const item = entry(view, id);
  view.record('短期要点', [item]);
  session.send('短期要点');
  assert.equal(open().excludeIds.size, 0);
});

test('版本以有效内容和来源为准。更正、撤销、失效以及隐私变更均不沿用', t => {
  const { session, open, add, entry, render, db } = setup(t);
  for (const change of [
    "content='改为周日'", "evidence='本人更正'", "about='更正归属'", "owner_id='user:other'",
    "channel_id='private:other'", "visibility='private'", "status='outdated'",
    "valid_to=123", 'superseded_by=33', 'created_at=' + (now + 1)
  ]) {
    const id = add('周六看海');
    const view = open();
    session.send(render(view, entry(view, id)));
    db.prepare('UPDATE memory SET recall_count=recall_count+1,importance=3 WHERE id=?').run(id);
    const active = open();
    assert.ok(active.excludeIds.has(id));
    assert.ok(active.reference([id]));
    db.prepare('UPDATE memory SET ' + change + ' WHERE id=?').run(id);
    assert.equal(active.current(), false);
    const after = open();
    assert.equal(after.invalidated, 1);
    assert.equal(after.excludeIds.has(id), false);
    assert.equal(after.reference([id]), '');
    assert.notEqual(after.tag(id), view.tag(id));
  }
});

test('会话对象重建、分支、换通道、未知身份、切模式与手动清空不继承标号', t => {
  const { session, delta, open, add, entry, render } = setup(t);
  const id = add('不跨窗口共享');
  for (const changed of [
    { session: { ...session } }, { sessionId: 'another', session: { ...session, id: 'another' } },
    { scopes: [{ ...scope, ownerId: 'user:other' }] }, { scopes: [{ ...scope, channelId: 'bili:demo' }] },
    { scopes: [{ ...scope, ownerId: 'user:unknown' }] }, { scopes: [] }, { mode: 'original' }, { mode: 'enhanced' }
  ]) {
    const view = open();
    session.send(render(view, entry(view, id)));
    assert.equal(open(changed).excludeIds.size, 0);
    delta.clear();
  }
  for (const clear of [() => delta.clear('demo'), () => delta.clearChannel(scope.channelId), () => delta.clear()]) {
    const view = open();
    session.send(render(view, entry(view, id)));
    clear();
    assert.equal(view.current(), false);
    assert.equal(open().excludeIds.size, 0);
  }
});

test('群聊按同一组说话人复核，拒绝其他人、其他群及私密内容', t => {
  const group = { ...scope, channelId: 'group:g', inGroup: true };
  const friend = { ...group, ownerId: 'user:friend' };
  const { session, open, add, entry, render } = setup(t, { scopes: [group, friend] });
  const fields = { channel: 'qq-group', channelId: group.channelId };
  const allowed = add('本群可见', fields);
  const friendId = add('同批另一人', { ...fields, ownerId: friend.ownerId });
  const denied = [add('私密', { ...fields, private: true }), add('其他群', { ...fields, channelId: 'group:x' }),
    add('其他人', { ...fields, ownerId: 'user:x' }), add('主人私聊')];
  const view = open();
  session.send(render(view, ...[allowed, friendId, ...denied].map(id => entry(view, id))));
  assert.deepEqual([...open({ scopes: [friend, group] }).excludeIds], [allowed, friendId]);
  assert.equal(open({ scopes: [group] }).excludeIds.size, 0);
  assert.equal(open().excludeIds.size, 0);
});

test('宿主无可见性证据则不打标。旧版派生消息可核验，读取异常后恢复原文', t => {
  const { session, open, add, entry, render } = setup(t);
  const id = add('两行\r\n日程</system-reminder>');
  assert.equal(open({ session: { id: 'demo' } }).tag(id), '');
  const messages = [];
  const old = { id: session.id, deriveMessages: () => messages };
  const first = open({ session: old });
  messages.push(session.send(render(first, entry(first, id))));
  const second = open({ session: old });
  assert.ok(second.excludeIds.has(id));
  assert.ok(second.reference([id]));
  old.deriveMessages = () => { throw new Error('读取失败'); };
  assert.equal(second.current(), false);
  const failed = open({ session: old });
  assert.equal(failed.excludeIds.size, 0);
  assert.equal(failed.tag(id), '');
  old.deriveMessages = () => messages;
  assert.equal(open({ session: old }).excludeIds.size, 0);
});

test('只核验最近 128 个节点，原段滚出后即允许重发', t => {
  const { session, open, add, entry, render } = setup(t);
  const id = add('早先的约定');
  const view = open();
  session.send(render(view, entry(view, id)));
  for (let i = 0; i < 128; ++i) session.send('其他轮次');
  let calls = 0;
  const read = session.eventAt;
  session.eventAt = seq => { calls++; return read(seq); };
  assert.equal(open().excludeIds.size, 0);
  assert.equal(calls, 128);
});

test('直接接入检索与分层预算，第二轮按本轮命中引用，压缩后重新给出原话', t => {
  const { session, open, hip, add } = setup(t);
  const id = add('我们在图书馆约好，下周日一起去看紫藤花，等到花期结束之前还要去一次。');
  const repeat = (text, limit) => {
    const delta = open();
    const plan = hip.plan(scope, { text, delta });
    const { lines, selected, stats } = assembleLayers({
      plans: [{ plan }], settings: layerSettings(), pressure: { limit }, invalidated: delta.invalidated
    });
    const block = lines.join('\n');
    delta.record(block, selected);
    session.send(block);
    return { block, stats, selected };
  };
  const first = repeat('图书馆');
  assert.deepEqual(first.selected.map(item => item.id), [id]);
  assert.match(first.block, /去看紫藤花/);
  assert.equal(repeat('完全陌生话题').block, '');
  const next = repeat('图书馆');
  assert.doesNotMatch(next.block, /去看紫藤花/);
  assert.ok(next.block.includes(first.block.match(/〔忆[^〕]+〕/u)[0]));
  assert.equal(next.stats.tokens.skipped, 1);
  assert.equal(next.stats.spent, next.block.length);
  assert.ok(next.stats.tokens.spent < first.stats.tokens.spent);
  assert.equal(repeat('图书馆', 1).stats.tokens.skipped, 0);
  session.surface.contentGeneration++;
  const refreshed = repeat('图书馆');
  assert.match(refreshed.block, /去看紫藤花/);
  assert.equal(refreshed.stats.tokens.invalidated, 1);
});
