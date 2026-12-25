/**
 * 单跳联想。只有显式确认才落库，边不复制原文也不影响原记忆的权重。
 * 两个端点都按本轮人、通道和可见性重新检查。任一端被更正后要重新确认。
 */
import { createHash } from 'node:crypto';
import { isGroupChannelId } from '../gateway-util.js';
import { splitKeywords, tokenizeForBm25 } from '../segment.js';

export function initConnect(db) {
	db.exec(`
		CREATE TABLE IF NOT EXISTS hip_connect (
			a INTEGER NOT NULL REFERENCES memory(id) ON DELETE CASCADE,
			b INTEGER NOT NULL REFERENCES memory(id) ON DELETE CASCADE,
			a_hash TEXT NOT NULL, b_hash TEXT NOT NULL,
			relation TEXT NOT NULL,
			weight REAL NOT NULL CHECK (weight > 0 AND weight <= 1),
			linked_at INTEGER NOT NULL,
			enabled INTEGER NOT NULL DEFAULT 1 CHECK (enabled IN (0,1)),
			PRIMARY KEY (a,b), CHECK (a < b)
		);
		CREATE INDEX IF NOT EXISTS hip_connect_b ON hip_connect(b);
	`);
}

const validId = id => Number.isSafeInteger(id) && id > 0;
const known = v => typeof v === 'string' && v === v.trim() && !/(?:^|:)(?:unknown)?$/i.test(v);

// inGroup 不能缺省。即使调用方错误地传入 false，也不向群聊放行私密记忆。
function reader(db, scope) {
	if (!known(scope?.ownerId) || !known(scope.channelId) || typeof scope.inGroup !== 'boolean') return null;
	const group = scope.inGroup || isGroupChannelId(scope.channelId) || scope.ownerId.startsWith('group:');
	const sql = `SELECT * FROM memory WHERE character_id='feiyu' AND owner_id=? AND channel_id=?
		AND status='active' AND valid_to IS NULL AND superseded_by IS NULL
		AND visibility IN (${group ? "'normal'" : "'normal','private'"})`;
	const args = [scope.ownerId, scope.channelId];
	const one = db.prepare(sql + ' AND id=?');
	return {
		get: id => validId(id) ? one.get(...args, id) : undefined,
		// 周记、小结都是派生记录，不拿它们和源事件的相似性作为关联证据。
		candidates: () => db.prepare(sql + ` AND kind IN ('fact','event','feeling')
			ORDER BY created_at DESC, id DESC LIMIT 500`).all(...args)
	};
}

function fingerprint(m) {
	// 仅修改重要度、刷新召回时间等操作不影响联想。
	return createHash('sha256').update(JSON.stringify([
		m.owner_id, m.channel_id, m.kind, m.created_at, m.about, m.visibility, m.content
	])).digest('hex');
}

function pair(db, scope, fromId, toId) {
	const view = reader(db, scope);
	const left = view?.get(fromId);
	const right = view?.get(toId);
	if (!left || !right || fromId === toId) throw new Error('需要当前范围内两条不同的有效记忆');
	return fromId < toId ? [left, right] : [right, left];
}

/** 边为双向、无因果含义。同一对记忆再次确认只更新原边。 */
export function linkMemories(db, scope, { fromId, toId, relation = 'related', weight = 1, now = Date.now() }) {
	if (typeof relation !== 'string' || !/^[\p{L}\p{N}_ -]{1,32}$/u.test(relation) || !relation.trim()) {
		throw new Error('关联标签仅支持 1 到 32 个文字、数字、空格、下划线或短横线');
	}
	if (!Number.isFinite(weight) || weight <= 0 || weight > 1) throw new Error('关联强度需大于 0 且不超过 1');
	if (!Number.isSafeInteger(now) || now < 0) throw new Error('关联时间无效');
	const [a, b] = pair(db, scope, fromId, toId);
	db.prepare(`INSERT INTO hip_connect(a,b,a_hash,b_hash,relation,weight,linked_at)
		VALUES (?,?,?,?,?,?,?) ON CONFLICT(a,b) DO UPDATE SET
		a_hash=excluded.a_hash, b_hash=excluded.b_hash, relation=excluded.relation,
		weight=excluded.weight, linked_at=excluded.linked_at, enabled=1`)
		.run(a.id, b.id, fingerprint(a), fingerprint(b), relation.trim(), weight, now);
	return true;
}

