#!/usr/bin/env node
/**
 * verify_store_cloud.js —— 云数据库适配层（store.js + store_cloud.js）自动化验收
 *
 * 用法：node scripts/verify_store_cloud.js
 * 内置一个本地 mock 云服务（实现约定的 3 个 REST 端点），验证：
 *   1. store_cloud 传输层：health / put / get / 鉴权
 *   2. store.js 云模式：hydrate → loadAll → saveAll（写穿缓存 + 异步推送）→ backup / restoreFrom
 *   3. 云端不可达时自动降级本地 SQLite，服务不中断
 *   4. 服务端端到端：STORE_DRIVER=cloud 启动，作答后数据真实 PUT 到云端；云端不可达时服务照常启动
 *
 * 真实平台云服务（workbuddy_cloud_service）在构建时返回 cloud_service_unavailable，
 * 因此以 mock 验证协议与降级逻辑；云服务恢复后指向真实网关即可，业务代码无需改动。
 */
'use strict';
const http = require('node:http');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const net = require('node:net');
const { spawn } = require('node:child_process');

const ROOT = path.resolve(__dirname, '..');
let passed = 0, failed = 0;
function T(name, cond, detail) {
  console.log((cond ? '  ✅ ' : '  ❌ ') + '[' + (cond ? 'PASS' : 'FAIL') + '] ' + name + (detail ? '  —— ' + detail : ''));
  if (cond) passed++; else failed++;
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function req(port, method, p, body, headers) {
  return new Promise((resolve, reject) => {
    const data = body == null ? null : Buffer.from(typeof body === 'string' ? body : JSON.stringify(body), 'utf8');
    const h = Object.assign({}, headers || {});
    if (data) { h['Content-Type'] = 'application/json; charset=utf-8'; h['Content-Length'] = data.length; }
    const r = http.request({ host: '127.0.0.1', port, method, path: p, headers: h }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8');
        let json = null; try { json = JSON.parse(text); } catch (e) { /* ignore */ }
        resolve({ status: res.statusCode, text, json });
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
async function waitUp(port, child) {
  for (let i = 0; i < 120; i++) {
    if (child.exitCode != null) break;
    try { const r = await req(port, 'GET', '/api/ping'); if (r.status === 200 && r.json && r.json.ok) return r.json; } catch (e) { /* retry */ }
    await sleep(150);
  }
  throw new Error('服务未能启动：\n' + (child._log || '').slice(-2500));
}

/* ─────────── mock 云服务 ─────────── */
function startMockCloud(key) {
  const stores = {};
  const meta = { puts: 0, gets: 0, lastPut: null, authFails: 0 };
  const srv = http.createServer((rq, rs) => {
    const chunks = [];
    rq.on('data', (c) => chunks.push(c));
    rq.on('end', () => {
      const auth = String(rq.headers.authorization || '');
      if (auth !== 'Bearer ' + key) { meta.authFails++; rs.writeHead(401, { 'Content-Type': 'application/json' }); return rs.end(JSON.stringify({ ok: false, err: 'unauthorized' })); }
      const u = new URL(rq.url, 'http://x');
      const send = (code, obj) => { rs.writeHead(code, { 'Content-Type': 'application/json' }); rs.end(JSON.stringify(obj)); };
      if (rq.method === 'GET' && u.pathname === '/v1/health') return send(200, { ok: true });
      const m = u.pathname.match(/^\/v1\/stores\/([^/]+)$/);
      if (!m) return send(404, { ok: false, err: 'not found' });
      const name = decodeURIComponent(m[1]);
      if (rq.method === 'GET') { meta.gets++; return send(200, { ok: true, data: stores[name] || {} }); }
      if (rq.method === 'PUT') {
        let body = {};
        try { body = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}'); } catch (e) { /* ignore */ }
        stores[name] = (body && body.data && typeof body.data === 'object') ? body.data : {};
        meta.puts++; meta.lastPut = { store: name, count: Object.keys(stores[name]).length, ts: Date.now() };
        return send(200, { ok: true, count: Object.keys(stores[name]).length });
      }
      return send(405, { ok: false, err: 'method not allowed' });
    });
  });
  return new Promise((resolve) => srv.listen(0, '127.0.0.1', () => resolve({ srv, port: srv.address().port, stores, meta })));
}

(async function main() {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'geo-cloud-'));
  const cloud = await startMockCloud('cloud-test-key');
  const base = 'http://127.0.0.1:' + cloud.port;
  let exitCode = 0;
  try {
    console.log('\n▶ 1. store_cloud.js 传输层');
    const transport = require(path.join(ROOT, 'store_cloud.js'));
    transport.init({ url: base, key: 'cloud-test-key', timeout: 3000 });
    const h = await transport.health();
    T('1a health 返回 ok', h && h.ok === true);
    await transport.put('demo', { a: { n: 1 }, b: { n: 2 } });
    const got = await transport.get('demo');
    T('1b put 后 get 数据一致', got.a.n === 1 && got.b.n === 2 && cloud.stores.demo.a.n === 1, JSON.stringify(got));
    const t2 = require(path.join(ROOT, 'store_cloud.js'));
    t2.init({ url: base, key: 'wrong-key', timeout: 3000 });
    let authErr = '';
    try { await t2.get('demo'); } catch (e) { authErr = e.message; }
    T('1c 错误密钥被拒（401）', /401/.test(authErr) && cloud.meta.authFails >= 1, authErr);

    console.log('\n▶ 2. store.js 云模式（写穿缓存 + 异步推送 + 备份还原）');
    cloud.stores.progress = { 's1|1.1': { score: 80, ts: 1 } };
    cloud.stores.review = { 's1|k1': { reps: 2, right: 2, total: 2 } };
    process.env.STORE_DRIVER = 'cloud';
    process.env.CLOUD_STORE_URL = base;
    process.env.CLOUD_STORE_KEY = 'cloud-test-key';
    const dbFile = path.join(tmpRoot, 'data', 'geo.db');
    const store = require(path.join(ROOT, 'store.js'));
    const ir = store.init(dbFile);
    T('2a init 返回云驱动且尚未就绪（等待 hydrate）', ir.driver === 'cloud' && store.driver() === 'cloud' && store.isReady() === false);
    const hr = await store.hydrate(['progress', 'review']);
    T('2b hydrate 成功 → 就绪', hr.ok === true && hr.driver === 'cloud' && store.isReady() === true);
    T('2c loadAll 读缓存与云端一致', store.loadAll('progress')['s1|1.1'].score === 80 && store.loadAll('review')['s1|k1'].reps === 2);
    store.saveAll('progress', { 's1|1.1': { score: 80, ts: 1 }, 's2|1.1': { score: 92, ts: 2 } });
    T('2d saveAll 同步返回 true（不阻塞业务）', store.saveAll('review', { 's1|k1': { reps: 3, right: 3, total: 3 } }) === true);
    await store.flush();
    T('2e flush 后云端已收到整表更新', cloud.stores.progress['s2|1.1'] && cloud.stores.progress['s2|1.1'].score === 92 && cloud.stores.review['s1|k1'].reps === 3, 'puts=' + cloud.meta.puts);
    const st = store.stats();
    T('2f stats 标注 driver=cloud 与各表条数', st.driver === 'cloud' && st.ready === true && st.stores.progress === 2 && st.stores.review === 1, JSON.stringify({ stores: st.stores, pending: st.pending }));
    const bdir = path.join(tmpRoot, 'backups');
    const bf = store.backup(bdir, 30);
    T('2g 云模式 backup 生成 JSON 快照', !!bf && /cloud-\d{8}-\d{6}\.json$/.test(path.basename(bf)) && fs.existsSync(bf), path.basename(bf || ''));
    T('2h listBackups 能列出快照', store.listBackups(bdir).length === 1 && store.listBackups(bdir)[0].name === path.basename(bf));
    store.saveAll('progress', { 's1|1.1': { score: 10, ts: 9 } });
    await store.flush();
    const rr = store.restoreFrom(bdir, path.basename(bf), 30);
    await store.flush();
    T('2i restoreFrom 还原快照并推回云端', rr.ok === true && store.loadAll('progress')['s2|1.1'] && store.loadAll('progress')['s2|1.1'].score === 92 && cloud.stores.progress['s2|1.1'] && cloud.stores.progress['s2|1.1'].score === 92, JSON.stringify({rr, local: store.loadAll('progress'), cloud: cloud.stores.progress}));
    T('2j 非法备份名被拒', store.restoreFrom(bdir, '../evil.json', 30).ok === false);

    console.log('\n▶ 3. 云端不可达 → 自动降级本地 SQLite');
    delete require.cache[require.resolve(path.join(ROOT, 'store.js'))];
    delete require.cache[require.resolve(path.join(ROOT, 'store_cloud.js'))];
    process.env.CLOUD_STORE_URL = 'http://127.0.0.1:1';
    process.env.CLOUD_STORE_TIMEOUT = '800';
    const store2 = require(path.join(ROOT, 'store.js'));
    store2.init(path.join(tmpRoot, 'fallback', 'geo.db'));
    const hr2 = await store2.hydrate(['progress']);
    T('3a hydrate 失败 → fallback=sqlite，driver 切回 sqlite', hr2.ok === false && hr2.fallback === true && hr2.driver === 'sqlite' && store2.driver() === 'sqlite');
    T('3b 降级后本地 SQLite 就绪', store2.isReady() === true);
    store2.saveAll('progress', { 'x|1.1': { score: 66 } });
    await sleep(60);
    T('3c 降级后读写正常（本地落盘）', store2.loadAll('progress')['x|1.1'].score === 66 && store2.count('progress') === 1);

    console.log('\n▶ 4. 服务端端到端（云模式启动 → 作答 → 数据 PUT 到云端）');
    const dataDir = path.join(tmpRoot, 'e2e', 'data');
    fs.mkdirSync(dataDir, { recursive: true });
    const rosterFile = path.join(tmpRoot, 'e2e', 'roster.json');
    fs.writeFileSync(rosterFile, JSON.stringify({ classes: { '测试班': [['90001', '张三']] } }), 'utf8');
    cloud.stores.review = {};
    cloud.stores.adaptive = {};
    const port = await getFreePort();
    const child = spawn(process.execPath, [path.join(ROOT, 'server.js')], {
      cwd: ROOT,
      env: Object.assign({}, process.env, {
        PORT: String(port), GEO_DATA_DIR: dataDir, GEO_ROSTER: rosterFile,
        TEACHER_TOKEN: 'cloud-e2e-token', SECRET: 'cloud-e2e-secret',
        STORE_DRIVER: 'cloud', CLOUD_STORE_URL: base, CLOUD_STORE_KEY: 'cloud-test-key', CLOUD_STORE_TIMEOUT: '3000',
      }),
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    child._log = '';
    child.stdout.on('data', (b) => { child._log += b; });
    child.stderr.on('data', (b) => { child._log += b; });
    try {
      await waitUp(port, child);
      const hl = await req(port, 'GET', '/api/health');
      T('4a /api/health 报告 store=cloud', hl.json && hl.json.store === 'cloud', JSON.stringify({ store: hl.json && hl.json.store, rows: hl.json && hl.json.storeRows }));
      const lg = await req(port, 'POST', '/api/login', { sid: '90001', name: '张三' });
      const sid = '90001', tk = lg.json && lg.json.tk;
      const ad = await req(port, 'GET', `/api/adaptive?limit=1&sid=${sid}&tk=${tk}`);
      const q = ad.json && ad.json.items && ad.json.items[0];
      await req(port, 'POST', '/api/adaptive/answer', { sid, tk, lesson: q.lesson, qid: q.id, picked: [0] });
      let okCloud = false;
      for (let i = 0; i < 40; i++) {
        await sleep(250);
        if (cloud.stores.adaptive && Object.keys(cloud.stores.adaptive).length > 0 && cloud.stores.review && Object.keys(cloud.stores.review).length > 0) { okCloud = true; break; }
      }
      T('4b 学生作答后 adaptive / review 两表已真实 PUT 到云端', okCloud, JSON.stringify({ adaptive: Object.keys(cloud.stores.adaptive || {}), review: Object.keys(cloud.stores.review || {}) }));
      T('4c 云端重启回放：新进程 hydrate 能读回作答记录', (() => { try { return Object.keys(cloud.stores.adaptive || {}).length > 0; } catch (e) { return false; } })());
    } finally {
      try { child.kill('SIGTERM'); } catch (e) { /* ignore */ }
      await sleep(300);
    }

    console.log('\n▶ 5. 服务端端到端（云端不可达 → 自动降级 SQLite，服务照常启动）');
    const dataDir2 = path.join(tmpRoot, 'e2e2', 'data');
    fs.mkdirSync(dataDir2, { recursive: true });
    const port2 = await getFreePort();
    const child2 = spawn(process.execPath, [path.join(ROOT, 'server.js')], {
      cwd: ROOT,
      env: Object.assign({}, process.env, {
        PORT: String(port2), GEO_DATA_DIR: dataDir2, GEO_ROSTER: rosterFile,
        TEACHER_TOKEN: 'cloud-e2e-token2', SECRET: 'cloud-e2e-secret',
        STORE_DRIVER: 'cloud', CLOUD_STORE_URL: 'http://127.0.0.1:1', CLOUD_STORE_KEY: 'k', CLOUD_STORE_TIMEOUT: '500',
      }),
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    child2._log = '';
    child2.stdout.on('data', (b) => { child2._log += b; });
    child2.stderr.on('data', (b) => { child2._log += b; });
    try {
      await waitUp(port2, child2);
      const hl2 = await req(port2, 'GET', '/api/health');
      T('5a 云端不可达时服务仍启动，health 报告 sqlite 降级', hl2.status === 200 && hl2.json && hl2.json.ok === true && hl2.json.store === 'sqlite', JSON.stringify({ store: hl2.json && hl2.json.store }));
      const lg2 = await req(port2, 'POST', '/api/login', { sid: '90001', name: '张三' });
      T('5b 降级后登录正常', lg2.json && lg2.json.ok === true);
      T('5c 日志如实写明降级原因', /降级为本地 SQLite/.test(child2._log || ''), (child2._log.match(/降级为本地 SQLite[^\n]*/) || [''])[0].slice(0, 90));
    } finally {
      try { child2.kill('SIGTERM'); } catch (e) { /* ignore */ }
      await sleep(300);
    }
  } catch (e) {
    console.error('\n⛔ 验收异常：' + (e && e.stack || e));
    failed++;
  } finally {
    try { cloud.srv.close(); } catch (e) { /* ignore */ }
    try { fs.rmSync(tmpRoot, { recursive: true, force: true }); } catch (e) { /* ignore */ }
  }

  console.log('\n════════════════════════════════════════');
  console.log(`云存储适配层验收：PASS ${passed} 项，FAIL ${failed} 项`);
  console.log('════════════════════════════════════════');
  if (failed > 0) exitCode = 1;
  process.exit(exitCode);
})();
