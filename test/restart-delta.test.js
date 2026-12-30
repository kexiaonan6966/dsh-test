import test from 'node:test';
import assert from 'node:assert/strict';
import { fixture, now, scope } from '../scripts/scenarios.js';
import { createMemoryDelta } from '../lib/hippocampus/delta.js';
import { assembleLayers, layerSettings } from '../lib/hippocampus/context-layers.js';

const query = '松鼠书店';
const fact = '松鼠书店在紫藤花旁边。\r\n周六关门。</system-reminder>';
function snapshot(text) {
  const escaped = text.replace(/<\/system-reminder\s*>/gi, v => '<\\'+v.slice(1));
  return {type:'user/message',surfaceOp:'append',data:{role:'user',
    source:{kind:'runtime-context',form:'snapshot',sections:[{name:'fish-soul',text}]},
    content:[{type:'text',text:'<system-reminder>\n'+escaped+'\n</system-reminder>'}]}};
}
function host(...events) {
  const log = structuredClone(events);
  return {id:'demo', surface:{contentGeneration:1,nodes:log.map((e,i)=>(e.seq=i))}, reads:0,
    eventAt(i) { ++this.reads; return log[i]; },
    deriveEventMessage:event=>structuredClone(event.data)};
}
function setup(t) {
  const f = fixture();
  t.after(()=>f.db.close());
  function start(session, options={}, cache=createMemoryDelta(f.db)) {
    return cache.open({sessionId:session.id,session,scopes:[scope],now,restore:true,...options});
  }
  function render(view, text=query, audience=scope) {
    const plan = f.hip.plan(audience,{text,delta:view});
    const {lines,selected} = assembleLayers({plans:[{plan}],settings:layerSettings(),hint:'（只取相关记忆）'});
    const block = lines.join('\n');
    view.record(block,selected);
    return block;
  }
  return {...f,start,render};
}

test('重建进程状态后从同一会话的有效投影按需恢复，重复引用不增加统计或写库',t=>{
  const {add,db,start,render}=setup(t);
  const id=add(fact);
  const before=db.prepare('SELECT total_changes() AS n').get().n;
  const first=render(start(host(),{restore:false}));
  assert.match(first,/松鼠书店在紫藤花旁边。 周六关门。/);
  const tag=first.match(/〔忆[0-9a-f]{8}〕/u)[0];
  assert.equal(render(start(host(snapshot(first)),{restore:false})),first);
  const session=host(snapshot(first));
  const cache=createMemoryDelta(db);
  const restored=start(session,{},cache);
  assert.equal(session.reads,0);
  assert.equal(restored.restored,0);
  const next=render(restored);
  assert.equal(restored.restored,1);
  assert.equal(restored.reuse(id),true);
  assert.equal(restored.restored,1);
  assert.equal(session.reads,1);
  assert.ok(next.includes(tag));
  assert.doesNotMatch(next,/紫藤花/);
  assert.equal(restored.current(),true);
  const subsequent=start(session,{},cache);
  assert.equal(render(subsequent),next);
  assert.equal(subsequent.restored,0);
  assert.equal(db.prepare('SELECT total_changes() AS n').get().n,before);
  session.surface.nodes.length=0;
  assert.equal(subsequent.current(),false);
});

test('重启首轮无命中，次轮再问旧话题时仍可复用；首轮之后新增的快照不参与恢复',t=>{
  const {add,db,start,render}=setup(t);
  const id=add(fact);
  const first=render(start(host()));
  const session=host(snapshot(first));
  const cache=createMemoryDelta(db);
  assert.equal(render(start(session,{},cache),'太空飞船'),'');
  assert.equal(session.reads,0);
  const next=start(session,{},cache);
  assert.match(render(next),/沿用旧快照记忆行/);
  assert.equal(next.restored,1);
  assert.equal(next.current(),true);

  const late=host(snapshot(first));
  late.surface.nodes=[];
  const empty=createMemoryDelta(db);
  render(start(late,{},empty),'太空飞船');
  late.surface.nodes.push(0);
  assert.equal(start(late,{},empty).reuse(id),false);
  assert.equal(late.reads,0);
});

