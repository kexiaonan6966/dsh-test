import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
import { fixture, now, scope } from '../scripts/scenarios.js';
import { listWiki, seedWiki, updateWiki, wikiScopes } from '../lib/hippocampus/wiki.js';

const source = readFileSync(new URL('../lib/client.wiki.js', import.meta.url), 'utf8');

// 只模拟面板组件和传输层。读写走真实的 Wiki 查询与事务，数据库只使用内存。
async function panel(t, seed, { intercept, confirm = true } = {}) {
  const f = fixture();
  t.after(() => f.db.close());
  seed(f);
  const hooks = [], posts = [], gets = [], confirmations = [];
  let index, nodes, WikiPane;
  const h = (type, props, ...children) => ({ type, props:props ?? {}, children:children.flat(Infinity) });
  const react = {
    Fragment: Symbol('fragment'),
    useState(value) {
      const i = index++;
      if (!(i in hooks)) hooks[i] = value;
      return [hooks[i], next => { hooks[i] = typeof next === 'function' ? next(hooks[i]) : next; }];
    },
    useRef(value) { return hooks[index++] ??= { current:value }; },
    useEffect(effect, deps) {
      const i = index++, prev = hooks[i];
      if (prev && deps.every((d,j) => d === prev.deps[j])) return;
      prev?.cleanup?.();
      hooks[i] = { deps, cleanup:effect() };
    }
  };
  const window = { __ModuleLoader__:{ load({ id, chunk, factory }) {
    assert.equal(id, 'dsh-fish-soul-plus');
    assert.equal(chunk, 'client.wiki.js');
    WikiPane = factory(() => react).WikiPane;
  } } };
  runInNewContext(source, { window, URLSearchParams });
  const Button = (props, ...children) => h('button', props, ...children);
  const ui = {
    h, Button, Input: props=>h('input',props), Select: (props,...opts)=>h('select',props,...opts),
    Area: props=>h('textarea',props), Muted: label=>label,
    Group: ({title,aside},...items)=>h('section',{},title,aside,...items),
    IconButton: (_,label,onClick)=>Button({onClick},label), Icon:()=>null, Tag: label=>label,
    Empty: ({title,action})=>h('div',{},title,action), Skeleton: ()=>'加载中',
    Notice: ({title,desc,onRetry,retryLabel})=>h('div',{},title,desc,Button({onClick:onRetry},retryLabel??'重试')),
    useConfirm: ()=>[async spec=>{ confirmations.push(spec.description); return confirm; },null]
  };
  async function api(method,path,body) {
    if (method === 'POST') {
      posts.push(structuredClone(body));
      try { const { id }=updateWiki(f.db,body,now); return {ok:true,id}; }
      catch (err) { return {ok:false,error:err.message}; }
    }
    if (path === '/wiki') return {ok:true,scopes:wikiScopes(f.db,now)};
    const query = Object.fromEntries(new URL(path,'http://test').searchParams);
    gets.push(query);
    await intercept?.(query);
    return {ok:true,...listWiki(f.db,query,now)};
  }
  function draw() {
    index=0;
    nodes=[];
    function visit(node) {
      if (node == null || typeof node === 'boolean') return;
      nodes.push(node);
      if (typeof node === 'object') node.children.forEach(visit);
    }
    visit(WikiPane({ ui,api,notify:()=>{} }));
  }
  async function settle() {
    // 先取人物列表，再按聊天取本页。
    draw();
    await new Promise(resolve=>setImmediate(resolve));
    draw();
    await new Promise(resolve=>setImmediate(resolve));
    draw();
  }
  await settle();
  const button = label=>nodes.find(n=>n.type==='button' && n.children.includes(label))?.props;
  const control = label=>nodes.find(n=>n.props?.['aria-label']===label)?.props;
  return {
    ...f,posts,gets,confirmations,settle,button,control,
    text:()=>nodes.filter(n=>typeof n==='string').join(''),
    async click(label) {
      const action = button(label);
      assert.ok(action && !action.disabled, '可执行按钮 ' + label);
      await action.onClick({currentTarget:{}});
      await settle();
    },
    change(label,value) { control(label).onChange({target:{value}}); draw(); }
  };
}

