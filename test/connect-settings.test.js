import assert from 'node:assert/strict';
import { Readable } from 'node:stream';
import test from 'node:test';
import { deepMerge } from '../lib/index-context.js';
import { registerRoutes } from '../lib/routes.js';

test('两跳开关默认关闭，拒绝越权或非布尔提交，旧页面保存不覆盖开关与其他配置', async () => {
  let handler, cfg = { hippocampus:{mode:'enhanced',restart:false,tokens:{connect:80}} };
  registerRoutes({}, {
    gate:{ready:fn=>{ handler=fn; }},
    getConfig:()=>cfg, saveConfig:patch=>{ cfg=deepMerge(cfg,patch); }
  });
  async function request(body, origin='same-origin') {
    const req=Readable.from(body ? [Buffer.from(JSON.stringify(body))] : []);
    req.url='/api/plugins/fish-soul-plus/context-layers';
    req.method=body ? 'POST' : 'GET';
    req.headers={'sec-fetch-site':origin};
    let status, data;
    await handler(req,{writeHead:n=>{status=n;},end:value=>{data=JSON.parse(value);}});
    return {status,...data};
  }
  const base=await request();
  assert.equal(base.connectTwoHop,false);
  const draft={...base.settings,budget:1000,restart:true,connectTwoHop:true};
  for (const connectTwoHop of [null,1,'true',{},[]]) {
    assert.equal((await request({...draft,connectTwoHop})).status,400);
  }
  assert.equal((await request(draft,'cross-site')).status,403);
  assert.deepEqual(await request(),base);
  assert.equal((await request(draft)).connectTwoHop,true);
  const saved=await request(base.settings);
  assert.deepEqual(saved.settings,base.settings);
  assert.equal(saved.connectTwoHop,true);
  assert.equal(saved.restart,true);
  assert.equal(saved.tokens.connect,80);
  assert.equal(cfg.hippocampus.mode,'enhanced');
  assert.equal((await request({...base.settings,connectTwoHop:false})).connectTwoHop,false);
});
