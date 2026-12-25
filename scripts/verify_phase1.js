#!/usr/bin/env node
/**
 * verify_phase1.js —— 第一阶段（工程止血 / 安全加固 / 高并发底座）自动化验收脚本
 *
 * 用法：  node scripts/verify_phase1.js
 *
 * 规则：
 *   1. 启动独立测试端口 + 临时数据目录（GEO_DATA_DIR），绝不触碰正式 data/；
 *   2. 测试用 TEACHER_TOKEN 走环境变量注入，不读取正式口令；不配置大模型 key → 不花外部额度；
 *   3. 全部测试项 100% PASS 退出码 0，否则退出码 1 并打印服务器日志尾部。
 */
'use strict';

const http = require('node:http');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const net = require('node:net');
const crypto = require('node:crypto');
const { spawn } = require('node:child_process');

const ROOT = path.resolve(__dirname, '..');
/* 仓库体验：没有真实名单时回退到示例名单 */
const ROSTER_PATH = (() => { const a = path.join(ROOT, 'data', 'private', 'roster.json'); return fs.existsSync(a) ? a : path.join(ROOT, 'data', 'private', 'roster.example.json'); })();
const NODE = process.execPath;

let passed = 0, failed = 0;
const lines = [];
function T(name, cond, detail) {
  const tag = cond ? 'PASS' : 'FAIL';
  const line = `[${tag}] ${name}${detail ? '  —— ' + detail : ''}`;
  lines.push(line);
  console.log((cond ? '  ✅ ' : '  ❌ ') + line);
  if (cond) passed++; else failed++;
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/* ─────────── HTTP 小工具 ─────────── */
function req(port, method, p, body, headers) {
  return new Promise((resolve, reject) => {
    const data = body == null ? null : Buffer.from(typeof body === 'string' ? body : JSON.stringify(body), 'utf8');
    const h = Object.assign({}, headers || {});
    if (data) { h['Content-Type'] = 'application/json; charset=utf-8'; h['Content-Length'] = data.length; }
    else h['Content-Length'] = 0;
    const r = http.request({ host: '127.0.0.1', port, method, path: p, headers: h }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8');
        let json = null;
        try { json = JSON.parse(text); } catch (e) { /* 非 JSON */ }
        resolve({ status: res.statusCode, headers: res.headers, text, json });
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

let serverLog = '';
function startServer(port, dataDir, teacherToken) {
  const child = spawn(NODE, [path.join(ROOT, 'server.js')], {
    cwd: ROOT,
    env: Object.assign({}, process.env, {
      PORT: String(port),
      GEO_DATA_DIR: dataDir,
      GEO_ROSTER: ROSTER_PATH,
      TEACHER_TOKEN: teacherToken,
      SECRET: 'phase1-verify-secret',
      /* 第二阶段起默认限流放宽为 10 次/分、60 次/时；本脚本固定传 6 次/分验证限流逻辑 */
      AI_RATE_MAX_MIN: '6',
      AI_RATE_MAX_HOUR: '40',
    }),
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  child._log = '';
  const add = (b) => { child._log += b.toString('utf8'); if (child._log.length > 16000) child._log = child._log.slice(-8000); };
  child.stdout.on('data', add);
  child.stderr.on('data', add);
  return child;
}
async function waitPing(port, child) {
  for (let i = 0; i < 100; i++) {
    if (child.exitCode != null) break;
    try {
      const r = await req(port, 'GET', '/api/ping');
      if (r.status === 200 && r.json && r.json.ok) return r.json;
    } catch (e) { /* 还没起来 */ }
    await sleep(150);
  }
  throw new Error('服务未能启动。子进程日志（尾部）：\n' + (child._log || serverLog || '').slice(-3000));
}
function stopServer(child) {
  return new Promise((resolve) => {
    if (!child || child.exitCode != null) return resolve();
    const t = setTimeout(() => { try { child.kill('SIGKILL'); } catch (e) {} resolve(); }, 1500);
    child.once('exit', () => { clearTimeout(t); resolve(); });
    try { child.kill('SIGTERM'); } catch (e) { clearTimeout(t); resolve(); }
  });
}

/* ─────────── 主流程 ─────────── */
(async function main() {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'geo-phase1-'));
  const dataDir = path.join(tmpRoot, 'data');
  fs.mkdirSync(dataDir, { recursive: true });
  const TEACHER = 'p1-teacher-' + crypto.randomBytes(4).toString('hex');
  const TH = { 'x-teacher-token': TEACHER };
  const children = [];

  let exitCode = 0;
  try {
    /* 名单：取同班前 3 名学生（A / B / C） */
    const rosterRaw = JSON.parse(fs.readFileSync(ROSTER_PATH, 'utf8'));
    const classes = rosterRaw.classes || rosterRaw;
    const clsName = Object.keys(classes)[0];
    const arr = classes[clsName];
    const pick = (it) => Array.isArray(it) ? { sid: String(it[0]).trim(), name: String(it[1]).trim() } : { sid: String(it.sid).trim(), name: String(it.name).trim() };
    const A = Object.assign(pick(arr[0]), { cls: clsName });
    const B = Object.assign(pick(arr[1]), { cls: clsName });
    const C = Object.assign(pick(arr[2]), { cls: clsName });

    const port = await getFreePort();
    const child = startServer(port, dataDir, TEACHER);
    children.push(child);
    const ping = await waitPing(port, child);

    const login = async (stu) => {
      const r = await req(port, 'POST', '/api/login', { sid: stu.sid, name: stu.name });
      if (r.json && r.json.ok) { stu.tk = r.json.tk; stu.cls = r.json.cls || stu.cls; }
      return r;
    };

    /* ═══════ 1. 登录与 /api/ping ═══════ */
    console.log('\n▶ 1. 登录与 /api/ping');
    T('1a /api/ping 正常且磁盘可写', ping.ok === true && ping.diskOk === true, `roster=${ping.roster} lessons=${ping.lessons} llm=${ping.llm}`);
    const rl = await Promise.all([login(A), login(B), login(C)]);
    T('1b 三名学生登录成功并签发 24 位 tk', rl.every((r) => r.json && r.json.ok === true && r.json.tk && r.json.tk.length === 24), `sid=${A.sid},${B.sid},${C.sid}`);
    const rIdx = await req(port, 'GET', '/');
    T('1c 学生首页 HTTP 200', rIdx.status === 200 && rIdx.text.includes('地球秘境'), `bytes=${rIdx.text.length}`);

    /* ═══════ 2. /api/exam/list 不串号 + 名次 ═══════ */
    console.log('\n▶ 2. /api/exam/list 只显示本人成绩 + 班内名次');
    const paper = JSON.parse(fs.readFileSync(path.join(ROOT, 'content', 'exam', 'u1.json'), 'utf8'));
    const correct = paper.choice.map((q) => Number(q.a));
    const wrong = paper.choice.map((q) => (Number(q.a) + 1) % 4);
    const cp = Number(paper.choicePoint) || 4;
    const expectA = correct.length * cp;
    const subB = await req(port, 'POST', '/api/exam/submit', { sid: B.sid, student: B.name, tk: B.tk, paper: 'u1', choice: wrong, big: [], sec: 60000 });
    await sleep(30);
    const subA = await req(port, 'POST', '/api/exam/submit', { sid: A.sid, student: A.name, tk: A.tk, paper: 'u1', choice: correct, big: [], sec: 60000 });
    T('2a 同班两名学生交卷得分不同（B 后交的是低分卷）', subA.json && subB.json && subA.json.ok === true && subB.json.ok === true && subA.json.result && subA.json.result.score === expectA && subB.json.result && subB.json.result.score === 0, `A=${subA.json && subA.json.result && subA.json.result.score}/${expectA} B=${subB.json && subB.json.result && subB.json.result.score}`);
    const examList = (stu) => req(port, 'GET', `/api/exam/list?sid=${encodeURIComponent(stu.sid)}&name=${encodeURIComponent(stu.name)}&tk=${encodeURIComponent(stu.tk)}`);
    const u1row = (r) => ((r.json && r.json.list) || []).find((e) => e.id === 'u1' || String(e.url || '').includes('paper=u1')) || null;
    const la = await examList(A), lb = await examList(B);
    const ra = u1row(la), rb = u1row(lb);
    T('2b 各自查询只看到本人分数，绝不串号', !!ra && !!rb && ra.score === expectA && rb.score === 0, `A见到=${ra && ra.score} B见到=${rb && rb.score}`);
    T('2c 班内 rank 与 clsTotal 正确', !!ra && !!rb && ra.rank === 1 && rb.rank === 2 && ra.clsTotal === 2 && rb.clsTotal === 2, `A: rank=${ra && ra.rank}/${ra && ra.clsTotal}, B: rank=${rb && rb.rank}/${rb && rb.clsTotal}`);
    const laBad = await req(port, 'GET', `/api/exam/list?sid=${encodeURIComponent(A.sid)}&name=${encodeURIComponent(A.name)}&tk=bad-token`);
    T('2d 无效 tk 查不到任何成绩', u1row(laBad) && u1row(laBad).score === null, `score=${u1row(laBad) && u1row(laBad).score}`);

    /* ═══════ 3. checkRoster 判空修复 ═══════ */
    console.log('\n▶ 3. checkRoster 失败分支生效（错误姓名 / 不存在学号返回中文原因）');
    const badName = await req(port, 'POST', '/api/exam/submit', { sid: A.sid, student: '错名同学', tk: A.tk, paper: 'u1', choice: [] });
    T('3a exam/submit 错误姓名 → ok:false + 原因', badName.json && badName.json.ok === false && /学号与姓名不一致/.test(badName.json.err || ''), badName.json && badName.json.err);
    const badSid = await req(port, 'POST', '/api/exam/submit', { sid: '00000000', student: '查无此人', tk: 'x', paper: 'u1', choice: [] });
    T('3b exam/submit 不存在学号 → ok:false + 名单原因', badSid.json && badSid.json.ok === false && /名单/.test(badSid.json.err || ''), badSid.json && badSid.json.err);
    const mineBad = await req(port, 'GET', `/api/exam/mine?sid=${encodeURIComponent(A.sid)}&name=${encodeURIComponent('错名同学')}&tk=${encodeURIComponent(A.tk)}`);
    T('3c exam/mine 错误姓名 → ok:false + 原因', mineBad.json && mineBad.json.ok === false && /学号与姓名不一致/.test(mineBad.json.err || ''), mineBad.json && mineBad.json.err);
    const mineOk = await req(port, 'GET', `/api/exam/mine?sid=${encodeURIComponent(A.sid)}&name=${encodeURIComponent(A.name)}&tk=${encodeURIComponent(A.tk)}`);
    T('3d exam/mine 正确身份 → 返回本人成绩', mineOk.json && mineOk.json.ok === true && (mineOk.json.rows || []).some((r) => r.paper === 'u1' && r.score === expectA));
    const mal = await req(port, 'POST', '/api/exam/submit', { sid: C.sid, student: C.name, tk: C.tk, paper: 'u1', choice: 'oops', big: { bad: 1 }, sec: 1000 });
    const ping2 = await req(port, 'GET', '/api/ping');
    T('3e 畸形 choice/big（非数组）不再把服务打崩', mal.status === 200 && mal.json && mal.json.ok === true && ping2.status === 200 && ping2.json && ping2.json.ok === true, `status=${mal.status}`);

    /* ═══════ 4. reset-student 不误删成绩 ═══════ */
    console.log('\n▶ 4. /api/reset-student 重置普通课时不误删单元测试成绩');
    const rst1 = await req(port, 'POST', '/api/reset-student', { sid: A.sid, lesson: '3.1' }, TH);
    const la2 = await examList(A);
    T('4a reset-student(lesson=3.1) → u1 成绩与名次完好', rst1.json && rst1.json.ok === true && u1row(la2) && u1row(la2).score === expectA && u1row(la2).rank === 1, `removed=${rst1.json && rst1.json.removed} 剩余 u1 分数=${u1row(la2) && u1row(la2).score}`);
    const rst2 = await req(port, 'POST', '/api/reset-student', { sid: B.sid, lesson: 'u1' }, TH);
    const lb2 = await examList(B);
    T('4b reset-student(lesson=u1) 只删除该试卷记录', rst2.json && rst2.json.ok === true && u1row(lb2) && u1row(lb2).score === null, `B 的 u1=${u1row(lb2) && u1row(lb2).score}`);

    /* ═══════ 5. /api/act/coach 鉴权 + 限流 + 缓存 ═══════ */
    console.log('\n▶ 5. /api/act/coach 学生令牌鉴权 + 限流 6 次/分 + 缓存');
    const noAuth = await req(port, 'POST', '/api/act/coach', { stage: 'probe', uid: '3.3', lesson: '3.3', argue: '测试内容测试内容测试内容测试内容', hypo: 'x', pred: 'y' });
    T('5a 不带 tk → HTTP 403', noAuth.status === 403 && noAuth.json && noAuth.json.ok === false, `status=${noAuth.status} err=${noAuth.json && noAuth.json.err}`);
    const prefix = { stage: 'probe', uid: '3.3', lesson: '3.3', hypo: '热力环流测试', pred: '近地面受热空气上升', argue: '因为地面冷热不均导致空气垂直运动形成热力环流', memo: '测试', table: {}, judge: '' };
    const bodyC = Object.assign({}, prefix, { sid: C.sid, name: C.name, tk: C.tk });
    const resp = [];
    for (let i = 0; i < 7; i++) resp.push(await req(port, 'POST', '/api/act/coach', bodyC));
    T('5b 有效学生 tk 首次请求 → HTTP 200', resp[0].status === 200 && resp[0].json && resp[0].json.ok === true, `status=${resp[0].status} engine=${resp[0].json && resp[0].json.engine}`);
    T('5c 相同内容第二次命中缓存（cached:true，不重复调外部模型）', resp[1].status === 200 && resp[1].json && resp[1].json.cached === true);
    /* 第二阶段起「缓存命中不扣额度」：上面 1 次真实计算 + 6 次缓存命中后，还能再发 5 次不同内容（共 6 次计费），第 7 次才 429 */
    const more = [];
    for (let i = 0; i < 5; i++) more.push(await req(port, 'POST', '/api/act/coach', Object.assign({}, bodyC, { hypo: '限流测试变体' + i })));
    const over = await req(port, 'POST', '/api/act/coach', Object.assign({}, bodyC, { hypo: '限流测试变体-超出' }));
    T('5d 缓存命中不扣额度；同一学生每分钟超过 6 次真实计算 → 第 7 次 HTTP 429 rateLimited',
      more.every((r) => r.status === 200 && r.json && r.json.ok === true) && over.status === 429 && over.json && over.json.rateLimited === true && /频繁/.test(over.json.err || ''),
      `5 distinct statuses=${more.map((r) => r.status).join(',')} 7th=${over.status} err=${over.json && over.json.err}`);
    const teachCall = await req(port, 'POST', '/api/act/coach', Object.assign({}, bodyC, { hypo: '教师调试调用' }), TH);
    T('5e 教师口令豁免限流 → HTTP 200', teachCall.status === 200 && teachCall.json && teachCall.json.ok === true, `status=${teachCall.status}`);

    /* ═══════ 6. 作品拆盘存储 / 异步防抖 / 备份恢复 ═══════ */
    console.log('\n▶ 6. 作品 HTML 拆盘存储 + backup/restore 完整往返');
    const workHtml = '<!DOCTYPE html><html><head><title>p1</title></head><body><h1>测试作品</h1><p id="p1">' + 'A'.repeat(1024 * 1024) + '</p></body></html>';
    const revHtml = workHtml.replace('<h1>测试作品</h1>', '<h1>测试作品·修改稿</h1><p>已按意见改</p>');
    const sub = await req(port, 'POST', '/api/peer/submit', { sid: A.sid, student: A.name, tk: A.tk, lesson: '3.1', title: '模拟作品1MB', html: workHtml });
    T('6a 提交约 1MB 作品成功', sub.status === 200 && sub.json && sub.json.ok === true, `status=${sub.status} bytes=${Buffer.byteLength(workHtml)}`);
    const rev = await req(port, 'POST', '/api/peer/revise', { sid: A.sid, student: A.name, tk: A.tk, lesson: '3.1', note: '按AI点评意见补充了标注并修正了一处数值错误', html: revHtml });
    T('6b 提交修改稿成功', rev.status === 200 && rev.json && rev.json.ok === true, `status=${rev.status} err=${rev.json && (rev.json.err || '')}`);

    /* 等待 1.5s 防抖窗口后的异步落盘完成（P0-2 起 peer 存 SQLite kv(store='peer')） */
    let peerTxt = '', peerJ = null;
    const { DatabaseSync } = require('node:sqlite');
    const db = new DatabaseSync(path.join(dataDir, 'geo.db'));
    for (let i = 0; i < 40; i++) {
      const row = db.prepare('select v from kv where store=? and k=?').get('peer', 'works');
      if (row) {
        const rv = db.prepare('select v from kv where store=? and k=?').get('peer', 'revise');
        peerTxt = row.v;
        try { peerJ = { works: JSON.parse(row.v), revise: rv ? JSON.parse(rv.v) : {} }; } catch (e) { peerJ = null; }
        const w0 = peerJ && peerJ.works && peerJ.works[A.sid + '|3.1'];
        if (w0 && w0.htmlFile && w0.v1File && peerJ.revise && peerJ.revise[A.sid + '|3.1'] && peerJ.revise[A.sid + '|3.1'].htmlFile) break;
      }
      await sleep(200);
    }
    db.close();
    const wid = A.sid + '|3.1';
    const wRec = peerJ && peerJ.works && peerJ.works[wid];
    const rRec = peerJ && peerJ.revise && peerJ.revise[wid];
    T('6c peer.json 体积 < 20KB 且不含 HTML 全文（防抖异步落盘完成）', !!wRec && Buffer.byteLength(peerTxt) < 20 * 1024 && !wRec.html && !wRec.v1 && !(rRec && rRec.html), `peer.json=${Buffer.byteLength(peerTxt)} bytes`);
    const absOf = (rel) => path.join(dataDir, 'works', rel);
    const curOk = wRec && wRec.htmlFile && fs.existsSync(absOf(wRec.htmlFile)) && fs.readFileSync(absOf(wRec.htmlFile), 'utf8') === revHtml;
    const v1Ok = wRec && wRec.v1File && fs.existsSync(absOf(wRec.v1File)) && fs.readFileSync(absOf(wRec.v1File), 'utf8') === workHtml;
    const revOk = rRec && rRec.htmlFile && fs.existsSync(absOf(rRec.htmlFile)) && fs.readFileSync(absOf(rRec.htmlFile), 'utf8') === revHtml;
    T('6d HTML 实体文件正确落在 data/works/（cur / v1 / rev 三份）', curOk && v1Ok && revOk, `cur=${wRec && wRec.htmlFile} v1=${wRec && wRec.v1File} rev=${rRec && rRec.htmlFile}`);

    const bk = await req(port, 'GET', '/api/backup', null, TH);
    let bundle = null;
    try { bundle = JSON.parse(bk.text); } catch (e) { bundle = null; }
    T('6e /api/backup version=2 且内联 html/v1/revise.html（兼容旧格式）',
      !!bundle && bundle.version === 2 && bundle.peer.works[wid].html === revHtml && bundle.peer.works[wid].v1 === workHtml && bundle.peer.revise[wid].html === revHtml,
      `status=${bk.status} bytes=${bk.text.length}`);

    const prst = await req(port, 'POST', '/api/peer/reset', {}, TH);
    T('6f /api/peer/reset 清空互评数据并删除作品文件', prst.json && prst.json.ok === true && !fs.existsSync(path.join(dataDir, 'works', '3.1')), `worksDirExists=${fs.existsSync(path.join(dataDir, 'works', '3.1'))}`);

    const rstr = await req(port, 'POST', '/api/restore', { bundleBase64: Buffer.from(bk.text, 'utf8').toString('base64') }, TH);
    T('6g /api/restore 恢复成功', rstr.json && rstr.json.ok === true, `status=${rstr.status} body=${(rstr.text || '').slice(0, 120)}`);
    const tasksB = await req(port, 'GET', `/api/peer/tasks?sid=${encodeURIComponent(B.sid)}&student=${encodeURIComponent(B.name)}&tk=${encodeURIComponent(B.tk)}&lesson=3.1`);
    const todoW = ((tasksB.json && tasksB.json.todo) || []).find((x) => x.id === wid);
    T('6h 恢复后经 /api/peer/tasks 核对作品源码逐字一致', !!todoW && todoW.html === revHtml, `htmlLen=${todoW && todoW.html && todoW.html.length} expect=${revHtml.length}`);
    let peerTxt2 = '';
    try { peerTxt2 = fs.readFileSync(peerFile, 'utf8'); } catch (e) {}
    T('6i 恢复后 peer.json 仍 < 20KB 且作品文件已重新落盘', Buffer.byteLength(peerTxt2) < 20 * 1024 && fs.existsSync(absOf(wRec.htmlFile)) && fs.readFileSync(absOf(wRec.htmlFile), 'utf8') === revHtml && fs.existsSync(absOf(rRec.htmlFile)), `peer.json=${Buffer.byteLength(peerTxt2)} bytes`);

    /* 看板：peerTopByCls 复合键 + snapshot 缓存 */
    const snap = await req(port, 'GET', '/api/snapshot', null, TH);
    const clsKey = String(clsName).replace(/[\s　]+/g, '').replace(/[()（）]/g, '');
    T('6j /api/snapshot 正常返回，peerTopByCls 改用「课时|班级」复合键',
      snap.status === 200 && snap.json && snap.json.peerTopByCls && Object.prototype.hasOwnProperty.call(snap.json.peerTopByCls, '3.1|' + clsKey),
      `keys=${snap.json && snap.json.peerTopByCls ? Object.keys(snap.json.peerTopByCls).join(',') : '无'}`);

    /* ═══════ 6b. 老 peer.json 启动无损迁移 ═══════ */
    console.log('\n▶ 6K. 启动自动迁移：老 peer.json 内联 HTML → data/works/');
    const legacyDir = path.join(tmpRoot, 'legacy-data');
    fs.mkdirSync(legacyDir, { recursive: true });
    const legacyWork = { id: 'LGC1|3.1', sid: 'LGC1', name: '迁移生', cls: clsName, title: '老作品', lesson: '3.1', html: '<html><body>LEGACY-CUR-123</body></html>', v1: '<html><body>LEGACY-V1-456</body></html>', ts: 1, updatedAt: 1 };
    const legacyRev = { id: 'LGC1|3.1', sid: 'LGC1', name: '迁移生', cls: clsName, lesson: '3.1', note: '老修改稿', round: 1, html: '<html><body>LEGACY-REV-789</body></html>', ts: 2 };
    fs.writeFileSync(path.join(legacyDir, 'peer.json'), JSON.stringify({ works: { 'LGC1|3.1': legacyWork }, reviews: {}, badges: {}, revise: { 'LGC1|3.1': legacyRev }, ai: {} }));
    const port2 = await getFreePort();
    const child2 = startServer(port2, legacyDir, TEACHER);
    children.push(child2);
    await waitPing(port2, child2);
    let legacyOk = false, legacyInfo = '';
    const dbLegacy = new DatabaseSync(path.join(legacyDir, 'geo.db'));
    for (let i = 0; i < 30; i++) {
      try {
        const wRow = dbLegacy.prepare('select v from kv where store=? and k=?').get('peer', 'works');
        const rRow = dbLegacy.prepare('select v from kv where store=? and k=?').get('peer', 'revise');
        if (!wRow || !rRow) { await sleep(200); continue; }
        const w = JSON.parse(wRow.v)['LGC1|3.1'], r = JSON.parse(rRow.v)['LGC1|3.1'];
        if (w && w.htmlFile && !w.html && w.v1File && !w.v1 && r && r.htmlFile && !r.html) {
          const f1 = fs.readFileSync(path.join(legacyDir, 'works', w.htmlFile), 'utf8');
          const f2 = fs.readFileSync(path.join(legacyDir, 'works', w.v1File), 'utf8');
          const f3 = fs.readFileSync(path.join(legacyDir, 'works', r.htmlFile), 'utf8');
          legacyOk = f1 === legacyWork.html && f2 === legacyWork.v1 && f3 === legacyRev.html && Buffer.byteLength(wRow.v) < 4096;
          legacyInfo = `cur=${w.htmlFile} v1=${w.v1File} rev=${r.htmlFile} sqlite_peer_works=${Buffer.byteLength(wRow.v)}B`;
          break;
        }
      } catch (e) { /* 等防抖写入 */ }
      await sleep(200);
    }
    dbLegacy.close();
    T('6k 老数据启动后自动拆盘（三份内容无损、peer.json 清掉内联大串）', legacyOk, legacyInfo);
    await stopServer(child2);

    /* ═══════ 7. 静态扫描断言 ═══════ */
    console.log('\n▶ 7. 静态扫描：iframe 沙箱 & 首页暗色进度条');
    let iframeTotal = 0;
    const iframeBad = [];
    const lessonDirs = fs.readdirSync(path.join(ROOT, 'lessons')).filter((d) => fs.existsSync(path.join(ROOT, 'lessons', d, 'index.html')));
    lessonDirs.forEach((d) => {
      const html = fs.readFileSync(path.join(ROOT, 'lessons', d, 'index.html'), 'utf8');
      const tags = html.match(/<iframe\b[^>]*>/gi) || [];
      tags.forEach((t) => {
        iframeTotal++;
        const hasSandbox = /sandbox\s*=\s*"allow-scripts"/.test(t);
        const bad = /allow-same-origin|allow-top-navigation/i.test(t);
        if (!hasSandbox || bad) iframeBad.push(d + ' :: ' + t.slice(0, 140));
      });
    });
    T('7a 全部课时页内 iframe 均含 sandbox="allow-scripts" 且无 allow-same-origin', iframeTotal > 0 && iframeBad.length === 0, `iframes=${iframeTotal} docs=${lessonDirs.length}${iframeBad.length ? ' 违规=' + iframeBad[0] : ''}`);
    const idxHtml = fs.readFileSync(path.join(ROOT, 'public', 'index.html'), 'utf8');
    const themeV2 = fs.existsSync(path.join(ROOT, 'public', 'theme-v2.css')) ? fs.readFileSync(path.join(ROOT, 'public', 'theme-v2.css'), 'utf8') : '';
    T('7b 首页进度条横幅非白底（v2 主题 class 化）',
      /我的闯关进度/.test(idxHtml) && !/background\s*:\s*#fff/i.test(idxHtml) &&
      /v2-banner/.test(idxHtml) && /\.v2-banner\s*\{[^}]*linear-gradient/i.test(themeV2));
    const adminHtml = fs.readFileSync(path.join(ROOT, 'public', 'admin.html'), 'utf8');
    T('7c admin.html 已适配 peerTopByCls 复合键', adminHtml.includes('peerTopByCls') && adminHtml.includes('peerNormCls'));
    const srvTxt = fs.readFileSync(path.join(ROOT, 'server.js'), 'utf8');
    T('7d server.js 中 function peerSave() 只定义一次', (srvTxt.match(/function peerSave\s*\(/g) || []).length === 1, `count=${(srvTxt.match(/function peerSave\s*\(/g) || []).length}`);
    T('7e 前端两个探究课时的 actApi 已随请求附带 sid/name/tk', ['3.3 大气热力环流', '6.1 海水的性质·盐度'].every((d) => {
      const h = fs.readFileSync(path.join(ROOT, 'lessons', d, 'index.html'), 'utf8');
      return h.includes("payload.sid") && h.includes("payload.tk = window.HUB_TOKEN");
    }));

    /* ═══════ 8. 全课时回归 ═══════ */
    console.log('\n▶ 8. 回归全部课时页：HTTP 200 + 注入脚本语法检查');
    const ls = await req(port, 'GET', '/api/lessons');
    const list = (ls.json && ls.json.list) || [];
    T('8a /api/lessons 返回 ≥20 个课时', list.length >= 20, `count=${list.length}`);
    const badPages = [];
    let injectChecked = 0;
    const injErr = [];
    for (const L of list) {
      const r = await req(port, 'GET', L.url);
      if (r.status !== 200) { badPages.push(`${L.no} HTTP ${r.status}`); continue; }
      const h = r.text;
      if (!h.includes('ONLINE-IDENTITY-2026') || !h.includes('TOKEN-SCRUB-2026') || !h.includes('ACHIEVE-CARD-2026')) { badPages.push(`${L.no} 缺注入标记`); continue; }
      const scripts = [...h.matchAll(/<script\b[^>]*>([\s\S]*?)<\/script>/gi)].map((m) => m[1]);
      scripts.filter((s) => s.includes('ONLINE-IDENTITY-2026') || s.includes('ACHIEVE-CARD-2026')).forEach((s) => {
        injectChecked++;
        try { new Function(s); } catch (e) { injErr.push(`${L.no}: ${e.message}`); }
      });
    }
    T('8b 全部课时页 HTTP 200 且身份绑定/令牌擦除/成就卡注入齐全', badPages.length === 0, `pages=${list.length}${badPages.length ? ' 问题: ' + badPages.slice(0, 3).join('; ') : ''}`);
    T('8c readLessonPage 注入脚本语法无误', injectChecked >= list.length && injErr.length === 0, `scripts=${injectChecked} errors=${injErr.slice(0, 2).join(' | ')}`);

  } catch (e) {
    console.error('\n⛔ 验收脚本异常：' + (e && e.stack || e));
    failed++;
  } finally {
    for (const c of children) { try { await stopServer(c); } catch (e) {} }
    try { fs.rmSync(tmpRoot, { recursive: true, force: true }); } catch (e) {}
  }

  console.log('\n════════════════════════════════════════');
  console.log(`验收结果：PASS ${passed} 项，FAIL ${failed} 项`);
  console.log('════════════════════════════════════════');
  if (failed > 0) { exitCode = 1; console.log(lines.filter((l) => l.startsWith('[FAIL]')).join('\n')); }
  process.exit(exitCode);
})();