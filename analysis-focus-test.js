/* 「只分析此点」单点深算 + 滚轮循环 回归测试
   1) anAnalyzeFocus：把选定点作为假设首手追加到引擎 moves、count=1 集中算力，
      不改 anMoves（不落子）、可选择候选范围外任意空点、mode='focus'。
   2) anFocusCandsFrom：把引擎对方视角候选合成焦点变化线（pv 首点＝焦点手、
      win 翻回焦点手方视角、分数取反）。
   3) anFocusWin 视角翻转 + anClearFocus 退出焦点（落子/悔棋/重开汇聚到 anStopAnalysis）。
   4) 滚轮循环：末手下滚回第 1 手、命中候选一律 preventDefault 不下拉页面。
   5) 旧 bug 复现：旧实现命中候选只锁定变化（引擎仍全盘算）、非候选点直接 anInsertStone 落子。
   末尾打印「通过 N 项，失败 0 项」。 */
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const appSrc = fs.readFileSync(path.join(__dirname, 'app.js'), 'utf8');
const version = JSON.parse(fs.readFileSync(path.join(__dirname, 'version.json'), 'utf8'));

let pass = 0, fail = 0;
function check(name, cond, detail) {
  if (cond) { pass++; console.log('PASS ' + name); }
  else { fail++; console.log('FAIL ' + name + (detail ? ' — ' + detail : '')); }
}
function grab(name, src) {
  const start = src.indexOf('function ' + name + '(');
  if (start < 0) throw new Error('not found: ' + name);
  let i = src.indexOf('{', start), depth = 0;
  for (; i < src.length; i++) {
    if (src[i] === '{') depth++;
    else if (src[i] === '}') { depth--; if (depth === 0) { i++; break; } }
  }
  return src.slice(start, i);
}

console.log('=== 1. anAnalyzeFocus 运行时（假设首手 + count=1 + 不落子）===');
{
  const movesSeed = [{ x: 7, y: 7, color: 1 }];
  let posted = null, toasts = [], stopped = 0, rendered = 0, pvRendered = 0;
  const sb = {
    N: 15, G: { E: 0, coord: (x, y) => String.fromCharCode(65 + x) + (15 - y) },
    anMoves: movesSeed.slice(),
    anBoard: () => { const b = new Array(225).fill(0); movesSeed.forEach(m => b[m.y * 15 + m.x] = m.color); return b; },
    anEnsureEngineThen: cb => cb(),
    insightWorker: { postMessage: m => { posted = m; } }, insightBooted: true,
    anStopAnalysis: () => { stopped++; },
    anNextColor: () => 2, anRuleId: () => 0, anOptions: () => ({}),
    anCands: [{ win: .5 }], anStats: {}, anScanPoints: [{}], anSelCand: 3,
    anFirstFrameShown: true, anLastPaintAt: 999, anRunning: false,
    anClearHover: () => {}, insightToken: 41,
    anRender: () => { rendered++; }, renderAnPV: () => { pvRendered++; },
    anDiag: () => {}, toast: t => toasts.push(t)
  };
  vm.createContext(sb);
  vm.runInContext(grab('anAnalyzeFocus', appSrc), sb);
  const before = JSON.stringify(sb.anMoves);

  // 选一个候选范围外的空点 H10 (x=7,y=5)，不在任何候选里
  sb.anAnalyzeFocus(7, 5);

  check('发出 analyze 命令', !!posted && posted.cmd === 'analyze');
  check('mode=focus（单点深算）', posted && posted.mode === 'focus');
  check('count=1（全部算力集中一条线）', posted && posted.count === 1);
  check('焦点手作为假设首手追加到 moves 末尾',
    posted && posted.moves.length === 2 && posted.moves[1].x === 7 && posted.moves[1].y === 5 && posted.moves[1].color === 2,
    posted ? JSON.stringify(posted.moves) : 'no post');
  check('原有 moves 原样保留', posted && posted.moves[0].x === 7 && posted.moves[0].y === 7);
  check('真实手序 anMoves 未被修改（不落子）', JSON.stringify(sb.anMoves) === before, sb.anMoves.length + ' 手');
  check('先停掉全盘分析让出算力', stopped === 1);
  check('进入 focus 模式且 anRunning=true', sb.anMode === 'focus' && sb.anRunning === true);
  check('anFocus 记录焦点手', sb.anFocus && sb.anFocus.x === 7 && sb.anFocus.y === 5 && sb.anFocus.color === 2);
  check('清空旧候选/扫描点', sb.anCands.length === 0 && sb.anStats === null && sb.anScanPoints.length === 0 && sb.anSelCand === 0);
  check('token 已递增（作废旧帧）', posted && posted.token === 42, posted ? String(posted.token) : '-');
  check('重绘棋盘与变化卡', rendered === 1 && pvRendered === 1);
  check('toast 说明不进棋谱', toasts.some(t => /不进棋谱|假设落子/.test(t)));

  // 已有子的点拒绝
  posted = null; toasts = [];
  sb.anAnalyzeFocus(7, 7); // (7,7) 已有黑子
  check('已有子的点不发起分析', posted === null);
  check('已有子的点给出提示', toasts.some(t => /已有棋子/.test(t)));
  // 越界点拒绝
  posted = null;
  sb.anAnalyzeFocus(-1, 0);
  check('越界点不发起分析', posted === null);
}

