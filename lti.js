'use strict';
/**
 * lti.js · P2-1 LTI 1.3 协议实现（零依赖，Node 22 内置 crypto / fetch）
 *
 * 覆盖 LTI 1.3 Core + 三个常用扩展：
 *   · OIDC 第三方登录（GET /lti/login → 平台授权页 → POST /lti/launch）
 *   · LTI Resource Link 启动（id_token 验签：RS256 + JWKS、iss/aud/exp/nonce/deployment_id 校验）
 *   · AGS（Assignment and Grade Services）：成绩回传 lineitem /scores
 *   · NRPS（Names and Role Provisioning）：拉取课程成员名单
 *
 * 同时内置一个「模拟平台」（Mock LMS），用于本地端到端自测：
 *   issuer = <toolBase>/lti/mock，自带 RSA 密钥对、JWKS、token 端点与授权页。
 * 生产接入真实平台时，在 data/private/lti.json 里登记平台即可（见 admin 接口）。
 */
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');

const CLAIM = {
  messageType: 'https://purl.imsglobal.org/spec/lti/claim/message_type',
  version: 'https://purl.imsglobal.org/spec/lti/claim/version',
  deploymentId: 'https://purl.imsglobal.org/spec/lti/claim/deployment_id',
  roles: 'https://purl.imsglobal.org/spec/lti/claim/roles',
  context: 'https://purl.imsglobal.org/spec/lti/claim/context',
  resourceLink: 'https://purl.imsglobal.org/spec/lti/claim/resource_link',
  custom: 'https://purl.imsglobal.org/spec/lti/claim/custom',
  launchPresentation: 'https://purl.imsglobal.org/spec/lti/claim/launch_presentation',
  targetLinkUri: 'https://purl.imsglobal.org/spec/lti/claim/target_link_uri',
  ags: 'https://purl.imsglobal.org/spec/lti-ags/claim/endpoint',
  nrps: 'https://purl.imsglobal.org/spec/lti-nrps/claim/namesroleservice',
  deepLinking: 'https://purl.imsglobal.org/spec/lti-dl/claim/deep_linking_settings',
};

const ROLE = {
  learner: 'http://purl.imsglobal.org/vocab/lis/v2/membership#Learner',
  instructor: 'http://purl.imsglobal.org/vocab/lis/v2/membership#Instructor',
  admin: 'http://purl.imsglobal.org/vocab/lis/v2/membership#Administrator',
};

const MOCK_CLIENT_ID = 'geo-mock-client';
const MOCK_DEPLOYMENT_ID = 'geo-mock-deployment-1';

let CFG = { platforms: [] };
let PRIVATE_DIR = '';
let DATA_DIR = '';
let TOOL_BASE = '';
let MOCK_KEY = null;      /* { privateKey, publicKey, kid } */
let LINKS = {};           /* sid → { issuer, clientId, lineitem, tokenUrl, scope, lesson, ts } */
let PENDING = new Map();  /* state → { nonce, issuer, clientId, targetLinkUri, ts } */
const JWKS_CACHE = new Map(); /* url → { keys, ts } */

function b64u(buf) {
  return Buffer.from(buf).toString('base64url');
}

function init(opts) {
  PRIVATE_DIR = (opts && opts.privateDir) || path.join(process.cwd(), 'data', 'private');
  DATA_DIR = (opts && opts.dataDir) || path.join(process.cwd(), 'data');
  TOOL_BASE = String((opts && opts.toolBase) || '').replace(/\/+$/, '');
  CFG = { platforms: [] };
  try {
    const j = JSON.parse(fs.readFileSync(path.join(PRIVATE_DIR, 'lti.json'), 'utf8'));
    if (j && Array.isArray(j.platforms)) CFG.platforms = j.platforms;
    if (j && j.toolBase) TOOL_BASE = String(j.toolBase).replace(/\/+$/, '');
  } catch (e) { /* 首次运行没有配置文件 */ }
  try {
    const m = JSON.parse(fs.readFileSync(path.join(PRIVATE_DIR, 'lti_links.json'), 'utf8'));
    if (m && typeof m === 'object') LINKS = m;
  } catch (e) { LINKS = {}; }
  /* 模拟平台的密钥对：第一次生成后落盘复用 */
  const kp = path.join(PRIVATE_DIR, 'lti_mock_key.pem');
  try {
    if (fs.existsSync(kp)) {
      const privateKey = fs.readFileSync(kp, 'utf8');
      const publicKey = crypto.createPublicKey(privateKey);
      MOCK_KEY = { privateKey, publicKey, kid: 'mock-' + crypto.createHash('sha1').update(publicKey.export({ type: 'spki', format: 'der' })).digest('hex').slice(0, 8) };
    }
  } catch (e) { MOCK_KEY = null; }
  if (!MOCK_KEY) {
    const pair = crypto.generateKeyPairSync('rsa', {
      modulusLength: 2048,
      publicKeyEncoding: { type: 'spki', format: 'pem' },
      privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
    });
    const publicKey = crypto.createPublicKey(pair.publicKey);
    MOCK_KEY = {
      privateKey: pair.privateKey, publicKey,
      kid: 'mock-' + crypto.createHash('sha1').update(publicKey.export({ type: 'spki', format: 'der' })).digest('hex').slice(0, 8),
    };
    try {
      if (!fs.existsSync(PRIVATE_DIR)) fs.mkdirSync(PRIVATE_DIR, { recursive: true });
      fs.writeFileSync(kp, pair.privateKey, { mode: 0o600 });
    } catch (e) { /* 写不了就只在内存里用 */ }
  }
  return { platforms: listPlatforms(), mock: mockPlatform() };
}

