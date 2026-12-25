'use strict';
/**
 * store_cloud.js —— 云数据库 REST 传输层（零依赖，Node 内置 http/https）
 *
 * 与 store.js 配合：store.js 负责本地缓存与驱动选择，本文件只做「读 / 写 / 健康检查」三件事。
 *
 * 约定的云端 REST 协议（任何兼容以下 3 个端点的服务都可接入：自建服务、云函数、Supabase Edge Function 包装等）：
 *   GET  {url}/v1/health                → 200 {"ok":true}
 *   GET  {url}/v1/stores/{store}        → 200 {"ok":true,"data":{ "<key>": <value>, ... }}
 *   PUT  {url}/v1/stores/{store}        → body {"data":{...}} → 200 {"ok":true,"count":N}
 *   鉴权：请求头 Authorization: Bearer <CLOUD_STORE_KEY>
 *
 * 环境变量：
 *   STORE_DRIVER=cloud        启用云存储（默认 sqlite）
 *   CLOUD_STORE_URL           REST 基地址，例如 https://db.example.com
 *   CLOUD_STORE_KEY           访问密钥（只放服务端环境变量，绝不进前端）
 *   CLOUD_STORE_TIMEOUT       单次请求超时毫秒，默认 8000
 *
 * 平台托管云服务（workbuddy_cloud_service）在构建时返回 cloud_service_unavailable，
 * 因此本层按「协议适配」实现，并用 scripts/verify_store_cloud.js 内置的 mock 服务做过端到端验证；
 * 云服务恢复后只需把 CLOUD_STORE_URL/KEY 指向对应网关即可，无需改业务代码。
 */
const http = require('node:http');
const https = require('node:https');

let cfg = { url: '', key: '', timeout: 8000 };
let lastError = '';
let okCount = 0;
let errCount = 0;
const inflight = new Set();

function init(o) {
  o = o || {};
  cfg.url = String(o.url || '').replace(/\/+$/, '');
  cfg.key = String(o.key || '');
  cfg.timeout = Number(o.timeout) > 0 ? Number(o.timeout) : 8000;
  return { ok: !!cfg.url, url: cfg.url };
}

function request(method, pathname, body) {
  return new Promise((resolve, reject) => {
    let u;
    try { u = new URL(cfg.url + pathname); } catch (e) { return reject(new Error('CLOUD_STORE_URL 不合法')); }
    const lib = u.protocol === 'https:' ? https : http;
    const payload = body == null ? null : Buffer.from(JSON.stringify(body), 'utf8');
    const headers = { Accept: 'application/json' };
    if (cfg.key) headers.Authorization = 'Bearer ' + cfg.key;
    if (payload) { headers['Content-Type'] = 'application/json; charset=utf-8'; headers['Content-Length'] = payload.length; }
    const req = lib.request({ protocol: u.protocol, hostname: u.hostname, port: u.port, method, path: u.pathname + u.search, headers, timeout: cfg.timeout }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8');
        let json = null;
        try { json = JSON.parse(text); } catch (e) { /* 非 JSON */ }
        if (res.statusCode >= 200 && res.statusCode < 300 && json && json.ok !== false) resolve(json || { ok: true });
        else reject(new Error('HTTP ' + res.statusCode + ' ' + (json && json.err ? json.err : text.slice(0, 120))));
      });
    });
    req.on('timeout', () => { req.destroy(new Error('云端请求超时（' + cfg.timeout + 'ms）')); });
    req.on('error', (e) => reject(e));
    if (payload) req.write(payload);
    req.end();
  });
}

function track(p) {
  inflight.add(p);
  p.then(() => { okCount++; lastError = ''; }, (e) => { errCount++; lastError = e.message || String(e); })
    .finally(() => { inflight.delete(p); });
  return p;
}

function get(store) {
  return track(request('GET', '/v1/stores/' + encodeURIComponent(store)).then((j) => (j && j.data && typeof j.data === 'object') ? j.data : {}));
}

function put(store, data) {
  return track(request('PUT', '/v1/stores/' + encodeURIComponent(store), { data: data || {} }));
}

function health() {
  return request('GET', '/v1/health');
}

function flush() {
  return Promise.allSettled([...inflight]);
}

function state() {
  return { url: cfg.url, timeout: cfg.timeout, pending: inflight.size, okCount, errCount, lastError };
}

module.exports = { init, get, put, health, flush, state };
