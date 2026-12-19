/* 棋局洞察质量回归：确定性、规则终局、小样本门槛、展示口径与录入源 */
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const app = fs.readFileSync(path.join(__dirname, 'app.js'), 'utf8');
const worker = fs.readFileSync(path.join(__dirname, 'insight-worker.js'), 'utf8');
const html = fs.readFileSync(path.join(__dirname, 'index.html'), 'utf8');

let pass = 0, fail = 0;
function check(name, cond, detail) {
  if (cond) { pass++; console.log('PASS ' + name); }
  else { fail++; console.log('FAIL ' + name + (detail ? ' — ' + detail : '')); }
}

console.log('=== 1. 引擎分析确定性 ===');
const profiles = fs.readFileSync(path.join(__dirname, 'engine-profiles.js'), 'utf8');
check('评级档为单线程 256MB 300K 纯节点', /rating:[\s\S]{0,260}threads: 1, hashMb: 256[\s\S]{0,160}nodes: 300000/.test(profiles));
check('复盘强档 12 线程 1024MB 混合截止且不清哈希', /review:[\s\S]{0,260}threads: 12, hashMb: 1024[\s\S]{0,200}ttClear: 'game'/.test(profiles));
check('可复现判定要求纯节点+单线程+每手清哈希', /requested\.cutoff === 'nodes' && requested\.threads === 1[\s\S]{0,90}requested\.ttClear === 'move'/.test(worker));
check('每手清哈希只在可复现档执行', /if \(scanOptions\.ttClear === 'move'\) cmd\('YXHASHCLEAR'\)/.test(worker));
check('节点预算来自档位而非局时换算', /fixedNodes = requested\.nodesCap > 0[\s\S]{0,90}requested\.nodesCap/.test(worker));
check('纯节点档不下发有效 movetime', /opts\.cutoff !== 'nodes' && opts\.movetimeMs > 0/.test(worker));
check('看门狗使用引擎 STOP', /lastWatchdogFired = true;[\s\S]{0,80}cmd\('STOP'\)/.test(worker) && (() => {
  const at = worker.indexOf("msg.cmd === 'halt'");
  const seg = at < 0 ? '' : worker.slice(at, at + 400);
  return seg.includes('scanToken++') && seg.includes("cmd('STOP')");
})());
check('同一 requestId 只写回一次', /insightAppliedTokens\.has\(m\.token\)/.test(app));
check('NPS/seldepth/哈希透传到逐手行', /nps: parseInt\(blockInfo\('SPEED', block\)/.test(worker) && /seldepth: parseInt\(blockInfo\('SELDEPTH', block\)/.test(worker));
const _wv = JSON.parse(fs.readFileSync(path.join(__dirname, 'version.json'), 'utf8')).resources['insight-worker.js']; check('worker 版本升级', app.includes('insight-worker.js?v=' + _wv));
const css = fs.readFileSync(path.join(__dirname, 'styles.css'), 'utf8');
check('结果页宽屏布局与可读性优化', /#view-insight\{max-width:1440px\}/.test(css)
  && /\.pv-chip\{/.test(css) && /\.grade-more\{/.test(css)
  && /insight-move-list\{max-height:520px/.test(css));
check('推荐变化改为着法卡片并收起次要指标', /class="pv-chip"/.test(app) && /class="grade-more"/.test(app));

console.log('\n=== 2. 规则终局前置 ===');
const start = app.indexOf('  function analyzeInsight() {');
const end = app.indexOf('  function insightGradeOf(');
if (start < 0 || end <= start) { console.error('无法抽取 analyzeInsight'); process.exit(1); }
const block = app.slice(start, end);
const phStart = app.indexOf('  function assignInsightPhases(');
const phEnd = app.indexOf('  function summarizeSide(');
if (phStart < 0 || phEnd <= phStart) { console.error('无法抽取 assignInsightPhases'); process.exit(1); }
const phaseBlock = app.slice(phStart, phEnd);
const ceStart = app.indexOf('  function insightCandidateEval(');
const ceEnd = app.indexOf('  function analyzeInsight()');
if (ceStart < 0 || ceEnd <= ceStart) { console.error('无法抽取 insightCandidateEval'); process.exit(1); }
const candidateBlock = app.slice(ceStart, ceEnd);
function makeCtx(opts) {
  const o = opts || {};
  const ctx = {
    N: 15, B: 1, W: 2,
    insightToken: 1,
    insightRuleKey: 'freestyle',
    insightSkipOpening: false,
    insightMoves: [0, 1, 2, 3, 4].map(i => ({ x: 4 + i, y: 7 })),
    insightRows: [0, 1, 2, 3, 4].map(i => ({ blackWin: 0.6, pv: [], best: null, depth: 1, nodes: 100 })),
    insightTerminal: o.insightTerminal || null,
    insightAnalysis: null,
    G: {
      E: 0,
      coord: (x, y) => String.fromCharCode(65 + x) + (15 - y),
      winResult: (board, x, y) => (o.winPly && x === 4 + (o.winPly - 1) ? { color: 1 } : null),
      forbiddenMove: () => null
    },
    isRenjuInsightRule: () => false,
    ratingFamilyOf: () => 'freestyle',
    insightWinPoints: () => [],
    hasPoint: () => false,
    qualEval: (row, isBlack) => (row ? { W: isBlack ? (row.blackWin === undefined ? 0.6 : row.blackWin) : 1 - (row.blackWin === undefined ? 0.6 : row.blackWin), S: 0, M: null } : null),
    qualVerdict: () => ({ V: 'UNKNOWN', D: null }),
    effWin: e => (e ? e.W : 0.5),
    effectiveLoss: L => (L === null || L === undefined ? null : Math.max(0, L - 0.04)),
    GRADE_KEYS: ['excellent', 'great', 'good', 'imprecise', 'mistake', 'blunder'],
    INSIGHT_GRADES: { good: { label: '良', color: '#000' } },
    gradeMove: () => ({ key: 'good', reason: 'test', note: '测试' }),
    isInertMove: () => false,
    markDeadWaterSegments: () => {},
    markMultiSolutionBest: () => {},
    summarizeSide: () => ({ n: 1, nCore: 1, nEval: 1, ASL: 0, ASLw: 0, goodRate: 0, gradeDist: {} }),
    PHASE_OPENING_PLIES: 15,
    RATING_PROTOCOL_VERSION: 18,
    Math, Array, Object, Number, String, JSON
  };
  vm.createContext(ctx);
  vm.runInContext(phaseBlock, ctx);
  vm.runInContext(candidateBlock, ctx);
  vm.runInContext(block, ctx);
  return ctx;
}
const term = makeCtx({ insightTerminal: { ply: 3, winner: '黑胜' } }).analyzeInsight();
check('规则终局手被标记', term.moves[2].terminal === true && term.moves[2].terminalWinner === '黑胜');
check('终局后手数不计分', term.moves[3].counted === false && term.moves[4].counted === false && term.moves[3].postTerminal === true);
check('终局手不给败着评级', term.moves[2].key === 'good' && term.moves[2].reason === 'terminal');
check('截断点取规则终局', term.truncatedAt === 3 && term.truncateKind === 'rule');
const win = makeCtx({ winPly: 3 }).analyzeInsight();
check('五连时主线程也能识别终局', win.terminalPly === 3 && win.terminalWinner === '黑胜');

console.log('\n=== 3. 放走必胜与小样本门槛 ===');
const ctx3 = makeCtx({});
// 第 3 手是黑方，黑方视角 0.95→0.52 表示行棋方从 95% 掉到 52%。
ctx3.insightRows = [
  { blackWin: 0.95, pv: [], best: null }, { blackWin: 0.95, pv: [], best: null },
  { blackWin: 0.52, pv: [], best: null }, { blackWin: 0.52, pv: [], best: null },
  { blackWin: 0.52, pv: [], best: null }
];
const a3 = ctx3.analyzeInsight();
check('行棋方胜率从 95% 掉到 52% 判为放走必胜', a3.moves[2].missedWin === true);
check('综合 <3 手不给等级分', /s\.nEval < COMBINED_MIN_HANDS\) return null/.test(app));
check('综合 <3 手不累计长期等级（按棋手）', /s\.nEval < 3\) return;/.test(app));
check('综合 3–11 手只给区间', /s\.nEval < COMBINED_FULL_HANDS\) return rangeOf/.test(app));
check('单阶段 3–4 手只给区间、≥5 手给点估计', /s\.nEval < PHASE_MIN_HANDS\) return null/.test(app)
  && /s\.nEval < PHASE_FULL_HANDS\) return rangeOf/.test(app));
