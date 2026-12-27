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
  const TEACHER = 'test-teacher-token';
  const env = { ...process.env, PORT: String(port), GEO_DATA_DIR: tmp, DEMO_MODE: '1', ADMIN_KEY: ADMIN, TEACHER_TOKEN: TEACHER, LLM_API_KEY: '', AI_KEY: '' };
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
  /* 读取某张表全部行内容（v 列为 JSON 字符串），用于检查是否混入 g_ 访客数据 / 是否包含 p_ 专业版数据 */
  function dbVals(storeName) {
    try {
      const { DatabaseSync } = require('node:sqlite');
      const db = new DatabaseSync(path.join(tmp, 'geo.db'), { readOnly: true });
      const rows = db.prepare('SELECT k, v FROM kv WHERE store = ?').all(storeName);
      db.close();
      return rows.map((r) => String(r.v));
    } catch (e) { return []; }
  }
  try {
    const h = await waitReady();
    T('1a DEMO 模式启动成功', !!(h && h.demo));

    const home = await req(port, 'GET', '/');
    T('1b 门户 HTML 注入 auth_boot.js 与 DEMO 标记（且 DEMO 标记在脚本之前）', home.status === 200 && home.text.includes('/auth_boot.js') && home.text.includes('__DEMO_SERVER__') && home.text.indexOf('__DEMO_SERVER__') < home.text.indexOf('/auth_boot.js'));
    const lsn = await req(port, 'GET', '/api/lessons');
    const l0 = (lsn.json && (lsn.json.list || [])[0]) || null;
    const lurl = l0 && (l0.url || l0.href || '');
    let lessonHtmlOk = false;
    if (lurl) {
      const lp = await req(port, 'GET', lurl.startsWith('/') ? lurl : '/' + lurl);
      lessonHtmlOk = lp.status === 200 && lp.text.includes('/auth_boot.js') && lp.text.indexOf('__DEMO_SERVER__') >= 0 && lp.text.indexOf('__DEMO_SERVER__') < lp.text.indexOf('/auth_boot.js');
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

    const peerHtml = '<!DOCTYPE html><html><body><h1>访客作品</h1><p>' + '这是一份用于验收作品互评提交的访客测试作品内容，'.repeat(6) + '</p></body></html>';
    const peerG = await req(port, 'POST', '/api/peer/submit', { sid: g1.sid, student: '体验访客', tk: g1.tk, lesson: '2.1', title: '访客测试作品', html: peerHtml });
    T('1h 访客可提交作品互评（第三关不再被名单拦截）', peerG.status === 200 && peerG.json && peerG.json.ok === true, (peerG.json && (peerG.json.err || peerG.json.workId)) || '');

    /* 强制把内存所有脏数据同步落盘后再查 SQLite */
    await req(port, 'GET', '/api/health');
    await sleep(1700); // 等待 1.5s 防抖落盘执行
    const examKeys = dbKeys('exam') || [];
    T('1i SQLite 中绝不写入任何访客（g_）成绩记录', examKeys.length >= 0 && !examKeys.some((k) => String(k).startsWith('g_')), `exam 库内键=${JSON.stringify(examKeys)}`);
    const peerVals = dbVals('peer');
    const worksDir = path.join(tmp, 'works');
    const workFiles = fs.existsSync(worksDir) ? fs.readdirSync(worksDir, { recursive: true }) : [];
    T('1j 访客作品只留内存：SQLite peer 库与作品目录均无 g_ 记录', !peerVals.some((v) => v.indexOf('g_') >= 0) && !workFiles.some((f) => String(f).indexOf('g_') >= 0), `peer 行数=${peerVals.length} 作品文件=${JSON.stringify(workFiles)}`);

    const gen = await req(port, 'POST', '/api/admin/pro', { action: 'generate', days: 180, count: 1 }, { 'x-admin-key': ADMIN });
    const code = gen.json.made[0];
    T('2a 在线生成 MJ- 前缀激活码', gen.status === 200 && /^MJ-/.test(code), code);
    T('2a2 激活码为 48 位熵格式 MJ-XXXX-XXXX-XXXX（旧 8 位码仍可识别）', /^MJ-[0-9A-F]{4}-[0-9A-F]{4}-[0-9A-F]{4}$/.test(code), code);

    const act = (await req(port, 'POST', '/api/pro/login', { code, guestSid: g1.sid, guestTk: g1.tk })).json;
    T('2b 首次激活专业版并迁移当次访客成绩', act.ok && act.pro === true && act.sid.indexOf('p_') === 0 && act.firstActivate === true);
    T('2b1 首次激活返回 needName（提示设置昵称）', act.needName === true);
    const prof = await req(port, 'POST', '/api/pro/profile', { sid: act.sid, tk: act.tk, name: '地理小达人' });
    T('2b2 激活码登录后可设置自己的昵称', prof.status === 200 && prof.json.ok === true && prof.json.name === '地理小达人');
    const profBad = await req(port, 'POST', '/api/pro/profile', { sid: act.sid, tk: 'bad-tk', name: 'x' });
    T('2b3 未通过令牌校验不能改昵称（401）', profBad.status === 401);
    const rep1 = await req(port, 'GET', '/api/pro/students?token=' + TEACHER);
    const rep1Row = (rep1.json && rep1.json.list || [])[0] || {};
    T('2b4 教师后台可查看专业版学员学习记录（含昵称与学习统计）', rep1.status === 200 && rep1.json.ok === true && rep1.json.total >= 1 && rep1Row.name === '地理小达人' && rep1Row.lessonsStarted >= 0 && typeof rep1Row.exams !== 'undefined');
    const repBad = await req(port, 'GET', '/api/pro/students?token=wrong');
    T('2b5 学习记录接口需教师口令（错误口令 403）', repBad.status === 403);
    const rec2 = (await req(port, 'POST', '/api/pro/login', { code })).json;
    T('2b6 已设置昵称后再次找回：needName=false 且返回自定义昵称', rec2.ok && rec2.needName === false && rec2.name === '地理小达人');
    const elPro = await req(port, 'GET', `/api/exam/list?sid=${act.sid}&tk=${act.tk}&name=${encodeURIComponent(act.name)}`);
    T('2c 专业档案下的试卷成绩与访客时期一致', elPro.json.list[0].score === elAfter.json.list[0].score);
    const peerP = await req(port, 'POST', '/api/peer/submit', { sid: act.sid, student: act.name, tk: act.tk, lesson: '2.1', title: '专业版作品', html: peerHtml });
    T('2c2 专业版学员可提交作品互评（作品随云端进度保存）', peerP.status === 200 && peerP.json && peerP.json.ok === true, (peerP.json && (peerP.json.err || peerP.json.workId)) || '');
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
    const peerValsPro = dbVals('peer');
    T('2e2 重启后专业版作品仍在 SQLite（p_ 记录），访客作品已消失', peerValsPro.some((v) => v.indexOf('p_') >= 0) && !peerValsPro.some((v) => v.indexOf('g_') >= 0), `peer 行数=${peerValsPro.length}`);

    const rec = (await req(port, 'POST', '/api/pro/login', { code })).json;
    const elRec = await req(port, 'GET', `/api/exam/list?sid=${rec.sid}&tk=${rec.tk}&name=${encodeURIComponent(rec.name || '专业版学员')}`);
    T('2f 新设备仅凭同一激活码找回专业版（同 sid、成绩一致、时长不重复累加）',
      rec.ok && rec.sid === act.sid && rec.firstActivate === false && rec.planUntil === act.planUntil && elRec.json.list[0].score === elAfter.json.list[0].score);
    const genP = await req(port, 'POST', '/api/admin/pro', { action: 'generate', days: 0, count: 1 }, { 'x-admin-key': ADMIN });
    const codeP = genP.json.made[0];
    const actP = (await req(port, 'POST', '/api/pro/login', { code: codeP })).json;
    T('2f3 永久激活码（days=0）激活后 planUntil=0 且提示永久有效', genP.json.days === 0 && actP.ok && actP.planUntil === 0 && /永久/.test(actP.message || ''));
    const recP = (await req(port, 'POST', '/api/pro/login', { code: codeP })).json;
    T('2f4 永久激活码再次登录仍有效且同档案', recP.ok && recP.planUntil === 0 && recP.firstActivate === false && recP.sid === actP.sid);
    /* 激活码接口防爆破：连续输错 20 次后触发限流 */
    let limited = false;
    for (let i = 0; i < 25; i++) {
      const r = await req(port, 'POST', '/api/pro/login', { code: 'MJ-0000-0000-0000' });
      if (r.status === 429) { limited = true; break; }
    }
    T('2f2 连续输错激活码触发限流（429）', limited);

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
        return Promise.resolve({ json: () => Promise.resolve({ price: '99 元 / 永久使用', payQr: '/pay/pay_qr.png' }) });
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

    const admHtml = fs.readFileSync(path.join(ROOT, 'public/admin.html'), 'utf8');
    T('2g 教师后台 /admin 含可视化永久激活码生成面板', /codeGenPanel/.test(admHtml) && /mjAdGen/.test(admHtml) && /0 = 永久/.test(admHtml));
  } finally {
    srv.kill('SIGKILL');
    fs.rmSync(tmp, { recursive: true, force: true });
  }
  console.log('\n════════════════════════════════════════');
  console.log(`主项目专业版验收：PASS ${pass} 项，FAIL ${fail} 项`);
  console.log('════════════════════════════════════════');
  if (fail) process.exit(1);
})();
