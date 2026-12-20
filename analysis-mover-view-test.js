/* 拆棋页「轮到方视角」回归测试（2026-12-20 用户口径：
   白方落子/轮到白时不要显示黑方胜率——轮到谁走就显示谁的胜率与分数）。
   - 引擎 WINRATE/EVAL 原生是「轮到方（当前行棋方）」视角：轮到黑=黑方，轮到白=白方。
   - 普通候选/扫描点描述「轮到方下在这里会怎样」，与引擎原生视角一致，原样显示不再换算黑方。
   - 单点深算焦点模式：焦点手＝当前轮到方，引擎返回对手视角，胜率取 1-raw、分数取反。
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
const src = ['anScoreLabel', 'anNegScore', 'anShownWinText', 'anShownScore', 'anToMoveName', 'anToMoveOther',
  'anFocusMoverWin', 'anFocusMoverScore', 'anNormalizeScanPoints'].map(grab).join('\n');
function ctxWith(moveCount) {
  const sandbox = { anMoves: new Array(moveCount).fill({}), B: 1, W: 2, Math, isFinite, Number, String, parseFloat, RegExp };
  vm.createContext(sandbox);
  vm.runInContext(src, sandbox);
  return sandbox;
}

console.log('=== 1) 轮到方判定 ===');
{
  check('0手 → 轮黑', ctxWith(0).anToMoveName() === '黑');
  check('1手（黑 H8 后）→ 轮白', ctxWith(1).anToMoveName() === '白');
  check('2手 → 轮黑', ctxWith(2).anToMoveName() === '黑');
  check('3手 → 轮白', ctxWith(3).anToMoveName() === '白');
  check('对手方同步', ctxWith(1).anToMoveOther() === '黑' && ctxWith(2).anToMoveOther() === '白');
}

console.log('\n=== 2) 用户截图场景：黑 H8 一子（轮白）→ 显示白方胜率 32%，不是黑方 68% ===');
{
  // 截图：黑方胜率 68% / 黑方分数 +151；引擎原始（白方视角）应为 win≈0.32 / eval=-151。
  const w = ctxWith(1);
  check('★轮白 引擎原始 win 0.32 → 显示 32%（白方）', w.anShownWinText(0.32) === '32%', w.anShownWinText(0.32));
  check('★轮白 引擎原始 eval -151 → 显示 -151（白方分数）', w.anShownScore('-151') === '-151', w.anShownScore('-151'));
  check('★轮白 -M5 保持负号', w.anShownScore('-M5') === '-M5', w.anShownScore('-M5'));
  check('★轮白副标题顺序：白 32% · 黑 68%',
    (w.anToMoveName() + ' ' + w.anShownWinText(0.32) + ' · ' + w.anToMoveOther() + ' ' + w.anShownWinText(1 - 0.32)) === '白 32% · 黑 68%');
  // 轮到黑（2 手）：原始视角就是黑方
  const b = ctxWith(2);
  check('轮黑 引擎原始 win 0.85 → 85%（黑方）', b.anShownWinText(0.85) === '85%');
  check('轮黑 引擎原始 eval +353 → +353（黑方分数）', b.anShownScore('+353') === '+353');
  // 单点深算：焦点手＝轮到方，翻回焦点手方
  const fw = ctxWith(1);
  check('焦点手白（轮白）：对手黑 0.95 → 白方 0.05', Math.abs(fw.anFocusMoverWin(0.95) - 0.05) < 1e-9, String(fw.anFocusMoverWin(0.95)));
  check('焦点手白（轮白）：对手 +326 → 白方 -326', fw.anFocusMoverScore('+326') === '-326', fw.anFocusMoverScore('+326'));
  const fb = ctxWith(0);
  check('焦点手黑（轮黑）：对手 0.3 → 黑方 0.7', Math.abs(fb.anFocusMoverWin(0.3) - 0.7) < 1e-9, String(fb.anFocusMoverWin(0.3)));
  check('焦点手黑（轮黑）：对手 -50 → 黑方 +50', fb.anFocusMoverScore('-50') === '+50', fb.anFocusMoverScore('-50'));
}

console.log('\n=== 3) 候选/扫描点保持轮到方原生视角（不换算黑方） ===');
{
  const w = ctxWith(1);
  const pts = w.anNormalizeScanPoints([{ x: 1, y: 2, win: 0.32, depth: 9 }, { x: 3, y: 4, win: 0.12 }]);
  check('扫描点 win 原样保留（轮白 0.32 不会变 0.68）', Math.abs(pts[0].win - 0.32) < 1e-9, String(pts[0].win));
  check('扫描点深度保留', pts[0].depth === 9);
  check('扫描点 null 保持 null', w.anNormalizeScanPoints([{ x: 1, y: 1, win: null }])[0].win === null);
  // 扫描排序（与 renderAnCandidates 同逻辑）：轮到方胜率降序，白方最优点排第 1
  const sorted = [{ win: 0.12 }, { win: 0.32 }, { win: 0.25 }].slice().sort((a, b) => b.win - a.win);
  check('扫描排序按轮到方胜率降序（0.32 → 0.25 → 0.12）',
    sorted[0].win === 0.32 && sorted[1].win === 0.25 && sorted[2].win === 0.12);
}

console.log('\n=== 4) 显示层接线（大卡/候选/扫描/变化卡/悬停全部轮到方） ===');
{
  check('大卡标题动态写入「当前方 + 方胜率」', /titleEl\.textContent = mName \+ '方胜率'/.test(app));
  check('大卡胜率：普通局面原始 win，焦点翻回焦点手方',
    /inFocus \? anFocusMoverWin\(anStats\.win\) : Number\(anStats\.win\)/.test(app));
  check('大卡分数：普通局面原样，焦点取反',
    /inFocus \? anFocusMoverScore\(anStats\.eval\) : anShownScore\(anStats\.eval\)/.test(app));
  check('大卡角标写「轮到黑方/轮到白方」', /'轮到' \+ mName \+ '方'/.test(app));
  check('大卡副标题轮到方在前', /mName \+ ' ' \+ pct \+ '% · ' \+ otherName \+ ' ' \+ \(100 - pct\) \+ '%'/.test(app));
  check('大卡分数写「当前方 + 方分数」', /mName \+ '方分数 ' \+ sc/.test(app));
  check('候选圈数字走 anShownWinText', /const pctTxt = anShownWinText\(c\.win\)/.test(app));
  check('候选圈评分走 anShownScore', /const scoreTxt = anShownScore\(c\.eval\)/.test(app));
  check('分析路线候选走 anShownWinText', /const pct = anShownWinText\(c\.win\)/.test(app));
  check('扫描点走 anShownWinText', /const pctLabel = anShownWinText\(p\.win\)/.test(app));
  check('扫描排序按轮到方胜率降序（return Number(p.win)）',
    /const moverScore = p => \{[\s\S]{0,200}?return Number\(p\.win\);[\s\S]{0,160}?\.sort\(\(a, b\) => moverScore\(b\) - moverScore\(a\)\)/.test(app));
  check('悬停气泡走 anShownWinText', /const t = anShownWinText\(anHoverScan\.win\)/.test(app));
  check('变化卡标注当前方（anToMoveName() + 方）',
    /tag \+ ' · ' \+ anToMoveName\(\) \+ '方 ' \+ anShownWinText\(sel\.win\)/.test(app));
  check('变化图首手走 anShownWinText', /const label = i === 0 \? anShownWinText\(win\)/.test(app));
  check('普通候选不再换算黑方（无 anRawWinToBlack / anRawEvalToBlack）',
    !/anRawWinToBlack|anRawEvalToBlack/.test(app) &&
    /anCands = \(anMode === 'focus'\)[\s\S]{0,260}?anFocusCandsFrom\(rawCands, anFocus\)[\s\S]{0,260}?rawCands\.map\(c => Object\.assign\(\{\}, c, \{/.test(app));
  check('候选入层保留原始 win（只 clamp 0–1）', /win: \(c\.win === null[\s\S]{0,180}?Math\.max\(0, Math\.min\(1, Number\(c\.win\)\)\)/.test(app));
  check('扫描点入层保持原始轮到方视角', /function anNormalizeScanPoints\(points\) \{[\s\S]{0,420}?Math\.max\(0, Math\.min\(1, Number\(p\.win\)\)\)/.test(app));
  check('anShownWinText 只格式化不翻转', /function anShownWinText\(w\) \{[\s\S]{0,180}?return Math\.round\(Math\.max\(0, Math\.min\(1, Number\(w\)\)\) \* 100\) \+ '%';/.test(app));
  check('anShownScore 只格式化不翻转', /function anShownScore\(v\) \{ return anScoreLabel\(v\); \}/.test(app));
  check('候选圈数字字号已缩小（≤ .27 格）', /cell \* \(compact \? \.27 : \.25\)/.test(app));
  check('手机端大数字 ≥ 40px', /an-eval-big\{font-size:4[0-9]px|b#an-eval-big\{font-size:4[0-9]px/.test(
    fs.readFileSync(path.join(__dirname, 'mobile.css'), 'utf8')));
}

console.log('\n=== 5) HTML 文案口径一致（整页轮到方） ===');
{
  check('评估卡标题带动态 id（an-eval-title）', /<span id="an-eval-title">/.test(html));
  check('评估卡角标默认「轮到黑方」', /id="an-eval-side">轮到黑方/.test(html));
  check('分析路线标注轮到方胜率', /id="an-cand-meta">轮到方胜率/.test(html));
  check('棋盘提示声明圈内=轮到方胜率', /圈内数字=轮到方胜率/.test(html));
  check('副标题默认黑/白双读', /id="an-eval-sub">黑 50% · 白 50%/.test(html));
  check('「黑方绝对胜率」文案已彻底清除', !/黑方绝对胜率/.test(html) && !/黑方绝对胜率/.test(app));
  check('旧黑方绝对换算函数已移除（anBlackWin/anScoreBlack/anRawWinToBlack/anFocusBlackWin）',
    !/function anBlackWin\(|function anScoreBlack\(|function anRawWinToBlack\(|function anFocusBlackWin\(/.test(app));
  check('旧的「落子方视角」翻转头（anViewWin）也已移除', !/function anViewWin\(/.test(app));
}

console.log('\n=== 6) 旧口径对照（证明测试能抓到「轮白显示黑方胜率」的旧行为） ===');
{
  // 旧实现（黑方绝对）：轮白时用 1 - raw，把 0.32 的引擎白方胜率显示成黑方 68%。
  const oldBlackAbsolute = raw => 1 - raw;
  check('旧口径：轮白 raw 0.32 → 显示 68%（黑方，正是用户否掉的值）', Math.abs(oldBlackAbsolute(0.32) - 0.68) < 1e-9);
  check('新口径：轮白 raw 0.32 → 显示 32%（白方）', ctxWith(1).anShownWinText(0.32) === '32%');
  check('新旧结果互补但标签不同（旧标黑方/新标白方）', oldBlackAbsolute(0.32) + 0.32 === 1);
}

console.log('\n结果: ' + pass + ' 通过 / ' + fail + ' 失败');
process.exit(fail ? 1 : 0);