console.log('=== 2. anFocusCandsFrom 运行时（对方视角→黑方绝对胜率）===');
{
  const W = 2, B = 1;
  const sb = {
    W, B, Math, isFinite, Number, parseFloat, String, RegExp,
    anScoreLabel: v => {
      const s = String(v == null ? '' : v).trim();
      if (!s) return '';
      const mate = /^([+-]?)M(\d+)$/i.exec(s.replace(/\s+/g, ''));
      if (mate) return (mate[1] === '-' ? '-M' : '+M') + mate[2];
      const n = parseFloat(s);
      return isFinite(n) ? (n > 0 ? '+' : '') + String(Math.round(n)) : '';
    },
    anNegScore: raw => {
      const s = String(raw == null ? '' : raw).trim();
      if (!s) return '';
      const mate = /^([+-]?)M(\d+)$/i.exec(s.replace(/\s+/g, ''));
      if (mate) return (mate[1] === '-' ? '+M' : '-M') + mate[2];
      const n = parseFloat(s);
      return isFinite(n) ? String(-n) : '';
    }
  };
  vm.createContext(sb);
  vm.runInContext([grab('anFocusCandsFrom', appSrc), grab('anFocusWin', appSrc),
    grab('anFocusBlackWin', appSrc), grab('anFocusBlackScore', appSrc)].join('\n'), sb);

  // 引擎：焦点手(H10)已落，轮到对方。对方候选 win=0.95（对方视角）、eval='+326'、pv 对方应手 G10...
  // 焦点手 color=2(白) → 对方是黑 → win 0.95 就是黑方胜率；分数 +326 就是黑方分数。
  const raw = [{ win: 0.95, eval: '+326', depth: 18, nodes: 1234, nps: 999,
    pv: [{x:6,y:5},{x:7,y:6},{x:6,y:6}] }];
  const out = sb.anFocusCandsFrom(raw, { x: 7, y: 5, color: W });
  check('合成一条焦点候选', out.length === 1 && out[0].focus === true);
  check('pv 首点是焦点手', out[0].pv[0].x === 7 && out[0].pv[0].y === 5, JSON.stringify(out[0].pv[0]));
  check('pv 保留对方应手序列', out[0].pv.length === 4 && out[0].pv[1].x === 6 && out[0].pv[1].y === 5);
  check('★焦点手白：黑方胜率=引擎原始 0.95（统一黑方口径）', Math.abs(out[0].win - 0.95) < 1e-9, String(out[0].win));
  check('★焦点手白：黑方分数=引擎原始 +326', out[0].eval === '+326', out[0].eval);
  check('深度/节点保留', out[0].depth === 18 && out[0].nodes === 1234);
  // 焦点手黑：对方是白 → 黑方胜率 = 1-0.3 = 0.7，分数取反。
  const rawB = [{ win: 0.3, eval: '-50', pv: [{x:7,y:5},{x:8,y:5}] }];
  const outB = sb.anFocusCandsFrom(rawB, { x: 7, y: 5, color: B });
  check('★焦点手黑：黑方胜率=1-win=0.7', Math.abs(outB[0].win - 0.7) < 1e-9, String(outB[0].win));
  check('★焦点手黑：黑方分数=50（取反）', outB[0].eval === '50', outB[0].eval);
  // pv 里若引擎重复给焦点手，去重
  const raw2 = [{ win: 0.3, eval: '-50', pv: [{x:7,y:5},{x:8,y:5}] }];
  const out2 = sb.anFocusCandsFrom(raw2, { x: 7, y: 5, color: B });
  check('pv 中重复的焦点手被去掉', out2[0].pv.filter(p => p.x === 7 && p.y === 5).length === 1);
  // 无焦点时原样返回（普通分析不受影响）
  const raw3 = [{ win: 0.4, pv: [{x:1,y:1}] }];
  check('无焦点时原样返回候选', sb.anFocusCandsFrom(raw3, null) === raw3);
  check('空候选时返回空数组', sb.anFocusCandsFrom([], { x: 1, y: 1 }).length === 0);
  // anFocusWin 视角翻转
  check('anFocusWin 0.95→0.05', Math.abs(sb.anFocusWin(0.95) - 0.05) < 1e-9);
  check('anFocusWin 0.2→0.8', Math.abs(sb.anFocusWin(0.2) - 0.8) < 1e-9);
  check('anFocusWin null→null', sb.anFocusWin(null) === null);
}

