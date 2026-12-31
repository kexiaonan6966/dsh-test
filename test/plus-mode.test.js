import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import {
  copyFileSync, existsSync, linkSync, mkdirSync, mkdtempSync, readFileSync, readdirSync,
  realpathSync, rmSync, symlinkSync, unlinkSync, writeFileSync
} from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { Readable } from 'node:stream';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { buildPlus } from '../scripts/build-plus.js';

const area = fileURLToPath(new URL('../.test-labs/', import.meta.url));
const lab = new URL('../lib/', import.meta.url);
const name = 'soul-20261010-103000.db', file = 'legacy/' + name;
const text = path => readFileSync(path, 'utf8');
const json = path => JSON.parse(text(path));
const hash = path => createHash('sha256').update(readFileSync(path)).digest('hex');
const count = (db, table) => db.prepare('SELECT count(*) n FROM ' + table).get().n;
let base, suite, pkg, edition, dbApi, migration, recovery, version;
const plus = module => import(pathToFileURL(join(pkg, 'lib', module + '.js')).href);

function isolate(dir) {
  for (const key of ['USERPROFILE', 'HOME', 'APPDATA', 'LOCALAPPDATA', 'DSH_HOME']) process.env[key] = dir;
  for (const key of ['DSH_HOST_MODULES', 'DSH_PROFILE', 'FISH_SOUL_PLUS_HOME']) delete process.env[key];
}

before(async () => {
  mkdirSync(area, { recursive: true });
  base = realpathSync.native(area);
  suite = mkdtempSync(join(base, 'plus-offline-'));
  isolate(suite);
  globalThis.fetch = () => assert.fail('禁止联网');
  globalThis.WebSocket = class { constructor() { assert.fail('禁止真实 QQ 连接'); } };
  pkg = buildPlus(join(suite, 'dsh-fish-soul-plus'));
  version = json(join(pkg, 'package.json')).version;
  [edition, dbApi, migration, recovery] = await Promise.all(
    ['edition', 'db', 'plus-import', 'plus-recovery'].map(plus)
  );
});

after(() => {
  if (!suite) return;
  assert.equal(dirname(realpathSync.native(suite)), base);
  assert.match(basename(suite), /^plus-offline-[a-z0-9]+$/i);
  rmSync(suite, { recursive: true, force: true, maxRetries: 4 });
});

function setup() {
  const home = mkdtempSync(join(suite, 'host-'));
  isolate(home);
  const root = edition.prepareHome(), data = dbApi.fishSoulDir();
  const old = join(home, 'fish-soul', 'backups');
  mkdirSync(old, { recursive: true });
  return { home, root, data, old, src: join(old, name), config: dbApi.configPath(), main: join(data, 'soul.db') };
}

function legacy(path, change = '') {
  // 模拟老鱼备份，故意保留不应迁入的运行状态、假身份和旧会话引用。
  const db = dbApi.openMemoryDatabase();
  try {
    db.exec(`
      INSERT INTO person(canonical_id,qq_uin,display_name,first_seen_at,last_seen_at)
        VALUES ('master','80001','旧主人',1,2),('p_a','80002','甲',1,2),('p_b','80003','乙',1,2);
      INSERT INTO memory(id,owner_id,channel,channel_id,kind,content,created_at,updated_at,visibility)
        VALUES (5,'user:master','qq-private','private:80001','fact','虚构秘密',1,2,'private'),
        (9,'user:p_a','qq-private','private:80002','fact','原说法',1,2,'normal'),
        (10,'user:p_a','qq-private','private:80002','fact','修正内容',2,2,'normal'),
        (17,'user:p_a','qq-private','private:80002','weekly','一周摘要',3,3,'normal');
      UPDATE memory SET status='outdated',superseded_by=10,invalid_kind='corrected' WHERE id=9;
      UPDATE memory SET source_session='旧会话',source_message_id='旧消息',evidence='虚构出处' WHERE id=5;
      INSERT INTO weekly_source VALUES (17,10);
      INSERT INTO kv VALUES('old-only','"不得导入"');
      INSERT INTO pending(owner_id,channel,channel_id,due_at,reason,created_at)
        VALUES('user:master','qq-private','private:80001',3,'旧提醒',1);
      INSERT INTO chat_session(channel,channel_id,session_id,workspace_path,created_at)
        VALUES('qq-private','private:80001','旧会话','虚构工作区',1);
      INSERT INTO scheduled_task(name,prompt,created_at,updated_at) VALUES('旧任务','假数据',1,1);
      INSERT INTO vec VALUES(5,'demo',1,1,X'00000000');
      ${change}
    `);
    db.prepare('VACUUM INTO ?').run(path);
  } finally { db.close(); }
}

