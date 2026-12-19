/* 全盘扫描提速回归（YXSEARCHDEFEND 单次多候选 + 实时推帧）
   1) 源码：扫描不再逐点串行 aiSearch；worker 走 YXSEARCHDEFEND + CAUTION_FACTOR 3，
      主线程 anStartScan 先停旧分析、progress 帧实时刷新 anScanPoints + 画盘。
   2) 真引擎实测：单线程版（与浏览器同协议）对 3 子局面做 1 秒级 YXSEARCHDEFEND，
      用 worker 同款 parseMultiPV/scanPointsFromLines 解析，验证点数、坐标、胜率、
      耗时（旧逐点实现同等候选集需 40×1.5s 一分钟以上）。 */
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const appSrc = fs.readFileSync(path.join(__dirname, 'app.js'), 'utf8');
const workerSrc = fs.readFileSync(path.join(__dirname, 'insight-worker.js'), 'utf8');
const version = JSON.parse(fs.readFileSync(path.join(__dirname, 'version.json'), 'utf8'));

let pass = 0, fail = 0;
function check(name, cond, detail) {
  if (cond) { pass++; console.log('PASS ' + name); }
  else { fail++; console.log('FAIL ' + name + (detail ? ' — ' + detail : '')); }
}
function grab(name, src) {
  const start = src.indexOf('function ' + name + '(');
  if (start < 0) throw new Error('not found: ' + name);
  let i = src.indexOf('{', start), depth = 0;
  for (; i < src.length; i++) {
    if (src[i] === '{') depth++;
    else if (src[i] === '}') { depth--; if (depth === 0) { i++; break; } }
  }
  return src.slice(start, i);
}

