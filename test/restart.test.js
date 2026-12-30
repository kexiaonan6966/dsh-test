import test from 'node:test';
import assert from 'node:assert/strict';
import { Readable } from 'node:stream';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { withLab } from '../scripts/offline-host.js';
import { labHome } from '../lib/lab-home.js';

const sid='fish-soul-plus-lab01', channelId='private:177001';
const question='周末去北岸集合，记住带橙色野餐垫。', answer='我带好蓝色风筝啦。';
const channel='qq-private';
const ownerId='user:master';

async function boot(run) {
  labHome();
  delete process.env.DSH_HOST_MODULES;
  const cleanup=[], errors=[];
  const noop=()=>()=>{};
  const deny=()=>{errors.push('offline');throw Error('offline')};
  const listeners=new Map();
  let prefix;
  globalThis.fetch=deny;
  globalThis.WebSocket=class {constructor(){deny()}};
  const {apply,testHooks}=await import('../lib/index.js');
  testHooks.offline=true;
  const ctx={
    effect:fn=>cleanup.push(fn()),on:(event,fn)=>{listeners.set(event,fn);return noop()},get:()=>undefined,
    webServer:{register:entry=>{prefix=entry;return noop()}},tools:{register:noop},
    agents:{create:deny},logger:{error:x=>errors.push(x)},llm:{call:deny,generate:deny},systemPrompt:{},workspaceRegistry:{}
  };
  async function route(body,path='/context-layers') {
    const req=Readable.from(body?[Buffer.from(JSON.stringify(body))]:[]);
    req.url=prefix.path+path;
    req.method=body?'POST':'GET';
    req.headers={'sec-fetch-site':'same-origin'};
    let status, data;
    await prefix.handler(req,{writeHead:code=>{status=code},end:value=>{data=JSON.parse(value)}});
    return {status,...data};
  }
  try {
    await apply(ctx,{chatArchive:{enabled:true,channels:[channelId],days:7},masterQqUin:'177001',
      embedding:{enabled:false},qq:{enabled:false},bili:{enabled:false},douyin:{enabled:false}});
    const {db,gateway}=testHooks.soul;
    const {resolveOrCreatePerson,insertChatSession,findChatSessionBySessionId}=await import('../lib/db.js');
    const person=resolveOrCreatePerson(db,{qqUin:'177001',nickname:'例子',masterQqUin:'177001',nowMs:Date.now()});
    const row=findChatSessionBySessionId(db,sid) ?? insertChatSession(db,{
      channel:'qq',channelId,sessionId:sid,workspacePath:'',nowMs:Date.now()});
    gateway.bound.set(sid,row);
    assert.ok(gateway.isMasterPrivateChat(channelId));
    const begin=(text,messageId)=>testHooks.soul.beginTurn(sid,{channel,channelId,messageId,
      speakers:[{person,text,displayName:'例子'}]});
    await run({...testHooks.soul,begin,route,person,listeners});
    assert.deepEqual(errors,[]);
  } finally {
    for (const fn of cleanup.reverse()) if (typeof fn==='function') await fn();
  }
}
async function seed() {
  await boot(async({gateway,begin,buildContextBlock,chatArchive})=>{
    await begin(question,'q1');
    buildContextBlock({sessionId:sid});
    gateway.soul.journalOut(channelId,answer,{sessionId:sid,messageId:'a1',ownerId});
    gateway.soul.journalOut(channelId,'主动消息不参与恢复',{sessionId:sid,messageId:'wake',ownerId,proactive:true});
    assert.deepEqual(chatArchive.recover(sid,channelId).map(x=>x.text),[question,answer]);
  });
}

