#!/usr/bin/env node
/**
 * verify_adaptive.js —— IRT 难度自适应（irt.js + /api/adaptive）自动化验收
 *
 * 用法：node scripts/verify_adaptive.js
 * 规则：独立端口 + 临时数据目录（GEO_DATA_DIR）+ 临时名单（GEO_ROSTER），绝不触碰正式 data/。
 */
'use strict';
const http = require('node:http');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const net = require('node:net');
const { spawn } = require('node:child_process');

const ROOT = path.resolve(__dirname, '..');
const IRT = require(path.join(ROOT, 'irt.js'));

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
        let json = null;
        try { json = JSON.parse(text); } catch (e) { /* ignore */ }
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

(async function main() {
  console.log('\n▶ 1. irt.js 纯函数单测');
  const p3 = IRT.itemParams({ difficulty: 3, discrimination: 0.5 });
  const p5 = IRT.itemParams({ difficulty: 5, discrimination: 0.7 });
  const p2 = IRT.itemParams({ difficulty: 2, discrimination: 0.42 });
  T('1a 难度 3 档 → b=0，区分度 0.5 → a=1.3', p3.b === 0 && p3.a === 1.3, JSON.stringify(p3));
  T('1b 难度映射单调：d2<b 0<d3<d4<d5', p2.b === -0.75 && p5.b === 1.5 && p2.a < p3.a && p3.a < p5.a, `a=${p2.a}/${p3.a}/${p5.a}`);
  T('1c prob(θ=b)=0.5 且随 θ 单调递增', Math.abs(IRT.prob(0, p3) - 0.5) < 1e-9 && IRT.prob(-1, p3) < IRT.prob(0, p3) && IRT.prob(1, p3) > IRT.prob(0, p3));

  const e0 = IRT.estimateAbility([]);
  T('2a 无作答记录 → θ=0，SE=1', e0.theta === 0 && e0.se === 1 && e0.n === 0);
  const hard = { a: p5.a, b: p5.b };
  const easy = { a: p2.a, b: p2.b };
  const allRight = IRT.estimateAbility([{ a: hard.a, b: hard.b, correct: true }, { a: hard.a, b: hard.b, correct: true }, { a: p3.a, b: p3.b, correct: true }]);
  const allWrong = IRT.estimateAbility([{ a: easy.a, b: easy.b, correct: false }, { a: easy.a, b: easy.b, correct: false }, { a: p3.a, b: p3.b, correct: false }]);
  T('2b 连对难题 → θ 显著上升（>0.8）', allRight.theta > 0.8, 'theta=' + allRight.theta);
  T('2c 连错易题 → θ 显著下降（<-0.8）', allWrong.theta < -0.8, 'theta=' + allWrong.theta);
  const mixed = IRT.estimateAbility([{ a: p3.a, b: p3.b, correct: true }, { a: p3.a, b: p3.b, correct: false }]);
  T('2d 一对一错 → θ 接近 0', Math.abs(mixed.theta) < 0.25, 'theta=' + mixed.theta);
  T('2e 作答越多 SE 越小（不确定度下降）', allRight.se < e0.se && mixed.se < e0.se, `se=${mixed.se}/${allRight.se}`);

  const cands = [
    { id: 'e1', a: 1.3, b: -1.5 }, { id: 'e2', a: 1.3, b: -0.75 }, { id: 'm1', a: 1.3, b: 0 },
    { id: 'h1', a: 1.3, b: 0.75 }, { id: 'h2', a: 1.3, b: 1.5 },
  ];
  const pick = IRT.selectNext(cands, 0);
  T('3a θ=0 时优先选「答对概率接近 0.7」的题（b≈-0.75）', pick && pick.id === 'e2' && Math.abs(pick.p - 0.727) < 0.02, JSON.stringify(pick));
  const pickHigh = IRT.selectNext(cands, 1.5);
  T('3b 高能力 θ=1.5 → 题目明显变难', pickHigh && (pickHigh.id === 'h2' || pickHigh.id === 'h1') && pickHigh.p >= 0.4, JSON.stringify(pickHigh));
  const pickLow = IRT.selectNext(cands, -1.5);
  T('3c 低能力 θ=-1.5 → 题目明显变易', pickLow && pickLow.id === 'e1', JSON.stringify(pickLow));
  const pickEx = IRT.selectNext(cands, 0, { exclude: ['e2'] });
  T('3d exclude 生效：排除 e2 后不再选它', pickEx && pickEx.id !== 'e2', JSON.stringify(pickEx));
  const set = IRT.selectSet(cands, 0, 4);
  T('3e selectSet 不重复且按上限截断', set.length === 4 && new Set(set.map((x) => x.id)).size === 4, set.map((x) => x.id).join(','));
  T('3f abilityLabel 四档分界', IRT.abilityLabel(-1.2).code === 'L1' && IRT.abilityLabel(-0.5).code === 'L2' && IRT.abilityLabel(0.5).code === 'L3' && IRT.abilityLabel(1.2).code === 'L4');

  console.log('\n▶ 2. /api/adaptive 接口冒烟（临时数据目录 + 临时名单）');
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'geo-adaptive-'));
  const dataDir = path.join(tmpRoot, 'data');
  fs.mkdirSync(dataDir, { recursive: true });
  const rosterFile = path.join(tmpRoot, 'roster.json');
  fs.writeFileSync(rosterFile, JSON.stringify({ classes: { '测试班': [['90001', '张三'], ['90002', '李四']] } }), 'utf8');

  const port = await getFreePort();
  const child = spawn(process.execPath, [path.join(ROOT, 'server.js')], {
    cwd: ROOT,
    env: Object.assign({}, process.env, {
      PORT: String(port), GEO_DATA_DIR: dataDir, GEO_ROSTER: rosterFile,
      TEACHER_TOKEN: 'adaptive-test-token', SECRET: 'adaptive-verify-secret',
    }),
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  child._log = '';
  child.stdout.on('data', (b) => { child._log += b; });
  child.stderr.on('data', (b) => { child._log += b; });

  let exitCode = 0;
  try {
    await waitUp(port, child);
    const login = await req(port, 'POST', '/api/login', { sid: '90001', name: '张三' });
    T('2a 学生登录成功', login.json && login.json.ok === true && !!login.json.tk);
    const sid = '90001', tk = login.json.tk;

    const g1 = await req(port, 'GET', `/api/adaptive?limit=5&sid=${sid}&tk=${tk}`);
    const items = (g1.json && g1.json.items) || [];
    T('2b GET /api/adaptive 返回 5 道题，θ 初始为 0', g1.json && g1.json.ok === true && items.length === 5 && g1.json.theta === 0, `theta=${g1.json && g1.json.theta} pool=${g1.json && g1.json.pool}`);
    T('2c 下发的题目不含答案字段（ans），含题干/选项/难度/答对概率', items.every((x) => x.stem && Array.isArray(x.opts) && x.opts.length >= 2 && x.ans === undefined && x.difficulty >= 1 && x.p > 0 && x.p < 1), items[0] && JSON.stringify({ id: items[0].id, d: items[0].difficulty, p: items[0].p }));
    T('2d 题目的预估答对概率落在合理区间（0.4—0.95）', items.every((x) => x.p >= 0.4 && x.p <= 0.95), items.map((x) => x.p).join(','));

    const q1 = items[0];
    const wrongPick = [0, 1, 2, 3, 4]; /* 选项数 ≤5，多选 5 项必错，保证确定性答错 */
    const a1 = await req(port, 'POST', '/api/adaptive/answer', { sid, tk, lesson: q1.lesson, qid: q1.id, picked: wrongPick });
    T('2e 答错 → 返回正确答案与能力值下降', a1.json && a1.json.ok === true && a1.json.correct === false && Array.isArray(a1.json.ans) && a1.json.theta < 0 && a1.json.delta < 0, `theta=${a1.json && a1.json.theta} delta=${a1.json && a1.json.delta}`);
    const q2 = items[1];
    const a2 = await req(port, 'POST', '/api/adaptive/answer', { sid, tk, lesson: q2.lesson, qid: q2.id, picked: [0] });
    T('2f 再次作答 → 作答计数 n=2，接口正常', a2.json && a2.json.ok === true && a2.json.n === 2, `n=${a2.json && a2.json.n} theta=${a2.json && a2.json.theta}`);

    const g2 = await req(port, 'GET', `/api/adaptive?limit=3&sid=${sid}&tk=${tk}`);
    const ids2 = ((g2.json && g2.json.items) || []).map((x) => x.id);
    T('2g 重新选题排除最近做过的题', g2.json && g2.json.ok === true && ids2.indexOf(q1.id) < 0 && ids2.indexOf(q2.id) < 0, ids2.join(','));

    const bad = await req(port, 'GET', '/api/adaptive?sid=90001&tk=deadbeef');
    T('2h 无效令牌 → 401', bad.status === 401 && bad.json && bad.json.ok === false);
    const pg = await req(port, 'GET', '/adaptive');
    T('2i /adaptive 页面 HTTP 200 且含页面标题', pg.status === 200 && pg.text.indexOf('难度自适应练习') >= 0);
    const hb = await req(port, 'GET', '/hub');
    T('2j 学习中心含自适应练习入口', hb.status === 200 && hb.text.indexOf('/adaptive') >= 0);
  } catch (e) {
    console.error('\n⛔ 验收异常：' + (e && e.stack || e));
    failed++;
  } finally {
    try { child.kill('SIGTERM'); } catch (e) { /* ignore */ }
    await sleep(200);
    try { fs.rmSync(tmpRoot, { recursive: true, force: true }); } catch (e) { /* ignore */ }
  }

  console.log('\n════════════════════════════════════════');
  console.log(`自适应验收：PASS ${passed} 项，FAIL ${failed} 项`);
  console.log('════════════════════════════════════════');
  if (failed > 0) exitCode = 1;
  process.exit(exitCode);
})();
