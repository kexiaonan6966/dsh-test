import { composeQuery } from '../soul-memory.js';
import { groupOwnerOf } from '../gateway-util.js';
import { memoryLabel } from '../memory-label.js';
import { recallSync } from '../retrieval.js';
import { initCatalog, normalizeScope, userContext } from './catalog.js';
import { initContinuity, shortContext, recentImportant, readHandoff, captureHandoff } from './continuity.js';
import { initConnect, connections, suggestConnections } from './connect.js';
export { linkMemories, unlinkMemories } from './connect.js';
export { userContext } from './catalog.js';

export const MODES = ['original', 'hybrid', 'enhanced'];
export function parseMode(mode = 'hybrid') {
  if (!MODES.includes(mode)) throw new Error('模式需为 original、hybrid 或 enhanced');
  return mode;
}
const recentQuestion = /最近|这几天|这两天|近况|上回|上次|前几天|前两天|有什么新鲜事/;
const labels = {
  handoff: '会话交接，仅作上次话题的背景',
  recent: '近期重要，未必与当前话题有关',
  connect: '关联回忆，不推断因果或固定偏好',
  suggestion: '可能相关，关联未经确认，不作为事实'
};
function summaryScope(scope) {
  return scope.inGroup ? { ...scope, ownerId: groupOwnerOf(scope.channelId) } : scope;
}
function asItem(row, layer, line) {
  return { layer, id: row.id, text: row.content, line, viaId: row.viaId ?? null };
}

/**
 * 只读计划与持久化分开。调用者只对真正展示的直接命中执行原版强化。
 * 原始模式走插件原有 buildEpisodeLines / buildMemoryLines，完全绕过这里。
 */
export function createHippocampus(db, { clock = Date, label = memoryLabel } = {}) {
  initCatalog(db);
  initContinuity(db);
  initConnect(db);

  function capture(scope) {
    const known = normalizeScope(scope);
    return known && captureHandoff(db, summaryScope(known), { now: clock.now() });
  }

  function searchQuery(text, lines) {
    return composeQuery(text, shortContext(lines));
  }

  function plan(input, { mode = 'hybrid', text = '', context = [], query = null, vec = null,
    config = {}, excludeIds = new Set(), resume = true, delta, tokens } = {}) {
    if (parseMode(mode) === 'original') throw new Error('原始模式使用原插件的召回入口');
    const result = { mode, items: [], directIds: [], spent: 0, truncated: false };
    const scope = normalizeScope(input);
    if (!scope || !text.trim()) return result;
    const now = clock.now();
    const enhanced = mode === 'enhanced';
    const budget = Math.max(0, Math.floor(Number(config.tokenBudget ?? 1200)) || 0);
    const topK = Math.min(20, Math.max(1, Math.floor(Number(config.topK ?? 5)) || 1));
    const seen = new Set(excludeIds);
    const content = new Set();
    function add(row, layer) {
      if (!row || seen.has(row.id) || row.created_at > now || content.has(row.content)) return false;
      if (tokens?.[layer === 'suggestion' ? 'connect' : layer] === 0) return false;
      // 先取原 TopK，再把仍可见的命中替换成短引用。不会为凑足 K 条不断翻出更弱的记忆。
      const incremental = delta && (layer === 'direct' || layer === 'recent');
      const reused = incremental && (delta.reuse?.(row.id) ?? delta.excludeIds.has(row.id)) ? delta.reference([row.id]) : '';
      const body = reused || (labels[layer] ? '[' + labels[layer] + '] ' : '') + label(row, now).replace(/[\r\n]+/g, ' ');
      const line = reused || (incremental ? delta.tag(row.id,body,row) : '') + body;
      const needed = line.length + Number(result.items.length > 0);
      if (result.spent + needed > budget) { result.truncated = true; return false; }
      result.spent += needed;
      const item = asItem(row, layer, line);
      if (reused) item.reused = true;
      if (scope.inGroup && layer === 'handoff') item.groupSummary = true;
      result.items.push(item);
      seen.add(row.id);
      content.add(row.content);
      if (layer === 'direct') result.directIds.push(row.id);
      return true;
    }

    // 补充层只能使用余量，优先保留当前问题的直接命中。
    const hits = recallSync({
      db, clock: { now: () => now }, config: { ...config, topK }, characterId: 'feiyu',
      ownerId: scope.ownerId, query: query ?? searchQuery(text, context), vec,
      excludePrivate: scope.inGroup, excludeIds: seen,
      scope, omitEpisodes: true
    });
    for (const row of hits) add(row, 'direct');
    if (resume) add(readHandoff(db, summaryScope(scope), { now }), 'handoff');
    // 不让用户没有提及的近期琐事每轮挤占上下文。
    if (recentQuestion.test(text)) {
      for (const row of recentImportant(db, scope, { now, limit: enhanced ? 2 : 1, excludeIds: seen })) {
        add(row, 'recent');
      }
    }
    // 只走一步。候选不写回，不强化，也不成为下轮联想的证据。
    const seeds = result.directIds.slice(0, 3);
    if (seeds.length > 0) {
      const links = connections(db, scope, seeds, { limit: enhanced ? 2 : 1, excludeIds: seen });
      for (const linked of links) add(linked, 'connect');
      if (enhanced && !links.length) {
        const [candidate] = suggestConnections(db, scope, seeds.slice(0, 1), { limit: 1, excludeIds: seen });
        add(candidate, 'suggestion');
      }
    }
    return result;
  }
  return { plan, capture, searchQuery, user: input => userContext(db, input) };
}
