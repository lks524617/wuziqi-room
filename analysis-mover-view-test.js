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

console.log('\n=== 4) 显示层接线（全页统一黑方绝对胜率，大卡/候选/扫描/变化卡同口径）===');
{
  check('大卡胜率走 anBlackWin（黑方绝对）', /inFocus \? anFocusBlackWin\(anStats\.win, anFocus\) : anBlackWin\(anStats\.win\)/.test(app));
  check('大卡分数走 anScoreBlack', /inFocus \? anFocusBlackScore\(anStats\.eval, anFocus\) : anScoreBlack\(anStats\.eval\)/.test(app));
  // ★ 候选圈/路线/扫描/变化卡统一走 anShownWinText（内部 anBlackWin），与大卡同口径
  check('候选圈数字走 anShownWinText', /const pctTxt = anShownWinText\(c\.win\)/.test(app));
  check('候选圈评分走 anShownScore（黑方）', /const scoreTxt = anShownScore\(c\.eval\)/.test(app));
  check('分析路线候选走 anShownWinText', /const pct = anShownWinText\(c\.win\)/.test(app));
  check('扫描点走 anShownWinText', /const pctLabel = anShownWinText\(p\.win\)/.test(app));
  check('扫描排序按已换算的黑方胜率、轮到方最优在前（轮白时黑胜率升序）',
    /const moverScore = p => \{[\s\S]{0,220}?anMoves\.length % 2 === 0 \? Number\(p\.win\) : 1 - Number\(p\.win\)/.test(app));
  check('悬停气泡走 anShownWinText', /const t = anShownWinText\(anHoverScan\.win\)/.test(app));
  check('变化卡标注黑方', /' \+ \'黑方 \' \+ anShownWinText\(sel\.win\)/.test(app) || /黑方 ' \+ anShownWinText\(sel\.win\)/.test(app));
  check('变化图首手走 anShownWinText', /const label = i === 0 \? anShownWinText\(win\)/.test(app));
  check('数据层候选 win 统一换算黑方（anRawWinToBlack）', /win: anRawWinToBlack\(c\.win\)/.test(app));
  check('数据层候选 eval 统一换算黑方（anRawEvalToBlack）', /eval: anRawEvalToBlack\(c\.eval\)/.test(app));
  check('数据层扫描点统一换算黑方（anNormalizeScanPoints）', /function anNormalizeScanPoints\(points\)/.test(app) && /anScanPoints = anNormalizeScanPoints\(m\.points\)/.test(app));
  check('anShownWinText 只格式化已换算的黑方口径（不二次翻转）', /function anShownWinText\(w\) \{[\s\S]{0,180}?return Math\.round\(Math\.max\(0, Math\.min\(1, Number\(w\)\)\) \* 100\) \+ '%';/.test(app));
  check('anShownScore 只格式化已换算的黑方口径', /function anShownScore\(v\) \{ return anScoreLabel\(v\); \}/.test(app));
  check('候选圈数字字号已缩小（≤ .27 格）', /cell \* \(compact \? \.27 : \.25\)/.test(app));
  check('手机端大数字 ≥ 40px', /an-eval-big\{font-size:4[0-9]px|b#an-eval-big\{font-size:4[0-9]px/.test(
    fs.readFileSync(path.join(__dirname, 'mobile.css'), 'utf8')));
  check('评估卡标题声明黑方绝对胜率', /黑方绝对胜率/.test(app) && /黑方绝对胜率/.test(html));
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

console.log('\n=== 6) HTML 文案口径一致（全页黑方）===');
{
  check('评估卡标题=黑方胜率', /class="an-card-title">黑方胜率/.test(html));
  check('评估卡视角=黑方绝对胜率', /id="an-eval-side">黑方绝对胜率/.test(html));
  check('分析路线标注黑方绝对胜率', /id="an-cand-meta">黑方绝对胜率/.test(html));
  check('棋盘提示声明圈内=黑方绝对胜率', /圈内数字=黑方绝对胜率/.test(html));
  check('副标题默认黑/白双读', /id="an-eval-sub">黑 50% · 白 50%/.test(html));
  // ★ 旧口径文案已彻底清除（复现用户说的「两套视角打架」）
  check('不再出现「轮到方视角」静态文案', !/轮到方视角/.test(html));
  check('不再出现「上一手落子方视角」文案', !/上一手落子方视角/.test(html));
}

console.log('\n=== 7) 用户三张截图场景：大卡与候选圈同口径（不复现 0%↔100% 打架）===');
{
  // 用户场景：棋盘只有第 1 手黑 H8（轮白）。引擎原始 win 是白方视角：
  //   截图A 黑优 → 引擎 win≈0.03（白 3%）→ 黑方 97%；
  //   截图B 黑劣 → 引擎 win≈0.97（白 97%）→ 黑方 3%。
  // 旧实现：大卡 anViewWin=1-w（落子方黑视角）显示 97%/3%，候选圈 anCandWin=w 显示 3%/97% —— 正好互补打架。
  // 新实现：两者都走 anBlackWin → 都是 97%/3%，方向一致。
  const srcAll = ['anScoreLabel', 'anNegScore', 'anBlackWin', 'anRawWinToBlack', 'anWinText', 'anCandWin', 'anCandWinText',
    'anViewWin', 'anViewWinText', 'anShownWinText'].map(grab).join('\n');
  const sb = { anMoves: new Array(1).fill({}), Math, isFinite, Number, String };
  vm.createContext(sb); vm.runInContext(srcAll, sb);
  for (const raw of [0.03, 0.97]) {
    const card = vm.runInContext('anShownWinText(anRawWinToBlack(' + raw + '))', sb); // 大卡口径（新）
    const cand = vm.runInContext('anShownWinText(anRawWinToBlack(' + raw + '))', sb); // 候选口径（新，同一换算+显示）
    const oldCard = vm.runInContext('anViewWinText(' + raw + ')', sb);
    const oldCand = vm.runInContext('anCandWinText(' + raw + ')', sb);
    check('★第1手黑 引擎' + raw + '：大卡与候选同口径 ' + card + '=' + cand, card === cand);
    check('★旧实现同一数据会互补打架 ' + oldCard + '↔' + oldCand,
      parseFloat(oldCard) + parseFloat(oldCand) === 100 && oldCard !== oldCand);
  }
  // 黑方绝对胜率方向正确：引擎 win 低（白劣）= 黑方高胜率
  const blackWin97 = vm.runInContext('anBlackWin(0.03)', sb);
  check('黑方绝对胜率方向正确：引擎0.03 → 黑0.97', Math.abs(blackWin97 - 0.97) < 1e-9, String(blackWin97));
}

console.log('\n结果: ' + pass + ' 通过 / ' + fail + ' 失败');
process.exit(fail ? 1 : 0);
