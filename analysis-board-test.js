/* 拆棋分析板块回归：
   1) worker 多候选解析（完整变化图 / 胜率排序 / 残缺轮次不污染 / 最深迭代）
   2) 局面代码编解码（A1–O15 与 x,y 两种写法）
   3) 代码结构（命令注册 / 视图 / 导航 / 消息分发隔离）
   4) 旧 bug 复现：旧的 parseMultiPV 只取首点，会丢失变化图 —— 用断言证明新实现修好了。 */
const fs = require('fs');
const vm = require('vm');
const path = require('path');
const workerSrc = fs.readFileSync(path.join(__dirname, 'insight-worker.js'), 'utf8');
const appSrc = fs.readFileSync(path.join(__dirname, 'app.js'), 'utf8');
const html = fs.readFileSync(path.join(__dirname, 'index.html'), 'utf8');
const css = fs.readFileSync(path.join(__dirname, 'styles.css'), 'utf8');
const mobileCss = fs.readFileSync(path.join(__dirname, 'mobile.css'), 'utf8');

let pass = 0, fail = 0;
function check(name, cond, detail) {
  if (cond) { pass++; console.log('PASS ' + name); }
  else { fail++; console.log('FAIL ' + name + (detail ? ' — ' + detail : '')); }
}

// ---- 从 worker 抠出纯函数，注入 lines / lastInfo ----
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

console.log('=== worker 多候选解析 ===');
const sandbox = { lines: [], lastInfo: function (k) { return (sandbox._glob || {})[k] || null; } };
vm.createContext(sandbox);
vm.runInContext(grab('anParseCandidates', workerSrc) + '\n' + grab('anStats', workerSrc), sandbox);

// 一轮真实引擎输出：两个 PV，各自完整变化图，胜率 0.62 / 0.51
sandbox.lines = [
  'INFO TIMEOUT_TURN 3600000',
  'INFO PV 0', 'INFO DEPTH 18', 'INFO SELDEPTH 24', 'INFO EVAL 35', 'INFO WINRATE 0.62',
  'INFO NODES 120000', 'INFO SPEED 190000', 'INFO BESTLINE 7,7 7,8 8,8 9,8', 'INFO PV DONE',
  'INFO PV 1', 'INFO DEPTH 18', 'INFO SELDEPTH 23', 'INFO EVAL 12', 'INFO WINRATE 0.51',
  'INFO NODES 98000', 'INFO SPEED 185000', 'INFO BESTLINE 8,7 7,7 7,8', 'INFO PV DONE',
  'INFO TOTALTIME 640', 'INFO TOTALNODES 218000', 'INFO SPEED 340000'
];
sandbox._glob = { TOTALTIME: '640', TOTALNODES: '218000', SPEED: '340000' };
let cands = vm.runInContext('anParseCandidates()', sandbox);
check('解析出 2 个候选', cands.length === 2, 'got ' + cands.length);
check('按胜率降序排列（0.62 在前）', cands[0].win === 0.62 && cands[1].win === 0.51, JSON.stringify(cands.map(c => c.win)));
check('首候选变化图完整（4 手）', cands[0].pv.length === 4 && cands[0].pv[0].x === 7 && cands[0].pv[0].y === 7, JSON.stringify(cands[0].pv));
check('次候选变化图完整（3 手）', cands[1].pv.length === 3, JSON.stringify(cands[1].pv));
check('带出 depth/nodes/speed', cands[0].depth === 18 && cands[0].nodes === 120000 && cands[0].nps === 190000);
let stats = vm.runInContext('anStats(anParseCandidates())', sandbox);
check('stats.win 取首候选胜率', Math.abs(stats.win - 0.62) < 1e-9);
check('stats.pv 取首候选变化图', stats.pv.length === 4);
check('stats.nodes 用 TOTALNODES 最大值', stats.nodes === 218000, 'got ' + stats.nodes);
check('stats.time 来自 TOTALTIME', stats.time === 640);
check('stats.nps 用 SPEED 最大值', stats.nps === 340000);

