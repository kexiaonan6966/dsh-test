import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync,mkdtempSync,realpathSync,rmSync,linkSync,writeFileSync,readFileSync,existsSync } from 'node:fs';
import { join,dirname,basename } from 'node:path';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import { labHome } from '../lib/lab-home.js';

const top=fileURLToPath(new URL('../.test-labs/',import.meta.url));
const sid='fish-soul-plus-lab', channel='private:demo', group='group:demo';
const line=(extra={})=>({sessionId:sid,messageId:'question',origin:'gateway',
  role:'user',ownerId:'user:demo',self:false,who:'小甲',text:'明天去书店。',...extra});
const reply=(extra={})=>line({self:true,role:'assistant',delivered:true,who:'鱼',
  messageId:'answer',text:'好，我记住了。',...extra});
async function fixture(t) {
  mkdirSync(top,{recursive:true});
  const base=realpathSync.native(top);
  const root=mkdtempSync(join(base,'fish-plus-lab-'));
  const dir=join(root,'fish-soul');
  mkdirSync(dir);
  const env=process.env;
  env.HOME=env.USERPROFILE=env.DSH_HOME=env.FISH_SOUL_PLUS_HOME=env.APPDATA=root;
  delete env.DSH_HOST_MODULES;
  const cfg={chatArchive:{enabled:true,days:30,channels:[]},hippocampus:{}};
  const open=[],events=[];
  t.after(()=>{
    for(const archive of open) archive.stop();
    assert.equal(dirname(realpathSync.native(root)),base);
    assert.match(basename(root),/^fish-plus-lab-[a-z0-9]+$/i);
    rmSync(root,{recursive:true,force:true,maxRetries:3});
  });
  const { ChatArchive }=await import('../lib/chat-archive.js');
  function create() {
    const archive=new ChatArchive({getConfig:()=>cfg,onInvalidate:c=>events.push(c)});
    open.push(archive);
    return archive;
  }
  return {archive:create(),create,dir,dbPath:join(dir,'chat-archive.db'),cfg,events};
}

test('旧库仍可搜索。关闭重开后只恢复同一会话和通道中已核实身份的消息',async t=>{
  const {archive,create,dbPath}=await fixture(t);
  const db=new DatabaseSync(dbPath);
  db.exec('CREATE TABLE chat_text(id INTEGER PRIMARY KEY, channel_id TEXT NOT NULL, who TEXT NOT NULL, self INTEGER NOT NULL, content TEXT NOT NULL, at INTEGER NOT NULL)');
  db.prepare('INSERT INTO chat_text(channel_id,who,self,content,at) VALUES(?,?,?,?,?)').run(channel,'小甲',0,'旧版桂花蜜',Date.now());
  db.close();
  archive.add(channel,line({origin:'desktop',messageId:123,text:'明天去书店。【文件 备注 内容】附件噪声'}));
  archive.add(channel,reply());
  archive.add(channel,line({sessionId:'other',text:'别的会话'}));
  archive.add('private:other',reply({text:'别的通道'}));
  archive.stop();
  const next=create();
  const rows=next.recover(sid,channel);
  assert.deepEqual(rows.map(x=>x.text),['明天去书店。','好，我记住了。']);
  assert.equal(rows[0].messageId,'123');
  assert.equal(rows[0].origin,'desktop');
  assert.equal(rows[0].visibility,'normal');
  assert.ok(rows[0].at<=Date.now() && rows[0].archiveId===2);
  assert.equal(rows[1].delivered,true);
  assert.equal(rows[1].ownerId,'user:demo');
  assert.deepEqual(next.receipt(sid,channel,'answer'),rows[1]);
  assert.equal(next.receipt(sid,channel,123),undefined);
  assert.equal(next.receipt('other',channel,'answer'),undefined);
  assert.equal(next.recover(sid+"' OR 1=1 --",channel).length,0);
  assert.equal(next.search('桂花蜜',{channel}).rows[0].content,'旧版桂花蜜');
  assert.ok(next.list(channel).items.some(i=>i.content.includes('附件噪声')));
  assert.doesNotMatch(JSON.stringify(next.list(channel)),/sessionId|ownerId|messageId/);
  assert.equal(next.db.prepare("SELECT count(*) AS n FROM pragma_table_info('chat_resume') WHERE name IN ('text','content')").get().n,0);
});

