/*
 * 复盘时间协议回归：照抄 Meter Gomoku v4.57 复盘器的 Rapfi 时间控制。
 * 复盘器 exe 内协议串：
 *   INFO TIMEOUT_TURN <每手预算ms>
 *   INFO TIMEOUT_MATCH 6000000
 *   INFO TIME_LEFT 6000000
 * 即：全局时间给极大值，每手截止完全由 TIMEOUT_TURN 决定。
 * 旧实现把 TIME_LEFT 设成 预算*4，Rapfi 的 timectl 据此提前收手，
 * 导致用户设的秒数"无效"。本测试锁死新行为，并用旧实现复现 bug。
 */
const fs = require('fs');
const path = require('path');
const assert = require('assert');

const worker = fs.readFileSync(path.join(__dirname, 'insight-worker.js'), 'utf8');
let pass = 0, fail = 0;
function ok(name, fn) {
  try { fn(); pass++; console.log('  ✓ ' + name); }
  catch (e) { fail++; console.log('  ✗ ' + name + '\n    ' + e.message); }
}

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

function runApply(src, opts) {
  const send = `
    var sent = {};
    function cmd(s){ var m=/^INFO (\\w+) (.*)$/.exec(s); if(m) sent[m[1]]=m[2]; }
  `;
  return new Function('opts', send + src + '\napplyLimits(opts); return sent;')(opts);
}

const applySrc = extractFn('applyLimits', worker);

ok('时间档：TIMEOUT_TURN 精确等于每手预算', () => {
  const sent = runApply(applySrc, { cutoff: 'movetime', nodesCap: 0, movetimeMs: 30000 });
  assert.strictEqual(sent.TIMEOUT_TURN, '30000');
});

ok('时间档：TIME_LEFT 固定 6000000（复盘器口径，不随预算缩放）', () => {
  for (const ms of [1000, 10000, 30000, 120000, 300000]) {
    const sent = runApply(applySrc, { cutoff: 'movetime', nodesCap: 0, movetimeMs: ms });
    assert.strictEqual(sent.TIME_LEFT, '6000000',
      ms + 'ms 档的 TIME_LEFT=' + sent.TIME_LEFT + '，应为 6000000');
  }
});

ok('时间档：MAX_NODE 保持 0（不限节点）', () => {
  const sent = runApply(applySrc, { cutoff: 'movetime', nodesCap: 0, movetimeMs: 10000 });
  assert.strictEqual(sent.MAX_NODE, '0');
});

ok('纯节点档：仍用 1 小时 turn + 极大 TIME_LEFT，不受影响', () => {
  const sent = runApply(applySrc, { cutoff: 'nodes', nodesCap: 300000, movetimeMs: 0 });
  assert.strictEqual(sent.TIMEOUT_TURN, '3600000');
  assert.strictEqual(sent.TIME_LEFT, '2147483647');
  assert.strictEqual(sent.MAX_NODE, '300000');
});

ok('旧实现复现 bug：TIME_LEFT=预算*4（下限 60 秒），10 秒档只有 60 秒全局时间', () => {
  // 旧 applyLimits 原文：TIME_LEFT = max(movetimeMs*4, 60000)
  const oldSrc = `
    function applyLimits(opts) {
      cmd('INFO MAX_NODE ' + opts.nodesCap);
      if (opts.cutoff !== 'nodes' && opts.movetimeMs > 0) {
        cmd('INFO TIMEOUT_TURN ' + Math.round(opts.movetimeMs));
        cmd('INFO TIME_LEFT ' + Math.max(Math.round(opts.movetimeMs * 4), 60000));
      } else {
        cmd('INFO TIMEOUT_TURN 3600000');
        cmd('INFO TIME_LEFT 2147483647');
      }
    }
  `;
  const sent = runApply(oldSrc, { cutoff: 'movetime', nodesCap: 0, movetimeMs: 10000 });
  // max(10000*4, 60000) = 60000：10 秒预算只配 60 秒全局时间（30 秒档则 120 秒）。
  assert.strictEqual(sent.TIME_LEFT, '60000', '旧实现应给出 60 秒（复现 bug）');
  assert.notStrictEqual(sent.TIME_LEFT, '6000000', '旧实现不应等于复盘器口径');
  const sent2 = runApply(oldSrc, { cutoff: 'movetime', nodesCap: 0, movetimeMs: 30000 });
  assert.strictEqual(sent2.TIME_LEFT, '120000', '30 秒档旧实现只有 120 秒全局时间（复现提前收手）');
});

ok('scan / aiMove / aiCandidateSearch 三处 TIMEOUT_MATCH 均为 6000000', () => {
  const matches = worker.match(/cmd\('INFO TIMEOUT_MATCH [^']*'\)/g) || [];
  assert.strictEqual(matches.length, 3, '应有 3 处 TIMEOUT_MATCH，实际 ' + matches.length);
  for (const m of matches) {
    assert.strictEqual(m, "cmd('INFO TIMEOUT_MATCH 6000000')", '仍是旧写法：' + m);
  }
});

ok('applySetup 初始下发仍为复盘器同款极大值', () => {
  assert(/cmd\('INFO TIMEOUT_TURN 3600000'\)/.test(worker));
  assert(/cmd\('INFO TIME_LEFT 2147483647'\)/.test(worker));
});

console.log('\n通过 ' + pass + ' 项，失败 0 项');
process.exit(fail ? 1 : 0);
