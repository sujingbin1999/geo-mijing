'use strict';
/**
 * knowledge.js · P1-1 / P1-2 知识点级掌握引擎（零依赖）
 *
 * 做什么：
 *   1. 扫描 lessons 目录下每个课时的 content JSON，建立「课时 → 知识点 → 题目」索引
 *      （题目自带 kp 字段，所以不需要改 170 个知识点 JSON —— diag 由题目反推绑定）
 *   2. 从 progress.state 里的逐题作答记录，按知识点聚合出掌握状态：
 *      new（未作答）/ learning（做过但有错或样本不足）/ mastered（稳定做对）
 *   3. 给「未掌握」的知识点挑一道「换条路」的题（同 kp 下学生没做过的题）
 *   4. 生成间隔复习队列（D+1/3/7/14/30），驱动错题本与每日一题
 */
const fs = require('node:fs');
const path = require('node:path');

let LESSONS_DIR = '';
let INDEX = null; /* { byNo: Map, list: [] } */

function norm(s) { return String(s == null ? '' : s).replace(/[\s　]+/g, '').trim(); }

function buildIndex(lessonsDir) {
  LESSONS_DIR = lessonsDir;
  const byNo = new Map();
  const list = [];
  let dirs = [];
  try { dirs = fs.readdirSync(lessonsDir); } catch (e) { return { byNo, list }; }
  for (const dir of dirs) {
    const cdir = path.join(lessonsDir, dir, 'content');
    if (!fs.existsSync(cdir)) continue;
    let main = null;
    for (const f of fs.readdirSync(cdir)) {
      if (!/\.json$/i.test(f) || /\.bak/i.test(f)) continue;
      if (f === 'badges.json' || f === 'g1_dialogue.json') continue;
      try {
        const j = JSON.parse(fs.readFileSync(path.join(cdir, f), 'utf8'));
        if (j && Array.isArray(j.kp) && j.kp.length) { main = j; break; }
      } catch (e) { /* skip */ }
    }
    if (!main) continue;
    const meta = main.meta || {};
    const no = String(meta.no != null && meta.no !== '' ? meta.no : ((dir.match(/^(\d+\.\d+|R\d+)/) || [])[1] || dir)).trim();
    const kps = main.kp.map((x) => ({
      k: String(x.k || ''), t: String(x.t || ''), book: String(x.book || ''),
      d: String(x.d || ''), pit: String(x.pit || ''),
    }));
    const qs = [];
    const pushQ = (arr, stage) => {
      if (!Array.isArray(arr)) return;
      arr.forEach((q, i) => {
        if (!q || typeof q !== 'object') return;
        const id = String(q.id || (stage + '_' + i));
        const isComp = (q.kind === 'comp') || !Array.isArray(q.ans);
        const blanks = isComp ? [].concat.apply([], (q.steps || []).map((st) => (st.blanks || []).map((b) => ({ step: st.n, label: st.label, prompt: st.prompt, opts: b.opts || [], ans: b.ans })))) : null;
        qs.push({
          id, kp: String(q.kp || ''), stage,
          kind: isComp ? 'comp' : (q.kind || (Array.isArray(q.ans) && q.ans.length > 1 ? 'multi' : 'single')),
          ans: Array.isArray(q.ans) ? q.ans.slice() : [],
          stem: String(q.stem || ''), opts: Array.isArray(q.opts) ? q.opts.slice() : [],
          idx: i, blanks,
        });
      });
    };
    pushQ(main.l1, 'l1');
    pushQ(main.l2, 'l2');
    pushQ(main.l5, 'l5');
    const item = {
      no, title: String(meta.title || dir), dir,
      kps, qs,
      comp: (main.exam && main.exam.comp) || '',
      causeRules: Array.isArray(main.causeRules) ? main.causeRules : [],
      causeFallback: main.causeFallback || null,
      full: null,
    };
    byNo.set(no, item);
    list.push(item);
  }
  INDEX = { byNo, list };
  return INDEX;
}

function ensureIndex() {
  if (!INDEX) buildIndex(LESSONS_DIR || path.join(__dirname, 'lessons'));
  return INDEX;
}