console.log('=== 3. anClearFocus 退出焦点（汇聚到 anStopAnalysis）===');
{
  const sb = { anMode: 'focus', anFocus: { x: 1, y: 1 } };
  vm.createContext(sb);
  vm.runInContext(grab('anClearFocus', appSrc), sb);
  sb.anClearFocus();
  check('清焦点后置空 anFocus', sb.anFocus === null);
  check('模式从 focus 回到 analysis', sb.anMode === 'analysis');
  // anStopAnalysis 里确实调用 anClearFocus
  check('anStopAnalysis 调用 anClearFocus', /function anStopAnalysis\(\)[\s\S]{0,200}anClearFocus\(\)/.test(appSrc));
  // 落子/插入/悔棋/重做/重开都调用 anStopAnalysis
  for (const fn of ['anPlace', 'anInsertStone', 'anUndo', 'anRedoMove', 'anRestart']) {
    const body = grab(fn, appSrc);
    check(fn + ' 经 anStopAnalysis 退出焦点', /anStopAnalysis\(\)/.test(body));
  }
}

console.log('=== 4. 滚轮循环 + 不下拉页面 ===');
{
  const pv3 = [{x:7,y:7},{x:7,y:8},{x:8,y:8}];
  const sb = { anHoverCand: 0, anHoverStep: 1, anCands: [{ pv: pv3 }] };
  vm.createContext(sb);
  vm.runInContext(grab('anStepHover', appSrc), sb);
  sb.anHoverStep = 3;
  check('末手继续下滚循环回第1手', sb.anStepHover(120) === true && sb.anHoverStep === 1);
  check('第1手继续上滚循环回末手', sb.anStepHover(-120) === true && sb.anHoverStep === 3);
  // wheel 回调：命中候选一律 preventDefault
  const m = appSrc.match(/canvas\.addEventListener\((.wheel.),\s*e => \{([\s\S]*?)\n      \}, \{ passive: false \}\)/);
  check('抽出 wheel 回调体', !!m);
  if (m) {
    const body = m[2];
    let prevented = false;
    const wsb = { anHoverCand: 0, anStepHover: () => false, anDraw: () => {}, renderAnPV: () => {},
      e: { deltaY: 120, preventDefault: () => { prevented = true; } } };
    vm.createContext(wsb);
    vm.runInContext('(function(e){' + body + '})', wsb)(wsb.e);
    check('命中候选即使边界也拦截滚动（不下拉页面）', prevented === true);
    prevented = false; wsb.anHoverCand = -1;
    vm.runInContext('(function(e){' + body + '})', wsb)(wsb.e);
    check('未命中候选放行页面滚动', prevented === false);
  }
}

