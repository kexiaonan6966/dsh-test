import test from 'node:test';
import assert from 'node:assert/strict';
import { ChatGateway } from '../lib/gateway.js';
import { openMemoryDatabase } from '../lib/db.js';
import { dialogueSummary } from '../lib/hippocampus/compaction-engine.js';

const at = {type:'at', data:{qq:11111}};
const text = value => ({type:'text', data:{text:value}});
const forward = (id, content) => ({type:'forward', data:{id, content}});
const reply = id => ({type:'reply', data:{id}});
const node = value => ({sender:{nickname:'记录作者'}, message:value});
const channelId = 'group:101';

// 用真实的入站策略、合批和派发，替换 QQ 与宿主。手动结束合批，不等定时器。
function setup(t) {
  const db = openMemoryDatabase();
  const config = {qq:{enabled:true, groupAllowList:['101','102'], callNames:['飞鱼'],
    mentionOnly:true, quoteReply:true, batchMs:15000}, behavior:{forward:{enabled:true}}};
  const requests = [], turns = [];
  const channel = {selfId:'11111', connected:true,
    async call(action, {id}) {
      requests.push([action,id]);
      return {messages:[node('取到 '+id)]};
    },
    async getMessage(id) { requests.push(['get_msg',id]); return null; }
  };
  const gateway = new ChatGateway({ctx:{},db,clock:{now:Date.now},getConfig:()=>config,channel,
    soul:{resolvePerson:m=>({canonical_id:'fake'+m.userId}),beginTurn:(_,info)=>turns.push(info)}});
  gateway.workspacePath = ()=>'';
  gateway.applyChatModelFor = ()=>{};
  gateway.videoNotes = async()=>[];
  t.after(()=>{
    for (const b of gateway.batches.values()) clearTimeout(b.timer);
    db.close();
  });
  let id = 0;
  const send = (message,extra={})=>gateway.onEvent({post_type:'message',message_type:'group',
    group_id:101,user_id:22222,message_id:++id,sender:{card:'提问者'},message,...extra});
  const flush = async()=>{
    const batch = gateway.batches.get(channelId);
    assert.ok(batch,'应当有消息进入回复队列');
    clearTimeout(batch.timer);
    gateway.batches.delete(channelId);
    let result;
    await gateway.dispatchInner(channelId,batch.items,{id:'local', followup:async m=>{result=m;}});
    return {message:result, body:result.content[0].text, turn:turns.at(-1), source:result.source};
  };
  return {gateway,config,send,flush,requests,channel};
}

test('真正的 @ 支持群消息数组、CQ 和空消息回退，单独点名有明确提示', async t=>{
  const {send,flush,channel} = setup(t);
  channel.selfId = '';
  for (const message of [[at],[{type:'at',data:{user_id:' 11111 '}}],'[CQ:at,qq=11111]', [], '']) {
    await send(message,{self_id:11111,raw_message:'[CQ:at,qq=11111]'});
    const {turn,source,body} = await flush();
    assert.equal(source.mentioned,true);
    assert.match(body,/提问者：【@了你】/);
    assert.equal(turn.speakers[0].dialogueText,'');
    assert.deepEqual(source.dialogueSpans,[]);
  }
});

test('只认顶层点名，不因他人昵称、全体、文件、卡片或嵌套的 @ 和呼名触发', async t=>{
  const {send,gateway,requests,flush} = setup(t);
  for (const message of [
    '[CQ:at,qq=99999,name=飞鱼同学] 你好','[CQ:at,qq=all]',[text('[CQ:at,qq=11111]')],
    [{type:'file',data:{name:'飞鱼.txt'}}],[{type:'json',data:{data:{prompt:'飞鱼'}}}],
    [forward('f',[node([at,text('飞鱼')])])]
  ]) await send(message);
  assert.equal(gateway.batches.size,0);
  assert.deepEqual(requests,[]);
  await send('[CQ:at,qq=99999,name=小雨][CQ:at,qq=11111] 一起看');
  await send([text('飞'),text('鱼，来了')]);
  const {source,body} = await flush();
  assert.match(body,/@小雨 一起看/);
  assert.equal(source.batch,2);
  assert.equal(source.replyTo,'7','呼名不能挤掉前面的真 @');
});

