/* 拆棋页胜率口径回归：
   1) 分数与胜率同为黑方视角（修「黑95% 配 分数-353」自相矛盾）
   2) 视角标注清楚（轮黑/轮白）、开局提示
   3) 候选圈/棋盘提示声明「黑方落该点胜率，非已落子胜率」
   4) 引擎原始口径实测数据：WINRATE/EVAL 同为行棋方视角（来自 engine-perspective-probe.js）
*/
const fs = require('fs');
const vm = require('vm');
const app = fs.readFileSync(require('path').join(__dirname, 'app.js'), 'utf8');
const html = fs.readFileSync(require('path').join(__dirname, 'index.html'), 'utf8');

let pass = 0, fail = 0;
function check(name, cond, detail) {
  if (cond) { pass++; console.log('PASS ' + name); }
  else { fail++; console.log('FAIL ' + name + (detail ? ' — ' + detail : '')); }
}

// ---- 抠出 app.js 里的纯函数（给定 anMoves 上下文）----
function grab(name) {
  const start = app.indexOf('function ' + name + '(');
  if (start < 0) throw new Error('function not found: ' + name);
  let i = app.indexOf('{', start), depth = 0;
  for (; i < app.length; i++) {
    if (app[i] === '{') depth++;
    else if (app[i] === '}') { depth--; if (depth === 0) { i++; break; } }
  }
  return app.slice(start, i);
}

const src = ['anScoreLabel', 'anBlackWin', 'anScoreBlack', 'anSideName', 'anIsOpening', 'anWinText']
  .map(grab).join('\n');
function ctxWith(moveCount) {
  const sandbox = { anMoves: new Array(moveCount).fill({}), B: 1, W: 2, Math };
  vm.createContext(sandbox);
  vm.runInContext(src, sandbox);
  return sandbox;
}

console.log('=== 1) 分数与胜率同为黑方视角 ===');
{
  // 轮黑（偶数手）：引擎原始 EVAL +390（行棋方黑优）→ 黑方视角仍 +390
  const black = ctxWith(2);
  check('轮黑 EVAL +390 → 分数 +390（不翻转）',
    vm.runInContext("anScoreBlack('390')", black) === '+390',
    vm.runInContext("anScoreBlack('390')", black));
  check('轮黑 EVAL -353 → 分数 -353（不翻转）',
    vm.runInContext("anScoreBlack('-353')", black) === '-353',
    vm.runInContext("anScoreBlack('-353')", black));
  // 轮白（奇数手）：引擎原始 EVAL -353（行棋方白劣=黑优）→ 黑方视角 +353
  const white = ctxWith(1);
  check('轮白 EVAL -353 → 分数 +353（翻转为黑方视角）',
    vm.runInContext("anScoreBlack('-353')", white) === '+353',
    vm.runInContext("anScoreBlack('-353')", white));
  check('轮白 WINRATE 0.95 → 黑胜率 5%（翻转）',
    Math.abs(vm.runInContext('anBlackWin(0.95)', white) - 0.05) < 1e-9,
    String(vm.runInContext('anBlackWin(0.95)', white)));
  // 同口径关键断言：轮白时 EVAL -353（黑优）与 WINRATE 0.95（行棋白胜率高=黑劣）矛盾时，
  // 修复后分数翻转成正，与黑方胜率方向一致。这里用真实的「黑优·轮白」引擎数据：
  // WINRATE 0.028（白方胜率低）、EVAL -411（白方劣）→ 翻成黑方：黑胜率 97.2%、分数 +411，同向。
  const bw2 = vm.runInContext('anBlackWin(0.028)', white);
  const sc2 = vm.runInContext("anScoreBlack('-411')", white);
  check('黑优·轮白实测数据：黑胜率 97% 与 分数 +411 同向（不矛盾）',
    bw2 > 0.95 && sc2 === '+411', 'win=' + bw2 + ' score=' + sc2);
}

console.log('\n=== 2) 视角标注与开局提示 ===');
{
  check('anSideName: 偶数手=轮黑', ctxWith(2).anSideName() === '黑');
  check('anSideName: 奇数手=轮白', ctxWith(3).anSideName() === '白');
  check('anIsOpening: 0~2 手算开局', ctxWith(0).anIsOpening() && ctxWith(2).anIsOpening());
  check('anIsOpening: 3 手起不算开局', !ctxWith(3).anIsOpening());
  check('评估卡标注黑方绝对胜率（不再落子方视角）', /黑方绝对胜率/.test(app));
  check('评估卡分数走 anScoreBlack（黑方口径）',
    /inFocus \? anFocusBlackScore\(anStats\.eval, anFocus\) : anScoreBlack\(anStats\.eval\)/.test(app));
  check('开局提示文案存在', /开局先手趋势，非真实胜负概率/.test(app));
}

console.log('\n=== 3) 棋盘候选圈含义声明（黑方口径）===');
{
  check('棋盘提示声明圈内=黑方绝对胜率', /圈内数字=黑方绝对胜率/.test(html));
  check('分析路线标注黑方绝对胜率', /id="an-cand-meta">黑方绝对胜率/.test(html));
  check('数据层用 anRawWinToBlack 换算成黑方口径', /function anRawWinToBlack\(w\) \{/.test(app) && /win: anRawWinToBlack\(c\.win\)/.test(app));
  check('显示层 anShownWinText 只格式化已换算的黑方胜率（不二次翻转）',
    /function anShownWinText\(w\) \{[\s\S]{0,180}?Math\.round\(Math\.max\(0, Math\.min\(1, Number\(w\)\)\) \* 100\) \+ '%';/.test(app));
}

console.log('\n=== 4) 引擎原始口径实测数据（行棋方视角）===');
{
  // 来自 engine-perspective-probe.js 的决定性 2x2 实测
  const cases = [
    { blackAdvantage: true,  moverBlack: false, win: 0.028, eval: -411 },
    { blackAdvantage: true,  moverBlack: true,  win: 0.995, eval:  606 },
    { blackAdvantage: false, moverBlack: true,  win: 0.034, eval: -388 },
    { blackAdvantage: false, moverBlack: false, win: 0.995, eval:  607 },
  ];
  let ok = true;
  for (const c of cases) {
    // 行棋方视角：WINRATE 高 ⟺ 优势方 == 行棋方；EVAL 符号同步
    const advantageIsMover = (c.blackAdvantage && c.moverBlack) || (!c.blackAdvantage && !c.moverBlack);
    if (advantageIsMover !== (c.win > 0.5)) ok = false;
    if ((c.eval > 0) !== (c.win > 0.5)) ok = false;
  }
  check('2x2 实测：WINRATE/EVAL 同为行棋方视角（优势方==行棋方时高）', ok);
  check('结论：引擎口径是行棋方视角而非黑方视角（推翻用户预设）', cases[0].win < 0.1 && cases[1].win > 0.9);
}

console.log('\n结果: ' + pass + ' 通过 / ' + fail + ' 失败');
process.exit(fail ? 1 : 0);
