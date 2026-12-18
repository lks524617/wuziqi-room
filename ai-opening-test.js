/* 人机开局策略回归测试：指南数据、平衡打数、交换、候选点、页面接线 */
'use strict';
const fs = require('fs');
const vm = require('vm');
const path = require('path');
const dir = __dirname;
let pass = 0, fail = 0;
function ok(cond, msg) { if (cond) { pass++; console.log('PASS', msg); } else { fail++; console.log('FAIL', msg); } }
function eq(a, b, msg) { ok(a === b, msg + ' (' + JSON.stringify(a) + ')'); }

global.window = global;
require(path.join(dir, 'openings-data.js'));
require(path.join(dir, 'gomoku.js'));
require(path.join(dir, 'ai-opening.js'));
const D = window.OPENING_DATA, AO = window.AIOpening, G = window.Gomoku;

ok(D.openings.length >= 200, '指南开局数量 ' + D.openings.length);
eq(D.version, 1, '数据版本');
const twoBalanced = D.openings.filter(o => o.evals.some(e => e[0] === 2 && e[1] === '平衡'));
ok(twoBalanced.length >= 2, '存在 2 打平衡开局 ' + twoBalanced.length);
const tenBalanced = D.openings.filter(o => o.evals.some(e => e[0] > 0 && e[0] <= 10 && e[1] === '平衡'));
ok(tenBalanced.length >= 50, '10 打以内平衡开局 ' + tenBalanced.length);
const hanxian = D.openings.find(o => o.name === '寒险');
ok(hanxian && hanxian.evals.some(e => e[0] === 5 && e[1] === '平衡'), '寒险页 5 打平衡解析正确');
ok(hanxian && hanxian.a.length >= 4, '寒险 a 打点解析正确');

// PDF 解析回归：15.3 号 a 点编号不能被当成手数，否则黑 3 会被挤掉
const ruixian = D.openings.find(x => x.name === '瑞险');
eq(ruixian.moves.length, 4, '瑞险只有 4 手，不含 a 点编号伪手数');
ok(ruixian.moves[0][0] === 7 && ruixian.moves[0][1] === 7 &&
   ruixian.moves[1][0] === 7 && ruixian.moves[1][1] === 6 &&
   ruixian.moves[2][0] === 7 && ruixian.moves[2][1] === 9,
   '瑞险前三手为 H8/H7/H10（标准瑞星），不是 H8/H7/I10');
ok(ruixian.a.some(p => p[0] === 8 && p[1] === 9), '瑞险 a2 点被正确解析为 a 点而非手数');
eq(AO.canonicalGroup(ruixian), '瑞星', '瑞险按前三手归瑞星');
ok(/^瑞星·瑞险/.test(AO.openingLabel(ruixian, 'rif')), '开局面板显示瑞星·瑞险');
let misfiled = 0;
D.openings.forEach(x => { if (AO.canonicalGroup(x) !== x.group) misfiled++; });
eq(misfiled, 0, '全部 243 个开局分组与前三手形状一致（无污染）');

// 用户截图回归：黑 H8、白 H9 后，AI 黑 3 不能再走到被污染的 I6
const scBoard = new Array(225).fill(0);
scBoard[7 * 15 + 7] = 1; scBoard[8 * 15 + 7] = 2;
const scMoves = [{ x: 7, y: 7, color: 1 }, { x: 7, y: 8, color: 2 }];
const scPt = AO.guideMovePoint(G, { board: scBoard, moves: scMoves }, { t: 'move', color: G.B, area: 2 }, 'rif');
ok(scPt && !(scPt.x === 8 && scPt.y === 5), '黑 H8 白 H9 后 AI 黑 3 不再走错误 I6');

