/* 棋间 · Rapfi 引擎档位配置
 * 配置口径按实测校准：Rapfi v22 / WASM SIMD128 / 12 核
 *   单线程 ≈ 118K nps，12 线程 ≈ 1.15M nps（总节点 2.25M / 2s）
 * 可复现档只使用 nodes 截止（不下发 TIMEOUT_TURN / TIME_LEFT）；
 * 其余档位按 nodes / movetime / 二者先到为准，并在 JS 侧加看门狗 STOP。
 * review.movetimeMs=5000 只是页面默认值；用户在洞察页设置「每手思考」后，
 * app.js 会用自定义秒数覆盖它，并改成纯时间截止（nodes=0，不提前截断）。
 */
(function (root) {
  'use strict';

  // 每档的 expectMs 用来推算看门狗时限（3 倍）。低配自适应会放大预期时间。
  var BASE = {
    quick: {
      key: 'quick', label: '快速预览', threads: 2, hashMb: 128,
      cutoff: 'nodes', nodes: 80000, movetimeMs: 0,
      ttClear: 'game', expectMs: 1500, targetDepth: 14, deterministic: false
    },
    review: {
      key: 'review', label: '复盘·最强', threads: 12, hashMb: 1024,
      cutoff: 'hybrid', nodes: 2000000, movetimeMs: 5000,
      ttClear: 'game', expectMs: 5000, targetDepth: 20, deterministic: false
    },
    rating: {
      key: 'rating', label: '评级·可复现', threads: 1, hashMb: 256,
      cutoff: 'nodes', nodes: 300000, movetimeMs: 0,
      ttClear: 'move', expectMs: 5500, targetDepth: 17, deterministic: true
    },
    ai2000: {
      // 2000 档：改用 Rapfi 原生 INFO STRENGTH 65 降档——搜索深度上限约 12 层，根候选随机扰动较大；
      // 不叠加 JS slip，避免双重降档变成乱下。开局前 7 手仍走满血定式，之后按约 12 层水平发挥。
      key: 'ai2000', label: '人机 2000', threads: 1, hashMb: 128,
      cutoff: 'nodes', nodes: 40000, movetimeMs: 0,
      ttClear: 'game', expectMs: 700, targetDepth: 12, deterministic: false,
      strength: 65, slipRate: 0, slipLoss: 0, budgetScale: 0.4
    },
    ai2300: {
      // 2300 档：INFO STRENGTH 78——深度上限约 14 层，Weakness≈0.28；比 2500 的满强度+有限损失更松，
      // 但深度远高于旧版 strength 40（约 9 层，基础防守都会错）的弱智档。
      key: 'ai2300', label: '人机 2300', threads: 2, hashMb: 128,
      cutoff: 'nodes', nodes: 80000, movetimeMs: 0,
      ttClear: 'game', expectMs: 900, targetDepth: 14, deterministic: false,
      strength: 78, slipRate: 0, slipLoss: 0, budgetScale: 0.65
    },
    ai2500: {
      // ★ 棋力口径（用户明确纠正后）：2500 段是「有点实力的职业高手」——引擎全程满强度，
      // 只在中后盘的复杂局面里容许「有限损失」的判断偏差；绝不靠砍搜索深度降棋力
      // （strength 40 = 9 层会把定式、基本防守都走错，被业余轻松打爆）。
      // slipRate / slipLoss：worker 在 multiPV 真实候选里按 slipRate 概率改走胜率损失 ≤ slipLoss 的次优；
      // 损失超限（基本杀/必防/唯一强手）一律走引擎一选。前 15 手满血开局不携带 slip（定式不走错）。
      // 模拟标定（第一份复盘白方 17 个局面，复盘 10 线程×6s×YXNBEST4 候选，脚本 _diag-slip-sim.js）：
      //   slip 0.55/0.18 → 一选命中 ~57%、有效ASL ~0.017 → 公式 ≈2740；
      //   slip 0.60/0.18 → 命中 ~52%、ASL 0.023 → 公式 ≈2690（站点报告同局本来会把 3100 读成 2924，等比≈2500–2550）。
      key: 'ai2500', label: '人机 2500', threads: 2, hashMb: 128,
      cutoff: 'nodes', nodes: 120000, movetimeMs: 0,
      ttClear: 'game', expectMs: 1200, targetDepth: 15, deterministic: false,
      slipRate: 0.6, slipLoss: 0.18
    },
    ai2800: {
      // 2800 档与 2500 同机制（满强度引擎 + 有限损失取舍），slip 更小：
      // slip 0.30/0.12 → 一选命中 ~78%、有效ASL ~0.009 → 公式 ≈2890（等比 ≈2700–2750），
      // 与 2500 的差距体现在复杂局面里能不能抓住那手 12%–18% 优势的唯一好点。
      key: 'ai2800', label: '人机 2800', threads: 4, hashMb: 256,
      cutoff: 'nodes', nodes: 400000, movetimeMs: 0,
      ttClear: 'game', expectMs: 2200, targetDepth: 17, deterministic: false,
      slipRate: 0.3, slipLoss: 0.12
    },
    ai3000: {
      // 3000+ 档完全按引擎一选（无 slip）。
      key: 'ai3000', label: '人机 3000+', threads: 8, hashMb: 512,
      cutoff: 'hybrid', nodes: 1500000, movetimeMs: 3000,
      ttClear: 'game', expectMs: 4000, targetDepth: 19, deterministic: false
    },
    full: {
      key: 'full', label: '开局满血', threads: 12, hashMb: 1024,
      cutoff: 'nodes', nodes: 0, movetimeMs: 0,
      ttClear: 'game', expectMs: 5000, targetDepth: 21, deterministic: false
    }
  };

  function clampInt(v, lo, hi, fallback) {
    var n = Math.round(Number(v));
    if (!isFinite(n)) return fallback;
    return Math.max(lo, Math.min(hi, n));
  }

  // 移动端 / 低配：线程 min(cores-1, 4)，哈希 128–256MB，节点预算减半；
  // deviceMemory <= 4 再降一档；未跨源隔离只能用单线程。
  function adapt(id, device) {
    var base = BASE[id] || BASE.review;
    device = device || {};
    var cores = clampInt(device.cores, 1, 64, 4);
    var threadCap = clampInt(device.threadCap, 1, 64, 1);
    var hashCap = clampInt(device.hashCap, 128, 1792, 256);
    var isolated = !!device.isolated;
    var mem = Number(device.deviceMemory) || 0;
    var low = !isolated || !!device.isMobile || cores <= 4 || (mem > 0 && mem <= 4);

    var threads = base.threads;
    var hashMb = base.hashMb;
    var nodes = base.nodes;
    var expectMs = base.expectMs;
    if (low) {
      threads = Math.min(threads, Math.max(1, Math.min(cores - 1, 4)));
      hashMb = Math.min(hashMb, 256);
      if (nodes > 0) nodes = Math.round(nodes / 2);
      expectMs = Math.round(expectMs * 1.5);
      if (mem > 0 && mem <= 4) {
        threads = Math.max(1, threads - 1);
        hashMb = Math.min(hashMb, 128);
        if (nodes > 0) nodes = Math.round(nodes / 2);
        expectMs = Math.round(expectMs * 1.5);
      }
    }
    if (!isolated) threads = 1;
    threads = clampInt(threads, 1, threadCap, 1);
    hashMb = clampInt(hashMb, 128, hashCap, 128);

    return {
      key: base.key,
      label: base.label,
      threads: threads,
      hashMb: hashMb,
      cutoff: base.cutoff,
      nodes: nodes,
      movetimeMs: base.movetimeMs,
      ttClear: base.ttClear,
      expectMs: expectMs,
      watchdogMs: expectMs * 3,
      targetDepth: base.targetDepth,
      deterministic: base.deterministic,
      strength: base.strength === undefined ? 100 : base.strength,
      slipRate: base.slipRate === undefined ? 0 : base.slipRate,
      slipLoss: base.slipLoss === undefined ? 0 : base.slipLoss,
      budgetScale: base.budgetScale === undefined ? 1 : base.budgetScale,
      adapted: low || threads !== base.threads || hashMb !== base.hashMb || nodes !== base.nodes
    };
  }

  var api = { BASE: BASE, adapt: adapt, keys: Object.keys(BASE) };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  if (root) root.ENGINE_PROFILES = api;
})(typeof window !== 'undefined' ? window : globalThis);
