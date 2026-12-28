# 地球秘境 · 高中地理 AI 辅助教学系列（主项目）

> 湘教版高中地理必修第一册「五关闯关」公网课堂：**学生名单制登录 → 五关递进 → 教师实时看板 → 学习中心 → 家长端 / 作品集**
> **21 个课时（15 课时 + 5 章复习 + 1 专题）· 170 个知识点 · 654 道题 · 学情报告 · 间隔复习 · 难度自适应（IRT）· AI 导师**

[![Node](https://img.shields.io/badge/node-%E2%89%A520-3c873a)](https://nodejs.org/)
[![deps](https://img.shields.io/badge/dependencies-0-brightgreen)](#)
[![license](https://img.shields.io/badge/license-MIT-blue)](LICENSE)
[![tests](https://img.shields.io/badge/tests-260%20passed-success)](#测试)

**零第三方依赖**的 Node.js 教学平台：一个 `node server.js` 即可运行；数据层用 Node 22 内置 `node:sqlite`（WAL + 事务 + 每日备份 + 一键还原），无 SQLite 环境自动降级 JSON 文件；可选云数据库驱动。

> 本仓库是「地球秘境」系列三个独立项目之一。学考自主过关已拆分为独立仓库 **地球秘境 · 学考中心**（与本仓库同级目录，分别初始化 Git），学习中心里的入口通过 `XUEKAO_URL` 外链跳转。

## 在线体验

> **无需安装，点开即玩**：[打开在线演示](https://wbapp-5delhu3yo4q5rswcuvco3k.app.workbuddy.cc/?sharecode=BWQ6H2UXCT)
>
> **免登录，点开即用**：在线演示以独立访客身份免登录进入，**不含任何真实学生信息**。全部 21 课时闯关、单元/期末测试、学习中心与图表专项全部免费开放；**访客进度不保存**（只存在临时内存中，刷新或关闭页面即清零，绝不写入数据库）。需要长期保存进度与换设备学习时，点击页面顶部「开通专业版保存进度」凭激活码开通云端存档。
>
> 自己部署时默认仍是「学号 + 姓名」名单制登录；仅在线演示以 `DEMO_MODE=1 node server.js` 启动才开启免登录。

---

## 目录

- [功能总览](#功能总览)
- [快速开始](#快速开始)
- [页面地图](#页面地图)
- [环境变量](#环境变量)
- [目录结构](#目录结构)
- [核心机制](#核心机制)
- [新增能力（2026-12 补完）](#新增能力2026-12-补完)
- [接口一览（节选）](#接口一览节选)
- [测试](#测试)
- [部署](#部署)
- [数据与隐私](#数据与隐私)
- [已知边界与未完成项](#已知边界与未完成项)
- [相关项目](#相关项目)
- [许可](#许可)

---

## 功能总览

| 模块 | 说明 |
|---|---|
| 名单制登录 | 学号 + 姓名必须在名单内；HMAC 令牌；教师可追加名单外学生（申请 → 审批） |
| 五关闯关 | 21 个课时：检索 → 练习 → 创作（HTML 作品）→ 同伴互评 → 终考；每个课时 170 个知识点、654 道题三层分层 |
| 学习中心 `/hub` | 知识地图（知识点级掌握）、今日一题、交错练习、开放题（生成型题）、图表专项、地理实践力微任务、成长测量、错题本、我的报告 |
| 教师看板 `/admin` | 实时监控、班级学情、开放题终审、实证看板、AI 公约、运行监控、名单管理、导出（支持脱敏）、备份 / 还原 |
| 单元测试 `/exam` | 7 套单元 / 期末测试，每卷 15 道单选 + **2 道填空大题**（每道 3 小题、逐空作答、每空 2 分，原问答题已全部改为填空）；服务端逐空判分（含同义词归一与否定窗口）+ 班内排名，成绩只认本人 |
| 家长只读端 `/parent` | 学号 + 6 位家长码（限流 + 常量时间比较） |
| 作品集 `/portfolio` | 学生 HTML 作品展示、同伴互评、改稿记录 |
| 难度自适应 `/adaptive` | **IRT 2PL**：EAP 能力估计 θ + 「答对概率≈70% 且信息量最大」选题；答对变难、答错变易 |
| 间隔复习 | 简化 SM-2：1 / 3 / 7 / 14 / 30 天；到期队列 + 每日一题 + 交错练习；连胜修复卡 |
| 开放题与实证 | 三维踩点判分（踩点 / 证据 / 结论）+ 套话识别 + 教师终审留痕；样本 ≥30 份时自动计算混淆矩阵 / CFR / 预警召回 |
| AI 导师 | 苏格拉底四阶状态机（diagnose → scaffold → fade → verify）+ RAG（TF-IDF 语义检索 + 溯源）+ 防泄题护栏 + 速率限制 |
| 三模型分歧预警 | `DISAGREE_GUARD=1` 时在练习端并行三视角打分，极差 ≥18 标黄推教师复核，**不改成绩**；默认关闭 |
| 互联互通 | LTI 1.3（OIDC → form_post → RS256/JWKS → AGS 回传 → NRPS 名单，内置模拟平台自测）、OneRoster CSV、xAPI |
| 设计系统 | `design-system.css` + `theme-v2.css`（明亮主题）+ `theme-morandi.css`（课时页莫兰迪主题）；响应式、焦点态、`prefers-reduced-motion` |
| 工程 | SQLite 存储 + 每日自动备份 30 份 + 一键还原；错误日志落盘；`/api/metrics`、`/api/logs`；健康检查 `/api/health` |

## 快速开始

要求：**Node.js ≥ 20（推荐 22）**，零依赖，无需 `npm install`。

```bash
git clone <你的仓库地址> geo-mijing
cd geo-mijing

# 1) 准备名单（仓库只带示例名单，可直接先体验）
cp data/private/roster.example.json data/private/roster.json

# 2) 启动（默认 3000 端口）
node server.js
# 学生入口  http://localhost:3000/
# 学习中心  http://localhost:3000/hub
# 教师看板  http://localhost:3000/admin   （口令见启动日志或 teacher_token.txt）
# 家长端    http://localhost:3000/parent
# 作品集    http://localhost:3000/portfolio
# 自适应    http://localhost:3000/adaptive
```

用示例账号 `20260101 / 张三` 登录即可体验。学考入口需要另起「学考中心」并设置 `XUEKAO_URL`。

## 页面地图

| 路径 | 文件 | 角色 |
|---|---|---|
| `/` | `public/index.html` | 学生门户：登录、课时列表、我的进度 |
| `/hub` | `public/hub.html` | 学习中心：知识地图 / 今日一题 / 交错练习 / 开放题 / 图表专项 / 地理实践 / 成长测量 / 错题本 / 报告 |
| `/adaptive` | `public/adaptive.html` | 难度自适应练习（IRT） |
| `/admin` | `public/admin.html` | 教师看板（口令） |
| `/content` | `public/content.html` | 内容管理（口令） |
| `/exam` | `public/exam.html` | 单元测试 |
| `/parent` | `public/parent.html` | 家长只读端 |
| `/portfolio` | `public/portfolio.html` | 作品集 |
| `/lessons/<课时>/...` | `lessons/` | 21 个课时页（服务端注入身份绑定与令牌） |
| `/lti/login` `/lti/mock/*` | `lti.js` | LTI 1.3 入口与内置模拟平台 |

## 环境变量

| 变量 | 默认 | 说明 |
|---|---|---|
| `PORT` | `3000` | 监听端口 |
| `GEO_DATA_DIR` | `./data` | 数据目录（`geo.db`、`backups/`、`private/`、`works/`） |
| `GEO_ROSTER` | `data/private/roster.json` | 外部名单路径（云主机可放源码目录之外） |
| `SECRET` | `geo-public-2026` | 令牌签名附加密钥，**生产必须修改** |
| `TEACHER_TOKEN` | 自动生成 `teacher_token.txt` | 教师口令 |
| `XUEKAO_URL` | — | 学考中心地址；学习中心 `/go/xuekao` 302 到这里 |
| `STORE_DRIVER` | `sqlite` | 设为 `cloud` 启用云数据库（配合下三项） |
| `CLOUD_STORE_URL` / `CLOUD_STORE_KEY` / `CLOUD_STORE_TIMEOUT` | — | 云存储 REST 网关、密钥、超时（毫秒） |
| `AI_KEY` / `AI_BASE` / `AI_MODEL` | 读 `data/private/llm.json` | 大模型端点 |
| `DISAGREE_GUARD` | 未设（关） | 设为 `1` 才在练习端启用三模型分歧预警 |
| `EXAM_LLM_GRADE` | 未设（关） | 正式考试 LLM 判分关闸，保持关闭 |
| `LTI_TOOL_BASE` | 自动由请求推断 | 反代后对外基地址 |

完整示例见 [.env.example](.env.example)。

## 目录结构

```
地球秘境/
├── server.js                # 服务端（零依赖单文件：路由 / 判分 / 报告 / 看板 / LTI 挂载）
├── store.js                 # 存储门面：SQLite ↔ 云数据库驱动选择 + 写穿缓存 + 自动降级
├── store_sqlite.js          # SQLite 存储层（kv 表 + 事务 + WAL + 备份/还原）
├── store_cloud.js           # 云存储 REST 传输层（GET/PUT /v1/stores/:name + /v1/health）
├── irt.js                   # IRT 2PL：itemParams / prob / info / estimateAbility / selectNext
├── evidence.js              # 实证指标：混淆矩阵 / CFR / 预警召回（<30 份只占位）
├── knowledge.js             # 知识点索引、掌握模型、间隔复习、能力画像、交错练习
├── lti.js                   # LTI 1.3（OIDC / JWKS / AGS / NRPS）
├── public/                  # 门户 / 学习中心 / 看板 / 家长端 / 作品集 / 自适应页 + 设计系统 CSS
├── lessons/                 # 21 个课时（五关页面 + 内容 JSON + 题目）
├── content/                 # 题库与素材：open_bank / practice_tasks / question_meta / figure_index / figure_guide（原理与重点）/ exam / assessments / survey / prompt_registry
├── templates/subject/       # 多学科模板
├── deploy/                  # systemd / 守护 / 健康检查 / 隧道模板
├── data/private/            # 名单与密钥（仅示例文件入库）
├── scripts/                 # 验收与运维脚本
├── docs/                    # 架构 / 部署 / 实证口径 / 云存储协议 / 隐私
└── .github/workflows/ci.yml # CI：语法检查 + 内容审计 + 全部验收测试
```

## 核心机制

- **五关闯关**：每课时 g1 检索 → g2 练习 → g3 创作 → g4 互评 → g5 终考；进度落 `progress` 表，跨设备通过令牌恢复。
- **知识点掌握**：`seen / right / reps` 三态（new / learning / mastered），「换条路」给同知识点替代题。
- **间隔复习**：`review` 表按 `学号|知识点` 存 `reps / interval / due`；答对走 1→3→7→14→30 天，答错归零。
- **开放题判分**：`scoreOpenAnswer` 三维（踩点 / 证据 / 结论）+ 套话降权 + 不计分边界草稿；`needReview` 交教师终审。
- **AI 导师护栏**：先问后答的四阶状态机；RAG 注入教材知识并附溯源；`guardSocraticOutput` 防泄题；速率限制。
- **LTI 1.3**：平台登记在 `data/private/lti.json`，`/lti/login` 发起，内置模拟平台可本地自测。

## 新增能力（2026-12 补完）

| 原缺口 | 现在的状态 |
|---|---|
| 难度自适应 / IRT 选题 | ✅ `irt.js` + `/api/adaptive`、`/api/adaptive/answer` + `/adaptive` 页 + 学习中心入口；24 项验收通过 |
| 实证指标只有占位 | ✅ `evidence.js`：≥30 份教师终审样本后真实计算混淆矩阵 / CFR / 预警召回（口径 v1）；`scripts/evidence_export.js` 导出脱敏 S01—S50；15 项验收通过。样本不足时仍如实占位 |
| 云数据库迁移 | ✅ `store.js` + `store_cloud.js`：`STORE_DRIVER=cloud` 一键切换，写穿缓存 + 重试 + JSON 快照备份；云端不可达自动降级 SQLite。22 项验收（含本地 mock 云服务端到端）通过。**平台托管云服务在构建时返回 `cloud_service_unavailable`，真实网关需自行指向（协议见 docs/CLOUD_STORE.md）** |
| 学考模块耦合在主项目 | ✅ 拆分为独立项目「地球秘境 · 学考中心」，主项目仅保留 `/go/xuekao` 外链 |
| 目录无版本管理、临时文件残留 | ✅ 三仓库分别 `git init`；临时文件与历史补丁脚本不入库 |

仍保留的边界（不假装完成）：

- **三模型分歧预警**默认关闭：需要真实多模型端点与 `DISAGREE_GUARD=1`，无密钥时如实标注 `enabled:false`。
- **真实效果证据**：代码已就绪，但 30—50 份真实终审样本需课堂采集（见 [docs/EVIDENCE.md](docs/EVIDENCE.md)）。
- 早期「u31 离线单文件版」已废弃，不再维护。

## 接口一览（节选）

| 方法 | 路径 | 说明 |
|---|---|---|
| POST | `/api/login` | 学号 + 姓名 → 令牌 |
| GET | `/api/health` | 健康检查（存储引擎、各表行数、备份数） |
| GET | `/api/lessons` | 课时清单 |
| GET | `/api/knowledge` `/api/review` `/api/daily` `/api/interleave` | 学习中心：知识地图 / 到期队列 / 每日一题 / 交错练习 |
| POST | `/api/kp/check` `/api/review/answer` `/api/streak/repair` | 换条路判分 / 复习作答 / 修复卡 |
| GET/POST | `/api/open` `/api/open/answer` `/api/open/review` | 开放题：取题 / 作答初判 / 教师终审 |
| GET | `/api/adaptive` | **IRT 选题**：返回 θ、能力标签与 1—10 道题（不含答案） |
| POST | `/api/adaptive/answer` | **IRT 判分**：返回对错、正确答案、θ 变化 |
| GET | `/api/evidence` | **实证指标**：样本 <30 占位；达标后真实计算 |
| GET/POST | `/api/figures` `/api/figure/guide`（兼容 `/api/figure/steps`）`POST /api/figure/check` | 图表专项（看原理·抓重点：原理与形成过程 + 地理重点 + 选做自测） |
| GET/POST | `/api/practice/tasks` `/api/practice/submit` | 地理实践力微任务（含 GIS 证据链） |
| GET | `/api/report/card` `/api/report/class` | 个人学情卡 / 班级诊断 |
| GET/POST | `/api/backup` `/api/backups` `/api/restore` `/api/export` | 备份 / 还原 / 导出（`?mask=1` 脱敏） |
| GET | `/api/metrics` `/api/logs` | 运行监控 |
| GET | `/go/xuekao` | 302 到 `XUEKAO_URL` |

其余接口见 `server.js` 内 `p === '/api/...'` 分支与 `public/` 页面调用。

## 测试

```bash
npm test          # 全部 10 个验收脚本
```

| 脚本 | 项数 | 覆盖 |
|---|---:|---|
| `verify_phase1.js` | 38 | 登录与令牌、单元测试不串号、重置不误删、AI 教练鉴权/限流/缓存、进度恢复 |
| `verify_phase2.js` | 40 | 学习中心接口、开放题判分、间隔复习、AI 导师护栏（Mock LLM） |
| `verify_phase3.js` | 45 | 内容审计、纠偏、报告、实践任务、家长端、备份还原 |
| `verify_progress_restore_20261218.js` | 14 | 课时页补丁、令牌绑定、跨设备进度恢复 |
| `verify_adaptive.js` | 24 | IRT 纯函数单测 + `/api/adaptive` 端到端 |
| `verify_evidence.js` | 15 | 实证口径：<30 占位、≥30 真实计算（可手算复核）、接口 |
| `verify_store_cloud.js` | 22 | 云存储协议、写穿缓存、备份还原、降级、服务端端到端 |
| `verify_theme_morandi.js` | 16 | 课时页莫兰迪主题注入与对比度 |
| `verify_exam_fill.js` | 12 | 7 卷填空式大题结构、逐空判分、答案保护、全对/全空 |
| `verify_figure_guide.js` | 14 | 39 个原理主题覆盖 95 图、无出处元信息、原理与重点下发、简写命中自测 |
| `verify_pro_mode.js` | 19 | 访客进度零落盘、重启清零、专业版进度持久保留与跨设备输码找回、前端身份切换 5 场景 |
| **合计** | **260** | 全部使用临时数据目录与临时名单，不触碰 `data/` |

> 合计 38+40+45+14+24+15+22+16+12+14+34 = 260 项；以 `npm test` 实际输出为准。

## 部署

- `deploy/` 提供 systemd 单元、守护脚本、健康检查、隧道模板；详见 [docs/DEPLOY.md](docs/DEPLOY.md)。
- 生产清单：修改 `SECRET`、`TEACHER_TOKEN`；准备真实名单；`data/` 放持久化卷；反代后设置 `LTI_TOOL_BASE` 与 `XUEKAO_URL`；对 `/admin`、`/api/export`、`/api/backup` 做来源限制。

## 数据与隐私

- 含真实姓名 / 学号的文件只在 `data/private/`；`.gitignore` 已排除真实名单、LLM 密钥、LTI 平台配置、教师口令、数据库与备份。
- 导出接口支持 `?mask=1` 脱敏（学号留首尾、姓名只留姓）。
- 仓库只带 `roster.example.json` 与 `llm.example.json`。
- 详见 [SECURITY.md](SECURITY.md) 与 [docs/PRIVACY.md](docs/PRIVACY.md)。

## 已知边界与未完成项

1. **实证样本需课堂采集**：`/api/evidence` 在 30 份教师终审样本前只显示占位（这是底线，不是缺陷）。采集流程见 [docs/EVIDENCE.md](docs/EVIDENCE.md)。
2. **云数据库**：适配层与降级逻辑已完成并用 mock 验证；平台托管云服务构建时不可用，接入真实网关只需配置环境变量。
3. **三模型分歧预警**：默认关闭，需要自行配置 LLM 密钥并设 `DISAGREE_GUARD=1`。
4. **名单制登录是课堂级轻量身份**，不是强身份认证；需要更强认证请接 LTI / 学校统一认证。
5. **离线单文件版**已废弃。

## 免费体验与专业版（在线演示 `DEMO_MODE=1`）

- **免费体验（功能全开、不保存进度）**：访客免登录进入后，服务端发放临时 `g_` 身份（`POST /api/auth/guest`），前端统一引导脚本 `public/auth_boot.js` 负责在门户、21 个课时页、学习中心、考试页之间传递当次身份：跨页跳转沿用同一临时身份，**手动刷新或关闭标签重开即申请全新身份，进度从 0 开始**。后端所有 `saveStore` / SQLite / JSON 落盘统一经过 `persistableView` 过滤 `g_` 记录，确保访客数据绝不写盘；`checkRoster` 在 DEMO 下对合法 `g_` 放行，因此 `/api/mine`、`/api/myprogress`、`/api/exam/*`、课时闯关上报等全部可用。
- **专业版（云端保存进度、跨设备找回）**：激活码格式 `MJ-XXXX-XXXX`，存放于独立的 `data/pro_store.json`（原子落盘）。`POST /api/pro/login` 输入激活码：
  - 首次输入：创建 `p_` 前缀专业档案，并把当前访客内存中的进度/成绩迁移到该档案名下触发正常落盘（写入 `geo.db`）；有效期按码的 `days` 起算。
  - 再次输入（任意设备）：直接返回同一 `p_` 档案身份与 token，恢复全部云端进度（激活码即登录钥匙）。
  - 专业版身份在前端 localStorage `ZZ_IDENTITY` 持久保存，刷新不清零。
- **收款与发码**：把微信收款码图片放到 `public/pay/pay_qr.png`；价格、微信号通过环境变量 `PRO_PRICE`（默认 `99 元 / 永久使用`）、`PRO_CONTACT` 设置。服务端配置 `ADMIN_KEY` 环境变量后，用通用脚本在线管理（无需重新部署）：
  ```bash
  export BASE_URL="https://你的链接/?sharecode=XXXX" ADMIN_KEY="管理密钥"
  node scripts/online_codes.js generate 0 10        # 天数填 0 = 永久
  node scripts/online_codes.js list
  node scripts/online_codes.js backup
  ```
  > 在线托管沙盒重建时本地落盘文件存在重置风险，请定期用 `backup` 把专业版激活与进度备份下载到电脑。
- **自部署课堂模式（默认，无 `DEMO_MODE`）**：保持原名单制登录与规则，不启用访客或自动横幅。

## 相关项目

| 项目 | 定位 |
|---|---|
| **地球秘境**（本仓库） | 必修一 21 课时五关闯关 · 学习中心 · 教师看板 · 家长端 · 作品集 · LTI 1.3 |
| **地球秘境 · 学考中心** | 学考 35 考点自主过关 · 图表专项「看原理 · 抓重点」（独立部署，`XUEKAO_URL` 对接） |
| **地球密码** | 高三地理一轮复习与考前特训（浙江选考真题 · 一轮学案 · 课时精学 · 自适应练习） |

## 许可

代码 [MIT](LICENSE)；`lessons/`、`content/` 与 `public/figs/` 中的题目、讲解与配图用于教学研究，版权归原权利人所有。