for (const rule of ['rif', 'yamaguchi', 'sosof8', 'taraguchi10']) {
  const o = AO.pickOpening(rule, 12345);
  ok(o, rule + ' 可选出开局：' + (o && o.id));
  ok(AO.balanceInfo(o).balanced, rule + ' 开局为平衡开局');
  if (rule === 'rif') ok(AO.balanceInfo(o).evals.some(e => e[0] === 2 && e[1] === '平衡'), 'rif 严格用 2 打平衡开局');
  if (rule === 'taraguchi10') ok(o.evals.some(e => e[0] === 10 && e[1] === '平衡'), '塔十必须按 10 打平衡选开局');
  if (rule === 'sosof8') ok(AO.numberFor(rule, o, 1, 1, 8) <= 8, 'sosof8 打数不超过 8');
  if (rule === 'yamaguchi') ok(AO.numberFor(rule, o, 1, 1, 30) === AO.balanceInfo(o).maxBalanced, '山口取极大平衡打数');
}

// 用指南前三手识别开局（含镜像）
const o = D.openings.find(x => x.name === '寒险');
let s = G.createState('rif');
for (let i = 0; i < 3; i++) { const r = G.playMove(s, o.moves[i][0], o.moves[i][1], 0); ok(r.ok, '摆第 ' + (i + 1) + ' 手'); if (r.ok) s = r.state; }
const hint = s.moves.map(m => ({ x: m.x, y: m.y, color: m.color }));
const m3 = AO.matchBoard(s.board, 3, hint);
ok(m3, '可按前三手识别开局');
ok(m3 && m3.opening.moves.slice(0, 3).every((p, i) => p[0] === o.moves[i][0] && p[1] === o.moves[i][1]), '识别结果前三手一致');

// 镜像变换仍可识别
const mirrored = hint.map(p => ({ x: 14 - p.x, y: p.y, color: p.color }));
const mm = AO.matchBoard(new Array(225).fill(0), 3, mirrored);
ok(mm, '镜像开局仍可识别');

// 交换决策：黑优则白方交换，白优则黑方交换，均衡不交换
const fake = { evals: [[2, '平衡', 0], [6, '黑胜', 0]] };
eq(AO.swapByOpening({ evals: [[3, '黑胜', 0]], a: [] }, G.W), true, '黑优·白方交换');
eq(AO.swapByOpening({ evals: [[3, '黑胜', 0]], a: [] }, G.B), false, '黑优·黑方不交换');
eq(AO.swapByOpening({ evals: [[3, '白近胜', 0]], a: [] }, G.B), true, '白优·黑方交换');
eq(AO.swapByOpening({ evals: [[2, '平衡', 0]], a: [] }, G.W), false, '均衡不交换');

// 候选点：2 / 8 / 10 打均给足、无重复、无禁手
const board = s.board.slice();
let st = G.createState('yamaguchi');
for (let i = 0; i < 3; i++) { const r = G.playMove(st, o.moves[i][0], o.moves[i][1], 0); if (r.ok) st = r.state; }
for (const payload of [{ value: 5 }, { swap: false }]) { const r = G.decide(st, payload.value ? 0 : 1, payload); if (r.ok) st = r.state; }
{ const r = G.playMove(st, o.moves[3][0], o.moves[3][1], 1); ok(r.ok, '摆白 4'); if (r.ok) st = r.state; }
for (const count of [2, 8, 10]) {
  const pts = AO.candidatePoints(G, st, { t: 'candidates' }, m3 || { opening: o, t: 0 }, count);
  eq(pts.length, count, '候选点数量 ' + count);
  eq(new Set(pts.map(p => p.x + ',' + p.y)).size, count, '候选点不重复 ' + count);
  for (const p of pts) {
    const tmp = st.board.slice(); tmp[p.y * 15 + p.x] = G.B;
    ok(!G.forbiddenMove(tmp, p.x, p.y), '候选点非禁手 ' + p.x + ',' + p.y);
  }
}