function baseOf(base) {
  return String(TOOL_BASE || base || '').replace(/\/+$/, '');
}

function mockPlatform() {
  return {
    id: 'mock',
    name: '模拟平台（本地自测用）',
    issuer: '__MOCK__',
    clientId: MOCK_CLIENT_ID,
    deploymentId: MOCK_DEPLOYMENT_ID,
    keySetUrl: '/lti/mock/jwks.json',
    authUrl: '/lti/mock/authorize',
    tokenUrl: '/lti/mock/token',
    clientSecret: 'mock-secret',
    mock: true,
  };
}

/** 所有已登记平台（含模拟平台）；相对路径按 base 补全 */
function listPlatforms(base) {
  const b = baseOf(base);
  const out = CFG.platforms.map((p) => Object.assign({}, p, { clientSecret: p.clientSecret ? '***' : '' }));
  out.push(Object.assign({}, mockPlatform(), { issuer: b + '/lti/mock' }));
  return out;
}

function rawPlatforms(base) {
  const b = baseOf(base);
  const out = CFG.platforms.map((p) => Object.assign({}, p));
  out.push(Object.assign({}, mockPlatform(), { issuer: b + '/lti/mock' }));
  return out;
}

function savePlatforms(arr) {
  if (!Array.isArray(arr)) return false;
  CFG.platforms = arr.filter((p) => p && p.issuer && p.clientId).map((p) => ({
    id: String(p.id || p.name || p.issuer),
    name: String(p.name || p.issuer),
    issuer: String(p.issuer).replace(/\/+$/, ''),
    clientId: String(p.clientId),
    deploymentId: String(p.deploymentId || ''),
    keySetUrl: String(p.keySetUrl || ''),
    authUrl: String(p.authUrl || ''),
    tokenUrl: String(p.tokenUrl || ''),
    clientSecret: String(p.clientSecret || ''),
  }));
  try {
    if (!fs.existsSync(PRIVATE_DIR)) fs.mkdirSync(PRIVATE_DIR, { recursive: true });
    fs.writeFileSync(path.join(PRIVATE_DIR, 'lti.json'), JSON.stringify({ platforms: CFG.platforms }, null, 1), 'utf8');
  } catch (e) { return false; }
  return true;
}

