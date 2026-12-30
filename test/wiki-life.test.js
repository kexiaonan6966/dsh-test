import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdirSync, mkdtempSync, realpathSync, rmdirSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { getKv, openMemoryDatabase } from '../lib/db.js';
import { insertMemory } from '../lib/soul-memory.js';
import { LifeEngine } from '../lib/life.js';
import { WeeklyCompressor, weekStart } from '../lib/weekly.js';

const now = Date.UTC(2026, 10, 16, 4);
const clock = { now: () => now, getRoleDateParts: () => ({ dateStr:'2026-11-16', hour:12, minute:0 }) };
const ownerId = 'user:alice', channelId = 'private:demo', channel = 'qq-private';

function fixture(t) {
  const db = openMemoryDatabase();
  t.after(() => db.close());
  const setState = (id, eventState) => db.prepare('UPDATE memory SET event_state=? WHERE id=?').run(eventState, id);
  const add = (content, eventState = '', kind = 'event') => {
    const id = insertMemory(db, null, { ownerId, channel, channelId, kind, content }, weekStart(now) - 1000);
    if (eventState) setState(id, eventState);
    return id;
  };
  const pending = id => db.prepare('SELECT * FROM pending WHERE id=?').get(id);
  const remind = id => pending(db.prepare(`INSERT INTO pending
    (owner_id, channel, channel_id, due_at, reason, created_at, memory_id) VALUES (?,?,?,?,?,?,?)`)
    .run(ownerId, channel, channelId, now, '交还借书证', now - 500, id).lastInsertRowid);
  const deps = { db, clock, getConfig: () => ({ proactive: { enabled:false } }) };
  const life = new LifeEngine(deps);
  t.after(() => life.stop());
  return { db, life, add, remind, pending, setState, deps };
}

test('撤销和改期会阻止旧批次投递，发送中的结果也不会把已取消的提醒重新排队或标成已送达', async t => {
  const { db, life, add, remind, pending, setState } = fixture(t);
  const first = add('还书', 'planned');
  const cancelled = remind(first);
  const changed = remind(null);
  setState(first, 'cancelled');
  db.prepare('UPDATE pending SET due_at=? WHERE id=?').run(now + 500, changed.id);
  let calls = 0;
  life.deliver = async () => { calls++; return true; };
  assert.equal(await life.deliverOne(cancelled, now), false);
  assert.equal(await life.deliverOne(changed, now), false);
  assert.equal(calls, 0);
  for (const sent of [true, false]) {
    const id = add('现场还书', 'ongoing');
    const row = remind(id);
    life.deliver = async () => { calls++; setState(id, 'completed'); return sent; };
    await life.deliverOne(row, now);
    assert.equal(pending(row.id).status, 'dropped');
    assert.equal(pending(row.id).attempts, 0);
  }
  assert.equal(calls, 2);
});

test('普通提醒仍正常重试，送达后不会自动完成事件', async t => {
  const { db, life, add, remind, pending } = fixture(t);
  const id = add('还书', 'planned');
  const row = remind(id);
  life.deliver = async () => false;
  await life.deliverOne(row, now);
  const retry = pending(row.id);
  assert.equal(retry.attempts, 1);
  assert.equal(retry.due_at, now + 60_000);
  life.deliver = async () => true;
  await life.deliverOne(retry, retry.due_at);
  assert.equal(pending(row.id).status, 'done');
  assert.equal(db.prepare('SELECT event_state FROM memory WHERE id=?').get(id).event_state, 'planned');
});

test('对方开口时取到的提醒可以按编号复查，默认仍然返回文案', t => {
  const { life, add, remind, pending, setState } = fixture(t);
  const id = add('旧馆还书', 'planned');
  const row = remind(id);
  const [shown] = life.surfacePendingFor(ownerId, 1, channelId, true);
  assert.deepEqual(shown, {id:row.id, reason:row.reason});
  assert.equal(pending(shown.id).status, 'surfaced');
  setState(id, 'cancelled');
  assert.equal(pending(shown.id).status, 'dropped');
  const other = remind(null);
  assert.deepEqual(life.surfacePendingFor(ownerId, 1, channelId), [other.reason]);
});

test('Dream 保留已核实事实和跟踪事件，只为同一私聊中可复核的普通事件补提醒', async t => {
  const { db, life, add } = fixture(t);
  const verified = add('借书证登记在甲名下', '', 'fact');
  db.prepare('UPDATE memory SET verified_at=? WHERE id=?').run(now, verified);
  const closed = add('预计去旧馆借书', 'cancelled');
  const open = add('新馆办理借书证', 'planned');
  db.prepare('UPDATE memory SET wiki_locked=1 WHERE id=?').run(open);
  const other = add('晚饭后看书');
  let prompt;
  life.callLlm = async text => {
    prompt = text;
    return JSON.stringify({
      duplicates: [[closed, other], [verified, other]], corrected: [{id:verified}, {id:open}],
      outdated: [{id:closed, by:other}], missedPending: [
        {sourceId:closed, reason:'去旧馆', dueInHours:1},
        {reason:'来源不明', dueInHours:1},
        {sourceId:other, reason:'看书', dueInHours:3}
      ]
    });
  };
  await life.runDream(ownerId);
  assert.match(prompt, /跟踪事件·已取消/);
  assert.equal(db.prepare("SELECT count(*) n FROM memory WHERE status='active'").get().n, 4);
  assert.deepEqual(db.prepare('SELECT memory_id FROM pending').all().map(r => r.memory_id), [other]);
  assert.equal(getKv(db, 'dream.watermark.' + ownerId), other);
});