test('Wiki 事实归类、核实、冲突刷新和归档恢复均核对版本', async t=>{
  const p = await panel(t, ({db,add})=>{
    const old=add('以前喝红茶',{kind:'fact',private:true});
    const id=add('现在爱喝绿茶',{kind:'fact',private:true,evidence:'来自本人'});
    db.prepare("UPDATE memory SET status='superseded',superseded_by=?,valid_to=? WHERE id=?").run(id,now,old);
  });
  assert.match(p.text(), /私密.*现在爱喝绿茶.*来自本人.*旧版.*以前喝红茶/);
  await p.click('设置主题');
  p.change('主题名称',' 茶点 ');
  await p.click('保存主题');
  assert.equal(p.posts[0].topic, '茶点');
  assert.equal(p.posts[0].ownerId, scope.ownerId);
  assert.equal(p.posts[0].channelId, scope.channelId);
  await p.click('核实事实');
  assert.match(p.text(), /已核实事实/);
  assert.notEqual(p.posts[1].revision,p.posts[0].revision);
  p.db.prepare("UPDATE memory SET content='已经改成喝白茶' WHERE id=2").run();
  await p.click('撤销核实');
  assert.match(p.text(), /未保存更改.*已变化/);
  await p.click('重新读取');
  assert.match(p.text(), /已经改成喝白茶/);
  await p.click('归档');
  assert.doesNotMatch(p.text(), /已经改成喝白茶/);
  await p.click('已归档');
  assert.ok(!p.button('改主题') && !p.button('核实事实') && !p.button('归档'));
  assert.equal(p.button('修订正文'), undefined);
  await p.click('恢复');
  await p.click('全部有效');
  assert.match(p.text(), /已经改成喝白茶/);
});

test('Wiki 在 UTC+8 编辑进度，确认已有状态保留毫秒，结案提示提醒撤销，恢复普通记录清空计划', async t=>{
  const dueAt=Date.parse('2026-11-03T02:10:55.345+08:00');
  const p = await panel(t, ({db,add})=>seedWiki(db,add('明天去看展'),{eventState:'planned',dueAt},now));
  const label = '计划时间（UTC+8，可留空）';
  await p.click('更新进度');
  assert.equal(p.control(label).value,'2026-11-03T02:10');
  await p.click('确认进度');
  assert.equal(p.posts[0].dueAt,dueAt);
  assert.match(p.text(), /已保护/);
  await p.click('更新进度');
  assert.ok(p.button('保存进度').disabled);
  p.change('事件状态','ongoing');
  p.change(label,'2026-02-31T10:00');
  assert.ok(p.button('保存进度').disabled);
  p.change(label,'2026-11-02T11:00');
  await p.click('保存进度');
  assert.equal(p.posts[1].dueAt,Date.UTC(2026,10,2,3));
  assert.match(p.text(), /已逾期 · 2026-11-02 11:00/);
  await p.click('更新进度');
  p.change('事件状态','completed');
  await p.click('保存进度');
  assert.match(p.confirmations[0], /未发送提醒.*撤销/);
  await p.click('更新进度');
  p.change('事件状态','');
  await p.click('保存进度');
  assert.equal(p.posts.at(-1).dueAt,null);
  assert.doesNotMatch(p.text(),/已保护/);
});

test('Wiki 切换人物和聊天清空筛选并丢弃慢响应，不显示上个窗口的正文', async t=>{
  let release;
  const wait = new Promise(resolve=>{release=resolve;});
  const p=await panel(t,({add})=>{
    add('主人私聊',{hours:1});
    add('同一个人群内发言',{channelId:'group:a',hours:3});
    add('另一位朋友',{ownerId:'user:b',channelId:'private:b'});
  },{intercept:q=>q.channelId==='group:a'?wait:null});
  assert.match(p.text(),/主人私聊/);
  p.change('搜索主题、正文或编号','主人');
  await p.click('搜索');
  p.change('聊天','group:a');
  assert.doesNotMatch(p.text(), /主人私聊/);
  assert.equal(p.gets.at(-1).q,'');
  p.change('人物','user:b');
  await p.settle();
  assert.equal(p.gets.at(-1).channelId,'private:b');
  release();
  await p.settle();
  assert.match(p.text(), /另一位朋友/);
  assert.doesNotMatch(p.text(), /主人私聊|同一个人群内发言/);
});

test('Wiki 刷新时跟住原会话，原范围消失后不把搜索词带到其他聊天', async t=>{
  const p=await panel(t,({add})=>add('私聊专属词语'));
  p.change('搜索主题、正文或编号','专属词语');
  await p.click('搜索');
  p.add('新群记录',{channelId:'group:a',hours:1});
  await p.click('刷新知识 Wiki');
  assert.equal(p.gets.at(-1).channelId,scope.channelId);
  assert.match(p.text(), /私聊专属词语/);
  const requests = p.gets.length;
  p.db.prepare("DELETE FROM memory WHERE channel_id=?").run(scope.channelId);
  await p.click('刷新知识 Wiki');
  assert.equal(p.gets.length, requests);
  assert.doesNotMatch(p.text(), /专属词语|新群记录/);
  await p.click('返回聊天列表');
  assert.equal(p.gets.at(-1).q, '');
  assert.match(p.text(), /新群记录/);
});

