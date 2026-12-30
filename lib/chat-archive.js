/** Optional local text journal. channels 留空 = 所有会话都记；填了 = 只记这些。不抓附件。 */
import { DatabaseSync } from 'node:sqlite';
import { existsSync,mkdirSync,chmodSync,openSync,closeSync } from 'node:fs';
import { join } from 'node:path';
import { fishSoulDir } from './db.js';
import { ensureFts, indexRow, rebuildFts, searchChatText } from './chat-archive-fts.js';
import { createHash } from 'node:crypto';
import { CHANNEL_ID_RE, isGroupChannelId, platformOf } from './gateway-util.js';
import { dialogueLine, important } from './hippocampus/dialogue.js';

const DAY = 86_400_000;
const MAX_RECOVERY_BYTES = 16*1024;
const validId = id => typeof id === 'string' && id.length > 0 && id.length <= 512 &&
  id.trim() === id && !/[\x00-\x1f\x7f]/.test(id) && id.isWellFormed() && !/^(?:unknown|undefined|null)$/i.test(id);
const asMessageId = id => Number.isSafeInteger(id) && id >= 0 ? String(id) : validId(id) ? id : '';
const allowed = (cfg,channel) => cfg.enabled && (!cfg.channels.length || cfg.channels.includes(channel));

