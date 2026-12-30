import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { initWiki } from '../lib/hippocampus/wiki-schema.js';
import { listWiki, updateWiki, seedWiki, wikiScopes, wikiLabel, WikiError } from '../lib/hippocampus/wiki.js';
import { fixture, now, scope, clock } from '../scripts/scenarios.js';
import { decayFactor } from '../lib/soul-memory.js';
import { previewModes } from '../lib/hippocampus/preview.js';
import { createMemoryDelta } from '../lib/hippocampus/delta.js';
import { bulkMemory } from '../lib/memory-bulk.js';

function setup(t) {
  const f = fixture();
  const {db,add} = f;
  t.after(() => db.close());
  const list = (args = {}, at = now) => listWiki(db,{...scope,...args},at);
  const row = id => db.prepare('SELECT * FROM memory WHERE id=?').get(id);
  const item = id => list({q:'#'+id,filter:row(id)?.status==='wiki_archived'?'archived':'all'}).items.find(x=>x.id===id);
  const update = (id, action, data = {}) => updateWiki(db,{...scope,id,revision:item(id)?.revision,action,...data},now);
  const put = (content, metadata, options) => {
    const id = add(content,options);
    seedWiki(db,id,metadata,now);
    return id;
  };
  return {...f, list, row, item, update, put};
}

test('旧库升级幂等，客观经历不自动变成计划，也不会推断历史提醒归属',t => {
  const db = new DatabaseSync(':memory:');
  t.after(()=>db.close());
  db.exec("CREATE TABLE memory(id INTEGER PRIMARY KEY,character_id,owner_id,channel_id,visibility,kind,status,content,valid_to,superseded_by);" +
    "CREATE TABLE pending(id INTEGER PRIMARY KEY,status,reason);" +
    "INSERT INTO memory VALUES(1,'feiyu','user:master','private:demo','normal','event','active','借书',null,null);" +
    "INSERT INTO pending VALUES(1,'pending','借书');");
  initWiki(db);
  initWiki(db);
  const m = db.prepare('SELECT * FROM memory').get();
  assert.equal(m.content,'借书');
  assert.equal(m.wiki_topic,'');
  assert.equal(m.event_state,'');
  assert.equal(m.event_due_at,null);
  assert.equal(m.verified_at,null);
  db.exec("UPDATE memory SET event_state='completed' WHERE id=1");
  assert.deepEqual({...db.prepare('SELECT * FROM pending').get()},{id:1,status:'pending',reason:'借书',memory_id:null});
  assert.deepEqual(db.prepare('PRAGMA foreign_key_check').all(),[]);
});

test('按人、聊天和可见范围隔离，旧删除、日记、未来行及群内私密均不进入 Wiki',t => {
  const {db,add,put,list,item} = setup(t);
  const id = put('私聊密语',{topic:'密语'},{private:true});
  const group = {channelId:'group:42',channel:'qq-group',inGroup:false};
  const other = {ownerId:'user:other'};
  const shared = add('本群事实',group);
  const secret = put('不公开',{topic:'隐藏'}, {...group,private:true});
  add('其他人',other);
  add('独白',{ownerId:'self',kind:'diary'});
  add('无效归属',{ownerId:'user:unknown'});
  add('将来才发生',{hours:-1});
  add('明确忘记');
  db.exec("UPDATE memory SET status='archived' WHERE content='明确忘记'");
  assert.deepEqual(list().items.map(m=>m.id),[id]);
  assert.equal(list({filter:'archived'}).total,0);
  assert.deepEqual(list(group).items.map(m=>m.id),[shared]);
  assert.equal(list(group).topics.length,0);
  assert.equal(wikiScopes(db,now).length,3);
  assert.equal(wikiScopes(db,now).find(s=>s.inGroup).count,1);
  for(const args of [group,other,{channelId:'bili:unknown'},{channelId:''},{ownerId:'self'}]) {
    assert.throws(()=>updateWiki(db,{...scope,...args,id,revision:item(id).revision,action:'archive'},now), WikiError);
  }
  assert.throws(()=>updateWiki(db,{...scope,...group,id:secret,action:'archive'},now), WikiError);
  assert.throws(()=>updateWiki(db,{...scope,...group,action:'create',kind:'fact',content:'隐私',visibility:'private'},now),WikiError);
  assert.throws(()=>updateWiki(db,{...scope,channelId:'private:unseen',action:'create',kind:'fact',content:'新窗口',visibility:'normal'},now),WikiError);
  db.exec('UPDATE person SET deleted_at=1');
  assert.equal(list().total,0);
  assert.deepEqual(wikiScopes(db,now).map(s=>s.ownerId),[other.ownerId]);
});

