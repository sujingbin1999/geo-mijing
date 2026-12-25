# 安全策略

## 支持的版本

| 版本 | 是否接收安全修复 |
|---|---|
| 1.x（当前） | ✅ |

## 报告漏洞

请**不要**通过公开 Issue 提交安全问题。
请把复现步骤、影响范围、建议修复方式发送给维护者（仓库 Issue 页可找到联系方式），我们会在 72 小时内回复。

## 安全设计说明

| 面 | 措施 |
|---|---|
| 身份 | 学号 + 姓名双因子匹配名单；家长码限流 + 常量时间比较；教师口令走环境变量（未设置时首次启动生成 `teacher_token.txt`，已列入 `.gitignore`） |
| 令牌 | 名单派生的 HMAC-SHA256 截 24 位，`timingSafeEqual` 比较；不在日志与数据库中保存明文令牌；修改名单或更换 `SECRET` 后旧令牌全部失效 |
| 越权防护 | 学生接口一律校验 `sid + tk` 且只读写本人记录；教师接口校验 `X-Teacher-Token`（或 `?token=`）；单元测试成绩按学号精确匹配 |
| 答案保护 | 试卷答案只在服务端比对；开放题参考答案不下发；`/api/adaptive`、练习接口只返回题干与选项 |
| AI 安全 | 大模型密钥只在服务端（`data/private/llm.json` 或环境变量）；提示词含防泄题护栏；AI 调用有速率限制；正式考试 LLM 判分默认关闸（`EXAM_LLM_GRADE=0`）；三模型分歧预警默认关闭且不改成绩 |
| 实证与隐私 | 实证指标只统计教师终审后的数据；导出脚本 `scripts/evidence_export.js` 默认脱敏为 `S01…`；`docs/PRIVACY.md` 说明数据留存边界 |
| 静态文件 | 规范化路径后校验前缀，拒绝目录穿越；响应带 `X-Content-Type-Options: nosniff` |
| 存储与备份 | 默认 SQLite（WAL + 事务），不可用时降级 JSON；整表备份保留最近 30 份；还原前自动留档并校验备份名 |
| 密钥管理 | `SECRET` / `TEACHER_TOKEN` / `AI_KEY` 走环境变量；`data/private/*`、`data/*.db*`、`data/backups/`、`teacher_token.txt` 全部列入 `.gitignore` |

## 部署方责任

- 生产环境必须把 `SECRET` 与 `TEACHER_TOKEN` 改成随机长串
- 不要把 `data/private/roster.json`、`data/private/llm.json`、`data/*.db`、`data/backups/`、`teacher_token.txt` 提交到任何公开仓库
- 教师端 `/admin`、`/content` 与导出/备份/还原/名单接口建议在反向代理层限制来源 IP
- 建议通过 HTTPS 提供服务，避免令牌与口令在明文链路传输
- 启用自建云存储网关（`STORE_DRIVER=cloud`）时，请自行保证网关鉴权、HTTPS、限流与数据备份

## 已知边界

- 名单制登录是课堂场景的轻量身份，不是强身份认证；学生之间共享学号姓名即可互相登录。如需更强身份请接入学校统一认证或 LTI 1.3。
- 平台托管云服务在构建时不可用；`store_cloud.js` 提供的是协议适配层，已用本地 mock 网关验证，接入真实网关需按 `docs/CLOUD_STORE.md` 自行配置与联调。
- 实证指标（一致率、改判率、召回等）在样本不足 30 份时显示占位说明，不输出任何估算值；样本需由真实课堂按 `docs/EVIDENCE.md` 的口径采集。
- 三模型分歧预警默认关闭，需配置 LLM 并设置 `DISAGREE_GUARD=1` 才启用。
