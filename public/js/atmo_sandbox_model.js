/* ═══════════════════════════════════════════════════════════════════════
 * atmo_sandbox_model.js —— 《3.2 大气受热过程》辐射收支动态沙盘 · 纯函数物理模型
 * 零外部依赖：浏览器（window.AtmoSandboxModel）与 Node（module.exports）通用。
 *
 * 相对单位约定：
 *   正午大气上界入射太阳辐射基准 = 100（随时刻按日照函数变化，夜间 0）。
 *   所有通量均为「相对单位」；能量账本封闭：
 *     入射短波 = 大气反射散射 + 大气吸收短波 + 地面反射 + 地面吸收
 *     地面辐射 = 大气吸收地面长波 + 透过大气窗口逸散宇宙
 * ═══════════════════════════════════════════════════════════════════════ */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.AtmoSandboxModel = factory();
})(typeof self !== 'undefined' ? self : this, function () {
  'use strict';

  var DEG = Math.PI / 180;

  /* 下垫面：真实物理反照率 Albedo + 相对热容量（海洋最大，沙地最小） */
  var SURFACES = [
    { id: 'ocean', name: '海洋', albedo: 0.08, heatCap: 0.90, color: '#2b6cb0' },   /* 相对热容量：海洋最大 */
    { id: 'forest', name: '森林草地', albedo: 0.18, heatCap: 0.81, color: '#3f8f4f' },
    { id: 'sand', name: '裸土沙地', albedo: 0.32, heatCap: 0.42, color: '#c9a45c' },   /* 热容量最小 */
    { id: 'ice', name: '冰雪', albedo: 0.80, heatCap: 0.58, color: '#dbe8f5' }
  ];
  function surfaceOf(id) {
    for (var i = 0; i < SURFACES.length; i++) if (SURFACES[i].id === id) return SURFACES[i];
    return SURFACES[1];
  }

  var DEFAULTS = { hour: 14, maxAlt: 55, cloud: 15, co2: 1.0, surface: 'forest', air: 1.0 };

  /* 5 个一键情境预设（air 为可选「大气稠密度」：青藏高原稀薄大气 = 0.62，其余 = 1） */
  var PRESETS = [
    { id: 'baseline', name: '中纬晴天（基线）', hour: 14, maxAlt: 55, cloud: 10, co2: 1.0, surface: 'forest', air: 1.0 },
    { id: 'cloudy', name: '阴雨多云天', hour: 14, maxAlt: 55, cloud: 85, co2: 1.0, surface: 'forest', air: 1.0 },
    { id: 'tibet', name: '青藏高原（稀薄大气）', hour: 14, maxAlt: 68, cloud: 12, co2: 1.0, surface: 'forest', air: 0.55 },
    { id: 'frost', name: '深秋晴夜（霜冻预警）', hour: 5, maxAlt: 20, cloud: 0, co2: 0.5, surface: 'sand', air: 1.0 },
    { id: 'co2high', name: '高 CO₂ 温室情景', hour: 14, maxAlt: 55, cloud: 15, co2: 2.4, surface: 'forest', air: 1.0 }
  ];

  /* ── 物理常数（相对单位；已用数值实验标定，使基线 日较差 ≈ 11 ℃） ── */
  var K_SW_ABS0 = 0.15, K_SW_ABS_PATH = 0.05;   /* 大气对太阳短波吸收率 15%—20%（准透明；不随 CO₂ 变） */
  var K_BACK0 = 0.06, K_BACK_PATH = 0.18;        /* 晴空空气分子散射回宇宙的份额（随路径变长而增） */
  var K_CLOUD_REFL = 0.85;                        /* 云层反射能力（无选择性） */
  var K_EMIT0 = 36.0;                             /* 地表 15℃ 时的长波发射（相对单位） */
  var K_BACK_SHARE = 0.74;                        /* 大气吸收地面长波后返还地面的比例（大气逆辐射） */
  var K_EPS0 = 0.60, K_EPS_CO2 = 0.10;            /* 晴空长波吸收率（CO₂=1×）与 CO₂ 每翻倍的增量 */
  var K_EPS_CLOUD = 0.45;                         /* 云对长波吸收的额外贡献 */
  var K_HEAT = 24.8;                              /* 热容量标定（小时 × 单位通量 / K） */
  var K_TURB = 7.0;                               /* 感热/潜热湍流交换系数（地表向大气的非辐射散热，用于温度积分，不进辐射账本） */
  var K_TURB_NIGHT = 0.10;                         /* 夜间边界层稳定，湍流交换仅为白天的 10% */
  var K_TREF = 288.15;                             /* 湍流交换的参考气温（K）：基线情景年均/日平均气温锚点 */
  var DT = 0.25;                                  /* 积分步长（小时） */
  var SPIN_DAYS = 8;                              /* 预热天数，保证 24h 周期稳态 */

  function clamp(x, a, b) { return x < a ? a : (x > b ? b : x); }
  function num(x, d) { var v = Number(x); return isFinite(v) ? v : d; }

  function normalize(p) {
    var o = p || {};
    var s = surfaceOf(o.surface);
    return {
      hour: ((Math.round(num(o.hour, DEFAULTS.hour)) % 24) + 24) % 24,
      maxAlt: clamp(num(o.maxAlt, DEFAULTS.maxAlt), 20, 90),
      cloud: clamp(num(o.cloud, DEFAULTS.cloud), 0, 100) / 100,   /* 输入 0—100%，内部 0—1 */
      co2: clamp(num(o.co2, DEFAULTS.co2), 0.5, 2.5),
      surface: s.id,
      air: clamp(num(o.air, 1.0), 0.3, 1.5)
    };
  }

  /* 日照函数：06 时日出（0）→ 12 时最大（1）→ 18 时日落（0），夜间 0 */
  function solarShape(hour) {
    var h = ((Number(hour) % 24) + 24) % 24;
    var c = Math.cos((h - 12) * Math.PI / 12);
    return c > 0 ? c : 0;
  }

  /* 太阳位置：s = 日照函数；sinAlt = sin(正午太阳高度角) × s；L = 穿过大气层的相对路程（天顶=1） */
  function solarAt(hour, maxAlt) {
    var s = solarShape(hour);
    var sinAlt = Math.sin(clamp(num(maxAlt, 55), 5, 90) * DEG) * s;
    if (sinAlt <= 0.001) return { s: 0, sinAlt: 0, altDeg: 0, L: 0, toa: 0, night: true };
    return {
      s: s, sinAlt: sinAlt, altDeg: Math.asin(sinAlt) / DEG,
      L: 1 / sinAlt, toa: 100 * s, night: false
    };
  }

  /* 太阳短波收支（相对单位）。削弱率 = 大气吸收 + 大气反射散射 / 入射 */
  function shortwave(p, hour) {
    var q = p && p._norm ? p : normalize(p);
    var sol = solarAt(hour == null ? q.hour : hour, q.maxAlt);
    var out = {
      hour: hour == null ? q.hour : hour, toa: sol.toa, L: sol.L, altDeg: sol.altDeg, night: sol.night,
      atmAbsorb: 0, atmReflect: 0, surfaceIncoming: 0, surfaceReflect: 0, surfaceAbsorb: 0, attenRate: 0
    };
    if (sol.toa <= 0) return out;
    var eff = clamp((sol.L - 1) / 1.5, 0, 1);       /* 路径越长 → eff 越大 */
    var air = q.air;
    var aFrac = clamp((K_SW_ABS0 + K_SW_ABS_PATH * eff) * air, 0, 0.35);   /* 只依赖路径与大气厚薄，绝不随 CO₂ 变 */
    var backClear = (K_BACK0 + K_BACK_PATH * eff) * air;
    var cloudRefl = K_CLOUD_REFL * Math.pow(q.cloud, 1.1);
    var backFrac = Math.min(0.78, backClear + cloudRefl);
    if (aFrac + backFrac > 0.97) backFrac = Math.max(0, 0.97 - aFrac);
    var I = sol.toa;
    var surf = surfaceOf(q.surface);
    out.atmAbsorb = I * aFrac;
    out.atmReflect = I * backFrac;
    out.surfaceIncoming = I - out.atmAbsorb - out.atmReflect;
    out.surfaceReflect = out.surfaceIncoming * surf.albedo;
    out.surfaceAbsorb = out.surfaceIncoming - out.surfaceReflect;
    out.attenRate = (I - out.surfaceIncoming) / I;
    return out;
  }

  /* 大气对地面长波辐射的吸收率（CO₂/水汽、云量、大气厚薄） */
  function epsLongwave(q) {
    var air = q.air;
    var e = (K_EPS0 + K_EPS_CO2 * Math.log(Math.max(0.5, q.co2)) / Math.LN2) * (0.45 + 0.55 * air)
      + K_EPS_CLOUD * q.cloud * (0.5 + 0.5 * air);
    return clamp(e, 0.05, 0.95);
  }

  /* 地面长波收支（给定地表温度 ℃） */
  function longwave(p, TsC) {
    var q = p && p._norm ? p : normalize(p);
    var Tk = num(TsC, 15) + 273.15;
    var emit = K_EMIT0 * Math.pow(Tk / 288.15, 4);
    var eps = epsLongwave(q);
    var atmAbsorbLW = emit * eps;
    var windowEscape = emit - atmAbsorbLW;
    var backRadiation = atmAbsorbLW * K_BACK_SHARE;
    return {
      surfaceEmit: emit, eps: eps, atmAbsorbLW: atmAbsorbLW, windowEscape: windowEscape,
      backRadiation: backRadiation, atmEmitSpace: atmAbsorbLW - backRadiation, TsC: num(TsC, 15)
    };
  }

  /* 地表净通量：吸收短波 + 大气逆辐射 − 地面长波发射 */
  function netFlux(q, TsC, hour) {
    var sw = shortwave(q, hour);
    var lw = longwave(q, TsC);
    var turb = K_TURB * (K_TURB_NIGHT + (1 - K_TURB_NIGHT) * solarShape(hour));
    return sw.surfaceAbsorb + lw.backRadiation - lw.surfaceEmit - turb * (TsC + 273.15 - K_TREF);
  }

  /* 24 小时热惯性积分：C dT/dt = 吸收短波 + 大气逆辐射 − 地面长波发射
     → 最高温 13—15 时、最低温日出前后（04—07 时）；云量/CO₂/下垫面共同决定日较差。 */
  function simulateDay(p) {
    var q = (p && p._norm) ? p : normalize(p); q._norm = true;
    var surf = surfaceOf(q.surface);
    var C = K_HEAT * surf.heatCap;
    var N = Math.round(24 / DT);
    var T = 288.15;                     /* K */
    var hist = new Array(N);
    var days;
    for (days = 0; days < SPIN_DAYS; days++) {
      for (var i = 0; i < N; i++) {
        var h = i * DT;
        var F = netFlux(q, T - 273.15, h);
        T += F * DT / C;
        if (T < 180) T = 180; else if (T > 360) T = 360;
        hist[i] = T;
      }
    }
    var temps = hist.map(function (x) { return x - 273.15; });
    var iMax = 0, iMin = 0, sum = 0;
    for (var k = 0; k < N; k++) {
      if (temps[k] > temps[iMax]) iMax = k;
      if (temps[k] < temps[iMin]) iMin = k;
      sum += temps[k];
    }
    var tMax = temps[iMax], tMin = temps[iMin];
    var hMax = iMax * DT, hMin = iMin * DT;
    return {
      params: q, temps: temps, dtHours: DT, N: N, hours: temps.map(function (_, i) { return i * DT; }),
      tMax: tMax, tMin: tMin, tMaxHour: hMax, tMinHour: hMin,
      range: tMax - tMin, mean: sum / N,
      frostRisk: tMin < 0, frostHours: temps.filter(function (x) { return x < 0; }).length * DT
    };
  }

  /* 某时刻的完整能量账本（默认用当天该时刻的模拟温度） */
  function instant(p, hour) {
    var q = p && p._norm ? p : normalize(p); q._norm = true;
    var h = hour == null ? q.hour : ((Math.round(num(hour, 0)) % 24) + 24) % 24;
    var day = simulateDay(q);
    var idx = clamp(Math.round(h / day.dtHours), 0, day.N - 1);
    var TsC = day.temps[idx];
    var sw = shortwave(q, h);
    var lw = longwave(q, TsC);
    var swSum = sw.atmReflect + sw.atmAbsorb + sw.surfaceReflect + sw.surfaceAbsorb;
    var lwSum = lw.atmAbsorbLW + lw.windowEscape;
    return {
      hour: h, params: q, TsC: TsC,
      sw: sw, lw: lw,
      surfaceNet: sw.surfaceAbsorb + lw.backRadiation - lw.surfaceEmit,
      toaOutgoingLW: lw.windowEscape + lw.atmEmitSpace,
      balance: {
        swIn: sw.toa, swSum: swSum, swError: Math.abs(sw.toa - swSum),
        lwEmit: lw.surfaceEmit, lwSum: lwSum, lwError: Math.abs(lw.surfaceEmit - lwSum),
        maxError: Math.max(Math.abs(sw.toa - swSum), Math.abs(lw.surfaceEmit - lwSum))
      },
      day: { tMax: day.tMax, tMin: day.tMin, tMaxHour: day.tMaxHour, tMinHour: day.tMinHour, range: day.range, mean: day.mean, frostRisk: day.frostRisk }
    };
  }

  /* 给 AI 导师看的沙盘参数快照（中文，一行） */
  function snapshotText(p) {
    var q = normalize(p); q._norm = true;
    var day = simulateDay(q);
    var inst = instant(q, q.hour);
    var surf = surfaceOf(q.surface);
    var fmt = function (x) { return (Math.round(x * 10) / 10).toFixed(1); };
    return '云量=' + Math.round(q.cloud * 100) + '%，CO₂=' + q.co2.toFixed(1) + '×，下垫面=' + surf.name
      + '，正午太阳高度=' + Math.round(q.maxAlt) + '°，时刻=' + q.hour + '时，'
      + '当前气温=' + fmt(inst.TsC) + '℃，最高温=' + fmt(day.tMax) + '℃（' + fmt(day.tMaxHour) + '时），'
      + '最低温=' + fmt(day.tMin) + '℃（' + fmt(day.tMinHour) + '时），昼夜温差 ΔT=' + fmt(day.range) + '℃'
      + (day.frostRisk ? '（❄️ 夜间霜冻预警）' : '');
  }

  return {
    VERSION: '3.0.0',
    SURFACES: SURFACES, PRESETS: PRESETS, DEFAULTS: DEFAULTS,
    surfaceOf: surfaceOf, normalize: normalize, solarShape: solarShape, solarAt: solarAt,
    shortwave: shortwave, epsLongwave: epsLongwave, longwave: longwave, netFlux: netFlux,
    simulateDay: simulateDay, instant: instant, snapshotText: snapshotText,
    CONST: { K_SW_ABS0: K_SW_ABS0, K_SW_ABS_PATH: K_SW_ABS_PATH, K_BACK0: K_BACK0, K_BACK_PATH: K_BACK_PATH,
      K_CLOUD_REFL: K_CLOUD_REFL, K_EMIT0: K_EMIT0, K_BACK_SHARE: K_BACK_SHARE, K_EPS0: K_EPS0,
      K_EPS_CO2: K_EPS_CO2, K_EPS_CLOUD: K_EPS_CLOUD, K_HEAT: K_HEAT, K_TURB: K_TURB, K_TURB_NIGHT: K_TURB_NIGHT, DT: DT, SPIN_DAYS: SPIN_DAYS }
  };
});