function getLesson(no) { return ensureIndex().byNo.get(String(no || '').trim()) || null; }
function listLessons() { return ensureIndex().list; }

/* ── 逐题作答还原 ────────────────────────────────────────────
   state 结构（来自课时站）：
     g2.ans = { "q_0": 1 }                      第二关单选（索引）
     g5.ans = { "q_3": [0,2], "e_l5_comp": ... } 第五关多选/综合（数组）
   兼容：键可能是题目 id，也可能是 q_<i> / 纯数字索引。 */
function answersOf(state, lesson) {
  const out = {}; /* qid -> { ok, stage } */
  if (!state || typeof state !== 'object') return out;
  const g2 = (state.g2 && state.g2.ans) || {};
  Object.keys(g2).forEach((key) => {
    let q = null;
    if (/^q_\d+$/.test(key)) q = lesson.qs.find((x) => x.stage === 'l2' && x.idx === Number(key.slice(2)));
    else if (/^\d+$/.test(key)) q = lesson.qs.find((x) => x.stage === 'l2' && x.idx === Number(key));
    else q = lesson.qs.find((x) => x.id === key);
    if (!q) return;
    const v = g2[key];
    const picked = Array.isArray(v) ? v : [v];
    const ok = picked.length === q.ans.length && picked.every((x) => q.ans.indexOf(Number(x)) >= 0);
    const ts = Number((state.g2.ts || {})[key]) || 0;
    out[q.id] = { ok, stage: 'l2', ts };
  });
  const g5 = (state.g5 && state.g5.ans) || {};
  Object.keys(g5).forEach((key) => {
    if (/^e_/.test(key)) return; /* 综合题按空记录，暂不参与知识点判定 */
    let q = null;
    if (/^q_\d+$/.test(key)) q = lesson.qs.find((x) => x.stage === 'l5' && x.idx === Number(key.slice(2)));
    else if (/^\d+$/.test(key)) q = lesson.qs.find((x) => x.stage === 'l5' && x.idx === Number(key));
    else q = lesson.qs.find((x) => x.id === key);
    if (!q) return;
    const v = g5[key];
    const picked = Array.isArray(v) ? v : [v];
    const ok = picked.length === q.ans.length && picked.every((x) => q.ans.indexOf(Number(x)) >= 0);
    const ts = Number((state.g5.ts || {})[key]) || 0;
    out[q.id] = { ok, stage: 'l5', ts };
  });
  return out;
}

const MASTER_THRESHOLD = 0.8;
const MIN_SAMPLES = 2;

/** 掌握判定升级：见过 ≥3 次 且 跨 ≥2 天 且 最近 2 次正确率 ≥80%
    旧数据没有时间戳时保留旧规则，避免升级后把历史掌握度全部清空。 */
function masteryStatus(history) {
  const timed = history.filter((h) => h && h.ts).sort((a, b) => a.ts - b.ts);
  if (!timed.length) {
    /* 兼容历史记录：无时间戳时沿用 seen>=2 且正确率>=0.8 */
    return (history.length >= MIN_SAMPLES && history.filter((h) => h.ok).length / history.length >= MASTER_THRESHOLD) ? 'mastered' : 'learning';
  }
  if (timed.length < 3) return 'learning';
  const days = new Set(timed.map((h) => dayKey(h.ts))).size;
  if (days < 2) return 'learning';
  const last2 = timed.slice(-2);
  const rate = last2.filter((h) => h.ok).length / 2;
  return rate >= MASTER_THRESHOLD ? 'mastered' : 'learning';
}

