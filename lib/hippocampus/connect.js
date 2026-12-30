// 双向边只保存编号、指纹和依据类型。召回与预览均只读，不复制原话，不改变原记忆权重。
import { createHash } from 'node:crypto';
import { sessionChannelOf } from '../gateway-util.js';
import { parseExtChannelId } from '../ext-platform-bridge.js';
import { normalizeScope } from './catalog.js';
import { associations, evidencePhrase, targetRelation } from './connect-evidence.js';

const validId = id => Number.isSafeInteger(id) && id > 0;
const validTime = n => Number.isSafeInteger(n) && n >= 0;
const hash = fields => createHash('sha256').update(JSON.stringify(fields)).digest('hex');
const oldFields = ['owner_id','channel_id','kind','created_at','about','visibility','content'];
const fields = [...oldFields,'character_id','channel','evidence','source_session','source_message_id',
	'wiki_topic','verified_at','event_state','event_due_at','invalid_kind','status','valid_to','superseded_by'];
const fingerprint = row => hash(fields.map(k => row[k]));
const schemas = new WeakMap();

function upgradeEdges(db) {
	// Plus.7 的旧边只在两端仍和原指纹相符时迁移。已失效或已解除的边不得复活。
	db.exec("ALTER TABLE hip_connect ADD COLUMN origin TEXT NOT NULL DEFAULT 'manual'");
	const get = db.prepare('SELECT * FROM memory WHERE id=?');
	const save = db.prepare('UPDATE hip_connect SET a_hash=?,b_hash=?,enabled=? WHERE a=? AND b=?');
	for (const e of db.prepare('SELECT * FROM hip_connect WHERE enabled=1').all()) {
		const a = get.get(e.a), b = get.get(e.b);
		const matches = (m, expected) => m && m.status === 'active' && m.valid_to == null && m.superseded_by == null &&
			hash(oldFields.map(k => m[k])) === expected;
		const valid = matches(a,e.a_hash) && matches(b,e.b_hash);
		save.run(valid ? fingerprint(a) : e.a_hash, valid ? fingerprint(b) : e.b_hash, Number(!!valid), e.a, e.b);
	}
}

export function initConnect(db) {
	db.exec('SAVEPOINT connect_schema');
	try {
		db.exec(`CREATE TABLE IF NOT EXISTS hip_connect (
			a INTEGER NOT NULL REFERENCES memory(id) ON DELETE CASCADE,
			b INTEGER NOT NULL REFERENCES memory(id) ON DELETE CASCADE,
			a_hash TEXT NOT NULL, b_hash TEXT NOT NULL,
			relation TEXT NOT NULL, weight REAL NOT NULL CHECK (weight > 0 AND weight <= 1),
			linked_at INTEGER NOT NULL, enabled INTEGER NOT NULL DEFAULT 1 CHECK (enabled IN (0,1)),
			origin TEXT NOT NULL DEFAULT 'manual',
			PRIMARY KEY (a,b), CHECK (a < b)
		);
		CREATE INDEX IF NOT EXISTS hip_connect_b ON hip_connect(b);
		CREATE TABLE IF NOT EXISTS hip_connect_revision (id INTEGER PRIMARY KEY CHECK(id=1),rev INTEGER NOT NULL);
		INSERT OR IGNORE INTO hip_connect_revision VALUES(1,0);`);
		const columns = table => new Set(db.prepare('PRAGMA table_info('+table+')').all().map(c=>c.name));
		if (!columns('hip_connect').has('origin')) upgradeEdges(db);
		const memory = columns('memory'), person = columns('person').has('deleted_at');
		const watched = fields.filter(k => memory.has(k));
		// 版本变化即撤销，先改后改回、归档再恢复都需要重新确认。升星和召回计数不触发。
		const bump = 'UPDATE hip_connect_revision SET rev=rev+1 WHERE id=1;';
		db.exec(`CREATE TRIGGER IF NOT EXISTS hip_connect_retire AFTER UPDATE OF ${watched.join(',')} ON memory
			WHEN ${watched.map(k=>'OLD.'+k+' IS NOT NEW.'+k).join(' OR ')}
			BEGIN
				UPDATE hip_connect SET enabled=0 WHERE (a=OLD.id OR b=OLD.id) AND enabled=1;
				${bump}
			END;
			CREATE TRIGGER IF NOT EXISTS hip_connect_delete AFTER DELETE ON memory
			BEGIN DELETE FROM hip_connect WHERE a=OLD.id OR b=OLD.id; ${bump} END;`);
		for (const action of ['INSERT','DELETE','UPDATE']) {
			db.exec(`CREATE TRIGGER IF NOT EXISTS hip_edge_${action} AFTER ${action} ON hip_connect BEGIN ${bump} END`);
		}
		if (person) db.exec(`CREATE TRIGGER IF NOT EXISTS hip_connect_person AFTER UPDATE OF deleted_at ON person
			WHEN OLD.deleted_at IS NOT NEW.deleted_at BEGIN ${bump} END`);
		db.exec('RELEASE connect_schema');
		schemas.set(db, { memory, person });
	} catch (error) {
		db.exec('ROLLBACK TO connect_schema; RELEASE connect_schema');
		throw error;
	}
}