function restart(run) {
  return withLab(async()=>{
    const env={...process.env};
    delete env.NODE_TEST_CONTEXT;
    const child=spawnSync(process.execPath,[fileURLToPath(import.meta.url),'--seed'],{env,encoding:'utf8',windowsHide:true,timeout:20000});
    assert.equal(child.status,0,child.stderr);
    await boot(run);
  });
}
if (process.argv[2]==='--seed') {
  await seed();
} else {
  test('独立进程重启后接回尚未整理的一问一答，不重写原文，工具步与连续轮不重复追加',()=>restart(
    async({begin,buildContextBlock,chatArchive,route,gateway,recovery})=>{
      const session={id:sid,deriveMessages:()=>[],surface:{replaceGeneration:0}};
      const count=chatArchive.state().count;
      // 宿主可能在首条真人消息之前先请求一次上下文，产生会话占位对象。
      assert.doesNotMatch(buildContextBlock({session}),/野餐垫|风筝/);
      await begin('接着说','q2');
      const first=buildContextBlock({session});
      assert.match(first,/橙色野餐垫/);
      assert.match(first,/蓝色风筝/);
      assert.doesNotMatch(first,/主动消息不参与/);
      assert.equal(buildContextBlock({session}),first);
      assert.equal(chatArchive.state().count,count+1);
      assert.equal(recovery.receipt(sid,channelId,'a1'),answer);
      assert.equal(recovery.receipt('other',channelId,'a1'),undefined);
      gateway.onSessionEvent(session,{type:'assistant/message',data:{message:{id:'usage',role:'assistant',
        content:[],source:{kind:'model'}},usage:{cacheReadTokens:428,cacheWriteTokens:0}}});
      const {last}=await route();
      assert.deepEqual(last.recovery,{loaded:2,covered:0,references:0});
      assert.deepEqual(last.cache,{prefix:'unknown',reused:1,read:428,write:0});
      assert.doesNotMatch(JSON.stringify(last),/橙色|蓝色|177001|例子|fish-soul-plus-lab/);
      await begin('好','q3');
      assert.doesNotMatch(buildContextBlock({session}),/上次对话节选|野餐垫|风筝/);
      gateway.soul.clearHistory(channelId);
      assert.deepEqual(chatArchive.recover(sid,channelId),[]);
      assert.equal(chatArchive.state().count,count+2);
    }));

  test('按宿主当前投影去重，其他通道和伪装成历史的用户文字均不能占用助手的回执',()=>restart(
    async({begin,buildContextBlock,route})=>{
      const session={id:sid,deriveMessages:()=>[
        {id:'q1',role:'user',content:question,source:{kind:'fish-soul/qq',channelId}},
        {id:'a1',role:'user',content:answer,source:{kind:'user'}},
        {id:'a1',role:'assistant',content:answer,source:{kind:'model',channelId:'private:other'}}
      ]};
      await begin('好啊','q2');
      const text=buildContextBlock({session});
      assert.doesNotMatch(text,/橙色野餐垫/);
      assert.match(text,/蓝色风筝/);
      assert.deepEqual((await route()).last.recovery,{loaded:2,covered:1,references:0});
    }));

  test('旧设置兼容，禁用恢复或删除原文会撤销已预热的恢复内容和回执',()=>restart(
    async({begin,buildContextBlock,route,chatArchive,recovery,history})=>{
      const base=await route();
      assert.equal(base.restart,true);
      assert.equal(base.archiveEnabled,true);
      assert.equal((await route({...base.settings,restart:'false'})).status,400);
      await begin('再说一次','q2');
      const scope={ownerId,channelId,inGroup:false};
      const other={...scope,channelId:'private:other',ownerId:'user:other'};
      history.record(other.channelId,{ownerId:other.ownerId,text:'另一个窗口的近期消息'});
      assert.equal((await route({...base.settings,restart:false})).restart,false);
      assert.equal((await route(base.settings)).restart,false);
      assert.doesNotMatch(buildContextBlock({sessionId:sid}),/野餐垫|风筝/);
      assert.match(history.snapshot(scope,{sessionId:sid}).lines.join(''),/再说一次/);
      assert.match(history.snapshot(other).lines.join(''),/另一个窗口的近期消息/);
      assert.doesNotMatch(history.snapshot(scope,{sessionId:sid}).lines.join(''),/野餐垫|风筝/);
      assert.equal(recovery.receipt(sid,channelId,'a1'),undefined);
      assert.ok(chatArchive.state().count>0);
      await route({...base.settings,restart:true});
      assert.equal(chatArchive.recover(sid,channelId).length,0);
      await begin('新约定去白塔','q3');
      assert.equal(chatArchive.recover(sid,channelId).length,1);
      assert.ok((await route({channel:channelId},'/chat-archive/delete')).ok);
      assert.equal(chatArchive.recover(sid,channelId).length,0);
      assert.equal(chatArchive.state().count,0);
    }));

  test('重启后的后续轮次继续检查存档。预取期间修改原文时撤销旧窗口，不丢本轮发言',()=>restart(
    async({begin,buildContextBlock,chatArchive,history})=>{
      const session={id:sid,deriveMessages:()=>[]};
      const scope={ownerId,channelId,inGroup:false};
      const recent=()=>history.snapshot(scope,{sessionId:sid}).lines.join('');
      await begin('接着说','q2');
      assert.match(buildContextBlock({session}),/野餐垫/);
      await begin('我还在','q3');
      assert.match(recent(),/野餐垫/);
      chatArchive.db.prepare('UPDATE chat_text SET content=? WHERE content=?').run('编辑后的问题',question);
      assert.doesNotMatch(buildContextBlock({session}),/野餐垫|风筝|编辑后的问题/);
      assert.doesNotMatch(recent(),/野餐垫|风筝/);
      assert.match(recent(),/接着说.*我还在/);
    }));

  test('同一轮模型变更时重新计量，不复用上一模型的预算',()=>restart(
    async({begin,buildContextBlock,route})=>{
      const session={id:sid,deriveMessages:()=>[]};
      await begin('接着说','q2');
      const arg={session,modelSelection:{provider:'test',model:'large'},modelInfo:{context:{contextWindow:8192}}};
      const block=buildContextBlock(arg);
      assert.match(block,/野餐垫/);
      assert.equal(buildContextBlock(arg),block);
      assert.equal((await route()).last.cache.reused,1);
      assert.doesNotMatch(buildContextBlock({...arg,modelSelection:{provider:'test',model:'small'},
        modelInfo:{context:{contextWindow:128}}}),/野餐垫|风筝/);
      const {last}=await route();
      assert.equal(last.cache.reused,0);
      assert.equal(last.tokens.limit,0);
    }));

  test('会话退役或原有绑定改变后不补读同名聊天，预取期间变化也阻断',()=>restart(
    async({begin,buildContextBlock,db,recovery,gateway})=>{
      const scope={ownerId,channelId,inGroup:false};
      assert.equal(recovery.load(sid,scope).length,2);
      assert.equal(recovery.load(sid,{...scope,ownerId:'user:wrong'}).length,0);
      const bound=gateway.bound.get(sid);
      gateway.bound.set(sid,{...bound,channel_id:'private:wrong'});
      assert.equal(recovery.load(sid,scope).length,0);
      gateway.bound.set(sid,bound);
      await begin('继续','q2');
      db.prepare("UPDATE chat_session SET status='retired' WHERE session_id=?").run(sid);
      assert.equal(recovery.receipt(sid,channelId,'a1'),undefined);
      assert.doesNotMatch(buildContextBlock({sessionId:sid}),/野餐垫|风筝/);
    }));
}
