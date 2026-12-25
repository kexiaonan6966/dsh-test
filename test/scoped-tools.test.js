import assert from 'node:assert/strict';
import test from 'node:test';
import { fixture, now, clock, scope } from '../scripts/scenarios.js';
import { recall, recallSync, vectorRanks, normalizeToBlob } from '../lib/retrieval.js';
import { writeVecMeta } from '../lib/db.js';
import { previewModes } from '../lib/hippocampus/preview.js';

function setup(t) {
  const f = fixture();
  t.after(()=>f.db.close());
  const { add, db } = f;
  const friend = { ...scope, ownerId:'user:friend', channelId:'private:friend' };
  const second = { ...scope, channelId:'bili:demo' };
  const group = { ...scope, channelId:'group:demo', inGroup:true, channel:'qq-group' };
  const a = add('萤火虫 主人的私信', {private:true});
  const b = add('萤火虫 群友自己的话',friend);
  const g = add('萤火虫 群约定',group);
  add('萤火虫 主人的日记',{ownerId:'self',channel:'self',channelId:'',kind:'diary',private:true});
  add('萤火虫 主人聊天里的鱼',{ownerId:'self'});
  add('萤火虫 另一平台',{...second,channel:'bili-private'});
  add('萤火虫 另一平台小结',{...second,channel:'bili-private',kind:'episode'});
  add('萤火虫 群中私密',{...group,private:true});
  add('萤火虫 其他人提到了群友',{about:friend.ownerId});
  const args = { db, clock, characterId:'feiyu', config:{topK:20}, query:'萤火虫', ownerId:friend.ownerId, scope:friend, embeddingCfg:{model:'offline'} };
  return {...f, friend, group, a,b,g,args};
}
test('显式 recall 拒绝跨用户的 self、日记、提及和未知范围，缺通道时不回退', async t => {
  const {args,b,g,group} = setup(t);
  assert.deepEqual((await recall(args)).map(x=>x.id),[b]);
  assert.deepEqual(recallSync({...args,scope:null}),[]);
  assert.deepEqual(recallSync({...args,scope:{...args.scope,inGroup:true}}),[]);
  assert.deepEqual(recallSync({...args,scope}),[]);
  assert.deepEqual(recallSync({...args,scope:{...group,inGroup:false},ownerId:group.ownerId}).map(x=>x.id),[g]);
});

test('旧排序和两种增强排序都在排名前限定人员和通道，小结同样受限', t => {
  const {db,hip,b,friend} = setup(t);
  const opts = {text:'萤火虫', config:{topK:20}};
  for (const rows of Object.values(previewModes(db,hip,clock,friend,opts))) assert.deepEqual(rows.map(r=>r.id),[b]);
  for (const rows of Object.values(previewModes(db,hip,clock,scope,opts))) {
    assert.ok(rows.some(r=>r.text.includes('主人的私信')));
    assert.ok(rows.every(r=>!/(另一平台|群约定|群友自己的话)/u.test(r.text)));
  }
});

test('向量排名排除其他聊天的高相似向量，撤回和失效后重新验证', async t => {
  const {db,args,b} = setup(t);
  writeVecMeta(db,{model_id:'offline',dim:2},now);
  const insert = db.prepare("INSERT INTO vec(memory_id,model_id,dim,generation_id,blob) VALUES(?,'offline',2,1,?)");
  for (const {id} of db.prepare('SELECT id FROM memory').all()) insert.run(id, normalizeToBlob(id===b?[0,1]:[1,0]));
  const embedder = {embed:async()=>({vectors:[[1,0]]})};
  const vec = await vectorRanks({...args,embedder,now});
  assert.deepEqual([...vec.vectorizedIds],[b]);
  assert.equal(vec.ranks.get(b),1);
  db.prepare("UPDATE memory SET status='archived' WHERE id=?").run(b);
  assert.deepEqual(recallSync({...args,vec}),[]);
  assert.equal(await vectorRanks({...args,embedder,scope:null,now}),null);
});
