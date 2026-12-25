'use strict';
/**
 * make_release.js · 生成「可发布」的干净运行目录
 * 源目录：地球秘境_公网课堂/（工作目录，含 tmp/dist/备份/测试脚本）
 * 目标目录：地球秘境_公网课堂_发布版/（只含运行必需文件，用于公网发布）
 * 用法：node scripts/make_release.js
 */
const fs = require('node:fs');
const path = require('node:path');

const SRC = path.resolve(__dirname, '..');
const OUT = path.resolve(SRC, '..', '地球秘境_公网课堂_发布版');

const FILES = ['server.js', 'store_sqlite.js', 'knowledge.js', 'lti.js', 'package.json', 'teacher_token.txt'];
const DIRS = ['lessons', 'public', 'content'];
const DATA_FILES = ['geo.db', 'geo.db-wal', 'geo.db-shm', 'private/roster.json', 'private/roster_extra.json', 'private/applies.json', 'private/llm.json'];

function copyFile(src, dst) {
  fs.mkdirSync(path.dirname(dst), { recursive: true });
  fs.copyFileSync(src, dst);
}
function copyDir(src, dst, skip) {
  fs.mkdirSync(dst, { recursive: true });
  for (const name of fs.readdirSync(src)) {
    if (skip && skip(name)) continue;
    const s = path.join(src, name), d = path.join(dst, name);
    const st = fs.statSync(s);
    if (st.isDirectory()) copyDir(s, d, skip);
    else if (st.isFile()) fs.copyFileSync(s, d);
  }
}

if (!fs.existsSync(path.join(SRC, 'server.js'))) { console.error('找不到源目录'); process.exit(1); }
/* --keep-data：保留发布目录里已有的 data/（线上数据恢复后的最新进度），只同步代码与页面。
   重新发布前建议：先拉线上 /api/backup → 恢复到发布目录 data → make_release --keep-data → 发布 */
const KEEP_DATA = process.argv.includes('--keep-data');
/* 沙箱会拦截 fs.rmSync 整目录删除，因此改为「覆盖式同步」：
   FILES / DIRS 都是覆盖复制，data 单独处理，无需删除 OUT。
   若上次运行中断把 data 移到了 OUT 外的 _release_data_keep，先移回。 */
const keepDir = path.resolve(SRC, '..', '_release_data_keep');
if (fs.existsSync(keepDir) && !fs.existsSync(path.join(OUT, 'data'))) {
  fs.renameSync(keepDir, path.join(OUT, 'data'));
}
fs.mkdirSync(OUT, { recursive: true });

let n = 0, bytes = 0;
const add = (s, d) => { copyFile(s, d); n++; bytes += fs.statSync(d).size; };

FILES.forEach((f) => { if (fs.existsSync(path.join(SRC, f))) add(path.join(SRC, f), path.join(OUT, f)); });
DIRS.forEach((d) => {
  const s = path.join(SRC, d);
  if (!fs.existsSync(s)) return;
  copyDir(s, path.join(OUT, d), (name) => /\.bak|\.migrated|^\.DS_Store$/i.test(name));
  const walk = (p) => { for (const nm of fs.readdirSync(p)) { const q = path.join(p, nm); const st = fs.statSync(q); if (st.isDirectory()) walk(q); else { n++; bytes += st.size; } } };
  walk(path.join(OUT, d));
});
if (!KEEP_DATA) {
  DATA_FILES.forEach((f) => {
    const s = path.join(SRC, 'data', f);
    if (fs.existsSync(s)) add(s, path.join(OUT, 'data', f));
  });
  fs.mkdirSync(path.join(OUT, 'data', 'backups'), { recursive: true });
} else if (!fs.existsSync(path.join(OUT, 'data', 'backups'))) {
  fs.mkdirSync(path.join(OUT, 'data', 'backups'), { recursive: true });
}

console.log('发布目录：' + OUT);
console.log('文件数 ' + n + ' ｜ 体积 ' + (bytes / 1024 / 1024).toFixed(1) + ' MB');
