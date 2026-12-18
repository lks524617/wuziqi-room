/* 棋力评级 v5 验证：好手率稀缺性 + 一选命中率语义 */
const fs = require('fs');
const src = fs.readFileSync('app.js', 'utf8');
function grab(re) { const m = src.match(re); if (!m) throw new Error('not found: ' + re); return m[0]; }
eval([
  grab(/const RATING_NOISE_FLOOR = [^;]*;/),
  grab(/const RATING_SCORE_OFFSET = [^;]*;/),
  grab(/const PHASE_WEIGHT = [^;]*;/),
  grab(/function effectiveLoss\([\s\S]*?\n  \}/),
  grab(/const RATING_LEVELS = \[[\s\S]*?\n  \];/),
  grab(/const WHR_BANDS = \[[\s\S]*?\n  \];/),
  grab(/function whrBand\(r\) \{[\s\S]*?\n  \}/),
  grab(/function estimateGameRating\(s\) \{[\s\S]*?\n  \}/),
  grab(/function percentile\(values, p\) \{[\s\S]*?\n  \}/),
  grab(/function gradeMove\(m\) \{[\s\S]*?\n  \}/),
  grab(/const PHASE_KEYS = [^;]*;/),
  grab(/const PHASE_MIN_HANDS = [^;]*;/),
  grab(/const PHASE_FULL_HANDS = [^;]*;/),
  grab(/const COMBINED_MIN_HANDS = [^;]*;/),
  grab(/const COMBINED_FULL_HANDS = [^;]*;/),
  grab(/function ratingCore\(s\) \{[\s\S]*?\n  \}/),
  grab(/function rangeOf\([\s\S]*?\n  \}/),
  grab(/function summarizeSide\(list(?:, opts)?\) \{[\s\S]*?\n  \}/)
].join('\n'));

// 真实模型：Rapfi 吊打人类。即便世界顶尖，一选命中率也只有 40-60%；
// 其余多为"等价本手"（多解局面选了引擎 PV 之外的等价点，损失很小），少数才是真失误。
// topRate=一选命中率, equivRate=等价本手比例, 其余为有损失手。
function makeGame(skill, total) {
  total = total || 80;
  const cfg = {
    world:   { top: 0.55, equiv: 0.40, loss: 0.07, blunder: 0.01 }, // 2800 世界顶尖
    pro:     { top: 0.40, equiv: 0.45, loss: 0.12, blunder: 0.03 }, // 2600 职业
    club:    { top: 0.22, equiv: 0.45, loss: 0.20, blunder: 0.08 }, // 2000 高阶业余
    amateur: { top: 0.08, equiv: 0.35, loss: 0.30, blunder: 0.18 }  // 进阶中
  }[skill];
  const moves = [];
  for (let i = 1; i <= total; i++) {
    const side = i % 2 === 1 ? 'B' : 'W';
    const phase = i <= 8 ? 'opening' : (i >= total - 8 ? 'endgame' : 'main');
    const noise = Math.abs(Math.sin(i * 2.7)) * 0.05; // 跨行独立搜索噪声 0-5%
    const rnd = (Math.sin(i * 13.37) + 1) / 2;        // 确定性"随机"
    let rank, Lraw;
    if (rnd < cfg.blunder) {
      rank = 99; Lraw = 0.50 + noise;
    } else if (rnd < cfg.blunder + cfg.top) {
      rank = 1; Lraw = noise; // 引擎一选：真实损失≈0，只剩噪声
    } else if (rnd < cfg.blunder + cfg.top + cfg.equiv) {
      rank = 99; Lraw = 0.02 + noise * 0.6; // 等价本手：损失很小
    } else {
      rank = 99; Lraw = cfg.loss + noise;   // 有损失手
    }
    const m = {
      moveNo: i, side, L: Lraw, Le: effectiveLoss(Lraw), rank,
      phase, unique: rank === 1 && Lraw <= 0.02, complexity: 1,
      forbidden: null, allowWin: false, missedWin: false,
      finalizedAfter: false, finalizedBefore: false, tactical: false, evalMissing: false
    };
    m.key = gradeMove(m).key;
    moves.push(m);
  }
  return moves;
}

function report(tag, skill) {
  const moves = makeGame(skill);
  const B = summarizeSide(moves.filter(m => m.side === 'B'));
  const W = summarizeSide(moves.filter(m => m.side === 'W'));
  const eB = estimateGameRating(B), eW = estimateGameRating(W);
  const pc = v => Math.round(v * 100) + '%';
  console.log(`\n=== ${tag} ===`);
  console.log(`黑: 好手率 ${pc(B.goodRate)} 本手率 ${pc(B.solidRate)} 一选命中 ${pc(B.keyRate)} ASLw ${B.ASLw.toFixed(3)} → R=${eB.R} ${eB.band.name}`);
  console.log(`白: 好手率 ${pc(W.goodRate)} 本手率 ${pc(W.solidRate)} 一选命中 ${pc(W.keyRate)} ASLw ${W.ASLw.toFixed(3)} → R=${eW.R} ${eW.band.name}`);
  const bad = moves.filter(m => ['imprecise','mistake','blunder'].includes(m.key)).length;
  const rank1Bad = moves.filter(m => m.rank === 1 && ['imprecise','mistake','blunder'].includes(m.key)).length;
  console.log(`坏手 ${bad}/${moves.length} · 引擎一选被误判坏手 ${rank1Bad}`);
  return { B, W, eB, eW, rank1Bad };
}

console.log('########## v5 评级分布验证 ##########');
const w = report('世界顶尖（一选 55%）', 'world');
const p = report('职业棋手（一选 40%）', 'pro');
const c = report('高阶业余（一选 22%）', 'club');
const a = report('进阶中（一选 8%）', 'amateur');

console.log('\n########## 断言 ##########');
let fail = 0;
function check(name, cond, cond2) { if (cond2 !== undefined) cond = cond && cond2; console.log((cond ? 'PASS' : 'FAIL') + '  ' + name); if (!cond) fail++; }
check('世界顶尖好手率 < 70%（远离 100%）', w.B.goodRate < 0.70 && w.W.goodRate < 0.70);
check('好手率随水平单调递减', w.B.goodRate > p.B.goodRate && p.B.goodRate > c.B.goodRate && c.B.goodRate > a.B.goodRate);
check('本手率 > 好手率（常规等价手不计好手）', p.B.solidRate > p.B.goodRate && w.B.solidRate > w.B.goodRate);
check('引擎一选不被误判坏手', [w,p,c,a].every(r => r.rank1Bad === 0));
check('一选命中率是真实比例（<70%）', w.B.keyRate < 0.70 && a.B.keyRate < 0.20);
check('顶尖好手率 > 业余 2 倍', w.B.goodRate > a.B.goodRate * 2);
check('世界顶尖等级分在 2600+（v15 整体 -100）', w.eB.R >= 2600);
check('等级分随水平单调递减', w.eB.R > p.eB.R && p.eB.R > c.eB.R && c.eB.R > a.eB.R);
console.log(fail ? `\n${fail} 项失败` : '\n全部通过');
if (fail) process.exitCode = 1;
