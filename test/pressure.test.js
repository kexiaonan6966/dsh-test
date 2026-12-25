import test from 'node:test';
import assert from 'node:assert/strict';
import { dispatchMethods } from '../lib/gateway-dispatch.js';
import { sessionMethods } from '../lib/gateway-session.js';
import { openMemoryDatabase, insertChatSession, findChatSession } from '../lib/db.js';

const sid = 'first';
const channel = 'private:101';
const session = {requestHeader:()=>({config:{model:'mock',provider:'local'}})};
function host() {
  let count=0;
  const h = {
    cfg:{enabled:true}, total:7500, cw:10000, turn:1, ready:true,
    ctx:{tokenMeter:{measure:()=>({totalTokens:h.total})},llm:{resolveModelInfo:async()=>({context:{contextWindow:h.cw}})}},
    bound:new Map([[sid,{channel_id:channel}]]),turns:new Map(),
    getConfig:()=>({sessions:{autoReset:h.cfg}}),
    soul:{turnNumber:()=>h.turn,prepareHandoff:()=>h.ready?{sessionId:sid}:null},
    resetSession:async (key,reason,checkpoint)=>{
      assert.equal(checkpoint.sessionId,sid);
      assert.equal(key,channel);
      count++;
      return {sessionId:'second'};
    },
    rotates:()=>count, run:()=>dispatchMethods.maybeRotateByPressure.call(h,session,sid,channel)
  };
  return h;
}
test('自动换新须显式开启，缺计量、模型、有效读数、身份或交接均保持当前会话',async()=>{
  for (const disable of [
    h=>{h.cfg.enabled=false;}, h=>{h.cfg.ratio=2;}, h=>{h.ctx.tokenMeter=null;},h=>{h.ctx.llm=null;},
    h=>{h.cw=NaN;}, h=>{h.total=NaN;}, h=>{h.total=Infinity;}, h=>{h.ready=false;},
    h=>{h.bound.clear();}, h=>{h.turns.set(sid,{});}, h=>{h.bound.get(sid).channel_id='group:101';},
    h=>{h.ctx.tokenMeter.measure=()=>{throw new Error('offline');};}
  ]){
    const h=host();
    disable(h);
    assert.equal(await h.run(),false);
    assert.equal(h.rotates(),0);
  }
});

test('默认 75% 触发，设置高比例时保留回复空间，测量中途来了新一轮则取消',async()=>{
  const h=host();
  h.total=7499;
  assert.equal(await h.run(),false);
  h.total=7500;
  assert.equal(await h.run(),true);
  h.cfg.ratio=0.95;
  h.total=8749;
  assert.equal(await h.run(),false);
  h.total=8750;
  assert.equal(await h.run(),true);
  const pending=h.run();
  h.turn++;
  assert.equal(await pending,false);
  assert.equal(h.rotates(),2);
});

test('会话锁内校验旧 ID、未完成回合和交接游标，新建失败不退役旧行',async t=>{
  const db = openMemoryDatabase();
  t.after(()=>db.close());
  insertChatSession(db,{channel:'qq',channelId:channel,sessionId:sid,workspacePath:'',title:'离线测试',nowMs:1});
  let created=0, committed=0;
  const h = {db,turns:new Map(),agentsService:()=>({}),runExclusiveForSession:(_id,fn)=>fn(),
    createSession:async()=>{created++;throw new Error('模拟宿主拒绝创建');}};
  const cp={sessionId:sid,current:()=>true,commit:()=>{committed++;}};
  const reset = checkpoint=>sessionMethods.resetSession.call(h,channel,'测试换窗',checkpoint);
  assert.equal(await reset({...cp,sessionId:'retired'}),null);
  assert.equal(await reset({...cp,current:()=>false}),null);
  h.turns.set(sid,{});
  assert.equal(await reset(cp),null);
  h.turns.clear();
  assert.equal(created,0);
  await assert.rejects(reset(cp),/模拟宿主拒绝创建/);
  assert.equal(created,1);
  assert.equal(committed,0);
  assert.equal(findChatSession(db,'qq',channel).session_id,sid);
});