function reader(db, input, now) {
	const scope = normalizeScope(input);
	const schema = schemas.get(db);
	if (!scope || !schema || !validTime(now)) return null;
	const { ownerId, channelId, inGroup } = scope;
	if (channelId.startsWith('ext:') && !parseExtChannelId(channelId)) return null;
	if (schema.person && db.prepare('SELECT 1 FROM person WHERE canonical_id=? AND deleted_at IS NOT NULL')
		.get(ownerId.slice(5))) return null;
	const has = k => schema.memory.has(k);
	const sql = `SELECT * FROM memory WHERE character_id='feiyu' AND owner_id=? AND channel_id=?
		AND created_at<=? AND status='active' AND valid_to IS NULL AND superseded_by IS NULL
		AND visibility IN (${inGroup ? "'normal'" : "'normal','private'"})
		AND kind IN ('fact','event','feeling')
		${has('about') ? 'AND about IS NULL' : ''}
		${has('invalid_kind') ? 'AND invalid_kind IS NULL' : ''}
		${has('channel') ? "AND (channel=? OR (channel='dsh' AND ?))" : ''}
		${has('event_state') ? "AND event_state NOT IN ('cancelled','completed')" : ''}
		${has('event_due_at') ? 'AND (event_due_at IS NULL OR event_due_at>?)' : ''}`;
	const args = [ownerId, channelId, now];
	if (has('channel')) args.push(sessionChannelOf(channelId), Number(!inGroup && ownerId==='user:master'));
	if (has('event_due_at')) args.push(now);
	const one = db.prepare(sql + ' AND id=?');
	return {
		get: id => validId(id) ? one.get(...args, id) : undefined,
		candidates: () => db.prepare(sql + ' ORDER BY created_at DESC,id DESC LIMIT 500').all(...args)
	};
}

function pair(db, scope, fromId, toId, now) {
	const view = reader(db, scope, now);
	const left = view?.get(fromId), right = view?.get(toId);
	if (!left || !right || fromId === toId) throw new Error('需要当前范围内两条不同的有效记忆');
	return fromId < toId ? [left,right] : [right,left];
}

function writeEdge(db, [a,b], relation, weight, now, origin, enabled) {
	// 自动整理不能覆盖已有确认、旧版本失效标记或用户主动屏蔽。
	const conflict = origin === 'utterance' ? 'NOTHING' : !enabled ?
		'UPDATE SET enabled=0 WHERE enabled=1' :
		`UPDATE SET a_hash=excluded.a_hash,b_hash=excluded.b_hash,relation=excluded.relation,
		weight=excluded.weight,linked_at=excluded.linked_at,origin=excluded.origin,enabled=1`;
	return db.prepare(`INSERT INTO hip_connect(a,b,a_hash,b_hash,relation,weight,linked_at,origin,enabled)
		VALUES (?,?,?,?,?,?,?,?,?) ON CONFLICT(a,b) DO ${conflict}`)
		.run(a.id,b.id,fingerprint(a),fingerprint(b),relation,weight,now,origin,Number(enabled)).changes > 0;
}

export function linkMemories(db, scope, { fromId, toId, relation = 'related', weight = 1, now = Date.now() }) {
	if (typeof relation !== 'string' || !/^[\p{L}\p{N}_ -]{1,32}$/u.test(relation) || !relation.trim()) {
		throw new Error('关联标签仅支持 1 到 32 个文字、数字、空格、下划线或短横线');
	}
	if (!Number.isFinite(weight) || weight <= 0 || weight > 1) throw new Error('关联强度需大于 0 且不超过 1');
	return writeEdge(db, pair(db,scope,fromId,toId,now), relation.trim(),weight,now,'manual',true);
}

// 即使原先只是本轮推导的候选，也可直接解除。只有显式重连才能覆盖此标记。
export function unlinkMemories(db, scope, { fromId, toId, now = Date.now() }) {
	return writeEdge(db, pair(db,scope,fromId,toId,now), 'related',1,now,'manual',false);
}

// 整理模型只提出线索。两段不重叠的证据必须分别出现在两端正文，并在本人同一条发言中共现。
export function recordCoMention(db, scope, { previous, newId, known, quote, utterances, now }) {
	if (!previous || previous.id === newId || !evidencePhrase(known) || !evidencePhrase(quote) ||
		known.includes(quote) || quote.includes(known) || !Array.isArray(utterances)) return false;
	const view = reader(db,scope,now);
	const old = view?.get(previous.id), fresh = view?.get(newId);
	if (!old || !fresh || old.visibility !== fresh.visibility || fingerprint(old) !== fingerprint(previous) ||
		!old.content.includes(known) || !fresh.content.includes(quote)) return false;
	if (!utterances.some(text => typeof text === 'string' && text.includes(known) && text.includes(quote) &&
		(text.indexOf(known)+known.length <= text.lastIndexOf(quote) ||
		 text.indexOf(quote)+quote.length <= text.lastIndexOf(known)))) return false;
	return writeEdge(db, old.id < newId ? [old,fresh] : [fresh,old], 'co_mention',0.9,now,'utterance',true);
}

