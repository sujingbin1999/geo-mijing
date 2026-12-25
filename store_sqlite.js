'use strict';
/**
 * store_sqlite.js · P0-2 数据层：JSON 文件 → SQLite（零依赖，Node 22 内置 node:sqlite）
 *
 * 设计要点：
 *   1. 保持 server.js 里「内存对象 MEM[name] + 整表落盘」的模型不变，只替换落盘后端，
 *      因此所有业务代码（约 4700 行）一行不用改。
 *   2. 一张 kv 表存全部表：kv(store, k, v)。整表写入用事务（BEGIN IMMEDIATE / COMMIT），
 *      进程崩溃不会留下半张表；SQLite 自带 WAL，读写并发安全。
 *   3. 首次启动自动从旧 JSON 迁移（旧文件保留为 *.migrated 备查）。
 *   4. 每日自动备份到 data/backups/，保留最近 30 份；支持一键还原。
 *   5. 若运行环境没有 node:sqlite（旧版 Node），自动降级回 JSON 文件，服务不受影响。
 */
const fs = require('node:fs');
const path = require('node:path');

let DatabaseSync = null;
let db = null;
let dbPath = '';
let ready = false;
let lastError = '';

function init(file) {
  dbPath = file;
  try {
    ({ DatabaseSync } = require('node:sqlite'));
  } catch (e) {
    lastError = 'node:sqlite 不可用: ' + e.message;
    return { ok: false, error: lastError };
  }
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    db = new DatabaseSync(file);
    db.exec('PRAGMA journal_mode=WAL;');
    db.exec('PRAGMA synchronous=NORMAL;');
    db.exec('CREATE TABLE IF NOT EXISTS kv (store TEXT NOT NULL, k TEXT NOT NULL, v TEXT NOT NULL, updated_at INTEGER NOT NULL DEFAULT 0, PRIMARY KEY (store, k))');
    db.exec('CREATE INDEX IF NOT EXISTS idx_kv_store ON kv(store)');
    db.exec('CREATE TABLE IF NOT EXISTS meta (k TEXT PRIMARY KEY, v TEXT)');
    ready = true;
    return { ok: true, path: file };
  } catch (e) {
    lastError = e.message;
    ready = false;
    return { ok: false, error: lastError };
  }
}

function isReady() { return ready; }
function error() { return lastError; }
function file() { return dbPath; }

/** 读整张表 → 普通对象；表不存在/为空返回 {} */
function loadAll(store) {
  if (!ready) return null;
  const out = {};
  try {
    const rows = db.prepare('SELECT k, v FROM kv WHERE store = ?').all(store);
    for (const r of rows) {
      try { out[r.k] = JSON.parse(r.v); } catch (e) { /* 跳过坏行 */ }
    }
    return out;
  } catch (e) {
    lastError = e.message;
    return null;
  }
}

/** 整表覆盖写：事务内 DELETE + 批量 INSERT */
function saveAll(store, obj) {
  if (!ready) return false;
  const keys = Object.keys(obj || {});
  const now = Date.now();
  db.exec('BEGIN IMMEDIATE');
  try {
    db.prepare('DELETE FROM kv WHERE store = ?').run(store);
    const ins = db.prepare('INSERT INTO kv (store, k, v, updated_at) VALUES (?, ?, ?, ?)');
    for (const k of keys) {
      let v;
      try { v = JSON.stringify(obj[k]); } catch (e) { continue; }
      if (v === undefined) continue;
      ins.run(store, String(k), v, now);
    }
    db.exec('COMMIT');
    return true;
  } catch (e) {
    try { db.exec('ROLLBACK'); } catch (e2) { /* ignore */ }
    lastError = e.message;
    return false;
  }
}

function count(store) {
  if (!ready) return 0;
  try {
    const r = db.prepare('SELECT COUNT(*) AS n FROM kv WHERE store = ?').get(store);
    return r ? Number(r.n) : 0;
  } catch (e) { return 0; }
}

function checkpoint() {
  if (!ready) return;
  try { db.exec('PRAGMA wal_checkpoint(TRUNCATE);'); } catch (e) { /* ignore */ }
}

/** 生成一份备份，返回备份文件绝对路径；keep 为保留份数 */
function backup(dir, keep) {
  if (!ready) return null;
  try {
    fs.mkdirSync(dir, { recursive: true });
    checkpoint();
    const d = new Date();
    const p2 = (n) => String(n).padStart(2, '0');
    const stamp = d.getFullYear() + p2(d.getMonth() + 1) + p2(d.getDate()) + '-' + p2(d.getHours()) + p2(d.getMinutes()) + p2(d.getSeconds());
    const dest = path.join(dir, 'geo-' + stamp + '.db');
    fs.copyFileSync(dbPath, dest);
    /* 清理超出保留份数的旧备份（按文件名排序 = 按时间排序） */
    const files = fs.readdirSync(dir).filter((f) => /^geo-\d{8}-\d{6}\.db$/.test(f)).sort();
    while (files.length > (keep || 30)) {
      const old = files.shift();
      try { fs.unlinkSync(path.join(dir, old)); } catch (e) { /* ignore */ }
    }
    return dest;
  } catch (e) {
    lastError = e.message;
    return null;
  }
}

function listBackups(dir) {
  try {
    if (!fs.existsSync(dir)) return [];
    return fs.readdirSync(dir)
      .filter((f) => /^geo-\d{8}-\d{6}\.db$/.test(f))
      .sort().reverse()
      .map((f) => {
        const st = fs.statSync(path.join(dir, f));
        return { name: f, size: st.size, mtime: st.mtimeMs };
      });
  } catch (e) { return []; }
}

/** 用某个备份覆盖当前库（先自动做一份「还原前」备份），返回 { ok } */
function restoreFrom(dir, name, keep) {
  if (!ready) return { ok: false, error: 'SQLite 未启用' };
  if (!/^geo-\d{8}-\d{6}\.db$/.test(String(name || ''))) return { ok: false, error: '非法备份名' };
  const src = path.join(dir, String(name));
  if (!fs.existsSync(src)) return { ok: false, error: '备份不存在' };
  try {
    backup(dir, (keep || 30) + 5);           /* 还原前留档，可回滚 */
    checkpoint();
    try { db.close(); } catch (e) { /* ignore */ }
    fs.copyFileSync(src, dbPath);
    try { fs.unlinkSync(dbPath + '-wal'); } catch (e) { /* ignore */ }
    try { fs.unlinkSync(dbPath + '-shm'); } catch (e) { /* ignore */ }
    db = new DatabaseSync(dbPath);
    db.exec('PRAGMA journal_mode=WAL;');
    db.exec('PRAGMA synchronous=NORMAL;');
    ready = true;
    return { ok: true };
  } catch (e) {
    lastError = e.message;
    return { ok: false, error: e.message };
  }
}

function stats() {
  if (!ready) return { ready: false, error: lastError };
  let size = 0;
  try { size = fs.statSync(dbPath).size; } catch (e) { /* ignore */ }
  const stores = {};
  try {
    const rows = db.prepare('SELECT store, COUNT(*) AS n FROM kv GROUP BY store').all();
    for (const r of rows) stores[r.store] = Number(r.n);
  } catch (e) { /* ignore */ }
  return { ready: true, path: dbPath, size, stores };
}

function close() {
  if (db) { try { db.close(); } catch (e) { /* ignore */ } }
  ready = false;
}

module.exports = { init, isReady, error, file, loadAll, saveAll, count, checkpoint, backup, listBackups, restoreFrom, stats, close };
