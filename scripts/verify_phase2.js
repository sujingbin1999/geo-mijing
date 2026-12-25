#!/usr/bin/env node
/**
 * verify_phase2.js —— 第二阶段（AI 导学大脑重构）自动化验收脚本
 *
 * 用法：  node scripts/verify_phase2.js
 *
 * 规则：
 *   1. 启动独立测试端口 + 临时数据目录（GEO_DATA_DIR），绝不触碰正式 data/；
 *   2. 内置零依赖 Mock OpenAI 兼容服务器（模拟豆包 / 深度思考模型），
 *      通过 LLM_BASE_URL / LLM_API_KEY / LLM_MODEL 指向本地端口 → 不花真实 API 费用；
 *   3. 全部断言 PASS 退出码 0；结束后自动顺带回归 verify_phase1.js。
 */
'use strict';

const http = require('node:http');
const fs = require('node:fs');
/* P0-2：会话与遥测已落 SQLite kv，不再直接读 JSON 文件 */
const { DatabaseSync: _DB2 } = require('node:sqlite');
function readStoreAll(dir, store) {
  const out = {};
  try { const db = new _DB2(path.join(dir, 'geo.db')); db.prepare('select k,v from kv where store=?').all(store).forEach((r) => { try { out[r.k] = JSON.parse(r.v); } catch (e) {} }); db.close(); } catch (e) {}
  return out;
}
const os = require('node:os');
const path = require('node:path');
const net = require('node:net');
const vm = require('node:vm');
const crypto = require('node:crypto');
const { spawn, spawnSync } = require('node:child_process');

const ROOT = path.resolve(__dirname, '..');
/* 仓库体验：没有真实名单时回退到示例名单 */
const ROSTER_PATH = (() => { const a = path.join(ROOT, 'data', 'private', 'roster.json'); return fs.existsSync(a) ? a : path.join(ROOT, 'data', 'private', 'roster.example.json'); })();
const NODE = process.execPath;

