import test from 'node:test';
import assert from 'node:assert/strict';
import { assembleLayers, layerSettings } from '../lib/hippocampus/context-layers.js';
import { createContextManager } from '../lib/hippocampus/context-window.js';
import { estimateTokens, tokenSettings, TOKEN_DEFAULTS, LAYERS } from '../lib/hippocampus/token-budget.js';

const scope = {ownerId:'user:demo',channelId:'group:demo',inGroup:true};
const item = (id, layer, text, extra={})=>({id,layer,text,line:'- '+text,...extra});
const plan = (name,...items)=>({name,plan:{items}});
function snapshot(texts, settings={}) {
  const history = createContextManager({now:()=>1780000000000});
  texts.forEach((text,i)=>history.record(scope.channelId,{...scope,self:i%2===1,who:'甲',text}));
  return history.snapshot(scope,settings);
}

function verify(input, label='') {
  const result = assembleLayers(input);
  const {stats,lines,selected,fitted} = result;
  const text = lines.join('\n'), t = stats.tokens;
  assert.equal(stats.spent,text.length,label);
  assert.equal(t.spent,estimateTokens(text),label);
  assert.equal(t.limit,Math.min(tokenSettings(input.tokens).total,input.pressure?.limit ?? Infinity),label);
  assert.ok(stats.spent<=input.settings.budget && t.spent<=t.limit,label);
  assert.equal(LAYERS.reduce((total,k)=>total+t.byLayer[k],0),t.spent,label);
  for (const k of LAYERS) {
    assert.ok(Number.isSafeInteger(t.byLayer[k]) && t.byLayer[k]>=0,label);
    if (input.tokens?.[k]===0) assert.equal(t.byLayer[k],0,label);
  }
  assert.equal(fitted.spent,fitted.lines.join('\n').length,label);
  assert.deepEqual(lines.slice(0,fitted.lines.length),fitted.lines,label);
  assert.ok(text.isWellFormed(),label);
  assert.equal(new Set(selected.map(s=>s.id)).size,selected.length,label);
  for (const s of selected) {
    assert.ok(lines.includes(s.line),label);
    if (s.layer==='connect'||s.layer==='suggestion') {
      assert.ok(selected.some(d=>d.layer==='direct' && d.speaker===s.speaker && d.id===s.viaId),label);
    }
  }
  return result;
}

test('局部 Token 估算按 ASCII 连续段、换行和扩展码点计数',()=>{
  for (const [text,n] of [[null,0],['',0],['a',1],['a b',1],['abcd',2],['123456',2],
    ['ab\ncd',3],['中文，',3],['🐟',3],['a🐟鱼xyz',6],['中A文BC\n!!!',6]]) {
    assert.equal(estimateTokens(text),n,String(text));
  }
});

test('Token 设置严格检查完整对象及边界，读旧配置逐项回退并保留 0 和 false',()=>{
  const zero = Object.fromEntries(LAYERS.map(k=>[k,0]));
  const min = {total:128,summary:128,...zero,delta:false};
  const max = {total:8192,summary:4096,...Object.fromEntries(LAYERS.map(k=>[k,8192])),delta:true};
  for (const config of [min,max,TOKEN_DEFAULTS]) assert.deepEqual(tokenSettings(config,true),config);
  assert.deepEqual(tokenSettings(),TOKEN_DEFAULTS);
  for (const bad of [undefined,null,[],{},'bad',{...min,unknown:0},{...min,total:127},
    {...max,total:8193},{...min,summary:127},{...max,summary:4097},{...min,direct:1.1},
    {...min,window:-1},{...min,delta:0},{...min,recent:'1'},{...min,connect:Infinity},{...min,group:NaN}]) {
    assert.throws(()=>tokenSettings(bad,true));
  }
  for (const key of Object.keys(TOKEN_DEFAULTS)) {
    const partial = {...min};
    delete partial[key];
    assert.throws(()=>tokenSettings(partial,true));
    assert.deepEqual(tokenSettings(partial),{...min,[key]:TOKEN_DEFAULTS[key]});
  }
  assert.deepEqual(tokenSettings({...min,summary:'128',extra:4}),{...min,summary:TOKEN_DEFAULTS.summary});
});

test('首条长命中优先占用 500 字窗口，未使用的其他层配额可借用，边界包含标题',()=>{
  const settings = layerSettings({budget:500});
  const window = snapshot(Array.from({length:8},(_,i)=>i+'长对话'.repeat(140)));
  assert.ok(window.spent>500);
  const direct = item(1,'direct','甲'.repeat(306));
  const input = {settings,window,plans:[plan('',direct)],tokens:{total:600,direct:12}};
  const result = verify(input);
  assert.ok(result.lines.includes(direct.line));
  assert.ok(result.stats.tokens.byLayer.direct>12);
  assert.ok(result.fitted.spent>0 && result.fitted.spent<window.spent);
  const full = item(2,'direct','字'.repeat(500-'[相关记忆]\n- '.length));
  const exact = verify({...input,plans:[plan('',full)]});
  assert.equal(exact.stats.spent,500);
  // “- ”是一个连续 ASCII 段，500 个字符对应 499 个估算 Token。
  assert.equal(exact.stats.tokens.spent,499);
  assert.equal(exact.fitted.spent,0);
  for (const pressure of [{limit:498},{limit:499}]) {
    const r = verify({...input,pressure,plans:[plan('',full)]});
    assert.equal(r.stats.counts.direct,Number(pressure.limit===499));
  }
  const borrowed = verify({settings,plans:[plan('甲',item(3,'recent','借用额度'.repeat(24)))],tokens:{recent:1}});
  assert.ok(borrowed.stats.tokens.byLayer.recent>1);
});

