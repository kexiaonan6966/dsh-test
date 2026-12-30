import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { runInNewContext } from 'node:vm';

const client = readFileSync(new URL('../lib/client.js', import.meta.url), 'utf8');
const settings = { budget:3000, coldHours:24, keepTurns:8, briefItems:4 };
const tokens = { total:2400, window:900, direct:800, handoff:240, recent:180, connect:100, group:180, summary:1200, delta:true };
const latest = { reason:'warm', spent:100, budget:3000, counts:{ direct:2 } };

// 只驱动分层页的状态与事件。模拟插件加载器和 HTTP 响应，无需安装宿主或访问真实服务。
async function renderPanel(data, { original=false, reject=false }={}) {
  const state = [], posts = [], notices = [];
  let index, effect, ContextLayers, nodes;
  const react = {
    Component: class {},
    Fragment: Symbol('fragment'),
    createElement: (type,props,...children)=>({ type,props:props ?? {},children:children.flat(Infinity) }),
    useState(initial) {
      const i = index++;
      if (!(i in state)) state[i] = initial;
      return [state[i],value=>{state[i] = typeof value === 'function' ? value(state[i]) : value;}];
    },
    useEffect(fn) { effect = fn; }
  };
  const window = { __ModuleLoader__:{ load({ factory }) {
    ContextLayers = factory(name=>name==='react' ? react : null).__test.ContextLayers;
  } } };
  async function fetch(path,{method,body}) {
    assert.equal(path,'/api/plugins/fish-soul-plus/context-layers');
    if (method === 'GET') return { json:async()=>({ok:true,...data}) };
    assert.equal(method,'POST');
    const sent = JSON.parse(body);
    posts.push(sent);
    const { tokens, restart, connectTwoHop, ...settings } = sent;
    return { json:async()=>reject ? {ok:false,error:'模拟保存失败'} : {ok:true,...data,settings,tokens,restart,connectTwoHop} };
  }
  runInNewContext(client,{window,fetch});
  function draw() {
    index=0;
    nodes=[];
    function visit(item) {
      if (item == null || typeof item==='boolean') return;
      nodes.push(item);
      if (typeof item==='object') item.children.forEach(visit);
    }
    visit(ContextLayers({ original, notify:msg=>notices.push(msg) }));
  }
  draw();
  effect();
  await new Promise(resolve=>setImmediate(resolve));
  draw();
  const control = id=>nodes.find(n=>n.props?.id==='fp-layer-'+id)?.props;
  const button = title=>nodes.find(n=>n.type==='button' && n.children.includes(title)).props;
  const switchFor = label=>nodes.find(n=>n.props?.label===label)?.props;
  return {
    posts, notices, control, button, draw, switchFor,
    text:()=>nodes.filter(n=>typeof n==='string').join(''),
    meters:()=>nodes.filter(n=>n.type==='progress').map(n=>[n.props.value,n.props.max]),
    edit(key,value) { control(key).onChange({target:{value}}); draw(); },
    toggle(label='记忆增量') {
      const sw = switchFor(label);
      sw.onChange(!sw.checked);
      draw();
    }
  };
}

test('上下文设置一次提交字符与 token 配置，只发送白名单字段', async()=>{
  const ui = await renderPanel({ settings,tokens:{...tokens,extra:'未识别字段'} },{original:true});
  assert.equal(ui.button('保存分层设置').disabled,true);
  assert.match(ui.text(),/当前为原始模式/);
  ui.toggle();
  assert.equal(ui.button('保存分层设置').disabled,false);
  ui.edit('budget','1600');
  ui.edit('total','128');
  ui.edit('summary','4096');
  ui.edit('connect','0');
  ui.edit('direct','8192');
  await ui.button('保存分层设置').onClick();
  ui.draw();
  assert.deepEqual(ui.posts,[{...settings,budget:1600,tokens:{...tokens,total:128,summary:4096,connect:0,direct:8192,delta:false}}]);
  assert.equal(ui.button('保存分层设置').disabled,true);
  assert.match(ui.notices[0],/切换至混合或增强模式后生效/);
});

test('校验 token 范围和整数，保存失败后草稿可重置', async()=>{
  const ui = await renderPanel({settings,tokens},{reject:true});
  for (const [key,value] of [['window',''],['total','127'],['direct','-1'],['recent','0.5'],['group','8193'],['summary','4097']]) {
    ui.edit(key,value);
    assert.equal(ui.control(key)['aria-invalid'],true);
    assert.equal(ui.button('保存分层设置').disabled,true);
    ui.edit(key,String(tokens[key]));
  }
  ui.edit('handoff','0');
  await ui.button('保存分层设置').onClick();
  ui.draw();
  assert.equal(ui.notices[0],'模拟保存失败');
  assert.equal(ui.control('handoff').value,'0');
  ui.button('重置草稿').onClick();
  ui.draw();
  assert.equal(ui.control('handoff').value,240);
  assert.equal(ui.button('保存分层设置').disabled,true);
});

test('最近一次组装区分宿主计量和本地估算，仅展示已知数值，零剩余时没有虚假进度', async()=>{
  const stats = {limit:125,spent:40,source:'host',contextWindow:8192,measured:7080,reserved:720,
    fixed:130,overhead:137,byLayer:{direct:40},skipped:3,invalidated:1,raw:'虚构聊天原文'};
  const ui = await renderPanel({settings,tokens,last:{...latest,tokens:stats}});
  assert.deepEqual(ui.meters(),[[100,3000],[40,125]]);
  assert.match(ui.text(),/宿主计量.*8,192.*7,080.*720.*130.*137.*直接命中40.*增量去重 3 条，更新或失效 1 条/);
  assert.doesNotMatch(ui.text(),/虚构聊天原文/);
  const fallback = await renderPanel({settings,tokens,last:{...latest,tokens:{...stats,
    limit:0,spent:0,source:'estimate',contextWindow:null,measured:null,byLayer:{direct:'虚构聊天原文'}}}});
  assert.deepEqual(fallback.meters(),[[100,3000]]);
  assert.match(fallback.text(),/本地估算.*模型窗口—宿主已用—/);
  assert.doesNotMatch(fallback.text(),/虚构聊天原文|NaN/);
});