test('Lab 继续拒绝默认宿主，Plus 构建独立且不覆写任何旧包', async () => {
  const { home, root, data, config } = setup();
  const source = await import(new URL('edition.js', lab));
  assert.equal(source.isPlus, false);
  assert.throws(() => source.prepareHome(), /实验目录/);
  assert.throws(() => buildPlus(pkg));
  const manifest = json(join(pkg, 'package.json'));
  assert.equal(manifest.fishEdition, 'plus');
  assert.equal(manifest.name, 'dsh-fish-soul-plus');
  assert.match(text(join(pkg, manifest.dsh.bundle.patch)), /name: 'dsh-fish-soul-plus'/);
  assert.match(text(join(pkg, manifest.exports['./client'])), /飞鱼 Plus · 日常模式/);
  assert.ok(existsSync(join(pkg, '一键恢复.cmd')));
  for (const item of readdirSync(pkg, { recursive: true }))
    assert.doesNotMatch(item, /(^|[\\/])(?:test|scripts|\.test-labs|node_modules|TASK_PROGRESS\.txt|fish-soul-config\.json)(?:$|[\\/])|\.(?:db|log|sqlite|zip)$/i);
  assert.equal(edition.isPlus, true);
  assert.equal(root, join(home, 'fish-soul-plus'));
  assert.equal(data, join(root, 'fish-soul'));
  assert.equal(config, join(root, 'fish-soul-config.json'));
  process.env.FISH_SOUL_PLUS_HOME = home;
  assert.throws(() => edition.prepareHome());
  isolate(mkdtempSync(join(suite, 'fish-plus-lab-')));
  assert.throws(() => edition.prepareHome());
  assert.throws(() => edition.hostHome());
});

test('Plus 拒绝链接到外部的配置、数据库及目录', () => {
  const { home, data, config } = setup();
  const outside = join(home, 'outer');
  writeFileSync(outside, '只读哨兵');
  for (const target of [config, join(data, 'soul.db-wal'), join(data, 'chat-archive.db'), join(data, 'soul.db')]) {
    linkSync(outside, target);
    assert.throws(() => edition.prepareHome());
    unlinkSync(target);
  }
  symlinkSync(join(home, 'fish-soul'), join(data, 'backups'), 'junction');
  assert.throws(() => edition.prepareHome());
  assert.equal(text(outside), '只读哨兵');
});

