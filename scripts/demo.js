import { readFileSync, writeFileSync } from 'node:fs';
import { scenarios } from './scenarios.js';
import { renderDemo } from './render-demo.js';

const { version } = JSON.parse(readFileSync(new URL('../package.json', import.meta.url)));
const cases = scenarios();
writeFileSync(new URL('../记忆对比.html', import.meta.url), renderDemo({ version, cases }));
for (const item of cases) console.log(item.title, Object.values(item.modes)
  .map(rows => rows.map(r => r.layer + '#' + r.id).join(', ') || '空').join('  |  '));
console.log('离线演示已生成，使用虚构数据。');