test('重启后 300 条消息恢复第 12 条约定和最近原话，大于 16 KiB 的原文仍可在存档查看',async t=>{
  const {archive,create}=await fixture(t);
  const large='记住'+'字'.repeat(5500);
  for(let i=1;i<=300;++i) archive.add(channel,line({messageId:i,text:i===12?'约好带三脚架':'闲聊第'+i+'句'}));
  archive.add(channel,line({messageId:'large',text:large}));
  archive.add(channel,reply({messageId:'long',text:large}));
  archive.stop();
  const next=create();
  const rows=next.recover(sid,channel);
  assert.equal(rows.length,192);
  assert.equal(rows[0].messageId,'12');
  assert.equal(rows[1].messageId,'110');
  assert.equal(rows.at(-1).messageId,'300');
  assert.equal(next.receipt(sid,channel,'long'),undefined);
  assert.equal(next.list(channel).items[0].content,large);
});

test('无可信来源或送达凭据的行不生成恢复记录，主动、插话、工具、未知身份和抖音均排除',async t=>{
  const {archive}=await fixture(t);
  const bad=[{sessionId:''},{sessionId:null},{sessionId:'null'},{origin:undefined},{origin:'robot'},{messageId:''},{messageId:'undefined'},
    {messageId:' '},{ownerId:'user:unknown'},{source:{kind:'tool'}},{role:'assistant'},
    {proactive:true},{interject:true},{draft:true},{injected:true},{visibility:'hidden'},
    {sent:false},{status:'failed'},{channelId:group},{text:'【文件 日程 内容】杂音'}];
  bad.forEach((extra,i)=>archive.add(channel,line({messageId:String(i),...extra})));
  archive.add(channel,reply({delivered:undefined}));
  archive.add(channel,reply({delivered:false}));
  archive.add(channel,reply({proactive:true}));
  archive.add(group,line({visibility:'private'}));
  archive.add(group,line({private:true}));
  archive.add('douyin:demo',line());
  assert.equal(archive.db.prepare('SELECT count(*) AS n FROM chat_resume').get().n,0);
  assert.equal(archive.receipt(sid,channel,'answer'),undefined);
  assert.equal(archive.recoverable('douyin:demo'),false);
  assert.ok(archive.state().count>0);
});

test('多人合批按真实成员去重，重发不改写原话，群内已送达助手回复有独立身份',async t=>{
  const {archive}=await fixture(t);
  archive.add(group,line());
  archive.add(group,line({text:'重复批次'}));
  archive.add(group,line({ownerId:'user:other',text:'另一个人'}));
  archive.add(group,reply({ownerId:null}));
  const rows=archive.recover(sid,group);
  assert.deepEqual(rows.map(row=>row.ownerId),['user:demo','user:other','self']);
  assert.deepEqual(rows.map(row=>row.text),['明天去书店。','另一个人','好，我记住了。']);
  assert.equal(archive.receipt(sid,group,'answer').ownerId,'self');
  archive.add(channel,reply());
  archive.add(channel,reply({ownerId:'user:other'}));
  assert.equal(archive.receipt(sid,channel,'answer'),undefined);
});

test('禁用恢复、关闭存档、收窄白名单和手工失效不删原文，重新开启不复活旧标记',async t=>{
  const {archive,cfg,events,dbPath}=await fixture(t);
  cfg.chatArchive.enabled=false;
  archive.add(channel,line());
  assert.equal(existsSync(dbPath),false);
  cfg.chatArchive.enabled=true;
  archive.add(channel,line());
  archive.add(group,line());
  cfg.chatArchive.channels=[group];
  assert.deepEqual(archive.recover(sid,channel),[]);
  archive.prune();
  cfg.chatArchive.channels=[];
  assert.deepEqual(archive.recover(sid,channel),[]);
  assert.equal(archive.recover(sid,group).length,1);
  assert.deepEqual(events,[channel]);
  cfg.hippocampus.restart=false;
  archive.prune();
  archive.add(channel,line());
  cfg.hippocampus.restart=true;
  assert.deepEqual(archive.recover(sid,group),[]);
  assert.deepEqual(archive.recover(sid,channel),[]);
  archive.add(channel,line());
  cfg.chatArchive.enabled=false;
  archive.prune();
  cfg.chatArchive.enabled=true;
  assert.deepEqual(archive.recover(sid,channel),[]);
  archive.add(group,line());
  archive.add(channel,line());
  archive.invalidate(channel);
  assert.deepEqual(archive.recover(sid,channel),[]);
  assert.equal(archive.recover(sid,group).length,1);
  archive.invalidate();
  assert.deepEqual(archive.recover(sid,group),[]);
  assert.equal(archive.state().count,6);
  assert.equal(events.at(-1),undefined);
});

