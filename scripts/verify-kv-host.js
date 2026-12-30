// 两个独立的 Node 进程，共用一次性 DSH JSONL。验证适配器收到的消息前缀，不估算服务端命中率。
import assert from 'node:assert/strict';
import { fork } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { once } from 'node:events';
import { withLab, withOfflineHost } from './offline-host.js';

async function verify({ctx,agent,sessionId,send,errors}, previous=[]) {
  const {createHostBudget} = await import('../lib/hippocampus/host-budget.js');
  const hostBudget = createHostBudget(ctx);
  let prefix;
  const {buildStaticRulesBlock,registerAgentSections} = await import('../lib/routes.js');
  const session = {channelId:'private:demo',desktop:false};
  const resume = previous.length>0;
  const state = {web:!resume,configured:!resume};
  let evaluations=0, stepNumber=resume?6:0;
  const deps = {
    sessions:new Map([[sessionId,session]]), groupList:{},
    persona:{name:'鱼',anchor:'测试锚点',postHistory:'{{char}}的固定补充'},
    currentConfig:{behavior:{outFilter:{enabled:true}}},
    webToolsReady:()=>state.web,webConfig:()=>({enabled:state.configured,provider:'host'}),
    webToolName:()=> 'web_search',hostWebAvailable:()=>false
  };
  registerAgentSections(agent.ctx,{
    personaText:'稳定人格',hostBudget,
    rulesText:arg=>{
      evaluations++;
      return buildStaticRulesBlock({...deps,split:true,agentId:arg.agent.id});
    },
    buildContextBlock:arg=>{
      prefix=hostBudget.prefix(arg);
      return '本轮离线动态内容 '+stepNumber;
    },
    log:(level,msg)=>{if(level==='error') errors.push(msg);}
  });

  async function step(expected) {
    const calls=evaluations;
    const {messages}=await send('离线提问 '+(++stepNumber));
    assert.equal(prefix,resume || stepNumber===1 ? 'first' : expected.length ? 'changed' : 'stable');
    assert.equal(evaluations,calls+1);
    // 比对适配器端完整消息序列，不只检查人设段是否一致。
    assert.equal(JSON.stringify(messages.slice(0,previous.length)),JSON.stringify(previous));
    const added=messages.slice(previous.length);
    assert.ok(added.some(m=>m.source?.kind==='runtime-context' &&
      m.content.some(c=>c.text?.includes('本轮离线动态内容 '+stepNumber))));
    const updates=added.filter(m=>m.role==='system');
    const changed=updates.flatMap(m=>m.source.sections.map(s=>s.name));
    assert.deepEqual(changed,expected);
    if (!expected.length) assert.equal(updates.length,0);
    assert.equal(messages.filter(m=>m.role==='system' && m.content.some(c=>c.text==='稳定人格')).length,1);
    console.log('step',stepNumber,'prefix messages',previous.length,'updated sections',JSON.stringify(changed));
    previous=messages;
    return updates.flatMap(m=>m.content).map(c=>c.text).join('\n');
  }
  if (resume) {
    await step([]);
    assert.ok(previous.some(m=>m.role==='user' && m.content.some(c=>c.text==='离线提问 1')));
    return;
  }
  await step(['fish-soul-persona','fish-soul-rules','fish-soul-channel','fish-soul-web']);
  await step([]);
  state.web=false;
  assert.match(await step(['fish-soul-web']),/不能上网/);
  state.configured=false;
  assert.match(await step(['fish-soul-web']),/fish-soul-web no longer apply/);
  session.desktop=true;
  assert.match(await step(['fish-soul-channel']),/fish-soul-channel no longer apply/);
  session.desktop=false;
  assert.match(await step(['fish-soul-channel']),/QQ 回复规则/);
  return previous;
}

if (process.argv[2]==='--seed' && process.send) {
  const messages=await withOfflineHost(verify);
  process.send(messages);
} else {
  await withLab(async()=>{
    const child=fork(fileURLToPath(import.meta.url),['--seed'],{windowsHide:true,serialization:'advanced'});
    let previous;
    child.once('message',messages=>{previous=messages;});
    const [status]=await once(child,'exit');
    assert.equal(status,0);
    assert.ok(previous?.length);
    await withOfflineHost(host=>verify(host,previous),{resume:true});
    console.log('DSH offline KV prefix and JSONL resume OK');
  });
}
