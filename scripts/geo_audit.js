#!/usr/bin/env node
/**
 * geo_audit.js —— 全库地理科学性体检（Geo-Audit · 第三阶段）
 *
 * 用法： node scripts/geo_audit.js
 *
 * 扫描 lessons/*\/content/*.json 全部课时：
 *   ① 核心科学硬伤黑名单（只扫 kp[].d / cite / analysis 等权威讲解字段，避开 pit 反例与干扰项）
 *   ② 所有 /figs、/img 引用在 public/ 下真实存在
 *   ③ 同一题同时存在 material 与 mat 时，①—⑥ 编号含义一致
 * 有高危错误 → 非零退出码（1）。
 */
'use strict';

const fs = require('fs');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');
const LESSONS_DIR = path.join(ROOT, 'lessons');
const PUBLIC_DIR = path.join(ROOT, 'public');

/* ─────── ① 科学硬伤黑名单（每条：说明 + 命中函数） ─────── */
const HARD_RULES = [
  {
    id: 'weakening-direction',
    desc: '削弱作用方向写反（低纬到两极应为「增强」，到达地面太阳辐射「递减」）',
    re: /削弱作用从低纬到两极[^。；！？]{0,12}减弱|低纬到两极[^。；！？]{0,10}削弱[^。；！？]{0,6}减弱/,
  },
  {
    id: 'thin-air-shortcut',
    desc: '「太阳高度大 → 大气薄」的不严谨表述（应为「穿越大气层的路程越短」）',
    re: /太阳高度[^。；！？]{0,16}大气越薄/,
  },
  {
    id: 'solar-direct-heat-source',
    desc: '「太阳辐射是（近地面）大气的直接热源」——错，应为地面辐射',
    re: /太阳辐射是[^。；！？]{0,6}大气[的]?直接热源/,
  },
  {
    id: 'reflection-selective',
    desc: '「反射（作用）有选择性」——错，反射无选择性',
    re: /反射(作用)?[^。；！？，]{0,4}有选择性/,
    clean: (s) => String(s).replace(/反射(作用)?(没有|无)选择性/g, ''),
  },
  {
    id: 'high-low-typo',
    desc: '漏字病句「低高纬厚」（应为「低纬厚、高纬薄」）',
    re: /低高纬厚/,
  },
  {
    id: 'sw-absorption-target',
    desc: '削弱作用段把吸收对象写成「水汽和二氧化碳吸收地面长波辐射（红外线）」（应为太阳辐射中波长较长的红外线）',
    re: /水汽和二氧化碳吸收地面长波辐射（红外线）/,
  },
].map((r) => Object.assign(r, {
  hit: (s) => r.re.test(r.clean ? r.clean(s) : s),
  find: (s) => { const m = String(r.clean ? r.clean(s) : s).match(r.re); return m ? m[0] : ''; },
}));

/* ─────── ③ material / mat 编号一致性 ─────── */
function classifyNumbered(desc) {
  const d = String(desc || '');
  if (/逆辐射/.test(d)) return '大气逆辐射';
  if (/地面反射/.test(d) || (/反射/.test(d) && /地面/.test(d) && !/大气/.test(d))) return '地面反射';
  if (/云/.test(d) && /(反射|散射)/.test(d)) return '云层反射散射';
  if (/(大气上界|大气层|大气)/.test(d) && /(反射|散射)/.test(d)) return '大气反射散射';
  if (/地面辐射/.test(d)) return '地面辐射';
  if (/地面/.test(d) && /(吸收|反射)/.test(d) && !/辐射/.test(d)) return '地面相关';
  if (/到达地面/.test(d)) return '到达地面的太阳辐射';
  if (/吸收/.test(d) && /太阳/.test(d)) return '大气吸收太阳辐射';
  if (/太阳辐射/.test(d) || /太阳/.test(d)) return '太阳辐射';
  return '其他:' + d.slice(0, 8);
}
function parseNumbering(text) {
  const map = {};
  const s = String(text || '');
  for (const ch of ['①', '②', '③', '④', '⑤', '⑥']) {
    const i = s.indexOf(ch);
    if (i < 0) continue;
    const m = s.slice(i + 1).match(/^\s*(?:为|是)?\s*([^；;，,。\n「」]{1,26})/);
    if (m) map[ch] = classifyNumbered(m[1]);
  }
  return map;
}

/* ─────── 工具：深度遍历 ─────── */
function walk(obj, fn, pathStr) {
  const p = pathStr || '';
  if (Array.isArray(obj)) { obj.forEach((x, i) => walk(x, fn, p + '[' + i + ']')); return; }
  if (obj && typeof obj === 'object') {
    fn(obj, p);
    for (const k of Object.keys(obj)) walk(obj[k], fn, p ? p + '.' + k : k);
  }
}

function isAuthoritativeField(keyPath) {
  /* kp[].d / 任意 .cite / 任意 .analysis —— 只扫权威讲解字段，避开 pit / 干扰项 */
  return /(^|\.)kp\[\d+\]\.d$/.test(keyPath) || /(^|\.)cite$/.test(keyPath) || /(^|\.)analysis$/.test(keyPath);
}

