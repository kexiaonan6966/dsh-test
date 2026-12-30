import { DatabaseSync } from 'node:sqlite';
import { homedir } from 'node:os';
import { join } from 'node:path';

export const defaultSource = join(homedir(), '.dsh/fish-soul/soul.db');

// 只读事务内按列复制到独立 SQLite 内存库，不读平台凭据和对话原文库。
function check(ok, message) { if (!ok) throw new Error(message); }
export function readOnlySnapshot(path, target) {
  check(target.prepare('PRAGMA database_list').get().file === '', '目标必须是空的内存库');
  const source = new DatabaseSync(path, { readOnly: true, allowExtension: false });
  try {
    source.exec('PRAGMA query_only=ON; PRAGMA temp_store=MEMORY; PRAGMA trusted_schema=OFF; BEGIN;');
    check(source.prepare('PRAGMA query_only').get().query_only === 1, '只读保护未生效');
    const available = new Set(source.prepare('PRAGMA table_info(memory)').all().map(c => c.name));
    const extra = ['wiki_topic','verified_at','event_state','event_due_at','invalid_kind'].filter(c => available.has(c));
    const cols = ['id,character_id,owner_id,channel,channel_id,kind,content,keywords,importance,emotion,created_at,updated_at,valid_to,superseded_by,status,visibility,about,recall_count,last_recalled_at,importance_locked,importance_auto_recalled,evidence', ...extra].join(',');
    const put = target.prepare('INSERT INTO memory ('+cols+') VALUES ('+cols.split(',').map(()=>'?').join(',')+')');
    target.exec('BEGIN');
    const records = source.prepare('SELECT '+cols+' FROM memory ORDER BY id');
    for (const row of records.iterate()) put.run(...Object.values(row));
    const stage = source.prepare("SELECT relation_stage FROM person WHERE canonical_id='master'").get();
    if (stage) target.prepare("INSERT INTO person (canonical_id,relation_stage,first_seen_at,last_seen_at) VALUES ('master',?,0,0)").run(stage.relation_stage);
    target.exec('COMMIT');
    const writes = source.prepare('SELECT total_changes() n').get().n;
    check(writes === 0, '源连接产生变更');
    source.exec('ROLLBACK');
    return writes;
  } finally { source.close(); }
}