test('白名单仅传入记忆、周记来源和相关人物，保留隐私与修正链，源只读', t => {
  const { src, old } = setup();
  const running = join(dirname(old), 'soul.db');
  legacy(running);
  const originalDb = new DatabaseSync(running);
  try {
    originalDb.exec('PRAGMA journal_mode=WAL');
    originalDb.prepare('VACUUM INTO ?').run(src);
  } finally { originalDb.close(); }
  const original = hash(src);
  const db = dbApi.openDatabase();
  t.after(() => db.close());
  dbApi.ensureMasterPerson(db, 1);
  db.exec("UPDATE person SET qq_uin='99000' WHERE canonical_id='master'");
  const preview = migration.inspectCopy(db, file);
  assert.equal(count(db, 'memory'), 0);
  assert.equal(preview.memories, 4);
  assert.equal(preview.people, 2);
  assert.equal(preview.weekly, 1);
  assert.match(preview.digest, /^[a-f0-9]{64}$/);
  const report = migration.importCopy(db, file, preview.digest, () => recovery.checkpoint('import', version));
  assert.equal(report.digest, preview.digest);
  assert.doesNotMatch(JSON.stringify(report), /虚构|旧主人|80001/);
  assert.deepEqual(dbApi.getKv(db, 'plus.import'), report);
  assert.equal(recovery.recoveryState().points[0].id, report.safety);
  assert.equal(recovery.recoveryState().points[0].memories, 0);
  assert.equal(count(db, 'memory'), 4);
  assert.equal(count(db, 'person'), 2);
  assert.equal(db.prepare("SELECT qq_uin FROM person WHERE canonical_id='master'").get().qq_uin, '99000');
  assert.equal(db.prepare("SELECT qq_uin FROM person WHERE canonical_id='p_a'").get().qq_uin, '80002');
  assert.deepEqual({ ...db.prepare('SELECT visibility,content,evidence,source_session,source_message_id FROM memory WHERE id=5').get() },
    { visibility: 'private', content: '虚构秘密', evidence: '虚构出处', source_session: null, source_message_id: null });
  assert.deepEqual({ ...db.prepare('SELECT status,invalid_kind,superseded_by FROM memory WHERE id=9').get() },
    { status: 'outdated', invalid_kind: 'corrected', superseded_by: 10 });
  assert.deepEqual({ ...db.prepare('SELECT * FROM weekly_source').get() }, { summary_id: 17, source_id: 10 });
  assert.equal(db.prepare("SELECT 1 FROM kv WHERE key='old-only'").get(), undefined);
  for (const table of ['chat_session', 'pending', 'vec', 'scheduled_task']) assert.equal(count(db, table), 0);
  assert.throws(() => migration.importCopy(db, file, preview.digest, () => 'unused'), /重复/);
  assert.equal(hash(src), original);
  assert.deepEqual(readdirSync(old), [name]);
});

test('拒绝活动库、越界路径、链接、损坏副本、WAL 与不完整归属', t => {
  const { root, old, src } = setup();
  const db = dbApi.openDatabase();
  t.after(() => db.close());
  legacy(src);
  const custom = join(root, 'import', name);
  copyFileSync(src, custom);
  const local = 'import/' + name;
  assert.deepEqual(migration.listCopies().map(x => x.file).sort(), [local, file]);
  assert.equal(migration.inspectCopy(db, local).memories, 4);
  for (const candidate of [src, name, 'legacy/soul.db', 'legacy/../' + name, 'legacy/..\\' + name,
    'import/../../fish-soul/soul.db', ['legacy', name], 'legacy/' + name + '\n']) {
    assert.throws(() => migration.inspectCopy(db, candidate));
  }
  for (const suffix of ['-wal', '-shm', '-journal']) {
    writeFileSync(src + suffix, 'journal');
    assert.throws(() => migration.inspectCopy(db, file));
    assert.deepEqual(migration.listCopies().map(x => x.file), [local]);
    unlinkSync(src + suffix);
  }
  const other = join(old, 'link');
  linkSync(src, other);
  assert.throws(() => migration.inspectCopy(db, file));
  unlinkSync(other);
  const changes = [
    "UPDATE memory SET superseded_by=555 WHERE id=9",
    "DELETE FROM person WHERE canonical_id='p_a'",
    'DELETE FROM weekly_source',
    "UPDATE weekly_source SET source_id=5 WHERE summary_id=17",
    "INSERT INTO memory(id,owner_id,channel,channel_id,kind,content,created_at,updated_at,visibility) VALUES (19,'user:p_a','qq-private','private:80002','fact','私密来源',1,2,'private'); UPDATE weekly_source SET source_id=19",
    "INSERT INTO memory(id,owner_id,channel,channel_id,kind,content,created_at,updated_at,visibility) VALUES (19,'user:p_a','qq-group','group:80002','fact','其他通道',1,2,'normal'); UPDATE weekly_source SET source_id=19",
    "UPDATE memory SET visibility='unknown' WHERE id=5"
  ];
  for (const change of changes) {
    unlinkSync(src);
    legacy(src, change);
    assert.throws(() => migration.inspectCopy(db, file));
  }
  writeFileSync(src, '无效库');
  assert.throws(() => migration.inspectCopy(db, file));
  assert.equal(count(db, 'memory'), 0);
});

