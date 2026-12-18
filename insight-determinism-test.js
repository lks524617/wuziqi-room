/* 棋局洞察确定性回归：同一棋谱 + 同一设置，每手清哈希后连跑两次必须完全一致。
 * 同时约束单手耗时：评级档固定 300K 纯节点，测试用 50K 小预算加速验证同局面三次一致。 */
const fs = require('fs');
const path = require('path');

// Emscripten 会把 process.argv 当成引擎参数；测试自身不需要参数，先清掉。
process.argv.length = 2;
const Rapfi = require('./engine/rapfi-multi-simd128.js');
const dir = path.join(__dirname, 'engine');
const dataBuf = fs.readFileSync(path.join(dir, 'rapfi-multi-simd128.data')).buffer.slice(0);
const wasmBin = new Uint8Array(fs.readFileSync(path.join(dir, 'rapfi-multi-simd128.wasm'))).buffer;

const MOVES = [[7, 7], [7, 8], [9, 8]]; // H8 H9 J9
const MAX_NODES = 50000;                 // 1 秒局时
const SAFETY_MS = 1500;
let pass = 0, fail = 0;
function check(name, cond, detail) {
  if (cond) { pass++; console.log('PASS ' + name); }
  else { fail++; console.log('FAIL ' + name + (detail ? ' — ' + detail : '')); }
}

function lastBlockValue(lines, key) {
  for (let i = lines.length - 1; i >= 0; i--) {
    if (lines[i].indexOf('INFO ' + key + ' ') === 0) return lines[i].slice(6 + key.length);
  }
  return null;
}

(async () => {
  const t0 = Date.now();
  let lines = [];
  const engine = await Rapfi({
    locateFile: p => path.join(dir, p),
    getPreloadedPackage: name => /\.data$/.test(name) ? dataBuf : null,
    wasmBinary: wasmBin,
    onReceiveStdout: line => { lines.push(line); },
    onReceiveStderr: () => {},
    setStatus: () => {}
  });
  const send = s => engine.sendCommand(s);

  async function scanOnce() {
    lines = [];
    ['INFO SHOW_DETAIL 2', 'INFO RULE 0', 'INFO STRENGTH 100', 'INFO PONDERING 0',
      'INFO USEDATABASE 0', 'INFO HASH_SIZE 131072', 'INFO THREAD_NUM 1', 'START 15'
    ].forEach(send);
    const out = [];
    for (let i = 0; i < MOVES.length; i++) {
      lines = [];
      send('YXHASHCLEAR');
      send('INFO MAX_NODE ' + MAX_NODES);
      send('INFO TIMEOUT_TURN ' + SAFETY_MS);
      send('INFO TIME_LEFT ' + Math.max(SAFETY_MS * 4, 60000));
      let board = 'BOARD';
      for (let j = 0; j <= i; j++) {
        const q = MOVES[j];
        board += ' ' + q[0] + ',' + q[1] + ',' + (j % 2 === 0 ? 1 : 2);
      }
      send(board + ' DONE');
      const started = Date.now();
      await new Promise((resolve, reject) => {
        const timer = setInterval(() => {
          const move = lines.slice().reverse().find(l => /^\d{1,2},\d{1,2}$/.test(l.trim()));
          if (move) { clearInterval(timer); resolve(); }
          else if (Date.now() - started > SAFETY_MS + 1200) {
            clearInterval(timer); reject(new Error('第 ' + (i + 1) + ' 手在 ' + (SAFETY_MS + 1200) + 'ms 内未出结果'));
          }
        }, 20);
      });
      const best = lines.slice().reverse().find(l => /^\d{1,2},\d{1,2}$/.test(l.trim())) || '';
      out.push({
        ply: i + 1,
        best: best.trim(),
        win: lastBlockValue(lines, 'WINRATE'),
        eval: lastBlockValue(lines, 'EVAL'),
        nodes: lastBlockValue(lines, 'NODES'),
        ms: Date.now() - started
      });
    }
    return out;
  }

  const first = await scanOnce();
  const second = await scanOnce();
  const sig = rows => rows.map(r => [r.ply, r.best, r.win, r.eval, r.nodes].join('|')).join(';');
  check('同一棋谱连跑两次完全一致', sig(first) === sig(second), sig(first) + ' vs ' + sig(second));
  check('每手都在局时兜底内出结果', first.concat(second).every(r => r.ms <= SAFETY_MS + 1200),
    first.concat(second).map(r => r.ply + ':' + r.ms + 'ms').join(' '));
  check('固定节点预算生效（每手节点不超过 50K）',
    first.concat(second).every(r => Number(r.nodes) <= MAX_NODES),
    first.concat(second).map(r => r.nodes).join(' '));
  console.log('用时 ' + ((Date.now() - t0) / 1000).toFixed(1) + 's');
  console.log('通过 ' + pass + ' 项，失败 ' + fail + ' 项');
  process.exit(fail ? 1 : 0);
})().catch(e => {
  console.error('FAIL 引擎确定性回归异常：' + (e && e.message || e));
  process.exit(1);
});
