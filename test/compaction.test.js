import test from 'node:test';
import assert from 'node:assert/strict';
import { createFishPresets,fishPlugins } from '../lib/hippocampus/compaction-preset.js';
import { dialogueSummary,scopedEngine } from '../lib/hippocampus/compaction-engine.js';
import { layerSettings,assembleLayers } from '../lib/hippocampus/context-layers.js';

const channelId='private:omega';
const settings=layerSettings();
const msg=(kind,text,source={},role='user',id='m')=>({role,id,source:{kind,...source},content:[{type:'text',text}]});
const fish=(text,extra={})=>msg('fish-soul/qq',text,{channelId,dialogueChars:text.length,...extra});
const reply=(id='answer')=>msg('model','模型草稿不可见',{},'assistant',id);
const audience={channelId,master:false,settings,delivered:id=>id==='answer'?'我来带水':undefined,note(){}};
const baseRows=[{name:'cordis:group',group:true,isolate:{compaction:true},config:[
  {name:'@deepseek-ai/dsh-compaction-basic',config:{thresholdRatio:.77}}, {name:'@deepseek-ai/dsh-command-compact'}
]}];

test('宿主压缩只保留本通道真实交流，跳过工具、主动、系统、识图、未送达草稿及陌生来源',()=>{
  const note=fish('约好看云内部文件路径',{dialogueChars:4});
  note.content.push({type:'text',text:'识图内部信息'});
  const messages=[msg('system-prompt','系统规则',{},'system'),note,msg('runtime-context','临时提示'),
    msg('tool','工具返回',{},'tool'),reply(),msg('user','桌面私聊'),reply('failed'),
    fish('另一个人',{channelId:'private:alien'}),reply(),msg('fish-soul/proactive','主动消息'),reply(),
    fish('不参考',{interject:true}),msg('unknown','未知来源'),reply(),msg('compact-checkpoint','来源不清的旧摘要')];
  const s=dialogueSummary(messages,audience,settings);
  assert.match(s,/约好看云/);
  assert.equal(s.match(/我来带水/g).length,1);
  assert.doesNotMatch(s,/系统规则|内部|识图|临时提示|工具|草稿|另一个人|主动|不参考|未知来源|旧摘要|桌面私聊/);
  assert.doesNotMatch(dialogueSummary([fish('我来问'),reply('failed')],audience,settings),/我来带水|模型草稿/);
});

test('再压缩只取飞鱼自己生成的摘录，保留更正并限制累计长度',()=>{
  const s=dialogueSummary([fish('约好周六')],audience,settings);
  const prev=msg('compact-checkpoint','宿主包装');
  prev.content.push({type:'text',text:s},{type:'text',text:'系统结束符'});
  assert.doesNotMatch(dialogueSummary([prev],{...audience,channelId:'private:another'},settings),/周六/);
  assert.throws(()=>dialogueSummary([fish('保留原话')],audience,{...settings,keepTurns:0,briefItems:0}),/保留当前对话/);
  const changed=dialogueSummary([prev,fish('改到周日'),fish('记得吗')],audience,{...settings,keepTurns:1});
  assert.match(changed,/改到周日/);
  assert.doesNotMatch(changed,/周六|宿主包装|系统结束符/);
  assert.equal(changed.match(/飞鱼对话摘录/g).length,1);
  const large=dialogueSummary(Array.from({length:2000},(_,i)=>fish(i+'🐟'.repeat(333))),audience,{...settings,budget:500});
  assert.ok(large.length<=500 && large.isWellFormed());
  assert.match(large,/1999/);
});

test('隔离预设只替换唯一基础引擎，保留预设其余插件、配置和原对象',()=>{
  const copy=structuredClone(baseRows);
  const next=fishPlugins(baseRows);
  assert.deepEqual(baseRows,copy);
  assert.equal(next[0].config[0].name,'dsh-fish-soul-plus/compaction');
  assert.deepEqual(next[0].config[0].config,copy[0].config[0].config);
  assert.deepEqual(next[0].config[1],copy[0].config[1]);
  assert.throws(()=>fishPlugins(baseRows[0].config),/未隔离/);
  assert.throws(()=>fishPlugins([...baseRows,...baseRows]),/唯一/);
  assert.throws(()=>fishPlugins([]),/唯一/);
});