function absUrl(u, base) {
  if (!u) return '';
  if (/^https?:\/\//i.test(u)) return u;
  return baseOf(base) + (u.charAt(0) === '/' ? u : '/' + u);
}

function findPlatform(issuer, clientId, base) {
  const b = baseOf(base);
  const iss = String(issuer || '').replace(/\/+$/, '');
  const list = rawPlatforms(b);
  const m = list.find((p) => (p.issuer === iss || (p.mock && iss === b + '/lti/mock')) && (!clientId || p.clientId === clientId));
  return m || null;
}

/* ═══════════════ OIDC 登录发起 ═══════════════ */
function oidcLogin(params, base) {
  const b = baseOf(base);
  const iss = String(params.iss || '').replace(/\/+$/, '');
  const p = findPlatform(iss, params.client_id, b);
  if (!p) return { ok: false, err: '未登记的 iss / client_id：' + (iss || '(空)') };
  const state = crypto.randomBytes(16).toString('hex');
  const nonce = crypto.randomBytes(16).toString('hex');
  const target = String(params.target_link_uri || '/hub');
  PENDING.set(state, { nonce, issuer: p.issuer, clientId: p.clientId, targetLinkUri: target, ts: Date.now() });
  /* 清理 15 分钟前的未完成登录 */
  const now = Date.now();
  PENDING.forEach((v, k) => { if (now - v.ts > 15 * 60 * 1000) PENDING.delete(k); });
  const authUrl = absUrl(p.authUrl, b);
  const q = new URLSearchParams({
    scope: 'openid',
    response_type: 'id_token',
    response_mode: 'form_post',
    prompt: 'none',
    client_id: p.clientId,
    redirect_uri: b + '/lti/launch',
    login_hint: String(params.login_hint || ''),
    lti_message_hint: String(params.lti_message_hint || ''),
    state,
    nonce,
    lti_deployment_id: String(params.lti_deployment_id || p.deploymentId || ''),
  });
  if (params.target_link_uri) q.set('target_link_uri', target);
  return { ok: true, url: authUrl + (authUrl.indexOf('?') >= 0 ? '&' : '?') + q.toString(), state };
}

/* ═══════════════ JWKS 获取与缓存 ═══════════════ */
async function fetchJwks(url, force) {
  const c = JWKS_CACHE.get(url);
  if (!force && c && Date.now() - c.ts < 3600 * 1000) return c.keys;
  const r = await fetch(url, { headers: { Accept: 'application/json' } });
  if (!r.ok) throw new Error('JWKS 获取失败 ' + r.status);
  const j = await r.json();
  const keys = Array.isArray(j && j.keys) ? j.keys : [];
  JWKS_CACHE.set(url, { keys, ts: Date.now() });
  return keys;
}

function jwkToKey(jwk) {
  return crypto.createPublicKey({ key: jwk, format: 'jwk' });
}

/* ═══════════════ id_token 验签 ═══════════════ */
async function verifyIdToken(idToken, platform, opts, base) {
  const b = baseOf(base);
  const parts = String(idToken || '').split('.');
  if (parts.length !== 3) return { ok: false, err: 'id_token 格式不正确' };
  let header, claims;
  try {
    header = JSON.parse(Buffer.from(parts[0], 'base64url').toString('utf8'));
    claims = JSON.parse(Buffer.from(parts[1], 'base64url').toString('utf8'));
  } catch (e) { return { ok: false, err: 'id_token 解析失败' }; }
  if (header.alg !== 'RS256') return { ok: false, err: '不支持的签名算法：' + header.alg };
  const keySetUrl = absUrl(platform.keySetUrl, b);
  let keys = [];
  try { keys = await fetchJwks(keySetUrl, false); } catch (e) { return { ok: false, err: 'JWKS 不可用：' + e.message }; }
  let jwk = keys.find((k) => k.kid === header.kid) || (keys.length === 1 ? keys[0] : null);
  if (!jwk) {
    try { keys = await fetchJwks(keySetUrl, true); jwk = keys.find((k) => k.kid === header.kid) || null; } catch (e) { /* ignore */ }
  }
  if (!jwk) return { ok: false, err: '找不到匹配的签名公钥（kid=' + header.kid + '）' };
  let sigOk = false;
  try {
    sigOk = crypto.verify('RSA-SHA256', Buffer.from(parts[0] + '.' + parts[1]), jwkToKey(jwk), Buffer.from(parts[2], 'base64url'));
  } catch (e) { return { ok: false, err: '验签异常：' + e.message }; }
  if (!sigOk) return { ok: false, err: 'id_token 签名校验失败' };

  const now = Math.floor(Date.now() / 1000);
  if (!claims.iss || String(claims.iss).replace(/\/+$/, '') !== platform.issuer) return { ok: false, err: 'iss 不匹配' };
  const aud = Array.isArray(claims.aud) ? claims.aud : [claims.aud];
  if (aud.indexOf(platform.clientId) < 0) return { ok: false, err: 'aud 不包含本工具 client_id' };
  if (aud.length > 1 && claims.azp !== platform.clientId) return { ok: false, err: '多 aud 时 azp 必须是本工具 client_id' };
  if (!claims.exp || Number(claims.exp) + 60 < now) return { ok: false, err: 'id_token 已过期' };
  if (claims.nbf && Number(claims.nbf) > now + 60) return { ok: false, err: 'id_token 尚未生效' };
  if (opts && opts.nonce && claims.nonce !== opts.nonce) return { ok: false, err: 'nonce 不匹配（疑似重放）' };
  if (platform.deploymentId && claims[CLAIM.deploymentId] && claims[CLAIM.deploymentId] !== platform.deploymentId) {
    return { ok: false, err: 'deployment_id 不匹配' };
  }
  return { ok: true, header, claims };
}

/** 消费 state：校验并取出 nonce，单次有效 */
function takeState(state) {
  const s = PENDING.get(String(state || ''));
  if (!s) return null;
  PENDING.delete(String(state));
  if (Date.now() - s.ts > 15 * 60 * 1000) return null;
  return s;
}

/* ═══════════════ 启动结果 → 身份 ═══════════════ */
function identityOf(claims, platform) {
  const roles = [].concat(claims[CLAIM.roles] || []);
  const ctx = claims[CLAIM.context] || {};
  const rl = claims[CLAIM.resourceLink] || {};
  const custom = claims[CLAIM.custom] || {};
  const ags = claims[CLAIM.ags] || {};
  const nrps = claims[CLAIM.nrps] || {};
  const isInstructor = roles.some((r) => /Instructor|Administrator|ContentDeveloper|TeachingAssistant/i.test(String(r)));
  return {
    issuer: String(claims.iss || '').replace(/\/+$/, ''),
    clientId: platform.clientId,
    deploymentId: String(claims[CLAIM.deploymentId] || ''),
    sub: String(claims.sub || ''),
    name: String(claims.name || [claims.given_name, claims.family_name].filter(Boolean).join(' ') || claims.email || claims.sub || 'LTI 用户'),
    email: String(claims.email || ''),
    roles,
    isInstructor,
    context: { id: String(ctx.id || ''), title: String(ctx.title || ctx.label || ''), label: String(ctx.label || '') },
    resourceLink: { id: String(rl.id || ''), title: String(rl.title || '') },
    lessonHint: String(custom.lesson || custom.lesson_no || rl.title || '').trim(),
    targetLinkUri: String(claims[CLAIM.targetLinkUri] || ''),
    ags: { scope: String(ags.scope || ''), lineitem: String(ags.lineitem || ''), lineitems: String(ags.lineitems || '') },
    nrps: { url: String(nrps.context_memberships_url || '') },
    messageType: String(claims[CLAIM.messageType] || ''),
  };
}

/* ═══════════════ 成绩回传（AGS） ═══════════════ */
function saveLink(sid, link) {
  LINKS[String(sid)] = Object.assign({}, link, { ts: Date.now() });
  try {
    if (!fs.existsSync(PRIVATE_DIR)) fs.mkdirSync(PRIVATE_DIR, { recursive: true });
    fs.writeFileSync(path.join(PRIVATE_DIR, 'lti_links.json'), JSON.stringify(LINKS, null, 1), 'utf8');
  } catch (e) { /* ignore */ }
}
function getLink(sid) { return LINKS[String(sid)] || null; }
function linkCount() { return Object.keys(LINKS).length; }

async function clientCredentials(platform, base) {
  const tokenUrl = absUrl(platform.tokenUrl, base);
  const body = new URLSearchParams({
    grant_type: 'client_credentials',
    client_id: platform.clientId,
    client_secret: platform.clientSecret || '',
    scope: 'https://purl.imsglobal.org/spec/lti-ags/scope/score https://purl.imsglobal.org/spec/lti-nrps/scope/contextmembership.readonly',
  });
  const r = await fetch(tokenUrl, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/x-www-form-urlencoded',
      Authorization: 'Basic ' + Buffer.from(platform.clientId + ':' + (platform.clientSecret || '')).toString('base64'),
    },
    body,
  });
  if (!r.ok) throw new Error('平台 token 端点返回 ' + r.status);
  const j = await r.json();
  if (!j.access_token) throw new Error('平台未返回 access_token');
  return j.access_token;
}

