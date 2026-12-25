'use strict';
/**
 * evidence.js —— 学习效果实证指标计算（只统计教师终审过的真实样本，不编造）
 *
 * 输入：MEM.open 中 teacherFinal === true 的记录数组（教师已终审签字的开放题/图表题作答）。
 * 输出：与 /api/evidence 完全兼容的对象；样本数 < 30 时只返回占位符与口径说明。
 *
 * 三条底线（不可违反）：
 *   1. 不编造：样本数未达 30 份前一律占位，绝不用英文基准或估计值代替。
 *   2. 教师终审：样本必须带 teacherFinal / reviewedAt / adjusted。
 *   3. 脱敏：只做聚合统计；对外导出由 scripts/evidence_export.js 编码为 S01—S50。
 *
 * 指标口径 v1（如实写在 note 里，可随真实采样调整并在文档中注明版本）：
 *   ① 初判 × 终审 合格性混淆矩阵：正类 = 合格（≥60 分）
 *        TP 初判合格且终审合格 / FP 初判合格终审不合格 / FN 初判不合格终审合格 / TN 均不合格
 *   ② 要点翻转率 CFR（套话翻转）：
 *        套话命中样本（isFiller=true）中，教师终审把「初判不合格」翻成「合格」的比例；
 *        与「非套话样本」的同类翻转率对照，差值即套话诱发的翻转差。
 *   ③ 三模型预警召回（recall）：
 *        应改判样本 = 终审改动 ≥10 分 或 合格性发生翻转；
 *        召回 = 其中被机器标出（needReview 或 三模型分歧 divergent）的比例；精确率同理。
 */
const READY_N = 30;

const SOURCES = [
  'Tian et al. (LAK 2027) — 人工 κ=0.479，25/27 分歧集中于单一边界',
  'Kwako et al. (AIME-Con 2026) — 双智能体细则迭代 QWK 0.517→0.716',
  'RITE / EduR²Bench — 干扰词诱发 CFR，地球科学最脆弱',
  'NTU Inside the Scorer — 总分相关高≠各维度独立控制',
  'Jauhiainen et al. (JGHE 2026) — RAG + temperature=0 + 语言敏感性',
];

const BOUNDARIES = {
  noFabrication: '未完成真实采样前，所有指标仅占位，严禁拿英文基准替代浙江选考结果。',
  teacherFinal: 'AI 仅预警/初筛/细则建议；正式评分与学情定性须教师终审签字。',
  privacy: '外发分析前清除姓名/学号并编码为 S01—S50；中文提示词须本地样本复测。',
};

function pct(n, d) { return d > 0 ? Math.round((n / d) * 100) : null; }

function placeholders(sampleN, target) {
  return {
    confusionMatrix: { placeholder: '待采集 ≥30 份真实作答后生成', note: '初判 × 终审 合格性混淆矩阵（Tian 等：25/27 分歧集中于单一边界）' },
    cfr: { placeholder: '待采样后计算', note: '要点翻转率 CFR：套话命中样本的合格性翻转率 vs 非套话对照' },
    recall: { placeholder: '待采样后计算', note: '三模型分歧预警召回：应改判样本被机器标出的比例' },
  };
}

/**
 * @param {Array<object>} records MEM.open 记录
 * @param {{readyN?:number}} [opts]
 */
