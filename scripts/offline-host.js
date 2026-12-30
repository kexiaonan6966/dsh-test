// DSH 0.3.0-rc.5 模块及模拟适配器。仅在测试自建目录内创建、落盘或恢复会话。
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { labHome } from '../lib/lab-home.js';

const top = fileURLToPath(new URL('../.test-labs/',import.meta.url));
const envKeys = ['APPDATA','HOME','USERPROFILE','DSH_HOME','FISH_SOUL_PLUS_HOME'];

export async function withLab(run) {
  mkdirSync(top,{recursive:true});
  const base = realpathSync.native(top);
  const dir = mkdtempSync(join(base,'fish-plus-lab-'));
  const previous = envKeys.map(k=>[k,process.env[k]]);
  try {
    for (const key of envKeys) process.env[key] = dir;
    return await run();
  } finally {
    for (const [key,value] of previous) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    assert.equal(realpathSync.native(dir),dir);
    assert.equal(dirname(dir),base);
    assert.match(basename(dir),/^fish-plus-lab-[a-z0-9]+$/i);
    rmSync(dir,{recursive:true,force:true,maxRetries:3});
  }
}

export async function withOfflineHost(run, {resume=false}={}) {
  // 子进程从父测试继承同一个临时目录，恢复时仍需重新校验。
  const dir = labHome();
  assert.equal(dirname(dir),realpathSync.native(top));
  assert.ok(envKeys.every(k=>process.env[k]===dir));
  globalThis.fetch = () => { throw new Error('测试禁止联网'); };
  const {hostImport} = await import('../lib/hippocampus/compaction-preset.js');
  const host = name => hostImport('@deepseek-ai/'+name);
  const {Context} = await host('cordis');
  const {LlmAdapter,createUserMessage} = await host('dsh-llm');
  const {SessionId} = await host('dsh-session');
  const ctx = new Context();
  let handle;
  try {
    async function mount(name, config) {
      const plugin = await host('dsh-'+name);
      await ctx.plugin(plugin.default ?? plugin,config).await();
    }
    await mount('session-store');
    await mount('llm');
    await mount('session-persistence-jsonl',{root:join(dir,'sessions'),compression:'none'});
    for (const name of ['session-data-persisted','session-projection','agent']) await mount(name);
    await mount('system-prompt',{includeHarnessIdentity:false});
    await mount('tools');
    await mount('tool-registry-native');
    await mount('agent-loop',{maxParallelToolCalls:10});
    await mount('token-meter');
    const requests = [], errors = [];
    class Offline extends LlmAdapter {
      async resolveModel(provider,model) {
        return {provider,id:model,name:model,context:{contextWindow:8192},defaultMaxTokens:512};
      }
      async *stream(req) {
        requests.push(req);
        const text = '好的。';
        yield {type:'block-start',index:0,blockType:'text'};
        yield {type:'text-delta',index:0,text};
        yield {type:'block-end',index:0,block:{type:'text',text}};
        yield {type:'finish',reason:{kind:'stop'}};
      }
    }
    ctx.llm.registerAdapter(['test'],new Offline());
    ctx.on('agent/error',err=>{ errors.push(err); });
    const sessionId = SessionId('fish-soul-plus-demo');
    const agentOptions = {provider:'test',model:'test'};
    handle = resume
      ? await ctx.agents.resume({resumeSessionId:sessionId,agentOptions})
      : await ctx.agents.create({sessionId,agentOptions});
    const {agent} = handle;
    async function send(text) {
      const before = requests.length;
      agent.followup(createUserMessage({source:{kind:'user'},content:[{type:'text',text}]}));
      await agent.whenIdle();
      assert.deepEqual(errors,[]);
      assert.equal(requests.length,before+1);
      return requests.at(-1);
    }
    const result = await run({ctx,agent,sessionId,send,requests,errors});
    await ctx.sessions.flush(agent.session);
    return result;
  } finally {
    try { await handle?.dispose(); }
    finally { await ctx.fiber.dispose(); }
  }
}
