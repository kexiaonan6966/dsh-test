// Plus 跨版本保护。先在独立目录生成并验证一致快照，任何失败都不得继续迁移。
import { createHash, randomUUID } from 'node:crypto';
import { chmodSync, closeSync, copyFileSync, existsSync, mkdirSync, openSync, readFileSync, readSync,
  readdirSync, renameSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { checkPath, isPlus, prepareHome, privateDir, runtimeHome } from './edition.js';
import { fishSoulDir, configPath, getKv } from './db.js';
import { PROMPT_KEYS } from './prompts.js';

const DB = 'soul.db', CHAT = 'chat-archive.db', CFG = 'fish-soul-config.json';
const NAMES = [DB, CHAT, CFG, 'persona.json', 'persona.prev.json', 'persona.png',
  ...PROMPT_KEYS.map(key => 'prompts/' + key + '.md')];
const SIDE = ['-wal', '-shm', '-journal'];
const ID = /^\d{13}-[a-f0-9]{64}$/;
const REASONS = ['upgrade', 'import', 'restore', 'manual'];
const versionOk = version => typeof version === 'string' && /^[\w.+-]{1,80}$/.test(version);
const live = key => key === CFG ? configPath() : join(fishSoulDir(), key);
const digest = data => createHash('sha256').update(data).digest('hex');

function root(...pieces) {
  if (!isPlus) throw new Error('只有 Plus 日常模式可使用还原点');
  return join(runtimeHome(), ...pieces);
}
function hashFile(file) {
  const h = createHash('sha256'), buf = Buffer.allocUnsafe(256 * 1024);
  const fd = openSync(file, 'r');
  try {
    for (;;) {
      const n = readSync(fd, buf);
      if (!n) return h.digest('hex');
      h.update(buf.subarray(0, n));
    }
  } finally { closeSync(fd); }
}
function atomic(path, data) {
  const tmp = path + '.' + randomUUID();
  writeFileSync(tmp, data, { mode: 0o600, flag: 'wx', flush: true });
  renameSync(tmp, path);
}
function readMeta(name) {
  const path = root(name);
  if (!checkPath(path)) return null;
  const meta = JSON.parse(readFileSync(path, 'utf8'));
  if (!meta || typeof meta !== 'object' || Array.isArray(meta)) throw new Error('Plus 保护记录无效');
  return meta;
}
function saveMeta(name, record) { atomic(root(name), JSON.stringify(record)); }
function remove(path) { if (checkPath(path)) unlinkSync(path); }

// 持有独立 SQLite 文件的写锁，不用 PID 推测进程是否还在。崩溃时系统会释放锁。
export function lockRuntime() {
  prepareHome();
  const file = root('runtime.lock');
  for (const suffix of SIDE) checkPath(file + suffix);
  const lock = new DatabaseSync(file);
  try { lock.exec('PRAGMA busy_timeout=0; BEGIN IMMEDIATE'); }
  catch { lock.close(); throw new Error('已有 Plus 正在运行或无法独占数据目录，请先完全退出 DSH'); }
  return () => lock.close();
}

function checkDb(path, key) {
  const db = new DatabaseSync(path, { readOnly: true, allowExtension: false });
  try {
    db.exec('PRAGMA trusted_schema=OFF; PRAGMA query_only=ON');
    if (db.prepare('PRAGMA integrity_check').get().integrity_check !== 'ok' ||
        db.prepare('PRAGMA foreign_key_check').get()) throw new Error('还原点数据库校验失败');
    if (key === CHAT) return db.prepare('SELECT count(*) n FROM chat_text').get().n;
    if (getKv(db, 'plus.format', null) !== 1) throw new Error('非 Plus 记忆库，请使用老鱼记忆副本导入');
    db.prepare('SELECT canonical_id FROM person LIMIT 1').get();
    return db.prepare('SELECT count(*) n FROM memory').get().n;
  } finally { db.close(); }
}

function snapshotDb(src, dest, key) {
  // 另开连接，包含尚未 checkpoint 的 WAL。绝不直接拷贝运行中的主文件。
  const db = new DatabaseSync(src, { readOnly: true, allowExtension: false });
  try {
    if (key === DB && getKv(db, 'plus.format', null) !== 1) throw new Error('拒绝备份非 Plus 数据库');
    const table = key === DB ? 'memory' : 'chat_text';
    const n = db.prepare('SELECT count(*) n FROM ' + table).get().n;
    db.prepare('VACUUM INTO ?').run(dest);
    chmodSync(dest, 0o600);
    if (checkDb(dest, key) !== n) throw new Error('备份前后行数不一致');
    return n;
  } finally { db.close(); }
}

function manifest(id, full = false, staging) {
  if (typeof id !== 'string' || !ID.test(id)) throw new Error('还原点编号无效');
  if (!checkPath(root('checkpoints'), true)) throw new Error('还原点目录不存在');
  const dir = staging ?? root('checkpoints', id);
  const file = join(dir, 'manifest.json');
  if (!checkPath(dir, true) || !checkPath(file)) throw new Error('找不到还原点');
  const bytes = readFileSync(file);
  if (digest(bytes) !== id.slice(14)) throw new Error('还原点清单校验失败');
  const info = JSON.parse(bytes);
  if (!versionOk(info.version) || !REASONS.includes(info.reason) || String(info.at) !== id.slice(0, 13) ||
      info.format !== 1 || !info.files?.[DB] || !Object.keys(info.files).every(k => NAMES.includes(k)))
    throw new Error('还原点格式不兼容');
  if (full) {
    checkPath(join(dir, 'prompts'), true);
    for (const [key, expected] of Object.entries(info.files)) {
      const path = join(dir, key);
      if (!checkPath(path) || statSync(path).size !== expected.size || hashFile(path) !== expected.sha256)
        throw new Error('还原点文件完整性校验失败');
      if (key === DB || key === CHAT) {
        if (SIDE.some(s => checkPath(path + s)) || checkDb(path, key) !== expected.rows)
          throw new Error('还原点存在额外日志或行数变化');
      }
    }
  }
  return { ...info, id };
}

export function checkpoint(reason, version) {
  if (!isPlus || !REASONS.includes(reason) || !versionOk(version)) throw new Error('还原点参数无效');
  prepareHome();
  const dir = root('checkpoints', '.creating-' + randomUUID());
  mkdirSync(dir, { mode: 0o700 });
  const files = {};
  for (const name of NAMES) {
    const src = live(name);
    if (!checkPath(src)) {
      if (name === DB) throw new Error('Plus 主库缺失，拒绝生成空还原点');
      continue;
    }
    const dest = join(dir, name);
    privateDir(dirname(dest));
    let rows;
    if (name === DB || name === CHAT) rows = snapshotDb(src, dest, name);
    else {
      copyFileSync(src, dest);
      chmodSync(dest, 0o600);
      if (hashFile(src) !== hashFile(dest)) throw new Error('还原点复制校验失败');
    }
    files[name] = { sha256: hashFile(dest), size: statSync(dest).size, rows };
  }
  const at = Date.now();
  const json = JSON.stringify({ format: 1, at, version, reason, memories: files[DB].rows, files });
  const id = at + '-' + digest(json);
  atomic(join(dir, 'manifest.json'), json);
  manifest(id, true, dir);
  renameSync(dir, root('checkpoints', id));
  return id;
}

export function recoveryState() {
  const points = [];
  if (checkPath(root('checkpoints'), true)) {
    for (const id of readdirSync(root('checkpoints')).filter(name => ID.test(name)).sort().reverse()) {
      try {
        const { reason, version, at, memories } = manifest(id);
        points.push({ id, reason, version, at, memories });
      } catch { /* 不把清单已损坏的还原点作为候选 */ }
    }
  }
  return { points, pending: readMeta('restore.json')?.id ?? null, lastRestore: readMeta('last-restore.json') };
}

export function stageRecovery(id) {
  if (readMeta('switch.json') || readMeta('restore.json') || existsSync(join(fishSoulDir(), 'restore-pending.json')))
    throw new Error('已有待恢复任务，请先处理或取消');
  manifest(id, true);
  saveMeta('restore.json', { id });
}

export function cancelRecovery() {
  if (readMeta('switch.json')) throw new Error('已开始切换，请先完成恢复');
  remove(root('restore.json'));
}

export function markReady(version) {
  if (!versionOk(version)) throw new Error('Plus 版本号无效');
  saveMeta('release.json', { version });
  remove(root('upgrade.json'));
}

// 通过安装工具升级时，先做还原点再交给 DSH 切版本。也支持绕过工具直接用 DSH 安装。
// 两次操作之间若还有写入，首次启动时要重新备份，不能沿用过期的还原点。
function liveDigest() {
  const names = [...NAMES, ...[DB,CHAT].flatMap(key => [key + '-wal', key + '-journal'])];
  return digest(JSON.stringify(names.map(name => checkPath(live(name)) ? hashFile(live(name)) : null)));
}

export function prepareUpgrade(version) {
  if (!versionOk(version) || readMeta('restore.json') || readMeta('switch.json') ||
      checkPath(join(fishSoulDir(), 'restore-pending.json'))) throw new Error('升级前请先处理待恢复的任务');
  const previous = readMeta('release.json');
  if (!previous && !checkPath(live(DB)) && !checkPath(live(CHAT)) && !SIDE.some(s => checkPath(live(DB) + s))) return null;
  if (!checkPath(live(DB))) throw new Error('Plus 主库缺失，拒绝升级');
  if (previous?.version === version) return null;
  const id = checkpoint('upgrade', previous?.version ?? 'unknown');
  saveMeta('upgrade.json', { id, version, digest: liveDigest() });
  return id;
}

// 当前库缺失或无法读取时，仍允许用户显式恢复。逐个保留主文件和日志，
// 不能把可能已损坏的原件当作可用还原点。复制失败一律停止。
function safetyCopy(version) {
  try { return checkpoint('restore', version); }
  catch (error) {
    if (checkPath(live(DB))) {
      let healthy = true;
      try {
        checkDb(live(DB), DB);
        if (checkPath(live(CHAT))) checkDb(live(CHAT), CHAT);
      } catch { healthy = false; }
      if (healthy) throw error;
    }
    const id = '.rescue-' + randomUUID();
    const dir = privateDir(root('checkpoints', id));
    for (const key of [...NAMES, ...[DB, CHAT].flatMap(key => SIDE.map(s => key + s))]) {
      const src = live(key);
      if (!checkPath(src)) continue;
      const dest = join(dir, key);
      privateDir(dirname(dest));
      copyFileSync(src, dest);
      chmodSync(dest, 0o600);
      if (hashFile(src) !== hashFile(dest)) throw new Error('无法完整保留受损原件，已停止恢复');
    }
    return id;
  }
}

// 还原点里的原设置保留原样，落回运行目录时暂停各平台，防止误接管或立即重发。
function pausedConfig(bytes) {
  const config = bytes ? JSON.parse(bytes.toString('utf8').replace(/^\uFEFF/, '')) : {};
  if (!config || typeof config !== 'object' || Array.isArray(config) || config.dataDir || config.dataDirActive)
    throw new Error('还原点设置不适用于 Plus');
  for (const name of ['qq','bili','douyin']) config[name] = { ...config[name], enabled: false };
  return JSON.stringify(config, null, 2);
}

function replaceFrom({ id, safety }) {
  const point = manifest(id, true);
  const src = key => root('checkpoints', id, key);
  const config = pausedConfig(point.files[CFG] && readFileSync(src(CFG)));
  // switch.json 是可重放的切换记录。先把全部替换件复制并复核，才触碰旧库和日志。
  const changes = [];
  for (const key of NAMES) {
    const path = live(key), file = point.files[key];
    checkPath(path);
    if (key !== CFG && !file) { changes.push([path, null]); continue; }
    privateDir(dirname(path));
    const tmp = path + '.switch-' + randomUUID();
    if (key === CFG) writeFileSync(tmp, config, { flag: 'wx', mode: 0o600, flush: true });
    else {
      copyFileSync(src(key), tmp);
      chmodSync(tmp, 0o600);
      if (hashFile(tmp) !== file.sha256) throw new Error('恢复暂存文件校验失败');
    }
    changes.push([path, tmp]);
  }
  for (const key of [DB, CHAT]) for (const suffix of SIDE) remove(live(key) + suffix);
  for (const [path, tmp] of changes) {
    if (tmp) renameSync(tmp, path);
    else remove(path);
  }
  markReady(point.version);
  saveMeta('last-restore.json', { id, safety, at: Date.now() });
  remove(root('restore.json'));
  remove(root('switch.json'));
  return { id, safety };
}

export function beforeOpen(version) {
  if (!versionOk(version)) throw new Error('Plus 版本号无效');
  const interrupted = readMeta('switch.json');
  if (interrupted) return replaceFrom(interrupted);
  const previous = readMeta('release.json');
  const old = previous?.version ?? 'unknown';
  const requested = readMeta('restore.json');
  if (requested) {
    if (checkPath(join(fishSoulDir(), 'restore-pending.json'))) throw new Error('请勿同时恢复每日备份和 Plus 还原点');
    const point = manifest(requested.id, true);
    if (point.files[CFG]) pausedConfig(readFileSync(root('checkpoints', requested.id, CFG)));
    const safety = safetyCopy(old);
    const task = { id: requested.id, safety };
    saveMeta('switch.json', task);
    return replaceFrom(task);
  }
  if (!checkPath(live(DB))) {
    if (previous || checkPath(live(CHAT)) || SIDE.some(s => checkPath(live(DB) + s)))
      throw new Error('Plus 主库缺失，请检查数据目录，已阻止空库启动');
    return null;
  }
  if (old !== version) {
    const prepared = readMeta('upgrade.json');
    if (prepared?.version === version && prepared.digest === liveDigest()) {
      const point = manifest(prepared.id, true);
      if (point.reason === 'upgrade' && point.version === old) return { upgrade: prepared.id };
    }
    return { upgrade: checkpoint('upgrade', old) };
  }
  return null;
}