function main() {
  const dirs = fs.readdirSync(LESSONS_DIR).filter((d) => fs.statSync(path.join(LESSONS_DIR, d)).isDirectory());
  const files = [];
  for (const d of dirs) {
    const cdir = path.join(LESSONS_DIR, d, 'content');
    if (!fs.existsSync(cdir)) continue;
    for (const f of fs.readdirSync(cdir)) {
      if (!f.endsWith('.json')) continue; /* .bak_xxx 不扫 */
      files.push(path.join(cdir, f));
    }
  }
  files.sort();
  /* 只体检课时主内容文件（含 kp 数组）；badges.json / g1_dialogue.json 等辅助文件不计入 */
  const lessonFiles = files.filter((f) => {
    try { const j = JSON.parse(fs.readFileSync(f, 'utf8')); return !!(j && Array.isArray(j.kp)); } catch (e) { return true; }
  });

  let errors = 0, warnings = 0;
  const total = { fields: 0, refs: 0, pairChecked: 0 };

  console.log('════════════════════════════════════════════════════════');
  console.log(' Geo-Audit 全库地理科学性体检（共 ' + lessonFiles.length + ' 个课时主内容 JSON）');
  console.log('════════════════════════════════════════════════════════');

  for (const file of lessonFiles) {
    let j;
    try { j = JSON.parse(fs.readFileSync(file, 'utf8')); }
    catch (e) { console.log('  ✗ [JSON 解析失败] ' + path.basename(file) + '：' + e.message); errors++; continue; }
    /* 只体检课时主内容文件（含 kp 数组）；badges.json / g1_dialogue.json 等辅助文件跳过 */
    if (!j || !Array.isArray(j.kp)) continue;
    const rel = path.relative(LESSONS_DIR, file).replace(/\\/g, '/');
    const lessonErrs = [];

    /* ① 硬伤黑名单：只查权威讲解字段（kp[].d / cite / analysis） */
    (function scanExplain(node, p) {
      if (Array.isArray(node)) { node.forEach((x, i) => scanExplain(x, p + '[' + i + ']')); return; }
      if (!node || typeof node !== 'object') return;
      for (const k of Object.keys(node)) {
        const v = node[k];
        const np = p ? p + '.' + k : k;
        if (typeof v === 'string' && isAuthoritativeField(np)) {
          total.fields++;
          for (const rule of HARD_RULES) {
            if (rule.hit(v)) {
              const mt = rule.find(v) || '';
              lessonErrs.push('  ✗ [硬伤:' + rule.id + '] ' + np + ' @ ' + rel + '\n      ' + rule.desc + '\n      命中：「' + mt.slice(0, 50) + '」');
            }
          }
        } else if (v && typeof v === 'object') scanExplain(v, np);
      }
    })(j, '');

    /* ② 图片引用存在性（所有字符串里出现的 /figs/… 或 /img/…） */
    const seenRefs = new Set();
    (function scanRefs(node) {
      if (typeof node === 'string') {
        const ms = node.match(/\/(?:figs|img)\/[A-Za-z0-9_\-.\/\u4e00-\u9fa5]+/g);
        if (ms) ms.forEach((m) => {
          const clean = m.split('?')[0];
          if (seenRefs.has(clean)) return;
          seenRefs.add(clean);
          total.refs++;
          const fp = path.join(PUBLIC_DIR, clean);
          if (!fs.existsSync(fp)) lessonErrs.push('  ✗ [缺图] ' + clean + '（' + rel + '）');
        });
      } else if (Array.isArray(node)) node.forEach(scanRefs);
      else if (node && typeof node === 'object') Object.keys(node).forEach((k) => scanRefs(node[k]));
    })(j);

    /* ③ material vs mat 编号一致性 */
    walk(j, (obj, p) => {
      if (obj && typeof obj.material === 'string' && typeof obj.mat === 'string') {
        total.pairChecked++;
        const a = parseNumbering(obj.material), b = parseNumbering(obj.mat);
        for (const ch of ['①', '②', '③', '④', '⑤', '⑥']) {
          if (a[ch] && b[ch] && a[ch] !== b[ch]) {
            lessonErrs.push('  ✗ [编号打架] ' + (p || rel) + ' 的 ' + ch + '：material=「' + a[ch] + '」 vs mat=「' + b[ch] + '」');
          }
        }
      }
    }, '');

    if (lessonErrs.length) {
      console.log('\n▶ ' + rel);
      lessonErrs.forEach((x) => console.log(x));
      errors += lessonErrs.length;
    }
  }

  console.log('\n────────────────────────────────────────────────────────');
  console.log('扫描：讲解字段 ' + total.fields + ' 处 · 图片引用 ' + total.refs + ' 处 · material/mat 对照 ' + total.pairChecked + ' 组');
  if (errors === 0) {
    console.log('结果：✅ 0 处高危科学硬伤 / 缺图 / 编号打架。Geo-Audit PASS');
    process.exit(0);
  } else {
    console.log('结果：❌ 发现 ' + errors + ' 处高危问题。Geo-Audit FAIL');
    process.exit(1);
  }
}

main();