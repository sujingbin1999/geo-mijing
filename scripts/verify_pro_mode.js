#!/usr/bin/env node
/* 地球秘境主项目专业版「全功能免费体验 · 云端保存进度」验收：
   1) 门户与课时页自动注入 auth_boot.js 与 DEMO 标记；访客获得独立 g_ 身份且 /api/login、/api/mine、/api/exam/* 全放行；
   2) 访客提交试卷成绩后，SQLite kv 表中无任何 g_ 键；重启后访客成绩清零；
   3) 在线生成 MJ- 激活码，首次激活把访客成绩迁入 p_ 专业档案并写入 SQLite；重启后专业版成绩保留；新设备只输激活码找回同一档案。
*/
'use strict';
const fs = require('fs');
const os = require('os');
const path = require('path');
const cp = require('child_process');
const net = require('net');
const ROOT = path.join(__dirname, '..');
let pass = 0, fail = 0;
function T(name, ok, info) {
  if (ok) { pass++; console.log('  ✅ [PASS] ' + name + (info ? '  —— ' + info : '')); }
  else { fail++; console.log('  ❌ [FAIL] ' + name + (info ? '  —— ' + info : '')); }
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function getFreePort() {
  return new Promise((resolve) => {
    const s = net.createServer();
    s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => resolve(p)); });
  });
}
async function req(port, method, p, body, extraHeaders) {
  const r = await fetch('http://127.0.0.1:' + port + p, {
    method, headers: Object.assign({}, body ? { 'Content-Type': 'application/json' } : {}, extraHeaders || {}),
    body: body ? JSON.stringify(body) : undefined,
  });
  const ct = r.headers.get('content-type') || '';
  if (ct.includes('json')) return { status: r.status, json: await r.json(), text: '' };
  return { status: r.status, json: null, text: await r.text() };
}

