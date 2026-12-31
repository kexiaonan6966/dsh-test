// 老鱼只提供已完成的单文件备份。始终由两个独立连接按白名单传值，不执行副本中的 DDL。
import { createHash } from 'node:crypto';
import { closeSync, fstatSync, lstatSync, openSync, readSync, readdirSync, realpathSync } from 'node:fs';
import { join, relative } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { dshHome, ensureMasterPerson, fishSoulDir, setKv } from './db.js';
import { hostHome, isPlus } from './edition.js';

const NAME = /^soul-\d{8}-\d{6}\.db$/;
const REQUIRED = ['id', 'character_id', 'owner_id', 'channel', 'channel_id', 'kind', 'content',
  'keywords', 'importance', 'emotion', 'created_at', 'updated_at', 'valid_to', 'superseded_by',
  'status', 'visibility', 'about'];
const OPTIONAL = ['evidence', 'recall_count', 'last_recalled_at', 'importance_locked',
  'importance_auto_recalled', 'sort_date', 'invalid_kind', 'wiki_topic', 'verified_at',
  'event_state', 'event_due_at', 'wiki_locked'];
const IDENTITY = ['canonical_id', 'qq_uin', 'bili_uid', 'douyin_uid', 'display_name', 'deleted_at'];
const WEEKLY = ['summary_id', 'source_id'];

class CopyError extends Error {}
function check(ok, reason) {
  if (!ok) throw new CopyError(reason);
}

function directory(kind) {
  check(isPlus, '只有日常版 Plus 可以导入老鱼记忆副本');
  check(kind === 'legacy' || kind === 'import', '不是允许的副本目录');
  const path = kind === 'legacy' ? join(hostHome(), 'fish-soul', 'backups') : join(dshHome(), 'import');
  check(lstatSync(path).isDirectory() && relative(path, realpathSync.native(path)) === '', '副本目录不能使用链接');
  return path;
}

function locate(file) {
  check(typeof file === 'string', '请选择老鱼备份副本');
  const [kind, name, extra] = file.split('/');
  check(extra === undefined && NAME.test(name), '只接受老鱼「立刻备份」生成的单文件副本');
  const path = join(directory(kind), name);
  const stat = lstatSync(path);
  check(stat.isFile() && stat.nlink === 1 && relative(path, realpathSync.native(path)) === '',
    '副本不能使用链接');
  for (const suffix of ['-wal', '-shm', '-journal']) {
    check(!lstatSync(path + suffix, { throwIfNoEntry: false }), '副本带有 SQLite 日志，请重新生成单文件备份');
  }
  return { path, stat };
}

export function listCopies() {
  check(isPlus, '只有日常版 Plus 可以导入老鱼记忆副本');
  const result = [];
  for (const kind of ['legacy', 'import']) {
    let files;
    try { files = readdirSync(directory(kind)); } catch { continue; }
    for (const name of files.filter(name => NAME.test(name))) {
      const file = kind + '/' + name;
      try {
        const { stat } = locate(file);
        result.push({ file, at: stat.mtimeMs, size: stat.size });
      } catch { /* 不展示链接、未完成的副本和已轮转的文件 */ }
    }
  }
  return result.sort((a, b) => b.at - a.at);
}

function openCopy(file) {
  const { path, stat } = locate(file);
  // SQLite 即使以只读方式打开 WAL 库也可能在旁边创建 -shm 和 -wal。
  // 先读文件头，拒绝活动库的直接拷贝，老鱼的 VACUUM INTO 使用普通日志格式。
  const fd = openSync(path, 'r');
  try {
    const current = fstatSync(fd);
    const header = Buffer.alloc(20);
    check(current.ino === stat.ino && current.dev === stat.dev && current.nlink === 1 &&
      readSync(fd, header, 0, 20, 0) === 20 && header.toString('ascii', 0, 16) === 'SQLite format 3\0' &&
      header[18] === 1 && header[19] === 1, '不是完整的 SQLite 单文件副本，请用老鱼「立刻备份」重新生成');
  } finally { closeSync(fd); }
  return new DatabaseSync(path, { readOnly: true, allowExtension: false });
}