test('实时时间范围取存档天数和 72 小时的交集，不取未来、过期记录，恢复总数最多 192 条',async t=>{
  const {archive,cfg}=await fixture(t);
  const start=Date.now(), day=86_400_000;
  let now=start;
  t.mock.method(Date,'now',()=>now);
  for(let i=0;i<198;i++) archive.add(channel,line({messageId:i}));
  const rows=archive.recover(sid,channel);
  assert.equal(rows.length,192);
  assert.equal(rows[0].messageId,'6');
  assert.equal(rows.at(-1).messageId,'197');
  now=start-1;
  assert.deepEqual(archive.recover(sid,channel),[]);
  now=start+day;
  cfg.chatArchive.days=1;
  assert.deepEqual(archive.recover(sid,channel),[]);
  archive.prune();
  cfg.chatArchive.days=30;
  assert.deepEqual(archive.recover(sid,channel),[]);
  archive.add(channel,reply());
  now=start+4*day-1;
  assert.equal(archive.receipt(sid,channel,'answer').delivered,true);
  now++;
  assert.equal(archive.receipt(sid,channel,'answer'),undefined);
  archive.prune();
  assert.equal(archive.db.prepare('SELECT count(*) AS n FROM chat_resume').get().n,0);
  assert.ok(archive.state().count>0);
});

test('编辑和删除原文、标记损坏及数据库操作失败时不返回过时凭据，索引与原文同步提交',async t=>{
  const {archive,events}=await fixture(t);
  archive.add(channel,line());
  archive.add(channel,reply());
  archive.db.exec("UPDATE chat_resume SET owner_id='user:spoof' WHERE self=0");
  assert.equal(archive.recover(sid,channel).length,1);
  archive.db.exec("UPDATE chat_text SET content='旧记录已改写' WHERE self=1");
  assert.equal(archive.receipt(sid,channel,'answer'),undefined);
  archive.add(group,line());
  assert.deepEqual(archive.remove(channel),{ok:true,changed:2});
  assert.deepEqual(events,[channel]);
  assert.deepEqual(archive.recover(sid,channel),[]);
  assert.equal(archive.recover(sid,group).length,1);
  archive.db.exec('DELETE FROM chat_text');
  assert.equal(archive.db.prepare('SELECT count(*) AS n FROM chat_resume').get().n,0);
  archive.db.exec("CREATE TRIGGER test_failure BEFORE INSERT ON chat_resume BEGIN SELECT RAISE(ABORT,'模拟故障'); END");
  assert.doesNotThrow(()=>archive.add(channel,line()));
  assert.equal(archive.failures,1);
  assert.equal(archive.state().count,0);
  assert.equal(archive.db.prepare('SELECT count(*) AS n FROM chat_fts').get().n,0);
  archive.db.close();
  assert.deepEqual(archive.recover(sid,channel),[]);
  assert.equal(archive.receipt(sid,channel,'answer'),undefined);
  archive.invalidate(channel);
  assert.equal(archive.recoverable(channel),false);
});

test('实验目录拒绝存档数据库与 WAL、SHM 或 journal 链接的共享文件',async t=>{
  const {dir,archive,dbPath}=await fixture(t);
  const other=join(dir,'fake');
  writeFileSync(other,'synthetic');
  for(const suffix of ['','-wal','-shm','-journal']){
    linkSync(other,dbPath+suffix);
    assert.throws(()=>labHome(),/外部链接/);
    assert.throws(()=>archive.open(true),/外部链接/);
    rmSync(dbPath+suffix);
  }
  assert.equal(readFileSync(other,'utf8'),'synthetic');
});
