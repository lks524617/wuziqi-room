/* 回归：人机对弈在开局流程的 move 步骤必须交给引擎落子，而不是落入决策兜底卡死。
   复现场景：一手交换规则，玩家下黑 1、AI 选色后轮到白 2（一个 flow move 步骤）。 */
'use strict';
const fs = require('fs');
const vm = require('vm');
const path = require('path');
const dir = __dirname;
let pass = 0, fail = 0;
function ok(cond, msg) { if (cond) { pass++; console.log('PASS', msg); } else { fail++; console.log('FAIL', msg); } }

global.window = global;
require(path.join(dir, 'gomoku.js'));
const G = window.Gomoku;
const app = fs.readFileSync(path.join(dir, 'app.js'), 'utf8');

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

// 静态守卫：aiMaybeMove 必须把流程 move 步骤交给 aiEngineMove
const mm = extract('aiMaybeMove');
ok(/step\.t === 'move'\).*aiEngineMove\(\)/s.test(mm), '流程 move 步骤转交 aiEngineMove');
ok(!/aiDecision\(\); return;\s*\}\s*\}\s*if \(game\.turn/.test(mm), '不再对所有流程步骤无差别调用 aiDecision');
ok(extract('aiEngineMove').includes("cmd: 'ai'"), 'aiEngineMove 发送 ai 命令');

// 运行时：一手交换，玩家下黑 1 → AI 选白 → 轮到白 2 的 flow move 步骤
function scenario() {
  let game = G.createState('oneswap');
  const r1 = G.playMove(game, 6, 6, 0); // 玩家黑 1
  if (r1.ok) game = r1.state;
  const dec = G.decide(game, 1, { color: G.W }); // AI 后手选执白（保持）
  if (dec.ok) game = dec.state;

  const calls = [];
  const ctx = {
    mode: 'ai', game, aiThinking: false, aiCandidatePending: false, aiLastInfo: '',
    aiActor: () => 1, aiColor: () => G.colorBySeat(game, 1),
    aiOpening: null, aiOpeningMatch: null, aiBanned: [], aiStyle: 'balanced',
    $: () => ({ classList: { contains: () => false, toggle: () => {}, remove: () => {}, add: () => {} } }),
    G, B: G.B, W: G.W, E: G.E, N: 15,
    AI_LEVELS: { 3000: { label: '顶尖', rating: 3000, candCount: 8 } },
    AI_STYLES: { balanced: { label: '均衡' } },
    aiLevel: 3000,
    aiBudgetLast: 0, aiClock: 600000, aiGameMinutes: 10,
    aiTimeBudget: () => 4500, fmtAiClock: () => '10:00',
    aiEngineOptions: () => ({ caution: 5, threads: 1, hashMb: 256, nodesCap: 0, strength: 100 }),
    AI_FULL_POWER_PLIES: 15, aiIsFullPower: () => true, aiPowerLabel: () => '开局满血一选',
    INSIGHT_RULE_ID: { oneswap: 5, freestyle: 0, rif: 4 },
    insightToken: 3, insightBooted: true,
    insightWorker: { postMessage: m => calls.push(['post', m]) },
    insightEnsureWorker: () => true,
    renderAIPanel: () => {}, updateGameUI: () => {}, playTap: () => {},
    toast: m => calls.push(['toast', m]),
    pushHistory: () => {}, applyState: s => { game = s; ctx.game = s; },
    aiPlayPoint: () => calls.push(['playPoint']),
    aiDecision: () => calls.push(['decision']),
    window: { AIOpening: null }
  };
  // actorOf 在 app.js 中位于更靠后处且与本测试无关，直接内联等价实现。
  const actorOfSrc = 'function actorOf(s) { var step = G.currentStep(s);'
    + ' if (!step) return G.seatByColor(s, s.turn);'
    + ' if (step.t === "move") return step.actorByRole ? (step.actorByRole === "first" ? s.firstSeat : s.secondSeat) : G.seatByColor(s, step.color);'
    + ' return G.stepChooser(s, step); }';
  const src = actorOfSrc + '\n' + extract('aiEngineMove') + '\n' + extract('aiMaybeMove') + '\naiMaybeMove();';
  vm.runInNewContext(src, ctx, { timeout: 3000 });
  return calls;
}

const calls = scenario();
const post = calls.find(c => c[0] === 'post' && c[1] && c[1].cmd === 'ai');
ok(!!post, '白 2 流程步骤触发引擎搜索（不再卡死）');
ok(post && post[1].ruleId === 5, '引擎规则 ID = 5（一手交换）');
ok(post && Array.isArray(post[1].moves) && post[1].moves.length === 1, '引擎收到 1 手历史（黑 1）');
ok(post && post[1].style === 'balanced', '开局满血期强制均衡一选（忽略所选风格）');
ok(!calls.some(c => c[0] === 'toast' && String(c[1]).includes('候选点')), '不再误报「无可用候选点」');
ok(!calls.some(c => c[0] === 'decision'), '未把 move 步骤当决策处理');

console.log('\n' + pass + ' passed, ' + fail + ' failed');
process.exit(fail ? 1 : 0);
