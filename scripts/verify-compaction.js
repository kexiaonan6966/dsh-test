// 可选契约测试。DSH_HOST_MODULES 指向独立的 node_modules/@deepseek-ai 目录。
import { mkdtempSync,mkdirSync,realpathSync,rmSync,readFileSync } from 'node:fs';
import { join,dirname,basename } from 'node:path';
import { fileURLToPath } from 'node:url';
import assert from 'node:assert/strict';
const base=fileURLToPath(new URL('../.test-labs/',import.meta.url));
mkdirSync(base,{recursive:true});
const dir=mkdtempSync(join(realpathSync(base),'fish-plus-lab-'));
try {
  const env=process.env;
  env.DSH_HOME=env.FISH_SOUL_PLUS_HOME=env.HOME=env.USERPROFILE=dir;
  globalThis.fetch=()=>{throw new Error('离线测试禁止联网');};
  const { hostImport,createFishPresets }=await import('../lib/hippocampus/compaction-preset.js');
  const { default:Engine }=await import('../lib/compaction.js');
  const { BasicCompactionEngine }=await hostImport('@deepseek-ai/dsh-compaction-basic');
  const { Context }=await hostImport('@deepseek-ai/cordis');
  const ctx=new Context();
  const id='fish-soul-plus-demo', channelId='private:demo';
  const events=[];
  const session={id,surface:{nodes:[],replaceGeneration:0}, get seq(){return events.length;},
    requestHeader:()=>({config:{provider:'mock',model:'offline'},tools:[{name:'tool_noise'}]}),
    append(type,data,opts){
      const e={type,data,seq:events.length,opts};events.push(e);
      if (opts?.surfaceOp?.op==='replace') {
        const {startSeq,endSeq}=opts.surfaceOp;
        const list=this.surface.nodes;
        const start=list.indexOf(startSeq),end=list.indexOf(endSeq);
        assert.ok(start>=0 && end>=start);
        list.splice(start,end-start+1,e.seq);
        this.surface.replaceGeneration++;
      }
      return e;
    },
    eventAt(seq){return events[seq];},deriveEventMessage(e){return e.data.message??e.data;}
  };
  const signal=new AbortController().signal;
  const agent={id,session,runMaintenance:fn=>fn(signal)};
  const gateway={bound:new Map(),chatForSession:()=>({channel_id:channelId,status:'active'}),isMasterPrivateChat:()=>true};
  let flushed=0;
  ctx.provide('sessions',{flush:async()=>{flushed++;}});
  ctx.provide('llm',{resolveModelInfo:async()=>({context:{contextWindow:6000}})});
  ctx.provide('tokenMeter',{measure:()=>({totalTokens:session.surface.nodes.length*1000,nodes:session.surface.nodes.map(seq=>({seq,tokens:1000,heuristicTokens:1000}))}),estimateMessage:()=>200});
  const engine=new Engine(ctx,{auto:false,thresholdRatio:.75,headroomTokens:200,retainTokens:100});
  assert.ok(engine instanceof BasicCompactionEngine);
  const presets=createFishPresets({ctx,gateway,getConfig:()=>({}),log:()=>{}});
  const doc=process.argv[2] ? readFileSync(process.argv[2],'utf8') :
    JSON.stringify([{name:'cordis:group',group:true,isolate:{compaction:true},config:[{name:'@deepseek-ai/dsh-compaction-basic'}]}]);
  let entry;
  const registry={readDocument:async()=>({content:doc}),register:async d=>{entry=d;return async()=>{};},
    resolve:id=>({id}),serviceFor:()=>engine};
  assert.equal(await presets.select(registry,'standard'),'fish-soul-plus-standard');
  assert.ok(JSON.stringify(entry.plugins).includes('dsh-fish-soul-plus/compaction'));
  presets.bind(registry,agent,channelId);
  presets.delivered(id,channelId,'reply','好，带上三脚架。');
  const put=(role,kind,text,key,extra={})=>{
    const m={id:key,source:{kind,...extra},role,content:[{type:'text',text}]};
    const e=session.append(role+'/message',role==='assistant'?{message:m}:m);
    session.surface.nodes.push(e.seq);
  };
  session.append('turn/start',{turn:1});
  put('user','user','周末去看云','q');
  put('user','runtime-context','提示词噪声','rt');
  put('assistant','model','草稿噪声','reply');
  put('user','fish-soul/proactive','主动指令','wake');
  put('assistant','model','主动输出','sent');
  put('user','fish-soul/qq','他人私聊','alien',{channelId:'private:b',dialogueChars:4});
  const r=await engine.compactIfNeeded(agent,'pressure',signal);
  const text=r.summary[0].text;
  assert.match(text,/周末去看云/);assert.match(text,/好，带上三脚架/);
  assert.doesNotMatch(text,/噪声|主动|他人/);
  assert.deepEqual(events.slice(-4).map(e=>e.type),['compaction/start','compaction/summary','user/message','compaction/end']);
  assert.equal(events.at(-2).data.source.kind,'compact-checkpoint');
  assert.equal(events.at(-2).opts.surfaceOp.op,'replace');
  assert.equal(events.at(-3).data.llmStreamCall,undefined);
  assert.equal(await engine.compactIfNeeded(agent,'pressure',signal),null);
  put('user','user','改到周日看云','q2');
  put('user','runtime-context','额外注入噪声','r2');
  const overflow=await engine.compactIfNeeded(agent,'context-overflow',signal);
  assert.match(overflow.summary[0].text,/改到周日看云/);
  assert.doesNotMatch(overflow.summary[0].text,/噪声|主动|他人/);
  session.append('turn/end',{turn:1});
  const manual=await engine.compactNow(agent,signal,'test-compact');
  assert.match(manual.summary[0].text,/改到周日看云/);
  assert.doesNotMatch(manual.summary[0].text,/噪声|主动|他人/);
  assert.equal(flushed,1);
  assert.equal(presets.status().runs,3);
  console.log('OK: BasicCompactionEngine pressure, overflow, manual, checkpoint replacement, flush and end');
} finally {
  assert.equal(dirname(realpathSync(dir)),realpathSync(base));
  assert.match(basename(dir),/^fish-plus-lab-[a-z0-9]+$/i);
  rmSync(dir,{recursive:true,force:true,maxRetries:3});
}
