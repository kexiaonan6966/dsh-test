import { lstatSync, mkdirSync, readFileSync, realpathSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, isAbsolute, join, resolve, sep } from 'node:path';
import { labHome } from './lab-home.js';

// 版别随包固定。宿主参数、配置、环境变量都不能把源码或 Lab 包切为 Plus。
const pkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
export const isPlus = pkg.name === 'dsh-fish-soul-plus' && pkg.fishEdition === 'plus';

export function hostHome() {
  if (!isPlus) return labHome();
  const home = process.env.DSH_HOME || join(homedir(), '.dsh');
  if (!isAbsolute(home) || process.env.FISH_SOUL_PLUS_HOME !== undefined ||
      resolve(home).split(sep).some(x => /^fish-plus-lab-|^fish-soul(?:-plus)?$/i.test(x))) {
    throw new Error('Plus 需要独立于 Lab 和原插件数据的 DSH_HOME');
  }
  return resolve(home);
}

export function checkPath(file, directory = false) {
  const stat = lstatSync(file, { throwIfNoEntry: false });
  if (!stat) return false;
  if (stat.isSymbolicLink() || (directory ? !stat.isDirectory() : !stat.isFile() || stat.nlink !== 1))
    throw new Error('数据路径存在链接或类型不符，已拒绝访问 ' + basename(file));
  return true;
}

export function privateDir(path) {
  if (!checkPath(path, true)) mkdirSync(path, { mode: 0o700 });
  return path;
}

// 旧模块仍在私有根内使用 fish-soul 和 fish-soul-config.json 这两个相对路径。
export function runtimeHome() {
  if (!isPlus) return labHome();
  const home = hostHome();
  const root = join(home, 'fish-soul-plus');
  checkPath(root, true);
  return root;
}

export function prepareHome() {
  const root = runtimeHome();
  if (!isPlus) return root;
  const host = hostHome();
  const actual = realpathSync.native(host);
  if (actual !== host && (process.platform !== 'win32' || actual.toLowerCase() !== host.toLowerCase()))
    throw new Error('DSH_HOME 不可通过外部链接进入');
  privateDir(root);
  const data = privateDir(join(root, 'fish-soul'));
  for (const name of ['import', 'checkpoints']) privateDir(join(root, name));
  for (const name of ['fish-soul-config.json', 'fish-soul-config.json.tmp', 'release.json', 'restore.json', 'switch.json', 'runtime.lock'])
    checkPath(join(root, name));
  for (const name of ['soul.db', 'chat-archive.db'])
    for (const suffix of ['', '-wal', '-shm', '-journal']) checkPath(join(data, name + suffix));
  for (const name of ['backups', 'archives', 'persona-backups', 'workspace', 'prompts', 'bili-playback', 'douyin-browser',
    'voice-in', 'voice-out', 'img-cache', 'files']) checkPath(join(data, name), true);
  for (const name of ['persona.json', 'persona.prev.json', 'persona.png', 'restore-pending.json', 'bili-auth.json', 'douyin-cookie.json'])
    checkPath(join(data, name));
  return root;
}
