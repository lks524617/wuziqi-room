// 实测引擎 INFO WINRATE / INFO EVAL 的视角口径 —— 决定性 2x2 对照。
// 两个维度交叉：局面优势方(黑/白) × 下一手行棋方(轮黑/轮白)。
// 用天元单子/双子，绝不判杀（无 M），EVAL 为有限分数，WINRATE 不在 0/1 饱和。
//
// 判据：
//   行棋方视角 → WINRATE 高当且仅当「优势方 == 行棋方」：
//      黑优轮白=低, 黑优轮黑=高, 白优轮黑=低, 白优轮白=高
//   黑方视角   → WINRATE 高当且仅当「黑优」（与行棋方无关）：
//      黑优轮白=高, 黑优轮黑=高, 白优轮黑=低, 白优轮白=低
const fs = require('fs');
const path = require('path');
const Rapfi = require('./engine/rapfi-multi-simd128.js');
const dir = path.join(__dirname, 'engine');
const dataBuf = fs.readFileSync(path.join(dir, 'rapfi-multi-simd128.data')).buffer.slice(0);
const wasmBuf = new Uint8Array(fs.readFileSync(path.join(dir, 'rapfi-multi-simd128.wasm'))).buffer;
let lines = [];
const sleep = ms => new Promise(r => setTimeout(r, ms));
const last = arr => arr.length ? arr[arr.length - 1] : '(none)';

(async () => {
  const m = await Rapfi({
    locateFile: p => path.join(dir, p),
    getPreloadedPackage: name => /\.data$/.test(name) ? dataBuf : null,
    wasmBinary: wasmBuf,
    onReceiveStdout: l => { lines.push(String(l)); },
    onReceiveStderr: l => console.log('ERR:', l),
    setStatus: () => {}
  });
  console.log('READY');
  const send = s => { m.sendCommand(s); };
  ['INFO SHOW_DETAIL 2', 'INFO RULE 0', 'INFO THREAD_NUM 1', 'INFO PONDERING 0',
   'INFO USEDATABASE 0', 'INFO HASH_SIZE 131072', 'START 15'].forEach(send);
  await sleep(600);

  const results = [];
  async function analyze(label, moves) {
    lines = [];
    send('YXBLOCKRESET');
    send('YXHASHCLEAR');
    let board = 'YXBOARD';
    for (const [x, y, c] of moves) board += ' ' + x + ',' + y + ',' + c;
    board += ' DONE';
    send(board);
    send('YXNBEST 5');
    await sleep(4000);
    send('STOP');
    await sleep(400);
    const wins = lines.filter(l => l.indexOf('INFO WINRATE ') === 0).map(l => l.slice(13).trim());
    const evals = lines.filter(l => l.indexOf('INFO EVAL ') === 0).map(l => l.slice(10).trim());
    const w = last(wins), e = last(evals);
    results.push({ label, w, e });
    console.log(label.padEnd(28), 'WINRATE=' + String(w).padEnd(6), 'EVAL=' + e);
  }

  // 天元=7,7；远角=0,0。单子方多一手 → 下一手轮对方。
  // 黑优 + 轮白：只有黑天元（黑1白0 → 轮白）
  await analyze('黑优·轮白 (7,7黑)', [[7,7,1]]);
  // 黑优 + 轮黑：黑天元 + 远角白（黑1白1 → 轮黑）
  await analyze('黑优·轮黑 (7,7黑,0,0白)', [[7,7,1],[0,0,2]]);
  // 白优 + 轮黑：只有白天元（白1黑0 → 轮黑）
  await analyze('白优·轮黑 (7,7白)', [[7,7,2]]);
  // 白优 + 轮白：白天元 + 远角黑（白1黑1 → 轮白）
  await analyze('白优·轮白 (7,7白,0,0黑)', [[7,7,2],[0,0,1]]);

  console.log('\n===== 判定 =====');
  console.log('行棋方视角模式: 黑优轮白=低, 黑优轮黑=高, 白优轮黑=低, 白优轮白=高');
  console.log('黑方视角模式:   黑优轮白=高, 黑优轮黑=高, 白优轮黑=低, 白优轮白=低');
  console.log('(逐行对比上面四个实测值)');
  process.exit(0);
})().catch(e => { console.error('FAIL', e && e.stack || e); process.exit(1); });