test('专用预设并发注册一次，普通会话沿用宿主，退役、取消或未绑定时不冒险压缩',async()=>{
  let passed=0,installed=0,unloaded=0;
  class Base {async summarize(){passed++;return 'original';}}
  const Engine=scopedEngine(Base);
  const engine=new Engine();
  const agent={id:'fish-soul-plus-demo',session:{}};
  const registry={readDocument:()=>({content:JSON.stringify(baseRows)}),register:async()=>{installed++;return ()=>{unloaded++;};},
    resolve:id=>({id}),serviceFor:()=>engine};
  let cleanup;
  const row={channel_id:channelId,status:'active'};
  const gateway={chatForSession:()=>row,bound:new Map(),isMasterPrivateChat:()=>false};
  const api=createFishPresets({ctx:{effect:fn=>{cleanup=fn();}},gateway,getConfig:()=>({}),log:()=>{},parse:JSON.parse});
  assert.deepEqual(await Promise.all([api.select(registry,'base'),api.select(registry,'base')]),['fish-soul-plus-base','fish-soul-plus-base']);
  assert.equal(installed,1);
  const input={messages:[fish('确定行程'),reply()]};
  assert.equal(await engine.summarize(input,{session:{},id:'other'}),'original');
  await assert.rejects(engine.summarize(input,agent),/尚未核实/);
  api.bind(registry,agent,channelId);
  api.delivered(agent.id,'private:elsewhere','answer','别的聊天');
  const first=await engine.summarize(input,agent);
  assert.doesNotMatch(first.summary[0].text,/别的聊天/);
  api.delivered(agent.id,channelId,'answer','确认送达');
  assert.match((await engine.summarize(input,agent)).summary[0].text,/确认送达/);
  await assert.rejects(engine.summarize(input,agent,AbortSignal.abort()),{name:'AbortError'});
  row.status='retired';
  await assert.rejects(engine.summarize(input,agent),/已变更/);
  assert.equal(passed,1);
  assert.deepEqual(api.status(),{state:'active',runs:2});
  cleanup();assert.equal(unloaded,1);
  registry.resolve=id=>({id,broken:'unsupported'});
  assert.equal(await api.select(registry,'fallback'),'fallback');
  assert.equal(unloaded,2);
  assert.equal(api.status().state,'fallback');
});

test('层间竞争按最终展示计费，标题、标点和换行都计入，关联必须有展示的直接依据',()=>{
  const item=(id,layer,n,viaId=null)=>({id,layer,text:'记录'+id,line:'记录'+id+'字'.repeat(n),viaId});
  const plans=[{name:'甲',plan:{items:[item(1,'direct',110),item(2,'connect',18,1),item(3,'recent',70)]}},
    {name:'乙',plan:{items:[item(4,'direct',750),item(5,'connect',3,4),item(6,'handoff',70)]}}];
  const window={recentLines:['x'],brief:[],lines:['摘'.repeat(500)],spent:500,fit:n=>({lines:['摘'.repeat(n)],brief:[],recentLines:['x'],spent:n,truncated:true})};
  for (const budget of [500,800,1050,2000,6000]) {
    const {lines,stats,selected}=assembleLayers({settings:{...settings,budget},window,plans,hint:'同一提示',reason:'cold',
      group:[{id:1,content:'重复项'},{id:98,content:'公开'}],backlog:Array.from({length:300},(_,i)=>'第'+i+'🐟'.repeat(200))});
    assert.equal(stats.spent,lines.join('\n').length);
    assert.ok(stats.spent<=budget);
    assert.equal(lines.join('').match(/同一提示/g).length,1);
    assert.doesNotMatch(lines.join(''),/重复项/);
    assert.ok(lines.join('').isWellFormed());
    assert.ok(selected.some(x=>x.id===1));
    assert.ok(!selected.some(x=>x.id===5)||selected.some(x=>x.id===4));
  }
});
