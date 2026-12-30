// 测试插件入口、真实 inbox 和 DSH 落盘投影。两进程只通过实验目录共享状态。
import assert from 'node:assert/strict';
import { fork } from 'node:child_process';
import { once } from 'node:events';
import { Readable } from 'node:stream';
import { fileURLToPath } from 'node:url';
import { withLab, withOfflineHost } from './offline-host.js';

const channelId = 'private:177001';
const fact = '上次加班后去了青桔书店，顺路买了一只橙色的小风筝。';
const question = '上次加班后去了哪里？';

function snapshot(messages) {
  const snap = messages.findLast(m=>m.source?.kind==='runtime-context');
  const block = snap?.source.sections.find(s=>s.name==='fish-soul')?.text;
  assert.ok(block && snap.content.some(c=>c.text?.includes(block)));
  return block;
}

async function report(prefix) {
  const req = Readable.from([]);
  req.url = prefix.path+'/context-layers';
  req.method = 'GET';
  req.headers = {'sec-fetch-site':'same-origin'};
  let status, data;
  await prefix.handler(req,{writeHead:code=>{status=code},end:value=>{data=JSON.parse(value)}});
  assert.equal(status,200);
  return data.last;
}

async function verify({ctx,agent,sessionId,send,errors},resume=false) {
  const cleanup = [];
  const noop = ()=>()=>{};
  const deny = ()=>{errors.push('offline');throw Error('offline');};
  globalThis.fetch = deny;
  globalThis.WebSocket = class { constructor(){deny();} };
  let prefix;
  const {apply,testHooks} = await import('../lib/index.js');
  testHooks.offline = true;
  const pluginCtx = {
    effect:fn=>cleanup.push(fn()),get:()=>undefined,
    on:(event,fn)=>event==='agent/inbox/inserted' ? ctx.on(event,fn) : noop(),
    llm:ctx.llm,tokenMeter:ctx.tokenMeter,
    webServer:{register:entry=>{prefix=entry;return noop();}},tools:{register:noop},
    agents:{create:deny},logger:{error:x=>errors.push(x)},systemPrompt:{},workspaceRegistry:{}
  };
  try {
    await apply(pluginCtx,{chatArchive:{enabled:true,channels:[channelId],days:7},masterQqUin:'177001',
      embedding:{enabled:false},qq:{enabled:false},bili:{enabled:false},douyin:{enabled:false}});
    const {db,gateway,chatArchive} = testHooks.soul;
    const {resolveOrCreatePerson,insertChatSession,findChatSessionBySessionId} = await import('../lib/db.js');
    const {insertMemory} = await import('../lib/soul-memory.js');
    if (!resume) {
      resolveOrCreatePerson(db,{qqUin:'177001',nickname:'例子',masterQqUin:'177001',nowMs:Date.now()});
      insertChatSession(db,{channel:'qq',channelId,sessionId,workspacePath:'',nowMs:Date.now()});
      insertMemory(db,null,{ownerId:'user:master',channelId,channel:'qq-private',
        kind:'event',content:fact,importance:3},Date.now()-3600000);
    }
    const row = findChatSessionBySessionId(db,sessionId);
    assert.equal(row.status,'active');
    gateway.bound.set(sessionId,row);
    assert.ok(gateway.isMasterPrivateChat(channelId));
    gateway.agentSections(agent.ctx,channelId);
    gateway.onSectionsMounted(sessionId,channelId);
    const previous = agent.session.deriveMessages();
    const {messages} = await send(resume ? '上次加班后去的地方还记得吗？' : question);
    const block = snapshot(messages);
    const last = await report(prefix);
    assert.equal(last.tokens.source,'host');
    assert.equal(last.tokens.skipped,resume ? 1 : 0);
    const sections = messages.filter(m=>m.role==='system').flatMap(m=>m.source.sections.map(s=>s.name));
    assert.equal(new Set(sections).size,sections.length);
    for (const name of ['fish-soul-persona','fish-soul-rules']) {
      assert.equal(sections.filter(s=>s===name).length,1);
    }
    assert.equal(db.prepare('SELECT recall_count FROM memory WHERE content=?').get(fact).recall_count,1);
    if (!resume) {
      assert.ok(block.includes(fact));
      assert.match(block,/〔忆[a-f0-9]{8}〕/u);
      const projection = agent.session.deriveMessages();
      const user = projection.find(m=>m.role==='user' && m.source?.kind==='user');
      const reply = projection.find(m=>m.role==='assistant' && m.source?.kind==='model');
      assert.ok(user?.id && reply?.id);
      gateway.soul.archiveDesktop(channelId,reply.content[0].text,sessionId,reply.id);
      const rows = chatArchive.recover(sessionId,channelId);
      assert.deepEqual(rows.map(r=>r.text),[question,'好的。']);
      assert.deepEqual(rows.map(r=>r.messageId),[user.id,reply.id]);
      // 解除六小时内重复召回保护，避免它掩盖增量引用被错误强化的问题。
      db.prepare('UPDATE memory SET last_recalled_at=NULL WHERE content=?').run(fact);
      return;
    }
    const original = snapshot(previous);
    assert.ok(JSON.stringify(messages.slice(0,previous.length))===JSON.stringify(previous),
      '重启后送入模型的请求必须保留整个历史投影前缀');
    assert.ok(original.includes(fact));
    const tag = original.match(/〔忆[a-f0-9]{8}〕/u)[0];
    assert.ok(block.includes(tag) && !block.includes(fact));
    assert.match(block,/沿用旧快照/u);
    const line = text=>text.split('\n').find(x=>x.includes(tag));
    assert.ok(line(block).length<line(original).length);
    assert.doesNotMatch(block,/上次对话节选|好的。/u);
    assert.deepEqual(last.recovery,{loaded:2,covered:2,references:1});
    assert.equal(messages.filter(m=>m.content.some(c=>c.text?.includes(fact))).length,1);
    console.log('Plugin + DSH JSONL resume OK: 2/2 covered, 1 memory reference, no duplicate reinforcement or rules');
  } finally {
    for (const fn of cleanup.reverse()) if (typeof fn==='function') await fn();
    assert.deepEqual(errors,[]);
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