test('预检后替换、备份失败、写入内容失真和已有记忆都不会部分导入', t => {
  const { src } = setup();
  const db = dbApi.openDatabase();
  t.after(() => db.close());
  legacy(src);
  const stale = migration.inspectCopy(db, file);
  unlinkSync(src);
  legacy(src, "UPDATE memory SET content='替换内容' WHERE id=5");
  let called = 0;
  const save = () => { called++; return 'before'; };
  assert.throws(() => migration.importCopy(db, file, stale.digest, save), /变化/);
  assert.equal(called, 0);
  const { digest } = migration.inspectCopy(db, file);
  assert.throws(() => migration.importCopy(db, file, digest, () => { throw new Error('假磁盘满'); }), /还原点/);
  db.exec("CREATE TRIGGER damage AFTER INSERT ON memory WHEN NEW.id=5 BEGIN UPDATE memory SET content='改变' WHERE id=5; END");
  assert.throws(() => migration.importCopy(db, file, digest, save), /摘要/);
  assert.equal(called, 1);
  for (const table of ['memory','weekly_source','person']) assert.equal(count(db, table), 0);
  assert.equal(db.prepare("SELECT 1 FROM kv WHERE key='plus.import'").get(), undefined);
  db.exec("INSERT INTO memory(owner_id,channel,kind,content,created_at,updated_at) VALUES('self','dsh','fact','本地记忆',1,2)");
  assert.throws(() => migration.importCopy(db, file, digest, save), /已有记忆/);
  assert.equal(called, 1);
  assert.equal(count(db, 'memory'), 1);
});

const startDb = () => {
  const db = dbApi.openDatabase();
  db.exec("INSERT INTO memory(owner_id,channel,kind,content,created_at,updated_at) VALUES('self','dsh','fact','升级前',1,2)");
  return db;
};

test('旧库不能直接启动、用普通备份恢复或进升级还原点', async () => {
  const { src, main, data, root } = setup();
  const { BackupService } = await plus('backup');
  legacy(src);
  const before = hash(src);
  copyFileSync(src, main);
  assert.throws(() => dbApi.openDatabase(), /Plus/);
  assert.throws(() => recovery.beforeOpen(version));
  assert.equal(hash(main), before);
  assert.ok(!readdirSync(join(root, 'checkpoints'), { recursive: true }).some(f => basename(f) === 'soul.db'));
  unlinkSync(main);
  const db = dbApi.openDatabase();
  try {
    assert.equal(dbApi.getKv(db, 'plus.format'), 1);
    const service = new BackupService({ db, getConfig: () => ({}) });
    const backups = join(data, 'backups');
    mkdirSync(backups, {recursive: true});
    copyFileSync(src, join(backups, name));
    assert.throws(() => service.stageRestore(name), /Plus/);
    assert.equal(service.state().pendingRestore, null);
    assert.equal(hash(src), before);
  } finally { db.close(); }
});

