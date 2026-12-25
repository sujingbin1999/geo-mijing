# 数据与隐私

## 数据分类

| 类别 | 位置 | 是否入库 | 说明 |
|---|---|---|---|
| 学生真实名单（学号+姓名+班级） | `data/private/roster.json`（或 `GEO_ROSTER`） | ❌ | 只给 `roster.example.json` 示例 |
| 名单外学生（教师添加） | `data/private/roster_extra.json` | ❌ | |
| 入班申请队列 | `data/private/applies.json` | ❌ | |
| 大模型密钥 | `data/private/llm.json` 或环境变量 | ❌ | 只给 `llm.example.json` 示例 |
| LTI 平台登记与模拟平台私钥 | `data/private/lti.json`、`lti_mock_key.pem` | ❌ | 自动生成 |
| 教师口令 | `teacher_token.txt` 或 `TEACHER_TOKEN` | ❌ | 自动生成 |
| 学习数据（进度、通关、互评、开放题、实践、问卷、复习、自适应、xAPI…） | `data/geo.db`（或云存储） | ❌ | 含学号，不含姓名 |
| 备份 | `data/backups/` | ❌ | 保留 30 份，含学习数据 |
| 课时内容、题库、配图 | `lessons/`、`content/`、`public/figs/` | ✅ | 教学资源 |

`.gitignore` 已覆盖以上所有「不入库」项；`data/private/` 只保留两个 `*.example.json`。

## 最小化与脱敏

- 学习数据表只存 `学号`（及通关记录里的姓名，用于看板展示），不存身份证号、手机号、住址等。
- 导出接口 `/api/export`、`/api/export_board`、`/api/export_exam` 支持 `?mask=1`：学号保留首尾、姓名只留姓。
- 实证样本外发前由 `scripts/evidence_export.js` 剥离学号/姓名/班级并编码为 `S01—S50`；导出文件写到 `tmp/`（不入库）。
- 日志 `data/error.log` 只记录错误堆栈与请求路径，不记录令牌、口令、学生作答全文。

## AI 使用边界

- 大模型密钥只在服务端；前端不接触。
- 正式考试判分默认关闭 LLM（`EXAM_LLM_GRADE` 未设），考试答案只在服务端比对。
- AI 导师提示词禁止直接给答案；RAG 只注入教材知识点；输出经 `guardSocraticOutput` 检查。
- 三模型分歧预警默认关闭；开启后也只输出分歧度并标黄推教师，**不改写学生成绩**，最终分以教师终审为准。
- 未配置 LLM 时所有 AI 能力优雅降级并如实标注 `enabled:false`，不伪造数据。

## 使用方责任

- 按学校与当地规定告知学生 / 家长数据用途；不把真实名单、数据库、备份提交到公开仓库或外发。
- 公开演示 / 截图前使用示例名单或脱敏数据。
- 定期检查 `data/backups/` 与 `/api/backups`，必要时导出离线留存。

## 事件响应

若发现名单、数据库或密钥泄露：立即更换 `SECRET` 与 `TEACHER_TOKEN`（旧令牌全部失效）、轮换 LLM 密钥、从备份恢复或重置数据，并通知相关方。
