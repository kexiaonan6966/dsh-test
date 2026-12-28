import test from 'node:test';
import assert from 'node:assert/strict';
import { ChatJournal } from '../lib/soul-memory.js';
import { buildWindow, createContextManager } from '../lib/hippocampus/context-window.js';
import { dialogueSummary } from '../lib/hippocampus/compaction-engine.js';
import { createFishPresets } from '../lib/hippocampus/compaction-preset.js';
import { estimateTokens } from '../lib/hippocampus/token-budget.js';
import { dispatchMethods } from '../lib/gateway-dispatch.js';

const channelId = 'group:demo';
const audience = { sessionId:'lab', channelId, delivered:id=>id==='ok'?'已发的回答':undefined };
const scope = {channelId,ownerId:'user:one',inGroup:true};
const now = 1780000000000;
const fish = (text,extra={})=>({role:'user', source:{kind:'fish-soul/qq',channelId,dialogueChars:text.length},
  content:[{type:'text',text}],...extra});
const reply = (extra={})=>({role:'assistant',id:'ok',source:{kind:'model'},content:[{type:'text',text:'未发的正文'}],...extra});

test('短窗、整理队列及宿主摘录共同排除草稿、图片说明、工具与未送达内容',()=>{
  const history = createContextManager({now:()=>now});
  const journal = new ChatJournal({onAdd:(id,row)=>history.record(id,row)});
  const bad = [{draft:true},{injected:true},{interject:true},{toolCalls:[{}]},{proactive:true},
    {source:{kind:'fish-soul/qq',channelId,dialogueChars:2,proactive:true}}, {delivered:false},
    {source:{kind:'fish-soul/bili',channelId,dialogueChars:2}}, {status:'queued'},{status:'failed'},
    {private:true},{visibility:'private'},{source:{kind:'tool'}},{type:'reasoning'},{type:'image'}];
  const messages = [];
  for (const extra of bad) {
    const row = {...scope,text:'噪声',...extra};
    assert.equal(history.record(channelId,row),undefined);
    assert.equal(journal.add(channelId,row),undefined);
    messages.push(fish('噪声',extra));
  }
  for (const text of ['【图片】','![图片](private.png)','【图】识图噪声','【文件 x.txt 内容】\n文件噪声',
    '【合并转发（2 条）：\n转发噪声\n】','【本轮语音文件】语音路径噪声']) {
    assert.equal(journal.add(channelId,{...scope,text}),undefined);
    messages.push(fish(text));
  }
  const text='【语音】明天去踏青【图片】【文件 x.txt 内容】\n文件噪声';
  journal.add(channelId,{...scope,who:'甲',text});
  journal.add(channelId,{...scope,self:true,delivered:false,text:'未发的正文'});
  journal.add(channelId,{...scope,self:true,delivered:true,text:'已发的回答'});
  assert.deepEqual(journal.take(channelId).map(row=>row.text),['明天去踏青','已发的回答']);
  messages.push(fish('甲：'+text),reply({status:'draft'}),reply({id:'missing'}),reply());
  for (const s of [history.snapshot(scope).lines.join('\n'),dialogueSummary(messages,audience,{})]) {
    assert.match(s,/明天去踏青/);
    assert.match(s,/已发的回答/);
    assert.doesNotMatch(s,/噪声|未发|\.png|文件|图片|语音/);
  }
  assert.doesNotMatch(dialogueSummary([fish('甲：问题'),reply({draft:true})],audience,{}),/回答/);
});

test('群内更正只影响同人同一事项，兼容旧格式的网关消息',()=>{
  const rows = [['甲','记住我明早交论文'],['乙','约好周五订位'],['甲','计划周六去跑步'],
    ['乙','取消我今晚的订位'],['甲','跑步改到周日'],...Array.from({length:8},(_,i)=>['丙','闲聊'+i])];
  const window = buildWindow(rows.map(([who,text])=>({...scope,ownerId:'user:'+who,role:'user',at:now,who,text})),{scope,now});
  const summary = dialogueSummary(rows.map(([who,text])=>fish(who+'：'+text)),audience,{});
  for (const s of [window.lines.join('\n'),summary]) {
    assert.match(s,/明早交论文/);
    assert.match(s,/取消我今晚的订位/);
    assert.match(s,/跑步改到周日/);
    assert.doesNotMatch(s,/周六去跑步|周五订位/);
  }
});