test('离线维护工具独占数据目录，以模拟 DSH 验证安装、失败回退与旧版本恢复', () => {
  const { home, main, root } = setup();
  const next = buildPlus(join(home, 'next plus'));
  const newVersion = '0.20.6-plus.222';
  const manifest = join(next, 'package.json');
  writeFileSync(manifest, JSON.stringify({ ...json(manifest), version: newVersion }));
  const win = process.platform === 'win32';
  const mock = join(home, win ? 'dsh.cmd' : 'dsh');
  const log = join(home, 'mock.txt');
  writeFileSync(mock, win
    ? '@echo off\r\nchcp 65001 >nul\r\n>"%DSH_HOME%\\mock.txt" echo %*\r\n>>"%DSH_HOME%\\mock.txt" echo %CD%\r\nexit /b %DSH_FAKE_STATUS%\r\n'
    : '#!/bin/sh\necho "$*" > "$DSH_HOME/mock.txt"\npwd >> "$DSH_HOME/mock.txt"\nexit "$DSH_FAKE_STATUS"\n',
  { mode: 0o700 });
  const cli = (action, input = '', cwd = pkg, fail = false) => {
    assert.equal(realpathSync.native(mock), mock);
    const child = spawnSync(process.execPath, ['plus-maintenance.js', action], {
      input, cwd, windowsHide: true, encoding: 'utf8', timeout: 20000,
      env: { ...process.env, FISH_PLUS_DSH_CLI: mock, DSH_FAKE_STATUS: fail ? '7' : '0' }
    });
    assert.ifError(child.error);
    return child;
  };
  startDb().close();
  recovery.markReady(version);
  assert.equal(cli('install', 'n\n', next).status, 0);
  assert.equal(existsSync(log), false);
  const install = cli('install', 'y\n', next);
  assert.equal(install.status, 0, install.stderr);
  assert.deepEqual(text(log).trim().split(/\r?\n/), ['plugin --profile desktop add ./', next]);
  const upgrade = recovery.recoveryState().points[0];
  assert.equal(upgrade.reason, 'upgrade');
  assert.equal(upgrade.version, version);
  recovery.beforeOpen(newVersion);
  assert.equal(recovery.recoveryState().points.length, 1);
  recovery.markReady(newVersion);
  assert.equal(existsSync(join(root, 'upgrade.json')), false);
  const db = dbApi.openDatabase();
  try { db.exec("UPDATE memory SET content='升级后'"); }
  finally { db.close(); }
  const original = hash(main);
  const release = recovery.lockRuntime();
  try { assert.equal(cli('backup').status, 1); }
  finally { release(); }
  assert.equal(cli('backup').status, 0);
  const list = cli('list');
  assert.equal(list.status, 0);
  assert.match(list.stdout, /升级前/);
  assert.match(list.stdout, /手动/);
  assert.equal(cli('rollback', 'n\n').status, 0);
  assert.equal(cli('rollback', 'y\n', next).status, 1);
  assert.equal(cli('rollback', 'y\n', pkg, true).status, 1);
  assert.equal(recovery.recoveryState().pending, null);
  assert.equal(json(join(root, 'release.json')).version, newVersion);
  assert.equal(hash(main), original);
  const rollback = cli('rollback', 'y\n');
  assert.equal(rollback.status, 0, rollback.stderr);
  assert.deepEqual(text(log).trim().split(/\r?\n/), ['plugin --profile desktop add ./', pkg]);
  assert.equal(json(join(root, 'release.json')).version, version);
  const back = new DatabaseSync(main, { readOnly: true });
  try { assert.equal(back.prepare('SELECT content FROM memory').get().content, '升级前'); }
  finally { back.close(); }
  assert.equal(recovery.recoveryState().points[0].reason, 'restore');
});

test('备份至首启间数据发生变化时补做升级还原点', () => {
  const { config } = setup();
  startDb().close();
  recovery.markReady(version);
  const next = '0.20.6-plus.223';
  const first = recovery.prepareUpgrade(next);
  writeFileSync(config, '{"changed":true}');
  recovery.beforeOpen(next);
  const { points } = recovery.recoveryState();
  assert.equal(points.length, 2);
  assert.notEqual(points[0].id, first);
  assert.ok(points.every(p => p.reason === 'upgrade' && p.version === version));
});

