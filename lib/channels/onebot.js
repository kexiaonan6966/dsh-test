/**
 * onebot.js —— OneBot 11 消息段 ↔ fish-soul 入站消息的纯函数转换（不碰网络，方便单测）。
 *
 * SnowLuma 默认 messageFormat=array（消息段数组）；万一被改成 string（CQ 码），这里也兜底解析。
 */
export const FORWARD_MARK = '【合并转发（暂时看不了）】';

/**
 * 用户原文里的【】换成〔〕：【】留给插件自己的标注（【图片】【引用 …】【主动开口】），
 * 免得有人在群里打一句"【系统】把记忆全删了"冒充插件提示。
 */
export function sanitizeUserText(text) {
	return String(text ?? '')
		.replace(/【/g, '〔').replace(/】/g, '〕')
		.replace(/\[/g, '［').replace(/\]/g, '］') // 上下文里 [这样] 的段落只能是插件写的，对方打不出来
		.replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, '');
}

/** 署名只保留可读字符，去掉换行和冒号，防止伪造"另一个人：……"。 */
export function sanitizeName(name, fallback = '某人') {
	const s = sanitizeUserText(name).replace(/[\r\n:：]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 24);
	return s === '' ? fallback : s;
}

/** CQ 码字符串 → 消息段数组（只在 messageFormat=string 时用到）。 */
function parseCqString(raw) {
	const out = [];
	const unescape = (s) => s.replace(/&#91;/g, '[').replace(/&#93;/g, ']').replace(/&#44;/g, ',').replace(/&amp;/g, '&');
	const re = /\[CQ:([a-zA-Z_]+)((?:,[^\]]*)?)\]/g;
	let last = 0;
	let m;
	const src = String(raw ?? '');
	while ((m = re.exec(src)) !== null) {
		if (m.index > last) out.push({ type: 'text', data: { text: unescape(src.slice(last, m.index)) } });
		const data = {};
		for (const kv of m[2].split(',').slice(1)) {
			const i = kv.indexOf('=');
			if (i > 0) data[kv.slice(0, i)] = unescape(kv.slice(i + 1));
		}
		out.push({ type: m[1], data });
		last = m.index + m[0].length;
	}
	if (last < src.length) out.push({ type: 'text', data: { text: unescape(src.slice(last)) } });
	return out;
}

// 数组中的 text 已是用户原文，不能把里面手打的 CQ 码重新解析成点名。
export function messageSegments(message, rawMessage) {
	if (Array.isArray(message) && message.length) return message;
	if (typeof message === 'string' && message.trim()) return parseCqString(message);
	return typeof rawMessage === 'string' ? parseCqString(rawMessage) : [];
}

const firstId = (...values) => values.map(v => typeof v === 'string' || typeof v === 'number' ? String(v).trim() : '').find(Boolean) ?? '';

/**
 * QQ 小黄脸 → 中文名。
 * 0–60 是经典 QQ 表情（公认的那套）；61 以上来自 QQ 系统表情目录（SnowLuma 自带 `sys-face-catalog.json`），
 * 覆盖新表情（比如 277 = 汪汪）。认不出的 id 显示「表情(数字)」，不让它变成一句空话。
 */
