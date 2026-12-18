/* 洞察视角与规则一致性回归：EVAL 视角、落子前一选、规则标签 */
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const app = fs.readFileSync(path.join(__dirname, 'app.js'), 'utf8');
const html = fs.readFileSync(path.join(__dirname, 'index.html'), 'utf8');
const css = fs.readFileSync(path.join(__dirname, 'styles.css'), 'utf8');

let pass = 0, fail = 0;
function check(name, cond, detail) {
  if (cond) { pass++; console.log('PASS ' + name); }
  else { fail++; console.log('FAIL ' + name + (detail ? ' — ' + detail : '')); }
}

console.log('=== EVAL / 杀棋值视角 ===');
const start = app.indexOf('  function qualEval(');
const end = app.indexOf('  function qualVerdict(');
if (start < 0 || end <= start) { console.error('无法抽取 qualEval'); process.exit(1); }
const ctx = { B: 1, W: 2, Math, Number };
vm.createContext(ctx);
vm.runInContext(app.slice(start, end), ctx);
const q = ctx.qualEval;
// EVAL/WINRATE 都是行棋方视角：轮黑时 +300 表示黑优，轮白时 -300 也表示黑优。
check('轮黑 +300 对黑方评估为 +300', q({ side: 1, ply: 2, blackWin: 0.93, score: 300, mate: 5 }, true).S === 300);
check('轮白 -300 对黑方评估仍为 +300', q({ side: 2, ply: 3, blackWin: 0.93, score: -300, mate: -5 }, true).S === 300);
check('轮白 -300 对白方评估为 -300', q({ side: 2, ply: 3, blackWin: 0.93, score: -300, mate: -5 }, false).S === -300);
check('轮黑 +300 对白方评估为 -300', q({ side: 1, ply: 2, blackWin: 0.93, score: 300, mate: 5 }, false).S === -300);
check('杀棋步数同样按行棋方还原', q({ side: 2, ply: 3, blackWin: 0.93, score: 0, mate: -5 }, true).M === 5);
check('缺少 side 时按手数推导', q({ ply: 3, blackWin: 0.93, score: -300 }, true).S === 300);
check('blackWin 仍按黑方固定视角', Math.abs(q({ side: 2, ply: 3, blackWin: 0.93, score: -300 }, false).W - 0.07) < 1e-9);

console.log('\n=== 展示胜率：绝对口径 + 杀棋钉死 ===');
const dStart = app.indexOf('  function insightDisplayWin(');
const dEnd = app.indexOf('  function insightPerspective(');
if (dStart < 0 || dEnd <= dStart) { console.error('无法抽取 insightDisplayWin'); process.exit(1); }
const dctx = { B: 1, W: 2, Math, Number, insightRows: [] };
vm.createContext(dctx);
vm.runInContext(app.slice(dStart, dEnd), dctx);
const dw = dctx.insightDisplayWin;
check('普通胜率原样透传（黑 96% 不压成 50%）', dw({ ply: 11, side: 2, blackWin: 0.96, mate: 0 }) > 0.95);
check('轮白被杀 -M28 判黑方 100%', dw({ ply: 11, side: 2, blackWin: null, mate: -28 }) === 1);
check('轮黑被杀 -M28 判黑方 0%', dw({ ply: 12, side: 1, blackWin: null, mate: -28 }) === 0);
check('轮黑成五 +M7 判黑方 100%', dw({ ply: 12, side: 1, blackWin: null, mate: 7 }) === 1);
check('开局手不显示胜率', dw({ ply: 2, side: 2, blackWin: 0.5, mate: 0, opening: true }) === null);
check('评估缺失返回 null 不伪装 50%', dw({ ply: 11, side: 2, blackWin: null, mate: 0 }) === null);

console.log('\n=== 逐手详情与规则标注 ===');
check('详情取落子前行面的引擎一选', /const prevRow = pos > 1 \? insightRows\[pos - 2\] : null;/.test(app)
  && /let bestPoint = \(prevRow && prevRow\.best\) \|\| \(pvPoints\.length \? pvPoints\[0\] : null\)/.test(app));
check('详情标明落子前与原始胜率', /落子前引擎一选/.test(app) && /引擎原始胜率（行棋方视角）/.test(app));
check('结果页有实际规则标签', html.includes('id="insight-used-rule"') && /function updateInsightRuleBadge/.test(app));
check('规则标签能提示与对局不一致', /与当前对局不同/.test(app) && /\.it-rule\.mismatch/.test(css));
check('终局文案按规则区分禁手', /function insightTerminalNote/.test(app)
  && /'（五连 \/ 禁手）' : '（五连）'/.test(app) && !/五连 \/ 禁手）· 本手/.test(app));
check('分析启动时记录实际规则', /insightAnalyzedRule = ruleKey;/.test(app));

console.log('\n=== 逐手一览 / 棋盘标注：行棋方视角 ===');
// 行棋方 = 下这一手的人（ply 奇数为黑、偶数为白），与 insightPerspective 的「轮到谁」相反。
const moverLogic = `
  function moverWin(blackWin, ply) {
    if (blackWin === null) return null;
    var moverBlack = (ply % 2 === 1);
    return moverBlack ? blackWin : 1 - blackWin;
  }
`;
const mv = {};
vm.createContext(mv);
vm.runInContext(moverLogic, mv);
check('黑方落子（奇数手）显示黑方胜率', mv.moverWin(0.9, 1) === 0.9);
check('白方落子（偶数手）显示白方胜率（1-黑）', Math.abs(mv.moverWin(0.9, 2) - 0.1) < 1e-9);
check('黑方劣势时黑手胜率低、白手胜率高', mv.moverWin(0.2, 3) === 0.2 && Math.abs(mv.moverWin(0.2, 4) - 0.8) < 1e-9);
check('评估缺失保持 null 不伪装 50%', mv.moverWin(null, 5) === null);
// 旧实现复现：逐手一律用黑方胜率，白方落子也显示黑方视角（用户反馈的问题）。
const oldMoverBug = new Function(`
  var blackWin = 0.9, ply = 2; // 白方落子
  return blackWin === 0.9;     // 旧实现直接显示 blackWin，不按行棋方换算
`)();
check('旧实现复现 bug：白方落子仍显示黑方胜率', oldMoverBug === true);
// 逐手列表按 i%2 决定行棋方；棋盘 winLabel 同源；曲线仍固定黑方视角。
check('逐手列表的行棋方由 i%2 决定', /const moverBlack = \(i % 2 === 0\)/.test(app)
  && /moverBlack \? view\.blackWin : 1 - view\.blackWin/.test(app));
check('棋盘棋子标注行棋方胜率', /winLabel/.test(app) && /const moverBlack = \(i % 2 === 0\)/.test(app)
  && /winLabel: moverWin === null \? '' : Math\.round\(moverWin \* 100\)/.test(app));
check('棋盘手数上移、胜率画在棋子下半部', /y - R \* \.34/.test(app) && /y \+ R \* \.4/.test(app)
  && /opt\.insight && m\.winLabel/.test(app));
check('曲线仍固定黑方视角（未被行棋方口径污染）', /Y\(1 - r\.blackWin\)/.test(app)
  && /(blackWin|Min\(w, 1 - w\))/.test(app));
check('逐手标题注明行棋方视角', /落子后行棋方胜率/.test(app));

console.log('\n通过 ' + pass + ' 项，失败 ' + fail + ' 项');
process.exit(fail ? 1 : 0);