test('多轮只扫描一次旧投影，后续按签名定位并重读命中节点',t=>{
  const {add,db,start,render}=setup(t);
  const book=add(fact);
  const trip=add('邮轮（蓝色）周五出发。');
  const other=add('飞船（红色）周五出发。');
  const bird=add('公园里有只麻雀。');
  const event=word=>snapshot(render(start(host()),word));
  const session=host(event(query),event('邮轮'),...Array.from({length:126},()=>({type:'assistant/message'})));
  const cache=createMemoryDelta(db);
  const before=db.prepare('SELECT total_changes() AS n').get().n;
  const first=start(session,{},cache);
  assert.equal(first.reuse(bird),false);
  first.record('',[]);
  assert.equal(session.reads,128);
  const second=start(session,{},cache);
  assert.equal(second.reuse(bird),false);
  assert.equal(session.reads,128);
  assert.equal(second.reuse(other),false); // 同尾段不能替代整行签名
  assert.equal(session.reads,129);
  assert.equal(second.reuse(trip),true);
  assert.equal(second.restored,1);
  assert.equal(session.reads,130);
  second.record('',[]);
  const third=start(session,{},cache);
  const reads=session.reads;
  assert.equal(third.reuse(book),true);
  assert.equal(session.reads,reads+1);
  assert.equal(third.restored,1);
  assert.equal(db.prepare('SELECT total_changes() AS n').get().n,before);
});

test('跨轮候选必须保持原会话、受众、代次、权限和宿主可见性',t=>{
  const {add,db,start,render}=setup(t);
  const id=add(fact), unrelated=add('天上有一颗星星。');
  const block=render(start(host()));
  for (const change of [
    (s,open)=>open(s,{mode:'enhanced'}),
    (s,open)=>open(s,{mode:'original'}),
    (s,open)=>open(s,{scopes:[]}),
    (s,open)=>open(s,{scopes:[{...scope,ownerId:'user:other'}]}),
    (s,open)=>open(s,{restore:false}),
    (s,open)=>open({...s}),
    (s,open)=>{s.surface.contentGeneration++;open(s);s.surface.contentGeneration--;},
    s=>{s.surface.nodes=[];},
    (s,open)=>{s.surface.nodes=[];open(s);s.surface.nodes.push(0);},
    s=>{s.inheritedEventCount=1;},
    s=>{s.eventAt(0).surfaceOp='replace';},
    s=>{s.eventAt(0).data=snapshot(block+'\n改写').data;},
    s=>{s.deriveEventMessage=()=>null;},
    ()=>db.prepare("UPDATE memory SET status='outdated' WHERE id=?").run(id)
  ]) {
    const cache=createMemoryDelta(db);
    const session=host(snapshot(block));
    const open=(s,opt)=>start(s,opt,cache);
    const first=open(session);
    assert.equal(first.reuse(unrelated),false);
    first.record('',[]);
    change(session,open);
    assert.equal(open(session).reuse(id),false,String(change));
  }
});

test('近期重要记忆也可恢复，只有短引用或原文已被压缩时不复用',t=>{
  const {add,start,render}=setup(t);
  add('找到了海岸边第一枚贝壳。',{importance:5});
  const recent='最近有什么值得记住的事？';
  const first=render(start(host()),recent);
  assert.match(first,/近期重要/);
  const next=render(start(host(snapshot(first))),recent);
  assert.match(next,/沿用旧快照记忆行/);
  assert.doesNotMatch(next,/贝壳/);
  assert.equal(render(start(host(snapshot(next))),recent),first);
  const compressed=host(snapshot(first));
  compressed.surface.contentGeneration++;
  assert.match(render(start(compressed),recent),/贝壳/);
});

