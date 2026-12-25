'use strict';
/**
 * migrate_roster.js · P0-3 隐私隔离
 * 把含真实姓名/学号/密钥的文件从代码目录迁到 data/private/：
 *   roster.json           → data/private/roster.json
 *   data/roster_extra.json→ data/private/roster_extra.json
 *   data/applies.json     → data/private/applies.json
 *   data/llm.json         → data/private/llm.json
 * 幂等：目标已存在则跳过（不覆盖）。
 */
const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.join(__dirname, '..');
const DATA = path.join(ROOT, 'data');
const PRIV = path.join(DATA, 'private');
fs.mkdirSync(PRIV, { recursive: true });

const jobs = [
  [path.join(ROOT, 'roster.json'), path.join(PRIV, 'roster.json')],
  [path.join(DATA, 'roster_extra.json'), path.join(PRIV, 'roster_extra.json')],
  [path.join(DATA, 'applies.json'), path.join(PRIV, 'applies.json')],
  [path.join(DATA, 'llm.json'), path.join(PRIV, 'llm.json')],
];

let moved = 0, skipped = 0;
for (const [src, dst] of jobs) {
  const rel = path.relative(ROOT, src);
  if (!fs.existsSync(src)) { console.log('  -  跳过（源不存在）  ' + rel); skipped++; continue; }
  if (fs.existsSync(dst)) { console.log('  =  跳过（目标已存在）' + rel); skipped++; continue; }
  fs.copyFileSync(src, dst);
  fs.unlinkSync(src);
  console.log('  ✓  已迁移 ' + rel + ' → ' + path.relative(ROOT, dst));
  moved++;
}
console.log('\n完成：迁移 ' + moved + ' 个，跳过 ' + skipped + ' 个。');
console.log('提示：data/private/ 已加入 .gitignore，切勿打包分发。');
