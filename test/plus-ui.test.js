import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';

// 只给隔离加载器暴露组件，模拟 React 状态和宿主控件。请求只在内存中记录。
function panel() {
  const state = {
    canImport: true,
    copies: ['legacy/soul-20260101-000001.db', 'import/soul-20260101-000002.db']
      .map(file => ({ file, at: 1, size: 1000 })),
    points: [{ id: 'point', version: 'test', memories: 3, reason: 'upgrade', at: 1 }]
  };
  const calls = [], confirmations = [], hooks = [], notices = [];
  let cursor, nodes, render, accepted = false;
  const react = {
    Fragment: Symbol(),
    useState(initial) {
      const i = cursor++;
      if (!(i in hooks)) hooks[i] = initial;
      return [hooks[i], value => { hooks[i] = typeof value === 'function' ? value(hooks[i]) : value; }];
    }
  };
  const window = { __ModuleLoader__: { load({ id, factory }) {
    assert.equal(id, 'dsh-fish-soul-plus');
    render = factory(() => react).PlusProtection;
  } } };
  const source = readFileSync(new URL('../lib/client.soul.js', import.meta.url), 'utf8')
    .replace('return { InspectorPane, ActivityPane };', 'return { PlusProtection };');
  runInNewContext(source, { window });
  const h = (type, props, ...children) => ({ type, props: props ?? {}, children: children.flat(Infinity) });
  const ui = {
    h, Button: (p, ...children) => h('button', p, ...children), Tag: s => s,
    Select: (p, ...children) => h('select', p, ...children),
    Row: (p, ...children) => h('row', p, p.title, p.meta, p.hint, ...children),
    Group: (p, ...children) => h('group', p, p.title, p.aside, ...children)
  };
  const props = {
    ui, state, setBusy(flag) { props.busy = flag; }, async refresh() {},
    notify(msg) { notices.push(msg); },
    async confirm(arg) { confirmations.push(arg); return accepted; },
    async api(method, path, body) {
      assert.equal(method, 'POST');
      calls.push([path, structuredClone(body)]);
      if (path === '/plus/preview') return { ok: true, digest: 'checked', memories: 9, people: 3, weekly: 2 };
      if (path === '/plus/restore') state.pending = body.id;
      if (path === '/plus/cancel') state.pending = null;
      if (path === '/plus/import') state.canImport = false;
      return { ok: true };
    }
  };
  function draw() {
    cursor = 0;
    nodes = [];
    function visit(node) {
      if (node == null) return;
      nodes.push(node);
      node.children?.forEach(visit);
    }
    visit(render(props));
  }
  draw();
  const button = name => nodes.find(n => n.type === 'button' && n.children.includes(name))?.props;
  return {
    props, calls, confirmations, notices, draw, button,
    approve() { accepted = true; },
    select(file) { nodes.find(n => n.type === 'select').props.onChange({ target: { value: file } }); draw(); },
    async click(name) {
      const control = button(name);
      assert.ok(control && !control.disabled, name);
      await control.onClick();
      draw();
    },
    text() { return nodes.filter(x => typeof x === 'string').join(''); }
  };
}

test('Plus 导入页切换副本即清除旧预检，确认后仅提交文件名和摘要', async () => {
  const p = panel();
  assert.equal(p.button('导入记忆副本'), undefined);
  await p.click('预检副本');
  assert.match(p.text(), /9 条记忆.*3 人.*2 条周记来源关联/);
  await p.click('导入记忆副本');
  assert.equal(p.calls.length, 1);
  const file = p.props.state.copies[1].file;
  p.select(file);
  assert.equal(p.button('导入记忆副本'), undefined);
  await p.click('预检副本');
  p.approve();
  await p.click('导入记忆副本');
  assert.deepEqual(p.calls.slice(-2), [['/plus/preview', { file }], ['/plus/import', { file, digest: 'checked' }]]);
  assert.equal(p.button('预检副本'), undefined);
  assert.equal(p.props.busy, false);
});

test('Plus 恢复页在有每日恢复任务时锁定，确认后可取消并重新备份', async () => {
  const p = panel();
  p.props.dailyPending = { file: 'existing.db' };
  p.draw();
  assert.equal(p.button('一键恢复').disabled, true);
  assert.equal(p.button('预检副本'), undefined);
  p.props.dailyPending = null;
  p.draw();
  await p.click('一键恢复');
  assert.equal(p.calls.length, 0);
  assert.equal(p.confirmations[0].danger, true);
  assert.match(p.confirmations[0].description, /重启 DSH/);
  p.approve();
  await p.click('一键恢复');
  assert.match(p.text(), /重启 DSH 后恢复/);
  assert.equal(p.button('创建还原点').disabled, true);
  await p.click('取消恢复');
  await p.click('创建还原点');
  assert.deepEqual(p.calls, [['/plus/restore', { id: 'point' }], ['/plus/cancel', {}], ['/plus/backup', {}]]);
});
