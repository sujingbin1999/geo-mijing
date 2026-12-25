'use strict';
/**
 * store.js —— 存储门面：默认 SQLite（store_sqlite.js），可选云数据库（store_cloud.js）
 *
 * 与 store_sqlite.js 保持完全相同的同步接口（init / isReady / loadAll / saveAll / count /
 * backup / listBackups / restoreFrom / stats / checkpoint / close），因此 server.js 只需
 * 把 require('./store_sqlite.js') 改成 require('./store.js')，业务代码零改动。
 *
 * 驱动选择（环境变量）：
 *   默认                         → SQLite（data/geo.db，Node 22 内置 node:sqlite；不可用时降级 JSON）
 *   STORE_DRIVER=cloud + CLOUD_STORE_URL + CLOUD_STORE_KEY → 云数据库
 *
 * 云模式工作方式（写穿缓存）：
 *   启动时 hydrate() 把各表从云端拉进内存缓存 → 之后 loadAll 读缓存；
 *   saveAll 先写缓存并立即返回 true，再按表防抖 80ms 异步 PUT 到云端（失败重试 3 次，
 *   仍失败记入 lastError，不阻塞业务，下一次写入会带上最新整表快照）。
 *   若启动时云端不可达 → 自动降级回本地 SQLite 并在日志/健康接口如实标注，服务不中断。
 */
const sqlite = require('./store_sqlite.js');

let driver = 'sqlite';
let cloud = null;
let dbFile = '';
let cloudReady = false;
let fallbackReason = '';
const cache = {};
const pushState = {}; /* store -> {ver, timer, running} */

function init(file) {
  dbFile = file;
  const wantCloud = String(process.env.STORE_DRIVER || '').toLowerCase() === 'cloud' && !!process.env.CLOUD_STORE_URL;
  if (wantCloud) {
    cloud = require('./store_cloud.js');
    cloud.init({ url: process.env.CLOUD_STORE_URL, key: process.env.CLOUD_STORE_KEY || '', timeout: Number(process.env.CLOUD_STORE_TIMEOUT) || 8000 });
    driver = 'cloud';
    sqlite.init(file); /* 预初始化本地 SQLite 作为降级后端 */
    return { ok: true, driver: 'cloud', pending: true };
  }
  return sqlite.init(file);
}

async function hydrate(storeNames) {
  if (driver !== 'cloud' || !cloud) return { ok: true, driver };
  const names = Array.isArray(storeNames) ? storeNames : [];
  try {
    await cloud.health();
    for (const n of names) {
      cache[n] = await cloud.get(n);
    }
    cloudReady = true;
    return { ok: true, driver: 'cloud' };
  } catch (e) {
    fallbackReason = e.message || String(e);
    cloudReady = false;
    driver = 'sqlite';
    return { ok: false, driver: 'sqlite', fallback: true, error: fallbackReason };
  }
}

function isReady() {
  if (driver === 'cloud') return cloudReady;
  return sqlite.isReady();
}
function error() {
  if (driver === 'cloud') return cloudReady ? (cloud.state().lastError || '') : (fallbackReason || '云端尚未连接');
  return sqlite.error();
}
function file() { return driver === 'cloud' ? (cloud.state().url + ' (cloud)') : sqlite.file(); }
function driverName() { return driver; }
function cloudInfo() {
  if (driver !== 'cloud') return null;
  return Object.assign({ ready: cloudReady, fallbackReason }, cloud.state());
}

function loadAll(store) {
  if (driver === 'cloud') {
    if (!cloudReady) return null;
    const d = cache[store];
    return (d && typeof d === 'object') ? d : {};
  }
  return sqlite.loadAll(store);
}

function enqueuePush(store) {
  if (driver !== 'cloud' || !cloud) return;
  const st = pushState[store] || (pushState[store] = { ver: 0, timer: null, running: false });
  st.ver += 1;
  if (st.timer) return;
  st.timer = setTimeout(() => { st.timer = null; runPush(store); }, 80);
  if (st.timer.unref) st.timer.unref();
}

async function runPush(store) {
  const st = pushState[store] || (pushState[store] = { ver: 0, timer: null, running: false });
  if (st.running) return;
  st.running = true;
  try {
    for (let attempt = 0; attempt < 3; attempt++) {
      const ver = st.ver;
      try {
        await cloud.put(store, cache[store] || {});
        if (ver === st.ver) break;
      } catch (e) {
        if (attempt === 2) { /* 记录在 cloud.state().lastError，下一次写入会带最新整表重试 */ }
        await new Promise((r) => setTimeout(r, 300 * Math.pow(3, attempt)));
      }
    }
  } finally {
    st.running = false;
    if (st.ver !== st.lastPushedVer) { st.lastPushedVer = st.ver; }
  }
}