test('Dream 等待模型时 Wiki 更新，放弃旧结果和补漏提醒，保留水位以便下次整理', async t => {
  const { db, life, add, setState } = fixture(t);
  const id = add('周五还书');
  life.callLlm = async () => {
    setState(id, 'completed');
    return JSON.stringify({ corrected:[{id}], missedPending:[{sourceId:id, reason:'还书', dueInHours:1}] });
  };
  await life.runDream(ownerId);
  assert.equal(db.prepare('SELECT status FROM memory WHERE id=?').get(id).status, 'active');
  assert.equal(db.prepare('SELECT count(*) n FROM pending').get().n, 0);
  assert.equal(getKv(db, 'dream.watermark.' + ownerId), null);
  assert.equal(db.isTransaction, false);
});

test('Dream 合并与替换不跨主题或聊天，单一范围仍能整理普通重复记录', async t => {
  const { db, life, add } = fixture(t);
  const topic = add('甲馆的开放时间'), elsewhere = add('另一聊天的开放时间');
  const previous = add('乙馆十点开放'), current = add('乙馆上午十点开放');
  db.prepare("UPDATE memory SET wiki_topic='甲馆' WHERE id=?").run(topic);
  db.prepare("UPDATE memory SET channel_id='private:another' WHERE id=?").run(elsewhere);
  life.callLlm = async () => JSON.stringify({
    duplicates:[[topic, current], [elsewhere, current], [previous, current]],
    outdated:[{id:topic, by:current}, {id:elsewhere, by:current}]
  });
  await life.runDream(ownerId);
  assert.deepEqual(db.prepare("SELECT id FROM memory WHERE status='active' ORDER BY id").all().map(r => r.id),
    [topic, elsewhere, current]);
});

function isolatePrompts(t) {
  const top = fileURLToPath(new URL('../.test-labs', import.meta.url));
  mkdirSync(top, { recursive:true });
  const dir = mkdtempSync(join(realpathSync.native(top), 'fish-plus-lab-'));
  for (const key of ['DSH_HOME', 'FISH_SOUL_PLUS_HOME']) {
    const value = process.env[key];
    process.env[key] = dir;
    t.after(() => {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    });
  }
  t.after(() => rmdirSync(dir));
}

test('周记排除未结案事件，注明已完成和已取消，重开后旧周记立即失效', async t => {
  isolatePrompts(t);
  const { db, deps, add, setState } = fixture(t);
  add('未来计划', 'planned');
  add('仍在处理', 'ongoing');
  const closed = add('去新馆', 'completed');
  add('去旧馆', 'cancelled');
  add('以前借过书');
  let prompt;
  const weekly = new WeeklyCompressor({ ...deps, callLlm: async text => { prompt = text; return '去了新馆。'; } });
  assert.equal(weekly.state().pending, 3);
  const result = await weekly.runOne();
  assert.equal(result.count, 3);
  assert.doesNotMatch(prompt, /未来计划|仍在处理/);
  assert.match(prompt, /已完成.*去新馆/);
  assert.match(prompt, /已取消.*去旧馆/);
  assert.equal(weekly.state().pending, 0);
  setState(closed, 'ongoing');
  assert.equal(db.prepare('SELECT status FROM memory WHERE id=?').get(result.id).status, 'outdated');
  assert.equal(weekly.state().pending, 0);
  setState(closed, 'completed');
  assert.equal(weekly.state().pending, 1);
  assert.equal((await weekly.runOne()).count, 1);
  add('今天读了一章');
  weekly.callLlm = async () => { setState(closed, 'ongoing'); return '这篇使用了已经失效的周记'; };
  assert.match((await weekly.runOne()).error, /原记忆已变化/);
});

test('周记生成中重开事件会丢弃旧快照，存档等待中重开最后一项不会生成空周记', async t => {
  isolatePrompts(t);
  const { db, deps, add, setState } = fixture(t);
  const id = add('还书', 'completed');
  let calls = 0;
  const weekly = new WeeklyCompressor({
    ...deps, callLlm: async () => { calls++; setState(id, 'ongoing'); return '还了书。'; }
  });
  assert.match((await weekly.runOne()).error, /原记忆已变化/);
  setState(id, 'completed');
  weekly.beforeRun = async () => { setState(id, 'planned'); return {ok:true}; };
  assert.equal((await weekly.runOne()).empty, true);
  assert.equal(calls, 1);
  assert.equal(db.prepare("SELECT count(*) n FROM memory WHERE kind='weekly'").get().n, 0);
});