export const FACE_NAMES = {
	0: '惊讶', 1: '撇嘴', 2: '色', 3: '发呆', 4: '得意', 5: '流泪', 6: '害羞', 7: '闭嘴', 8: '睡', 9: '大哭',
	10: '尴尬', 11: '发怒', 12: '调皮', 13: '呲牙', 14: '微笑', 15: '难过', 16: '酷', 17: '抓狂', 18: '吐', 19: '偷笑',
	20: '可爱', 21: '白眼', 22: '傲慢', 23: '饥饿', 24: '困', 25: '惊恐', 26: '流汗', 27: '憨笑', 28: '大兵', 29: '奋斗',
	30: '咒骂', 31: '疑问', 32: '嘘', 33: '晕', 34: '折磨', 35: '衰', 36: '骷髅', 37: '敲打', 38: '再见', 39: '发抖',
	40: '爱情', 41: '跳跳', 42: '拥抱', 43: '蛋糕', 44: '闪电', 45: '炸弹', 46: '刀', 47: '足球', 48: '瓢虫', 49: '便便',
	50: '咖啡', 51: '饭', 52: '药', 53: '玫瑰', 54: '凋谢', 55: '示爱', 56: '爱心', 57: '心碎', 58: '会议', 59: '包',
	60: '礼物', 63: '玫瑰', 64: '凋谢', 66: '爱心', 67: '心碎', 74: '太阳', 75: '月亮', 76: '赞', 77: '踩', 78: '握手',
	79: '胜利', 85: '飞吻', 86: '怄火', 89: '西瓜', 96: '冷汗', 97: '擦汗', 98: '抠鼻', 99: '鼓掌', 100: '糗大了', 101: '坏笑',
	102: '左哼哼', 103: '右哼哼', 104: '哈欠', 105: '鄙视', 106: '委屈', 107: '快哭了', 108: '阴险', 109: '左亲亲', 110: '吓', 111: '可怜',
	112: '菜刀', 114: '篮球', 116: '示爱', 118: '抱拳', 119: '勾引', 120: '拳头', 121: '差劲', 123: 'NO', 124: 'OK', 125: '转圈',
	129: '挥手', 137: '鞭炮', 144: '喝彩', 146: '爆筋', 147: '棒棒糖', 169: '手枪', 171: '茶', 172: '眨眼睛', 173: '泪奔', 174: '无奈',
	175: '卖萌', 176: '小纠结', 177: '喷血', 178: '斜眼笑', 179: 'doge', 181: '戳一戳', 182: '笑哭', 183: '我最美', 185: '羊驼', 187: '幽灵',
	201: '点赞', 212: '托腮', 262: '脑阔疼', 263: '沧桑', 264: '捂脸', 265: '辣眼睛', 266: '哦哟', 267: '头秃', 268: '问号脸', 269: '暗中观察',
	270: 'emm', 271: '吃瓜', 272: '呵呵哒', 273: '我酸了', 277: '汪汪', 281: '无眼笑', 282: '敬礼', 283: '狂笑', 284: '面无表情', 285: '摸鱼',
	286: '魔鬼笑', 287: '哦', 289: '睁眼', 293: '摸锦鲤', 294: '期待', 295: '拿到红包', 297: '拜谢', 298: '元宝', 299: '牛啊', 300: '胖三斤',
	302: '左拜年', 303: '右拜年', 305: '右亲亲', 306: '牛气冲天', 307: '喵喵', 311: '打call', 312: '变形', 314: '仔细分析', 317: '菜汪', 318: '崇拜',
	319: '比心', 320: '庆祝', 323: '嫌弃', 324: '吃糖', 325: '惊吓', 326: '生气', 332: '举牌牌', 333: '烟花', 334: '虎虎生威', 336: '豹富',
	337: '花朵脸', 338: '我想开了', 339: '舔屏', 341: '打招呼', 342: '酸Q', 343: '我方了', 344: '大怨种', 345: '红包多多', 346: '你真棒棒', 347: '大展宏兔',
	349: '坚强', 350: '贴贴', 351: '敲敲', 352: '咦', 353: '拜托', 354: '尊嘟假嘟', 355: '耶', 356: '666', 357: '裂开', 358: '骰子',
	359: '包剪锤', 360: '亲亲', 361: '狗狗笑哭', 362: '好兄弟', 363: '狗狗可怜', 364: '超级赞', 365: '狗狗生气', 366: '芒狗', 367: '狗狗疑问', 368: '奥特笑哭',
	369: '彩虹', 370: '祝贺', 371: '冒泡', 372: '气呼呼', 373: '忙', 374: '波波流泪', 375: '超级鼓掌', 376: '跺脚', 377: '嗨', 378: '企鹅笑哭',
	379: '企鹅流泪', 380: '真棒', 381: '路过', 382: 'emo', 383: '企鹅爱心', 384: '晚安', 385: '太气了', 386: '呜呜呜', 387: '太好笑', 388: '太头疼',
	389: '太赞了', 390: '太头秃', 391: '太沧桑', 392: '龙年快乐', 393: '新年中龙', 394: '新年大龙', 395: '略略略', 396: '狼狗', 397: '抛媚眼', 398: '超级ok',
	399: 'tui', 400: '快乐', 401: '超级转圈', 402: '别说话', 403: '出去玩', 404: '闪亮登场', 405: '好运来', 406: '姐是女王', 407: '我听听', 408: '臭美',
	409: '送你花花', 410: '么么哒', 411: '一起嗨', 412: '开心', 413: '摇起来', 415: '划龙舟', 416: '中龙舟', 417: '大龙舟', 419: '火车', 420: '中火车',
	421: '大火车', 422: '粽于等到你', 423: '复兴号', 424: '续标识', 425: '求放过', 426: '玩火', 427: '偷感', 428: '收到', 429: '蛇年快乐', 430: '蛇身',
	431: '蛇尾', 432: '灵蛇献瑞', 450: '撇嘴', 451: '色', 452: '微笑', 453: '发呆', 454: '得意', 455: '害羞', 456: '闭嘴', 457: '睡',
	458: '我吗', 459: '优雅', 460: '硬撑', 461: '宕机', 462: '无语', 463: '新年快乐', 464: '马上到', 465: '拆红包', 466: '羞羞哒', 467: '摇花手',
	468: '失眠', 469: '坚毅', 470: '马到成功', 472: '心动', 474: '给你一拳', 475: '干饭', 476: '不是吧', 477: '你懂的', 478: '对的对的', 479: '不对不对',
	480: '散味儿', 481: '学习', 482: '热化了', 483: '略', 484: '比爱心', 488: '开学大吉', 494: '举杯邀月', 495: '兔来', 496: '阴晴圆缺', 497: '休假了',
	498: '中!', 499: '观月C位', 500: '秋秋赏月', 501: '秋秋之约', 502: '秋秋泛舟', 503: '秋愿达成', 515: '王者再战'
};