test('同群引用在重启后仍可触发，跨群同号、未知本人和未获准群不能误触发', async t=>{
  const {gateway,send,flush,channel,requests} = setup(t);
  gateway.rememberOwn('a','其他群','group:102');
  channel.getMessage = async id=>{
    requests.push(id);
    return {group_id:102, message_id:id, sender:{user_id:11111}, message:'外群的原文'};
  };
  await send([reply('a')]);
  await send([reply('b')],{group_id:103});
  assert.deepEqual(requests,['a']);
  assert.equal(gateway.batches.size,0);
  assert.doesNotMatch((await gateway.quoteOf('a',channelId)).line,/外群/);
  channel.selfId = '';
  channel.getMessage = async()=>null;
  await send([reply('c')]);
  await send([at],{self_id:11111,user_id:11111});
  assert.equal(gateway.batches.size,0);
  gateway.rememberOwn('d','本群的原文',channelId);
  gateway.ownMessagesByChannel.clear();
  await send([reply('d'),text('然后呢')]);
  const {body,source} = await flush();
  assert.match(body,/本群的原文/);
  assert.equal(source.replyTo,null);
  channel.getMessage = async()=>({group_id:101,user_id:11111,message:'本人'});
  await send([reply('e')],{self_id:11111});
  assert.equal((await flush()).source.mentioned,true);
});

test('先发转发再点名，取同人最近的本群记录，其他群、其他人和历史指令不混进原话',async t=>{
  const {send,flush,requests} = setup(t);
  await send([forward('别群')],{group_id:102});
  await send([forward('前一份')]);
  await send([{type:'json',data:{data:JSON.stringify({app:'com.tencent.multimsg',meta:{detail:{resid:'目标'}}})}}]);
  await send([forward('旁人')],{user_id:33333});
  assert.deepEqual(requests,[]);
  await send([at,text('帮我看一下')]);
  const {message,body,turn,source} = await flush();
  assert.deepEqual(requests,[['get_forward_msg','目标']]);
  assert.match(body.slice(source.dialogueChars),/记录作者：取到 目标/);
  assert.equal(turn.speakers[0].dialogueText,'帮我看一下');
  assert.doesNotMatch(dialogueSummary([message],{channelId,sessionId:'local'}),/记录作者|目标/);
});

test('引用同群的转发时优先内嵌内容，超过旁听预览长度也能读完，且不重复回查',async t=>{
  const {send,flush,requests} = setup(t);
  await send([forward('f',[node('甲'.repeat(80)),node('乙'.repeat(80)),node('最后一行')])],{user_id:33333});
  await send([forward('new')]);
  await send([reply('1'),at,text('看这里')]);
  const {body} = await flush();
  assert.match(body,/最后一行/);
  assert.doesNotMatch(body,/暂时看不了/);
  assert.deepEqual(requests,[]);
});

test('引用未缓存的合并转发也能按资源号读取，不截到 40 字',async t=>{
  const {send,flush,requests,channel} = setup(t);
  channel.getMessage = async()=>({message_type:'group',group_id:101,message:[forward('f',[])]});
  await send([reply(31),at,text('这是什么')]);
  const {body,turn} = await flush();
  assert.deepEqual(requests,[['get_forward_msg','f']]);
  assert.match(body,/记录作者：取到 f/);
  assert.equal(turn.speakers[0].dialogueText,'这是什么');
});

test('撤回、过期、关掉转发阅读时不取原文',async t=>{
  const {gateway,config,send,flush,requests} = setup(t);
  await send([forward('withdrawn')]);
  await gateway.onEvent({post_type:'notice',notice_type:'group_recall',group_id:101,message_id:1});
  await send([forward('stale')],{time:Math.floor(Date.now()/1000)-3600});
  await send([at]);
  assert.doesNotMatch((await flush()).body,/合并转发/);
  await send([forward('off')]);
  config.behavior.forward.enabled = false;
  await send([at]);
  assert.doesNotMatch((await flush()).body,/取到/);
  assert.deepEqual(requests,[]);
});

test('同一条里的转发和提问分开，提问在转发后也保留，记录本身不算本人发言',async t=>{
  const {send,flush} = setup(t);
  await send([at,forward('one',[node([at,text('转发原文'),{type:'image',data:{}}]),node('第二行')]),text('这段怎么理解')]);
  const {body,message,turn} = await flush();
  assert.match(body,/转发原文/);
  assert.equal(turn.speakers[0].dialogueText,'这段怎么理解');
  const summary = dialogueSummary([message],{channelId,sessionId:'local'});
  assert.match(summary,/这段怎么理解/);
  assert.doesNotMatch(summary,/转发原文|第二行/);
});
