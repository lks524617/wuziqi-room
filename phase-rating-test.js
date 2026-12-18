/* v17 三阶段棋力评估回归：阶段划分、尾盘重新计分、阶段/综合门槛 */
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const app = fs.readFileSync(path.join(__dirname, 'app.js'), 'utf8');

let pass = 0, fail = 0;
function check(name, cond, detail) {
  if (cond) { pass++; console.log('PASS ' + name); }
  else { fail++; console.log('FAIL ' + name + (detail ? ' — ' + detail : '')); }
}
function slice(from, to) {
  const i = app.indexOf(from), j = app.indexOf(to, i + from.length);
  if (i < 0 || j < 0) throw new Error('无法抽取代码块: ' + from);
  return app.slice(i, j);
}

const phaseBlock = slice('  function assignInsightPhases(', '  function summarizeSide(');
const statsBlock = slice('  function summarizeSide(', '  function analyzeInsight() {');
const ratingBlock = slice('  function ratingCore(', '  // 把某分析行转成');

const ctx = {
  PHASE_OPENING_PLIES: 15,
  PHASE_KEYS: ['opening', 'main', 'endgame'],
  PHASE_META: { opening: { name: '开局' }, main: { name: '中盘' }, endgame: { name: '尾盘' } },
  PHASE_WEIGHT: { opening: 0.20, main: 0.50, endgame: 0.30 },
  PHASE_MIN_HANDS: 3, PHASE_FULL_HANDS: 5,
  COMBINED_MIN_HANDS: 3, COMBINED_FULL_HANDS: 12,
  RATING_SCORE_OFFSET: -100,
  GRADE_KEYS: ['excellent', 'great', 'good', 'imprecise', 'mistake', 'blunder'],
  effectiveLoss: L => (L === null || L === undefined ? null : Math.max(0, L - 0.04)),
  percentile: (arr, p) => (arr.length ? arr.slice().sort((a, b) => a - b)[Math.floor((arr.length - 1) * p)] : 0),
  whrBand: () => ({ name: '测试分段' }),
  Math, Array, Object, Number, String, JSON
};
vm.createContext(ctx);
vm.runInContext(phaseBlock, ctx);
vm.runInContext(statsBlock, ctx);
vm.runInContext(ratingBlock, ctx);

function moves(n) {
  return Array.from({ length: n }, (_, i) => ({
    phase: null, vPlay: 'UNKNOWN', deadWater: false, decisionBlocked: false,
    counted: true, terminal: false, postTerminal: false, forbidden: false,
    inBook: false, evalMissing: false, deadWater: false, flat: false,
    forced: false, trivialWin: false
  }));
}
function mkMove(ply, phase, L, rank) {
  return { phase: phase, L: L, Le: Math.max(0, L - 0.04), complexity: 1,
    rank: rank === undefined ? 1 : rank, counted: true, key: 'good' };
}

console.log('=== 1. 三阶段划分 ===');
const a = moves(20);
const i1 = ctx.assignInsightPhases(a);
check('前 15 手为开局', a.slice(0, 15).every(m => m.phase === 'opening'));
check('第 16 手起为中盘', a[14].phase === 'opening' && a[15].phase === 'main' && a[19].phase === 'main');
check('未出现必胜/死水时无尾盘', i1.endgameStart === null && a.every(m => m.phase !== 'endgame'));
const b = moves(20);
b[17].vPlay = 'WIN';
const i2 = ctx.assignInsightPhases(b);
check('一方必胜起进入尾盘', i2.endgameStart === 18 && b[17].phase === 'endgame' && b[19].phase === 'endgame');
check('必胜前一手仍属中盘', b[16].phase === 'main' && i2.openingEnd === 15);
const c = moves(20);
for (let i = 11; i < 20; i++) c[i].deadWater = true;
const i3 = ctx.assignInsightPhases(c);
check('死水必和段起点为尾盘', i3.endgameStart === 12 && i3.endgameReason === 'dead' && c[11].phase === 'endgame');
const d = moves(20);
d[17].vPlay = 'WIN';
for (let i = 11; i < 20; i++) d[i].deadWater = true;
const i4 = ctx.assignInsightPhases(d);
check('必胜与死水并存时取较早者', i4.endgameStart === 12 && i4.endgameReason === 'dead');
const e = moves(20);
e[17].vPlay = 'UNKNOWN';
for (let i = 17; i < 20; i++) e[i].deadWater = true;
const i5 = ctx.assignInsightPhases(e);
check('对手有即时胜点不算一方必胜', i5.endgameStart === 18 && i5.endgameReason === 'dead');

console.log('\n=== 2. 旧口径必须被此测试否定 ===');
const oldPhase = ply => (ply <= 8 ? 'opening' : (ply >= 20 - 8 + 1 ? 'endgame' : 'main'));
check('旧「前8手开局」在新用例上必错', oldPhase(10) === 'main' && a[9].phase === 'opening');
check('旧「末8手残局」在新用例上必错', oldPhase(16) === 'endgame' && b[15].phase === 'main');