function checkTarget(db) {
  check(isPlus, '只有日常版 Plus 可以导入老鱼记忆副本');
  const path = db.prepare('PRAGMA database_list').get().file;
  check(path === '' || relative(join(fishSoulDir(), 'soul.db'), path) === '', '目标必须是 Plus 独立记忆库');
  check(!db.prepare("SELECT 1 FROM kv WHERE key='plus.import'").get(), '这份 Plus 库已经导入过，请勿重复导入');
  check(!db.prepare('SELECT 1 FROM memory LIMIT 1').get(), 'Plus 已有记忆，不能覆盖或合并，请使用空记忆库');
}

function integrity(db) {
  check(db.prepare('PRAGMA integrity_check').get()?.integrity_check === 'ok' &&
    !db.prepare('PRAGMA foreign_key_check').get(), '数据库完整性或外键校验失败');
}

function schema(source) {
  const tables = new Set(source.prepare('PRAGMA main.table_list').all()
    .filter(r => r.type === 'table').map(r => r.name));
  function columns(table, required) {
    check(tables.has(table), '副本缺少老鱼记忆表');
    const names = new Set(source.prepare('PRAGMA main.table_info(' + table + ')').all().map(c => c.name));
    check(required.every(k => names.has(k)), '副本缺少必要字段，无法保证记忆归属、状态或隐私');
    return names;
  }
  const memory = columns('memory', REQUIRED);
  columns('person', IDENTITY);
  const weekly = tables.has('weekly_source');
  if (weekly) columns('weekly_source', WEEKLY);
  else check(!source.prepare("SELECT 1 FROM memory WHERE kind='weekly' LIMIT 1").get(), '周记来源表缺失');
  return { fields: [...REQUIRED, ...OPTIONAL.filter(k => memory.has(k))], weekly };
}

function checkReferences(source, weekly) {
  // 历史清理会删除人物行，但早期提及他的 about 仍可能保留；这类标识原样保留，不猜测归属。
  check(!source.prepare(`
    SELECT 1 FROM memory m LEFT JOIN person p ON p.canonical_id=substr(m.owner_id,6)
    WHERE m.owner_id GLOB 'user:*' AND m.owner_id NOT IN ('user:master','user:unknown')
      AND m.status='active' AND m.valid_to IS NULL AND m.superseded_by IS NULL
      AND p.canonical_id IS NULL LIMIT 1`).get(), '有有效记忆缺少对应的人物，无法确认归属');
  check(!source.prepare(`
    SELECT 1 FROM memory m LEFT JOIN memory newer ON newer.id=m.superseded_by
    WHERE m.superseded_by IS NOT NULL AND
      (newer.id IS NULL OR newer.id=m.id OR newer.owner_id IS NOT m.owner_id) LIMIT 1`).get(),
  '副本的记忆更正关系有缺失或归属冲突');
  if (!weekly) return;
  check(!source.prepare(`
    SELECT 1 FROM weekly_source w LEFT JOIN memory m ON m.id=w.summary_id
    LEFT JOIN memory s ON s.id=w.source_id
    WHERE m.kind IS NOT 'weekly' OR s.id IS NULL OR s.kind='weekly'
      OR (m.status='active' AND (m.owner_id IS NOT s.owner_id OR m.channel IS NOT s.channel
        OR m.channel_id IS NOT s.channel_id OR m.visibility IS NOT s.visibility)) LIMIT 1`).get(),
  '副本的周记来源关系无效');
  check(!source.prepare(`
    SELECT 1 FROM memory m WHERE m.kind='weekly' AND m.status='active'
    AND NOT EXISTS (SELECT 1 FROM weekly_source w WHERE w.summary_id=m.id) LIMIT 1`).get(),
  '副本中有缺少来源的有效周记');
}

// 只选记忆涉及的人。master 由 Plus 自行建立或保留，绝不从老鱼取得主人账号和权限。
const USERS = `
  WITH needed(id) AS (
    SELECT substr(owner_id,6) FROM memory WHERE owner_id GLOB 'user:*'
    UNION SELECT substr(about,6) FROM memory WHERE about GLOB 'user:*'
  )
  SELECT n.id AS canonical_id, p.qq_uin, p.bili_uid, p.douyin_uid, p.display_name, p.deleted_at
  FROM needed n LEFT JOIN person p ON n.id<>'master' AND p.canonical_id=n.id
  WHERE n.id='master' OR p.canonical_id IS NOT NULL
  ORDER BY n.id`;

