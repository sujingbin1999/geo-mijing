'use strict';
/* verify_progress_restore_20261218.js · 进度自动保存/恢复验收（SAVE-FIX-2026 + PROGRESS-KEY-FIX-2026）
   A. 纯接口：登录 → 上报（带标题旧键）→ myprogress/mine 查得到 → 短号/带标题互通 →
      低分旧状态不覆盖高分新状态 → 重启服务后数据仍在、同一令牌仍有效
   B. 无头 Chrome（全新浏览器档案 = 换电脑/换网址后的新 origin 场景）：
      带着 ?sid&name&tk 打开 5.2 → 页面应自动恢复「第 2 步、已答 2 题」→
      模拟学生通过第一关（gateDone.g1=true）→ 等 6.5s 自动上报 → 服务器应记到 g1=true 且 state 同步。
   C. 静态：21 个课时含 SAVE-FIX-2026；页面经服务器注入后上报器带 tk。
   用法：node scripts/verify_progress_restore_20261218.js */
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');

const ROOT = path.join(__dirname, '..');
/* 仓库体验：没有真实名单时回退到示例名单 */
const ROSTER_PATH = (() => { const a = path.join(ROOT, 'data', 'private', 'roster.json'); return fs.existsSync(a) ? a : path.join(ROOT, 'data', 'private', 'roster.example.json'); })();
const PORT = 3301;
const BASE = 'http://127.0.0.1:' + PORT;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
/* 跨平台探测 Chrome/Chromium：CHROME_PATH / CHROME / CHROME_BIN → PATH → 系统常见位置；
   找不到时显式 SKIP 浏览器段，不让 CI 因硬编码 Windows 路径而崩溃 */
function findChrome() {
  const cands = [];
  for (const k of ['CHROME_PATH', 'CHROME', 'CHROME_BIN']) if (process.env[k]) cands.push(process.env[k]);
  if (process.platform === 'win32') {
    for (const base of [process.env.ProgramFiles, process.env['ProgramFiles(x86)'], process.env.LOCALAPPDATA]) {
      if (!base) continue;
      cands.push(path.join(base, 'Google/Chrome/Application/chrome.exe'));
      cands.push(path.join(base, 'Chromium/Application/chrome.exe'));
      cands.push(path.join(base, 'Google/Chrome SxS/Application/chrome.exe'));
    }
  } else {
    cands.push('/usr/bin/google-chrome', '/usr/bin/google-chrome-stable', '/usr/bin/chromium', '/usr/bin/chromium-browser', '/snap/bin/chromium');
  }
  const dirs = String(process.env.PATH || '').split(path.delimiter);
  for (const d of dirs) {
    if (!d) continue;
    for (const n of ['google-chrome', 'google-chrome-stable', 'chromium', 'chromium-browser', 'chrome']) cands.push(path.join(d, n));
  }
  for (const c of cands) {
    if (!c) continue;
    try { if (fs.existsSync(c)) return c; } catch (e) {}
  }
  return null;
}
const CHROME = findChrome();
let pass = 0, fail = 0;
function T(name, ok, extra) { if (ok) pass++; else fail++; console.log((ok ? '  ✅ ' : '  ❌ ') + name + (extra !== undefined ? ' :: ' + JSON.stringify(extra) : '')); }

const roster = JSON.parse(fs.readFileSync(ROSTER_PATH, 'utf8'));
const cls0 = roster.classes[Object.keys(roster.classes)[0]];
const [SID, NAME] = [String(cls0[0][0]), String(cls0[0][1])];

async function jfetch(p, opt) {
  const r = await fetch(BASE + p, opt);
  let j = null; try { j = await r.json(); } catch (e) {}
  return { status: r.status, j, text: '' };
}
function post(p, body) { return jfetch(p, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }); }

function startServer() {
  return spawn(process.execPath, [path.join(ROOT, 'server.js'), String(PORT)], { cwd: ROOT, env: { ...process.env, GEO_DATA_DIR: process.env.__GEO_TMP, GEO_ROSTER: ROSTER_PATH, PORT: String(PORT) }, stdio: 'ignore' });
}
async function waitUp() { for (let i = 0; i < 40; i++) { await sleep(400); try { const r = await fetch(BASE + '/api/ping'); if (r.status === 200) return true; } catch (e) {} } return false; }
/* Linux CI 上进程退出与端口释放可能慢于固定 sleep，必须等到端口真正关闭再重启，否则新进程 EADDRINUSE、旧进程仍服务旧内存状态 */
async function stopServer(s) {
  if (s && !s.killed) {
    await new Promise((res) => { s.once('exit', res); try { s.kill('SIGKILL'); } catch (e) {} setTimeout(res, 1200); });
  }
  for (let i = 0; i < 40; i++) {
    try { await fetch(BASE + '/api/ping'); await sleep(200); } catch (e) { return; }
  }
}

