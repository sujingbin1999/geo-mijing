#!/usr/bin/env node
/**
 * evidence_export.js —— 导出脱敏实证样本（S01—S50）并计算实证指标
 *
 * 用法：
 *   node scripts/evidence_export.js                      # 读 data/geo.db（或 data/open.json），输出到 tmp/evidence_export.json
 *   node scripts/evidence_export.js --data <dir> --out <file>
 *
 * 规则：
 *   · 只导出教师已终审（teacherFinal=true）的记录；
 *   · 学号/姓名/班级全部剥离，按时间顺序编码为 S01、S02…；
 *   · 指标口径与 /api/evidence 完全一致（evidence.js），样本 < 30 份时只给占位。
 *   · 导出文件仍含学生作答原文，属敏感数据：默认写到 tmp/ 且不入库、不外发，外发前请再人工复核。
 */
'use strict';
const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.resolve(__dirname, '..');
const args = process.argv.slice(2);
function arg(name, dflt) {
  const i = args.indexOf('--' + name);
  return i >= 0 && args[i + 1] ? args[i + 1] : dflt;
}
const DATA_DIR = arg('data', path.join(ROOT, 'data'));
const OUT = arg('out', path.join(ROOT, 'tmp', 'evidence_export.json'));

function loadOpenRecords() {
  /* 优先 SQLite（与线上一致），失败退回 JSON */
  try {
    const sqlite = require(path.join(ROOT, 'store_sqlite.js'));
    const r = sqlite.init(path.join(DATA_DIR, 'geo.db'));
    if (r && r.ok) {
      const all = sqlite.loadAll('open');
      if (all && Object.keys(all).length) return Object.values(all);
    }
  } catch (e) { /* fallthrough */ }
  try {
    const j = JSON.parse(fs.readFileSync(path.join(DATA_DIR, 'open.json'), 'utf8'));
    return Object.values(j || {});
  } catch (e) { return []; }
}

function main() {
  const EV = require(path.join(ROOT, 'evidence.js'));
  const all = loadOpenRecords();
  const finals = all.filter((r) => r && r.teacherFinal && typeof r.adjusted === 'number')
    .sort((a, b) => (a.reviewedAt || 0) - (b.reviewedAt || 0));
  const code = (i) => 'S' + String(i + 1).padStart(2, '0');
  const samples = finals.map((r, i) => ({
    code: code(i),
    lesson: r.lesson || '', kp: r.kp || '', qid: r.id || '',
    text: r.text || '',
    score: r.score, adjusted: r.adjusted,
    isFiller: !!r.isFiller, needReview: !!r.needReview,
    dims: r.dims || null,
    boundaries: r.boundaries || [],
    adoptedBoundaries: r.adoptedBoundaries || [],
    guard: r.guard ? { spread: r.guard.spread, divergent: !!r.guard.divergent, threshold: r.guard.threshold } : null,
    ts: r.ts || null, reviewedAt: r.reviewedAt || null,
  }));
  const metrics = EV.compute(finals);
  const out = { generatedAt: new Date().toISOString(), note: '脱敏样本：仅保留 S 编号，不含学号/姓名/班级；作答原文属敏感数据，勿公开', sampleN: samples.length, ready: metrics.ready, metricVersion: metrics.metricVersion, metrics: metrics.metrics, boundaries: metrics.boundaries, sources: metrics.sources, samples };
  fs.mkdirSync(path.dirname(OUT), { recursive: true });
  fs.writeFileSync(OUT, JSON.stringify(out, null, 1), 'utf8');

  console.log('[evidence] 已终审样本：' + samples.length + ' 份 → ' + OUT);
  console.log('[evidence] 指标就绪：' + (metrics.ready ? '是（口径 ' + metrics.metricVersion + '）' : '否（<30 份，仅占位）'));
  Object.keys(metrics.metrics).forEach((k) => {
    console.log('  · ' + k + '：' + metrics.metrics[k].placeholder);
    console.log('    ' + metrics.metrics[k].note);
  });
  if (finals.length > 0 && finals.length < EV.READY_N) {
    console.log('[evidence] 还差 ' + (EV.READY_N - finals.length) + ' 份教师终审样本达到 30 份门槛；继续在练习端用开放题/图表题收集，教师端「开放题复核」逐份终审即可。');
  }
}

main();