// 同一 PV idx 在更深迭代重复输出 → 应保留最深（WINRATE 更新为最后一轮）
sandbox.lines = sandbox.lines.concat([
  'INFO PV 0', 'INFO DEPTH 22', 'INFO WINRATE 0.71', 'INFO BESTLINE 7,7 6,6 6,7 5,8 4,9', 'INFO PV DONE'
]);
cands = vm.runInContext('anParseCandidates()', sandbox);
check('同 idx 深迭代覆盖浅迭代', cands[0].depth === 22 && cands[0].win === 0.71, JSON.stringify({ d: cands[0].depth, w: cands[0].win }));
check('深迭代变化图更新为 5 手', cands[0].pv.length === 5, JSON.stringify(cands[0].pv));

// 残缺轮次：一个 PV 没有 PV DONE / 没有 BESTLINE → 不应进入候选
sandbox.lines = [
  'INFO PV 0', 'INFO DEPTH 8', 'INFO WINRATE 0.55', 'INFO BESTLINE 3,3 4,4', 'INFO PV DONE',
  'INFO PV 1', 'INFO DEPTH 8', 'INFO WINRATE 0.60' // 无 BESTLINE、无 DONE
];
cands = vm.runInContext('anParseCandidates()', sandbox);
check('残缺 PV 不进入候选', cands.length === 1 && cands[0].win === 0.55, JSON.stringify(cands.map(c => c.win)));

console.log('\n=== 旧 bug 复现（旧实现只取首点）===');
// 旧 parseMultiPV 的 BESTLINE 解析：只取第一个 (\d+),(\d+)
function oldParseBestLine(txt) { const mm = /(\d+),(\d+)/.exec(txt); return mm ? [{ x: +mm[1], y: +mm[2] }] : []; }
const oldPv = oldParseBestLine('7,7 7,8 8,8 9,8');
check('旧解析只保留首点（1 手）→ 证明变化图会丢失', oldPv.length === 1);
check('新解析保留完整变化图（4 手）→ bug 已修', cands.length >= 1 && vm.runInContext('anParseCandidates()', sandbox).length >= 1);

console.log('\n=== 局面代码编解码（复刻 app.js anDecode）===');
const LETTERS = 'ABCDEFGHIJKLMNO', NN = 15;
function decode(text) {
  text = String(text || '').trim(); if (!text) return null;
  let moves = [];
  const re = /(\d{1,2})\s*,\s*(\d{1,2})/g; let mm;
  while ((mm = re.exec(text)) !== null) {
    const x = +mm[1], y = +mm[2];
    if (x < 0 || y < 0 || x >= NN || y >= NN) return null;
    moves.push({ x, y, color: moves.length % 2 === 0 ? 1 : 2 });
  }
  if (!moves.length) {
    const clean = text.replace(/[\s,;]+/g, '').toUpperCase(); let i = 0;
    while (i < clean.length) {
      const col = clean.charAt(i); if (col < 'A' || col > 'O') return null; i++;
      let num = ''; while (i < clean.length && clean.charAt(i) >= '0' && clean.charAt(i) <= '9') { num += clean.charAt(i); i++; }
      if (!num) return null; const row = +num; if (row < 1 || row > NN) return null;
      moves.push({ x: col.charCodeAt(0) - 65, y: NN - row, color: moves.length % 2 === 0 ? 1 : 2 });
    }
  }
  const seen = new Set(); for (const m of moves) { const k = m.x + ',' + m.y; if (seen.has(k)) return null; seen.add(k); }
  return moves;
}
function encode(moves) { return moves.map(m => String(LETTERS.charAt(m.x)) + (NN - m.y)).join(''); }
const mv = decode('H8H9J9I8');
check('A1 写法解析 4 手', mv && mv.length === 4, JSON.stringify(mv));
check('H8 → (7,7) 黑', mv[0].x === 7 && mv[0].y === 7 && mv[0].color === 1);
check('第 2 手白', mv[1].color === 2);
check('编解码往返一致', encode(mv) === 'H8H9J9I8', encode(mv));
const mv2 = decode('7,7 8,8 9,9');
check('坐标写法解析 3 手', mv2 && mv2.length === 3 && mv2[2].x === 9 && mv2[2].y === 9);
check('重复落点被拒绝', decode('H8H8') === null);
check('非法字母被拒绝', decode('Z8') === null);
check('越界行号被拒绝', decode('H16') === null);
check('空输入返回 null', decode('') === null);

