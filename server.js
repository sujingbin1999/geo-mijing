/**
 * 地球秘境 · 公网课堂（零依赖单文件服务）
 *
 * 一个端口提供全部能力：
 *   /                 学生登录页（学号 + 姓名）+ 课时门户
 *   /lessons/...      15 个课时站（服务端注入身份绑定脚本）
 *   /admin            教师实时监控看板（需口令）
 *
 * 关键约束：
 *   1. 只有名单内（roster.json）的 学号+姓名 组合才能登录，才能上报成绩
 *   2. 上报必须带登录时签发的令牌，防止绕过登录页拼接 URL 冒名
 *   3. 第五关通关后自动记录进通关榜并按用时授予金银铜徽章，无需通关码
 *   4. 磁盘不可写时自动降级为内存存储，服务照常运行
 *
 * 启动： node server.js          端口取 PORT 环境变量（默认 3000）
 */
'use strict';

const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const zlib = require('node:zlib');
const fsp = fs.promises;

const ROOT = __dirname;
const PUBLIC_DIR = path.join(ROOT, 'public');
const LESSON_DIR = path.join(ROOT, 'lessons');
/* 数据目录：默认 ROOT/data；自动化验收可用 GEO_DATA_DIR 指向临时目录，不污染正式数据 */
const DATA_DIR = process.env.GEO_DATA_DIR ? path.resolve(process.env.GEO_DATA_DIR) : path.join(ROOT, 'data');
/* ═══════════════ 数据层：SQLite（P0-2） ═══════════════
   零依赖，用 Node 22 内置 node:sqlite；旧 JSON 首次启动自动迁移，旧文件保留为 *.migrated。
   若运行环境没有 node:sqlite，自动降级回 JSON 文件，业务不受影响。 */
const STORE = require('./store.js');
const DB_FILE = path.join(DATA_DIR, 'geo.db');
const BACKUP_DIR = path.join(DATA_DIR, 'backups');
const DB_INIT = STORE.init(DB_FILE);
const IRT = require('./irt.js');
const EVIDENCE = require('./evidence.js');
const WORKS_DIR = path.join(DATA_DIR, 'works');
/* ═══════════════ 隐私隔离（P0-3） ═══════════════
   含真实姓名/学号的文件统一放 data/private/，不再与源码同目录；
   可用 GEO_ROSTER 指定外部名单路径（云主机可把名单放到源码目录之外）。 */
const PRIVATE_DIR = path.join(DATA_DIR, 'private');
const ROSTER_FILE = process.env.GEO_ROSTER ? path.resolve(process.env.GEO_ROSTER) : path.join(PRIVATE_DIR, 'roster.json');
const EXTRA_FILE = path.join(PRIVATE_DIR, 'roster_extra.json');
const APPLY_FILE = path.join(PRIVATE_DIR, 'applies.json');
/* 旧位置（仅用于首次自动迁移/兼容） */
const LEGACY_EXTRA_FILE = path.join(DATA_DIR, 'roster_extra.json');
const LEGACY_APPLY_FILE = path.join(DATA_DIR, 'applies.json');
const PORT = Number(process.env.PORT || process.argv[2] || 3000) || 3000;
const HOST = '0.0.0.0';
/* 在线演示免登录开关：仅当启动参数带 DEMO_MODE=1 时开启；
   GitHub 源码默认不带，保持名单制登录（真实课堂不受影响）。 */
const DEMO_MODE = /^(1|true|yes)$/i.test(process.env.DEMO_MODE || '');
/* 专业版（云端保存进度）配置：收款码放 public/pay/，价格与微信号可用环境变量覆盖 */
const PRO_INFO = {
  price: process.env.PRO_PRICE || '99 元 / 永久使用',
  contact: process.env.PRO_CONTACT || '',
  payQr: '/pay/pay_qr.png',
  contactQr: '/pay/contact_qr.png',
};
const ADMIN_KEY = String(process.env.ADMIN_KEY || '').trim();
const PRO_FILE = path.join(DATA_DIR, 'pro_store.json');
function loadProStore() {
  try { const j = JSON.parse(fs.readFileSync(PRO_FILE, 'utf8')); return { codes: j.codes || {}, users: j.users || {} }; }
  catch (e) { return { codes: {}, users: {} }; }
}
let PRO_STORE = loadProStore();
function saveProStore() {
  fs.mkdirSync(DATA_DIR, { recursive: true });
  const tmp = PRO_FILE + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(PRO_STORE, null, 2), 'utf8');
  fs.renameSync(tmp, PRO_FILE);
}
/* 激活码接口防爆破：同一来源每分钟失败超过 20 次暂时拒绝（成功不计数，避免误伤正常开通） */
const PRO_FAIL = new Map();
function proLoginBlocked(ip) {
  const r = PRO_FAIL.get(ip);
  return !!(r && r.until > Date.now() && r.n >= 20);
}
function proLoginFail(ip) {
  const now = Date.now();
  let r = PRO_FAIL.get(ip);
  if (!r || r.until < now) r = { n: 0, until: now + 60000 };
  r.n += 1;
  PRO_FAIL.set(ip, r);
  if (PRO_FAIL.size > 5000) PRO_FAIL.clear();
}
/* 管理密钥常量时间比对，避免计时侧信道 */
function adminKeyOk(req) {
  const got = Buffer.from(String(req.headers['x-admin-key'] || ''), 'utf8');
  const want = Buffer.from(ADMIN_KEY, 'utf8');
  return got.length === want.length && crypto.timingSafeEqual(got, want);
}
function proMainSidForCode(code) { return 'p_' + crypto.createHash('sha256').update('mj-pro:' + code).digest('hex').slice(0, 12); }
function loginWithProCodeMain(rawCode, guestSid, guestTk) {
  const code = String(rawCode || '').trim().toUpperCase();
  const c = PRO_STORE.codes[code];
  if (!c) return { status: 404, body: { ok: false, err: '激活码无效，请核对后重试' } };
  let sid = c.usedBy || null;
  const firstActivate = !sid || !PRO_STORE.users[sid];
  const days = c.days === undefined ? 180 : Number(c.days);
  if (firstActivate) {
    sid = proMainSidForCode(code);
    const planUntil = days > 0 ? Date.now() + days * 86400000 : 0;
    PRO_STORE.users[sid] = { sid, name: '专业版学员', plan: 'pro', planUntil, createdAt: PRO_STORE.users[sid] ? PRO_STORE.users[sid].createdAt : Date.now() };
    c.usedBy = sid; c.usedAt = c.usedAt || Date.now();
    /* 首次开通：把当次访客内存中的进度迁移到专业版档案下并落盘 */
    if (DEMO_MODE && isGuestSid(guestSid) && verifyToken(guestSid, guestTk)) {
      Object.keys(STORE_FILES).forEach((name) => {
        const src = MEM[name]; if (!src) return;
        let touched = false;
        Object.keys(src).forEach((k) => {
          if (String(k).indexOf(guestSid) === 0 || String(k).indexOf(guestSid + '|') >= 0) {
            const nk = String(k).split(guestSid).join(sid);
            src[nk] = JSON.parse(JSON.stringify(src[k]));
            if (src[nk] && typeof src[nk] === 'object' && src[nk].sid === guestSid) src[nk].sid = sid;
            if (src[nk] && typeof src[nk] === 'object' && src[nk].cls === '在线体验') src[nk].cls = '专业版';
            touched = true;
          } else if (src[k] && typeof src[k] === 'object' && src[k].sid === guestSid) {
            src[k].sid = sid; src[k].cls = '专业版'; touched = true;
          }
        });
        if (touched) saveStore(name, STORE_FILES[name]);
      });
    }
    saveProStore();
  } else {
    saveProStore();
  }
  const u = PRO_STORE.users[sid];
  if (!u || (u.planUntil && u.planUntil < Date.now())) {
    return { status: 403, body: { ok: false, err: '该专业版已到期，请联系老师续期' } };
  }
  return {
    status: 200,
    body: {
      ok: true, sid: u.sid, name: u.name, cls: '专业版', tk: sign(u.sid), pro: true, guest: false, plan: 'pro', planUntil: u.planUntil,
      firstActivate, needName: !u.name || u.name === '专业版学员',
      message: firstActivate ? (days > 0 ? '已开通专业版（' + days + ' 天），云端进度已开始保存' : '已开通专业版（永久有效），云端进度已开始保存') : '已找回你的专业版进度' + (u.planUntil ? '（有效期至 ' + new Date(u.planUntil).toLocaleDateString('zh-CN') + '）' : '（永久有效）'),
    },
  };
}
/* 专业版学员学习过程汇总（教师端后台查看）：从各业务表按 sid 聚合，只读不改 */
function proStudentsReport() {
  const now = Date.now();
  const list = Object.values(PRO_STORE.users || {}).map((u) => {
    const sid = u.sid;
    let lessonsStarted = 0, lessonsDone = 0, gatesPassed = 0, elapsedSec = 0, lastActive = u.createdAt || 0;
    Object.values(MEM.progress || {}).forEach((r) => {
      if (!r || norm(r.sid) !== sid) return;
      lessonsStarted += 1;
      if (r.done) lessonsDone += 1;
      const g = r.gates || {};
      gatesPassed += GATE_KEYS.filter((k) => g[k]).length;
      elapsedSec += Number(r.elapsed) || 0;
      if ((r.lastSeen || 0) > lastActive) lastActive = r.lastSeen;
    });
    const exams = [];
    Object.values(MEM.exam || {}).forEach((r) => {
      if (!r || norm(r.sid) !== sid) return;
      exams.push({ paper: r.paper, score: r.bestScore != null ? r.bestScore : (r.score != null ? r.score : null), at: r.updatedAt || r.ts || 0 });
      if ((r.updatedAt || r.ts || 0) > lastActive) lastActive = r.updatedAt || r.ts || 0;
    });
    exams.sort((a, b) => (b.at || 0) - (a.at || 0));
    const scored = exams.filter((e) => e.score != null);
    const examAvg = scored.length ? Math.round(scored.reduce((s2, e) => s2 + Number(e.score || 0), 0) / scored.length) : null;
    let reviews = 0, reviewDue = 0;
    Object.entries(MEM.review || {}).forEach(([k, v]) => {
      if (String(k).indexOf(sid + '|') !== 0 || String(k).indexOf('__streak') > 0) return;
      reviews += 1;
      if (v && v.due && v.due <= now) reviewDue += 1;
      if (v && (v.lastTs || 0) > lastActive) lastActive = v.lastTs;
    });
    let works = 0;
    Object.values((MEM.peer && MEM.peer.works) || {}).forEach((w) => { if (w && norm(w.sid) === sid) works += 1; });
    let openAnswers = 0;
    Object.values(MEM.open || {}).forEach((r) => { if (r && norm(r.sid) === sid) openAnswers += 1; });
    return {
      sid, name: u.name || '专业版学员', createdAt: u.createdAt || 0, planUntil: u.planUntil || 0,
      daysLeft: u.planUntil ? Math.max(0, Math.ceil((u.planUntil - now) / 86400000)) : null,
      lessonsStarted, lessonsDone, gatesPassed, elapsedSec,
      examCount: exams.length, examAvg, exams: exams.slice(0, 6),
      reviews, reviewDue, works, openAnswers, lastActive,
    };
  });
  list.sort((a, b) => (b.lastActive || 0) - (a.lastActive || 0));
  const week = now - 7 * 86400000;
  const withExam = list.filter((x) => x.examAvg != null);
  return {
    total: list.length,
    active7: list.filter((x) => x.lastActive >= week).length,
    avgLessonsDone: list.length ? Math.round((list.reduce((s2, x) => s2 + x.lessonsDone, 0) / list.length) * 10) / 10 : 0,
    avgExam: withExam.length ? Math.round(withExam.reduce((s2, x) => s2 + x.examAvg, 0) / withExam.length) : null,
    list,
  };
}
function demoAccount() {
  const e = ROSTER.entries().next().value;
  return e ? { sid: String(e[0]), name: e[1] && e[1].name } : null;
}


/* ═══════════════ P2-1 LTI 1.3（LMS 互联） ═══════════════
   平台登记在 data/private/lti.json；内置模拟平台用于本地自测。 */
const LTI = require('./lti.js');
const LTI_BOOT = LTI.init({ dataDir: DATA_DIR, privateDir: PRIVATE_DIR, toolBase: process.env.LTI_TOOL_BASE || '' });
function reqBase(req) {
  const proto = String((req.headers['x-forwarded-proto'] || '').split(',')[0] || '').trim() || (req.socket && req.socket.encrypted ? 'https' : 'http');
  const host = String(req.headers['x-forwarded-host'] || req.headers.host || ('127.0.0.1:' + PORT)).split(',')[0].trim();
  return proto + '://' + host;
}
function readRawBody(req, limit) {
  limit = Number(limit) > 0 ? Number(limit) : 256 * 1024;
  return new Promise((resolve) => {
    const chunks = []; let size = 0, over = false, settled = false;
    const done = () => { if (settled) return; settled = true; resolve(over ? '' : Buffer.concat(chunks).toString('utf8')); };
    req.on('data', (c) => { size += c.length; if (over) return; if (size > limit) { over = true; chunks.length = 0; return; } chunks.push(c); });
    req.on('end', done); req.on('close', done); req.on('error', done);
  });
}
function escAttr(s) {
  return String(s == null ? '' : s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}
function ltiPage(title, body) {
  return '<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">' +
    '<title>' + title + '</title><style>body{font-family:system-ui,"PingFang SC","Microsoft YaHei",sans-serif;background:#0f172a;color:#e2e8f0;display:flex;min-height:100vh;align-items:center;justify-content:center;margin:0}' +
    '.card{background:#1e293b;border:1px solid #334155;border-radius:16px;padding:28px 32px;max-width:560px;box-shadow:0 12px 40px rgba(0,0,0,.4)}' +
    'h1{font-size:20px;margin:0 0 12px}p{line-height:1.7;color:#cbd5e1;margin:8px 0}a{color:#38bdf8}code{background:#0f172a;padding:2px 6px;border-radius:6px;font-size:13px}' +
    'button{background:#2563eb;color:#fff;border:0;border-radius:10px;padding:10px 18px;font-size:15px;cursor:pointer;margin-top:12px}select,input{background:#0f172a;color:#e2e8f0;border:1px solid #334155;border-radius:8px;padding:8px 10px;font-size:14px;margin:4px 0}</style></head><body><div class="card">' + body + '</div></body></html>';
}

const OFFLINE_MS = 45 * 1000;
const GATE_KEYS = ['g1', 'g2', 'g3', 'g4', 'g5'];

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.htm': 'text/html; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.ico': 'image/x-icon',
  '.woff2': 'font/woff2',
  '.txt': 'text/plain; charset=utf-8',
  '.csv': 'text/csv; charset=utf-8',
  '.pdf': 'application/pdf',
};

/* ═══════════════ 名单 ═══════════════ */
/** sid -> { name, cls }，按去空白归一化 */
const ROSTER = new Map();
let ROSTER_COUNT = 0;

function norm(s) {
  return String(s == null ? '' : s).replace(/[\s　]+/g, '').trim();
}

function loadRoster() {
  ROSTER.clear();
  let raw = null;
  let used = ROSTER_FILE;
  try {
    raw = JSON.parse(fs.readFileSync(ROSTER_FILE, 'utf8'));
  } catch (e) {
    /* 兼容旧位置：根目录 roster.json（首次启动会提示迁移） */
    try {
      raw = JSON.parse(fs.readFileSync(path.join(ROOT, 'roster.json'), 'utf8'));
      used = path.join(ROOT, 'roster.json');
      console.warn('[privacy] 名单仍在代码目录（' + used + '），请运行 node scripts/migrate_roster.js 迁移到 data/private/');
    } catch (e2) {
      /* 仓库体验：没有真实名单时回退到示例名单（仅用于本地演示） */
      const exFile = path.join(PRIVATE_DIR, 'roster.example.json');
      try {
        raw = JSON.parse(fs.readFileSync(exFile, 'utf8'));
        used = exFile;
        console.warn('[roster] 未找到 roster.json，使用示例名单（' + exFile + '）——仅用于本地体验，请勿用于真实课堂。');
      } catch (e3) {
        console.error('!! 无法读取名单文件（' + ROSTER_FILE + '）：' + e.message);
        return;
      }
    }
  }
  try { if (used && !String(used).includes('private')) { /* 旧位置：仅提示，不阻断 */ } } catch (e) { /* ignore */ }
  const classes = raw && raw.classes ? raw.classes : raw;
  Object.keys(classes || {}).forEach((cls) => {
    const arr = classes[cls] || [];
    arr.forEach((item) => {
      let sid, name;
      if (Array.isArray(item)) { sid = item[0]; name = item[1]; }
      else { sid = item.sid; name = item.name; }
      sid = norm(sid);
      name = norm(name);
      if (!sid || !name) return;
      ROSTER.set(sid, { name, cls });
      ROSTER_COUNT += 1;
    });
  });
}

/** 校验学号+姓名是否在名单内；返回 { ok, cls, guest } 或 { ok:false, reason }
 *  先查正式名单（roster.json），再查教师后来添加的学生（data/roster_extra.json） */
function isGuestSid(sid) { return typeof sid === 'string' && sid.indexOf('g_') === 0; }
function isProSid(sid) { return typeof sid === 'string' && sid.indexOf('p_') === 0; }
function checkRoster(sid, name) {
  const s = norm(sid);
  const n = norm(name);
  /* 在线体验访客（仅 DEMO_MODE）：g_ 临时身份直接放行；专业版：已登记在 pro_store 的 p_ 身份放行 */
  if (DEMO_MODE && isGuestSid(s)) return { ok: true, cls: '在线体验', sid: s, name: n || '体验访客', guest: true };
  if (isProSid(s) && PRO_STORE.users[s] && (!PRO_STORE.users[s].planUntil || PRO_STORE.users[s].planUntil > Date.now())) {
    return { ok: true, cls: '专业版', sid: s, name: n || PRO_STORE.users[s].name || '专业版学员', guest: false, pro: true };
  }
  if (!s && !n) return { ok: false, reason: '请填写学号和姓名' };
  if (!s) return { ok: false, reason: '请填写学号' };
  if (!n) return { ok: false, reason: '请填写姓名' };
  const rec = ROSTER.get(s);
  if (rec) {
    if (rec.name !== n) return { ok: false, reason: '学号与姓名不一致，请联系老师' };
    return { ok: true, cls: rec.cls, sid: s, name: n, guest: false };
  }
  const ex = EXTRA.get(s);
  if (ex) {
    if (ex.name !== n) return { ok: false, reason: '学号与姓名不一致，请联系老师' };
    return { ok: true, cls: ex.cls, sid: s, name: n, guest: true };
  }
  return { ok: false, reason: '学号不在名单中，请向老师申请加入' };
}

/* ═══════════════ 名单外的学生 ═══════════════ */
/* 教师后来添加的学生单独存放，不进正式名单：
   ① 令牌密钥只由 roster.json 派生 → 加人不会让已登录学生令牌失效
   ② 这类学生标记 guest:true，教师看板与 CSV 可区分统计
   申请队列 data/applies.json：学生自助提交 → 教师一键通过 */
const EXTRA = new Map();
let APPLIES = { list: [] };

function extraLoad() {
  EXTRA.clear();
  try {
    let src = EXTRA_FILE;
    if (!fs.existsSync(src) && fs.existsSync(LEGACY_EXTRA_FILE)) src = LEGACY_EXTRA_FILE;
    const j = JSON.parse(fs.readFileSync(src, 'utf8')) || {};
    Object.keys(j || {}).forEach((sid) => {
      const r = j[sid] || {};
      const s = norm(sid);
      if (s && r.name) EXTRA.set(s, { name: norm(r.name), cls: String(r.cls || '校外'), ts: r.ts || 0, note: r.note || '' });
    });
  } catch (e) { /* 第一次运行没有文件 */ }
}
function extraSave() {
  const out = {};
  EXTRA.forEach((v, k) => { out[k] = v; });
  try {
    if (!fs.existsSync(PRIVATE_DIR)) fs.mkdirSync(PRIVATE_DIR, { recursive: true });
    const tmp = EXTRA_FILE + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify(out, null, 1), 'utf8');
    fs.renameSync(tmp, EXTRA_FILE);
  } catch (e) { diskWarn(e); }
}
function applyLoad() {
  try {
    let src = APPLY_FILE;
    if (!fs.existsSync(src) && fs.existsSync(LEGACY_APPLY_FILE)) src = LEGACY_APPLY_FILE;
    APPLIES = JSON.parse(fs.readFileSync(src, 'utf8')) || { list: [] };
  } catch (e) { APPLIES = { list: [] }; }
  if (!APPLIES || typeof APPLIES !== 'object' || !Array.isArray(APPLIES.list)) APPLIES = { list: [] };
}
function applySave() {
  try {
    if (!fs.existsSync(PRIVATE_DIR)) fs.mkdirSync(PRIVATE_DIR, { recursive: true });
    const tmp = APPLY_FILE + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify(APPLIES, null, 1), 'utf8');
    fs.renameSync(tmp, APPLY_FILE);
  } catch (e) { diskWarn(e); }
}

/* ═══════════════ 令牌 ═══════════════ */
/* 只由正式名单派生：教师新增学生后，已在线学生的令牌继续有效 */
function secret() {
  return crypto.createHash('sha256')
    .update(JSON.stringify([...ROSTER.entries()]) + '|' + (process.env.SECRET || 'geo-public-2026'))
    .digest('hex');
}
let SECRET_CACHE = null;
function getSecret() {
  if (!SECRET_CACHE) SECRET_CACHE = secret();
  return SECRET_CACHE;
}
const PARENT_FAIL = new Map(); /* 家长码爆破防护：sid + IP → {n, until} */
function sign(sid) {
  return crypto.createHmac('sha256', getSecret()).update(norm(sid)).digest('hex').slice(0, 24);
}
function verifyToken(sid, tk) {
  const want = sign(sid);
  const got = String(tk || '');
  if (!got || got.length !== want.length) return false;
  try { return crypto.timingSafeEqual(Buffer.from(want), Buffer.from(got)); } catch (e) { return false; }
}

/* ═══════════════ 教师口令 ═══════════════ */
/* 优先环境变量，其次 teacher_token.txt；都没有则启动时随机生成 */
function teacherToken() {
  if (process.env.TEACHER_TOKEN) return String(process.env.TEACHER_TOKEN).trim();
  try {
    const t = fs.readFileSync(path.join(ROOT, 'teacher_token.txt'), 'utf8').trim();
    if (t) return t;
  } catch (e) { /* ignore */ }
  const rnd = 'geo' + crypto.randomBytes(6).toString('hex');
  try { fs.writeFileSync(path.join(ROOT, 'teacher_token.txt'), rnd, 'utf8'); } catch (e) { /* ignore */ }
  return rnd;
}
const TEACHER_TOKEN = teacherToken();
function isTeacher(req, url) {
  const t = req.headers['x-teacher-token'] || url.searchParams.get('token') || '';
  return String(t).trim() === TEACHER_TOKEN;
}

/* ═══════════════ 存储（磁盘不可写时降级内存） ═══════════════ */
const MEM = { progress: {}, board: {}, peer: {}, coach_sessions: {}, misconceptions: {}, review: {}, xapi: {}, exp: {}, adaptive: {} };
let DISK_OK = true;
let diskWarned = false;

function diskWarn(err) {
  if (!diskWarned) {
    diskWarned = true;
    DISK_OK = false;
    console.warn('!! 数据无法写入磁盘，已切换为内存模式：' + err.message);
    console.warn('   服务照常可用，但进程重启后数据会丢失，请及时用 CSV 导出备份。');
  }
}
function loadStore(name, file) {
  /* P0-2：优先 SQLite；SQLite 里没有该表时从旧 JSON 迁移（旧文件改名 .migrated 留档） */
  if (STORE.isReady()) {
    try {
      const fromDb = STORE.loadAll(name);
      if (fromDb && Object.keys(fromDb).length > 0) { MEM[name] = fromDb; return; }
      if (fs.existsSync(file)) {
        const j = JSON.parse(fs.readFileSync(file, 'utf8')) || {};
        MEM[name] = j;
        if (Object.keys(j).length > 0) {
          STORE.saveAll(name, j);
          try { fs.copyFileSync(file, file + '.migrated'); } catch (e) { /* ignore */ }
          console.log('[store] 已迁移 ' + path.basename(file) + ' → geo.db（' + Object.keys(j).length + ' 条）');
        }
        return;
      }
    } catch (e) {
      console.warn('[store] SQLite 读取失败，回退 JSON：' + e.message);
    }
  }
  try {
    MEM[name] = JSON.parse(fs.readFileSync(file, 'utf8')) || {};
  } catch (e) {
    MEM[name] = MEM[name] || {};
  }
}
const PROGRESS_FILE = path.join(DATA_DIR, 'progress.json');
const BOARD_FILE = path.join(DATA_DIR, 'board.json');
const PEER_FILE = path.join(DATA_DIR, 'peer.json');
const REVIEW_FILE = path.join(DATA_DIR, 'review.json');
const XAPI_FILE = path.join(DATA_DIR, 'xapi.json');
const EXP_FILE = path.join(DATA_DIR, 'exp.json');
const OPEN_FILE = path.join(DATA_DIR, 'open.json');
const PRACTICE_FILE = path.join(DATA_DIR, 'practice.json');
const PRACTICE_IMG_DIR = path.join(DATA_DIR, 'practice_img');
const ASSESS_FILE = path.join(DATA_DIR, 'assess.json');
const SURVEY_FILE = path.join(DATA_DIR, 'survey.json');
const ADAPTIVE_FILE = path.join(DATA_DIR, 'adaptive.json');
/* 运行时错误日志：不打印到 stdout（部署环境可能不收集），落盘供教师端排障 */
const ERROR_LOG = path.join(DATA_DIR, 'error.log');
function logError(kind, detail) {
  try {
    fs.mkdirSync(DATA_DIR, { recursive: true });
    fs.appendFileSync(ERROR_LOG, JSON.stringify({ ts: Date.now(), kind, detail: String(detail || '').slice(0, 900) }) + '\n');
  } catch (e) { /* 磁盘只读时不影响主流程 */ }
}
process.on('unhandledRejection', (e) => logError('unhandledRejection', (e && e.stack) || e));
process.on('uncaughtException', (e) => logError('uncaughtException', (e && e.stack) || e));
loadStore('progress', PROGRESS_FILE);
loadStore('board', BOARD_FILE);
loadStore('peer', PEER_FILE);
loadStore('review', REVIEW_FILE);
loadStore('xapi', XAPI_FILE);
loadStore('exp', EXP_FILE);
loadStore('open', OPEN_FILE);
loadStore('practice', PRACTICE_FILE);
loadStore('assess', ASSESS_FILE);
loadStore('survey', SURVEY_FILE);
loadStore('adaptive', ADAPTIVE_FILE);
const ASSESSMENTS = (() => {
  try { return JSON.parse(fs.readFileSync(path.join(ROOT, 'content', 'assessments.json'), 'utf8')).forms || []; }
  catch (e) { return []; }
})();
const SURVEY = (() => {
  try { return JSON.parse(fs.readFileSync(path.join(ROOT, 'content', 'survey.json'), 'utf8')); }
  catch (e) { return { items: [] }; }
})();
const PRACTICE_TASKS = (() => {
  try { return JSON.parse(fs.readFileSync(path.join(ROOT, 'content', 'practice_tasks.json'), 'utf8')).tasks || []; }
  catch (e) { return []; }
})();
/* 生成型题（解释型 / 材料型 / 读图型）题库：答案不下发，只在服务端判分 */
const OPEN_BANK = (() => {
  try { return JSON.parse(fs.readFileSync(path.join(ROOT, 'content', 'open_bank.json'), 'utf8')).items || []; }
  catch (e) { return []; }
})();
const OPEN_BY_ID = new Map(OPEN_BANK.map((q) => [q.id, q]));
/* 图库索引：四类图 + 标注置信度；图表专项按「原理与形成过程 + 重点」讲解 */
const FIGURE_INDEX = (() => {
  try { return JSON.parse(fs.readFileSync(path.join(ROOT, 'content', 'figure_index.json'), 'utf8')); }
  catch (e) { return { labels: {}, items: [] }; }
})();
const FIGURE_BY_SRC = new Map(FIGURE_INDEX.items.map((f) => [f.src, f]));
/* 「原理与形成过程」讲解库：src → 主题（聚焦地理原理与重点，不含出处/图名/方向元信息） */
const FIGURE_GUIDE = (() => {
  try { return JSON.parse(fs.readFileSync(path.join(ROOT, 'content', 'figure_guide.json'), 'utf8')); }
  catch (e) { return { topics: [] }; }
})();
const GUIDE_BY_SRC = new Map();
(FIGURE_GUIDE.topics || []).forEach((t) => (t.srcs || []).forEach((src) => GUIDE_BY_SRC.set(src, t)));
function guideTopic(src) { return GUIDE_BY_SRC.get(String(src || '')) || null; }
function figureGuidePublic(src) {
  const f = FIGURE_BY_SRC.get(String(src || ''));
  const t = guideTopic(src);
  if (!f || !t) return null;
  return { src: f.src, title: t.title, chapter: t.chapter, principle: t.principle, keys: t.keys };
}
/* 题目难度 / 区分度标签 + 自适应选题 */
const QUESTION_META = (() => {
  try { return JSON.parse(fs.readFileSync(path.join(ROOT, 'content', 'question_meta.json'), 'utf8')).items || []; }
  catch (e) { return []; }
})();
const QMETA_BY_ID = new Map(QUESTION_META.map((q) => [q.id, q]));

/* ═══════════════ IRT 难度自适应（2026-12 补完 P2 遗留） ═══════════════
   参数来自 question_meta 的结构估计（difficulty 2—5 / discrimination 0.42—0.70），
   能力 θ 由 EAP 估计；选题按「答对概率≈0.7 且信息量最大」联合打分（见 irt.js 注释）。 */
function adaptiveStateOf(sid) {
  const st = MEM.adaptive[sid] || { responses: [], updatedAt: 0 };
  if (!Array.isArray(st.responses)) st.responses = [];
  return st;
}
function adaptiveCandidates(lessonFilter) {
  const out = [];
  KNOWLEDGE.listLessons().forEach((L) => {
    if (lessonFilter && L.no !== lessonFilter) return;
    L.qs.forEach((q) => {
      if (q.kind === 'comp' || !Array.isArray(q.opts) || q.opts.length < 2) return;
      const meta = QMETA_BY_ID.get(q.id);
      if (!meta) return;
      const prm = IRT.itemParams(meta);
      out.push({
        id: q.id, lesson: L.no, lessonTitle: L.title, kp: q.kp, stage: q.stage, kind: q.kind,
        stem: q.stem, opts: q.opts, a: prm.a, b: prm.b,
        difficulty: meta.difficulty, discrimination: meta.discrimination,
      });
    });
  });
  return out;
}
/* 第二阶段新增两表：多轮苏格拉底会话 + 全班迷思概念遥测（均走 1.5s 防抖异步落盘） */
const COACH_FILE = path.join(DATA_DIR, 'coach_sessions.json');
const MISCONC_FILE = path.join(DATA_DIR, 'misconceptions.json');
loadStore('coach_sessions', COACH_FILE);
loadStore('misconceptions', MISCONC_FILE);
MEM.coach_sessions = MEM.coach_sessions || {};
MEM.misconceptions = MEM.misconceptions || {};
/* 三个子表必须齐备：works / reviews / badges / revise（否则前端会取到 undefined） */
MEM.peer = MEM.peer || {};
MEM.peer.works = MEM.peer.works || {};
MEM.peer.reviews = MEM.peer.reviews || {};
MEM.peer.badges = MEM.peer.badges || {};
MEM.peer.revise = MEM.peer.revise || {};
/* 大模型点评缓存：{ [workId]: {sig, ts, data} }，作品或评价变了才重新调用 */
MEM.peer.ai = MEM.peer.ai || {};

/* ═══════════════ 单元测试（自动判分 + 自动排名） ═══════════════
   题库：content/exam/u1.json（第一章）/ u2.json（第二章）/ u12.json（第一、二章综合）
   每套：15 道单选（每题 4 分 = 60 分）+ 1 道大题（4 小问共 40 分），全卷 100 分
   成绩落 data/exam.json：{ "u1|20260101": { sid, name, cls, paper, score, ... } }
   ★ 答案只在服务端比对，前端永远拿不到 a / points / ex， students 不能靠看源码作弊 */
const EXAM_DIR = path.join(ROOT, 'content', 'exam');
const EXAM_FILE = path.join(DATA_DIR, 'exam.json');
loadStore('exam', EXAM_FILE);
MEM.exam = MEM.exam || {};

/* ═══════════════ 异步防抖原子落盘 · ASYNC-STORE-2026 ═══════════════
   高频接口（心跳、互评、答题）只改内存并标脏，同一张表 1.5 s 内合并写一次盘；
   写盘用 fs.promises 串行执行（.tmp → rename），不阻塞主线程。
   需要「立刻落盘」的场合（重置 / 恢复备份 / 进程退出）调用 flushStoreSync / flushAllStoresSync。 */
const STORE_FILES = { progress: PROGRESS_FILE, board: BOARD_FILE, peer: PEER_FILE, exam: EXAM_FILE, coach_sessions: COACH_FILE, misconceptions: MISCONC_FILE, review: REVIEW_FILE, xapi: XAPI_FILE, exp: EXP_FILE, open: OPEN_FILE, practice: PRACTICE_FILE, assess: ASSESS_FILE, survey: SURVEY_FILE, adaptive: ADAPTIVE_FILE };
const STORE_NAMES = Object.keys(STORE_FILES);
const saveTimers = {};
const saveChains = {};
const storeVer = {};
let summaryDirty = true;
let summaryCache = null;

/* 访客个人进度（g_ 前缀）只保留在内存中：所有 SQLite / JSON 落盘入口统一过滤，绝不写入磁盘 */
function peerPersistView(src) {
  /* 互评作品库为嵌套结构：逐子表剔除访客（g_）数据，保证访客作品只留在内存、绝不落盘 */
  const out = {};
  ['works', 'reviews', 'badges', 'revise'].forEach((sub) => {
    const m = src[sub];
    if (!m || typeof m !== 'object') return;
    const keep = {};
    for (const k of Object.keys(m)) {
      const v = m[k];
      if (String(k).split(/[|:]+/).some((seg) => isGuestSid(seg))) continue;
      if (v && typeof v === 'object' && isGuestSid(v.sid)) continue;
      keep[k] = v;
    }
    out[sub] = keep;
  });
  Object.keys(src).forEach((k) => { if (!(k in out)) out[k] = src[k]; });
  return out;
}
function persistableView(name) {
  const src = MEM[name] || {};
  if (name === 'peer') return peerPersistView(src); /* 互评作品库：只保留非访客作品/评价/徽章 */
  const out = {};
  for (const k of Object.keys(src)) {
    const keyParts = String(k).split('|');
    if (keyParts.some((seg) => isGuestSid(seg))) continue;
    const v = src[k];
    if (v && typeof v === 'object' && isGuestSid(v.sid)) continue;
    out[k] = v;
  }
  return out;
}
function saveStore(name, file) {
  summaryDirty = true;
  if (!DISK_OK) return;
  if (!STORE_FILES[name]) {
    /* 未知表：退回同步写盘（当前没有这种调用，留作兜底） */
    try {
      if (!fs.existsSync(DATA_DIR)) fs.mkdirSync(DATA_DIR, { recursive: true });
      const tmp = file + '.tmp';
      fs.writeFileSync(tmp, JSON.stringify(persistableView(name), null, 1), 'utf8');
      fs.renameSync(tmp, file);
    } catch (e) { diskWarn(e); }
    return;
  }
  storeVer[name] = (storeVer[name] || 0) + 1;
  if (saveTimers[name]) return;
  saveTimers[name] = setTimeout(() => { saveTimers[name] = null; flushStoreAsync(name); }, 1500);
  if (saveTimers[name].unref) saveTimers[name].unref();
}

async function flushStoreAsync(name) {
  const file = STORE_FILES[name];
  if (!file || !DISK_OK) return;
  const prev = saveChains[name] || Promise.resolve();
  const next = prev.then(async () => {
    for (let attempt = 0; attempt < 3; attempt++) {
      const ver = storeVer[name] || 0;
      /* P0-2：SQLite 事务写整表；不可用时退回 JSON 原子写 */
      if (STORE.isReady()) {
        let ok = false;
        try { ok = STORE.saveAll(name, persistableView(name)); } catch (e) { ok = false; }
        if (!ok) { diskWarn(new Error(STORE.error() || 'SQLite 写入失败')); return; }
        if (ver === (storeVer[name] || 0)) return;
        continue;
      }
      let data;
      try { data = JSON.stringify(persistableView(name), null, 1); } catch (e) { diskWarn(e); return; }
      const tmp = file + '.tmp';
      try {
        await fsp.mkdir(DATA_DIR, { recursive: true });
        await fsp.writeFile(tmp, data, 'utf8');
        await fsp.rename(tmp, file);
      } catch (e) { diskWarn(e); return; }
      if (ver === (storeVer[name] || 0)) return;
    }
  });
  saveChains[name] = next.catch(() => {});
  return next;
}

function flushStoreSync(name) {
  if (saveTimers[name]) { clearTimeout(saveTimers[name]); saveTimers[name] = null; }
  storeVer[name] = (storeVer[name] || 0) + 1;
  const file = STORE_FILES[name];
  if (!file || !DISK_OK) return;
  if (STORE.isReady()) {
    try {
      if (!STORE.saveAll(name, persistableView(name))) diskWarn(new Error(STORE.error() || 'SQLite 写入失败'));
      return;
    } catch (e) { diskWarn(e); return; }
  }
  try {
    if (!fs.existsSync(DATA_DIR)) fs.mkdirSync(DATA_DIR, { recursive: true });
    /* 独立的 .sync.tmp 文件名，避免与在途的异步写盘抢同一个临时文件 */
    const tmp = file + '.sync.tmp';
    fs.writeFileSync(tmp, JSON.stringify(persistableView(name), null, 1), 'utf8');
    fs.renameSync(tmp, file);
  } catch (e) { diskWarn(e); }
}
function flushAllStoresSync() { STORE_NAMES.forEach(flushStoreSync); }

const EXAM_LIST = [
  { id: 'u1', title: '第一章 单元测试', chapter: '第一章 宇宙中的地球', desc: '天体与天体系统 · 太阳活动 · 圈层结构 · 地质年代' },
  { id: 'u2', title: '第二章 单元测试', chapter: '第二章 地球表面形态', desc: '流水 · 风成 · 喀斯特 · 海岸 · 冰川地貌' },
  { id: 'u12', title: '第一、二章 综合测试', chapter: '第一、二章 综合', desc: '两章通盘检测，难度略高' },
  { id: 'u4', title: '第四章 单元测试 · 地球上的水', chapter: '第四章 地球上的水', desc: '水循环 · 海水温度与盐度 · 洋流 · 海洋与人类' },
  { id: 'u5', title: '第五章 单元测试 · 植被与土壤', chapter: '第五章 地球上的植被与土壤', desc: '植被类型 · 土壤形成因素 · 土壤剖面与改良' },
  { id: 'uf1', title: '必修一 全册综合测试（一）', chapter: '必修一 全册', desc: '第一至五章通盘检测 · 期末卷' },
  { id: 'uf2', title: '必修一 全册综合测试（二）', chapter: '必修一 全册', desc: '第一至五章通盘检测 · A+评价期末卷' },
];
const EXAM_PASS = 60;          /* 60 分及格 */
const EXAM_TEXT_MAX = 4000;     /* 单个作答小问的字数上限 */

/* 题库落内存（大文件，只读一次） */
const EXAM_CACHE = {};
function examPaper(id) {
  const pid = String(id || '');
  if (!/^u[a-z0-9]{1,8}$/.test(pid)) return null;
  if (EXAM_CACHE[pid] != null) return EXAM_CACHE[pid];
  const f = path.join(EXAM_DIR, pid + '.json');
  let j = null;
  try {
    if (fs.existsSync(f)) j = JSON.parse(fs.readFileSync(f, 'utf8'));
  } catch (e) { j = null; }
  EXAM_CACHE[pid] = j;
  return j;
}

/* ═══════════ 综合题混合判分引擎 · EXAM-HYBRID-GRADE-2026 ═══════════
   ① 同义词归一：地理高频等价表述（比热容/比热/热容量、大气逆辐射/逆辐射、
      太阳高度角/太阳高度、二氧化碳/CO2/CO₂…）视为同一关键词；
   ② 否定词前置窗口拦截：「并非温度适宜」「没有液态水」不算命中正向得分点
      （只看关键词前 6 个字符、且不跨标点；得分点关键词本身以否定词开头的不误杀）；
   ③ 可选 all：多组条件均须命中（与 any / must 叠加）；
   ④ 可选低成本 LLM 语义复核：见 examGradeWithLlm / llmVerifyExamPoint（EXAM_LLM_GRADE=1）。 */
const EXAM_SYN_GROUPS = [
  ['比热容', '比热', '热容量'],
  ['太阳高度角', '太阳高度'],
  ['大气逆辐射', '逆辐射'],
  ['二氧化碳', 'CO2', 'CO₂'],
  ['太阳辐射', '太阳能'],
  ['昼夜温差', '气温日较差', '日较差'],
  ['大气削弱作用', '削弱作用'],
  ['保温作用', '保温效应'],
];
function examSynVariants(w) {
  const w0 = String(w || '');
  if (!w0) return [];
  const set = new Set([w0]);
  EXAM_SYN_GROUPS.forEach((g) => {
    g.forEach((m) => {
      if (w0.indexOf(m) < 0) return;
      g.forEach((x) => { if (x !== m) set.add(w0.split(m).join(x)); });
    });
  });
  return Array.from(set);
}
const EXAM_NEG_RE = /不是|并非|并不|没有|没能|不会|不能|难以|无法|无关|相反|错误|不对|否认/;
const EXAM_CLAUSE_SEP = /[，。；！？,.;!?\n\r]/;
/* 关键词是否在「肯定语境」中出现：命中返回 true；被否定的出现位置跳过，继续找后续出现位置 */
function examKeywordHit(t, w) {
  const w0 = String(w || '');
  if (!w0) return false;
  const tl = String(t || '').toLowerCase();
  const selfNeg = /^[无沒没不非]/.test(w0);   /* 「无选择性」「不易扩散」这类得分点本身带否定词 → 不误杀 */
  const variants = examSynVariants(w0);
  for (let vi = 0; vi < variants.length; vi++) {
    const vl = String(variants[vi]).toLowerCase();
    if (!vl) continue;
    let from = 0;
    while (from <= tl.length) {
      const idx = tl.indexOf(vl, from);
      if (idx < 0) break;
      if (!selfNeg) {
        const pre = tl.slice(Math.max(0, idx - 6), idx);
        let cut = 0;
        for (let i = pre.length - 1; i >= 0; i--) { if (EXAM_CLAUSE_SEP.test(pre[i])) { cut = i + 1; break; } }
        if (EXAM_NEG_RE.test(pre.slice(cut))) { from = idx + 1; continue; }
      }
      return true;
    }
  }
  return false;
}
/* 大题判分：一个得分点 = any 组里有任一词（肯定语境）命中，且 must 组里有任一词命中；
   若配置了 all（数组），其中每一组（{any,must} 或字符串数组）均须命中 */
function examPointHit(pt, text) {
  const t = String(text || '');
  if (!t || !pt) return false;
  const hitAny = (list) => (list || []).some((w) => examKeywordHit(t, w));
  const okAny = hitAny(pt.any);
  const mustOk = !pt.must || !pt.must.length || hitAny(pt.must);
  let allOk = true;
  if (Array.isArray(pt.all) && pt.all.length) {
    allOk = pt.all.every((g) => {
      if (Array.isArray(g)) return g.some((w) => examKeywordHit(t, w));
      if (typeof g === 'string') return examKeywordHit(t, g);
      if (g && typeof g === 'object') {
        const a = !g.any || !g.any.length || hitAny(g.any);
        const m = !g.must || !g.must.length || hitAny(g.must);
        return a && m;
      }
      return false;
    });
  }
  return okAny && mustOk && allOk;
}

/* 可选的 LLM 语义复核（仅当 EXAM_LLM_GRADE=1 且规则未命中时触发；严格 4 秒超时，失败静默回退规则分） */
async function llmVerifyExamPoint(part, point, studentAns) {
  try {
    const cfg = llmCfg();
    if (!cfg || !cfg.key) return { hit: false };
    const ans = String(studentAns || '').trim().slice(0, 600);
    if (ans.length < 12) return { hit: false };
    const label = String(point.label || (point.any || []).slice(0, 3).join('／')).slice(0, 80);
    const sys = '你是严谨的高中地理阅卷员。请依据「得分点」与「参考答案」，判断学生作答是否用等价的地理表述准确说出了该要点。'
      + '同义表达、换一种说法、合并表述都可以算命中；被否定的表述（如「没有…」「并非…」）不算命中。'
      + '只输出一个 JSON 对象：{"hit": true 或 false, "evidence": "学生原话中的依据（≤30字）"}，不要输出其他文字。';
    const user = ['【题目】' + String((part && part.p) || '').slice(0, 200),
      '【得分点】' + label,
      '【参考答案】' + String((part && part.ref) || '').slice(0, 300),
      '【学生作答】' + ans].join('\n');
    const r = await httpJsonPost(cfg.base + '/chat/completions', {
      model: cfg.model,
      messages: [{ role: 'system', content: sys }, { role: 'user', content: user }],
      temperature: 0, max_tokens: 120, stream: false,
    }, { Authorization: 'Bearer ' + cfg.key }, 4000);
    if (!r || !r.ok) return { hit: false };
    const raw = (r.data && r.data.choices && r.data.choices[0] && r.data.choices[0].message && r.data.choices[0].message.content) || '';
    const pj = parseLlmJson(raw);
    if (!pj.ok || !pj.data || typeof pj.data !== 'object') return { hit: false };
    return { hit: pj.data.hit === true, evidence: String(pj.data.evidence || '').slice(0, 40) };
  } catch (e) { return { hit: false }; }
}

/* 大题自动判分（纯规则）：
   ① 逐空模式（新，part.subs）：每空独立比对 accept，复用同义词归一与否定窗口；
   ② 文本模式（兼容旧客户端/验收脚本，提交字符串数组）：按 part.points 逐点判定。
   → { score, full, detail:[{p, score, full, hits:[文字], miss:[文字], points:[...], gradedBy}] } */
function examGradeBig(paper, answers) {
  const parts = (paper.big && paper.big.parts) || [];
  const detail = [];
  let got = 0, full = 0;
  parts.forEach((part, i) => {
    const raw = answers && answers[i];
    const byBlank = Array.isArray(raw) && Array.isArray(part.subs) && part.subs.length > 0;
    const hits = [], miss = [], points = [];
    let pGot = 0, anyText = false;
    if (byBlank) {
      /* 逐空：按 subs → blanks 展平，与前端 BIGANS 顺序一致 */
      let k = 0;
      (part.subs || []).forEach((s) => {
        (s.blanks || []).forEach((bl) => {
          const txt = String(raw[k++] || '').slice(0, EXAM_TEXT_MAX);
          if (txt.trim()) anyText = true;
          const pt = { any: bl.accept || [], w: bl.w || 2, label: bl.label || (bl.accept || [])[0] || '空' };
          const hit = examPointHit(pt, txt);
          points.push({ w: pt.w, label: pt.label, hit: hit, by: 'rule' });
          if (hit) { pGot += pt.w; hits.push(pt.label); }
          else miss.push(pt.label);
        });
      });
    } else {
      const txt = String(raw || '').slice(0, EXAM_TEXT_MAX);
      anyText = !!txt.trim();
      (part.points || []).forEach((pt) => {
        const ptLabel = pt.label || (pt.any || []).slice(0, 2).join('／');
        const hit = examPointHit(pt, txt);
        points.push({ w: pt.w, label: ptLabel, hit: hit, by: 'rule' });
        if (hit) { pGot += pt.w; hits.push(ptLabel); }
        else miss.push(ptLabel);
      });
    }
    /* 写了但一个点都没命中 → 0 分；完全没写 → 0 分（不倒扣） */
    got += pGot; full += part.score;
    detail.push({ p: part.p, score: pGot, full: part.score, hits, miss, empty: !anyText, points, gradedBy: 'rule' });
  });
  return { score: got, full, detail };
}

/* 交卷判分（服务端完成，绝不信任前端传来的分数） */
function examGrade(paper, payload) {
  const cp = Math.max(1, Number(paper.choicePoint) || 4);
  const answers = (payload && payload.choice) || [];
  let cGot = 0;
  const wrong = [];
  paper.choice.forEach((q, i) => {
    const picked = answers[i];
    const ans = Number(q.a);
    if (Number.isInteger(Number(picked)) && Number(picked) === ans) cGot += cp;
    else wrong.push(i);
  });
  const big = examGradeBig(paper, payload && payload.big);
  return {
    choiceScore: cGot, choiceFull: paper.choice.length * cp,
    bigScore: big.score, bigFull: big.full,
    score: cGot + big.score,
    full: paper.choice.length * cp + big.full,
    wrongIdx: wrong,
    bigDetail: big.detail,
    choicePoint: cp,
  };
}

/* 混合判分：先跑规则引擎；若开启 EXAM_LLM_GRADE=1 且已配置 LLM，
   对「规则未命中、作答 ≥12 字」的得分点做一次 LLM 语义复核（单点 4 秒超时，失败静默回退规则分）。
   不改变任何既有字段；得分明细中标注 gradedBy: 'rule' | 'llm_semantic'。 */
async function examGradeWithLlm(paper, payload) {
  const g = examGrade(paper, payload);
  if (process.env.EXAM_LLM_GRADE !== '1' || !llmReady()) return g;
  const parts = (paper.big && paper.big.parts) || [];
  const answers = (payload && payload.big) || [];
  for (let i = 0; i < parts.length; i++) {
    const part = parts[i];
    const d = g.bigDetail[i];
    if (!d) continue;
    const raw = answers[i];
    const byBlank = Array.isArray(raw) && Array.isArray(part.subs) && part.subs.length > 0;
    if (!byBlank) {
      /* 旧文本模式：整段作答对未命中得分点逐一复核 */
      const txt = String(raw || '').slice(0, EXAM_TEXT_MAX);
      if (d.empty || txt.trim().length < 12) continue;
      const pts = (part.points || []);
      for (let j = 0; j < pts.length; j++) {
        const pd = d.points[j];
        if (!pd || pd.hit) continue;
        const v = await llmVerifyExamPoint(part, pts[j], txt);
        if (v && v.hit) {
          pd.hit = true; pd.by = 'llm_semantic'; pd.evidence = v.evidence || '';
          d.score += pts[j].w || 0;
          d.hits.push(pd.label);
          d.miss = d.miss.filter((x) => x !== pd.label);
          d.gradedBy = 'llm_semantic';
          g.bigScore += pts[j].w || 0;
          g.score += pts[j].w || 0;
        }
      }
    } else {
      /* 逐空模式：每个未命中且作答 ≥12 字的空单独复核 */
      for (let j = 0; j < d.points.length; j++) {
        const pd = d.points[j];
        if (!pd || pd.hit) continue;
        const txt = String(raw[j] || '').slice(0, EXAM_TEXT_MAX);
        if (txt.trim().length < 12) continue;
        const v = await llmVerifyExamPoint(part, pd, txt);
        if (v && v.hit) {
          pd.hit = true; pd.by = 'llm_semantic'; pd.evidence = v.evidence || '';
          d.score += pd.w || 0;
          d.hits.push(pd.label);
          d.miss = d.miss.filter((x) => x !== pd.label);
          d.gradedBy = 'llm_semantic';
          g.bigScore += pd.w || 0;
          g.score += pd.w || 0;
        }
      }
    }
  }
  return g;
}

/* 考试榜：同卷内排名
   rank     = 班内名次（同一套卷 + 同一班级内排名）
   rankAll  = 全年级名次（教师端参考）
   clsTotal = 本班本卷已考人数 */
function examRankList(paperId, cls) {
  const pid = String(paperId || '');
  let rows = Object.values(MEM.exam).filter((r) => String(r.paper || '') === pid);
  if (cls) rows = rows.filter((r) => normCls(r.cls) === normCls(cls));
  rows = rows.sort((a, b) =>
    ((b.score || 0) - (a.score || 0)) ||
    ((b.choiceScore || 0) - (a.choiceScore || 0)) ||
    ((a.sec || 0) - (b.sec || 0)) ||
    ((a.ts || 0) - (b.ts || 0))
  );
  const totalOf = (c) => Object.values(MEM.exam).filter(
    (x) => String(x.paper || '') === pid && normCls(x.cls) === c
  ).length;
  const seen = {};
  return rows.map((r, i) => {
    const c = normCls(r.cls);
    seen[c] = (seen[c] || 0) + 1;
    return { ...r, cls: r.cls || c, rank: seen[c], rankAll: i + 1, clsTotal: totalOf(c) };
  });
}
function examRankOf(sid, paperId, cls) {
  const s = norm(sid);
  return examRankList(paperId, cls).find((x) => norm(x.sid) === s) || null;
}
function examSave() { saveStore('exam', EXAM_FILE); }

/* 对外暴露的试卷：剥掉答案、解析、得分点关键词 */
function examPaperPublic(paper, opts) {
  const withAnswer = !!(opts && opts.withAnswer);
  return {
    id: paper.id, title: paper.title, chapter: paper.chapter, scope: paper.scope,
    minutes: paper.minutes, source: paper.source, choicePoint: paper.choicePoint,
    full: paper.choice.length * (paper.choicePoint || 4) +
      ((paper.big && paper.big.parts) || []).reduce((s, x) => s + (x.score || 0), 0),
    pass: EXAM_PASS,
    choice: paper.choice.map((q, i) => (withAnswer ? {
      no: i + 1, q: q.q, o: q.o, a: q.a, ex: q.ex, fig: q.fig,
    } : { no: i + 1, q: q.q, o: q.o, fig: q.fig })),
    big: {
      q: paper.big.q,
      material: paper.big.material,
      fig: paper.big.fig,
      parts: paper.big.parts.map((p, i) => {
        const subs = (p.subs || []).map((s) => {
          const sb = {
            no: s.no, stem: s.stem, score: s.score, fig: s.fig,
            /* 只下发空的数量，绝不下发 accept / label 答案 */
            blanks: (s.blanks || []).map(() => ({})),
          };
          if (withAnswer) {
            sb.ref = s.ref;
            sb.blanks = (s.blanks || []).map((b) => ({ accept: b.accept, label: b.label, w: b.w }));
          }
          return sb;
        });
        const base = {
          no: i, label: p.label, title: p.title, material: p.material,
          p: p.p, score: p.score, fig: p.fig, subs,
        };
        if (withAnswer) base.ref = p.ref;
        return base;
      }),
    },
  };
}

/* ═══════════════ 业务 ═══════════════ */
const TIER_NAME = { gold: '金徽章', silver: '银徽章', bronze: '铜徽章' };
function tierOf(rank) { return rank <= 10 ? 'gold' : rank <= 30 ? 'silver' : 'bronze'; }

function pkey(sid, lesson) { return norm(sid) + '|' + String(lesson || ''); }
/* PROGRESS-KEY-FIX-2026：历史遗留两种课时键（'3.2' 与 '3.2 大气受热过程'）并存，
   门户按短号匹配进度条、/api/peer/tasks 按短号取 gates → 带标题的旧键查不到。
   启动时统一并入短号（时间/得分/关卡取并集），只改内存里的键名，不丢任何记录。 */
function migrateProgressKeys() {
  let changed = 0;
  const src = MEM.progress || {};
  const out = {};
  Object.keys(src).forEach((k) => {
    const r = src[k];
    if (!r || typeof r !== 'object') { out[k] = r; return; }
    const lessonPart = String(r.lesson || k.split('|').slice(1).join('|'));
    const short = normLesson(lessonPart) || lessonPart;
    const sidPart = r.sid != null ? String(r.sid) : k.split('|')[0];
    const nk = pkey(sidPart, short);
    if (nk !== k) changed++;
    const b = out[nk];
    if (!b) { r.lesson = short; out[nk] = r; return; }
    b.gates = b.gates || {};
    Object.keys(r.gates || {}).forEach((g) => { if (r.gates[g]) b.gates[g] = true; });
    if (stateScore(r.state) > stateScore(b.state)) b.state = r.state;
    if (r.done) b.done = true;
    if (r.score != null && (b.score == null || r.score > b.score)) b.score = r.score;
    if ((r.lastSeen || 0) > (b.lastSeen || 0)) b.lastSeen = r.lastSeen;
  });
  if (changed) MEM.progress = out;
  return changed;
}
/* RESTORE-2026：学习状态快照（只收纯对象，≤200KB，防止异常体积撑爆 progress.json） */
function stateSnapOf(v) {
  if (!v || typeof v !== 'object' || Array.isArray(v)) return null;
  try { if (JSON.stringify(v).length > 200000) return null; return v; } catch (e) { return null; }
}
/* 存档「含金量」：通关关数为主，作答量为辅。用来挡住「空状态把好存档冲掉」 */
function stateScore(v) {
  if (!v || typeof v !== 'object') return -1;
  var g = v.gateDone || {};
  var n = ['g1', 'g2', 'g3', 'g4', 'g5'].filter(function (k) { return !!g[k]; }).length * 10000;
  try { n += (v.g1 && typeof v.g1.node === 'number' ? v.g1.node : 0) * 5; } catch (e) {}
  try { n += Object.keys((v.g1 && v.g1.answers) || {}).length * 2; } catch (e) {}
  try { if (v.g1 && v.g1.chatDone) n += 15; } catch (e) {}
  try { if (v.g1 && v.g1.quizChecked) n += 5; } catch (e) {}
  try { n += Object.keys((v.g2 && v.g2.ans) || {}).length * 2; } catch (e) {}
  try { n += Object.keys((v.g2 && v.g2.done) || {}).length * 5; } catch (e) {}
  try { if (v.g3 && (v.g3.submitted || v.g3.title)) n += 30; } catch (e) {}
  try { n += Object.keys((v.g4 && v.g4.reviews) || {}).length * 5; } catch (e) {}
  try { n += Object.keys((v.g5 && v.g5.ans) || {}).length * 2; } catch (e) {}
  try { if (v.g5 && v.g5.submitted) n += 50; } catch (e) {}
  return n;
}
function bkey(sid, lesson) { return String(lesson || '') + '|' + norm(sid); }

/* 班级归一：把五花八门的写法收敛成同一个键，避免同班被拆成两组 */
function normCls(cls) {
  const s = norm(cls).replace(/[()（）]/g, '');
  return s || '未分班';
}

/* 通关榜
   rank     = 班内名次（同一课时 + 同一班级内排名，授章以此为准）
   rankAll  = 全课时总名次（教师端参考）
   clsTotal = 本班该课时通关人数
   tier     由班内名次决定：班内前 10 金、11—30 银、其余铜 */
/* ═══════════ 双轨荣誉体系 · DUAL-TRACK-BOARD-2026 ═══════════
   掌握度榜（推荐）：终考得分率 50 + 少错首过 30 + 作品改稿与探究闭环 20 = 0—100；
   敏捷用时榜（⏱️）：沿用原有「用时 + 得分」竞速排序。
   两条轨道各自独立排名、各自授章；老记录缺字段零报错，平滑兼容。 */
const MASTERY_TIER_NAME = { gold: '探索大师·金章', silver: '探索大师·银章', bronze: '探索大师·铜章' };
const SPEED_TIER_NAME = { gold: '敏捷先锋·金章', silver: '敏捷先锋·银章', bronze: '敏捷先锋·铜章' };
const LESSON_FULL_CACHE = {};

/* 该课时第五关（终考）满分自动查表：单选 + 双选 + 综合填空；查不到兜底 25 */
function lessonExamFull(lesson) {
  const no = String(lesson || '');
  if (LESSON_FULL_CACHE[no] != null) return LESSON_FULL_CACHE[no];
  let full = 25;
  try {
    const li = lessonList().find((x) => String(x.no) === no);
    if (li && li.dir) {
      const f = adminMainFileName(li.dir);
      const cd = lessonContentDirOf(li.dir);
      if (f && fs.existsSync(path.join(cd, f))) {
        const j = JSON.parse(fs.readFileSync(path.join(cd, f), 'utf8'));
        const arr = Array.isArray(j.l5) ? j.l5 : Object.values(j.l5 || {});
        const byId = {}; arr.forEach((x) => { if (x && x.id) byId[x.id] = x; });
        const ex = j.exam || {};
        let f2 = 0;
        (ex.single || []).forEach((id) => { f2 += Number((byId[id] && byId[id].score) || 2); });
        (ex.multi || []).forEach((id) => { f2 += Number((byId[id] && byId[id].score) || 3); });
        if (ex.comp && byId[ex.comp]) {
          const c = byId[ex.comp];
          f2 += Number(c.score || ((c.steps || []).reduce((s, st) => s + ((st.blanks || []).length), 0)));
        }
        if (f2 > 0) full = f2;
      }
    }
  } catch (e) { /* 查表失败 → 兜底 25 */ }
  LESSON_FULL_CACHE[no] = full;
  return full;
}

/* 某学生在某课时的「作品 + 互评 + 改稿 + 苏格拉底探究」闭环档案（全部缺省安全） */
function masteryPeerInfo(sid, lesson) {
  const s = norm(sid); const ls = String(lesson || '');
  const works = (MEM.peer && MEM.peer.works) ? MEM.peer.works : {};
  const hasWork = Object.values(works).some((w) => w && norm(w.sid) === s && String(w.lesson || '') === ls);
  const rev = (MEM.peer && MEM.peer.revise) ? MEM.peer.revise[peerWorkId(s, ls)] : null;
  const hasRevise = !!(rev && (Number(rev.round) || 0) >= 1);
  const hasReview = Object.values((MEM.peer && MEM.peer.reviews) || {}).some((r) => r && norm(r.sid) === s && String(r.lesson || '') === ls);
  let hasCoach = false;
  Object.keys(MEM.coach_sessions || {}).forEach((k) => {
    if (hasCoach) return;
    const i = k.indexOf('|');
    if (i < 0) return;
    if (k.slice(0, i) === s && k.slice(i + 1) === ls) {
      const c = MEM.coach_sessions[k];
      if (c && Array.isArray(c.history) && c.history.length > 0) hasCoach = true;
    }
  });
  return { hasWork, hasRevise, hasReview, hasCoach };
}

/* 掌握度指数（0—100）：
   50 × 终考得分率（score / fullScore；fullScore 缺失自动查表，兜底 25）
   + max(0, 30 − 5 × 错题数)
   + 作品闭环：第三关已提交作品 +8；第四关互评 + 二次改稿都完成 +8；有苏格拉底探究记录 +4
   老记录若完全没有互评/探究闭环数据（三项皆无）且平台里也没有互评数据，则按前 80 分归一化到 100，不吃亏。 */
function calcMastery(entry, progressRow, peerInfo) {
  const e = entry || {}; const pr = progressRow || {};
  const full = Number(e.fullScore || pr.fullScore) > 0 ? Number(e.fullScore || pr.fullScore) : lessonExamFull(e.lesson);
  const sc = (e.score != null) ? Number(e.score) : (pr.score != null ? Number(pr.score) : 0);
  const scorePart = Math.max(0, Math.min(50, (Number(sc) || 0) / Math.max(1, full) * 50));
  const wrongs = Math.max(0, Number(pr.wrongs != null ? pr.wrongs : (e.wrongs || 0)) || 0);
  const precisionPart = Math.max(0, 30 - wrongs * 5);
  const pi = peerInfo || { hasWork: false, hasRevise: false, hasReview: false, hasCoach: false };
  const loopPart = (pi.hasWork ? 8 : 0) + ((pi.hasReview && pi.hasRevise) ? 8 : 0) + (pi.hasCoach ? 4 : 0);
  const raw = scorePart + precisionPart + loopPart;
  const noLoopData = !pi.hasWork && !pi.hasRevise && !pi.hasReview && !pi.hasCoach;
  const m = noLoopData ? (raw / 80) * 100 : raw;
  return Math.round(Math.max(0, Math.min(100, m)) * 10) / 10;
}

/* 掌握度榜
   rank     = 班内名次（沿用原语义：敏捷用时榜的名次，授章以它为准 → /api/award 不受影响）
   rankAll  = 当前排序（sortBy）下的全课时名次
   mastery / masteryRank / masteryTier / masteryTierName  ← 掌握度榜独立名次与「探索大师」徽章
   speedRank / speedTier / speedTierName                  ← 敏捷榜独立名次与「敏捷先锋」徽章
   sortBy 默认 'mastery'（掌握度优先）；'speed' 为用时优先 */
function boardList(lesson, cls, sortBy) {
  const mode = (sortBy === 'speed') ? 'speed' : 'mastery';
  let rows = Object.values(MEM.board)
    .filter((r) => !lesson || String(r.lesson || '') === String(lesson));
  if (cls) rows = rows.filter((r) => normCls(r.cls) === normCls(cls));
  /* 第一遍：补齐掌握度（不改动入参对象） */
  const enriched = rows.map((r) => {
    const pr = MEM.progress[pkey(r.sid, r.lesson)] || null;
    const pi = masteryPeerInfo(r.sid, r.lesson);
    const mastery = calcMastery(r, pr, pi);
    return Object.assign({}, r, { mastery: mastery, _pi: pi });
  });
  /* 两条轨道的独立排序 → 各自班内名次 */
  const bySpeed = enriched.slice().sort((a, b) => (a.sec - b.sec) || ((b.score || 0) - (a.score || 0)) || (a.ts - b.ts));
  const byMastery = enriched.slice().sort((a, b) =>
    (b.mastery - a.mastery) || ((b.score || 0) - (a.score || 0)) || (a.sec - b.sec) || (a.ts - b.ts));
  const speedPos = new Map(), masteryPos = new Map();
  const seenS = {}, seenM = {};
  bySpeed.forEach((r, i) => {
    const c = normCls(r.cls);
    seenS[c] = (seenS[c] || 0) + 1;
    speedPos.set(r, cls ? i + 1 : seenS[c]);
  });
  byMastery.forEach((r, i) => {
    const c = normCls(r.cls);
    seenM[c] = (seenM[c] || 0) + 1;
    masteryPos.set(r, cls ? i + 1 : seenM[c]);
  });
  const ordered = (mode === 'speed') ? bySpeed : byMastery;
  return ordered.map((r, i) => {
    const c = normCls(r.cls);
    const sRank = speedPos.get(r) || 1;
    const mRank = masteryPos.get(r) || 1;
    const sTier = tierOf(sRank), mTier = tierOf(mRank);
    const pi = r._pi; delete r._pi;
    return Object.assign({}, r, {
      cls: r.cls || c,
      rank: sRank, tier: sTier, tierName: SPEED_TIER_NAME[sTier],
      rankAll: i + 1,
      masteryRank: mRank, masteryTier: mTier, masteryTierName: MASTERY_TIER_NAME[mTier],
      speedRank: sRank, speedTier: sTier, speedTierName: SPEED_TIER_NAME[sTier],
      sortBy: mode, sortRank: i + 1,
      masteryDetail: {
        scoreFull: lessonExamFull(r.lesson),
        loop: { work: !!pi.hasWork, review: !!pi.hasReview, revise: !!pi.hasRevise, coach: !!pi.hasCoach },
      },
      clsTotal: cls ? ordered.length : (Object.values(MEM.board)
        .filter((x) => String(x.lesson || '') === String(r.lesson) && normCls(x.cls) === c).length),
    });
  });
}

/* 查某个学生在某课时的班内名次行 */
function boardRowOf(sid, lesson, cls) {
  const s = norm(sid);
  return boardList(lesson, cls).find((x) => x.sid === s) || null;
}

function recordClear(d) {
  const sid = norm(d.sid);
  const lesson = String(d.lesson || '');
  if (!sid || !lesson) return null;
  const bk = bkey(sid, lesson);
  const rec = {
    bk, sid, name: String(d.name || ''), cls: String(d.cls || ''),
    lesson, lessonTitle: String(d.lessonTitle || lesson),
    sec: Number(d.sec) || 0,
    score: d.score == null ? null : Number(d.score),
    work: String(d.work || ''),
    ts: Number(d.ts) || Date.now(),
    updatedAt: Date.now(),
  };
  const old = MEM.board[bk];
  const better = !old || rec.sec < old.sec || (rec.sec === old.sec && (rec.score || 0) > (old.score || 0));
  MEM.board[bk] = better ? rec : { ...old, name: rec.name, cls: rec.cls, updatedAt: Date.now() };
  saveStore('board', BOARD_FILE);
  return MEM.board[bk];
}

/* ═══════════════ 作品互评（真实作品 + 评分制） ═══════════════ */
/* 数据结构（data/peer.json）：
   works   { workId: { id, sid, name, cls, title, html, v1, lesson, ts, updatedAt, revised, revRound } }
   reviews { "reviewerSid::workId": { sid, name, targetId, targetName, score, good, bad, evidence, ts } }
   badges  { "lesson|sid": { sid, name, cls, lesson, rank, avg, count, ts } }  ← 作品特别徽章
   revise  { workId: { id, sid, name, cls, lesson, note, html, round, ts } }  ← 第四关二次修改稿
*/
/* 单份作品上限 · SIZE-LIMIT-2026
   原来 300KB 太小：学生用 AI 生成的作品常把配图 base64 内联在 HTML 里，
   一份轻松 1–5MB，于是「提交二次修改稿」永远失败（旧 readBody 更是把超过 1MB
   的请求直接 destroy，浏览器只看到连接被重置）。现在放到 5MB，并在超限时回
   一句人话，而不是把连接掐断。 */
const PEER_HTML_MAX = 5 * 1024 * 1024;
const PEER_TEXT_MAX = 500;          // 互评单项文字上限
const REVISE_NOTE_MIN = 15;         // 「本次修改要求」最少字数：低于此值视为没认真写
const REVISE_HTML_MAX = 5 * 1024 * 1024;
/* 请求体上限：按**字节**计。中文一个字 3 字节，JSON 还会再转义一点，
   所以要给 5MB 的作品留足余量（20MB），否则中文多的作品会被误判成「太大」。 */
const BODY_LIMIT_DEFAULT = 1 * 1024 * 1024;
const BODY_LIMIT_WORK = 20 * 1024 * 1024;
const htmlBytes = (s) => Buffer.byteLength(String(s || ''), 'utf8');

/* 启动时把老 peer.json 里内联的作品 HTML 拆到 data/works/（无损迁移，幂等）。
   放在 htmlBytes 等常量初始化之后调用，避免 const 暂时性死区（TDZ）。 */
migratePeerWorksToDisk();
const REVISE_MAX_ROUNDS = 3;        // 最多允许 3 轮「评价→修改」迭代

/* ═══════════════ 作品 HTML 与元数据物理分离 · WORK-BLOB-2026 ═══════════════
   5MB 的 HTML 全文不再塞进 peer.json，单独存 data/works/<课时>/<学号>_<kind>.html；
   MEM.peer.works / revise 只留轻量元数据 + 文件名索引（htmlFile / v1File / htmlSize / htmlHash）。
   读取统一走 readWorkHtml(rec[, 'v1'])：兼容老数据里内联的 html / v1 字段。 */
function safeSeg(s) {
  const t = String(s == null ? '' : s).replace(/[^\w\u4e00-\u9fa5.-]+/g, '_').replace(/^\.+/, '_').slice(0, 80);
  return t || '_';
}
function workKindFile(lesson, sid, kind) {
  return (safeSeg(lesson) + '/' + safeSeg(sid) + '_' + kind + '.html');
}
function worksAbs(rel) {
  if (!rel) return '';
  const base = path.resolve(WORKS_DIR);
  const abs = path.resolve(base, String(rel));
  if (abs === base || abs.indexOf(base + path.sep) !== 0) return '';
  return abs;
}
function htmlHash(html) {
  return crypto.createHash('sha256').update(String(html || ''), 'utf8').digest('hex').slice(0, 16);
}
function writeWorkFile(lesson, sid, kind, html) {
  if (isGuestSid(sid)) return ''; /* 在线体验访客的作品只留在内存，绝不写盘（调用方会自动降级为内联保存） */
  const rel = workKindFile(lesson, sid, kind);
  const abs = worksAbs(rel);
  if (!abs) return '';
  try {
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, String(html || ''), 'utf8');
    return rel;
  } catch (e) { console.warn('!! 作品落盘失败：' + e.message); return ''; }
}
function readWorkFile(rel) {
  const abs = worksAbs(rel);
  if (!abs) return '';
  try { return fs.readFileSync(abs, 'utf8'); } catch (e) { return ''; }
}
function delWorkFile(rel) { const abs = worksAbs(rel); if (abs) { try { fs.unlinkSync(abs); } catch (e) {} } }
/** 读取作品 / 修改稿的 HTML：优先内联字段（磁盘不可写时的兜底），其次按文件名索引读盘 */
function readWorkHtml(rec, field) {
  if (!rec) return '';
  const f = field || 'html';
  if (typeof rec[f] === 'string' && rec[f]) return rec[f];
  const rel = f === 'v1' ? rec.v1File : rec.htmlFile;
  return rel ? readWorkFile(rel) : '';
}
/** 把一份记录里的内联 html 字段迁到 data/works/ 并删掉内联串；返回是否发生改动 */
function splitInlineHtml(rec, lesson, sid, kind, field, fileKey) {
  if (!rec || typeof rec[field] !== 'string' || !rec[field]) return false;
  const rel = writeWorkFile(lesson, sid, kind, rec[field]);
  if (!rel) return false;           /* 写盘失败：保留内联串，不丢数据 */
  rec[fileKey] = rel;
  if (field === 'v1') rec.v1Size = htmlBytes(rec[field]);
  else { rec.htmlSize = htmlBytes(rec[field]); rec.htmlHash = htmlHash(rec[field]); }
  delete rec[field];
  return true;
}
function migratePeerWorksToDisk() {
  let changed = false;
  const works = (MEM.peer && MEM.peer.works) || {};
  Object.values(works).forEach((w) => {
    if (!w || typeof w !== 'object') return;
    const lesson = w.lesson || '';
    const sid = w.sid || String(w.id || '').split('|')[0];
    if (typeof w.html === 'string' && w.html) { if (splitInlineHtml(w, lesson, sid, 'cur', 'html', 'htmlFile')) changed = true; }
    else if (w.htmlFile && (w.htmlSize == null || !w.htmlHash)) {
      const h = readWorkFile(w.htmlFile);
      w.htmlSize = htmlBytes(h); w.htmlHash = htmlHash(h); changed = true;
    }
    if (typeof w.v1 === 'string' && w.v1) { if (splitInlineHtml(w, lesson, sid, 'v1', 'v1', 'v1File')) changed = true; }
  });
  const revs = (MEM.peer && MEM.peer.revise) || {};
  Object.values(revs).forEach((r) => {
    if (!r || typeof r !== 'object') return;
    if (typeof r.html === 'string' && r.html) {
      if (splitInlineHtml(r, r.lesson || '', r.sid || '', 'rev', 'html', 'htmlFile')) changed = true;
    }
  });
  if (changed) { try { peerSave(); } catch (e) {} }
  return changed;
}
/** 恢复备份：把 bundle.peer 里的内联 HTML 重新拆到 data/works/（先清空旧作品目录） */
function adoptPeerBundle(peerRaw) {
  const src = (peerRaw && typeof peerRaw === 'object') ? peerRaw : {};
  const out = { works: {}, reviews: src.reviews || {}, badges: src.badges || {}, revise: {}, ai: {} };
  try { fs.rmSync(WORKS_DIR, { recursive: true, force: true }); } catch (e) {}
  Object.keys(src.works || {}).forEach((k) => {
    const w = Object.assign({}, src.works[k] || {});
    const lesson = w.lesson || '';
    const sid = w.sid || String(k).split('|')[0];
    splitInlineHtml(w, lesson, sid, 'cur', 'html', 'htmlFile');
    splitInlineHtml(w, lesson, sid, 'v1', 'v1', 'v1File');
    if (w.htmlFile && w.htmlSize == null) { const h = readWorkFile(w.htmlFile); w.htmlSize = htmlBytes(h); w.htmlHash = htmlHash(h); }
    out.works[k] = w;
  });
  Object.keys(src.revise || {}).forEach((k) => {
    const r = Object.assign({}, src.revise[k] || {});
    splitInlineHtml(r, r.lesson || '', r.sid || '', 'rev', 'html', 'htmlFile');
    out.revise[k] = r;
  });
  return out;
}
/* ═══ 示范作品已下线 · REAL-WORKS-ONLY-2026 ═══
   以前全班第一个提交的人打开第四关时没有同学作品可评，服务端会塞一份「教师示范作品」
   兜底放行。学生看到的是老师造的样本，不是同学的真实作品，与「互评同学作品」的教学
   目标不符（用户明确要求只显示学生真实上传的作品）→ 已整体删除。
   现在作品池为空时，前端如实告知「班内还没有其他同学作品」，并提供自动刷新；
   实在没有可评对象时允许先进入第五关，作品到齐后欢迎回来补评。 */

function peerWorkId(sid, lesson) { return norm(sid) + '|' + String(lesson || ''); }
function peerReviewsOf(workId) {
  return Object.values(MEM.peer.reviews || {}).filter((r) => r.targetId === workId);
}
function peerAvg(list) {
  if (!list.length) return null;
  return Math.round(list.reduce((a, r) => a + (Number(r.score) || 0), 0) / list.length * 10) / 10;
}
/* 作品特别徽章榜：同一课时 + 同一班级内排名（cls 为空则给全年级参考榜） */
function peerTopList(lesson, limit, cls) {
  const byStudent = {};
  Object.values(MEM.peer.works || {})
    .filter((w) => !lesson || String(w.lesson || '') === String(lesson || ''))
    .forEach((w) => {
      const rs = peerReviewsOf(w.id);
      if (!rs.length) return;
      const key = norm(w.sid);
      if (!byStudent[key]) byStudent[key] = { sid: w.sid, name: w.name, cls: w.cls || '', reviews: rs.length, avg: peerAvg(rs), work: w.title };
    });
  let all = Object.values(byStudent)
    .sort((a, b) => (b.avg - a.avg) || (b.reviews - a.reviews) || (a.name < b.name ? -1 : 1));
  /* 班内排名：先按班分组，班内从第 1 名开始 */
  const seen = {};
  all = all.map((r) => {
    const c = normCls(r.cls);
    seen[c] = (seen[c] || 0) + 1;
    return { ...r, clsRank: seen[c], clsKey: c };
  });
  if (cls) all = all.filter((r) => normCls(r.cls) === normCls(cls));
  const out = all.slice(0, limit || 10);
  /* 班级内总人数（用于「班内前 10 名」的展示） */
  const totals = {};
  out.forEach((r) => { totals[r.clsKey] = Math.max(totals[r.clsKey] || 0, r.clsRank); });
  return out.map((r, i) => ({
    ...r,
    rank: r.clsRank,           /* 班内名次（学生看到的就是这个） */
    rankAll: i + 1,            /* 全年级参考名次 */
    clsTotal: totals[r.clsKey] || r.clsRank,
  }));
}
function peerSave() { saveStore('peer', PEER_FILE); }

/* ═══════════════ AI 点评引擎（第四关：评价 → 修改要求的依据） ═══════════════
   输入 = 同学对这份作品写下的真实评价（good / bad / evidence + 星级）
   输出 = 结构化「AI 点评」：评分诊断 + 问题归类 + 必改清单（供学生写修改要求时逐条对照）
   规则驱动、纯本地计算：不依赖任何外部接口，离线也能用，结论完全可追溯到同学的原话。 */

/* 问题归类词典：命中关键词 → 归为一类问题，并给出该类问题的修改方向 */
const AI_TOPIC_RULES = [
  { key: 'data', label: '数据与数值', re: /(数值|数据|高度|米|km|千米|12|50|比例|78%|21%|温度|气压|数值错|写错|不准确|不精确)/g,
    fix: '把涉及的每个数值都回课本 P 码核对一遍，标出数据来源页码' },
  { key: 'concept', label: '概念表述', re: /(概念|说法|表述|原理|原因|机制|解释|理解|含义|定义|搞错|混淆|不准确|写错)/g,
    fix: '把结论性句子改成「因为…所以…」的因果句，避免只写结论不讲道理' },
  { key: 'layer', label: '层次结构', re: /(分层|层次|结构|顺序|层级|自下而上|排列)/g,
    fix: '在作品里加一条清晰的层次结构图或编号列表，让人一眼看出层级关系' },
  { key: 'label', label: '标注与图例', re: /(标注|标签|图例|坐标|单位|名称|看不出|没写|缺少|遗漏|没有标)/g,
    fix: '给每一处曲线/色块/节点补上文字标注与单位，缺图例就加图例' },
  { key: 'evidence', label: '课本依据', re: /(课本|教材|依据|出处|来源|页|P\d|引用)/g,
    fix: '关键结论后面加「（课本 P__）」，让每个说法都能回教材核对' },
  { key: 'interact', label: '交互与观感', re: /(交互|动画|点击|悬停|颜色|配色|字号|字体|太小|美观|排版|动态|不动|静态)/g,
    fix: '给关键图层加一个可点击/悬停的交互，并把正文字号调到手机上也看得清' },
  { key: 'example', label: '实例与应用', re: /(实例|例子|生活|实际|应用|现象|联系|关联|迁移)/g,
    fix: '补一个课本或生活中的真实例子，把知识和生活挂上钩' },
  { key: 'summary', label: '总结与线索', re: /(总结|小结|结论|开头|引导|线索|结构不清|看不懂|混乱)/g,
    fix: '在开头加一句「本作品讲清了三件事…」，结尾加三条小结' },
];

/* 把一条自由文本的评价归类到问题类型 */
function aiTopicsOf(text) {
  const s = String(text || '');
  if (!s) return [];
  const hit = [];
  AI_TOPIC_RULES.forEach((r) => {
    const m = s.match(r.re);
    if (m && m.length) hit.push({ key: r.key, label: r.label, fix: r.fix, hit: m.length, sample: s.slice(0, 60) });
  });
  return hit;
}

/* ═══════════ 大模型点评 · LLM-COACH-2026 ═══════════
   规则引擎（aiReviewWork）只能按关键词统计，判断不了「这段话说得对不对」。
   真正的学科点评必须交给大模型：把学生作品正文 + 同学互评一起送进去，
   让模型给出 1—5 的评分与「必改清单」。
   配置优先级：环境变量 AI_KEY / AI_BASE / AI_MODEL  >  data/llm.json
   未配置 key 时自动退回规则引擎，界面上会标明「规则引擎」，不会假装是大模型。 */
const LLM_FILE = path.join(PRIVATE_DIR, 'llm.json');
const LEGACY_LLM_FILE = path.join(DATA_DIR, 'llm.json');
function llmCfg() {
  let f = {};
  try { f = JSON.parse(fs.readFileSync(LLM_FILE, 'utf8')) || {}; }
  catch (e) { try { f = JSON.parse(fs.readFileSync(LEGACY_LLM_FILE, 'utf8')) || {}; } catch (e2) {} }
  const key = String(process.env.AI_KEY || process.env.LLM_API_KEY || f.key || '').trim();
  const base = String(process.env.AI_BASE || process.env.LLM_BASE_URL || f.base || 'https://api.deepseek.com').trim().replace(/\/$/, '');
  const model = String(process.env.AI_MODEL || process.env.LLM_MODEL || f.model || 'deepseek-chat').trim();
  return { key, base, model };
}
function llmReady() { return !!llmCfg().key; }

/* 极简 HTTPS JSON POST（零依赖，避免为了一个点评引入 node-fetch） */
function httpJsonPost(urlStr, payload, headers, timeoutMs) {
  return new Promise((resolve) => {
    let u = null;
    try { u = new URL(urlStr); } catch (e) { return resolve({ ok: false, err: '模型地址不合法' }); }
    const lib = u.protocol === 'http:' ? require('node:http') : require('node:https');
    const body = Buffer.from(JSON.stringify(payload));
    let done = false;
    const finish = (v) => { if (!done) { done = true; resolve(v); } };
    const req = lib.request({
      hostname: u.hostname, port: u.port || (u.protocol === 'http:' ? 80 : 443),
      path: u.pathname + (u.search || ''), method: 'POST',
      headers: Object.assign({ 'Content-Type': 'application/json', 'Content-Length': body.length }, headers || {}),
    }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => {
        const txt = Buffer.concat(chunks).toString('utf8');
        if (res.statusCode < 200 || res.statusCode >= 300) {
          return finish({ ok: false, err: '模型接口返回 ' + res.statusCode + '：' + txt.slice(0, 180) });
        }
        try { finish({ ok: true, data: JSON.parse(txt) }); }
        catch (e) { finish({ ok: false, err: '模型返回不是 JSON' }); }
      });
    });
    req.on('error', (e) => finish({ ok: false, err: '连不上模型服务：' + e.message }));
    req.setTimeout(timeoutMs || 30000, () => { try { req.destroy(); } catch (e) {} finish({ ok: false, err: '模型调用超时' }); });
    req.write(body);
    req.end();
  });
}

/* 作品 HTML → 纯文本（喂给模型前必须去掉标签与脚本，控制长度） */
function workPlainText(html, max) {
  const raw = String(html || '');
  const body = raw
    .replace(/<script[\s\S]*?<\/script>/gi, ' ')
    .replace(/<style[\s\S]*?<\/style>/gi, ' ')
    .replace(/<svg[\s\S]*?<\/svg>/gi, ' [图] ')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&nbsp;/g, ' ').replace(/&lt;/g, '<').replace(/&gt;/g, '>')
    .replace(/&amp;/g, '&').replace(/\s+/g, ' ')
    .trim();
  const lim = max || 2600;
  return body.length > lim ? body.slice(0, lim) + '……（后文从略）' : body;
}

/* ═══════════ 大模型 JSON 容错解析 · LLM-JSON-2026 ═══════════
   兼容豆包 / DeepSeek 等带深度思考的模型：
   · 剥离 <think>…</think> 推理段（未闭合的也整段截掉）
   · 剥离 ```json … ``` 代码围栏
   · 容忍尾部多余逗号与偶发半截 JSON（尽力补齐未闭合的括号）
   解析失败只记脱敏短日志并返回 { ok:false }，由调用方平滑降级到规则引擎。 */
function parseLlmJson(raw) {
  let s = String(raw == null ? '' : raw);
  s = s.replace(/<think(?:ing)?\b[^>]*>[\s\S]*?<\/think(?:ing)?>/gi, ' ');
  if (/<think(?:ing)?\b[^>]*>/i.test(s)) s = s.replace(/<think(?:ing)?\b[^>]*>[\s\S]*$/i, ' ');
  s = s.replace(/```(?:json|JSON|javascript|js)?[ \t]*/g, ' ').replace(/```/g, ' ');
  const clean = (t) => t.replace(/,\s*([}\]])/g, '$1');
  const tryParse = (t) => { try { return JSON.parse(t); } catch (e) { return undefined; } };
  let v = tryParse(s.trim());
  if (v !== undefined) return { ok: true, data: v };
  const starts = [];
  const a1 = s.indexOf('{'), a2 = s.indexOf('[');
  if (a1 >= 0) starts.push([a1, '}']);
  if (a2 >= 0) starts.push([a2, ']']);
  starts.sort((a, b) => a[0] - b[0]);
  for (const st of starts) {
    const a = st[0], closeCh = st[1];
    const b = s.lastIndexOf(closeCh);
    if (b > a) {
      v = tryParse(clean(s.slice(a, b + 1)));
      if (v !== undefined) return { ok: true, data: v };
    }
    const fixed = repairTruncatedJson(s.slice(a));
    if (fixed) {
      v = tryParse(clean(fixed));
      if (v !== undefined) return { ok: true, data: v };
    }
  }
  const brief = s.replace(/\s+/g, ' ').trim();
  console.warn('[llm-json] 解析失败（脱敏）：' + (brief ? brief.slice(0, 32) + '…' : '（空响应）'));
  return { ok: false, err: '模型返回的 JSON 无法解析' };
}
/* 半截 JSON 修复：截到最后一段完整 token，再补齐未闭合的括号 */
function repairTruncatedJson(t) {
  if (!t || (t[0] !== '{' && t[0] !== '[')) return '';
  const s = t.replace(/[\s,]+$/, '');
  let inStr = false, esc = false, lastGood = 0;
  for (let i = 0; i < s.length; i++) {
    const ch = s[i];
    if (inStr) {
      if (esc) esc = false;
      else if (ch === '\\') esc = true;
      else if (ch === '"') { inStr = false; lastGood = i + 1; }
      continue;
    }
    if (ch === '"') { inStr = true; continue; }
    if (/[0-9a-zA-Z\u4e00-\u9fff]/.test(ch)) lastGood = i + 1;
  }
  let cut = s.slice(0, lastGood).replace(/[\s,]+$/, '');
  /* 悬挂的 key: 或 key: [ 之类不完整结构 → 退回到上一个完整值 */
  for (let k = 0; k < 3; k++) {
    if (/[,{]\s*"[^"]*"\s*:\s*$/.test(cut)) cut = cut.replace(/[,{]\s*"[^"]*"\s*:\s*$/, '');
    else if (/[:,]\s*$/.test(cut)) cut = cut.replace(/[:,]\s*$/, '');
    else break;
  }
  if (!cut || (cut[0] !== '{' && cut[0] !== '[')) return '';
  const st = []; let s2 = false, e2 = false, bad = false;
  for (let i = 0; i < cut.length; i++) {
    const ch = cut[i];
    if (s2) { if (e2) e2 = false; else if (ch === '\\') e2 = true; else if (ch === '"') s2 = false; continue; }
    if (ch === '"') s2 = true;
    else if (ch === '{') st.push('}');
    else if (ch === '[') st.push(']');
    else if (ch === '}' || ch === ']') { if (st.pop() !== ch) { bad = true; break; } }
  }
  if (bad) return '';
  let out = cut;
  if (s2) out += '"';
  while (st.length) out += st.pop();
  return out;
}

/* ═══════════ 零依赖本地课标 RAG 引擎 · GEO-RAG-2026 ═══════════
   统一从 lessons/<目录>/content/*.json 读取【湘教版】课标知识库：
   edition / no / title / curriculum / objectives / kp[{k,t,book,d,pit}] / inquiry
   支持 "3.2"、"u32"、"3.2 大气受热过程"、"R3"、"rev3"、"t61" 等任意写法。 */
const DEFAULT_EDITION = '湘教版高中地理必修第一册';
let KB_INDEX = null;
function kbIndex() {
  if (KB_INDEX) return KB_INDEX;
  const idx = new Map();
  const add = (k, kb) => {
    if (k == null) return;
    const kk = String(k).trim().toLowerCase();
    if (kk && !idx.has(kk)) idx.set(kk, kb);
  };
  let dirs = [];
  try { dirs = fs.readdirSync(LESSON_DIR); } catch (e) { dirs = []; }
  for (const dir of dirs) {
    const cd = path.join(LESSON_DIR, dir, 'content');
    let files = [];
    try { files = fs.readdirSync(cd).filter((f) => /\.json$/i.test(f) && !ADMIN_MAIN_SKIP.has(f)); } catch (e) { continue; }
    files.sort((a, b) => { try { return fs.statSync(path.join(cd, b)).size - fs.statSync(path.join(cd, a)).size; } catch (e) { return 0; } });
    let j = null, mainFile = '';
    for (const f of files) {
      try {
        const t = JSON.parse(fs.readFileSync(path.join(cd, f), 'utf8'));
        if (t && Array.isArray(t.kp) && t.kp.length) { j = t; mainFile = f; break; }
      } catch (e) { /* 跳过坏文件 */ }
    }
    if (!j) continue;
    const meta = j.meta || {};
    const dirNo = (dir.match(/^(\d+\.\d+|R\d+)/) || [])[1] || '';
    const kp = j.kp.map((x) => ({
      k: String(x.k || ''), t: String(x.t || ''), book: String(x.book || ''),
      d: String(x.d || ''), pit: String(x.pit || ''),
      ...(x.fig ? { fig: x.fig } : {}), ...(x.figCap ? { figCap: x.figCap } : {}),
    }));
    const kb = {
      edition: String(meta.book || '').trim() || DEFAULT_EDITION,
      no: String(meta.no != null && meta.no !== '' ? meta.no : dirNo).trim() || dirNo || dir,
      title: String(meta.title || dir).trim(),
      unitId: String(meta.unitId || mainFile.replace(/\.json$/i, '')).trim(),
      curriculum: String(meta.curriculum || '').trim(),
      objectives: Array.isArray(meta.objectives) ? meta.objectives.map(String) : [],
      kp,
      inquiry: j.inquiry || null,
      dir, mainFile,
      forbiddenTerms: (j.inquiry && j.inquiry.coach && Array.isArray(j.inquiry.coach.forbiddenTerms))
        ? j.inquiry.coach.forbiddenTerms.map(String).filter(Boolean) : [],
    };
    add(dir, kb);
    const dm = dir.match(/^(\d+\.\d+|R\d+)\s*(.*)$/);
    if (dm) { add(dm[1], kb); if (dm[2]) add(dm[2], kb); }
    if (meta.no != null) add(meta.no, kb);
    add(meta.unitId, kb); add(meta.title, kb); add(meta.name, kb); add(meta.book, kb);
    add(kb.no, kb); add(kb.unitId, kb); add(kb.title, kb);
    add(mainFile.replace(/\.json$/i, ''), kb);
  }
  KB_INDEX = idx;
  return idx;
}
function loadLessonKnowledge(lessonOrUid) {
  const raw = String(lessonOrUid == null ? '' : lessonOrUid).trim();
  if (!raw) return null;
  const idx = kbIndex();
  const low = (x) => String(x || '').trim().toLowerCase();
  const tries = [raw, low(raw)];
  try { const nl = normLesson(raw); if (nl) { tries.push(nl, low(nl)); } } catch (e) {}
  for (const t of tries) { const hit = idx.get(t) || idx.get(low(t)); if (hit) return hit; }
  /* 前缀模糊匹配（如 "3.2 大气" / "大气受热"） */
  const q = low(raw);
  if (q.length >= 2) {
    for (const kv of idx) {
      const k = kv[0];
      if (k.length >= 2 && (k.startsWith(q) || q.startsWith(k))) return kv[1];
    }
  }
  return null;
}
/* ── 语义检索（零依赖 TF-IDF · 字符二元组 + 同义扩展） ──────────
   比原 bigram 计数多了全局 IDF 权重与余弦归一，减少「高频通用词」抢占排序。
   教科书页码仍只来自 kp.book，不生成不存在的页码。 */
const SYNONYMS = {
  暖: '升温', 热: '升温', 冷: '降温', 高: '上升', 低: '下降', 多: '增加', 少: '减少',
  雨: '降水', 云: '水汽', 风: '大气运动', 海: '海洋', 洋: '海洋', 河: '河流', 土: '土壤',
};
let SEM_MODEL = null;
function semModel() {
  if (SEM_MODEL) return SEM_MODEL;
  const docs = [];
  kbIndex().forEach((kb) => (kb.kp || []).forEach((kp) => {
    docs.push({ k: kp.k, no: kb.no, text: String(kp.t + kp.d + (kp.pit || '') + (kp.book || '')) });
  }));
  const df = new Map();
  docs.forEach((d) => {
    const g = new Set();
    const s = d.text.replace(/[\s　]+/g, '');
    for (let i = 0; i < s.length - 1; i++) g.add(s.slice(i, i + 2));
    d.grams = g;
    g.forEach((x) => df.set(x, (df.get(x) || 0) + 1));
  });
  SEM_MODEL = { docs, df, N: docs.length || 1 };
  return SEM_MODEL;
}
function semScores(query) {
  const m = semModel();
  let q = String(query || '').replace(/[\s　]+/g, '');
  Object.keys(SYNONYMS).forEach((k) => { if (q.indexOf(k) >= 0) q += SYNONYMS[k]; });
  const qg = new Set();
  for (let i = 0; i < q.length - 1; i++) qg.add(q.slice(i, i + 2));
  if (!qg.size) return new Map();
  const qw = new Map();
  qg.forEach((g) => {
    const idf = Math.log(1 + (m.N - (m.df.get(g) || 0) + 0.5) / ((m.df.get(g) || 0) + 0.5));
    qw.set(g, idf);
  });
  const norm = Math.sqrt(Array.from(qw.values()).reduce((s, v) => s + v * v, 0)) || 1;
  const out = new Map();
  m.docs.forEach((d) => {
    let dot = 0, dn = 0;
    qw.forEach((w, g) => {
      if (!d.grams.has(g)) return;
      const idf = Math.log(1 + (m.N - (m.df.get(g) || 0) + 0.5) / ((m.df.get(g) || 0) + 0.5));
      dot += w * idf; dn += idf * idf;
    });
    const score = dn ? dot / (norm * Math.sqrt(dn)) : 0;
    out.set(d.k, Math.max(out.get(d.k) || 0, score));
  });
  return out;
}

/* 提示词版本管理：版本化的系统提示词片段 + 回归用例集 */
const PROMPT_REGISTRY = (() => {
  try { return JSON.parse(fs.readFileSync(path.join(ROOT, 'content', 'prompt_registry.json'), 'utf8')); }
  catch (e) { return { active: 'v1', versions: {}, regression: [] }; }
})();
function promptVersion() {
  const v = PROMPT_REGISTRY.active || 'v1';
  return PROMPT_REGISTRY.versions[v] || { id: v, suffix: '' };
}

/* 三段式 RAG 注入文本：课标要求 → 核心知识点（含教材页码）→ 高频迷思与易错陷阱（pit），控制在 ~1200 字 */
function buildRagPromptBlock(kb, budget, query) {
  if (!kb) return '';
  const lim = budget || 1200;
  const kps = kb.kp || [];
  /* P1-4 RAG：按学生本轮发言做关键词检索，把最相关的知识点排到预算前面 */
  const order = kps.map((x, i) => ({ x, i, score: 0 }));
  const q = String(query || '').replace(/[\s　]+/g, '');
  if (q.length >= 2) {
    const grams = [];
    for (let i = 0; i < q.length - 1; i++) grams.push(q.slice(i, i + 2));
    const sem = semScores(query);
    order.forEach((o) => {
      const hay = String(o.x.t + o.x.d + (o.x.pit || '')).replace(/[\s　]+/g, '');
      let s = 0;
      for (const g of grams) if (hay.indexOf(g) >= 0) s++;
      /* 0.35 字面命中 + 0.65 语义相似度（TF-IDF 余弦） */
      o.score = s * 0.35 + (sem.get(String(o.x.k)) || 0) * 100 * 0.65;
    });
    order.sort((a, b) => (b.score - a.score) || (a.i - b.i));
  }
  /* 一、课标要求（含版本与课时） */
  const L1 = ['【课标知识库】教材版本：' + kb.edition + '｜课时：' + [kb.no, kb.title].filter(Boolean).join(' '), '一、课标要求'];
  if (kb.curriculum) L1.push('课标要求：' + kb.curriculum);
  if (kb.objectives && kb.objectives.length) {
    let obj = kb.objectives.map((x, i) => (i + 1) + '.' + x).join(' ');
    if (obj.length > 150) obj = obj.slice(0, 148) + '…';
    L1.push('学习目标：' + obj);
  }
  let s1 = L1.join('\n');
  if (s1.length > 320) s1 = s1.slice(0, 319) + '…';
  /* 三、高频迷思与易错陷阱（pit）：先预留预算，保证这一段一定进 prompt */
  const pitLines = [];
  kps.forEach((x, i) => {
    if (!x.pit) return;
    const p = x.pit.replace(/\*\*/g, '').replace(/\s+/g, ' ');
    pitLines.push((i + 1) + ') ' + (p.length > 46 ? p.slice(0, 46) + '…' : p));
  });
  const pitHead = '三、高频迷思与易错陷阱（pit）';
  let pitTxt = pitHead;
  const pitCap = Math.min(430, Math.floor(lim * 0.4));
  for (const line of pitLines) {
    if (pitTxt.length + line.length + 1 > pitCap) break;
    pitTxt += '\n' + line;
  }
  if (pitTxt === pitHead) pitTxt += '\n（请对照教材本节正文与示意图中的易错点）';
  /* 二、核心知识点（含教材页码）：用剩余预算 */
  const sec2Head = '二、核心知识点（含教材页码）';
  const kpBudget = Math.max(160, lim - s1.length - pitTxt.length - sec2Head.length - 4);
  let kpTxt = sec2Head;
  let shown = 0;
  for (let j = 0; j < order.length; j++) {
    const x = order[j].x;
    const i = order[j].i;
    const d = x.d.length > 40 ? x.d.slice(0, 40) + '…' : x.d;
    let line = (i + 1) + ') [' + x.k + '] ' + x.t + (x.book ? '（' + x.book + '）' : '');
    if (d) line += '：' + d;
    if (kpTxt.length + line.length + 1 > kpBudget) break;
    kpTxt += '\n' + line; shown++;
  }
  if (shown < kps.length) kpTxt += '\n…（其余知识点与页码见教材本节）';
  let out = s1 + '\n' + kpTxt + '\n' + pitTxt;
  if (out.length > lim) out = out.slice(0, lim - 1) + '…';
  return out;
}
/* 读「课标知识库」以外的东西一律不算数；给防泄题护栏用：从 kp 结论句里抽敏感片段 */
function extractForbiddenTerms(kb) {
  const out = [];
  if (!kb) return out;
  (kb.forbiddenTerms || []).forEach((t) => out.push(String(t)));
  (kb.kp || []).forEach((x) => {
    String(x.d || '').split(/[。；;\n]/).forEach((sent) => {
      const s = sent.replace(/\*\*/g, '').trim();
      if (s.length >= 14 && s.length <= 42 && /(是|指|叫|称为|属于|主要|直接热源|核心|关键)/.test(s)) out.push(s);
    });
  });
  return Array.from(new Set(out)).filter((s) => s.length >= 8).slice(0, 12);
}

/* ═══════════ HTML 地理作品结构化解析 · WORK-PROFILE-2026 ═══════════
   替代粗暴的「SVG→[图]、删 script」：把学生作品拆成
   title/headings/plainText/svg(标注文字)/interactions/coverage/qualityFlags 结构化画像，
   让规则引擎与 LLM 都能真正「看见」示意图标注与交互控件。 */
function decodeEnt(s) {
  return String(s || '').replace(/&nbsp;/g, ' ').replace(/&lt;/g, '<').replace(/&gt;/g, '>')
    .replace(/&amp;/g, '&').replace(/&quot;/g, '"').replace(/&#39;/g, "'")
    .replace(/&#(\d+);/g, (m, n) => String.fromCharCode(Number(n)));
}
function stripHtml(s) { return decodeEnt(String(s || '').replace(/<[^>]+>/g, ' ')).replace(/\s+/g, ' ').trim(); }

const KP_BIGRAM_STOP = new Set(['作用', '影响', '特征', '形成', '过程', '规律', '主要', '基本', '类型', '分布', '变化', '关系', '原因', '特点', '意义', '以及', '及其', '地理', '自然', '环境', '产生', '导致', '进行', '具有', '可以', '通过', '方式', '方向', '程度', '条件', '时间', '空间', '位置', '结构', '系统', '运动', '物质', '能量', '地区', '区域', '之间', '一种', '三种', '一个', '两个', '下列', '以上', '以下', '下降', '上升', '增加', '减少', '减弱', '增强', '及其', '包括', '其他', '其他']);
function kpKeyTerms(kp) {
  const t = String((kp && kp.t) || '');
  const strong = new Set(), weak = new Set();
  t.split(/[：:，,、；;。.·\-—\s（）()「」“”"\/＋+→⇒&]+/).filter((p) => p.length >= 2).forEach((p) => {
    if (p.length <= 8) strong.add(p);
    for (let i = 0; i + 4 <= p.length; i++) strong.add(p.slice(i, i + 4));
    for (let i = 0; i + 2 <= p.length; i++) {
      const g = p.slice(i, i + 2);
      if (!KP_BIGRAM_STOP.has(g)) weak.add(g);
    }
  });
  return { strong: Array.from(strong), weak: Array.from(weak) };
}
function analyzeWorkHtml(html, kb) {
  const raw = String(html || '');
  const title = stripHtml((raw.match(/<title[^>]*>([\s\S]*?)<\/title>/i) || [0, ''])[1]).slice(0, 80);
  const headings = [];
  const hre = /<h([1-3])\b[^>]*>([\s\S]*?)<\/h\1>/gi;
  let hm;
  while ((hm = hre.exec(raw)) && headings.length < 12) {
    const t = stripHtml(hm[2]).slice(0, 60);
    if (t) headings.push(t);
  }
  /* SVG / Canvas */
  const svgBlocks = raw.match(/<svg\b[\s\S]*?<\/svg>/gi) || [];
  const svgCount = svgBlocks.length;
  const shapes = (raw.match(/<(?:path|circle|ellipse|rect|line|polygon|polyline)\b/gi) || []).length;
  const hasCanvas = /<canvas\b/i.test(raw);
  const labelSet = new Set(); const labels = [];
  svgBlocks.forEach((blk) => {
    const re = /<(?:text|tspan|title)\b[^>]*>([\s\S]*?)<\/(?:text|tspan|title)>/gi;
    let m;
    while ((m = re.exec(blk)) && labels.length < 60) {
      const t = stripHtml(m[1]).replace(/\s+/g, ' ').slice(0, 40);
      if (t && !labelSet.has(t)) { labelSet.add(t); labels.push(t); }
    }
  });
  /* 正文 */
  const noScript = raw.replace(/<script[\s\S]*?<\/script>/gi, ' ').replace(/<style[\s\S]*?<\/style>/gi, ' ').replace(/<svg[\s\S]*?<\/svg>/gi, ' ');
  const plainFull = stripHtml(noScript);
  const plainText = plainFull.length > 1500 ? plainFull.slice(0, 1500) + '…' : plainFull;
  /* 交互控件 */
  const ranges = [];
  const ire = /<input\b[^>]*>/gi; let im;
  while ((im = ire.exec(raw)) && ranges.length < 20) {
    const tag = im[0];
    if (!/type\s*=\s*["']?range/i.test(tag)) continue;
    const mn = (tag.match(/\bmin\s*=\s*["']?(-?[\d.]+)/i) || [])[1] || '';
    const mx = (tag.match(/\bmax\s*=\s*["']?(-?[\d.]+)/i) || [])[1] || '';
    const hint = stripHtml(raw.slice(Math.max(0, im.index - 140), im.index)).slice(-24);
    ranges.push({ min: mn, max: mx, hint });
  }
  const selects = (raw.match(/<select\b/gi) || []).length;
  const buttons = [];
  const bre = /<button\b[^>]*>([\s\S]*?)<\/button>/gi; let bm;
  while ((bm = bre.exec(raw)) && buttons.length < 10) {
    const t = stripHtml(bm[1]).slice(0, 30);
    if (t) buttons.push(t);
  }
  const rangeTagCount = (raw.match(/<input\b[^>]*type\s*=\s*["']?range/gi) || []).length;
  const otherInputs = Math.max(0, (raw.match(/<input\b/gi) || []).length - rangeTagCount);
  const scripts = raw.match(/<script\b[\s\S]*?<\/script>/gi) || [];
  const scriptTxt = scripts.join('\n');
  const events = {
    addEventListener: /addEventListener\s*\(/.test(scriptTxt),
    onclick: /\bonclick\s*=/.test(raw),
    oninput: /\boninput\s*=/.test(raw) || /addEventListener\s*\(\s*['"]input['"]/.test(scriptTxt),
    raf: /requestAnimationFrame\s*\(/.test(scriptTxt),
    interval: /setInterval\s*\(/.test(scriptTxt),
  };
  const hasControls = ranges.length > 0 || selects > 0 || buttons.length > 0 || otherInputs > 0;
  const hasEvents = events.addEventListener || events.onclick || events.oninput || events.raf || events.interval;
  let interactivityLevel = 'static';
  if (hasControls && hasEvents) interactivityLevel = 'interactive';
  else if (hasControls || hasEvents) interactivityLevel = 'basic';
  /* 知识点覆盖：把标题+小标题+正文+SVG 标注文字与 kb.kp 的核心词组比对 */
  const corpus = (title + ' ' + headings.join(' ') + ' ' + plainFull + ' ' + labels.join(' ')).toLowerCase();
  const hitKps = [], missingKps = [];
  ((kb && kb.kp) || []).forEach((kp) => {
    const terms = kpKeyTerms(kp);
    let hit = false;
    for (const kw of terms.strong) { if (kw.length >= 2 && corpus.indexOf(kw.toLowerCase()) >= 0) { hit = true; break; } }
    if (!hit) {
      let w = 0;
      for (const kw of terms.weak) { if (corpus.indexOf(kw) >= 0) { w++; if (w >= 2) { hit = true; break; } } }
    }
    if (hit) hitKps.push({ k: kp.k, t: kp.t, book: kp.book });
    else missingKps.push({ k: kp.k, t: kp.t, book: kp.book });
  });
  const qualityFlags = [];
  if (plainFull.length < 60 && !svgCount && !hasCanvas) qualityFlags.push('empty_shell');
  if (!svgCount && !hasCanvas) qualityFlags.push('no_diagram');
  if (svgCount > 0 && labels.length === 0) qualityFlags.push('svg_unlabeled');
  if (interactivityLevel === 'static') qualityFlags.push('static_only');
  return {
    title, headings, plainText, chars: plainFull.length, htmlBytes: htmlBytes(raw),
    svg: { count: svgCount, shapes: shapes, hasCanvas: hasCanvas, labels: labels },
    interactions: { ranges: ranges, selects: selects, buttons: buttons, inputs: otherInputs, events: events },
    interactivityLevel: interactivityLevel,
    hitKps: hitKps, missingKps: missingKps, qualityFlags: qualityFlags,
    kbEdition: kb ? kb.edition : '',
  };
}
/* 作品结构化画像 → 给大模型看的紧凑文本 */
function workProfileText(p) {
  if (!p) return '';
  const L = [];
  L.push('【作品结构化画像（服务端解析）】');
  L.push('标题：' + (p.title || '（无）'));
  if (p.headings.length) L.push('小标题：' + p.headings.join(' / '));
  L.push('正文净字数：' + p.chars + '；HTML 大小：' + p.htmlBytes + ' 字节');
  const s = p.svg;
  L.push('示意图：SVG ' + s.count + ' 幅、图元 ' + s.shapes + ' 个；Canvas：' + (s.hasCanvas ? '有' : '无')
    + (s.labels.length ? '；SVG 标注文字（共 ' + s.labels.length + ' 条）：' + s.labels.slice(0, 40).join('、') : '；SVG 无任何文字标注'));
  const ic = p.interactions;
  const evNames = [ic.events.addEventListener ? 'addEventListener' : '', ic.events.onclick ? 'onclick' : '', ic.events.oninput ? 'oninput' : '', ic.events.raf ? 'requestAnimationFrame' : '', ic.events.interval ? 'setInterval' : ''].filter(Boolean);
  if (ic.ranges.length || ic.selects || ic.buttons.length || ic.inputs) {
    L.push('交互控件：滑块 ' + ic.ranges.length + ' 个' + (ic.ranges.length ? '（' + ic.ranges.slice(0, 4).map((r) => (r.hint ? r.hint + ' ' : '') + '范围 ' + (r.min || '?') + '—' + (r.max || '?')).join('；') + '）' : '')
      + '；下拉框 ' + ic.selects + ' 个；按钮 ' + ic.buttons.length + ' 个' + (ic.buttons.length ? '（' + ic.buttons.slice(0, 5).join(' / ') + '）' : '') + '；其他输入 ' + ic.inputs + ' 个');
  }
  L.push('交互等级：' + p.interactivityLevel + '；事件驱动：' + (evNames.join('、') || '无'));
  L.push('已涉及知识点：' + (p.hitKps.length ? p.hitKps.map((x) => x.k + ' ' + x.t).join('；') : '（未识别到）'));
  L.push('疑似缺失知识点：' + (p.missingKps.length ? p.missingKps.map((x) => (x.k || '') + ' ' + x.t + (x.book ? '（' + x.book + '）' : '')).join('；') : '（无明显缺失）'));
  if (p.qualityFlags.length) L.push('质量风险标记：' + p.qualityFlags.join('、'));
  return L.join('\n');
}
/* 供学生端展示的精简画像（不含正文） */
function profileDigest(p) {
  if (!p) return null;
  return {
    title: p.title, chars: p.chars, htmlBytes: p.htmlBytes,
    svgCount: p.svg.count, svgShapes: p.svg.shapes, svgLabels: p.svg.labels.slice(0, 20), hasCanvas: p.svg.hasCanvas,
    interactivityLevel: p.interactivityLevel,
    qualityFlags: p.qualityFlags, hitKps: p.hitKps, missingKps: p.missingKps,
  };
}

/* 求值为 1—5 的评分 */
function clampScore(v) {
  const n = Number(v);
  if (!isFinite(n)) return null;
  return Math.max(1, Math.min(5, Math.round(n * 10) / 10));
}

/* 大模型点评主体：作品 + 同学评价 → {score, head, summary[], mustFix[], praise[]} */
async function llmCoach(work, reviews, lesson, lessonTitle) {
  const cfg = llmCfg();
  if (!cfg.key) return { ok: false, err: '未配置大模型 key' };
  const html = typeof work.html === 'string' ? work.html : readWorkHtml(work);
  const kb = loadLessonKnowledge(lesson) || loadLessonKnowledge(work.lesson) || null;
  const edition = (kb && kb.edition) || DEFAULT_EDITION;
  const profile = analyzeWorkHtml(html, kb);
  const text = workPlainText(html, 2600);
  const peer = (reviews || []).map((r, i) => (i + 1) + '. ' + (r.reviewer || '同学') + '（' + (r.score || '?') + ' 分）：优点是「' + String(r.good || '').slice(0, 80)
    + '」，问题是「' + String(r.bad || '').slice(0, 80) + '」，课本依据「' + String(r.evidence || '').slice(0, 60) + '」。').join('\n');
  const sys = '你是一位高中地理教师，正在点评学生做的地理学习网页作品。'
    + '你必须严格依据' + edition + '（' + ((kb && kb.no) || lesson || '') + ' ' + ((kb && kb.title) || lessonTitle || '') + '）的知识体系判断对错。'
    + '【零幻觉铁律】引用教材页码或图名时，只能引用下方【课标知识库】中明确给出的 book 页码与术语；若知识库未提供具体页码，严禁编造页码，请改写为「对照教材本节正文与示意图」。'
    + '只输出一个 JSON 对象，不要输出任何解释文字。\n\n' + buildRagPromptBlock(kb);
  const user = [
    '【课时】' + (lessonTitle || (kb && kb.title) || lesson || ''),
    '【作品标题】' + String(work.title || ''),
    workProfileText(profile),
    '',
    '【作品正文（已去标签）】',
    text || '（作品正文为空）',
    '',
    '【同学互评（可能为空）】',
    peer || '（暂时还没有同学评价）',
    '',
    '请以地理教师的专业判断点评这份作品，输出 JSON，字段如下：',
    '{',
    '  "score": 1—5 的数字（可带一位小数，评价这份作品作为本课时学习成果的完成度）,',
    '  "head": "一句话总评，不超过 40 字",',
    '  "strengths": ["做对的点，2—4 条，必须指出作品里真实出现的内容"],',
    '  "problems": [{"topic": "问题主题（6—12 字）", "fix": "具体怎么改（30—60 字，可操作）", "quote": "作品里对应的原话片段，没有就留空"}],',
    '  "summary": ["给学生看的两三句诊断，可含数据与结论"],',
    '  "misconceptions": [{"kpId": "课标知识库里的 k 编号，如 u32k1", "label": "命中的迷思要点"}]',
    '}',
    '要求：strengths / problems 必须具体引用上面【作品结构化画像】里真实出现的 SVG 标注文字、示意图或交互控件（滑块/按钮），并指出缺失的标注或未涉及的知识点，不能泛泛而谈；',
    'problems 给 2—5 条，按严重程度排序；若同学互评里指出了错误，必须优先核对并纳入；',
    '如果作品有知识性错误（如概念、分布规律、成因表述），必须直接指出正确说法，并给出课标知识库里的教材页码依据；',
    'misconceptions 只列学生作品体现出的、且能对应到课标知识库 kp 的迷思（0—3 条），没有就给空数组。',
  ].join('\n');

  const r = await httpJsonPost(cfg.base + '/chat/completions', {
    model: cfg.model,
    messages: [{ role: 'system', content: sys }, { role: 'user', content: user }],
    temperature: 0.3,
    max_tokens: 1200,
    stream: false,
  }, { Authorization: 'Bearer ' + cfg.key }, 32000);
  if (!r.ok) return { ok: false, err: r.err };

  const raw = (r.data && r.data.choices && r.data.choices[0] && r.data.choices[0].message && r.data.choices[0].message.content) || '';
  const pj = parseLlmJson(raw);
  if (!pj.ok) return { ok: false, err: '模型点评 ' + pj.err };
  const j = (pj.data && typeof pj.data === 'object') ? pj.data : {};

  const mustFix = (Array.isArray(j.problems) ? j.problems : []).slice(0, 5)
    .filter((p) => p && (p.topic || p.fix))
    .map((p, i) => ({
      no: i + 1,
      topic: String(p.topic || '待改进').slice(0, 24),
      count: 0,
      who: 'AI 教师',
      quote: String(p.quote || '').slice(0, 80),
      fix: String(p.fix || '').slice(0, 160),
    }));
  const praise = (Array.isArray(j.strengths) ? j.strengths : []).slice(0, 4)
    .map((t) => ({ who: 'AI 教师', text: String(t).slice(0, 80) }))
    .filter((x) => x.text);
  const summary = (Array.isArray(j.summary) ? j.summary : []).slice(0, 3).map((t) => String(t).slice(0, 160));

  return {
    ok: true,
    score: clampScore(j.score),
    head: String(j.head || '').slice(0, 60),
    summary, mustFix, praise,
    advice: mustFix.map((m) => '针对「' + m.topic + '」：' + m.fix),
    misconceptions: normalizeMisconceptions(j.misconceptions, kb),
    profile: profileDigest(profile),
    engine: 'llm', model: cfg.model,
  };
}

/* 综合分：同学互评 50% + 大模型点评 50%（缺一方时取另一方） */
function blendScore(peer, ai) {
  const p = (peer == null) ? null : Number(peer);
  const a = (ai == null) ? null : Number(ai);
  if (p == null && a == null) return null;
  if (p == null) return Math.round(a * 10) / 10;
  if (a == null) return Math.round(p * 10) / 10;
  return Math.round((p * 0.5 + a * 0.5) * 10) / 10;
}

/* ═══════════ 探究活动 · AI 助教（只追问 / 只体检，不给答案）· ACT-COACH-2026 ═══════════
   地理探究活动里，AI 最容易犯的错是「直接把答案给学生」——学生就跳过了
   「读数据 → 找证据 → 自我修正」这一段，探究退化成抄答案。所以这里给模型两道硬约束：
     · probe（追问）：只能输出问题，禁止出现结论性陈述或正确数值；
     · review（体检）：只评「证据链完不完整」，不替学生改写结论。
   未配置 key 时用规则引擎兜底，兜底同样只给追问。 */
/* ══ 课后探究 · 按课时读 inquiry（3.3 起支持；没有配置时回落到 6.1 盐度课） ══
   约定：lessons/<课时目录>/content/<uid>.json 里的 inquiry.coach
   字段：brief / realTxt / problem / dataLabel / rowLabel / reportName /
        probe{rules[{re,q}],fallback,gap,hint} /
        review{dims{段:正则}, missing[{re,tip}], segLack, segRef, segHow, summaryLead, comment} */
const INQ_CACHE = {};
/* 支持按 uid（如 u32 / u33）或课时号（如 "3.2" / "2.2"）读取 inquiry 配置 */
function loadInquiry(uid) {
  const key = String(uid == null ? '' : uid).trim();
  if (!key) return null;
  if (Object.prototype.hasOwnProperty.call(INQ_CACHE, key)) return INQ_CACHE[key];
  let out = null;
  try {
    /* 优先走知识库索引（同时支持 uid 与课时号，并已缓存） */
    const kb = loadLessonKnowledge(key);
    if (kb && kb.inquiry) {
      out = kb.inquiry;
      if (kb.unitId) INQ_CACHE[String(kb.unitId)] = out;
    }
  } catch (e) { out = null; }
  if (!out && /^[a-z0-9_]+$/i.test(key)) {
    try {
      const root = path.join(__dirname, 'lessons');
      for (const d of fs.readdirSync(root)) {
        const f = path.join(root, d, 'content', key + '.json');
        if (fs.existsSync(f)) {
          const j = JSON.parse(fs.readFileSync(f, 'utf8'));
          out = j.inquiry || null;
          break;
        }
      }
    } catch (e) { out = null; }
  }
  INQ_CACHE[key] = out;
  return out;
}
/* 该课时是否是「海水的性质 · 盐度」专题（6.1 沿用既有盐度/Argo 模板） */
function isSaltKb(kb) {
  return !!(kb && /盐度|海水的性质/.test(String(kb.title || '') + String(kb.edition || '')));
}
/* ═══ 全册通用 Geo-Inquiry 微探究协议 · GENERIC-INQUIRY-2026 ═══
   未被单独配置 inquiry.coach 的课时，一律用本课时自己的 kb（meta / kp / pit / act）现场生成
   专属 CER 微探究简报与规则点评维度；严禁回退到 6.1 盐度课的 ACT_BRIEF / argoRealTxt。 */
function escRe(s) { return String(s || '').replace(/[.*+?^${}()|[\]\\]/g, '\\$&'); }
function buildGenericInquiryContext(kb) {
  if (!kb || !Array.isArray(kb.kp) || !kb.kp.length) return null;
  const title = [kb.no, kb.title].filter(Boolean).join(' ') || '本课时';
  const kps = kb.kp;
  const shortT = (k) => String((k && k.t) || '').replace(/[（(].*$/, '').trim().slice(0, 18);
  const firstBook = kps[0].book || (kb.edition || '');
  const brief = '【课时】高中地理 ' + (kb.edition || '') + ' ' + title + '。'
    + (kb.curriculum ? '课标要求：' + String(kb.curriculum).slice(0, 160) + '。' : '')
    + '核心知识点：' + kps.map((k, i) => (i + 1) + ')' + shortT(k) + (k.book ? '（' + k.book + '）' : '')).join('；')
    + '。高频迷思：' + kps.map((k) => String(k.pit || '').slice(0, 80)).filter(Boolean).join(' ');
  const realTxt = '【可核对的教材依据】' + kps.map((k) =>
    '「' + shortT(k) + '」' + (k.book ? '（' + k.book + '）' : '') + '：' + String(k.d || '').replace(/\s+/g, ' ').slice(0, 90)).join(' ');
  const causRe = kps.map((k) => escRe(shortT(k))).filter(Boolean).join('|') || '[^\\s]{2,}';
  const SEGS = ['现象', '证据', '成因', '影响', '建议'];
  const probe = {
    rules: [
      { re: '\\d', q: '你的论证里还没有可核对的具体事实或数据——对照教材' + (firstBook ? ' ' + firstBook : '本节') + '，你能说出哪一条？' },
      { re: kps.map((k) => escRe(shortT(k))).filter(Boolean).slice(0, 4).join('|') || '[^\\s]{2,}', q: '你说的现象，用本课哪一个核心概念或原理来解释？它发生在哪一步？' },
      { re: '因为|所以|导致|由于|因而|从而', q: '把「因为……所以……」补完整：中间那一环机制具体是什么？依据教材哪一句？' },
      { re: '教材|课本|图|页|示意', q: '请指明这条依据在教材' + (firstBook ? ' ' + firstBook : '本节') + '的哪一页、哪一幅图？' },
    ],
    fallback: '如果有人反驳你的结论，你会用本课哪一组事实或哪一幅示意图来回应？',
    gap: '（规则引擎）证据链最薄弱的一环：还没有把现象与本课核心机制对应起来。',
    hint: '回到教材' + (firstBook ? ' ' + firstBook : '本节正文与示意图') + '，先找图、再找文字依据。',
  };
  const review = {
    segs: SEGS,
    dims: {
      现象: '\\d', 证据: '\\d', 成因: causRe,
      影响: '影响|意义|作用|导致|后果|不利|有利',
      建议: '建议|观测|测量|调查|改进|措施|记录',
    },
    missing: [
      { re: '\\d', tip: '缺具体事实或数值：至少引用一条可核对的读数或现象' },
      { re: causRe, tip: '缺本课核心机制：要用本课的概念或原理来解释' },
      { re: '影响|意义|作用|导致', tip: '缺影响分析：这个现象带来什么后果' },
      { re: '建议|观测|测量|调查|改进|措施', tip: '缺可操作建议：下一步怎么做、怎么验证' },
    ],
    segLack: {
      现象: '写清你观察或查阅到的具体现象（最好带数值）',
      证据: '引一条可核对的数据或教材页码',
      成因: '用本课核心机制解释成因',
      影响: '这个现象对地理环境或人类活动有何影响',
      建议: '下一步如何观测、调查或改进',
    },
    segRef: {
      现象: '教材' + (firstBook ? ' ' + firstBook : '本节') + ' 的示意图与数据',
      证据: '教材' + (firstBook ? ' ' + firstBook : '本节') + ' 的正文或图表读数',
      成因: '教材：' + shortT(kps[0]),
      影响: '教材：' + shortT(kps[0]) + ' 的影响或意义',
      建议: '教材：本节探究或活动建议',
    },
    segHow: {
      现象: '开头补一句带数值或可核对的对比',
      证据: '点名教材哪一页哪幅图，写出 2—3 个具体读数或事实',
      成因: '先写现象，再写本课机制，最后写二者如何对应',
      影响: '写清影响落到谁身上（环境、农业、城市或人类活动）',
      建议: '把「做什么」写具体，再补上理由',
    },
    summaryLead: '本次探究围绕「' + title + '」展开。',
    comment: '（规则引擎）报告结构基本完整，重点把本课核心机制与教材依据补进去。',
  };
  return {
    brief, realTxt, probe, review,
    problem: '围绕「' + title + '」：提出一个可以用本课知识回答的地理问题，用证据说明你的结论。',
    dataLabel: '学生收集的证据（自行填写数据或教材依据）',
    reportName: title + ' · 微探究报告',
    refHint: '本课正文里的结论、示意图或数据',
    llmExtra: '本课情境是《' + title + '》。所有提问与点评只围绕本课时知识范围，严禁引用其他课时的内容、术语、数值或单位（尤其不得串用海洋化学专题的说法）。',
  };
}
function inqCoach(ctx) {
  const o = ctx || {};
  let q = loadInquiry(o.uid);
  if (!q && o.lesson) q = loadInquiry(o.lesson);
  if (q && q.coach) return q.coach;
  if (q) return null; /* 有 inquiry 但未配 coach → 走通用协议 */
  return null;
}
/* 该 ctx 的通用微探究上下文（非盐度课且无独立 inquiry.coach 时启用） */
function genericCoachOf(ctx) {
  const kb = loadLessonKnowledge((ctx && (ctx.lesson || ctx.uid)) || '') || null;
  if (!kb || isSaltKb(kb)) return null;
  return buildGenericInquiryContext(kb);
}

const ACT_BRIEF = '【课时】高中地理 必修一《海水的性质·盐度》。'
  + '核心事实：表层盐度由「蒸发与降水的对比」控制，副热带最高、赤道与高纬较低；近岸受径流稀释；'
  + '垂直方向上 0—1000 m 变化最剧烈，1000—2000 m 以下盐度趋于一致（约 34.7‰）；'
  + '副热带剖面在中层出现低盐最小值，其低盐水来自高纬下沉后的长距离输送；'
  + '高纬海区表层盐度最低（蒸发弱、降水与融冰淡水多），向下盐度升高。'
  + 'Argo：约 3000 个浮标（我国 170 余个），观测 0—2000 m，约 10 天一个循环'
  + '（下潜 1000 m 随洋流漂移 → 下沉 2000 m → 上浮途中测剖面 → 海面卫星回传）；'
  + '「水瓶座」卫星每周扫描海表盐度，但只能测到海面。';

/* 真实 Argo 观测进 AI 底座：直接读 content/argo_realdata.json，避免页面与提示词对不上 */
function argoRealTxt() {
  try {
    const j = JSON.parse(fs.readFileSync(path.join(__dirname, 'content', 'argo_realdata.json'), 'utf8'));
    const cols = (j.cols || []).filter((c) => c.ok && Array.isArray(c.v));
    if (cols.length < 3) return '';
    const sp = j.spread || {};
    return '【真实观测（' + String((j.window || {}).start || '').slice(0, 10) + ' 起一个月，各海区剖面平均，‰）】'
      + '深度 ' + (j.depths || []).join('/') + ' m——'
      + cols.map((c) => c.name + '（' + c.area + '，' + c.nProfiles + ' 条）：' + c.v.join('/')).join('；')
      + '。表层极差 ' + sp.surface + '‰，2000 m 极差 ' + sp.deep + '‰（缩小到约 1/10，但没有完全一致）。'
      + '深层仍有差别是有原因的：北大西洋深层水盐度略高，因为它就是在高纬海区下沉形成的。'
      + '教材图 4-17 是示意曲线，真实观测与之规律一致、具体数值有出入——学生若把「2000 m 各处完全一样」当结论，要点出来。';
  } catch (e) { return ''; }
}

function actPack(ctx) {
  const o = ctx || {};
  const c = inqCoach(o) || genericCoachOf(o) || {};
  const tab = Array.isArray(o.table) ? o.table : [];
  return [
    '【探究问题】' + (c.problem || '同一片海，表层盐度相差约 3‰，为什么到了 2000 m 只剩 0.1‰？'),
    '【' + (c.dataLabel || '剖面数据（‰），深度 0 / 200 / 500 / 1000 / 2000 m') + '】',
    ...tab.slice(0, 8).map((r) => '  ' + String(r.name || '') + '：' + (Array.isArray(r.v) ? r.v.join(' / ') : '')),
    '【学生的假设】' + String(o.hypo || '（未选）').slice(0, 200),
    '【学生的预测】' + String(o.pred || '（未写）').slice(0, 300),
    '【判断题作答】' + String(o.judge || '（未答）').slice(0, 300),
    '【学生的论证】' + String(o.argue || '（未写）').slice(0, 800),
    '【学生对「真实观测 vs 教材示意」的对照】' + String(o.memo || '（未写）').slice(0, 500),
    '【学生对追问的回应】' + String(o.answers || '（无）').slice(0, 800),
    '【学生的诊断报告】' + String(o.report || '（未写）').slice(0, 1200),
  ].join('\n');
}

/* 未配置 key 时的兜底：只给追问，且追问指向「缺哪类证据」 */
function actRuleProbe(ctx) {
  let _c = inqCoach(ctx);
  /* 未单独配置 inquiry.coach 的非盐度课时 → 用通用 Geo-Inquiry 协议（本课时 kb 生成），绝不串到 6.1 盐度模板 */
  if (!_c) _c = genericCoachOf(ctx);
  const pc = _c && _c.probe;
  if (pc) {
    const t = String(((ctx && ctx.argue) || '') + ' ' + ((ctx && ctx.pred) || ''));
    const qs = (pc.rules || []).filter((r) => {
      try { return !(new RegExp(r.re)).test(t); } catch (e) { return false; }
    }).map((r) => r.q);
    if (!qs.length) qs.push(pc.fallback || '如果有人反驳你的结论，你会用表里哪两组数据回应？');
    return {
      ok: true, engine: 'rule', engineName: '规则引擎（服务端未配置大模型 key）',
      questions: qs.map((x) => String(x).slice(0, 60)).slice(0, 2),
      gap: pc.gap || '', hint: pc.hint || '',
    };
  }
  /* 非盐度专题课且没有 inquiry 配置时：用当前课时课标知识库动态生成追问，绝不串用盐度模板 */
  const kb = loadLessonKnowledge((ctx && (ctx.lesson || ctx.uid)) || '');
  if (kb && kb.kp && kb.kp.length && !/盐度|海水的性质/.test(String(kb.title || '') + String(kb.edition || ''))) {
    return safeProbeOut(kb, ctx);
  }
  const t = String(((ctx && ctx.argue) || '') + ' ' + ((ctx && ctx.pred) || ''));
  const qs = [];
  if (!/\d/.test(t)) qs.push('你的论证里一个数字都没有——表里 36.0 和 33.0 这两个表层值，能说明什么？');
  if (!/高纬|极地|下沉|深层水|深层/.test(t)) qs.push('2000 m 处四个海区几乎一样咸，这些深层水最初是从哪里来的？');
  if (!/1000|1 000|千米|转折|跃层/.test(t)) qs.push('1 000 m 这个深度在你的解释里起什么作用？为什么不是 500 m 或 2 000 m？');
  if (!/蒸发|降水|径流|融冰/.test(t)) qs.push('表层那 3‰ 的差别，你打算用哪个水量收支过程来解释？');
  if (!qs.length) qs.push('如果有人反驳说「深层盐度接近只是巧合」，你会用哪一组数据回应？');
  return {
    ok: true, engine: 'rule', engineName: '规则引擎（服务端未配置大模型 key）',
    questions: qs.slice(0, 2),
    gap: '（规则引擎）证据链要补三样：具体深度、具体数值、水体的来源。',
    hint: '回到图 4-17，看三条曲线在 1 000 m 附近是不是都收拢到了一起。',
  };
}
/* 把「现象：…\n证据：…」形式的报告拆成段 */
function actSegMap(report) {
  const SEGS = ['现象', '证据', '成因', '影响', '建议'];
  const m = {};
  String(report || '').split('\n').forEach((line) => {
    const t = line.trim();
    const i = t.indexOf('：');
    if (i > 0) {
      const k = t.slice(0, i).trim();
      if (SEGS.indexOf(k) >= 0) m[k] = t.slice(i + 1).trim();
    }
  });
  return m;
}
const ACT_SEG_LACK = {
  现象: '表层与 2 000 m 的盐度差具体是多少',
  证据: '引一条剖面上 2—3 个深度的读数',
  成因: '表层水量收支（蒸发与降水对比）与深层水的来源',
  影响: '盐跃层对渔业与生态意味着什么',
  建议: '下一步测哪里、测什么、多久测一次',
};

function actRuleReview(ctx) {
  const _c = inqCoach(ctx);
  if (_c && _c.review) return ruleReviewFromInq(ctx, _c.review, _c);
  /* 未单独配置 inquiry.coach 的非盐度课时 → 用通用 Geo-Inquiry 协议（本课时 kb 生成点评维度） */
  const _g = genericCoachOf(ctx);
  if (_g && _g.review) return ruleReviewFromInq(ctx, _g.review, _g);
  const r = String((ctx && ctx.report) || '');
  const dims = {
    现象: /‰|千分/.test(r) ? 3.5 : 2,
    证据: /\d/.test(r) ? 3.5 : 2,
    成因: /蒸发|降水|径流|下沉|高纬/.test(r) ? 3.5 : 2,
    影响: /渔业|生态|养殖|浮游/.test(r) ? 3.5 : 2,
    建议: /建议|监测|布放|加密/.test(r) ? 3.5 : 2,
  };
  const missing = [];
  if (!/\d/.test(r)) missing.push('缺具体数值：至少引用一组盐度读数');
  if (!/高纬|下沉|深层/.test(r)) missing.push('缺深层水的来源：它为什么各处一样咸');
  if (!/渔业|生态/.test(r)) missing.push('缺影响分析：盐度变化对生物意味着什么');
  if (!/建议|监测/.test(r)) missing.push('缺监测建议：下一步该测哪里、测什么');

  /* 总结：只把学生自己写过的原句串起来，缺哪段就如实标出，绝不编造 */
  const seg = actSegMap(r);
  const SEGS = ['现象', '证据', '成因', '影响', '建议'];
  const body = SEGS.map((k) => {
    const t = String(seg[k] || '').trim();
    if (t && t.length >= 4) return t.slice(0, 70);
    return '（此处还需补：' + ACT_SEG_LACK[k] + '）';
  }).join('；');
  const summary = ('本次探究围绕「同一片海表层盐度相差约 3‰、到 2 000 m 只剩 0.1‰」展开。' + body + '。').slice(0, 420);

  /* 修改方向：按最低分的段生成，每条都给「怎么改 + 教材依据」 */
  const LACK_REF = {
    现象: '图 4-17 三条剖面的表层读数',
    证据: '图 4-17 中 0 / 200 / 500 / 1000 / 2000 m 的读数',
    成因: '教材：表层盐度由蒸发与降水的对比控制；深层水来自高纬下沉',
    影响: '教材：盐跃层影响溶解氧与鱼群分布',
    建议: '教材：Argo 浮标约 10 天一个循环、观测 0—2000 m',
  };
  const LACK_HOW = {
    现象: '开头补一句带数字的对比，例如表层极差与 2 000 m 极差各是多少',
    证据: '点名一条剖面，写出 2—3 个深度的具体读数和来源',
    成因: '先写表层水量收支，再写深层水从哪里来、怎么到这里',
    影响: '写清盐跃层卡住了什么（水、氧还是生物），落到渔业上',
    建议: '把「测哪里」写具体到海区与深度，再补上间隔与理由',
  };
  const order = SEGS.slice().sort((a, b) => (dims[a] || 0) - (dims[b] || 0));
  const fixes = order.slice(0, 3).map((k) => ({
    seg: k,
    issue: (String(seg[k] || '').trim().length >= 4
      ? '「' + k + '」这一段还没有落到可核对的读数或机制上'
      : '「' + k + '」这一段还是空的'),
    how: LACK_HOW[k],
    ref: LACK_REF[k],
  }));

  return {
    ok: true, engine: 'rule', engineName: '规则引擎（服务端未配置大模型 key）',
    score: missing.length >= 3 ? 2.5 : 3.5, dims, missing: missing.slice(0, 4),
    comment: '（规则引擎）报告结构完整度尚可，重点补上「数字」和「深层水来源」两处。',
    summary: summary,
    fixes: fixes,
  };
}

function ruleReviewFromInq(ctx, rc, coach) {
  const r = String((ctx && ctx.report) || '');
  const SEGS = (rc.segs && rc.segs.length) ? rc.segs : ['现象', '证据', '成因', '影响', '建议'];
  const dims = {};
  SEGS.forEach((k) => {
    let ok = /\d/.test(r);
    const src = rc.dims && rc.dims[k];
    if (src) { try { ok = new RegExp(src).test(r); } catch (e) { /* 配置写错就按默认 */ } }
    dims[k] = ok ? 3.5 : 2;
  });
  const missing = [];
  (rc.missing || []).forEach((m) => {
    let hit = false;
    try { hit = new RegExp(m.re).test(r); } catch (e) { hit = false; }
    if (!hit && m.tip) missing.push(m.tip);
  });
  const seg = actSegMap(r);
  const body = SEGS.map((k) => {
    const t = String(seg[k] || '').trim();
    if (t && t.length >= 4) return t.slice(0, 70);
    return '（此处还需补：' + ((rc.segLack && rc.segLack[k]) || '这一段的具体内容') + '）';
  }).join('；');
  const summary = ((rc.summaryLead || '') + body + '。').slice(0, 420);
  const order = SEGS.slice().sort((a, b) => (dims[a] || 0) - (dims[b] || 0));
  const fixes = order.slice(0, 3).map((k) => ({
    seg: k,
    issue: (String(seg[k] || '').trim().length >= 4
      ? '「' + k + '」这一段还没有落到可核对的读数或机制上'
      : '「' + k + '」这一段还是空的'),
    how: (rc.segHow && rc.segHow[k]) || '',
    ref: (rc.segRef && rc.segRef[k]) || '',
  }));
  return {
    ok: true, engine: 'rule', engineName: '规则引擎（服务端未配置大模型 key）',
    score: missing.length >= 3 ? 2.5 : 3.5, dims, missing: missing.slice(0, 4),
    comment: rc.comment || '（规则引擎）报告结构完整度尚可，重点补上数字与机制两处。',
    summary, fixes,
  };
}

async function llmAct(ctx, opts) {
  const o = opts || {};
  const cfg = llmCfg();
  if (!cfg.key) return { ok: false, err: '未配置大模型 key' };
  const kb = loadLessonKnowledge((ctx && (ctx.lesson || ctx.uid)) || '') || null;
  let _c = inqCoach(ctx);
  if (!_c) _c = genericCoachOf(ctx);
  /* 只有 6.1 盐度专题（或知识库缺失）才回退到盐度模板；其他课时一律用本课时 inquiry / 通用协议 */
  if (!_c && isSaltKb(kb)) _c = {};
  const _cCo = _c || {};
  const edition = (kb && kb.edition) || DEFAULT_EDITION;
  const rag = buildRagPromptBlock(kb);
  const BRIEF = (_cCo.brief || ACT_BRIEF) + (_cCo.realTxt || argoRealTxt());
  const REPORT = _cCo.reportName || '海洋盐度诊断报告';
  const REF_HINT = _cCo.refHint || '图 4-17、Argo 参数、蒸发与降水对比等';
  const stage = (ctx && ctx.stage) === 'review' ? 'review' : 'probe';
  const RAG_RULE = '\n\n【课标知识库 · ' + edition + '】\n' + rag
    + '\n【零幻觉铁律】引用教材页码或图名时，只能引用上方【课标知识库】中明确给出的 book 页码与术语；若知识库未提供具体页码，严禁编造页码，请改写为「对照教材本节正文与示意图」。';
  const sys = stage === 'probe'
    ? '你是高中地理探究活动的助教。你唯一的任务是「追问」，绝不能给出答案、正确数值或结论性陈述。只输出一个 JSON 对象，不要输出任何多余文字。' + RAG_RULE
    : '你是高中地理探究活动的评审员。你的任务是：① 评「证据链完不完整」；② 依据学生自己写的内容，替他归纳一段可并入报告的探究总结；③ 指出修改方向与参考依据。你不重写他的报告，不替他编造任何数据。只输出一个 JSON 对象，不要输出任何多余文字。' + RAG_RULE;
  const REWRITE_NOTE = o.rewriteNote ? ('\n【重要 · 防泄题护栏命中后的改写要求】' + o.rewriteNote) : '';
  const user = stage === 'probe'
    ? [BRIEF, '', actPack(ctx), REWRITE_NOTE,
      '请针对上面这位学生的真实表述提出 2 个追问（只 2 个，学生答得完），要求：',
      '① 每个追问都要引用学生原话里的某个说法，或明确指出他缺失的那一环；',
      '② 追问必须指向「可核对的数据」或「可推理的机制」，不能问「你觉得呢」这类空话；',
      '③ 严禁出现任何结论性句子、正确数值，或「正确答案是」之类的话；',
      '输出格式：',
      '{',
      '  "questions": ["追问1（≤45字）", "追问2（≤45字）"],',
      '  "gap": "一句话指出证据链最薄弱的一环（≤40字，只描述缺什么，不给答案）",',
      '  "hint": "一个可以自己去查的方向（≤40字，不能包含结论）",',
      '  "misconceptions": [{"kpId": "课标知识库里的 k 编号，如 u32k1", "label": "命中的迷思要点"}]',
      '}'].join('\n')
    : [BRIEF, '', actPack(ctx), '',
      '请给这份「' + REPORT + '」做证据链体检，并给出总结与修改方向，输出：',
      '{',
      '  "score": 1—5 的数字（报告作为探究成果的完成度，可带一位小数）,',
      '  "dims": {"现象": 1—5, "证据": 1—5, "成因": 1—5, "影响": 1—5, "建议": 1—5},',
      '  "missing": ["缺的那一环，2—4 条，每条 ≤30 字，只说缺什么"],',
      '  "comment": "一句话总评（≤50字），必须先肯定一个他真的写对的点",',
      '  "summary": "一段 120—200 字的探究总结，可作报告结论段直接使用：把现象→证据→成因→影响→建议串成一条完整结论。",',
      '  "fixes": [',
      '    {"seg": "现象|证据|成因|影响|建议（他这一段最该改的部分）",',
      '     "issue": "这一段现在的具体问题（≤40字，要引用他原话或指出空缺）",',
      '     "how": "往哪个方向改（≤60字，只给动作与要点，例如「补 1000—2000 m 的读数对比」，不要给可直接抄的成品句）",',
      '     "ref": "参考依据（≤40字，必须是教材里查得到的：' + REF_HINT + '）"}',
      '  ]',
      '}',
      '写 summary 的硬性要求：',
      '① 只能用学生自己已经写出的内容 + 上面给出的真实读数（或教材依据），不得编造任何数值或地名；',
      '② 学生没写的环节，用「（此处还需补：…）」原地标出，绝不替他补出结论；',
      '③ 用陈述句，不出现「你」「学生」「该同学」这类称呼，要能直接贴进报告；',
      '④ 首句必须落在他观察到的那个数字或那条教材依据上。',
      '写 fixes 的硬性要求：2—4 条，按「最该先改」排序，优先给分最低的那一段；',
      (/盐度/.test(REPORT) ? '若学生把教材示意图的数字当成实测值，要在 issue 里指出，并在 ref 里给出上面真实观测的具体数值；' : '每条的 ref 必须是本课时教材里查得到的正文结论、示意图或数据；'),
      'seg 只能取 现象/证据/成因/影响/建议 之一；每条的 how 都要让他知道下一步动手做什么。',
      '注意：不要替学生改写报告原文；只有他写错时才在 issue 里指出正确说法。', (_cCo.llmExtra || '')].join('\n');

  const r = await httpJsonPost(cfg.base + '/chat/completions', {
    model: cfg.model,
    messages: [{ role: 'system', content: sys }, { role: 'user', content: user }],
    temperature: 0.4, max_tokens: stage === 'review' ? 1500 : 900, stream: false,
  }, { Authorization: 'Bearer ' + cfg.key }, 32000);
  if (!r.ok) return { ok: false, err: r.err };

  const raw = (r.data && r.data.choices && r.data.choices[0] && r.data.choices[0].message && r.data.choices[0].message.content) || '';
  const pj = parseLlmJson(raw);
  if (!pj.ok) return { ok: false, err: '模型返回的 ' + pj.err };
  const j = (pj.data && typeof pj.data === 'object') ? pj.data : {};

  if (stage === 'probe') {
    const qs = (Array.isArray(j.questions) ? j.questions : [])
      .map((t) => String(t || '').trim().slice(0, 60)).filter(Boolean).slice(0, 2);
    if (!qs.length) return { ok: false, err: '模型没有给出追问' };
    return {
      ok: true, engine: 'llm', engineName: '大模型 · ' + cfg.model,
      questions: qs,
      gap: String(j.gap || '').slice(0, 60),
      hint: String(j.hint || '').slice(0, 60),
      misconceptions: normalizeMisconceptions(j.misconceptions, kb),
    };
  }
  const dimSrc = (j.dims && typeof j.dims === 'object') ? j.dims : {};
  const dims = {};
  ['现象', '证据', '成因', '影响', '建议'].forEach((k) => { dims[k] = clampScore(dimSrc[k]) || null; });
  const SEGS = ['现象', '证据', '成因', '影响', '建议'];
  const fixes = (Array.isArray(j.fixes) ? j.fixes : [])
    .map((f) => {
      const o = (f && typeof f === 'object') ? f : {};
      const seg = SEGS.indexOf(String(o.seg || '').trim()) >= 0 ? String(o.seg).trim() : '';
      return {
        seg,
        issue: String(o.issue || '').slice(0, 60),
        how: String(o.how || '').slice(0, 90),
        ref: String(o.ref || '').slice(0, 60),
      };
    })
    .filter((f) => (f.issue || f.how) && f.seg)
    .slice(0, 4);
  return {
    ok: true, engine: 'llm', engineName: '大模型 · ' + cfg.model,
    score: clampScore(j.score),
    dims,
    missing: (Array.isArray(j.missing) ? j.missing : []).map((t) => String(t).slice(0, 40)).filter(Boolean).slice(0, 4),
    comment: String(j.comment || '').slice(0, 80),
    summary: String(j.summary || '').replace(/\s+\n/g, '\n').trim().slice(0, 420),
    fixes,
    misconceptions: normalizeMisconceptions(j.misconceptions, kb),
  };
}

/* ═══════════ 四阶苏格拉底导学状态机（GEO-SOCRATIC-FSM-2026） ═══════════
   diagnose（诊断定位）→ scaffold（支架引导）→ fade（渐撤支架）→ verify（迁移验证）
   会话键 sid|lessonNo，落盘 data/coach_sessions.json；history 仅保留最近 8 轮。 */
const SOCRATIC_STAGES = ['diagnose', 'scaffold', 'fade', 'verify'];
const SOCRATIC_STAGE_NAME = { diagnose: '诊断', scaffold: '支架', fade: '撤架', verify: '验证' };
const SOCRATIC_MAX_TURNS = 4;
function coachSessionKey(sid, lessonNo) { return norm(sid) + '|' + String(lessonNo || ''); }
function getCoachSession(sid, lessonNo) {
  const s = MEM.coach_sessions[coachSessionKey(sid, lessonNo)];
  if (!s || typeof s !== 'object') return null;
  if (!Array.isArray(s.history)) s.history = [];
  if (!Array.isArray(s.misconceptions)) s.misconceptions = [];
  return s;
}
function newCoachSession() {
  return { stage: 'diagnose', turn: 0, misconceptions: [], history: [], updatedAt: Date.now() };
}
function saveCoachSession(sid, lessonNo, s) {
  s.updatedAt = Date.now();
  if (s.history.length > 8) s.history = s.history.slice(-8);
  if (s.misconceptions.length > 8) s.misconceptions = s.misconceptions.slice(-8);
  MEM.coach_sessions[coachSessionKey(sid, lessonNo)] = s;
  saveStore('coach_sessions', COACH_FILE);
}
function nextSocraticStage(st) {
  const i = SOCRATIC_STAGES.indexOf(st);
  return SOCRATIC_STAGES[Math.min(SOCRATIC_STAGES.length - 1, Math.max(0, i) + 1)];
}

/* ═══════════ 迷思概念遥测（MISCONCEPTION-RADAR-2026） ═══════════
   记录粒度：sid|lesson|kpId 去重保留最新一条；落盘 data/misconceptions.json。
   同时提供「课堂即时干预建议」生成与规则迷思识别工具。 */
function mcKey(sid, lesson, kpId) { return norm(sid) + '|' + String(lesson || '') + '|' + String(kpId || ''); }
function adviceFromKp(kp) {
  if (!kp) return '课堂即时干预：对照教材本节正文与示意图，当场讲评这一处易错点。';
  const base = (kp.book ? '教材 ' + kp.book + '「' : '教材本节「') + String(kp.t || '').slice(0, 30) + '」';
  if (kp.pit) {
    const pit = String(kp.pit).replace(/\*\*/g, '').replace(/\s+/g, ' ').trim();
    return ('课堂即时干预：回扣' + base + '，当场点破——' + pit.slice(0, 70)).slice(0, 130);
  }
  return ('课堂即时干预：回扣' + base + '，请一名学生复述，另一名同学翻课本核对。').slice(0, 130);
}
function recordMisconception(m) {
  if (!m || !m.sid || norm(m.sid) === 'teacher') return;
  const lesson = String(m.lesson || '').trim();
  const kpId = String(m.kpId || '').trim() || String(m.label || '').slice(0, 24);
  if (!lesson || !kpId) return;
  const key = mcKey(m.sid, lesson, kpId);
  const prev = MEM.misconceptions[key] || {};
  MEM.misconceptions[key] = {
    sid: norm(m.sid),
    name: String(m.name || prev.name || '').slice(0, 20),
    cls: String(m.cls || prev.cls || '').slice(0, 30),
    lesson,
    kpId: kpId.slice(0, 40),
    label: String(m.label || prev.label || '').slice(0, 60),
    book: String(m.book || prev.book || '').slice(0, 40),
    snippet: String(m.snippet || prev.snippet || '').replace(/[\r\n]+/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 60),
    source: m.source === 'work' ? 'work' : 'coach',
    advice: String(m.advice || prev.advice || '').slice(0, 130),
    ts: Date.now(),
  };
  saveStore('misconceptions', MISCONC_FILE);
}
/* 只认知识库里的 kp：LLM 给出的 kpId 必须能在当前课时 kb 里找到，防幻觉 */
function normalizeMisconceptions(arr, kb) {
  const kps = (kb && kb.kp) || [];
  const out = []; const seen = new Set();
  (Array.isArray(arr) ? arr : []).forEach((m) => {
    if (out.length >= 4) return;
    let kpId = '', label = '';
    if (typeof m === 'string') label = m;
    else if (m && typeof m === 'object') { kpId = String(m.kpId || m.k || m.id || '').trim(); label = String(m.label || m.t || m.name || '').trim(); }
    let kp = kps.find((x) => x.k === kpId) || null;
    if (!kp && label) kp = kps.find((x) => x.t === label || (label.length >= 2 && x.t.indexOf(label) >= 0) || (x.t.length >= 2 && label.indexOf(x.t) >= 0)) || null;
    if (!kp) return;
    if (seen.has(kp.k)) return;
    seen.add(kp.k);
    out.push({ kpId: kp.k, label: (label || kp.t).slice(0, 40), book: kp.book || '', evidence: '', advice: adviceFromKp(kp) });
  });
  return out;
}
/* 规则引擎的迷思触发：kp.pit 里的引号错句（「…」/“…”/"…"）在文本中出现（且未被「不/没/非/无」直接否定） */
function detectMisconceptionsRule(text, kb) {
  const t = String(text || '');
  if (!t || !kb || !kb.kp) return [];
  const out = [];
  kb.kp.forEach((kp) => {
    if (out.length >= 4) return;
    const re = /[「“"]([^「」“”"]{2,26})[」”"]/g;
    let m;
    while ((m = re.exec(kp.pit || ''))) {
      const ph = m[1];
      const idx = t.indexOf(ph);
      if (idx < 0) continue;
      const pre = t.slice(Math.max(0, idx - 3), idx);
      if (/[不是没无非不]/.test(pre)) continue;
      out.push({ kpId: kp.k, label: ph, book: kp.book || '', evidence: t.slice(Math.max(0, idx - 12), idx + ph.length + 12).slice(0, 60), advice: adviceFromKp(kp) });
      break;
    }
  });
  return out;
}

/* ═══════════ 代码级防泄题护栏（OUTPUT-GUARD-2026） ═══════════
   任何要发给学生的苏格拉底式输出（probe / diagnose / scaffold / fade）都先过这道网关：
   ① 直给答案短语黑名单；② 课时敏感结论片段（forbiddenTerms 或从 kp.d 自动抽取的结论句）。
   命中后绝不把原文发给学生：LLM 模式静默重写 1 次，仍命中就切换安全模板。 */
const GUARD_BAN_RE = /(正确答案[是为：:]?|标准答案|直接告诉你|结论就是|应该选\s*[A-D]|答案[是为：:](?![？?什哪吗呢])|答案是(?!什么|哪|吗|否))/;
function guardSocraticOutput(outputText, kb, context) {
  const text = String(outputText || '');
  const stage = String((context && context.stage) || 'probe');
  const reasons = [];
  const m = text.match(GUARD_BAN_RE);
  if (m) reasons.push('直给答案短语「' + String(m[0]).slice(0, 16) + '」');
  const checkTerms = (stage === 'probe' || stage === 'diagnose' || stage === 'scaffold' || stage === 'fade');
  if (checkTerms && kb) {
    const terms = extractForbiddenTerms(kb);
    for (const term of terms) {
      if (term && term.length >= 10 && text.indexOf(term) >= 0) { reasons.push('课时敏感结论片段'); break; }
    }
  }
  return { ok: reasons.length === 0, reasons: reasons };
}
/* 安全苏格拉底追问模板（完全基于当前课时 kb.kp，绝不碰结论或数值） */
function safeProbeQuestions(kb) {
  const kps = (kb && kb.kp) || [];
  const qs = [];
  kps.slice(0, 2).forEach((kp) => {
    const ref = kp.book ? ('教材 ' + kp.book + ' 的示意图') : '教材本节示意图';
    qs.push('对照' + ref + '，你能用自己的话说清「' + String(kp.t).slice(0, 26) + '」里的关键一步吗？');
  });
  if (!qs.length) qs.push('对照教材本节正文与示意图，你能说出这一步的关键依据吗？');
  return qs.slice(0, 2);
}
function safeProbeOut(kb, ctx) {
  const kp = (kb && kb.kp && kb.kp[0]) || {};
  return {
    ok: true, engine: 'rule', engineName: '安全苏格拉底模板（基于本课时课标知识库）',
    questions: safeProbeQuestions(kb),
    gap: '证据链里还缺关键的一环——请对照' + (kp.book ? '教材 ' + kp.book : '教材本节正文与示意图') + '自己补出来。',
    hint: '回到教材相应页码，先找图、再找文字依据，不要急着下结论。',
    misconceptions: [],
  };
}
/* 护栏命中后的最终兜底：有 inquiry.probe 配置就用配置的追问，否则用 kb 安全模板 */
function guardedFallbackProbe(ctx, kb) {
  const c = inqCoach(ctx);
  if (c && c.probe) {
    const fb = actRuleProbe(ctx);
    return Object.assign({}, fb, { guardTriggered: true });
  }
  return Object.assign({}, safeProbeOut(kb, ctx), { guardTriggered: true });
}
/* 四阶安全引导模板（依据 kb.kp 生成，不含结论） */
function safeSocraticReply(kb, stage, turn) {
  const kps = (kb && kb.kp) || [];
  const kp = kps.length ? kps[Math.min(kps.length - 1, Math.max(0, Number(turn) || 0) % kps.length)] : { t: '', book: '' };
  const ref = kp.book ? ('教材 ' + kp.book) : '教材本节正文与示意图';
  const title = '「' + (String(kp.t || '').slice(0, 26) || (kb && kb.title) || '本课知识点') + '」';
  if (stage === 'diagnose') {
    return { reply: '先不急着判断对错——请对照' + ref + '，说说你刚才的说法依据的是哪一处文字或哪一幅示意图？', scaffoldHint: '只指出依据在哪一页、哪幅图，不用急着下结论。' };
  }
  if (stage === 'scaffold') {
    return { reply: '把注意力放到' + ref + '：' + title + '里牵涉的那几个变量，谁变了、谁没变？', scaffoldHint: '先把两个变量摆在一起比较，再想它们之间有没有因果联系。' };
  }
  if (stage === 'fade') {
    return { reply: '线索先收起来。请你用「因为……→导致……→所以……」把' + title + '的因果链完整说一遍。', scaffoldHint: '因果句式：因为 ______ → 导致 ______ → 所以 ______。' };
  }
  return { reply: '换个情景检验一下：如果' + title + '里的条件反过来或者变得相反，结果会怎样？请用刚才的因果链解释。', scaffoldHint: '先判断哪个量变了，再顺着因果链一步一步往下推。' };
}
/* 卡壳保底：第 4 轮仍卡在同一迷思 → 半填空因果框架（保留关键词空格由学生补全，绝不吐标准答案） */
function halfBlankFrame(kb) {
  const kp = (kb && kb.kp && kb.kp[0]) || {};
  const ref = kp.book ? ('教材 ' + kp.book + ' 的示意图') : '教材本节示意图';
  const key = String(kp.t || '本课核心概念').split(/[：:，,、；;（(]/)[0].slice(0, 18);
  return '半填空因果框架：因为 ______ → 导致 ______ → 所以 ______。（空格处要填「' + key + '」的关键环节；对照' + ref + '把空格补全。）';
}
const SOCRATIC_STAGE_GUIDE = {
  diagnose: '【当前阶段：diagnose 诊断定位】对照课标知识库里的高频迷思（pit），判断学生本轮说法/假设/回复是否踩中了某条迷思。只提 1 个聚焦的反问去检验他的想法；不要直接判对错、不要讲道理、不要给结论或正确数值。',
  scaffold: '【当前阶段：scaffold 支架引导】只给 1 条低门槛线索（指向具体变量对比、数据现象或教材页码/示意图），再追问因果链中的关键一环。绝不直接给出答案、结论或正确数值。',
  fade: '【当前阶段：fade 渐撤支架】学生已经触及了部分核心因果词：撤掉知识线索，要求他用完整的地理因果句式「因为……→导致……→所以……」把过程完整表述一遍。只给句式要求，不要再给知识提示。',
  verify: '【当前阶段：verify 迁移验证】抛出一个轻量的反事实或变式情景（例如昼夜反转、云量骤增、纬度变化、条件对调等），只提 1 个变式问题，让学生用原理推出结果，检验概念是否真正转变。',
};
/* 多轮苏格拉底对话的 LLM 调用 */
async function llmChat(cfg, kb, session, stage, studentReply, opts) {
  const o = opts || {};
  const rag = buildRagPromptBlock(kb, undefined, studentReply);
  const sys = '你是高中地理课堂的苏格拉底式导师，正在对一名高中生进行一对一引导。'
    + '铁律一（零幻觉）：引用教材页码或图名时，只能引用下方【课标知识库】里明确出现的 book 页码与术语；知识库没给的页码绝不编造，改写为「对照教材本节正文与示意图」。'
    + '铁律二（不泄题）：任何情况下都不要直接说出正确答案、结论性判断、正确数值或「答案是……」之类的话；你只能提问、给线索、让学生自己说出来。'
    + '铁律三：只输出一个 JSON 对象，不要输出解释文字。'
    + '铁律四（溯源角标）：当你引用某个知识点时，在句末加教材角标，格式 [教材' + DEFAULT_EDITION.replace('高中地理必修第一册', '') + 'Pxx]，页码只能取下方知识库里该条目的 book 字段；若 book 为空或你不确定，写 [教材本节]。'
    + '【提示词版本】' + promptVersion().id + '。\n\n' + rag + '\n' + (promptVersion().suffix || '');
  const hist = (session.history || []).slice(-6).map((h) => (h.role === 'student' ? '学生：' : '导师：') + String(h.text || '').slice(0, 200)).join('\n');
  const sandboxTxt = String(o.sandboxText || '').trim().slice(0, 400);
  const user = [
    '【课时】' + kb.no + ' ' + kb.title,
    hist ? '【此前对话】\n' + hist : '（这是本次对话的开始）',
    sandboxTxt ? ('【学生当前沙盘参数快照（交互探究实验室实时数据，真实有效）】' + sandboxTxt + '（请结合这组实时参数追问，不要脱离数据）') : '',
    '【学生本轮回复】' + (String(studentReply || '').slice(0, 300) || '（学生尚未作答）'),
    SOCRATIC_STAGE_GUIDE[stage] || SOCRATIC_STAGE_GUIDE.diagnose,
    o.rewriteNote ? '【重要 · 防泄题护栏命中后的改写要求】' + o.rewriteNote : '',
    '请输出 JSON：',
    '{',
    '  "reply": "你对学生本轮回复的回应与追问（≤90字，严格按当前阶段策略）",',
    '  "scaffoldHint": "本阶段可给的一条简短提示或句式要求（≤60字，fade/verify 阶段可留空）",',
    '  "misconceptions": [{"kpId": "课标知识库里的 k 编号，如 u32k1", "label": "命中的迷思要点（≤24字）"}]',
    '}',
    'misconceptions 只列学生本轮回复中确实体现的、能对应到课标知识库 kp 的迷思（0—3 条），没有就给空数组。',
  ].filter((x) => x !== '').join('\n');
  const r = await httpJsonPost(cfg.base + '/chat/completions', {
    model: cfg.model,
    messages: [{ role: 'system', content: sys }, { role: 'user', content: user }],
    temperature: 0.4, max_tokens: 700, stream: false,
  }, { Authorization: 'Bearer ' + cfg.key }, 30000);
  if (!r.ok) return { ok: false, err: r.err };
  const raw = (r.data && r.data.choices && r.data.choices[0] && r.data.choices[0].message && r.data.choices[0].message.content) || '';
  const pj = parseLlmJson(raw);
  if (!pj.ok) return { ok: false, err: pj.err };
  const j = (pj.data && typeof pj.data === 'object') ? pj.data : {};
  const reply = String(j.reply || '').trim().slice(0, 320);
  if (!reply) return { ok: false, err: '模型没有给出引导语' };
  return {
    ok: true, engine: 'llm', engineName: '大模型 · ' + cfg.model,
    reply: reply, scaffoldHint: String(j.scaffoldHint || '').trim().slice(0, 140),
    misconceptions: normalizeMisconceptions(j.misconceptions, kb),
  };
}

/* ═══════════ AI 接口护栏 · AI-GUARD-2026（第二阶段微调） ═══════════
   1) 学生令牌鉴权（教师口令豁免，方便教师调试）；
   2) 按学号滑动窗口限流：每分钟 ≤ 10 次、每小时 ≤ 60 次（可用 AI_RATE_MAX_MIN / AI_RATE_MAX_HOUR 覆盖）；
      缓存命中不再扣除额度（学生反复看同一条追问不占配额），只有真正发起计算才计数；
   3) /api/act/coach 按核心字段 SHA-256 短缓存 10 分钟（LRU 500 条），
      多轮对话（chat）缓存键额外包含当前 turn 与 studentReply，避免误命中旧缓存。 */
function envPosInt(name, dflt) {
  const n = Number(process.env[name]);
  return (isFinite(n) && n > 0) ? Math.floor(n) : dflt;
}
const AI_RATE_MAX_MIN = envPosInt('AI_RATE_MAX_MIN', 10);
const AI_RATE_MAX_HOUR = envPosInt('AI_RATE_MAX_HOUR', 60);
const AI_RATE_MSG = 'AI 助教调用太频繁，请先消化上一条提示，稍后再试';
const aiRateHits = new Map(); /* sid -> [时间戳] */
function aiRateLimited(sid) {
  const now = Date.now();
  if (aiRateHits.size > 5000) {
    for (const [k, arr] of aiRateHits) {
      const last = arr.length ? arr[arr.length - 1] : 0;
      if (now - last > 3600 * 1000) aiRateHits.delete(k);
    }
  }
  const arr = (aiRateHits.get(sid) || []).filter((t) => now - t < 3600 * 1000);
  const lastMin = arr.filter((t) => now - t < 60 * 1000).length;
  if (lastMin >= AI_RATE_MAX_MIN || arr.length >= AI_RATE_MAX_HOUR) {
    aiRateHits.set(sid, arr);
    return true;
  }
  arr.push(now);
  aiRateHits.set(sid, arr);
  return false;
}
function aiRateLimitedMsg(res) {
  return sendJson(res, 429, { ok: false, rateLimited: true, err: AI_RATE_MSG });
}
const ACT_CACHE_MAX = 500;
const ACT_CACHE_TTL = 10 * 60 * 1000;
const actCache = new Map(); /* key -> { ts, data } */
function actCacheKey(sid, d, stage, extra) {
  const ex = extra || {};
  const isChat = stage === 'chat';
  const core = JSON.stringify([
    String((d && (d.uid || d.lesson)) || ''),
    stage,
    String((d && d.hypo) || ''),
    String((d && d.pred) || ''),
    String((d && d.argue) || ''),
    String((d && d.memo) || ''),
    String((d && d.answers) || ''),
    String((d && d.report) || ''),
    isChat ? String((d && d.studentReply) || '') : '',
    isChat ? String(ex.turn != null ? ex.turn : '') : '',
    isChat ? String(ex.lesson || '') : '',
    isChat ? String(ex.sandbox || '') : '',
  ]);
  return norm(sid) + '|' + crypto.createHash('sha256').update(core).digest('hex');
}
function actCacheGet(key) {
  const hit = actCache.get(key);
  if (!hit) return null;
  if (Date.now() - hit.ts > ACT_CACHE_TTL) { actCache.delete(key); return null; }
  actCache.delete(key); actCache.set(key, hit); /* LRU：命中后移到队尾 */
  return hit.data;
}
function actCacheSet(key, data) {
  if (actCache.has(key)) actCache.delete(key);
  actCache.set(key, { ts: Date.now(), data });
  while (actCache.size > ACT_CACHE_MAX) actCache.delete(actCache.keys().next().value);
}

/* AI 点评主体（规则引擎）
   received = [{reviewer, score, good, bad, evidence}]
   opts.html = 学生当前作品 HTML；opts.lesson = 课时标识
   返回 {ok, avg, count, level, head, summary[], mustFix[], praise[], advice[], profile{}}
   ★ 第二阶段起：自检清单完全由 WorkProfile（结构化解析）+ 当前课时 kb.kp 动态生成，
     已删除所有针对特定课时的硬编码检测，21 个课时离线也不会串课。 */
function aiReviewWork(received, opts) {
  const o = opts || {};
  const list = Array.isArray(received) ? received : [];
  const avg = peerAvg(list);
  const n = list.length;
  /* 星级分布 */
  const dist = [0, 0, 0, 0, 0];
  list.forEach((r) => { const s = Number(r.score) || 0; if (s >= 1 && s <= 5) dist[s - 1]++; });

  /* 等级判定：均分 + 条数共同决定，避免「1 个人给 5 分」就自认优秀 */
  let level = 'good', head = '';
  if (!n) { level = 'none'; head = '还没有同学评价你的作品——先按下面这份「作品自检清单」自查一遍'; }
  else if (avg >= 4.5 && n >= 3) { level = 'great'; head = '作品扎实，属于可以当范例的水平'; }
  else if (avg >= 4) { level = 'good'; head = '整体不错，还有明确的提升空间'; }
  else if (avg >= 3) { level = 'fair'; head = '骨架搭起来了，关键处还需要按课本核对'; }
  else { level = 'weak'; head = '问题比较集中，建议这一轮重点补基础事实'; }

  /* 当前课时知识库 + 作品结构化画像 */
  const lesson = normLesson(o.lesson || '');
  const kb = loadLessonKnowledge(o.lesson || '') || loadLessonKnowledge(lesson) || null;
  const profile = analyzeWorkHtml(o.html, kb);
  const kps = (kb && kb.kp) || [];
  const kpByK = new Map(kps.map((x) => [x.k, x]));

  /* 汇总问题：按 bad 字段（同学指出的错误）+ evidence（课本依据）归类 */
  const bucket = {};
  list.forEach((r) => {
    aiTopicsOf(r.bad).forEach((t) => {
      const k = t.key;
      if (!bucket[k]) bucket[k] = { key: k, label: t.label, fix: t.fix, from: [], quotes: [], weight: 0 };
      bucket[k].weight += t.hit;
      if (bucket[k].quotes.length < 3) bucket[k].quotes.push({ who: r.reviewer, text: String(r.bad).slice(0, 80) });
      if (r.name || r.reviewer) bucket[k].from.push(r.reviewer || r.name || '同学');
    });
  });
  /* 星级里提到的可视化/标注问题也算权重 */
  let mustFix = Object.values(bucket)
    .sort((a, b) => b.weight - a.weight)
    .slice(0, 6)
    .map((b, i) => ({
      no: i + 1,
      topic: b.label,
      count: b.from.length,
      who: Array.from(new Set(b.from)).slice(0, 4).join('、'),
      quote: b.quotes[0] ? b.quotes[0].text : '',
      fix: b.fix,
    }));

  /* 优点：来自 good 字段 */
  const praise = list.map((r) => ({ who: r.reviewer, text: String(r.good || '').slice(0, 60) }))
    .filter((x) => x.text.length >= 2).slice(0, 4);

  /* 作品篇幅提醒 */
  const len = String(o.html || '').length;
  const extra = [];
  if (len && len < 1200) {
    extra.push({ topic: '作品篇幅', fix: '当前 HTML 只有约 ' + len + ' 字符，建议补充说明文字、图例或交互，扩充到 1200 字符以上' });
  }

  /* 自检清单 · 完全基于 WorkProfile + 当前课时 kb.kp 动态生成（零硬编码、零串课） */
  function buildSelfCheck() {
    const out = [];
    const flags = profile.qualityFlags;
    if (flags.indexOf('empty_shell') >= 0) {
      out.push({ topic: '作品内容过于单薄', fix: '正文不足 60 字且没有任何示意图：请把本课核心知识点的说明补全（至少 150 字），并至少画一张示意图。' });
    }
    if (flags.indexOf('no_diagram') >= 0) {
      out.push({ topic: '缺少示意图', fix: '没有检测到 SVG/Canvas 示意图：请对照' + (kb && kb.edition ? kb.edition : '教材') + '本节插图，用 SVG 画出示意过程并标注关键要素。' });
    }
    if (flags.indexOf('svg_unlabeled') >= 0) {
      out.push({ topic: '示意图缺少文字标注', fix: '已检测到你画了 SVG，但里面没有任何文字标注：请给每条箭头、曲线或色块补上名称（要素名/过程名）以及图例、单位。' });
    }
    if (flags.indexOf('static_only') >= 0) {
      out.push({ topic: '作品缺少交互', fix: '未检测到滑块、按钮或事件驱动的交互：请加 1 个可调节的滑块（如改变某个变量）或按钮，让原理动起来并实时显示变化结果。' });
    }
    if (profile.chars >= 60 && !/\d/.test(profile.plainText)) {
      out.push({ topic: '缺少可核对的数据', fix: '作品正文里没有出现任何数字：请补上本课涉及的关键数值或比例，并注明来自课本哪一页；页码不确定就写「对照教材本节正文」。' });
    }
    /* 针对 missingKps 逐条生成课本核对项（附 kp.book 与 kp.pit 避坑提醒） */
    profile.missingKps.slice(0, 5).forEach((m) => {
      const kp = kpByK.get(m.k) || { t: m.t, book: m.book, pit: '' };
      const book = kp.book ? ('课本 ' + kp.book) : '教材本节正文与示意图';
      let fix = '对照' + book + '，补上「' + String(kp.t || m.t) + '」的说明或示意图';
      if (kp.pit) fix += '；易错提醒：' + String(kp.pit).replace(/\*\*/g, '').slice(0, 56);
      out.push({ topic: '未涉及：' + String(kp.t || m.t || '').slice(0, 22), fix: fix.slice(0, 200) });
    });
    return out;
  }
  if (!n || !mustFix.length) {
    const sc = buildSelfCheck();
    mustFix = sc.map((c, i) => ({ no: i + 1, topic: c.topic, count: 0, who: n ? 'AI 自检' : '', quote: '', fix: c.fix }));
    if (len && len < 1200) {
      mustFix.push({
        no: mustFix.length + 1, topic: '作品篇幅', count: 0, who: '', quote: '',
        fix: '当前 HTML 只有约 ' + len + ' 字符，建议补充说明文字、图例或交互，扩充到 1200 字符以上',
      });
    }
  }

  /* 总结段：把星级分布说清楚 */
  const summary = [];
  if (n) {
    summary.push('共收到 <b>' + n + '</b> 条真实互评，平均 <b>' + avg + '</b> 分（' + '★'.repeat(Math.max(0, Math.round(avg))) + '☆'.repeat(Math.max(0, 5 - Math.round(avg))) + '）。');
    const parts = dist.map((c, i) => (c ? (i + 1) + ' 分 ' + c + ' 人' : '')).filter(Boolean);
    if (parts.length) summary.push('星级分布：' + parts.join(' · ') + '。');
  }
  /* 知识覆盖自检（来自 WorkProfile，不与任何课时硬编码绑定） */
  if (kps.length) {
    summary.push('作品知识覆盖自检：已涉及 <b>' + profile.hitKps.length + '/' + kps.length + '</b> 个知识点'
      + (profile.missingKps.length ? '，未涉及：<b>' + profile.missingKps.slice(0, 4).map((x) => String(x.t).slice(0, 18)).join('、') + '</b>。' : '。')
      + (profile.svg.count ? '（SVG 标注 ' + profile.svg.labels.length + ' 条）' : '（无示意图）')
      + '。');
  }
  if (mustFix.length) summary.push(n
    ? '同学集中指出 <b>' + mustFix.length + '</b> 类问题，见下方必改清单。'
    : '还没有同学评价，先按 <b>' + mustFix.length + '</b> 条作品自检项逐条自查修改（收到同学评价后可再改一轮）。');
  if (praise.length) summary.push('同时也肯定了 ' + praise.length + ' 处做得好——修改时别把这些优点改掉。');

  /* 修改建议：每条必改对应一句「怎么改」 */
  const advice = mustFix.map((m) => '针对「' + m.topic + '」：' + m.fix);

  /* 规则引擎也给出一个 1—5 的估分：必改项越少分越高、篇幅过短再扣一点 */
  let ruleScore = mustFix.length ? (5 - mustFix.length * 0.6) : 4.5;
  if (len && len < 1200) ruleScore -= 0.3;
  ruleScore = Math.max(1, Math.min(5, Math.round(ruleScore * 10) / 10));

  return {
    ok: true, avg, count: n, level, head,
    dist, summary, mustFix, extra, praise, advice,
    noteMin: REVISE_NOTE_MIN,
    score: ruleScore, engine: 'rule',
    profile: profileDigest(profile),
  };
}
function peerReviseOf(workId) { return (MEM.peer.revise || {})[workId] || null; }
/* 名单 + 令牌双校验（与 /api/report 一致） */
function peerAuth(d, res) {
  const chk = checkRoster(d.sid, d.student || d.name);
  if (!chk.ok) { sendJson(res, 403, { ok: false, err: chk.reason }); return null; }
  if (!verifyToken(chk.sid, d.tk)) {
    sendJson(res, 403, { ok: false, err: '登录已失效，请回到首页重新登录' });
    return null;
  }
  return chk;
}

/* ═══ 身份兜底 · PEER-AUTH-2026 ═══
   学生第三关要手填姓名，只要与名单差一个字（多空格、错字、用了昵称），
   作品就传不上服务端；第四关又必须有同学作品才能互评 → 学生被彻底卡死。
   令牌 tk 是按学号派生的，验签通过就等于身份已确认，因此：
   ① 令牌有效 + 学号在名单 → 身份成立，一律以「名单登记的姓名」为准；
   ② 学生手填的名字与名单不一致时不再拒绝，而是记下「手填名」供教师核对。
   checkRoster 本身不动（登录、上报等场景仍要严格核对姓名）。 */
function peerAuthLenient(d, res) {
  const sid = norm(d.sid);
  const tk = String(d.tk || '');
  if (!sid) { sendJson(res, 403, { ok: false, err: '请填写学号' }); return null; }
  /* 令牌有效 = 身份已确认：名单里有这个学号就直接放行 */
  if (verifyToken(sid, tk)) {
    const rec = ROSTER.get(sid) || EXTRA.get(sid);
    if (rec) {
      const typed = norm(d.student || d.name);
      const out = { ok: true, cls: rec.cls, sid, name: rec.name, guest: !ROSTER.get(sid) };
      if (typed && typed !== rec.name) {
        out.typedName = typed;
        out.nameFixed = true;
        out.tip = '你填的姓名「' + typed + '」与名单不一致，已按名单姓名「' + rec.name + '」记录。';
      }
      return out;
    }
    /* 在线体验访客（DEMO）与专业版学员：令牌有效即身份成立（数据按 g_ / p_ 前缀各自隔离） */
    if (DEMO_MODE && isGuestSid(sid)) {
      return { ok: true, cls: '在线体验', sid, name: '体验访客', guest: true };
    }
    if (isProSid(sid) && PRO_STORE.users[sid] && (!PRO_STORE.users[sid].planUntil || PRO_STORE.users[sid].planUntil > Date.now())) {
      return { ok: true, cls: '专业版', sid, name: PRO_STORE.users[sid].name || '专业版学员', guest: false, pro: true };
    }
    sendJson(res, 403, { ok: false, err: '学号不在名单中，请向老师申请加入' });
    return null;
  }
  /* 令牌无效：退回严格校验，把真实原因告诉学生 */
  return peerAuth(d, res);
}

function computeSummary(now) {
  /* 通关榜只排一次，建「课时|学号」索引供进度表查班内名次（原来每个学生都重排一遍 = O(N²)） */
  const boards = boardList();
  const bIndex = new Map();
  boards.forEach((b) => {
    const bk = String(b.lesson || '') + '|' + norm(b.sid);
    if (!bIndex.has(bk)) bIndex.set(bk, b);
  });
  const list = Object.values(MEM.progress).map((r) => {
    const done = GATE_KEYS.filter((k) => r.gates && r.gates[k]).length;
    const last = r.lastSeen || 0;
    /* 班内名次：按学生自己的班级查（r.cls 来自名单校验，不可伪造） */
    const row = bIndex.get(String(r.lesson || '') + '|' + norm(r.sid)) || null;
    return {
      sid: r.sid, name: r.name, cls: r.cls || '', guest: !!r.guest,
      lesson: r.lesson || '', lessonTitle: r.lessonTitle || '',
      gates: r.gates || {}, done,
      score: r.score == null ? null : r.score,
      current: r.current || '', elapsed: r.elapsed || 0,
      wrongs: r.wrongs || 0,
      online: now - last < OFFLINE_MS,
      lastSeen: last,
      tier: row ? row.tier : null,
      tierName: row ? row.tierName : '',
      rank: row ? row.rank : 0,
      rankAll: row ? row.rankAll : 0,
      clsTotal: row ? row.clsTotal : 0,
      /* 双轨名次：掌握度榜（推荐）与敏捷用时榜同时透出 */
      mastery: row ? row.mastery : null,
      masteryRank: row ? row.masteryRank : 0,
      masteryTier: row ? row.masteryTier : null,
      masteryTierName: row ? row.masteryTierName : '',
      speedRank: row ? row.speedRank : 0,
      speedTier: row ? row.speedTier : null,
      speedTierName: row ? row.speedTierName : '',
    };
  }).sort((a, b) => (b.online - a.online) || (b.done - a.done) || (b.lastSeen - a.lastSeen));

  const stat = {
    total: list.length,
    online: list.filter((x) => x.online).length,
    students: new Set(list.map((x) => norm(x.sid)).filter(Boolean)).size,
    done5: list.filter((x) => x.done >= 5).length,
    avgDone: list.length ? +(list.reduce((s, x) => s + x.done, 0) / list.length).toFixed(2) : 0,
    clearedRecords: boards.length,
    clearedStudents: new Set(boards.map((x) => x.sid)).size,
    gold: boards.filter((x) => x.tier === 'gold').length,
    masteryGold: boards.filter((x) => x.masteryTier === 'gold').length,
    avgMastery: boards.length ? +(boards.reduce((s, x) => s + (Number(x.mastery) || 0), 0) / boards.length).toFixed(1) : 0,
    peerWorks: Object.keys(MEM.peer.works || {}).length,
    peerReviews: Object.keys(MEM.peer.reviews || {}).length,
    peerBadges: Object.keys(MEM.peer.badges || {}).length,
    peerRevise: Object.keys(MEM.peer.revise || {}).length,
  };
  const byLesson = {};
  Object.values(MEM.peer.works || {}).forEach((w) => {
    const key = String(w.lesson || '');
    if (!key) return;
    if (!byLesson[key]) byLesson[key] = peerTopList(key, 10);
  });
  /* 作品互评分班榜（教师端按班查看）：按「课时|班级」复合键归档，
     原来只按班级建键，后遍历到的课时会把前面课时的榜整个覆盖掉 */
  const peerTopByCls = {};
  const peerClsSeen = new Set();
  Object.values(MEM.peer.works || {}).forEach((w) => {
    const c = normCls(w.cls);
    if (!c) return;
    const l = String(w.lesson || '');
    const key = l + '|' + c;
    if (peerClsSeen.has(key)) return;
    peerClsSeen.add(key);
    peerTopByCls[key] = peerTopList(l, 10, w.cls);
  });
  /* 通关榜分班（教师端参考） */
  const boardByCls = {};
  boards.forEach((r) => {
    const c = normCls(r.cls);
    (boardByCls[c] = boardByCls[c] || []).push({ sid: r.sid, name: r.name, lesson: r.lesson, lessonTitle: r.lessonTitle, rank: r.rank, sec: r.sec, tierName: r.tierName,
      mastery: r.mastery, masteryRank: r.masteryRank, masteryTierName: r.masteryTierName, speedRank: r.speedRank });
  });
  /* ── 全班迷思概念雷达（MISCONCEPTION-RADAR-2026）──
     按「课时 × 班级 × 迷思点(kpId)」聚合：受影响人数 count、占该课该班参与人数比例 ratio、
     教材页码 book、脱敏典型原话 samples（1—2 条）、课堂即时干预建议 advice。按 count 降序。 */
  const mcLessonTitle = {};
  try { lessonList().forEach((l) => { mcLessonTitle[l.no] = l.title; }); } catch (e) {}
  const mcParticipants = new Map(); /* lesson|cls -> Set(sid) */
  const partKey = (lesson, cls) => String(lesson || '') + '|' + String(cls || '未分班');
  const addPart = (lesson, cls, sid) => {
    if (!lesson || !sid) return;
    const k = partKey(lesson, cls || '未分班');
    if (!mcParticipants.has(k)) mcParticipants.set(k, new Set());
    mcParticipants.get(k).add(norm(sid));
  };
  Object.values(MEM.progress || {}).forEach((r) => { if (r) addPart(normLesson(r.lesson || ''), r.cls || '未分班', r.sid); });
  Object.values(MEM.misconceptions || {}).forEach((m) => { if (m) addPart(m.lesson, m.cls || '未分班', m.sid); });
  const mcAgg = new Map();
  Object.values(MEM.misconceptions || {}).forEach((m) => {
    if (!m || !m.lesson) return;
    const lesson = String(m.lesson || ''); const cls = m.cls || '未分班';
    const k = lesson + '|' + cls + '|' + String(m.kpId || m.label || '');
    let g = mcAgg.get(k);
    if (!g) {
      g = { lesson, cls, kpId: String(m.kpId || ''), label: String(m.label || ''), book: String(m.book || ''), advice: String(m.advice || ''),
        students: [], samples: [], _sids: new Set(), count: 0, ts: 0 };
      mcAgg.set(k, g);
    }
    if ((m.ts || 0) > g.ts) g.ts = m.ts || 0;
    if (m.label && !g.label) g.label = m.label;
    if (m.book && !g.book) g.book = m.book;
    if (m.advice) g.advice = m.advice;
    if (m.sid && !g._sids.has(m.sid)) {
      g._sids.add(m.sid); g.count++;
      g.students.push({ sid: m.sid, name: m.name || '', cls: m.cls || cls });
      if (m.snippet && g.samples.length < 2 && g.samples.indexOf(m.snippet) < 0) g.samples.push(m.snippet);
    } else if (m.snippet && g.samples.length < 2 && g.samples.indexOf(m.snippet) < 0) g.samples.push(m.snippet);
  });
  const misconceptions = Array.from(mcAgg.values()).map((g) => {
    const part = mcParticipants.get(partKey(g.lesson, g.cls));
    const participants = Math.max(part ? part.size : 0, g.count);
    const total = participants || 1;
    const ratio = g.count / total;
    let kp = null;
    try { const kb = loadLessonKnowledge(g.lesson); kp = kb ? kb.kp.find((x) => x.k === g.kpId) : null; } catch (e) {}
    return {
      lesson: g.lesson, lessonTitle: mcLessonTitle[g.lesson] || g.lesson, cls: g.cls,
      kpId: g.kpId, label: g.label || g.kpId, book: g.book || (kp && kp.book) || '',
      advice: g.advice || adviceFromKp(kp),
      count: g.count, participants, ratio: Math.round(ratio * 1000) / 1000, ratioPct: Math.round(ratio * 1000) / 10,
      students: g.students.slice().sort((a, b) => String(a.name).localeCompare(String(b.name), 'zh-CN')),
      samples: g.samples.slice(0, 2), ts: g.ts,
    };
  }).sort((a, b) => (b.count - a.count) || (b.ratio - a.ratio));
  stat.misconceptionCount = Object.keys(MEM.misconceptions || {}).length;
  stat.coachSessions = Object.keys(MEM.coach_sessions || {}).length;

  return {
    stat, list, board: boards,
    misconceptions,
    peerTop: peerTopList('', 10), peerTopByLesson: byLesson, peerTopByCls,
    boardByCls,
    peerBadges: Object.values(MEM.peer.badges || {}),
    peerRevise: Object.values(MEM.peer.revise || {}).map((r) => ({
      sid: r.sid, name: r.name, cls: r.cls || '', lesson: r.lesson, round: r.round,
      note: r.note, basedOn: r.basedOn, basedAvg: r.basedAvg,
      size: r.htmlSize != null ? r.htmlSize : htmlBytes(readWorkHtml(r)), ts: r.ts,
    })),
    examPapers: EXAM_LIST.map((e) => {
      const paper = examPaper(e.id);
      const all = examRankList(e.id, '');
      const byCls = {};
      all.forEach((r) => {
        const c = normCls(r.cls);
        if (!byCls[c]) byCls[c] = { cls: c, total: 0, pass: 0, sum: 0, max: 0 };
        byCls[c].total++; byCls[c].sum += r.score || 0;
        if (r.passed) byCls[c].pass++;
        if ((r.score || 0) > (byCls[c].max || 0)) byCls[c].max = r.score || 0;
      });
      const rows = all.map((r) => ({
        ...r, paperTitle: e.title,
      }));
      const full = paper
        ? paper.choice.length * (paper.choicePoint || 4) +
          ((paper.big && paper.big.parts) || []).reduce((s, x) => s + (x.score || 0), 0)
        : 100;
      return {
        id: e.id, title: e.title, chapter: e.chapter, full, pass: EXAM_PASS,
        total: all.length,
        passN: all.filter((r) => r.passed).length,
        avg: all.length ? Math.round(all.reduce((s, r) => s + (r.score || 0), 0) / all.length * 10) / 10 : 0,
        maxScore: all.reduce((m, r) => Math.max(m, r.score || 0), 0),
        classes: Object.values(byCls).map((x) => ({
          ...x, avg: x.total ? Math.round(x.sum / x.total * 10) / 10 : 0,
        })),
        rows,
      };
    }),
    ts: now,
  };
}

/* 看板快照缓存：2 秒内复用（SSE 每 10 秒 tick、多教师端同时轮询都不重算）；
   任何写接口（saveStore）把 summaryDirty 置 true 立即失效。 */
function summarize() {
  const now = Date.now();
  if (!summaryDirty && summaryCache && (now - summaryCache.ts) < 2000) return summaryCache.data;
  const data = computeSummary(now);
  summaryCache = { ts: now, data };
  summaryDirty = false;
  return data;
}

const clients = new Set();
function broadcast(event, data) {
  const payload = `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
  for (const res of clients) {
    try { res.write(payload); } catch (e) { clients.delete(res); }
  }
}

function mine(sid) {
  const s = norm(sid);
  const rec = ROSTER.get(s) || EXTRA.get(s);
  const myCls = rec ? rec.cls : '';
  const rows = Object.values(MEM.progress).filter((r) => norm(r.sid) === s);
  return rows.map((r) => {
    /* 班内名次：本人所在班级内 */
    const row = boardRowOf(s, r.lesson, r.cls || myCls);
    return {
      lesson: r.lesson, lessonTitle: r.lessonTitle,
      gates: r.gates || {}, done: GATE_KEYS.filter((k) => r.gates && r.gates[k]).length,
      score: r.score == null ? null : r.score,
      lastSeen: r.lastSeen,
      rank: row ? row.rank : 0, rankAll: row ? row.rankAll : 0,
      clsTotal: row ? row.clsTotal : 0,
      cls: row ? row.cls : (r.cls || myCls),
      tier: row ? row.tier : null, tierName: row ? row.tierName : '',
      /* 双轨评价：掌握度榜（推荐）与敏捷用时榜字段一并返回（首页可切换） */
      mastery: row ? row.mastery : null,
      masteryRank: row ? row.masteryRank : 0,
      masteryTier: row ? row.masteryTier : null,
      masteryTierName: row ? row.masteryTierName : '',
      speedRank: row ? row.speedRank : 0,
      speedTier: row ? row.speedTier : null,
      speedTierName: row ? row.speedTierName : '',
    };
  });
}

/* ═══════════════ 课时清单 ═══════════════ */
function lessonList() {
  let dirs = [];
  try { dirs = fs.readdirSync(LESSON_DIR); } catch (e) { return []; }
  return dirs.filter((d) => /^(\d+\.\d+|R\d+)\b/.test(d)).sort((a, b) => {
    /* 排序：数字课时在前，复习站（R1—R5）在后 */
    const ai = a.match(/^(\d+\.\d+|R\d+)/)[1], bi = b.match(/^(\d+\.\d+|R\d+)/)[1];
    if (ai.startsWith('R') !== bi.startsWith('R')) return ai.startsWith('R') ? 1 : -1;
    return ai.localeCompare(bi, 'zh-CN');
  }).map((d) => {
    const m = d.match(/^(\d+\.\d+|R\d+)\s*(.*)$/);
    let file = '';
    try {
      file = fs.readdirSync(path.join(LESSON_DIR, d)).filter((f) => f.endsWith('.html'))[0] || '';
    } catch (e) { /* ignore */ }
    return {
      no: m ? m[1] : d,
      title: m && m[2] ? m[2] : d,
      dir: d,
      url: '/lessons/' + encodeURIComponent(d) + '/' + encodeURIComponent(file),
    };
  }).filter((x) => x.url.indexOf('.html') > 0);
}

/* ═══════════════ 教师后台：课时内容总览（内容库读取） ═══════════════
   目标：让教师在一个页面里逐课时、逐关卡、逐题看到"学生实际看到的内容"，
   含材料、配图、选项、正确答案与解析。答案只走口令校验后的接口，不落静态文件引用。 */
const ADMIN_MAIN_SKIP = new Set(['badges.json', 'g1_dialogue.json']);
const ADMIN_CACHE = new Map(); /* dir -> { stamp, main, dialogue, badges } */

function lessonContentDirOf(dir) {
  return path.join(LESSON_DIR, dir, 'content');
}

/* 主内容文件名（各个课时命名不同：u33/t61/rev1 …），排除 badges 与 g1_dialogue */
function adminMainFileName(dir) {
  const d = lessonContentDirOf(dir);
  let fs2 = [];
  try { fs2 = fs.readdirSync(d); } catch (e) { return ''; }
  const cand = fs2.filter((f) => /\.json$/i.test(f) && !/\.bak/i.test(f) && !ADMIN_MAIN_SKIP.has(f));
  if (!cand.length) return '';
  /* 有多个时优先取体积最大者（主内容库总是最大） */
  cand.sort((a, b) => {
    try { return fs.statSync(path.join(d, b)).size - fs.statSync(path.join(d, a)).size; }
    catch (e) { return 0; }
  });
  return cand[0];
}

function readJsonFile(p) {
  return JSON.parse(fs.readFileSync(p, 'utf8'));
}

function adminLessonData(dir) {
  const d = lessonContentDirOf(dir);
  const mainFile = adminMainFileName(dir);
  const want = [mainFile, 'g1_dialogue.json', 'badges.json'].filter(Boolean);
  let stamp = '';
  for (const f of want) {
    try { const st = fs.statSync(path.join(d, f)); stamp += f + ':' + st.size + ':' + st.mtimeMs + ';'; }
    catch (e) { stamp += f + ':0;'; }
  }
  const hit = ADMIN_CACHE.get(dir);
  if (hit && hit.stamp === stamp) return hit.data;
  const data = { mainFile, main: {}, dialogue: {}, badges: {}, files: [] };
  for (const f of want) {
    const p = path.join(d, f);
    if (!fs.existsSync(p)) continue;
    try {
      const j = readJsonFile(p);
      if (f === mainFile) data.main = j;
      else if (f === 'g1_dialogue.json') data.dialogue = j;
      else if (f === 'badges.json') data.badges = j;
    } catch (e) {
      data.broken = (data.broken || []).concat(f + '：' + e.message);
    }
  }
  try {
    data.files = fs.readdirSync(d).filter((f) => /\.json$/i.test(f) && !/\.bak/i.test(f)).map((f) => {
      const st = fs.statSync(path.join(d, f));
      return { name: f, size: st.size, mtime: st.mtimeMs };
    });
  } catch (e) { /* ignore */ }
  ADMIN_CACHE.set(dir, { stamp, data });
  return data;
}

function adminCounts(main, dialogue) {
  const n = (x) => (Array.isArray(x) ? x.length : 0);
  const m = main || {};
  return {
    l1: n(m.l1), l2: n(m.l2), l5: n(m.l5), redo: n(m.redo),
    examRedo: m.examRedo ? Object.keys(m.examRedo).length : 0,
    kp: n(m.kp), nodes: n((dialogue || {}).nodes), groups: n(m.l5groups),
  };
}

function adminCatalog() {
  return lessonList().map((one) => {
    let data;
    try { data = adminLessonData(one.dir); } catch (e) { data = { main: {}, dialogue: {} }; }
    const mainFile = data.mainFile || '';
    let size = 0, mtime = 0;
    try {
      const st = fs.statSync(path.join(lessonContentDirOf(one.dir), mainFile));
      size = st.size; mtime = st.mtimeMs;
    } catch (e) { /* ignore */ }
    return {
      no: one.no, title: one.title, dir: one.dir, url: one.url,
      mainFile, size, mtime,
      counts: adminCounts(data.main, data.dialogue),
      book: (data.main.meta || {}).book || '',
      g5Title: (data.main.meta || {}).g5Title || '',
    };
  });
}

/* 课时标识归一：目录名 / 课时号 / 标题 → 统一的课时号（3.1、R1 …）
   互评作品按课时号归档，教师端也按课时号筛选，两边必须对得上 */
function normLesson(lesson) {
  const s = String(lesson || '').trim();
  if (!s) return '';
  const list = lessonList();
  for (const l of list) {
    if (s === l.no || s === l.dir || s === l.title) return l.no;
    if (s.indexOf(l.no + ' ') === 0) return l.no;
  }
  const m = s.match(/^(\d+\.\d+|R\d+)\b/);
  return m ? m[1] : s;
}

/* ═══════════════ 课时页身份绑定注入 ═══════════════ */
const IDENTITY_SCRIPT = `
<script>
/* ═══ 身份绑定 · ONLINE-IDENTITY-2026 ═══
   进入公网课时站必须携带登录身份；换人登录时自动切换该生存档，避免串号。 */
(function () {
  try {
    if (location.protocol !== 'http:' && location.protocol !== 'https:') return;
    var q = new URLSearchParams(location.search || '');
    var sid = (q.get('sid') || '').trim();
    var name = (q.get('name') || '').trim();
    var tk = (q.get('tk') || '').trim();
    var path = location.pathname;
    if (!sid || !name) {
      try {
        var saved = JSON.parse(localStorage.getItem('ZZ_IDENTITY') || 'null');
        if (saved && saved.sid) { sid = saved.sid; name = saved.name || ''; tk = saved.tk || ''; }
      } catch (e) {}
    }
    /* 链接只带 sid+name（没带 tk）时，绝不能把本机已登录的令牌盖成空字符串：
       一盖就把互评接口变成 403「登录已失效」，学生第三关作品永远交不上去。
       同一学号已有令牌 → 直接沿用。 */
    var prevId = null;
    try { prevId = JSON.parse(localStorage.getItem('ZZ_IDENTITY') || 'null'); } catch (e) {}
    if (!tk && prevId && String(prevId.sid || '') === String(sid || '') && prevId.tk) tk = prevId.tk;
    if (sid && name && (tk || !prevId || String(prevId.sid || '') !== String(sid))) {
      try { localStorage.setItem('ZZ_IDENTITY', JSON.stringify({ sid: sid, name: name, tk: tk })); } catch (e) {}
    }
    /* 尽早挂出登录令牌：上报器可能在 owner 切换、页面重载之前就发出第一包 */
    try { window.HUB_TOKEN = tk || window.HUB_TOKEN || ''; } catch (e) {}
    /* 令牌擦除 · TOKEN-SCRUB-2026：身份已写入 localStorage 与 window.HUB_TOKEN，
       立刻把地址栏里的 tk 参数去掉（保留 sid / name 等），防止截图、历史记录、转发链接泄露令牌 */
    try {
      if (location.search && /[?&]tk=/.test(location.search)) {
        var u2 = new URL(location.href);
        u2.searchParams.delete('tk');
        history.replaceState(null, '', u2.pathname + (u2.search || '') + (u2.hash || ''));
      }
    } catch (e) {}
    if (!sid || !name) {
      if (location.search.indexOf('sid=') < 0) {
        location.replace('/?back=' + encodeURIComponent(path));
      }
      return;
    }
    if (typeof KEY === 'undefined' || typeof S === 'undefined') return;

    var ownerKey = KEY + '|owner';
    var prevOwner = localStorage.getItem(ownerKey) || '';
    var archive = KEY + '|@' + sid;
    if (prevOwner && prevOwner !== sid) {
      try {
        var cur = localStorage.getItem(KEY);
        if (cur) localStorage.setItem(KEY + '|@' + prevOwner, cur);
        localStorage.removeItem(KEY);
      } catch (e) {}
    }
    var mineRaw = null;
    try { mineRaw = localStorage.getItem(archive); } catch (e) {}
    if (mineRaw && prevOwner !== sid) {
      localStorage.setItem(KEY, mineRaw);
      localStorage.setItem(ownerKey, sid);
      location.reload();
      return;
    }
    if (prevOwner !== sid) {
      localStorage.setItem(ownerKey, sid);
      if (!mineRaw) { localStorage.removeItem(KEY); location.reload(); return; }
    }
    var patched = false;
    if (S.sid !== sid) { S.sid = sid; patched = true; }
    if (S.student !== name) { S.student = name; patched = true; }
    try {
      S.g3 = S.g3 || {};
      if (!S.g3.name) { S.g3.name = name; patched = true; }
    } catch (e) {}
    try { if (typeof window.HUB_TOKEN === 'undefined') window.HUB_TOKEN = tk || ''; } catch (e) {}
    if (patched && typeof save === 'function') save();
    /* 每次存档都同步一份到本人归档：换人登录再回来时，恢复的是最新进度而不是旧档
       （否则学生在校电脑上 sequential 用机，回来后第三关「已提交」状态会丢） */
    try {
      if (typeof save === 'function' && !save.__zzMirror) {
        var _zzSave = save;
        save = function () {
          _zzSave.apply(null, arguments);
          try {
            var cur = localStorage.getItem(KEY);
            if (cur && S && S.sid) localStorage.setItem(KEY + '|@' + S.sid, cur);
          } catch (e) {}
        };
        save.__zzMirror = true;
      }
    } catch (e) {}
  } catch (e) {}
})();
</script>
</body>`;

/* ═══════════════ 通关成就卡 · 保存成就 + 继续学习其他课时 ═══════════════ */
const ACHIEVE_SCRIPT = `
<script>
/* ═══ 通关成就卡 · ACHIEVE-CARD-2026 ═══
   第五关达标后弹出：①展示并确认成就已保存（本机 + 教师端）②一键继续学习其他课时 */
(function () {
  if (document.getElementById('achieveCardOn')) return;
  var mark = document.createElement('div');
  mark.id = 'achieveCardOn';
  mark.style.display = 'none';
  document.body.appendChild(mark);

  function q(n) {
    try { var m = new RegExp('[?&]' + n + '=([^&]*)').exec(location.search || ''); return m ? decodeURIComponent(m[1]) : ''; }
    catch (e) { return ''; }
  }
  function ident() {
    var sid = q('sid') || '', name = q('name') || '', tk = q('tk') || '';
    try {
      var s = JSON.parse(localStorage.getItem('ZZ_IDENTITY') || 'null');
      if (s && s.sid) { sid = sid || s.sid; name = name || (s.name || ''); tk = tk || (s.tk || ''); }
    } catch (e) {}
    try { if (typeof S !== 'undefined' && S) { sid = sid || (S.sid || ''); name = name || (S.student || ''); } } catch (e) {}
    return { sid: String(sid || '').trim(), name: String(name || '').trim(), tk: String(tk || '').trim() };
  }
  function lessonOf() { return (window.LESSON_NO || '') || ''; }
  function done() {
    try { return !!(typeof S !== 'undefined' && S && S.gateDone && S.gateDone.g5); } catch (e) { return false; }
  }
  function sec() {
    try { return Math.round((S.finalSec != null ? S.finalSec : (S.activeSec || 0))); } catch (e) { return 0; }
  }
  function fmt(s) {
    s = Number(s) || 0;
    var h = Math.floor(s / 3600), m = Math.floor((s % 3600) / 60), x = s % 60;
    return (h ? h + '时' : '') + m + '分' + String(x).padStart(2, '0') + '秒';
  }
  function id() {
    var i = ident();
    return { sid: i.sid, name: i.name, tk: i.tk };
  }

  var css = document.createElement('style');
  css.textContent = [
    '#zzAchieve{position:fixed;right:18px;bottom:18px;z-index:99999;width:min(360px,calc(100vw - 36px));',
    'background:#fff;border-radius:16px;box-shadow:0 12px 40px rgba(0,0,0,.22);border:1px solid #e6ecf5;',
    'padding:16px 18px;font-family:system-ui,"Microsoft YaHei",sans-serif;color:#16233a}',
    '#zzAchieve h4{margin:0 0 6px;font-size:16px;display:flex;align-items:center;gap:6px}',
    '#zzAchieve .zzsub{font-size:12.5px;color:#5b6b82;line-height:1.7;margin:6px 0 10px}',
    '#zzAchieve .zzsave{font-size:12px;color:#0a7a4b;background:#e8f8f0;border-radius:8px;padding:6px 8px;margin:8px 0}',
    '#zzAchieve .zzwarn{font-size:12px;color:#8a5a00;background:#fff5e0;border-radius:8px;padding:6px 8px;margin:8px 0}',
    '#zzAchieve .zzbtns{display:flex;flex-direction:column;gap:8px;margin-top:10px}',
    '#zzAchieve a,#zzAchieve button{display:block;text-align:center;text-decoration:none;border:0;cursor:pointer;',
    'font-size:13.5px;padding:9px 12px;border-radius:10px;font-family:inherit}',
    '#zzAchieve .zznext{background:#0b3f7a;color:#fff}',
    '#zzAchieve .zzportal{background:#eef3fa;color:#0b3f7a}',
    '#zzAchieve .zzclose{background:transparent;color:#8a97a8;font-size:12px;padding:4px}',
    '#zzAchieve .zzmedal{font-weight:700;color:#b8860b}'
  ].join('');
  document.head.appendChild(css);

  var box = null, nextUrl = '', busy = false;

  function loadNext(cb) {
    var i = id();
    fetch('/api/lessons').then(function (r) { return r.json(); }).then(function (j) {
      var list = (j && j.list) || [];
      var cur = String(lessonOf() || '');
      var k = -1;
      /* 课时标识可能是目录名（3.1 大气的组成与垂直分层）也可能是课时号（3.1），两种都认 */
      list.forEach(function (l, idx) {
        if (k >= 0) return;
        if (l.no === cur || l.dir === cur || l.title === cur) k = idx;
        else if (cur.indexOf(l.no + ' ') === 0) k = idx;
      });
      var nx = (k >= 0 && k + 1 < list.length) ? list[k + 1] : null;
      if (!nx) { cb(''); return; }
      cb(nx.url + '?sid=' + encodeURIComponent(i.sid) + '&name=' + encodeURIComponent(i.name) + '&tk=' + encodeURIComponent(i.tk));
    }).catch(function () { cb(''); });
  }

  function show() {
    if (box) return;
    box = document.createElement('div');
    box.id = 'zzAchieve';
    box.innerHTML = '<h4>🎉 已通关！</h4>'
      + '<div class="zzsub">正在读取你的成就…</div>';
    document.body.appendChild(box);

    var i = id();
    var lesson = String(lessonOf() || '');
    var shortNo = lesson.split(' ')[0];
    /* 教师端存的课时标识可能是目录名也可能是课时号，两种都查一遍 */
    function ask(L) {
      return fetch('/api/award?sid=' + encodeURIComponent(i.sid) + '&name=' + encodeURIComponent(i.name)
        + '&lesson=' + encodeURIComponent(L)).then(function (r) { return r.json(); }).catch(function () { return null; });
    }
    Promise.all([
      ask(lesson).then(function (a) { return (a && a.awarded) ? a : (shortNo && shortNo !== lesson ? ask(shortNo) : a); }),
      new Promise(function (res) { loadNext(res); }),
    ]).then(function (arr) {
      var a = arr[0];
      nextUrl = arr[1] || '';
      var sub = '';
      var save = '';
      if (a && a.ok && a.awarded) {
        sub = '<span class="zzmedal">' + (a.tierName || '徽章') + '</span> · <b>' + (a.cls || '本班') + '</b> 第 ' + (a.rank || 0) + ' 名'
          + '（共 ' + (a.clsTotal || 0) + ' 人）'
          + '<br>用时 ' + fmt(a.sec) + ' · 通关测 ' + (a.score == null ? '—' : a.score) + ' 分';
        save = '<div class="zzsave">✅ 成就已保存：本机存档 + 教师端名单（可回课时门户查看全部徽章）</div>';
      } else {
        sub = '用时 ' + fmt(sec()) + '。成就已写入本机存档。';
        save = '<div class="zzwarn">⚠️ 教师端尚未确认收到本次通关，请保持网络畅通，系统会自动补传。</div>';
      }
      var btns = '';
      if (nextUrl) btns += '<a class="zznext" href="' + nextUrl + '">继续学习下一课时 →</a>';
      else btns += '<div class="zzsave">🏁 全部课时已学完，可回门户复习或重做</div>';
      btns += '<a class="zzportal" href="/">回到课时门户，选其他课时</a>';
      btns += '<button class="zzclose" type="button">收起</button>';
      box.innerHTML = '<h4>🎉 通关！</h4><div class="zzsub">' + sub + '</div>' + save
        + '<div class="zzbtns">' + btns + '</div>';
      var c = box.querySelector('.zzclose');
      if (c) c.onclick = function () { box.style.display = 'none'; };
    });
  }

  setInterval(function () {
    if (busy) return;
    if (!done()) return;
    busy = true;
    try { show(); } catch (e) {}
  }, 1500);
})();
</script>`;

const pageCache = new Map();
/* 缓存按「文件 mtime + size」失效：改了 index.html / content 后不用重启服务 */
function cacheStamp(abs) {
  try { const st = fs.statSync(abs); return st.mtimeMs + ':' + st.size; } catch (e) { return '0'; }
}
function lessonNoOf(abs) {
  const rel = path.relative(LESSON_DIR, abs);
  const first = rel.split(/[\\/]/).find(Boolean) || '';
  return first;
}
function readLessonPage(abs) {
  const stamp = cacheStamp(abs);
  const hit = pageCache.get(abs);
  if (hit && hit.stamp === stamp) return hit.html;
  const lessonNo = lessonNoOf(abs);
  let html = fs.readFileSync(abs, 'utf8');

  /* 关键：内联数据块里可能含有学生样例作品的 </body> / </head> / <!DOCTYPE> 片段，
     任何注入都必须在「内联数据块之后」进行，否则会把 JSON 字符串插碎 → 整页白屏报错。 */
  const anchor = inlineDataEnd(html);
  let head = html.slice(0, anchor);
  let tail = html.slice(anchor);

  /* ① 课时标识：插在最后一个 </head> 之前（head 段内，不会碰到内联数据） */
  /* 注意顺序：必须先设置 window.__DEMO_SERVER__，再加载 auth_boot.js（它同步执行，读取该标记决定是否启用） */
  const headTag = `${DEMO_MODE ? '<script>window.__DEMO_SERVER__=1;</script>' : ''}<script src="/auth_boot.js"></script><script>window.LESSON_NO=${JSON.stringify(lessonNo)};</script>`;
  /* 真正的 </head> 一定是文档里第一处；内联数据里若混进学生作品的 </head>，都排在它后面 */
  const he = head.toLowerCase().indexOf('</head>');
  if (he >= 0) head = head.slice(0, he) + headTag + '\n' + head.slice(he);
  else head = headTag + '\n' + head;

  /* ② 身份绑定脚本：插在最后一个 </body> 之前 */
  const idScript = IDENTITY_SCRIPT.replace(/<\/body>\s*$/i, '');
  const be = tail.toLowerCase().lastIndexOf('</body>');
  if (be >= 0) tail = tail.slice(0, be) + idScript + ACHIEVE_SCRIPT + tail.slice(be);
  else tail += idScript + ACHIEVE_SCRIPT;

  /* ③ 授章上报同样以服务端认定的课时标识为准（只改内联数据之后的脚本段） */
  tail = tail.split('(D && D.meta && D.meta.no) ? D.meta.no : UID')
             .join('(window.LESSON_NO || ((D && D.meta && D.meta.no) ? D.meta.no : UID))');
  tail = tail.split('(D && D.meta && D.meta.title) ? D.meta.title : UID')
             .join('(window.LESSON_NO || ((D && D.meta && D.meta.title) ? D.meta.title : UID))');
  /* ④ 上报时附带登录令牌 + 服务端认定的课时标识 */
  tail = tail.replace(
    "var url = base + '/api/report';",
    "var url = base + '/api/report';\n" +
    "      try { if (payload && typeof payload === 'object') {\n" +
    "        var _tk = window.HUB_TOKEN || '';\n" +
    "        if (!_tk) { try { _tk = (JSON.parse(localStorage.getItem('ZZ_IDENTITY') || 'null') || {}).tk || ''; } catch (e) {} }\n" +
    "        if (_tk) payload.tk = _tk;\n" +
    "        if (!payload.lesson && window.LESSON_NO) payload.lesson = window.LESSON_NO;\n" +
    "        if (payload.lesson === 'undefined') payload.lesson = window.LESSON_NO || '';\n" +
    "        if (!payload.lessonTitle) payload.lessonTitle = window.LESSON_NO || '';\n" +
    "      } } catch (e) {}"
  );

  html = head + tail;
  pageCache.set(abs, { stamp: cacheStamp(abs), html });
  return html;
}

/* 内联数据块（window.__U31_* 那一整段 <script>）结束的位置 */
function inlineDataEnd(html) {
  const keys = ['window.__U31_BADGES__', 'window.__U31_CONTENT__', 'window.__U31_DIALOGUE__'];
  let at = -1;
  keys.forEach((k) => { const i = html.lastIndexOf(k); if (i > at) at = i; });
  if (at < 0) return 0;
  const e = html.indexOf('</script>', at);
  return e < 0 ? 0 : e + '</script>'.length;
}

/* ═══════════════ HTTP ═══════════════ */
function send(res, code, body, type) {
  const buf = Buffer.isBuffer(body) ? body : Buffer.from(String(body), 'utf8');
  res.writeHead(code, {
    'Content-Type': type || 'text/plain; charset=utf-8',
    'Cache-Control': 'no-store',
    /* ⚠️ 必须显式给 Content-Length（2026-10-29）。
       不写的话 Node 走 chunked，经反向代理/内网穿透（serveo、localhost.run 等）时
       大页面会被截断——3.3 课时页 273KB 只能收到 217KB，学生端直接白屏/半页。 */
    'Content-Length': buf.length,
  });
  res.end(buf);
}
function sendJson(res, code, obj) {
  send(res, code, JSON.stringify(obj), MIME['.json']);
}

/* 带 gzip 的静态发送（2026-10-29）
   3.3 课时页内联三份 JSON 后 273KB，经内网穿透/弱网时容易被截断；
   gzip 后约 70—90KB，学生端首屏也快得多。只在客户端声明支持时才压。 */
function sendSmart(req, res, code, body, type) {
  const buf = Buffer.isBuffer(body) ? body : Buffer.from(String(body), 'utf8');
  const t = String(type || '');
  const compressible = /^(text\/|application\/(json|javascript))/.test(t) || /^image\/svg/.test(t);
  const accept = String((req && req.headers && req.headers['accept-encoding']) || '');
  if (compressible && buf.length > 2048 && /\bgzip\b/.test(accept)) {
    const gz = zlib.gzipSync(buf, { level: 6 });
    res.writeHead(code, {
      'Content-Type': t || 'text/plain; charset=utf-8',
      'Content-Encoding': 'gzip',
      'Vary': 'Accept-Encoding',
      'Content-Length': gz.length,
      'Cache-Control': 'no-store',
    });
    return res.end(gz);
  }
  return send(res, code, buf, t);
}
/* 读请求体 · BODY-READ-2026
   旧实现两个致命问题：
   ① 超过 1MB 就 req.destroy() —— 连接被掐断，浏览器只拿到「Failed to fetch」，
      前端只能猜「服务正在重启」，真实原因（文件太大）永远看不见；
   ② 用字符串 += Buffer 拼接，多字节汉字跨 chunk 会被截断成乱码。
   现在：按 Buffer 收集、超限只「读完丢弃」不掐连接，回一份 413 JSON 讲清
   尺寸与上限，前端照着提示压缩图片即可。 */
function fmtBytes(n) {
  n = Number(n) || 0;
  return n >= 1024 * 1024 ? (n / 1024 / 1024).toFixed(1) + ' MB' : Math.round(n / 1024) + ' KB';
}
function readBody(req, limit) {
  limit = Number(limit) > 0 ? Number(limit) : BODY_LIMIT_DEFAULT;
  return new Promise((resolve) => {
    const chunks = [];
    let size = 0, over = false, settled = false;
    const done = () => {
      if (settled) return;
      settled = true;
      if (over) return resolve({ __tooLarge: true, __bytes: size, __limit: limit });
      try { resolve(JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}')); }
      catch (e) { resolve({ __badJson: true, __raw: Buffer.concat(chunks).toString('utf8').slice(0, 200) }); }
    };
    req.on('data', (c) => {
      size += c.length;
      if (over) return;                       /* 已超限：继续读完，但全部丢弃 */
      if (size > limit) { over = true; chunks.length = 0; return; }
      chunks.push(c);
    });
    req.on('end', done);
    req.on('close', done);
    req.on('error', done);
  });
}
/* 超限统一回执：告诉学生真实体积、上限、以及怎么办 */
function rejectTooLarge(res, d) {
  const over = fmtBytes(d.__bytes), lim = fmtBytes(d.__limit);
  return sendJson(res, 413, {
    ok: false, tooLarge: true,
    err: '文件太大：这份约 ' + over + '，服务器单次上限 ' + lim + '。'
      + '请把 HTML 里的图片换成外链、或压缩图片后重新导出，再提交一次。',
  });
}
/* ═══ 作品打包传输 · WAF-PACK-2026 ═══
   站点前面有腾讯云 WAF：请求体里只要出现 <script> 就被判成攻击，
   直接回它自己的 HTML 拦截页（server: stgw），请求根本到不了应用层。
   学生的作品 HTML 必然含 <script>，于是「提交作品」「提交二次修改稿」都会被拦，
   前端只拿到一页 HTML，只能误报「服务正在重启」。
   解决：前端把 html / note 打包成 base64 放在 pack 字段里（WAF 看不到任何标签），
   服务端在这里解码还原。老前端直接传 html 的请求仍然兼容。 */
function unpackWork(d) {
  if (!d || !d.pack) return d;
  try {
    const o = JSON.parse(Buffer.from(String(d.pack), 'base64').toString('utf8'));
    const out = Object.assign({}, d, o || {});
    delete out.pack;
    return out;
  } catch (e) {
    return Object.assign({}, d, { __packErr: true });
  }
}
function csvCell(v) {
  const s = String(v == null ? '' : v);
  return /[",\n]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s;
}
function fmtDur(s) {
  s = Number(s) || 0;
  const h = Math.floor(s / 3600), m = Math.floor((s % 3600) / 60), ss = s % 60;
  return (h ? h + '时' : '') + m + '分' + String(ss).padStart(2, '0') + '秒';
}

const FAVICON_SVG = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64">'
  + '<circle cx="32" cy="32" r="30" fill="#0b2a4a"/>'
  + '<circle cx="32" cy="32" r="30" fill="none" stroke="#7fd4ff" stroke-width="2"/>'
  + '<ellipse cx="32" cy="32" rx="13" ry="30" fill="none" stroke="#7fd4ff" stroke-width="2"/>'
  + '<path d="M2 32h60" stroke="#7fd4ff" stroke-width="2"/>'
  + '<path d="M8 20h48M8 44h48" stroke="#7fd4ff" stroke-width="1.6" opacity=".65"/>'
  + '</svg>';

/* ═══════════════ 学习智能（P1）：知识点掌握引擎 ═══════════════ */
const KNOWLEDGE = require('./knowledge.js');
try { KNOWLEDGE.buildIndex(LESSON_DIR); } catch (e) { console.warn('[knowledge] 索引构建失败：' + e.message); }

/* P1-2 记录一次复习作答：更新间隔（SM-2 简化）与连胜；返回 { next, streak } */
function recordReview(sid, kp, ok) {
  const key = sid + '|' + kp;
  const prev = MEM.review[key] || { reps: 0, interval: 0, due: 0, right: 0, total: 0 };
  const nxt = KNOWLEDGE.nextInterval(prev.reps || 0, ok);
  const now = Date.now();
  MEM.review[key] = {
    reps: nxt.reps, interval: nxt.interval,
    due: now + nxt.interval * 86400000,
    right: (prev.right || 0) + (ok ? 1 : 0),
    total: (prev.total || 0) + 1,
    lastTs: now, lastOk: ok,
  };
  const sk = sid + '|__streak';
  const s = MEM.review[sk] || { days: 0, best: 0, lastDay: '' };
  const today = KNOWLEDGE.dayKey(now);
  if (s.lastDay !== today) {
    const y = KNOWLEDGE.dayKey(now - 86400000);
    s.days = (s.lastDay === y) ? (s.days || 0) + 1 : 1;
    s.lastDay = today;
    s.best = Math.max(s.best || 0, s.days);
    MEM.review[sk] = s;
  }
  saveStore('review', REVIEW_FILE);
  return { next: MEM.review[key], streak: streakView(sid) };
}

/** 连同「修复卡」资格一起下发：连胜 ≥3 天、昨天断签、本月未用过，才能补一次 */
function streakView(sid) {
  const s = MEM.review[sid + '|__streak'] || { days: 0, best: 0, lastDay: '' };
  const today = KNOWLEDGE.dayKey();
  const yesterday = KNOWLEDGE.dayKey(Date.now() - 86400000);
  const lastRepair = s.lastRepair || '';
  let usable = false;
  if ((s.best || 0) >= 3 && s.lastDay && s.lastDay !== today && s.lastDay !== yesterday) {
    if (!lastRepair || (Date.now() - Date.parse(lastRepair + 'T00:00:00')) >= 30 * 86400000) usable = true;
  }
  return {
    days: s.days || 0, best: s.best || 0, lastDay: s.lastDay || '',
    canRepair: usable, repairs: s.repairs || 0, lastRepair,
  };
}

/* ══════════ 生成型题分维度初判 · RITE 抗漂移 + NTU 分维踩点（2026-12） ══════════
   原则（对齐实施计划三条底线）：
     · 机器只做初判与预警，不改写成绩、不下学情定性；低分/争议卷交教师终审。
     · 不只看总分相关：拆成 3 个可解释维度，各自的证据都可追溯。
     · 套话/宏观空词识别（RITE 的 CFR 理念）：命中高频空词但缺具体证据时降权并标旗。
     · 自动补写「不计分边界」建议草稿，供教师一键审定，绝不自动生效。 */
const FILLER_WORDS = [
  '因地制宜', '可持续发展', '合理利用', '协调发展', '综合治理', '统筹兼顾',
  '根据实际情况', '具体问题具体分析', '促进经济发展', '提高环保意识',
  '加强管理', '加大投入', '政府应该', '我们要', '总的来说', '综上所述',
  '非常重要', '意义重大', '密切相关', '一般来说', '众所周知',
];
const NUM_RE = /\d+(\.\d+)?\s*(℃|°|米|m|千米|km|毫米|mm|%|百分比|人|元|年|月|日|时)/;

/** 生成型题初判：三维踩点 + 套话识别 + 不计分边界草稿。 */
function scoreOpenAnswer(q, text) {
  const flat = (s) => String(s || '').replace(/[\s　，。、；：,.!?！？「」“”"'()（）]/g, '');
  const ans = flat(text);
  const keys = (q.keys || []).map(flat).filter(Boolean);
  const hit = keys.filter((k) => ans.indexOf(k) >= 0);
  const miss = keys.filter((k) => hit.indexOf(k) < 0);
  const ref = flat(q.ref);
  const grams = new Set();
  for (let i = 0; i < ref.length - 1; i++) grams.add(ref.slice(i, i + 2));
  let hitG = 0;
  grams.forEach((g) => { if (ans.indexOf(g) >= 0) hitG++; });

  // 维度①：踩点覆盖（要点命中率）
  const keyRate = keys.length ? hit.length / keys.length : 0;
  // 维度②：证据链（参考答案二元组覆盖 + 是否有具体数值/地名等实证）
  const coverage = grams.size ? hitG / grams.size : 0;
  const hasNumber = NUM_RE.test(String(text || ''));
  const evidence = Math.min(1, coverage * 0.8 + (hasNumber ? 0.2 : 0));
  // 维度③：结论与充分度（作答长度，仅作弱信号）
  const sufficiency = Math.min(1, ans.length / 60);

  // RITE 抗漂移：套话命中但有具体证据支撑则不算空话；套话多、证据少 → 空话旗标 + 降权
  const fillerHits = FILLER_WORDS.filter((w) => String(text || '').indexOf(w) >= 0);
  const fillerRatio = ans.length ? Math.min(1, fillerHits.length * 8 / ans.length) : 0;
  const isFiller = fillerHits.length >= 2 && coverage < 0.35 && keyRate < 0.4;
  const driftPenalty = isFiller ? Math.min(15, fillerHits.length * 5) : 0;

  const raw = 100 * (0.5 * keyRate + 0.35 * evidence + 0.15 * sufficiency);
  const score = Math.max(0, Math.round(raw - driftPenalty));

  // 不计分边界草稿：明确指出哪些表述机器未采信及原因（教师可一键审定）
  const boundaries = [];
  if (isFiller) boundaries.push('仅出现「' + fillerHits.slice(0, 3).join('、') + '」等宏观表述，未给出本课时具体证据，不计入踩点');
  if (!hasNumber && /图|数据|数值|范围|极值|统计/.test(String(q.stem || '') + String(q.ref || ''))) {
    boundaries.push('题目涉及图表/数值，作答未读出一个具体数值或空间范围');
  }
  miss.slice(0, 3).forEach((k) => boundaries.push('未覆盖要点「' + (q.keys || []).find((x) => flat(x) === k) + '」'));

  const dims = {
    points: Math.round(keyRate * 100),
    evidence: Math.round(evidence * 100),
    conclusion: Math.round(sufficiency * 100),
  };
  return {
    score, dims,
    keyRate: Math.round(keyRate * 100), coverage: Math.round(coverage * 100),
    hitKeys: hit.slice(0, 4), missKeys: miss.slice(0, 4),
    hasNumber, fillerHits: fillerHits.slice(0, 5), isFiller, driftPenalty,
    boundaries: boundaries.slice(0, 4),
    needReview: score < 60 || ans.length < 20 || isFiller,
    judgeBy: 'rule',   // 初判来源，供前端标注「教师终审」
  };
}

/* ══════════ P0 三模型分歧预警 · 仅练习/复盘端（2026-12 Tian 等 / 双智能体细则） ══════════
   严格边界：
     · 只在练习/复盘调用；正式考试由 EXAM_LLM_GRADE=0 关闸，本函数绝不参与考试判分。
     · temperature=0、RAG 约束（只喂本题干+参考答案+评分要点，不自由发挥）。
     · 三个视角（踩点/证据/反例）独立打分 → 极差即分歧度；超阈值仅「标黄推教师」，
       不改写学生成绩，教师终审后才有最终分。
     · 没有配置 LLM 时优雅降级：返回 enabled:false，绝不伪造模型分数或分歧数据。 */
const DISAGREE_THRESHOLD = 18;   // 三分极差 ≥18 视为争议卷
const DISAGREE_VIEWS = [
  { key: 'points', label: '踩点视角', focus: '只按评分要点逐点判定，忽略文采与篇幅' },
  { key: 'evidence', label: '证据视角', focus: '只看是否给出具体数值/空间范围与因果证据链' },
  { key: 'skeptic', label: '反例视角', focus: '专门排查套话骗分与结论翻转，严格采信' },
];
async function llmJudgeView(cfg, q, text, view) {
  const sys = [
    '你是高中地理主观题评分助手，只做分维度初判，最终分由任课教师裁定。',
    '严格只依据题目给出的【参考答案】与【评分要点】，不得引入课外结论，不得编造数值。',
    '本次评分视角：' + view.label + '——' + view.focus + '。',
    '返回严格 JSON：{"score": 0到100的整数, "reason": "≤40字的采信/不采信理由"}',
  ].join('\n');
  const user = [
    '【题干】' + String(q.stem || '').slice(0, 400),
    '【参考答案】' + String(q.ref || '').slice(0, 400),
    '【评分要点】' + (q.keys || []).map((k, i) => (i + 1) + '. ' + k).join(' ') .slice(0, 400),
    '【学生作答】' + String(text || '').slice(0, 800),
  ].join('\n');
  const r = await httpJsonPost(cfg.base + '/chat/completions', {
    model: cfg.model,
    messages: [{ role: 'system', content: sys }, { role: 'user', content: user }],
    temperature: 0, max_tokens: 160, stream: false,
  }, { Authorization: 'Bearer ' + cfg.key }, 12000);
  if (!r.ok) return { view: view.key, ok: false };
  const raw = (r.data && r.data.choices && r.data.choices[0] && r.data.choices[0].message && r.data.choices[0].message.content) || '';
  const pj = parseLlmJson(raw);
  if (!pj.ok || !pj.data || typeof pj.data.score !== 'number') return { view: view.key, ok: false };
  return { view: view.key, label: view.label, ok: true, score: Math.max(0, Math.min(100, Math.round(pj.data.score))), reason: String(pj.data.reason || '').slice(0, 60) };
}
async function divergenceGuard(q, text) {
  const cfg = llmCfg();
  if (!cfg.key) return { enabled: false, reason: '未配置 LLM，分歧预警未启用（不伪造数据）' };   // 绝不编造
  const results = await Promise.all(DISAGREE_VIEWS.map((v) => llmJudgeView(cfg, q, text, v)));
  const ok = results.filter((r) => r.ok && typeof r.score === 'number');
  if (ok.length < 2) return { enabled: true, ok: false, reason: '可用视角不足 2 个，分歧预警跳过' };
  const scores = ok.map((r) => r.score);
  const spread = Math.max.apply(null, scores) - Math.min.apply(null, scores);
  return {
    enabled: true, ok: true, views: results, scores,
    spread, divergent: spread >= DISAGREE_THRESHOLD, threshold: DISAGREE_THRESHOLD,
    mean: Math.round(scores.reduce((a, b) => a + b, 0) / scores.length),
    note: '分歧度仅用于标黄推送教师复核，不改写学生成绩；最终分以教师终审为准。',
  };
}

/* P0-3 隐私脱敏：导出时可加 mask=1，学号保留首尾、姓名只留姓 */
function maskSid(s) {
  s = String(s == null ? '' : s);
  if (s.length <= 4) return s.slice(0, 1) + '***';
  return s.slice(0, 2) + '***' + s.slice(-2);
}
function maskName(n) {
  n = String(n == null ? '' : n);
  return n ? n.slice(0, 1) + (n.length > 1 ? '**' : '') : '';
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://x');
  const p = decodeURIComponent(url.pathname);

  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, X-Teacher-Token');
  res.setHeader('Access-Control-Allow-Methods', 'GET,POST,OPTIONS');
  if (req.method === 'OPTIONS') { res.writeHead(204); return res.end(); }

  /* ── 健康检查 ── */
  if (p === '/api/ping') {
    return sendJson(res, 200, {
      ok: true, service: '地球秘境 · 公网课堂',
      roster: ROSTER_COUNT, extra: EXTRA.size, applies: APPLIES.list.length,
      lessons: lessonList().length,
      diskOk: DISK_OK, llm: llmReady(), llmModel: llmCfg().model,
      ts: Date.now(),
    });
  }

  /* ── 健康检查（P0-1：守护脚本/监控探针用，永远 200 且不泄露敏感信息） ── */
  if (p === '/api/health') {
    const st = STORE.stats();
    const bks = STORE.listBackups(BACKUP_DIR);
    return sendJson(res, 200, {
      ok: true, service: 'geo-classroom', uptime: Math.round(process.uptime()),
      diskOk: DISK_OK,
      store: st.ready ? (st.driver === 'cloud' ? 'cloud' : 'sqlite') : 'json-fallback',
      storeSize: st.size || 0, storeRows: st.stores || {},
      backupCount: bks.length, lastBackup: bks.length ? bks[0].name : '',
      lessons: lessonList().length, roster: ROSTER_COUNT,
      demo: DEMO_MODE, demoAccount: DEMO_MODE ? demoAccount() : null,
      mem: process.memoryUsage().rss,
      ts: Date.now(),
    });
  }

  /* ═══════════ P2-1 LTI 1.3：OIDC 第三方登录发起（GET /lti/login） ═══════════
     平台带 iss / client_id / login_hint / target_link_uri 跳到这里，
     我们生成 state + nonce，302 到平台的授权端点（response_type=id_token, form_post）。 */
  if (p === '/lti/login' && req.method === 'GET') {
    const r = LTI.oidcLogin({
      iss: url.searchParams.get('iss'), client_id: url.searchParams.get('client_id'),
      login_hint: url.searchParams.get('login_hint'), target_link_uri: url.searchParams.get('target_link_uri'),
      lti_message_hint: url.searchParams.get('lti_message_hint'), lti_deployment_id: url.searchParams.get('lti_deployment_id'),
    }, reqBase(req));
    if (!r.ok) {
      return send(res, 400, ltiPage('LTI 登录失败', '<h1>LTI 登录发起失败</h1><p>' + escAttr(r.err) + '</p><p>请确认该平台已在 <code>data/private/lti.json</code> 登记。</p>'), MIME['.html']);
    }
    res.writeHead(302, { Location: r.url, 'Cache-Control': 'no-store' });
    return res.end();
  }

  /* ═══════════ P2-1 LTI 1.3：启动回调（POST /lti/launch，form_post id_token） ═══════════ */
  if (p === '/lti/launch' && req.method === 'POST') {
    const form = new URLSearchParams(await readRawBody(req));
    const idToken = form.get('id_token') || '';
    const pend = LTI.takeState(form.get('state') || '');
    if (!pend) {
      return send(res, 400, ltiPage('LTI 启动失败', '<h1>登录请求已失效</h1><p>state 不存在、已使用过或超过 15 分钟。请回到学习平台重新打开本课程。</p>'), MIME['.html']);
    }
    const plat = LTI.findPlatform(pend.issuer, pend.clientId, reqBase(req));
    if (!plat) {
      return send(res, 400, ltiPage('LTI 启动失败', '<h1>平台未登记</h1><p>issuer = <code>' + escAttr(pend.issuer) + '</code></p>'), MIME['.html']);
    }
    const v = await LTI.verifyIdToken(idToken, plat, { nonce: pend.nonce }, reqBase(req));
    if (!v.ok) {
      return send(res, 400, ltiPage('LTI 启动失败', '<h1>id_token 校验失败</h1><p>' + escAttr(v.err) + '</p><p>可能是平台密钥不匹配、令牌过期或 nonce 不一致。</p>'), MIME['.html']);
    }
    const id = LTI.identityOf(v.claims, plat);
    if (id.isInstructor) {
      res.writeHead(302, { Location: '/lti-session.html?role=teacher&name=' + encodeURIComponent(id.name), 'Cache-Control': 'no-store' });
      return res.end();
    }
    /* 学号：LTI 用户用 issuer+sub 的稳定哈希，落在「名单外学生」（guest），不污染正式名单 */
    const key = 'LTI-' + crypto.createHash('sha1').update(id.issuer + '|' + id.sub).digest('hex').slice(0, 8).toUpperCase();
    if (!ROSTER.get(key) && !EXTRA.get(key)) {
      EXTRA.set(key, { name: id.name, cls: id.context.title || 'LTI 班级', ts: Date.now(), note: 'LTI · ' + plat.name });
      extraSave();
    }
    const rec = ROSTER.get(key) || EXTRA.get(key);
    LTI.saveLink(key, {
      issuer: id.issuer, clientId: id.clientId, name: id.name, lesson: id.lessonHint,
      lineitem: id.ags.lineitem, nrpsUrl: id.nrps.url, context: id.context.title, ts: Date.now(),
    });
    let next = '/hub';
    const t = String(pend.targetLinkUri || id.targetLinkUri || '');
    if (t && /^\/(lessons|hub|portfolio|parent|content|index\.html)/.test(t)) next = t;
    else if (id.lessonHint) {
      const L = lessonList().find((x) => x.no === id.lessonHint);
      if (L && L.url) next = L.url;
    }
    const q = new URLSearchParams({ sid: key, name: rec.name, tk: sign(key), next });
    res.writeHead(302, { Location: '/lti-session.html?' + q.toString(), 'Cache-Control': 'no-store' });
    return res.end();
  }

  /* ═══════════ P2-1 内置模拟平台（Mock LMS，仅用于本地自测握手） ═══════════ */
  if (p === '/lti/mock/jwks.json' && req.method === 'GET') {
    return sendJson(res, 200, LTI.mockJwks());
  }
  if (p === '/lti/mock/token' && req.method === 'POST') {
    await readRawBody(req);
    return sendJson(res, 200, {
      access_token: 'mock-' + crypto.randomBytes(8).toString('hex'),
      token_type: 'Bearer', expires_in: 3600,
      scope: 'https://purl.imsglobal.org/spec/lti-ags/scope/score https://purl.imsglobal.org/spec/lti-nrps/scope/contextmembership.readonly',
    });
  }
  if (p === '/lti/mock/authorize' && req.method === 'GET') {
    const qp = (k) => url.searchParams.get(k) || '';
    const html = '<h1>模拟学习平台 · 授权启动</h1>' +
      '<p>这是内置的模拟 LMS，用来验证 LTI 1.3 握手链路（OIDC → id_token 验签 → 启动）。选择身份后点击「启动」。</p>' +
      '<form method="POST" action="/lti/mock/launch">' +
      '<input type="hidden" name="state" value="' + escAttr(qp('state')) + '">' +
      '<input type="hidden" name="nonce" value="' + escAttr(qp('nonce')) + '">' +
      '<input type="hidden" name="login_hint" value="' + escAttr(qp('login_hint')) + '">' +
      '<input type="hidden" name="target_link_uri" value="' + escAttr(qp('target_link_uri')) + '">' +
      '<p><label>身份<br><select name="role"><option value="learner">学生 · 张三</option><option value="instructor">教师 · 李老师</option></select></label></p>' +
      '<p><label>课时号（custom.lesson）<br><input name="lesson" value="3.2"></label></p>' +
      '<p><label>课程名（context.title）<br><input name="course" value="高一(1)班 · 地理"></label></p>' +
      '<button type="submit">启动 LTI 课程</button></form>';
    return send(res, 200, ltiPage('模拟平台授权', html), MIME['.html']);
  }
  if (p === '/lti/mock/launch' && req.method === 'POST') {
    const form = new URLSearchParams(await readRawBody(req));
    const claims = LTI.mockClaims({
      state: form.get('state'), nonce: form.get('nonce'), role: form.get('role'),
      lesson: form.get('lesson'), course: form.get('course'), target: form.get('target_link_uri'),
      sub: form.get('sub'), name: form.get('name'),
    }, reqBase(req));
    const idToken = LTI.signMockIdToken(claims);
    const html = '<form id="f" method="POST" action="/lti/launch">' +
      '<input type="hidden" name="id_token" value="' + escAttr(idToken) + '">' +
      '<input type="hidden" name="state" value="' + escAttr(form.get('state') || '') + '"></form>' +
      '<script>document.getElementById("f").submit()</script>';
    return send(res, 200, html, MIME['.html']);
  }
  if (p === '/lti/mock/lineitems/mock-lineitem-1/scores' && req.method === 'POST') {
    const raw = await readRawBody(req);
    let sc = {};
    try { sc = JSON.parse(raw || '{}'); } catch (e) { /* ignore */ }
    LTI.MOCK_SCORES.push(Object.assign({ ts: Date.now() }, sc));
    return sendJson(res, 200, { ok: true });
  }
  if (p === '/lti/mock/scores' && req.method === 'GET') {
    return sendJson(res, 200, { ok: true, count: LTI.MOCK_SCORES.length, scores: LTI.MOCK_SCORES.slice(-50) });
  }
  if (p === '/lti/mock/memberships' && req.method === 'GET') {
    return sendJson(res, 200, {
      id: reqBase(req) + '/lti/mock/memberships',
      context: { id: 'mock-course-1', title: '高一(1)班 · 地理' },
      members: [
        { user_id: 'mock-student-1', name: '张三', email: 'mock-student-1@mock.edu', roles: [LTI.ROLE.learner], status: 'Active' },
        { user_id: 'mock-student-2', name: '李四', email: 'mock-student-2@mock.edu', roles: [LTI.ROLE.learner], status: 'Active' },
        { user_id: 'mock-teacher-1', name: '李老师', email: 'mock-teacher-1@mock.edu', roles: [LTI.ROLE.instructor], status: 'Active' },
      ],
    });
  }

  /* ═══════════ P2-1 LTI 管理（教师口令）：平台登记 / 成绩回传 / 名单拉取 ═══════════ */
  if (p === '/api/admin/lti' && req.method === 'GET') {
    if (!isTeacher(req, url)) return sendJson(res, 403, { ok: false, err: '需要教师口令' });
    return sendJson(res, 200, {
      ok: true,
      platforms: LTI.listPlatforms(reqBase(req)),
      links: LTI.linkCount(),
      mock: { issuer: reqBase(req) + '/lti/mock', clientId: LTI.MOCK_CLIENT_ID, deploymentId: LTI.MOCK_DEPLOYMENT_ID },
      toolBase: reqBase(req),
    });
  }
  if (p === '/api/admin/lti' && req.method === 'POST') {
    if (!isTeacher(req, url)) return sendJson(res, 403, { ok: false, err: '需要教师口令' });
    const d = await readBody(req);
    const okSave = LTI.savePlatforms(Array.isArray(d.platforms) ? d.platforms : []);
    return sendJson(res, 200, { ok: okSave, platforms: LTI.listPlatforms(reqBase(req)) });
  }
  if (p === '/api/lti/score' && req.method === 'POST') {
    if (!isTeacher(req, url)) return sendJson(res, 403, { ok: false, err: '需要教师口令' });
    const d = await readBody(req);
    const r = await LTI.sendScore(String(d.sid || ''), { score: d.score, comment: d.comment }, reqBase(req));
    return sendJson(res, 200, r);
  }
  if (p === '/api/lti/memberships' && req.method === 'GET') {
    if (!isTeacher(req, url)) return sendJson(res, 403, { ok: false, err: '需要教师口令' });
    const r = await LTI.fetchMemberships(String(url.searchParams.get('sid') || ''), reqBase(req));
    return sendJson(res, 200, r);
  }

  /* ═══════════ P1-1 知识地图（可汗式：按知识点看掌握，未掌握给「换条路」） ═══════════ */
  /* 学考自主过关已拆分为独立项目「地球秘境 · 学考中心」：本仓库不再内置其路由，
     学习中心的学考入口指向 /go/xuekao（302 到环境变量 XUEKAO_URL）。 */

  if (p === '/api/knowledge' && req.method === 'GET') {
    const sid = norm(url.searchParams.get('sid')), tk = url.searchParams.get('tk') || '';
    if (!verifyToken(sid, tk)) return sendJson(res, 401, { ok: false, err: '登录已失效，请回到首页重新登录' });
    const map = KNOWLEDGE.mapOf(sid, MEM.progress);
    const s = MEM.review[sid + '|__streak'] || { days: 0, best: 0, lastDay: '' };
    return sendJson(res, 200, {
      ok: true, sid, lessons: map,
      competency: KNOWLEDGE.competencyProfile(map),
      streak: streakView(sid),
      today: KNOWLEDGE.dayKey(),
    });
  }

  /* ═══════════ P1-2 间隔复习队列（到期知识点 + 诊断题） ═══════════ */
  if (p === '/api/review' && req.method === 'GET') {
    const sid = norm(url.searchParams.get('sid')), tk = url.searchParams.get('tk') || '';
    if (!verifyToken(sid, tk)) return sendJson(res, 401, { ok: false, err: '登录已失效，请回到首页重新登录' });
    const items = KNOWLEDGE.dueQueue(sid, MEM.progress, MEM.review, 20);
    const s = MEM.review[sid + '|__streak'] || { days: 0, best: 0, lastDay: '' };
    return sendJson(res, 200, {
      ok: true, items, total: items.length, today: KNOWLEDGE.dayKey(),
      streak: streakView(sid),
    });
  }
  if (p === '/api/review/answer' && req.method === 'POST') {
    const d = await readBody(req);
    const sid = norm(d.sid), tk = d.tk || '';
    if (!verifyToken(sid, tk)) return sendJson(res, 401, { ok: false, err: '登录已失效，请回到首页重新登录' });
    const kp = String(d.kp || '').trim();
    if (!kp) return sendJson(res, 400, { ok: false, err: '缺少知识点' });
    const r = recordReview(sid, kp, !!d.ok);
    return sendJson(res, 200, Object.assign({ ok: true }, r));
  }

  /* ═══════════ P1-1 换条路作答：服务端判分（答案不下发），并记录复习 ═══════════ */
  if (p === '/api/kp/check' && req.method === 'POST') {
    const d = await readBody(req);
    const sid = norm(d.sid), tk = d.tk || '';
    if (!verifyToken(sid, tk)) return sendJson(res, 401, { ok: false, err: '登录已失效，请回到首页重新登录' });
    const lesson = KNOWLEDGE.getLesson(d.lesson);
    if (!lesson) return sendJson(res, 400, { ok: false, err: '课时不存在' });
    const q = lesson.qs.find((x) => x.id === String(d.qid || ''));
    if (!q) return sendJson(res, 400, { ok: false, err: '题目不存在' });
    const picked = (Array.isArray(d.picked) ? d.picked : [d.picked]).map(Number).filter((x) => !isNaN(x)).sort((a, b) => a - b);
    const ans = q.ans.slice().sort((a, b) => a - b);
    const correct = picked.length === ans.length && picked.every((v, i) => v === ans[i]);
    const kp = String(d.kp || q.kp || '').trim();
    let rec = null;
    if (kp) rec = recordReview(sid, kp, correct);
    return sendJson(res, 200, Object.assign({ ok: true, correct, kp, qid: q.id }, rec || {}));
  }

  /* ═══════════ IRT 难度自适应练习：按能力 θ 选「答对概率≈70% 且信息量最大」的题 ═══════════ */
  if (p === '/api/adaptive' && req.method === 'GET') {
    const sid = norm(url.searchParams.get('sid')), tk = url.searchParams.get('tk') || '';
    if (!verifyToken(sid, tk)) return sendJson(res, 401, { ok: false, err: '登录已失效，请回首页重新登录' });
    const lesson = String(url.searchParams.get('lesson') || '').trim();
    const limit = Math.max(1, Math.min(10, Number(url.searchParams.get('limit')) || 5));
    const st = adaptiveStateOf(sid);
    const est = IRT.estimateAbility(st.responses);
    const recent = new Set(st.responses.slice(-5).map((r) => r.id));
    const cands = adaptiveCandidates(lesson).filter((c) => !recent.has(c.id));
    const picks = IRT.selectSet(cands, est.theta, limit);
    const byId = new Map(cands.map((c) => [c.id, c]));
    const items = picks.map((pk) => {
      const c = byId.get(pk.id);
      return { id: c.id, lesson: c.lesson, lessonTitle: c.lessonTitle, kp: c.kp, stage: c.stage, kind: c.kind, stem: c.stem, opts: c.opts, difficulty: c.difficulty, p: pk.p, info: pk.info };
    });
    return sendJson(res, 200, { ok: true, theta: est.theta, se: est.se, n: est.n, ability: IRT.abilityLabel(est.theta), target: IRT.TARGET_P, pool: cands.length, items });
  }
  if (p === '/api/adaptive/answer' && req.method === 'POST') {
    const d = await readBody(req);
    const sid = norm(d.sid), tk = d.tk || '';
    if (!verifyToken(sid, tk)) return sendJson(res, 401, { ok: false, err: '登录已失效，请回首页重新登录' });
    const lesson = KNOWLEDGE.getLesson(d.lesson);
    if (!lesson) return sendJson(res, 400, { ok: false, err: '课时不存在' });
    const q = lesson.qs.find((x) => x.id === String(d.qid || ''));
    if (!q) return sendJson(res, 400, { ok: false, err: '题目不存在' });
    const meta = QMETA_BY_ID.get(q.id);
    if (!meta) return sendJson(res, 400, { ok: false, err: '该题暂无难度参数，暂不参与自适应' });
    const picked = (Array.isArray(d.picked) ? d.picked : [d.picked]).map(Number).filter((x) => !isNaN(x)).sort((a, b) => a - b);
    const ans = q.ans.slice().sort((a, b) => a - b);
    const correct = picked.length === ans.length && picked.every((v, i) => v === ans[i]);
    const st = adaptiveStateOf(sid);
    const before = IRT.estimateAbility(st.responses);
    const prm = IRT.itemParams(meta);
    st.responses.push({ id: q.id, lesson: lesson.no, kp: q.kp, correct, a: prm.a, b: prm.b, ts: Date.now() });
    if (st.responses.length > 300) st.responses = st.responses.slice(-300);
    st.updatedAt = Date.now();
    MEM.adaptive[sid] = st;
    saveStore('adaptive', ADAPTIVE_FILE);
    const after = IRT.estimateAbility(st.responses);
    if (q.kp) { try { recordReview(sid, q.kp, correct); } catch (e) { /* 复习排程失败不影响作答 */ } }
    return sendJson(res, 200, {
      ok: true, correct, qid: q.id, ans: q.ans,
      thetaBefore: before.theta, theta: after.theta, se: after.se,
      delta: Math.round((after.theta - before.theta) * 1000) / 1000,
      ability: IRT.abilityLabel(after.theta), n: after.n,
    });
  }

  /* ═══════════ P1-6 每日一题（按日期 + 学号稳定选题） ═══════════ */
  if (p === '/api/daily' && req.method === 'GET') {
    const sid = norm(url.searchParams.get('sid')), tk = url.searchParams.get('tk') || '';
    if (!verifyToken(sid, tk)) return sendJson(res, 401, { ok: false, err: '登录已失效，请回到首页重新登录' });
    const day = KNOWLEDGE.dayKey();
    const q = KNOWLEDGE.dailyQuestion(sid, MEM.progress, MEM.review, day);
    const s = MEM.review[sid + '|__streak'] || { days: 0, best: 0, lastDay: '' };
    return sendJson(res, 200, {
      ok: true, day, done: s.lastDay === day, q,
      streak: streakView(sid),
    });
  }

  /* ═══════════ 连胜修复卡：断签一次，30 天可补一次 ═══════════ */
  if (p === '/api/streak/repair' && req.method === 'POST') {
    const d = await readBody(req);
    const sid = norm(d.sid), tk = d.tk || '';
    if (!verifyToken(sid, tk)) return sendJson(res, 401, { ok: false, err: '登录已失效，请回到首页重新登录' });
    const view = streakView(sid);
    if (!view.canRepair) return sendJson(res, 400, { ok: false, err: '暂不能使用修复卡：需连胜≥3天、昨天断签，且 30 天内未用过' });
    const sk = sid + '|__streak';
    const s = MEM.review[sk] || { days: 0, best: 0, lastDay: '' };
    s.days = (s.days || 0) + 1;
    s.lastDay = KNOWLEDGE.dayKey();
    s.lastRepair = s.lastDay;
    s.repairs = (s.repairs || 0) + 1;
    s.best = Math.max(s.best || 0, s.days);
    MEM.review[sk] = s;
    saveStore('review', REVIEW_FILE);
    return sendJson(res, 200, { ok: true, used: true, streak: streakView(sid) });
  }

  /* ═══════════ 跨课时交错练习：R1—R5 与每日一题共用 ═══════════ */
  if (p === '/api/interleave' && req.method === 'GET') {
    const sid = norm(url.searchParams.get('sid')), tk = url.searchParams.get('tk') || '';
    if (!verifyToken(sid, tk)) return sendJson(res, 401, { ok: false, err: '登录已失效，请回到首页重新登录' });
    const lesson = String(url.searchParams.get('lesson') || '').trim();
    const limit = Math.max(1, Math.min(12, Number(url.searchParams.get('limit')) || 6));
    const items = KNOWLEDGE.interleavedSet(sid, MEM.progress, MEM.review, lesson, limit);
    return sendJson(res, 200, { ok: true, lesson, items, total: items.length });
  }

  /* ═══════════ 生成型题：解释型 / 材料型 / 读图型 ═══════════ */
  if (p === '/api/open' && req.method === 'GET') {
    const sid = norm(url.searchParams.get('sid')), tk = url.searchParams.get('tk') || '';
    if (!verifyToken(sid, tk)) return sendJson(res, 401, { ok: false, err: '登录已失效，请回到首页重新登录' });
    const lesson = String(url.searchParams.get('lesson') || '').trim();
    const items = OPEN_BANK.filter((q) => !lesson || q.lesson === lesson).map((q) => ({
      id: q.id, lesson: q.lesson, lessonTitle: q.lessonTitle, kp: q.kp, kpTitle: q.kpTitle,
      type: q.type, primary: q.primary, page: q.page, stem: q.stem,
    }));
    const done = {};
    Object.keys(MEM.open || {}).forEach((k) => {
      const r = MEM.open[k];
      if (r && r.sid === sid) done[r.id] = { score: r.score, adjusted: r.adjusted == null ? null : r.adjusted };
    });
    return sendJson(res, 200, { ok: true, total: items.length, items, done });
  }
  if (p === '/api/open/answer' && req.method === 'POST') {
    const d = await readBody(req);
    const sid = norm(d.sid), tk = d.tk || '';
    if (!verifyToken(sid, tk)) return sendJson(res, 401, { ok: false, err: '登录已失效，请回到首页重新登录' });
    const q = OPEN_BY_ID.get(String(d.id || ''));
    if (!q) return sendJson(res, 404, { ok: false, err: '题目不存在' });
    const text = String(d.text || '').trim().slice(0, 2000);
    if (text.length < 5) return sendJson(res, 400, { ok: false, err: '请至少写 5 个字，说明你的判断依据' });
    const r = scoreOpenAnswer(q, text);
    const rec = ROSTER.get(sid) || EXTRA.get(sid) || {};
    // 分歧预警：仅当显式开启 DISAGREE_GUARD=1（练习/复盘端）才调用；考试判分不走此路径。
    let guard = { enabled: false, reason: '分歧预警未开启' };
    if (process.env.DISAGREE_GUARD === '1' && r.needReview) {
      try { guard = await divergenceGuard(q, text); }
      catch (e) { guard = { enabled: true, ok: false, reason: '分歧预警调用失败，已按规则初判处理' }; }
    }
    const final = r.needReview ? null : r.score;   // 初判低分仍不直接给分，交教师终审
    MEM.open[sid + '|' + q.id] = {
      sid, name: rec.name || '', cls: rec.cls || '', lesson: q.lesson, kp: q.kp,
      id: q.id, text, score: r.score, adjusted: null, needReview: r.needReview,
      dims: r.dims, boundaries: r.boundaries, isFiller: r.isFiller,
      guard: guard && guard.ok ? { spread: guard.spread, divergent: guard.divergent, views: guard.views, threshold: guard.threshold } : null,
      ts: Date.now(),
    };
    saveStore('open', OPEN_FILE);
    recordReview(sid, q.kp, (final == null ? r.score : final) >= 60);
    return sendJson(res, 200, Object.assign({
      ok: true, id: q.id, ref: q.ref, pit: q.pit, adjusted: final,
      judgeNote: '机器初判，仅供学习参考；最终成绩以任课教师审定为准。',
      guard: guard && guard.ok ? { spread: guard.spread, divergent: guard.divergent, views: guard.views } : null,
    }, r));
  }
  if (p === '/api/open/review' && req.method === 'GET') {
    if (!isTeacher(req, url)) return sendJson(res, 403, { ok: false, err: '需要教师口令' });
    const list = Object.values(MEM.open || {}).filter((r) => r && (r.needReview || r.adjusted != null));
    list.sort((a, b) => {
      const da = (a.guard && a.guard.divergent) ? 1 : 0, db = (b.guard && b.guard.divergent) ? 1 : 0;
      if (da !== db) return db - da;   // 争议卷优先
      return (b.ts || 0) - (a.ts || 0);
    });
    const divergent = list.filter((r) => r.guard && r.guard.divergent).length;
    return sendJson(res, 200, { ok: true, total: list.length, divergent, items: list.slice(0, 80) });
  }
  if (p === '/api/open/review' && req.method === 'POST') {
    if (!isTeacher(req, url)) return sendJson(res, 403, { ok: false, err: '需要教师口令' });
    const d = await readBody(req);
    const key = String(d.sid || '') + '|' + String(d.id || '');
    const r = MEM.open[key];
    if (!r) return sendJson(res, 404, { ok: false, err: '提交记录不存在' });
    const score = Math.max(0, Math.min(100, Number(d.score)));
    if (isNaN(score)) return sendJson(res, 400, { ok: false, err: '分数不合法' });
    r.adjusted = score; r.needReview = false;
    r.reviewNote = String(d.note || '').slice(0, 200);
    r.teacherFinal = true; r.reviewedAt = Date.now();   // 教师终审留痕
    if (d.adoptBoundary && Array.isArray(r.boundaries)) r.adoptedBoundaries = r.boundaries.slice(0, 4);
    saveStore('open', OPEN_FILE);
    return sendJson(res, 200, { ok: true, key, adjusted: score, teacherFinal: true });
  }

  /* ═══════════ 试卷实证占位看板（2026-12 实施计划）═══════════
     三条底线：不编造数据、教师终审、合规脱敏。未采集 30—50 份真实作答前，
     所有指标只返回占位符与研究依据，绝不给出编造的数值。 */
  if (p === '/api/evidence' && req.method === 'GET') {
    /* 实证指标：由 evidence.js 统一计算——样本 < 30 份只返回占位符；达标后按口径 v1 真实计算，
       绝不编造。详见 evidence.js 文件头与 docs/EVIDENCE.md。 */
    const items = Object.values(MEM.open || {}).filter((r) => r && r.teacherFinal);
    return sendJson(res, 200, EVIDENCE.compute(items));
  }

  /* ═══════════ 图表专项：看原理 · 抓重点（简练版） ═══════════ */
  if (p === '/api/figures' && req.method === 'GET') {
    const type = String(url.searchParams.get('type') || '').trim();
    const min = String(url.searchParams.get('confidence') || '').trim();
    const rank = { low: 1, medium: 2, high: 3 };
    const items = FIGURE_INDEX.items.filter((f) => (!type || f.type === type) && (!min || (rank[f.confidence] || 0) >= (rank[min] || 0)));
    const list = items.map((f) => {
      const t = guideTopic(f.src);
      return {
        src: f.src, type: f.type, label: f.label, confidence: f.confidence,
        title: t ? t.title : '', chapter: t ? t.chapter : '', principle: t ? t.principle : '', keys: t ? t.keys : [],
      };
    });
    return sendJson(res, 200, { ok: true, labels: FIGURE_INDEX.labels, topics: FIGURE_GUIDE.topics || [], total: list.length, items: list.slice(0, 200) });
  }
  if ((p === '/api/figure/guide' || p === '/api/figure/steps') && req.method === 'GET') {
    const g = figureGuidePublic(url.searchParams.get('src'));
    if (!g) return sendJson(res, 404, { ok: false, err: '图片不存在' });
    return sendJson(res, 200, { ok: true, figure: g });
  }
  if (p === '/api/figure/check' && req.method === 'POST') {
    const d = await readBody(req);
    const sid = norm(d.sid), tk = d.tk || '';
    if (!verifyToken(sid, tk)) return sendJson(res, 401, { ok: false, err: '登录已失效，请回到首页重新登录' });
    const g = figureGuidePublic(d.src);
    if (!g) return sendJson(res, 404, { ok: false, err: '图片不存在' });
    const text = String(d.text || '').trim().slice(0, 600);
    if (text.length < 4) return sendJson(res, 400, { ok: false, err: '请至少写 4 个字' });
    /* 只比对真正的地理重点（keys），允许常见简写命中，不出现出处/图名/方向等元信息 */
    const flat = (s) => String(s || '').replace(/[\s　，。、；：,.!?！？「」“”"'()（）]/g, '').toLowerCase();
    const ans = flat(text);
    const keyHit = (k) => {
      const t = flat(k);
      if (!t) return false;
      if (ans.indexOf(t) >= 0) return true;
      const minLen = Math.max(2, Math.ceil(t.length / 2));
      for (let i = 0; i < t.length; i++) {
        for (let len = t.length - 1; len >= minLen; len--) {
          if (i + len <= t.length && ans.indexOf(t.slice(i, i + len)) >= 0) return true;
        }
      }
      return false;
    };
    const hitKeys = g.keys.filter(keyHit);
    const missKeys = g.keys.filter((k) => hitKeys.indexOf(k) < 0);
    return sendJson(res, 200, {
      ok: true, title: g.title, principle: g.principle, keys: g.keys,
      hitKeys, missKeys, mastered: missKeys.length === 0,
    });
  }

  /* ═══════════ 地理实践力微任务：家庭可完成 + 照片 + 教师评语 ═══════════ */
  if (p === '/api/practice/tasks' && req.method === 'GET') {
    return sendJson(res, 200, { ok: true, tasks: PRACTICE_TASKS });
  }
  if (p === '/api/practice/submit' && req.method === 'POST') {
    const d = await readBody(req);
    const sid = norm(d.sid), tk = d.tk || '';
    if (!verifyToken(sid, tk)) return sendJson(res, 401, { ok: false, err: '登录已失效，请回到首页重新登录' });
    const task = String(d.task || '');
    const t = PRACTICE_TASKS.find((x) => x.id === task);
    if (!t) return sendJson(res, 400, { ok: false, err: '任务不存在' });
    const text = String(d.text || '').trim().slice(0, 1200);
    if (text.length < 10) return sendJson(res, 400, { ok: false, err: '请至少写 10 个字，说明你的观察与结论' });
    // GIS 证据链任务（2026-12 实施计划 P1）：强制「读数值/范围 → 推因果 → 排除干扰」三步闭环。
    // 纠偏 Alexander 等发现的「只制图不论证」：不做证据链三步不给通过。
    let evidence = null;
    if (t.evidenceChain && t.evidenceChain.enabled) {
      const raw = (d.evidence && typeof d.evidence === 'object') ? d.evidence : {};
      const fields = t.evidenceChain.fields || [];
      const missing = fields.filter((f) => String(raw[f.key] || '').trim().length < 6);
      if (missing.length) {
        return sendJson(res, 400, { ok: false, err: '请完成证据链三步：' + missing.map((f) => f.label).join('、') });
      }
      const numField = fields.find((f) => f.requireNumber);
      if (numField && !/\d/.test(String(raw[numField.key] || ''))) {
        return sendJson(res, 400, { ok: false, err: '「' + numField.label + '」必须含一个从图上读出的具体数值或范围' });
      }
      evidence = {};
      fields.forEach((f) => { evidence[f.key] = String(raw[f.key] || '').trim().slice(0, 500); });
    }
    let imgPath = '';
    const m = /^data:image\/(jpeg|jpg|png|webp);base64,([A-Za-z0-9+/=\s]+)$/i.exec(String(d.image || ''));
    if (m && !isGuestSid(sid)) { /* 访客只存内存，照片绝不写盘 */
      const buf = Buffer.from(m[2].replace(/\s/g, ''), 'base64');
      if (buf.length > 3 * 1024 * 1024) return sendJson(res, 413, { ok: false, err: '照片请压缩到 3MB 以内' });
      try {
        fs.mkdirSync(PRACTICE_IMG_DIR, { recursive: true });
        imgPath = path.join(PRACTICE_IMG_DIR, sid + '_' + task + '_' + Date.now() + (m[1].toLowerCase() === 'png' ? '.png' : '.jpg'));
        fs.writeFileSync(imgPath, buf);
      } catch (e) { imgPath = ''; }
    }
    const rec = ROSTER.get(sid) || EXTRA.get(sid) || {};
    MEM.practice[sid + '|' + task] = {
      sid, name: rec.name || '', cls: rec.cls || '', task, title: t.title,
      text, image: imgPath ? path.relative(DATA_DIR, imgPath).replace(/\\/g, '/') : '',
      evidence: evidence, comment: '', ts: Date.now(), kp: t.kp || '',
    };
    saveStore('practice', PRACTICE_FILE);
    if (t.kp) recordReview(sid, t.kp, true);
    return sendJson(res, 200, { ok: true, task, saved: true });
  }
  if (p === '/api/practice/mine' && req.method === 'GET') {
    const sid = norm(url.searchParams.get('sid')), tk = url.searchParams.get('tk') || '';
    if (!verifyToken(sid, tk)) return sendJson(res, 401, { ok: false, err: '登录已失效，请回到首页重新登录' });
    const items = Object.values(MEM.practice || {}).filter((r) => r && r.sid === sid);
    return sendJson(res, 200, { ok: true, items });
  }
  if (p === '/api/practice/image' && req.method === 'GET') {
    const sid = norm(url.searchParams.get('sid')), tk = url.searchParams.get('tk') || '';
    if (!verifyToken(sid, tk) && !isTeacher(req, url)) return sendJson(res, 401, { ok: false, err: '登录已失效' });
    const task = String(url.searchParams.get('task') || '');
    const r = MEM.practice[sid + '|' + task];
    if (!r || !r.image) return send(res, 404, 'no image');
    const abs = path.join(DATA_DIR, r.image);
    if (!abs.startsWith(DATA_DIR) || !fs.existsSync(abs)) return send(res, 404, 'no image');
    return sendSmart(req, res, 200, fs.readFileSync(abs), abs.endsWith('.png') ? 'image/png' : 'image/jpeg');
  }
  if (p === '/api/practice/review' && req.method === 'GET') {
    if (!isTeacher(req, url)) return sendJson(res, 403, { ok: false, err: '需要教师口令' });
    const items = Object.values(MEM.practice || {}).sort((a, b) => (b.ts || 0) - (a.ts || 0)).slice(0, 60);
    return sendJson(res, 200, { ok: true, items });
  }
  if (p === '/api/practice/review' && req.method === 'POST') {
    if (!isTeacher(req, url)) return sendJson(res, 403, { ok: false, err: '需要教师口令' });
    const d = await readBody(req);
    const key = String(d.sid || '') + '|' + String(d.task || '');
    const r = MEM.practice[key];
    if (!r) return sendJson(res, 404, { ok: false, err: '提交记录不存在' });
    r.comment = String(d.comment || '').slice(0, 300);
    saveStore('practice', PRACTICE_FILE);
    return sendJson(res, 200, { ok: true, comment: r.comment });
  }

  /* ═══════════ 自适应选题：按能力估计挑难度匹配、区分度高的题 ═══════════ */
  if (p === '/api/question/next' && req.method === 'GET') {
    const sid = norm(url.searchParams.get('sid')), tk = url.searchParams.get('tk') || '';
    if (!verifyToken(sid, tk)) return sendJson(res, 401, { ok: false, err: '登录已失效，请回到首页重新登录' });
    const lessonNo = String(url.searchParams.get('lesson') || '').trim();
    const kp = String(url.searchParams.get('kp') || '').trim();
    const lesson = KNOWLEDGE.getLesson(lessonNo);
    if (!lesson) return sendJson(res, 404, { ok: false, err: '课时不存在' });
    /* 能力估计：已作答知识点的平均掌握度 → 1—5 档 */
    const states = KNOWLEDGE.kpStateOf(lesson, MEM.progress[sid + '|' + lessonNo] || null);
    const seen = states.kps.filter((k) => k.seen > 0);
    const avg = seen.length ? seen.reduce((s, k) => s + k.mastery, 0) / seen.length : 40;
    const ability = Math.max(1, Math.min(5, Math.round(avg / 20) || 2));
    const answerMap = states.ans;
    const pool = lesson.qs.filter((q) => (!kp || q.kp === kp) && q.kind !== 'comp' && !answerMap[q.id]);
    const candidates = pool.map((q) => {
      const m = QMETA_BY_ID.get(q.id) || { difficulty: 3, discrimination: 0.5 };
      return { q, m, priority: -Math.abs(m.difficulty - ability) * 2 + (m.discrimination || 0) };
    }).sort((a, b) => b.priority - a.priority);
    if (!candidates.length) return sendJson(res, 200, { ok: true, ability, empty: true, err: '这一范围没有未做过的题了' });
    const hit = candidates[0];
    return sendJson(res, 200, {
      ok: true, ability, estimatedMastery: Math.round(avg),
      id: hit.q.id, kp: hit.q.kp, kind: hit.q.kind, stem: hit.q.stem, opts: hit.q.opts,
      difficulty: hit.m.difficulty, discrimination: hit.m.discrimination,
      alternatives: candidates.slice(1, 4).map((c) => ({ id: c.q.id, difficulty: c.m.difficulty })),
    });
  }

  /* ═══════════ 效果验证：基线 / 单元后测 / 延迟后测 ═══════════ */
  if (p === '/api/assessment' && req.method === 'GET') {
    const sid = norm(url.searchParams.get('sid')), tk = url.searchParams.get('tk') || '';
    if (!verifyToken(sid, tk)) return sendJson(res, 401, { ok: false, err: '登录已失效，请回到首页重新登录' });
    const type = String(url.searchParams.get('type') || 'baseline').trim();
    const form = ASSESSMENTS.find((f) => f.id === type);
    if (!form) return sendJson(res, 404, { ok: false, err: '测验不存在' });
    const items = form.items.map((it) => {
      const L = KNOWLEDGE.getLesson(it.lesson);
      const q = L && L.qs.find((x) => x.id === it.id);
      if (!q) return null;
      return { id: q.id, kp: q.kp, lesson: it.lesson, kind: q.kind, stem: q.stem, opts: q.opts };
    }).filter(Boolean);
    const done = MEM.assess[sid + '|' + type] || null;
    return sendJson(res, 200, { ok: true, type, name: form.name, note: form.note, total: items.length, items, done });
  }
  if (p === '/api/assessment/submit' && req.method === 'POST') {
    const d = await readBody(req);
    const sid = norm(d.sid), tk = d.tk || '';
    if (!verifyToken(sid, tk)) return sendJson(res, 401, { ok: false, err: '登录已失效，请回到首页重新登录' });
    const type = String(d.type || '');
    const form = ASSESSMENTS.find((f) => f.id === type);
    if (!form) return sendJson(res, 404, { ok: false, err: '测验不存在' });
    const answers = d.answers && typeof d.answers === 'object' ? d.answers : {};
    let right = 0, total = 0;
    form.items.forEach((it) => {
      const L = KNOWLEDGE.getLesson(it.lesson);
      const q = L && L.qs.find((x) => x.id === it.id);
      if (!q) return;
      total++;
      const picked = (Array.isArray(answers[it.id]) ? answers[it.id] : [answers[it.id]]).map(Number).filter((x) => !isNaN(x)).sort((a, b) => a - b);
      const ans = q.ans.slice().sort((a, b) => a - b);
      if (picked.length === ans.length && picked.every((v, i) => v === ans[i])) right++;
    });
    const rec = { sid, type, right, total, score: total ? Math.round(right / total * 100) : 0, ts: Date.now() };
    MEM.assess[sid + '|' + type] = rec;
    saveStore('assess', ASSESS_FILE);
    return sendJson(res, 200, Object.assign({ ok: true }, rec));
  }
  if (p === '/api/assessment/report' && req.method === 'GET') {
    const sid = norm(url.searchParams.get('sid')), tk = url.searchParams.get('tk') || '';
    if (!verifyToken(sid, tk)) return sendJson(res, 401, { ok: false, err: '登录已失效，请回到首页重新登录' });
    const get = (t) => MEM.assess[sid + '|' + t] || null;
    const b = get('baseline'), po = get('post'), de = get('delayed');
    return sendJson(res, 200, {
      ok: true, baseline: b, post: po, delayed: de,
      gain: (b && po) ? po.score - b.score : null,
      retention: (b && de) ? Math.round((de.score - b.score) / Math.max(1, po ? po.score - b.score : 1) * 100) : null,
    });
  }

  /* ═══════════ 学生接受度量表问卷 ═══════════ */
  if (p === '/api/survey' && req.method === 'GET') {
    const sid = norm(url.searchParams.get('sid')), tk = url.searchParams.get('tk') || '';
    if (!verifyToken(sid, tk)) return sendJson(res, 401, { ok: false, err: '登录已失效，请回到首页重新登录' });
    return sendJson(res, 200, { ok: true, title: SURVEY.title, note: SURVEY.note, scale: SURVEY.scale, items: SURVEY.items, done: !!MEM.survey[sid] });
  }
  if (p === '/api/survey/submit' && req.method === 'POST') {
    const d = await readBody(req);
    const sid = norm(d.sid), tk = d.tk || '';
    if (!verifyToken(sid, tk)) return sendJson(res, 401, { ok: false, err: '登录已失效，请回到首页重新登录' });
    const answers = {};
    let filled = 0;
    (SURVEY.items || []).forEach((it) => {
      const v = Number((d.answers || {})[it.id]);
      if (v >= 1 && v <= 5) { answers[it.id] = v; filled++; }
    });
    if (filled < (SURVEY.items || []).length) return sendJson(res, 400, { ok: false, err: '请完成全部题目' });
    MEM.survey[sid] = { sid, answers, ts: Date.now() };
    saveStore('survey', SURVEY_FILE);
    return sendJson(res, 200, { ok: true, saved: true });
  }
  if (p === '/api/survey/report' && req.method === 'GET') {
    if (!isTeacher(req, url)) return sendJson(res, 403, { ok: false, err: '需要教师口令' });
    const rows = Object.values(MEM.survey || {});
    const byDim = {};
    const byItem = (SURVEY.items || []).map((it) => ({ id: it.id, text: it.text, dim: it.dim, sum: 0, n: 0 }));
    rows.forEach((r) => {
      (SURVEY.items || []).forEach((it) => {
        const v = Number((r.answers || {})[it.id]); if (!v) return;
        const a = byDim[it.dim] || (byDim[it.dim] = { dim: it.dim, sum: 0, n: 0 });
        a.sum += v; a.n++;
        const b = byItem.find((x) => x.id === it.id); if (b) { b.sum += v; b.n++; }
      });
    });
    return sendJson(res, 200, {
      ok: true, responses: rows.length,
      dimensions: Object.values(byDim).map((a) => ({ dim: a.dim, avg: a.n ? Math.round(a.sum / a.n * 100) / 100 : 0, n: a.n })),
      items: byItem.map((b) => Object.assign({}, b, { avg: b.n ? Math.round(b.sum / b.n * 100) / 100 : 0 })),
    });
  }

  /* ═══════════ A/B 效果分析：按分组比较学习增益与保持 ═══════════ */
  if (p === '/api/exp/analyze' && req.method === 'GET') {
    if (!isTeacher(req, url)) return sendJson(res, 403, { ok: false, err: '需要教师口令' });
    const name = String(url.searchParams.get('name') || '').trim();
    const agg = {};
    Object.keys(MEM.exp).forEach((k) => {
      const r = MEM.exp[k]; if (!r || (name && r.exp !== name)) return;
      const b = MEM.assess[r.sid + '|baseline'], po = MEM.assess[r.sid + '|post'], de = MEM.assess[r.sid + '|delayed'];
      const g = agg[r.exp] || (agg[r.exp] = { A: { n: 0, gain: 0, retention: 0, post: 0 }, B: { n: 0, gain: 0, retention: 0, post: 0 } });
      const a = g[r.group] || g.A;
      a.n++;
      if (po) a.post += po.score;
      if (b && po) a.gain += po.score - b.score;
      if (b && de && po) a.retention += Math.round((de.score - b.score) / Math.max(1, po.score - b.score) * 100);
    });
    const out = {};
    Object.keys(agg).forEach((e) => {
      out[e] = {};
      ['A', 'B'].forEach((grp) => {
        const a = agg[e][grp];
        out[e][grp] = {
          n: a.n,
          avgPost: a.n ? Math.round(a.post / a.n) : null,
          avgGain: a.n ? Math.round(a.gain / a.n) : null,
          avgRetention: a.n ? Math.round(a.retention / a.n) : null,
        };
      });
      out[e].deltaGain = (out[e].A.avgGain != null && out[e].B.avgGain != null) ? out[e].A.avgGain - out[e].B.avgGain : null;
    });
    return sendJson(res, 200, { ok: true, experiments: out, note: '小样本仅作教学参考，需结合置信区间再下结论' });
  }

  /* ═══════════ RAG 检索透明化（教师）：看语义排序与教材页码来源 ═══════════ */
  if (p === '/api/rag/debug' && req.method === 'GET') {
    if (!isTeacher(req, url)) return sendJson(res, 403, { ok: false, err: '需要教师口令' });
    const q = String(url.searchParams.get('q') || '').trim();
    const lesson = String(url.searchParams.get('lesson') || '').trim();
    const kb = loadLessonKnowledge(lesson);
    if (!kb) return sendJson(res, 404, { ok: false, err: '课时不存在' });
    const scores = semScores(q);
    const ranked = (kb.kp || []).map((x) => ({ k: x.k, t: x.t, book: x.book || '', score: Math.round((scores.get(String(x.k)) || 0) * 1000) / 1000 }))
      .sort((a, b) => b.score - a.score);
    return sendJson(res, 200, { ok: true, q, lesson: kb.no, edition: kb.edition, promptVersion: promptVersion().id, ranked });
  }

  /* ═══════════ 提示词版本与回归集（教师） ═══════════ */
  if (p === '/api/prompt' && req.method === 'GET') {
    if (!isTeacher(req, url)) return sendJson(res, 403, { ok: false, err: '需要教师口令' });
    return sendJson(res, 200, { ok: true, active: PROMPT_REGISTRY.active, versions: PROMPT_REGISTRY.versions, regression: PROMPT_REGISTRY.regression || [] });
  }
  if (p === '/api/prompt' && req.method === 'POST') {
    if (!isTeacher(req, url)) return sendJson(res, 403, { ok: false, err: '需要教师口令' });
    const d = await readBody(req);
    const v = String(d.version || '');
    if (!PROMPT_REGISTRY.versions[v]) return sendJson(res, 400, { ok: false, err: '版本不存在' });
    PROMPT_REGISTRY.active = v;
    return sendJson(res, 200, { ok: true, active: v });
  }

  /* ═══════════ P1-3 学情报告：个人学习报告 ═══════════ */
  if (p === '/api/report/card' && req.method === 'GET') {
    const sid = norm(url.searchParams.get('sid')), tk = url.searchParams.get('tk') || '';
    if (!verifyToken(sid, tk)) return sendJson(res, 401, { ok: false, err: '登录已失效，请回到首页重新登录' });
    const map = KNOWLEDGE.mapOf(sid, MEM.progress);
    let lessonsDone = 0, kpTotal = 0, kpMastered = 0, kpLearning = 0, scoreSum = 0, scoreN = 0;
    const weak = [];
    map.forEach((L) => {
      if (L.done) lessonsDone++;
      if (L.score != null) { scoreSum += Number(L.score); scoreN++; }
      kpTotal += L.summary.total;
      kpMastered += L.summary.mastered;
      kpLearning += L.summary.learning;
      L.kps.forEach((k) => {
        if (k.status === 'learning') weak.push({ lesson: L.no, lessonTitle: L.title, k: k.k, t: k.t, mastery: k.mastery, seen: k.seen, right: k.right, pit: k.pit });
      });
    });
    weak.sort((a, b) => a.mastery - b.mastery);
    /* MATHia 式步骤诊断：综合题逐空 */
    const comps = [];
    map.forEach((L) => {
      const row = MEM.progress[sid + '|' + L.no];
      if (!row) return;
      const lesson = KNOWLEDGE.getLesson(L.no);
      const d = lesson ? KNOWLEDGE.compDiagnosis(lesson, row) : null;
      if (d && d.answered > 0) comps.push({ no: L.no, title: L.title, total: d.total, answered: d.answered, right: d.right, wrong: d.total - d.right, blanks: d.blanks, causeTally: d.causeTally });
    });
    comps.sort((a, b) => b.wrong - a.wrong);
    const s = MEM.review[sid + '|__streak'] || { days: 0, best: 0, lastDay: '' };
    const rec = ROSTER.get(sid) || EXTRA.get(sid) || {};
    return sendJson(res, 200, {
      ok: true, sid, name: rec.name || '', cls: rec.cls || '',
      overview: {
        lessonsDone, lessonsTotal: map.length,
        avgScore: scoreN ? Math.round(scoreSum / scoreN * 10) / 10 : null,
        kpTotal, kpMastered, kpLearning, kpFresh: kpTotal - kpMastered - kpLearning,
        streak: s.days || 0, bestStreak: s.best || 0,
      },
      competency: KNOWLEDGE.competencyProfile(map),
      lessons: map.map((L) => ({ no: L.no, title: L.title, done: L.done, score: L.score, summary: L.summary, next: L.next })),
      weak: weak.slice(0, 12),
      compDiag: comps.slice(0, 3),
      advice: weak.length
        ? ('先把「' + weak[0].t + '」弄懂——它目前是你最薄弱的知识点（掌握度 ' + weak[0].mastery + '%）')
        : '知识点掌握得不错，继续推进新的课时。',
      today: KNOWLEDGE.dayKey(),
    });
  }

  /* ═══════════ P1-3 学情报告：班级诊断（教师） ═══════════ */
  if (p === '/api/report/class' && req.method === 'GET') {
    if (!isTeacher(req, url)) return sendJson(res, 403, { ok: false, err: '需要教师口令' });
    const cls = String(url.searchParams.get('cls') || '').trim();
    const rows = Object.values(MEM.progress).filter((r) => !cls || norm(r.cls) === norm(cls));
    const sids = Array.from(new Set(rows.map((r) => r.sid)));
    /* 四大核心素养班级分布：个人画像 → 班级聚合 */
    const compAgg = KNOWLEDGE.classCompetency(
      sids.map((s) => KNOWLEDGE.competencyProfile(KNOWLEDGE.mapOf(s, MEM.progress)))
    );
    const kpAgg = {};
    sids.forEach((sid) => {
      KNOWLEDGE.mapOf(sid, MEM.progress).forEach((L) => {
        L.kps.forEach((k) => {
          if (k.status === 'new') return;
          const key = L.no + '|' + k.k;
          const a = kpAgg[key] || { lesson: L.no, lessonTitle: L.title, k: k.k, t: k.t, pit: k.pit, mastered: 0, learning: 0, seenSum: 0, rightSum: 0 };
          if (k.status === 'mastered') a.mastered++; else a.learning++;
          a.seenSum += k.seen; a.rightSum += k.right;
          kpAgg[key] = a;
        });
      });
    });
    const weakKps = Object.values(kpAgg)
      .map((a) => Object.assign({}, a, { rate: a.seenSum ? Math.round(a.rightSum / a.seenSum * 100) : 0 }))
      .sort((a, b) => (b.learning - a.learning) || (a.rate - b.rate))
      .slice(0, 15);
    /* 步骤级：班级高频错空 */
    const blankAgg = {};
    rows.forEach((r) => {
      const lesson = KNOWLEDGE.getLesson(r.lesson);
      if (!lesson) return;
      const d = KNOWLEDGE.compDiagnosis(lesson, r);
      if (!d) return;
      d.blanks.forEach((b) => {
        if (!b.answered) return;
        const key = r.lesson + '|' + b.blank;
        const a = blankAgg[key] || { lesson: r.lesson, title: r.lessonTitle || lesson.title, blank: b.blank, step: b.step, stepLabel: b.stepLabel, wrong: 0, right: 0, causes: {} };
        if (b.ok) a.right++; else { a.wrong++; if (b.cause && b.cause.tag) a.causes[b.cause.tag] = (a.causes[b.cause.tag] || 0) + 1; }
        blankAgg[key] = a;
      });
    });
    const weakBlanks = Object.values(blankAgg).filter((x) => x.wrong > 0).sort((a, b) => b.wrong - a.wrong).slice(0, 15)
      .map((x) => Object.assign({}, x, {
        topCause: Object.keys(x.causes || {}).sort((a, b) => x.causes[b] - x.causes[a])[0] || '',
      }));
    return sendJson(res, 200, { ok: true, cls: cls || '全部', students: sids.length, weakKps, weakBlanks, competency: compAgg });
  }

  /* ═══════════ P2-2 作品集（Seesaw 式）：作品 + 改稿 + 徽章 + 家长码 ═══════════ */
  if (p === '/api/portfolio' && req.method === 'GET') {
    const sid = norm(url.searchParams.get('sid')), tk = url.searchParams.get('tk') || '';
    if (!verifyToken(sid, tk)) return sendJson(res, 401, { ok: false, err: '登录已失效' });
    const works = [];
    Object.keys(MEM.peer.works || {}).forEach((id) => {
      const w = MEM.peer.works[id];
      if (!w || String(w.sid || '') !== sid) return;
      const rev = (MEM.peer.revise && MEM.peer.revise[id]) || null;
      works.push({
        id, lesson: w.lesson, title: w.title || '', ts: w.ts || 0, updatedAt: w.updatedAt || w.ts || 0,
        revised: !!w.revised, revRound: w.revRound || 0, hasRevise: !!rev,
        note: rev ? String(rev.note || '').slice(0, 140) : '',
      });
    });
    works.sort((a, b) => (b.updatedAt - a.updatedAt));
    const badges = [];
    Object.keys(MEM.peer.badges || {}).forEach((k) => {
      const b = MEM.peer.badges[k];
      if (b && String(b.sid) === sid) badges.push({ lesson: b.lesson, rank: b.rank, avg: b.avg, ts: b.ts || 0 });
    });
    const rec = ROSTER.get(sid) || EXTRA.get(sid) || {};
    return sendJson(res, 200, {
      ok: true, sid, name: rec.name || '', cls: rec.cls || '',
      works, badges, parentCode: sign(sid).slice(0, 6).toUpperCase(),
    });
  }
  if (p === '/api/portfolio/work' && req.method === 'GET') {
    const id = String(url.searchParams.get('id') || '');
    const w = MEM.peer.works[id];
    if (!w) return sendJson(res, 404, { ok: false, err: '作品不存在' });
    const sid = norm(url.searchParams.get('sid')), tk = url.searchParams.get('tk') || '';
    if (!(isTeacher(req, url) || (verifyToken(sid, tk) && String(w.sid) === sid))) {
      return sendJson(res, 403, { ok: false, err: '无权查看' });
    }
    return sendJson(res, 200, { ok: true, id, title: w.title || '', html: w.html || '', lesson: w.lesson });
  }

  /* ═══════════ P2-2 家长只读端：学号 + 家长码（6 位，由学生令牌派生） ═══════════ */
  if (p === '/api/parent/view' && req.method === 'GET') {
    const sid = norm(url.searchParams.get('sid'));
    const code = String(url.searchParams.get('code') || '').trim().toUpperCase();
    const want = sign(sid).slice(0, 6).toUpperCase();
    /* 家长码只有 6 位十六进制（约 1677 万种）：必须限流 + 定时比较，防止在线爆破 */
    const ip = String(req.socket.remoteAddress || '').slice(0, 64);
    const fk = sid + '|' + ip;
    const now = Date.now();
    const fail = PARENT_FAIL.get(fk) || { n: 0, until: 0 };
    if (fail.until > now) return sendJson(res, 429, { ok: false, err: '尝试次数过多，请 10 分钟后再试' });
    const okCode = !!sid && code.length === want.length && (() => {
      try { return crypto.timingSafeEqual(Buffer.from(code), Buffer.from(want)); } catch (e) { return false; }
    })();
    if (!okCode) {
      fail.n++; if (fail.n >= 5) { fail.until = now + 10 * 60 * 1000; fail.n = 0; }
      PARENT_FAIL.set(fk, fail);
      return sendJson(res, 403, { ok: false, err: '学号或家长码不正确' });
    }
    PARENT_FAIL.delete(fk);
    const rec = ROSTER.get(sid) || EXTRA.get(sid) || {};
    const map = KNOWLEDGE.mapOf(sid, MEM.progress);
    let done = 0, mas = 0, tot = 0;
    map.forEach((L) => { if (L.done) done++; mas += L.summary.mastered; tot += L.summary.total; });
    const s = MEM.review[sid + '|__streak'] || { days: 0, best: 0, lastDay: '' };
    const works = [];
    Object.keys(MEM.peer.works || {}).forEach((id) => {
      const w = MEM.peer.works[id];
      if (w && String(w.sid) === sid) works.push({ id, lesson: w.lesson, title: w.title || '', ts: w.ts || 0 });
    });
    return sendJson(res, 200, {
      ok: true, sid, name: rec.name || '', cls: rec.cls || '',
      overview: { lessonsDone: done, lessonsTotal: map.length, kpMastered: mas, kpTotal: tot, streak: s.days || 0 },
      lessons: map.map((L) => ({ no: L.no, title: L.title, done: L.done, score: L.score, summary: L.summary })),
      works: works.slice(0, 20),
    });
  }

  /* ═══════════ P2-1 互操作：OneRoster / xAPI ═══════════ */
  if (p === '/api/interop/oneroster/students.csv' && req.method === 'GET') {
    if (!isTeacher(req, url)) return sendJson(res, 403, { ok: false, err: '需要教师口令' });
    const rows = ['sourcedId,status,dateLastModified,enabledUser,orgSourcedIds,role,username,givenName,familyName,email,sms,phone,agentSourcedIds,grades,password'];
    const ts = new Date().toISOString();
    ROSTER.forEach((v, sid) => {
      rows.push([sid, 'active', ts, 'true', 'cls:' + v.cls, 'student', sid, v.name.slice(1) || v.name, v.name.slice(0, 1), '', '', '', '', '高一', ''].map(csvCell).join(','));
    });
    EXTRA.forEach((v, sid) => {
      rows.push([sid, 'active', ts, 'true', 'cls:' + v.cls, 'student', sid, v.name.slice(1) || v.name, v.name.slice(0, 1), '', '', '', '', '高一', ''].map(csvCell).join(','));
    });
    res.writeHead(200, { 'Content-Type': MIME['.csv'], 'Content-Disposition': 'attachment; filename="oneroster_students.csv"' });
    return res.end('\uFEFF' + rows.join('\n'));
  }
  if (p === '/api/xapi/statements' && req.method === 'POST') {
    const d = await readBody(req);
    const st = Array.isArray(d) ? d : [d];
    if (!st.length || st.length > 50) return sendJson(res, 400, { ok: false, err: '一次 1—50 条' });
    const arr = Array.isArray(MEM.xapi.list) ? MEM.xapi.list : (MEM.xapi.list = []);
    st.forEach((x) => { if (x && typeof x === 'object') arr.push({ stmt: x, ts: Date.now() }); });
    while (arr.length > 2000) arr.shift();
    saveStore('xapi', XAPI_FILE);
    return sendJson(res, 200, { ok: true, accepted: st.length, total: arr.length });
  }
  if (p === '/api/xapi/statements' && req.method === 'GET') {
    if (!isTeacher(req, url)) return sendJson(res, 403, { ok: false, err: '需要教师口令' });
    const arr = Array.isArray(MEM.xapi.list) ? MEM.xapi.list : [];
    return sendJson(res, 200, { ok: true, total: arr.length, statements: arr.slice(-50).reverse() });
  }
  if (p === '/api/interop/xapi/export' && req.method === 'GET') {
    if (!isTeacher(req, url)) return sendJson(res, 403, { ok: false, err: '需要教师口令' });
    const out = [];
    Object.keys(MEM.progress).forEach((k) => {
      const r = MEM.progress[k]; if (!r) return;
      out.push({
        actor: { account: { homePage: 'https://geo-classroom.local', name: String(r.sid) }, name: r.name || '' },
        verb: { id: r.done ? 'http://adlnet.gov/expapi/verbs/completed' : 'http://adlnet.gov/expapi/verbs/progressed',
          display: { 'zh-CN': r.done ? '完成' : '进行中' } },
        object: { id: 'geo:lesson:' + encodeURIComponent(r.lesson || ''), definition: { name: { 'zh-CN': r.lessonTitle || r.lesson || '' } } },
        result: { score: { raw: Number(r.score) || 0, max: 30 }, success: !!r.done, completion: !!r.done },
        timestamp: new Date(r.lastSeen || Date.now()).toISOString(),
      });
    });
    return sendJson(res, 200, { ok: true, count: out.length, statements: out });
  }

  /* ═══════════ P2-3 A/B 实验：稳定分组（同人同组） ═══════════ */
  if (p === '/api/exp/assign' && req.method === 'GET') {
    const sid = norm(url.searchParams.get('sid'));
    const name = String(url.searchParams.get('name') || 'default').replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 32) || 'default';
    if (!sid) return sendJson(res, 400, { ok: false, err: '缺少学号' });
    const key = sid + '|' + name;
    let rec = MEM.exp[key];
    if (!rec) {
      const h = crypto.createHash('sha1').update(name + '|' + sid).digest();
      rec = { sid, exp: name, group: (h[0] % 2) === 0 ? 'A' : 'B', ts: Date.now() };
      MEM.exp[key] = rec;
      saveStore('exp', EXP_FILE);
    }
    return sendJson(res, 200, { ok: true, sid, exp: name, group: rec.group });
  }
  if (p === '/api/exp/summary' && req.method === 'GET') {
    if (!isTeacher(req, url)) return sendJson(res, 403, { ok: false, err: '需要教师口令' });
    const name = String(url.searchParams.get('name') || '').trim();
    const agg = {};
    Object.keys(MEM.exp).forEach((k) => {
      const r = MEM.exp[k]; if (!r || (name && r.exp !== name)) return;
      const a = agg[r.exp] || { A: 0, B: 0 };
      a[r.group] = (a[r.group] || 0) + 1;
      agg[r.exp] = a;
    });
    return sendJson(res, 200, { ok: true, summary: agg });
  }

  /* ═══════════ P1-2 MATHia 式步骤诊断：某课时综合题逐空 ═══════════ */
  if (p === '/api/diagnose/comp' && req.method === 'GET') {
    const sid = norm(url.searchParams.get('sid')), tk = url.searchParams.get('tk') || '';
    if (!verifyToken(sid, tk)) return sendJson(res, 401, { ok: false, err: '登录已失效' });
    const no = String(url.searchParams.get('lesson') || '').trim();
    const lesson = KNOWLEDGE.getLesson(no);
    if (!lesson) return sendJson(res, 400, { ok: false, err: '课时不存在' });
    const row = MEM.progress[sid + '|' + lesson.no];
    const d = KNOWLEDGE.compDiagnosis(lesson, row);
    if (!d) return sendJson(res, 200, { ok: true, answered: 0, total: 0, blanks: [] });
    return sendJson(res, 200, Object.assign({ ok: true, lesson: lesson.no, title: lesson.title }, d));
  }

  /* ── 备份管理（P0-2，仅教师） ── */
  if (p === '/api/admin/backups' && req.method === 'GET') {
    if (!isTeacher(req, url)) return sendJson(res, 403, { ok: false, err: '需要教师口令' });
    return sendJson(res, 200, { ok: true, dir: BACKUP_DIR, list: STORE.listBackups(BACKUP_DIR) });
  }
  if (p === '/api/admin/backup' && req.method === 'POST') {
    if (!isTeacher(req, url)) return sendJson(res, 403, { ok: false, err: '需要教师口令' });
    flushAllStoresSync();
    const dest = STORE.backup(BACKUP_DIR, 30);
    return sendJson(res, 200, { ok: !!dest, file: dest ? path.basename(dest) : '' });
  }
  if (p === '/api/admin/restore-backup' && req.method === 'POST') {
    if (!isTeacher(req, url)) return sendJson(res, 403, { ok: false, err: '需要教师口令' });
    const d = await readBody(req);
    const r = STORE.restoreFrom(BACKUP_DIR, d.name, 30);
    if (!r.ok) return sendJson(res, 200, { ok: false, err: r.error });
    /* 重新载入内存 */
    STORE_NAMES.forEach((n) => { const x = STORE.loadAll(n); if (x) MEM[n] = x; });
    MEM.peer = MEM.peer || {};
    MEM.peer.works = MEM.peer.works || {}; MEM.peer.reviews = MEM.peer.reviews || {};
    MEM.peer.badges = MEM.peer.badges || {}; MEM.peer.revise = MEM.peer.revise || {};
    MEM.peer.ai = MEM.peer.ai || {};
    summaryDirty = true;
    return sendJson(res, 200, { ok: true, restored: d.name });
  }

  /* ── 站点图标（顺手消掉浏览器 favicon 404） ── */
  if (p === '/favicon.ico' || p === '/favicon.svg') {
    return send(res, 200, FAVICON_SVG, 'image/svg+xml');
  }

  /* ── 登录：学号 + 姓名必须在名单内 ── */
  /* ── 访客体验与专业版（免登录专区） ── */
  if (req.method === 'GET' && p === '/api/pro/info') {
    return sendJson(res, 200, { ok: true, demo: DEMO_MODE, price: PRO_INFO.price, contact: PRO_INFO.contact, payQr: PRO_INFO.payQr, contactQr: PRO_INFO.contactQr });
  }
  if (req.method === 'POST' && p === '/api/auth/guest') {
    if (!DEMO_MODE) return sendJson(res, 403, { ok: false, err: '访客体验仅在在线演示模式下开放' });
    const sid = 'g_' + crypto.randomBytes(8).toString('hex');
    return sendJson(res, 200, { ok: true, sid, name: '体验访客', tk: sign(sid), guest: true });
  }
  if (req.method === 'POST' && p === '/api/pro/login') {
    const ip = (req.socket && req.socket.remoteAddress) || '';
    if (proLoginBlocked(ip)) return sendJson(res, 429, { ok: false, err: '激活码尝试过于频繁，请 1 分钟后再试' });
    const d = await readBody(req);
    const r = loginWithProCodeMain(d.code, norm(d.guestSid), String(d.guestTk || ''));
    if (r.status !== 200) proLoginFail(ip);
    return sendJson(res, r.status, r.body);
  }
  /* 专业版学员设置昵称（激活码登录后调用；同步更新进度/成绩/榜单里的显示名） */
  if (req.method === 'POST' && p === '/api/pro/profile') {
    const d = await readBody(req);
    const sid = norm(d.sid);
    if (!isProSid(sid) || !verifyToken(sid, d.tk)) return sendJson(res, 401, { ok: false, err: '请先用激活码登录专业版' });
    const u = PRO_STORE.users[sid];
    if (!u) return sendJson(res, 404, { ok: false, err: '专业版档案不存在' });
    if (u.planUntil && u.planUntil < Date.now()) return sendJson(res, 403, { ok: false, err: '专业版已到期，请联系老师续期' });
    const nm = String(d.name || '').replace(/[<>\u0000-\u001f]/g, '').trim().slice(0, 16);
    if (!nm) return sendJson(res, 400, { ok: false, err: '请输入昵称（1~16 个字）' });
    u.name = nm;
    saveProStore();
    ['progress', 'exam', 'board'].forEach((name) => {
      const src = MEM[name]; if (!src) return;
      let touched = false;
      Object.values(src).forEach((r) => { if (r && norm(r.sid) === sid && r.name !== nm) { r.name = nm; touched = true; } });
      if (touched) saveStore(name, STORE_FILES[name]);
    });
    return sendJson(res, 200, { ok: true, sid, name: nm });
  }
  /* 教师端后台：专业版学员学习过程记录与分析（教师口令鉴权） */
  if (req.method === 'GET' && p === '/api/pro/students') {
    if (!isTeacher(req, url)) return sendJson(res, 403, { ok: false, err: '需要教师口令' });
    const rep = proStudentsReport();
    return sendJson(res, 200, Object.assign({ ok: true }, rep));
  }
  if (req.method === 'POST' && p === '/api/admin/pro') {
    if (!ADMIN_KEY || !adminKeyOk(req)) {
      return sendJson(res, 403, { ok: false, err: '未配置管理密钥或密钥不正确（服务端需设置环境变量 ADMIN_KEY）' });
    }
    const d = await readBody(req);
    if (d.action === 'generate') {
      const rawDays = Number(d.days);
      const days = Number.isFinite(rawDays) ? Math.min(3650, Math.max(0, Math.floor(rawDays))) : 180;
      const count = Math.min(200, Math.max(1, Number(d.count) || 5));
      const made = [];
      for (let i = 0; i < count; i++) {
        const raw = crypto.randomBytes(6).toString('hex').toUpperCase();
        const code = 'MJ-' + raw.slice(0, 4) + '-' + raw.slice(4, 8) + '-' + raw.slice(8, 12);
        PRO_STORE.codes[code] = { days, createdAt: Date.now(), usedBy: null, usedAt: null };
        made.push(code);
      }
      saveProStore();
      return sendJson(res, 200, { ok: true, made, days, total: Object.keys(PRO_STORE.codes).length });
    }
    if (d.action === 'list') {
      const list = Object.entries(PRO_STORE.codes).map(([code, c]) => {
        const u = PRO_STORE.users[c.usedBy];
        return { code, days: c.days, activated: !!c.usedBy, usedAt: c.usedAt || 0, planUntil: u ? u.planUntil || 0 : 0 };
      });
      return sendJson(res, 200, { ok: true, total: list.length, list });
    }
    if (d.action === 'delete') {
      const code = String(d.code || '').trim().toUpperCase();
      if (!code) return sendJson(res, 400, { ok: false, err: '缺少激活码' });
      if (!PRO_STORE.codes[code]) return sendJson(res, 404, { ok: false, err: '激活码不存在' });
      const usedBy = PRO_STORE.codes[code].usedBy;
      delete PRO_STORE.codes[code];
      if (usedBy) delete PRO_STORE.users[usedBy];
      saveProStore();
      return sendJson(res, 200, { ok: true, code, total: Object.keys(PRO_STORE.codes).length });
    }
    if (d.action === 'export') {
      const progress = {};
      Object.entries(MEM.progress || {}).forEach(([k, v]) => { if (String(k).startsWith('p_')) progress[k] = v; });
      return sendJson(res, 200, { ok: true, exportedAt: Date.now(), codes: PRO_STORE.codes, users: PRO_STORE.users, progress });
    }
    if (d.action === 'import') {
      if (!d.data || !d.data.codes || !d.data.users) return sendJson(res, 400, { ok: false, err: '备份格式不正确' });
      PRO_STORE = { codes: d.data.codes, users: d.data.users };
      saveProStore();
      if (d.data.progress && typeof d.data.progress === 'object') {
        Object.keys(MEM.progress).forEach((k) => { if (String(k).startsWith('p_')) delete MEM.progress[k]; });
        Object.assign(MEM.progress, d.data.progress);
        saveStore('progress', PROGRESS_FILE);
      }
      return sendJson(res, 200, { ok: true, message: '专业版备份已恢复' });
    }
    return sendJson(res, 400, { ok: false, err: '不支持的 action' });
  }

  if (req.method === 'POST' && p === '/api/login') {
    const d = await readBody(req);
    const chk = checkRoster(d.sid, d.name);
    if (!chk.ok) return sendJson(res, 200, { ok: false, err: chk.reason });
    return sendJson(res, 200, {
      ok: true, sid: chk.sid, name: chk.name, cls: chk.cls, tk: sign(chk.sid),
    });
  }

  /* ── 课时清单 ── */
  if (req.method === 'GET' && p === '/api/lessons') {
    return sendJson(res, 200, { ok: true, list: lessonList() });
  }

  /* ═══════ 单元测试 ═══════ */
  if (p === '/api/exam/list') {
    const sid = url.searchParams.get('sid') || '';
    const tk = url.searchParams.get('tk') || '';
    const chk = (sid && tk) ? checkRoster(sid, url.searchParams.get('name') || '') : null;
    const okId = !!(chk && chk.ok && verifyToken(chk.sid, tk));
    const useSid = okId ? chk.sid : '';
    const useCls = okId ? chk.cls : '';
    /* 只认本人的记录：必须按学号精确匹配（旧代码只比班级 → 全看到了同班最后一人的成绩） */
    const mineMap = {};
    if (useSid) {
      Object.values(MEM.exam).forEach((r) => {
        if (norm(r.sid) === useSid) mineMap[String(r.paper)] = r;
      });
    }
    return sendJson(res, 200, {
      ok: true, pass: EXAM_PASS,
      list: EXAM_LIST.map((e) => {
        const p = examPaper(e.id);
        const row = mineMap[e.id] || null;
        const rankRow = row ? examRankOf(useSid, e.id, useCls) : null;
        const full = p
          ? p.choice.length * (p.choicePoint || 4) +
            ((p.big && p.big.parts) || []).reduce((s, x) => s + (x.score || 0), 0)
          : 0;
        return {
          ...e,
          url: '/exam.html?paper=' + encodeURIComponent(e.id),
          full,
          choiceCount: p ? p.choice.length : 0,
          minutes: p ? p.minutes : 45,
          score: row ? row.score : null,
          passed: row ? (row.score >= EXAM_PASS) : null,
          rank: rankRow ? rankRow.rank : (row ? row.rank : null),
          clsTotal: rankRow ? rankRow.clsTotal : (row ? row.clsTotal : null),
          cls: row ? (row.cls || useCls) : '',
        };
      }),
    });
  }

  /* 取试卷（不含答案） */
  if (req.method === 'GET' && p === '/api/exam/paper') {
    const paper = examPaper(url.searchParams.get('paper'));
    if (!paper) return sendJson(res, 200, { ok: false, err: '没有这套试卷' });
    return sendJson(res, 200, { ok: true, paper: examPaperPublic(paper) });
  }

  /* 交卷：服务端判分 → 出分 → 算排名 */
  if (req.method === 'POST' && p === '/api/exam/submit') {
    const d = await readBody(req);
    /* 防畸形输入把服务打崩：后面要对 d.big / d.choice 做 .slice()，非数组统一当成空 */
    if (d && typeof d === 'object') {
      if (!Array.isArray(d.big)) d.big = [];
      if (!Array.isArray(d.choice)) d.choice = [];
    }
    const chk = checkRoster(d.sid, d.student || d.name);
    if (!chk.ok) return sendJson(res, 200, { ok: false, err: chk.reason });
    if (!verifyToken(chk.sid, d.tk)) return sendJson(res, 200, { ok: false, err: '登录已失效，请回到首页重新登录' });

    const paper = examPaper(d.paper);
    if (!paper) return sendJson(res, 200, { ok: false, err: '没有这套试卷' });

    const key = pkey(chk.sid, paper.id);
    const now = Date.now();
    const g = await examGradeWithLlm(paper, d);
    const prev = MEM.exam[key];
    const sec = Math.max(1, Math.round((d.sec || 0) / 1000));

    /* 允许多次作答，但只保留最高分，并记录尝试次数 */
    const better = !prev || g.score >= (prev.score || 0);
    MEM.exam[key] = {
      ...prev,
      sid: chk.sid, name: chk.name, cls: chk.cls || '',
      paper: paper.id,
      score: better ? g.score : prev.score,
      bestScore: Math.max(prev ? (prev.bestScore || prev.score || 0) : 0, g.score),
      thisScore: g.score,
      choiceScore: better ? g.choiceScore : prev.choiceScore,
      bigScore: better ? g.bigScore : prev.bigScore,
      full: g.full,
      choicePoint: g.choicePoint,
      sec: better ? sec : prev.sec,
      tries: (prev ? prev.tries || 0 : 0) + 1,
      passed: Math.max(prev ? (prev.bestScore || prev.score || 0) : 0, g.score) >= EXAM_PASS,
      wrongIdx: better ? g.wrongIdx : prev.wrongIdx,
      bigDetail: better ? g.bigDetail : prev.bigDetail,
      choiceText: (d.choice || []).slice(0, 40),
      bigText: (d.big || []).slice(0, 8),
      ts: better ? now : prev.ts,
      lastAt: now,
    };
    examSave();

    /* 班内排名（班级取自名单，学生伪造不了） */
    const rank = examRankOf(chk.sid, paper.id, chk.cls);
    /* 判分明细：选择题给正确答案与解析，大题给得分点命中情况 */
    const full = examPaperPublic(paper, { withAnswer: true });
    broadcast('exam', {
      type: 'submit', sid: chk.sid, name: chk.name, cls: chk.cls,
      paper: paper.id, paperTitle: paper.title,
      score: MEM.exam[key].score, rank: rank ? rank.rank : 0,
      clsTotal: rank ? rank.clsTotal : 0, ts: now,
    });
    return sendJson(res, 200, {
      ok: true,
      paper: { id: paper.id, title: paper.title, choicePoint: g.choicePoint, full: g.full, pass: EXAM_PASS },
      result: {
        score: MEM.exam[key].score, thisScore: g.score, bestScore: MEM.exam[key].bestScore,
        choiceScore: g.choiceScore, choiceFull: g.choiceFull,
        bigScore: g.bigScore, bigFull: g.bigFull,
        full: g.full, passed: MEM.exam[key].passed,
        improved: better, tries: MEM.exam[key].tries, sec: MEM.exam[key].sec,
        rank: rank ? rank.rank : 0, rankAll: rank ? rank.rankAll : 0,
        clsTotal: rank ? rank.clsTotal : 0, cls: chk.cls || '',
      },
      answer: { choice: full.choice, big: full.big },
      grade: { wrongIdx: g.wrongIdx, bigDetail: g.bigDetail },
    });
  }

  /* 我在这套卷上的成绩 */
  if (req.method === 'GET' && p === '/api/exam/mine') {
    const sid = url.searchParams.get('sid') || '';
    const tk = url.searchParams.get('tk') || '';
    const chk = checkRoster(sid, url.searchParams.get('name') || '');
    if (!chk.ok) return sendJson(res, 200, { ok: false, err: chk.reason });
    if (!verifyToken(chk.sid, tk)) return sendJson(res, 200, { ok: false, err: '登录已失效，请回到首页重新登录' });
    const rows = [];
    EXAM_LIST.forEach((e) => {
      const r = MEM.exam[pkey(chk.sid, e.id)];
      if (!r) return;
      const rank = examRankOf(chk.sid, e.id, chk.cls);
      rows.push({
        paper: e.id, title: e.title, chapter: e.chapter,
        score: r.score, full: r.full, passed: r.passed, sec: r.sec,
        tries: r.tries, rank: rank ? rank.rank : 0,
        clsTotal: rank ? rank.clsTotal : 0, ts: r.ts,
      });
    });
    return sendJson(res, 200, { ok: true, rows });
  }

  /* 排行榜：rank = 班内名次；带 sid 时顺带回本人名次 */
  if (req.method === 'GET' && p === '/api/exam/rank') {
    const paperId = url.searchParams.get('paper') || '';
    const sid = url.searchParams.get('sid') || '';
    const tk = url.searchParams.get('tk') || '';
    let scopeCls = url.searchParams.get('cls') || '';
    let mine = null;
    if (sid && tk) {
      const chk = checkRoster(sid, url.searchParams.get('name') || '');
      if (chk.ok && verifyToken(chk.sid, tk)) {
        if (!scopeCls) scopeCls = chk.cls;
        const r = examRankOf(chk.sid, paperId, chk.cls);
        mine = r ? { rank: r.rank, rankAll: r.rankAll, clsTotal: r.clsTotal, score: r.score } : null;
      }
    }
    const list = examRankList(paperId, scopeCls).slice(0, 50);
    return sendJson(res, 200, {
      ok: true, paper: paperId, total: examRankList(paperId, scopeCls).length,
      scope: scopeCls || '全年级', mine, list,
    });
  }

  /* 教师端导出 CSV */
  if (req.method === 'GET' && p === '/api/export_exam.csv') {
    if (!isTeacher(req, url)) return sendJson(res, 403, { ok: false, err: '需要教师口令' });
    const paperId = url.searchParams.get('paper') || '';
    const cls = url.searchParams.get('cls') || '';
    const MASK = url.searchParams.get('mask') === '1';
    const rows = examRankList(paperId, cls);
    const head = ['班内名次', '全卷名次', '本班已考人数', '学号', '姓名', '班级', '试卷',
      '总分', '单选得分', '大题得分', '满分', '是否及格', '用时秒', '考试次数', '交卷时间'];
    const lines = [head.join(',')];
    rows.forEach((r) => {
      lines.push([
        r.rank, r.rankAll, r.clsTotal, MASK ? maskSid(r.sid) : r.sid, MASK ? maskName(r.name) : r.name, r.cls || '', EXAM_LIST.find((e) => e.id === r.paper)?.title || r.paper,
        r.score, r.choiceScore, r.bigScore, r.full, r.passed ? '及格' : '不及格',
        r.sec || '', r.tries || 1, new Date(r.ts || 0).toLocaleString('zh-CN'),
      ].join(','));
    });
    res.writeHead(200, {
      'Content-Type': 'text/csv; charset=utf-8',
      'Content-Disposition': 'attachment; filename="exam_' + (paperId || 'all') + '.csv"',
    });
    return res.end('﻿' + lines.join('\n'));
  }

  /* ── 名单外的学生：教师添加 / 删除 / 申请审核 ── */
  if (p.startsWith('/api/roster/')) {
    const teacher = isTeacher(req, url);
    const sub = p.slice('/api/roster/'.length);

    /* 学生自助申请（公开）：写进待审队列，不直接放行 */
    if (req.method === 'POST' && sub === 'apply') {
      const d = await readBody(req);
      const sid = norm(d.sid), name = norm(d.name);
      const cls = String(d.cls || '').trim();
      if (!sid || !name) return sendJson(res, 200, { ok: false, err: '学号和姓名都要填' });
      if (ROSTER.get(sid) || EXTRA.get(sid)) {
        return sendJson(res, 200, { ok: false, err: '该学号已在名单中，直接登录即可' });
      }
      const old = APPLIES.list.findIndex((x) => x.sid === sid);
      const item = { sid, name, cls: cls || '待定班级', reason: String(d.reason || '').slice(0, 80), ts: Date.now() };
      if (old >= 0) APPLIES.list[old] = item; else APPLIES.list.push(item);
      applySave();
      return sendJson(res, 200, { ok: true, wait: true, tip: '已提交给老师，请等老师通过后再登录' });
    }

    if (!teacher) return sendJson(res, 401, { ok: false, err: '需要教师口令' });

    if (req.method === 'GET' && sub === 'extra') {
      const list = [];
      EXTRA.forEach((v, k) => list.push({ sid: k, name: v.name, cls: v.cls, note: v.note, ts: v.ts }));
      return sendJson(res, 200, { ok: true, list, applies: APPLIES.list, total: ROSTER_COUNT });
    }
    if (req.method === 'GET' && sub === 'applies') {
      return sendJson(res, 200, { ok: true, applies: APPLIES.list, total: APPLIES.list.length });
    }
    if (req.method === 'POST' && sub === 'add') {
      const d = await readBody(req);
      const sid = norm(d.sid), name = norm(d.name);
      const cls = String(d.cls || '').trim() || '校外';
      if (!sid || !name) return sendJson(res, 200, { ok: false, err: '学号和姓名都要填' });
      if (ROSTER.get(sid)) return sendJson(res, 200, { ok: false, err: '该学号已在正式名单中' });
      EXTRA.set(sid, { name, cls, ts: Date.now(), note: String(d.note || '').slice(0, 60) });
      const ai = APPLIES.list.findIndex((x) => x.sid === sid);
      if (ai >= 0) { APPLIES.list.splice(ai, 1); applySave(); }
      extraSave();
      return sendJson(res, 200, { ok: true, total: EXTRA.size });
    }
    /* 批量：每行一条「学号 姓名 班级」，空格或逗号或制表符分隔 */
    if (req.method === 'POST' && sub === 'addbulk') {
      const d = await readBody(req);
      let added = 0, skip = 0;
      String(d.text || '').split(/\r?\n/).forEach((line) => {
        const t = line.trim();
        if (!t || t.startsWith('#')) return;
        const parts = t.split(/[\s,，\t]+/).filter(Boolean);
        if (parts.length < 2) return;
        const sid = norm(parts[0]), name = norm(parts[1]);
        const cls = parts[2] || '校外';
        if (!sid || !name || ROSTER.get(sid)) { skip++; return; }
        EXTRA.set(sid, { name, cls, ts: Date.now(), note: '批量导入' });
        added++;
      });
      extraSave();
      return sendJson(res, 200, { ok: true, added, skip, total: EXTRA.size });
    }
    if (req.method === 'POST' && sub === 'del') {
      const d = await readBody(req);
      const sid = norm(d.sid);
      EXTRA.delete(sid);
      extraSave();
      return sendJson(res, 200, { ok: true, total: EXTRA.size });
    }
    if (req.method === 'POST' && sub === 'approve') {
      const d = await readBody(req);
      const sid = norm(d.sid);
      const it = APPLIES.list.find((x) => x.sid === sid);
      if (!it) return sendJson(res, 200, { ok: false, err: '没有这条申请' });
      EXTRA.set(sid, { name: it.name, cls: it.cls, ts: Date.now(), note: '自助申请通过' });
      APPLIES.list = APPLIES.list.filter((x) => x.sid !== sid);
      extraSave(); applySave();
      return sendJson(res, 200, { ok: true, sid, name: it.name });
    }
    if (req.method === 'POST' && sub === 'reject') {
      const d = await readBody(req);
      APPLIES.list = APPLIES.list.filter((x) => x.sid !== norm(d.sid));
      applySave();
      return sendJson(res, 200, { ok: true });
    }
    return sendJson(res, 404, { ok: false, err: '未知接口' });
  }

  /* ── 我的进度（按名单身份） ── */
  if (req.method === 'GET' && p === '/api/mine') {
    const sid = url.searchParams.get('sid') || '';
    const chk = checkRoster(sid, url.searchParams.get('name') || '');
    if (!chk.ok) return sendJson(res, 200, { ok: false, err: chk.reason });
    return sendJson(res, 200, { ok: true, rows: mine(chk.sid) });
  }

  /* ── 我的学习存档（换网址/换电脑后恢复进度）· RESTORE-2026 ── */
  if (req.method === 'GET' && p === '/api/myprogress') {
    const sid = url.searchParams.get('sid') || '';
    const chk = checkRoster(sid, url.searchParams.get('name') || '');
    if (!chk.ok) return sendJson(res, 200, { ok: false, err: chk.reason });
    if (!verifyToken(chk.sid, url.searchParams.get('tk') || '')) return sendJson(res, 200, { ok: false, err: '登录已失效，请回到首页重新登录' });
    const lesson = String(url.searchParams.get('lesson') || '').trim();
    let rec = lesson ? MEM.progress[pkey(chk.sid, lesson)] : null;
    if (!rec) {
      const pre = norm(chk.sid) + '|';
      const ks = Object.keys(MEM.progress).filter((k) => k.startsWith(pre));
      for (const k of ks) {
        const r = MEM.progress[k];
        const ln = String((r && r.lesson) || '');
        if (lesson && ln && (ln === lesson || ln.startsWith(lesson) || lesson.startsWith(ln))) { rec = r; break; }
      }
    }
    return sendJson(res, 200, { ok: true, gates: rec ? (rec.gates || null) : null, state: rec ? (rec.state || null) : null, done: !!(rec && rec.done) });
  }

  /* ── 学生上报：名单 + 令牌双校验，通关自动记录授章 ── */
  if (req.method === 'POST' && p === '/api/report') {
    const d = await readBody(req);
    if (process.env.DEBUG_REPORT) console.log('[report]', JSON.stringify(d).slice(0, 400));
    const chk = checkRoster(d.sid, d.name);
    if (!chk.ok) return sendJson(res, 403, { ok: false, err: chk.reason });
    if (!verifyToken(chk.sid, d.tk)) {
      return sendJson(res, 403, { ok: false, err: '登录已失效，请回到首页重新登录' });
    }

    const lessonRaw = String(d.lesson || '').trim();
    if (!lessonRaw) return sendJson(res, 400, { ok: false, err: '缺少课时标识' });
    /* 课时键统一成短号（5.2 / R1）：门户、互评、试卷都按短号查；带标题的旧键并入短号，历史数据不丢 */
    const lesson = normLesson(lessonRaw) || lessonRaw;
    const pk = pkey(chk.sid, lesson);
    const legacyPk = (lesson !== lessonRaw) ? pkey(chk.sid, lessonRaw) : '';
    if (legacyPk && MEM.progress[legacyPk]) {
      const lg = MEM.progress[legacyPk];
      if (!MEM.progress[pk]) MEM.progress[pk] = lg;
      else {
        const cur = MEM.progress[pk];
        cur.gates = cur.gates || {};
        Object.keys(lg.gates || {}).forEach((g) => { if (lg.gates[g]) cur.gates[g] = true; });
        if (stateScore(lg.state) > stateScore(cur.state)) cur.state = lg.state;
        if (lg.done) cur.done = true;
        if (lg.score != null && (cur.score == null || lg.score > cur.score)) cur.score = lg.score;
      }
      delete MEM.progress[legacyPk];
    }
    const prev = MEM.progress[pk] || {};
    const done = !!(d.done || (d.gates && d.gates.g5));
    /* 关卡进度只增不减：一旦点亮过就不该被后续上报的旧值熄灭。
       典型场景：学生提交作品后服务端已记 g1/g2/g3，但页面里的定时上报还带着
       提交前的旧 gates（g3:false）→ 整体覆盖会把已完成的第三关打回未完成，
       学生就又变成「已提交却进不了第四关」。这里逐关取或。 */
    const mergedGates = Object.assign({}, (prev.gates) || {}, (d.gates) || {});
    ['g1', 'g2', 'g3', 'g4', 'g5'].forEach((k) => {
      if ((prev.gates && prev.gates[k]) || (d.gates && d.gates[k])) mergedGates[k] = true;
    });
    const stIn = stateSnapOf(d.state);
    const stPrev = stateSnapOf(prev.state);
    const stScoreIn = stIn ? stateScore(stIn) : -1;
    const stSnap = stIn ? (stScoreIn >= stateScore(stPrev) ? stIn : stPrev) : stPrev;
    MEM.progress[pk] = {
      sid: chk.sid, name: chk.name, cls: chk.cls, guest: !!chk.guest,
      lesson, lessonTitle: String(d.lessonTitle || prev.lessonTitle || lesson),
      gates: mergedGates,
      score: d.score == null ? (prev.score == null ? null : prev.score) : d.score,
      current: d.current || '',
      elapsed: d.elapsed || 0,
      wrongs: d.wrongs || 0,
      done,
      state: stSnap,
      lastSeen: Date.now(),
    };
    saveStore('progress', PROGRESS_FILE);

    let clear = null;
    if (done) {
      clear = recordClear({
        sid: chk.sid, name: chk.name, cls: chk.cls,
        lesson, lessonTitle: MEM.progress[pk].lessonTitle,
        sec: Number(d.sec) || 0, score: d.score, work: d.work, ts: d.t,
      });
      if (clear) {
        /* 广播的名次同样按班内算（chk.cls 来自名单校验） */
        const row = boardRowOf(clear.sid, lesson, chk.cls);
        broadcast('clear', {
          ...clear,
          rank: row ? row.rank : 0, rankAll: row ? row.rankAll : 0,
          clsTotal: row ? row.clsTotal : 0,
          tier: row ? row.tier : 'bronze', tierName: row ? row.tierName : '敏捷先锋·铜章',
          /* 双轨：掌握度榜（推荐）的分数与章也一并广播，教师端 toast 可同时看到 */
          mastery: row ? row.mastery : null,
          masteryRank: row ? row.masteryRank : 0,
          masteryTier: row ? row.masteryTier : null,
          masteryTierName: row ? row.masteryTierName : '',
        });
      }
    }
    broadcast('report', MEM.progress[pk]);
    /* P2-1 AGS：通关后把成绩回传给学习平台（无 LTI 通道的学生自动跳过，不阻塞响应） */
    if (done && LTI.getLink(chk.sid)) {
      LTI.sendScore(chk.sid, { score: MEM.progress[pk].score, comment: '地球秘境 · ' + MEM.progress[pk].lessonTitle + ' 已通关' }, reqBase(req))
        .then((r) => { if (r && r.ok) console.log('[lti] 成绩已回传', chk.sid, MEM.progress[pk].lesson, r.score); })
        .catch(() => {});
    }
    return sendJson(res, 200, { ok: true, cleared: !!clear });
  }

  /* ── 作品互评：真实作品 + 评分制（名单 + 令牌双校验） ── */
  if (req.method === 'POST' && p === '/api/peer/submit') {
    const d = unpackWork(await readBody(req, BODY_LIMIT_WORK));
    if (d.__tooLarge) return rejectTooLarge(res, d);
    if (d.__packErr) return sendJson(res, 400, { ok: false, err: '作品数据传输出错（打包解析失败），请刷新页面后重试' });
    const chk = peerAuthLenient(d, res); if (!chk) return;
    const title = String(d.title || '').trim().slice(0, 60);
    const html = String(d.html || '');
    const lesson = normLesson(d.lesson);
    if (!title) return sendJson(res, 400, { ok: false, err: '请填写作品标题' });
    if (html.length < 60) return sendJson(res, 400, { ok: false, err: '作品内容太短，不像一份 HTML 作品' });
    if (htmlBytes(html) > PEER_HTML_MAX) return sendJson(res, 413, { ok: false, tooLarge: true, err: '作品约 ' + fmtBytes(htmlBytes(html)) + '，超过单份 ' + fmtBytes(PEER_HTML_MAX) + ' 上限。请把 HTML 里的图片换成外链或压缩后再提交' });
    const id = peerWorkId(chk.sid, lesson);
    MEM.peer.works = MEM.peer.works || {};
    const old = MEM.peer.works[id];
    /* 第三关首次提交：v1 留档；第四关二次修改稿：写回同一 id（同学互评看到的是最新版） */
    const curRel = writeWorkFile(lesson, chk.sid, 'cur', html);
    const oldV1 = old ? (readWorkHtml(old, 'v1') || readWorkHtml(old)) : '';
    const v1Text = old ? (oldV1 || html) : html;
    let v1Rel = (old && old.v1File) || writeWorkFile(lesson, chk.sid, 'v1', v1Text);
    if (!curRel || !v1Rel) { /* 写盘失败保留内联，降级到内存模式不丢数据 */ }
    const rec = {
      id, sid: chk.sid, name: chk.name, cls: chk.cls || '',
      /* 手填名与名单不一致时留档，供教师在看板核对 */
      typedName: chk.typedName || '',
      title, lesson,
      ts: old ? old.ts : Date.now(),
      updatedAt: Date.now(),
      revised: !!(MEM.peer.revise || {})[id],
      revRound: ((MEM.peer.revise || {})[id] || {}).round || 0,
    };
    if (curRel) { rec.htmlFile = curRel; rec.htmlSize = htmlBytes(html); rec.htmlHash = htmlHash(html); }
    else rec.html = html;
    if (v1Rel) { rec.v1File = v1Rel; rec.v1Size = htmlBytes(v1Text); }
    else rec.v1 = v1Text;
    MEM.peer.works[id] = rec;
    peerSave();
    /* 提交作品 = 第三关已完成（顺序锁保证 g1/g2 必然已过）
       → 顺带把 g1/g2/g3 记入服务端进度：学生换设备/清缓存后本机会丢关卡记录，
       有了这份服务端存档，第四关就能凭服务端进度放行，不会被「先完成第三关」拦住 */
    const pk = pkey(chk.sid, lesson);
    const prog = MEM.progress[pk] || {};
    const prevGates = (prog && prog.gates) || {};
    const mergedGates = Object.assign({}, prevGates, { g1: true, g2: true, g3: true });
    ['g1', 'g2', 'g3', 'g4', 'g5'].forEach((k) => { if (prevGates[k]) mergedGates[k] = true; });
    MEM.progress[pk] = {
      sid: chk.sid, name: chk.name, cls: chk.cls, guest: !!chk.guest,
      lesson, lessonTitle: String(prog.lessonTitle || lesson),
      gates: mergedGates,
      score: prog.score == null ? null : prog.score,
      current: prog.current || 'g4',
      elapsed: Number(prog.elapsed) || 0,
      wrongs: Number(prog.wrongs) || 0,
      done: !!(prog.done),
      lastSeen: Date.now(),
    };
    saveStore('progress', PROGRESS_FILE);
    const rs = peerReviewsOf(id);
    broadcast('peer', { type: 'submit', sid: chk.sid, name: chk.name, lesson });
    return sendJson(res, 200, {
      ok: true, workId: id, reviews: rs.length, avg: peerAvg(rs),
      /* 姓名被按名单纠正时告诉前端，让学生知道自己登记的是哪个名字 */
      nameFixed: !!chk.nameFixed, tip: chk.tip || '', savedName: chk.name,
      revised: !!MEM.peer.works[id].revised, revRound: MEM.peer.works[id].revRound,
    });
  }
  if (req.method === 'GET' && p === '/api/peer/tasks') {
    const sid = url.searchParams.get('sid') || '';
    const name = url.searchParams.get('student') || '';
    const lessonRaw = url.searchParams.get('lesson') || '';
    const chk = peerAuthLenient({ sid, name, tk: url.searchParams.get('tk') || '' }, res); if (!chk) return;
    const lesson = normLesson(lessonRaw);
    const mine = peerWorkId(chk.sid, lesson);
    const others = Object.values(MEM.peer.works || {})
      .filter((w) => String(w.lesson || '') === String(lesson) && w.id !== mine)
      .sort((a, b) => (b.ts || 0) - (a.ts || 0));
    const doneCount = Object.values(MEM.peer.reviews || {})
      .filter((r) => r.sid === chk.sid && String(r.lesson || '') === String(lesson)).length;
    /* 待评：同学作品里我还没评的（最多先给 8 份，评完再刷） */
    const todo = others
      .filter((w) => !(MEM.peer.reviews || {})[chk.sid + '::' + w.id])
      .slice(0, 8)
      .map((w) => ({
        id: w.id, title: w.title, student: w.name, cls: w.cls, html: readWorkHtml(w), ts: w.ts,
        revised: !!w.revised, revRound: Number(w.revRound) || 0,
      }));
    /* 只发真实作品：没有任何同学作品时 todo 就是空的，前端如实提示并自动刷新。
       （教师示范作品兜底已下线，见文件上方 REAL-WORKS-ONLY-2026） */
    const myWorkRec = MEM.peer.works[peerWorkId(chk.sid, lesson)] || null;
    const rev = peerReviseOf(peerWorkId(chk.sid, lesson));
    /* 一并返回服务端记录的关卡进度：学生换设备 / 清缓存后本机存档会丢，
       前端据此回填 g1/g2 等前置关卡，不会因为「本机没记录」被顺序锁挡在第四关外 */
    const prog = MEM.progress[pkey(chk.sid, lesson)] || null;
    return sendJson(res, 200, {
      ok: true, lesson, total: others.length, doneCount, todo,
      /* 兼容旧前端字段：示范作品已下线，恒为 false */
      demoUsed: false,
      /* 服务端记录的关卡进度（只增不减，前端取并集回填） */
      gates: (prog && prog.gates) ? prog.gates : {},
      /* 通关条件的另一半：二次修改稿 */
      revised: !!rev, revRound: rev ? rev.round : 0,
      revNote: rev ? rev.note : '',
      revAt: rev ? rev.ts : 0,
      myWork: myWorkRec ? { title: myWorkRec.title, revised: !!myWorkRec.revised, revRound: Number(myWorkRec.revRound) || 0 } : null,
    });
  }

  /* ── AI 点评：把同学的评价整理成「必改清单」 ── */
  if (req.method === 'GET' && p === '/api/peer/aicoach') {
    const sid = url.searchParams.get('sid') || '';
    const name = url.searchParams.get('student') || '';
    const tk = url.searchParams.get('tk') || '';
    const lesson = normLesson(url.searchParams.get('lesson') || '');
    const chk = peerAuthLenient({ sid, name, tk }, res); if (!chk) return;
    if (!isTeacher(req, url) && aiRateLimited(chk.sid)) return aiRateLimitedMsg(res);
    const id = peerWorkId(chk.sid, lesson);
    const work = (MEM.peer.works || {})[id];
    if (!work) {
      return sendJson(res, 200, {
        ok: false, reason: 'nowork',
        err: '还没有提交作品：请先到第三关提交 HTML 作品（提交成功后这里会自动出现 AI 点评）',
      });
    }
    const received = peerReviewsOf(id).map((r) => ({
      reviewer: r.name, score: r.score, good: r.good, bad: r.bad, evidence: r.evidence,
    }));
    /* 规则引擎的结果始终算一份：既是「未配置 key」时的兜底，
       也用来补齐大模型没覆盖到的统计（星级分布、同学原话）。 */
    const workHtmlNow = readWorkHtml(work);
    const rule = aiReviewWork(received, { html: workHtmlNow, lesson });
    const peerAvgScore = peerAvg(received);
    /* 迷思遥测（作品侧）：规则引擎识别出的未涉及知识点 kp → 记一条轻量遥测（source: 'work'） */
    try {
      const kbw = loadLessonKnowledge(lesson);
      const miss = (rule.profile && rule.profile.missingKps) || [];
      miss.slice(0, 3).forEach((mk) => {
        const kpObj = kbw ? kbw.kp.find((x) => x.k === mk.k) : null;
        recordMisconception({
          sid: chk.sid, name: chk.name, cls: chk.cls,
          lesson: kbw ? String(kbw.no) : lesson,
          kpId: mk.k, label: '未涉及：' + String(mk.t || '').slice(0, 30), book: mk.book || '',
          snippet: String(work.title || (rule.profile && rule.profile.title) || '作品').slice(0, 60),
          source: 'work', advice: adviceFromKp(kpObj),
        });
      });
    } catch (e) { /* 遥测失败不影响点评 */ }

    /* 大模型点评（带缓存：作品或评价有变化才重新调用，省钱也更稳定） */
    const refresh = url.searchParams.get('refresh') === '1';
    const sig = String(work.updatedAt || work.ts || 0) + '#' + received.length + '#' + (work.revRound || 0);
    const cache = MEM.peer.ai[id];
    let llm = null, llmErr = '';
    if (cache && cache.sig === sig && !refresh) {
      llm = cache.data;
    } else if (llmReady()) {
      const meta = lessonList().find((l) => l.no === lesson) || {};
      const out = await llmCoach(Object.assign({}, work, { html: workHtmlNow }), received, lesson, meta.title || work.lessonTitle || '');
      if (out.ok) {
        llm = out;
        MEM.peer.ai[id] = { sig, ts: Date.now(), data: out };
        peerSave();
      } else {
        llmErr = out.err || '大模型调用失败';
        /* 失败也要留个短缓存，避免学生连点把失败请求刷爆 */
        MEM.peer.ai[id] = { sig, ts: Date.now(), data: null, err: llmErr };
        peerSave();
      }
    } else {
      llmErr = '未配置大模型 key（data/llm.json 或环境变量 AI_KEY），当前显示规则引擎评述';
    }

    const aiScore = (llm && llm.score != null) ? llm.score : (rule.score == null ? null : rule.score);
    const finalScore = blendScore(peerAvgScore, aiScore);
    const rev = peerReviseOf(id);

    /* 大模型点评优先占用「AI 诊断 / 必改清单」；没有 key 或调用失败时用规则引擎兜底，
       但引擎类型会如实回传，界面据此标注「大模型」还是「规则引擎」。 */
    const merged = Object.assign({}, rule, llm ? {
      head: llm.head || rule.head,
      summary: (llm.summary && llm.summary.length) ? llm.summary.concat(rule.summary.slice(0, 1)) : rule.summary,
      mustFix: llm.mustFix.length ? llm.mustFix : rule.mustFix,
      advice: llm.advice.length ? llm.advice : rule.advice,
      praise: llm.praise.length ? llm.praise.concat(rule.praise.slice(0, 1)) : rule.praise,
    } : {});
    /* 迷思遥测（LLM 侧）：大模型点出的迷思（只认当前课时 kb.kp 的编号） */
    const llmMcs = (llm && Array.isArray(llm.misconceptions)) ? llm.misconceptions : [];
    if (llmMcs.length) {
      try {
        const kbw2 = loadLessonKnowledge(lesson);
        llmMcs.forEach((mm) => {
          recordMisconception({
            sid: chk.sid, name: chk.name, cls: chk.cls,
            lesson: kbw2 ? String(kbw2.no) : lesson,
            kpId: mm.kpId, label: mm.label || '', book: mm.book || '',
            snippet: String(work.title || '').slice(0, 60), source: 'work', advice: mm.advice || '',
          });
        });
      } catch (e) {}
    }
    merged.misconceptions = llmMcs.slice(0, 4).map((x) => ({ kpId: x.kpId, label: x.label, book: x.book || '' }));

    return sendJson(res, 200, Object.assign(merged, {
      lesson, title: work.title, revised: !!work.revised,
      revRound: rev ? rev.round : 0, revNote: rev ? rev.note : '',
      revAt: rev ? rev.ts : 0, noteMin: REVISE_NOTE_MIN,
      /* 评分三件套：同学 50% + 大模型 50% */
      peerScore: peerAvgScore, aiScore, finalScore,
      weight: { peer: 0.5, ai: 0.5 },
      engine: (llm && llm.engine) ? llm.engine : 'rule',
      engineName: (llm && llm.engine === 'llm') ? ('大模型 · ' + (llm.model || '')) : '规则引擎（未配置大模型 key）',
      llmErr: llmErr || '',
      model: (llm && llm.model) || '',
    }));
  }

  /* ── 第四关：二次修改稿上传（必须先有评价、必须写清修改要求、必须真的改了） ── */
  if (req.method === 'POST' && p === '/api/peer/revise') {
    const d = unpackWork(await readBody(req, BODY_LIMIT_WORK));
    if (d.__tooLarge) return rejectTooLarge(res, d);
    if (d.__packErr) return sendJson(res, 400, { ok: false, err: '修改稿数据传输出错（打包解析失败），请刷新页面后重试' });
    const chk = peerAuthLenient(d, res); if (!chk) return;
    const lesson = normLesson(d.lesson);
    const id = peerWorkId(chk.sid, lesson);
    const work = (MEM.peer.works || {})[id];
    if (!work) return sendJson(res, 400, { ok: false, err: '还没有提交作品：请先到第三关提交 HTML 作品' });
    /* 硬门槛一：必须有同学的真实评价，否则「根据评价修改」无从谈起 */
    const rs = peerReviewsOf(id);
    /* 硬门槛一：首轮放宽为「已提交作品 + 已完成 ≥1 份互评」
       原规则要求「必须已被同学评价过」→ 班上第一个提交的人永远等不到评价，
       第四关第二道门槛永远过不去。首轮改用「AI 自检必改清单」作为修改依据：
       同样要写清修改要求、同样要真的改过 HTML，学习强度不减，只是不必空等。 */
    let basedOn = rs.length;
    let basedAvg = peerAvg(rs);
    /* 首轮没有同学评价也允许修改：AI 点评（大模型）本身就是修改依据。
       以前要求「先评过别人一份」才解锁，学生手里已经有 AI 必改清单却改不了，纯属添堵。 */
    if (!rs.length) {
      basedOn = 0;
      basedAvg = null;
    }
    /* 硬门槛二：必须按评价写清「本次修改要求」 */
    const note = String(d.note || '').trim().slice(0, 800);
    if (note.length < REVISE_NOTE_MIN) {
      return sendJson(res, 400, {
        ok: false,
        err: '必须先写清「本次修改要求」（至少 ' + REVISE_NOTE_MIN + ' 字，逐条对照 AI 点评的必改清单写）',
      });
    }
    /* 硬门槛三：必须真的上传改过的 HTML */
    const html = String(d.html || '');
    if (html.length < 60) return sendJson(res, 400, { ok: false, err: '请上传修改后的 HTML 文件（内容太短）' });
    if (htmlBytes(html) > REVISE_HTML_MAX) return sendJson(res, 413, { ok: false, tooLarge: true, err: '修改稿约 ' + fmtBytes(htmlBytes(html)) + '，超过单份 ' + fmtBytes(REVISE_HTML_MAX) + ' 上限。请把 HTML 里的图片换成外链或压缩后再提交' });
    /* 硬门槛四：不能把上一版原封不动再传一次（去掉空白后逐字比较）
       每一轮都要相对「上一版」有实质改进：第 1 轮比第三关原稿，之后每轮比上一轮修改稿。
       （只比第一版的话，第 2、3 轮可以拿同一份稿子反复提交，等于没有真正迭代） */
    const strip = (s) => String(s || '').replace(/\s+/g, '');
    const prevRev = MEM.peer.revise ? MEM.peer.revise[id] : null;
    const lastHtml = prevRev ? readWorkHtml(prevRev) : (readWorkHtml(work, 'v1') || readWorkHtml(work));
    if (strip(html) === strip(lastHtml)) {
      return sendJson(res, 400, {
        ok: false,
        err: prevRev
          ? '这份 HTML 和你上一轮提交的修改稿完全一样。请针对新的必改清单再改一处再上传'
          : '这份 HTML 和第三关提交的原稿完全一样。请按必改清单真的改一处再上传',
      });
    }
    MEM.peer.revise = MEM.peer.revise || {};
    const prev = prevRev;
    const round = prev ? (Number(prev.round) || 1) + 1 : 1;
    if (round > REVISE_MAX_ROUNDS) {
      return sendJson(res, 400, { ok: false, err: '本课时最多 ' + REVISE_MAX_ROUNDS + ' 轮修改，已达上限' });
    }
    /* 修改稿落盘 + 元数据入内存（HTML 不进 peer.json） */
    const revRel = writeWorkFile(lesson, chk.sid, 'rev', html);
    const revRec = {
      id, sid: chk.sid, name: chk.name, cls: chk.cls || '', lesson,
      note, round, basedOn, basedAvg,
      /* basedOn=0 表示首轮没有同学评价，修改依据是 AI 自检清单 */
      selfRound: !rs.length,
      prevNote: prev ? prev.note : '', ts: Date.now(),
    };
    if (revRel) { revRec.htmlFile = revRel; revRec.htmlSize = htmlBytes(html); revRec.htmlHash = htmlHash(html); }
    else revRec.html = html;
    MEM.peer.revise[id] = revRec;
    /* 作品本体同步为最新版：同学后续互评看到的是改过的稿 */
    if (!work.v1File && !readWorkHtml(work, 'v1')) {
      const orig = readWorkHtml(work);
      if (orig) { const rel1 = writeWorkFile(lesson, chk.sid, 'v1', orig); if (rel1) { work.v1File = rel1; work.v1Size = htmlBytes(orig); } }
    }
    const curRel = writeWorkFile(lesson, chk.sid, 'cur', html);
    if (curRel) { work.htmlFile = curRel; work.htmlSize = htmlBytes(html); work.htmlHash = htmlHash(html); delete work.html; }
    else work.html = html;
    work.revised = true;
    work.revRound = round;
    work.updatedAt = Date.now();
    peerSave();
    broadcast('peer', { type: 'revise', sid: chk.sid, name: chk.name, lesson, round });
    return sendJson(res, 200, {
      ok: true, round, revRound: round, revised: true,
      basedOn, basedAvg, selfRound: !rs.length, noteTs: Date.now(),
    });
  }
  if (req.method === 'POST' && p === '/api/peer/review') {
    const d = await readBody(req);
    const chk = peerAuthLenient(d, res); if (!chk) return;
    const targetId = String(d.targetId || '');
    const lesson = String(d.lesson || '');
    let work = (MEM.peer.works || {})[targetId];
    /* 只允许评价真实学生作品（示范作品兜底已下线） */
    if (!work) return sendJson(res, 404, { ok: false, err: '这份作品不存在或已被清除' });
    if (work.sid === chk.sid) return sendJson(res, 400, { ok: false, err: '不能评价自己的作品' });
    const score = Number(d.score);
    if (!Number.isInteger(score) || score < 1 || score > 5) {
      return sendJson(res, 400, { ok: false, err: '评分必须是 1—5 的整数' });
    }
    const pick = (k) => String(d[k] == null ? '' : d[k]).trim().slice(0, PEER_TEXT_MAX);
    const good = pick('good'), bad = pick('bad'), evidence = pick('evidence');
    if (good.length < 2 || bad.length < 2 || evidence.length < 2) {
      return sendJson(res, 400, { ok: false, err: '一处好、一处错、课本依据三项都要填写' });
    }
    MEM.peer.reviews = MEM.peer.reviews || {};
    MEM.peer.reviews[chk.sid + '::' + targetId] = {
      sid: chk.sid, name: chk.name, targetId, targetName: work.name, lesson: work.lesson,
      score, good, bad, evidence, ts: Date.now(),
    };
    peerSave();
    const rs = peerReviewsOf(targetId);
    broadcast('peer', { type: 'review', targetId, targetName: work.name, score });
    return sendJson(res, 200, { ok: true, reviews: rs.length, avg: peerAvg(rs) });
  }
  if (req.method === 'GET' && p === '/api/peer/myscore') {
    const sid = url.searchParams.get('sid') || '';
    const name = url.searchParams.get('student') || '';
    const tk = url.searchParams.get('tk') || '';
    const lessonRaw = url.searchParams.get('lesson') || '';
    const chk = peerAuthLenient({ sid, name, tk }, res); if (!chk) return;
    const myWorks = Object.values(MEM.peer.works || {}).filter((w) => w.sid === chk.sid);
    /* AI 点评：按本次课时的作品生成（带课时号时只算该课时的作品与收到的评价，不能混入别的课时） */
    const lesson = normLesson(lessonRaw);
    const scopedWorks = lesson ? myWorks.filter((w) => normLesson(w.lesson) === lesson) : myWorks;
    const received = [];
    scopedWorks.forEach((w) => peerReviewsOf(w.id).forEach((r) => received.push({
      reviewer: r.name, score: r.score, good: r.good, bad: r.bad, evidence: r.evidence,
      workTitle: w.title, ts: r.ts,
    })));
    received.sort((a, b) => (b.ts || 0) - (a.ts || 0));
    const targetId = lesson ? peerWorkId(chk.sid, lesson)
      : (myWorks[0] ? myWorks[0].id : '');
    const tw = (MEM.peer.works || {})[targetId];
    const ai = tw ? aiReviewWork(received, { html: readWorkHtml(tw), lesson }) : null;
    const rev = targetId ? peerReviseOf(targetId) : null;
    return sendJson(res, 200, {
      ok: true, received, avg: peerAvg(received), count: received.length,
      ai, noteMin: REVISE_NOTE_MIN,
      revise: rev ? {
        round: rev.round, note: rev.note, ts: rev.ts,
        basedOn: rev.basedOn, basedAvg: rev.basedAvg,
        size: rev.htmlSize != null ? rev.htmlSize : htmlBytes(readWorkHtml(rev)),
      } : null,
      revised: !!rev,
      revRound: rev ? rev.round : 0,
      works: myWorks.map((w) => ({
        title: w.title, avg: peerAvg(peerReviewsOf(w.id)), reviews: peerReviewsOf(w.id).length,
        lesson: w.lesson, revised: !!w.revised, revRound: Number(w.revRound) || 0,
      })),
    });
  }
  if (req.method === 'GET' && p === '/api/peer/top') {
    const lesson = normLesson(url.searchParams.get('lesson') || '');
    /* 学生端：按本人班级给榜（sid+student+tk 校验）；教师端：cls 参数筛选，不传则给全年级 */
    const sid = url.searchParams.get('sid') || '';
    let scopeCls = url.searchParams.get('cls') || '';
    if (sid) {
      /* 兼容两种参数名：peerUrl 带的是 name，这里 student / name 都收 */
      const who = url.searchParams.get('student') || url.searchParams.get('name') || '';
      const chk = peerAuthLenient({ sid, student: who, tk: url.searchParams.get('tk') || '' }, res);
      if (!chk) return;
      scopeCls = chk.cls;   /* 以名单里的班级为准，学生不能伪造 */
    }
    const top = peerTopList(lesson, 10, scopeCls);
    return sendJson(res, 200, {
      ok: true, top, scope: scopeCls ? normCls(scopeCls) : '全年级',
      totalWorks: Object.values(MEM.peer.works || {}).filter((w) => !lesson || String(w.lesson || '') === String(lesson)).length,
      totalReviews: Object.values(MEM.peer.reviews || {}).filter((r) => !lesson || String(r.lesson || '') === String(lesson)).length,
    });
  }
  if (req.method === 'POST' && p === '/api/peer/badge') {
    const d = await readBody(req);
    const chk = peerAuthLenient(d, res); if (!chk) return;
    const lesson = String(d.lesson || '');
    const rank = Number(d.rank) || 0, avg = Number(d.avg) || 0;
    const key = String(lesson) + '|' + norm(chk.sid);
    MEM.peer.badges = MEM.peer.badges || {};
    const old = MEM.peer.badges[key];
    const better = !old || (avg > (old.avg || 0)) || (avg === (old.avg || 0) && rank < (old.rank || 999));
    if (better) {
      MEM.peer.badges[key] = { sid: chk.sid, name: chk.name, cls: chk.cls || '', lesson, rank, avg, ts: Date.now() };
      peerSave();
    }
    broadcast('peer', { type: 'badge', sid: chk.sid, name: chk.name, rank, avg });
    return sendJson(res, 200, { ok: true, rank, avg, saved: !!better });
  }

  /* ── 教师端（需口令） ── */
  /* 探究活动 · AI 助教（只追问 / 只体检 / 多轮苏格拉底对话）· ACT-COACH-2026 + GEO-SOCRATIC-FSM-2026 */
  if (req.method === 'POST' && p === '/api/act/coach') {
    const d = await readBody(req, BODY_LIMIT_DEFAULT);
    if (!d || d.__tooLarge) return sendJson(res, 413, { ok: false, err: '提交内容太长，请精简后再试' });
    /* 鉴权：教师口令直接放行；学生必须带有效 sid + tk（peerAuthLenient 同时兼容名单姓名） */
    const teacher = isTeacher(req, url);
    let sid = norm(d.sid) || 'teacher';
    let me = { sid: sid, name: '', cls: '' };
    if (!teacher) {
      const chk = peerAuthLenient(d, res); if (!chk) return;
      sid = chk.sid;
      me = { sid: chk.sid, name: chk.name || '', cls: chk.cls || '' };
    }
    const stage = (d.stage === 'review' || d.stage === 'chat') ? d.stage : 'probe';
    const coreSnippet = (x) => [x && x.hypo, x && x.pred, x && x.argue, x && x.memo, x && x.report,
      x && x.studentReply, x && x.reply, x && x.answer].filter(Boolean).join(' ').replace(/\s+/g, ' ').trim().slice(0, 60);

    /* ── 多轮苏格拉底对话（stage: 'chat'） ── */
    if (stage === 'chat') {
      const kbC = loadLessonKnowledge(d.lesson || d.uid);
      if (!kbC) return sendJson(res, 200, { ok: false, err: '这个课时暂未接入课标知识库，无法开启多轮追问' });
      const lessonNo = String(kbC.no || normLesson(d.lesson || d.uid));
      const studentReply = String(d.studentReply != null ? d.studentReply : (d.reply != null ? d.reply : (d.answer || ''))).trim().slice(0, 500);
      let sess = getCoachSession(sid, lessonNo);
      if (d.reset === true || d.reset === '1' || !sess) sess = newCoachSession();
      else if (sess.updatedAt && (Date.now() - sess.updatedAt) > 2 * 3600 * 1000) sess = newCoachSession();
      const turnNo = Number(sess.turn) || 0;
      const curStage = SOCRATIC_STAGES.indexOf(sess.stage) >= 0 ? sess.stage : 'diagnose';
      /* 认知卸载防护：先想够时间、先写自己的解释，才给支架（教师与单句提示请求豁免） */
      if (!teacher && !d.hint) {
        const thinkMs = Math.max(0, Number(d.thinkMs) || 0);
        const selfExplain = String(d.selfExplain || '').trim().slice(0, 300);
        if (turnNo === 0 && thinkMs < 15000) {
          return sendJson(res, 200, { ok: false, needThink: true, err: '先自己想 15 秒，再点「请教导师」' });
        }
        if (turnNo > 0 && selfExplain.length < 10) {
          return sendJson(res, 200, { ok: false, needSelfExplain: true, err: '先用一句话写下你自己的解释（至少 10 字），再求助' });
        }
        sess.thinkMs = thinkMs; sess.selfExplain = selfExplain;
      }
      /* 交互沙盘的实时参数快照（如「云量=85%，CO₂=1.0×，ΔT=4.2℃」）随请求一起带给 AI 导师 */
      const sandboxTxt = String(d.sandbox || d.sandboxText || '').replace(/\s+/g, ' ').trim().slice(0, 400);
      const ck = actCacheKey(sid, { studentReply: studentReply, uid: d.uid || d.lesson }, 'chat', { turn: turnNo, lesson: lessonNo, sandbox: sandboxTxt });
      const cached = actCacheGet(ck);
      if (cached) return sendJson(res, 200, Object.assign({}, cached, { cached: true }));
      if (!teacher && aiRateLimited(sid)) return aiRateLimitedMsg(res);

      let replyObj = null, guardTriggered = false, engine = 'rule', engineName = '规则引擎（四阶苏格拉底状态机）', llmErr = '';
      if (llmReady()) {
        const cfg = llmCfg();
        const textOf = (x) => String(x && x.reply || '') + ' ' + String(x && x.scaffoldHint || '');
        let out = await llmChat(cfg, kbC, sess, curStage, studentReply, { sandboxText: sandboxTxt });
        if (!out.ok) { llmErr = out.err || '大模型调用失败'; }
        else {
          const g = guardSocraticOutput(textOf(out), kbC, { stage: curStage });
          if (!g.ok) {
            guardTriggered = true;
            const re = await llmChat(cfg, kbC, sess, curStage, studentReply, {
              sandboxText: sandboxTxt,
              rewriteNote: '上一版触发了防泄题护栏（' + g.reasons.join('、') + '），请改写为只提问、给线索，绝不给结论、正确数值或标准答案的引导语。',
            });
            if (re.ok && guardSocraticOutput(textOf(re), kbC, { stage: curStage }).ok) out = re;
            else out = null;
          }
          if (out) { engine = 'llm'; engineName = '大模型 · ' + cfg.model; replyObj = out; }
        }
      }
      if (!replyObj) {
        const t = safeSocraticReply(kbC, curStage, turnNo);
        replyObj = { ok: true, reply: t.reply, scaffoldHint: t.scaffoldHint, misconceptions: [] };
        if (llmErr) replyObj.llmErr = llmErr;
      }
      /* 学生回复里的规则迷思识别（LLM 没给出时补位） */
      let mcs = Array.isArray(replyObj.misconceptions) ? replyObj.misconceptions.slice() : [];
      if (!mcs.length) mcs = detectMisconceptionsRule(studentReply, kbC);
      /* 合并进会话迷思清单 + 记遥测 */
      const merged2 = (Array.isArray(sess.misconceptions) ? sess.misconceptions : []).slice();
      mcs.forEach((m) => {
        const kpId = String((m && m.kpId) || '').trim(); if (!kpId) return;
        const kpObj = kbC.kp.find((x) => x.k === kpId) || null;
        const lab = String((m && m.label) || (kpObj && kpObj.t) || '').slice(0, 40);
        if (!merged2.some((x) => x && x.kpId === kpId)) {
          merged2.push({ kpId: kpId, label: lab, book: (m && m.book) || (kpObj && kpObj.book) || '', evidence: String((m && m.evidence) || studentReply || '').slice(0, 60) });
        }
        recordMisconception({
          sid: sid, name: me.name, cls: me.cls, lesson: lessonNo, kpId: kpId, label: lab,
          book: (m && m.book) || (kpObj && kpObj.book) || '', snippet: studentReply || (m && m.evidence) || String(d.hypo || ''),
          source: 'coach', advice: (m && m.advice) || adviceFromKp(kpObj),
        });
      });
      /* 记录对话历史 */
      const ts = Date.now();
      replyObj.llmErr = replyObj.llmErr || llmErr || '';
      let replyText = String(replyObj.reply || '');
      let hintText = String(replyObj.scaffoldHint || '');
      /* 防死循环保底：第 4 轮仍无突破时给出半填空因果框架（绝不吐标准答案） */
      if (turnNo + 1 >= SOCRATIC_MAX_TURNS) {
        const fb = halfBlankFrame(kbC);
        hintText = (hintText ? hintText + ' ' : '') + fb;
      }
      sess.history.push({ role: 'student', text: studentReply, ts: ts });
      sess.history.push({ role: 'coach', text: replyText, ts: ts });
      sess.turn = turnNo + 1;
      sess.misconceptions = merged2.slice(-8);
      const usedStage = curStage;
      const nextStage = nextSocraticStage(curStage);
      sess.stage = nextStage;
      saveCoachSession(sid, lessonNo, sess);
      const fsm = {
        stage: usedStage, stageName: SOCRATIC_STAGE_NAME[usedStage] || '',
        nextStage: nextStage, nextStageName: SOCRATIC_STAGE_NAME[nextStage] || '',
        turn: sess.turn, maxTurns: SOCRATIC_MAX_TURNS,
        reply: replyText, scaffoldHint: hintText,
        misconceptions: sess.misconceptions.map((x) => ({ kpId: x.kpId, label: x.label, book: x.book || '', evidence: x.evidence || '' })),
        history: sess.history.slice(-8),
      };
      const outObj = {
        ok: true, engine: engine, engineName: engineName, llmErr: replyObj.llmErr || '',
        guardTriggered: guardTriggered, cached: false,
        questions: [replyText].filter(Boolean), tips: hintText ? [hintText] : [], checklist: [], summary: '',
        sandbox: sandboxTxt,
        fsm: fsm,
      };
      actCacheSet(ck, outObj);
      return sendJson(res, 200, outObj);
    }

    /* ── 原有 probe / review（入参 / 出参 100% 向下兼容） ── */
    const ctx = Object.assign({}, d, { stage });
    const kb = loadLessonKnowledge(d.lesson || d.uid);
    const ck = actCacheKey(sid, d, stage);
    const cached = actCacheGet(ck);
    if (cached) return sendJson(res, 200, Object.assign({}, cached, { cached: true }));
    if (!teacher && aiRateLimited(sid)) return aiRateLimitedMsg(res);
    let out;
    if (llmReady()) {
      out = await llmAct(ctx);
      if (!out.ok) {
        const fb = stage === 'review' ? actRuleReview(ctx) : actRuleProbe(ctx);
        fb.llmErr = out.err || '大模型调用失败';
        fb.guardTriggered = false;
        out = fb;
      } else if (stage === 'probe') {
        /* 防泄题护栏：LLM 输出返回学生前必须过代码级网关 */
        const txt = [(out.questions || []).join(' '), out.gap || '', out.hint || ''].join(' ');
        const g = guardSocraticOutput(txt, kb, { stage: 'probe' });
        out.guardTriggered = false;
        if (!g.ok) {
          const re = await llmAct(ctx, {
            rewriteNote: '上一版触发了防泄题护栏（' + g.reasons.join('、') + '）：上一版输出中包含直给答案或课时结论。请改写为只提问、只指向可核对的数据或教材位置，严禁给出结论、正确数值、正确答案。',
          });
          let ok2 = false;
          if (re.ok) {
            const reTxt = [(re.questions || []).join(' '), re.gap || '', re.hint || ''].join(' ');
            ok2 = guardSocraticOutput(reTxt, kb, { stage: 'probe' }).ok;
          }
          if (ok2) out = Object.assign({}, re, { guardTriggered: true });
          else out = guardedFallbackProbe(ctx, kb);
        }
      } else {
        out.guardTriggered = false;
      }
    } else {
      out = stage === 'review' ? actRuleReview(ctx) : actRuleProbe(ctx);
      out.guardTriggered = false;
    }
    /* 迷思遥测：识别出的迷思（LLM / 规则）→ 写 data/misconceptions.json */
    const mcs0 = Array.isArray(out.misconceptions) ? out.misconceptions : [];
    if (!teacher && sid && mcs0.length) {
      mcs0.forEach((m) => {
        const kpId = String((m && m.kpId) || '').trim(); if (!kpId) return;
        const kpObj = kb ? kb.kp.find((x) => x.k === kpId) : null;
        recordMisconception({
          sid: sid, name: me.name, cls: me.cls,
          lesson: kb ? String(kb.no) : normLesson(d.lesson || d.uid), kpId: kpId,
          label: (m && m.label) || (kpObj && kpObj.t) || '', book: (m && m.book) || (kpObj && kpObj.book) || '',
          snippet: coreSnippet(d), source: 'coach', advice: (m && m.advice) || adviceFromKp(kpObj),
        });
      });
    }
    actCacheSet(ck, out);
    return sendJson(res, 200, out);
  }

  /* ── 第五关错因定位微自省上报（3.2 / 3.3 变式题连错 3 次后）· SELFCHECK-2026 ──
     学生必须勾选主要错因类型 + 写下 1 句 ≥10 字的修正理解才解锁放行；
     该错因同时写入教师迷思雷达（source 记 coach，落 data/misconceptions.json）。 */
  if (req.method === 'POST' && p === '/api/act/selfcheck') {
    const d = await readBody(req, BODY_LIMIT_DEFAULT);
    if (!d || d.__tooLarge) return sendJson(res, 413, { ok: false, err: '提交内容太长，请精简后再试' });
    const teacher = isTeacher(req, url);
    let sid = norm(d.sid) || 'teacher';
    let me = { sid: sid, name: '', cls: '' };
    if (!teacher) {
      const chk = peerAuthLenient(d, res); if (!chk) return;
      sid = chk.sid; me = { sid: chk.sid, name: chk.name || '', cls: chk.cls || '' };
    }
    const CAUSES = ['概念混淆', '因果倒置', '读图漏信息', '表述绝对化'];
    const cause = String(d.cause || '').trim();
    if (CAUSES.indexOf(cause) < 0) return sendJson(res, 400, { ok: false, err: '请先勾选最主要的错因类型（概念混淆 / 因果倒置 / 读图漏信息 / 表述绝对化）' });
    const fixText = String(d.fixText || d.fix || '').trim().replace(/\s+/g, ' ').slice(0, 200);
    if (fixText.length < 10) return sendJson(res, 400, { ok: false, err: '请用一句自己的话写下修正后的理解（不少于 10 个字）' });
    const kb = loadLessonKnowledge(d.lesson || d.uid) || null;
    const lessonNo = kb ? String(kb.no) : normLesson(d.lesson || d.uid);
    const kpId = String(d.kpId || '').trim().slice(0, 30);
    const kpObj = ((kb && kb.kp) || []).find((x) => x.k === kpId) || null;
    const kpTitle = String((kpObj && kpObj.t) || d.kpTitle || '第五关变式题').slice(0, 30);
    if (!teacher && sid) {
      try {
        recordMisconception({
          sid: sid, name: me.name, cls: me.cls, lesson: lessonNo,
          kpId: kpId || ('selfcheck-' + cause), label: kpTitle + '｜' + cause,
          book: String((kpObj && kpObj.book) || d.book || '').slice(0, 30),
          snippet: fixText.slice(0, 60), source: 'coach', advice: adviceFromKp(kpObj),
        });
      } catch (e) { /* 遥测失败不影响学生解锁放行 */ }
    }
    return sendJson(res, 200, { ok: true, saved: true, cause: cause, lesson: lessonNo, kpId: kpId });
  }

  if (p.startsWith('/api/') && p !== '/api/award') {
    if (!isTeacher(req, url)) {
      return sendJson(res, 401, { ok: false, err: '需要教师口令' });
    }
  }

  /* ── 运行监控：教师端指标与错误日志 ── */
  if (p === '/api/metrics' && req.method === 'GET') {
    const st = STORE.stats();
    const bks = STORE.listBackups(BACKUP_DIR);
    return sendJson(res, 200, {
      ok: true, uptime: Math.round(process.uptime()),
      rssMB: Math.round(process.memoryUsage().rss / 1048576),
      heapMB: Math.round(process.memoryUsage().heapUsed / 1048576),
      store: st.ready ? (st.driver === 'cloud' ? 'cloud' : 'sqlite') : 'json-fallback', storeRows: st.stores || {},
      backups: bks.length, lastBackup: bks.length ? bks[0].name : '',
      counts: {
        progress: Object.keys(MEM.progress || {}).length,
        open: Object.keys(MEM.open || {}).length,
        practice: Object.keys(MEM.practice || {}).length,
        assess: Object.keys(MEM.assess || {}).length,
        survey: Object.keys(MEM.survey || {}).length,
        parentLocks: PARENT_FAIL.size,
      },
      ts: Date.now(),
    });
  }
  if (p === '/api/logs' && req.method === 'GET') {
    let lines = [];
    try { lines = fs.readFileSync(ERROR_LOG, 'utf8').trim().split('\n').filter(Boolean).slice(-60); } catch (e) {}
    return sendJson(res, 200, { ok: true, lines: lines.map((s) => { try { return JSON.parse(s); } catch (e) { return { raw: s }; } }) });
  }

  /* ── 教师后台：课时内容总览（逐关逐题，含答案与解析） ── */
  if (req.method === 'GET' && p === '/api/admin/catalog') {
    return sendJson(res, 200, { ok: true, app: '课时内容后台', lessons: adminCatalog() });
  }
  if (req.method === 'GET' && p === '/api/admin/lesson') {
    const no = String(url.searchParams.get('no') || '').trim();
    const one = lessonList().find((x) => x.no === no || x.dir === no);
    if (!one) return sendJson(res, 404, { ok: false, err: '没有这个课时：' + no });
    let data;
    try { data = adminLessonData(one.dir); } catch (e) {
      return sendJson(res, 500, { ok: false, err: '读取失败：' + e.message });
    }
    return sendJson(res, 200, {
      ok: true,
      no: one.no, title: one.title, dir: one.dir, url: one.url,
      mainFile: data.mainFile,
      files: data.files || [],
      broken: data.broken || [],
      main: data.main || {},
      dialogue: data.dialogue || {},
      badges: data.badges || {},
    });
  }

  if (req.method === 'GET' && p === '/api/live') {
    res.writeHead(200, {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-cache, no-transform',
      Connection: 'keep-alive',
      'X-Accel-Buffering': 'no',
    });
    res.write('retry: 3000\n\n');
    res.write(`event: snapshot\ndata: ${JSON.stringify(summarize())}\n\n`);
    clients.add(res);
    req.on('close', () => clients.delete(res));
    return;
  }
  if (req.method === 'GET' && p === '/api/snapshot') return sendJson(res, 200, summarize());
  if (req.method === 'GET' && p === '/api/board') {
    const sortBy = url.searchParams.get('sort') === 'speed' ? 'speed' : 'mastery';
    const rows = boardList(url.searchParams.get('lesson') || '', url.searchParams.get('cls') || '', sortBy);
    /* 各班在本课时的分榜（教师端可展开对比）；双轨字段一并透出 */
    const byCls = {};
    rows.forEach((r) => {
      const c = normCls(r.cls);
      (byCls[c] = byCls[c] || []).push({
        sid: r.sid, name: r.name, rank: r.rank, rankAll: r.rankAll, sec: r.sec, tierName: r.tierName,
        mastery: r.mastery, masteryRank: r.masteryRank, masteryTier: r.masteryTier, masteryTierName: r.masteryTierName,
        speedRank: r.speedRank, speedTier: r.speedTier, speedTierName: r.speedTierName,
      });
    });
    return sendJson(res, 200, { ok: true, sortBy, total: rows.length, list: rows, byCls, classes: Object.keys(byCls).sort() });
  }
  if (req.method === 'POST' && (p === '/api/reset' || p === '/api/board_reset')) {
    if (p === '/api/reset') {
      MEM.progress = {}; flushStoreSync('progress');
      /* 第二阶段新增两表一并清空 */
      MEM.coach_sessions = {}; flushStoreSync('coach_sessions');
      MEM.misconceptions = {}; flushStoreSync('misconceptions');
    }
    MEM.board = {}; flushStoreSync('board');
    summaryDirty = true;
    broadcast('snapshot', summarize());
    return sendJson(res, 200, { ok: true });
  }
  /* 清空作品互评数据（教师） */
  if (req.method === 'POST' && p === '/api/peer/reset') {
    /* 教师专属：清空全班互评数据（学生端只能清自己的本机记录） */
    if (!isTeacher(req, url)) return sendJson(res, 401, { ok: false, err: '需要教师口令' });
    MEM.peer = { works: {}, reviews: {}, badges: {}, revise: {}, ai: {} };
    try { fs.rmSync(WORKS_DIR, { recursive: true, force: true }); } catch (e) {}
    flushStoreSync('peer');
    summaryDirty = true;
    broadcast('snapshot', summarize());
    return sendJson(res, 200, { ok: true });
  }
  /* 完整快照备份（含进度与授章榜）：抵御"重新部署覆盖云端数据"
     v2：作品 HTML 不在 peer.json 里，导出时按需读盘并把 html / v1 / revise.html 内联回 JSON，
     字段名与 v1 备份完全兼容（老恢复脚本照样认）。 */
  if (req.method === 'GET' && p === '/api/backup') {
    const stamp = new Date().toISOString().replace(/[:.]/g, '-');
    const peerOut = Object.assign({}, MEM.peer);
    const worksOut = {};
    Object.keys(MEM.peer.works || {}).forEach((k) => {
      const w = MEM.peer.works[k] || {};
      worksOut[k] = Object.assign({}, w, { html: readWorkHtml(w), v1: readWorkHtml(w, 'v1') });
    });
    const reviseOut = {};
    Object.keys(MEM.peer.revise || {}).forEach((k) => {
      const r = MEM.peer.revise[k] || {};
      reviseOut[k] = Object.assign({}, r, { html: readWorkHtml(r) });
    });
    peerOut.works = worksOut;
    peerOut.revise = reviseOut;
    const bundle = {
      version: 2, app: '地球秘境·公网课堂',
      exportedAt: new Date().toISOString(),
      rosterCount: ROSTER_COUNT,
      progress: MEM.progress, board: MEM.board, peer: peerOut, exam: MEM.exam,
      /* 第二阶段：多轮苏格拉底会话 + 全班迷思概念遥测一并入包 */
      coachSessions: MEM.coach_sessions, misconceptions: MEM.misconceptions,
    };
    res.writeHead(200, {
      'Content-Type': MIME['.json'],
      'Content-Disposition': 'attachment; filename="geo-classroom-backup-' + stamp + '.json"',
    });
    return res.end(JSON.stringify(bundle));
  }
  /* 从备份整体恢复（会覆盖当前数据）
     备份里内联的作品 HTML 重新拆回 data/works/；新旧格式（v1 内联 / v2 带文件名索引）都认。 */
  if (req.method === 'POST' && p === '/api/restore') {
    const d = await readBody(req, 128 * 1024 * 1024);
    if (d && d.__tooLarge) return sendJson(res, 413, { ok: false, tooLarge: true, err: '备份文件太大（上限 128 MB）' });
    let bundle = null;
    try {
      if (typeof d.bundleBase64 === 'string' && d.bundleBase64) {
        bundle = JSON.parse(Buffer.from(d.bundleBase64, 'base64').toString('utf8'));
      } else bundle = d.bundle || d;
    } catch (e) { bundle = null; }
    if (!bundle || typeof bundle !== 'object') return sendJson(res, 400, { ok: false, err: '这不是本课堂的备份文件' });
    if (!bundle.progress && !bundle.board && !bundle.peer && !bundle.exam && !bundle.coachSessions && !bundle.misconceptions) return sendJson(res, 400, { ok: false, err: '备份内容为空：缺少 progress / board' });
    MEM.progress = (bundle.progress && typeof bundle.progress === 'object') ? bundle.progress : {};
    MEM.board = (bundle.board && typeof bundle.board === 'object') ? bundle.board : {};
    MEM.peer = adoptPeerBundle((bundle.peer && typeof bundle.peer === 'object') ? bundle.peer : null);
    /* 考试表：备份里没有 exam 就保持原样（老备份兼容），别把已有成绩清空 */
    if (bundle.exam && typeof bundle.exam === 'object') MEM.exam = bundle.exam;
    /* 第二阶段两表：整体替换（老备份没有这两项时恢复为空表） */
    MEM.coach_sessions = (bundle.coachSessions && typeof bundle.coachSessions === 'object' && !Array.isArray(bundle.coachSessions)) ? bundle.coachSessions : {};
    MEM.misconceptions = (bundle.misconceptions && typeof bundle.misconceptions === 'object' && !Array.isArray(bundle.misconceptions)) ? bundle.misconceptions : {};
    flushStoreSync('progress');
    flushStoreSync('board');
    flushStoreSync('peer');
    flushStoreSync('coach_sessions');
    flushStoreSync('misconceptions');
    if (bundle.exam && typeof bundle.exam === 'object') flushStoreSync('exam');
    summaryDirty = true;
    broadcast('snapshot', summarize());
    return sendJson(res, 200, {
      ok: true,
      progress: Object.keys(MEM.progress).length,
      board: Object.keys(MEM.board).length,
      exam: Object.keys(MEM.exam).length,
      coachSessions: Object.keys(MEM.coach_sessions).length,
      misconceptions: Object.keys(MEM.misconceptions).length,
    });
  }
  /* ── 教师：配置大模型 key（只写服务端 data/llm.json，绝不下发到前端） ──
     GET  /api/teacher/llm?token=…           查当前状态
     POST /api/teacher/llm  {key, base, model} 写入并立刻试调一次 */
  if (p === '/api/teacher/llm') {
    if (!isTeacher(req, url)) return sendJson(res, 403, { ok: false, err: '需要教师口令' });
    if (req.method === 'GET') {
      const c = llmCfg();
      return sendJson(res, 200, {
        ok: true, configured: !!c.key, base: c.base, model: c.model,
        keyTail: c.key ? c.key.slice(-4) : '',
      });
    }
    const d = await readBody(req);
    const key = String(d.key || '').trim();
    if (!key) return sendJson(res, 400, { ok: false, err: '请提供大模型 key' });
    const base = String(d.base || llmCfg().base || 'https://api.deepseek.com').trim().replace(/\/$/, '');
    const model = String(d.model || llmCfg().model || 'deepseek-chat').trim();
    try {
      if (!fs.existsSync(PRIVATE_DIR)) fs.mkdirSync(PRIVATE_DIR, { recursive: true });
      fs.writeFileSync(LLM_FILE, JSON.stringify({ key, base, model }, null, 1), 'utf8');
    } catch (e) { return sendJson(res, 500, { ok: false, err: '写入失败：' + e.message }); }
    /* 立刻试调一次：地址或模型名不对时当场暴露，不留「填了 key 却一直走规则引擎」的坑 */
    const probe = await httpJsonPost(base + '/chat/completions', {
      model, messages: [{ role: 'system', content: '你是助教' }, { role: 'user', content: '只回复 OK' }],
      max_tokens: 8, stream: false,
    }, { Authorization: 'Bearer ' + key }, 20000);
    return sendJson(res, 200, {
      ok: true, configured: true, base, model,
      probeOk: !!probe.ok, probeErr: probe.ok ? '' : (probe.err || '试调失败'),
    });
  }

  /* 单个学生在单个课时的数据重置（教师口令保护）
     用途：① 教师误操作后补救；② 自动化验收脚本需要可重复运行，
           每次先把自己造出来的测试数据清干净，避免「上一轮残留」污染断言。
     只删指定 sid + 指定课时的记录，其余数据一律不动。 */
  if (req.method === 'POST' && p === '/api/reset-student') {
    if (!isTeacher(req, url)) return sendJson(res, 403, { ok: false, err: '需要教师口令' });
    const d = await readBody(req);
    const sid = norm(d.sid);
    const lesson = normLesson(d.lesson);
    if (!sid) return sendJson(res, 400, { ok: false, err: '缺少学号 sid' });
    let n = 0;

    /* 进度：键里含学号与课时标识，两种写法都要覆盖 */
    Object.keys(MEM.progress).forEach((k) => {
      const rec = MEM.progress[k] || {};
      const kSid = String(k).split('|')[0];
      const kLesson = String(k).split('|').slice(1).join('|');
      if (kSid !== sid) return;
      if (lesson && normLesson(kLesson) !== lesson && String(rec.lesson || '') !== lesson) return;
      delete MEM.progress[k]; n++;
    });
    if (d.purgeProgress !== false) saveStore('progress', PROGRESS_FILE);

    /* 互评：作品 / 评价 / 修改稿 / 徽章（作品 HTML 在 data/works/ 的文件一并清理） */
    const P = MEM.peer;
    const dropWorkFiles = (k) => {
      const w = (P.works || {})[k] || {};
      delWorkFile(w.htmlFile); delWorkFile(w.v1File);
      const rv = (P.revise || {})[k];
      if (rv) delWorkFile(rv.htmlFile);
    };
    const wid = peerWorkId(sid, lesson || '');
    if (lesson && P.works && P.works[wid]) { dropWorkFiles(wid); delete P.works[wid]; n++; }
    else if (!lesson && P.works) {
      Object.keys(P.works).forEach((k) => {
        if (String(k).split('|')[0] === sid) { dropWorkFiles(k); delete P.works[k]; n++; }
      });
    }
    if (P.reviews) {
      Object.keys(P.reviews).forEach((k) => {
        const r = P.reviews[k] || {};
        const rSid = String(r.sid || String(k).split('::')[0]);
        const rTarget = String(r.targetId || '').split('|')[0];
        const inLesson = !lesson || normLesson(r.lesson || '') === lesson;
        if (inLesson && (rSid === sid || rTarget === sid)) { delete P.reviews[k]; n++; }
      });
    }
    if (P.revise) {
      Object.keys(P.revise).forEach((k) => {
        const r = P.revise[k] || {};
        if (String(r.sid) === sid && (!lesson || normLesson(r.lesson || '') === lesson)) {
          delWorkFile(r.htmlFile); delete P.revise[k]; n++;
        }
      });
    }
    if (P.badges) {
      Object.keys(P.badges).forEach((k) => {
        const b = P.badges[k] || {};
        if (String(b.sid) === sid && (!lesson || normLesson(b.lesson || '') === lesson)) { delete P.badges[k]; n++; }
      });
    }
    peerSave();

    /* 第二阶段两表：清掉该生（指定课时或全部）的苏格拉底会话与迷思遥测 */
    Object.keys(MEM.coach_sessions || {}).forEach((k) => {
      const ks = String(k).split('|')[0];
      const kl = String(k).split('|').slice(1).join('|');
      if (ks === sid && (!lesson || normLesson(kl) === lesson)) { delete MEM.coach_sessions[k]; n++; }
    });
    flushStoreSync('coach_sessions');
    Object.keys(MEM.misconceptions || {}).forEach((k) => {
      const m = MEM.misconceptions[k] || {};
      if (String(m.sid) === sid && (!lesson || normLesson(m.lesson || '') === lesson)) { delete MEM.misconceptions[k]; n++; }
    });
    flushStoreSync('misconceptions');

    /* 考试表：只有整生重置 / 显式 purgeExam===true / lesson 本身就是试卷 ID（u1、u12…）时才动它。
       重置普通课时（如 3.1）绝不能顺手把学生的单元测试成绩删掉（旧代码见 lesson 非空就清空全部 exam ❌）。 */
    const isPaperLesson = /^u[a-z0-9]{1,8}$/i.test(lesson);
    if (MEM.exam && (!lesson || d.purgeExam === true || isPaperLesson)) {
      const pid = lesson.toLowerCase();
      Object.keys(MEM.exam).forEach((k) => {
        const r = MEM.exam[k] || {};
        const rSid = String(r.sid || String(k).split('|')[0]);
        if (rSid !== sid) return;
        if (isPaperLesson && !(!lesson || d.purgeExam === true) ) {
          if (String(r.paper || String(k).split('|')[1] || '').toLowerCase() !== pid) return;
        }
        delete MEM.exam[k]; n++;
      });
      examSave();
    }
    broadcast('reset', { sid, lesson });
    return sendJson(res, 200, { ok: true, sid, lesson: lesson || '(全部课时)', removed: n });
  }
  if (req.method === 'GET' && p === '/api/export.csv') {
    if (!isTeacher(req, url)) return sendJson(res, 403, { ok: false, err: '需要教师口令' });
    const MASK = url.searchParams.get('mask') === '1';
    const { list } = summarize();
    const head = ['学号', '姓名', '班级', '名单来源', '课时', '已通关数', '当前关卡', '得分', '用时秒', '打卡在线', '最后活跃'].map(csvCell).join(',');
    const rows = list.map((r) => [
      MASK ? maskSid(r.sid) : r.sid, MASK ? maskName(r.name) : r.name, r.cls, r.guest ? '教师添加' : '正式名单', r.lessonTitle, r.done, r.current,
      r.score == null ? '' : r.score, r.elapsed,
      r.online ? '是' : '否', new Date(r.lastSeen).toLocaleString('zh-CN'),
    ].map(csvCell).join(',')).join('\n');
    res.writeHead(200, {
      'Content-Type': MIME['.csv'],
      'Content-Disposition': 'attachment; filename="progress.csv"',
    });
    return res.end('\uFEFF' + head + '\n' + rows);
  }
  if (req.method === 'GET' && p === '/api/export_board.csv') {
    if (!isTeacher(req, url)) return sendJson(res, 403, { ok: false, err: '需要教师口令' });
    const MASK = url.searchParams.get('mask') === '1';
    const rows = boardList(url.searchParams.get('lesson') || '', url.searchParams.get('cls') || '');
    const head = ['班内名次', '全课时名次', '本班通关人数', '学号', '姓名', '班级', '课时', '用时秒', '用时', '通关测得分', '作品标题', '徽章', '通关时间'].map(csvCell).join(',');
    const body = rows.map((r) => [
      r.rank, r.rankAll, r.clsTotal,
      MASK ? maskSid(r.sid) : r.sid, MASK ? maskName(r.name) : r.name, r.cls, r.lessonTitle, r.sec, fmtDur(r.sec),
      r.score == null ? '' : r.score, r.work || '', r.tierName,
      new Date(r.ts).toLocaleString('zh-CN'),
    ].map(csvCell).join(',')).join('\n');
    res.writeHead(200, {
      'Content-Type': MIME['.csv'],
      'Content-Disposition': 'attachment; filename="board.csv"',
    });
    return res.end('\uFEFF' + head + '\n' + body);
  }

  /* ── 学生查自己的徽章（名单校验，只返回本人；名次为班内名次） ── */
  if (req.method === 'GET' && p === '/api/award') {
    const chk = checkRoster(url.searchParams.get('sid'), url.searchParams.get('name'));
    if (!chk.ok) return sendJson(res, 200, { ok: false, err: chk.reason });
    const lesson = url.searchParams.get('lesson') || '';
    /* 关键：按 chk.cls（名单校验得出）查班内名次，而不是全课时总名次 */
    const row = boardRowOf(chk.sid, lesson, chk.cls);
    if (!row) return sendJson(res, 200, { ok: true, awarded: false });
    return sendJson(res, 200, {
      ok: true, awarded: true,
      rank: row.rank, rankAll: row.rankAll, clsTotal: row.clsTotal, cls: row.cls,
      tier: row.tier, tierName: row.tierName,
      sec: row.sec, score: row.score, lessonTitle: row.lessonTitle,
      rankScope: '班级内排名',
    });
  }

  /* ── 静态：课时站（注入身份绑定） ── */
  if (p.startsWith('/lessons/')) {
    const rel = p.slice('/lessons/'.length);
    const abs = path.join(LESSON_DIR, rel);
    if (!abs.startsWith(LESSON_DIR) || !fs.existsSync(abs) || fs.statSync(abs).isDirectory()) {
      return send(res, 404, '找不到该课时：' + rel);
    }
    if (abs.endsWith('.html') || abs.endsWith('.htm')) {
      try {
        return sendSmart(req, res, 200, readLessonPage(abs), MIME['.html']);
      } catch (e) {
        return send(res, 500, '读取失败：' + e.message);
      }
    }
    return sendSmart(req, res, 200, fs.readFileSync(abs), MIME[path.extname(abs).toLowerCase()] || 'application/octet-stream');
  }

  /* ── 独立部署的学考中心外链入口（XUEKAO_URL 未配置时如实提示，不静默跳转） ── */
  if (p === '/go/xuekao') {
    const target = String(process.env.XUEKAO_URL || '').trim();
    if (!target) return send(res, 404, '学考中心是独立项目，请设置环境变量 XUEKAO_URL 指向学考中心地址');
    res.writeHead(302, { Location: target });
    return res.end();
  }

  /* ── 静态：门户与看板 ── */
  let rel = p;
  if (rel === '/' || rel === '') rel = '/index.html';
  if (rel === '/admin' || rel === '/admin/') rel = '/admin.html';
  if (rel === '/pro' || rel === '/pro_admin' || rel === '/pro_admin/') rel = '/pro_admin.html';
  if (rel === '/content' || rel === '/content/') rel = '/content.html';
  if (rel === '/hub' || rel === '/hub/') rel = '/hub.html';
  if (rel === '/adaptive' || rel === '/adaptive/') rel = '/adaptive.html';
  if (rel === '/parent' || rel === '/parent/') rel = '/parent.html';
  if (rel === '/portfolio' || rel === '/portfolio/') rel = '/portfolio.html';
  const abs = path.join(PUBLIC_DIR, rel);
  if (!abs.startsWith(PUBLIC_DIR) || !fs.existsSync(abs) || fs.statSync(abs).isDirectory()) {
    return send(res, 404, 'not found: ' + rel);
  }
  const extMime = MIME[path.extname(abs).toLowerCase()] || 'application/octet-stream';
  if (abs.endsWith('.html')) {
    let html = fs.readFileSync(abs, 'utf8');
    /* 先设置 DEMO 标记再加载 auth_boot.js（顺序反了脚本会直接跳过，访客引导与激活码弹窗都不会生效） */
    const injectTag = (DEMO_MODE ? '<script>window.__DEMO_SERVER__=1;</script>' : '') + '<script src="/auth_boot.js"></script>';
    html = html.replace(/<head[^>]*>/i, (m) => m + injectTag);
    return sendSmart(req, res, 200, Buffer.from(html, 'utf8'), extMime);
  }
  return sendSmart(req, res, 200, fs.readFileSync(abs), extMime);
});

setInterval(() => { if (clients.size) broadcast('tick', summarize()); }, 10000).unref();

/* ═══════════════ 自动备份（P0-2） ═══════════════
   启动时做一份；之后每 6 小时检查一次，当日没有备份才做（一天一份，保留 30 天）。 */
let __lastBackupDay = '';
function autoBackup(reason) {
  if (!STORE.isReady()) return null;
  const day = new Date().toISOString().slice(0, 10);
  if (reason === 'tick' && day === __lastBackupDay) return null;
  const dest = STORE.backup(BACKUP_DIR, 30);
  if (dest) {
    __lastBackupDay = day;
    console.log('[backup] 已备份 ' + path.basename(dest) + '（' + Math.round(fs.statSync(dest).size / 1024) + ' KB）');
  }
  return dest;
}
try { autoBackup('start'); } catch (e) { console.warn('[backup] 启动备份失败：' + e.message); }
setInterval(() => { try { autoBackup('tick'); } catch (e) { /* ignore */ } }, 6 * 3600 * 1000).unref();

/* 进程退出前把内存里尚未落盘的脏数据同步刷盘（防抖窗口 1.5 s 内的改动不会丢） */
let __shuttingDown = false;
async function gracefulShutdown() {
  if (__shuttingDown) return;
  __shuttingDown = true;
  try { flushAllStoresSync(); } catch (e) {}
  try { if (STORE.driver() === 'cloud') await STORE.flush(); } catch (e) { /* 云端落盘尽力而为 */ }
  process.exit(0);
}
process.on('SIGINT', gracefulShutdown);
process.on('SIGTERM', gracefulShutdown);
process.on('exit', () => { try { flushAllStoresSync(); } catch (e) {} });

(async () => {
  /* 云存储模式：先把各表从云端拉进内存缓存；不可达则自动降级 SQLite 并重读本地数据 */
  try {
    const hr = await STORE.hydrate(STORE_NAMES);
    if (hr && hr.driver === 'cloud' && hr.ok) {
      STORE_NAMES.forEach((n) => { const x = STORE.loadAll(n); if (x) MEM[n] = x; });
      MEM.peer = MEM.peer || {};
      MEM.peer.works = MEM.peer.works || {}; MEM.peer.reviews = MEM.peer.reviews || {}; MEM.peer.badges = MEM.peer.badges || {}; MEM.peer.revise = MEM.peer.revise || {};
      console.log('[store] 云存储已连接：' + ((STORE.cloudInfo() || {}).url || ''));
    } else if (hr && hr.fallback) {
      console.warn('[store] 云存储不可达，已降级为本地 SQLite：' + (hr.error || ''));
      STORE_NAMES.forEach((n) => loadStore(n, STORE_FILES[n]));
    }
  } catch (e) { console.warn('[store] 云存储初始化异常：' + e.message); }

  loadRoster();
  extraLoad();
  applyLoad();
  try { if (migrateProgressKeys() > 0) { console.log('[progress] 已把带标题的旧课时键并入短号（' + Object.keys(MEM.progress).length + ' 条）'); saveStore('progress', PROGRESS_FILE); } } catch (e) { console.warn('[progress] 键名归并跳过：' + e.message); }
  if (STORE.driver() === 'cloud') { try { autoBackup('start'); } catch (e) { /* ignore */ } }
server.listen(PORT, HOST, () => {
  console.log('');
  console.log('  地球秘境 · 公网课堂 已启动');
  console.log('  ────────────────────────────────');
  console.log('  学生入口   http://<域名>:' + PORT + '/');
  console.log('  教师看板   http://<域名>:' + PORT + '/admin');
  console.log('  教师口令   ' + (TEACHER_TOKEN ? '已设置（' + TEACHER_TOKEN.length + ' 位，存于 teacher_token.txt 或环境变量 TEACHER_TOKEN，不对外输出）' : '未设置'));
  console.log('  名单人数   ' + ROSTER_COUNT + ' 人（教师另加 ' + EXTRA.size + ' 人，待审申请 ' + APPLIES.list.length + ' 条）');
  console.log('  课时数量   ' + lessonList().length + ' 个');
  console.log('  数据存储   ' + (DISK_OK ? '磁盘 ' + DATA_DIR : '内存（磁盘不可写）'));
  console.log('  存储引擎   ' + (STORE.isReady() ? (STORE.driver() === 'cloud' ? '云数据库（' + ((STORE.cloudInfo() || {}).url || '') + '）' : 'SQLite（' + DB_FILE + '）') : 'JSON 文件（降级：' + STORE.error() + '）'));
  console.log('  自动备份   ' + (STORE.isReady() ? BACKUP_DIR + '（每日一份，保留 30 天）' : '未启用'));
  console.log('');
});
})();