// 正文只存在 chat_text。旧存档没有人、来源及送达凭据，不能靠昵称推断，不回填。
// 同一批群消息的不同说话人共用宿主消息 ID，故去重时必须带 owner_id。
function ensureRecovery(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS chat_resume (
      text_id INTEGER PRIMARY KEY REFERENCES chat_text(id) ON DELETE CASCADE,
      channel_id TEXT NOT NULL, session_id TEXT NOT NULL, owner_id TEXT NOT NULL,
      message_id TEXT NOT NULL, origin TEXT NOT NULL, self INTEGER NOT NULL,
      delivered INTEGER NOT NULL, visibility TEXT NOT NULL, at INTEGER NOT NULL,
      important INTEGER NOT NULL, fingerprint TEXT NOT NULL,
      UNIQUE(channel_id, session_id, self, message_id, owner_id)
    );
    CREATE INDEX IF NOT EXISTS chat_resume_recent ON chat_resume(channel_id,session_id,at DESC,text_id DESC);
    CREATE INDEX IF NOT EXISTS chat_resume_important ON chat_resume(channel_id,session_id,at DESC,text_id DESC)
      WHERE important=1;
    CREATE INDEX IF NOT EXISTS chat_resume_at ON chat_resume(at);
    CREATE TRIGGER IF NOT EXISTS chat_resume_delete AFTER DELETE ON chat_text BEGIN
      DELETE FROM chat_resume WHERE text_id=old.id;
    END;
    CREATE TRIGGER IF NOT EXISTS chat_resume_update AFTER UPDATE ON chat_text BEGIN
      DELETE FROM chat_resume WHERE text_id=old.id;
    END;
  `);
}

function fingerprint(r) {
  // 防止数据库局部损坏或外部替换原文后复用旧的关联记录。
  return createHash('sha256').update(JSON.stringify([r.archiveId,r.channelId,r.sessionId,r.ownerId,
    r.messageId,r.origin,r.self,r.delivered,r.visibility,r.at,r.important,r.who,r.text])).digest('hex');
}

function markDialogue(db,channelId,line,archiveId,at,who,text) {
  const {sessionId,origin} = line;
  const messageId = asMessageId(line.messageId);
  if (!validId(sessionId) || !messageId || !['gateway','desktop'].includes(origin) ||
      (line.self === true && line.delivered !== true) || Buffer.byteLength(text)>MAX_RECOVERY_BYTES ||
      Buffer.byteLength(who)>2048) return;
  const dialogue = dialogueLine(channelId,line);
  if (!dialogue) return;
  const self = Number(line.self === true);
  const ownerId = self && isGroupChannelId(channelId) ? 'self' : line.ownerId;
  if (!validId(ownerId)) return;
  const visibility = line.visibility ?? line.source?.visibility ?? (line.private === true ? 'private' : 'normal');
  const priority = Number(!self && important.test(dialogue.text));
  const row = {archiveId,channelId,sessionId,ownerId,messageId,origin,self,delivered:self,
    visibility,at,important:priority,who,text};
  db.prepare(`INSERT INTO chat_resume
    (text_id,channel_id,session_id,owner_id,message_id,origin,self,delivered,visibility,at,important,fingerprint)
    VALUES (?,?,?,?,?,?,?,?,?,?,?,?) ON CONFLICT(channel_id,session_id,self,message_id,owner_id) DO NOTHING`)
    .run(archiveId,channelId,sessionId,ownerId,messageId,origin,self,self,visibility,at,priority,fingerprint(row));
}

function verifiedLine(r) {
  if (!validId(r.ownerId) || !validId(r.messageId) || !['gateway','desktop'].includes(r.origin) ||
      ![0,1].includes(r.self) || r.delivered !== r.self || !Number.isSafeInteger(r.at) ||
      typeof r.text !== 'string' || typeof r.who !== 'string' || r.fingerprint !== fingerprint(r)) return;
  const self = r.self === 1;
  const line = dialogueLine(r.channelId,{
    archiveId:r.archiveId, channelId:r.channelId, sessionId:r.sessionId, ownerId:r.ownerId, messageId:r.messageId,
    origin:r.origin, self, role:self ? 'assistant' : 'user', delivered:self ? true : undefined, visibility:r.visibility,
    at:r.at, who:r.who.slice(0,32).toWellFormed(), text:r.text
  });
  if (line) return {...line,marker:r.fingerprint,text:line.text.slice(0,600).toWellFormed()};
}

// 最近 188 条之外，最多为 4 条仍在时限内的用户约定、更正留位。先选 ID 再读正文。
const historyIds = `WITH recent AS (
  SELECT text_id,at FROM chat_resume WHERE channel_id=? AND session_id=? AND at>? AND at<=?
  ORDER BY at DESC,text_id DESC LIMIT 192
), points AS (
  SELECT text_id FROM chat_resume WHERE channel_id=? AND session_id=? AND at>? AND at<=? AND important=1
    AND (at,text_id)<(SELECT at,text_id FROM recent ORDER BY at DESC,text_id DESC LIMIT 1 OFFSET 187)
  ORDER BY at DESC,text_id DESC LIMIT 4
)`;

export class ChatArchive {
 constructor({getConfig,log=()=>{},onInvalidate=()=>{}}) {
  this.getConfig=getConfig;
  this.log=log;
  this.onInvalidate=onInvalidate;
  this.db=null;
  this.error='';
  this.failures=0;
  this.ftsChecked=false;
  this.recoveryBlocked=false;
 }
 config(){const c=this.getConfig()?.chatArchive ?? {};return {enabled:c.enabled===true,channels:Array.isArray(c.channels)?c.channels.filter(x=>typeof x==='string'&&x.length>0):[],days:Math.max(1,Math.min(3650,Math.floor(Number(c.days)||30)))};}
 open(create=false) {
  if (this.db) return this.db;
  const path=join(fishSoulDir(),'chat-archive.db');
  if (!create && !existsSync(path)) return null;
  mkdirSync(fishSoulDir(),{recursive:true,mode:0o700});
  if (!existsSync(path)) {
    try { closeSync(openSync(path,'wx',0o600)); } catch(e) { if(e.code!=='EEXIST') throw e; }
  }
  chmodSync(path,0o600);
  const db=new DatabaseSync(path);
  try {
    db.exec(`PRAGMA journal_mode=WAL; PRAGMA secure_delete=ON; PRAGMA busy_timeout=5000; PRAGMA foreign_keys=ON;
      CREATE TABLE IF NOT EXISTS chat_text(id INTEGER PRIMARY KEY, channel_id TEXT NOT NULL,
        who TEXT NOT NULL, self INTEGER NOT NULL, content TEXT NOT NULL, at INTEGER NOT NULL);
      CREATE INDEX IF NOT EXISTS chat_text_channel_at ON chat_text(channel_id,at DESC);
      CREATE INDEX IF NOT EXISTS chat_text_at ON chat_text(at);`);
    ensureFts(db);
    ensureRecovery(db);
    this.db=db;
    return db;
  } catch(error) {
    db.close();
    throw error;
  }
 }
 recoverable(channelId) {
  try {
    return !this.recoveryBlocked && validId(channelId) && CHANNEL_ID_RE.test(channelId) &&
      platformOf(channelId)!=='douyin' && this.getConfig()?.hippocampus?.restart !== false &&
      allowed(this.config(),channelId);
  } catch { return false; }
 }
 add(channel,line) {
  try {
    if (!allowed(this.config(),channel)) return;
    const text=String(line?.text??'').trim();
    if (!text) return;
    if (Buffer.byteLength(text,'utf8')>2*1024*1024) throw new Error('文本过长');
    const db=this.open(true);
    const who=String(line.who??''), at=Date.now();
    db.exec('BEGIN');
    try {
      const res=db.prepare('INSERT INTO chat_text(channel_id,who,self,content,at) VALUES(?,?,?,?,?)')
        .run(channel,who,line.self===true?1:0,text,at);
      const id=Number(res.lastInsertRowid);
      indexRow(db,id,text);
      if (this.recoverable(channel)) markDialogue(db,channel,line,id,at,who,text);
      db.exec('COMMIT');
    } catch(error) {
      try { db.exec('ROLLBACK'); } catch {}
      throw error;
    }
    this.error='';
  } catch {
    this.failures++;
    this.error='聊天存档写入失败';
    this.log('warn','[fish-soul] 聊天存档写入失败，聊天继续');
  }
 }
 // 由调用方核对当前绑定与人物权限。时间按归档时的真实时钟计，独立于角色时间。
 readDialogue(sessionId,channelId,receiptId) {
  if (!validId(sessionId) || !this.recoverable(channelId)) return [];
  try {
    const db=this.open();
    if (!db) return [];
    const now=Date.now(), since=now-Math.min(3,this.config().days)*DAY;
    const scope=[channelId,sessionId,since,now];
    const args=receiptId ? [...scope,receiptId] : [...scope,...scope];
    const stmt=db.prepare(`${receiptId ? '' : historyIds}
      SELECT r.text_id AS archiveId,r.channel_id AS channelId,r.session_id AS sessionId,
      r.owner_id AS ownerId,r.message_id AS messageId,r.origin,r.self,r.delivered,r.visibility,r.at,
      t.who,t.content AS text,r.important,r.fingerprint FROM chat_resume r JOIN chat_text t
      ON t.id=r.text_id AND t.channel_id=r.channel_id AND t.self=r.self AND t.at=r.at
      WHERE length(CAST(t.content AS BLOB))<=${MAX_RECOVERY_BYTES} AND length(CAST(t.who AS BLOB))<=2048
      AND ${receiptId
        ? 'r.channel_id=? AND r.session_id=? AND r.at>? AND r.at<=? AND r.self=1 AND r.message_id=? LIMIT 2'
        : `r.text_id IN (SELECT text_id FROM recent UNION ALL SELECT text_id FROM points)
           ORDER BY r.text_id IN (SELECT text_id FROM points) DESC,r.at DESC,r.text_id DESC LIMIT 192`}`);
    const rows=[];
    // 逐行核验并裁短，避免将大段原文常驻内存。较旧 Node 版本可用 all。
    for (const raw of stmt.iterate ? stmt.iterate(...args) : stmt.all(...args)) {
      const row=verifiedLine(raw);
      if (row) rows.push(row);
    }
    return rows.sort((a,b)=>a.at-b.at || a.archiveId-b.archiveId);
  } catch {
    this.error='聊天恢复读取失败';
    return [];
  }
 }
 recover(sessionId,channelId) {
  return this.readDialogue(sessionId,channelId);
 }
 // 再次使用预热窗口前只按主键检查标记，正文更新或删除会触发标记撤销。
 current(sessionId,channelId,proof) {
  if (!this.recoverable(channelId) || !proof?.length || proof.length>192) return false;
  const now=Date.now(), since=now-Math.min(3,this.config().days)*DAY;
  const rows=this.db?.prepare(`SELECT text_id,fingerprint FROM chat_resume
    WHERE text_id IN (SELECT value FROM json_each(?)) AND session_id=? AND channel_id=? AND at>? AND at<=?`)
    .all(JSON.stringify(proof.map(p=>p.archiveId)),sessionId,channelId,since,now);
  if (rows?.length!==proof.length) return false;
  const marks=new Map(rows.map(r=>[r.text_id,r.fingerprint]));
  return proof.every(p=>marks.get(p.archiveId)===p.marker);
 }
 receipt(sessionId,channelId,messageId) {
  const id=asMessageId(messageId);
  if (!id) return;
  const rows=this.readDialogue(sessionId,channelId,id);
  return rows.length===1 ? rows[0] : undefined;
 }
 notify(channelId,onlyRecovered=false) {
  try { this.onInvalidate(channelId,onlyRecovered); } catch { this.error='清理恢复缓存失败'; }
 }
 invalidate(channelId) {
  try {
    const db=this.open();
    if (channelId===undefined) db?.exec('DELETE FROM chat_resume');
    else db?.prepare('DELETE FROM chat_resume WHERE channel_id=?').run(channelId);
  } catch {
    this.error='清理恢复标记失败';
    this.recoveryBlocked=true;
  } finally { this.notify(channelId,channelId===undefined); }
 }
 prune() {
  try {
    const db=this.open();
    if (!db) return;
    const now=Date.now(), cfg=this.config(), cutoff=now-cfg.days*DAY;
    const disabled=!cfg.enabled || this.getConfig()?.hippocampus?.restart===false;
    const restricted=disabled ? '1' : cfg.channels.length ? 'channel_id NOT IN (SELECT value FROM json_each(?))' : '0';
    const params=!disabled && cfg.channels.length ? [JSON.stringify(cfg.channels)] : [];
    const notify=db.prepare(`SELECT DISTINCT channel_id FROM chat_resume
      WHERE (${restricted}) OR (at<=? AND at>?)`).all(...params,cutoff,now-3*DAY);
    db.prepare(`DELETE FROM chat_resume WHERE (${restricted}) OR at<=? OR at>?`)
      .run(...params,Math.max(cutoff,now-3*DAY),now);
    for (const {channel_id} of notify) this.notify(channel_id,true);
    const res=db.prepare('DELETE FROM chat_text WHERE at < ?').run(cutoff);
    if (Number(res.changes)>0) db.exec('PRAGMA wal_checkpoint(TRUNCATE)');
  } catch {
    this.error='聊天存档清理失败';
    this.recoveryBlocked=true;
  }
 }
 state(){let count=0, stored=[];try{const db=this.open();count=Number(db?.prepare('SELECT COUNT(*) n FROM chat_text').get()?.n??0);stored=db?db.prepare('SELECT channel_id AS channel, COUNT(*) AS count FROM chat_text GROUP BY channel_id ORDER BY max(at) DESC LIMIT 100').all():[];}catch{this.error='聊天存档读取失败';}return {ok:true,...this.config(),count,stored,error:this.error,failures:this.failures};}
 list(channel,before=Number.MAX_SAFE_INTEGER){try {const db=this.open();const items=db?db.prepare('SELECT id,channel_id AS channel,who,self,content,at FROM chat_text WHERE channel_id=? AND id<? ORDER BY id DESC LIMIT 50').all(channel,before):[];return {ok:true,items,next:items.length===50?items[items.length-1].id:null};}catch{return {ok:false,error:'读取聊天存档失败'};}}

 /**
  * 给 Dream 用的**只读**取样：某个会话在 [since, until] 之间的原文，最多 limit 条。
  *
  * 右端是**闭区间**：写入和取样可能落在同一毫秒（真机上"刚说完话就整理"就是这个情形），
  * 用 `at < until` 会把最新那句漏掉 —— CI 上就因此红过一次。
  *
  * 为什么要它：Dream 原来只看「她已经总结出来的记忆」，没有原始对话可以核对
  * —— 记忆写错了它也没法发现（Anthropic 那篇《The components of agent memory》里
  * 「Mt. Moon」那个案例：记错一次，后面几轮一路信下去）。原文是唯一的地面真值。
  *
  * 只读、有上限、失败返回空：取样只是锦上添花，不能因为它把 Dream 拖挂。
  * @param {{channel?:string, since:number, until:number, limit?:number}} o
  * @returns {Array<{who:string, self:boolean, content:string, at:number}>}
  */
 sample({ channel = '', since = 0, until = Date.now(), limit = 40 } = {}) {
  try {
   const db = this.open();
   if (!db) return [];
   const n = Math.min(200, Math.max(1, Math.floor(Number(limit) || 40)));
   const rows = channel !== ''
    ? db.prepare('SELECT who,self,content,at FROM chat_text WHERE channel_id=? AND at>=? AND at<=? ORDER BY at DESC LIMIT ?').all(channel, since, until, n)
    : db.prepare('SELECT who,self,content,at FROM chat_text WHERE at>=? AND at<=? ORDER BY at DESC LIMIT ?').all(since, until, n);
   return rows.map((r) => ({ who: String(r.who ?? ''), self: r.self === 1, content: String(r.content ?? ''), at: Number(r.at) || 0 }));
  } catch { return []; }
 }

 /**
  * 关键词检索原文（PR1）。只读、有上限。
  *
  * 返回 `{ok,rows,error}` 而不是裸数组：**检索失败必须和「确实没有」分开**
  * （`.catch(() => [])` 会把索引断掉和空结果混成同一个值，这是本项目踩过的坑）。
  *
  * 首次调用对账一次（老库的 chat_text 没有 fts 行），库太大（>5 万行）跳过对账 ——
  * 检索照常工作，只是升级前的旧行查不到。
  *
  * @param {string} query
  * @param {{channel?:string, limit?:number}} o
  * @returns {{ok:boolean,rows:Array<{id:number,who:string,self:boolean,content:string,at:number,snippet:string}>,error?:string}}
  */
 search(query,{channel='',limit=12}={}){
  try{
   const db=this.open();
   if(!db)return {ok:false,rows:[],error:'聊天存档还没建起来'};
   // 首次对账：老库的 chat_text 没有对应 fts 行，不补就永远查不到
   if(!this.ftsChecked){
    this.ftsChecked=true;
    const fix=rebuildFts(db);
    if(!fix.ok)this.log('warn',`[fish-soul] 聊天存档检索索引没补全：${fix.reason}`);
    else if(fix.fixed>0)this.log('info',`[fish-soul] 聊天存档检索索引补齐 ${fix.fixed} 行`);
   }
   return searchChatText(db,query,{channel,limit});
  }catch(e){return {ok:false,rows:[],error:e instanceof Error?e.message:String(e)};}
 }
 remove(channel) {
  if (!validId(channel)) return {ok:false,error:'请选择聊天通道'};
  try {
    const db=this.open();
    const changed=db?Number(db.prepare('DELETE FROM chat_text WHERE channel_id=?').run(channel).changes):0;
    this.notify(channel);
    db?.exec('PRAGMA wal_checkpoint(TRUNCATE)');
    return {ok:true,changed};
  } catch { return {ok:false,error:'清理聊天存档失败'}; }
 }
 start(){this.prune();this.timer=setInterval(()=>this.prune(),3600000);this.timer.unref?.();}
 stop(){clearInterval(this.timer);try{this.db?.close();}catch{/* 已经关了 / 句柄失效：stop 是收尾路径，抛出去只会掩盖调用方的真正意图 */}this.db=null;}
}