test('旧接口保留字符分层设置，提交体不附带 tokens', async()=>{
  const ui = await renderPanel({settings,last:latest});
  assert.equal(ui.control('total'),undefined);
  assert.equal(ui.switchFor('跨重启恢复'),undefined);
  assert.equal(ui.switchFor('两跳联想（实验）'),undefined);
  assert.doesNotMatch(ui.text(),/Token 预算|记忆增量|追加记忆估算|KV Cache/);
  ui.edit('keepTurns','4');
  await ui.button('保存分层设置').onClick();
  assert.deepEqual(ui.posts,[{...settings,keepTurns:4}]);
});

test('实验两跳支持保存、重置与关闭，提示模式和共享额度，不改动其他开关',async()=>{
  const label='两跳联想（实验）';
  const ui=await renderPanel({settings,tokens,restart:true,archiveEnabled:true,connectTwoHop:false,
    last:{...latest,counts:{connect:1,suggestion:1}}});
  assert.equal(ui.switchFor(label).checked,false);
  assert.match(ui.text(),/仅在增强模式生效.*混合模式每轮最多 1 条.*弱联想最多 1 条/);
  assert.match(ui.text(),/强关联1弱联想1/);
  ui.toggle(label);
  ui.edit('connect','0');
  assert.match(ui.text(),/都分配额度/);
  ui.button('重置草稿').onClick();
  ui.draw();
  assert.equal(ui.switchFor(label).checked,false);
  assert.equal(ui.button('保存分层设置').disabled,true);
  for (const connectTwoHop of [true,false]) {
    ui.toggle(label);
    assert.equal(ui.button('保存分层设置').disabled,false);
    await ui.button('保存分层设置').onClick();
    ui.draw();
    assert.deepEqual(ui.posts.at(-1),{...settings,tokens,restart:true,connectTwoHop});
    assert.equal(ui.switchFor(label).checked,connectTwoHop);
    assert.equal(ui.button('保存分层设置').disabled,true);
  }
  assert.match(ui.notices[0],/两跳联想仅在增强模式生效/);
});

test('跨重启恢复可以独立保存或重置，不提交存档状态或组装统计',async()=>{
  const ui=await renderPanel({settings,tokens,restart:true,archiveEnabled:true,last:latest});
  const label='跨重启恢复';
  assert.equal(ui.switchFor(label).checked,true);
  assert.doesNotMatch(ui.text(),/聊天存档未开启/);
  assert.match(ui.text(),/关闭并保存会清除恢复标记，保留原存档/);
  ui.toggle(label);
  assert.equal(ui.button('保存分层设置').disabled,false);
  ui.button('重置草稿').onClick();
  ui.draw();
  assert.equal(ui.switchFor(label).checked,true);
  assert.equal(ui.posts.length,0);
  for (const restart of [false,true]) {
    ui.toggle(label);
    await ui.button('保存分层设置').onClick();
    ui.draw();
    assert.equal(ui.switchFor(label).checked,restart);
    assert.equal(ui.switchFor('记忆增量').checked,true);
    assert.equal(ui.button('保存分层设置').disabled,true);
    assert.deepEqual(ui.posts.at(-1),{...settings,tokens,restart});
  }
  assert.equal(ui.posts.length,2);
  assert.doesNotMatch(ui.text(),/聊天存档未开启/);
});

test('存档未开启时只在选择恢复后提示，保存恢复选项不会开启存档',async()=>{
  const ui=await renderPanel({settings,tokens,restart:false,archiveEnabled:false});
  assert.doesNotMatch(ui.text(),/聊天存档未开启/);
  ui.toggle('跨重启恢复');
  assert.match(ui.text(),/聊天存档未开启，暂时无法跨重启恢复/);
  await ui.button('保存分层设置').onClick();
  ui.draw();
  assert.deepEqual(ui.posts,[{...settings,tokens,restart:true}]);
  assert.match(ui.text(),/聊天存档未开启/);
  ui.toggle('跨重启恢复');
  assert.doesNotMatch(ui.text(),/聊天存档未开启/);
});

test('跨重启统计独立于 KV Cache，区分服务未上报与实际为零，不展示原文',async()=>{
  const last={...latest,reason:'restart',recovery:{loaded:14,covered:5,references:1,text:'原文占位'}};
  const render=cache=>renderPanel({settings,tokens,last:{...last,cache}});
  const stable=await render({prefix:'stable',reused:1,read:null,write:0,sessionId:'会话占位'});
  assert.match(stable.text(),/跨重启恢复.*核验原话14宿主已覆盖5找回记忆引用1/);
  assert.match(stable.text(),/KV Cache静态输入与上次一致同轮复用次数1缓存读取 token—缓存写入 token0/);
  assert.doesNotMatch(stable.text(),/原文占位|会话占位/);
  const changed=await render({prefix:'changed',reused:0,read:2048});
  assert.match(changed.text(),/静态输入本次有变化同轮复用次数0缓存读取 token2,048缓存写入 token—/);
  const unknown=await render({prefix:'unknown',read:-1,write:'原文占位'});
  assert.match(unknown.text(),/静态输入宿主未提供同轮复用次数—缓存读取 token—缓存写入 token—/);
  assert.doesNotMatch(unknown.text(),/原文占位|NaN|undefined/);
});
