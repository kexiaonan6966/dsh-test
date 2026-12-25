import { createInterface } from 'node:readline/promises';
import { resolve } from 'node:path';
import { openMemoryDatabase } from '../lib/db.js';
import { createHippocampus, linkMemories, unlinkMemories } from '../lib/hippocampus/index.js';
import { previewModes } from '../lib/hippocampus/preview.js';
import { isGroupChannelId } from '../lib/gateway-util.js';
import { readOnlySnapshot, defaultSource } from './snapshot.js';

const names = { original:'原始', hybrid:'混合', enhanced:'增强', direct:'直接', episode:'小结',
  handoff:'交接', recent:'近期', connect:'已确认', suggestion:'可能相关' };
const clean = text => String(text).replace(/[\x00-\x1F\x7F-\x9F\u202A-\u202E\u2066-\u2069]/gu, ' ').slice(0,180);

async function compare(db, prompt) {
  const row = db.prepare(`SELECT channel_id FROM memory WHERE character_id='feiyu'
    AND owner_id='user:master' AND status='active' AND valid_to IS NULL AND superseded_by IS NULL
    AND channel_id<>'' AND channel IN ('qq-private','bili-private','douyin-private','ext-private','dsh')
    ORDER BY created_at DESC,id DESC LIMIT 1`).get();
  if (!row || isGroupChannelId(row.channel_id)) throw new Error('未找到主人私聊');
  const scope = { ownerId:'user:master', channelId:row.channel_id, inGroup:false };
  const hip = createHippocampus(db);
  console.log('已载入最近使用的主人私聊对应的记忆。这里仅显示检索结果，不发送消息。');
  console.log('输入一句话比较三种模式。输入 + 12 34 临时关联两个编号，- 12 34 解除。空行退出，试验关联随即清空。');
  while (true) {
    const text = (await prompt.question('你说 > ')).trim().slice(0,1000);
    if (!text) break;
    const cmd = text.match(/^([+-])\s+(\d+)\s+(\d+)$/);
    if (cmd) {
      try {
        const changed = (cmd[1] === '+' ? linkMemories : unlinkMemories)(db,scope,{ fromId:Number(cmd[2]),toId:Number(cmd[3]) });
        console.log(changed ? '本次试验的关联已更新。' : '没有这条已确认关联。');
      } catch { console.log('只能连接同一主人私聊的两条有效记忆。'); }
      continue;
    }
    const modes = previewModes(db, hip, Date, scope, {text});
    for (const [mode, rows] of Object.entries(modes)) {
      console.log('【' + names[mode] + '】' + (rows.length ? '' : '没有命中'));
      for (const r of rows) console.log('  ' + names[r.layer] + ' ' +
        (r.viaId == null ? '' : '#' + r.viaId + ' → ') + '#' + r.id + '  ' + clean(r.text));
    }
  }
}

if (!process.stdin.isTTY || !process.stdout.isTTY) {
  console.error('为避免私聊正文被重定向到文件，请在本地交互终端运行。');
  process.exitCode = 1;
} else {
  const prompt = createInterface({ input:process.stdin, output:process.stdout, historySize:0 });
  const db = openMemoryDatabase();
  try {
    console.log('飞鱼 Plus · 本地只读试聊。终端会显示私人记忆，请留意屏幕共享和录屏。');
    db.exec('PRAGMA temp_store=MEMORY');
    readOnlySnapshot(resolve(process.argv[2] ?? defaultSource), db);
    await compare(db, prompt);
  } catch (e) {
    if (e.code !== 'ERR_USE_AFTER_CLOSE') {
      console.error('本地试聊无法继续，请检查数据库路径和主人私聊记录。', e.code ?? '');
      process.exitCode = 1;
    }
  } finally { db.close(); prompt.close(); }
}
