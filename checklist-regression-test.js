/* 棋力测评/复盘回归清单（第三方 v15 报告）修复项回归保护
   覆盖：B1 标题文案、B2 六档合计=有效手、B3 终局无判语、B5 坐标数、B7 完成态、B8 PDF 黑方视角 */
const fs = require('fs');
const path = require('path');
const app = fs.readFileSync(path.join(__dirname, 'app.js'), 'utf8');
const html = fs.readFileSync(path.join(__dirname, 'index.html'), 'utf8');

let pass = 0, fail = 0;
function check(name, cond, detail) {
  if (cond) { pass++; console.log('PASS ' + name); }
  else { fail++; console.log('FAIL ' + name + (detail ? ' — ' + detail : '')); }
}

console.log('=== B1 最终分文案 ===');
check('标题不再硬编码「最终分 -100」', !/最终分 -100/.test(html));
check('标题标明按有效手给区间或点估计', /等级按有效手给区间或点估计/.test(html));

console.log('\n=== B2 六档合计 = 有效手 ===');
check('PDF 六档只统计 counted 有效手', /a\.moves\.filter\(m => m\.side === side && m\.counted\)\.forEach/.test(app));
check('PDF 六档显示合计=有效手', /合计 ' \+ shownSum \+ ' = 有效手 ' \+ s\.nCore/.test(app));

console.log('\n=== B3 终局/终局后手数无判语 ===');
check('insightMoveReason 前置拦截终局', /if \(m\.terminal \|\| m\.postTerminal\) return '';/.test(app));
check('终局手清除 allowWin/missedWin/L', /m\.allowWin = false; m\.missedWin = false; m\.L = null; m\.Le = null;/.test(app));

console.log('\n=== B5 PDF 棋谱坐标计数 ===');
check('坐标数用 moves.length 不再用字符串长度', /d\.a\.moves\.length \+ ' 个坐标 \/ ' \+ d\.a\.moves\.length/.test(app)
  && !/d\.code\.length \/ 2/.test(app));

console.log('\n=== B7 完成态 ===');
check('进度函数支持 finished 完成态', /function insightSetProgress\(done, total, finished\)/.test(app));
check('完成态显示已完成/耗时/nps', /已完成 · ' \+ total \+ ' 手/.test(app) && /平均 ' \+ \(avgNps \/ 1000\)\.toFixed\(0\)/.test(app));
check('scan-done 调用完成态', /insightSetProgress\(insightRows\.length, insightMoves\.length, true\)/.test(app));
check('缓存载入也显示完成态', /已从本机缓存载入完整结果/.test(app) && (app.match(/insightSetProgress\(insightRows\.length, insightMoves\.length, true\)/g) || []).length >= 2);

console.log('\n=== B8 PDF 与页面胜率同源（黑方视角）===');
check('PDF 明细用 blackView 翻黑方视角', /const blackView = \(v, side\) =>/.test(app));
check('一选/实战列均走 blackView', /pct\(blackView\(m\.wAfterBest, m\.side\)\)/.test(app) && /pct\(blackView\(m\.wAfterPlayed, m\.side\)\)/.test(app));
check('PDF 表头标注黑方视角', /一选\(黑\)/.test(app) && /实战\(黑\)/.test(app));

console.log('\n=== B6 连珠开局校验（定位手数，不阻断）===');
check('第1手不在天元明确定位', /第 1 手 ' \+ ch\(a\.x, a\.y\) \+ ' 不在允许的开局首点/.test(app));
check('第2手3x3/天元占用校验', /第 2 手 ' \+ ch\(b\.x, b\.y\)/.test(app) && /天元 3×3 邻域/.test(app));
check('第3手5x5区域校验', /第 3 手 ' \+ ch\(c\.x, c\.y\) \+ ' 不在黑 3 允许的天元 5×5 区域/.test(app));
check('开局警告在状态栏持久显示', /开局校验：' \+ openingWarn/.test(app));

console.log('\n=== B9 好手率与表现分口径说明 ===');
check('良好率单列显示', /良好\/本手 ' \+ Math\.round\(s\.solidRate \* 100\)/.test(app));
check('表现分与好手率口径差异有说明', /出现「好手率 0% 但表现分较高」/.test(app));

console.log('\n=== B11 列语义（仅文案，不改绝对胜率口径）===');
check('仍为引擎绝对胜率（未被相对基线替换）', /insightDisplayWin\(r\)/.test(app) && !/insightWinBaseline/.test(app));
check('PDF 表头标明黑方视角', /一选\(黑\)/.test(app) && /实战\(黑\)/.test(app));

console.log('\n=== B12 粘贴棋谱不再误报「文本框与棋盘不一致」 ===');
check('文本输入实时同步摆棋棋盘', /insightInput\.addEventListener\('input', syncSetupFromInput\)/.test(app));
check('不一致警告仅在棋盘已有摆子时才提示', /if \(setupMoves\.length && setupCode !== textCode\) toast\('文本框与摆棋棋盘不一致/.test(app));
check('示例按钮走 setInsightInput 统一同步', /setInsightInput\('H8H9J9I8J8I7H7J10I9J7K8I10', '示例棋谱'\)/.test(app));

console.log('\n通过 ' + pass + ' 项，失败 ' + fail + ' 项');
process.exit(fail ? 1 : 0);
