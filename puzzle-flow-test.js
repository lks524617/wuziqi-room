/* 解题完整链路测试：真实执行 app.js 解题代码块，验证「玩家落子 → 引擎对手应手 → 胜负判定」。 */
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const src = fs.readFileSync(path.join(__dirname, 'app.js'), 'utf8');

let pass = 0, fail = 0;
function check(name, cond, detail) {
  if (cond) { pass++; console.log('PASS ' + name); }
  else { fail++; console.log('FAIL ' + name + (detail ? ' — ' + detail : '')); }
}

// 抽取解题代码块
const a = src.indexOf('  /* ================= 解题训练');
const b = src.indexOf('  /* ---------------- 本地对局');
if (a < 0 || b <= a) { console.error('FAIL 无法抽取解题代码块'); process.exit(1); }
const block = src.slice(a, b);

// ---- 最小 DOM stub ----
function mkEl(id) {
  return {
    id, _text: '', _class: '', _html: '', style: {}, dataset: {},
    get textContent() { return this._text; }, set textContent(v) { this._text = String(v); },
    get innerHTML() { return this._html; }, set innerHTML(v) { this._html = String(v); },
    get className() { return this._class; }, set className(v) { this._class = String(v); },
    classList: { toggle() {}, remove() {}, add() {}, contains() { return false; } },
    querySelector() { return mkEl('sub'); },
    querySelectorAll() { return []; },
    addEventListener() {},
    getBoundingClientRect() { return { width: 500, height: 500, left: 0, top: 0 }; },
    offsetParent: {}, _pzBound: false
  };
}
const els = {};
['puzzle-head-stat','puzzle-sets','puzzle-set-select','puzzle-level-select','puzzle-random',
 'puzzle-hint','puzzle-retry','puzzle-next','puzzle-fav','puzzle-unwrong','pz-book-wrong','pz-book-fav',
 'puzzle-status','puzzle-my-side','puzzle-set-name','puzzle-meta','puzzle-result','puzzle-answer-line',
 'puzzle-count','puzzle-progress-bar','puzzle-board']
  .forEach(id => els['#' + id] = mkEl(id));
const $ = sel => els[sel] || (els[sel] = mkEl(sel));

// ---- 假 Gomoku：带扁平棋盘、五连判定、可控禁手 ----
const N = 15, B = 1, W = 2;
function createState() {
  return { rule: 'renju', board: new Array(N * N).fill(0), moves: [], lastMove: null,
    turn: B, status: 'playing', winner: 0, winLine: [] };
}
let forbidAt = null;
function winResult(board, x, y) {
  const dirs = [[1,0],[0,1],[1,1],[1,-1]];
  const color = board[y * N + x];
  if (!color) return null;
  for (const [dx, dy] of dirs) {
    let n = 1;
    for (let k = 1; k < 5; k++) { const qx=x+dx*k, qy=y+dy*k; if (qx<0||qy<0||qx>=N||qy>=N||board[qy*N+qx]!==color) break; n++; }
    for (let k = 1; k < 5; k++) { const qx=x-dx*k, qy=y-dy*k; if (qx<0||qy<0||qx>=N||qy>=N||board[qy*N+qx]!==color) break; n++; }
    if (n >= 5) return { color, line: [[x,y]] };
  }
  return null;
}
const G = {
  N, B, W, E: 0, coord: (x, y) => String.fromCharCode(65 + x) + (N - y),
  other: c => c === B ? W : B, createState, winResult,
  forbiddenMove: (board, x, y) => (forbidAt && forbidAt.x === x && forbidAt.y === y ? '三三禁手' : null)
};

const store = {};
const localStorage = {
  getItem: k => (k in store ? store[k] : null),
  setItem: (k, v) => { store[k] = String(v); },
  removeItem: k => { delete store[k]; }
};
const sent = [];
let drawCount = 0, ensureCalls = 0;
const worker = { postMessage: m => sent.push(m) };
const ctx = {
  console, Math, Number, Array, Object, String, Boolean, JSON, Promise, setTimeout, clearTimeout,
  Date, RegExp, isFinite, encodeURI, fetch: () => Promise.reject(new Error('no net')),
  localStorage, window: {}, document: {}, toast() {},
  $, G, N, B, W, drawBoard() { drawCount++; },
  insightEnsureWorker: () => { ensureCalls++; return worker; }, insightBooted: true,
  requestAnimationFrame: fn => fn()
};
ctx.globalThis = ctx;
vm.createContext(ctx);
vm.runInContext(block, ctx);

