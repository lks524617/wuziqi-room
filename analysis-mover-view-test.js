/* 拆棋页「落子方视角」回归测试
   用户口径：每一手显示的是「下这手那一方」的胜率。
   - 引擎 WINRATE/EVAL 是「轮到方（下一手）」视角；最后一手落子方与轮到方相反。
   - 因此落子方胜率 = 1 - 引擎原始胜率，落子方分数 = -引擎原始分数。
   关键复现：黑1白1（2手），引擎 0.95（轮黑胜率）→ 旧代码显示黑95%（错），
   新代码必须显示白方 5%（最后一手是白棋下的）。
*/
const fs = require('fs');
const vm = require('vm');
const path = require('path');
const app = fs.readFileSync(path.join(__dirname, 'app.js'), 'utf8');
const html = fs.readFileSync(path.join(__dirname, 'index.html'), 'utf8');

let pass = 0, fail = 0;
function check(name, cond, detail) {
  if (cond) { pass++; console.log('PASS ' + name); }
  else { fail++; console.log('FAIL ' + name + (detail ? ' — ' + detail : '')); }
}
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
const src = ['anScoreLabel', 'anNegScore', 'anMoverName', 'anMoverLabel',
  'anViewWin', 'anViewWinText', 'anViewScore'].map(grab).join('\n');
function ctxWith(moveCount) {
  const sandbox = { anMoves: new Array(moveCount).fill({}), Math };
  vm.createContext(sandbox);
  vm.runInContext(src, sandbox);
  return sandbox;
}

console.log('=== 1) 落子方判定 ===');
{
  check('0手 → 轮黑（无落子方）', ctxWith(0).anMoverName() === '黑');
  check('1手 → 最后一手黑', ctxWith(1).anMoverName() === '黑');
  check('2手 → 最后一手白', ctxWith(2).anMoverName() === '白');
  check('3手 → 最后一手黑', ctxWith(3).anMoverName() === '黑');
  check('2手标注含「第 2 手 · 白方视角」', ctxWith(2).anMoverLabel() === '第 2 手 · 白方视角', ctxWith(2).anMoverLabel());
}

console.log('\n=== 2) 落子方胜率 = 1 - 引擎原始（核心 bug 复现）===');
{
  // 2手（最后一手白），引擎 0.95 是轮黑胜率 → 白方 5%
  const c2 = ctxWith(2);
  const w2 = vm.runInContext('anViewWin(0.95)', c2);
  check('★2手 引擎0.95 → 落子方(白) 5%（旧代码错显黑95%）',
    Math.abs(w2 - 0.05) < 1e-9, String(w2));
  check('★2手 落子方胜率文案 = 5%', vm.runInContext('anViewWinText(0.95)', c2) === '5%',
    vm.runInContext('anViewWinText(0.95)', c2));
  // 1手（最后一手黑），引擎 0.03 是轮白胜率 → 黑方 97%
  const c1 = ctxWith(1);
  const w1 = vm.runInContext('anViewWin(0.03)', c1);
  check('1手 引擎0.03 → 落子方(黑) 97%', Math.abs(w1 - 0.97) < 1e-9, String(w1));
  // 空盘：退回引擎原始值（轮黑=黑视角）
  check('0手 引擎0.95 → 0.95（空盘无落子方，用原始值）',
    Math.abs(vm.runInContext('anViewWin(0.95)', ctxWith(0)) - 0.95) < 1e-9);
  check('null → 显示 —', vm.runInContext('anViewWinText(null)', c2) === '—');
}

