# 学习效果实证指标：口径与采集流程

> 对应代码：`evidence.js`、`/api/evidence`、`scripts/evidence_export.js`、`scripts/verify_evidence.js`
> 对应看板：教师端 `/admin` →「🔬 试卷实证」面板

## 三条底线（代码里写死，不可绕过）

1. **不编造**：教师终审样本 < 30 份时，三项指标一律只返回占位符文本，不给任何数字结论；绝不拿英文基准替代浙江选考结果。
2. **教师终审**：只有 `teacherFinal === true` 且带 `adjusted` 分数的记录才计入样本。
3. **脱敏**：对外导出由 `scripts/evidence_export.js` 剥离学号 / 姓名 / 班级并编码为 `S01—S50`；导出文件默认写到 `tmp/`，不入库。

## 指标口径 v1

设样本为教师终审过的开放题作答记录 `r`：机器初判 `r.score`，教师终审 `r.adjusted`，正类 = **合格（≥60 分）**。

### ① 初判 × 终审 合格性混淆矩阵

|  | 终审合格 | 终审不合格 |
|---|---|---|
| 初判合格 | TP | FP |
| 初判不合格 | FN | TN |

同时输出：一致率 `(TP+TN)/N`、改判份数（`adjusted ≠ score`）、合格性翻转份数、平均改幅。

### ② 要点翻转率 CFR（套话翻转）

- 套话样本：`isFiller === true`（套话命中 ≥2 且要点覆盖 <40% 且证据覆盖 <35%，由 `scoreOpenAnswer` 判定）
- 套话翻转率 = 套话样本中「初判不合格但终审合格」的比例
- 对照 = 非套话样本的同类比例；差值 = 套话翻转率 − 对照

含义：套话作答被机器压分后又被教师放行的比例，衡量「套话骗分」风险与机器抗漂移（RITE CFR）效果。

### ③ 三模型预警召回

- 应改判样本：`|adjusted − score| ≥ 10` 或 合格性发生翻转
- 机器标出：`needReview === true` 或 `guard.divergent === true`（三模型分歧预警，需 `DISAGREE_GUARD=1`）
- 召回 = 被标出 / 应改判；并如实报告带三模型分歧数据的样本数（未开启时注明「召回仅由规则初判贡献」）

## 采集 30—50 份真实样本的流程

1. 课堂/作业中让学生在 `/hub` →「开放题」作答（或图表专项填空），系统自动初判并写 `open` 表。
2. 教师在 `/admin` →「开放题复核」逐份终审：给终审分（`adjusted`）、可勾选采纳机器边界；每次复核写 `teacherFinal / reviewedAt / adoptedBoundaries`。
3. 样本满 30 份后，`/api/evidence` 自动从占位切换为真实计算，教师端看板显示「已达标，可生成实证」。
4. 需要外发分析时：

```bash
node scripts/evidence_export.js --out tmp/evidence_export.json
```

输出包含 `samples[]`（脱敏 `S01…`、题干作答原文、初判/终审分、维度、边界、分歧数据）与 `metrics`（与接口同口径）。
**注意**：作答原文仍属敏感数据，外发前请人工复核并遵守学校数据管理规定。

## 为什么样本不足时坚持占位

- 30 份是计划中「可做描述性统计的最低样本量」；少于 30 份的任何比例都会被单份样本大幅拉动，不具备解释力。
- 研究依据（写在 `/api/evidence` 的 `sources` 里）：Tian et al. (LAK 2027) 边界分歧、Kwako et al. 双智能体细则迭代、RITE / EduR²Bench 干扰词诱发 CFR、NTU 分维控制、Jauhiainen 语言敏感性。

## 验收

`node scripts/verify_evidence.js`：15 项，含
- 0 / 29 份 → 占位；未终审记录不计入；
- 30 份合成样本 → 混淆矩阵 `TP=10 FP=0 FN=8 TN=12`、一致率 73%、CFR 60% vs 对照 10%、召回 100%（可手算复核）；
- 边界情况（无应改判样本、无套话样本）不出现除零；
- `/api/evidence` 接口结构兼容教师端面板。