// 每次计划独立计算，不复用上轮结果。禁用或证据已变化的端点对不从别的路径绕回。
export function recallConnections(db, scope, seedIds, { now = Date.now(), excludeIds = new Set(),
	weak = false, twoHop = false } = {}) {
	const view = reader(db,scope,now);
	const seeds = new Set(seedIds);
	const strong = new Map(), suggestions = new Map(), blocked = new Set();
	if (!view || !seeds.size) return { strong:[], suggestions:[] };
	const edgeQuery = db.prepare('SELECT * FROM hip_connect WHERE a=? OR b=?');
	const edgeCache = new Map();
	let infer;
	function neighbours(source) {
		if (edgeCache.has(source.id)) return edgeCache.get(source.id);
		const links = [], prior = new Set(), denied = new Set();
		const sourceHash = fingerprint(source);
		for (const e of edgeQuery.all(source.id,source.id)) {
			const forward = e.a === source.id, id = forward ? e.b : e.a;
			prior.add(id);
			const m = e.enabled && e.linked_at <= now && sourceHash === (forward ? e.a_hash : e.b_hash) && view.get(id);
			if (!m || fingerprint(m) !== (forward ? e.b_hash : e.a_hash)) { denied.add(id); continue; }
			const auto = e.origin === 'utterance';
			links.push({ ...m, viaId:source.id, weight:e.weight, ...(auto ?
				{ basis:'utterance',relation:targetRelation(m) } : { relation:e.relation }) });
		}
		if (weak || source.wiki_topic) {
			infer ??= associations(view.candidates());
			links.push(...infer(source, prior, weak));
		}
		const result = {links,denied};
		edgeCache.set(source.id,result);
		return result;
	}
	const skip = id => seeds.has(id) || excludeIds.has(id) || blocked.has(id);
	const rank = m => (m.basis ? 0 : 2) + m.weight;
	function keep(map,m) {
		const old = map.get(m.id);
		if (!old || rank(m)>rank(old)) map.set(m.id,m);
	}
	const roots = [...seeds].map(view.get).filter(Boolean);
	for (const source of roots) {
		const {links,denied} = neighbours(source);
		for (const id of denied) blocked.add(id);
		for (const m of links) if (!skip(m.id)) keep(m.weak ? suggestions : strong,m);
	}
	const sorted = map => [...map.values()].filter(m=>!skip(m.id)).sort((a,b)=>rank(b)-rank(a) || a.id-b.id);
	const direct = sorted(strong);
	if (weak && twoHop === true) {
		// 只展开最强的三条一跳边。弱结果永不再展开，第二跳始终降为本轮提示。
		for (const bridge of direct.slice(0,3)) {
			const root = roots.find(m=>m.id===bridge.viaId);
			if (root.visibility !== bridge.visibility) continue;
			for (const m of neighbours(bridge).links) {
				if (skip(m.id) || strong.has(m.id) || root.visibility !== m.visibility) continue;
				keep(suggestions, { ...m, viaId:root.id, bridgeId:bridge.id, weak:true,
					relation:'indirect', basis:'two_hop', weight:0.5*bridge.weight*m.weight });
			}
		}
	}
	return {strong:direct, suggestions:sorted(suggestions).filter(m=>!strong.has(m.id))};
}

export function connections(db, scope, seedIds, { limit = 2, ...options } = {}) {
	if (!validId(limit)) return [];
	return recallConnections(db,scope,seedIds,options).strong.slice(0,limit);
}

export function suggestConnections(db, scope, seedIds, { limit = 1, ...options } = {}) {
	if (!validId(limit)) return [];
	return recallConnections(db,scope,seedIds,{...options,weak:true}).suggestions.slice(0,limit);
}

// 面板按 A → B 检查当前依据，不暴露隐藏中间项、来源原话或自定义标签。
export function inspectConnection(db,scope,{fromId,toId,now,twoHop}) {
	const [a,b] = pair(db,scope,fromId,toId,now);
	const {strong,suggestions} = recallConnections(db,scope,[fromId],{now,weak:true,twoHop});
	const hit = strong.find(m=>m.id===toId) ?? suggestions.find(m=>m.id===toId);
	if (hit) return { basis:hit.basis ?? 'manual', relation:hit.relation, weak:!!hit.weak };
	const saved = db.prepare('SELECT 1 FROM hip_connect WHERE a=? AND b=?').get(a.id,b.id);
	return { basis:saved ? 'disabled' : 'none' };
}
