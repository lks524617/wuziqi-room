/* 棋力评级 v4 算法验证：复现 v3 问题 + 验证 v4 修复 */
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

// 一盘 70 手对局：前中盘(1-40)局面偏离均势(win/lose)，后盘(41-70)均势。
// 顶尖棋手：每手都是引擎一选(rank=1)，真实 L=0，但跨行独立搜索有 0~0.09 噪声。
// 业余棋手：前中盘约一半手跌出引擎候选(rank=99)且真实损失 0.10~0.19。
function makeGame(skill) {
  const moves = [], total = 70;
  for (let i = 1; i <= total; i++) {
    const side = i % 2 === 1 ? 'B' : 'W';
    const early = i <= 40;
    const noise = Math.abs(Math.sin(i * 2.7)) * 0.09;
    let rank, Lraw;
    if (skill === 'pro') { rank = 1; Lraw = noise; }
    else if (skill === 'amateur') {
      // 业余：约一半手跌出引擎候选，真实损失较大；另一半是一选
      rank = (i % 2 === 0) ? 99 : 1;
      Lraw = rank === 99 ? (0.10 + noise) : noise;
    } else if (skill === 'mixed') {
      // 关键场景：前中盘差(业余)，后盘全一选(顶尖)，验证后盘无法刷分
      const late = i > 40;
      rank = late ? 1 : (i % 2 === 0 ? 99 : 1);
      Lraw = rank === 99 ? (0.10 + noise) : noise;
    }
    const wBefore = early ? (side === 'B' ? 0.66 : 0.34) : 0.5 + Math.sin(i) * 0.03;
    const m = {
      moveNo: i, side, L: Lraw, Le: effectiveLoss(Lraw), rank,
      balance: Math.abs(wBefore - 0.5) < 0.08 ? 'even' : (wBefore >= 0.58 ? 'win' : 'lose'),
      phase: i <= 8 ? 'opening' : (i >= total - 8 ? 'endgame' : 'main'),
      unique: rank === 1, complexity: 1, wBefore,
      forbidden: null, allowWin: false, missedWin: false,
      finalizedAfter: false, finalizedBefore: false, tactical: false, evalMissing: false
    };
    m.key = gradeMove(m).key;
    moves.push(m);
  }
  return moves;
}

function report(tag, moves) {
  const B = summarizeSide(moves.filter(m => m.side === 'B'));
  const W = summarizeSide(moves.filter(m => m.side === 'W'));
  const est = s => { const e = estimateGameRating(s); return e ? `R=${e.R} ${e.band.name} ASLw=${s.ASLw.toFixed(3)} 一选=${(s.keyRate*100).toFixed(0)}%` : 'null'; };
  const imp = moves.filter(m => m.key === 'imprecise').length;
  const rank1Imp = moves.filter(m => m.rank === 1 && m.key === 'imprecise').length;
  console.log(`\n=== ${tag} ===`);
  console.log(`疑手 ${imp} | 引擎一选被判疑 ${rank1Imp}`);
  console.log(`B: 有效手=${B.n} 好手率=${(B.goodRate*100).toFixed(0)}% ${est(B)}`);
  console.log(`W: 有效手=${W.n} 好手率=${(W.goodRate*100).toFixed(0)}% ${est(W)}`);
}

console.log('########## v4 算法 ##########');
report('顶尖棋手（全程引擎一选，前中盘非均势）', makeGame('pro'));
report('业余棋手（前中盘一半跌出候选）', makeGame('amateur'));

report('混合：前中盘业余 + 后盘全一选', makeGame('mixed'));
console.log('\n[期望] 混合棋手应显著低于纯顶尖(2806)，证明后盘堆好手刷不上来。');
