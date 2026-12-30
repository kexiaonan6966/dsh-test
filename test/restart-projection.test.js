import test from 'node:test';
import assert from 'node:assert/strict';
import { checkpointLabel } from '../lib/hippocampus/compaction-engine.js';
import { projectedDialogue } from '../lib/hippocampus/restart.js';
import { createContextManager } from '../lib/hippocampus/context-window.js';

const channelId='private:123', sessionId='fish-123';
const scope={channelId, ownerId:'user:master',inGroup:false};
const label=checkpointLabel({channelId,sessionId});

test('只排除被同一飞鱼检查点实际替换的对话，保留同时间遗漏的消息和其他来源',()=>{
  const event=(seq,msg)=>({seq,type:'user/message',data:msg,time:100});
  const question=(seq,channel=channelId)=>event(seq,{id:'q'+seq,role:'user',source:{kind:'fish-soul/qq',channelId:channel}});
  const checkpoint=(seq,sources,marker=label)=>({
    ...event(seq,{role:'user',source:{kind:'compact-checkpoint'},content:[{}, {type:'text',text:marker+'\n正文'}]}),
    surfaceOp:{op:'replace',startSeq:sources[0],endSeq:sources.at(-1)},sourceEventSeqs:[seq-2,seq-1,...sources]
  });
  const events=[question(0),question(1),question(2),question(3,'private:other'),question(4),question(5)];
  events[8]=checkpoint(8,[0,1,3]);
  events[11]=checkpoint(11,[8,4]);
  events[14]=checkpoint(14,[5],'别人的摘要');
  const session={id:sessionId,surface:{nodes:[11,14]},eventAt:seq=>events[seq],inheritedEventCount:1,
    deriveEventMessage:event=>event.data};
  const covered=projectedDialogue(session,sessionId,channelId);
  const seen=(i,origin='gateway')=>covered({role:'user',origin,messageId:'q'+i,at:1});
  assert.deepEqual([0,1,2,3,4,5].map(i=>seen(i)),[false,true,false,false,true,false]);
  assert.equal(seen(1,'desktop'),false);
  assert.equal(seen(6),false);
  events[11].sourceEventSeqs=[];
  assert.equal(projectedDialogue(session,sessionId,channelId)({role:'user',messageId:'q1',at:1}),false);
});

test('已覆盖的更正仍淘汰旧约定，重排不将更早的闲聊提升为近期原话',()=>{
  const history=createContextManager();
  const rows=['明天约好去北门','不相关的闲聊','改到南门'].map((text,i)=>({
    ...scope,role:'user',origin:'gateway',text,sessionId,messageId:'q'+i,at:Date.now()
  }));
  assert.equal(history.restore(scope,sessionId,rows),3);
  for (const keepTurns of [0,1,3]) {
    const w=history.snapshot(scope,{sessionId,keepTurns});
    assert.match(w.lines.join(''),/南门/);
    const p=w.project(row=>row.messageId==='q2');
    assert.equal(p.covered,1);
    assert.doesNotMatch(p.lines.join(''),/北门|南门/);
    assert.doesNotMatch(p.fit(250).lines.join(''),/北门|南门/);
    if (keepTurns<=1) assert.deepEqual(p.lines,[]);
  }
});