function load(item) {
  ctx.__item = item;
  vm.runInContext("puzzleSet={id:'t',name:'测试集'};puzzleMode='answer';puzzleItems=[__item];puzzleIdx=0;puzzleBookMode=null;puzzleLoadCurrent();", ctx);
}
function lastMsg() { return sent[sent.length - 1]; }
function engineReply(move) {
  vm.runInContext('puzzleOnWorkerMessage({evt:"ai-done",token:__tok,move:__mv})',
    Object.assign(ctx, { __tok: lastMsg().token, __mv: move }));
}

// ---- 1) 出题：题面、棋盘、手数一致 ----
load({ b: [[3,7],[4,2]], w: [[3,1],[4,4]], s: 'b', l: [[2,8],[5,6],[4,7]] });
check('题面正确摆上并写入棋盘', vm.runInContext('puzzleState.moves.length', ctx) === 4 &&
  vm.runInContext('puzzleState.board[7*N+3]', ctx) === B &&
  vm.runInContext('puzzleState.board[1*N+3]', ctx) === W);
check('题面手数连续（修复 undefined 标签）', vm.runInContext('puzzleState.moves.every((m,i)=>m.n===i+1)', ctx) === true);
check('玩家执题面待走方黑', vm.runInContext('puzzleMyColor', ctx) === B);
load({ b: [[1,1]], w: [[0,1],[2,1]], s: 'b', l: [[3,1]] });
check('白先题按真实先后手还原题面（W0,B0,W1）',
  vm.runInContext('puzzleState.moves.map(m=>m.color).join(",")', ctx) === '2,1,2' &&
  vm.runInContext('puzzleMyColor', ctx) === B,
  vm.runInContext('puzzleState.moves.map(m=>m.color).join(",")', ctx));

// ---- 2) 玩家落子后引擎作为对手应手 ----
load({ b: [[3,7],[4,2]], w: [[3,1],[4,4]], s: 'b', l: [[2,8],[5,6],[4,7]] });
const drawsBeforeClick = drawCount;
vm.runInContext('puzzleBoardClick(2,8)', ctx);
check('玩家落子立即生效，不算一步一选', vm.runInContext('puzzleState.moves.length', ctx) === 5 &&
  vm.runInContext('puzzleState.lastMove.color', ctx) === B && vm.runInContext('puzzleSolved', ctx) === 0);
check('玩家落子在引擎回包前就重绘（修复落子不显示）', drawCount > drawsBeforeClick,
  'before=' + drawsBeforeClick + ' after=' + drawCount);
check('发给引擎的是对手白方，且不是提示请求', lastMsg().aiColor === W &&
  lastMsg().purpose === 'puzzle-opponent' && !lastMsg().hintOnly &&
  lastMsg().moves.length === 5, JSON.stringify({ aiColor: lastMsg().aiColor, purpose: lastMsg().purpose }));
check('发给引擎的棋谱逐手带颜色（不再被当成全黑）',
  lastMsg().moves.every(m => m.color === B || m.color === W) &&
  lastMsg().moves[0].color === B && lastMsg().moves[4].color === B,
  JSON.stringify(lastMsg().moves));
engineReply({ x: 5, y: 6 });
check('引擎应手直接落到棋盘上', vm.runInContext('puzzleState.moves.length', ctx) === 6 &&
  vm.runInContext('puzzleState.lastMove.color', ctx) === W &&
  vm.runInContext('puzzleState.board[6*N+5]', ctx) === W);
check('应手后回到玩家回合，未误判完成', vm.runInContext('puzzleSolved', ctx) === 0 &&
  /轮到你/.test(els['#puzzle-result'].textContent), els['#puzzle-result'].textContent);

// ---- 3) 玩家连五才解出，并移出错题本 ----
load({ b: [[10,7],[11,7],[12,7],[13,7]], w: [[10,8],[11,8]], s: 'b', l: [[14,7]] });
vm.runInContext("puzzleBookAdd('wrong')", ctx);
const sentBeforeWin = sent.length;
vm.runInContext('puzzleBoardClick(14,7)', ctx);
check('玩家成五立即解出且不再请求引擎对手', vm.runInContext('puzzleSolved', ctx) === 1 &&
  vm.runInContext('puzzleState.winner', ctx) === B && sent.length === sentBeforeWin,
  'sent=' + sent.length + ' before=' + sentBeforeWin);
