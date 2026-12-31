// 放在已构建 Plus 包根目录使用。离线工具不加载 DSH、QQ 或平台驱动。
import { createInterface } from 'node:readline/promises';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { stdin, stdout } from 'node:process';
import { isPlus, prepareHome } from './lib/edition.js';
import { beforeOpen, cancelRecovery, checkpoint, lockRuntime, prepareUpgrade, recoveryState, stageRecovery } from './lib/plus-recovery.js';
import { pluginVersion } from './lib/update-check.js';

const [action = 'list', choice] = process.argv.slice(2);
const reasons = { upgrade: '升级前', import: '导入前', restore: '恢复前', manual: '手动' };
function describe(item) {
  return [new Date(item.at).toLocaleString('zh-CN'), reasons[item.reason], item.version, item.memories + ' 条记忆'].join('  ');
}

async function confirm(prompt) {
  const rl = createInterface({input: stdin, output: stdout});
  try { return /^y$/i.test((await rl.question(prompt + ' 输入 Y 确认，其他键取消 > ')).trim()); }
  finally { rl.close(); }
}

// 只注册本工具所在版本。路径经 cwd 传入，包名、profile 和参数不从还原点或配置中取得。
function registerVersion() {
  const options = { cwd: fileURLToPath(new URL('.', import.meta.url)), stdio: 'inherit', windowsHide: true };
  const result = process.platform === 'win32'
    ? spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', [
      "$ErrorActionPreference = 'Stop'",
      "$cli = $env:FISH_PLUS_DSH_CLI",
      "if (!$cli) { $cli = (Get-Command dsh.cmd -ErrorAction SilentlyContinue).Source }",
      "if (!$cli -and (Test-Path -LiteralPath 'D:\\deepseek\\resources\\runtime\\cli\\bin\\dsh.cmd')) { $cli = 'D:\\deepseek\\resources\\runtime\\cli\\bin\\dsh.cmd' }",
      "if (!$cli) { throw 'Set FISH_PLUS_DSH_CLI to the absolute path of dsh.cmd' }",
      "& $cli plugin --profile desktop add './'",
      "exit $LASTEXITCODE"
    ].join('\n')], options)
    : spawnSync(process.env.FISH_PLUS_DSH_CLI || 'dsh', ['plugin','--profile','desktop','add','./'], options);
  if (result.status !== 0) throw new Error('DSH 未能注册本目录。请核对命令行路径及插件状态，保留已有安装目录和还原点。');
}

async function main() {
  if (!isPlus) throw new Error('请使用 Plus 日常包内的维护工具');
  const home = prepareHome();
  const release = lockRuntime();
  try {
    console.log('Plus 数据目录', home);
    const version = pluginVersion();
    if (action === 'install') {
      if (!await confirm('已完全退出 DSH，安装或升级 desktop 的飞鱼 Plus 至 ' + version + '？')) return;
      const id = prepareUpgrade(version);
      if (id) console.log('升级前还原点已校验', id);
      registerVersion();
      console.log('已注册此目录。请保留此版本文件夹，启动 DSH 检查 Plus。');
      return;
    }
    if (action === 'cancel') { cancelRecovery(); console.log('已取消待恢复任务'); return; }
    if (action === 'backup') { console.log('已创建还原点', checkpoint('manual', version)); return; }
    const { points, pending } = recoveryState();
    if (action === 'list') {
      for (const point of points) console.log(describe(point), point.id, pending === point.id ? '等待恢复' : '');
      if (!points.length) console.log('尚无还原点');
      return;
    }
    if (!['restore','rollback'].includes(action)) throw new Error('用法：node plus-maintenance.js install | list | backup | cancel | restore [编号] | rollback');
    const rollback = action === 'rollback';
    const id = choice ?? pending ?? (rollback ? points.find(p => p.reason === 'upgrade' && p.version === version) : points[0])?.id;
    const point = points.find(p => p.id === id);
    if (!point || (rollback && (point.version !== version || point.reason !== 'upgrade')))
      throw new Error(rollback ? '本目录版本没有对应的升级前还原点，请在原 Plus 版本目录执行回滚' : '找不到可用的还原点');
    if (pending && id !== pending) throw new Error('已有其他待恢复任务，请先取消');
    console.log('将恢复', describe(point));
    console.log('会先保留当前数据，再恢复 Plus 的记忆库、聊天存档、设置、人格卡和提示词。恢复后平台暂停。');
    if (point.version !== version) console.log('此操作仅恢复数据。若要回退程序，启动 DSH 前请重新添加对应的旧版 Plus 安装目录。');
    if (rollback) console.log('将同时把 DSH desktop 的 Plus 程序切换至本目录', version);
    if (!await confirm('确认已退出 DSH 并开始恢复？')) { console.log('已取消本次操作'); return; }
    if (!pending) stageRecovery(id);
    if (rollback) {
      try { registerVersion(); }
      catch (error) { if (!pending) cancelRecovery(); throw error; }
    }
    const result = beforeOpen(version);
    console.log('已恢复。恢复前的数据保存在 checkpoints 下', result.safety);
  } finally { release(); }
}
main().catch(error => {
  console.error('维护未完成。', error.message);
  process.exitCode = 1;
});
