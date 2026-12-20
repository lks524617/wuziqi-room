/* 拆棋页「轮到方视角」胜率口径回归（2026-12-20 用户要求：
   白方落子/轮到白时不要显示黑方胜率，整页按轮到方显示——轮到白显示白方胜率与白方分数）。
   1) 轮到方判定（偶数手轮黑、奇数手轮白）
   2) 轮到白：大卡显示白方胜率/白方分数/白 X% · 黑 Y%；轮到黑同理
   3) 普通候选/扫描点保持引擎原生轮到方视角，不再换算成黑方；显示层只格式化不二次翻转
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

const src = ['anScoreLabel', 'anNegScore', 'anShownWinText', 'anShownScore', 'anSideName',
  'anToMoveName', 'anToMoveOther', 'anIsOpening', 'anFocusMoverWin', 'anFocusMoverScore'].map(grab).join('\n');
function ctxWith(moveCount) {
  const sandbox = { anMoves: new Array(moveCount).fill({}), B: 1, W: 2, Math, isFinite, Number, String, parseFloat, RegExp };
  vm.createContext(sandbox);
  vm.runInContext(src, sandbox);
  return sandbox;
}

console.log('=== 1) 轮到方判定 ===');
{
  check('0 手（空盘）轮黑', ctxWith(0).anToMoveName() === '黑' && ctxWith(0).anToMoveOther() === '白');
  check('1 手（黑 H8 后）轮白', ctxWith(1).anToMoveName() === '白' && ctxWith(1).anToMoveOther() === '黑');
  check('2 手轮黑', ctxWith(2).anToMoveName() === '黑' && ctxWith(2).anToMoveOther() === '白');
  check('3 手轮白', ctxWith(3).anToMoveName() === '白');
  check('anSideName 与 anToMoveName 一致', ctxWith(1).anSideName() === '白' && ctxWith(2).anSideName() === '黑');
  check('anIsOpening: 0~2 手算开局', ctxWith(0).anIsOpening() && ctxWith(2).anIsOpening());
  check('anIsOpening: 3 手起不算开局', !ctxWith(3).anIsOpening());
}

console.log('\n=== 2) 轮到白：白方胜率 + 白方分数同向（不显示黑方口径）===');
{
  // 用户截图场景：黑 H8 一子（1 手）轮白；引擎原始 WINRATE 0.32 / EVAL -151（均为白方视角）。
  const white = ctxWith(1);
  check('轮白：白方胜率 0.32 → 显示 32%（不是黑方 68%）',
    white.anShownWinText(0.32) === '32%', white.anShownWinText(0.32));
  check('轮白：白方分数 -151 保持负数（与白方 32% 同向，白劣）',
    white.anShownScore('-151') === '-151', white.anShownScore('-151'));
  check('轮白：杀棋分数 -M5 保持负号',
    white.anShownScore('-M5') === '-M5', white.anShownScore('-M5'));
  check('轮白：大卡副标题模板输出「白 32% · 黑 68%」',
    white.anToMoveName() + ' ' + white.anShownWinText(0.32) + ' · ' + white.anToMoveOther() + ' ' + white.anShownWinText(1 - 0.32) === '白 32% · 黑 68%',
    white.anToMoveName() + ' ' + white.anShownWinText(0.32) + ' · ' + white.anToMoveOther() + ' ' + white.anShownWinText(1 - 0.32));
  // 轮到黑（2 手）：引擎原始 WINRATE/EVAL 就是黑方视角。
  const black = ctxWith(2);
  check('轮黑：黑方胜率 0.85 → 显示 85%', black.anShownWinText(0.85) === '85%');
  check('轮黑：黑方分数 +353 保持正数', black.anShownScore('+353') === '+353');
  // 焦点模式：焦点手＝当前轮到方；引擎返回对手视角，翻回焦点手方。
  const fw = ctxWith(1);
  check('焦点手白：引擎对手(黑)视角 0.95 → 白方 5%', Math.abs(fw.anFocusMoverWin(0.95) - 0.05) < 1e-9);
  check('焦点手白：引擎对手(黑)分数 +326 → 白方 -326', fw.anFocusMoverScore('+326') === '-326', fw.anFocusMoverScore('+326'));
  const fb = ctxWith(0);
  check('焦点手黑：引擎对手(白)视角 0.3 → 黑方 70%', Math.abs(fb.anFocusMoverWin(0.3) - 0.7) < 1e-9);
  check('焦点手黑：引擎对手(白)分数 -50 → 黑方 +50', fb.anFocusMoverScore('-50') === '+50', fb.anFocusMoverScore('-50'));
  check('anFocusMoverWin null → null', fb.anFocusMoverWin(null) === null);
}

console.log('\n=== 3) 显示层接线与 HTML 文案（整页轮到方口径）===');
{
  check('评估卡标题动态写「轮到方胜率」（#an-eval-title）',
    /id="an-eval-title"/.test(html) && /titleEl\.textContent = mName \+ '方胜率'/.test(app));
  check('评估卡大数字普通局面直接用引擎原始 win（轮到方），焦点焦点手方取反',
    /inFocus \? anFocusMoverWin\(anStats\.win\) : Number\(anStats\.win\)/.test(app));
  check('评估卡分数普通局面原样显示，焦点取反',
    /inFocus \? anFocusMoverScore\(anStats\.eval\) : anShownScore\(anStats\.eval\)/.test(app));
  check('评估卡分数标注带当前方名（白方分数/黑方分数）',
    /score\.textContent = sc \? \(mName \+ '方分数 ' \+ sc\) : '分数 —'/.test(app));
  check('评估卡副标题先写轮到方（mName X% · otherName Y%）',
    /\(mName \+ ' ' \+ pct \+ '% · ' \+ otherName \+ ' ' \+ \(100 - pct\) \+ '%'/.test(app));
  check('评估卡角标写「轮到黑方/轮到白方」', /'轮到' \+ mName \+ '方'/.test(app));
  check('开局提示文案存在', /开局先手趋势，非真实胜负概率/.test(app));
  check('棋盘提示声明圈内=轮到方胜率', /圈内数字=轮到方胜率/.test(html));
  check('分析路线标注轮到方胜率', /id="an-cand-meta">轮到方胜率/.test(html));
  check('页面不再出现「黑方绝对胜率」', !/黑方绝对胜率/.test(app) && !/黑方绝对胜率/.test(html));
  check('不再有黑方绝对口径换算函数 anRawWinToBlack / anRawEvalToBlack',
    !/anRawWinToBlack|anRawEvalToBlack/.test(app));
  check('显示层 anShownWinText 只格式化当前视角胜率（不二次翻转）',
    /function anShownWinText\(w\) \{[\s\S]{0,180}?Math\.round\(Math\.max\(0, Math\.min\(1, Number\(w\)\)\) \* 100\) \+ '%';/.test(app));
  check('扫描点入数据层保持原始轮到方视角（不做黑白换算）',
    /function anNormalizeScanPoints\(points\) \{[\s\S]{0,420}?Math\.max\(0, Math\.min\(1, Number\(p\.win\)\)\)/.test(app) &&
    !/win: anRawWinToBlack/.test(app));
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
  check('结论：引擎口径是行棋方视角，可直接作为轮到方胜率显示', cases[0].win < 0.1 && cases[1].win > 0.9);
}

console.log('\n结果: ' + pass + ' 通过 / ' + fail + ' 失败');
process.exit(fail ? 1 : 0);