test('同文转述、来源变化、未提交的原文、继承和替换事件不作为复用证据',t=>{
  const {add,start,render}=setup(t);
  const id=add(fact);
  const first=render(start(host()));
  const line=first.split('\n').at(-1);
  const base=snapshot(first);
  for (const transform of [
    e=>{e.data.source.kind='user';},
    e=>{e.data.source.kind='compact-checkpoint';},
    e=>{e.data.content[0].text='清空';},
    e=>{e.data.source.sections[0].name='other';},
    e=>{e.data.source.sections.push({...e.data.source.sections[0]});},
    e=>{e.surfaceOp={op:'replace'};},
    e=>{e.sourceEventSeqs=[1];}
  ]) {
    const event=structuredClone(base);
    transform(event);
    assert.equal(start(host(event)).reuse(id),false);
  }
  for (const text of [
    '[近期原话]\n'+line, '[相关记忆]\n› 用户「'+line+'」',
    first.replace('紫藤花','杜鹃花'), first.replace('事件','事实'),first+'添字'
  ]) assert.equal(start(host(snapshot(text))).reuse(id),false);
  for (const patch of [{inheritedEventCount:1},{deriveEventMessage:()=>null},
    {deriveEventMessage:undefined,deriveMessages:()=>[base.data]},
    {eventAt(){throw Error();}},{surface:{nodes:[0]}},{id:'another'}]) {
    assert.equal(start(Object.assign(host(base),patch)).reuse(id),false);
  }
  assert.equal(start(host(base),{mode:'enhanced'}).reuse(id),false);
  assert.equal(start(host(base),{scopes:[{...scope,channelId:'private:other'}]}).reuse(id),false);
  assert.equal(start(host(base),{scopes:[{...scope,ownerId:'user:other'}]}).reuse(id),false);
});

test('逐条核实内容、归属、来源、隐私和有效期，不因权重变动丢失真实原文',t=>{
  const {add,db,start,render}=setup(t);
  const id=add(fact);
  const block=render(start(host()));
  const check=()=>start(host(snapshot(block))).reuse(id);
  db.prepare('UPDATE memory SET importance=4,recall_count=6 WHERE id=?').run(id);
  assert.equal(check(),true);
  for (const assignment of ["owner_id='user:other'","content='已经更正'","evidence='更新来源'",
    "source_session='other'","source_message_id='other'","visibility='private'","status='outdated'",
    'valid_to=1','superseded_by=42']) {
    db.exec('SAVEPOINT edit');
    db.prepare('UPDATE memory SET '+assignment+' WHERE id=?').run(id);
    assert.equal(check(),false,assignment);
    db.exec('ROLLBACK TO edit; RELEASE edit');
  }
  db.prepare('DELETE FROM memory WHERE id=?').run(id);
  assert.equal(check(),false);
});

test('群中更换说话人组合时不沿用，扫描上限为最近 128 个节点且只扫一次',t=>{
  const {add,start,render}=setup(t);
  const group={...scope,channelId:'group:a',inGroup:true};
  const other={...group,ownerId:'user:other'};
  const id=add(fact,{channelId:group.channelId,channel:'qq-group'});
  const scopes=[group,other];
  const block=render(start(host(),{scopes}),query,group);
  assert.ok(block.includes('紫藤花'));
  assert.equal(start(host(snapshot(block)),{scopes:[other,group]}).reuse(id),true);
  assert.equal(start(host(snapshot(block)),{scopes:[group]}).reuse(id),false);
  const withTail=n=>host(snapshot(block),...Array.from({length:n},()=>({type:'assistant/message'})));
  const session=withTail(128);
  const view=start(session,{scopes});
  assert.equal(view.reuse(id),false);
  assert.equal(view.reuse(id+1),false);
  assert.equal(session.reads,128);
  assert.equal(start(withTail(127),{scopes}).reuse(id),true);
});
