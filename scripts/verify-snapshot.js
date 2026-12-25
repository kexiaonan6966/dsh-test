// 显式运行的只读回放。普通 npm test / demo 不会执行本文件。
// 临时数据仅保留在进程内。禁用扩展，不访问账号、对话原文表、凭据、外部模型或消息通道。
import { defaultSource, readOnlySnapshot } from './snapshot.js';
import { resolve } from 'node:path';
import { createHash } from 'node:crypto';
import { openMemoryDatabase } from '../lib/db.js';
import { createHippocampus } from '../lib/hippocampus/index.js';
import { previewModes } from '../lib/hippocampus/preview.js';
import { isGroupChannelId } from '../lib/gateway-util.js';

function check(ok, message) { if (!ok) throw new Error(message); }
function replay(db, sourceWrites) {
  const all = db.prepare('SELECT * FROM memory ORDER BY id').all();
  const live = all.filter(r => r.character_id === 'feiyu' && r.status === 'active' && r.valid_to == null && r.superseded_by == null);
  const ids = new Set(live.map(r => r.id));
  const digest = rows => createHash('sha256').update(JSON.stringify(rows)).digest('hex');
  const initial = digest(all);
  const now = Date.now();
  const clock = { now: () => now };
  const hip = createHippocampus(db, { clock });
  const indexCount = db.prepare('SELECT COUNT(*) n FROM hip_memory_index').get().n;
  check(indexCount === live.length, '主索引数量不一致');
  const samples = live.filter(r => r.owner_id === 'user:master' && r.channel_id && !isGroupChannelId(r.channel_id)
    && ['event','fact','feeling'].includes(r.kind) && r.keywords.trim());
  check(samples.length > 0, '找不到可用的主人私聊记忆样本');
  const summary = { total: all.length, active: live.length, excluded: all.length-live.length, indexCount,
    samples: 0, plans: 0, staleHits: 0, sourceWrites, previewWrites: 0, suggested: 0,
    directHits: { original: 0, hybrid: 0, enhanced: 0 } };
  const changes = () => db.prepare('SELECT total_changes() n').get().n;
  const before = changes();
  // 从不同时期均匀抽取记录，用词条回放检索。输出仅有数字，禁止输出关键词、正文或账号。
  const size = Math.min(30, samples.length);
  db.exec('PRAGMA query_only=ON');
  for (let i = 0; i < size; i++) {
    const sample = samples[Math.floor(i * samples.length / size)];
    const scope = { ownerId: sample.owner_id, channelId: sample.channel_id, inGroup: false };
    const text = sample.keywords.split(/\s+/u).filter(Boolean).slice(0, 4).join(' ');
    const modes = previewModes(db, hip, clock, scope, { text });
    summary.samples++;
    for (const [mode, items] of Object.entries(modes)) {
      summary.plans++;
      const seen = new Set();
      for (const item of items) {
        check(!seen.has(item.id), '同轮出现重复记录');
        if (item.viaId != null) check(seen.has(item.viaId), '关联缺少已展示来源');
        seen.add(item.id);
        if (!ids.has(item.id)) summary.staleHits++;
        if (item.layer === 'suggestion') summary.suggested++;
      }
      if (items.some(r => r.layer === 'direct')) summary.directHits[mode]++;
    }
  }
  summary.previewWrites = changes() - before;
  check(summary.staleHits === 0 && !summary.previewWrites, '失效记录或预览写入');
  check(digest(db.prepare('SELECT * FROM memory ORDER BY id').all()) === initial, '输入记录发生变化');
  check(db.prepare('PRAGMA integrity_check').get().integrity_check === 'ok', '内存库一致性检查失败');
  return summary;
}

const db = openMemoryDatabase();
try {
  db.exec('PRAGMA temp_store=MEMORY');
  const path = resolve(process.argv[2] ?? defaultSource);
  const writes = readOnlySnapshot(path, db);
  console.log(JSON.stringify(replay(db, writes), null, 2));
} catch (e) {
  // SQLite 错误或断言可能包含路径和内容，只打印已知错误类别。
  console.error('只读快照验证未通过', e.code ?? (e instanceof Error ? e.message.slice(0, 40) : '未知错误'));
  process.exitCode = 1;
} finally { db.close(); }