console.log('=== 5. 主分发按键模式分流 ===');
check('回包按 anMode===focus 分流到 anFocusCandsFrom（普通候选入层换算黑方）',
  /anCands = \(anMode === 'focus'\)[\s\S]{0,120}?anFocusCandsFrom\(rawCands, anFocus\)[\s\S]{0,120}?rawCands\.map\(c => Object\.assign\(\{\}, c, \{\s*win: anRawWinToBlack\(c\.win\)/.test(appSrc));
check('STOP 收尾保留 focus 模式', /if \(anMode !== 'focus'\) anMode = 'analysis'/.test(appSrc));
check('菜单「只分析此点」调用 anAnalyzeFocus', /if \(act === 'analyze-here'\)[\s\S]{0,180}anAnalyzeFocus\(p\.x, p\.y\)/.test(appSrc));
check('analyze-here 提示改为算力集中此点', /label: '只分析此点', hint: '算力集中此点'/.test(appSrc));

console.log('=== 6. 旧 bug 复现 ===');
{
  // 旧实现：命中候选只锁定变化图（引擎仍 YXNBEST 5 全盘算），不发起单点深算
  const oldAnalyzeHere = new Function('p','anCands','anSelCand',
    'let hit=-1; for(let i=0;i<anCands.length;i++){const q=anCands[i].pv&&anCands[i].pv[0];if(q&&q.x===p.x&&q.y===p.y){hit=i;break;}}' +
    'if(hit>=0){anSelCand=hit;return "locked";} return "place";');
  let sel = 0;
  const r = oldAnalyzeHere({x:7,y:7}, [{pv:[{x:7,y:7}]}], sel);
  check('旧实现命中候选只是锁定、不集中算力（复现 bug）', r === 'locked');
  sel = 0;
  const r2 = oldAnalyzeHere({x:3,y:3}, [{pv:[{x:7,y:7}]}], sel);
  check('旧实现非候选点返回落子分支（复现「不在选点范围就落子」bug）', r2 === 'place');
  // 新实现：一律走 anAnalyzeFocus，不落子
  check('新实现 analyze-here 不调用 anInsertStone',
    !/if \(act === 'analyze-here'\)[\s\S]{0,200}anInsertStone/.test(appSrc));
}

console.log('=== 7. 版本一致 ===');
const appBuild = (appSrc.match(/const QJ_BUILD = '([^']+)'/) || [])[1];
const html = fs.readFileSync(path.join(__dirname, 'index.html'), 'utf8');
const htmlBuild = (html.match(/var BUILD = '([^']+)'/) || [])[1];
check('app.js QJ_BUILD = version.build', appBuild === version.build, appBuild + ' vs ' + version.build);
check('index.html BUILD = version.build', htmlBuild === version.build, htmlBuild + ' vs ' + version.build);
check('index app.js?v 一致', new RegExp('app\\.js\\?v=' + version.resources['app.js']).test(html));
check('app.js 版本三处一致（index.html 引用 == version.json）', (() => {
  const html = fs.readFileSync(path.join(__dirname, 'index.html'), 'utf8');
  const mv = /app[.]js[?]v=(\d+)/.exec(html);
  return mv && mv[1] === version.resources['app.js'];
})());

console.log('');
console.log('通过 ' + pass + ' 项，失败 ' + fail + ' 项');
process.exit(fail ? 1 : 0);