// 页面接线
const html = fs.readFileSync(path.join(dir, 'index.html'), 'utf8');
ok(html.includes('openings-data.js?v=2'), '页面引入开局数据');
ok(/ai-opening\.js\?v=\d+/.test(html), '页面引入开局策略');
ok(/app\.js\?v=\d+/.test(html), '页面引入 app');
ok(html.includes('id="ai-opening"'), '页面显示开局信息');
const app = fs.readFileSync(path.join(dir, 'app.js'), 'utf8');
ok(app.includes('AIOpening.pickOpening'), 'app 调用开局选取');
ok(app.includes('swapByOpening'), 'app 调用交换决策');
ok(app.includes('numberFor'), 'app 调用打数决策');
ok(app.includes('candidatePoints'), 'app 调用候选点生成');
ok(app.includes('pickCandidate'), 'app 调用候选点选择');
ok(app.includes('AO.balanceInfo(chosen).favor'), 'app 按指南倾向决定交换');
ok(app.includes('actorOf(game) !== aiActor()'), '修复开局 move 步骤 AI 不落子问题');

/* ---- 运行时：把 app.js 的 aiDecision 抽出来在 mock 环境跑一遍 ---- */
function extract(name) {
  const m = app.match(new RegExp('function ' + name + '\\s*\\([^)]*\\)'));
  if (!m) throw new Error('missing ' + name);
  const src = m.index;
  let i = src + m[0].length, depth = 0, started = false;
  for (; i < app.length; i++) {
    if (app[i] === '{') { depth++; started = true; }
    else if (app[i] === '}') { depth--; if (started && depth === 0) { i++; break; } }
  }
  return app.slice(src, i);
}
function harness(game, aiSeat, chosen) {
  const calls = [];
  const ctx = {
    window: { AIOpening: AO }, AIOpening: AO, Gomoku: G, G, game,
    aiActor: () => aiSeat, aiOpening: chosen || null, aiOpeningMatch: null,
    aiLastInfo: '', toast: msg => calls.push(['toast', msg]),
    pushHistory: () => {}, applyState: s => { game = s; ctx.game = s; }, playTap: () => {},
    renderAIPanel: () => calls.push(['render']), aiMaybeMove: () => {},
    colorName: c => c === G.B ? '黑方' : '白方',
    B: G.B, W: G.W, E: G.E, N: 15,
    G_decide: null
  };
  ctx.window.AIOpening = AO;
  const origDecide = G.decide;
  G.decide = (state, actor, payload) => { calls.push(['decide', payload]); const r = origDecide(state, actor, payload); return r; };
  G.playMove = ((orig) => (state, x, y, actor) => { calls.push(['move', x, y]); return orig(state, x, y, actor); })(G.playMove);
  const src = extract('aiOpeningSummary') + '\n' + extract('actorOf') + '\n' + extract('aiDecision') + '\n';
  vm.runInNewContext(src + 'aiDecision();', ctx, { timeout: 3000 });
  G.decide = origDecide;
  calls.ctx = ctx;
  return calls;
}
const badOpen = D.openings.find(x => x.name === '溪曾');
let g1 = G.createState('rif');
for (let i = 0; i < 3; i++) { const r = G.playMove(g1, badOpen.moves[i][0], badOpen.moves[i][1], 0); if (r.ok) g1 = r.state; }
const c1 = harness(g1, 1);
const sw = c1.find(c => c[0] === 'decide');
ok(sw && sw[1].swap === true, '对手不平衡开局 → AI 白方直接交换');
ok(c1.ctx.game.seatColor[0] === G.W && c1.ctx.game.seatColor[1] === G.B, '交换后人类执白、AI 执黑');
ok(/Rapfi 执黑方，你执白方/.test(c1.ctx.aiLastInfo), '交换后 AI 面板明确提示新旧执色');
ok(c1.some(c => c[0] === 'render'), 'AI 决策后立即刷新面板状态');
ok(/const humanColorNow = mode === 'ai' \? G\.colorBySeat\(game, humanActor\(\)\) : aiHumanColor;/.test(app), '玩家卡按交换后的实时执色显示');

