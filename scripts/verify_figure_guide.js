#!/usr/bin/env node
/* 图表专项「看原理 · 抓重点」专项验收：
   1) 静态：39 个主题覆盖全部图库、src 无遗漏/重复/失效文件；原理与重点完整且不含出处/图名/方向元信息；
      阶地图聚焦地壳抬升、下切侵蚀、河漫滩。
   2) 端到端（DEMO_MODE=1 + 临时数据目录）：/api/figures 下发原理与重点；/api/figure/guide（兼容 /api/figure/steps）
      不返回 steps 与出处；/api/figure/check 鉴权、长度门槛、简写命中与 mastered 判定正确。
   用法：node scripts/verify_figure_guide.js
*/
'use strict';
const fs = require('fs');
const os = require('os');
const path = require('path');
const cp = require('child_process');
const net = require('net');
const ROOT = path.join(__dirname, '..');
const META_BAD = /湘教版|必修一|W—E|W-E|教材|自绘|航拍|照片|图\s*[12]|方向示意/;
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
async function req(port, method, p, body) {
  const r = await fetch('http://127.0.0.1:' + port + p, {
    method, headers: body ? { 'Content-Type': 'application/json' } : {},
    body: body ? JSON.stringify(body) : undefined,
  });
  return { status: r.status, json: await r.json() };
}

(async function main() {
  console.log('▶ 1. 静态数据约束（content/figure_guide.json）');
  const guide = JSON.parse(fs.readFileSync(path.join(ROOT, 'content', 'figure_guide.json'), 'utf8'));
  const idx = JSON.parse(fs.readFileSync(path.join(ROOT, 'content', 'figure_index.json'), 'utf8'));
  const topics = guide.topics || [];
  const allSrcs = topics.flatMap((t) => t.srcs || []);
  const idxSrcs = new Set(idx.items.map((f) => f.src));
  const titles = new Set(topics.map((t) => t.title));
  T('1a 39 个主题标题唯一，覆盖图库全部 95 张图且无遗漏、无多余、无重复 src',
    topics.length === 39 && titles.size === 39 && allSrcs.length === idxSrcs.size &&
    new Set(allSrcs).size === allSrcs.length && allSrcs.every((s) => idxSrcs.has(s)) && allSrcs.length === 95,
    `主题=${topics.length} src=${allSrcs.length} 图库=${idxSrcs.size}`);
  T('1b 所有引用的图片文件在 public/ 下真实存在',
    allSrcs.every((s) => fs.existsSync(path.join(ROOT, 'public', s))));
  const shapeOk = topics.every((t) => typeof t.title === 'string' && t.title.trim() &&
    typeof t.chapter === 'string' && t.chapter.trim() &&
    typeof t.principle === 'string' && t.principle.length >= 30 &&
    Array.isArray(t.keys) && t.keys.length >= 2 && t.keys.length <= 4 && t.keys.every((k) => k && k.length >= 2));
  T('1c 每主题含标题、章节、≥30 字原理与形成过程、2~4 个地理重点', shapeOk);
  const badMeta = topics.filter((t) => t.keys.some((k) => META_BAD.test(k)) || /湘教版|必修一|W—E|W-E/.test(t.principle));
  T('1d 重点与原理不含教材出处、图名、W—E 方向等元信息', badMeta.length === 0, badMeta.map((t) => t.title).join(',') || '全部合规');

  const terrace = topics.find((t) => t.srcs.includes('/figs/u21/52_2fade3.jpg'));
  T('1e 黄河阶地剖面归入「河流阶地的形成」，重点为地壳抬升/下切侵蚀/河漫滩',
    !!terrace && terrace.title === '河流阶地的形成' && /下切/.test(terrace.principle) && /抬升/.test(terrace.principle) &&
    terrace.keys.some((k) => k.includes('抬升')) && terrace.keys.some((k) => k.includes('下切')));

  console.log('\n▶ 2. 服务端下发与自测判分（DEMO_MODE 端到端）');
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'fig-guide-'));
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
    const acc = h && h.demoAccount;
    const login = acc ? await req(port, 'POST', '/api/login', { sid: acc.sid, name: acc.name }) : { json: {} };
    T('2a DEMO_MODE 启动并登录示例账号', !!(h && h.demo && login.json && login.json.ok && login.json.tk));
    const tk = login.json.tk, sid = acc.sid;

    const list = await req(port, 'GET', '/api/figures');
    T('2b /api/figures 返回 95 张图，每项均带 title/principle/keys',
      list.status === 200 && list.json.ok && list.json.items.length === 95 &&
      list.json.items.every((f) => f.title && f.principle && Array.isArray(f.keys) && f.keys.length >= 2));

    const gSrc = '/figs/u21/52_2fade3.jpg';
    const gd = await req(port, 'GET', '/api/figure/guide?src=' + encodeURIComponent(gSrc));
    const fg = gd.json && gd.json.figure;
    T('2c /api/figure/guide 下发原理与重点，不返回旧 steps 或图注元信息',
      gd.status === 200 && fg && fg.title === '河流阶地的形成' && fg.keys.includes('下切侵蚀') &&
      !('steps' in fg) && !('cap' in fg) && !JSON.stringify(gd.json).includes('湘教版'));

    const legacy = await req(port, 'GET', '/api/figure/steps?src=' + encodeURIComponent(gSrc));
    T('2d 兼容旧路径 /api/figure/steps 返回相同新结构',
      legacy.status === 200 && legacy.json.figure && legacy.json.figure.title === '河流阶地的形成' && !legacy.json.steps);

    const nf = await req(port, 'GET', '/api/figure/guide?src=/figs/not_exist.jpg');
    T('2e 不存在的图片返回 404', nf.status === 404 && nf.json.ok === false);

    const unauth = await req(port, 'POST', '/api/figure/check', { src: gSrc, text: '地壳抬升导致下切侵蚀' });
    T('2f 未登录自测返回 401', unauth.status === 401);

    const short = await req(port, 'POST', '/api/figure/check', { sid, tk, src: gSrc, text: '抬升' });
    T('2g 少于 4 字的自测文本返回 400', short.status === 400);

    const partial = await req(port, 'POST', '/api/figure/check', { sid, tk, src: gSrc, text: '河流下切使原来的河漫滩高出水面' });
    T('2h 常见简写可命中下切侵蚀与河漫滩，未命中项属于 keys 而非图注',
      partial.status === 200 && partial.json.hitKeys.includes('下切侵蚀') && partial.json.hitKeys.includes('河漫滩') &&
      partial.json.missKeys.every((m) => terrace.keys.includes(m)) && partial.json.mastered === false,
      `hit=${JSON.stringify(partial.json.hitKeys)}`);

    const full = await req(port, 'POST', '/api/figure/check', { sid, tk, src: gSrc, text: '地壳抬升使河流下切侵蚀，原来的河漫滩变成阶地' });
    T('2i 覆盖全部重点时 mastered=true、missKeys 为空',
      full.status === 200 && full.json.mastered === true && full.json.missKeys.length === 0);
  } finally {
    srv.kill();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
  console.log('\n════════════════════════════════════════');
  console.log(`图表专项「看原理·抓重点」验收：PASS ${pass} 项，FAIL ${fail} 项`);
  console.log('════════════════════════════════════════');
  if (fail) process.exit(1);
})();
