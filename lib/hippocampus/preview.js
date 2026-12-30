import { buildEpisodeLines, buildMemoryLines } from '../routes.js';
import { composeQuery } from '../soul-memory.js';
import { groupOwnerOf } from '../gateway-util.js';
import { memoryLabel } from '../memory-label.js';
import { normalizeScope } from './catalog.js';
import { MODES } from './index.js';
import { wikiIntent } from './wiki.js';

// 与宿主的原始召回共用函数。预览不给任何命中升星，也不写入存储统计。
export function previewModes(db, hip, clock, input, { text, context = [], config = {}, resume = true, connectTwoHop = false, tokens }) {
  const scope = normalizeScope(input);
  if (!scope) throw new Error('请指定有效的用户和聊天通道');
  const { ownerId, inGroup, channelId } = scope;
  const seen = new Set();
  const original = [];
  const byId = db.prepare('SELECT content FROM memory WHERE id=?');
  const append = (id, layer) => original.push({ id, layer, text: byId.get(id).content, viaId: null });
  if (!wikiIntent(text)) buildEpisodeLines(db, inGroup ? groupOwnerOf(channelId) : ownerId, 2, clock.now(), seen, scope);
  for (const id of seen) append(id, 'episode');
  buildMemoryLines({
    db, clock, retrievalCfg: () => config, memoryLabel,
    reinforce: (_, ids) => { for (const id of ids) append(id, 'direct'); },
    storage: { noteBudget() {} }
  }, ownerId, composeQuery(text, context), null, config.tokenBudget ?? 1200, null, { excludePrivate: inGroup, skip: seen, scope });
  const modes = { original };
  for (const mode of MODES.slice(1)) {
    modes[mode] = hip.plan(scope, { mode, text, context, config, resume, connectTwoHop, tokens }).items.map(({ line, ...row }) => row);
  }
  return modes;
}
