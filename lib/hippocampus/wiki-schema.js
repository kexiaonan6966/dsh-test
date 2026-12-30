// 记忆行是唯一正文。旧版事件不推断状态，旧提醒也不按文案或时间猜来源。
export function initWiki(db) {
  db.exec('SAVEPOINT wiki_schema');
  try {
    const columns = (table, additions) => {
      const names = new Set(db.prepare(`PRAGMA table_info(${table})`).all().map(c => c.name));
      for (const [name, type] of Object.entries(additions)) {
        if (!names.has(name)) db.exec(`ALTER TABLE ${table} ADD COLUMN ${name} ${type}`);
      }
    };
    columns('memory', {
      wiki_topic: "TEXT NOT NULL DEFAULT ''",
      verified_at: 'INTEGER',
      event_state: "TEXT NOT NULL DEFAULT '' CHECK(event_state IN ('','planned','ongoing','completed','cancelled'))",
      event_due_at: 'INTEGER',
      wiki_locked: 'INTEGER NOT NULL DEFAULT 0'
    });
    columns('pending', { memory_id: 'INTEGER REFERENCES memory(id) ON DELETE CASCADE' });
    db.exec(`
      CREATE INDEX IF NOT EXISTS idx_wiki_scope ON memory(owner_id, channel_id, status, wiki_topic)
        WHERE character_id='feiyu' AND kind IN ('fact','event');
      CREATE INDEX IF NOT EXISTS idx_pending_memory ON pending(memory_id) WHERE memory_id IS NOT NULL;
      CREATE INDEX IF NOT EXISTS idx_wiki_due ON memory(event_due_at)
        WHERE status='active' AND event_state IN ('planned','ongoing');
      CREATE TABLE IF NOT EXISTS wiki_history (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        memory_id INTEGER NOT NULL REFERENCES memory(id) ON DELETE CASCADE,
        at INTEGER NOT NULL, action TEXT NOT NULL, event_state TEXT NOT NULL, due_at INTEGER
      );
      CREATE INDEX IF NOT EXISTS idx_wiki_history ON wiki_history(memory_id,id DESC);

      -- 同一轮的上下文可能已冻结，连未走增量检索的群聊背景也需要失效。
      CREATE TABLE IF NOT EXISTS wiki_revision(id INTEGER PRIMARY KEY CHECK(id=1), rev INTEGER NOT NULL);
      INSERT OR IGNORE INTO wiki_revision VALUES(1,0);
      CREATE TRIGGER IF NOT EXISTS wiki_insert AFTER INSERT ON memory WHEN NEW.kind IN ('event','fact')
      BEGIN UPDATE wiki_revision SET rev=rev+1 WHERE id=1; END;
      CREATE TRIGGER IF NOT EXISTS wiki_invalidate
      AFTER UPDATE OF wiki_topic,verified_at,event_state,event_due_at,status,visibility,owner_id,channel_id,kind,content ON memory
      WHEN OLD.kind IN ('event','fact') OR NEW.kind IN ('event','fact')
      BEGIN UPDATE wiki_revision SET rev=rev+1 WHERE id=1; END;
      CREATE TRIGGER IF NOT EXISTS wiki_delete AFTER DELETE ON memory WHEN OLD.kind IN ('event','fact')
      BEGIN UPDATE wiki_revision SET rev=rev+1 WHERE id=1; END;

      -- 修正类别或原地重写正文不能沿用先前的核实或结案结论。
      CREATE TRIGGER IF NOT EXISTS wiki_reset AFTER UPDATE OF kind,content ON memory
      WHEN OLD.kind IS NOT NEW.kind OR OLD.content IS NOT NEW.content
      BEGIN
        UPDATE memory SET verified_at=NULL,event_state='',event_due_at=NULL,wiki_locked=0,
          wiki_topic=CASE WHEN NEW.kind IN ('fact','event') THEN wiki_topic ELSE '' END WHERE id=NEW.id;
        DELETE FROM wiki_history WHERE memory_id=NEW.id;
      END;

      -- 仅处理明确关联的提醒。既有的其它待办、投递历史和定时任务不动。
      CREATE TRIGGER IF NOT EXISTS wiki_retire_pending
      AFTER UPDATE OF status,valid_to,superseded_by,event_state,kind,content,channel_id,visibility ON memory
      WHEN NEW.status!='active' OR NEW.valid_to IS NOT NULL OR NEW.superseded_by IS NOT NULL
        OR NEW.event_state IN ('completed','cancelled') OR OLD.kind IS NOT NEW.kind
        OR OLD.content IS NOT NEW.content OR OLD.channel_id IS NOT NEW.channel_id OR OLD.visibility IS NOT NEW.visibility
      BEGIN
        UPDATE pending SET status='dropped' WHERE memory_id=NEW.id AND status IN ('pending','surfaced','failed');
      END;
    `);
    db.exec('RELEASE wiki_schema');
  } catch (error) {
    db.exec('ROLLBACK TO wiki_schema; RELEASE wiki_schema');
    throw error;
  }
}