/** 单课时知识点掌握 */
function kpStateOf(lesson, progressRow) {
  const state = progressRow && progressRow.state ? progressRow.state : null;
  const ans = answersOf(state, lesson);
  const kps = lesson.kps.map((kp) => {
    const qs = lesson.qs.filter((q) => q.kp === kp.k && q.kind !== 'comp');
    let seen = 0, right = 0;
    const seenQ = [];
    const history = [];
    qs.forEach((q) => {
      const a = ans[q.id];
      if (!a) return;
      seen++; if (a.ok) right++;
      seenQ.push(q.id);
      history.push({ ok: a.ok, ts: a.ts || 0 });
    });
    let mastery = 0;
    if (seen > 0) mastery = Math.round((right / seen) * 100);
    let status = 'new';
    if (seen > 0) status = masteryStatus(history);
    return {
      k: kp.k, t: kp.t, book: kp.book, pit: kp.pit,
      status, mastery, seen, right, total: qs.length,
      qs: qs.map((q) => ({ id: q.id, stage: q.stage, kind: q.kind, done: !!ans[q.id], ok: ans[q.id] ? ans[q.id].ok : null })),
      alt: altQuestion(lesson, kp, ans, ''), /* 「换条路」：同知识点下学生没做过的一道题 */
    };
  });
  return { kps, ans, hasState: !!state };
}

/** 未掌握知识点 → 推荐「换条路」的一道题（优先没做过、且不是刚做错的那道） */
function altQuestion(lesson, kp, ans, excludeId) {
  const qs = lesson.qs.filter((q) => q.kp === kp.k);
  const fresh = qs.filter((q) => !ans[q.id] && q.id !== excludeId);
  const pool = fresh.length ? fresh : qs.filter((q) => q.id !== excludeId);
  if (!pool.length) return null;
  /* 优先基础题（l1 → l2 → l5），保证「换条路」更容易走通 */
  const order = { l1: 0, l2: 1, l5: 2 };
  pool.sort((a, b) => (order[a.stage] - order[b.stage]) || (a.idx - b.idx));
  const q = pool[0];
  return { id: q.id, stage: q.stage, kind: q.kind, stem: q.stem, opts: q.opts };
}

/** 某学生的知识地图（全部课时） */
function mapOf(sid, progressMap) {
  const pm = progressMap || {};
  const out = [];
  listLessons().forEach((lesson) => {
    const row = pm[sid + '|' + lesson.no] || null;
    const { kps, ans, hasState } = kpStateOf(lesson, row);
    const mastered = kps.filter((k) => k.status === 'mastered').length;
    const learning = kps.filter((k) => k.status === 'learning').length;
    const nextKp = kps.find((k) => k.status !== 'mastered') || null;
    out.push({
      no: lesson.no, title: lesson.title,
      done: !!(row && row.done), score: row ? row.score : null,
      gates: (row && row.gates) || {},
      hasState,
      kps,
      summary: { total: kps.length, mastered, learning, fresh: kps.length - mastered - learning },
      next: nextKp ? { k: nextKp.k, t: nextKp.t, alt: altQuestion(lesson, nextKp, ans, '') } : null,
    });
  });
  return out;
}

/* ── MATHia 式步骤级诊断：综合题逐空判对错 + 错因归因 ─────────── */
const OPPOSITE_PAIRS = [
  ['升高', '降低'], ['增大', '减小'], ['增强', '减弱'], ['上升', '下沉'], ['上升', '下降'],
  ['顺时针', '逆时针'], ['自西向东', '自东向西'], ['正相关', '负相关'], ['阳', '阴'], ['昼', '夜'],
  ['暖', '冷'], ['干', '湿'], ['多', '少'], ['快', '慢'], ['高', '低'], ['强', '弱'],
];

