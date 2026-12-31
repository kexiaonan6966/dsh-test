import { join } from 'node:path';
import { getKv, dshHome } from './db.js';
import { isPlus } from './edition.js';
import { pendingRestore } from './backup.js';
import { listCopies, inspectCopy, importCopy } from './plus-import.js';
import { checkpoint, recoveryState, stageRecovery, cancelRecovery } from './plus-recovery.js';
import { pluginVersion } from './update-check.js';

function blockedReason(db, getConfig, state, importer) {
  const config = getConfig();
  if (importer?.job?.status === 'running') return '请先等聊天记录导入完成';
  if (state.pending || pendingRestore()) return '已有待恢复任务，请先完成或取消';
  if (getKv(db, 'plus.import', null)) return '已迁入过老鱼记忆，不能重复导入';
  if (db.prepare('SELECT 1 FROM memory LIMIT 1').get()) return 'Plus 已有记忆，不能覆盖或合并';
  if (['qq', 'bili', 'douyin'].some(k => config[k]?.enabled))
    return '请先关闭 Plus 的 QQ、B站和抖音接入，再导入记忆';
  return null;
}

// 主路由已做宿主鉴权和同源检查。仅接受列表中的副本名或还原点编号，不提供任意路径接口。
export function plusAction({ db, getConfig, historyImporter }, path, method, body) {
  if (!isPlus) throw new Error('Lab 不支持日常数据操作');
  if (method === 'GET' && path === '/plus/state') {
    const state = recoveryState();
    const blocked = blockedReason(db, getConfig, state, historyImporter);
    return { ...state, blocked, canImport: !blocked, importDir: join(dshHome(),'import'),
      copies: listCopies(), report: getKv(db,'plus.import',null) };
  }
  if (method !== 'POST' || !body || typeof body !== 'object' || Array.isArray(body))
    throw new Error('请求无效');
  switch (path) {
    case '/plus/backup': return { id: checkpoint('manual', pluginVersion()) };
    case '/plus/restore': stageRecovery(body.id); return { pending: body.id };
    case '/plus/cancel': cancelRecovery(); return { pending: null };
    case '/plus/preview':
    case '/plus/import': {
      const blocked = blockedReason(db, getConfig, recoveryState(), historyImporter);
      if (blocked) throw new Error(blocked);
      if (path === '/plus/preview') return inspectCopy(db, body.file);
      return importCopy(db, body.file, body.digest, () => checkpoint('import', pluginVersion()));
    }
    default: throw new Error('不支持的 Plus 操作');
  }
}
