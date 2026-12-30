import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildStaticRulesBlock, registerAgentSections } from '../lib/routes.js';

function fixture(t, {legacy=false, reject=''}={}) {
  const base = fileURLToPath(new URL('../.test-labs',import.meta.url));
  mkdirSync(base,{recursive:true});
  const top = realpathSync.native(base);
  const dir = mkdtempSync(join(top,'fish-plus-lab-'));
  const prompts = join(dir,'fish-soul','prompts');
  mkdirSync(prompts,{recursive:true});
  const previous = {DSH_HOME:process.env.DSH_HOME,FISH_SOUL_PLUS_HOME:process.env.FISH_SOUL_PLUS_HOME};
  process.env.DSH_HOME = process.env.FISH_SOUL_PLUS_HOME = dir;
  t.after(()=>{
    for (const [key,value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    assert.equal(dirname(realpathSync.native(dir)),top);
    assert.match(basename(dir),/^fish-plus-lab-[a-z0-9]+$/i);
    rmSync(dir,{recursive:true,force:true,maxRetries:3});
  });
  const session = {channelId:'private:demo',desktop:false};
  const state = {persona:'离线角色',calls:0,web:true,configured:true,tool:'test_web',dynamic:'第一次测试'};
  const deps = {
    sessions:new Map([['demo',session]]),agentId:'demo',groupList:{},
    persona:{name:'鱼',anchor:'测试锚点',postHistory:'{{char}}的固定补充'},
    currentConfig:{behavior:{outFilter:{enabled:true}}},
    webToolsReady:()=>state.web, webConfig:()=>({enabled:state.configured,provider:'host'}),
    webToolName:()=>state.tool,hostWebAvailable:()=>false
  };
  const sections = [], notices = [];
  let context;
  const agentCtx = {
    systemPrompt:{
      ...(legacy ? {} : {refreshContext(){}}),
      section(sec){
        if (sec.name===reject) throw Error('模拟宿主拒绝新段');
        sections.push(sec);
      },
      context(entry){context=entry;}
    },
    effect:fn=>fn()
  };
  registerAgentSections(agentCtx,{
    personaText:()=>state.persona,
    rulesText:arg=>{
      state.calls++;
      return buildStaticRulesBlock({...deps,agentId:arg.agent.id,split:true});
    },
    buildContextBlock:()=>state.dynamic,
    log:(level,msg)=>notices.push({level,msg})
  });
  const arg = {agent:{id:'demo'}};
  function assemble() {
    const before = state.calls;
    const rows = sections.map(s=>[s.name,s.text(arg)]);
    assert.equal(state.calls,before+1);
    return {system:Object.fromEntries(rows),dynamic:context.text(arg)};
  }
  return {assemble,session,state,deps,notices,sections,prompts};
}

const changed = (a,b)=>Object.keys(b.system).filter(key=>a.system[key]!==b.system[key]);

test('渠道格式和联网权限独立更新，动态话题、时间和记忆不会改写固定段',t=>{
  const {assemble,state,session,sections,notices}=fixture(t);
  assert.deepEqual(notices,[]);
  assert.deepEqual(sections.map(s=>s.order),[89000,89100,89101,89102]);
  assert.ok(sections.every(s=>s.interpolate===false));
  const first=assemble();
  assert.match(first.system['fish-soul-rules'],/测试锚点.*\n.*说话方式/);
  assert.match(first.system['fish-soul-rules'],/别被带跑/);
  assert.match(first.system['fish-soul-rules'],/鱼的固定补充/);
  assert.match(first.system['fish-soul-channel'],/QQ 回复规则/);
  assert.match(first.system['fish-soul-web'],/test_web/);
  state.dynamic='时间更新，记忆新内容';
  session.speakers=[{query:'用户私密问题',displayName:'用户私密姓名'}];
  const warm=assemble();
  assert.notEqual(warm.dynamic,first.dynamic);
  assert.deepEqual(changed(first,warm),[]);
  assert.doesNotMatch(JSON.stringify(warm.system),/时间更新|私密|记忆新内容/);
  state.tool='next_web';
  const switched=assemble();
  assert.deepEqual(changed(warm,switched),['fish-soul-web']);
  assert.match(switched.system['fish-soul-web'],/next_web/);
  state.web=false;
  const limited=assemble();
  assert.deepEqual(changed(switched,limited),['fish-soul-web']);
  assert.match(limited.system['fish-soul-web'],/不能上网/);
  state.configured=false;
  const disabled=assemble();
  assert.deepEqual(changed(limited,disabled),['fish-soul-web']);
  assert.equal(disabled.system['fish-soul-web'],'');
  session.desktop=true;
  const desktop=assemble();
  assert.deepEqual(changed(disabled,desktop),['fish-soul-channel']);
  assert.equal(desktop.system['fish-soul-channel'],'');
  session.desktop=false;
  assert.deepEqual(assemble().system,disabled.system);
});

test('换群、换人设或原地编辑提示词都会更新相应段，用户宏只留给动态处理',t=>{
  const {assemble,session,state,deps,prompts}=fixture(t);
  const priv=assemble();
  assert.match(priv.system['fish-soul-rules'],/群名也是/);
  session.channelId='group:demo';
  const group=assemble();
  assert.deepEqual(changed(priv,group),['fish-soul-rules','fish-soul-channel']);
  assert.match(group.system['fish-soul-rules'],/群里每行开头的署名/);
  assert.doesNotMatch(group.system['fish-soul-rules'],/群名也是/);
  state.persona='新角色';
  const card=assemble();
  assert.deepEqual(changed(group,card),['fish-soul-persona']);
  writeFileSync(join(prompts,'antiDrift.md'),'新的群内隔离规则');
  const guard=assemble();
  assert.deepEqual(changed(card,guard),['fish-soul-rules']);
  assert.match(guard.system['fish-soul-rules'],/新的群内隔离规则/);
  writeFileSync(join(prompts,'webAvailable.md'),'新工具 {{tool}}');
  const web=assemble();
  assert.deepEqual(changed(guard,web),['fish-soul-web']);
  assert.equal(web.system['fish-soul-web'],'新工具 test_web');
  for (const macro of ['{{user}}','{{USER}}','<User>']) {
    deps.persona.postHistory='问候对象'+macro;
    assert.doesNotMatch(JSON.stringify(assemble().system),/问候对象/);
  }
});

for (const opts of [{legacy:true},{reject:'fish-soul-web'}]) {
  test((opts.legacy?'旧宿主':'分段注册失败')+'原有规则合并一次，权限更新仍生效',t=>{
    const {assemble,deps,state,notices}=fixture(t,opts);
    const combined=()=>Object.values(assemble().system).filter(Boolean);
    assert.deepEqual(combined(),[state.persona,buildStaticRulesBlock(deps)]);
    state.web=false;
    assert.deepEqual(combined(),[state.persona,buildStaticRulesBlock(deps)]);
    assert.match(combined()[1],/不能上网/);
    assert.deepEqual(notices.map(n=>n.level),opts.reject?['warn']:[]);
  });
}