/** 回传成绩：score 为 0—100 的百分制，转成 AGS 的 0—1 */
async function sendScore(sid, opts, base) {
  const link = getLink(sid);
  if (!link || !link.lineitem) return { ok: false, err: '该学生没有 LTI 成绩回传通道' };
  const p = findPlatform(link.issuer, link.clientId, base);
  if (!p) return { ok: false, err: '平台配置已移除' };
  const pct = opts && opts.score != null ? Number(opts.score) : null;
  if (pct == null || isNaN(pct)) return { ok: false, err: '没有可回传的分数' };
  try {
    const token = await clientCredentials(p, base);
    const payload = {
      scoreGiven: Math.max(0, Math.min(100, pct)),
      scoreMaximum: 100,
      comment: String((opts && opts.comment) || ''),
      timestamp: new Date().toISOString(),
      activityProgress: 'Completed',
      gradingProgress: 'FullyGraded',
    };
    const r = await fetch(link.lineitem.replace(/\/+$/, '') + '/scores', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/vnd.ims.lis.v1.score+json',
        Authorization: 'Bearer ' + token,
      },
      body: JSON.stringify(payload),
    });
    if (!r.ok) return { ok: false, err: 'AGS 返回 ' + r.status };
    return { ok: true, status: r.status, score: payload.scoreGiven };
  } catch (e) { return { ok: false, err: e.message }; }
}