test('各层配额为零时不能从其他层借用，关闭直接命中也关闭依赖它的联想',()=>{
  const input = {settings:layerSettings(),window:snapshot(['记住明天去海边','好的']),
    plans:[plan('甲',item(1,'direct','海边'),item(2,'handoff','交接'),item(3,'recent','近期'),
      item(4,'connect','确认',{viaId:1}),item(5,'suggestion','可能',{viaId:1}))],
    backlog:['旁听'],group:[{id:6,content:'本群'}]};
  const all = verify(input);
  for (const k of LAYERS) {
    assert.ok(all.stats.tokens.byLayer[k]>0);
    const r = verify({...input,tokens:{[k]:0}});
    if (k==='direct' || k==='connect') {
      assert.equal(r.stats.counts.connect+r.stats.counts.suggestion,0);
    }
  }
  assert.deepEqual(verify({...input,tokens:Object.fromEntries(LAYERS.map(k=>[k,0]))}).lines,[]);
  assert.deepEqual(verify({...input,pressure:{limit:0}}).lines,[]);
});

test('同文不同人各自展示，同人重复只取一次，群小结有独立标题，联想不能跨人借依据',()=>{
  const a = item(1,'direct','都喜欢橙子');
  const b = item(2,'direct',a.text);
  const group = item(3,'handoff','群里计划野餐',{groupSummary:true});
  const {lines,selected} = verify({settings:layerSettings(),hint:'共同提示',
    plans:[plan('甲',a,{...a,id:4},group),plan('乙',b,group,item(5,'connect','不应出现',{viaId:1}))]});
  assert.deepEqual(selected.map(i=>i.id),[1,2,3]);
  assert.equal(lines.filter(s=>s===a.line).length,2);
  assert.equal(lines.filter(s=>s===group.line).length,1);
  assert.equal(lines[lines.indexOf(group.line)-1],'[本群上次聊天]');
  assert.match(lines.join('\n'),/关于 甲 的记忆.*\n- 都喜欢橙子\n.*关于 乙 的记忆.*\n- 都喜欢橙子/);
  assert.equal(lines.join('').match(/共同提示/g).length,1);
});

test('群近期不重复追加短引用的正文，借用额度时仍保留说话人和联想条件',()=>{
  const plans=[plan('甲',item(1,'direct','书店'),item(2,'direct','风车',{line:'〔沿用上次的标记〕',reused:true}),
    item(3,'connect','没有依据',{viaId:4}))];
  const result=verify({settings:layerSettings(),tokens:{direct:1},plans,
    group:[{id:2,content:'风车'},{id:3,content:'没有依据'},{id:5,content:'本群其他事'}]});
  assert.equal(result.stats.tokens.skipped,1);
  assert.equal(result.stats.counts.direct,2);
  assert.equal(result.stats.counts.group,1);
  assert.doesNotMatch(result.lines.join('\n'),/风车|没有依据/);
});

test('固定种子混排 120 组真实快照，重排后字符、估算 Token、分层账目均与最终文本一致',()=>{
  let seed = 20261228;
  const random = n=>{ seed = (Math.imul(1664525,seed)+1013904223)>>>0; return Math.floor(seed*n/4294967296); };
  const content = n=>['汉字','🐟','xyz','a，💧',' x Y ','a\nb'][random(6)].repeat(1+random(n));
  for (let i=0;i<120;i++) {
    const settings = layerSettings({budget:500+random(5501),keepTurns:random(17),briefItems:random(9)});
    const window = snapshot(Array.from({length:18},(_,j)=>(j%4===0?'计划':'近况')+j+content(140)),settings);
    const tokens = {total:128+random(4000)};
    for (const k of LAYERS) tokens[k]=random(5)===0 ? 0 : 1+random(1200);
    const plans = Array.from({length:1+random(3)},(_,s)=>{
      const id = s*10;
      return plan('群友'+s,...['direct','direct','handoff','recent','connect','suggestion'].map((layer,j)=>
        item(id+j,layer,'记忆'+j+content(130),{viaId:id})));
    });
    const input = {settings,tokens,window,plans,hint:'只参考一项🐟',pressure:{limit:random(4600)},
      group:Array.from({length:5},(_,j)=>({id:100+j,content:'群'+j+content(120)})),
      backlog:Array.from({length:14},(_,j)=>'旁听'+j+content(100))};
    const before = window.lines.join('\n');
    const result = verify(input,'固定样本 '+i);
    assert.equal(window.lines.join('\n'),before);
    if (i%10===0) assert.deepEqual(assembleLayers(input).lines,result.lines);
  }
});