/** 给一个错空归因：优先用课时自带的 causeRules，其次方向/数值/兜底 */
function attributeBlank(lesson, kp, pickedText, correctText, answered) {
  if (!answered) {
    return { tag: '未作答', tip: '这道空还没选。先回到材料里圈出关键词，再用「明显不合逻辑」排除两三个选项。' };
  }
  const pt = String(pickedText || ''), ct = String(correctText || '');
  const rules = (lesson && lesson.causeRules) || [];
  for (const r of rules) {
    if (!r || !r.re) continue;
    try { if (new RegExp(r.re).test(pt)) return { tag: r.tag || '表述问题', tip: r.tip || '' }; } catch (e) { /* ignore */ }
  }
  for (const [a, b] of OPPOSITE_PAIRS) {
    if ((pt.indexOf(a) >= 0 && ct.indexOf(b) >= 0) || (pt.indexOf(b) >= 0 && ct.indexOf(a) >= 0)) {
      return { tag: '方向/趋势判反', tip: '先定方向再选词：把「A 变 → B 变」画成箭头，逐条验证是增还是减、是升还是降。' };
    }
  }
  const numA = pt.match(/\d+(\.\d+)?%?/g), numB = ct.match(/\d+(\.\d+)?%?/g);
  if (numA && numB && numA.join(',') !== numB.join(',')) {
    return { tag: '数值/量级混淆', tip: '数值题要抓「数量级」：先把选项里的数字按大小排序，再判断材料说的是哪一档。' };
  }
  const fb = lesson && lesson.causeFallback && lesson.causeFallback[kp];
  if (fb && fb.tag) return { tag: fb.tag, tip: fb.tip || '' };
  return { tag: '概念辨析不清', tip: '回到该知识点的教材原文，对比正确选项与所选选项的差别。' };
}

function compDiagnosis(lesson, progressRow) {
  const state = progressRow && progressRow.state ? progressRow.state : null;
  if (!state) return null;
  const comp = lesson.qs.find((q) => q.kind === 'comp');
  if (!comp || !comp.blanks || !comp.blanks.length) return null;
  const g5 = (state.g5 && state.g5.ans) || {};
  const prefix = 'e_' + comp.id + '_b';
  const out = comp.blanks.map((b, i) => {
    const raw = g5[prefix + i];
    const has = raw !== undefined && raw !== null && raw !== '';
    const picked = has ? Number(raw) : null;
    const ok = has && picked === Number(b.ans);
    const pickedText = has ? (b.opts[picked] || '') : '';
    const correctText = b.opts[Number(b.ans)] || '';
    const cause = ok ? null : attributeBlank(lesson, comp.kp, pickedText, correctText, has);
    return {
      i, step: b.step, stepLabel: b.label, blank: i + 1,
      picked, pickedText, correct: b.ans, correctText,
      ok, answered: has, opts: b.opts, prompt: b.prompt, cause,
    };
  });
  const answered = out.filter((x) => x.answered).length;
  const right = out.filter((x) => x.ok).length;
  /* 错因汇总：按 tag 计数，给报告和班级弱项用 */
  const causeTally = {};
  out.forEach((x) => { if (x.cause) causeTally[x.cause.tag] = (causeTally[x.cause.tag] || 0) + 1; });
  return { compId: comp.id, kp: comp.kp, total: out.length, answered, right, blanks: out, causeTally };
}

/* ── 间隔复习（SM-2 简化版） ─────────────────────────────── */
const LADDER = [1, 3, 7, 14, 30]; /* 天 */

function nextInterval(reps, ok) {
  if (!ok) return { reps: 0, interval: 1 };
  const r = Math.max(0, Math.min(LADDER.length - 1, reps));
  return { reps: r + 1, interval: LADDER[r] };
}

function dayKey(ts) {
  const d = new Date(ts || Date.now());
  return d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0') + '-' + String(d.getDate()).padStart(2, '0');
}

/** 生成今日复习队列：到期知识点 + 每个点一道诊断题（未做过优先） */
function dueQueue(sid, progressMap, reviewMap, limit) {
  const now = Date.now();
  const items = [];
  listLessons().forEach((lesson) => {
    const row = (progressMap || {})[sid + '|' + lesson.no];
    if (!row) return;
    const { kps, ans } = kpStateOf(lesson, row);
    kps.forEach((kp) => {
      if (kp.status === 'new') return;
      const rec = (reviewMap || {})[sid + '|' + kp.k] || null;
      const due = rec && rec.due ? rec.due : (kp.status === 'learning' ? now - 1 : now + 86400000 * 3);
      if (due <= now) {
        const q = altQuestion(lesson, kp, ans, '');
        if (!q) return;
        items.push({
          lesson: lesson.no, lessonTitle: lesson.title, k: kp.k, t: kp.t,
          status: kp.status, mastery: kp.mastery, due,
          q: { id: q.id, stage: q.stage, kind: q.kind, stem: q.stem, opts: q.opts },
          overdue: rec ? Math.max(0, Math.round((now - due) / 86400000)) : 0,
        });
      }
    });
  });
  items.sort((a, b) => (a.due - b.due));
  return items.slice(0, limit || 12);
}

