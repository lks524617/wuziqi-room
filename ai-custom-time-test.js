/* 回归：自定义局时必须真正下发引擎，不能永远 3 秒一手。
 * 旧 bug：aiEngineMove 算了动态预算 aiBudgetLast，但 worker 的 aiMove 仍按档位
 * 写死的 movetimeMs（3000 档 = 3000ms）和固定节点搜索；面板 budgetText 也读档位固定值。
 * 本测试用 new Function 跑旧式截止逻辑，证明"设任意局时都被 3000ms 封顶"，
 * 再校验新实现用动态预算覆盖 cutoff/movetimeMs/nodesCap，并放宽看门狗与预算上限。 */
'use strict';
const fs = require('fs');
const vm = require('vm');
const assert = require('assert');
const path = require('path');

const app = fs.readFileSync(path.join(__dirname, 'app.js'), 'utf8');
const worker = fs.readFileSync(path.join(__dirname, 'insight-worker.js'), 'utf8');

let pass = 0, fail = 0;
function ok(name, fn) {
  try { fn(); pass++; console.log('PASS ' + name); }
  catch (e) { fail++; console.error('FAIL ' + name + ' :: ' + e.message); }
}

/* ---- 1. 复现旧 bug：档位固定截止把任意预算封顶到 3 秒 ---- */
ok('旧实现复现：任意动态预算都被档位 movetimeMs(3000) 封顶', () => {
  // 旧 aiMove 里不覆盖 opts，applyLimits 直接吃档位写死的 movetimeMs/nodesCap。
  const oldApplyLimits = `
    var sent = {};
    function cmd(s){ var m=/^INFO (\\w+) (.*)$/.exec(s); if(m) sent[m[1]]=m[2]; }
    function applyLimits(opts){
      cmd('INFO MAX_NODE ' + opts.nodesCap);
      if (opts.cutoff !== 'nodes' && opts.movetimeMs > 0) {
        cmd('INFO TIMEOUT_TURN ' + Math.round(opts.movetimeMs));
      } else {
        cmd('INFO TIMEOUT_TURN 3600000');
      }
    }
    applyLimits(opts);
    return sent;
  `;
  const profile3000 = { cutoff: 'hybrid', nodesCap: 1500000, movetimeMs: 3000 };
  const fn = new Function('opts', oldApplyLimits);
  const sent = fn(profile3000);
  assert.strictEqual(sent.TIMEOUT_TURN, '3000', '旧实现应把引擎截止写成 3000ms（3 秒）');
  assert.strictEqual(sent.MAX_NODE, '1500000', '旧实现还应带固定节点上限');
  // 玩家即便设 60 分钟局时（动态预算 60000ms），旧实现下发的仍是 3000ms。
  assert.ok(Number(sent.TIMEOUT_TURN) < 60000, '旧实现对长局时无效，正是用户反馈的现象');
});

/* ---- 2. 新实现：worker 用动态预算覆盖截止条件 ---- */
ok('worker aiMove 用动态预算覆盖 cutoff/movetimeMs/nodesCap', () => {
  assert(/opts\.cutoff = 'movetime';/.test(worker), '未把截止改为纯时间');
  assert(/opts\.nodesCap = 0;/.test(worker), '未清掉固定节点上限');
  assert(/opts\.movetimeMs = Math\.max\(200, formalBudget\);/.test(worker), '未把正式预算下发给引擎');
  const formal = /var formalBudget = Math\.max\(450, Math\.round\(budgetMs \* obvious\.factor\)\);/.exec(worker);
  assert(formal, '缺动态预算公式');
});

ok('aiMove 覆盖语句位于 formalBudget 之后（复杂度系数生效）', () => {
  const atFormal = worker.indexOf('var formalBudget =');
  const atSet = worker.indexOf('opts.movetimeMs = Math.max(200, formalBudget)');
  assert(atFormal > 0 && atSet > atFormal, 'movetimeMs 必须在 formalBudget 之后设置');
});

ok('worker 预算上限收紧到 20000ms（单手不会吞掉几分钟）', () => {
  assert(/var AIbudget = clampInt\(msg\.budgetMs, 200, 20000, 1500\);/.test(worker), '预算上限未收紧到 20s');
  assert(!/var AIbudget = clampInt\(msg\.budgetMs, 200, 600000, 1500\);/.test(worker), '残留 600 秒上限，会「等半天」');
});

