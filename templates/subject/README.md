# 多学科模板 · 把「地球秘境」搬到任何学科

> 平台本身与学科无关：只要按下面三份 JSON 提供内容，就能生成一个独立的五关课时站。

## 一、一个课时需要的三份文件

放到 `lessons/<课时名>/content/` 下：

| 文件 | 作用 | 必填 |
|---|---|---|
| `<uid>.json` | 知识点、三关题库、终考配置、错因规则、创作提示 | ✅ |
| `g1_dialogue.json` | 第一关「新手村」的学伴对话脚本 | ✅ |
| `badges.json` | 本课时徽章（图标、颜色、格言） | 可选（缺省用通用徽章） |

## 二、`<uid>.json` 最小结构

```json
{
  "meta": {
    "no": "9.1", "title": "示例课时", "book": "某版本 · 某册",
    "crumb": "学科 · 册 · 章 · 节", "subtitle": "一句话导语",
    "pills": ["知识点数", "题量", "建议用时"]
  },
  "kp": [
    { "k": "x1k1", "t": "知识点标题", "book": "P10—P12", "d": "知识点正文（供 AI 导师 RAG 引用）", "pit": "高频迷思" }
  ],
  "l1": [ { "id": "l1_1", "kp": "x1k1", "stem": "题干", "opts": ["A", "B", "C", "D"], "ans": [1] } ],
  "l2": [ { "id": "l2_1", "kp": "x1k1", "stem": "题干", "opts": ["A", "B", "C", "D"], "ans": [1] } ],
  "l5": [ { "id": "l5_1", "kp": "x1k1", "kind": "single", "score": 2, "stem": "题干", "opts": ["A", "B", "C", "D"], "ans": [1], "cite": "解析" } ],
  "exam": { "single": ["l5_1"], "multi": [], "comp": "l5_comp", "extra": [] },
  "causeRules": [ { "re": "关键词", "k": "x1k1", "cause": "因果倒置", "why": "说明" } ],
  "causeFallback": { "x1k1": { "cause": "概念混淆", "why": "说明" } },
  "g3prompt": "请用 HTML 做一件作品，必须包含：{{ELEMENTS}}",
  "sampleWorks": []
}
```

**关键约定**

- 每道题必须带 `kp`（知识点编号），知识地图、错题本、间隔复习、学情报告全部靠它把题挂到知识点上。
- `ans` 是选项下标数组：单选 `[1]`，多选 `[0,2]`。
- `l1` = 基础层、`l2` = 提升层、`l5` = 拓展层（终考）。知识地图的「换条路」会优先给基础层。
- `kp[].d` 会被拼进 AI 导师的提示词（RAG），写清教材页码与结论，但别写「答案就是 X」这类泄题句。

## 三、`g1_dialogue.json` 最小结构

```json
{
  "buddy": { "name": "学伴名", "avatar": "🧭", "title": "学伴身份", "intro": "开场白", "principle": "引导原则" },
  "unit": "9.1", "title": "示例课时", "gateHint": "本关提示",
  "nodes": [
    { "id": "n1", "kind": "choice", "tag": "热身", "scene": "情境", "ask": "问题",
      "input": { "type": "choice", "options": [ { "label": "选项", "flag": "错因", "reply": "回应", "follow": "追问" } ] },
      "hint": "线索卡", "reveal": "揭晓" }
  ],
  "ending": { "title": "结尾标题", "summary": "小结", "badges": [], "next": "下一步" }
}
```

`input.type` 支持 `choice`（选择）、`match`（配对）、`steps`（因果链）、`text`（一句话）。

## 四、上手步骤

1. 复制本目录的 `content.example.json` 为 `lessons/新课时/content/<uid>.json`，按上表填内容。
2. 复制一份现有课时的 `g1_dialogue.json` 改脚本（结构完全一致）。
3. 运行 `node scripts/ladder_report.js` 看分层覆盖，补齐缺口。
4. 打开 `/hub` 看知识地图是否出现新课时，跑一遍 `/api/knowledge` 确认知识点被识别。

## 五、非地理学科要改的地方

平台里只有少量文案与地理绑定：

- 首页标题、徽章图标（`public/index.html`、`content/badges.json`）
- 题库里的地理图（`public/figs/`）换成学科素材即可
- 其余（五关、AI 导师、掌握模型、间隔复习、报告、家长端）全部与学科无关