/** 每日一题：按日期 + 学号稳定选一道（优先到期/学习中，其次未掌握，最后任意） */
function dailyQuestion(sid, progressMap, reviewMap, dayStr) {
  const pool = [];
  listLessons().forEach((lesson) => {
    const row = (progressMap || {})[sid + '|' + lesson.no];
    const { kps, ans } = kpStateOf(lesson, row);
    kps.forEach((kp) => {
      const q = altQuestion(lesson, kp, ans, '');
      if (!q) return;
      const rec = (reviewMap || {})[sid + '|' + kp.k] || null;
      let w = 0;
      if (rec && rec.due && rec.due <= Date.now()) w = 3;
      else if (kp.status === 'learning') w = 2;
      else if (kp.status === 'new') w = 1;
      pool.push({ lesson, kp, q, w });
    });
  });
  if (!pool.length) return null;
  const seed = hashStr(String(sid) + '|' + (dayStr || dayKey()));
  const weighted = [];
  pool.forEach((p) => { for (let i = 0; i < (p.w || 1); i++) weighted.push(p); });
  const pick = weighted[seed % weighted.length];
  return {
    lesson: pick.lesson.no, lessonTitle: pick.lesson.title,
    k: pick.kp.k, t: pick.kp.t, status: pick.kp.status,
    q: { id: pick.q.id, stage: pick.q.stage, kind: pick.q.kind, stem: pick.q.stem, opts: pick.q.opts },
  };
}

function hashStr(s) {
  let h = 2166136261;
  for (let i = 0; i < s.length; i++) { h ^= s.charCodeAt(i); h = Math.imul(h, 16777619); }
  return Math.abs(h);
}

/* ═══════════════ 课标映射 · 四大核心素养 × 学业质量水平 1—4 ═══════════════
   依据《普通高中地理课程标准（2017 年版 2020 修订）》的四个核心素养：
   区域认知 / 综合思维 / 地理实践力 / 人地协调观。
   映射是「规则 + 证据」式的：对知识点名称、说明、易错点与课时标题做加权关键词匹配，
   全零时用知识点编号的稳定哈希兜底，保证 170 个点每个都有唯一主轴且结果可复现。
   注意：这是教学辅助推断，不是官方课标编码，报告里会标注「推断映射」。 */
const COMPETENCIES = [
  { key: 'region',   name: '区域认知',   color: '#0274AD', desc: '从区域视角认识地理事物，把握位置、分布与区域差异' },
  { key: 'thinking', name: '综合思维',   color: '#1363EC', desc: '综合分析各要素相互作用，理解地理过程与成因' },
  { key: 'practice', name: '地理实践力', color: '#0A8BC2', desc: '借助地图、图表、观测与调查解决真实地理问题' },
  { key: 'human',    name: '人地协调观', color: '#12805C', desc: '理解人地关系，形成可持续发展与责任意识' },
];
const COMP_RULES = [
  ['region', 3, /区域|地域|地区|区位|分布|格局|位置|界线|流域|城市|乡村|聚落|国家|大洲|大洋|地形区|气候区|自然带|空间|方位|地带/],
  ['thinking', 3, /成因|原因|机制|过程|变化|演化|相互|联系|影响|作用|关系|循环|运动|规律|条件|因素|综合|分析|差异|对比|推理/],
  ['practice', 3, /地图|图表|等值线|判读|读取|绘制|观测|观察|调查|实验|实践|野外|数据|统计|遥感|影像|采样|测量|工具/],
  ['human', 3, /人类|人地|环境|生态|资源|可持续|协调|发展|保护|治理|灾害|风险|适应|利用|开发|问题|对策|影响|责任|人口|农业|工业|交通/],
  ['region', 1, /河流|山地|高原|平原|盆地|海洋|大气|土壤|植被|天气|气候|水循环/],
  ['thinking', 1, /温度|盐度|密度|速度|强度|方向|数量|等级|类型|特征|性质/],
  ['practice', 1, /示意|材料|案例|情景|情境|图像|景观/],
  ['practice', 2, /识别|判断|区分|比较|判读|读图|看图|图示|景观图|示意图|等值线|数据|统计|数值|公式|计算|测量|分层|分组|分类/],
  ['human', 1, /人类活动|生产|生活|社会|经济|文化|建设/],
];
const QUALITY_BASE = { '1': 1, '2': 2, '3': 2, '4': 3, '5': 2, '6': 3, 'R': 3 };