check('赢下引擎后错题本自动移出', vm.runInContext("puzzleBookCount('wrong')", ctx) === 0);
check('完成文案是赢下引擎', /赢下引擎/.test(els['#puzzle-result'].textContent));

// ---- 4) 引擎先连五则失败并收错题 ----
load({ b: [[10,7],[11,7]], w: [[10,8],[11,8],[12,8],[13,8]], s: 'b', l: [[0,0]] });
const wrongBefore = vm.runInContext("puzzleBookCount('wrong')", ctx);
vm.runInContext('puzzleBoardClick(0,0)', ctx);
engineReply({ x: 14, y: 8 });
check('引擎先连五判负', vm.runInContext('puzzleState.winner', ctx) === W &&
  vm.runInContext('puzzleSolved', ctx) === 1);
check('判负自动收进错题本', vm.runInContext("puzzleBookCount('wrong')", ctx) === wrongBefore + 1);
check('失败文案说明引擎连五', /引擎.*连成五子/.test(els['#puzzle-result'].textContent));

// ---- 5) 禁手落点被本地拦下，不发给引擎 ----
load({ b: [[3,7],[4,2]], w: [[3,1],[4,4]], s: 'b', l: [[2,8]] });
forbidAt = { x: 2, y: 8 };
const sentBeforeForbid = sent.length;
vm.runInContext('puzzleBoardClick(2,8)', ctx);
check('禁手落点不落子也不请求引擎', vm.runInContext('puzzleState.moves.length', ctx) === 4 &&
  sent.length === sentBeforeForbid && /三三禁手/.test(els['#puzzle-result'].textContent));
forbidAt = null;

// ---- 6) 提示仍走引擎一选，且执玩家色 ----
const sentBeforeHint = sent.length;
vm.runInContext('puzzleHint()', ctx);
check('提示请求执玩家色且标记 hintOnly', lastMsg().aiColor === B &&
  lastMsg().purpose === 'puzzle-hint' && lastMsg().hintOnly === true && sent.length === sentBeforeHint + 1);
check('提示等待文案正确', /引擎正在计算提示/.test(els['#puzzle-answer-line'].textContent));
engineReply({ x: 6, y: 6 });
check('提示回写引擎一选', /提示：引擎一选/.test(els['#puzzle-answer-line'].textContent),
  els['#puzzle-answer-line'].textContent);

// ---- 7) 直接进解题页时也必须主动启动引擎 worker ----
ctx.insightBooted = false;
const ensureBefore = ensureCalls;
load({ b: [[3,7],[4,2]], w: [[3,1],[4,4]], s: 'b', l: [[2,8]] });
vm.runInContext('puzzleBoardClick(2,8)', ctx);
check('未启动时主动创建 worker，不无限等待', ensureCalls > ensureBefore &&
  /首次加载/.test(els['#puzzle-status'].textContent),
  'ensure=' + ensureBefore + '->' + ensureCalls + ' status=' + els['#puzzle-status'].textContent);
ctx.insightBooted = true;

// ---- 8) 源码契约：旧的一步一选判定已被替换 ----
check('源码不再有 puzzleEngineJudge / 预设正解游标',
  !/function puzzleEngineJudge/.test(src) && !/puzzleStep/.test(src));
check('落子后先本地落子，再交给引擎对手',
  /function puzzleBoardClick[\s\S]{0,900}puzzlePlace\(x, y, puzzleMyColor\)[\s\S]{0,400}puzzleEngineRespond\(\)/.test(src));
check('引擎请求区分对手与提示两种用途',
  /purpose: 'puzzle-opponent'/.test(src) && /purpose: 'puzzle-hint'/.test(src));
check('引擎请求逐手带 color，避免重建棋盘时全当黑',
  src.includes("moves: puzzleState.moves.map(m => ({ x: m.x, y: m.y, color: m.color }))"));
check('等待引擎前先主动 ensure worker',
  /!puzzleEngineBooted\(\)[\s\S]{0,160}puzzleEnsureWorker\(\)/.test(src));
