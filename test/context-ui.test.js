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
    const { tokens, ...settings } = sent;
    return { json:async()=>reject ? {ok:false,error:'模拟保存失败'} : {ok:true,settings,tokens} };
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
  return {
    posts, notices, control, button, draw,
    text:()=>nodes.filter(n=>typeof n==='string').join(''),
    meters:()=>nodes.filter(n=>n.type==='progress').map(n=>[n.props.value,n.props.max]),
    edit(key,value) { control(key).onChange({target:{value}}); draw(); },
    toggle() {
      const sw = nodes.find(n=>n.props?.label==='记忆增量').props;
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
  assert.doesNotMatch(ui.text(),/Token 预算|记忆增量|追加记忆估算/);
  ui.edit('keepTurns','4');
  await ui.button('保存分层设置').onClick();
  assert.deepEqual(ui.posts,[{...settings,keepTurns:4}]);
});