check('低分段补齐', /min: 1800/.test(app) && /min: 1600/.test(app) && /min: 1350/.test(app));
check('画像不再由攻守比 0 推出偏攻', /攻守比为 0（没有失误样本）不能推出/.test(app));

console.log('\n=== 4. 展示口径与录入源 ===');
check('曲线与评估卡使用引擎绝对胜率（无 50% 相对基准）', /insightDisplayWin\(r\)/.test(app)
  && !/insightWinBaseline/.test(app) && !/0\.5 \+ \(raw - /.test(app));
check('EVAL 标明行棋方视角', /EVAL（行棋方视角）/.test(app));
check('图例标明颜色', html.includes('黑线=黑方') && html.includes('浅灰线=白方'));
check('三个录入源统一', /function syncSetupFromInput/.test(app) && /function setInsightInput/.test(app));
check('文本与棋盘不一致有提示', /文本框与摆棋棋盘不一致/.test(app));
check('切换页面清理 toast', /切换页面时清掉上一页的临时提示/.test(app));
check('连珠开局基本校验', /function renjuOpeningWarning/.test(app) && /不在允许的开局首点（天元 H8）/.test(app));
check('手机端为底部导航留空', /html\.is-mobile #insight-work\{padding-bottom/.test(fs.readFileSync(path.join(__dirname, 'mobile.css'), 'utf8')));
const asideBlock = html.slice(html.indexOf('<aside class="insight-side">'), html.indexOf('</aside>', html.indexOf('<aside class="insight-side">')));
const boardBlock = html.slice(html.indexOf('class="insight-board-col"'), html.indexOf('</section>', html.indexOf('class="insight-board-col"')));
check('结果页布局整合：PV/详情归入右列信息面板', asideBlock.includes('id="insight-pv"') && asideBlock.includes('id="insight-move-detail"')
  && !boardBlock.includes('id="insight-pv"') && !boardBlock.includes('id="insight-move-detail"'));
check('胜率曲线自适应纵轴（不贴顶贴底）', /vLo = Math\.max\(0, lo - padV\)/.test(app) && /const Y = w => pad\.t \+ \(vHi - w\) \/ span \* ch/.test(app)
  && /Math\.round\(vHi \* 100\)/.test(app));
// 黑白曲线对称性：白线=1-blackWin 与黑线严格镜像，纵轴必须同时容纳两条线。
check('纵轴按黑与白两侧取值（镜像对称）',
  /Math\.min\(w, 1 - w\)/.test(app) && /Math\.max\(w, 1 - w\)/.test(app));
// 旧实现复现：纵轴只取黑方范围 [0.52,0.94]，白线最小 0.06 越出下界被 clamp 压平。
const oldAxisBug = new Function(`
  var wins=[0.52,0.55,0.61,0.94];
  var lo=Math.min.apply(null,wins), hi=Math.max.apply(null,wins);
  lo=Math.min(lo,0.5); hi=Math.max(hi,0.5);
  var whiteMin=Math.min.apply(null,wins.map(function(w){return 1-w;}));
  return whiteMin < lo; // 白线越界 → 旧 bug 成立
`)();
check('旧实现复现 bug：纵轴只取黑方范围，白线越界被压平', oldAxisBug === true);
// 新纵轴：取 min(w,1-w)/max(w,1-w)，vLo+vHi 恒为 1，黑线与镜像 1-w 等距对称。
const mirrorOK = new Function(`
  var groups=[[0.52,0.55,0.61,0.94],[0.2,0.5,0.8],[0.96,0.98,1]];
  for (var g=0; g<groups.length; g++) {
    var ws=groups[g];
    var lo=Math.min.apply(null,ws.map(function(w){return Math.min(w,1-w);}));
    var hi=Math.max.apply(null,ws.map(function(w){return Math.max(w,1-w);}));
    lo=Math.min(lo,0.5); hi=Math.max(hi,0.5);
    var spanRaw=hi-lo;
    var padV=Math.max(0.03,Math.min(0.06,spanRaw*0.12));
    var vLo=Math.max(0,lo-padV), vHi=Math.min(1,hi+padV);
    if (vHi-vLo<0.2){var mid=(vLo+vHi)/2;vLo=Math.max(0,mid-0.1);vHi=Math.min(1,mid+0.1);}
    if (Math.abs(vLo+vHi-1)>1e-9) return false;
    var span=vHi-vLo, pt=18, ch=178;
    var Y=function(w){return pt+(vHi-w)/span*ch;};
    for (var i=0;i<ws.length;i++){
      var w=ws[i];
      if (Math.abs((Y(w)+Y(1-w))-(2*pt+ch))>1e-6) return false;
    }
  }
  return true;
`)();
check('新纵轴 vLo+vHi=1，50% 线居中，两条线严格镜像', mirrorOK === true);
check('styles.css 无重复 insight 样式块', (css => (css.match(/\.insight-layout\{display:grid/g) || []).length === 1)(fs.readFileSync(path.join(__dirname, 'styles.css'), 'utf8')));

console.log('\n=== 5. 复盘体验增强 ===');
check('分析结果缓存按棋谱+设置复用', /function insightCacheFingerprint/.test(app) && /function getInsightCache/.test(app) && /insightActiveCacheKey/.test(app));
check('暂停/继续保留已完成手', /function insightTogglePause/.test(app) && /startPly: startPly/.test(app) && /insightRows\.slice\(0, startPly - 1\)/.test(app));
check('worker 支持断点续算', /async function scan\(token, moves, budgetMs, ruleId, skipOpening, rawOptions, startPly, watchdogMs(?:,|\))/.test(worker) && /var begin = clampInt\(startPly/.test(worker));
check('逐手详情含一选/L/实战/PV', html.includes('id="insight-move-detail"') && /引擎一选/.test(app) && /L 值（胜率损失）/.test(app) && /推荐变化（前 5 手）/.test(app));
check('键盘快捷导航', /e\.key === 'ArrowLeft'/.test(app) && /e\.key === 'ArrowRight'/.test(app) && /e\.key === 'f' \|\| e\.key === 'F'/.test(app) && /\/\^\[1-6\]\$\/\.test\(e\.key\)/.test(app));
check('只看失误筛选', html.includes('id="insight-only-mistakes"') && /function insightMistakeSet/.test(app) && /insightOnlyMistakes/.test(app));
check('转折点标注与曲线标记', /function insightTurnPointSet/.test(app) && /turn-dot/.test(app) && /turns\.forEach\(ply/.test(app));
check('终局结果前置到页面与 PDF', html.includes('id="insight-terminal-banner"') && /规则终局：第 ' \+ d\.a\.terminalPly/.test(app));
check('一句话失误归因', /function insightMoveReason/.test(app) && /漏防对方杀点/.test(app));
check('本局表现分与长期等级分离', /function insightPerformance/.test(app) && html.includes('id="insight-performance"') && /本局表现分只看这一盘/.test(app));
check('样本进度可视化', /function ratingProgressHtml/.test(app) && /大约还要 ' \+ more \+ ' 盘/.test(app));
check('规则族标注与不可跨族比较', /不可跨族比较/.test(app) && /不同规则族分数不可直接比较/.test(app));

console.log('\n=== 6. 报告一致性 ===');
check('六档分布合计等于有效手', /六档分布（有效手同源）/.test(app) && /合计 ' \+ shownSum \+ ' = 有效手 ' \+ s\.nCore/.test(app));
check('PDF 写明规则终局与截断口径', /规则终局/.test(app) && /截断口径/.test(app));
check('PDF 棋谱代码长度校验', /棋谱校验/.test(app));

console.log('\n通过 ' + pass + ' 项，失败 ' + fail + ' 项');
process.exit(fail ? 1 : 0);
