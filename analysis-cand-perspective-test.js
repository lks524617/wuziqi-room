/* 拆棋页「候选点胜率」口径回归（真实引擎，端到端）
   用户报的现象：黑 H8 才 1 子（轮白），棋盘候选圈和「分析路线」却显示 94% / 95%，
   被读成「白棋第 2 手胜率九十多」。
   根因：候选点＝「轮到方落在这里」，它的落子方就是轮到方，和引擎原生视角一致；
   旧代码把「落子方视角」的 1-w 翻转也套到候选上，于是白的 7% 变成了黑的 93%。
   本测试：真引擎算 → 取候选 → 过 app.js 的真实显示函数 → 断言数字没被翻转。
*/
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const Rapfi = require('./engine/rapfi-multi-simd128.js');

const app = fs.readFileSync(path.join(__dirname, 'app.js'), 'utf8');
const workerSrc = fs.readFileSync(path.join(__dirname, 'insight-worker.js'), 'utf8');
const engDir = path.join(__dirname, 'engine');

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
const funSrc = ['anScoreLabel', 'anCandWin', 'anCandWinText', 'anCandBlackWin',
  'anViewWin', 'anViewWinText', 'anMoverName'].map(grab).join('\n');

// 用真实的 app.js 显示函数，在「已落 N 手」的上下文里算显示值
function display(moveCount) {
  const sandbox = { anMoves: new Array(moveCount).fill({}), Math, isFinite, String, parseFloat, RegExp };
  vm.createContext(sandbox);
  vm.runInContext(funSrc, sandbox);
  return {
    candText: w => vm.runInContext('anCandWinText(' + JSON.stringify(w) + ')', sandbox),
    candVal: w => vm.runInContext('anCandWin(' + JSON.stringify(w) + ')', sandbox),
    oldText: w => vm.runInContext('anViewWinText(' + JSON.stringify(w) + ')', sandbox),
    cardText: w => vm.runInContext('anViewWinText(' + JSON.stringify(w) + ')', sandbox),
    mover: () => sandbox.anMoverName()
  };
}
function pct(txt) { return parseFloat(String(txt).replace('%', '')); }

function stdoutBody() {
  const marker = 'onReceiveStdout: function (line) {';
  const start = workerSrc.indexOf(marker);
  let i = start + marker.length, depth = 1;
  for (; i < workerSrc.length; i++) {
    if (workerSrc[i] === '{') depth++;
    else if (workerSrc[i] === '}') { depth--; if (!depth) return workerSrc.slice(start + marker.length, i); }
  }
  throw new Error('unclosed');
}

(async () => {
  const dataBuf = fs.readFileSync(path.join(engDir, 'rapfi-multi-simd128.data')).buffer.slice(0);
  const wasmBuf = fs.readFileSync(path.join(engDir, 'rapfi-multi-simd128.wasm'));
  const msgs = [];
  const selfObj = {
    name: '', location: { href: 'https://example.test/' },
    navigator: { hardwareConcurrency: 2 }, crossOriginIsolated: false,
    postMessage: m => msgs.push(m), addEventListener: () => {},
    __QJ_ENGINE_BASE__: 'https://example.test/engine/', __QJ_SHARECODE__: ''
  };
  const sandbox = {
    self: selfObj, setInterval, clearInterval, setTimeout, clearTimeout,
    Date, Math, JSON, Promise, Error, console, URL, URLSearchParams,
    Int8Array, SharedArrayBuffer, WeakSet, isFinite, parseFloat, parseInt, RegExp
  };
  vm.createContext(sandbox);
  vm.runInContext(workerSrc, sandbox);
  vm.runInContext('self.__qjStdoutCb = function (line) {' + stdoutBody() + '}', sandbox);

  const real = await Rapfi({
    locateFile: p => path.join(engDir, p),
    getPreloadedPackage: n => /\.data$/.test(n) ? dataBuf : null,
    wasmBinary: new Uint8Array(wasmBuf).buffer,
    onReceiveStdout: l => { try { vm.runInContext('self.__qjStdoutCb(' + JSON.stringify(l) + ')', sandbox); } catch (e) {} },
    onReceiveStderr: () => {}, setStatus: () => {}
  });
  sandbox.engine = { sendCommand: s => real.sendCommand(s) };
  sandbox.booted = true;
  vm.runInContext("applySetup(1, {caution:5, threads:1, hashMb:128, cutoff:'nodes', nodesCap:0, ttClear:'game', strength:100}, true)", sandbox);

  async function frame(moves) {
    msgs.length = 0;
    vm.runInContext('self.onmessage({data:' + JSON.stringify({
      cmd: 'analyze', token: 1, mode: 'analysis', moves, ruleId: 0,
      options: { threads: 1, hashMb: 128, caution: 5, cutoff: 'nodes', nodesCap: 0, ttClear: 'game', strength: 100 },
      count: 3, movetimeMs: 0
    }) + '})', sandbox);
    await new Promise(r => setTimeout(r, 2500));
    const f = msgs.filter(m => m.evt === 'analyze-frame' || m.evt === 'analyze-done').pop();
    vm.runInContext('self.onmessage({data:' + JSON.stringify({ cmd: 'analyze-stop', token: 1 }) + '})', sandbox);
    await new Promise(r => setTimeout(r, 250));
    return f;
  }

  console.log('=== 1) 黑 H8 一子（轮白）：候选到底是几个百分点 ===');
  {
    const f = await frame([{ x: 7, y: 7, color: 1 }]);
    if (!f) { check('拿到引擎帧', false); }
    else {
      const d = display(1);
      const c1 = (f.candidates || [])[0];
      check('引擎主候选胜率 < 20%（白方劣）', c1 && c1.win < 0.2, 'win=' + (c1 && c1.win));
      const shownTxt = d.candText(c1.win);
      check('★候选圈显示 = 引擎原始值（个位数），不是 90 多',
        pct(shownTxt) < 20, shownTxt + ' (win=' + c1.win + ')');
      check('★旧实现在同一数据上会显示 90 多（复现用户报的 bug）',
        pct(d.oldText(c1.win)) > 80, d.oldText(c1.win));
      check('显示值与引擎值相差 ≤ 1 个百分点',
        Math.abs(pct(shownTxt) - Math.round(c1.win * 100)) <= 1, shownTxt + ' vs ' + c1.win);
      check('候选配色取黑方胜率（黑优=红）', d.candVal(c1.win) < 0.2);
    }
  }

  console.log('\n=== 2) 黑 H8 白 H7（轮黑）：此时候选 90 多才是对的 ===');
  {
    const f = await frame([{ x: 7, y: 7, color: 1 }, { x: 7, y: 6, color: 2 }]);
    if (!f) { check('拿到引擎帧', false); }
    else {
      const d = display(2);
      const c1 = (f.candidates || [])[0];
      check('引擎主候选胜率 > 80%（黑方大优）', c1 && c1.win > 0.8, 'win=' + (c1 && c1.win));
      check('★候选圈显示 90 多（轮到黑，黑方候选，正确）', pct(d.candText(c1.win)) > 80, d.candText(c1.win));
      check('大卡（上一手白）显示个位数，与候选不同口径但各自都标了视角',
        pct(d.cardText(c1.win)) < 20, d.cardText(c1.win));
      check('落子方判定：2 手=白', d.mover() === '白', d.mover());
    }
  }

  console.log('\n结果: ' + pass + ' 通过 / ' + fail + ' 失败');
  process.exit(fail ? 1 : 0);
})();