function scan(db, { fields, weekly }, { target, write = false } = {}) {
  const hash = createHash('sha256');
  const conflict = target?.prepare(`SELECT 1 FROM person WHERE canonical_id=? OR qq_uin=? OR bili_uid=? OR douyin_uid=?`);
  const insert = (table, names) => write && target.prepare(
    'INSERT INTO ' + table + ' (' + names.join(',') + ') VALUES (' + names.map(() => '?').join(',') + ')');
  const putUser = insert('person', [...IDENTITY, 'first_seen_at', 'last_seen_at']);
  const putMemory = insert('memory', fields);
  const putSource = insert('weekly_source', WEEKLY);
  // 两端以相同的字段顺序、主键顺序逐行计算摘要，避免把正文、人物或完整库放进报告。
  function rows(sql, names, visit) {
    let count = 0;
    hash.update(JSON.stringify(names) + '\n');
    for (const row of db.prepare(sql).iterate()) {
      const values = names.map(k => row[k]);
      check(values.every(v => v === null || typeof v === 'string' || Number.isFinite(v)), '副本字段类型无效');
      hash.update(JSON.stringify(values) + '\n');
      visit(row, values);
      count++;
    }
    return count;
  }
  const people = rows(USERS, IDENTITY, (row, values) => {
    if (row.canonical_id === 'master') {
      if (write) ensureMasterPerson(target, Date.now());
      return;
    }
    check(row.canonical_id && row.display_name != null, '有记忆缺少对应的人物，无法确认归属');
    check(!conflict?.get(...values.slice(0, 4)), 'Plus 有同名身份或平台账号冲突，未覆盖人物');
    if (write) {
      const now = Date.now();
      putUser.run(...values, now, now);
    }
  });
  const memories = rows('SELECT ' + fields.join(',') + ' FROM memory ORDER BY id', fields, (row, values) => {
    check(Number.isSafeInteger(row.id) && row.id > 0 && row.character_id === 'feiyu' && row.owner_id &&
      typeof row.content === 'string' && ['private', 'normal'].includes(row.visibility) && row.status,
    '记忆编号、归属、正文、状态或隐私标记无效');
    if (write) putMemory.run(...values);
  });
  check(memories > 0, '副本中没有可导入的记忆');
  const links = weekly ? rows('SELECT summary_id,source_id FROM weekly_source ORDER BY summary_id,source_id',
    WEEKLY, (_, values) => { if (write) putSource.run(...values); }) : 0;
  return { memories, people, weekly: links, digest: hash.digest('hex') };
}

function migrate(db, file, commit) {
  let source;
  try {
    checkTarget(db);
    source = openCopy(file);
    source.exec('PRAGMA query_only=ON; PRAGMA trusted_schema=OFF; PRAGMA temp_store=MEMORY; BEGIN');
    check(source.prepare('PRAGMA query_only').get()?.query_only === 1, '无法保证只读访问副本');
    const plan = schema(source);
    integrity(source);
    checkReferences(source, plan.weekly);
    const preview = scan(source, plan, { target: db });
    if (!commit) return preview;
    check(commit.digest === preview.digest, '副本在预检后已变化，请重新校验');
    let safety;
    try { safety = commit.beforeImport(); }
    catch { throw new CopyError('未能创建还原点，已取消导入，请检查磁盘空间及权限'); }
    check(typeof safety === 'string' && safety.length > 0, '未能创建还原点，已取消导入');
    db.exec('BEGIN IMMEDIATE');
    try {
      checkTarget(db);
      scan(source, plan, { target: db, write: true });
      check(source.prepare('SELECT total_changes() AS n').get().n === 0, '只读校验失败，已回滚');
      const report = { ...preview, safety, at: Date.now() };
      setKv(db, 'plus.import', report);
      integrity(db);
      const result = scan(db, plan);
      check(Object.keys(preview).every(key => preview[key] === result[key]),
        '导入前后条数或内容摘要不一致，已回滚');
      db.exec('COMMIT');
      return report;
    } catch (error) {
      db.exec('ROLLBACK');
      throw error;
    }
  } catch (error) {
    // SQLite、文件系统异常可能包含真实数据、路径或用户标识，不直接传到前端。
    if (error instanceof CopyError) throw error;
    throw new CopyError('迁移未完成，请检查副本是否可读且完整、还原点可用及磁盘空间充足');
  } finally { source?.close(); } // 关闭时回滚只读事务。
}

export function inspectCopy(db, file) {
  return migrate(db, file);
}

export function importCopy(db, file, digest, beforeImport) {
  return migrate(db, file, { digest, beforeImport });
}
