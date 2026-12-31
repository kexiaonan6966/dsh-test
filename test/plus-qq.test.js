import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { setImmediate as turn } from 'node:timers/promises';
import { plusQq } from '../lib/plus-qq.js';
import { SnowLumaChannel } from '../lib/channels/snowluma.js';

const fakeId = '987654321' + process.pid;
const old = { name: 'dsh-fish-soul', fibers: [{}] };

function connect(t, registry = []) {
  const events = [], sent = [], sockets = [];
  let notify, callbacks = 0;
  const ctx = {
    registry, on(name, fn) {
      assert.equal(name, 'internal/plugin');
      notify = fn;
      return () => {};
    }
  };
  class MockSocket {
    constructor() { sockets.push(this); }
    send(data) { sent.push(JSON.parse(data)); }
    close() { this.closed = true; }
    frame(msg) { this.onmessage({ data: JSON.stringify(msg) }); }
    response(data) { this.frame({ echo: sent.at(-1).echo, status: 'ok', data }); }
  }
  const channel = new SnowLumaChannel({
    ownership: plusQq(ctx), getConfig: () => ({ enabled: true, accessToken: 'fake' }),
    WebSocketImpl: MockSocket, findToken: () => assert.fail('不应自动探测真实令牌'),
    onConnected: () => callbacks++, onEvent: e => events.push(e)
  });
  t.after(() => channel.stop());
  function open() {
    channel.start();
    const ws = sockets.at(-1);
    ws.onopen();
    assert.equal(sent.at(-1).action, 'get_login_info');
    return ws;
  }
  async function login(ws, id = fakeId) {
    ws.response({ user_id: id });
    for (let i = 0; i < 50 && !ws.closed && !channel.connected; i++) await turn();
    if (channel.connected) {
      assert.equal(sent.at(-1).action, 'get_friend_list');
      ws.response([]);
      await turn();
    }
  }
  return { channel, events, sockets, sent, open, login, notify, callbacks: () => callbacks };
}

test('Plus QQ 无法判断宿主状态或老鱼在用时，拒绝启动和重连', t => {
  for (const registry of [null, [old], [{ fibers: [{ entry: { options: { name: old.name } } }] }]]) {
    const { channel, sockets } = connect(t, registry);
    assert.throws(() => channel.checkOwnership());
    channel.start();
    channel.restart();
    assert.equal(sockets.length, 0);
    assert.equal(channel.connected, false);
    assert.match(channel.status().lastError, /老鱼|DSH/);
  }
});

test('Plus QQ 登录核实前禁止事件和发送，老鱼热启后停止并拒绝滞后事件', async t => {
  const f = connect(t, [{ ...old, fibers: [] }]);
  const ws = f.open();
  const message = { post_type: 'message', self_id: fakeId };
  ws.frame(message);
  await assert.rejects(f.channel.call('send_private_msg'));
  assert.equal(f.events.length + f.callbacks(), 0);
  assert.deepEqual(f.sent.map(x => x.action), ['get_login_info']);
  await f.login(ws);
  ws.frame(message);
  assert.equal(f.callbacks(), 1);
  assert.equal(f.events.length, 1);
  f.notify({ runtime: old, uid: 42 });
  assert.equal(ws.closed, true);
  assert.equal(f.channel.connected, false);
  assert.match(f.channel.lastError, /老鱼/);
  ws.frame(message);
  assert.equal(f.events.length, 1);
  await assert.rejects(f.channel.call('send_private_msg'));
});

test('Plus QQ 跨进程互斥按已登录的账号判定，正常停止或换号后释放', async t => {
  const a = connect(t), b = connect(t);
  const ws = a.open();
  await a.login(ws);
  assert.equal(a.channel.connected, true);
  // 子进程只占用虚构账号的系统锁，完全不连接 QQ。
  const url = new URL('../lib/plus-qq.js', import.meta.url).href;
  const probe = () => {
    const child = spawnSync(process.execPath, ['--input-type=module', '-e',
      "import { plusQq } from " + JSON.stringify(url) + "; " +
      "try { const release = await plusQq({}).acquire(" + JSON.stringify(fakeId) +
      ", () => {}); release(); } catch { process.exitCode=22; }"
    ], { encoding: 'utf8', windowsHide: true, timeout: 10000 });
    assert.ifError(child.error);
    return child.status;
  };
  assert.equal(probe(), 22);
  await b.login(b.open());
  assert.equal(b.callbacks(), 0);
  assert.match(b.channel.lastError, /独占|占用/);
  ws.frame({ self_id: 1, post_type: 'message' });
  assert.equal(a.events.length, 0);
  assert.equal(ws.closed, true);
  assert.equal(probe(), 0);
  await b.login(b.open());
  assert.equal(b.callbacks(), 1);
  b.channel.stop();
  assert.equal(probe(), 0);
});

test('Plus QQ 身份未知或运行时发现冲突时，不可补拉或发消息', async t => {
  const registry = [];
  const f = connect(t, registry);
  await f.login(f.open(), '');
  assert.equal(f.channel.connected, false);
  assert.equal(f.callbacks(), 0);
  await f.login(f.open());
  assert.equal(f.channel.connected, true);
  registry.push(old);
  await assert.rejects(f.channel.call('send_private_msg'));
  assert.equal(f.channel.connected, false);
  assert.equal(f.sent.some(r => r.action === 'send_private_msg'), false);
});
