#!/usr/bin/env node
/* 填空式试卷专项验收：
   每份试卷 2 道填空大题 / 每道 3 小题 / 逐空作答 / 每空 2 分 / 全卷 100 分；
   /api/exam/paper 绝不下发 accept/label 答案；全对逐空提交得满分，全空得 0 分。
   用法：node scripts/verify_exam_fill.js
*/
'use strict';
const fs = require('fs');
const os = require('os');
const path = require('path');
const cp = require('child_process');
const ROOT = path.join(__dirname, '..');
const EXAM_DIR = path.join(ROOT, 'content', 'exam');
const IDS = ['u1', 'u2', 'u4', 'u5', 'u12', 'uf1', 'uf2'];
let pass = 0, fail = 0;
function T(name, ok, info) {
  if (ok) { pass++; console.log('  ✅ [PASS] ' + name + (info ? '  —— ' + info : '')); }
  else { fail++; console.log('  ❌ [FAIL] ' + name + (info ? '  —— ' + info : '')); }
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function getFreePort() {
  const net = require('net');
  return new Promise((resolve) => {
    const s = net.createServer();
    s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => resolve(p)); });
  });
}
async function req(port, method, p, body) {
  const r = await fetch('http://127.0.0.1:' + port + p, {
    method, headers: body ? { 'Content-Type': 'application/json' } : {},
    body: body ? JSON.stringify(body) : undefined,
  });
  return { status: r.status, json: await r.json() };
}

(async function main() {
  console.log('▶ 1. 静态数据约束（7 份试卷）');
  const rawMap = {};
  IDS.forEach((id) => {
    const j = JSON.parse(fs.readFileSync(path.join(EXAM_DIR, id + '.json'), 'utf8'));
    rawMap[id] = j;
    const parts = j.big.parts || [];
    const subs = parts.reduce((s, p) => s + (p.subs || []).length, 0);
    const blanks = parts.reduce((s, p) => s + (p.subs || []).reduce((a, x) => a + (x.blanks || []).length, 0), 0);
    const full = j.choice.length * (j.choicePoint || 4) + parts.reduce((s, p) => s + (p.score || 0), 0);
    const stemOk = parts.every((p) => (p.subs || []).every((s) =>
      (s.stem.match(/_+/g) || []).length === (s.blanks || []).length));
    const acceptOk = parts.every((p) => (p.subs || []).every((s) =>
      (s.blanks || []).every((b) => Array.isArray(b.accept) && b.accept.length > 0 && b.w === 2)));
    const askCount = parts.reduce((s, p) => s + (p.subs || []).reduce((a, x) => a + (x.stem.match(/分析|说明|简述|试从|原因|过程/g) || []).length, 0), 0);
    T(id + ' 结构合规：2 道大题 / 3 小题每道 / 10 空每道 / 100 分 / 空数对齐 / 每空有 accept·2 分',
      parts.length === 2 && subs === 6 && blanks === 20 && full === 100 && stemOk && acceptOk,
      `大题=${parts.length} 小题=${subs} 空=${blanks} 分=${full} 问答词=${askCount}`);
  });

  console.log('\n▶ 2. 服务端下发与判分（端到端）');
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'exam-fill-'));
  fs.mkdirSync(path.join(tmp, 'private'), { recursive: true });
  fs.copyFileSync(path.join(ROOT, 'data/private/roster.example.json'), path.join(tmp, 'private/roster.example.json'));
  const port = await getFreePort();
  const srv = cp.spawn(process.execPath, ['server.js'], {
    cwd: ROOT, env: { ...process.env, PORT: String(port), GEO_DATA_DIR: tmp, DEMO_MODE: '1' },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  try {
    let h = null;
    for (let i = 0; i < 80; i++) {
      try { const r = await req(port, 'GET', '/api/health'); if (r.status === 200) { h = r.json; break; } } catch (e) {}
      await sleep(100);
    }
    T('DEMO_MODE 服务启动并返回示例账号', !!(h && h.demo && h.demoAccount), h && h.demoAccount ? h.demoAccount.sid : 'none');
    const acc = h.demoAccount;
    const login = await req(port, 'POST', '/api/login', { sid: acc.sid, name: acc.name });
    T('示例账号登录成功', login.json && login.json.ok === true && !!login.json.tk);

    let noLeak = true, allFull = true, allZero = true;
    for (const id of IDS) {
      const pub = await req(port, 'GET', '/api/exam/paper?paper=' + id);
      const p = pub.json && pub.json.paper;
      const pubStr = JSON.stringify(p);
      const leaked = p.big.parts.some((pt) => pt.subs.some((s) =>
        s.blanks.some((b) => b.accept || b.label) || (s.ref && pubStr.includes(s.ref))));
      if (leaked) noLeak = false;
      const raw = rawMap[id];
      const full = raw.big.parts.map((pt) => pt.subs.flatMap((s) => s.blanks.map((b) => b.accept[0])));
      const zero = raw.big.parts.map((pt) => pt.subs.flatMap((s) => s.blanks.map(() => '')));
      const rFull = await req(port, 'POST', '/api/exam/submit', {
        sid: acc.sid, student: acc.name, tk: login.json.tk, paper: id,
        choice: raw.choice.map((q) => q.a), big: full, sec: 60000,
      });
      const rZero = await req(port, 'POST', '/api/exam/submit', {
        sid: acc.sid, student: acc.name, tk: login.json.tk, paper: id,
        choice: [], big: zero, sec: 1000,
      });
      if (!(rFull.json && rFull.json.result && rFull.json.result.score === 100)) allFull = false;
      if (!(rZero.json && rZero.json.result && rZero.json.result.bigScore === 0)) allZero = false;
    }
    T('7 份试卷 /api/exam/paper 均不下发 accept/label/参考答案（答案保护）', noLeak);
    T('7 份试卷逐空全对提交均得 100 分', allFull);
    T('7 份试卷逐空全空提交大题均得 0 分', allZero);
  } finally {
    srv.kill();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
  console.log('\n════════════════════════════════════════');
  console.log(`填空式试卷验收：PASS ${pass} 项，FAIL ${fail} 项`);
  console.log('════════════════════════════════════════');
  if (fail) process.exit(1);
})();