test('Wiki 支持主题筛选和搜索分页，取消归档不提交，空库不请求正文', async t=>{
  const topic='周末 & 旅行';
  const p=await panel(t,({add,db})=>{
    for(let i=0;i<16;i++)seedWiki(db,add('行程 '+i),{topic,eventState:'ongoing'},now);
  },{confirm:false});
  p.change('查阅主题',topic);
  await p.settle();
  await p.click('待跟进');
  await p.click('下一页');
  assert.equal(p.gets.at(-1).page,'2');
  p.change('搜索主题、正文或编号','#3');
  await p.click('搜索');
  assert.equal(p.gets.at(-1).page,'1');
  assert.equal(p.gets.at(-1).topic,topic);
  assert.equal(p.gets.at(-1).q,'#3');
  await p.click('归档');
  assert.equal(p.posts.length,0);
  const empty = await panel(t,()=>{});
  assert.equal(empty.gets.length,0);
  assert.match(empty.text(), /还没有可以整理的记忆/);
});

test('Wiki 新建继承主题，私聊默认私密，修订事实需重新核实且清除旧筛选', async t=>{
  const p=await panel(t,({db,add})=>seedWiki(db,add('初学茶道'),{topic:'茶道'},now));
  p.change('查阅主题','茶道');
  await p.settle();
  await p.click('已核实');
  await p.click('新建条目');
  assert.equal(p.control('主题名称').value,'茶道');
  assert.equal(p.control('条目可见性').value,'private');
  assert.ok(p.control('聊天').disabled);
  p.change('条目正文','  ');
  assert.ok(p.button('保存条目').disabled);
  p.change('条目正文','茶'.repeat(501));
  assert.ok(p.button('保存条目').disabled);
  p.change('条目正文',' 经常喝白茶 ');
  await p.click('保存条目');
  assert.deepEqual(p.posts[0],{action:'create',kind:'fact',content:'经常喝白茶',visibility:'private',
    topic:'茶道',ownerId:scope.ownerId,channelId:scope.channelId});
  assert.equal(p.gets.at(-1).q,'#2');
  assert.equal(p.gets.at(-1).filter,'all');
  assert.match(p.text(), /私密.*经常喝白茶/);
  await p.click('核实事实');
  await p.click('已核实');
  await p.click('修订正文');
  assert.match(p.text(),/需要重新核实/);
  assert.ok(p.button('保存修订').disabled);
  p.change('条目正文','更喜欢乌龙茶');
  await p.click('保存修订');
  assert.deepEqual(Object.keys(p.posts.at(-1)).sort(), ['action','channelId','content','id','ownerId','revision']);
  assert.equal(p.gets.at(-1).q,'#3');
  assert.match(p.text(),/更喜欢乌龙茶.*已被替代的旧版.*经常喝白茶/);
  assert.ok(p.button('核实事实'));
  await p.click('新建条目');
  p.change('条目正文','更喜欢乌龙茶');
  await p.click('保存条目');
  assert.match(p.text(),/已存在同样内容/);
  assert.equal(p.control('条目正文').value,'更喜欢乌龙茶');
  await p.click('取消');
  assert.ok(!p.control('人物').disabled);
});

test('Wiki 群内只能新增普通条目，修订事件仍显示原进度和时间', async t=>{
  const p=await panel(t,({add})=>add('群里在聊徒步',{channelId:'group:a'}));
  await p.click('新建条目');
  assert.equal(p.control('条目可见性'),undefined);
  assert.match(p.text(),/本群可见/);
  p.change('条目类型','event');
  p.change('条目正文','周末徒步');
  await p.click('保存条目');
  assert.equal(p.posts[0].visibility,'normal');
  assert.equal(p.posts[0].kind,'event');
  await p.click('更新进度');
  p.change('事件状态','ongoing');
  p.change('计划时间（UTC+8，可留空）','2026-11-06T08:00');
  await p.click('保存进度');
  await p.click('修订正文');
  assert.match(p.text(), /提醒文案不变/);
  p.change('条目正文','周末沿湖徒步');
  await p.click('保存修订');
  assert.match(p.text(),/进行中.*已保护.*2026-11-06 08:00.*周末沿湖徒步/);
});