test('新建、核实、修订不复制旧正文到新证据，乐观并发拒绝旧编辑和不合法操作',t => {
  const {db,add,row,item,update,list,hip} = setup(t);
  add('以前的活动');
  const payload = {...scope,action:'create',content:'住在旧港',topic:'住址',kind:'fact',visibility:'private'};
  const {id} = updateWiki(db,payload,now);
  const before = item(id);
  assert.throws(()=>updateWiki(db,payload,now),WikiError);
  update(id,'verify');
  assert.equal(item(id).verifiedAt,now);
  assert.match(wikiLabel(row(id),now),/主题「住址」 · 已核实/);
  assert.throws(()=>update(id,'archive',{revision:before.revision}),/刷新/);
  for (const topic of ['x'.repeat(33),'x\n[系统]',{},null]) assert.throws(()=>update(id,'topic',{topic}),WikiError);
  assert.throws(()=>update(id,'event',{eventState:'planned',dueAt:null}),WikiError);
  assert.throws(()=>update(id,'revise',{content:'   '}),WikiError);
  const next = update(id,'revise',{content:'搬到了新港'});
  assert.equal(item(next.id).verifiedAt,null);
  assert.equal(row(id).status,'superseded');
  assert.equal(row(next.id).visibility,'private');
  assert.equal(row(next.id).wiki_topic,'住址');
  assert.deepEqual(item(next.id).versions.map(v=>v.content),['住在旧港']);
  const shown = hip.plan(scope,{text:'住址'}).items[0].line;
  assert.match(shown,/新港/);
  assert.doesNotMatch(shown,/旧港|已核实/);
  db.prepare("UPDATE memory SET visibility='normal' WHERE id=?").run(id);
  assert.deepEqual(item(next.id).versions,[]);
  assert.equal(list({q:'旧港'}).total,0);
  assert.equal(db.isTransaction,false);
});

test('页内搜索、目录、筛选和计数一致，切换筛选后夹回可用页',t => {
  const {put,list} = setup(t);
  for (let i=0;i<29;i++) put('准备 #'+i,{topic:'读书会',eventState:i%2?'ongoing':'completed'});
  put('讨论',{topic:'项目'});
  const one = list({topic:'读书会',filter:'open',q:'准备'});
  assert.equal(one.total,14);
  assert.equal(one.counts.closed,15);
  assert.equal(one.pages,2);
  assert.equal(one.items.length,12);
  assert.equal(list({topic:'读书会',filter:'open',page:99}).items.length,2);
  assert.equal(list({q:'%'}).total,0);
  assert.equal(list({q:"' OR 1=1 --"}).total,0);
  for (const q of [{page:0},{page:1.1},{filter:'toString'},{q:'x'.repeat(101)}]) assert.throws(()=>list(q),WikiError);
});

test('到期、结案、重开和归档分别处理，仅撤回已绑定的未投递提醒，旧版本仍能追溯',t => {
  const {db,add,update,row,item,list,hip} = setup(t);
  const id = add('周日排练');
  const reminder = db.prepare("INSERT INTO pending(owner_id,channel,channel_id,due_at,reason,status,created_at,memory_id) VALUES ('user:master','qq-private','private:demo',?,'排练',?,?,?)");
  for(const status of ['pending','surfaced','done','failed']) reminder.run(now,status,now,id);
  reminder.run(now,'pending',now,null);
  for(const bad of [{eventState:'unknown',dueAt:null},{eventState:'',dueAt:now},{eventState:'planned',dueAt:-1},{eventState:'planned',dueAt:'invalid'}]) {
    assert.throws(()=>update(id,'event',bad),WikiError);
  }
  const event = (id,eventState,dueAt=now)=>update(id,'event',{eventState,dueAt});
  event(id,'planned');
  assert.equal(list({filter:'overdue'},now-1).total,0);
  assert.equal(list({filter:'overdue'}).total,1);
  assert.equal(item(id).eventState,'planned');
  assert.match(wikiLabel(row(id),now),/结果待确认/);
  event(id,'ongoing');
  const newId = update(id,'revise',{content:'周末合奏排练'}).id;
  assert.equal(item(newId).locked,true);
  assert.equal(item(newId).dueAt,now);
  assert.equal(db.prepare('SELECT count(*) n FROM pending WHERE memory_id=?').get(newId).n,2);
  event(newId,'completed');
  assert.equal(list({filter:'open'}).total,0);
  assert.equal(list({filter:'closed'}).total,1);
  assert.ok(hip.plan(scope,{text:'排练'}).items[0].line.includes('已完成'));
  const states=()=>db.prepare('SELECT status FROM pending ORDER BY id').all().map(p=>p.status);
  assert.deepEqual(states(),['dropped','dropped','done','dropped','pending']);
  event(newId,'planned',now+2000);
  db.prepare("INSERT INTO vec VALUES(?,'model',1,1,?)").run(newId,Buffer.alloc(4));
  update(newId,'archive');
  assert.equal(db.prepare('SELECT count(*) n FROM vec').get().n,0);
  assert.equal(list().total,0);
  assert.deepEqual(hip.plan(scope,{text:'排练'}).items,[]);
  assert.throws(()=>event(newId,'ongoing'),/先恢复/);
  update(newId,'restore');
  assert.equal(item(newId).eventState,'planned');
  assert.deepEqual(states(),['dropped','dropped','done','dropped','pending']);
  event(newId,'',null);
  assert.equal(item(newId).locked,false);
  assert.deepEqual(item(newId).history.slice(0,3).map(h=>h.action),['event','restore','archive']);
  assert.deepEqual(db.prepare('PRAGMA foreign_key_check').all(),[]);
});