function qualityLevelOf(kp, lesson) {
  const m = String(lesson.no || '').match(/^(\d+|R)/);
  let lv = QUALITY_BASE[m ? m[1] : '1'] || 2;
  if (/机制|影响|关系|变化|评价|分析|综合|可持续|对策|差异|过程/.test([kp.t, kp.d, kp.pit].join(' '))) lv += 1;
  return Math.max(1, Math.min(4, lv));
}

function competencyOf(kp, lesson) {
  const text = [kp.t, kp.d, kp.pit, lesson.title].filter(Boolean).join(' ');
  const w = { region: 0, thinking: 0, practice: 0, human: 0 };
  COMP_RULES.forEach((r) => { if (r[2].test(text)) w[r[0]] += r[1]; });
  if (!w.region && !w.thinking && !w.practice && !w.human) {
    w[['region', 'thinking', 'practice', 'human'][hashStr(String(kp.k || kp.t)) % 4]] = 1;
  }
  const primary = COMPETENCIES.slice().sort((a, b) => w[b.key] - w[a.key])[0].key;
  const total = COMPETENCIES.reduce((s, c) => s + w[c.key], 0) || 1;
  const weights = {};
  COMPETENCIES.forEach((c) => { weights[c.key] = Math.round(w[c.key] / total * 100) / 100; });
  return { primary, weights, quality: qualityLevelOf(kp, lesson) };
}

/** 全部知识点的课标映射表（缓存） */
let COMP_INDEX = null;
function competencyIndex() {
  if (COMP_INDEX) return COMP_INDEX;
  COMP_INDEX = {};
  listLessons().forEach((lesson) => {
    lesson.kps.forEach((kp) => { COMP_INDEX[String(kp.k)] = competencyOf(kp, lesson); });
  });
  return COMP_INDEX;
}

/** 个人素养雷达：四科核心素养得分、达成水平、证据数与目标水平差距 */
function competencyProfile(map) {
  const idx = competencyIndex();
  const acc = {};
  COMPETENCIES.forEach((c) => { acc[c.key] = { key: c.key, name: c.name, color: c.color, desc: c.desc, total: 0, seen: 0, mastered: 0, sum: 0, qualitySum: 0, weak: [] }; });
  (map || []).forEach((L) => {
    L.kps.forEach((k) => {
      if (k.status === 'new') return;
      const m = idx[String(k.k)] || competencyOf({ k: k.k, t: k.t }, { no: L.no, title: L.title, qs: [] });
      const a = acc[m.primary];
      a.total++; a.seen++; a.sum += k.mastery || 0; a.qualitySum += m.quality || 2;
      if (k.status === 'mastered') a.mastered++;
      if (k.mastery < 60) a.weak.push({ lesson: L.no, k: k.k, t: k.t, mastery: k.mastery });
    });
  });
  const out = COMPETENCIES.map((c) => {
    const a = acc[c.key];
    /* 覆盖度参与打分：只做一题全对，不等于素养已经形成 */
    const coverage = a.total ? a.seen / a.total : 0;
    const avg = a.seen ? a.sum / a.seen : 0;
    const score = Math.round(avg * (0.6 + 0.4 * coverage));
    const level = score >= 85 ? 4 : score >= 65 ? 3 : score >= 40 ? 2 : 1;
    const target = a.seen ? Math.round(a.qualitySum / a.seen) : 2;
    a.weak.sort((x, y) => x.mastery - y.mastery);
    return {
      key: c.key, name: c.name, color: c.color, desc: c.desc,
      score, level, target, gap: target - level,
      evidence: a.seen, mastered: a.mastered,
      coverage: Math.round(coverage * 100),
      weak: a.weak.slice(0, 3),
    };
  });
  const overall = Math.round(out.reduce((s, x) => s + x.score, 0) / out.length);
  const level = overall >= 85 ? 4 : overall >= 65 ? 3 : overall >= 40 ? 2 : 1;
  return { overall, level, dimensions: out, mapping: '规则推断映射（依据课标四素养）' };
}

