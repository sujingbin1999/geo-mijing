# 更新日志

本项目遵循 [语义化版本](https://semver.org/lang/zh-CN/)；日期格式 `YYYY-MM-DD`。

## [2.0.0] - 2026-12-25

### 新增（能力补完）

- **IRT 2PL 难度自适应**（`irt.js`、`/api/adaptive`、`/adaptive.html`）：`b = (难度 − 3) × 0.75`、`a = 0.5 + 区分度 × 1.6`；θ ∈ [−3, 3] 步长 0.1，N(0,1) 先验 EAP 估计 θ 与 SE；按「答对概率 ≈ 70% 且信息量最大」选题，排除最近 5 题；页面展示每题预估答对概率、能力条与 θ 变化。
- **开放题实证指标**（`evidence.js`、`scripts/evidence_export.js`、`docs/EVIDENCE.md`）：仅统计教师终审记录（`teacherFinal === true` 且 `adjusted` 为数值）；样本 ≥ 30 份时计算混淆矩阵（正类 = 合格 ≥ 60）、一致率、改判/翻转、平均改幅、套话样本改判率（CFR）与对照差、应改判召回率；样本不足时只显示占位说明，不输出估算值。导出脚本默认脱敏为 `S01…`。
- **云数据库适配层**（`store_cloud.js`、`store.js`、`docs/CLOUD_STORE.md`）：`STORE_DRIVER=cloud` + `CLOUD_STORE_URL/KEY` 时启用写穿缓存 + 防抖推送 + 3 次退避重试；云端不可达自动降级本地 SQLite；云模式备份为 JSON 快照并支持还原；已用本地 mock 网关完成端到端验证（22 项）。
- **学考模块拆分为独立仓库**：主项目移除学考页面与接口，学习中心入口 `/go/xuekao` 通过 `XUEKAO_URL` 302 跳转到独立部署的「地球秘境 · 学考中心」。
- **教师口令**：支持 `TEACHER_TOKEN` 环境变量，未设置时首次启动生成 `teacher_token.txt`（已忽略）。
- **示例数据**：新增 `data/private/roster.example.json`（8 个虚拟学生）与 `data/private/llm.example.json`；找不到真实名单时回退示例名单并警告。
- **发布工程文件**：`README.md`、`LICENSE`（MIT + 内容版权说明）、`.gitignore`、`.env.example`、`CONTRIBUTING.md`、`SECURITY.md`、`CHANGELOG.md`、`docs/ARCHITECTURE.md`、`docs/CLOUD_STORE.md`、`docs/DEPLOY.md`、`docs/EVIDENCE.md`、`docs/PRIVACY.md`、GitHub Actions CI（Node 22，含内容审计与 214 项验收）。

### 测试

- `npm test` 聚合 8 个验收脚本，合计 **214 项**全部 PASS：阶段一 38、阶段二 40、阶段三 45、进度备份还原 14、IRT 自适应 24、实证指标 15、云存储适配层 22、莫兰迪主题 16。
- `scripts/geo_audit.js` 内容审计：0 高危项。

### 变更

- 课时内容的历史备份文件（`*.bak_*`，51 个）不再纳入仓库，并加入 `.gitignore`。
- 题库补全：108 处缺失解析、232 道综合题小问思路、选项配图（`optionFigure`）。
- 移除测试残留的 `teacher_token.txt`。

### 已知边界

- 平台托管云服务在构建时不可用，云存储以协议适配层 + 本地 mock 验证交付，真实网关需按文档自配。
- 实证指标需真实课堂采集 30—50 份样本后才会由占位切换为真实数值。
- 三模型分歧预警默认关闭，需配置 LLM 并设置 `DISAGREE_GUARD=1`。
- 主项目与学考中心各自维护名单与令牌；共用同一份名单文件时，两站登录互不影响。

## [1.x] - 2026-12 之前

- 湘教版必修一 21 课时五关闯关、学习中心、教师实时看板、家长端、作品集、单元测试、LTI 1.3、SQLite 存储与整表备份还原等基础功能（历史版本未单独打标签）。
