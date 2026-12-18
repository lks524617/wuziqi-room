// 评级协议 v12 回归测试：强制手/成五/局末死水完全不计分，既不加分也不减分。
const fs = require('fs');
const src = fs.readFileSync(__dirname + '/app.js', 'utf8');
function grab(re) { const m = src.match(re); if (!m) throw new Error('not found: ' + re); return m[0]; }
eval([
  grab(/const RATING_NOISE_FLOOR = [^\n]*/),
  grab(/const RATING_SCORE_OFFSET = [^\n]*/),
  grab(/const INERT_L_MAX = [^\n]*/),
  grab(/const INERT_BALANCE_MAX = [^\n]*/),
  grab(/const DEAD_RUN_MIN = [^\n]*/),
  grab(/const PHASE_WEIGHT = [^\n]*/),
  grab(/function effectiveLoss\([^\n]*/),
  grab(/const RATING_LEVELS = \[[\s\S]*?\n  \];/),
  grab(/const WHR_BANDS = \[[\s\S]*?\n  \];/),
  grab(/function whrBand\(r\) \{[\s\S]*?\n  \}/),
  grab(/function estimateGameRating\(s\) \{[\s\S]*?\n  \}/),
  grab(/function percentile\(values, p\) \{[\s\S]*?\n  \}/),
  grab(/function gradeMove\(m\) \{[\s\S]*?\n  \}/),
  grab(/function isInertMove\([\s\S]*?\n  \}/),
  grab(/function markDeadWaterSegments\(moves\) \{[\s\S]*?\n  \}/),
  grab(/const PHASE_KEYS = [^;]*;/),
  grab(/const PHASE_MIN_HANDS = [^;]*;/),
  grab(/const PHASE_FULL_HANDS = [^;]*;/),
  grab(/const COMBINED_MIN_HANDS = [^;]*;/),
  grab(/const COMBINED_FULL_HANDS = [^;]*;/),
  grab(/function ratingCore\(s\) \{[\s\S]*?\n  \}/),
  grab(/function rangeOf\([\s\S]*?\n  \}/),
  grab(/function summarizeSide\(list(?:, opts)?\) \{[\s\S]*?\n  \}/)
].join('\n'));

function mv(o) {
  const m = Object.assign({
    moveNo: 1, side: 'B', L: 0, Le: 0, rank: 1, phase: 'main',
    unique: false, complexity: 1, forced: false, trivialWin: false,
    inert: false, deadWater: false, unavoidable: false, tactical: false,
    evalMissing: false, forbidden: null, allowWin: false, missedWin: false,
    finalizedAfter: false, finalizedBefore: false, counted: true
  }, o || {});
  Object.assign(m, gradeMove(m));
  return m;
}
// 惰性手（盘末填子/中盘相持都长这样）：无即时胜负手段、L 小
const inert = (o) => mv(Object.assign({ inert: true, unique: true }, o || {}));
// 实质手：胜率有明显变化的攻防着
const solid = (o) => mv(Object.assign({ unique: true, inert: false }, o || {}));
const ctx = (o) => Object.assign({ phase: 'endgame', myWins: [], oppWins: [], oppWinsAfter: [], wr: null, vStar: 'UNKNOWN', vPlay: 'UNKNOWN' }, o || {});
const counted = (arr) => arr.filter(m => m.counted);

let fail = 0;
const check = (name, cond) => { console.log((cond ? 'PASS' : 'FAIL') + '  ' + name); if (!cond) fail++; };

// --- 惰性手判定本身（与 phase 无关，位置由死水段倒推决定）---
check('均势 50% + 无胜负手段 = 惰性手', isInertMove(0, 0.5, ctx()) === true);
check('胜率 60% 也算惰性（v12 放宽 ±22%）', isInertMove(0, 0.60, ctx()) === true);
check('胜率 40% 也算惰性（v12 放宽 ±22%）', isInertMove(0, 0.40, ctx()) === true);
check('胜率 78% 超出门槛不算惰性', isInertMove(0, 0.78, ctx()) === false);
check('有杀棋判定(vStar=WIN) 不算惰性', isInertMove(0, 0.5, ctx({ vStar: 'WIN' })) === false);
check('己方有成五点不算惰性', isInertMove(0, 0.5, ctx({ myWins: [{ x: 1, y: 1 }] })) === false);
check('对手有成五点不算惰性', isInertMove(0, 0.5, ctx({ oppWins: [{ x: 1, y: 1 }] })) === false);
check('胜率损失偏大不算惰性', isInertMove(0.2, 0.5, ctx()) === false);
check('局中平衡局面同样按局面判惰性（位置交给死水段倒推）', isInertMove(0, 0.5, ctx({ phase: 'main' })) === true);

// --- 单手判定 ---
check('普通引擎一选仍为极佳', mv({ unique: true }).key === 'excellent');
check('冲四唯一防守记 good 档但不计分', (() => { const m = mv({ forced: true }); return m.key === 'good' && /不计/.test(m.note || ''); })());
check('成五取胜记 good 档但不计分', (() => { const m = mv({ trivialWin: true }); return m.key === 'good' && /不计/.test(m.note || ''); })());

// --- v12 核心：强制手/成五手从所有分母剔除，既不加分也不减分 ---
const forcedList = [mv({ forced: true }), mv({ forced: true }), mv({ trivialWin: true }), mv({ forced: true })];
const sForced = summarizeSide(forcedList);
check('全强制手：有效手为 0', sForced.nCore === 0 && sForced.nEval === 0);
check('全强制手：好手率 0（不虚高）', sForced.goodRate === 0);
check('全强制手：一选命中率 0（不拉低别人）', sForced.keyRate === 0);
check('全强制手：不出等级分', estimateGameRating(sForced) === null);

// 混合：3 手好手 + 5 手挡冲4。核心断言：挡冲4不再稀释好手率/一选率，也不额外扣分。
const mixed = [
  mv({ unique: true }), mv({ unique: true }), mv({ unique: true }),
  mv({ forced: true }), mv({ forced: true }), mv({ forced: true }), mv({ forced: true }), mv({ forced: true })
];
const sMixed = summarizeSide(mixed);
check('混合局面：有效手只算 3 手好手（强制手全剔除）', sMixed.nCore === 3 && sMixed.nEval === 3);
check('混合局面：好手率 100%（不被强制手稀释）', Math.abs(sMixed.goodRate - 1) < 1e-9);
check('混合局面：一选命中率 100%（不被强制手拉低）', Math.abs(sMixed.keyRate - 1) < 1e-9);
const rMixed = estimateGameRating(sMixed);
check('混合局面：3 手小样本只给区间，强制手不污染样本', sMixed.n === 3 && rMixed && rMixed.provisional === true && rMixed.R === null);
check('混合局面：无 forcedRatio 额外扣分——与纯3好手同样处理', (() => {
  const rPure = estimateGameRating(summarizeSide([mv({ unique: true }), mv({ unique: true }), mv({ unique: true })]));
  return rMixed && rPure && rMixed.provisional && rPure.provisional && rMixed.lo === rPure.lo;
})());

// --- 盘末死水：从终局倒推，只有延续到收官的连续惰性才剔除 ---
const alone = [inert()];
markDeadWaterSegments(alone);
check('孤立 1 手惰性不触发死水段', alone[0].deadWater === false && alone[0].counted === true);

const three = [inert(), inert(), inert()];
markDeadWaterSegments(three);
check('连续 3 手惰性不足阈值，不触发', three.every(m => !m.deadWater && m.counted));

const tailFlat = Array.from({ length: 5 }, () => inert());
markDeadWaterSegments(tailFlat);
check('末尾连续 5 手惰性触发死水段', tailFlat.every(m => m.deadWater && !m.counted));

// 核心修复：中盘相持后接实质手，再接盘末死水：中盘相持应保留
const midThenSolid = Array.from({ length: 6 }, () => inert())  // 中盘相持
  .concat([solid()])                                          // 实质攻防手，倒推到此截断
  .concat(Array.from({ length: 6 }, () => inert()));           // 盘末死水
markDeadWaterSegments(midThenSolid);
check('中盘相持 6 手完整保留计分', midThenSolid.slice(0, 6).every(m => !m.deadWater && m.counted));
check('中间实质手保留计分', midThenSolid[6].counted === true && midThenSolid[6].deadWater === false);
check('盘末死水 6 手被剔除', midThenSolid.slice(7).every(m => m.deadWater && !m.counted));

// 20 手一路惰性到终局全剔
const holdToEnd = Array.from({ length: 20 }, () => inert());
markDeadWaterSegments(holdToEnd);
check('20 手一路惰性到终局全剔', holdToEnd.every(m => m.deadWater && !m.counted));

// v12 新场景：局末胜率 60% 的填子（旧版漏判成良）——也应被识别为死水
const offBalanceTail = Array.from({ length: 3 }, () => solid())
  .concat(Array.from({ length: 6 }, () => inert({ wAfterPlayed: 0.6 })));
markDeadWaterSegments(offBalanceTail);
check('局末 60% 填子被识别为死水（v12 核心）', offBalanceTail.slice(3).every(m => m.deadWater && !m.counted));
check('局末 60% 填子前的 3 手实质手保留', offBalanceTail.slice(0, 3).every(m => !m.deadWater && m.counted));

// --- 全死水局：无有效手，不出分 ---
const flat = Array.from({ length: 10 }, () => inert());
markDeadWaterSegments(flat);
check('连续 10 手惰性全部标记不计分', flat.every(m => m.deadWater && !m.counted && m.countReason === '均势死水'));
const sFlat = summarizeSide(counted(flat));
check('全死水局无有效手', sFlat.n === 0 && sFlat.nEval === 0);
check('全死水局不出等级分', estimateGameRating(sFlat) === null);

// --- 混合死水+好手：好手率按有效手计，不被死水稀释 ---
const mixedFlat = Array.from({ length: 3 }, () => solid())
  .concat(Array.from({ length: 7 }, () => inert()));
markDeadWaterSegments(mixedFlat);
const validMixed = counted(mixedFlat);
check('盘末 7 手死水剔除，中盘 3 手保留', validMixed.length === 3 && validMixed.every(m => !m.deadWater));
const sFlatmix = summarizeSide(validMixed);
check('好手率按有效手计 = 100%（不再虚低）', Math.abs(sFlatmix.goodRate - 1) < 1e-9);
check('一选命中按有效手计 = 100%', Math.abs(sFlatmix.keyRate - 1) < 1e-9);

// --- 正常局面与旧行为 ---
const normal = Array.from({ length: 10 }, () => solid());
const rNormal = estimateGameRating(summarizeSide(normal));
check('正常局面 3–11 手只给区间（v17 分阶段门槛）', !!rNormal && rNormal.provisional === true && rNormal.lo >= 2500);

console.log('\n' + (fail ? fail + ' 项失败' : '全部通过'));
if (fail) process.exitCode = 1;
