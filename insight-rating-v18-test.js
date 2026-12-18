/* 复盘评级 v18 回归：
   1) 一选与实战必须来自落子前同一轮多候选，不能跨局面取胜率（旧版把推荐手自己判 100% 损失）
   2) 实战手在候选内时排名/好手判定恢复正确（旧版前几手常误落「良」）
   3) 时间档必须跑满每手预算，不能第一个浅层 PV DONE 就结算（短思考时间胜率乱跳）
   4) 版本与资源引用一致
*/
const fs = require('fs');
const vm = require('vm');
const appSrc = fs.readFileSync(__dirname + '/app.js', 'utf8');
const workerSrc = fs.readFileSync(__dirname + '/insight-worker.js', 'utf8');
const htmlSrc = fs.readFileSync(__dirname + '/index.html', 'utf8');
const ver = JSON.parse(fs.readFileSync(__dirname + '/version.json', 'utf8'));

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

console.log('=== 同轮多候选评级 ===');
const ceSrc = grab('insightCandidateEval', appSrc);
const ceCtx = { Math, Number, Array, isFinite };
vm.createContext(ceCtx);
vm.runInContext(ceSrc, ceCtx);

// 报告第 28 手：白方 E9 是引擎一选，但下一局面独立搜索给出相反胜率。
const rowStar = {
  side: 2, blackWin: 0,
  cands: [
    { idx: 0, x: 4, y: 6, win: 1.0 },  // E9，引擎一选
    { idx: 1, x: 5, y: 7, win: 0.72 },
    { idx: 2, x: 2, y: 7, win: 0.61 }
  ]
};
const rowPlay = { side: 1, blackWin: 1.0 }; // 下一局面独立搜索翻转，旧版据此判败着
const e9 = { x: 4, y: 6 };
const fixed = ceCtx.insightCandidateEval(rowStar, rowPlay, e9, false);
check('实战手在候选内时直接取同轮候选胜率', fixed.source === 'multipv' && fixed.playedMoverWin === 1 && fixed.L === 0,
  JSON.stringify(fixed));
check('同轮候选给出真实排名（一选）', fixed.rank === 1 && fixed.candGap === 0.28);
check('一选与实战同为黑方视角时不自相矛盾', fixed.bestBlackWin === 0 && fixed.playedBlackWin === 0);

// 旧实现：上一行胜率当一选、下一行胜率当实战，必然得到 100% 损失。
function oldCrossRowLoss(star, play, isBlack) {
  const toMover = bw => isBlack ? bw : 1 - bw;
  return Math.max(0, toMover(star.blackWin) - toMover(play.blackWin));
}
check('旧实现复现：推荐手 E9 被判 100% 损失', oldCrossRowLoss(rowStar, rowPlay, false) === 1 && fixed.L === 0);

const early = ceCtx.insightCandidateEval({
  side: 1, blackWin: 0.62,
  cands: [{ idx: 0, x: 6, y: 8, win: 0.62 }, { idx: 1, x: 7, y: 7, win: 0.58 }]
}, { side: 2, blackWin: 0.62 }, { x: 6, y: 8 }, true);
check('前几手走出一选时排名=1且无明显损失', early.rank === 1 && early.L === 0 && early.candGap > 0.03,
  JSON.stringify(early));
const gradeCtx = { Math, effectiveLoss: L => L === null || L === undefined ? null : Math.max(0, L - 0.04) };
vm.createContext(gradeCtx);
vm.runInContext(grab('gradeMove', appSrc), gradeCtx);
const earlyGrade = gradeCtx.gradeMove(Object.assign({}, early, {
  forced: false, trivialWin: false, deadWater: false, flat: false, unique: true
}));
check('一选+实质候选差距应评为好手，不再是常规「良」', earlyGrade.key === 'excellent' || earlyGrade.key === 'great', JSON.stringify(earlyGrade));
check('旧实现复现：无 PV 且 best=null 时一选被漏判为 rank 99', (() => {
  const oldRank = (best, pv) => ((best && best.x === 6 && best.y === 8) || (pv[0] && pv[0].x === 6 && pv[0].y === 8)) ? 1 : 99;
  return oldRank(null, []) === 99 && early.rank === 1;
})());