let passed = 0, failed = 0;
function T(name, cond, detail) {
  const tag = cond ? 'PASS' : 'FAIL';
  console.log((cond ? '  ✅ ' : '  ❌ ') + `[${tag}] ${name}${detail ? '  —— ' + detail : ''}`);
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

/* ─────────── 本地零依赖 Mock OpenAI 兼容服务器 ─────────── */
function startMockLlm() {
  const state = { captures: [], handler: null };
  const srv = http.createServer((rq, rs) => {
    const chunks = [];
    rq.on('data', (c) => chunks.push(c));
    rq.on('end', () => {
      let body = {};
      try { body = JSON.parse(Buffer.concat(chunks).toString('utf8')); } catch (e) { body = {}; }
      const msgs = Array.isArray(body.messages) ? body.messages : [];
      const sys = msgs.filter((m) => m.role === 'system').map((m) => String(m.content || '')).join('\n');
      const user = msgs.filter((m) => m.role === 'user').map((m) => String(m.content || '')).join('\n');
      const cap = { sys, user, body, ts: Date.now() };
      state.captures.push(cap);
      /* handler 返回字符串 → 原样作为 content；返回 null/undefined → 用默认回复 */
      let content = null;
      try { if (state.handler) content = state.handler(cap); } catch (e) { content = null; }
      if (content == null) content = defaultMockReply(sys, user);
      const out = {
        id: 'mock-' + state.captures.length, object: 'chat.completion', created: Math.floor(Date.now() / 1000),
        model: body.model || 'mock-doubao',
        choices: [{ index: 0, message: { role: 'assistant', content: String(content) }, finish_reason: 'stop' }],
      };
      rs.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
      rs.end(JSON.stringify(out));
    });
  });
  return new Promise((resolve) => {
    srv.listen(0, '127.0.0.1', () => resolve({ srv, state, port: srv.address().port }));
  });
}
/* 默认回复：按系统提示词识别是「作品点评 / 探究追问 / 探究体检 / 苏格拉底对话」 */
function defaultMockReply(sys, user) {
  if (/点评学生做的地理学习网页作品/.test(sys)) {
    return JSON.stringify({ score: null, head: '', strengths: [], problems: [], summary: [], misconceptions: [] });
  }
  if (/高中地理探究活动的评审员/.test(sys)) {
    return JSON.stringify({
      score: 3.5, dims: { 现象: 3.5, 证据: 3, 成因: 3.5, 影响: 3, 建议: 3 },
      missing: ['缺深层水来源'], comment: '证据引用较完整，继续补成因',
      summary: '学生已写出表层盐度的差异。',
      fixes: [{ seg: '成因', issue: '成因段缺少水量收支对比', how: '补上蒸发与降水的对比', ref: '教材相关页码' }],
      misconceptions: [],
    });
  }
  if (/高中地理探究活动的助教/.test(sys)) {
    return JSON.stringify({
      questions: ['你的依据来自教材哪一处？', '这两个变量的差别说明了什么？'],
      gap: '缺少关键变量的对比', hint: '回到教材示意图找证据', misconceptions: [],
    });
  }
  if (/苏格拉底式导师/.test(sys)) {
    return JSON.stringify({
      reply: '你这句话的依据在教材哪一处？能具体说说吗？',
      scaffoldHint: '对照教材示意图，看看哪个变量发生了变化。',
      misconceptions: [],
    });
  }
  return JSON.stringify({ questions: ['请再想想你的依据。'], gap: '', hint: '' });
}

let serverLog = '';
function startServer(port, dataDir, teacherToken, llmPort) {
  const child = spawn(NODE, [path.join(ROOT, 'server.js')], {
    cwd: ROOT,
    env: Object.assign({}, process.env, {
      PORT: String(port),
      GEO_DATA_DIR: dataDir,
      GEO_ROSTER: ROSTER_PATH,
      TEACHER_TOKEN: teacherToken,
      SECRET: 'phase2-verify-secret',
      LLM_BASE_URL: 'http://127.0.0.1:' + llmPort,
      LLM_API_KEY: 'mock-key-phase2',
      LLM_MODEL: 'mock-doubao-thinking',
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
/* 静态扫描：把 HTML 里所有 <script> 抠出来做语法编译（不执行） */
function checkInlineScripts(html) {
  const out = [];
  const re = /<script\b[^>]*>([\s\S]*?)<\/script>/gi;
  let m;
  while ((m = re.exec(html))) {
    const code = m[1];
    if (!code.trim()) continue;
    try { new vm.Script(code, { filename: 'inline.js' }); }
    catch (e) { out.push(e.message); }
  }
  return out;
}

/* ─────────── 主流程 ─────────── */
(async function main() {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'geo-phase2-'));
  const dataDir = path.join(tmpRoot, 'data');
  fs.mkdirSync(dataDir, { recursive: true });
  const TEACHER = 'p2-teacher-' + crypto.randomBytes(4).toString('hex');
  const TH = { 'x-teacher-token': TEACHER };
  const children = [];
  let mock = null;
  let exitCode = 0;

  try {
    /* 名单：取同班前 4 名学生 */
    const rosterRaw = JSON.parse(fs.readFileSync(ROSTER_PATH, 'utf8'));
    const classes = rosterRaw.classes || rosterRaw;
    const clsName = Object.keys(classes)[0];
    const arr = classes[clsName];
    const pick = (it) => Array.isArray(it) ? { sid: String(it[0]).trim(), name: String(it[1]).trim() } : { sid: String(it.sid).trim(), name: String(it.name).trim() };
    const clsOf = (stu) => Object.assign({ cls: clsName }, pick(stu));
    const STU = [clsOf(arr[0]), clsOf(arr[1]), clsOf(arr[2]), clsOf(arr[3])];

    mock = await startMockLlm();
    const port = await getFreePort();
    const child = startServer(port, dataDir, TEACHER, mock.port);
    children.push(child);
    const ping = await waitPing(port, child);
    T('0 测试服务 + 本地 Mock LLM 启动成功', ping.ok === true && ping.diskOk === true && !!ping.llm, `llm=${ping.llm} mockPort=${mock.port}`);

    const login = async (stu) => {
      const r = await req(port, 'POST', '/api/login', { sid: stu.sid, name: stu.name });
      if (r.json && r.json.ok) { stu.tk = r.json.tk; stu.cls = r.json.cls || stu.cls; }
      return r;
    };
    for (const s of STU) await login(s);
    const lessonListRes = await req(port, 'GET', '/api/lessons');
    const lessons = (lessonListRes.json && lessonListRes.json.list) || [];
    const lastCap = () => mock.state.captures[mock.state.captures.length - 1];

    /* ═══════ 1. 本地 RAG 与去“人教版”核查 ═══════ */
    console.log('\n▶ 1. 本地课标 RAG 引擎 & 去“人教版”/串课核查');
    const serverSrc = fs.readFileSync(path.join(ROOT, 'server.js'), 'utf8');
    T('1a server.js 不再含「人教版」字样，也不含硬编码 /对流层|平流层/ 串课检查，全文件亦不再出现「对流层」串课词',
      !serverSrc.includes('人教版') && !/对流层\|平流层/.test(serverSrc) && !serverSrc.includes('对流层'),
      `人教版=${serverSrc.includes('人教版')} 串课正则=${/对流层\|平流层/.test(serverSrc)} 对流层=${serverSrc.includes('对流层')}`);
    T('1b server.js 已具备 phase2 核心函数（RAG / JSON 容错 / WorkProfile / 护栏 / 迷思遥测）',
      ['loadLessonKnowledge', 'buildRagPromptBlock', 'parseLlmJson', 'analyzeWorkHtml', 'guardSocraticOutput',
        'recordMisconception', 'SOCRATIC_STAGES'].every((k) => serverSrc.includes(k)));

    /* 遍历全部课时：用教师口令调 probe（教师豁免限流），抓包验证课标知识库已注入 */
    const loadedNos = [];
    const ragLens = [];
    let cap32 = null, capR3 = null;
    for (const l of lessons) {
      const r = await req(port, 'POST', '/api/act/coach', { stage: 'probe', lesson: l.no, uid: l.no, argue: '我把现象记下来了，想去解释它', pred: '', hypo: '' }, TH);
      const cap = lastCap();
      if (r.json && r.json.ok === true && /【课标知识库】/.test(cap.sys) && /湘教版/.test(cap.sys)) {
        loadedNos.push(l.no);
        if (l.no === '3.2') cap32 = cap;
        if (l.no === 'R3') capR3 = cap;
        const a = cap.sys.indexOf('【课标知识库 · ');
        const b = cap.sys.indexOf('【零幻觉铁律】');
        if (a >= 0 && b > a) ragLens.push(b - a);
      }
    }
    T('1c loadLessonKnowledge 经完整运行时链路加载 ≥20 个课时课标知识库（湘教版）',
      loadedNos.length >= 20 && lessons.length >= 20, `loaded=${loadedNos.length}/${lessons.length}`);
    const maxRag = ragLens.length ? Math.max.apply(null, ragLens) : 0;
    T('1d RAG 注入文本受控（≤1200 字）且含「课标要求 → 核心知识点 → 高频迷思 pit」三段',
      ragLens.length >= 20 && maxRag <= 1240 && ragLens.every((n) => n > 80) && (function () {
        if (!cap32) return false;
        return /一、课标要求/.test(cap32.sys) && /二、核心知识点/.test(cap32.sys) && /三、高频迷思与易错陷阱/.test(cap32.sys);
      })(), `captures=${ragLens.length} maxLen=${maxRag}`);
    T('1e 3.2 抓包内容包含本课时 kp（含 P40—P42 页码）与 pit 文本',
      !!cap32 && /大气对太阳辐射的削弱作用/.test(cap32.sys) && /P40—P42/.test(cap32.sys) && /三种削弱作用的选择性是本节核心/.test(cap32.sys),
      cap32 ? `kp=${/大气对太阳辐射的削弱作用/.test(cap32.sys)} book=${/P40—P42/.test(cap32.sys)} pit=${/三种削弱作用的选择性是本节核心/.test(cap32.sys)}` : 'no capture');
    T('1f R3 复习课抓包内容包含「大气的组成」且页码来自 meta.book / kp.book',
      !!capR3 && /大气的组成/.test(capR3.sys) && /湘教版/.test(capR3.sys) && /P52/.test(capR3.sys), capR3 ? 'ok' : 'no capture');

    /* 多种写法识别：3.2 / u32 / 3.2 大气受热过程 / R3 / rev3 */
    const fmtTests = [
      { q: '3.2', need: ['大气受热过程', 'P40—P42'] },
      { q: 'u32', need: ['大气受热过程', 'P40—P42'] },
      { q: '3.2 大气受热过程', need: ['大气受热过程', 'P40—P42'] },
      { q: 'R3', need: ['大气的组成', '湘教版'] },
      { q: 'rev3', need: ['大气的组成', '湘教版'] },
    ];
    let fmtOk = 0, fmtDetail = [];
    for (const ft of fmtTests) {
      const r = await req(port, 'POST', '/api/act/coach', { stage: 'probe', lesson: ft.q, uid: ft.q, argue: '写法识别测试-' + ft.q, pred: '', hypo: '' }, TH);
      const cap = lastCap();
      const ok = !!(r.json && r.json.ok) && ft.need.every((s) => cap.sys.includes(s));
      if (ok) fmtOk++;
      fmtDetail.push(ft.q + ':' + (ok ? 'ok' : 'FAIL'));
    }
    T('1g "3.2" / "u32" / "3.2 大气受热过程" / "R3" / "rev3" 多种写法都能定位到正确的课时知识库',
      fmtOk === fmtTests.length, fmtDetail.join(' '));

    /* ═══════ 2. 豆包 / 深度思考模型 JSON 容错解析 ═══════ */
    console.log('\n▶ 2. 豆包 / 深度思考模型 JSON 容错解析（<think> + 代码围栏 + 损坏 + 半截）');
    mock.state.handler = (cap) => {
      if (/探究活动的助教/.test(cap.sys) && cap.user.includes('JSON容错A')) {
        return '<think>内部推理：先判断学生缺什么，再组织追问</think>\n```json\n{"questions":["追问甲：你的依据是哪一条？","追问乙：这一步说明了什么？"],"gap":"缺数据支撑","hint":"回教材找图"}\n```';
      }
      if (/探究活动的助教/.test(cap.sys) && cap.user.includes('JSON容错B')) {
        return '<think>思考到一半就断了…… {坏了</think>这不是 JSON：<<一段损坏的文本>>';
      }
      if (/探究活动的助教/.test(cap.sys) && cap.user.includes('JSON容错C')) {
        return '<think>半截输出测试</think>{"questions":["半截追问一","半截追问二还没写完';
      }
      return null;
    };
    const jA = await req(port, 'POST', '/api/act/coach', { stage: 'probe', lesson: '3.3', uid: 'u33', argue: 'JSON容错A：地面冷热不均', pred: '', hypo: '' }, TH);
    T('2a <think> + ```json 围栏的回复被完美解析，engine=llm',
      jA.status === 200 && jA.json && jA.json.ok === true && jA.json.engine === 'llm' && jA.json.questions && jA.json.questions[0] === '追问甲：你的依据是哪一条？',
      `engine=${jA.json && jA.json.engine} q=${jA.json && jA.json.questions && jA.json.questions[0]}`);
    const jB = await req(port, 'POST', '/api/act/coach', { stage: 'probe', lesson: '3.2', uid: 'u32', argue: 'JSON容错B：太阳辐射', pred: '', hypo: '' }, TH);
    const pingB = await req(port, 'GET', '/api/ping');
    T('2b 模型返回损坏非 JSON 文本：不崩、平滑降级到规则引擎并给出有效追问',
      jB.status === 200 && jB.json && jB.json.ok === true && jB.json.engine === 'rule' && Array.isArray(jB.json.questions) && jB.json.questions.length >= 1 && pingB.json && pingB.json.ok === true,
      `status=${jB.status} engine=${jB.json && jB.json.engine} q=${(jB.json && jB.json.questions || []).length}`);
    const jC = await req(port, 'POST', '/api/act/coach', { stage: 'probe', lesson: '3.2', uid: 'u32', argue: 'JSON容错C：大气逆辐射', pred: '', hypo: '' }, TH);
    T('2c 偶发半截 JSON：自动补齐括号恢复解析，engine=llm',
      jC.status === 200 && jC.json && jC.json.ok === true && jC.json.engine === 'llm' && (jC.json.questions || [])[0] === '半截追问一',
      `engine=${jC.json && jC.json.engine} q=${JSON.stringify(jC.json && jC.json.questions)}`);
    mock.state.handler = null;

    /* ═══════ 3. HTML / SVG / 交互结构化解析 + 消除串课 ═══════ */
    console.log('\n▶ 3. HTML 地理作品结构化解析（SVG 标注 / 交互控件）+ 消除串课');
    const goodHtml = '<!DOCTYPE html><html><head><title>大气受热过程动态示意</title></head><body>' +
      '<h1>大气受热过程</h1>' +
      '<p>太阳短波辐射穿过大气时会被反射、散射与吸收，削弱作用让到达地面的太阳辐射减少。' +
      '地面吸收后增温，再以长波辐射的形式向上传递；大气增温后向下放出大气逆辐射，把热量还给地面。' +
      '拖动下面的滑块可以改变太阳高度角，观察到达地面的辐射强弱变化，并对照课本示意图完成标注。</p>' +
      '<svg width="400" height="200" viewBox="0 0 400 200" role="img" aria-label="大气受热过程示意">' +
      '<rect x="0" y="140" width="400" height="60" fill="#b8a06a"></rect>' +
      '<line x1="80" y1="20" x2="80" y2="140" stroke="#e6a23c" stroke-width="4"></line>' +
      '<path d="M 60 120 Q 120 90 180 120" fill="none" stroke="#5b8cff"></path>' +
      '<circle cx="240" cy="90" r="14" fill="#9ecbff"></circle>' +
      '<text x="86" y="40">太阳短波辐射</text><text x="200" y="80">大气逆辐射</text>' +
      '</svg>' +
      '<label for="ang">太阳高度角</label><input id="ang" type="range" min="0" max="90" value="45">' +
      '<button id="play">播放受热过程动画</button>' +
      '<script>document.addEventListener("DOMContentLoaded",function(){document.getElementById("ang").addEventListener("input",function(){document.body.style.opacity=1;});});</script>' +
      '</body></html>';
    const emptyHtml = '<html><body><p>这是一个只有二十个字左右的空壳静态作品。</p><!-- 占位注释：用来满足提交端 html.length ≥ 60 的最小长度校验，不属于正文 --></body></html>';
    const genericHtml = '<html><head><title>我的地理学习网页作品</title></head><body><h1>学习笔记</h1><p>' +
      '这一页记录了我这节课看到的几个现象和我自己的理解，我先把观察到的东西写下来，' +
      '再用自己的话把它讲清楚。文字说明为主，后面还需要补充示意图、标注和可以动手调整的交互控件。' +
      '以上是我目前的全部内容，还在继续完善中，欢迎同学和老师给我提出修改建议。</p></body></html>';

    /* 作品点评走 LLM 时：让 Mock 返回空的 problems，使 merged.mustFix 回落到规则引擎（验证规则引擎自检清单） */
    const sA = STU[0], sB = STU[1];
    const subGood = await req(port, 'POST', '/api/peer/submit', { sid: sA.sid, student: sA.name, tk: sA.tk, lesson: '3.2', title: '大气受热过程动态示意', html: goodHtml });
    const subEmpty = await req(port, 'POST', '/api/peer/submit', { sid: sB.sid, student: sB.name, tk: sB.tk, lesson: '3.2', title: '空壳作品', html: emptyHtml });
    const sub22 = await req(port, 'POST', '/api/peer/submit', { sid: sA.sid, student: sA.name, tk: sA.tk, lesson: '2.2', title: '风成地貌学习网页', html: genericHtml });
    const sub41 = await req(port, 'POST', '/api/peer/submit', { sid: sA.sid, student: sA.name, tk: sA.tk, lesson: '4.1', title: '水循环学习网页', html: genericHtml });
    T('3a 提交 4 份测试作品成功（3.2 好/空壳 + 2.2 + 4.1）',
      [subGood, subEmpty, sub22, sub41].every((x) => x.status === 200 && x.json && x.json.ok === true),
      [subGood, subEmpty, sub22, sub41].map((x) => x.status).join(','));

    const aicoach = (stu, lesson) => req(port, 'GET', '/api/peer/aicoach?sid=' + encodeURIComponent(stu.sid) + '&student=' + encodeURIComponent(stu.name) + '&tk=' + encodeURIComponent(stu.tk) + '&lesson=' + encodeURIComponent(lesson), null, TH);
    const acGood = await aicoach(sA, '3.2');
    const pg = acGood.json && acGood.json.profile;
    T('3b 结构化解析器提取 SVG 标注文字（太阳短波辐射 / 大气逆辐射）并判定交互等级 interactive',
      !!pg && Array.isArray(pg.svgLabels) && pg.svgLabels.includes('太阳短波辐射') && pg.svgLabels.includes('大气逆辐射')
      && pg.interactivityLevel === 'interactive' && pg.svgCount === 1 && pg.hitKps && pg.hitKps.some((k) => k.k === 'u32k1'),
      pg ? `labels=${(pg.svgLabels || []).join('|')} lvl=${pg.interactivityLevel} hit=${(pg.hitKps || []).map((k) => k.k).join(',')}` : 'no profile');
    T('3c LLM 点评请求里带上了【作品结构化画像】+ SVG 标注文字 + 图标标注提示（真能“看见”学生示意图）',
      (function () {
        const caps = mock.state.captures.filter((c) => /点评学生做的地理学习网页作品/.test(c.sys));
        if (!caps.length) return false;
        const c = caps[caps.length - 1];
        return /【作品结构化画像/.test(c.user) && /太阳短波辐射/.test(c.user) && /大气逆辐射/.test(c.user)
          && /【课标知识库】/.test(c.sys) && /湘教版/.test(c.sys) && /滑块/.test(c.user) && /整体学生|互评|同学互评/.test(c.user);
      })());

    const acEmpty = await aicoach(sB, '3.2');
    const pe = acEmpty.json && acEmpty.json.profile;
    const mmEmpty = (acEmpty.json && acEmpty.json.mustFix) || [];
    T('3d 空壳作品准确标记 empty_shell / no_diagram / static_only 并给出缺失图示与知识点自检项',
      !!pe && ['empty_shell', 'no_diagram', 'static_only'].every((f) => (pe.qualityFlags || []).includes(f))
      && mmEmpty.some((m) => /缺少示意图/.test(m.topic)) && mmEmpty.some((m) => /^未涉及：/.test(m.topic))
      && mmEmpty.some((m) => /P40—P42|P42—P44/.test(m.fix || '')),
      pe ? `flags=${(pe.qualityFlags || []).join(',')} mustFix=${mmEmpty.length}` : 'no profile');

    const ac22 = await aicoach(sA, '2.2');
    const ac41 = await aicoach(sA, '4.1');
    const m22 = JSON.stringify((ac22.json && ac22.json.mustFix) || []);
    const m41 = JSON.stringify((ac41.json && ac41.json.mustFix) || []);
    T('3e 2.2 风成地貌离线规则自检全部来自本课时 kp（风蚀/风积、P32），绝不出现对流层/平流层串课',
      ac22.json && ac22.json.ok === true && /风蚀|风积|P32/.test(m22) && !/对流层|平流层/.test(m22),
      `mustFix0=${((ac22.json && ac22.json.mustFix) || [])[0] && ac22.json.mustFix[0].topic}`);
    T('3f 4.1 水循环离线规则自检全部来自本课时 kp（水循环/海陆间、P79—P80），绝不出现对流层/平流层串课',
      ac41.json && ac41.json.ok === true && /水循环|海陆间|P79|P80/.test(m41) && !/对流层|平流层/.test(m41),
      `mustFix0=${((ac41.json && ac41.json.mustFix) || [])[0] && ac41.json.mustFix[0].topic}`);

    /* ═══════ 4. 四阶苏格拉底状态机（多轮 + 向下兼容） ═══════ */
    console.log('\n▶ 4. 四阶苏格拉底状态机（diagnose → scaffold → fade → verify）与向下兼容');
    const probeCompat = await req(port, 'POST', '/api/act/coach', { stage: 'probe', uid: 'u33', lesson: '3.3', hypo: '热力环流', pred: '近地面受热空气上升', argue: '因为地面冷热不均导致空气垂直运动形成热力环流', memo: '', table: [], judge: '' }, TH);
    const jp = probeCompat.json || {};
    T('4a 原 stage:probe 入参/出参 100% 向下兼容（ok/engine/engineName/questions/gap/hint）',
      probeCompat.status === 200 && jp.ok === true && typeof jp.engine === 'string' && typeof jp.engineName === 'string'
      && Array.isArray(jp.questions) && jp.questions.length >= 1 && typeof jp.gap === 'string' && typeof jp.hint === 'string',
      `engine=${jp.engine} q=${(jp.questions || []).length}`);
    const reviewCompat = await req(port, 'POST', '/api/act/coach', {
      stage: 'review', uid: 't61', lesson: '6.1', hypo: '', pred: '', argue: '', memo: '',
      report: '现象：表层 36.0‰ 与 33.0‰ 相差约 3‰。\n证据：2000 m 处四个海区都在 34.7‰ 附近。\n成因：副热带蒸发强降水少。\n影响：影响渔业。\n建议：布放浮标监测。',
    }, TH);
    const jr = reviewCompat.json || {};
    T('4b 原 stage:review 入参/出参 100% 向下兼容（ok/score/dims/missing/comment/summary/fixes）',
      reviewCompat.status === 200 && jr.ok === true && 'score' in jr && jr.dims && typeof jr.dims === 'object'
      && Array.isArray(jr.missing) && typeof jr.comment === 'string' && typeof jr.summary === 'string' && Array.isArray(jr.fixes),
      `engine=${jr.engine} score=${jr.score}`);

    const sD = STU[3];
    const chatBody = (reply, extra) => Object.assign({ stage: 'chat', lesson: '3.2', uid: 'u32', sid: sD.sid, name: sD.name, tk: sD.tk, studentReply: reply, thinkMs: 20000, selfExplain: '我先写下自己的判断再请教导师' }, extra || {});
    const chat1 = await req(port, 'POST', '/api/act/coach', chatBody('我认为太阳辐射先加热地面，地面再加热大气', { reset: true }));
    const chat2 = await req(port, 'POST', '/api/act/coach', chatBody('因为地面长波辐射能被对流层大气中的水汽和二氧化碳吸收'));
    const chat3 = await req(port, 'POST', '/api/act/coach', chatBody('因为太阳短波辐射到达地面使地面增温，导致地面向外放出长波辐射，所以大气被加热'));
    const chat4 = await req(port, 'POST', '/api/act/coach', chatBody('如果云量骤增，白天到达地面的太阳辐射减少，气温会怎样？'));
    const chats = [chat1, chat2, chat3, chat4];
    const stagesSeen = chats.map((c) => c.json && c.json.fsm && c.json.fsm.stage);
    T('4c 连续 4 轮 stage:chat 阶段按 diagnose → scaffold → fade → verify 正确推进，turn 1→4',
      chats.every((c, i) => c.status === 200 && c.json && c.json.ok === true && c.json.fsm
        && c.json.fsm.stage === ['diagnose', 'scaffold', 'fade', 'verify'][i] && c.json.fsm.turn === i + 1
        && c.json.fsm.maxTurns === 4 && typeof c.json.fsm.reply === 'string' && c.json.fsm.reply.length > 0)
      && chats.every((c) => c.json.engine === 'llm') && chats.every((c) => c.json.fsm.nextStage === ['scaffold', 'fade', 'verify', 'verify'][chats.indexOf(c)]),
      'stages=' + stagesSeen.join('→'));
    T('4d 第 4 轮（verify）附加「半填空因果框架」，绝不直接吐标准答案',
      !!(chat4.json && chat4.json.fsm && /半填空/.test(chat4.json.fsm.scaffoldHint || '')) && !/正确答案|标准答案/.test(JSON.stringify(chat4.json.fsm)),
      chat4.json && chat4.json.fsm && String(chat4.json.fsm.scaffoldHint).slice(0, 40));

    /* 会话落盘：等 1.5s 防抖落盘完成 */
    const coachFile = path.join(dataDir, 'coach_sessions.json');
    let coachSessionDisk = null;
    for (let i = 0; i < 30; i++) {
      try {
        const j = readStoreAll(dataDir, 'coach_sessions');
        const s = j[sD.sid + '|3.2'];
        if (s && s.turn === 4) { coachSessionDisk = s; break; }
      } catch (e) {}
      await sleep(200);
    }
    T('4e 会话持久化落盘 data/coach_sessions.json（sid|3.2，turn=4，history≤8 轮，stage 推进到 verify）',
      !!coachSessionDisk && coachSessionDisk.turn === 4 && Array.isArray(coachSessionDisk.history)
      && coachSessionDisk.history.length === 8 && coachSessionDisk.stage === 'verify',
      coachSessionDisk ? `turn=${coachSessionDisk.turn} stage=${coachSessionDisk.stage} history=${coachSessionDisk.history.length}` : 'not found');

    const chatReset = await req(port, 'POST', '/api/act/coach', chatBody('重新开始的新话题：为什么青藏高原太阳能丰富？', { reset: true }));
    T('4f reset:true 开启新一轮会话：阶段回到 diagnose，turn 重置为 1',
      chatReset.status === 200 && chatReset.json && chatReset.json.ok === true && chatReset.json.fsm
      && chatReset.json.fsm.stage === 'diagnose' && chatReset.json.fsm.turn === 1,
      chatReset.json && chatReset.json.fsm ? `stage=${chatReset.json.fsm.stage} turn=${chatReset.json.fsm.turn}` : 'no fsm');

    /* 缓存命中不扣限流配额（默认 10 次/分）：用第 3 名学生 C（此前未消耗 AI 配额） */
    const sC = STU[2];
    const probeC = (extra) => req(port, 'POST', '/api/act/coach', Object.assign({ stage: 'probe', lesson: '3.3', uid: 'u33', sid: sC.sid, name: sC.name, tk: sC.tk, hypo: '配额测试', pred: '', argue: '缓存命中不扣额度的测试内容', memo: '' }, extra || {}));
    const q1 = await probeC();
    const q2 = await probeC();
    T('4g 相同内容第二次请求命中缓存（cached:true 且不重复消耗限流配额）',
      q1.status === 200 && q1.json && q1.json.ok === true && q2.status === 200 && q2.json && q2.json.cached === true,
      `first=${q1.status} second=${q2.status} cached=${q2.json && q2.json.cached}`);
    const qMore = [];
    for (let i = 0; i < 10; i++) qMore.push(await probeC({ argue: '配额测试变体-' + i }));
    const ok9 = qMore.slice(0, 9).every((r) => r.status === 200 && r.json && r.json.ok === true);
    T('4h 默认限流 10 次/分：1 次计费 + 1 次缓存命中后还能再发 9 次不同内容（均 200），第 10 次变体 → 429',
      ok9 && qMore[9].status === 429 && qMore[9].json && qMore[9].json.rateLimited === true,
      'variants=' + qMore.map((r) => r.status).join(','));

    /* ═══════ 5. 代码级防泄题护栏 ═══════ */
    console.log('\n▶ 5. 代码级防泄题护栏（probe / chat 命中后静默重写或安全回退）');
    let guardCalls = 0;
    mock.state.handler = (cap) => {
      if (/探究活动的助教/.test(cap.sys) && cap.user.includes('护栏测试一')) {
        guardCalls++;
        if ((cap.sys + cap.user).includes('防泄题护栏')) {
          return JSON.stringify({ questions: ['你的判断来自教材哪一处？', '这个结论适用于所有纬度吗？'], gap: '缺依据', hint: '对照教材 P40—P44 的示意图' });
        }
        return JSON.stringify({ questions: ['正确答案是：地面长波辐射是对流层大气的直接热源', '追问二：你还能举一个例子吗？'], gap: '', hint: '' });
      }
      if (/探究活动的助教/.test(cap.sys) && cap.user.includes('护栏测试二')) {
        return JSON.stringify({ questions: ['标准答案是：太阳辐射是地面直接热源。', '追问：你确定吗？'], gap: '结论就是地面吸收。', hint: '' });
      }
      if (/苏格拉底式导师/.test(cap.sys) && cap.user.includes('护栏聊天')) {
        if (/防泄题护栏/.test(cap.user)) {
          return JSON.stringify({ reply: '先不急着下结论：对照教材示意图，哪一个箭头代表地面向大气的热量传递？', scaffoldHint: '只看图，先别查文字结论。', misconceptions: [] });
        }
        return JSON.stringify({ reply: '标准答案是：地面辐射是对流层大气的主要直接热源，你记住就行。', scaffoldHint: '', misconceptions: [] });
      }
      return null;
    };
    const g1 = await req(port, 'POST', '/api/act/coach', { stage: 'probe', lesson: '3.2', uid: 'u32', argue: '护栏测试一：地面的热量传给大气', pred: '', hypo: '' }, TH);
    const g1Text = JSON.stringify([g1.json && g1.json.questions, g1.json && g1.json.gap, g1.json && g1.json.hint]);
    T('5a LLM 在 probe 阶段故意泄题 → guardTriggered:true，触发 1 次静默重写，学生拿到的正文绝不含「正确答案是」',
      g1.status === 200 && g1.json && g1.json.ok === true && g1.json.guardTriggered === true && guardCalls === 2
      && !/正确答案是|正确答案/.test(g1Text) && /教材哪一处|适用于所有纬度/.test(g1Text),
      `guardTriggered=${g1.json && g1.json.guardTriggered} calls=${guardCalls} q=${(g1.json && g1.json.questions || []).join(' | ').slice(0, 70)}`);

    mock.state.handler = (cap) => (/探究活动的助教/.test(cap.sys) && cap.user.includes('护栏测试二'))
      ? JSON.stringify({ questions: ['标准答案是：太阳辐射是地面直接热源。', '追问：你确定吗？'], gap: '结论就是地面吸收。', hint: '' }) : null;
    const g2 = await req(port, 'POST', '/api/act/coach', { stage: 'probe', lesson: '3.2', uid: 'u32', argue: '护栏测试二：重写仍然泄题', pred: '', hypo: '' }, TH);
    const g2Text = JSON.stringify([g2.json && g2.json.questions, g2.json && g2.json.gap, g2.json && g2.json.hint]);
    T('5b 重写后仍命中护栏 → 安全回退到基于本课时 kb.kp 的苏格拉底模板（engine=rule），绝不含泄题原文',
      g2.status === 200 && g2.json && g2.json.ok === true && g2.json.guardTriggered === true && g2.json.engine === 'rule'
      && !/标准答案|正确答案|结论就是/.test(g2Text) && Array.isArray(g2.json.questions) && g2.json.questions.length >= 1,
      `engine=${g2.json && g2.json.engine} q0=${g2.json && g2.json.questions && g2.json.questions[0]}`);

    /* 5c：重设 handler（5b 把它覆盖成了只认「护栏测试二」的版本） */
    let chatGuardCalls = 0;
    mock.state.handler = (cap) => {
      if (/苏格拉底式导师/.test(cap.sys) && cap.user.includes('护栏聊天')) {
        chatGuardCalls++;
        if (/防泄题护栏/.test(cap.user)) {
          return JSON.stringify({ reply: '先不急着下结论：对照教材示意图，哪一个箭头代表地面向大气的热量传递？', scaffoldHint: '只看图，先别查文字结论。', misconceptions: [] });
        }
        return JSON.stringify({ reply: '标准答案是：地面辐射是对流层大气的主要直接热源，你记住就行。', scaffoldHint: '', misconceptions: [] });
      }
      return null;
    };
    const g3 = await req(port, 'POST', '/api/act/coach', chatBody('护栏聊天：地面辐射是大气的主要热源吗？', { reset: true }));
    const g3Reply = (g3.json && g3.json.fsm && g3.json.fsm.reply) || '';
    T('5c chat（diagnose）阶段模型泄题 → 护栏拦截并静默重写成只提问的引导语（guardTriggered:true）',
      g3.status === 200 && g3.json && g3.json.ok === true && g3.json.guardTriggered === true
      && !/标准答案|正确答案|记住就行/.test(g3Reply) && /箭头|示意图/.test(g3Reply),
      `guard=${g3.json && g3.json.guardTriggered} reply=${g3Reply.slice(0, 50)}`);
    mock.state.handler = null;

    /* ═══════ 6. 全班迷思概念聚类 + 备份往返 + 前端集成 ═══════ */
    console.log('\n▶ 6. 全班迷思概念聚类、/api/snapshot 雷达、备份/恢复往返与前端静态检查');
    mock.state.handler = (cap) => {
      if (/探究活动的助教/.test(cap.sys) && cap.user.includes('迷思聚类')) {
        return JSON.stringify({
          questions: ['你能指出教材里哪句话支持这个说法吗？', '如果太阳高度角变小，削弱作用会变强还是变弱？'],
          gap: '把自己的想法当成了教材结论', hint: '回教材 P40—P42 看反射的选择性',
          misconceptions: [{ kpId: 'u32k1', label: '把反射当成有选择性' }],
        });
      }
      return null;
    };
    const mcStudents = [STU[0], STU[1], STU[3]];
    const mcRes = [];
    for (const s of mcStudents) {
      mcRes.push(await req(port, 'POST', '/api/act/coach', {
        stage: 'probe', lesson: '3.2', uid: 'u32', sid: s.sid, name: s.name, tk: s.tk,
        hypo: '迷思聚类', pred: '我认为反射具有选择性，散射也有选择性', argue: '迷思聚类：反射有选择性', memo: '',
      }));
    }
    T('6a 同班 3 名学生触发同一迷思（u32k1）→ 全部成功记录',
      mcRes.every((r) => r.status === 200 && r.json && r.json.ok === true && r.json.engine === 'llm'), mcRes.map((r) => r.status + '/' + (r.json && r.json.engine)).join(' '));
    let snap = (await req(port, 'GET', '/api/snapshot', null, TH)).json || {};
    const findMc = (jj) => (jj.misconceptions || []).find((m) => m.lesson === '3.2' && m.kpId === 'u32k1');
    let mc1 = findMc(snap);
    T('6b /api/snapshot 迷思雷达准确聚类 count === 3，带占比、教材页码、典型错因与干预建议、学生名单',
      !!mc1 && mc1.count === 3 && mc1.students.length === 3 && mc1.book === 'P40—P42' && mc1.ratio > 0 && mc1.participants >= 3
      && mc1.samples.length >= 1 && /P40—P42|削弱作用|反射/.test(mc1.advice || ''),
      mc1 ? `count=${mc1.count} ratio=${mc1.ratioPct}% book=${mc1.book} students=${mc1.students.map((x) => x.name).join('、')}` : 'not found');
    /* 同一学生重复触发不重复计数 */
    const mcRepeat = await req(port, 'POST', '/api/act/coach', {
      stage: 'probe', lesson: '3.2', uid: 'u32', sid: sA.sid, name: sA.name, tk: sA.tk,
      hypo: '迷思聚类', pred: '反射有选择性（再次提交）', argue: '迷思聚类：同一学生再次触发', memo: '',
    });
    snap = (await req(port, 'GET', '/api/snapshot', null, TH)).json || {};
    mc1 = findMc(snap);
    T('6c 同一学生重复触发同一迷思不重复计数（count 仍为 3）',
      mcRepeat.status === 200 && !!mc1 && mc1.count === 3 && mc1.students.length === 3,
      mc1 ? `count=${mc1.count}` : 'not found');
    mock.state.handler = null;

    /* 等 1.5s 防抖落盘并验证文件（轮询直到本轮的 |3.2|u32k1 记录真正写盘，避免读到旧的中间态） */
    const mcFile = path.join(dataDir, 'misconceptions.json');
    let mcDisk = null;
    const mcHitKeys = (jj) => !!jj && Object.keys(jj).filter((k) => k.endsWith('|3.2|u32k1')).length === 3;
    for (let i = 0; i < 40; i++) {
      mcDisk = readStoreAll(dataDir, 'misconceptions');
      if (mcHitKeys(mcDisk)) break;
      await sleep(250);
    }
    const hitKeys = mcDisk ? Object.keys(mcDisk).filter((k) => k.endsWith('|3.2|u32k1')) : [];
    T('6d 迷思遥测持久化落盘 data/misconceptions.json（sid|lesson|kpId 去重，3 名学生各 1 条）',
      !!mcDisk && hitKeys.length === 3 && hitKeys.every((k) => mcDisk[k].source === 'coach')
      && hitKeys.includes(sA.sid + '|3.2|u32k1') && hitKeys.includes(sB.sid + '|3.2|u32k1') && hitKeys.includes(sD.sid + '|3.2|u32k1'),
      mcDisk ? `keys=${Object.keys(mcDisk).length} hit=${hitKeys.join(' ; ')}` : 'not found');

    /* 备份 → 重置 → 恢复 */
    const bk = await req(port, 'GET', '/api/backup', null, TH);
    let bundle = null;
    try { bundle = JSON.parse(bk.text); } catch (e) { bundle = null; }
    const coachKeysBefore = Object.keys((bundle && bundle.coachSessions) || {}).length;
    const mcKeysBefore = Object.keys((bundle && bundle.misconceptions) || {}).length;
    T('6e /api/backup 已包含 coachSessions 与 misconceptions',
      !!bundle && coachKeysBefore >= 1 && mcKeysBefore >= 3,
      `coachSessions=${coachKeysBefore} misconceptions=${mcKeysBefore} bytes=${bk.text.length}`);

    const rst = await req(port, 'POST', '/api/reset', {}, TH);
    const snapAfterReset = (await req(port, 'GET', '/api/snapshot', null, TH)).json || {};
    T('6f /api/reset 后 coach_sessions 与 misconceptions 被清空',
      rst.json && rst.json.ok === true && (snapAfterReset.misconceptions || []).length === 0 && (snapAfterReset.stat && snapAfterReset.stat.coachSessions === 0),
      `mcs=${(snapAfterReset.misconceptions || []).length} cs=${snapAfterReset.stat && snapAfterReset.stat.coachSessions}`);

    const back = await req(port, 'POST', '/api/restore', { bundleBase64: Buffer.from(bk.text, 'utf8').toString('base64') }, TH);
    const snapAfterRestore = (await req(port, 'GET', '/api/snapshot', null, TH)).json || {};
    const mcBack = findMc(snapAfterRestore);
    T('6g /api/restore 后 coachSessions 与 misconceptions 无损恢复（count 仍为 3）',
      back.json && back.json.ok === true && back.json.coachSessions === coachKeysBefore && back.json.misconceptions === mcKeysBefore
      && !!mcBack && mcBack.count === 3,
      back.json ? `coachSessions=${back.json.coachSessions} misconceptions=${back.json.misconceptions} count=${mcBack && mcBack.count}` : 'fail');
    let coachBack = null, mcBackDisk = null;
    coachBack = readStoreAll(dataDir, 'coach_sessions');
    mcBackDisk = readStoreAll(dataDir, 'misconceptions');
    T('6h 恢复后磁盘文件 coach_sessions.json（含 D 的四轮会话）与 misconceptions.json 同步写回',
      !!coachBack && !!coachBack[sD.sid + '|3.2'] && Array.isArray(coachBack[sD.sid + '|3.2'].history)
      && !!mcBackDisk && Object.keys(mcBackDisk).length === mcKeysBefore,
      `coachKeys=${coachBack ? Object.keys(coachBack).length : 0} mcKeys=${mcBackDisk ? Object.keys(mcBackDisk).length : 0}`);

    /* reset-student 只清该生该课时的会话与遥测 */
    const rstS = await req(port, 'POST', '/api/reset-student', { sid: sA.sid, lesson: '3.2' }, TH);
    const snapAfterStu = (await req(port, 'GET', '/api/snapshot', null, TH)).json || {};
    const mcAfterStu = findMc(snapAfterStu);
    let coachAfterStu = null;
    coachAfterStu = readStoreAll(dataDir, 'coach_sessions');
    T('6i /api/reset-student(sid, lesson=3.2) 只移除该生该课时的会话与迷思遥测（其余学生保留 → count 2，D 的四轮会话仍在）',
      rstS.json && rstS.json.ok === true && !!mcAfterStu && mcAfterStu.count === 2
      && !!coachAfterStu && !coUndefined(coachAfterStu, sA.sid) && !!coachAfterStu[sD.sid + '|3.2'],
      mcAfterStu ? `count=${mcAfterStu.count} A会话残留=${coUndefined(coachAfterStu, sA.sid)} D会话=${!!(coachAfterStu && coachAfterStu[sD.sid + '|3.2'])}` : 'not found');
    /* 恢复备份以便后端状态回到完整（不影响后续） */
    await req(port, 'POST', '/api/restore', { bundleBase64: Buffer.from(bk.text, 'utf8').toString('base64') }, TH);

    /* 前端集成 + 内联脚本语法检查 */
    const adminHtml = fs.readFileSync(path.join(ROOT, 'public', 'admin.html'), 'utf8');
    const p33 = fs.readFileSync(path.join(ROOT, 'lessons', '3.3 大气热力环流', 'index.html'), 'utf8');
    const p61 = fs.readFileSync(path.join(ROOT, 'lessons', '6.1 海水的性质·盐度', 'index.html'), 'utf8');
    const errAdmin = checkInlineScripts(adminHtml);
    const err33 = checkInlineScripts(p33);
    const err61 = checkInlineScripts(p61);
    T('6j admin.html 已集成迷思雷达面板（标题/筛选下拉/渲染函数/展开学生名单）且脚本语法无误',
      /全班迷思概念雷达/.test(adminHtml) && /renderMisconceptions/.test(adminHtml) && /fMcLesson/.test(adminHtml)
      && /mc-students/.test(adminHtml) && /function fillMcFilters/.test(adminHtml) && errAdmin.length === 0,
      'errors=' + (errAdmin.join(' | ') || 'none'));
    T('6k 3.3 与 6.1 课时页已集成多轮苏格拉底对话区（阶段徽标/气泡/输入框/发送/重新开始 + 自动带身份）且脚本语法无误',
      [p33, p61].every((h) => /socChatCard/.test(h) && /GEO-SOCRATIC-CHAT-UI-2026/.test(h) && /btnSocSend/.test(h)
        && /btnSocReset/.test(h) && /soc-stg/.test(h) && /stage: 'chat'/.test(h) && /ZZ_IDENTITY/.test(h))
      && err33.length === 0 && err61.length === 0,
      `errors33=${err33.join(' | ') || 'none'} errors61=${err61.join(' | ') || 'none'}`);

    /* ═══════ 7. 一、二阶段联合回归 ═══════ */
    console.log('\n▶ 7. 一、二阶段联合回归（verify_phase1.js）');
    const reg = spawnSync(NODE, [path.join(ROOT, 'scripts', 'verify_phase1.js')], { cwd: ROOT, encoding: 'utf8', timeout: 180000 });
    const regOut = (reg.stdout || '') + (reg.stderr || '');
    const mFail = regOut.match(/PASS\s+(\d+)\s+项，FAIL\s+(\d+)\s+项/);
    T('7a node scripts/verify_phase1.js 回归全部 PASS（0 FAIL）',
      reg.status === 0 && !!mFail && Number(mFail[2]) === 0,
      mFail ? `PASS ${mFail[1]} / FAIL ${mFail[2]} exit=${reg.status}` : '未找到汇总行 exit=' + reg.status);
  } catch (e) {
    console.error('\n[EXCEPTION] ' + (e && e.stack || e));
    exitCode = 1;
    failed++;
  } finally {
    for (const c of children) { try { await stopServer(c); } catch (e) {} }
    if (mock && mock.srv) { try { mock.srv.close(); } catch (e) {} }
    if (exitCode === 0 && failed > 0) exitCode = 1;
    console.log('\n════════════════════════════════════════');
    console.log(`第二阶段验收结果：PASS ${passed} 项，FAIL ${failed} 项`);
    console.log('════════════════════════════════════════');
    try { fs.rmSync(tmpRoot, { recursive: true, force: true }); } catch (e) {}
    process.exit(exitCode);
  }

  function coUndefined(obj, sid) {
    /* 仅用于可读性：检查恢复/重置后 coach_sessions 是否仍残留该生 3.2 的会话（应为 false） */
    if (!obj) return null;
    return Object.keys(obj).some((k) => k === sid + '|3.2');
  }
})();