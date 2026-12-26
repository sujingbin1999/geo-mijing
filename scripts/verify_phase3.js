#!/usr/bin/env node
/**
 * verify_phase3.js —— 第三阶段（国际对标 · 辐射收支动态沙盘 · 双轨评价 · 混合判分）自动化验收脚本
 *
 * 用法：  node scripts/verify_phase3.js
 *
 * 规则：
 *   1. 独立测试端口 + 临时数据目录（GEO_DATA_DIR），绝不触碰正式 data/；
 *   2. 内置零依赖 Mock LLM（按系统提示词区分：苏格拉底导师 / 探究助教 / 评审员 / 高中地理阅卷员），
 *      不花真实 API 费用；阅卷员可切换 hit / miss / 500 / 超时 四种模式；
 *   3. 全部断言 PASS 退出码 0。
 */
'use strict';

const http = require('node:http');
const fs = require('node:fs');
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

/* ─────────── 本地零依赖 Mock LLM（含阅卷员多模式） ─────────── */
function defaultMockReply(sys, user) {
  if (/高中地理探究活动的评审员/.test(sys)) {
    return JSON.stringify({
      score: 3.5, dims: { 现象: 3.5, 证据: 3, 成因: 3.5, 影响: 3, 建议: 3 },
      missing: ['缺一项关键数据'], comment: '证据引用较完整，继续补成因',
      summary: '学生已写出关键差异。',
      fixes: [{ seg: '成因', issue: '成因段较空', how: '补上关键变量的作用', ref: '教材本节正文' }],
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
  return JSON.stringify({ hit: true, evidence: 'mock 语义命中' });
}
function startMockLlm() {
  const state = { captures: [], handler: null, gradeMode: 'hit', srv: null };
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
      const send = (code, out) => {
        try {
          if (rs.writableEnded || rs.destroyed) return;
          rs.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8' });
          rs.end(typeof out === 'string' ? out : JSON.stringify(out));
        } catch (e) { /* 客户端已超时断开，忽略 */ }
      };
      const wrap = (content) => ({
        id: 'mock-' + state.captures.length, object: 'chat.completion', created: Math.floor(Date.now() / 1000),
        model: body.model || 'mock-doubao',
        choices: [{ index: 0, message: { role: 'assistant', content: String(content) }, finish_reason: 'stop' }],
      });
      /* 综合题 LLM 语义复核（高中地理阅卷员）的四种模式 */
      if (/高中地理阅卷员/.test(sys)) {
        const mode = state.gradeMode || 'hit';
        if (mode === '500') { send(500, JSON.stringify({ error: { message: 'mock 500' } })); return; }
        const content = JSON.stringify(mode === 'miss' ? { hit: false, evidence: '' } : { hit: true, evidence: 'mock 语义命中' });
        if (mode === 'slow') { setTimeout(() => send(200, wrap(content)), 4600); return; }
        send(200, wrap(content)); return;
      }
      let content = null;
      try { if (state.handler) content = state.handler(cap); } catch (e) { content = null; }
      if (content == null) content = defaultMockReply(sys, user);
      send(200, wrap(content));
    });
  });
  return new Promise((resolve) => {
    srv.listen(0, '127.0.0.1', () => { state.srv = srv; resolve({ srv, state, port: srv.address().port }); });
  });
}

