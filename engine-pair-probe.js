// 复现截图局面：黑 H8(7,7) + 白 I8(8,7)，共2手下一手轮黑。
// 打印引擎原始 INFO PV/WINRATE/EVAL 行，确认 win 与 eval 是否同视角同号。
// 同时按 anParseCandidates 逻辑（按 idx 取最后一次 WINRATE/EVAL）配对。
const fs = require('fs');
const path = require('path');
const Rapfi = require('./engine/rapfi-multi-simd128.js');
const dir = path.join(__dirname, 'engine');
const dataBuf = fs.readFileSync(path.join(dir, 'rapfi-multi-simd128.data')).buffer.slice(0);
const wasmBuf = new Uint8Array(fs.readFileSync(path.join(dir, 'rapfi-multi-simd128.wasm'))).buffer;
let lines = [];
const sleep = ms => new Promise(r => setTimeout(r, ms));

(async () => {
  const m = await Rapfi({
    locateFile: p => path.join(dir, p),
    getPreloadedPackage: name => /\.data$/.test(name) ? dataBuf : null,
    wasmBinary: wasmBuf,
    onReceiveStdout: l => { lines.push(String(l)); },
    onReceiveStderr: () => {},
    setStatus: () => {}
  });
  console.log('READY');
  const send = s => m.sendCommand(s);
  ['INFO SHOW_DETAIL 2', 'INFO RULE 0', 'INFO THREAD_NUM 1', 'INFO PONDERING 0',
   'INFO USEDATABASE 0', 'INFO HASH_SIZE 131072', 'START 15'].forEach(send);
  await sleep(600);
  send('YXBLOCKRESET');
  send('YXHASHCLEAR');
  send('YXBOARD 7,7,1 8,7,2 DONE');
  send('YXNBEST 5');
  await sleep(5000);
  send('STOP');
  await sleep(400);

  const info = lines.filter(l => /^INFO (PV |WINRATE |EVAL |BESTLINE |PV DONE)/.test(l));
  console.log('原始 INFO 行（后 40 条）:');
  console.log(info.slice(-40).join('\n'));

  // 按 idx 配对（anParseCandidates 逻辑）
  const byIdx = {}, order = [];
  for (const l of lines) {
    let mm = /^INFO PV (\d+)$/.exec(l);
    if (mm) { const i = mm[1]; if (!byIdx[i]) { byIdx[i] = { idx: i }; order.push(i); } continue; }
    mm = /^INFO WINRATE (.+)$/.exec(l);
    if (mm && byIdx[order[order.length-1]]) { const c = byIdx[order[order.length-1]]; c.win = mm[1].trim(); continue; }
    mm = /^INFO EVAL (.+)$/.exec(l);
    if (mm && byIdx[order[order.length-1]]) { const c = byIdx[order[order.length-1]]; c.eval = mm[1].trim(); continue; }
  }
  console.log('\n按 idx 配对(取最后):');
  for (const i of order) {
    const c = byIdx[i];
    console.log('PV' + i, 'WINRATE=' + c.win, 'EVAL=' + c.eval);
  }
  process.exit(0);
})().catch(e => { console.error('FAIL', e && e.stack || e); process.exit(1); });
