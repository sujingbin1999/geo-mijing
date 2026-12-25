#!/usr/bin/env node
/**
 * verify_evidence.js —— 学习效果实证指标（evidence.js + /api/evidence）自动化验收
 *
 * 用法：node scripts/verify_evidence.js
 * 覆盖：
 *   1. 样本 < 30 份：只返回占位符（不编造）
 *   2. 样本 ≥ 30 份：混淆矩阵 / CFR / 预警召回按口径 v1 真实计算，数值可手算复核
 *   3. /api/evidence 接口在无样本时返回占位、字段结构与教师端面板兼容
 */
'use strict';
const http = require('node:http');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const net = require('node:net');
const { spawn } = require('node:child_process');

const ROOT = path.resolve(__dirname, '..');
const EV = require(path.join(ROOT, 'evidence.js'));

let passed = 0, failed = 0;
function T(name, cond, detail) {
  console.log((cond ? '  ✅ ' : '  ❌ ') + '[' + (cond ? 'PASS' : 'FAIL') + '] ' + name + (detail ? '  —— ' + detail : ''));
  if (cond) passed++; else failed++;
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
function req(port, method, p, body) {
  return new Promise((resolve, reject) => {
    const data = body == null ? null : Buffer.from(JSON.stringify(body), 'utf8');
    const h = {};
    if (data) { h['Content-Type'] = 'application/json; charset=utf-8'; h['Content-Length'] = data.length; }
    const r = http.request({ host: '127.0.0.1', port, method, path: p, headers: h }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8');
        let json = null; try { json = JSON.parse(text); } catch (e) { /* ignore */ }
        resolve({ status: res.statusCode, text, json });
      });
    });
    r.on('error', reject);
    if (data) r.write(data);
    r.end();
  });
}
function getFreePort() {
  return new Promise((resolve, reject) => {
    const s = net.createServer();
    s.on('error', reject);
    s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => resolve(p)); });
  });
}
async function waitUp(port, child) {
  for (let i = 0; i < 100; i++) {
    if (child.exitCode != null) break;
    try { const r = await req(port, 'GET', '/api/ping'); if (r.status === 200 && r.json && r.json.ok) return r.json; } catch (e) { /* retry */ }
    await sleep(150);
  }
  throw new Error('服务未能启动：\n' + (child._log || '').slice(-2500));
}

/** 构造合成样本（仅用于测试计算口径，绝不写入正式数据） */
function synth(n, fn) {
  const out = [];
  for (let i = 0; i < n; i++) out.push(Object.assign({ sid: 'S' + i, teacherFinal: true, reviewedAt: 1, isFiller: false, needReview: true, score: 45, adjusted: 45 }, fn(i)));
  return out;
}

