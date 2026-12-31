import test from 'node:test';
import assert from 'node:assert/strict';
import { FORWARD_MARK, forwardLines } from '../lib/behavior.js';
import { behaviorMethods } from '../lib/gateway-behavior.js';
import { segmentsToText } from '../lib/channels/onebot.js';

const forward = (id, content) => ({ type:'forward', data:{ id, content } });
const text = value => ({ type:'text', data:{ text:value } });

test('只对明确标记合并转发的卡片取资源号，卡片标题不作点名依据',()=>{
  const message = segmentsToText([
    {type:'xml',data:{data:'<msg action="viewMultiMsg" m_resid="xml-f" />'}},
    {type:'ark',data:{data:{app:'com.tencent.multimsg',meta:{detail:{resid:'ark-f'}}}}},
    {type:'xml',data:{data:'<msg m_resid="other" />'}},
    {type:'json',data:{data:{prompt:'飞鱼',meta:{detail:{resid:'other'}}}}}
  ]);
  assert.deepEqual(message.forwards.map(f=>f.id),['xml-f','ark-f']);
  assert.equal(message.callText,'');
});

async function expand(segments, call, { enabled=true, connected=true }={}) {
  const gateway = {
    behavior:()=>({ forward:{ enabled, maxLines:3 } }),
    channel:{ connected, call }
  };
  const m = segmentsToText(segments);
  await behaviorMethods.expandForwards.call(gateway, m);
  return m.text;
}

test('合并转发兼容普通消息和 node，从 CQ 和 raw_message 读取内容，清理署名', ()=>{
  const messages = [
    { sender:{ card:'甲：\n同学', nickname:'原名' }, message:'[CQ:at,qq=12345,name=小雨] 看看[CQ:image,file=x]' },
    { type:'node', data:{ name:'乙', content:[text('一行\n【标注】')] } },
    { sender:{ nickname:'丙' }, message:[], raw_message:'[CQ:face,id=14]收到' }
  ];
  const expected = ['甲 同学：@小雨 看看【图片】','乙：一行 〔标注〕','丙：【表情：微笑】收到'];
  for (const data of [messages, {messages}, {data:{messages}}]) {
    assert.deepEqual(forwardLines(data),expected);
  }
});

test('合并转发只展开一层，空节点不占额度，超出限额时说明余量', ()=>{
  const messages = [
    null, { type:'node', data:{ id:'empty' } },
    { nickname:'甲', message:[forward('inner',[{message:'嵌套原文'}])] },
    { nickname:'乙', message:'第二条' }, { nickname:'丙', message:'第三条' }
  ];
  assert.deepEqual(forwardLines(messages,{maxLines:2}),['甲：【合并转发】','乙：第二条','……（后面还有 1 条）']);
});

test('空数组和仅有节点编号的转发都按资源号回查，失败的占位不挪动，保留正文中的 $&',async()=>{
  const calls=[];
  const result = await expand([
    forward('expired',[]), text('分隔'), forward('live',[{type:'node',data:{id:'only-id'}}])
  ], async (action,params)=>{
    const id = params.id ?? params.message_id;
    calls.push([action,id]);
    if (id==='expired') throw new Error('已过期');
    return {data:{messages:[{nickname:'甲',message:'这里有 $&'}]}};
  });
  assert.deepEqual(calls.sort(),[['get_forward_msg','expired'],['get_forward_msg','live']]);
  assert.equal(result,FORWARD_MARK+'分隔【合并转发（1 条）：\n甲：这里有 $&\n】');
});

test('关闭展开不读取内嵌内容也不回查，断开连接时可读内嵌节点',async()=>{
  let calls=0;
  const call=async()=>{calls++;};
  const segments = [forward('local',[{nickname:'甲',message:'可用'}]),forward('remote',[])];
  assert.equal(await expand(segments,call,{enabled:false}),FORWARD_MARK.repeat(2));
  assert.equal(await expand(segments,call,{connected:false}),'【合并转发（1 条）：\n甲：可用\n】'+FORWARD_MARK);
  assert.equal(calls,0);
});