function saveAll(store, obj) {
  if (driver === 'cloud') {
    if (!cloudReady) return false;
    cache[store] = obj;
    enqueuePush(store);
    return true;
  }
  return sqlite.saveAll(store, obj);
}

function count(store) {
  if (driver === 'cloud') return Object.keys(cache[store] || {}).length;
  return sqlite.count(store);
}

function checkpoint() {
  if (driver === 'cloud') return;
  sqlite.checkpoint();
}

function stamp() {
  const d = new Date();
  const p2 = (n) => String(n).padStart(2, '0');
  return d.getFullYear() + p2(d.getMonth() + 1) + p2(d.getDate()) + '-' + p2(d.getHours()) + p2(d.getMinutes()) + p2(d.getSeconds());
}

/** 云模式备份：把缓存整包写成 JSON 快照（cloud-YYYYMMDD-HHmmss.json），保留最近 keep 份 */
function backup(dir, keep) {
  if (driver !== 'cloud') return sqlite.backup(dir, keep);
  if (!cloudReady) return null;
  try {
    const fs = require('node:fs');
    const path = require('node:path');
    fs.mkdirSync(dir, { recursive: true });
    /* 同一秒内多次备份时追加序号，避免覆盖（还原前的安全备份与待还原快照可能同秒生成） */
    const base = 'cloud-' + stamp();
    let dest = path.join(dir, base + '.json');
    for (let n = 1; fs.existsSync(dest); n++) dest = path.join(dir, base + '-' + n + '.json');
    fs.writeFileSync(dest, JSON.stringify({ driver: 'cloud', ts: Date.now(), stores: cache }), 'utf8');
    const files = fs.readdirSync(dir).filter((f) => /^cloud-\d{8}-\d{6}(-\d+)?\.json$/.test(f)).sort();
    while (files.length > (keep || 30)) {
      try { fs.unlinkSync(path.join(dir, files.shift())); } catch (e) { /* ignore */ }
    }
    return dest;
  } catch (e) {
    fallbackReason = '备份失败：' + e.message;
    return null;
  }
}

function listBackups(dir) {
  if (driver !== 'cloud') return sqlite.listBackups(dir);
  try {
    const fs = require('node:fs');
    const path = require('node:path');
    if (!fs.existsSync(dir)) return [];
    return fs.readdirSync(dir).filter((f) => /^cloud-\d{8}-\d{6}(-\d+)?\.json$/.test(f)).sort().reverse()
      .map((f) => { const st = fs.statSync(path.join(dir, f)); return { name: f, size: st.size, mtime: st.mtimeMs }; });
  } catch (e) { return []; }
}

function restoreFrom(dir, name, keep) {
  if (driver !== 'cloud') return sqlite.restoreFrom(dir, name, keep);
  if (!/^cloud-\d{8}-\d{6}(-\d+)?\.json$/.test(String(name || ''))) return { ok: false, error: '非法备份名' };
  try {
    const fs = require('node:fs');
    const path = require('node:path');
    const src = path.join(dir, String(name));
    if (!fs.existsSync(src)) return { ok: false, error: '备份不存在' };
    backup(dir, (keep || 30) + 5);
    const j = JSON.parse(fs.readFileSync(src, 'utf8'));
    const stores = (j && j.stores) || {};
    Object.keys(stores).forEach((s) => { cache[s] = stores[s]; saveAll(s, stores[s]); });
    return { ok: true };
  } catch (e) {
    return { ok: false, error: e.message };
  }
}

function stats() {
  if (driver !== 'cloud') return sqlite.stats();
  const stores = {};
  Object.keys(cache).forEach((s) => { stores[s] = Object.keys(cache[s] || {}).length; });
  const ci = cloud.state();
  return { ready: cloudReady, driver: 'cloud', path: ci.url, size: 0, stores, pending: ci.pending, lastError: ci.lastError || fallbackReason };
}

/** 等待所有云写入落定（优雅退出 / 测试用） */
async function flush() {
  if (driver !== 'cloud' || !cloud) return;
  const waits = [];
  Object.keys(pushState).forEach((s) => {
    const st = pushState[s];
    if (st && st.timer) { clearTimeout(st.timer); st.timer = null; waits.push(runPush(s)); }
    else if (st && st.running) waits.push(new Promise((r) => setTimeout(r, 200)));
  });
  await Promise.allSettled(waits);
  await cloud.flush();
}

function close() {
  if (driver === 'cloud') return;
  sqlite.close();
}

module.exports = {
  init, hydrate, isReady, error, file, loadAll, saveAll, count, checkpoint, backup, listBackups, restoreFrom, stats, close,
  driver: driverName, cloudInfo, flush,
};