console.log('\n=== 3. 分阶段统计与门槛 ===');
const list = [];
for (let i = 0; i < 15; i++) list.push(mkMove(i + 1, 'opening', 0.01));
for (let i = 0; i < 10; i++) list.push(mkMove(i + 16, 'main', 0.03));
for (let i = 0; i < 9; i++) list.push(mkMove(i + 26, 'endgame', 0.02));
const s = ctx.summarizeSide(list);
check('三阶段样本合计等于有效手', s.phases.opening.nEval + s.phases.main.nEval + s.phases.endgame.nEval === s.nEval);
check('阶段覆盖数为 3', s.phaseCoverage === 3);
const onlyOpening = ctx.summarizeSide(list.filter(m => m.phase === 'opening'));
check('单阶段统计只有该阶段样本', onlyOpening.nEval === 15 && onlyOpening.phases.main.nEval === 0);
check('阶段 ≥5 手给点估计', !!(ctx.estimatePhaseRating(s.phases.endgame) || {}).R);
check('阶段 3–4 手只给区间', (() => { const p = ctx.estimatePhaseRating(ctx.summarizeSide(list.filter(m => m.phase === 'main').slice(0, 4)).phases.main); return p && p.provisional && p.R === null; })());
check('阶段 <3 手不给分', ctx.estimatePhaseRating(ctx.summarizeSide(list.filter(m => m.phase === 'main').slice(0, 2)).phases.main) === null);
check('综合 ≥12 手给点估计', !!ctx.estimateGameRating(s).R);
check('综合 3–11 手只给区间', (() => { const p = ctx.estimateGameRating(ctx.summarizeSide(list.slice(0, 5))); return p && p.provisional && p.R === null; })());
check('综合 <3 手不给分', ctx.estimateGameRating(ctx.summarizeSide(list.slice(0, 2))) === null);

console.log('\n=== 4. 尾盘手数重新纳入计分（源码特征）===');
check('尾盘放行仅因局面已定被挡的手', /m\.phase !== 'endgame' \|\| !m\.decisionBlocked\) return;/.test(app));
check('定式/禁手/死水/成五仍不进尾盘', /m\.terminal \|\| m\.postTerminal \|\| m\.forbidden \|\| m\.inBook \|\| m\.evalMissing \|\| m\.deadWater \|\| m\.flat \|\| m\.forced \|\| m\.trivialWin/.test(app));
check('只有规则终局之后才截断', /truncateKind === 'rule'/.test(app) && /胜率终局化只作为尾盘起点提示/.test(app));
check('协议版本升到 18', /const RATING_PROTOCOL_VERSION = 18/.test(app));
check('页面有分阶段评分表', /class="phase-table"/.test(app) && /estimatePhaseRating\(pb\)/.test(app));
check('PDF 输出分阶段评分', /分阶段评估（开局前 15 手/.test(app));

console.log('\n=== 5. 评估卡真实渲染 ===');
const renderBlock = slice('  function insightRenderGrades()', '  /* ---------------- 棋手等级累计');
const box = { innerHTML: '', textContent: '' };
const fakeA = {
  moves: list, nValid: list.length,
  B: s, W: s,
  forcedCount: 0, deadCount: 0, flatCount: 0,
  phaseInfo: { openingEnd: 15, endgameStart: 26, endgameReason: 'decided' },
  truncatedAt: null, truncateKind: null, terminalPly: null, terminalWinner: null
};
const ctx2 = Object.assign({}, ctx, {
  $: sel => (sel === '#insight-grade-summary' ? box : null),
  analyzeInsight: () => fakeA,
  WHR_BANDS: [{ min: 3000, name: 'AI / 半神', desc: '满算力' }, { min: 0, name: '入门', desc: '样本不足' }],
  deepFamilyName: () => '无禁手族', ratingFamilyOf: () => 'freestyle', insightRuleKey: 'freestyle',
  esc: x => String(x), insightTerminalNote: () => '',
  INSIGHT_GRADES: ['excellent', 'great', 'good', 'imprecise', 'mistake', 'blunder']
    .reduce((o, k) => (o[k] = { label: k, color: '#000' }, o), {}),
  DEAD_RUN_MIN: 5, MULTI_BALANCE_MAX: 0.05, MULTI_GAP_MAX: 0.05, RATING_NOISE_FLOOR: 0.04
});
vm.createContext(ctx2);
vm.runInContext(renderBlock, ctx2);
ctx2.insightRenderGrades();
check('评估卡渲染出分阶段表', /class="phase-table"/.test(box.innerHTML));
check('三段名称齐全', ['开局', '中盘', '尾盘'].every(x => box.innerHTML.includes(x)));
check('尾盘起点与判定原因可见', box.innerHTML.includes('第 26 手起') && box.innerHTML.includes('一方必胜'));
check('阶段分数与综合分数同时出现', /pt-combined/.test(box.innerHTML) && /≈ /.test(box.innerHTML));
check('渲染过程未抛出到红条', box.innerHTML.indexOf('⚠') < 0);

console.log('\n通过 ' + pass + ' 项，失败 ' + fail + ' 项');
process.exit(fail ? 1 : 0);
