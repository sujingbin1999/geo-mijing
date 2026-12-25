'use strict';
/**
 * ladder_report.js · P1-5 分层题覆盖报告
 * 统计每个知识点在三个层次上的题量：l1 基础 / l2 提升 / l5 拓展（终考）
 * 输出覆盖率和缺口清单，作为补题依据。
 */
const path = require('node:path');
const K = require('../knowledge.js');
K.buildIndex(path.join(__dirname, '..', 'lessons'));

const lessons = K.listLessons();
let kpTotal = 0, kpFull = 0, qTotal = 0;
const gaps = [];
const byLesson = [];

lessons.forEach((L) => {
  let l1 = 0, l2 = 0, l5 = 0;
  L.kps.forEach((k) => {
    const c = { l1: 0, l2: 0, l5: 0 };
    L.qs.forEach((q) => { if (q.kp === k.k && c[q.stage] !== undefined) c[q.stage]++; });
    kpTotal++;
    if (c.l1 && c.l2 && c.l5) kpFull++;
    else gaps.push({ lesson: L.no, kp: k.k, t: k.t, l1: c.l1, l2: c.l2, l5: c.l5 });
  });
  L.qs.forEach((q) => { qTotal++; if (q.stage === 'l1') l1++; else if (q.stage === 'l2') l2++; else l5++; });
  byLesson.push({ no: L.no, title: L.title, kps: L.kps.length, l1, l2, l5 });
});

console.log('=== 分层题覆盖报告 ===');
console.log('课时 ' + lessons.length + ' 个 ｜ 知识点 ' + kpTotal + ' 个 ｜ 题目 ' + qTotal + ' 道');
console.log('三层齐全的知识点：' + kpFull + ' / ' + kpTotal + '（' + Math.round(kpFull / kpTotal * 100) + '%）\n');
console.log('课时\t\t知识点\t基础l1\t提升l2\t拓展l5');
byLesson.forEach((x) => {
  console.log((x.no + ' ' + x.title).slice(0, 22).padEnd(24) + '\t' + x.kps + '\t' + x.l1 + '\t' + x.l2 + '\t' + x.l5);
});
if (gaps.length) {
  console.log('\n=== 缺口清单（按课时） ===');
  gaps.forEach((g) => console.log(g.lesson + ' ' + g.kp + ' ' + g.t.slice(0, 26) + '  → l1:' + g.l1 + ' l2:' + g.l2 + ' l5:' + g.l5));
}

/* 题型结构：把生成型题（解释 / 材料 / 读图）计入总题量 */
const fs = require('node:fs');
let open = 0;
try {
  open = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'content', 'open_bank.json'), 'utf8')).items.length;
} catch (e) { open = 0; }
const singles = lessons.reduce((n, L) => n + L.qs.filter((q) => q.kind === 'single').length, 0);
console.log('\n=== 题型结构 ===');
console.log('选择/综合题 ' + qTotal + ' 道 ｜ 生成型开放题 ' + open + ' 道 ｜ 合计 ' + (qTotal + open) + ' 道');
console.log('单选题占比 ' + Math.round(singles / (qTotal + open) * 1000) / 10 + '%（目标 ≤75%）');