test('首装和同版本无需重复备份，版本变化先备份，锁随停止释放', () => {
  const { root, main } = setup();
  const release = recovery.lockRuntime();
  try {
    assert.throws(() => recovery.lockRuntime());
    recovery.beforeOpen(version);
    assert.equal(existsSync(main), false);
    startDb().close();
    recovery.markReady(version);
    recovery.beforeOpen(version);
    assert.equal(recovery.recoveryState().points.length, 0);
    const old = hash(main);
    recovery.beforeOpen('0.20.6-plus.200');
    const points = recovery.recoveryState().points;
    assert.equal(points.length, 1);
    assert.equal(points[0].reason, 'upgrade');
    assert.equal(points[0].version, version);
    assert.equal(points[0].memories, 1);
    assert.equal(hash(main), old);
    assert.equal(json(join(root, 'release.json')).version, version);
    recovery.markReady('0.20.6-plus.200');
    recovery.beforeOpen('0.20.6-plus.200');
    assert.equal(recovery.recoveryState().points.length, 1);
  } finally { release(); }
  recovery.lockRuntime()();
});

test('还原点包含尚未合入主库的 WAL、聊天存档、人格、提示词和独立设置，恢复前另存，渠道保持关闭', async () => {
  const { root, data, config, main } = setup();
  const { ChatArchive } = await plus('chat-archive');
  const { PROMPT_KEYS } = await plus('prompts');
  const archive = new ChatArchive({ getConfig: () => ({ chatArchive: { enabled: true } }) });
  const persona = join(data, 'persona.json'), prompt = join(data, 'prompts', PROMPT_KEYS[0] + '.md');
  mkdirSync(dirname(prompt));
  writeFileSync(prompt, '原始提示');
  writeFileSync(persona, '{"name":"原始人格"}');
  writeFileSync(config, JSON.stringify({ marker: '原始配置', qq: {enabled:true}, bili: {enabled:true}, douyin: {enabled:true} }));
  const db = startDb();
  let id;
  try {
    archive.open(true);
    archive.add('private:80001', { who: '虚构', text: '存档甲' });
    assert.equal(count(archive.db, 'chat_text'), 1);
    assert.ok(existsSync(main + '-wal'));
    recovery.markReady(version);
    id = recovery.checkpoint('manual', version);
    archive.add('private:80001', { who: '虚构', text: '存档乙' });
    db.exec("UPDATE memory SET content='升级后'");
  } finally { archive.stop(); db.close(); }
  for (const path of [prompt, persona, config]) writeFileSync(path, '{}');
  writeFileSync(join(data,'persona.prev.json'), '{}');
  assert.throws(() => recovery.stageRecovery('../' + id));
  recovery.stageRecovery(id);
  assert.throws(() => recovery.stageRecovery(id));
  recovery.cancelRecovery();
  assert.equal(recovery.recoveryState().pending, null);
  recovery.stageRecovery(id);
  assert.equal(recovery.recoveryState().pending, id);
  recovery.beforeOpen(version);
  const { points, pending, lastRestore } = recovery.recoveryState();
  assert.equal(pending, null);
  assert.equal(points.find(x => x.reason === 'restore').id, lastRestore.safety);
  const readValue = (path, table) => {
    const conn = new DatabaseSync(path, { readOnly: true });
    try { return conn.prepare('SELECT content FROM ' + table).all().map(x => x.content); }
    finally { conn.close(); }
  };
  assert.deepEqual(readValue(main, 'memory'), ['升级前']);
  assert.deepEqual(readValue(join(root, 'checkpoints', lastRestore.safety, 'soul.db'), 'memory'), ['升级后']);
  assert.deepEqual(readValue(join(data, 'chat-archive.db'), 'chat_text'), ['存档甲']);
  assert.equal(json(persona).name, '原始人格');
  assert.equal(existsSync(join(data, 'persona.prev.json')), false);
  assert.equal(text(prompt), '原始提示');
  assert.equal(json(config).marker, '原始配置');
  for (const k of ['qq', 'bili', 'douyin']) assert.equal(json(config)[k].enabled, false);
});