// 塔十分支：只要有 10 个合法候选，即使开局在 10 打是黑胜，也走山口 10 打，
// 不能走塔拉把最后的白方交换权交给对手。
let g4 = G.createState('taraguchi10');
for (const a of [
  { m: [7, 7, 0] }, { d: [1, { swap: true }] }, { m: [6, 8, 0] }, { d: [1, { swap: false }] },
  { m: [8, 7, 1] }, { d: [0, { swap: false }] }, { m: [9, 7, 0] }
]) { const r = a.m ? G.playMove(g4, ...a.m) : G.decide(g4, ...a.d); if (r.ok) g4 = r.state; }
eq(G.currentStep(g4).t, 'branch', '塔十到达分支步骤');
const blackWin10 = D.openings.find(x => x.evals.some(e => e[0] === 10 && /黑胜|黑近胜/.test(e[1])));
const c4 = harness(g4, 1, blackWin10);
const branch = c4.find(c => c[0] === 'decide');
ok(branch && branch[1].option === 'yamaguchi', '塔十有 10 候选时即使 10 打黑胜也走山口，不给对手交换黑棋');

// 后手方交换成黑方后，开局 move 步骤必须按指南定式手走，不能让引擎算最强点。
// 截图局面：黑 1 H8、白 2 H9、AI 后手交换执黑，此时轮到 AI 摆黑 3。
let g5 = G.createState('taraguchi10');
for (const a of [{ m: [7, 7, 0] }, { d: [1, { swap: true }] }, { m: [7, 6, 0] }]) {
  const r = a.m ? G.playMove(g5, ...a.m) : G.decide(g5, ...a.d);
  if (r.ok) g5 = r.state;
}
eq(G.currentStep(g5).t, 'swap', 'AI 后手交换后到达黑方决策');
const pref = AO.matchBoardPreferred(g5.board, 2, g5.moves.map(m => ({ x: m.x, y: m.y, color: m.color })), 'taraguchi10');
ok(pref && pref.opening.evals.some(e => e[0] === 10 && e[1] === '平衡'), '多变例匹配优先选 10 打平衡开局');
const gmove = AO.guideMovePoint(G, g5, { t: 'move', color: G.B, area: 2, label: '黑 3' }, 'taraguchi10');
ok(gmove && gmove.x === 9 && gmove.y === 5, 'AI 黑 3 走指南定式 J10 而非引擎最强点 I6');
ok(/AO\.guideMovePoint\(G, game, step, game\.rule\)/.test(app), 'app 开局 move 步骤走指南定式');
ok(/连珠开局一律先按《漱星阁开局指南》/.test(app), 'app 明确开局不走引擎最强点');
ok(/matchBoardPreferred/.test(app) === false || typeof AO.matchBoardPreferred === 'function', '平衡变例匹配接口可用');

const goodOpen = AO.pickOpening('yamaguchi', 777);
let g2 = G.createState('yamaguchi');
for (let i = 0; i < 3; i++) { const r = G.playMove(g2, goodOpen.moves[i][0], goodOpen.moves[i][1], 0); if (r.ok) g2 = r.state; }
const c2 = harness(g2, 0, goodOpen);
const num = c2.find(c => c[0] === 'decide');
ok(num && num[1].value === AO.balanceInfo(goodOpen).maxBalanced, '山口 AI 报出极大平衡打数 ' + (num && num[1].value));

let g3 = G.createState('rif');
for (let i = 0; i < 3; i++) { const r = G.playMove(g3, goodOpen.moves[i][0], goodOpen.moves[i][1], 0); if (r.ok) g3 = r.state; }
const skip = G.decide(g3, 1, { swap: false }); if (skip.ok) g3 = skip.state;
const r4 = G.playMove(g3, goodOpen.moves[3][0], goodOpen.moves[3][1], 1); if (r4.ok) g3 = r4.state;
const c3 = harness(g3, 0, goodOpen);
const cands = c3.find(c => c[0] === 'decide');
ok(cands && cands[1].points && cands[1].points.length === 2, '五手两打给出 2 个候选点');

