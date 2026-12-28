import test from 'node:test';
import assert from 'node:assert/strict';
import { createHostBudget } from '../lib/hippocampus/host-budget.js';

const opts={total:2400,fixedText:'保留',input:'现在',staticText:'人设'};
const modelSelection={provider:'test',model:'small'};
const base={modelSelection,modelInfo:{context:{contextWindow:1024}}};
const session={requestHeader:()=>({config:{...modelSelection,maxTokens:320},tools:[]})};

test('先预留回复、固定段和输入，按当前模型计量，不使用旧模型的回复上限',()=>{
  const b=createHostBudget({tokenMeter:{measure:()=>({totalTokens:500})}});
  const full=b.measure({...base,session},opts);
  assert.deepEqual(full,{limit:160,source:'host',contextWindow:1024,measured:500,reserved:320,fixed:2,overhead:42});
  assert.equal(b.measure({...base,session,modelSelection:{...modelSelection,model:'other'}},opts).reserved,128);
  assert.equal(b.measure({...base,agent:{session,options:{maxTokens:512}}},opts).limit,0);
  assert.equal(b.measure({session},opts).source,'estimate');
  assert.equal(b.measure({session},opts).limit,2400);
  assert.equal(b.register({on(){throw Error()}}),false);
});

test('异常计量、缺失请求头或损坏的历史降级到估计，不丢弃聊天',()=>{
  const host={requestHeader(){throw Error()},deriveMessages:()=>[
    {content:'文'.repeat(210)}, {content:[{type:'text',text:'字'.repeat(320)}]}
  ]};
  for (const value of [null,{},-1,0.5,Infinity,Number.MAX_VALUE]) {
    const b=createHostBudget({tokenMeter:{measure:()=>{if(value===null)throw Error();return {totalTokens:value}}}});
    const r=b.measure({...base,session:host},opts);
    assert.equal(r.source,'estimate');
    assert.equal(r.limit,1024-128-2-42-2-530-16);
    assert.equal(b.measure({...base,session:{deriveMessages(){throw Error()}}},opts).limit,850);
  }
});

async function prepare(ctx,tools,signal) {
  const b=createHostBudget(ctx), events={};
  const registered=b.register({systemPrompt:{refreshContext(){}},on(name,cb){events[name]=cb}});
  assert.ok(registered);
  const assembly={contexts:[{name:'fish-soul',text:''},{name:'other',text:'其他'}],tools,sections:[{text:'人格'}]};
  const agent={session:{}};
  const arg={agent,modelSelection,signal};
  assert.equal(await events['system-prompt/assemble'](null,{...arg,toolStep:{}},()=>assembly),assembly);
  const d={kind:'enter',messages:[{content:[{text:'长输入'}]},{source:{kind:'runtime-context'},content:'噪'.repeat(500)}]};
  assert.equal(await events['agent/pre-step'](arg,()=>d),d);
  return {b,arg};
}

test('组装时计入本轮工具、静态段和其他动态段，预估时不重复计量运行时快照',async()=>{
  const tools=[{name:'demo'}];
  const ctx={llm:{resolveModelInfo:async()=>({...base.modelInfo,defaultMaxTokens:160})},
    tokenMeter:{estimateMessage:()=>80,measure:(_s,header)=>({totalTokens:header.tools===tools?260:999})}};
  const {b,arg}=await prepare(ctx,tools);
  const r=b.measure(arg,opts);
  assert.equal(r.source,'host');
  assert.equal(r.limit,1024-160-260-80-2-2-2-32);
  assert.equal(b.measure({...arg,modelSelection:{...modelSelection,model:'other'}},opts).limit,2400);
  const cycle=[{}];cycle[0].tools=cycle;
  const fallback=await prepare({llm:ctx.llm},cycle);
  assert.equal(fallback.b.measure(fallback.arg,opts).limit,0);
});

test('取消本轮时，不等待忽略取消信号的模型元数据提供器',async()=>{
  const control=new AbortController();
  const {b,arg}=await prepare({llm:{resolveModelInfo(){
    queueMicrotask(()=>control.abort());
    return new Promise(()=>{});
  }}},[],control.signal);
  assert.equal(b.measure(arg,opts).source,'estimate');
  assert.equal(b.measure(arg,opts).limit,2400);
});
