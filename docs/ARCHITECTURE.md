# 架构与模块

## 总览

```
                    ┌───────────────────────────── 浏览器 ─────────────────────────────┐
                    │ / 门户  /hub 学习中心  /adaptive 自适应  /admin 看板  /parent 家长 │
                    │ /portfolio 作品集  /exam 单元测试  /lessons/<课时> 五关闯关页       │
                    └───────────────┬─────────────────────────────────────────────────┘
                                    │  HTTP + JSON（学生令牌 sid+tk / 教师口令）
                                    ▼
┌──────────────────────────── server.js（单进程，零依赖） ────────────────────────────┐
│ 路由层     登录 / 课时 / 学习中心 / 开放题 / 自适应 / 实证 / 实践 / 报告 / 备份导出   │
│ 业务层     scoreOpenAnswer · divergenceGuard · recordReview · computeSummary · ...   │
│ 领域模块   knowledge.js（知识点/复习/画像）  irt.js（IRT 2PL）  evidence.js（实证）   │
│            lti.js（LTI 1.3）                                                         │
│ 存储门面   store.js ──► store_sqlite.js（默认，data/geo.db）                          │
│                    └──► store_cloud.js（STORE_DRIVER=cloud，REST 写穿缓存）           │
└─────────────────────────────────────────────────────────────────────────────────────┘
        │ 内容（只读）                                     │ 数据（读写）
        ▼                                                  ▼
  lessons/（21 课时页 + 内容 JSON）                  data/geo.db（表 progress/board/peer/
  content/（题库/元数据/图库索引/试卷/问卷）           exam/review/open/practice/assess/
  public/（页面 + 设计系统 CSS + 图库）                survey/adaptive/coach_sessions/...）
  templates/（多学科模板）                           data/private/（名单 / LLM 密钥 / LTI）
```

## 存储模型：内存对象 + 整表落盘

- `MEM[name]` 是常驻内存的普通对象；`loadStore(name, file)` 启动时从 SQLite（或 JSON）读入。
- 写操作只改内存并调用 `saveStore(name)`：1.5 秒防抖 → 异步整表事务写入；进程退出前 `flushAllStoresSync()` 同步刷盘。
- `store.js` 保持与 `store_sqlite.js` 完全相同的同步接口，因此接入云数据库不需要改业务代码：
  - 云模式：`hydrate()` 启动时把各表拉进缓存 → `loadAll` 读缓存；`saveAll` 写缓存并异步 `PUT`（失败重试 3 次）；
  - 云端不可达：`hydrate` 返回 `fallback:true`，自动切回本地 SQLite 并如实记录日志。
- 备份：SQLite 直接复制 db 文件（`geo-YYYYMMDD-HHMMSS.db`）；云模式把缓存写成 JSON 快照（`cloud-*.json`）。保留 30 份；还原前自动留档。

## 数据表（store 名 → 内容）

| 表 | key | 说明 |
|---|---|---|
| `progress` | `学号|课时` | 课时五关进度（g1—g5 状态、作品、成绩） |
| `board` | `课时|学号` | 通关记录（分数、用时、名次） |
| `peer` | `学号|课时` | 作品、互评、徽章、改稿 |
| `exam` | `试卷|学号` | 单元测试成绩（只保留最高分） |
| `review` | `学号|知识点` / `学号|__streak` | 间隔复习排程 + 连胜 |
| `open` | `学号|题目` | 开放题作答、初判、教师终审留痕 |
| `practice` | `学号|任务` | 地理实践力任务提交（含证据链） |
| `assess` / `survey` | `学号|表单` | 等值测验 / 问卷 |
| `adaptive` | `学号` | IRT 作答历史 `{responses:[{id,lesson,kp,correct,a,b,ts}], updatedAt}` |
| `coach_sessions` / `misconceptions` | — | AI 导师会话 / 迷思概念遥测 |
| `xapi` / `exp` | — | xAPI 语句 / A/B 实验分组 |

## 新增模块

### `irt.js`（难度自适应）
- `itemParams(meta)`：`difficulty` 2—5 → `b = (d-3)×0.75`；`discrimination` 0.42—0.70 → `a = 0.5 + disc×1.6`。
- `estimateAbility(responses)`：θ ∈ [-3,3] 步长 0.1 网格，N(0,1) 先验，EAP 后验均值 + 标准差（SE）。
- `selectNext(candidates, θ, {exclude, target=0.7, sigma=0.18})`：`score = I(θ)·exp(-(p-0.7)²/(2·0.18²))`，`I(θ)=a²p(1-p)`。
- 服务端：`GET /api/adaptive?lesson=&limit=` 发题（不含答案，排除最近 5 题）；`POST /api/adaptive/answer` 判分、写 `adaptive` 表、同步 `recordReview`、返回 θ 变化。

### `evidence.js`（实证指标）
见 [docs/EVIDENCE.md](EVIDENCE.md)。

### `store_cloud.js` + `store.js`（云存储）
见 [docs/CLOUD_STORE.md](CLOUD_STORE.md)。

## 安全边界

| 面 | 措施 |
|---|---|
| 身份 | 名单制（学号+姓名）；HMAC 令牌 `timingSafeEqual`；家长码限流；教师口令环境变量 |
| 越权 | 学生接口一律 `sid+tk` 校验且只操作本人；单元测试成绩按学号精确匹配；教师接口 `X-Teacher-Token` |
| 答案 | 试卷答案只在服务端比对；开放题答案不下发 |
| AI | 密钥只在服务端；提示词防泄题护栏；AI 速率限制；考试判分关闸 `EXAM_LLM_GRADE` |
| 数据 | 隐私文件集中 `data/private/`；导出可脱敏；备份还原仅接受合法文件名 |
| 静态 | 课时页路径前缀校验；注入脚本统一由 `readLessonPage` 处理 |