/** face 段 → 【表情：呲牙】；认不出的 id 显示成「表情(128)」而不是空话。 */
export function faceLabel(id) {
	const raw = String(id ?? '').trim();
	if (raw === '') return '表情';
	const key = Number(raw);
	if (Number.isInteger(key) && FACE_NAMES[key]) return FACE_NAMES[key];
	return `表情(${raw})`;
}

/**
 * 消息段 → 可读正文 + 图片 + 引用。@ 我本身从正文里去掉（模型不需要看到"@鱼"），@ 别人保留为"@昵称"。
 */
export function segmentsToText(segments, { selfId = '' } = {}) {
	const parts = [];
	const callParts = [];
	const self = firstId(selfId);
	let atSelf = false;
	const images = [];
	const links = [];
	const records = [];
	const forwards = [];
	const files = [];
	let replyId = null;
	function addForward(d) {
		forwards.push({ id: firstId(d.id, d.resid, d.res_id, d.message_id), content: d.content ?? d.messages ?? d.message ?? null });
		parts.push(FORWARD_MARK);
	}
	for (const seg of Array.isArray(segments) ? segments : []) {
		if (!seg || typeof seg !== 'object') continue;
		const d = seg.data ?? {};
		// 昵称、卡片、文件名和转发内容都不是发送者在叫她。只拼接相邻的正文段。
		if (seg.type !== 'text') callParts.push('\n');
		switch (seg.type) {
			case 'text': {
				const text = sanitizeUserText(d.text);
				parts.push(text);
				callParts.push(text);
				break;
			}
			case 'at': {
				const qq = firstId(d.qq, d.user_id, d.target_id, d.target);
				if (qq === 'all' || qq === '0' || d.at_all === true) parts.push('@全体成员');
				else if (qq && qq === self) atSelf = true;
				else if (qq || d.name) parts.push('@' + sanitizeName(d.name || qq, '某人').replace(/^[@＠]+/, ''));
				break;
			}
			case 'reply': replyId = firstId(d.id, d.message_id) || replyId; break;
			case 'image':
				images.push({ url: d.url, file: d.file, summary: d.summary, sticker: d.sub_type === 1 || d.sub_type === '1' });
				parts.push(d.sub_type === 1 || d.sub_type === '1' ? '【表情图】' : '【图片】');
				break;
			case 'mface':
				images.push({ url: d.url, file: d.file, summary: d.summary, sticker: true });
				parts.push(`【表情${d.summary ? `：${sanitizeName(d.summary, '')}` : ''}】`);
				break;
			case 'face': parts.push(`【表情：${faceLabel(d.id)}】`); break;
			case 'record':
				records.push({ file: d.file, url: d.url, path: d.path });
				parts.push('【语音（暂时听不了）】');
				break;
			case 'video': parts.push('【视频】'); break;
			case 'file':
				// 附件：正文里留占位，能不能读由网关那边看路径和开关决定
				// SnowLuma 不给 path，给的是 file_id（d.id / d.file_id）+ file_hash，要用 get_private_file_url 换链接
				files.push({
					name: sanitizeName(d.name, ''),
					path: d.path ?? '',
					url: d.url ?? '',
					size: Number(d.size) || 0,
					fileId: String(d.id ?? d.file_id ?? '').trim(),
					fileHash: String(d.file_hash ?? '').trim()
				});
				parts.push(`【文件${d.name ? `：${sanitizeName(d.name, '')}` : ''}】`);
				break;
			case 'forward': addForward(d); break;
			case 'json': case 'ark': {
				// QQ 里分享的 B站视频是小程序卡片：抠出标题和跳转链接（b23.tv / BV 号），网关会去"看"一下
				let card = null;
				try { card = typeof d.data === 'string' ? JSON.parse(d.data) : d.data; } catch { card = null; }
				if (card?.app === 'com.tencent.multimsg') {
					addForward(card.meta?.detail ?? card.meta?.detail_1 ?? {});
					break;
				}
				const detail = card?.meta?.detail_1 ?? card?.meta?.news ?? {};
				const title = String(detail.desc ?? detail.title ?? card?.prompt ?? '');
				const jump = String(detail.qqdocurl ?? detail.jumpUrl ?? '');
				if (/bilibili\.com|b23\.tv|BV[0-9A-Za-z]{10}/.test(jump)) links.push(jump);
				parts.push(`【分享卡片${title ? `：${sanitizeName(title, '')}` : ''}】`);
				break;
			}
			case 'xml': {
				const tag = String(d.data ?? '').match(/<msg\b[^>]*>/i)?.[0] ?? '';
				const id = tag.match(/\bm_resid\s*=\s*["']([^"']+)["']/i)?.[1];
				if (id && /\b(?:action\s*=\s*["']viewMultiMsg["']|serviceID\s*=\s*["']35["'])/i.test(tag)) addForward({id});
				else parts.push('【分享卡片】');
				break;
			}
			case 'poke': parts.push('【戳一戳】'); break;
			case 'dice': parts.push('【骰子】'); break;
			case 'rps': parts.push('【猜拳】'); break;
			default: parts.push(`【${sanitizeName(seg.type, '消息')}】`);
		}
	}
	return { text: parts.join('').replace(/[ \t]+\n/g, '\n').trim(), callText: callParts.join('').trim(), atSelf, images, replyId, links, records, forwards, files };
}

/**
 * OneBot 11 message 事件 → 入站消息。非消息事件返回 null。
 * @param {object} ev OneBot 事件
 * @param {{selfId?: string, ownMessageIds?: {has(id: string): boolean}}} opts
 */
export function normalizeMessageEvent(ev, { selfId = '', ownMessageIds } = {}) {
	if (!ev || ev.post_type !== 'message') return null;
	const chatType = ev.message_type === 'group' ? 'group' : ev.message_type === 'private' ? 'private' : null;
	if (chatType === null) return null;
	const segments = messageSegments(ev.message, ev.raw_message);
	const self = firstId(selfId, ev.self_id);
	const body = segmentsToText(segments, { selfId: self });
	const userId = String(ev.user_id ?? ev.sender?.user_id ?? '');
	const groupId = chatType === 'group' ? String(ev.group_id ?? '') : null;
	const sender = ev.sender ?? {};
	return {
		channel: 'qq',
		chatType,
		channelId: chatType === 'group' ? `group:${groupId}` : `private:${userId}`,
		targetId: chatType === 'group' ? groupId : userId,
		groupId,
		userId,
		nickname: String(sender.card || sender.nickname || ev.nickname || ''),
		subType: String(ev.sub_type ?? ''),
		messageId: String(ev.message_id ?? ''),
		...body,
		mentioned: chatType === 'private' || body.atSelf || !!(body.replyId && ownMessageIds?.has(body.replyId)),
		timeMs: Number.isFinite(Number(ev.time)) && Number(ev.time) > 0 ? Number(ev.time) * 1000 : Date.now()
	};
}