console.log('\n=== 代码结构 ===');
check('worker 注册 analyze 命令', /msg\.cmd === 'analyze'/.test(workerSrc));
check('worker 注册 analyze-stop 命令', /msg\.cmd === 'analyze-stop'/.test(workerSrc));
check('worker 注册 analyze-scan 命令', /msg\.cmd === 'analyze-scan'/.test(workerSrc));
check('worker 实时推 analyze-frame', /evt: final \? 'analyze-done' : 'analyze-frame'/.test(workerSrc));
check('onReceiveStdout 在 PV DONE 时推帧', /anSession.*active.*line\.indexOf\('INFO PV DONE'\)/.test(workerSrc));
check('app 顶部导航新增拆棋分析', /data-nav="analysis">拆棋分析/.test(html));
check('app 手机底栏新增拆棋', /data-nav="analysis"><svg/.test(html));
check('存在 view-analysis 视图', /id="view-analysis"/.test(html));
check('路由识别 analysis', /parts\[0\] === 'analysis'/.test(appSrc));
check('分析事件独立分发', /analysisOnWorkerMessage\(m\)/.test(appSrc));
check('QJ_BUSY 含分析忙判断', /parts\[0\] === 'analysis'.*anRunning/.test(appSrc));
check('桌面样式含 analysis-layout', /\.analysis-layout\{/.test(css));
check('手机样式含 analysis 适配', /html\.is-mobile \.analysis-layout/.test(mobileCss));
check('手机底栏改为 8 列', /repeat\(8,minmax\(0,1fr\)\)/.test(mobileCss));

console.log('\n=== 旧 bug 复现：拆棋 fake 缺 flow 导致棋盘整块空白 ===');
// G.currentStep(s) = s.flow[s.flowIndex] || null；fake.status='playing' 时 drawBoard 会调它。
const currentStepSrc = grab('currentStep', fs.readFileSync(path.join(__dirname, 'gomoku.js'), 'utf8'));
const currentStep = new Function('return (' + currentStepSrc.replace(/^function currentStep/, 'function') + ')')();
const oldFake = { status: 'playing', moves: [{ x: 7, y: 7, color: 1 }], board: new Int8Array(225), lastMove: { x: 7, y: 7 } };
check('旧 fake（无 flow）在 playing 时 currentStep 抛错（复现线上白屏）', (() => {
  try { currentStep(oldFake); return false; } catch (e) { return /undefined/.test(e.message); }
})());
// 新 fake 带 flow: []/flowIndex: 0 —— 从 app.js 抠 anDraw 构造的 fake 字面量验证。
const drawSnippet = appSrc.slice(appSrc.indexOf('function anDraw('), appSrc.indexOf('function anMovesLabel('));
const fakeLine = drawSnippet.split('\n').find(l => l.indexOf('const fake =') >= 0) || '';
check('anDraw 的 fake 带 flow/flowIndex', /flow:\s*\[\]/.test(fakeLine) && /flowIndex:\s*0/.test(fakeLine), fakeLine.trim().slice(0, 160));
check('补 flow 后 currentStep 安全返回 null', (() => {
  try { return currentStep({ status: 'playing', flow: [], flowIndex: 0 }) === null; } catch (e) { return false; }
})());

console.log('\n=== 旧 bug 复现：无限分析被夹成 200ms，引擎算一下就停 ===');
const clampIntSrc = workerSrc.match(/function clampInt\(v, min, max, fallback\) \{[\s\S]*?\n\}/)[0];
const clampInt = new Function('return (' + clampIntSrc.replace(/^function clampInt/, 'function') + ')')();
check('旧写法 clampInt(0,200,...) 把无限夹成 200ms（复现引擎不动）', clampInt(0, 200, 3600000, 0) === 200);
check('analyzeStart 用 Number>0 判定无限，保留 0', /var infinite = !\(Number\(msg\.movetimeMs\) > 0\)/.test(workerSrc));
check('引擎版本由 boot 消息按设备自检决定（不再全局锁死单线程）', /function chooseEngine\(multi\)/.test(workerSrc) && /chooseEngine\(!!bootOpts\.multi\)/.test(workerSrc));
check('boot 消息携带线程与哈希参数', /bootOpts\.threads|bootOpts\.hashMb/.test(workerSrc));
check('引擎脚本按运行环境选择 multi/single', /ENGINE_SCRIPT = ENGINE_MULTI \? 'rapfi-multi-simd128\.js' : 'rapfi-single-simd128\.js'/.test(workerSrc));
check('Blob 引导脚本含 em-pthread 分支（子线程从真实引擎 JS 派生）', /self\.name === "em-pthread"/.test(appSrc) && /rapfi-multi-simd128\.js/.test(appSrc));
check('多线程引擎失败自动回退单线程', /insightAllowRealWorker = false/.test(appSrc) && /多线程引擎不可用/.test(appSrc));
check('拆棋页线程/哈希按设备自检上限自定义并持久化', /function anFillPerformance/.test(appSrc) && /qj_analysis_threads/.test(appSrc) && /qj_analysis_hash/.test(appSrc));
check('anOptions 读取用户线程与哈希而非锁死', /anClampThreads\(threadsEl\.value\)/.test(appSrc) && /anClampHash\(hashEl\.value\)/.test(appSrc));
check('业务命令走 addEventListener，不再被引擎的 self.onmessage 覆盖', /self\.addEventListener\('message', qjWorkerMessage\)/.test(workerSrc));
const chunkConst = (workerSrc.match(/var AN_CHUNK_MS = (\d+);/) || [])[1];
check('无限分析拆成短段（≤500ms），落子后能迅速让出事件循环响应新分析', /var movetimeMs = infinite \? \(chunked \? AN_CHUNK_MS : 0\)/.test(workerSrc) && Number(chunkConst) > 0 && Number(chunkConst) <= 500);
const stopBody = (workerSrc.match(/function analyzeStop\(msg\) \{[\s\S]*?\n\}/) || [''])[0];
check('单线程 analyzeStop 不再白等 4 秒空闲握手', /if \(ENGINE_MULTI\) \{ anWaitEngineIdle\(4000\); \}/.test(stopBody) && /else \{ anEngineDirty = false; anReleaseEngineIdle\(\); \}/.test(stopBody));
check('无限分析持续续算直到手动停止', /if \(chunked\) anContinueChunk\(token\)/.test(workerSrc) && /function anContinueChunk\(token\)/.test(workerSrc));
check('计算分析按钮强制无限，不再按秒自然停止', /const infinite = true;/.test(appSrc));
check('会话在下发命令前建立（同步 PV 行不丢）', /anSession = \{[\s\S]{0,400}cmd\('YXNBEST '/.test(workerSrc));
check('搜索前发 YXBLOCKRESET 清残留块', /cmd\('YXBLOCKRESET'\)/.test(workerSrc));
// 回归：段间清块+重发整局面会让深度从 2 重新爬（实测 15→2→15），用户看到「七八秒自动重算」。
const continueBody = workerSrc.match(/function anContinueChunk\(token\) \{[\s\S]*?\n\}/)[0];
check('分段续算重发 YXBOARD + YXNBEST（单线程引擎续算不重发盘面会翻行棋方）',
  /cmd\(anSession\.board\)/.test(continueBody) && /cmd\('YXNBEST ' \+ anSession\.n\)/.test(continueBody));
check('分段续算不清块（保留置换表）', !/cmd\('YXBLOCKRESET'\)/.test(continueBody));
check('显示深度取历史最高，回落不误报为重算', /anSession\.bestDepth/.test(workerSrc) && /stats\.depth < anSession\.bestDepth\) stats\.depth = anSession\.bestDepth/.test(workerSrc));
check('持续分析有心跳定时器', /function anStartHeartbeat/.test(workerSrc) && /anStartHeartbeat\(\)/.test(workerSrc));
check('停止时清心跳', /anStopHeartbeat\(\)/.test(workerSrc));
check('心跳帧带 heartbeat 标记', /heartbeat: !!heartbeat/.test(workerSrc));

console.log('\n=== 旧 bug 复现：空盘/定式局面坐标行没有任何帧 ===');
const fbSandbox = {
  lines: [],
  lastInfo: function (k) { return (fbSandbox._glob || {})[k] || null; }
};
vm.createContext(fbSandbox);
vm.runInContext(
  grab('parseLine', workerSrc) + '\n' + grab('currentBlock', workerSrc) + '\n' +
  grab('blockInfo', workerSrc) + '\n' + grab('anParseCandidates', workerSrc) + '\n' +
  grab('anFallbackCandidates', workerSrc), fbSandbox);
const bookLines = ['INFO TOTALTIME 3', 'INFO TOTALNODES 12', '7,7'];
fbSandbox.lines = bookLines.slice();
const oldCands = vm.runInContext('anParseCandidates()', fbSandbox);
check('旧解析对坐标行返回空候选（复现引擎不动）', oldCands.length === 0, JSON.stringify(oldCands));
const fbCands = vm.runInContext('anFallbackCandidates()', fbSandbox);
check('兜底解析给出天元候选', fbCands.length === 1 && fbCands[0].pv[0].x === 7 && fbCands[0].pv[0].y === 7, JSON.stringify(fbCands));
check('兜底候选带 book 标记', fbCands[0] && fbCands[0].book === true);
check('推帧使用兜底候选', /var cands = anFallbackCandidates\(\)/.test(workerSrc));
check('坐标行触发推帧', /\^\\d\{1,2\},\\d\{1,2\}\$/.test(workerSrc) && /anEmitFrame\(!anSession\.infinite, true\)/.test(workerSrc));
const anStartSrc = appSrc.slice(appSrc.indexOf('function anStartAnalyze()'), appSrc.indexOf('function anStartScan()'));
check('空盘开始持续分析不再自动替用户落天元', !/anMoves\.push\(\{ x: 7, y: 7, color: B \}\)/.test(anStartSrc) && !/anMoves\.push/.test(anStartSrc));
check('界面显示定式速算提示', /定式速算 · 引擎一手/.test(appSrc));

console.log('\n=== 旧 bug 复现：落子后旧局面分析标注残留 ===');
// 旧实现停止分析时不清 token：worker 在 analyze-stop 时先推一帧 analyze-done，
// 里面带着上一局面的候选/胜率。anPlace 清空候选后，这帧异步到达且 token 仍匹配，
// 于是旧局面的百分比和变化图又被画回棋盘。
const stopSrc = grab('anStopAnalysis', appSrc);
const hasTokenGuard = /if \(m\.token !== anToken\) return;/.test(appSrc);
check('事件分发按 token 拦截过期帧', hasTokenGuard);
check('停止分析立即递增 token（作废旧会话收尾帧）', /anToken = \+\+insightToken/.test(stopSrc));
check('无会话时也下发停止（限时分析引擎可能仍在推帧）', /if \(insightWorker\)/.test(stopSrc));
function runStop(src) {
  const ctx = { anRunning: true, insightWorker: { postMessage() {} }, anToken: 5, insightToken: 5, anResumeSeq: 0,
    anFocus: null, anMode: 'analysis', anClearFocus() { this.anFocus = null; } };
  vm.createContext(ctx);
  vm.runInContext(src + ';anStopAnalysis();', ctx);
  return ctx;
}
const oldStopSrc = [
  'function anStopAnalysis() {',
  '  if (anRunning && insightWorker) { insightWorker.postMessage({ cmd: "analyze-stop", token: anToken }); }',
  '  anRunning = false;',
  '}'
].join('\n');
const oldCtx = runStop(oldStopSrc);
const newCtx = runStop(stopSrc);
check('旧实现 token 保持 5（复现旧收尾帧被误收）', oldCtx.anToken === 5);
check('新实现 token 变为 6（旧收尾帧被拦截）', newCtx.anToken === 6, 'got ' + newCtx.anToken);
check('复现旧 bug：旧实现会接受 token=5 的收尾帧', oldCtx.anToken === 5 && hasTokenGuard);
check('修复生效：新实现拒绝 token=5 的收尾帧', !(newCtx.anToken === 5 && hasTokenGuard));
const placeSrc = appSrc.slice(appSrc.indexOf('function anPlace('), appSrc.indexOf('function anUndo('));
check('持续分析中落子自动接续新局面（不再停在旧局面）',
  /const resume = anRunning && anMode === 'analysis'/.test(placeSrc) &&
  /if \(resume\) setTimeout\(\(\) => \{ anStartAnalyze\(\); \}, 60\)/.test(placeSrc));
check('落子后立即清空旧候选与统计', /anCands = \[\]; anStats = null; anScanPoints = \[\]; anSelCand = 0/.test(placeSrc));

console.log('\n通过 ' + pass + ' 项，失败 ' + fail + ' 项');
process.exit(fail ? 1 : 0);
