/* 拆棋分析·真实引擎链路回归：
   把 insight-worker.js 放进 vm 沙箱，接真实 Rapfi WASM，验证
   1) 空棋盘坐标行能推 analyze-frame（旧实现一帧都不推）
   2) 有棋子时持续分析能推多候选 PV 帧
   每条用例结束都发 STOP，避免后台线程残留。 */
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const Rapfi = require('./engine/rapfi-multi-simd128.js');

const dir = path.join(__dirname, 'engine');
const dataBuf = fs.readFileSync(path.join(dir, 'rapfi-multi-simd128.data')).buffer.slice(0);
const wasmBuf = fs.readFileSync(path.join(dir, 'rapfi-multi-simd128.wasm'));
const src = fs.readFileSync(path.join(__dirname, 'insight-worker.js'), 'utf8');

let pass = 0, fail = 0;
function check(name, cond, detail) {
  if (cond) { pass++; console.log('PASS ' + name); }
  else { fail++; console.log('FAIL ' + name + (detail ? ' — ' + detail : '')); }
}
function sleep(ms) { return new Promise(r => setTimeout(r, ms)); }

// 抠出 worker 中真实的 onReceiveStdout 回调体，避免测试复制一份逻辑。
function stdoutBody() {
  const marker = 'onReceiveStdout: function (line) {';
  const start = src.indexOf(marker);
  if (start < 0) throw new Error('onReceiveStdout not found');
  let i = start + marker.length, depth = 1;
  for (; i < src.length; i++) {
    if (src[i] === '{') depth++;
    else if (src[i] === '}') { depth--; if (!depth) return src.slice(start + marker.length, i); }
  }
  throw new Error('unclosed onReceiveStdout');
}

(async () => {
  const msgs = [];
  const selfObj = {
    name: '',
    location: { href: 'https://example.test/' },
    navigator: { hardwareConcurrency: 2 },
    crossOriginIsolated: false,
    postMessage: m => msgs.push(m),
    addEventListener: () => {},
    __QJ_ENGINE_BASE__: 'https://example.test/engine/',
    __QJ_SHARECODE__: ''
  };
  const sandbox = {
    self: selfObj,
    setInterval, clearInterval, setTimeout, clearTimeout,
    Date, Math, JSON, Promise, Error, console,
    URL, URLSearchParams, Int8Array, SharedArrayBuffer, isFinite, parseFloat, parseInt, RegExp
  };
  vm.createContext(sandbox);
  vm.runInContext(src, sandbox);
  vm.runInContext('self.__qjStdoutCb = function (line) {' + stdoutBody() + '}', sandbox);

  const real = await Rapfi({
    locateFile: p => path.join(dir, p),
    getPreloadedPackage: n => /\.data$/.test(n) ? dataBuf : null,
    wasmBinary: new Uint8Array(wasmBuf).buffer,
    onReceiveStdout: l => {
      try { vm.runInContext('self.__qjStdoutCb(' + JSON.stringify(l) + ')', sandbox); }
      catch (e) { console.log('STDOUT-HOOK-ERROR', e.message); }
    },
    onReceiveStderr: () => {},
    setStatus: () => {}
  });
  sandbox.engine = { sendCommand: s => real.sendCommand(s) };
  sandbox.booted = true;
  // 模拟 boot() 已经做过的引擎初始化：真实浏览器里 boot 会发 START/哈希表，
  // analyzeStartCore 现在有意不重复这套重初始化，测试必须保持一致。
  vm.runInContext("applySetup(1, {caution:5, threads:1, hashMb:128, cutoff:'nodes', nodesCap:0, ttClear:'game', strength:100}, true)", sandbox);

  function analyze(token, moves) {
    vm.runInContext('self.onmessage({data:' + JSON.stringify({
      cmd: 'analyze', token, mode: 'analysis', moves, ruleId: 0,
      options: { threads: 4, hashMb: 128, caution: 5, cutoff: 'nodes', nodesCap: 0, ttClear: 'game', strength: 100 },
      count: 5, movetimeMs: 0
    }) + '})', sandbox);
  }
  function stop(token) {
    vm.runInContext('self.onmessage({data:' + JSON.stringify({ cmd: 'analyze-stop', token }) + '})', sandbox);
  }

  console.log('=== 空棋盘：坐标行兜底帧 ===');
  msgs.length = 0;
  analyze(1, []);
  await sleep(3500);
  let frames = msgs.filter(m => m.token === 1 && (m.evt === 'analyze-frame' || m.evt === 'analyze-done'));
  check('空盘也收到分析帧', frames.length > 0, 'frames=' + frames.length);
  const bookFrame = frames.find(m => m.candidates && m.candidates.length && m.candidates[0].book);
  check('空盘帧带定式候选', !!bookFrame, JSON.stringify(frames.slice(0, 2)));
  check('定式候选落在天元 H8', !!(bookFrame && bookFrame.candidates[0].pv[0].x === 7 && bookFrame.candidates[0].pv[0].y === 7),
    bookFrame ? JSON.stringify(bookFrame.candidates[0].pv) : '');
  stop(1);
  await sleep(500);

  console.log('\n=== 一手局面：持续多候选分析 ===');
  msgs.length = 0;
  analyze(2, [{ x: 7, y: 7, color: 1 }]);
  await sleep(5000);
  frames = msgs.filter(m => m.token === 2 && m.evt === 'analyze-frame');
  check('一手局面持续推帧', frames.length >= 2, 'frames=' + frames.length);
  const pvFrame = frames.find(m => m.candidates && m.candidates.length && m.candidates[0].pv && m.candidates[0].pv.length);
  check('帧内有多候选变化图', !!pvFrame, JSON.stringify(frames.slice(0, 1)));
  check('候选非定式兜底', !!(pvFrame && !pvFrame.candidates[0].book), pvFrame ? String(pvFrame.candidates[0].book) : '');
  check('深度随迭代增长', !!(frames.length >= 2 && frames[frames.length - 1].stats.depth >= frames[0].stats.depth),
    frames.map(f => f.stats.depth).join(','));
  stop(2);
  await sleep(400);

  console.log('\n通过 ' + pass + ' 项，失败 ' + fail + ' 项');
  process.exit(fail ? 1 : 0);
})().catch(e => { console.error('FAIL', e); process.exit(1); });
