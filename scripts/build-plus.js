import { copyFileSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../', import.meta.url));
const pkg = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'));

// 只向新目录发包，永不在 Lab 或已安装副本上切换模式。
export function buildPlus(target) {
  if (pkg.fishEdition !== 'lab' || pkg.name !== 'dsh-fish-soul-plus') throw new Error('需要飞鱼 Lab 源码');
  const out = resolve(target);
  mkdirSync(dirname(out), { recursive: true });
  mkdirSync(out);
  const copy = (file, dest = file) => copyFileSync(join(root, file), join(out, dest));
  function files(dir) {
    mkdirSync(join(out, dir));
    for (const entry of readdirSync(join(root, dir), { withFileTypes: true })) {
      if (entry.name.startsWith('.') || entry.name === 'node_modules' || entry.isSymbolicLink())
        throw new Error('拒绝打包未知目录或链接 ' + entry.name);
      const file = join(dir, entry.name);
      if (entry.isDirectory()) files(file);
      else if (entry.isFile() && /^(?:[a-z0-9._-]+\.(?:m?js|css)|LICENSE|README\.md)$/i.test(entry.name)) copy(file);
      else throw new Error('拒绝打包未知文件 ' + file);
    }
  }
  files('lib');
  const client = join(out, 'lib', 'client.js');
  writeFileSync(client, readFileSync(client, 'utf8').replaceAll('飞鱼 Lab · 独立实验', '飞鱼 Plus · 日常模式'));
  copy('cordis.patch.yml');
  copy('PLUS.md', 'README.md');
  copy('scripts/plus-maintenance.js', 'plus-maintenance.js');
  const commands = { '一键恢复.cmd':'restore', '安装或升级.cmd':'install', '回滚到此版本.cmd':'rollback' };
  const launchers = Object.keys(commands);
  for (const launcher of launchers) writeFileSync(join(out, launcher), [
    '@echo off', 'setlocal DisableDelayedExpansion', 'chcp 65001 >nul',
    'node "%~dp0plus-maintenance.js" ' + commands[launcher], 'pause', ''
  ].join('\r\n'));
  const manifest = { ...pkg, fishEdition: 'plus', description: '飞鱼 Plus · 日常模式',
    files: ['lib','cordis.patch.yml','plus-maintenance.js', ...launchers],
    scripts: { maintenance: 'node plus-maintenance.js' } };
  writeFileSync(join(out, 'package.json'), JSON.stringify(manifest, null, 2) + '\n');
  return out;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  console.log(buildPlus(process.argv[2] || join(root, 'dist', pkg.version, pkg.name)));
}