// 回归：对手走出指南外的白 4 时，不能再拿天元周围的随机空点冒充定式候选。
const offGuide = [];
for (const p of [[7,7,1],[7,6,2],[9,5,1],[10,10,2]]) offGuide.push({ x: p[0], y: p[1], color: p[2] });
const offBoard = new Array(225).fill(0);
offGuide.forEach(p => { offBoard[p.y * 15 + p.x] = p.color; });
const offMatch = AO.matchBoard(offBoard, 4, offGuide);
const offGame = { board: offBoard, moves: offGuide };
ok(AO.guidePoints(G, offGame, offMatch, 2).length === 0, '指南无记载分支不返回随机候选点');
ok(AO.candidatePoints(G, offGame, { t: 'candidates', count: 2 }, offMatch, 2).length === 2, '老路径仍可兜底（正式对局不调用）');

// 页面与 worker 必须走引擎实算候选
ok(app.includes('aiEngineCandidates'), 'app 用引擎实算候选点');
ok(app.includes("cmd: 'ai-candidates'"), 'app 向 worker 请求候选点');
const worker = fs.readFileSync(path.join(dir, 'insight-worker.js'), 'utf8');
ok(worker.includes("msg.cmd === 'ai-candidates'"), 'worker 接收候选点搜索命令');
ok(worker.includes('ai-candidates-done'), 'worker 回传引擎候选点');
ok(!/insight-worker\.js\?v=24/.test(app), 'worker 版本号已更新');

// 运行时：引擎候选回填后能正确落到 decide，且对称等价点不会凑数
function extract(name) {
  const marker = 'function ' + name + '(';
  const src = app.indexOf(marker);
  if (src < 0) throw new Error('missing ' + name);
  let i = app.indexOf(')', src) + 1, depth = 0, started = false;
  for (; i < app.length; i++) {
    if (app[i] === '{') { depth++; started = true; }
    else if (app[i] === '}') { depth--; if (started && depth === 0) { i++; break; } }
  }
  return app.slice(src, i);
}
function applyCtx() {
  const calls = [];
  const ctx = {
    aiCandidatePending: true, aiCandidateCtx: { count: st.n || 2, prefer: [], matched: null },
    aiThinking: true, game: st, G, B: G.B, N: 15, window: { AIOpening: AO },
    aiActor: () => 0, aiOpeningSummary: () => '',
    pushHistory: () => {}, applyState: s => { calls.push(['state', s]); }, playTap: () => {},
    toast: m => calls.push(['toast', m]), renderAIPanel: () => {}, aiMaybeMove: () => calls.push(['next'])
  };
  return { ctx, calls };
}
const applySrc = extract('aiCandidateApply') + '\naiCandidateApply(POINTS, null);';
const goodPts = AO.candidatePoints(G, st, { t: 'candidates' }, m3 || { opening: o, t: 0 }, st.n || 2);
if (goodPts.length >= (st.n || 2)) {
  const r1 = applyCtx(); r1.ctx.POINTS = goodPts;
  vm.runInNewContext(applySrc.replace('POINTS', 'POINTS'), Object.assign(r1.ctx, { POINTS: goodPts }), { timeout: 3000 });
  ok(r1.calls.some(c => c[0] === 'state'), '引擎候选回填后落到 decide');
  ok(!r1.calls.some(c => c[0] === 'toast'), '正常候选不报错');
}
const r2 = applyCtx();
const dupPts = goodPts.slice(); if (dupPts.length) dupPts[dupPts.length - 1] = dupPts[0];
vm.runInNewContext(applySrc, Object.assign(r2.ctx, { POINTS: dupPts }), { timeout: 3000 });
ok(r2.calls.some(c => c[0] === 'toast'), '重复候选点被拒绝');

console.log('\n' + pass + ' passed, ' + fail + ' failed');
process.exit(fail ? 1 : 0);
