// 可选联调。使用 DSH_HOST_MODULES 指定的独立宿主包，所有对话和回复均为合成数据。
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const top = fileURLToPath(new URL('../.test-labs/', import.meta.url));
mkdirSync(top, {recursive:true});
const base = realpathSync.native(top);
const dir = mkdtempSync(join(base,'fish-plus-lab-'));
let ctx, data;
try {
  const env = process.env;
  env.APPDATA = env.HOME = env.USERPROFILE = env.DSH_HOME = env.FISH_SOUL_PLUS_HOME = dir;
  globalThis.fetch = () => { throw new Error('测试禁止联网'); };
  const {hostImport} = await import('../lib/hippocampus/compaction-preset.js');
  const host = name => hostImport('@deepseek-ai/'+name);
  const {Context} = await host('cordis');
  const {LlmAdapter,createUserMessage} = await host('dsh-llm');
  const {SessionId} = await host('dsh-session');
  const {registerAgentSections} = await import('../lib/routes.js');
  const {createHostBudget} = await import('../lib/hippocampus/host-budget.js');
  const {createMemoryDelta} = await import('../lib/hippocampus/delta.js');
  const {assembleLayers,layerSettings} = await import('../lib/hippocampus/context-layers.js');
  const {fixture,scope,now} = await import('./scenarios.js');
  ctx = new Context();
  async function mount(name, config) {
    const plugin = await host('dsh-'+name);
    await ctx.plugin(plugin.default ?? plugin,config).await();
  }
  await mount('session-store');
  await mount('llm');
  await mount('session-persistence-jsonl',{root:join(dir,'sessions'),compression:'none'});
  for (const name of ['session-data-persisted','session-projection','agent']) await mount(name);
  await mount('system-prompt',{includeHarnessIdentity:false});
  await mount('tools');
  await mount('tool-registry-native');
  await mount('agent-loop',{maxParallelToolCalls:10});
  await mount('token-meter');
  const requests = [], reports = [], errors = [];
  class Offline extends LlmAdapter {
    async resolveModel(provider,model) {
      return {provider,id:model,name:model,context:{contextWindow:8192},defaultMaxTokens:512};
    }
    async *stream(req) {
      requests.push(req);
      const text = '好的。';
      yield {type:'block-start',index:0,blockType:'text'};
      yield {type:'text-delta',index:0,text};
      yield {type:'block-end',index:0,block:{type:'text',text}};
      yield {type:'finish',reason:{kind:'stop'}};
    }
  }
  ctx.llm.registerAdapter(['test'],new Offline());
  ctx.on('agent/error',err=>{ errors.push(err); });
  const sessionId = SessionId('fish-soul-plus-demo');
  const {agent} = await ctx.agents.create({sessionId,agentOptions:{provider:'test',model:'test'}});
  data = fixture();
  const fact = '上次加班结束后，我们去了青桔书店。';
  data.add(fact);
  const memory = createMemoryDelta(data.db);
  const hostBudget = createHostBudget(ctx);
  const fixedText = '仅使用当前受众的信息。';
  const query = '上次加班之后呢？';
  registerAgentSections(agent.ctx,{
    personaText:'离线人格',rulesText:'隔离规则',log:(level,msg)=>{if(level==='error') errors.push(msg);},
    hostBudget,buildContextBlock(arg) {
      const pressure = hostBudget.measure(arg,{total:2400,fixedText,input:query});
      const delta = memory.open({sessionId,session:agent.session,scopes:[scope],now});
      const plan = data.hip.plan(scope,{text:query,delta});
      const {lines,selected,stats} = assembleLayers({settings:layerSettings(),pressure,plans:[{plan}],invalidated:delta.invalidated});
      const block = [fixedText,...lines].join('\n');
      delta.record(block,selected);
      reports.push(stats.tokens);
      return block;
    }
  });
  async function step(text) {
    const before = requests.length;
    agent.followup(createUserMessage({source:{kind:'user'},content:[{type:'text',text}]}));
    await agent.whenIdle();
    assert.deepEqual(errors,[]);
    assert.equal(requests.length,before+1);
    assert.equal(reports.length,requests.length);
    const req = requests.at(-1);
    const prompts = JSON.stringify(req.messages.filter(m=>m.role==='system'));
    assert.ok(prompts.includes('离线人格') && prompts.includes('隔离规则'));
    const snap = req.messages.findLast(m=>m.source?.kind==='runtime-context');
    const block = snap?.source.sections.find(s=>s.name==='fish-soul')?.text;
    assert.ok(block?.includes(fixedText));
    assert.ok(snap.content.some(c=>c.text?.includes(block)));
    const report = reports.at(-1);
    assert.equal(report.source,'host',JSON.stringify(report));
    assert.equal(report.reserved,512);
    return block;
  }
  const first = await step(query);
  assert.ok(first.includes(fact));
  const second = await step(query);
  assert.ok(second.includes(first.match(/〔忆[0-9a-f]+〕/u)[0]) && !second.includes(fact));
  assert.ok(requests.at(-1).messages.some(m=>m.content?.some(c=>c.text?.includes(first))));
  assert.equal(reports.at(-1).skipped,1);
  const {default:Engine} = await import('../lib/compaction.js');
  const engine = new Engine(ctx,{auto:false,thresholdRatio:0.8,headroomTokens:0,retainTokens:1,maxTokens:128});
  engine.bindFishSession(agent,()=>({sessionId,channelId:scope.channelId,master:true,note(){}}));
  const result = await engine.compactNow(agent,new AbortController().signal,'verify-plus');
  assert.ok(result.summary[0].text.includes(query));
  assert.doesNotMatch(result.summary[0].text,/青桔书店|受众|离线人格|旧快照/);
  assert.ok((await step(query)).includes(fact));
  assert.ok(reports.at(-1).invalidated>0);
  const tight = await step(query+'紧'.repeat(7900));
  assert.equal(tight,fixedText);
  assert.equal(reports.at(-1).limit,0);
  console.log('DSH offline integration OK',JSON.stringify(reports));
} finally {
  try { await ctx?.fiber.dispose(); }
  finally {
    data?.db.close();
    assert.equal(dirname(realpathSync.native(dir)),base);
    assert.match(basename(dir),/^fish-plus-lab-[a-z0-9]+$/i);
    rmSync(dir,{recursive:true,force:true,maxRetries:3});
  }
}