function startServer(port, dataDir, teacherToken, llmPort, extraEnv) {
  const child = spawn(NODE, [path.join(ROOT, 'server.js')], {
    cwd: ROOT,
    env: Object.assign({}, process.env, {
      PORT: String(port),
      GEO_DATA_DIR: dataDir,
      GEO_ROSTER: ROSTER_PATH,
      TEACHER_TOKEN: teacherToken,
      SECRET: 'phase3-verify-secret',
      LLM_BASE_URL: 'http://127.0.0.1:' + llmPort,
      LLM_API_KEY: 'mock-key-phase3',
      LLM_MODEL: 'mock-doubao-thinking',
      EXAM_LLM_GRADE: '',
    }, extraEnv || {}),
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
  throw new Error('服务未能启动。子进程日志（尾部）：\n' + (child._log || '').slice(-3000));
}
function stopServer(child) {
  return new Promise((resolve) => {
    if (!child || child.exitCode != null) return resolve();
    const t = setTimeout(() => { try { child.kill('SIGKILL'); } catch (e) {} resolve(); }, 1500);
    child.once('exit', () => { clearTimeout(t); resolve(); });
    try { child.kill('SIGTERM'); } catch (e) { clearTimeout(t); resolve(); }
  });
}
function checkInlineScripts(html) {
  const out = [];
  const re = /<script\b([^>]*)>([\s\S]*?)<\/script>/gi;
  let m;
  while ((m = re.exec(html))) {
    if (/\bsrc\s*=/.test(m[1])) continue;
    const code = m[2];
    if (!code.trim()) continue;
    try { new vm.Script(code, { filename: 'inline.js' }); }
    catch (e) { out.push(e.message); }
  }
  return out;
}
/* 从 server.js 抽出综合题判分的纯函数块，在 vm 里做单元断言 */
function loadExamGradingFns() {
  const src = fs.readFileSync(path.join(ROOT, 'server.js'), 'utf8');
  const a = src.indexOf('const EXAM_SYN_GROUPS = [');
  const b = src.indexOf('/* 可选的 LLM 语义复核');
  if (a < 0 || b < 0) throw new Error('未找到综合题判分代码块');
  const code = src.slice(a, b) + '\n;({ examSynVariants: examSynVariants, examKeywordHit: examKeywordHit, examPointHit: examPointHit });';
  return vm.runInNewContext(code, {}, { filename: 'exam-grade-block.js' });
}

/* ─────────── 主流程 ─────────── */
(async function main() {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'geo-phase3-'));
  const dataDir = path.join(tmpRoot, 'data');
  const dataDir2 = path.join(tmpRoot, 'data2');
  fs.mkdirSync(dataDir, { recursive: true });
  fs.mkdirSync(dataDir2, { recursive: true });
  const TEACHER = 'p3-teacher-' + crypto.randomBytes(4).toString('hex');
  const TH = { 'x-teacher-token': TEACHER };
  const children = [];
  let mock = null;
  let exitCode = 0;

  try {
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

    const login = async (stu, p) => {
      const r = await req(p || port, 'POST', '/api/login', { sid: stu.sid, name: stu.name });
      if (r.json && r.json.ok) { stu.tk = r.json.tk; stu.cls = r.json.cls || stu.cls; }
      return r;
    };
    for (const s of STU) await login(s);
    const lessonListRes = await req(port, 'GET', '/api/lessons');
    const lessons = (lessonListRes.json && lessonListRes.json.list) || [];
    const lastCap = () => mock.state.captures[mock.state.captures.length - 1];

    /* ═══════ 1. Geo-Audit 与 6 处内容纠偏 ═══════ */
    console.log('\n▶ 1. Geo-Audit 全库体检与 6 处内容纠偏');
    const audit = spawnSync(NODE, [path.join(ROOT, 'scripts', 'geo_audit.js')], { cwd: ROOT, encoding: 'utf8', timeout: 60000 });
    const auditOut = (audit.stdout || '') + (audit.stderr || '');
    T('1a node scripts/geo_audit.js 退出码 0，输出 Geo-Audit PASS 且 0 处高危', audit.status === 0 && /Geo-Audit PASS/.test(auditOut) && /0 处高危/.test(auditOut),
      (auditOut.match(/扫描：[^\n]+/) || [''])[0] + ' exit=' + audit.status);

    const u32 = JSON.parse(fs.readFileSync(path.join(ROOT, 'lessons', '3.2 大气受热过程', 'content', 'u32.json'), 'utf8'));
    const u33 = JSON.parse(fs.readFileSync(path.join(ROOT, 'lessons', '3.3 大气热力环流', 'content', 'u33.json'), 'utf8'));
    const rev3 = JSON.parse(fs.readFileSync(path.join(ROOT, 'lessons', 'R3 第三章复习', 'content', 'rev3.json'), 'utf8'));
    const u51 = JSON.parse(fs.readFileSync(path.join(ROOT, 'lessons', '5.1 主要植被与自然环境', 'content', 'u51.json'), 'utf8'));
    const kp0 = String(u32.kp[0].d || '');
    T('1b 3.2 知识点纠偏：削弱作用纬度方向「从低纬到两极逐渐增强」+ 吸收对象「水汽和二氧化碳吸收太阳辐射中波长较长的红外线」',
      kp0.indexOf('削弱作用从低纬到两极逐渐增强') >= 0 && kp0.indexOf('水汽和二氧化碳吸收太阳辐射中波长较长的红外线') >= 0
      && !/削弱作用从低纬向两极逐渐减弱/.test(kp0),
      `direction=${kp0.indexOf('削弱作用从低纬到两极逐渐增强') >= 0} absorb=${kp0.indexOf('水汽和二氧化碳吸收太阳辐射中波长较长的红外线') >= 0}`);
    const zRow = (u32.l5 || []).find((x) => x.id === 'z4623c638') || {};
    T('1c 3.2 教材页码与材料对齐：textbook.chapter 含 P40—P44，z4623c638 解析含「大气逆辐射与地面辐射都是长波辐射」，material 为温州某区县 11 月天气',
      /P40—P44/.test(String((u32.textbook || {}).chapter || '')) && /大气逆辐射/.test(String(zRow.cite || '')) && /长波/.test(String(zRow.cite || '')) && /温州某区县/.test(String(zRow.material || '')),
      'chapter=' + String((u32.textbook || {}).chapter || ''));
    const comp = (u32.l5 || []).find((x) => x.id === 'l5_comp') || {};
    const u51row = (u51.l5 || [])[10] || {};
    T('1d 3.2 综合题材料自洽（mat===material，5 步 11 空）＋ 5.1 第 11 题 mat===material',
      typeof comp.mat === 'string' && comp.mat.length > 200 && comp.mat === comp.material && (comp.steps || []).length === 5
      && typeof u51row.mat === 'string' && u51row.mat === u51row.material && u51row.mat.length > 100,
      `comp.mat=${comp.mat === comp.material} u51.mat=${u51row.mat === u51row.material}`);
    const redoImgs = JSON.stringify((u33.redo || []).map((x) => x.img || []));
    const rev3pit = (rev3.kp || []).map((k) => String(k.pit || '')).join('\n');
    T('1e 3.3 变式题配图（山谷风→q_valley_night、热岛→q_hot_island）＋ R3 易错点「对流层顶高度低纬厚、高纬薄」',
      redoImgs.indexOf('q_valley_night.png') >= 0 && redoImgs.indexOf('q_hot_island.png') >= 0 && rev3pit.indexOf('低纬厚、高纬薄') >= 0,
      'redoImgs ok=' + (redoImgs.indexOf('q_valley_night.png') >= 0 && redoImgs.indexOf('q_hot_island.png') >= 0));

    /* ═══════ 2. 3.2 辐射收支动态沙盘模型（数值守恒与灵敏度） ═══════ */
    console.log('\n▶ 2. 3.2「辐射收支动态沙盘」物理模型（守恒 / 削弱 / 保温 / 昼夜节律）');
    const M = require(path.join(ROOT, 'public', 'js', 'atmo_sandbox_model.js'));
    const PS = {}; (M.PRESETS || []).forEach((p) => { PS[p.id] = p; });
    T('2a 模型导出齐全：VERSION/PRESETS(5 个含 id+name)/SURFACES(4 种下垫面)/simulateDay/instant/snapshotText',
      !!M.VERSION && (M.PRESETS || []).length === 5 && ['baseline', 'cloudy', 'tibet', 'frost', 'co2high'].every((id) => PS[id] && PS[id].name)
      && (M.SURFACES || []).length === 4 && typeof M.simulateDay === 'function' && typeof M.instant === 'function' && typeof M.snapshotText === 'function',
      'VERSION=' + M.VERSION);

    let maxErr = 0;
    ['baseline', 'cloudy', 'tibet', 'co2high', 'frost'].forEach((id) => {
      for (let h = 0; h < 24; h++) {
        const ins = M.instant(PS[id], h);
        if (ins.balance.maxError > maxErr) maxErr = ins.balance.maxError;
      }
    });
    T('2b 辐射收支账本守恒：5 个预设 × 24 小时（120 个时刻）短波/长波闭合误差 maxError < 0.5', maxErr < 0.5, 'maxError=' + maxErr);

    const sw30 = M.shortwave(Object.assign({}, PS.baseline, { maxAlt: 30, cloud: 10, co2: 1.0 }), 12);
    const sw80 = M.shortwave(Object.assign({}, PS.baseline, { maxAlt: 80, cloud: 10, co2: 1.0 }), 12);
    T('2c 正午太阳高度 30°→80°：大气削弱率下降、到达地面的太阳短波增加',
      sw80.attenRate < sw30.attenRate && sw80.surfaceIncoming > sw30.surfaceIncoming,
      `atten ${sw30.attenRate.toFixed(3)}→${sw80.attenRate.toFixed(3)}，地面短波 ${sw30.surfaceIncoming.toFixed(1)}→${sw80.surfaceIncoming.toFixed(1)}`);

    const dayB = M.simulateDay(PS.baseline), dayC = M.simulateDay(PS.cloudy);
    T('2d 云量 10%→85%：最高温降低、最低温升高、昼夜温差 ΔT 明显减小（削弱↑＋逆辐射↑）',
      dayC.tMax < dayB.tMax && dayC.tMin > dayB.tMin && dayC.range < dayB.range && (dayB.range - dayC.range) > 3,
      `Tmax ${dayB.tMax.toFixed(1)}→${dayC.tMax.toFixed(1)}，Tmin ${dayB.tMin.toFixed(1)}→${dayC.tMin.toFixed(1)}，ΔT ${dayB.range.toFixed(1)}→${dayC.range.toFixed(1)}`);

    const lw1 = M.longwave(Object.assign({}, PS.baseline, { cloud: 10, co2: 1.0 }), 15);
    const lw2 = M.longwave(Object.assign({}, PS.baseline, { cloud: 10, co2: 2.0 }), 15);
    const swC1 = M.shortwave(Object.assign({}, PS.baseline, { cloud: 10, co2: 1.0 }), 12);
    const swC2 = M.shortwave(Object.assign({}, PS.baseline, { cloud: 10, co2: 2.0 }), 12);
    const dayC2 = M.simulateDay(Object.assign({}, PS.baseline, { cloud: 10, co2: 2.0 }));
    T('2e CO₂ 1.0×→2.0×：大气吸收地面长波↑、大气逆辐射↑，而短波吸收量不变（差 <0.5），昼夜温差变小',
      lw2.atmAbsorbLW > lw1.atmAbsorbLW && lw2.backRadiation > lw1.backRadiation
      && Math.abs(swC2.atmAbsorb - swC1.atmAbsorb) < 0.5 && Math.abs(swC2.surfaceAbsorb - swC1.surfaceAbsorb) < 0.5
      && dayC2.range < dayB.range,
      `长波吸收 ${lw1.atmAbsorbLW.toFixed(2)}→${lw2.atmAbsorbLW.toFixed(2)}，逆辐射 ${lw1.backRadiation.toFixed(2)}→${lw2.backRadiation.toFixed(2)}，短波吸收 ${swC1.atmAbsorb.toFixed(3)}→${swC2.atmAbsorb.toFixed(3)}，ΔT ${dayB.range.toFixed(1)}→${dayC2.range.toFixed(1)}`);

    const rhythmOk = ['baseline', 'cloudy', 'tibet', 'co2high'].every((id) => {
      const d = M.simulateDay(PS[id]);
      return d.tMaxHour >= 13 && d.tMaxHour <= 15 && d.tMinHour >= 4 && d.tMinHour <= 7;
    });
    T('2f 昼夜节律正确：最高温出现在 13—15 时（吸热放热滞后），最低温出现在 04—07 时（日出前后）', rhythmOk,
      ['baseline', 'cloudy', 'tibet', 'co2high'].map((id) => { const d = M.simulateDay(PS[id]); return id + ':' + d.tMaxHour + 'h/' + d.tMinHour + 'h'; }).join(' '));

    const dayF = M.simulateDay(PS.frost);
    const frostWarm = M.simulateDay(Object.assign({}, PS.frost, { cloud: 85 }));
    const snapB = M.snapshotText(PS.baseline), snapF = M.snapshotText(PS.frost);
    T('2g 深秋晴夜预设触发霜冻预警（最低温 <0 ℃）；夜云 0%→85% 最低温回升（云层增强大气逆辐射）；快照文本含 ΔT/云量/霜冻预警',
      dayF.frostRisk === true && dayF.tMin < 0 && frostWarm.tMin > dayF.tMin && /ΔT=/.test(snapB) && /云量=/.test(snapB) && /霜冻预警/.test(snapF),
      `frost Tmin=${dayF.tMin.toFixed(1)}℃，夜云 85% 后 Tmin=${frostWarm.tMin.toFixed(1)}℃`);

    /* ═══════ 3. 3.2 / 3.3 页面集成（HTTP + 静态 + 语法） ═══════ */
    console.log('\n▶ 3. 3.2 沙盘页面集成 / 第五关错因自省卡 / 双轨前端（HTTP 200 与内联脚本语法）');
    const url32 = (lessons.find((l) => l.no === '3.2') || {}).url || '';
    const page32 = url32 ? await req(port, 'GET', url32) : { status: 0, text: '' };
    const h32 = page32.text || '';
    const needIds = ['labPanel', 'labHour', 'labAlt', 'labCloud', 'labCo2', 'labSurf', 'labSky', 'labLedger', 'labCurve', 'labPlay', 'labReset', 'cerA', 'cerB', 'cerC', 'socChatCard', 'socInput', 'btnSocSend', 'btnSocReset'];
    const missingIds = needIds.filter((id) => h32.indexOf('id="' + id + '"') < 0);
    const presetCount = (h32.match(/data-preset="/g) || []).length;
    T('3a 3.2 页面 HTTP 200：含沙盘容器/5 个滑块/5 个预设按钮/3 张 CER 任务卡/多轮苏格拉底对话区',
      page32.status === 200 && missingIds.length === 0 && presetCount === 5 && (h32.match(/class="cer-card"/g) || []).length === 3,
      'missing=' + (missingIds.join(',') || 'none') + ' presets=' + presetCount);

    const modelJs = await req(port, 'GET', '/js/atmo_sandbox_model.js');
    T('3b 3.2 页面引用外部模型脚本 /js/atmo_sandbox_model.js 且服务器可正常返回（200，含 AtmoSandboxModel 与 window.openSelfcheck 组件）',
      h32.indexOf('/js/atmo_sandbox_model.js') >= 0 && modelJs.status === 200 && /AtmoSandboxModel/.test(modelJs.text)
      && /window\.openSelfcheck/.test(h32) && /SELFCHECK-2026/.test(h32) && /错因定位微自省/.test(h32),
      `model=${modelJs.status} size=${modelJs.text.length}`);

    const url33 = (lessons.find((l) => l.no === '3.3') || {}).url || '';
    const page33 = url33 ? await req(port, 'GET', url33) : { status: 0, text: '' };
    const h33 = page33.text || '';
    T('3c 3.3 页面 HTTP 200 且已接入同一自省组件（openSelfcheck + SELFCHECK-2026），旧的「错 3 次直接给答案」分支已移除',
      page33.status === 200 && /window\.openSelfcheck/.test(h33) && /SELFCHECK-2026/.test(h33) && /错因定位微自省/.test(h33)
      && !/三次仍未答对：给出完整讲解并本题过关/.test(h33) && !/三次仍未答对：给出完整讲解并本题过关/.test(h32),
      `33=${page33.status} len=${h33.length}`);

    const idxHtml = fs.readFileSync(path.join(ROOT, 'public', 'index.html'), 'utf8');
    const admHtml = fs.readFileSync(path.join(ROOT, 'public', 'admin.html'), 'utf8');
    const synErr = [
      ['3.2', checkInlineScripts(h32)], ['3.3', checkInlineScripts(h33)],
      ['index', checkInlineScripts(idxHtml)], ['admin', checkInlineScripts(admHtml)],
    ];
    T('3d 3.2 / 3.3 / 首页 / 看板 四个页面内联脚本语法零错误', synErr.every((x) => x[1].length === 0),
      synErr.map((x) => x[0] + ':' + (x[1].join('|') || 'ok')).join(' '));

    T('3e 3.2/3.3 上报真实错题数（S.g5.wrongs 记录 + wrongs: wrongCount()）；首页/看板具备双轨切换（掌握度榜（推荐）/敏捷用时榜）',
      /S\.g5\.wrongs\s*=/.test(h32) && /wrongs: wrongCount\(\)/.test(h32) && /S\.g5\.wrongs\s*=/.test(h33) && /wrongs: wrongCount\(\)/.test(h33)
      && /掌握度榜（推荐）/.test(idxHtml) && /敏捷用时榜/.test(idxHtml) && /ZZ_TRACK/.test(idxHtml)
      && /掌握度榜（推荐）/.test(admHtml) && /敏捷用时榜/.test(admHtml) && /btnBoardMastery/.test(admHtml) && /btnBoardSpeed/.test(admHtml) && /ZZ_BOARD_SORT/.test(admHtml),
      'ok');

    /* ═══════ 4. u32.inquiry 与通用 Geo-Inquiry 协议（2.2 不再串盐度） ═══════ */
    console.log('\n▶ 4. u32.inquiry 配置 + 通用 Geo-Inquiry 微探究协议（无 inquiry 课时不串 6.1 盐度模板）');
    const inq = u32.inquiry || {};
    const coach = inq.coach || {};
    const hypoBad = (inq.hypos || []).filter((x) => x && x.ok === 0).map((x) => String(x.t || '')).join(' | ');
    T('4a u32.json 已补 inquiry：coach 含 brief/realTxt/probe/review/forbiddenTerms，hypos 覆盖 4 条迷思（离太阳近最热 / 太阳直接加热大气 / 云层只在白天起作用 / CO₂ 直接多吸收太阳短波）',
      !!u32.inquiry && ['brief', 'realTxt', 'probe', 'review', 'forbiddenTerms'].every((k) => coach[k])
      && /(离太阳近|太阳离).*(最近|热)|最近.*太阳/.test(hypoBad) && /直接加热大气|太阳先直接加热/.test(hypoBad)
      && /只在白天/.test(hypoBad) && /CO₂.*(太阳辐射|太阳短波)|CO₂\s*直接/.test(hypoBad)
      && (inq.judges || []).length >= 3 && Array.isArray(coach.probe.rules) && coach.probe.rules.length >= 3,
      'badHypos=' + (inq.hypos || []).filter((x) => x && x.ok === 0).length);

    /* 4b 无 inquiry 的 2.2 风成地貌：probe / review / chat 抓包与响应都不得出现盐度模板 */
    const SALT_RE = /盐度|Argo|‰|35\.0|千分/;
    const p22 = await req(port, 'POST', '/api/act/coach', { stage: 'probe', lesson: '2.2', uid: '2.2', argue: '沙丘是风力把沙粒搬运堆积形成的，沙丘的坡度一边缓一边陡。', pred: '', hypo: '' }, TH);
    const cap22p = lastCap() || { sys: '', user: '' };
    T('4b 2.2 风成地貌（无 inquiry）probe：LLM 抓包与响应均无盐度/Argo/‰，且注入的是本课时通用微探究上下文（含「风成地貌」）',
      p22.status === 200 && p22.json && p22.json.ok === true && Array.isArray(p22.json.questions) && p22.json.questions.length >= 1
      && !SALT_RE.test(cap22p.sys + cap22p.user) && !SALT_RE.test(JSON.stringify(p22.json)) && /风成地貌/.test(cap22p.user),
      'capLen=' + (cap22p.user || '').length);

    const r22 = await req(port, 'POST', '/api/act/coach', {
      stage: 'review', lesson: '2.2', uid: '2.2', hypo: '', pred: '', argue: '', memo: '', judge: '',
      report: '现象：沙丘的迎风坡缓、背风坡陡。\n证据：等高线图上迎风坡间距约 20 m，背风坡约 8 m。\n成因：风力搬运沙粒在沙丘处沉积，迎风坡缓、背风坡陡。\n影响：影响当地旅游与铁路选线。\n建议：实地测量更多沙丘后比较。',
    }, TH);
    const cap22r = lastCap() || { sys: '', user: '' };
    T('4c 2.2 风成地貌（无 inquiry）review：LLM 抓包与响应无盐度/Argo/‰，按本课时通用点评维度返回 dims/score/summary/fixes',
      r22.status === 200 && r22.json && r22.json.ok === true && r22.json.dims && typeof r22.json.score === 'number'
      && Array.isArray(r22.json.fixes) && typeof r22.json.summary === 'string'
      && !SALT_RE.test(cap22r.sys + cap22r.user) && !SALT_RE.test(JSON.stringify(r22.json)),
      'engine=' + (r22.json && r22.json.engine));

    const c22 = await req(port, 'POST', '/api/act/coach', { stage: 'chat', lesson: '2.2', uid: '2.2', studentReply: '风把沙子吹来，遇到障碍就堆成了沙丘，我觉得风越大沙丘越高。', reset: true }, TH);
    const cap22c = lastCap() || { sys: '', user: '' };
    T('4d 2.2 风成地貌（无 inquiry）chat：四阶 FSM 正常返回，抓包与响应无盐度/Argo/‰',
      c22.status === 200 && c22.json && c22.json.ok === true && c22.json.fsm && c22.json.fsm.turn === 1
      && typeof c22.json.fsm.reply === 'string' && c22.json.fsm.reply.length > 0
      && !SALT_RE.test(cap22c.sys + cap22c.user) && !SALT_RE.test(JSON.stringify(c22.json)),
      'stage=' + (c22.json && c22.json.fsm && c22.json.fsm.stage));

    const p32 = await req(port, 'POST', '/api/act/coach', { stage: 'probe', lesson: '3.2', uid: 'u32', argue: '晴天白天云少，太阳辐射强；夜里云少，热量跑得快，所以温差大。', pred: '', hypo: '' }, TH);
    const cap32p = lastCap() || { sys: '', user: '' };
    T('4e 3.2 大气受热过程 probe 走本课时 inquiry（抓包含「温州某区县」「昼 夜温差」情境，无盐度/Argo）',
      p32.status === 200 && p32.json && p32.json.ok === true && /温州某区县/.test(cap32p.user) && !SALT_RE.test(cap32p.sys + cap32p.user) && !SALT_RE.test(JSON.stringify(p32.json)),
      'questions=' + ((p32.json && p32.json.questions) || []).length);

    /* 4f 沙盘快照带入多轮对话（chat 的 sandbox 参数进入 LLM user 提示词并原样返回） */
    const sbTxt = M.snapshotText(PS.cloudy);
    const c32s = await req(port, 'POST', '/api/act/coach', { stage: 'chat', lesson: '3.2', uid: 'u32', studentReply: '我把云量调到 85% 以后，发现温差变小了，这是为什么？', reset: true, sandbox: sbTxt }, TH);
    const cap32s = lastCap() || { sys: '', user: '' };
    T('4f 多轮苏格拉底对话自动携带沙盘快照：chat 请求的 sandbox 写入 LLM user 提示词（含「沙盘参数快照」「云量=85%」「ΔT=4.9」）且响应 sandbox 字段回传',
      c32s.status === 200 && c32s.json && c32s.json.ok === true && c32s.json.sandbox === sbTxt
      && /沙盘参数快照/.test(cap32s.user) && /云量=85%/.test(cap32s.user) && /ΔT=4\.9℃/.test(cap32s.user),
      'sandboxLen=' + String(c32s.json && c32s.json.sandbox || '').length);

    /* ═══════ 5. 第五关错因定位微自省上报 /api/act/selfcheck ═══════ */
    console.log('\n▶ 5. 第五关错因定位微自省上报 /api/act/selfcheck（校验 + 写入迷思雷达）');
    const sC = STU[2];
    const scBody = (extra) => Object.assign({ lesson: '3.2', kpId: 'u32k1', kpTitle: '大气对太阳辐射的削弱作用：反射、散射与吸收', book: 'P40—P42',
      cause: '概念混淆', fixText: '反射没有选择性而散射有选择性，蓝紫光最容易被散射所以晴天天空蔚蓝。', sid: sC.sid, name: sC.name, tk: sC.tk }, extra || {});
    const scBadCause = await req(port, 'POST', '/api/act/selfcheck', scBody({ cause: '随便选的' }));
    const scNoIdent = await req(port, 'POST', '/api/act/selfcheck', { lesson: '3.2', cause: '概念混淆', fixText: '用一句自己的话把修正后的理解完整地写下来。' });
    const scShort = await req(port, 'POST', '/api/act/selfcheck', scBody({ fixText: '我会了' }));
    const scOk = await req(port, 'POST', '/api/act/selfcheck', scBody());
    T('5a 自省上报参数校验：非法错因 → 400；修正理解 <10 字 → 400 且提示；无学生身份 → 403',
      scBadCause.status === 400 && scBadCause.json && scBadCause.json.ok === false && /错因类型/.test(scBadCause.json.err || '')
      && scShort.status === 400 && scShort.json && /10 个字/.test(scShort.json.err || '')
      && scNoIdent.status === 403,
      `badCause=${scBadCause.status} short=${scShort.status} noIdent=${scNoIdent.status}`);
    T('5b 合法自省提交 → 200 {ok:true, saved:true, cause, lesson:"3.2", kpId:"u32k1"}',
      scOk.status === 200 && scOk.json && scOk.json.ok === true && scOk.json.saved === true && scOk.json.lesson === '3.2' && scOk.json.kpId === 'u32k1' && scOk.json.cause === '概念混淆',
      JSON.stringify(scOk.json));
    const snapMc = (await req(port, 'GET', '/api/snapshot', null, TH)).json || {};
    const mcHit = (snapMc.misconceptions || []).find((m) => m.lesson === '3.2' && /概念混淆/.test(String(m.label || '')));
    T('5c 自省记录进入教师迷思雷达（/api/snapshot.misconceptions 出现 lesson=3.2、label 含「概念混淆」的条目）',
      !!mcHit && mcHit.count >= 1 && !!mcHit.advice && (mcHit.students || []).some((x) => String(x.sid) === sC.sid),
      mcHit ? `label=${mcHit.label} count=${mcHit.count}` : 'not found');

    /* ═══════ 6. 综合题混合判分（同义词 / 否定窗口 / 可选 LLM 语义复核） ═══════ */
    console.log('\n▶ 6. 综合题混合判分：同义词归一 · 否定前置窗口 · 可选 LLM 语义复核（EXAM_LLM_GRADE=1）');
    const G = loadExamGradingFns();
    const synHits = [
      G.examKeywordHit('水的比热大，所以升温慢', '比热容'),
      G.examKeywordHit('依靠大气逆辐射保温', '大气逆辐射'),
      G.examKeywordHit('靠逆辐射保温', '大气逆辐射'),
      G.examKeywordHit('CO2 浓度升高也会增强保温效应', '二氧化碳'),
      G.examKeywordHit('这里的气温日较差很大', '昼夜温差'),
    ];
    const negMisses = [
      G.examKeywordHit('并非温度适宜，没有液态水，不能形成大气层。', '温度') === false,
      G.examKeywordHit('火星上并没有液态水存在', '液态水') === false,
      G.examKeywordHit('火星上不能形成大气层', '大气层') === false,
    ];
    const negContinue = G.examKeywordHit('并非温度适宜，但白天地面温度很高', '温度') === true;
    const selfNeg = G.examKeywordHit('反射无选择性', '无选择性') === true && G.examKeywordHit('大气层内空气不易扩散', '不易扩散') === true;
    T('6a 同义词归一：比热→比热容、逆辐射→大气逆辐射、CO2→二氧化碳、气温日较差→昼夜温差 均能命中',
      synHits.every(Boolean), synHits.join(','));
    T('6b 否定前置窗口：「并非温度适宜 / 没有液态水 / 不能形成大气层」不命中正向得分点；被否定后同词再出现仍可命中；「无选择性 / 不易扩散」这类自带否定词的得分点不误杀',
      negMisses.every(Boolean) && negContinue && selfNeg, `misses=${negMisses.join(',')} cont=${negContinue} selfNeg=${selfNeg}`);
    const negText = '火星并非温度适宜，没有液态水，也不能形成大气层。';
    const negP0 = G.examPointHit({ any: ['温度', '距太阳远', '距离太阳'], must: ['太阳辐射', '少', '温度条件差', '冷'] }, negText);
    const negP1 = G.examPointHit({ any: ['大气', '二氧化碳', '密度'], must: ['少', '薄', '稀薄', '氧', '无氧'] }, negText);
    const negP2 = G.examPointHit({ any: ['液态水', '没有水', '无水'], must: ['液态水', '水', '无', '没有'] }, negText);
    const allYes = G.examPointHit({ any: ['太阳辐射'], must: ['短波'], all: [['削弱', '保温'], { must: ['云'] }] }, '太阳辐射是短波，云层削弱它，大气逆辐射起保温作用');
    const allNo = G.examPointHit({ any: ['太阳辐射'], must: ['短波'], all: [['削弱', '保温'], { must: ['云'] }] }, '太阳辐射是短波，大气逆辐射起保温作用');
    T('6c examPointHit：「并非温度适宜、没有液态水、不能形成大气层」不命中正向点；可选 all 多组条件须同时命中',
      negP0 === false && negP1 === false && negP2 === false && allYes === true && allNo === false,
      `neg=${negP0},${negP1},${negP2} all=${allYes}/${allNo}`);

    /* 6d 逐空规则判分（HTTP 走 /api/exam/submit）：u1 每份 2 道填空大题、每题 10 空、每空 2 分 */
    const u1 = JSON.parse(fs.readFileSync(path.join(ROOT, 'content', 'exam', 'u1.json'), 'utf8'));
    const u1Ans = u1.choice.map((q) => q.a);
    const blankBig = (p0, p1) => {
      const mk = (part) => new Array(part.subs.reduce((s, x) => s + x.blanks.length, 0)).fill('');
      const a = [mk(u1.big.parts[0]), mk(u1.big.parts[1])];
      if (p0) Object.keys(p0).forEach((k) => { a[0][k] = p0[k]; });
      if (p1) Object.keys(p1).forEach((k) => { a[1][k] = p1[k]; });
      return a;
    };
    const examBody = (stu, big) => ({ sid: stu.sid, student: stu.name, tk: stu.tk, paper: 'u1', choice: u1Ans, big: big, sec: 120000 });
    /* u1 第 1 道大题第 1 空（下标 0）accept = 类地／类地行星 */
    const rNeg = await req(port, 'POST', '/api/exam/submit', examBody(STU[2], blankBig({ 0: negText })));
    const dNeg = rNeg.json && rNeg.json.grade && rNeg.json.grade.bigDetail && rNeg.json.grade.bigDetail[0];
    T('6d 逐空规则判分（HTTP 交卷 u1）：否定句作答「并非温度适宜，没有液态水，也不能形成大气层」填入第 1 空得 0 分（hits 为空，points 全 hit=false，gradedBy=rule）',
      rNeg.status === 200 && rNeg.json && rNeg.json.ok === true && dNeg && dNeg.score === 0 && dNeg.hits.length === 0
      && dNeg.points.length === 10 && dNeg.points.every((p) => p.hit === false && p.by === 'rule') && dNeg.gradedBy === 'rule',
      dNeg ? `score=${dNeg.score}/${dNeg.full} total=${rNeg.json.result && rNeg.json.result.thisScore}` : 'no detail');
    /* 前三空同义表述：类地 / 较远 / 1.03 → 3×2=6 分 */
    const rPos = await req(port, 'POST', '/api/exam/submit', examBody(STU[3], blankBig({ 0: '类地', 1: '较远', 2: '1.03' })));
    const dPos = rPos.json && rPos.json.grade && rPos.json.grade.bigDetail && rPos.json.grade.bigDetail[0];
    T('6e 逐空规则判分（HTTP 交卷 u1）：前三空同义/精确作答（类地/较远/1.03）得 6 分（3 空命中，by=rule）',
      rPos.status === 200 && rPos.json && rPos.json.ok === true && dPos && dPos.score === 6
      && dPos.points[0].hit === true && dPos.points[1].hit === true && dPos.points[2].hit === true
      && dPos.points[0].by === 'rule' && dPos.gradedBy === 'rule',
      dPos ? `score=${dPos.score}/${dPos.full} hits=${dPos.hits.length}` : 'no detail');
    const llmAnswer = '火星和地球都是岩质行星，同属太阳系里相近的一类。';
    const rFlagOff = await req(port, 'POST', '/api/exam/submit', examBody(STU[2], blankBig({ 0: llmAnswer })));
    const dFlagOff = rFlagOff.json && rFlagOff.json.grade && rFlagOff.json.grade.bigDetail && rFlagOff.json.grade.bigDetail[0];
    T('6f EXAM_LLM_GRADE 默认关闭：规则未命中的换述（「都是岩质行星，同属相近一类」）在主服务上不触发 LLM 复核，仍得 0 分',
      rFlagOff.json && rFlagOff.json.ok === true && dFlagOff && dFlagOff.score === 0 && dFlagOff.gradedBy === 'rule', dFlagOff ? 'score=' + dFlagOff.score : 'no detail');

    /* 6g 第二个服务进程带 EXAM_LLM_GRADE=1：hit / miss / 500 / 超时 四模式 */
    const port2 = await getFreePort();
    const child2 = startServer(port2, dataDir2, TEACHER, mock.port, { EXAM_LLM_GRADE: '1' });
    children.push(child2);
    const ping2 = await waitPing(port2, child2);
    const sE = STU[3];
    await login(sE, port2);
    T('6g 第二个测试服务（GEO_DATA_DIR 独立 + EXAM_LLM_GRADE=1）启动成功', ping2.ok === true && !!sE.tk, `port=${port2}`);
    const examBody2 = (big) => ({ sid: sE.sid, student: sE.name, tk: sE.tk, paper: 'u1', choice: u1Ans, big: big, sec: 120000 });
    const detail0Of = (r) => r.json && r.json.grade && r.json.grade.bigDetail && r.json.grade.bigDetail[0];

    mock.state.gradeMode = 'hit';
    const beforeHit = mock.state.captures.length;
    const rHit = await req(port2, 'POST', '/api/exam/submit', examBody2(blankBig({ 0: llmAnswer })));
    const dHit = detail0Of(rHit);
    const gradeCalls = mock.state.captures.slice(beforeHit).filter((c) => /高中地理阅卷员/.test(c.sys));
    T('6h LLM 语义复核命中：规则未命中的第 1 空由阅卷员判定为等价表述 → 该大题 2 分，points[0].by 与 gradedBy 均为 llm_semantic，且请求含【题目】【得分点】【参考答案】【学生作答】',
      rHit.status === 200 && rHit.json && rHit.json.ok === true && dHit && dHit.score === 2 && dHit.gradedBy === 'llm_semantic'
      && dHit.points[0].hit === true && dHit.points[0].by === 'llm_semantic'
      && gradeCalls.length >= 1 && /【题目】/.test(gradeCalls[0].user) && /【得分点】/.test(gradeCalls[0].user) && /【参考答案】/.test(gradeCalls[0].user) && /【学生作答】/.test(gradeCalls[0].user),
      dHit ? `score=${dHit.score} gradedBy=${dHit.gradedBy} calls=${gradeCalls.length}` : 'no detail');

    mock.state.gradeMode = 'miss';
    const rMiss = await req(port2, 'POST', '/api/exam/submit', examBody2(blankBig({ 0: llmAnswer })));
    const dMiss = detail0Of(rMiss);
    T('6i 阅卷员返回 hit:false → 不加分（该大题 0 分，gradedBy 保持 rule）',
      rMiss.status === 200 && rMiss.json && rMiss.json.ok === true && dMiss && dMiss.score === 0 && dMiss.gradedBy === 'rule' && dMiss.points.every((p) => p.hit === false),
      dMiss ? 'score=' + dMiss.score : 'no detail');

    mock.state.gradeMode = '500';
    const r500 = await req(port2, 'POST', '/api/exam/submit', examBody2(blankBig({ 0: llmAnswer })));
    const d500 = detail0Of(r500);
    T('6j 阅卷员接口 500 → 静默回退规则分（仍 200、不报错、该大题 0 分）',
      r500.status === 200 && r500.json && r500.json.ok === true && d500 && d500.score === 0 && d500.gradedBy === 'rule',
      d500 ? 'score=' + d500.score : 'no detail');

    mock.state.gradeMode = 'slow';
    const tSlow0 = Date.now();
    const rSlow = await req(port2, 'POST', '/api/exam/submit', examBody2(blankBig({ 0: llmAnswer })));
    const slowMs = Date.now() - tSlow0;
    const dSlow = detail0Of(rSlow);
    mock.state.gradeMode = 'hit';
    T('6k 阅卷员接口超时（mock 延迟 4.6s > 单点 4s 上限）→ 单点超时后静默回退规则分（仍 200、该大题 0 分），整体耗时受控',
      rSlow.status === 200 && rSlow.json && rSlow.json.ok === true && dSlow && dSlow.score === 0 && dSlow.gradedBy === 'rule' && slowMs >= 4000 && slowMs < 60000,
      `elapsed=${slowMs}ms score=${dSlow && dSlow.score}`);

    /* ═══════ 7. 双轨评价（掌握度榜 vs 敏捷用时榜）+ 前端双轨切换 ═══════ */
    console.log('\n▶ 7. 双轨评价：calcMastery 掌握度榜（推荐）与敏捷用时榜独立排名 + 首页/看板双轨切换');
    const sA = STU[0], sB = STU[1];
    const htmlA1 = '<!doctype html><html><head><meta charset="utf-8"><title>A 大气受热过程</title></head><body><h1>大气受热过程</h1><p>太阳暖大地，大地暖大气，大气还大地。</p>'
      + '<svg width="300" height="120"><text x="10" y="20">大气上界</text><text x="10" y="60">地面</text></svg><p>晴天温差大、阴天温差小。</p></body></html>';
    const htmlA2 = htmlA1.replace('晴天温差大、阴天温差小。', '晴天白天削弱弱、夜间大气逆辐射弱，所以昼夜温差大；阴天相反。补上了大气逆辐射的向下箭头。');
    const htmlB1 = '<!doctype html><html><head><meta charset="utf-8"><title>B 大气受热过程</title></head><body><h1>大气受热过程</h1><p>太阳辐射、地面辐射、大气逆辐射三项。</p>'
      + '<svg width="300" height="120"><text x="10" y="20">太阳</text><text x="10" y="60">地面</text></svg><p>云层可以反射太阳辐射。</p></body></html>';
    const subB = await req(port, 'POST', '/api/peer/submit', { sid: sB.sid, student: sB.name, tk: sB.tk, lesson: '3.2', title: 'B 的大气受热过程作品', html: htmlB1 });
    const subA = await req(port, 'POST', '/api/peer/submit', { sid: sA.sid, student: sA.name, tk: sA.tk, lesson: '3.2', title: 'A 的大气受热过程作品', html: htmlA1 });
    const workIdA = (subA.json && subA.json.workId) || '';
    const workIdB = (subB.json && subB.json.workId) || '';
    const revA = await req(port, 'POST', '/api/peer/revise', { sid: sA.sid, student: sA.name, tk: sA.tk, lesson: '3.2',
      note: '根据同学评价，我补充了大气逆辐射的示意图并写清了削弱作用的三种方式。', html: htmlA2 });
    const revwA = await req(port, 'POST', '/api/peer/review', { sid: sA.sid, student: sA.name, tk: sA.tk, targetId: workIdB, lesson: '3.2',
      score: 4, good: '示意图箭头很清楚', bad: '漏了大气逆辐射箭头', evidence: '课本 P42 大气受热过程示意图' });
    const coachA = await req(port, 'POST', '/api/act/coach', { stage: 'chat', lesson: '3.2', uid: 'u32', sid: sA.sid, name: sA.name, tk: sA.tk, thinkMs: 20000, selfExplain: '我先写下自己的判断再请教导师',
      studentReply: '我认为云层在夜晚会让地面降温慢一些，因为大气逆辐射把热量还给了地面。', reset: true });
    T('7a 造数据：A 提交作品+改稿+互评 B 的作品+AI 对话；B 只提交作品（其余闭环缺失）',
      subA.json && subA.json.ok === true && subB.json && subB.json.ok === true && !!workIdA && !!workIdB
      && revA.json && revA.json.ok === true && revwA.json && revwA.json.ok === true && coachA.json && coachA.json.ok === true,
      `revA=${revA.status} revwA=${revwA.status} coachA=${coachA.status}`);

    const repA = await req(port, 'POST', '/api/report', { sid: sA.sid, name: sA.name, tk: sA.tk, lesson: '3.2', lessonTitle: '大气受热过程',
      gates: { g1: true, g2: true, g3: true, g4: true, g5: true }, done: true, score: 27, sec: 900, wrongs: 0, current: 'g6', elapsed: 900, work: 'A 的大气受热过程作品', t: Date.now() });
    const repB = await req(port, 'POST', '/api/report', { sid: sB.sid, name: sB.name, tk: sB.tk, lesson: '3.2', lessonTitle: '大气受热过程',
      gates: { g1: true, g2: true, g3: true, g4: true, g5: true }, done: true, score: 20, sec: 200, wrongs: 4, current: 'g6', elapsed: 200, work: 'B 的大气受热过程作品', t: Date.now() });
    T('7b 造数据：A 通关（27/27 满分，0 错题，用时 900s，有作品/改稿/互评/对话）；B 通关（20/27，4 错题，用时 200s，仅作品）',
      repA.json && repA.json.ok === true && repA.json.cleared === true && repB.json && repB.json.ok === true && repB.json.cleared === true,
      `A=${JSON.stringify(repA.json)} B=${JSON.stringify(repB.json)}`);

    const clsQ = '&lesson=3.2&cls=' + encodeURIComponent(sA.cls);
    const bm = await req(port, 'GET', '/api/board?sort=mastery' + clsQ, null, TH);
    const bml = (bm.json && bm.json.list) || [];
    const aM = bml.find((x) => String(x.sid) === sA.sid) || {}, bM = bml.find((x) => String(x.sid) === sB.sid) || {};
    T('7c /api/board?sort=mastery：掌握度榜 A 第 1（ mastery=100、探索大师·金章、闭环 4/4 全亮），B 第 2（掌握度显著更低、仅作品闭环）',
      bm.status === 200 && bm.json && bm.json.ok === true && bm.json.sortBy === 'mastery' && bml.length >= 2 && String(bml[0].sid) === sA.sid
      && aM.mastery === 100 && aM.masteryRank === 1 && aM.masteryTier === 'gold' && /探索大师/.test(String(aM.masteryTierName || ''))
      && aM.masteryDetail && aM.masteryDetail.loop && aM.masteryDetail.loop.work && aM.masteryDetail.loop.review && aM.masteryDetail.loop.revise && aM.masteryDetail.loop.coach
      && bM.mastery < 80 && bM.masteryRank === 2 && bM.masteryDetail && bM.masteryDetail.loop.work === true && bM.masteryDetail.loop.revise === false
      && (aM.mastery - bM.mastery) >= 30,
      `A mastery=${aM.mastery} rank=${aM.masteryRank} tier=${aM.masteryTierName} | B mastery=${bM.mastery} rank=${bM.masteryRank}`);

    const bs = await req(port, 'GET', '/api/board?sort=speed' + clsQ, null, TH);
    const bsl = (bs.json && bs.json.list) || [];
    const aS = bsl.find((x) => String(x.sid) === sA.sid) || {}, bS = bsl.find((x) => String(x.sid) === sB.sid) || {};
    T('7d /api/board?sort=speed：敏捷用时榜 B 第 1（200s、敏捷先锋·金章），A 第 2（900s）；两榜名次互换 → 双轨独立排名成立',
      bs.status === 200 && bs.json && bs.json.ok === true && bs.json.sortBy === 'speed' && bsl.length >= 2 && String(bsl[0].sid) === sB.sid
      && bS.speedRank === 1 && bS.speedTier === 'gold' && /敏捷先锋/.test(String(bS.speedTierName || ''))
      && aS.speedRank === 2 && bm.json.byCls && Object.values(bm.json.byCls).some((rows) => (rows || []).some((x) => String(x.sid) === sA.sid && x.mastery === 100)),
      `B speedRank=${bS.speedRank} ${bS.speedTierName} | A speedRank=${aS.speedRank} masteryRank=${aS.masteryRank}`);

    const bd = await req(port, 'GET', '/api/board?lesson=3.2&cls=' + encodeURIComponent(sA.cls), null, TH);
    const snap2 = (await req(port, 'GET', '/api/snapshot', null, TH)).json || {};
    const snapB_row = (snap2.board || []).find((x) => String(x.sid) === sA.sid) || {};
    const mineA = (await req(port, 'GET', '/api/mine?sid=' + encodeURIComponent(sA.sid) + '&name=' + encodeURIComponent(sA.name))).json || {};
    const mineRow = (mineA.rows || [])[0] || {};
    T('7e 默认排序=掌握度（/api/board 不带 sort → sortBy=mastery、A 第 1）；/api/snapshot 含 masteryGold/avgMastery 与 boardByCls 双轨字段；/api/mine 返回 mastery 字段供首页使用',
      bd.json && bd.json.sortBy === 'mastery' && String((bd.json.list || [])[0].sid) === sA.sid
      && (snap2.stat || {}).masteryGold >= 1 && (snap2.stat || {}).avgMastery > 0 && snapB_row.mastery === 100
      && mineRow.mastery === 100 && mineRow.masteryRank === 1 && /探索大师/.test(String(mineRow.masteryTierName || '')),
      `stat.masteryGold=${snap2.stat && snap2.stat.masteryGold} avgMastery=${snap2.stat && snap2.stat.avgMastery} mine.mastery=${mineRow.mastery}`);

    T('7f 首页与看板前端双轨切换已接入：index.html 有 TRACK（ZZ_TRACK）与掌握度/敏捷两按钮；admin.html 有 BOARD_SORT（setBoardSort / btnBoardMastery / btnBoardSpeed）与掌握度列渲染',
      /data-trk="mastery"/.test(idxHtml) && /data-trk="speed"/.test(idxHtml) && /row\.masteryTierName/.test(idxHtml) && /data-trk/.test(idxHtml) && /trk/.test(idxHtml)
      && /function setBoardSort/.test(admHtml) && /masteryDetail/.test(admHtml) && /masteryTier/.test(admHtml) && /function boardRowOf/.test(fs.readFileSync(path.join(ROOT, 'server.js'), 'utf8')),
      'ok');

    /* 静态核查 server.js 关键符号仍存在（防止回归丢功能） */
    const srvSrc = fs.readFileSync(path.join(ROOT, 'server.js'), 'utf8');
    T('7g server.js 双轨/混合判分/通用协议/沙盘快照/自省关键函数齐全',
      ['calcMastery', 'masteryPeerInfo', 'boardList', 'MASTERY_TIER_NAME', 'SPEED_TIER_NAME', 'examKeywordHit', 'examPointHit', 'examGradeWithLlm',
        'llmVerifyExamPoint', 'buildGenericInquiryContext', 'genericCoachOf', '/api/act/selfcheck', 'sandboxTxt', 'EXAM_LLM_GRADE'].every((k) => srvSrc.indexOf(k) >= 0)
      && srvSrc.indexOf('人教版') < 0,
      'ok');
  } catch (e) {
    console.error('\n[EXCEPTION] ' + (e && e.stack || e));
    exitCode = 1;
    failed++;
  } finally {
    for (const c of children) { try { await stopServer(c); } catch (e) {} }
    if (mock && mock.srv) { try { mock.srv.close(); } catch (e) {} }
    if (exitCode === 0 && failed > 0) exitCode = 1;
    console.log('\n════════════════════════════════════════');
    console.log(`第三阶段验收结果：PASS ${passed} 项，FAIL ${failed} 项`);
    console.log('════════════════════════════════════════');
    try { fs.rmSync(tmpRoot, { recursive: true, force: true }); } catch (e) {}
    process.exit(exitCode);
  }
})();