// 可选联调。使用 DSH_HOST_MODULES 指定的独立宿主包，所有对话和回复均为合成数据。
import assert from 'node:assert/strict';
import { withLab, withOfflineHost } from './offline-host.js';

async function verify({ctx,agent,sessionId,send,requests,errors}) {
  const {registerAgentSections} = await import('../lib/routes.js');
  const {createHostBudget} = await import('../lib/hippocampus/host-budget.js');
  const {createMemoryDelta} = await import('../lib/hippocampus/delta.js');
  const {assembleLayers,layerSettings} = await import('../lib/hippocampus/context-layers.js');
  const {fixture,scope,now} = await import('./scenarios.js');
  const reports = [];
  const data = fixture();
  try {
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
      const req = await send(text);
      assert.equal(reports.length,requests.length);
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
    data.db.close();
  }
}

await withLab(()=>withOfflineHost(verify));