ok('app 单手预算上限 12s，随局时对数增长而非线性暴涨', () => {
  assert(/const AI_MOVE_BUDGET_CAP = 12000;/.test(app), '缺 12s 单手上限');
  assert(/Math\.log2\(1 \+ aiGameMinutes\)/.test(app), '预算未按局时对数是长');
  // 用真实公式核对：小局时短、大局时被 12s 封顶，不会几分钟一手
  const cap = 12000;
  const budget = m => Math.max(600, Math.min(cap,
    Math.round(Math.log2(1 + m) / Math.log2(11) * 6000)));
  assert(budget(1) >= 600 && budget(1) <= 2500, '1 分钟局时应为短预算，实际 ' + budget(1));
  assert(budget(10) >= 5000 && budget(10) <= 7000, '10 分钟约 6s，实际 ' + budget(10));
  assert(budget(600) <= cap, '600 分钟必须被 12s 封顶，实际 ' + budget(600));
});

ok('引擎超时未回着法时有兜底落子，不会一个子都不下', () => {
  assert(/function sendFallback\(reason\)/.test(worker), '缺兜底落子函数');
  assert(/if \(!primary\.best\) \{ sendFallback\(/.test(worker), '均衡档未用兜底');
  assert(/if \(!multi\.best\) \{ sendFallback\(/.test(worker), '风格档未用兜底');
  assert(/complexity: 'fallback'/.test(worker), '兜底事件未标注 fallback');
});

/* ---- 3. app 侧：显示与看门狗都跟随动态预算 ---- */
ok('面板预算文字来自动态预算，不再读档位固定值', () => {
  const at = app.indexOf('function aiEngineMove()');
  assert(at >= 0, '找不到 aiEngineMove');
  const body = app.slice(at, at + 2200);
  assert(/const budgetText = \(aiBudgetLast \/ 1000\)\.toFixed\(1\)/.test(body), '预算文字未用 aiBudgetLast');
  assert(/自定义局时/.test(body), '预算文字未标明自定义局时');
  assert(!/Math\.round\(opts\.movetimeMs \/ 1000\)/.test(body), '仍读档位固定 movetimeMs 做显示');
});

ok('看门狗随动态预算放宽，不再用档位固定值', () => {
  assert(/watchdogMs: Math\.max\(opts\.watchdogMs, Math\.round\(aiBudgetLast \* 1\.7\) \+ 3000\)/.test(app),
    '看门狗未跟随动态预算');
});

/* ---- 4. 端到端：提取 worker 里真实的 applyLimits，观测引擎收到的命令 ---- */
function extractFn(name, src) {
  const at = src.indexOf('function ' + name + '(');
  assert(at >= 0, '找不到函数 ' + name);
  let i = src.indexOf(')', at) + 1, depth = 0, started = false;
  for (; i < src.length; i++) {
    if (src[i] === '{') { depth++; started = true; }
    else if (src[i] === '}') { depth--; if (started && depth === 0) { i++; break; } }
  }
  return src.slice(at, i);
}

ok('端到端：60 秒预算时引擎实际收到 60000ms 而非 3000ms', () => {
  const applyLimitsSrc = extractFn('applyLimits', worker);
  const send = `
    var sent = {};
    function cmd(s){ var m=/^INFO (\\w+) (.*)$/.exec(s); if(m) sent[m[1]]=m[2]; }
  `;
  const run = new Function('opts', send + applyLimitsSrc + '\napplyLimits(opts); return sent;');
  // aiMove 覆盖后的 opts：纯时间截止、无节点上限、预算 60000ms。
  const coveredOpts = { cutoff: 'movetime', nodesCap: 0, movetimeMs: 60000 };
  const sent = run(coveredOpts);
  assert.strictEqual(sent.TIMEOUT_TURN, '60000', '引擎截止应是 60000ms，实际 ' + sent.TIMEOUT_TURN);
  assert.strictEqual(sent.MAX_NODE, '0', '节点上限应清 0，实际 ' + sent.MAX_NODE);
  // 照抄 Meter Gomoku 复盘器：TIME_LEFT 给极大值，避免 Rapfi timectl 提前收手。
  assert.strictEqual(sent.TIME_LEFT, '6000000', 'TIME_LEFT 应为复盘器的 6000000，实际 ' + sent.TIME_LEFT);
});

console.log('\n通过 ' + pass + ' 项，失败 ' + fail + ' 项');
process.exit(fail ? 1 : 0);