function compute(records, opts) {
  const readyN = (opts && Number(opts.readyN)) || READY_N;
  const all = Array.isArray(records) ? records.filter((r) => r && r.teacherFinal && typeof r.adjusted === 'number') : [];
  const N = all.length;
  const base = {
    ok: true,
    ready: N >= readyN,
    sampleN: N,
    target: readyN + '—50',
    metricVersion: 'v1（口径见 docs/EVIDENCE.md）',
    boundaries: BOUNDARIES,
    sources: SOURCES,
  };
  if (N < readyN) return Object.assign(base, { metrics: placeholders(N, readyN) });

  /* ① 初判 × 终审 合格性混淆矩阵（正类 = 合格） */
  let tp = 0, fp = 0, fn = 0, tn = 0;
  let changed = 0, flip = 0, diffSum = 0;
  all.forEach((r) => {
    const mPass = Number(r.score) >= 60;
    const tPass = Number(r.adjusted) >= 60;
    if (mPass && tPass) tp++;
    else if (mPass && !tPass) fp++;
    else if (!mPass && tPass) fn++;
    else tn++;
    const diff = Math.abs(Number(r.adjusted) - Number(r.score));
    diffSum += diff;
    if (diff >= 1) changed++;
    if (mPass !== tPass) flip++;
  });
  const acc = pct(tp + tn, N);
  const confusionMatrix = {
    placeholder: '初判合格率 ' + pct(tp + fp, N) + '% · 终审合格率 ' + pct(tp + fn, N) + '% · 一致率 ' + acc + '%',
    note: 'TP ' + tp + ' / FP ' + fp + ' / FN ' + fn + ' / TN ' + tn + '（n=' + N + '，改判 ' + changed + ' 份，其中合格性翻转 ' + flip + ' 份，平均改幅 ' + (changed ? (diffSum / N).toFixed(1) : '0') + ' 分）',
    data: { n: N, tp, fp, fn, tn, accuracy: acc, changed, flip, meanAbsDiff: changed ? Math.round((diffSum / N) * 10) / 10 : 0 },
  };

  /* ② CFR：套话样本的合格性翻转率 vs 非套话对照 */
  const filler = all.filter((r) => r.isFiller === true);
  const nonFiller = all.filter((r) => r.isFiller !== true);
  const fillerFlip = filler.filter((r) => Number(r.score) < 60 && Number(r.adjusted) >= 60).length;
  const nonFlip = nonFiller.filter((r) => Number(r.score) < 60 && Number(r.adjusted) >= 60).length;
  const cfrVal = pct(fillerFlip, filler.length);
  const nonVal = pct(nonFlip, nonFiller.length);
  const cfr = {
    placeholder: cfrVal == null ? '套话样本不足，暂不计算' : '套话翻转率 ' + cfrVal + '%（对照 ' + (nonVal == null ? '—' : nonVal + '%') + '）',
    note: '套话命中 ' + filler.length + ' 份，其中初判不合格但终审合格 ' + fillerFlip + ' 份；非套话 ' + nonFiller.length + ' 份，同类翻转 ' + nonFlip + ' 份' + (cfrVal != null && nonVal != null ? '，差值 ' + (cfrVal - nonVal) + ' 个百分点' : ''),
    data: { fillerN: filler.length, fillerFlip, nonFillerN: nonFiller.length, nonFlip, cfr: cfrVal, control: nonVal, delta: (cfrVal != null && nonVal != null) ? cfrVal - nonVal : null },
  };

  /* ③ 预警召回：应改判样本被机器标出的比例 */
  const shouldChange = all.filter((r) => Math.abs(Number(r.adjusted) - Number(r.score)) >= 10 || (Number(r.score) >= 60) !== (Number(r.adjusted) >= 60));
  const flagged = all.filter((r) => r.needReview === true || (r.guard && r.guard.divergent === true));
  const hit = shouldChange.filter((r) => r.needReview === true || (r.guard && r.guard.divergent === true)).length;
  const recallVal = pct(hit, shouldChange.length);
  const guardSamples = all.filter((r) => r.guard && typeof r.guard.spread === 'number').length;
  const recall = {
    placeholder: recallVal == null ? '无应改判样本，暂不计算' : '预警召回 ' + recallVal + '%（' + hit + '/' + shouldChange.length + '）',
    note: '应改判 ' + shouldChange.length + ' 份（改幅≥10 分或合格性翻转），被机器标出 ' + hit + ' 份；全部样本中带三模型分歧数据 ' + guardSamples + ' 份（' + (guardSamples ? '来自 DISAGREE_GUARD=1 的练习端样本' : '未开启三模型分歧预警，召回仅由规则初判贡献') + '）',
    data: { shouldChange: shouldChange.length, hit, recall: recallVal, flaggedTotal: flagged.length, guardSamples },
  };

  return Object.assign(base, { metrics: { confusionMatrix, cfr, recall } });
}

module.exports = { READY_N, compute, SOURCES, BOUNDARIES };