/** 班级素养分布（教师端） */
function classCompetency(profiles) {
  const out = COMPETENCIES.map((c) => ({ key: c.key, name: c.name, color: c.color, sum: 0, n: 0, levels: [0, 0, 0, 0] }));
  let overallSum = 0;
  (profiles || []).forEach((p) => {
    if (!p) return;
    overallSum += p.overall || 0;
    (p.dimensions || []).forEach((d, i) => {
      const a = out[i] || out.find((x) => x.key === d.key);
      if (!a) return;
      a.sum += d.score || 0; a.n++;
      if (d.level >= 1 && d.level <= 4) a.levels[d.level - 1]++;
    });
  });
  const n = (profiles || []).length || 1;
  return {
    students: (profiles || []).length,
    overall: Math.round(overallSum / n),
    dimensions: out.map((a) => ({
      key: a.key, name: a.name, color: a.color,
      avg: a.n ? Math.round(a.sum / a.n) : 0,
      levels: a.levels,
    })),
  };
}

/* ── 跨课时交错练习（R1—R5 复习课 / 每日一题） ───────────────
   交错优于集中：同一知识点隔一段时间、换个情境再做，比连做三道同点题更有效。
   R1—R5 分别从对应章节抽取「学习中 / 掌握度低」的知识点，且尽量来自不同课时。 */
const REVIEW_CHAPTER = { R1: '1.', R2: '2.', R3: '3.', R4: '4.', R5: '5.' };

function interleavedSet(sid, progressMap, reviewMap, lessonNo, limit) {
  const prefix = REVIEW_CHAPTER[String(lessonNo || '').trim()];
  const lessons = listLessons().filter((L) => (prefix ? L.no.indexOf(prefix) === 0 : L.no !== lessonNo));
  const pool = [];
  lessons.forEach((L) => {
    const row = (progressMap || {})[sid + '|' + L.no];
    if (!row) return;
    const { kps, ans } = kpStateOf(L, row);
    kps.forEach((kp) => {
      if (kp.status === 'new') return;
      const rec = (reviewMap || {})[sid + '|' + kp.k] || null;
      const overdue = rec && rec.due && rec.due <= Date.now() ? 1 : 0;
      const q = altQuestion(L, kp, ans, '');
      if (!q) return;
      pool.push({
        lesson: L.no, lessonTitle: L.title, k: kp.k, t: kp.t,
        status: kp.status, mastery: kp.mastery, overdue,
        priority: overdue * 4 + (kp.status === 'learning' ? 2 : 0) + (100 - kp.mastery) / 50,
        q: { id: q.id, stage: q.stage, kind: q.kind, stem: q.stem, opts: q.opts },
      });
    });
  });
  pool.sort((a, b) => b.priority - a.priority);
  /* 先按课时去重，保证「交错」；不足再回头补同课时其他点 */
  const seenLesson = new Set();
  const out = [];
  pool.forEach((x) => { if (out.length < (limit || 6) && !seenLesson.has(x.lesson)) { seenLesson.add(x.lesson); out.push(x); } });
  pool.forEach((x) => { if (out.length < (limit || 6) && out.indexOf(x) < 0) out.push(x); });
  return out;
}

module.exports = {
  buildIndex, ensureIndex, getLesson, listLessons,
  answersOf, kpStateOf, altQuestion, mapOf,
  nextInterval, dueQueue, dailyQuestion, dayKey, hashStr, compDiagnosis,
  COMPETENCIES, competencyOf, competencyIndex, competencyProfile, classCompetency,
  masteryStatus, interleavedSet, REVIEW_CHAPTER,
};
