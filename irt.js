'use strict';
/**
 * irt.js —— 简化 2PL IRT（项目反应理论）：能力估计 + 最大信息自适应选题
 *
 * 零依赖、纯函数，可单独做单元测试（scripts/verify_adaptive.js）。
 *
 * 模型：p(θ) = 1 / (1 + exp(-a(θ - b)))
 *   · b（难度）：由 content/question_meta.json 的 difficulty（2/3/4/5 档结构估计）映射
 *       b = (difficulty - 3) * 0.75   →  -0.75 / 0 / 0.75 / 1.5
 *   · a（区分度）：由 discrimination（0.42—0.70 结构估计）线性映射
 *       a = 0.5 + discrimination * 1.6 → 约 1.17—1.62
 *   说明：参数来自结构估计（层次/题型/题干长度/易错点），不是实测校准值；
 *   待真实作答样本积累后可用 scripts/calibrate_irt.js（预留）重标，接口不变。
 *
 * 能力估计：EAP（期望后验）——θ ∈ [-3, 3] 步长 0.1 网格，先验 N(0,1)，
 *   逐题连乘 p(θ)^u (1-p(θ))^(1-u) 得后验，取后验均值与方差（SE）。
 *
 * 选题：在候选题中按「最近发展区 + 信息量」联合打分
 *   score = I(θ) · exp( -(p(θ) - target)² / (2σ²) ),  target = 0.7, σ = 0.18
 *   即优先选「答对概率约 70% 且信息量最大」的题；排除最近刚做过的题。
 */
const THETA_MIN = -3;
const THETA_MAX = 3;
const THETA_STEP = 0.1;
const TARGET_P = 0.7;
const TARGET_SIGMA = 0.18;

function clamp(n, lo, hi) { return Math.max(lo, Math.min(hi, n)); }

/** question_meta 条目 → 2PL 参数 {a, b} */
function itemParams(meta) {
  const d = clamp(Number(meta && meta.difficulty) || 3, 1, 5);
  const disc = clamp(Number(meta && meta.discrimination) || 0.5, 0.2, 0.9);
  return {
    a: Math.round((0.5 + disc * 1.6) * 1000) / 1000,
    b: Math.round((d - 3) * 0.75 * 1000) / 1000,
  };
}

function prob(theta, item) {
  return 1 / (1 + Math.exp(-item.a * (theta - item.b)));
}

function info(theta, item) {
  const p = prob(theta, item);
  return item.a * item.a * p * (1 - p);
}

function prior(theta) {
  return Math.exp(-0.5 * theta * theta);
}

/**
 * EAP 能力估计
 * @param {Array<{a:number,b:number,correct:boolean}>} responses
 * @returns {{theta:number, se:number, n:number}}
 */
function estimateAbility(responses) {
  const list = Array.isArray(responses) ? responses.filter((r) => r && Number.isFinite(r.a) && Number.isFinite(r.b)) : [];
  if (!list.length) return { theta: 0, se: 1, n: 0 };
  const grid = [];
  const post = [];
  let sum = 0;
  for (let t = THETA_MIN; t <= THETA_MAX + 1e-9; t += THETA_STEP) {
    let w = prior(t);
    for (const r of list) {
      const p = prob(t, r);
      w *= r.correct ? p : (1 - p);
      if (w < 1e-300) { w = 0; break; }
    }
    grid.push(Math.round(t * 10) / 10);
    post.push(w);
    sum += w;
  }
  if (!(sum > 0)) return { theta: 0, se: 1, n: list.length };
  let mean = 0;
  for (let i = 0; i < grid.length; i++) mean += grid[i] * post[i] / sum;
  let varr = 0;
  for (let i = 0; i < grid.length; i++) varr += post[i] / sum * Math.pow(grid[i] - mean, 2);
  return {
    theta: Math.round(mean * 1000) / 1000,
    se: Math.round(Math.sqrt(Math.max(0.01, varr)) * 1000) / 1000,
    n: list.length,
  };
}

/**
 * 选下一题
 * @param {Array<{id:string,a:number,b:number}>} candidates
 * @param {number} theta
 * @param {{target?:number, sigma?:number, exclude?:Set<string>|string[]}} [opts]
 * @returns {{id:string,p:number,info:number,score:number}|null}
 */
function selectNext(candidates, theta, opts) {
  opts = opts || {};
  const target = Number.isFinite(opts.target) ? opts.target : TARGET_P;
  const sigma = Number.isFinite(opts.sigma) ? opts.sigma : TARGET_SIGMA;
  const exclude = opts.exclude instanceof Set ? opts.exclude : new Set(opts.exclude || []);
  let best = null;
  for (const c of candidates || []) {
    if (!c || exclude.has(c.id)) continue;
    const p = prob(theta, c);
    const inf = info(theta, c);
    const score = inf * Math.exp(-Math.pow(p - target, 2) / (2 * sigma * sigma));
    if (!best || score > best.score) {
      best = { id: c.id, p: Math.round(p * 1000) / 1000, info: Math.round(inf * 1000) / 1000, score: Math.round(score * 10000) / 10000 };
    }
  }
  return best;
}

/** 选一组题（不重复），供「一次发 N 题」的练习会话使用 */
function selectSet(candidates, theta, n, opts) {
  const exclude = new Set((opts && opts.exclude) || []);
  const out = [];
  const pool = candidates || [];
  for (let i = 0; i < (n || 1); i++) {
    const pick = selectNext(pool, theta, Object.assign({}, opts, { exclude }));
    if (!pick) break;
    out.push(pick);
    exclude.add(pick.id);
  }
  return out;
}

/** 能力标签（只用于给学生看的学习定位，不做任何学情定性） */
function abilityLabel(theta) {
  const t = Number(theta) || 0;
  if (t < -1) return { code: 'L1', label: '基础巩固', tip: '先把必考核心题稳住，答对率比难度更重要。' };
  if (t < 0) return { code: 'L2', label: '稳步提升', tip: '基础题已能拿下，接下来多练中等难度题。' };
  if (t < 1) return { code: 'L3', label: '进阶挑战', tip: '中等题较稳，可以尝试更高难度与易错点。' };
  return { code: 'L4', label: '高阶冲刺', tip: '高难度题命中率不错，注意细节与审题。' };
}

module.exports = { THETA_MIN, THETA_MAX, TARGET_P, itemParams, prob, info, estimateAbility, selectNext, selectSet, abilityLabel };