console.log('=== 1. 源码与协议 ===');
const scanStart = grab('scanStartCore', workerSrc);
check('worker 扫描使用引擎原生 YXSEARCHDEFEND', /cmd\('YXSEARCHDEFEND'\)/.test(scanStart));
check('扫描固定 CAUTION_FACTOR 3（square3_line4 候选集）', /currentCaution !== 3/.test(scanStart) && /INFO CAUTION_FACTOR 3/.test(scanStart));
check('扫描不再逐点 aiSearch 串行循环', !/aiSearch\(/.test(scanStart) && !/trial = moves\.concat/.test(scanStart));
check('扫描到预算自动收尾（STOP/超时）', /setTimeout\(function \(\) \{[\s\S]*finishScan\(false\)/.test(scanStart));
check('扫描期间流式推帧（每 220ms）', /setInterval\(function \(\) \{[\s\S]*emitScanProgress\(scanJob\)[\s\S]*\}, 220\)/.test(scanStart));
check('worker 解析出扫描点并带胜率', /pts\.push\(\{ x: c\.best\.x, y: c\.best\.y, win: c\.win/.test(workerSrc));
check('切换扫描前先停正在跑的分析（避免命令被吞）', (() => {
  const m = appSrc.match(/function anStartScan\(\)[\s\S]*?\n  \}/);
  if (!m) return false;
  const body = m[0];
  return body.indexOf('anStopAnalysis()') >= 0 && body.indexOf("cmd: 'analyze-scan'") > body.indexOf('anStopAnalysis()');
})());
check('空棋盘扫描不自动落天元，改为提示先落一手', /if \(!anMoves\.length\)[\s\S]{0,160}先落一手/.test(grab('anStartScan', appSrc)) && !/anMoves\.push\(\{ x: 7, y: 7, color: B \}\)/.test(appSrc));
check('扫描进度帧实时写入 anScanPoints 并重绘棋盘', (() => {
  const i = appSrc.indexOf("if (m.evt === 'scanboard-progress')");
  if (i < 0) return false;
  const body = appSrc.slice(i, i + 600);
  return /anScanPoints = anNormalizeScanPoints\(m\.points\)/.test(body) && /anDraw\(\)/.test(body) && /renderAnCandidates\(\)/.test(body);
})());
check('worker 输出缓冲扫描期间扩容避免截断完整一轮', /var _lim = scanJob \? 6000 : 400/.test(workerSrc));
check('分析开始时恢复用户 CAUTION 口径', /currentCaution !== opts\.caution/.test(workerSrc));
check('worker 版本三处一致（index.html 引用 == version.json）', (() => {
  const m = /insight-worker\.js\?v=(\d+)/.exec(appSrc);
  return m && m[1] === version.resources['insight-worker.js'];
})());

console.log('=== 2. 真引擎 YXSEARCHDEFEND 实测 ===');
(async () => {
  const Rapfi = require('./engine/rapfi-single-simd128.js');
  const dir = path.join(__dirname, 'engine');
  const dataBuf = fs.readFileSync(path.join(dir, 'rapfi-single-simd128.data')).buffer.slice(0);
  const wasmBuf = new Uint8Array(fs.readFileSync(path.join(dir, 'rapfi-single-simd128.wasm'))).buffer;
  const lines = [];
  const sleep = ms => new Promise(r => setTimeout(r, ms));
  const m = await Rapfi({
    locateFile: p => path.join(dir, p),
    getPreloadedPackage: name => /\.data$/.test(name) ? dataBuf : null,
    wasmBinary: wasmBuf,
    onReceiveStdout: l => { lines.push(String(l)); },
    onReceiveStderr: () => {},
    setStatus: () => {}
  });
  const send = s => m.sendCommand(s);
  ['INFO SHOW_DETAIL 2', 'INFO RULE 0', 'INFO THREAD_NUM 1', 'INFO PONDERING 0',
   'INFO USEDATABASE 0', 'INFO HASH_SIZE 131072', 'INFO CAUTION_FACTOR 3', 'INFO MAX_NODE 0',
   'INFO TIMEOUT_TURN 1000', 'INFO TIME_LEFT 2147483647', 'START 15'].forEach(send);
  await sleep(350);
  send('YXBLOCKRESET');
  // 与前端一致：3 手局面的 YXBOARD（颜色 1 黑 / 2 白）
  send('YXBOARD 7,7,1 8,7,2 6,6,1 DONE');
  lines.length = 0;
  const t0 = Date.now();
  send('YXSEARCHDEFEND');
  const elapsed = Date.now() - t0;

  const sb = { lines: lines.slice() };
  vm.createContext(sb);
  vm.runInContext(grab('parseMultiPV', workerSrc), sb);
  vm.runInContext(grab('scanPointsFromLines', workerSrc), sb);
  const r = sb.scanPointsFromLines();

  check('扫描总耗时 < 2.5s（旧逐点实现同等候选集需一分钟以上）', elapsed < 2500, '实测 ' + elapsed + 'ms');
  check('覆盖 >= 40 个候选点', r.points.length >= 40, '实得 ' + r.points.length + ' 点');
  check('解析出迭代深度', r.depth >= 2, 'depth=' + r.depth);
  const occupied = new Set(['7,7', '8,7', '6,6']);
  check('扫描点不含已落子点', r.points.every(p => !occupied.has(p.x + ',' + p.y)));
  check('坐标均在 0..14', r.points.every(p => p.x >= 0 && p.x < 15 && p.y >= 0 && p.y < 15));
  check('胜率全部在 [0,1] 且非 NaN', r.points.every(p => Number.isFinite(p.win) && p.win >= 0 && p.win <= 1));
  check('结果按胜率降序稳定排序', r.points.every((p, i) => i === 0 || r.points[i - 1].win >= p.win));
  check('同一轮到方视角数值不全相同（真在评估各异点）', new Set(r.points.map(p => p.win.toFixed(3))).size >= 10);

  console.log('\n通过 ' + pass + ' 项，失败 ' + fail + ' 项（扫描耗时 ' + elapsed + 'ms · ' + r.points.length + ' 点 · 深度 ' + r.depth + '）');
  process.exit(fail ? 1 : 0);
})().catch(e => { console.error('FAIL 真引擎实测异常', e && e.stack || e); process.exit(1); });