function makeState(node, answers, gateG1) {
  const gd = { g1: !!gateG1, g2: false, g3: false, g4: false, g5: false };
  return {
    sid: SID, student: NAME, activeSec: 60, finalSec: null, t0: Date.now() - 60000,
    g1: { node: node, answers: answers || {}, chatDone: false, quiz: {}, quizChecked: false },
    g2: { ans: {}, done: {} }, g3: { checks: [], selfChecks: [], submitted: false },
    g4: { reviews: {}, reviewed: 0, revised: false, revRound: 0, reviseNote: '' },
    g5: { ans: {}, submitted: false, score: null, redo: null }, gateDone: gd,
  };
}

async function main() {
  const TMP = path.join(os.tmpdir(), 'geo_restore_test_' + Date.now());
  fs.mkdirSync(TMP, { recursive: true });
  process.env.__GEO_TMP = TMP;
  let srv = startServer();
  if (!(await waitUp())) { console.log('server not up'); srv.kill(); process.exit(1); }

  console.log('\n══ A. 接口：存档写入 / 读取 / 键名统一 / 重启不丢 ══');
  const lg = await post('/api/login', { sid: SID, name: NAME.replace(NAME, NAME) });
  T('登录拿到令牌', lg.j && lg.j.ok && !!lg.j.tk);
  const tk = lg.j.tk;
  const mk = (state, gates, extra) => Object.assign({ sid: SID, name: NAME, tk, lesson: '5.2 土壤的形成', lessonTitle: '土壤的形成', gates: gates || state.gateDone, state, done: false, current: 1, elapsed: 60, wrongs: 0, t: Date.now() }, extra || {});

  const st1 = makeState(2, { g1_n1: { oi: 1 }, g1_n2: { ok: true } }, false);
  const r1 = await post('/api/report', mk(st1, null));
  T('上报「新手村第 2 步」成功（带标题旧键 5.2 土壤的形成）', r1.j && r1.j.ok, r1.j && r1.j.err);

  const mp1 = await jfetch('/api/myprogress?sid=' + encodeURIComponent(SID) + '&name=' + encodeURIComponent(NAME) + '&lesson=' + encodeURIComponent('5.2 土壤的形成') + '&tk=' + encodeURIComponent(tk));
  T('带标题课时名查 myprogress 取回 state（node=2）', mp1.j && mp1.j.ok && mp1.j.state && mp1.j.state.g1.node === 2, mp1.j && (mp1.j.err || (mp1.j.state && mp1.j.state.g1.node)));

  const mp2 = await jfetch('/api/myprogress?sid=' + encodeURIComponent(SID) + '&name=' + encodeURIComponent(NAME) + '&lesson=5.2&tk=' + encodeURIComponent(tk));
  T('短号 5.2 查 myprogress 也能取回同一份存档', mp2.j && mp2.j.ok && mp2.j.state && mp2.j.state.g1.node === 2);

  const mine1 = await jfetch('/api/mine?sid=' + encodeURIComponent(SID) + '&name=' + encodeURIComponent(NAME));
  const row1 = mine1.j && mine1.j.ok && mine1.j.rows && mine1.j.rows.find((x) => x.lesson === '5.2');
  T('/api/mine 的 lesson 已归一成短号 5.2（门户进度条能匹配上）', !!row1, mine1.j && mine1.j.rows && mine1.j.rows.map((x) => x.lesson));

  /* 上报「通过第一关」 */
  const st2 = makeState(3, { g1_n1: { oi: 1 }, g1_n2: { ok: true }, g1_n7: { text: '一句话预习地图' } }, true);
  st2.g1.chatDone = true;
  const r2 = await post('/api/report', mk(st2, null, { lesson: '5.2', done: false }));
  const mp3 = await jfetch('/api/myprogress?sid=' + encodeURIComponent(SID) + '&name=' + encodeURIComponent(NAME) + '&lesson=5.2&tk=' + encodeURIComponent(tk));
  T('通过第一关上报后：gates.g1=true 且 state.gateDone.g1=true', mp3.j && mp3.j.ok && mp3.j.gates && mp3.j.gates.g1 === true && mp3.j.state && mp3.j.state.gateDone.g1 === true);

  const mine2 = await jfetch('/api/mine?sid=' + encodeURIComponent(SID) + '&name=' + encodeURIComponent(NAME));
  const row2 = mine2.j && mine2.j.rows && mine2.j.rows.find((x) => x.lesson === '5.2');
  T('门户 /api/mine 显示已通过 1 关（done=1）', row2 && row2.done === 1, row2 && row2.done);

  /* 旧的/空的状态不能覆盖 */
  const stEmpty = makeState(0, {}, false);
  await post('/api/report', mk(stEmpty, null));
  const mp4 = await jfetch('/api/myprogress?sid=' + encodeURIComponent(SID) + '&name=' + encodeURIComponent(NAME) + '&lesson=5.2&tk=' + encodeURIComponent(tk));
  T('空状态上报不会把已通过的存档冲掉', mp4.j && mp4.j.state && mp4.j.state.g1.node === 3 && mp4.j.state.gateDone.g1 === true);

  /* 重启服务：数据仍在，令牌仍有效（先等 2.2s 让 1.5s 防抖落盘完成，Windows 上 kill 不走优雅退出） */
  await sleep(2200);
  await stopServer(srv);
  srv = startServer();
  if (!(await waitUp())) { console.log('restart failed'); srv.kill(); process.exit(1); }
  const mp5 = await jfetch('/api/myprogress?sid=' + encodeURIComponent(SID) + '&name=' + encodeURIComponent(NAME) + '&lesson=5.2&tk=' + encodeURIComponent(tk));
  T('重启服务后：同一令牌 + 存档仍在（node=3, g1 已通过）', mp5.j && mp5.j.ok && mp5.j.state && mp5.j.state.g1.node === 3 && mp5.j.state.gateDone.g1 === true, mp5.j && (mp5.j.err || 'ok'));

  /* 页面注入：上报器带 tk、带 window.LESSON_NO */
  const pg = await fetch(BASE + '/lessons/' + encodeURIComponent('5.2 土壤的形成') + '/index.html?sid=' + encodeURIComponent(SID) + '&name=' + encodeURIComponent(NAME) + '&tk=' + encodeURIComponent(tk));
  const html = await pg.text();
  T('课时页经服务器注入后：含 SAVE-FIX-2026、payload.tk 注入、window.LESSON_NO', pg.status === 200 && html.includes('SAVE-FIX-2026') && html.includes('payload.tk = _tk') && html.includes('window.LESSON_NO='));

  console.log('\n══ B. 无头 Chrome：全新档案（换电脑场景）打开 5.2 自动恢复 ══');
  if (!CHROME) {
    console.log('  ⏭ SKIP：未找到 Chrome/Chromium（可设 CHROME_PATH 指定），跳过浏览器段');
    srv.kill();
  } else {
  /* 先把该存档改成「新手村第 2 步、未过关」（直接改临时数据文件：正常上报只会升不会降） */
  /* P0-2 起进度落在 SQLite kv(store='progress')，不再直接改 progress.json；
     先停服务再改库，避免旧进程内存缓存与 WAL 并发写 */
  await stopServer(srv);
  const { DatabaseSync } = require('node:sqlite');
  const db = new DatabaseSync(path.join(TMP, 'geo.db'));
  const recKey = SID + '|5.2';
  const row = db.prepare('select v from kv where store=? and k=?').get('progress', recKey);
  if (row) {
    const pj = JSON.parse(row.v);
    pj.state = st1; pj.gates = { g1: false, g2: false, g3: false, g4: false, g5: false }; pj.done = false;
    db.prepare('update kv set v=? where store=? and k=?').run(JSON.stringify(pj), 'progress', recKey);
  }
  db.close();
  srv = startServer();
  if (!(await waitUp())) { console.log('restart2 failed'); srv.kill(); process.exit(1); }
  const udd = path.join(os.tmpdir(), 'wb-restore-' + Date.now());
  const cproc = spawn(CHROME, ['--headless=new', '--remote-debugging-port=9341', '--disable-gpu', '--no-sandbox', '--disable-dev-shm-usage', '--no-first-run', '--window-size=1280,900', '--user-data-dir=' + udd, 'about:blank'], { stdio: 'ignore' });
  cproc.on('error', () => {});
  let tabs = []; for (let i = 0; i < 50; i++) { await sleep(300); try { tabs = await (await fetch('http://127.0.0.1:9341/json/list')).json(); if (tabs.length) break; } catch (e) {} }
  const tab = tabs.find((x) => x.type === 'page');
  if (!tab) {
    console.log('  ⏭ SKIP：Chrome CDP 未就绪（检查 --no-sandbox 或系统依赖），跳过浏览器断言');
    try { cproc.kill(); } catch (e) {}
    srv.kill();
  } else {
  const ws = new WebSocket(tab.webSocketDebuggerUrl);
  await new Promise((res, rej) => { ws.onopen = res; ws.onerror = rej; });
  let id = 0; const pend = new Map();
  ws.onmessage = (m) => { const j = JSON.parse(m.data); if (j.id && pend.has(j.id)) { const p = pend.get(j.id); pend.delete(j.id); p.res(j); } };
  const cmd = (method, params) => new Promise((res, rej) => { const i = ++id; const t = setTimeout(() => { pend.delete(i); rej(new Error('CDP ' + method)); }, 20000); pend.set(i, { res, t }); ws.send(JSON.stringify({ id: i, method, params: params || {} })); });
  const ev = async (expr) => { const r = await cmd('Runtime.evaluate', { expression: expr, returnByValue: true, awaitPromise: true }); if (r.result && r.result.exceptionDetails) return { __err: (r.result.exceptionDetails.exception || {}).description }; return r.result && r.result.result ? r.result.result.value : null; };
  await cmd('Page.enable'); await cmd('Runtime.enable');
  await cmd('Page.navigate', { url: BASE + '/lessons/' + encodeURIComponent('5.2 土壤的形成') + '/index.html?sid=' + encodeURIComponent(SID) + '&name=' + encodeURIComponent(NAME) + '&tk=' + encodeURIComponent(tk) });
  await sleep(4500);
  let st = JSON.parse(await ev(`JSON.stringify((function(){
    var o={node:S.g1.node, ans:Object.keys(S.g1.answers||{}).length, g1:!!(S.gateDone&&S.gateDone.g1), restored:!!window.__restoredFromServer, boot:!!window.__bootDone, cur:(document.querySelector('.panel.on')||{}).id||''};
    return o;})())`) || '{}');
  T('新档案打开后自动恢复到第 2 步（节点 2、已答 2 题、restored=true）', st.node === 2 && st.ans === 2 && st.restored === true, st);
  /* 模拟学生把第一关走完（gateDone.g1=true）→ 等自动上报 */
  await ev(`(function(){ S.gateDone.g1 = true; save(); refreshProgress(); return 1; })()`);
  await sleep(6500);
  const mp6 = await jfetch('/api/myprogress?sid=' + encodeURIComponent(SID) + '&name=' + encodeURIComponent(NAME) + '&lesson=5.2&tk=' + encodeURIComponent(tk));
  T('页面自动上报（5 秒周期）把「第一关通过」写进服务器', mp6.j && mp6.j.ok && mp6.j.state && mp6.j.state.gateDone && mp6.j.state.gateDone.g1 === true && mp6.j.gates && mp6.j.gates.g1 === true, mp6.j && mp6.j.gates);
  /* 再模拟：同一档案第二次打开（同设备刷新），应直接落到下一关（第二关） */
  await cmd('Page.navigate', { url: BASE + '/lessons/' + encodeURIComponent('5.2 土壤的形成') + '/index.html?sid=' + encodeURIComponent(SID) + '&name=' + encodeURIComponent(NAME) + '&tk=' + encodeURIComponent(tk) });
  await sleep(4200);
  const cur = await ev(`(function(){ var p=document.querySelector('.panel[data-p="g2"]'); return (p && p.classList.contains('on')) ? 'g2' : ((document.querySelector('.panel.on')||{}).id||'none'); })()`);
  T('通过第一关后刷新：页面自动停在第二关（不回到新手村）', cur === 'g2', cur);
  try { cproc.kill(); } catch (e) {}
  srv.kill();
  }
  }

  console.log('\n══ C. 静态：21 个课时均含修复标记 ══');
  const ldir = path.join(ROOT, 'lessons');
  let missing = [];
  for (const d of fs.readdirSync(ldir)) {
    const f = path.join(ldir, d, 'index.html');
    if (!fs.existsSync(f)) continue;
    if (!fs.readFileSync(f, 'utf8').includes('SAVE-FIX-2026')) missing.push(d);
  }
  T('21/21 个课时都有 SAVE-FIX-2026 补丁', missing.length === 0, missing);

  console.log('\n════ ' + pass + ' pass / ' + fail + ' fail ════');
  process.exit(fail ? 1 : 0);
}
main().catch((e) => { console.log('EXCEPTION', e && e.stack); process.exit(1); });