console.log('\n=== 3) 落子方分数 = -引擎原始，与胜率同向 ===');
{
  const c2 = ctxWith(2);
  // 2手轮黑，引擎 EVAL +390（黑优）→ 白方视角 -390（白劣），与白5%同向
  check('2手 EVAL +390 → 落子方(白)分数 -390',
    vm.runInContext("anViewScore('390')", c2) === '-390',
    vm.runInContext("anViewScore('390')", c2));
  // 杀棋符号翻转
  check('2手 +M3 → -M3', vm.runInContext("anViewScore('+M3')", c2) === '-M3',
    vm.runInContext("anViewScore('+M3')", c2));
  const c1 = ctxWith(1);
  check('1手 EVAL -353（轮白劣=黑优）→ 落子方(黑) +353',
    vm.runInContext("anViewScore('-353')", c1) === '+353',
    vm.runInContext("anViewScore('-353')", c1));
}

console.log('\n=== 4) 显示层接线（大卡=落子方视角；候选=轮到方视角，不翻转）===');
{
  check('大卡胜率走 anViewWin', /an-eval-big[\s\S]{0,120}anViewWin/.test(app) ||
    /vWin = anStats \? anViewWin/.test(app) ||
    /vWin = anStats \? \(inFocus \? anFocusWin\(anStats\.win\) : anViewWin\(anStats\.win\)\)/.test(app));
  check('大卡分数走 anViewScore', /an-eval-score[\s\S]{0,160}anViewScore\(anStats\.eval\)/.test(app));
  // ★ 候选圈/路线/选中变化必须走「轮到方」口径（anCandWin），否则黑1手后白的候选还显示 94%
  check('候选圈数字走 anCandWin（不再翻转）', /const pctTxt = anCandWinText\(c\.win\)/.test(app));
  check('候选圈配色走 anCandBlackWin', /anHeatColor\(anCandBlackWin\(c\.win\)\)/.test(app));
  check('候选圈评分用引擎原始 eval', /const scoreTxt = anScoreLabel\(c\.eval\)/.test(app));
  check('分析路线候选走 anCandWinText', /const pct = anCandWinText\(c\.win\)/.test(app));
  check('扫描点走 anCandWinText', /const pctLabel = anCandWinText\(p\.win\)/.test(app));
  check('选中变化标注「轮到X方」', /轮到' \+ anToMoveName\(\) \+ '方/.test(app));
  check('候选圈数字字号已缩小（≤ .27 格）', /cell \* \(compact \? \.27 : \.25\)/.test(app));
  check('手机端大数字 ≥ 40px', /an-eval-big\{font-size:4[0-9]px|b#an-eval-big\{font-size:4[0-9]px/.test(
    fs.readFileSync(path.join(__dirname, 'mobile.css'), 'utf8')));
  check('评估卡标题声明落子方视角', /anMoverLabel\(\)/.test(app));
}

console.log('\n=== 5) 旧实现复现（证明测试能抓到旧 bug）===');
{
  // 旧口径：anBlackWin 在2手返回 w（黑95%），不是落子方5%
  const oldGrab = app.slice(app.indexOf('function anBlackWin('), app.indexOf('function anWinText('));
  const sandbox = { anMoves: new Array(2).fill({}), Math };
  vm.createContext(sandbox); vm.runInContext(oldGrab, sandbox);
  const oldVal = vm.runInContext('anBlackWin(0.95)', sandbox);
  check('旧实现 2手0.95 → 0.95（黑方视角，正是被用户否掉的值）',
    Math.abs(oldVal - 0.95) < 1e-9, String(oldVal));
  check('新旧口径确实不同（新=0.05，旧=0.95）',
    Math.abs(oldVal - vm.runInContext('anViewWin(0.95)', ctxWith(2))) > 0.5);
}

console.log('\n=== 6) HTML 文案口径一致 ===');
{
  check('评估卡标题去掉「黑方绝对胜率」', !/id="an-eval-side">黑方绝对胜率/.test(html));
  check('分析路线标注轮到方视角', /id="an-cand-meta">轮到方视角/.test(html));
  check('棋盘提示声明圈内=轮到方落在这里的胜率', /圈内数字=轮到方落在这里的胜率/.test(html));
}

console.log('\n结果: ' + pass + ' 通过 / ' + fail + ' 失败');
process.exit(fail ? 1 : 0);
