import { ensureMasterPerson, openMemoryDatabase } from '../lib/db.js';
import { insertMemory } from '../lib/soul-memory.js';
import { createHippocampus, linkMemories } from '../lib/hippocampus/index.js';
import { createContextManager } from '../lib/hippocampus/context-window.js';
import { previewModes } from '../lib/hippocampus/preview.js';
import { seedWiki } from '../lib/hippocampus/wiki.js';

export const now = Date.UTC(2026, 10, 2, 12);
export const clock = { now: () => now };
export const scope = { ownerId: 'user:master', channelId: 'private:demo', inGroup: false };
const HOUR = 3_600_000;

export function fixture() {
  const db = openMemoryDatabase();
  ensureMasterPerson(db, now);
  const hip = createHippocampus(db, { clock });
  const add = (content, options = {}) => {
    const { hours = 2, ...rest } = options;
    return insertMemory(db, null, { ownerId: scope.ownerId, channelId: scope.channelId,
      channel: 'qq-private', kind: 'event', content, importance: 2, ...rest }, now - hours * HOUR);
  };
  const link = (fromId, toId, weight = 1) => linkMemories(db, scope, { fromId, toId, weight, now });
  return { db, hip, add, link };
}

// 以下全部为虚构的场景。每个场景各有自己的临时内存库。
export function scenarios() {
  const cases = [];
  function run(title, query, note, setup) {
    const f = fixture();
    try {
      const { audience = scope, history, ...opts } = setup(f) ?? {};
      f.hip.capture(audience);
      const modes = previewModes(f.db, f.hip, clock, audience, { text: query, ...opts });
      if (history) {
        const { lines } = history.snapshot(audience);
        let layer = 'brief';
        let id = 0;
        for (const line of lines) {
          if (line === '[近期原话]') layer = 'quote';
          if (!line.startsWith('› ')) continue;
          const item = { layer, id: 'S' + (++id), text: line.slice(2) };
          for (const mode of ['hybrid','enhanced']) modes[mode].push(item);
        }
      }
      cases.push({ title, query, note, modes });
    } finally { f.db.close(); }
  }
  run('又加班了', '今天又加班了。', '给上次加班的经历连上两段回忆，看看这次能多想起什么。', ({ add, link }) => {
    const id = add('上次加班结束，已经快到末班车的时间。');
    link(id, add('那晚去吃了热气腾腾的番茄火锅。'), 0.95);
    link(id, add('那晚回家路上，一起看见了橘色的月亮。'), 0.8);
  });
  run('换个会话', '我们接着聊吧。', '上周的话题已过交接时限。新会话只接续三天内最近的一条小结。', ({ add }) => {
    add('讨论过旧书摊的营业时间。', { hours: 170, kind: 'episode', private: true });
    add('正在给阳台的薄荷起名字，候选有小芽和清凉。', { hours: 2, kind: 'episode', private: true });
  });
  run('最近的事', '最近有什么值得记住的事？', '七天内、三星及以上的记忆优先。八天前的高分记录不会仅因重要就被加入。', ({ add }) => {
    add('第一次跑完了五公里。', { importance: 4, hours: 28 });
    add('阳台的向日葵终于开花了。', { importance: 3, hours: 12 });
    add('在旧书摊遇到一本绝版画册。', { importance: 5, hours: 192 });
    add('路边的便利店换了招牌。', { importance: 1 });
  });
  run('话题联想', '相机怎么样了？', '相似的主题可以提醒鱼还有一段经历。候选只在本轮出现，没有自动写入关联。', ({ add }) => {
    add('用相机拍了海边的灯塔。');
    add('在海边画了灯塔。');
  });
  run('更正之后', '周末去哪里露营？', '原先关联的地点已经被更正。过期记忆与旧关联都不应再次出现。', ({ db, add, link }) => {
    const id = add('周末去露营，出门前要确认天气。');
    const old = add('约好在北岸会合。');
    link(id, old);
    const next = add('露营地点改到南岸，入口在木桥边。');
    db.prepare("UPDATE memory SET status='superseded', superseded_by=?, valid_to=? WHERE id=?").run(next, now, old);
  });
  run('群友初次私聊', '你好，你也喜欢看星星吗？', '主人私聊提过看星星，鱼也写过日记。这位群友只在群里发过言，私聊首次打开。三列都为空，说明那些记录没有被带进来。', ({add}) => {
    const audience = {ownerId:'user:guest',channelId:'private:guest',inGroup:false};
    const history = createContextManager({now:clock.now});
    add('主人和鱼约好去山顶看星星。',{private:true});
    add('日记里写了和主人看星星的约定。',{ownerId:'self',channelId:'',channel:'self',kind:'diary',private:true});
    add('小顾在群里问怎么拍星星。',{ownerId:audience.ownerId,channelId:'group:demo',channel:'qq-group'});
    history.record(scope.channelId,{ownerId:scope.ownerId,who:'主人',text:'我们约好山顶见。'});
    history.record('group:demo',{ownerId:audience.ownerId,who:'小顾',text:'怎么拍星星？'});
    return {audience,history};
  });
  run('长聊换窗口', '接着刚才说的，我们还差什么？', '模拟同一个私聊的 300 条消息。第 12 条定下时间，最后几句讨论装备。S 编号是临时摘录，尚未整理成长期记忆。', () => {
    const history = createContextManager({now:clock.now});
    const recent = ['看云的地方找到了吗？','山顶的观景台怎么样？','可以，那里风很大。','那要带件外套。','我带相机。','三脚架用哪一个？','我带轻的那个。','那我带热茶。'];
    for (let i=0; i<300; i++) history.record(scope.channelId,{ownerId:scope.ownerId,who:i!==11 && i%2?'鱼':'主人',self:i!==11 && !!(i%2),
      text:i===11?'约好周六清晨五点半出发。':i>=292?recent[i-292]:'随便聊聊 '+i});
    return {history};
  });
  run('终于结束了', '终于结束了。', '上一句提到了准考证。考试目标有主题和正文两份依据，熬夜只是一条可能相关的背景。单凭这句话不会把考试标成已完成。', ({db,add}) => {
    for (const text of ['为资格考试打印了准考证。','希望顺利通过资格考试。','最近经常熬夜复习。']) {
      seedWiki(db,add(text),{topic:'资格考试'},now);
    }
    return {context:['主人：我找到准考证了。']};
  });
  run('多想一步', '那盏灯笼呢？', '只在本例打开实验开关。灯笼和散步、散步和木桥分别有确认关联，灯笼和木桥之间只有间接线索。', ({add,link}) => {
    const a = add('买了盏灯笼。'), b = add('想去散步。'), c = add('喜欢湖边的木桥。');
    link(a,b);
    link(b,c);
    return {connectTwoHop:true};
  });
  return cases;
}
