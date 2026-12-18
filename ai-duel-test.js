/* 人机对弈回归：Rapfi 三档难度 + 三种风格 + 候选搜索逻辑 */
const fs = require('fs');
const vm = require('vm');
const assert = require('assert');
const EP = require('./engine-profiles.js');

let pass = 0;
function ok(name, fn) {
  try { fn(); pass++; console.log('PASS ' + name); }
  catch (e) { console.error('FAIL ' + name + ' :: ' + e.message); process.exitCode = 1; }
}
const read = f => fs.readFileSync(require('path').join(__dirname, f), 'utf8');
function extractFn(name, src) {
  const at = src.indexOf('function ' + name + '(');
  assert(at >= 0, '找不到函数 ' + name);
  let i = src.indexOf(')', at) + 1, depth = 0, started = false;
  for (; i < src.length; i++) {
    if (src[i] === '{') { depth++; started = true; }
    else if (src[i] === '}') { depth--; if (started && depth === 0) { i++; break; } }
  }
  return src.slice(at, i);
}
const app = read('app.js');
const worker = read('insight-worker.js');
const html = read('index.html');
const css = read('styles.css');
const mcss = read('mobile.css');

/* ---- 1. 难度档位 ---- */
ok('三档难度常量存在', () => {
  for (const k of ['2500', '2800', '3000']) assert(app.includes(k + ': { label:'), '缺失档位 ' + k);
});
ok('三档棋力参数：满强度引擎 + 有限损失 slip 分档（2500 0.6/0.18、2800 0.3/0.12、3000+ 无）', () => {
  const caps = [EP.BASE.ai2500, EP.BASE.ai2800, EP.BASE.ai3000];
  assert.deepStrictEqual(caps.map(x => x.nodes), [120000, 400000, 1500000]);
  assert.ok(caps[0].threads < caps[1].threads && caps[1].threads < caps[2].threads, 'threads 未递增');
  assert.ok(caps.every(x => x.strength === undefined || x.strength === 100), '三档引擎必须满强度（不得再用 strength 砍深度）');
  assert.strictEqual(caps[0].slipRate, 0.6, '2500 档 slipRate');
  assert.strictEqual(caps[0].slipLoss, 0.18, '2500 档 slipLoss');
  assert.strictEqual(caps[1].slipRate, 0.3, '2800 档 slipRate');
  assert.strictEqual(caps[1].slipLoss, 0.12, '2800 档 slipLoss');
  assert.ok(!caps[2].slipRate, '3000+ 档不得有 slip');
  assert.ok(caps[0].slipRate > caps[1].slipRate && caps[0].slipLoss > caps[1].slipLoss, '2500 与 2800 必须拉开档差');
  const dev = { cores: 8, threadCap: 8, hashCap: 1024, isolated: true };
  assert.strictEqual(EP.adapt('ai2500', dev).slipRate, 0.6, 'adapt 必须透传 slipRate');
  assert.strictEqual(EP.adapt('ai2500', dev).slipLoss, 0.18, 'adapt 必须透传 slipLoss');
  assert.strictEqual(EP.adapt('ai2800', dev).slipRate, 0.3, 'adapt 必须透传 2800 slipRate');
  assert.strictEqual(EP.adapt('ai3000', dev).strength, 100, '3000+ adapt 后应是满强度');
});
ok('棋力刻度文案对齐用户要求', () => {
  assert(app.includes("rating: '约 2500'"));
  assert(app.includes("rating: '约 2800'"));
  assert(app.includes("rating: '3000+'"));
});
ok('难度/风格持久化', () => {
  assert(app.includes("qj_ai_level") && app.includes("qj_ai_style") && app.includes("qj_ai_color"));
});