const outside = ceCtx.insightCandidateEval(rowStar, { side: 1, blackWin: 0.3 }, { x: 0, y: 0 }, false);
check('实战手跌出候选才回退到落子后独立评估', outside.source === 'postmove' && outside.rank === null && outside.L > 0);

console.log('\n=== 时间档跑满预算 ===');
const waitBody = workerSrc.slice(workerSrc.indexOf('function waitForMove('), workerSrc.indexOf('function colorOfPly('));
function makeWait() {
  return new Function('setInterval', 'clearInterval', 'setTimeout', 'clearTimeout', 'Date', 'Math',
    'var lastWatchdogFired = false;\n' +
    'function parseLine(){ return {x:1,y:1}; }\n' +
    'function hasCompleteSearch(){ return true; }\n' +
    'function completeSearchBest(){ return null; }\n' +
    'function cmd(){}\n' + waitBody + '\nreturn waitForMove;')(
    setInterval, clearInterval, setTimeout, clearTimeout, Date, Math);
}
(async function () {
  const waitFull = makeWait();
  const t0 = Date.now();
  await waitFull(160, true, 5000, true);
  const fullMs = Date.now() - t0;
  check('时间档不会在第一个浅层迭代提前结算', fullMs >= 130, 'elapsed=' + fullMs + 'ms');

  const waitOld = makeWait();
  const t1 = Date.now();
  await waitOld(160, true, 5000, false);
  const oldMs = Date.now() - t1;
  check('旧实现第一个 PV DONE 就结算（复现短思考乱跳）', oldMs < 100, 'elapsed=' + oldMs + 'ms');
  check('纯节点档保留提前结算，评级档不会白等 watchdog', /waitFullBudget \? fullBudgetMs \+ 800 : safetyMs \+ 1200/.test(workerSrc));

  console.log('\n=== Worker 输出同轮候选 ===');
  const scanBlock = workerSrc.slice(workerSrc.indexOf('async function scan('), workerSrc.indexOf('function reportFault('));
  check('逐手扫描用 YXBOARD + YXNBEST', /var board = 'YXBOARD'/.test(scanBlock) && /cmd\('YXNBEST 8'\)/.test(scanBlock));
  check('行对象保存同轮候选', /cands: scanCands/.test(scanBlock) && /var scanCands = parseMultiPV\(\)/.test(scanBlock));
  check('parseMultiPV 带出完整变化图，不只首点', /cur\.pv = pv;[\s\S]{0,80}cur\.best = pv\[0\]/.test(workerSrc));
  check('app 使用同轮候选胜率计算 L', /insightCandidateEval\(rowStar, rowPlay, mv, isBlack\)/.test(appSrc)
    && /const L = ce\.L !== null \? ce\.L :/.test(appSrc));
  check('PDF 口径注明 v18 同轮候选', /评级口径 v18/.test(appSrc) && /同一轮 YXNBEST 多候选/.test(appSrc));

  console.log('\n=== 版本一致性 ===');
  // 版本号每次发版都会变，断言写成「与 version.json 一致」，不再硬编码某一版，
  // 否则每次升级都要回来改测试，反而失去一致性闸门的意义。
  check('构建号升级到 1200', /const QJ_BUILD = '2026\d{4}-\d{4}'/.test(appSrc) && ver.build === new RegExp("const QJ_BUILD = '([^']+)'").exec(appSrc)[1]);
  check('HTML 构建与资源版本同步', new RegExp("var BUILD = '" + ver.build + "'").test(htmlSrc) && new RegExp('app\\.js\\?v=' + ver.resources['app.js']).test(htmlSrc));
  check('worker 版本升级到 60', new RegExp('insight-worker\\.js\\?v=' + ver.resources['insight-worker.js']).test(appSrc)
    && Number(ver.resources['insight-worker.js']) >= 60
    && !htmlSrc.includes('insight-worker.js?v=59'));

  console.log('\n通过 ' + pass + ' 项，失败 ' + fail + ' 项');
  process.exit(fail ? 1 : 0);
})().catch(e => {
  fail++;
  console.log('FAIL 异步测试异常 ' + e.stack);
  process.exit(1);
});
