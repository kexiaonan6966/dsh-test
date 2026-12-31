import test from 'node:test';
import assert from 'node:assert/strict';
import { Readable } from 'node:stream';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, readFileSync, writeFileSync, linkSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { labHome } from '../lib/lab-home.js';

test('插件拒绝默认 DSH 目录、重定向和共用数据库', async t => {
  const top = fileURLToPath(new URL('../.test-labs', import.meta.url));
  mkdirSync(top, { recursive: true });
  const root = mkdtempSync(join(realpathSync.native(top), 'fish-plus-lab-'));
  const cleanup = [];
  t.after(async () => {
    for (const fn of cleanup.reverse()) if (typeof fn === 'function') await fn();
    assert.equal(dirname(realpathSync.native(root)), realpathSync.native(top));
    assert.match(basename(root), /^fish-plus-lab-[a-z0-9]+$/i);
    rmSync(root, { recursive: true, force: true, maxRetries: 3 });
  });
  // node --test 为本文件单独启进程。在加载插件前隔离系统环境。
  const env = process.env;
  env.USERPROFILE = env.HOME = root;
  env.DSH_HOME = root;
  delete env.FISH_SOUL_PLUS_HOME;
  delete env.DSH_HOST_MODULES;
  const attempts = [];
  const deny = what => () => { attempts.push(what); throw new Error('禁止联网或使用外部服务'); };
  globalThis.fetch = deny('fetch');
  globalThis.WebSocket = class { constructor() { deny('ws')(); } };
  const { apply, testHooks, name } = await import('../lib/index.js');
  assert.equal(name, 'dsh-fish-soul-plus');
  await assert.rejects(apply({}, {}), /实验目录/);
  assert.throws(() => labHome({ DSH_HOME:root, FISH_SOUL_PLUS_HOME:root + '-other' }), /实验目录/);
  assert.throws(() => labHome({ DSH_HOME:top, FISH_SOUL_PLUS_HOME:top }), /实验目录/);
  env.FISH_SOUL_PLUS_HOME = root;
  assert.equal(labHome(), root);
  const shared = join(root, 'mock-db');
  writeFileSync(shared, 'dummy');
  mkdirSync(join(root, 'fish-soul'));
  const dbPath = join(root, 'fish-soul', 'soul.db');
  linkSync(shared, dbPath);
  assert.throws(() => labHome(), /外部链接/);
  rmSync(dbPath);
  assert.equal(readFileSync(shared, 'utf8'), 'dummy');

  const { ensureMasterPerson, setProfile } = await import('../lib/db.js');
  const { insertMemory } = await import('../lib/soul-memory.js');
  const problems = [];
  const tools = [];
  const registered = new Map();
  let prefix;
  function noop() { return () => {}; }
  const listeners = new Map();
  const ctx = {
    effect: fn => { cleanup.push(fn()); },
    webServer: { register: entry => { prefix = entry; return noop(); } },
    tools: { register: tool => { tools.push(tool.name); registered.set(tool.name, tool); return noop(); } },
    logger: { error: msg => problems.push(msg) },
    on: (event,fn)=>{listeners.set(event,fn);return noop();}, get: () => undefined,
    agents: { create: deny('agent') }, workspaceRegistry: {}, systemPrompt: {},
    llm: { call: deny('llm'), generate: deny('generate') }
  };
  testHooks.offline = true;
  await apply(ctx, { embedding: { enabled: false }, growth: { autoApply: false },
    qq: { enabled: false }, bili: { enabled: true, browse: { enabled: false } }, douyin: { enabled: false } });
  assert.deepEqual(problems, []);
  assert.ok(tools.includes('remember'));
  assert.equal(prefix.path, '/api/plugins/fish-soul-plus');

  async function route(path, body, site = 'same-origin') {
    const req = Readable.from(body ? [Buffer.from(JSON.stringify(body))] : []);
    req.url = prefix.path + path;
    req.method = body ? 'POST' : 'GET';
    req.headers = { 'sec-fetch-site': site };
    assert.equal(prefix.auth(req), 'required');
    let status, data;
    await prefix.handler(req, { writeHead: code => { status = code; }, end: value => { data = JSON.parse(value); } });
    return { status, ...data };
  }
  const { db, beginTurn, buildContextBlock, digester } = testHooks.soul;
  assert.equal(realpathSync.native(db.prepare('PRAGMA database_list').get().file), dbPath);
  const now = Date.now() - 100;
  const person = ensureMasterPerson(db, now);
  const ownerId = 'user:master';
  const channelId = 'private:demo';
  setProfile(db, ownerId, { text:'私密档案测试句', locked:true });
  function add(content) {
    return insertMemory(db, null, { ownerId, channelId, channel:'qq-private', kind:'event', content, importance:1 }, now);
  }
  const fromId = add('上次加班到深夜。');
  const toId = add('后来吃了番茄火锅。');
  const third = add('还一起看了星星。');
  const mode = m => ({action:'mode',mode:m});
  const link = { action:'link', ownerId, fromId, toId };
  assert.equal((await route('/hippocampus')).mode, 'hybrid');
  assert.equal((await route('/hippocampus', mode('bad'))).status, 400);
  assert.equal((await route('/hippocampus', link, 'cross-site')).status, 403);
  assert.equal((await route('/hippocampus', { ...link, ownerId:'user:other' })).status, 400);
  assert.equal((await route('/hippocampus', link)).changed, true);
  assert.equal((await route('/hippocampus', { ...link, toId:third })).changed, true);
  assert.equal((await route('/storage/datadir', {})).status, 403);
  assert.equal((await route('/storage/archived/delete', {})).status, 403);
  assert.equal((await route('/update/apply', {})).status, 403);
  async function turn(id, group = false) {
    await beginTurn(id, { channel:group ? 'qq-group' : 'qq-private',
      channelId:group ? 'group:demo' : channelId, speakers:[{person,text:'加班'}], desktop:true });
    return buildContextBlock({sessionId:id});
  }
  const hybrid = await turn('session-1');
  assert.match(hybrid, /私密档案测试句/);
  assert.match(hybrid, /番茄火锅/);
  assert.doesNotMatch(hybrid, /看了星星/);
  assert.equal((await route('/hippocampus', mode('original'))).ok, true);
  const legacy = await turn('session-2');
  assert.match(legacy, /上次加班/);
  assert.doesNotMatch(legacy, /番茄火锅|看了星星/);
  assert.equal((await route('/hippocampus', mode('enhanced'))).ok, true);
  const enhanced = await turn('session-3');
  assert.match(enhanced, /番茄火锅/);
  assert.match(enhanced, /看了星星/);
  const counts = db.prepare('SELECT id, recall_count FROM memory ORDER BY id').all();
  assert.deepEqual(counts.map(c => c.recall_count), [1,0,0]);
  assert.doesNotMatch(await turn('group',true), /私密档案测试句|番茄火锅|看了星星|上次加班/);
  assert.equal((await route('/hippocampus', { ...link, action:'unlink' })).changed, true);
  assert.doesNotMatch(await turn('session-4'), /番茄火锅/);
  // 走真实整理事务，只替换外部模型返回。
  digester.callLlm = async () => JSON.stringify({ summary:'上次正在聊番茄蘸料。', memories:[], people:[] });
  await digester.run(channelId,[{ who:'主人', self:false, ownerId, text:'今晚试试新的番茄蘸料。' }]);
  assert.equal(db.prepare('SELECT count(*) n FROM hip_handoff').get().n, 1);
  assert.match(await turn('new-session'), /会话交接.*上次正在聊番茄蘸料/);
  assert.doesNotMatch(await turn('new-session'), /会话交接/);
  const { resolveOrCreatePerson, insertChatSession, findChatSession } = await import('../lib/db.js');
  const { gateway, journal } = testHooks.soul;
  const friend = resolveOrCreatePerson(db,{qqUin:'288000', nickname:'小顾', nowMs:now, masterQqUin:'166000'});
  const friendId = 'user:' + friend.canonical_id;
  const friendChannel = 'private:288000';
  const groupChannel = 'group:888888';
  const tool = (sid, name, args) => registered.get(name).execute(args, {agent:{id:sid}});
  async function chat(sid, channel, speaker, text, extra={}) {
    await beginTurn(sid, {channel:channel.startsWith('group:')?'qq-group':'qq-private',channelId:channel,
      speakers:[{person:speaker,text,displayName:speaker?.display_name ?? '陌生人'}],desktop:true,...extra});
    return buildContextBlock({sessionId:sid});
  }
  const secret = /金鱼缸暗号|日记暗号|主人保密|番茄蘸料|私密档案测试句|主人预约/;
  const privateId = add('金鱼缸暗号 主人保密');
  insertMemory(db,null,{ownerId:'self',channel:'self',channelId:'',kind:'diary',content:'金鱼缸暗号 日记暗号',private:true},now);
  insertMemory(db,null,{ownerId:'self',channel:'qq-private',channelId,kind:'event',content:'金鱼缸暗号 主人保密'},now);
  await t.test('群友第一次私聊，三种模式的自动召回与注册工具都没有主人原话或日记',async()=>{
    const sid = 'switch';
    for (const m of ['original','hybrid','enhanced']) {
      await route('/hippocampus',mode(m));
      await chat(sid,channelId,person,'金鱼缸暗号 主人保密');
      assert.match(await tool(sid,'recall',{query:'金鱼缸暗号'}),/主人保密/);
      assert.doesNotMatch(await chat(sid,groupChannel,friend,'群里第一次见面'),secret);
      const block = await chat(sid,friendChannel,friend,'你好，金鱼缸呢？');
      assert.doesNotMatch(block,secret);
      assert.doesNotMatch(block,/群里第一次见面/);
      assert.doesNotMatch(await tool(sid,'recall',{query:'金鱼缸暗号'}),secret);
      assert.match(await tool(sid,'chat_search',{query:'暗号',channel:channelId}),/只能在当前聊天/);
      assert.doesNotMatch(await tool(sid,'forget',{id:privateId}),/已删除/);
    }
    await chat(sid,channelId,person,'你好');
    assert.match(await tool(sid,'chat_search',{query:'你好',channel:friendChannel}),/只能在当前聊天/);
    assert.match(await tool(sid,'recall',{query:'暗号',speaker:'不匹配'}),/不检索/);
    assert.doesNotMatch(await chat(sid,channelId,null,'你好'),secret);
    assert.match(await tool(sid,'recall',{query:'暗号'}),/不检索/);
    assert.doesNotMatch(await chat(sid,channelId,person,'金鱼缸暗号',{replyChannel:groupChannel}),secret);
  });
  await t.test('同一个人在群内不能触发私聊待办，写入、去重与遗忘只操作本通道',async()=>{
    const sid = 'pending';
    const id = db.prepare(`INSERT INTO pending(character_id,owner_id,channel,channel_id,due_at,reason,status,created_at)
      VALUES('feiyu',?,'qq-private',?,?,'主人预约','pending',?)`).run(ownerId,channelId,now-10000,now-20000).lastInsertRowid;
    const state = () => db.prepare('SELECT status FROM pending WHERE id=?').get(id).status;
    assert.doesNotMatch(await chat(sid,groupChannel,person,'金鱼缸'),secret);
    assert.equal(state(),'pending');
    assert.doesNotMatch(await tool(sid,'forget',{id:privateId}),/已删除/);
    const used = await tool(sid,'remember',{content:'金鱼缸暗号 主人保密'});
    assert.match(used,/已记住/);
    const written = Number(used.match(/#(\d+)/)[1]);
    assert.notEqual(written,privateId);
    assert.match(await tool(sid,'forget',{id:written}),/已删除/);
    assert.match(await chat(sid,channelId,person,'好久不见'),/主人预约/);
    assert.equal(state(),'surfaced');
    assert.equal(db.prepare('SELECT status FROM memory WHERE id=?').get(privateId).status,'active');
  });
  await t.test('异步检索返回前切换身份，活动轮次缓存和旧结果均不再使用',async()=>{
    const sid = 'race';
    gateway.turns.set(sid,{channelId});
    try {
      const a = await chat(sid,channelId,person,'金鱼缸暗号');
      assert.match(a,/主人保密/);
      const pending = tool(sid,'recall',{query:'金鱼缸暗号'});
      gateway.turns.get(sid).channelId = friendChannel;
      assert.doesNotMatch(buildContextBlock({sessionId:sid}),secret);
      assert.match(await pending,/聊天已变化/);
      const b = await chat(sid,friendChannel,friend,'你好');
      assert.doesNotMatch(b,secret);
      assert.equal(b,buildContextBlock({sessionId:sid}));
    } finally { gateway.turns.delete(sid); }
  });
  await t.test('模拟窗口压力换新会话后接上原话，连续聊不重复，手动换新清空短期窗口',async()=>{
    const sid = 'long-old';
    for (let i=0;i<300;i++) journal.add(friendChannel,{who:'小顾',ownerId:friendId,text:i===250?'约好周末看云':'闲聊第'+i+'句'});
    await chat(sid,friendChannel,friend,'记得带三脚架');
    gateway.soul.journalOut(friendChannel,'我带蓝色的那个。',{ownerId:friendId});
    const save = (sessionId) => insertChatSession(db,{channel:'qq',channelId:friendChannel,sessionId,workspacePath:'',title:'测试',nowMs:Date.now()});
    save(sid);
    const cfg = await route('/sessions/auto-reset',{enabled:true});
    assert.equal(cfg.autoReset.ratio,0.75);
    let total = 7499;
    let next = 0;
    const mock = Object.assign(Object.create(gateway),{
      ctx:{tokenMeter:{measure:()=>({totalTokens:total})},llm:{resolveModelInfo:async()=>({context:{contextWindow:10000}})}},
      bound:new Map([[sid,{channel_id:friendChannel}]]), turns:new Map(), agentsService:()=>({}),
      createSession:async()=>{ const id='long-new-'+(++next); save(id); return {id}; },
      runExclusiveForSession:(_key,fn)=>fn(), forgetUnusable:noop, resetRecycleBreaker:noop, note:noop, diag:null
    });
    const session={requestHeader:()=>({config:{provider:'local',model:'mock'}})};
    assert.equal(await mock.maybeRotateByPressure(session,sid,friendChannel),false);
    total=7500;
    const base=await route('/context-layers');
    await route('/context-layers',{...base.settings,tokens:{...base.tokens,window:0}});
    assert.equal(await mock.maybeRotateByPressure(session,sid,friendChannel),false);
    assert.equal(next,0);
    await route('/context-layers',{...base.settings,tokens:base.tokens});
    assert.equal(await mock.maybeRotateByPressure(session,sid,friendChannel),true);
    assert.equal(findChatSession(db,'qq',friendChannel).session_id,'long-new-1');
    const restored = await chat('long-new-1',friendChannel,friend,'接着说');
    assert.match(restored,/约好周末看云/);
    assert.match(restored,/记得带三脚架/);
    assert.match(restored,/我带蓝色的那个/);
    assert.doesNotMatch(restored,/闲聊第1句|闲聊第100句/);
    assert.doesNotMatch(restored,secret);
    assert.doesNotMatch(await chat('long-new-1',friendChannel,friend,'好'),/上次对话节选/);
    await mock.resetSession(friendChannel);
    assert.doesNotMatch(await chat('long-new-2',friendChannel,friend,'你好'),/三脚架|周末看云|上次对话节选/);
  });
  await t.test('小结整理不会把同一个人其他通道的私聊带入群聊，混合身份拒绝整理',async()=>{
    let calls=0;
    digester.callLlm = async prompt => {
      calls++;
      assert.doesNotMatch(String(prompt),secret);
      return JSON.stringify({summary:'群友相约周末看云。',memories:[],people:[]});
    };
    const lines = [{who:'主人',ownerId,text:'周末看云吗？'},{who:'小顾',ownerId:friendId,text:'好呀'}];
    await digester.run(groupChannel,lines);
    await digester.run(friendChannel,lines);
    assert.equal(calls,1);
    assert.match(await chat('friend-group',groupChannel,friend,'上次呢'),/群友相约周末看云/);
    assert.doesNotMatch(await chat('friend-private',friendChannel,friend,'上次呢'),/群友相约周末看云/);
  });
  await t.test('曾绑定同一人的不同平台仍有独立宿主窗口，来源失配时不会发送',async()=>{
    const linked = Object.assign(Object.create(gateway),{
      personKeyOf:()=> 'user:166000',qqConfig:()=>({enabled:true}),
      getConfig:()=>({sessions:{replyTarget:'qq'}}),
      bound:new Map([['shared',{channel_id:channelId}]])
    });
    for (const cid of ['bili:888','douyin:777','group:888','private:288000']) {
      assert.equal(linked.sessionOwnerChat({channelId:cid}).channelId,cid);
      assert.equal(linked.replyChannelFor({id:'shared'},cid),cid);
      assert.equal(await linked.sendReply('shared',{channelId:cid,text:'不会发出'}),false);
    }
    assert.equal((await route('/sessions/reply-target',{replyTarget:'qq'})).status,400);
  });

  await t.test('日记材料不带其他用户、同群或其他人的 self，只有本人的有效小结',()=>{
    for(const [who,cid,channel,kind,content] of [
      [ownerId,channelId,'qq-private','episode','主人材料'],
      [friendId,friendChannel,'qq-private','episode','朋友材料'],
      [groupChannel,groupChannel,'qq-group','episode','群内材料'],
      ['self',friendChannel,'qq-private','fact','鱼在朋友窗口的材料']
    ]) insertMemory(db,null,{ownerId:who,channelId:cid,channel,kind,content},now);
    const date=new Date(now+8*3600_000).toISOString().slice(0,10);
    const mat=testHooks.soul.diary.material(date);
    assert.match(mat.episodes.join(''),/主人材料/);
    assert.doesNotMatch(JSON.stringify(mat),/朋友材料|群内材料|鱼在朋友窗口的材料/);
  });
  await t.test('插件重载后按绑定找回本人，未知身份和退役会话不能继续检索',async()=>{
    const sid='restored';
    const row=insertChatSession(db,{channel:'qq',channelId:friendChannel,sessionId:sid,workspacePath:'',title:'测试',nowMs:now});
    insertMemory(db,null,{ownerId:friendId,channelId:friendChannel,channel:'qq-private',kind:'event',content:'小顾的望远镜'},now);
    gateway.bound.set(sid,row);
    try {
      const recalled = await tool(sid,'recall',{query:'望远镜'});
      assert.match(recalled,/小顾的望远镜/);
      assert.doesNotMatch(recalled,secret);
      await chat(sid,friendChannel,null,'望远镜',{desktop:false});
      assert.match(await tool(sid,'recall',{query:'望远镜'}),/不检索/);
      await chat(sid,friendChannel,friend,'望远镜',{desktop:false});
      assert.match(await tool(sid,'recall',{query:'望远镜'}),/小顾的望远镜/);
      db.prepare("UPDATE chat_session SET status='retired' WHERE session_id=?").run(sid);
      assert.doesNotMatch(await tool(sid,'recall',{query:'望远镜'}),/小顾的望远镜/);
    } finally { gateway.bound.delete(sid); }
  });
  await t.test('总览只读统计按角色时钟分日，跨月补零并排除失效、替代和未来记录',async t=>{
    // UTC+8 的 2004-03-01 零点，现有模拟数据均在这个时刻之后。
    const fixed = Date.UTC(2004,1,29,16);
    const day = 86_400_000;
    t.mock.method(digester.clock, 'now', () => fixed);
    db.exec('SAVEPOINT overview_fixture');
    try {
      const people = db.prepare('SELECT COUNT(*) n FROM person WHERE deleted_at IS NULL').get().n;
      db.prepare("INSERT INTO person (canonical_id,display_name,first_seen_at,last_seen_at,deleted_at) VALUES ('retired-demo','已删昵称',?,?,?)").run(fixed,fixed,fixed);
      const insert = db.prepare(`INSERT INTO memory
        (character_id,owner_id,channel,kind,content,created_at,updated_at,status,valid_to,superseded_by)
        VALUES (?,?,'qq-private','event','总览不能返回正文',?,?,?,?,?)`);
      for (const at of [fixed-29*day-1,fixed-29*day,fixed-1,fixed,fixed+1]) {
        insert.run('feiyu',ownerId,at,fixed,'active',null,null);
      }
      insert.run('other',ownerId,fixed,fixed,'active',null,null);
      insert.run('feiyu',ownerId,fixed,fixed,'archived',null,null);
      insert.run('feiyu',ownerId,fixed,fixed,'active',fixed,null);
      insert.run('feiyu',ownerId,fixed,fixed,'active',null,1);
      const before = db.prepare('SELECT total_changes() n').get().n;
      const result = await route('/overview');
      assert.equal(db.prepare('SELECT total_changes() n').get().n,before);
      const days = Array.from({length:30},(_,i)=>({
        date:new Date(Date.UTC(2004,1,1+i)).toISOString().slice(0,10),
        count:[0,28,29].includes(i) ? 1 : 0
      }));
      assert.deepEqual(result, {status:200,ok:true,name:'feiyu',now:fixed,total:4,people,
        mode:'enhanced',autoReset:{enabled:true,ratio:0.75},days});
    } finally {
      db.exec('ROLLBACK TO overview_fixture; RELEASE overview_fixture');
    }
  });
  await t.test('分层设置严格校验，窄预算覆盖群旁听，统计不暴露正文与身份',async()=>{
    const base=await route('/context-layers');
    assert.deepEqual(base.settings,{budget:3000,keepTurns:8,briefItems:4,coldHours:24});
    const draft={budget:500,keepTurns:0,briefItems:0,coldHours:1};
    for(const bad of [{}, {...draft,budget:499},{...draft,keepTurns:17},{...draft,briefItems:-1},{...draft,coldHours:2.5},{...draft,extra:1}]) {
      assert.equal((await route('/context-layers',bad)).status,400);
    }
    assert.equal((await route('/context-layers',draft,'cross-site')).status,403);
    assert.deepEqual((await route('/context-layers',draft)).settings,draft);
    assert.equal((await route('/hippocampus')).mode,'enhanced');
    const c='group:layers';
    journal.add(c,{who:'好友',ownerId:friendId,text:'约好带红色雨伞'});
    const block=await chat('group-budget',c,friend,'说到哪了',{backlog:Array.from({length:150},(_,i)=>i+'旁听'.repeat(180))});
    assert.doesNotMatch(block,/红色雨伞/);
    assert.match(block,/149旁听/);
    const status=await route('/context-layers');
    assert.equal(status.last.reason,'opening');
    assert.ok(status.last.spent>0 && status.last.spent<=500 && status.last.truncated);
    assert.ok(status.last.counts.group>0 && !status.last.counts.brief && !status.last.counts.recentLines);
    assert.doesNotMatch(JSON.stringify(status),/旁听|红色雨伞|小顾|group:|user:/);
    await route('/context-layers',base.settings);
  });

  await t.test('主动开口不消耗真人交接，不把唤醒理由变成长记忆或加入后续摘要',async()=>{
    const sid='wake-then-user', c='private:layer-test';
    journal.add(c,{who:'小顾',ownerId:friendId,text:'真人约好去风车山'});
    const wake=await chat(sid,c,friend,'后台模拟唤醒',{proactive:true});
    gateway.soul.journalOut(c,'我刚刚主动去过月球',{ownerId:friendId,proactive:true,sessionId:sid,messageId:'wake'});
    assert.doesNotMatch(wake,/风车山/);
    assert.equal((await route('/context-layers')).last.reason,'proactive');
    assert.match(await tool(sid,'remember',{content:'主动捏造月球旅行'}),/未写入/);
    const resumed=await chat(sid,c,friend,'继续吧');
    assert.match(resumed,/真人约好去风车山/);
    assert.doesNotMatch(resumed,/唤醒|月球/);
    assert.doesNotMatch(await chat(sid,c,friend,'好的'),/上次对话节选/);
    assert.doesNotMatch(JSON.stringify(journal.take(c)),/唤醒|月球/);
    assert.equal(db.prepare("SELECT count(*) AS n FROM memory WHERE content LIKE '%月球%'").get().n,0);
  });

  await t.test('DSH 收件箱按来源和角色过滤，桌面端确实完成的一问一答可进入整理',t=>{
    const id='desktop-safe', c='private:desktop';
    const inbox=listeners.get('agent/inbox/inserted');
    gateway.bound.set(id,{channel_id:c,status:'active'});
    t.mock.method(gateway,'isMasterPrivateChat',channel=>channel===c);
    const send=(kind,role,text)=>inbox({agent:{id},message:{role,source:{kind},content:[{type:'text',text}]}});
    try {
      send('runtime-context','user','系统噪声');
      send('tool','tool','工具噪声');
      send('user','assistant','伪造噪声');
      send('fish-soul/proactive','user','后台噪声');
      inbox({agent:{id},message:{role:'user',source:{kind:'user'},content:[
        {type:'text',text:'真实提问'}, {type:'text',text:'注入噪声',injected:true},
        {type:'text',text:'混入噪声',source:{kind:'runtime-context'}}
      ]}});
      buildContextBlock({sessionId:id});
      gateway.soul.archiveDesktop(c,'真实回答',id,'answer');
      assert.deepEqual(journal.take(c).map(l=>l.text),['真实提问','真实回答']);
    } finally { gateway.bound.delete(id); }
  });
  await t.test('Token 设置按整组校验，兼容旧页面，跨站或不完整提交都不改变现状',async()=>{
    const url='/context-layers';
    const base=await route(url);
    assert.equal(base.tokens.total,2400);
    assert.equal(base.tokens.delta,true);
    const good={...base.settings,budget:1500,tokens:{...base.tokens,total:420,group:0,delta:false}};
    for (const tokens of [null,[],{total:1800},{...base.tokens,foo:true},{...base.tokens,delta:1},
      {...base.tokens,connect:-1},{...base.tokens,summary:4097}]) {
      assert.equal((await route(url,{...good,tokens})).status,400);
    }
    assert.equal((await route(url,good,'cross-site')).status,403);
    assert.deepEqual((await route(url)).settings,base.settings);
    assert.deepEqual((await route(url)).tokens,base.tokens);
    assert.deepEqual((await route(url,good)).tokens,good.tokens);
    assert.deepEqual((await route(url,base.settings)).tokens,good.tokens);
    assert.deepEqual((await route(url,{...base.settings,tokens:base.tokens})).tokens,base.tokens);
  });

  await t.test('同会话重复命中只引用一次，不强化旧行，替换后恢复原文，满窗保留身份与权限',async()=>{
    const sid='budget-delta', url='/context-layers';
    await route('/hippocampus',mode('hybrid'));
    const base=await route(url);
    const fact='青桔书店门口有一座紫色风车。';
    const mid=add(fact);
    const count=()=>db.prepare('SELECT recall_count AS n FROM memory WHERE id=?').get(mid).n;
    const messages=[];
    const host={id:sid,surface:{replaceGeneration:0},deriveMessages:()=>messages,
      requestHeader:()=>({config:{provider:'mock',model:'demo',maxTokens:1000},tools:[]})};
    let measured=100;
    ctx.tokenMeter={measure:()=>({totalTokens:measured})};
    const args={session:host,agent:{id:sid,session:host},modelInfo:{context:{contextWindow:8192}}};
    async function next() {
      gateway.turns.set(sid,{channelId});
      await beginTurn(sid,{channel:'qq-private',channelId,speakers:[{person,text:'青桔书店'}],desktop:true});
      const text=buildContextBlock(args);
      assert.equal(buildContextBlock(args),text);
      messages.push({role:'user',source:{kind:'runtime-context',form:'snapshot',sections:[{name:'fish-soul',text}]},
        content:[{type:'text',text}]});
      return text;
    }
    try {
      const first=await next();
      assert.ok(first.includes(fact));
      const before=count();
      const second=await next();
      const tag=first.split('\n').find(line=>line.includes(fact)).match(/〔忆[0-9a-f]+〕/)[0];
      assert.ok(second.includes(tag) && !second.includes(fact));
      assert.equal(count(),before);
      const diag=(await route(url)).last.tokens;
      assert.equal(diag.source,'host');
      assert.equal(diag.skipped,second.match(/沿用旧快照记忆行/g).length);
      assert.equal(diag.reserved,1000);
      assert.doesNotMatch(JSON.stringify(diag),/青桔|紫色|〔忆|budget-delta|private:demo/);
      ++host.surface.replaceGeneration;
      messages.length=0;
      assert.ok((await next()).includes(fact));
      assert.ok((await route(url)).last.tokens.invalidated>0);
      measured=8000;
      const tight=await next();
      assert.doesNotMatch(tight,/紫色风车|沿用旧快照/);
      assert.match(tight,/当前说话人/);
      assert.match(tight,/私密档案测试句/);
      assert.equal((await route(url)).last.tokens.limit,0);
      measured=100;
      await route(url,{...base.settings,tokens:{...base.tokens,delta:false}});
      const full=await next();
      assert.ok(full.includes(fact));
      assert.doesNotMatch(full,/〔忆/);
    } finally {
      delete ctx.tokenMeter;
      gateway.turns.delete(sid);
      await route(url,{...base.settings,tokens:base.tokens});
    }
  });
  await t.test('真实 Wiki 路由与工具共用同一条事件，拒绝跨域、跨人、过期编辑及人工保护覆盖',async()=>{
    const sid = 'wiki-life', local = {ownerId,channelId};
    const get = () => route('/wiki?' + new URLSearchParams({...local,topic:'合唱团'}));
    const edit = (row,action,extra={}) => route('/wiki',{...local,id:row.id,revision:row.revision,action,...extra});
    const content = '周五参加合唱排练。';
    const args = {content,kind:'event',topic:'合唱团',eventState:'planned',eventAtIso:'2031-04-05T19:00',
      dueInMinutes:90,proactiveReason:'合唱前热身'};
    await chat(sid,channelId,person,'记住周五练歌，提前提醒我。');
    const text = await tool(sid,'remember',args);
    assert.match(text,/已记住.*登记到期提醒/);
    const id = Number(text.match(/#(\d+)/)[1]);
    const reminder = () => db.prepare('SELECT * FROM pending WHERE memory_id=?').get(id);
    assert.equal(reminder().status,'pending');
    assert.equal((await route('/wiki',null,'cross-site')).status,403);
    assert.equal((await route('/wiki',{...local,id,action:'archive'},'cross-site')).status,403);
    assert.ok((await route('/wiki')).scopes.some(s=>s.ownerId===ownerId && s.channelId===channelId));
    const [first] = (await get()).items;
    assert.equal(first.id,id);
    assert.equal(first.dueAt,Date.parse('2031-04-05T19:00+08:00'));
    assert.notEqual(first.dueAt,reminder().due_at);
    assert.equal((await edit(first,'archive',{ownerId:friendId})).status,400);
    assert.equal((await edit(first,'event',{eventState:'invalid',dueAt:null})).status,400);
    const progress = {content,kind:'event',eventId:id,eventState:'ongoing'};
    await chat(sid,friendChannel,friend,'练歌');
    assert.match(await tool(sid,'remember',progress),/未更新/);
    await chat(sid,channelId,person,'排练开始了');
    assert.match(await tool(sid,'remember',{...progress,content:'错了'}),/未更新/);
    assert.match(await tool(sid,'remember',progress),/已确认事件/);
    assert.equal((await edit(first,'archive')).status,400);
    assert.match(await tool(sid,'recall',{query:'有哪些待办'}),/进行中.*合唱排练/);
    gateway.turns.set(sid,{channelId});
    try {
      db.prepare('UPDATE pending SET due_at=? WHERE memory_id=?').run(now-1,id);
      const before = await chat(sid,channelId,person,'合唱团');
      assert.match(before,/合唱前热身/);
      assert.match(before,/进行中/);
      const [live] = (await get()).items;
      const close = await edit(live,'event',{eventState:'completed',dueAt:live.dueAt});
      assert.equal(close.ok,true);
      assert.deepEqual(Object.keys(close).sort(),['id','ok','status']);
      const after = buildContextBlock({sessionId:sid});
      assert.match(after,/已完成.*合唱排练/);
      assert.doesNotMatch(after,/合唱前热身/);
      assert.equal(reminder().status,'dropped');
      assert.match(await tool(sid,'remember',progress),/未更新/);
      assert.doesNotMatch(await tool(sid,'recall',{query:'有哪些待办'}),/合唱排练/);
      const repeat = await tool(sid,'remember',args);
      assert.match(repeat,/已记住/);
      const other = Number(repeat.match(/#(\d+)/)[1]);
      assert.notEqual(other,id);
      assert.match(await tool(sid,'remember',{...progress,eventId:other,eventState:'cancelled'}),/已确认事件/);
      assert.equal(db.prepare('SELECT status FROM pending WHERE memory_id=?').get(other).status,'dropped');
      const fact = await route('/wiki',{...local,action:'create',kind:'fact',topic:'合唱团',visibility:'private',content:'排练室在二楼'});
      const current = (await get()).items.find(x=>x.id===fact.id);
      const revised = await edit(current,'revise',{content:'排练室在三楼'});
      assert.ok(revised.ok && revised.id!==fact.id);
      assert.equal((await get()).items.find(x=>x.id===revised.id).versions[0].id,fact.id);
    } finally { gateway.turns.delete(sid); }
  });
  await t.test('Connect 管理接口、实验开关和同轮缓存一起响应解除、更正及隐桥失效',async()=>{
    const sid='connect-live', c='private:connect', url='/hippocampus';
    const remember = (content,kind='event',evidence='') => insertMemory(db,null,{
      ownerId,channelId:c,channel:'qq-private',kind,content,importance:1,evidence
    },now);
    const a=remember('灯笼'), b=remember('准备散步','feeling','不带出这段发言'),
      d=remember('湖边木桥','feeling');
    const pair=(fromId,toId,action='link')=>({ownerId,fromId,toId,action});
    const base=await route('/context-layers');
    const setTwoHop=connectTwoHop=>route('/context-layers',{...base.settings,connectTwoHop,
      tokens:{...base.tokens,connect:160,delta:false}});
    await route(url,mode('enhanced'));
    assert.equal((await route(url,{...pair(a,b),relation:'任意指令'})).status,400);
    assert.equal((await route(url,{...pair(a,b),relation:'goal'})).changed,true);
    assert.equal((await route(url,pair(b,d))).changed,true);
    assert.equal((await route(url,pair(a,b,'inspect'),'cross-site')).status,403);
    const check=await route(url,pair(a,b,'inspect'));
    assert.equal(check.type,'相关目标');
    assert.equal(check.basis,'manual');
    assert.doesNotMatch(JSON.stringify(check),/准备散步|不带出/);
    assert.equal((await route(url,pair(a,d,'inspect'))).basis,'none');
    gateway.turns.set(sid,{channelId:c});
    try {
      const start=()=>chat(sid,c,person,'灯笼');
      const again=()=>buildContextBlock({sessionId:sid});
      const first=await start();
      assert.match(first,/相关目标.*准备散步/);
      assert.doesNotMatch(first,/湖边木桥|不带出这段发言/);
      assert.equal((await setTwoHop(true)).ok,true);
      assert.equal((await route(url,pair(a,d,'inspect'))).basis,'two_hop');
      const next=await start();
      assert.match(next,/两跳未经确认.*湖边木桥/);
      assert.equal(again(),next);
      await route(url,pair(a,d,'unlink'));
      assert.equal((await route(url,pair(d,a,'inspect'))).basis,'disabled');
      assert.doesNotMatch(again(),/湖边木桥/);
      const e=remember('山谷清风','feeling');
      await route(url,pair(b,e));
      assert.match(again(),/山谷清风/);
      db.prepare("UPDATE memory SET evidence='已改来源' WHERE id=?").run(b);
      assert.doesNotMatch(again(),/准备散步|湖边木桥|山谷清风/);
      assert.equal(db.prepare('SELECT sum(recall_count) n FROM memory WHERE id IN (?,?,?)').get(b,d,e).n,0);
    } finally {
      gateway.turns.delete(sid);
      await route('/context-layers',{...base.settings,tokens:base.tokens,connectTwoHop:base.connectTwoHop});
    }
  });
  await t.test('空闲浏览的疑问只在相关主人私聊出现，管理操作当轮生效，不能通过路由喂入私聊', async () => {
    const { browser, life } = testHooks.soul;
    const path = '/curiosity', sid = 'curiosity-live', c = 'private:curiosity';
    const settings = enabled => ({action:'settings', enabled});
    const initial = await route(path);
    assert.ok(initial.enabled && !initial.questions.length);
    assert.equal((await route(path, settings('true'))).status, 400);
    assert.equal((await route(path, settings(false), 'cross-site')).status, 403);
    assert.equal((await route(path, {action:'create', text:'不能手填提问'})).status, 400);
    assert.equal((await route(path, {...settings(true), topic:'不能手填'})).status, 400);
    // 整个插件已用 offline 方式启动。只换掉视频内容和模型，保留空闲回调、浏览处理、SQLite 和上下文装配。
    const setBrowse = enabled => route('/channels/bili-config', {browse:{enabled, search:true,
      videosPerSession:2, share:false, perDay:2, searchPerDay:1}});
    assert.ok((await setBrowse(true)).ok);
    const video = {bvid:'BV1111000012',title:'风筝制作',source:'recommend',aid:'16',cid:'99'};
    let count = 0;
    browser.client = {
      view: async () => video, subtitleText: async () => '风筝的尾巴有助于保持平衡',
      hotComments: async () => [], followingVideos: async () => [], recommend: async () => [video]
    };
    browser.callLlm = async () => {
      count++;
      return '好漂亮呀。\n[好奇]风筝｜风筝能不能没有尾巴？\n[见闻]风筝｜风筝的尾巴有助于保持平衡';
    };
    assert.equal((await life.browse({})).watched.length, 1);
    assert.equal(count,1);
    const created = await route(path);
    assert.equal(created.experiences.length,1);
    const id = created.questions[0].id;
    const privateOnly = /风筝能不能没有尾巴|风筝的尾巴有助于保持平衡/;
    for (const [chatId, speaker, text, options] of [
      [groupChannel, person, '你最近在研究什么'], [friendChannel, friend, '风筝'], [c, null, '风筝'],
      [c, person, '风筝', {proactive:true}], [c, person, '风筝', {replyChannel:groupChannel}],
      [c, person, '晚安啦']
    ]) assert.doesNotMatch(await chat('curiosity-boundary',chatId,speaker,text,options), privateOnly);
    gateway.turns.set(sid, {channelId:c});
    try {
      const again = () => buildContextBlock({sessionId:sid});
      const first = await chat(sid,c,person,'最近在研究什么呀');
      assert.match(first, /还在好奇.*风筝能不能没有尾巴/);
      assert.match(first, /未经核实[^]*风筝的尾巴有助于保持平衡/);
      assert.equal(first, again());
      assert.ok((await route(path,{action:'pause',id})).ok);
      assert.doesNotMatch(again(),privateOnly);
      assert.ok((await route(path,{action:'resume',id})).ok);
      assert.match(again(), privateOnly);
      assert.equal((await route(path,settings(false))).enabled,false);
      assert.doesNotMatch(again(),privateOnly);
      assert.equal((await route(path,settings(true))).questions.length,1);
      assert.match(again(),privateOnly);
      assert.ok((await setBrowse(false)).ok);
      assert.doesNotMatch(again(),privateOnly);
      assert.ok((await setBrowse(true)).ok);
      assert.match(again(),privateOnly);
      const removed = await route(path,{action:'forget',id:created.experiences[0].id});
      assert.deepEqual(removed.questions,[]);
      assert.deepEqual(removed.experiences,[]);
      assert.doesNotMatch(again(),privateOnly);
      assert.equal((await route(path,{action:'forget',id})).status,400);
      assert.equal(db.prepare('SELECT impression FROM bili_seen WHERE bvid=?').get(video.bvid).impression,'好漂亮呀。');
    } finally { gateway.turns.delete(sid); }
  });
  assert.deepEqual(attempts, []);
  assert.deepEqual(problems, []);
});
