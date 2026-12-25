# 云数据库适配层：协议与迁移

> 对应代码：`store.js`（门面）、`store_cloud.js`（REST 传输层）
> 验收：`node scripts/verify_store_cloud.js`（22 项，含本地 mock 云服务端到端）

## 现状说明（如实）

- 构建时调用平台托管云服务（`workbuddy_cloud_service`）返回 `cloud_service_unavailable`，因此**没有**把线上数据迁到托管云。
- 代码层已完成「可切换 + 可验证」：默认仍跑本地 SQLite（线上稳定），只要配置 `STORE_DRIVER=cloud` + 网关地址/密钥即可切到任何兼容下列协议的云端存储；云端不可达时自动降级 SQLite，服务不中断。
- 因此「云数据库迁移」的剩余部分是**运维动作**：部署一个兼容网关并把环境变量指向它，不需要改业务代码。

## 约定的云端 REST 协议（3 个端点）

所有请求带 `Authorization: Bearer <CLOUD_STORE_KEY>`，请求/响应均为 JSON。

| 方法 | 路径 | 响应 |
|---|---|---|
| GET | `/v1/health` | `{"ok":true}` |
| GET | `/v1/stores/{store}` | `{"ok":true,"data":{ "<key>": <value>, ... }}` |
| PUT | `/v1/stores/{store}` | 请求体 `{"data":{...}}` → `{"ok":true,"count":N}` |

`store` 取值：`progress / board / peer / exam / review / open / practice / assess / survey / adaptive / coach_sessions / misconceptions / xapi / exp`。
每个 store 是一张「key → JSON 值」的整表；PUT 是整表覆盖（服务端应在事务内先删后插）。

最小参考实现（Node，任意 SQL/文件后端均可）：收到 PUT 时把 `{store, key, value}` 逐行写入，GET 时整表读出；注意鉴权与请求体大小限制（建议 ≥2MB）。

## 启用方式

```bash
export STORE_DRIVER=cloud
export CLOUD_STORE_URL=https://your-gateway.example.com
export CLOUD_STORE_KEY=your-secret-key
export CLOUD_STORE_TIMEOUT=8000
node server.js
```

启动日志会打印 `存储引擎   云数据库（https://...）`；`/api/health` 返回 `"store":"cloud"`。

## 工作方式

1. 启动时 `store.hydrate(表名列表)`：先 `GET /v1/health`，再逐表 `GET` 进内存缓存；全部成功才 `ready=true`。
2. 之后所有 `loadAll` 读缓存（同步，业务代码无感）。
3. `saveAll` 写缓存并立即返回 `true`；按表防抖 80ms 后 `PUT` 整表，失败重试 3 次（退避 0.3s / 0.9s / 2.7s），仍失败记录在 `cloud.state().lastError`，下一次写入会带最新整表重试。
4. 优雅退出（SIGINT/SIGTERM）：先同步刷内存表 → `await store.flush()` 等待在途 `PUT` 完成。
5. 备份：`backup(dir, keep)` 把缓存写成 `cloud-YYYYMMDD-HHMMSS.json` 快照（同秒追加 `-1` 序号防覆盖）；`restoreFrom` 读快照、替换缓存并逐表推回云端，还原前自动留档。
6. **降级**：`hydrate` 任一环节失败 → 返回 `{ok:false, fallback:true}`，服务端切回本地 SQLite 并重新 `loadStore`，日志写明 `云存储不可达，已降级为本地 SQLite：<原因>`。

## 迁移现有 SQLite 数据的建议步骤

1. 用兼容网关起好云存储（空库）。
2. 本地先用 `store_sqlite.js` 读 `data/geo.db` 各表，逐表 `PUT` 到网关（或直接让服务端以云模式启动后，通过管理接口触发一次整表写入；最稳妥是写一个一次性迁移脚本）。
3. 以 `STORE_DRIVER=cloud` 启动服务，核对 `/api/health` 的 `storeRows` 与本地一致（如 progress 231 / board 83 / peer 5）。
4. 观察 1—2 天，确认 `cloudInfo().lastError` 为空；保留本地 `geo.db` 作为冷备。
5. 回滚：去掉 `STORE_DRIVER` 即回到 SQLite（期间云端新增数据可用导出 JSON 快照回灌）。

## 验收覆盖（verify_store_cloud.js）

- 传输层：health / put / get / 错误密钥 401
- 云模式：hydrate → loadAll → saveAll 写穿 → flush 后云端一致 → stats → backup / listBackups / restoreFrom / 非法备份名拒绝
- 降级：网关不可达 → `fallback:true` → 本地 SQLite 读写正常
- 服务端端到端：云模式启动 → `/api/health` 报 `cloud` → 学生作答后 `adaptive` / `review` 两表真实 `PUT` 到云端；云端不可达时服务照常启动、日志写明降级原因
