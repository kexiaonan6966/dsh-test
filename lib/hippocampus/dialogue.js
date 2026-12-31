import { isGroupChannelId, platformOf } from '../gateway-util.js';
import { normalizeScope } from './catalog.js';

// 先检查来源，再提取文字。绝不能先丢掉 role、source 或送达状态再判断。
export function isDialogueEnvelope(row, role, channelId) {
  if (!row || !['user','assistant'].includes(role) || (row.role != null && row.role !== role) ||
      (row.self !== undefined && row.self !== (role === 'assistant')) ||
      (row.kind != null && ![role,'message'].includes(row.kind)) ||
      (row.type != null && !['message','text',role === 'user' ? 'input_text' : 'output_text'].includes(row.type))) return false;
  const group = channelId && isGroupChannelId(channelId);
  for (const v of [row,row.source]) {
    if (!v || typeof v !== 'object') continue;
    if (v.proactive || v.interject || v.injected || v.draft || v.interrupted || v.hidden ||
        v.toolCallId != null || v.tool_call_id != null || v.tool_calls != null || v.toolCalls != null ||
        v.delivered === false || v.sent === false || v.final === false ||
        /^(draft|failed|queued|pending|cancelled|canceled|interrupted|streaming|unsent|error)$/i.test(v.status)) return false;
    if (channelId && ((v.channelId != null && v.channelId !== channelId) ||
        (v.inGroup != null && v.inGroup !== group) || (group && v.private) ||
        (v.visibility != null && v.visibility !== 'normal' && !(v.visibility === 'private' && !group)))) return false;
  }
  return true;
}

// 网关的转发正文每条压成一行，最多 50 行和一条余量提示。只认独立成行的结束符，
// 不把内嵌的【图片】等当成结束。缺少完整边界的旧格式仍从标注处截断。
export const forwardBlock = /【合并转发（(?:前 )?\d{1,2} 条）：\n(?:[^\n]+\n){1,51}】|【合并转发（暂时看不了）】/gu;

// 只剔除网关约定的附件、转发、识图等标注。无结束边界的部分从标注处截断。
// 语音转录只去掉前缀，保留对方实际说的话。
export function dialogueText(value) {
  if (typeof value !== 'string') return '';
  return value.toWellFormed()
    .replace(forwardBlock,' ')
    .split(/【(?:文件 [^】]* 内容】|合并转发|图】|被引用的图】|本轮语音文件】|下面这些是被引用|识图说明|视频注释)/u,1)[0]
    .replace(/【(?:引用|图片|表情|语音|视频|文件|分享|戳|骰子|猜拳|收尾|图\d+在下面)[^】]*】/gu,' ')
    .replace(/!\[[^\]\r\n]*\]\([^)\r\n]*\)|\[(?:图片|语音|表情|不回)\]|（空消息）/gu,' ')
    .replace(/[\s\x00-\x1f]+/gu,' ').trim();
}

export function fishSource(kind, channelId) {
  const platform = platformOf(channelId);
  return ['qq','bili','ext'].includes(platform) && kind === 'fish-soul/' + platform;
}

// 旧版队列的 self=true 来自发送成功回调，未保存 messageId。保留这些记录，
// 但绝不将模型流式输出、带有失败状态的记录或其他聊天的行当作已送达回复。
export function dialogueLine(channelId, line) {
  if (!channelId || typeof channelId !== 'string' || platformOf(channelId) === 'douyin') return null;
  const role = line?.self === true ? 'assistant' : 'user';
  if (!isDialogueEnvelope(line, role, channelId)) return null;
  const source = typeof line.source === 'string' ? line.source : line.source?.kind;
  if (line.source != null && source !== role && !fishSource(source, channelId)) return null;
  const inGroup = isGroupChannelId(channelId);
  const groupReply = role === 'assistant' && inGroup && (line.ownerId == null || line.ownerId === 'self');
  if (groupReply) {
    if (channelId !== channelId.trim() || /:(?:unknown|undefined|null)?$/i.test(channelId)) return null;
  } else if (!normalizeScope({ ownerId:line.ownerId, channelId, inGroup })) return null;
  const text = dialogueText(line.text);
  return text ? (text === line.text ? line : { ...line, text }) : null;
}

const correction = /改成|改到|取消|更正|作废|不再|说错|别记|忘掉|改为|推迟|提前/u;
export const important = /改成|改到|取消|更正|作废|不再|说错|别记|忘掉|改为|推迟|提前|决定|定在|约好|记住|提醒|下一步|明天|下次|别忘|待办|计划|截止|[0-9一二三四五六七八九十]+[点日号月]/u;

// 比较事项中的连续双字词，去掉常见时间和更正用语，避免“明天”把两件事连起来。
function topic(text) {
  return text.slice(0,600).toLowerCase()
    .replace(/今天|明天|后天|昨天|今晚|明晚|明早|上午|下午|晚上|早上|中午|周末|(?:星期|周)[一二三四五六日天]|[\d一二三四五六七八九十]+(?:点半|[点日号月时分])|[东西南北]门/gu,' ')
    .replace(/取消|更正|改成|改到|改为|作废|不再|推迟|提前|别记|忘掉|说错|约好|决定|计划|定在|提醒|下次|记住|别忘|记得|这个|那个|刚才|之前|时间|地点|改期|换成|改一下|我的|我们|[了的在去把我你]/gu,' ')
    .match(/[\p{L}\d]{2,}/gu) ?? [];
}

// 省略事项时只匹配唯一的候选，例如“改到南门”可对应之前的“北门”，
// “周六改到周日”可对应原来的周六。不能确定时保留旧句供对照。
function impliedTarget(text, prior) {
  const old = text.split(correction,1)[0].match(/(?:星期|周)[一二三四五六日天]|[\d一二三四五六七八九十]+(?:点半|[点日号月时分])/u)?.[0];
  const gate = /[东西南北]门/u;
  let found = -1;
  for (let i=0;i<prior.length;i++) {
    const prev = prior[i].row.text;
    if (old && !prev.includes(old)) continue;
    if (gate.test(text) && !gate.test(prev)) continue;
    if (found !== -1) return -1;
    found = i;
  }
  return found;
}

// 只淘汰同一人的一条旧要点。真实对话原文及记忆库均不在此处改动。
export function supersededPoints(rows) {
  const removed = new Set(), byOwner = new Map();
  for (const row of rows) {
    if (row.role !== 'user' || !important.test(row.text) || !row.ownerId) continue;
    const prior = byOwner.get(row.ownerId) ?? [];
    const terms = topic(row.text);
    if (correction.test(row.text)) {
      const index = terms.length ? prior.findLastIndex(p => terms.some(word => {
        for (let i=1;i<word.length;i++) if (p.subject.includes(word.slice(i-1,i+1))) return true;
        return false;
      })) : impliedTarget(row.text, prior);
      if (index >= 0) removed.add(prior.splice(index,1)[0].row);
    }
    prior.push({row,subject:terms.join(' ')});
    byOwner.set(row.ownerId,prior);
  }
  return removed;
}