let oldFailed = false;
try {
  new Function('oldSrc', `
    if (!/function puzzleEngineJudge\\(/.test(oldSrc)) throw new Error('no old judge');
    if (/function puzzleEngineRespond\\(/.test(oldSrc)) throw new Error('old has opponent');
  `)(src);
} catch (e) { oldFailed = true; }
check('旧实现只有一步一选判定（新契约已复现并修掉）', oldFailed);
let oldDrawFailed = false;
try {
  new Function('oldSrc', `
    if (!/已落 ' \\+ G\\.coord\\(x, y\\) \\+ '，引擎正在应手/.test(oldSrc)) throw new Error('no new flow');
    if (/puzzleRender\\(\\); \\/\\/ 立即显示玩家这一手/.test(oldSrc)) throw new Error('bug already fixed');
  `)(src);
} catch (e) { oldDrawFailed = true; }
check('旧实现落子后漏掉重绘（复现截图 bug）', oldDrawFailed);

// ---- 9) Worker 脚本加载失败不再让解题卡死：Blob 引导 + fetch 校验 ----
const workerSrc = fs.readFileSync(path.join(__dirname, 'insight-worker.js'), 'utf8');
check('分析线程改为 Blob 引导，绕开 Worker URL 无详情加载失败',
  src.includes('URL.createObjectURL(new Blob([bootSrc]') &&
  src.includes('__qj_bootstrap') && !/new Worker\(wUrl\)/.test(src));
check('引导脚本校验响应确实是引擎脚本并给出明确失败',
  src.includes('响应不是引擎脚本') && src.includes('引擎脚本装载失败'));
check('引擎脚本支持 Blob 上下文注入绝对路径与分享码',
  workerSrc.includes('self.__QJ_ENGINE_BASE__') && workerSrc.includes('self.__QJ_SHARECODE__'));
check('解题走专用快速应答路径，不再卡在 probe/multiPV 流水线',
  workerSrc.includes('function puzzleReply(') &&
  /msg\.purpose === 'puzzle-opponent' \|\| msg\.purpose === 'puzzle-hint'/.test(workerSrc) &&
  workerSrc.includes('解题引擎无可用落点'));

// ---- 10) 规则与先手标注：说的和判定的同源 ----
load({ b: [[3,7],[4,2]], w: [[3,1],[4,4]], s: 'b', l: [[2,8],[5,6],[4,7]] });
check('规则标注为连珠有禁手（与 st.rule/ruleId=4 同源）',
  /连珠有禁手/.test(els['#puzzle-meta'].textContent), els['#puzzle-meta'].textContent);
check('黑先题标注黑先且你执黑',
  /黑先/.test(els['#puzzle-status'].textContent) && /你执黑/.test(els['#puzzle-meta'].textContent),
  els['#puzzle-status'].textContent + ' | ' + els['#puzzle-meta'].textContent);
load({ b: [[1,1]], w: [[0,1],[2,1]], s: 'b', l: [[3,1]] });
check('白先题标注白先（不靠题集标题猜先后手）',
  /白先/.test(els['#puzzle-status'].textContent) && /白先/.test(els['#puzzle-meta'].textContent),
  els['#puzzle-status'].textContent + ' | ' + els['#puzzle-meta'].textContent);

// ---- 11) 过滤网站习题封面题（mode=0 / MODE.COVER） ----
const coverFilter = src.match(/if \(p\.mode === 0\) return;/);
check('网站题解析时跳过 mode=0 习题封面题', !!coverFilter);
let oldCoverFailed = false;
try {
  new Function('oldSrc', `
    if (/if \\(p\\.mode === 0\\) return;/.test(oldSrc)) throw new Error('already fixed');
    if (!/typeof p\\.stones/.test(oldSrc)) throw new Error('no old parse');
  `)(src);
} catch (e) { oldCoverFailed = true; }
check('旧实现未过滤封面题（复现「黑先题集第一题白先封面」）', oldCoverFailed);
check('网站题保留 rule 字段供规则标注', /items\.push\([^)]*rule: p\.rule === 0 \? 'free' : 'forbidden'/.test(src));
check('页面说明明确写出连珠有禁手口径', fs.readFileSync(path.join(__dirname, 'index.html'), 'utf8').includes('连珠有禁手规则'));

console.log('\n通过 ' + pass + ' 项，失败 ' + fail + ' 项');
process.exit(fail ? 1 : 0);
