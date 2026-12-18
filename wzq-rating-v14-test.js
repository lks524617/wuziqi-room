// 评级协议 v14 回归测试：
//   多解一选逐手判定（不再连续段整段剔除），唯一解/战术手等有难度着法保留计分。
const fs = require('fs');
const src = fs.readFileSync(__dirname + '/app.js', 'utf8');
function grab(re) { const m = src.match(re); if (!m) throw new Error('not found: ' + re); return m[0]; }
eval([
  grab(/const RATING_NOISE_FLOOR = [^\n]*/),
  grab(/const RATING_SCORE_OFFSET = [^\n]*/),
  grab(/const INERT_L_MAX = [^\n]*/),
  grab(/const INERT_BALANCE_MAX = [^\n]*/),
  grab(/const DEAD_RUN_MIN = [^\n]*/),
  grab(/const MULTI_BALANCE_MAX = [^\n]*/),
  grab(/const MULTI_GAP_MAX = [^\n]*/),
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
  grab(/function isMultiSolutionBest\(m\) \{[\s\S]*?\n  \}/),
  grab(/function markMultiSolutionBest\(moves\) \{[\s\S]*?\n  \}/),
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
    wBefore: 0.5, wAfterPlayed: 0.5, vStar: 'UNKNOWN', vPlay: 'UNKNOWN',
    unique: false, complexity: 1, forced: false, trivialWin: false,
    inert: true, deadWater: false, flat: false, unavoidable: false, tactical: false,
    evalMissing: false, forbidden: null, allowWin: false, missedWin: false,
    finalizedAfter: false, finalizedBefore: false, counted: true
  }, o || {});
  Object.assign(m, gradeMove(m));
  return m;
}
const counted = (arr) => arr.filter(m => m.counted);
let fail = 0;
const check = (name, cond) => { console.log((cond ? 'PASS' : 'FAIL') + '  ' + name); if (!cond) fail++; };

// --- 1. 多解一选逐手判定的基本条件 ---
check('均势+低L+非唯一 命中一选 = 多解一选', isMultiSolutionBest(mv({ rank: 1, unique: false, L: 0.02, wBefore: 0.5, wAfterPlayed: 0.5 })) === true);
check('胜率差正好 5% 边界仍算多解', isMultiSolutionBest(mv({ rank: 1, unique: false, L: 0.05, wBefore: 0.53, wAfterPlayed: 0.48 })) === true);
check('胜率差超 5% 不算多解（保留计分）', isMultiSolutionBest(mv({ rank: 1, unique: false, L: 0.06, wBefore: 0.5, wAfterPlayed: 0.5 })) === false);
check('局面胜率 57% 超出 ±5% 不算多解', isMultiSolutionBest(mv({ rank: 1, unique: false, L: 0.01, wBefore: 0.57, wAfterPlayed: 0.57 })) === false);
check('胜率 43% 超出 ±5% 不算多解', isMultiSolutionBest(mv({ rank: 1, unique: false, L: 0.01, wBefore: 0.43, wAfterPlayed: 0.43 })) === false);

// --- 2. 关键修正：有难度的手即使均势也必须保留（v13 虚低的根因） ---
check('唯一解即使均势也保留计分', isMultiSolutionBest(mv({ rank: 1, unique: true, L: 0.01 })) === false);
check('战术手即使均势也保留计分', isMultiSolutionBest(mv({ rank: 1, unique: false, tactical: true, L: 0.01 })) === false);
check('漏防/错杀带出的手保留', isMultiSolutionBest(mv({ rank: 1, unique: false, allowWin: true, L: 0.01 })) === false);
check('有胜负判定 vStar=WIN 保留', isMultiSolutionBest(mv({ rank: 1, unique: false, vStar: 'WIN', L: 0.01 })) === false);
check('非一选手一律不走多解剔除（按损失正常评分）', isMultiSolutionBest(mv({ rank: 2, unique: false, L: 0.01 })) === false);

// --- 3. 剔除后 grade 文案与计数 ---
(() => {
  const m = mv({ rank: 1, unique: false, L: 0.02, wBefore: 0.5, wAfterPlayed: 0.5 });
  markMultiSolutionBest([m]);
  check('多解一选被置 counted=false / flat=true', m.counted === false && m.flat === true);
  check('多解一选 countReason=多解一选', m.countReason === '多解一选');
  check('多解一选显示「不计分」note', /不计分/.test(m.note || ''));
})();

// --- 4. 逐手判定：不再需要连续 5 手；单手即可剔除；相邻组织不影响 ---
(() => {
  const moves = [
    mv({ moveNo: 1, rank: 1, unique: false, L: 0.02, wBefore: 0.5, wAfterPlayed: 0.5 }), // 多解一选 → 剔
    mv({ moveNo: 2, rank: 1, unique: true, L: 0.01 }),  // 唯一解 → 留
    mv({ moveNo: 3, rank: 1, unique: false, L: 0.02, wBefore: 0.5, wAfterPlayed: 0.5 }), // 多解一选 → 剔
  ];
  markMultiSolutionBest(moves);
  check('逐手判定：单手即可剔除，无需连续段', moves[0].flat === true && moves[2].flat === true);
  check('逐手判定：中间夹的唯一解保留', moves[1].flat === false && moves[1].counted === true);
  check('有效手保留 1 手（唯一解）', counted(moves).length === 1);
})();

// --- 5. 场景复现：长串均势一选里混有唯一解，有难度手不再被整段误剔 ---
(() => {
  const moves = [];
  let no = 0;
  // 40 手平淡均势一选（多解）+ 12 手唯一解（有难度，穿插其中）
  for (let i = 0; i < 52; i++) {
    const hard = i % 4 === 3; // 每 4 手夹 1 手唯一解
    moves.push(mv({ moveNo: ++no, rank: 1, unique: hard, L: hard ? 0.01 : 0.02,
      wBefore: 0.5, wAfterPlayed: 0.5 }));
  }
  markMultiSolutionBest(moves);
  const valid = counted(moves);
  check('唯一解穿插在均势段中仍全部保留（v13 会整段误剔）', valid.length === 13);
  check('多解一选被逐手剔 39 手', moves.filter(m => m.flat).length === 39);
})();

// --- 6. 死水段仍独立生效（盘末倒推不受影响） ---
(() => {
  const moves = [];
  for (let i = 0; i < 8; i++) moves.push(mv({ moveNo: i + 1, phase: 'endgame', unique: true, inert: true, L: 0 }));
  markDeadWaterSegments(moves);
  check('盘末连续惰性仍整段判死水', moves.every(m => m.deadWater && !m.counted));
})();

// --- 7. 评分口径仍可用 ---
(() => {
  const s = summarizeSide([
    mv({ unique: true, L: 0.01, rank: 1 }),
    mv({ unique: true, L: 0.02, rank: 1 }),
    mv({ unique: false, L: 0.30, rank: 99 })
  ]);
  const est = estimateGameRating(s);
  check('汇总仍有有效手，3 手小样本只给区间（v17 门槛）', s.n === 3 && est && est.provisional === true && est.R === null);
})();

console.log('\n' + (fail ? ('FAILED ' + fail + ' 项') : 'ALL PASS'));
process.exit(fail ? 1 : 0);