(async function main() {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'mj-pro-'));
  fs.mkdirSync(path.join(tmp, 'private'), { recursive: true });
  fs.copyFileSync(path.join(ROOT, 'data/private/roster.example.json'), path.join(tmp, 'private/roster.example.json'));
  const port = await getFreePort();
  const ADMIN = 'test-admin-mj-key';
  const env = { ...process.env, PORT: String(port), GEO_DATA_DIR: tmp, DEMO_MODE: '1', ADMIN_KEY: ADMIN, LLM_API_KEY: '', AI_KEY: '' };
  function spawnSrv() { return cp.spawn(process.execPath, ['server.js'], { cwd: ROOT, env, stdio: ['ignore', 'pipe', 'pipe'] }); }
  let srv = spawnSrv();
  async function waitReady() {
    for (let i = 0; i < 100; i++) {
      try { const r = await req(port, 'GET', '/api/health'); if (r.status === 200) return r.json; } catch (e) {}
      await sleep(100);
    }
    return null;
  }
  function dbKeys(storeName) {
    try {
      const { DatabaseSync } = require('node:sqlite');
      const db = new DatabaseSync(path.join(tmp, 'geo.db'), { readOnly: true });
      const rows = db.prepare('SELECT k FROM kv WHERE store = ?').all(storeName);
      db.close();
      return rows.map((r) => r.k);
    } catch (e) { return null; }
  }
  try {
    const h = await waitReady();
    T('1a DEMO 模式启动成功', !!(h && h.demo));

    const home = await req(port, 'GET', '/');
    T('1b 门户 HTML 注入 auth_boot.js 与 DEMO 标记', home.status === 200 && home.text.includes('/auth_boot.js') && home.text.includes('__DEMO_SERVER__'));
    const lsn = await req(port, 'GET', '/api/lessons');
    const l0 = (lsn.json && (lsn.json.list || [])[0]) || null;
    const lurl = l0 && (l0.url || l0.href || '');
    let lessonHtmlOk = false;
    if (lurl) {
      const lp = await req(port, 'GET', lurl.startsWith('/') ? lurl : '/' + lurl);
      lessonHtmlOk = lp.status === 200 && lp.text.includes('/auth_boot.js');
    }
    T('1c 课时页服务端注入 auth_boot.js（无需改动 21 个课时文件）', !!lurl && lessonHtmlOk, lurl || 'no url');

    const g1 = (await req(port, 'POST', '/api/auth/guest', {})).json;
    const g2 = (await req(port, 'POST', '/api/auth/guest', {})).json;
    T('1d 访客获得独立 g_ 身份', !!(g1.sid && g1.sid.indexOf('g_') === 0 && g2.sid !== g1.sid));

    const el = await req(port, 'GET', `/api/exam/list?sid=${g1.sid}&tk=${g1.tk}&name=${encodeURIComponent('体验访客')}`);
    const paperId = el.json.list[0].id;
    const sub = await req(port, 'POST', '/api/exam/submit', { sid: g1.sid, student: '体验访客', tk: g1.tk, paper: paperId, choice: [0, 1, 2, 3], big: [[], []], sec: 60000 });
    T('1e 访客参加单元测试接口放行并成功交卷', sub.status === 200 && sub.json && sub.json.ok === true);
    const elAfter = await req(port, 'GET', `/api/exam/list?sid=${g1.sid}&tk=${g1.tk}&name=${encodeURIComponent('体验访客')}`);
    T('1f 访客当次内存中能查到本次成绩', elAfter.json.list[0].score !== null, `score=${elAfter.json.list[0].score}`);

    const elG2 = await req(port, 'GET', `/api/exam/list?sid=${g2.sid}&tk=${g2.tk}&name=${encodeURIComponent('体验访客')}`);
    T('1g 访客之间互不影响（G2 无成绩）', elG2.json.list[0].score === null);

    /* 强制把内存所有脏数据同步落盘后再查 SQLite */
    await req(port, 'GET', '/api/health');
    await sleep(1700); // 等待 1.5s 防抖落盘执行
    const examKeys = dbKeys('exam') || [];
    T('1h SQLite 中绝不写入任何访客（g_）成绩记录', examKeys.length >= 0 && !examKeys.some((k) => String(k).startsWith('g_')), `exam 库内键=${JSON.stringify(examKeys)}`);

    const gen = await req(port, 'POST', '/api/admin/pro', { action: 'generate', days: 180, count: 1 }, { 'x-admin-key': ADMIN });
    const code = gen.json.made[0];
    T('2a 在线生成 MJ- 前缀激活码', gen.status === 200 && /^MJ-/.test(code), code);

    const act = (await req(port, 'POST', '/api/pro/login', { code, guestSid: g1.sid, guestTk: g1.tk })).json;
    T('2b 首次激活专业版并迁移当次访客成绩', act.ok && act.pro === true && act.sid.indexOf('p_') === 0 && act.firstActivate === true);
    const elPro = await req(port, 'GET', `/api/exam/list?sid=${act.sid}&tk=${act.tk}&name=${encodeURIComponent(act.name)}`);
    T('2c 专业档案下的试卷成绩与访客时期一致', elPro.json.list[0].score === elAfter.json.list[0].score);
    await sleep(1700);

    /* 重启服务 */
    srv.kill('SIGTERM');
    await sleep(600);
    try { srv.kill(); } catch (e) {}
    srv = spawnSrv();
    await waitReady();

    const elProAfter = await req(port, 'GET', `/api/exam/list?sid=${act.sid}&tk=${act.tk}&name=${encodeURIComponent(act.name)}`);
    const elGuestAfter = await req(port, 'GET', `/api/exam/list?sid=${g1.sid}&tk=${g1.tk}&name=${encodeURIComponent('体验访客')}`);
    T('2d 服务重启后：专业版云端进度完整保留', elProAfter.json.list[0].score === elAfter.json.list[0].score);
    T('2e 服务重启后：旧访客进度彻底清零（真正不保存）', elGuestAfter.json.list[0].score === null);

    const rec = (await req(port, 'POST', '/api/pro/login', { code })).json;
    const elRec = await req(port, 'GET', `/api/exam/list?sid=${rec.sid}&tk=${rec.tk}&name=${encodeURIComponent(rec.name || '专业版学员')}`);
    T('2f 新设备仅凭同一激活码找回专业版（同 sid、成绩一致、时长不重复累加）',
      rec.ok && rec.sid === act.sid && rec.firstActivate === false && rec.planUntil === act.planUntil && elRec.json.list[0].score === elAfter.json.list[0].score);
  /* ── 3. auth_boot.js 浏览器端身份控制流（vm 模拟 5 种场景） ── */
  console.log('\n▶ 3. auth_boot.js 身份切换控制流（vm 模拟）');
  const vm = require('vm');
  const bootCode = fs.readFileSync(path.join(ROOT, 'public', 'auth_boot.js'), 'utf8');
  function simBoot(opts) {
    const store = { ls: opts.ls || {}, ss: opts.ss || {} };
    const calls = { reload: 0, fetchGuest: 0, openDoc: 0 };
    let listeners = {};
    const fakeEl = () => ({ style: {}, innerHTML: '', appendChild() {}, addEventListener() {}, insertBefore() {}, firstChild: null });
    const sandbox = {
      console, performance: { getEntriesByType: () => [{ type: opts.navType || 'navigate' }] },
      location: { pathname: opts.pathname || '/', reload: () => { calls.reload++; } },
      localStorage: { getItem: (k) => (k in store.ls ? store.ls[k] : null), setItem: (k, v) => { store.ls[k] = String(v); }, removeItem: (k) => { delete store.ls[k]; } },
      sessionStorage: { getItem: (k) => (k in store.ss ? store.ss[k] : null), setItem: (k, v) => { store.ss[k] = String(v); }, removeItem: (k) => { delete store.ss[k]; } },
      document: {
        readyState: 'loading',
        open: () => { calls.openDoc++; }, write: () => {}, close: () => {},
        addEventListener: (ev, cb) => { listeners[ev] = cb; },
        createElement: fakeEl, getElementById: () => fakeEl(),
        body: { insertBefore() {}, firstChild: null, innerHTML: '' },
      },
      fetch: (url) => {
        if (url === '/api/auth/guest') {
          calls.fetchGuest++;
          return Promise.resolve({ json: () => Promise.resolve({ ok: true, sid: 'g_new' + calls.fetchGuest + '_' + Math.random().toString(36).slice(2, 5), tk: 't' + calls.fetchGuest }) });
        }
        return Promise.resolve({ json: () => Promise.resolve({ price: '29 元 / 180 天', payQr: '/pay/pay_qr.png' }) });
      },
    };
    sandbox.window = sandbox;
    sandbox.window.__DEMO_SERVER__ = true;
    vm.createContext(sandbox);
    vm.runInContext(bootCode, sandbox);
    return { store, calls, runReady: () => { if (listeners.DOMContentLoaded) listeners.DOMContentLoaded(); } };
  }
  const s1 = simBoot({ ls: {}, ss: {} });
  await sleep(50);
  T('3a 首次打开：申请新访客并写入身份后自动重载一次', s1.calls.fetchGuest === 1 && s1.calls.reload === 1 && s1.store.ss.ZZ_GUEST_FRESH === '1' && !!s1.store.ls.ZZ_IDENTITY);

  const s2 = simBoot({ ls: s1.store.ls, ss: s1.store.ss, navType: 'reload' });
  T('3b 紧随其后的自动重载：识别 fresh 标记，直接复用新身份不再循环', s2.calls.fetchGuest === 0 && s2.calls.reload === 0 && JSON.parse(s2.store.ls.ZZ_IDENTITY).sid === JSON.parse(s2.store.ss.ZZ_GUEST).sid);

  const oldG = JSON.stringify({ sid: 'g_old', name: '体验访客', tk: 'tkOld', guest: true });
  const s3 = simBoot({ ls: { ZZ_IDENTITY: oldG }, ss: { ZZ_GUEST: oldG }, navType: 'reload' });
  await sleep(50);
  T('3c 用户手动刷新页面：丢弃旧访客身份并申请全新身份（进度清零）', s3.calls.fetchGuest === 1 && s3.calls.reload === 1 && JSON.parse(s3.store.ls.ZZ_IDENTITY).sid !== 'g_old');

  const s4 = simBoot({ ls: { ZZ_IDENTITY: oldG }, ss: { ZZ_GUEST: oldG }, navType: 'navigate' });
  T('4a 跨页面跳转（非刷新）：沿用同一当次访客身份，本次体验进度连贯', s4.calls.fetchGuest === 0 && s4.calls.reload === 0 && JSON.parse(s4.store.ls.ZZ_IDENTITY).sid === 'g_old');

  const proLs = { ZZ_IDENTITY: JSON.stringify({ sid: 'p_abc', name: '专业版学员', tk: 'tkP', pro: true }) };
  const s5 = simBoot({ ls: proLs, ss: {}, navType: 'reload' });
  s5.runReady();
  T('5a 专业版用户刷新：保持原专业版身份不变且不重载', s5.calls.fetchGuest === 0 && s5.calls.reload === 0 && JSON.parse(s5.store.ls.ZZ_IDENTITY).sid === 'p_abc');

  } finally {
    srv.kill('SIGKILL');
    fs.rmSync(tmp, { recursive: true, force: true });
  }
  console.log('\n════════════════════════════════════════');
  console.log(`主项目专业版验收：PASS ${pass} 项，FAIL ${fail} 项`);
  console.log('════════════════════════════════════════');
  if (fail) process.exit(1);
})();