/* ---- 2. 三种风格 ---- */
ok('三种风格定义', () => {
  for (const k of ['defensive', 'balanced', 'aggressive']) assert(new RegExp(k + ':\\s+\\{ label:').test(app), '缺失风格 ' + k);
  assert(/defensive:\s+\{ weight: -0\.02/.test(worker));
  assert(/balanced:\s+\{ weight: 0\b/.test(worker));
  assert(/aggressive:\s+\{ weight: 0\.02/.test(worker));
});
ok('worker 风格权重与容差极小，不盖过引擎', () => {
  assert(worker.includes('weight: -0.02, tolerance: 0.020'));
  assert(worker.includes('weight: 0,      tolerance: 0'));
  assert(worker.includes('weight: 0.02,   tolerance: 0.030'));
});
ok('均衡风格完全服从引擎原生最佳手', () => {
  assert(/if \(!style\.weight(?: && !\(opts\.slipRate > 0\))?\) \{/.test(worker), '缺均衡直通分支');
  assert(worker.includes('完全服从引擎原生最佳手'), '缺防降级注释');
  assert(!worker.includes('var reply = await aiSearch(after, tinyMs)'), '仍存在短搜索重评');
  assert(!worker.includes('aiCandidates(board, moves, aiColor, primary.best, banned || [], candCount || 5)'), '仍用自制候选');
});
ok('风格候选来自引擎原生 multiPV', () => {
  assert(worker.includes('function parseMultiPV()'), '缺 multiPV 解析');
  assert(worker.includes("cmd('YXNBEST ' + Math.max(2, n))"), '缺引擎 nbest');
  assert(worker.includes('var usable = multi.cands.filter(legal)'), '缺候选过滤');
  assert(worker.includes('maxWin - r.win <= style.tolerance'));
});

/* ---- 2a. 满血开局：三档前 15 手统一满血（定式/开局研究不走错），第 16 手起才按档位 strength ---- */
ok('存在满血期常量与判定（三档通用，不豁免任何档位）', () => {
  assert(app.includes('const AI_FULL_POWER_PLIES = 15'), '缺满血手数常量');
  assert(app.includes('function aiIsFullPower()'), '缺满血期判定函数');
  assert(/game\.moves\.length < AI_FULL_POWER_PLIES/.test(app), '满血期未按手数判定');
  assert(!app.includes('AI_FULL_POWER_EXEMPT'), '不得对任何档位豁免满血开局（2500 也要走定式）');
});
ok('三档前 15 手都满血（含 2500），第 16 手起才降档', () => {
  const src = app.slice(app.indexOf('const AI_FULL_POWER_PLIES = 15'), app.indexOf('function aiPowerLabel('));
  function run(level, moves) {
    const c = { aiLevel: level, game: { moves: new Array(moves) } };
    vm.createContext(c);
    vm.runInContext(src + '\nvar full = aiIsFullPower();', c);
    return c.full;
  }
  for (const lv of [2500, 2800, 3000]) {
    assert.strictEqual(run(lv, 0), true, lv + ' 档空盘应满血');
    assert.strictEqual(run(lv, 14), true, lv + ' 档第 15 手应满血');
    assert.strictEqual(run(lv, 15), false, lv + ' 档第 16 手起应退出满血');
  }
});
ok('满血期：strength 100 / 不限节点 / 满线程', () => {
  const src = extractFn('aiEngineOptions', app);
  const caps = { threadCap: 8, hashCap: 1536 };
  const fullCtx = { game: { moves: new Array(14) }, aiLevel: 2800, aiIsFullPower: () => true,
    insightCaps: caps, detectInsightCaps: () => caps,
    engineProfile: () => ({ threads: 8, hashMb: 1024, cutoff: 'nodes', nodes: 0, movetimeMs: 0,
      ttClear: 'game', expectMs: 5000, watchdogMs: 15000, strength: 100 }) };
  vm.createContext(fullCtx);
  vm.runInContext(src + '\nvar result = aiEngineOptions();', fullCtx);
  assert.strictEqual(fullCtx.result.strength, 100, '满血期 strength 应为 100');
  assert.strictEqual(fullCtx.result.nodesCap, 0, '满血期不应限节点');
  assert.strictEqual(fullCtx.result.threads, caps.threadCap, '满血期应用满线程');
});
ok('非满血期：三档引擎仍满强度 100，2500 / 2800 改携带 slipRate / slipLoss，不再砍深度', () => {
  const src = extractFn('aiEngineOptions', app);
  const caps = { threadCap: 8, hashCap: 1536 };
  function runOpts(profile) {
    const ctx = { game: { moves: new Array(15) }, aiLevel: 2500, aiIsFullPower: () => false,
      insightCaps: caps, detectInsightCaps: () => caps, engineProfile: () => profile };
    vm.createContext(ctx);
    vm.runInContext(src + '\nvar result = aiEngineOptions();', ctx);
    return ctx.result;
  }
  const r2500 = runOpts({ threads: 2, hashMb: 128, cutoff: 'nodes', nodes: 120000, movetimeMs: 0,
    ttClear: 'game', expectMs: 1200, watchdogMs: 3600, strength: 100,
    slipRate: EP.BASE.ai2500.slipRate, slipLoss: EP.BASE.ai2500.slipLoss });
  assert.strictEqual(r2500.strength, 100, '2500 档引擎必须满强度（不得砍深度）');
  assert.strictEqual(r2500.slipRate, 0.6, '2500 档未透传 slipRate');
  assert.strictEqual(r2500.slipLoss, 0.18, '2500 档未透传 slipLoss');
  assert.strictEqual(r2500.nodesCap, 120000, '2500 档节点预算');
  assert.strictEqual(r2500.threads, 2, '2500 档线程数');
  const r2800 = runOpts({ threads: 4, hashMb: 256, cutoff: 'nodes', nodes: 400000, movetimeMs: 0,
    ttClear: 'game', expectMs: 2200, watchdogMs: 6600, strength: 100,
    slipRate: EP.BASE.ai2800.slipRate, slipLoss: EP.BASE.ai2800.slipLoss });
  assert.strictEqual(r2800.strength, 100, '2800 档引擎必须满强度');
  assert.strictEqual(r2800.slipRate, 0.3, '2800 档未透传 slipRate');
  assert.strictEqual(r2800.slipLoss, 0.12, '2800 档未透传 slipLoss');
  assert.strictEqual(r2800.nodesCap, 400000, '2800 档节点预算');
  // 旧 profile 没有 strength / slip 字段时必须安全回落：strength 100、slip 0（不会 undefined 让 worker 误读）
  const rOld = runOpts({ threads: 8, hashMb: 512, cutoff: 'hybrid', nodes: 1500000, movetimeMs: 3000,
    ttClear: 'game', expectMs: 4000, watchdogMs: 12000 });
  assert.strictEqual(rOld.strength, 100, '缺 strength 字段应回落 100（3000+ 保持满强度）');
  assert.strictEqual(rOld.slipRate, 0, '缺 slipRate 字段应回落 0（不降档）');
  assert.strictEqual(rOld.slipLoss, 0, '缺 slipLoss 字段应回落 0');
  // app 层不得再给三档写死 strength 40/60
  assert(!/strength:\s*(40|60)\b/.test(app) && !/strength:\s*(40|60)\b/.test(fs.readFileSync(require('path').join(__dirname, 'engine-profiles.js'), 'utf8')),
    '仍残留 strength 40 / 60 的砍深度写法');
});
ok('前 15 手强制均衡一选，忽略保守/激进风格', () => {
  const src = extractFn('aiEngineMove', app);
  assert(/const moveStyle = fullPower \? 'balanced' : aiStyle;/.test(src), '满血期未强制 balanced');
  assert(app.includes('style: moveStyle'), '未把最终风格传给 worker');
  assert(app.includes("const fullPower = aiIsFullPower();"), 'aiEngineMove 未判定满血期');
});
ok('面板文案告知满血开局全档统一、16 手起按有限损失 slip 分档、不砍深度', () => {
  assert(html.includes('开局前 15 手，所有难度统一走 Rapfi 满血一选'), '面板缺满血期说明');
  assert(html.includes('从第 16 手起引擎仍是满强度 Rapfi'), '面板缺「16 手起引擎仍满强度」说明');
  assert(html.includes('约 2500 档在候选胜率差 ≤ 18% 的范围内按 60% 概率走次优'), '面板缺 2500 档 slip 说明');
  assert(html.includes('约 2800 档为 ≤ 12% / 30%'), '面板缺 2800 档 slip 说明');
  assert(html.includes('3000+ 完全按引擎一选'), '面板缺 3000+ 档说明');
  assert(html.includes('不会漏防'), '面板缺「必防/必杀照一选」的安心说明');
  assert(!html.includes('深度上限 strength'), '面板仍残留旧的「砍深度」文案');
});

/* ---- 2b. 动态用时（KataGo obviousMovesTimeFactor 思路） ---- */
ok('worker 存在明显度判断与动态预算', () => {
  assert(worker.includes('function aiObviousFactor('), '缺明显度判断');
  assert(worker.includes('function aiProbe('), '缺短 probe');
  assert(worker.includes('var formalBudget = Math.max(450, Math.round(budgetMs * obvious.factor));'), '缺动态预算');
  assert(worker.includes('obvious.factor'), '预算未乘明显度系数');
});
ok('probe 只决定时间，落子仍用 formalBudget 正式搜索', () => {
  assert(worker.includes('var primary = await aiSearch(moves, formalBudget, opts, watchdogMs);'), '均衡正式搜索未用动态预算');
  assert(worker.includes('var multi = await aiSearchMulti(moves, formalBudget, candCount || 5, opts, watchdogMs);'), '风格正式搜索未用动态预算');
  assert(!/aiProbe[\s\S]{0,120}best\s*:/.test(worker), 'probe 不得产出落点');
});
ok('app 局时账本与动态预算存在', () => {
  assert(app.includes('AI_TIME_MIN = 1, AI_TIME_MAX = 600'), '缺自定义局时范围');
  assert(app.includes('function aiTimeBudget()'), '缺动态预算函数');
  assert(app.includes('aiClock = aiGameMinutes * 60 * 1000'), '开局未初始化时钟');
  assert(app.includes('aiClock = Math.max(0, aiClock - aiLastMoveMs)'), '落子后未扣时钟');
  assert(app.includes('budgetMs: aiBudgetLast'), '未把动态预算传给 worker');
  assert(app.includes('qj_ai_minutes'), '局时未持久化');
});
ok('页面含局时选择与时钟显示', () => {
  assert(/<input[^>]*id="ai-time"[^>]*type="number"|<input[^>]*type="number"[^>]*id="ai-time"/.test(html), '局时不是自定义数字输入');
  assert(/id="ai-time"[^>]*min="1"\s+max="600"/.test(html), '局时范围不是 1–600 分钟');
  assert(html.includes('id="ai-clock"'), '缺时钟显示');
  assert(html.includes('每方局时'), '缺局时文案');
  assert(css.includes('.ai-clock') && mcss.includes('html.is-mobile .ai-clock'), '时钟样式缺失');
});

ok('自定义局时校验：越界拒绝并保留原值', () => {
  assert(app.includes('Number.isFinite(mins) && mins >= AI_TIME_MIN && mins <= AI_TIME_MAX'), '载入时未按范围校验');
  assert(app.includes("toast('局时需在 ' + AI_TIME_MIN + '–' + AI_TIME_MAX + ' 分钟之间')"), '输入越界未提示');
  assert(app.includes('aiTimeInput.value = String(aiGameMinutes)'), '越界后未回填原值');
});
ok('单步上限按局时对数增长并被 12s 封顶（不会等半天）', () => {
  const at = app.indexOf('function aiTimeBudget()');
  assert(at >= 0, '缺 aiTimeBudget');
  let i = app.indexOf(')', at) + 1, depth = 0, started = false;
  for (; i < app.length; i++) {
    if (app[i] === '{') { depth++; started = true; }
    else if (app[i] === '}') { depth--; if (started && depth === 0) { i++; break; } }
  }
  const src = app.slice(at, i);
  function budgetOf(mins, clock) {
    const ctx = { AI_PLY_ESTIMATE: 46, AI_MOVE_BUDGET_CAP: 12000, aiGameMinutes: mins, aiClock: clock, game: null, Math };
    vm.createContext(ctx);
    vm.runInContext(src + '\nvar result = aiTimeBudget();', ctx);
    return ctx.result;
  }
  const b10 = budgetOf(10, 600000), b60 = budgetOf(60, 3600000), b600 = budgetOf(600, 36000000);
  assert(b10 >= 5000 && b10 <= 7000, '10 分钟约 6s，实际 ' + b10);
  assert(b60 >= 9000 && b60 <= 12000, '60 分钟约 10s，实际 ' + b60);
  assert.strictEqual(b600, 12000, '600 分钟必须被 12s 封顶，实际 ' + b600);
  // 旧线性公式在 60 分钟会到 ~130s，正是「等半天一个子都不下」的根因
  const oldLinear = Math.round(Math.max(0, 60 - 10) * 60000 / (46 / 2));
  assert.ok(oldLinear > 60000, '旧公式本应 >60s（复现旧 bug），实际 ' + oldLinear);
  assert.ok(b60 < oldLinear / 5, '新公式应远小于旧公式');
});

ok('一手交换：AI 先手黑 1 走边角平衡点，绝不下天元', () => {
  const at = app.indexOf('const ONESWAP_FIRST_POINTS =');
  assert(at >= 0, '缺一手交换平衡点定义');
  const line = app.slice(at, app.indexOf('\n', at));
  const pts = JSON.parse(line.slice(line.indexOf('=') + 1, line.indexOf(';')).trim());
  assert.strictEqual(pts.length, 6, '平衡点应为 F2–H2 及上下镜像共 6 个点');
  for (const [x, y] of pts) {
    assert.ok(!(x === 7 && y === 7), '黑 1 不能下天元');
    assert.ok(Math.min(x, 14 - x, y, 14 - y) === 1, '黑 1 必须走边二线（25–28 点）');
  }
  assert(app.includes('F2/G2/H2'), '平衡点说明缺 F2/G2/H2');
  assert(!pts.some(p => p[0] === 4), '不应包含 E2（x=4）');
  const ctx = { ONESWAP_FIRST_POINTS: pts, Math };
  vm.createContext(ctx);
  vm.runInContext(extractFn('aiOneSwapFirstPoint', app) + '\nvar result = aiOneSwapFirstPoint();', ctx);
  assert.ok(pts.some(p => p[0] === ctx.result.x && p[1] === ctx.result.y), '首手不在平衡点集合内');
  assert(app.includes("game.rule === 'oneswap' && game.moves.length === 0"), 'aiMaybeMove 未接管一手交换首手');
});
ok('一手交换：AI 后手按黑 1 强弱决定交换执黑', () => {
  const ctx = { B: 1, W: 2 };
  vm.createContext(ctx);
  vm.runInContext(extractFn('aiOneSwapChooseColor', app) + '\nfunction decide(g){ return aiOneSwapChooseColor(g); }', ctx);
  assert.strictEqual(ctx.decide({ moves: [{ x: 7, y: 7 }] }), ctx.B, '天元强点必须交换执黑');
  assert.strictEqual(ctx.decide({ moves: [{ x: 3, y: 10 }] }), ctx.B, '45 点必胜点必须交换执黑');
  assert.strictEqual(ctx.decide({ moves: [{ x: 5, y: 13 }] }), ctx.W, 'F2 平衡点保持白棋');
  assert.strictEqual(ctx.decide({ moves: [{ x: 1, y: 13 }] }), ctx.W, '22 点弱点保持白棋');
  assert(app.includes("const want = aiOneSwapChooseColor(game)"), 'chooseColor 未用强弱判断');
});

/* ---- 3. Worker 协议与实际算法 ---- */
const ctx = {
  self: { name: 'controller', postMessage() {}, navigator: { hardwareConcurrency: 4 } },
  importScripts() {}, fetch() {}, console,
  Promise, Math, Date, Int8Array, Object, Number, String, RegExp, Array, JSON,
  parseInt, parseFloat, isFinite, WebAssembly: {}, crypto: null, indexedDB: null
};
vm.createContext(ctx);
vm.runInContext(worker, ctx);
ok('明显度：一边倒着法少算，均势复杂局多算', () => {
  const f = ctx.aiObviousFactor;
  const obvious = f([{ win: 0.93 }, { win: 0.5 }]);   // 胜率悬殊
  const complex = f([{ win: 0.51 }, { win: 0.5 }]);   // 头名接近均势
  assert(obvious.label === 'obvious' && obvious.factor < 1, '明显手未判定少算');
  assert(complex.label === 'complex' && complex.factor > 1, '复杂局未判定多算');
  assert(complex.factor > obvious.factor, '复杂度没有拉开预算差距');
});
ok('worker 注册 ai 命令', () => {
  assert(typeof ctx.self.onmessage === 'function');
  assert(worker.includes("msg.cmd === 'ai'"));
  assert(worker.includes('aiMove(scanToken'));
});
ok('worker 支持 halt 中断', () => {
  assert(worker.includes("msg.cmd === 'halt'"));
  assert(worker.includes('if (token !== scanToken) return;'));
});
ok('worker 把 strength 透传为 INFO STRENGTH，并纳入 setupKey（切档必须重发）', () => {
  assert(/strength: clampInt\(raw\.strength, 0, 100, 100\)/.test(worker), 'normalizeOptions 未收 strength');
  assert(worker.includes("cmd('INFO STRENGTH ' + opts.strength)"), 'applySetup 未下发 INFO STRENGTH');
  assert(/opts\.strength\]\.join\('\|'\)/.test(worker), 'setupKey 未包含 strength');
  assert.strictEqual(ctx.normalizeOptions({ strength: 40 }).strength, 40, 'strength 40 被改写');
  assert.strictEqual(ctx.normalizeOptions({}).strength, 100, '缺省 strength 应为 100');
  const k40 = ctx.setupKey(1, ctx.normalizeOptions({ strength: 40, threads: 2, hashMb: 128 }));
  const k100 = ctx.setupKey(1, ctx.normalizeOptions({ strength: 100, threads: 2, hashMb: 128 }));
  assert.notStrictEqual(k40, k100, 'strength 变化必须换 setupKey');
});
ok('worker 有限损失 slip：normalizeOptions 收参、不进 setupKey、只按损失上限选次优', () => {
  assert(/slipRate: Math\.max\(0, Math\.min\(1, Number\(raw\.slipRate\) \|\| 0\)\)/.test(worker), 'normalizeOptions 未收 slipRate');
  assert(/slipLoss: Math\.max\(0, Math\.min\(0\.40, Number\(raw\.slipLoss\) \|\| 0\)\)/.test(worker), 'normalizeOptions 未收 slipLoss');
  assert.strictEqual(ctx.normalizeOptions({ slipRate: 0.6, slipLoss: 0.18 }).slipRate, 0.6, 'slipRate 被改写');
  assert.strictEqual(ctx.normalizeOptions({ slipRate: 0.6, slipLoss: 0.18 }).slipLoss, 0.18, 'slipLoss 被改写');
  assert.strictEqual(ctx.normalizeOptions({}).slipRate, 0, '缺省 slipRate 应为 0');
  assert.strictEqual(ctx.normalizeOptions({}).slipLoss, 0, '缺省 slipLoss 应为 0');
  // slip 是落子时的随机取舍，不应改变引擎 setup（否则每步都要重建引擎）
  const kA = ctx.setupKey(1, ctx.normalizeOptions({ threads: 2, hashMb: 128, slipRate: 0.6, slipLoss: 0.18 }));
  const kB = ctx.setupKey(1, ctx.normalizeOptions({ threads: 2, hashMb: 128 }));
  assert.strictEqual(kA, kB, 'slip 参数不得进入 setupKey');
  // 只有 slipRate > 0 才走 multiPV 候选（否则保持原单 PV 快路径）
  assert(worker.includes('!(opts.slipRate > 0)'), 'aiMove 均衡分支未按 slipRate 切 multiPV');
  assert(worker.includes('bestRes.win - r.win <= opts.slipLoss'), 'slip 未按 slipLoss 限制候选损失上限');
  // 行为级：固定 Math.random 让 slip 必触发，验证 2500 绝不会选损失 > slipLoss 的候选
  const fake = {
    results: [{ x: 1, y: 1, win: 0.50, score: 100, primary: true }, { x: 2, y: 2, win: 0.45, score: 50, primary: false },
              { x: 3, y: 3, win: 0.10, score: -500, primary: false }],
    style: { weight: 0, tolerance: 0.02 }, opts: { slipRate: 1, slipLoss: 0.18 }
  };
  const at = worker.indexOf('if (opts.slipRate > 0 && Math.random() < opts.slipRate)');
  assert(at >= 0, '缺 slip 叠加段');
  const seg = worker.slice(at, worker.indexOf('\n  }', at) + 4);
  const pick = (rand) => {
    const c = { results: fake.results, style: fake.style, opts: fake.opts, chosen: fake.results[0], Math: Object.assign(Object.create(Math), { random: () => rand }) };
    vm.createContext(c);
    vm.runInContext(seg + '\nresult = chosen;', c);
    return c.result;
  };
  for (const rand of [0.1, 0.5, 0.9, 0.99]) {
    const r = pick(rand);
    assert(r.x !== 3 && r.x !== 3, 'slip 不得选损失 0.40 的明显坏点（' + JSON.stringify(r) + '）');
    assert(r.x === 1 || r.x === 2, 'slip 只能在一选或损失 ≤ slipLoss 的次优里选');
  }
});
ok('multiPV 胜率取引擎行棋方视角，无需二次换算', () => {
  assert(worker.includes('WINRATE 是行棋方视角，这里正是 AI 视角，无需换算'));
  assert(worker.includes('var v = parseFloat(l.slice(13));'));
});
ok('禁手/非法点通过 banned 排除', () => {
  assert(worker.includes('ban[banned[i].x + \',\' + banned[i].y] = 1'));
  assert(app.includes('aiBanned.push({ x: mv.x, y: mv.y })'));
});
ok('棋形评分：活四远高于眠三', () => {
  const b = new Int8Array(225);
  b[7 * 15 + 5] = 1; b[7 * 15 + 6] = 1; b[7 * 15 + 7] = 1;
  const openFour = ctx.aiPatternScore(b, 8, 7, 1);
  const b2 = new Int8Array(225);
  b2[7 * 15 + 6] = 1; b2[7 * 15 + 7] = 1;
  const openThree = ctx.aiPatternScore(b2, 8, 7, 1);
  assert.ok(openFour > openThree * 3, openFour + ' vs ' + openThree);
});
ok('棋形评分：防守点识别对手威胁', () => {
  const b = new Int8Array(225);
  b[7 * 15 + 5] = 2; b[7 * 15 + 6] = 2; b[7 * 15 + 7] = 2;
  const attack = ctx.aiPatternScore(b, 8, 7, 1);
  const defense = ctx.aiPatternScore(b, 8, 7, 2);
  assert.ok(defense > attack * 3, 'defense=' + defense + ' attack=' + attack);
});
ok('开局候选限定天元周围', () => {
  const b = new Int8Array(225);
  const list = ctx.aiCandidates(b, [], 1, { x: 7, y: 7 }, [], 5);
  assert(list.length > 0);
  assert(list.every(p => Math.abs(p.x - 7) <= 1 && Math.abs(p.y - 7) <= 1), '候选越出中心 3x3');
});
ok('候选排除 banned 点', () => {
  const b = new Int8Array(225);
  const list = ctx.aiCandidates(b, [], 1, { x: 7, y: 7 }, [{ x: 7, y: 7 }], 5);
  assert(!list.some(p => p.x === 7 && p.y === 7));
});
ok('候选保留引擎首选', () => {
  const b = new Int8Array(225);
  const list = ctx.aiCandidates(b, [], 1, { x: 7, y: 7 }, [], 5);
  assert(list[0].primary && list[0].x === 7 && list[0].y === 7);
});
ok('成五判定', () => {
  const b = new Int8Array(225);
  for (let i = 3; i <= 6; i++) b[7 * 15 + i] = 1;
  assert.strictEqual(ctx.aiFive(b, 7, 7, 1), true);
  assert.strictEqual(ctx.aiFive(b, 7, 7, 2), false);
});
ok('风格在等效候选间产生不同取舍', () => {
  // 进攻点：己方两子；防守点：对方三子压制但胜率相当。
  const b = new Int8Array(225);
  b[7 * 15 + 6] = 1; b[7 * 15 + 5] = 1;
  b[7 * 15 + 10] = 2; b[7 * 15 + 11] = 2; b[7 * 15 + 12] = 2;
  const attack = ctx.aiPatternScore(b, 7, 7, 1) / 20000;
  const defense = ctx.aiPatternScore(b, 9, 7, 2) / 20000;
  const aggressive = ctx.AI_STYLES.aggressive.weight * (Math.min(1, attack) - Math.min(1, defense));
  const defensive = ctx.AI_STYLES.defensive.weight * (Math.min(1, attack) - Math.min(1, defense));
  assert.notStrictEqual(aggressive, defensive);
  assert.ok(defense > attack, '防守威胁应更高');
});

/* ---- 4. 页面接入 ---- */
ok('路由 #/ai 与首页入口', () => {
  assert(app.includes("['room', 'game', 'local', 'ai', 'insight', 'analysis'].includes(head)"));
  assert(app.includes("if (parts[0] === 'ai')"));
  assert(html.includes('href="#/ai"'));
  assert(html.includes('人机对弈'));
});
ok('对局页 AI 面板完整', () => {
  for (const id of ['ai-panel', 'ai-levels', 'ai-styles', 'ai-color', 'ai-rule', 'ai-panel-status', 'ai-start']) {
    assert(html.includes('id="' + id + '"'), '缺失 ' + id);
  }
  assert(html.includes('data-level="2500"') && html.includes('data-style="aggressive"'));
});
ok('AI 回合禁止玩家落子', () => {
  assert(app.includes('if (mode === \'ai\') return !aiThinking && actorOf(game) === humanActor();'));
  assert(app.includes('if (mode === \'ai\') aiMaybeMove();'));
});
ok('悔棋撤回双方各一手', () => {
  assert(app.includes('const steps = Math.min(2, history.length)'));
  assert(app.includes('已撤回你与引擎各一手'));
});
ok('引擎版本升级且消息分流', () => {
  const wv = JSON.parse(fs.readFileSync("version.json", "utf8")).resources["insight-worker.js"]; assert(app.includes("insight-worker.js?v=" + wv));
  assert(app.includes("m.evt === 'ai-done'"));
  assert(app.includes("m.evt === 'ai-progress'"));
  assert(app.includes("m.evt === 'ai-fail'"));
});
ok('桌面与手机样式独立适配', () => {
  assert(css.includes('.ai-seg{display:grid;grid-template-columns:repeat(3,1fr)'));
  assert(mcss.includes('html.is-mobile .ai-panel{'));
  assert(mcss.includes('html.is-mobile .side-column>.ai-panel{grid-column:1/-1;grid-row:3'));
  assert(mcss.includes('(orientation:landscape) and (max-height:520px)'));
});
ok('人机战绩只存本设备', () => {
  assert(app.includes("if (mode === 'local' || mode === 'ai') saveLocalRecord();"));
  assert(app.includes("opponent: isAI ? ('Rapfi '"));
});

async function asyncOk(name, fn) {
  try { await fn(); pass++; console.log('PASS ' + name); }
  catch (e) { console.error('FAIL ' + name + ' :: ' + e.message); process.exitCode = 1; }
}

// async 函数在块级作用域中不会挂到 vm 全局对象，显式提取源码注入。
const aiMoveSrc = worker.match(/async function aiMove[\s\S]*?\n\}/)[0];
vm.runInContext(aiMoveSrc + '\n;globalThis.__aiMove = aiMove;', ctx);
// probe 只判断明显度，测试里统一 mock，隔离"预算决策"与"落子"两条链路。
ctx.aiProbe = async () => ({ factor: 1, label: 'standard' });

(async () => {
  await asyncOk('aiMove 完整流程可产出着法', async () => {
    const messages = [];
    ctx.booted = true;
    ctx.scanToken = 7;
    ctx.self.postMessage = m => messages.push(m);
    ctx.cmd = () => {};
    ctx.aiProbe = async () => ({ factor: 1, label: 'standard' });
    ctx.aiSearch = async () => ({ best: { x: 7, y: 7 }, win: 0.45, eval: '', nodes: 0, depth: 0, pv: [] });
    ctx.aiSearchMulti = async () => ({
      best: { x: 7, y: 7 }, cands: [
        { idx: 0, best: { x: 7, y: 7 }, win: 0.6 },
        { idx: 1, best: { x: 6, y: 7 }, win: 0.58 }
      ], eval: '', nodes: 0, depth: 0
    });
    await ctx.__aiMove(7, [], 1000, 0, {}, 'aggressive', 1, [], 3);
    const done = messages.find(m => m.evt === 'ai-done');
    assert(done, '未收到 ai-done 事件');
    assert(done.move && done.move.x === 7 && done.move.y === 7, '落点错误');
    assert(done.candidates && done.candidates.length >= 1, '候选为空');
    assert(messages.some(m => m.evt === 'ai-progress' && m.stage === 'probe'), '缺少明显度 probe 进度');
    assert(messages.some(m => m.evt === 'ai-progress' && m.stage === 'primary'), '缺少主搜索进度');
  });
  await asyncOk('均衡风格直接采用引擎首选，不走短搜索重评', async () => {
    const messages = [];
    ctx.booted = true;
    ctx.scanToken = 8;
    ctx.self.postMessage = m => messages.push(m);
    ctx.aiProbe = async () => ({ factor: 1, label: 'standard' });
    let multiCalled = false;
    ctx.aiSearch = async () => ({ best: { x: 7, y: 8 }, win: 0.55, eval: '', nodes: 0, depth: 0, pv: [] });
    ctx.aiSearchMulti = async () => { multiCalled = true; return { best: null, cands: [] }; };
    await ctx.__aiMove(8, [], 1000, 0, {}, 'balanced', 1, [], 3);
    const done = messages.find(m => m.evt === 'ai-done');
    assert(done && done.move.x === 7 && done.move.y === 8, '均衡未采用引擎首选');
    assert(!multiCalled, '均衡仍在跑多候选重评');
  });
  await asyncOk('明显手少算、复杂局面多算（预算随明显度变化）', async () => {
    const messages = [];
    ctx.booted = true; ctx.scanToken = 10;
    ctx.self.postMessage = m => messages.push(m);
    ctx.cmd = () => {};
    ctx.aiSearch = async () => ({ best: { x: 7, y: 7 }, win: 0.5, eval: '', nodes: 0, depth: 0, pv: [] });
    // 复杂：头两名胜率极接近
    ctx.aiProbe = async () => ({ factor: 1.5, label: 'complex' });
    await ctx.__aiMove(10, [], 1000, 0, {}, 'balanced', 1, [], 3);
    const complexDone = messages.filter(m => m.evt === 'ai-done').pop();
    // 明显：一边倒
    ctx.scanToken = 11;
    ctx.aiProbe = async () => ({ factor: 0.45, label: 'obvious' });
    await ctx.__aiMove(11, [], 1000, 0, {}, 'balanced', 1, [], 3);
    const obviousDone = messages.filter(m => m.evt === 'ai-done').pop();
    assert(complexDone.budgetMs === 1500, '复杂预算应=1000*1.5，实际 ' + complexDone.budgetMs);
    assert(obviousDone.budgetMs === 450, '明显预算应=1000*0.45，实际 ' + obviousDone.budgetMs);
    assert(complexDone.budgetMs > obviousDone.budgetMs, '复杂局面没有多算');
  });
  await asyncOk('aiMove 取消后不产出着法', async () => {
    const messages = [];
    ctx.self.postMessage = m => messages.push(m);
    ctx.scanToken = 9;
    await ctx.__aiMove(99, [], 1000, 0, {}, 'balanced', 1, [], 2, 100);
    assert(!messages.some(m => m.evt === 'ai-done'), '取消后仍输出着法');
  });
  console.log('\n' + pass + ' checks passed.');
})();
