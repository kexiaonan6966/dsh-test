import { existsSync, lstatSync, realpathSync } from 'node:fs';
import { basename, isAbsolute, join, resolve, sep } from 'node:path';

// 不从正式配置推导实验数据位置，缺少明确隔离条件就拒绝启动。
export function labHome(env = process.env) {
  const root = env.FISH_SOUL_PLUS_HOME;
  if (!root || !isAbsolute(root) || root !== env.DSH_HOME ||
      !/^fish-plus-lab-[a-z\d_-]+$/i.test(basename(root)) ||
      resolve(root).split(sep).some(s => s.toLowerCase() === '.dsh') ||
      !existsSync(root) || realpathSync.native(root).toLowerCase() !== resolve(root).toLowerCase()) {
    throw new Error('需要独立的 fish-plus-lab-* 实验目录，拒绝访问正式 DSH 环境');
  }
  for (const part of ['fish-soul', 'fish-soul-config.json', 'fish-soul/soul.db',
    'fish-soul/soul.db-wal', 'fish-soul/soul.db-shm', 'fish-soul/soul.db-journal',
    'fish-soul/chat-archive.db', 'fish-soul/chat-archive.db-wal',
    'fish-soul/chat-archive.db-shm', 'fish-soul/chat-archive.db-journal']) {
    const stat = lstatSync(join(root, part), { throwIfNoEntry: false });
    if (stat?.isSymbolicLink() || (stat?.isFile() && stat.nlink > 1))
      throw new Error('实验目录或数据库有外部链接，已拒绝启动');
  }
  return resolve(root);
}