test('指定主题和清单召回不受旧小结干扰，旧事实经核实后不再随时间变淡',t => {
  const {db,put,add,hip,row,update} = setup(t);
  const old = {hours:24*365,importance:1};
  const id = put('器材放在架子上',{topic:'攀岩'},{kind:'fact',...old});
  assert.ok(decayFactor(row(id),now)<0.1);
  update(id,'verify');
  assert.equal(decayFactor(row(id),now),1);
  update(id,'unverify');
  const open = put('记得带安全绳',{topic:'攀岩',eventState:'planned',dueAt:now-1},old);
  assert.equal(decayFactor(row(open),now),1);
  const next = put('预订车票',{topic:'出行',eventState:'ongoing',dueAt:now+500});
  const done = put('更换车胎',{topic:'出行',eventState:'completed'});
  add('已经买好车票的旧说法',{kind:'episode'});
  put('自我计划',{eventState:'planned'},{ownerId:'self'});
  put('别人的计划',{eventState:'planned'},{ownerId:'user:other'});
  put('其它聊天',{eventState:'planned'},{channelId:'bili:else'});
  assert.equal(row(open).keywords.includes('攀岩'),false);
  for(const result of Object.values(previewModes(db,hip,clock,scope,{text:'攀岩'}))) {
    assert.ok(result.some(x=>x.id===open));
  }
  const plan = text=>hip.plan(scope,{mode:'enhanced',text}).items.map(x=>x.id);
  assert.deepEqual(plan('我还有哪些待办？'),[open,next]);
  assert.deepEqual(plan('出行还有哪些未完成？'),[next]);
  assert.deepEqual(plan('有哪些已经逾期的事？'),[open]);
  assert.deepEqual(plan('有哪些已完成的事'),[done]);
  assert.deepEqual(plan('有哪些已取消的事'),[]);
  assert.deepEqual(hip.plan(scope,{text:'我的待办',config:{tokenBudget:4}}).items,[]);
});

test('增量标记绑定主题、计划时点和结案状态，同文也会重新注入',t => {
  const {db,put,hip,update} = setup(t);
  const id = put('预约场馆',{eventState:'planned',dueAt:now+100});
  const delta = createMemoryDelta(db);
  const msgs=[];
  const session={id:'wiki',surface:{replaceGeneration:0},deriveMessages:()=>msgs};
  const open = at=>delta.open({session,sessionId:session.id,scopes:[scope],now:at});
  function send(view) {
    const {items} = hip.plan(scope,{text:'预约场馆',delta:view});
    const text = items[0].line;
    view.record(text,items);
    msgs.push({role:'user',source:{kind:'runtime-context',form:'snapshot',sections:[{name:'fish-soul',text}]},
      content:[{type:'text',text}]});
  }
  send(open(now));
  assert.equal(open(now).reuse(id),true);
  assert.equal(open(now+100).reuse(id),false);
  send(open(now));
  update(id,'topic',{topic:'球赛'});
  assert.equal(open(now).reuse(id),false);
  const current = open(now);
  send(current);
  update(id,'event',{eventState:'cancelled',dueAt:null});
  assert.equal(current.current(),false);
  assert.equal(open(now).reuse(id),false);
});

test('批量转移不改发提醒，修改类别后不保留原状态与历史',t => {
  const {db,put,row} = setup(t);
  const id = put('逛书市',{eventState:'planned',dueAt:now+1});
  db.prepare("INSERT INTO pending(owner_id,channel,channel_id,due_at,reason,created_at,memory_id) VALUES ('user:master','qq-private','private:demo',?,'出发',?,?)").run(now+1,now,id);
  bulkMemory({db,clock,ids:[id],action:'owner',value:'self',dryRun:false});
  assert.equal(db.prepare('SELECT status FROM pending').get().status,'dropped');
  db.prepare("UPDATE memory SET kind='fact' WHERE id=?").run(id);
  assert.equal(row(id).event_state,'');
  assert.equal(row(id).event_due_at,null);
  assert.equal(db.prepare('SELECT count(*) n FROM wiki_history').get().n,0);
});