test('还原点预选后被篡改、清单损坏及升级备份失败均不覆盖当前数据', () => {
  const { root, main, data } = setup();
  startDb().close();
  recovery.markReady(version);
  const id = recovery.checkpoint('manual', version);
  const point = join(root, 'checkpoints', id);
  const original = hash(main);
  recovery.stageRecovery(id);
  const snapshot = join(point, 'soul.db');
  const bytes = readFileSync(snapshot);
  bytes[bytes.length - 1] ^= 1;
  writeFileSync(snapshot, bytes);
  assert.throws(() => recovery.beforeOpen(version));
  assert.equal(hash(main), original);
  recovery.cancelRecovery();
  assert.throws(() => recovery.stageRecovery(id));
  writeFileSync(join(point, 'manifest.json'), '{}');
  assert.throws(() => recovery.stageRecovery(id));
  writeFileSync(join(data, 'chat-archive.db'), '模拟损坏的旧存档');
  assert.throws(() => recovery.beforeOpen('0.20.6-plus.222'));
  assert.equal(hash(main), original);
  assert.equal(json(join(root, 'release.json')).version, version);
});

test('主库丢失或损坏，仍能用有效还原点恢复且保全损坏原件', () => {
  for (const damaged of [false, true]) {
    const { root, main } = setup();
    startDb().close();
    recovery.markReady(version);
    const id = recovery.checkpoint('manual', version);
    if (damaged) writeFileSync(main, '虚构损坏主库');
    else unlinkSync(main);
    assert.throws(() => recovery.beforeOpen('0.20.6-plus.333'));
    recovery.stageRecovery(id);
    recovery.beforeOpen(version);
    const fresh = new DatabaseSync(main, { readOnly: true });
    try { assert.equal(fresh.prepare('SELECT content FROM memory').get().content, '升级前'); }
    finally { fresh.close(); }
    if (damaged) {
      const path = join(root, 'checkpoints');
      const rescued = readdirSync(path, { recursive: true }).find(f => f.startsWith('.rescue-') && basename(f) === 'soul.db');
      assert.ok(rescued);
      assert.equal(text(join(path, rescued)), '虚构损坏主库');
    }
  }
});

async function host(plugin, config = {}) {
  const cleanups = [], errors = [], registry = [];
  let prefix;
  const noop = () => () => {};
  const deny = () => assert.fail('不可调用真实宿主会话或模型');
  const ctx = {
    registry, effect(fn) { cleanups.push(fn()); },
    webServer: { register(entry) { prefix = entry; return noop(); } },
    tools: { register: noop }, on: noop, get() {},
    logger: { error(msg) { errors.push(msg); } },
    agents: { create: deny }, workspaceRegistry: {}, systemPrompt: {},
    llm: { call: deny, generate: deny }
  };
  plugin.testHooks.offline = true;
  await plugin.apply(ctx, { embedding: { enabled: false }, ...config });
  async function route(path, body, site = 'same-origin') {
    const req = Readable.from(body ? [Buffer.from(JSON.stringify(body))] : []);
    req.url = prefix.path + path;
    req.method = body ? 'POST' : 'GET';
    req.headers = { 'sec-fetch-site': site };
    assert.equal(prefix.auth(req), 'required');
    let status, result;
    await prefix.handler(req, {
      writeHead(code) { status = code; }, end(value) { result = JSON.parse(value); }
    });
    return { status, ...result };
  }
  return { route, registry, errors, async stop() {
    for (const fn of cleanups.reverse()) if (typeof fn === 'function') await fn();
  } };
}

