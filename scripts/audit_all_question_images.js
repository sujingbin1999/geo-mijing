'use strict';
/* 全量题库配图核查：题干指向图/表但无配图字段；已引用图片文件是否真实存在 */
const fs = require('fs');
const path = require('path');
const ROOT = path.resolve(__dirname, '..');
const PUBLIC = path.join(ROOT, 'public');
const CN = ['一', '二', '三', '四', '五'];
const IMG_FIELDS = ['img', 'image', 'fig', 'figure', 'src', 'qfig', 'figSrc'];

function figRef(text) {
  return /下图|上图|图中|读图|如图|图示|右图|左图|下表|上表|该图|图中所示|据图|看图|图中信息/.test(String(text || ''));
}
function imgsOf(q) {
  const out = [];
  if (!q || typeof q !== 'object') return out;
  IMG_FIELDS.forEach((k) => {
    const v = q[k];
    if (typeof v === 'string' && v.trim()) out.push(v.trim());
    else if (Array.isArray(v)) v.forEach((x) => { if (typeof x === 'string' && x.trim()) out.push(x.trim()); });
  });
  return out;
}
function exists(src) {
  const p = path.join(PUBLIC, String(src).replace(/^\/+/, ''));
  return fs.existsSync(p);
}

const groups = [];
function add(group, id, stem, q) {
  groups.push({ group, id, stem: String(stem || '').slice(0, 160), imgs: imgsOf(q) });
}

/* 1. 单元测试卷 */
const examDir = path.join(ROOT, 'content', 'exam');
fs.readdirSync(examDir).filter((f) => /^u[^.]*\.json$/.test(f)).forEach((f) => {
  const j = JSON.parse(fs.readFileSync(path.join(examDir, f), 'utf8'));
  (j.choice || []).forEach((q, i) => add('exam:' + j.id, q.id || (j.id + '-c' + (i + 1)), q.q || q.stem, q));
  const bigs = Array.isArray(j.big) ? j.big : (j.big ? [j.big] : []);
  bigs.forEach((b, bi) => {
    const parts = b.parts || b.subs || b.questions || [];
    parts.forEach((q, i) => add('exam:' + j.id, q.id || (j.id + '-b' + (bi + 1) + '-' + (i + 1)), q.p || q.q || q.stem, Object.assign({}, q, { fig: (q.fig || []).concat(b.fig || []) })));
    if (!parts.length) add('exam:' + j.id, b.id || (j.id + '-b' + (bi + 1)), b.q || b.stem, b);
  });
});

/* 2. 生成型题（解释/材料/读图） */
const open = JSON.parse(fs.readFileSync(path.join(ROOT, 'content', 'open_bank.json'), 'utf8'));
(open.items || []).forEach((q) => add('open_bank', q.id, q.stem, q));

/* 3. R1—R5 复习课源题 */
for (let i = 1; i <= 5; i++) {
  const p = path.join(ROOT, 'lessons', 'R' + i + ' 第' + CN[i - 1] + '章复习', 'content', 'rev' + i + '.json');
  if (!fs.existsSync(p)) continue;
  const j = JSON.parse(fs.readFileSync(p, 'utf8'));
  (function scan(o) {
    if (!o || typeof o !== 'object') return;
    if (Array.isArray(o)) { o.forEach(scan); return; }
    if (o.stem && (o.opts || o.ans)) add('rev' + i, o.id, o.stem, o);
    Object.values(o).forEach(scan);
  })(j);
}

/* 4. 学考地图 */
/* 学考地图已迁至独立项目「学考中心」，本仓库不再包含 content/xuekao_map.json */
if (fs.existsSync(path.join(ROOT, 'content', 'xuekao_map.json'))) {
  const xm = JSON.parse(fs.readFileSync(path.join(ROOT, 'content', 'xuekao_map.json'), 'utf8'));
  xm.chapters.forEach((c) => c.points.forEach((p) => (p.questions || []).forEach((q) => add('xuekao', q.id, q.stem, q)))));
}

const missing = [];
const broken = [];
groups.forEach((g) => {
  if (figRef(g.stem) && !g.imgs.length) missing.push(g);
  g.imgs.forEach((src) => { if (!exists(src)) broken.push(Object.assign({ src }, g)); });
});

const byGroup = {};
groups.forEach((g) => { byGroup[g.group] = (byGroup[g.group] || 0) + 1; });
const report = {
  totalQuestions: groups.length,
  byGroup,
  citeNoImage: missing.length,
  missingByGroup: missing.reduce((a, g) => { a[g.group] = (a[g.group] || 0) + 1; return a; }, {}),
  brokenImageRefs: broken.length,
  missing: missing.slice(0, 300),
  broken: broken.slice(0, 300),
};
const out = path.join(ROOT, 'tmp', 'all_question_image_audit.json');
fs.writeFileSync(out, JSON.stringify(report, null, 2), 'utf8');
console.log('题库总量', report.totalQuestions, byGroup);
console.log('题干指向图但无配图', report.citeNoImage, report.missingByGroup);
console.log('引用图片但文件缺失', report.brokenImageRefs);
console.log('样本：');
missing.slice(0, 25).forEach((g) => console.log('MISS', g.group, g.id, '|', g.stem.slice(0, 70)));
broken.slice(0, 25).forEach((g) => console.log('BROKEN', g.group, g.id, '|', g.src));
console.log('报告：', out);
