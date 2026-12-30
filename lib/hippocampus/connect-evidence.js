import { splitKeywords, tokenizeForBm25 } from '../segment.js';

// 关系类型只描述当前方向上取出的记忆。反向读取时不能把旧目标的状态安给起点。
export function targetRelation(m) {
	if (m.kind === 'event' && m.event_state === 'ongoing') return 'status';
	if (!/取消|作废|不再|不想|没有|没答应|别提醒|不用|不要|并非|没约|未约|不希望|不答应|并未|[？?]/u.test(m.content)) {
		if (/约好|约定|答应|承诺|说好|提醒我|请.{0,8}提醒/u.test(m.content)) return 'promise';
		if (/目标|希望|争取|立志|力争/u.test(m.content)) return 'goal';
	}
	return m.kind === 'event' ? 'event' : 'related';
}

const COMMON = new Set(('今天 昨天 明天 最近 上次 当时 刚才 以前 现在 晚上 早上 一起 我们 他们 你们 主人 用户 对方 ' +
	'表示 提到 觉得 说过 喜欢 因为 所以 可以 还是 这个 那个 已经 正在 希望 准备 计划 提醒 事情 生活 日常 其他 未分类').split(' '));
const meaningful = word => word.length >= 2 && /\p{L}/u.test(word) && !COMMON.has(word);
export const evidencePhrase = s => typeof s === 'string' && s.trim() === s && s.length <= 40 &&
	!/\p{C}/u.test(s) && (s.match(/\p{L}/gu)?.length ?? 0) >= 2 && !COMMON.has(s);

function topics(m) {
	const text = m.content.toLowerCase();
	// 外部导入的关键词可能已过期。每个证据词都必须仍出现在当下的正文里。
	const words = splitKeywords(m.keywords || tokenizeForBm25(text));
	const terms = new Set(words.filter(t => meaningful(t) && text.includes(t)));
	// 分词器可能把「北极星」拆为「北极 星」。只用于弱联想，不把同一词重复计为双重证据。
	const phrases = new Set();
	for (let i=1; i<words.length; i++) {
		const l = words[i-1], r = words[i];
		if ((l.length===1 && meaningful(r)) || (r.length===1 && meaningful(l))) {
			const phrase = l+r;
			if (/^\p{Script=Han}+$/u.test(phrase) && text.includes(phrase)) phrases.add(phrase);
		}
	}
	const name = (m.wiki_topic ?? '').trim().toLowerCase();
	return {text, terms, phrases, topic:meaningful(name) ? name : ''};
}

// 在本轮可读的近期记忆上统计常见词。词频只用于降噪，不能替代归属、有效性或原文校验。
export function associations(rows) {
	const byId = new Map(), counts = new Map();
	for (const m of rows) {
		const tags = topics(m);
		byId.set(m.id,tags);
		for (const t of new Set([...tags.terms,...tags.phrases])) counts.set(t,(counts.get(t) ?? 0)+1);
	}
	const distinctive = t => (counts.get(t) ?? 0) <= Math.max(5,rows.length * 0.10);
	return (source, prior, weak) => {
		const a = byId.get(source.id) ?? topics(source);
		const result = [];
		for (const m of rows) {
			if (m.id === source.id || prior.has(m.id) || m.visibility !== source.visibility) continue;
			const b = byId.get(m.id);
			if (a.text === b.text) continue;
			const sameTopic = a.topic && a.topic === b.topic;
			if (!weak && !sameTopic) continue;
			let overlap = 0, rare = 0, specific = false;
			for (const word of a.terms) if (b.terms.has(word)) {
				overlap++;
				if (distinctive(word)) {
					rare++;
					if (word.length >= 3) specific = true;
				}
			}
			const score = overlap / Math.max(1,a.terms.size + b.terms.size - overlap);
			if (weak && !specific) {
				for (const term of a.phrases) if (distinctive(term) && b.text.includes(term)) { specific = true; break; }
				for (const term of b.phrases) if (distinctive(term) && a.text.includes(term)) { specific = true; break; }
			}
			// 主题本身没有证明力。两条独立正文必须也能核对到共同的具体内容。
			const literal = sameTopic && a.text.includes(a.topic) && b.text.includes(a.topic);
			if (sameTopic && (literal || rare >= 2)) {
				result.push({ ...m, viaId:source.id, relation:targetRelation(m), basis:'topic_text',
					weight:0.75+Math.min(rare,2)*0.05 });
			} else if (weak && score < 0.75 && (sameTopic || rare >= 2 || specific)) {
				// 允许同一主题下没有共同用词的经历、稀有专名、少量交集，不要求它们属于某类关系。
				result.push({ ...m, viaId:source.id, relation:'shared_topic', weak:true,
					basis:sameTopic ? 'topic' : 'words', weight:Math.max(sameTopic ? 0.35 : 0.1,score) });
			}
		}
		return result;
	};
}