/** 记住用户断开的边，避免下一轮又自动联想回来。 */
export function unlinkMemories(db, scope, { fromId, toId }) {
	const [a, b] = pair(db, scope, fromId, toId);
	return db.prepare('UPDATE hip_connect SET enabled=0 WHERE a=? AND b=? AND enabled=1')
		.run(a.id, b.id).changes > 0;
}

// 一轮只沿显式给出的种子走一步。同一结果经多条边到达时，取最强边。
function collect(db, scope, seedIds, limit, excludeIds, suggest) {
	if (!Number.isSafeInteger(limit) || limit <= 0) return [];
	const view = reader(db, scope);
	if (!view) return [];
	const seeds = new Set(seedIds);
	const hits = new Map();
	const edgeQuery = db.prepare('SELECT * FROM hip_connect WHERE a=? OR b=?');
	let candidates;
	let common;
	for (const seedId of seeds) {
		const source = view.get(seedId);
		if (!source) continue;
		const edges = edgeQuery.all(seedId, seedId);
		const skip = id => seeds.has(id) || excludeIds.has(id);
		const keep = (m, relation, weight) => {
			if ((hits.get(m.id)?.weight ?? 0) < weight) hits.set(m.id, { ...m, viaId: seedId, relation, weight });
		};
		if (suggest) {
			if (!['fact','event','feeling'].includes(source.kind)) continue;
			const prior = new Set(edges.map(e => e.a === seedId ? e.b : e.a));
			const tags = topics(source);
			if (tags.size < 2) continue;
			if (!candidates) {
				candidates = view.candidates().map(m => [m, topics(m)]);
				// 对话里频繁出现的称呼和口头禅不应把所有事件连在一起。
				const counts = new Map();
				for (const [, terms] of candidates) for (const t of terms) counts.set(t, (counts.get(t) ?? 0) + 1);
				common = new Set([...counts].filter(([, n]) => n > Math.max(5, candidates.length * 0.10)).map(([t]) => t));
			}
			for (const [m, other] of candidates) {
				if (skip(m.id) || prior.has(m.id)) continue;
				const weight = overlap(tags, other, common);
				if (weight > 0) keep(m, 'shared_topic', weight);
			}
		} else {
			const sourceHash = fingerprint(source);
			for (const e of edges) {
				const forward = e.a === seedId;
				const nextId = forward ? e.b : e.a;
				if (!e.enabled || skip(nextId) || sourceHash !== (forward ? e.a_hash : e.b_hash)) continue;
				const m = view.get(nextId);
				if (m && fingerprint(m) === (forward ? e.b_hash : e.a_hash)) keep(m, e.relation, e.weight);
			}
		}
	}
	return [...hits.values()].sort((a,b) => b.weight - a.weight || a.id - b.id).slice(0, limit);
}

export function connections(db, scope, seedIds, { limit = 2, excludeIds = new Set() } = {}) {
	return collect(db, scope, seedIds, limit, excludeIds, false);
}

/** 只读的主题相近候选，永远不自动升级为事实或持久关联。 */
export function suggestConnections(db, scope, seedIds, { limit = 1, excludeIds = new Set() } = {}) {
	return collect(db, scope, seedIds, limit, excludeIds, true);
}

const COMMON = new Set('今天 昨天 明天 最近 上次 当时 刚才 以前 现在 晚上 早上 一起 我们 他们 你们 主人 用户 对方 表示 提到 觉得 说过 喜欢 因为 所以 可以 还是 这个 那个'.split(' '));

function topics(m) {
	const text = m.content.toLowerCase();
	return new Set(splitKeywords(m.keywords || tokenizeForBm25(text))
		.filter(t => t.length >= 2 && /\p{L}/u.test(t) && !COMMON.has(t) && text.includes(t)));
}

// 至少两个相同主题，Jaccard 相似度落在 [0.30, 0.75)。排除重复改写。
function overlap(a, b, common) {
	let n = 0, distinctive = 0;
	for (const term of a) if (b.has(term)) {
		n++;
		if (!common.has(term)) distinctive++;
	}
	if (distinctive < 2) return 0;
	const score = n / (a.size + b.size - n);
	return score >= 0.30 && score < 0.75 ? score : 0;
}