test('同一人有多件事时，省略主语的更正只替换能够指认的一条',()=>{
  const run = correction=>dialogueSummary(['约好周六在北门等','明天提醒我带相机',correction]
    .map(text=>fish('甲：'+text)),audience,{keepTurns:0});
  for (const correction of ['改到南门','周六改到周日']) {
    assert.match(run(correction),/带相机/);
    assert.doesNotMatch(run(correction),/北门/);
  }
  assert.match(run('取消'),/带相机/);
  assert.match(run('取消'),/北门/);
});

test('网关合批以真实说话人和文字边界为准，重压缩时同名成员互不覆盖',async()=>{
  let registered, message;
  const state={};
  const gateway = {
    applyChatModelFor(){},turnState:()=>state,typing(){},judgeTurn(){},moodOf(){},takeBacklog:()=>[],
    interjectTurns:new Set(),soul:{beginTurn:(_,v)=>{registered=v;}},replyChannelFor:()=>channelId,
    bound:new Map(),workspacePath:()=>'',quoteOf:()=>({line:'【引用 局外人：引用噪声】',images:[]}),
    masterQqSafe:()=>'',videoNotes:()=>['视频噪声'],admitImages:text=>[{type:'text',text},{type:'text',text:'识图噪声'}],
    db:{prepare:()=>({run(){}})},getConfig:()=>({}),rememberRetryableTurn(){}
  };
  const agent = {id:audience.sessionId, followup:async m=>{message=m;}};
  const batch = async items=>{
    await dispatchMethods.dispatchInner.call(gateway,channelId,items.map(([id,text],i)=>({
      m:{text,channelId,chatType:'group',userId:id,nickname:'同名',messageId:'msg'+i},
      person:{canonical_id:'speaker'+id}
    })),agent);
    return message;
  };
  const m = await batch([['100001','约好周一看展'],['100002','约好周二看展'],['100001','【图片】']]);
  assert.equal(m.source.dialogueSpans.length,2);
  assert.doesNotMatch(registered.speakers.map(s=>s.dialogueText).join(''),/噪声|图片/);
  const summary = dialogueSummary([m],audience,{});
  assert.match(summary,/周一看展/);
  assert.match(summary,/周二看展/);
  assert.doesNotMatch(summary,/100001|100002|噪声|图片/);
  const previous = {role:'user',source:{kind:'compact-checkpoint'},content:[{}, {type:'text',text:summary}]};
  const changed = await batch([['100001','看展改到周三']]);
  const next = dialogueSummary([previous,changed],audience,{keepTurns:1});
  assert.match(next,/周二看展/);
  assert.match(next,/看展改到周三/);
  assert.doesNotMatch(next,/周一看展|噪声/);
  changed.source.dialogueSpans[0].end += 200;
  assert.doesNotMatch(dialogueSummary([changed],audience,{}),/周三|噪声/);
});

test('宿主配置的摘要 Token 上限与原字符上限都生效，包含标签和换行',()=>{
  let bound;
  const config = {hippocampus:{tokens:{summary:128}}};
  const api = createFishPresets({ctx:{},getConfig:()=>config,log(){},gateway:{bound:new Map(),
    chatForSession:()=>({channel_id:channelId,status:'active'})}});
  const registry = {serviceFor:()=>({bindFishSession:(_,get)=>{bound=get;}})};
  api.bind(registry,{session:{},id:'lab'},channelId);
  for (const max of [128,173,450,1200,4096]) {
    config.hippocampus.tokens.summary=max;
    const a = bound();
    assert.equal(a.settings.summaryTokens,max);
    for (const char of ['🐟','文','X']) {
      const text = dialogueSummary([fish('甲：记住带水'),fish('乙：最新消息'+char.repeat(1000))],a,
        {...a.settings,keepTurns:1,budget:500});
      assert.ok(estimateTokens(text)<=max);
      assert.ok(text.length<=500);
      assert.ok(text.isWellFormed());
      assert.match(text,/最新消息/);
    }
  }
});