test('Plus 模拟宿主入口实现同源保护、预检、迁入、备份、撤销和重启恢复，不碰老鱼配置或活动库', async () => {
  const { home, src, config, main } = setup();
  const oldConfig = join(home, 'fish-soul-config.json'), oldDb = join(home, 'fish-soul', 'soul.db');
  writeFileSync(oldConfig, '{"qq":{"enabled":true},"test":"legacy"}');
  writeFileSync(oldDb, '模拟运行中的老鱼');
  legacy(src);
  const before = [oldConfig, oldDb, src].map(hash);
  const plugin = await plus('index');
  const instance = await host(plugin);
  let safety;
  try {
    const { route, errors, registry } = instance;
    assert.deepEqual(errors, []);
    assert.equal((await route('/update/state')).edition, 'plus');
    assert.equal(plugin.testHooks.soul.db.prepare('PRAGMA database_list').get().file, main);
    assert.throws(() => recovery.lockRuntime());
    assert.equal((await route('/plus/state', null, 'cross-site')).status, 403);
    assert.equal((await route('/plus/import', { file }, 'cross-site')).status, 403);
    assert.equal((await route('/sessions/workspace', { path: home })).status, 403);
    registry.push({ name: 'dsh-fish-soul', fibers: [{}] });
    assert.equal((await route('/channels/qq-config', { enabled: true })).status, 409);
    assert.ok(!existsSync(config) || json(config).qq?.enabled !== true);
    const state = await route('/plus/state');
    assert.equal(state.canImport, true);
    assert.equal(state.copies[0].file, file);
    const pv = await route('/plus/preview', { file });
    assert.equal(pv.memories, 4);
    assert.equal((await route('/plus/import', { file })).ok, false);
    const result = await route('/plus/import', { file, digest: pv.digest });
    assert.equal(result.ok, true);
    safety = result.safety;
    const fresh = await route('/plus/state');
    assert.equal(fresh.report.digest, pv.digest);
    assert.equal(fresh.canImport, false);
    assert.equal(fresh.points[0].reason, 'import');
    assert.doesNotMatch(JSON.stringify(fresh), /虚构秘密|旧主人|80001/);
    assert.equal((await route('/plus/backup', {})).ok, true);
    const daily = await route('/backup/now', {});
    assert.equal(daily.ok, true);
    assert.equal((await route('/backup/restore', { file: daily.file })).ok, true);
    assert.equal((await route('/plus/restore', { id: safety })).ok, false);
    assert.equal((await route('/backup/restore-cancel', {})).ok, true);
    assert.equal((await route('/plus/restore', { id: safety })).pending, safety);
    assert.equal((await route('/backup/restore', { file: daily.file })).ok, false);
    assert.equal((await route('/backup/state')).pendingRestore, null);
    assert.equal((await route('/plus/cancel', {})).pending, null);
    assert.equal((await route('/plus/restore', { id: safety })).ok, true);
    assert.equal(count(plugin.testHooks.soul.db,'memory'), 4);
  } finally { await instance.stop(); }
  const second = await host(plugin);
  try {
    assert.deepEqual(second.errors, []);
    assert.equal(count(plugin.testHooks.soul.db,'memory'), 0);
    assert.equal((await second.route('/plus/state')).lastRestore.id, safety);
  } finally { await second.stop(); }
  assert.deepEqual([oldConfig, oldDb, src].map(hash), before);
});

test('Lab 入口即使接到 Plus 操作和 QQ 开启请求，也不在测试目录外创建运行数据', async () => {
  const home = mkdtempSync(join(suite, 'fish-plus-lab-'));
  isolate(home);
  process.env.FISH_SOUL_PLUS_HOME = home;
  const plugin = await import(new URL('index.js', lab));
  const instance = await host(plugin);
  try {
    assert.deepEqual(instance.errors, []);
    assert.equal((await instance.route('/update/state')).edition, 'lab');
    assert.equal((await instance.route('/plus/state')).status, 403);
    assert.equal((await instance.route('/plus/backup', {})).status, 403);
    assert.equal((await instance.route('/channels/qq-config', { enabled: true })).status, 403);
    assert.equal(existsSync(join(home, 'fish-soul-plus')), false);
  } finally { await instance.stop(); }
});