(async function main() {
  console.log('\n▶ 1. 未达标（<30 份）：只返回占位符');
  const empty = EV.compute([]);
  T('1a 0 份样本 → ready=false，sampleN=0，target 含 30', empty.ready === false && empty.sampleN === 0 && /30/.test(empty.target));
  T('1b 三项指标均为占位符文本，不含任何数字结论', ['confusionMatrix', 'cfr', 'recall'].every((k) => /待/.test(empty.metrics[k].placeholder) && empty.metrics[k].data === undefined), empty.metrics.cfr.placeholder);
  const few = EV.compute(synth(29, () => ({})));
  T('1c 29 份仍为占位（阈值 30）', few.ready === false && few.sampleN === 29);
  T('1d 三条底线与研究依据字段齐全', !!(empty.boundaries.noFabrication && empty.boundaries.teacherFinal && empty.boundaries.privacy) && empty.sources.length >= 5);
  const noFinal = EV.compute([{ score: 40, adjusted: 80 }, { score: 40, adjusted: 80, teacherFinal: false }]);
  T('1e 未终审（无 teacherFinal）的记录不计入样本', noFinal.sampleN === 0);

  console.log('\n▶ 2. 达标（≥30 份）：三项指标按口径 v1 真实计算');
  /* 设计 30 份样本：
     · 20 份初判不合格(40)：其中 10 份套话(isFiller) → 6 份终审翻合格(65)、4 份维持 40；
       10 份非套话 → 2 份终审翻合格(65)、8 份维持 40。
     · 10 份初判合格(70)：终审全部维持 70。
     预期：TP=10 FP=0 FN=8 TN=12；一致率 22/30=73%；改判 8 份，全部为合格性翻转；
           CFR：套话翻转 6/10=60%，对照（非套话 20 份）2/20=10%，差 50 个百分点；
           应改判 = |Δ|>=10 或翻转 → 8 份；8 份均 needReview → 召回 100%。 */
  const samples = [].concat(
    synth(10, (i) => (i < 6 ? { score: 40, adjusted: 65, isFiller: true } : { score: 40, adjusted: 40, isFiller: true })),
    synth(10, (i) => (i < 2 ? { score: 40, adjusted: 65 } : { score: 40, adjusted: 40 })),
    synth(10, () => ({ score: 70, adjusted: 70, needReview: false }))
  );
  const r = EV.compute(samples);
  T('2a 30 份样本 → ready=true，sampleN=30', r.ready === true && r.sampleN === 30);
  const cm = r.metrics.confusionMatrix.data;
  T('2b 混淆矩阵 TP=10 FP=0 FN=8 TN=12', cm.tp === 10 && cm.fp === 0 && cm.fn === 8 && cm.tn === 12, JSON.stringify(cm));
  T('2c 一致率 73%，改判 8 份，合格性翻转 8 份', cm.accuracy === 73 && cm.changed === 8 && cm.flip === 8);
  const cfr = r.metrics.cfr.data;
  T('2d CFR：套话翻转 60%（6/10），对照 10%（2/20），差值 50', cfr.cfr === 60 && cfr.control === 10 && cfr.delta === 50 && cfr.fillerFlip === 6 && cfr.nonFlip === 2 && cfr.nonFillerN === 20, JSON.stringify(cfr));
  const rc = r.metrics.recall.data;
  T('2e 预警召回：应改判 8 份全部命中 → 100%', rc.shouldChange === 8 && rc.hit === 8 && rc.recall === 100, JSON.stringify(rc));
  T('2f 教师端面板兼容字段：placeholder 为结论摘要、note 为口径说明', /一致率/.test(r.metrics.confusionMatrix.placeholder) && /TP 10/.test(r.metrics.confusionMatrix.note) && /套话翻转率 60%/.test(r.metrics.cfr.placeholder));
  T('2g 边界情况：全对样本不出现除零（无应改判样本时 recall 给出说明）', (() => { const x = EV.compute(synth(30, () => ({ score: 70, adjusted: 70 }))); return x.metrics.recall.data.recall === null && /暂不计算/.test(x.metrics.recall.placeholder); })());
  T('2h 边界情况：无套话样本时 CFR 不报错', (() => { const x = EV.compute(synth(30, () => ({ score: 50, adjusted: 50 }))); return x.metrics.cfr.data.fillerN === 0 && /不足/.test(x.metrics.cfr.placeholder); })());

  console.log('\n▶ 3. /api/evidence 接口冒烟（临时数据目录）');
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'geo-evidence-'));
  const dataDir = path.join(tmpRoot, 'data');
  fs.mkdirSync(dataDir, { recursive: true });
  const rosterFile = path.join(tmpRoot, 'roster.json');
  fs.writeFileSync(rosterFile, JSON.stringify({ classes: { '测试班': [['90001', '张三']] } }), 'utf8');
  const port = await getFreePort();
  const child = spawn(process.execPath, [path.join(ROOT, 'server.js')], {
    cwd: ROOT,
    env: Object.assign({}, process.env, { PORT: String(port), GEO_DATA_DIR: dataDir, GEO_ROSTER: rosterFile, TEACHER_TOKEN: 'evi-test-token', SECRET: 'evi-verify-secret' }),
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  child._log = '';
  child.stdout.on('data', (b) => { child._log += b; });
  child.stderr.on('data', (b) => { child._log += b; });
  let exitCode = 0;
  try {
    await waitUp(port, child);
    const ev = await req(port, 'GET', '/api/evidence?token=evi-test-token');
    T('3a GET /api/evidence → ok，ready=false，占位三指标', ev.json && ev.json.ok === true && ev.json.ready === false && ev.json.metrics && ev.json.metrics.confusionMatrix && ev.json.metrics.cfr && ev.json.metrics.recall, ev.json && ev.json.metrics && ev.json.metrics.confusionMatrix.placeholder);
    T('3b 未授权（无教师口令）仍为只读占位，不含敏感明细', ev.json && ev.json.sampleN === 0 && !ev.json.samples);
  } catch (e) {
    console.error('\n⛔ 验收异常：' + (e && e.stack || e));
    failed++;
  } finally {
    try { child.kill('SIGTERM'); } catch (e) { /* ignore */ }
    await sleep(200);
    try { fs.rmSync(tmpRoot, { recursive: true, force: true }); } catch (e) { /* ignore */ }
  }

  console.log('\n════════════════════════════════════════');
  console.log(`实证指标验收：PASS ${passed} 项，FAIL ${failed} 项`);
  console.log('════════════════════════════════════════');
  if (failed > 0) exitCode = 1;
  process.exit(exitCode);
})();
