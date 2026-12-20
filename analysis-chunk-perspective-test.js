/* 拆棋「分段续算翻盘」回归（用户 2026-12-19 截图：黑 H8 单子黑方胜率 0% / -M17）：
   根因：GitHub Pages 强制单线程引擎，持续分析按 8 秒分段续算；旧实现每段只重发 YXNBEST，
   Rapfi 会把下一段按对侧行棋继续（WINRATE/EVAL 整体取反、PV 盘面漂移）。
   修复：anContinueChunk 每段先重发 anSession.board（YXBOARD）再 YXNBEST（不发 YXBLOCKRESET，保留置换表）。
   本测试：源码断言 + 真引擎实测「只 YXNBEST 会翻、重发 YXBOARD 后方向稳定」。 */
const fs = require('fs');
const path = require('path');

let pass = 0, fail = 0;
function check(name, cond, detail) {
  if (cond) { pass++; console.log('PASS ' + name); }
  else { fail++; console.log('FAIL ' + name + (detail ? ' — ' + detail : '')); }
}
const workerSrc = fs.readFileSync(path.join(__dirname, 'insight-worker.js'), 'utf8');
const appSrc = fs.readFileSync(path.join(__dirname, 'app.js'), 'utf8');

console.log('=== 1. 源码断言 ===');
const body = (workerSrc.match(/function anContinueChunk\(token\) \{[\s\S]*?\n\}/) || [''])[0];
check('续算每段重发 YXBOARD（重置盘面/行棋方）', /cmd\(anSession\.board\)/.test(body));
check('续算重发 YXBOARD 在 YXNBEST 之前', body.indexOf('cmd(anSession.board)') >= 0 &&
  body.indexOf('cmd(anSession.board)') < body.indexOf("cmd('YXNBEST '"));
check('续算不重发 YXBLOCKRESET（保留置换表）', !/cmd\('YXBLOCKRESET'\)/.test(body));
check('普通候选保持轮到方原生视角（不再换算黑方），显示层只格式化不翻转',
  /anCands = \(anMode === 'focus'\)[\s\S]{0,260}?anFocusCandsFrom\(rawCands, anFocus\)[\s\S]{0,260}?rawCands\.map\(c => Object\.assign\(\{\}, c, \{[\s\S]{0,420}?eval: anShownScore\(c\.eval\)/.test(appSrc) &&
  !/anRawWinToBlack|anRawEvalToBlack/.test(appSrc) &&
  /function anShownWinText\(w\) \{[\s\S]{0,180}?return Math\.round\(Math\.max\(0, Math\.min\(1, Number\(w\)\)\) \* 100\) \+ '%';/.test(appSrc));

console.log('\n=== 2. 真引擎实测（单线程 1 手黑 H8，轮白）===');
(async () => {
  const dir = path.join(__dirname, 'engine');
  const Rapfi = require('./engine/rapfi-single-simd128.js');
  const dataBuf = fs.readFileSync(path.join(dir, 'rapfi-single-simd128.data')).buffer.slice(0);
  const wasmBuf = new Uint8Array(fs.readFileSync(path.join(dir, 'rapfi-single-simd128.wasm'))).buffer;
  let lines = [];
  const sleep = ms => new Promise(r => setTimeout(r, ms));
  const mod = await Rapfi({
    locateFile: p => path.join(dir, p),
    getPreloadedPackage: n => /\.data$/.test(n) ? dataBuf : null,
    wasmBinary: wasmBuf,
    onReceiveStdout: l => lines.push(String(l)),
    onReceiveStderr: () => {}, setStatus: () => {}
  });
  const cmd = s => mod.sendCommand(s);
  ['INFO RULE 0', 'INFO SHOW_DETAIL 2', 'INFO SEARCH_TYPE alphabeta', 'INFO STRENGTH 100',
   'INFO PONDERING 0', 'INFO USEDATABASE 0', 'INFO CAUTION_FACTOR 5', 'INFO MAX_NODE 0',
   'INFO TIMEOUT_TURN 1000', 'INFO TIME_LEFT 6000000', 'INFO HASH_SIZE 131072',
   'INFO THREAD_NUM 1', 'START 15'].forEach(cmd);
  await sleep(400);
  cmd('YXBLOCKRESET'); cmd('YXBOARD 7,7,1 DONE');
  async function chunk(withBoard) {
    lines = [];
    if (withBoard) cmd('YXBOARD 7,7,1 DONE');
    cmd('YXNBEST 5');
    await sleep(1500);
    const ws = lines.filter(l => /^INFO WINRATE /.test(l));
    return ws.length ? parseFloat(ws[ws.length - 1].split(' ')[2]) : null;
  }
  const r1 = await chunk(false);
  const rNoBoard = await chunk(false); // 对照：只重发 YXNBEST（旧实现）会翻成对方视角
  const rBoard1 = await chunk(true);
  const rBoard2 = await chunk(true);
  console.log('  WINRATE（行棋方=白）：首段 ' + r1 + ' / 旧续算 ' + rNoBoard + ' / 重发盘面#1 ' + rBoard1 + ' / 重发盘面#2 ' + rBoard2);
  check('首段（黑 H8 轮白）白方胜率 < 50%', r1 !== null && r1 < 0.5, String(r1));
  if (rNoBoard !== null && r1 !== null) {
    check('旧实现复现：只重发 YXNBEST 确实会翻到 >50%（视角翻转 bug 存在）', rNoBoard > 0.5 && Math.abs(rNoBoard - (1 - r1)) < 0.35,
      'r1=' + r1 + ' noBoard=' + rNoBoard);
  }
  check('重发 YXBOARD 后第 1 段仍为白方 < 50%', rBoard1 !== null && rBoard1 < 0.5, String(rBoard1));
  check('重发 YXBOARD 后第 2 段仍为白方 < 50%（不再翻转）', rBoard2 !== null && rBoard2 < 0.5, String(rBoard2));
  console.log('\n结果: ' + pass + ' 通过 / ' + fail + ' 失败');
  process.exit(fail ? 1 : 0);
})().catch(e => { console.error('FAIL 异常', e && e.stack || e); process.exit(1); });