/** 拉取课程成员（NRPS） */
async function fetchMemberships(sid, base) {
  const link = getLink(sid);
  if (!link || !link.nrpsUrl) return { ok: false, err: '没有 NRPS 名单地址' };
  const p = findPlatform(link.issuer, link.clientId, base);
  if (!p) return { ok: false, err: '平台配置已移除' };
  try {
    const token = await clientCredentials(p, base);
    const r = await fetch(link.nrpsUrl, {
      headers: {
        Accept: 'application/vnd.ims.lti-nrps.v2.membershipcontainer+json',
        Authorization: 'Bearer ' + token,
      },
    });
    if (!r.ok) return { ok: false, err: 'NRPS 返回 ' + r.status };
    const j = await r.json();
    const members = (j && j.members ? j.members : []).map((m) => ({
      sub: m.user_id || m.sub || '',
      name: m.name || m.email || '',
      email: m.email || '',
      roles: [].concat(m.roles || []),
      status: m.status || 'Active',
    }));
    return { ok: true, members };
  } catch (e) { return { ok: false, err: e.message }; }
}

/* ═══════════════ 模拟平台：签发 id_token / JWKS / token ═══════════════ */
function mockJwks() {
  const jwk = MOCK_KEY.publicKey.export({ format: 'jwk' });
  return { keys: [Object.assign({ kid: MOCK_KEY.kid, use: 'sig', alg: 'RS256' }, jwk)] };
}

function signMockIdToken(claims) {
  const header = { alg: 'RS256', typ: 'JWT', kid: MOCK_KEY.kid };
  const p1 = b64u(JSON.stringify(header));
  const p2 = b64u(JSON.stringify(claims));
  const sig = crypto.sign('RSA-SHA256', Buffer.from(p1 + '.' + p2), MOCK_KEY.privateKey).toString('base64url');
  return p1 + '.' + p2 + '.' + sig;
}

/** 构造模拟平台的 id_token claims（用于自测） */
function mockClaims(o, base) {
  const b = baseOf(base);
  const now = Math.floor(Date.now() / 1000);
  const instructor = o.role === 'instructor';
  const sub = instructor ? 'mock-teacher-1' : String(o.sub || 'mock-student-1');
  const name = String(o.name || (instructor ? '李老师' : '张三'));
  const claims = {
    iss: b + '/lti/mock',
    aud: MOCK_CLIENT_ID,
    sub,
    name,
    given_name: name,
    email: sub + '@mock.edu',
    exp: now + 300,
    iat: now,
    nonce: String(o.nonce || ''),
    [CLAIM.deploymentId]: MOCK_DEPLOYMENT_ID,
    [CLAIM.messageType]: 'LtiResourceLinkRequest',
    [CLAIM.version]: '1.3.0',
    [CLAIM.roles]: [instructor ? ROLE.instructor : ROLE.learner],
    [CLAIM.context]: { id: 'mock-course-1', title: String(o.course || '高一(1)班 · 地理'), label: 'GEO-1' },
    [CLAIM.resourceLink]: { id: 'mock-resource-1', title: String(o.lessonTitle || '地球秘境 · 大气受热过程') },
    [CLAIM.targetLinkUri]: String(o.target || b + '/hub'),
    [CLAIM.custom]: { lesson: String(o.lesson || '3.2') },
    [CLAIM.ags]: {
      scope: ['https://purl.imsglobal.org/spec/lti-ags/scope/lineitem', 'https://purl.imsglobal.org/spec/lti-ags/scope/score'],
      lineitem: b + '/lti/mock/lineitems/mock-lineitem-1',
      lineitems: b + '/lti/mock/lineitems',
    },
    [CLAIM.nrps]: { context_memberships_url: b + '/lti/mock/memberships', service_versions: ['2.0'] },
  };
  return claims;
}

/* 模拟平台的成绩收件箱（内存） */
const MOCK_SCORES = [];

module.exports = {
  CLAIM, ROLE, MOCK_CLIENT_ID, MOCK_DEPLOYMENT_ID,
  init, listPlatforms, savePlatforms, findPlatform,
  oidcLogin, takeState, verifyIdToken, identityOf,
  saveLink, getLink, linkCount, sendScore, fetchMemberships,
  mockJwks, signMockIdToken, mockClaims, MOCK_SCORES,
  absUrl,
};
