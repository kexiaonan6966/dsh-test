import test from 'node:test';
import assert from 'node:assert/strict';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { openMemoryDatabase, openDatabase, setKv, ensureMasterPerson } from '../lib/db.js';
import { insertMemory } from '../lib/soul-memory.js';
import { readOnlySnapshot } from '../scripts/snapshot.js';
import { createHippocampus, linkMemories } from '../lib/hippocampus/index.js';
import { scope } from '../scripts/scenarios.js';

test('WAL 中的记录可见，临时关联不会写回源库，跳过账号、私有配置和历史对话', t => {
  const top = fileURLToPath(new URL('../.test-labs', import.meta.url));
  mkdirSync(top,{recursive:true});
  const root = mkdtempSync(join(realpathSync.native(top),'fish-plus-lab-'));
  process.env.DSH_HOME = process.env.FISH_SOUL_PLUS_HOME = root;
  const source = openDatabase(), dest = openMemoryDatabase();
  t.after(() => {
    dest.close(); source.close();
    assert.equal(dirname(realpathSync.native(root)), realpathSync.native(top));
    rmSync(root, {recursive:true,force:true,maxRetries:3});
  });
  const now = Date.now();
  ensureMasterPerson(source, now);
  setKv(source,'mock.secret','not-for-copying');
  const add = content => insertMemory(source, null, { ...scope, channel:'qq-private', kind:'event', content }, now);
  const fromId = add('加班'), toId = add('火锅');
  const before = source.prepare('SELECT * FROM memory').all();
  const path = join(root,'fish-soul/soul.db');
  assert.throws(() => readOnlySnapshot(path,source),/内存库/);
  assert.equal(readOnlySnapshot(path,dest),0);
  const hip = createHippocampus(dest);
  linkMemories(dest,scope,{fromId,toId});
  assert.deepEqual(hip.plan(scope,{text:'加班'}).items.map(r=>r.id),[fromId,toId]);
  assert.equal(dest.prepare('SELECT COUNT(*) n FROM kv').get().n,0);
  assert.equal(source.prepare("SELECT COUNT(*) n FROM sqlite_master WHERE name LIKE 'hip_%'").get().n,0);
  assert.deepEqual(source.prepare('SELECT * FROM memory').all(), before);
});
