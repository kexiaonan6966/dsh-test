// 在两个独立 Node 进程中复用同一份临时 DSH JSONL 和 SQLite，只检查模拟适配器看到的内容。
import assert from 'node:assert/strict';
import { fork } from 'node:child_process';
import { once } from 'node:events';
import { fileURLToPath } from 'node:url';
import { withLab, withOfflineHost } from './offline-host.js';

const fact = '加班后我们在松鼠书店见过一只橙色小猫。';
const query = '加班后去了哪里？';

function latestBlock(messages) {
  const snap = messages.findLast(m=>m.source?.kind==='runtime-context');
  const block = snap?.source.sections.find(s=>s.name==='fish-soul')?.text;
  assert.ok(block && snap.content.some(c=>c.text?.includes(block)));
  return block;
}

async function verify({ctx,agent,sessionId,send,requests,errors},resume=false) {
  const {ensureMasterPerson,openDatabase} = await import('../lib/db.js');
  const {insertMemory} = await import('../lib/soul-memory.js');
  const {clock,scope,now} = await import('./scenarios.js');
  const {createHippocampus} = await import('../lib/hippocampus/index.js');
  const {createMemoryDelta} = await import('../lib/hippocampus/delta.js');
  const {projectedDialogue} = await import('../lib/hippocampus/restart.js');
  const {createHostBudget} = await import('../lib/hippocampus/host-budget.js');
  const {assembleLayers,layerSettings} = await import('../lib/hippocampus/context-layers.js');
  const {registerAgentSections} = await import('../lib/routes.js');
  const db = openDatabase();
  try {
    const hip = createHippocampus(db,{clock});
    if (!resume) {
      ensureMasterPerson(db,now);
      insertMemory(db,null,{...scope,channel:'qq-private',kind:'event',content:fact,importance:3},now-3600000);
    }
    assert.equal(db.prepare('SELECT count(*) AS n FROM memory WHERE content=?').get(fact).n,1);
    const memory = createMemoryDelta(db);
    const hostBudget = createHostBudget(ctx);
    const reports = [];
    const {session} = agent;
    const fixedText = '仅限当前受众。';
    registerAgentSections(agent.ctx,{
      personaText:'离线人格',rulesText:'隔离规则',hostBudget,
      log:(level,msg)=>{if(level==='error') errors.push(msg);},
      buildContextBlock(arg) {
        const pressure = hostBudget.measure(arg,{total:2400,fixedText,input:query});
        const delta = memory.open({sessionId,session,scopes:[scope],now,restore:resume && reports.length===0});
        const plan = hip.plan(scope,{text:query,delta});
        const {lines,selected,stats} = assembleLayers({settings:layerSettings(),pressure,
          plans:[{plan}],invalidated:delta.invalidated});
        const block = [fixedText,...lines].join('\n');
        delta.record(block,selected);
        reports.push({restored:delta.restored,...stats.tokens});
        return block;
      }
    });
    async function step() {
      const {messages} = await send(query);
      assert.equal(requests.length,reports.length);
      assert.equal(reports.at(-1).source,'host');
      return latestBlock(messages);
    }
    if (!resume) {
      const first = await step();
      assert.ok(first.includes(fact));
      assert.match(first,/〔忆[a-f0-9]{8}〕/u);
      assert.equal(reports[0].skipped,0);
      return;
    }

    // 父进程不接收任何历史或标号，以下证据全部来自恢复后的宿主投影。
    const previous = session.deriveMessages();
    const original = latestBlock(previous);
    assert.ok(original.includes(fact));
    const tag = original.match(/〔忆[a-f0-9]{8}〕/u)[0];
    const covered = projectedDialogue(session,sessionId,scope.channelId);
    for (const [role,kind] of [['user','user'],['assistant','model']]) {
      const message = previous.find(m=>m.role===role && m.source?.kind===kind);
      assert.ok(message?.id);
      assert.ok(covered({role,messageId:message.id,at:Date.now()}));
      assert.equal(covered({role,messageId:'different',at:Date.now()}),false);
    }
    const resumed = await step();
    assert.ok(resumed.includes(tag) && !resumed.includes(fact));
    assert.equal(reports[0].restored,1);
    assert.equal(reports[0].skipped,1);
    const projected = requests[0].messages.filter(m=>m.content?.some(c=>c.text?.includes(fact)));
    assert.equal(projected.length,1);
    assert.ok(projected[0].content.some(c=>c.text?.includes(original)));

    const {default:Engine} = await import('../lib/compaction.js');
    const engine = new Engine(ctx,{auto:false,thresholdRatio:0.8,headroomTokens:0,retainTokens:1,maxTokens:128});
    engine.bindFishSession(agent,()=>({sessionId,channelId:scope.channelId,master:true,note(){}}));
    const result = await engine.compactNow(agent,new AbortController().signal,'verify-delta-resume');
    assert.ok(result.summary[0].text.includes(query));
    assert.doesNotMatch(result.summary[0].text,/松鼠书店|沿用旧快照/);
    const after = projectedDialogue(session,sessionId,scope.channelId);
    const firstQuestion = previous.find(m=>m.source?.kind==='user');
    assert.ok(!session.deriveMessages().some(m=>m.id===firstQuestion.id));
    assert.ok(after({role:'user',origin:'desktop',messageId:firstQuestion.id}));
    assert.equal(after({role:'user',origin:'desktop',messageId:'never-committed',at:1}),false);
    assert.ok((await step()).includes(fact));
    assert.equal(reports[1].skipped,0);
    assert.equal(reports[1].restored,0);
    assert.equal(reports[1].invalidated,1);
    console.log('DSH JSONL + SQLite resume OK: both dialogue IDs visible, one memory reused, one restored after compaction');
  } finally {
    db.close();
  }
}

if (process.argv[2]==='--seed' && process.send) {
  await withOfflineHost(verify);
} else {
  await withLab(async()=>{
    const child = fork(fileURLToPath(import.meta.url),['--seed'],{windowsHide:true});
    const [status] = await once(child,'exit');
    assert.equal(status,0);
    await withOfflineHost(host=>verify(host,true),{resume:true});
  });
}
