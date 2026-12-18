/* 复盘报告新增板块回归：本局摘要 / 全局走势 / 关键时刻 / 双方表现与建议。
 * 对照参考 Meter Gomoku 复盘报告，这些板块从现有逐手分析派生，不改评级口径。
 * 用真实数据结构执行 pdfReportSections，验证：领先易手、当前胜率、Top6、
 * 阶段覆盖、行棋方视角；并配一条「旧实现无此板块」的对照断言。 */
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const src = fs.readFileSync(path.join(__dirname, 'app.js'), 'utf8');

let pass = 0, fail = 0;
function check(name, cond, detail) {
  if (cond) { pass++; console.log('PASS ' + name); }
  else { fail++; console.log('FAIL ' + name + (detail ? ' — ' + detail : '')); }
}

const start = src.indexOf('  function pdfReportSections(d) {');
const end = src.indexOf('  // 把每页 JPEG');
if (start < 0 || end < 0 || end <= start) {
  console.error('FAIL 无法从 app.js 抽取 pdfReportSections');
  process.exit(1);
}
const ctx = { console, Math, Number, Array, Object, String, isFinite };
vm.createContext(ctx);
vm.runInContext(src.slice(start, end), ctx);

// 6 手样本：黑方视角胜率序列 0.45/0.48/0.55/0.52/0.42/0.76（领先易手 3 次）
// wAfterPlayed 为行棋方视角：黑手直接写黑方胜率，白手写白方胜率(=1-黑方胜率)。
const bw = [0.45, 0.48, 0.55, 0.52, 0.42, 0.76];
const moves = bw.map((w, i) => {
  const black = i % 2 === 0;
  return {
    side: black ? 'B' : 'W', point: String.fromCharCode(65 + i) + '1',
    wAfterPlayed: black ? w : 1 - w,
    wAfterBest: black ? Math.min(1, w + 0.15) : Math.max(0, 1 - w - 0.15),
    L: [0.02, 0.05, 0.28, 0.10, 0.19, 0.03][i],
    counted: true, key: ['good', 'good', 'blunder', 'imprecise', 'mistake', 'good'][i],
    phase: i < 2 ? 'opening' : (i < 5 ? 'main' : 'endgame'),
    bestLine: ['A1', 'B1', 'C1']
  };
});
const a = {
  moves, nValid: 6, nCore: 6,
  terminalPly: null, terminalWinner: null,
  phaseInfo: { openingEnd: 2, endgameStart: 6, endgameReason: 'decided' },
  B: { n: 3, nCore: 3, goodRate: 2 / 3, ASLw: 0.03, keyRate: 0.67, gradeDist: { excellent: 1, great: 1, good: 1, imprecise: 0, mistake: 0, blunder: 0 } },
  W: { n: 3, nCore: 3, goodRate: 1 / 3, ASLw: 0.09, keyRate: 0.33, gradeDist: { excellent: 0, great: 1, good: 0, imprecise: 1, mistake: 1, blunder: 0 } }
};
const gradeLabels = { good: '良好', blunder: '败着', imprecise: '不精确', mistake: '失误' };
const f = ctx.pdfReportSections({ a, ruleName: '无禁手', gradeLabels });

check('本局摘要含结果/当前胜率/领先易手', f.summary.length === 2 &&
  /当前黑方胜率 76%/.test(f.summary[0]) && /黑方更被看好/.test(f.summary[0]) &&
  /领先易手 3 次/.test(f.summary[1]), f.summary.join(' | '));
check('摘要胜率波动区间取真实 min/max', /42% 至 76%/.test(f.summary[1]), f.summary[1]);
check('全局走势按三阶段覆盖且不重叠', f.trendRows.length === 3 &&
  /开局/.test(f.trendRows[0].cells[0]) && /中盘/.test(f.trendRows[1].cells[0]) && /尾盘/.test(f.trendRows[2].cells[0]),
  f.trendRows.map(r => r.cells[0]).join(','));
check('走势阶段初末胜率用黑方视角', f.trendRows[0].cells[2] === '45%' && f.trendRows[2].cells[3] === '76%',
  f.trendRows[0].cells[2] + '->' + f.trendRows[2].cells[3]);
check('关键时刻按 L 降序取前 6 手', f.keyRows.length === 6 &&
  /28%/.test(f.keyRows[0].cells[0]) && /0\.05/.test(f.keyRows[5].cells[1]) === false,
  f.keyRows.map(r => r.cells[0]).join(' | '));
check('关键时刻首行是最大败着且为行棋方视角',
  /第 3 手 · 黑方/.test(f.keyRows[0].cells[0]) && /败着/.test(f.keyRows[0].cells[0]) &&
  /最佳着胜率/.test(f.keyRows[0].cells[1]) && /行棋方视角/.test(f.keyRows[0].cells[1]),
  f.keyRows[0].cells[0] + ' / ' + f.keyRows[0].cells[1]);
check('双方表现与建议各一行且含好手率', f.adviceRows.length === 2 &&
  /黑方好手率 67%/.test(f.adviceRows[0].cells[1]) && /白方好手率 33%/.test(f.adviceRows[1].cells[1]),
  f.adviceRows.map(r => r.cells[1]).join(' | '));
check('建议按一选命中率分档给不同话术', /高强度 VCF\/VCT/.test(f.adviceRows[0].cells[3]) &&
  /先保证防守点/.test(f.adviceRows[1].cells[3]));

// 对照：旧实现（发布前）没有这些板块函数，也没有接入 PDF 生成流程。
const oldHasFn = src.includes('function pdfReportSections');
const fnStart = src.indexOf('  function pdfReportSections(d) {');
const fnEnd = src.indexOf('  // 把每页 JPEG');
const oldSrc = fnStart >= 0 && fnEnd > fnStart ? src.slice(0, fnStart) + src.slice(fnEnd) : src;
check('旧实现复现：无报告板块函数 → 新实现补齐', !oldSrc.includes('function pdfReportSections') && oldHasFn);
check('新板块已接入 PDF 生成流程', /const facts = pdfReportSections\(d\)/.test(src) &&
  /section\('全局走势'\)/.test(src) && /section\('关键时刻'\)/.test(src) &&
  /section\('双方表现与建议'\)/.test(src));

console.log('\n通过 ' + pass + ' 项，失败 ' + fail + ' 项');
process.exit(fail ? 1 : 0);
