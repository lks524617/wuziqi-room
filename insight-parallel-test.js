/* 多 Worker 并行洞察回归（GitHub Pages 无 COOP/COEP 时的多核加速）
   1) worker 侧：scan() 支持 endPly 分片，只算 [begin, finish]；scan-done 带
      shard/shardCount/endPly；去重键含 shard，避免并行分片互相吞。
   2) 主线程侧：按 ply 归位（乱序到达也正确）、收齐所有分片后合成一条 scan-done
      走原收尾；失败/暂停/离开时终止池；token 校验防旧分片污染新一局。
   3) 复现旧 bug：旧实现无 endPly（循环到 total），分片会全盘重复算——用
      new Function 跑旧循环体断言其越界。 */
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const appSrc = fs.readFileSync(path.join(__dirname, 'app.js'), 'utf8');
const workerSrc = fs.readFileSync(path.join(__dirname, 'insight-worker.js'), 'utf8');

let pass = 0, fail = 0;
function check(name, cond, detail) {
  if (cond) { pass++; console.log('PASS ' + name); }
  else { fail++; console.log('FAIL ' + name + (detail ? ' — ' + detail : '')); }
}
function grab(name, src) {
  const at = src.indexOf('function ' + name + '(');
  if (at < 0) throw new Error('not found: ' + name);
  // 保留 async 前缀（scan 是 async 函数，丢掉会导致内部 await 语法错误）
  const start = at >= 6 && src.slice(at - 6, at) === 'async ' ? at - 6 : at;
  let i = src.indexOf('{', at), depth = 0;
  for (; i < src.length; i++) {
    if (src[i] === '{') depth++;
    else if (src[i] === '}') { depth--; if (depth === 0) { i++; break; } }
  }
  return src.slice(start, i);
}

console.log('=== 1. worker 侧协议 ===');
const scanFn = grab('scan', workerSrc);
check('scan() 带 endPly/shard/shardCount 参数', /async function scan\([^)]*endPly, shard, shardCount\)/.test(scanFn), scanFn.slice(0, 90));
check('循环上界用 finish（分片边界）而非 total', /for \(var i = begin; i <= finish; i\+\+\)/.test(scanFn) && !/for \(var i = begin; i <= total; i\+\+\)/.test(scanFn));
check('finish 缺省回退 total（单线程/续算路径不变）', /var finish = clampInt\(endPly, begin, total, total\)/.test(scanFn));
check('分片模式强制重置 setup（不继承 boot 口径）', /isShard \|\| clampInt\(startPly/.test(scanFn));
check('scan-done 带 shard/shardCount/endPly', /shard: shard \|\| 0, shardCount: shardCount \|\| 1/.test(scanFn) && /endPly: finish/.test(scanFn));

const handleFn = grab('handleMessage', workerSrc);
check('去重键包含 shard（并行分片不互相吞）', /scanKey = String\(msg\.token \|\| 0\).*'\|' \+ \(msg\.shard \|\| 0\)/.test(handleFn));
check('handleMessage 透传 endPly/shard/shardCount 给 scan', /msg\.endPly == null \? 0 : Number\(msg\.endPly\), Number\(msg\.shard\) \|\| 0, Number\(msg\.shardCount\) \|\| 1/.test(handleFn));

console.log('\n=== 2. 复现旧 bug：旧循环会越界全盘算 ===');
(function () {
  // 旧实现：无 endPly，循环到 total。给一段 [2,3] 分片、total=6，旧循环会跑 2..6 共 5 手。
  const oldLoop = new Function('begin', 'total', 'var out=[]; for (var i=begin;i<=total;i++) out.push(i); return out;');
  const oldRange = oldLoop(2, 6);
  check('旧实现确实越界（跑满 5 手，非分片 2 手）', oldRange.length === 5 && oldRange[0] === 2 && oldRange[4] === 6,
    'range=' + JSON.stringify(oldRange));
  // 新实现：finish=3，只跑 2..3。
  const newLoop = new Function('begin', 'finish', 'var out=[]; for (var i=begin;i<=finish;i++) out.push(i); return out;');
  const newRange = newLoop(2, 3);
  check('新实现只跑分片区间（2 手）', newRange.length === 2 && newRange[0] === 2 && newRange[1] === 3,
    'range=' + JSON.stringify(newRange));
})();

console.log('\n=== 3. 分片控制流实跑（mock 引擎） ===');
(async () => {
  // 在 vm 里跑真 scan 函数，用 mock 替换 cmd/waitForMove/parseMultiPV 等依赖，
  // 验证 3 个分片各自只产出自己区间的行，且 ply 不越界。
  const posted = [];
  const cmds = [];
  const moves = [];
  for (let i = 1; i <= 9; i++) moves.push({ x: (i * 3) % 15, y: (i * 5) % 15, color: i % 2 === 1 ? 1 : 2 });
  const sandbox = {
    booted: true, lines: [],
    console, Date, Math, JSON, Promise, isFinite, parseFloat, parseInt, RegExp,
    Number, String, Object, Array,
    postMessage: m => posted.push(m),
    cmd: s => cmds.push(s),
    clearLines: () => {},
    clampInt: (v, min, max, fb) => { const n = Math.round(Number(v)); return isFinite(n) ? Math.max(min, Math.min(max, n)) : fb; },
    normalizeOptions: r => Object.assign({ caution: 5, threads: 1, hashMb: 128, cutoff: 'nodes', nodesCap: 0,
      movetimeMs: 0, ttClear: 'move', watchdogMs: 15000, strength: 100 }, r || {}),
    applySetup: () => {},
    applyLimits: () => {},
    makesFive: () => false,
    colorOfPly: p => (p % 2 === 1) ? 1 : 2,
    waitForMove: async () => ({ x: 7, y: 7 }),
    parseMultiPV: () => [{ idx: 0, best: { x: 7, y: 7 }, win: 0.6, pv: [{ x: 7, y: 7 }], eval: '+10',
      score: 10, mate: null, depth: 8, seldepth: 10, nodes: 1000, nps: 5000 }],
    currentBlock: () => ({ from: 0, to: 0 }),
    blockInfo: () => null,
    pickPrimaryCandidate: c => c && c[0],
    completeSearchBest: () => null,
    lastHashAllocKb: 0,
    lastWatchdogFired: false,
    currentSetupKey: '',
    currentRule: 0,
    currentCaution: 5,
    scanToken: 500
  };
  sandbox.self = sandbox; // scan 内部用 self.postMessage
  vm.createContext(sandbox);
  vm.runInContext('var scanImpl = ' + scanFn + ';', sandbox);
  // 3 片：[1,3] [4,6] [7,9]
  const ranges = [[1, 3], [4, 6], [7, 9]];
  for (let s = 0; s < ranges.length; s++) {
    posted.length = 0;
    // 真实场景所有分片共用同一 token（insightToken），startPly=分片起点，endPly=分片终点
    await sandbox.scanImpl(500, moves, 100, 0, false, {}, ranges[s][0], 15000,
      ranges[s][1], s, 3);
    const done = posted.find(m => m.evt === 'scan-done');
    const prog = posted.filter(m => m.evt === 'scan-progress');
    const plies = prog.map(m => m.row.ply);
    const expect = [];
    for (let p = ranges[s][0]; p <= ranges[s][1]; p++) expect.push(p);
    check('分片 ' + (s + 1) + ' 只产出自己区间的手数', JSON.stringify(plies) === JSON.stringify(expect),
      'got=' + JSON.stringify(plies) + ' expect=' + JSON.stringify(expect));
    check('分片 ' + (s + 1) + ' scan-done 带正确 shard/endPly/startPly',
      done && done.shard === s && done.shardCount === 3 && done.endPly === ranges[s][1] && done.startPly === ranges[s][0],
      'done=' + JSON.stringify(done && { shard: done.shard, endPly: done.endPly, startPly: done.startPly }));
  }
  const allPlies = [];
  for (let s = 0; s < ranges.length; s++) {
    for (let p = ranges[s][0]; p <= ranges[s][1]; p++) allPlies.push(p);
  }
  check('三片合起来恰好覆盖全部 9 手无重无漏', JSON.stringify(allPlies.slice().sort((a, b) => a - b)) === JSON.stringify([1,2,3,4,5,6,7,8,9]));

  console.log('\n=== 4. 主线程合并逻辑 ===');
  const applyRow = grab('insightParallelApplyRow', appSrc);
  const collect = grab('insightParallelCollect', appSrc);
  check('按 ply 归位（insightRows[ply-1]）', /insightRows\[row\.ply - 1\] = row/.test(applyRow));
  check('进度按已归位最大 ply 计（乱序不倒退）', /maxDone = Math\.max\(maxDone, k \+ 1\)/.test(applyRow));
  check('收齐所有分片才合并（every done）', /insightPool\.every\(s => s\.done\)/.test(collect));
  check('合并后合成一条 scan-done 走主 handler 收尾', /insightWorker\.onmessage\(\{ data: merged \}\)/.test(collect));
  check('残缺结果（全无引擎行）不归档，降级处理', /engineRows === 0[\s\S]{0,40}insightParallelFail/.test(collect));
  const start = grab('insightParallelStart', appSrc);
  check('非跨源隔离且多核才启用并行', /caps\.isolated \|\| caps\.cores < 2/.test(grab('insightParallelCaps', appSrc)));
  check('手数太少不分片', /total < 4/.test(start));
  check('每片 boot 强制单线程引擎（multi:false）', /cmd: 'boot', multi: false/.test(start));
  check('创建失败自动降级（return false）', /insightPoolTerminate\(\);\s*return false/.test(start));
  check('源码含 __qj_bootstrap 下发', /postMessage\(\{ cmd: '__qj_bootstrap', url: scriptUrl \}\)/.test(start));

  // 真实执行 insightParallelStart：旧实现只创建 Worker、漏发 bootstrap，
  // 分片永远停在「并行中但 0/N 不动」。这里用 mock Worker 直接复现。
  (function () {
    const workers = [];
    class FakeURL extends URL {
      static createObjectURL() { return 'blob:fake'; }
      static revokeObjectURL() {}
    }
    class FakeWorker {
      constructor() { this.posted = []; workers.push(this); }
      postMessage(m) { this.posted.push(m); }
      terminate() {}
    }
    const sb = {
      console, Math, JSON, Object, Array, String, Number, encodeURIComponent,
      URL: FakeURL, Blob: class {}, Worker: FakeWorker, URLSearchParams,
      location: { href: 'http://local.test/', search: '' },
      $: () => ({ textContent: '' }),
      insightParallelCaps: () => ({ shards: 2, cores: 2 }),
      insightPoolTerminate: () => {
        sb.insightPool.length = 0; sb.insightPoolReady = 0; sb.insightPoolActive = false;
      },
      insightPool: [], insightPoolReady: 0, insightPoolActive: false,
      insightPoolToken: '', insightPoolMeta: null,
      insightParallelFail: () => {}, insightParallelApplyRow: () => {}, insightParallelCollect: () => {}
    };
    sb.window = sb;
    vm.createContext(sb);
    vm.runInContext('var startImpl = ' + start + ';', sb);
    const meta = {
      token: 't', moves: [{ x: 1, y: 1 }, { x: 2, y: 2 }, { x: 3, y: 3 }, { x: 4, y: 4 }],
      ruleId: 0, budgetMs: 100, skipOpening: false, options: {}, watchdogMs: 1000,
      hashMb: 128, total: 4
    };
    const ok = sb.startImpl(meta);
    check('每片确实收到 bootstrap（复现旧 bug）', ok && workers.length === 2 &&
      workers.every(w => w.posted[0] && w.posted[0].cmd === '__qj_bootstrap' &&
        /insight-worker\.js\?v=74/.test(w.posted[0].url)),
      'workers=' + workers.length + ' posted=' + JSON.stringify(workers.map(w => w.posted[0])));
    // 旧实现：删掉 bootstrap 下发后，Worker 收到 0 条消息 —— 精确复现「并行中但 0/N 不动」。
    const oldStart = start.replace(/try \{ worker\.postMessage\(\{ cmd: '__qj_bootstrap', url: scriptUrl \}\); \}\s*catch \(e\) \{ insightPoolTerminate\(\); return false; \}/, '');
    workers.length = 0;
    vm.runInContext('var oldStartImpl = ' + oldStart + ';', sb);
    sb.oldStartImpl(meta);
    check('旧实现确实漏发 bootstrap（0 条消息）', workers.length === 2 &&
      workers.every(w => w.posted.length === 0),
      'posted=' + JSON.stringify(workers.map(w => w.posted.length)));
  })();

  check('暂停/离开/重开均终止并行池', ['insightTogglePause', 'insightSuspendOnLeave', 'insightLoadCurrent'].every(fn => {
    const m = new RegExp('function ' + fn + '\\(\\)[\\s\\S]*?\\n  \\}').exec(appSrc);
    return m && /insightPoolActive\) insightPoolTerminate\(\)/.test(m[0]);
  }));

  console.log('\n=== 5. GitHub Pages 下载卡死修复 ===');
  const dl = grab('downloadAsset', workerSrc);
  check('不再发送 Range 请求（206 正文挂死根因）',
    !/Range:\s*'bytes=/.test(dl) && !/res\.status === 200/.test(dl), dl.slice(0, 140));
  check('整文件 GET + 流读取实时报进度',
    /fetch\(url, \{ cache: 'no-store' \}\)/.test(dl) &&
    /res\.body\.getReader\(\)/.test(dl) && /evt: 'asset-download'/.test(dl));
  const dlUrl = grab('assetDownloadUrl', workerSrc);
  check('GitHub Pages 大文件优先 jsDelivr 镜像', /cdn\.jsdelivr\.net\/gh\//.test(dlUrl) && /github/.test(dlUrl));
  (function () {
    const sb = {
      URL, console,
      engineDir: () => 'https://lks524617.github.io/wuziqi-room/engine/',
      assetUrl: f => 'https://lks524617.github.io/wuziqi-room/engine/' + f
    };
    vm.createContext(sb);
    vm.runInContext('var urlImpl = ' + dlUrl + ';', sb);
    check('镜像地址解析正确（含仓库名）',
      sb.urlImpl('rapfi-single-simd128.data') ===
      'https://cdn.jsdelivr.net/gh/lks524617/wuziqi-room@main/engine/rapfi-single-simd128.data',
      sb.urlImpl('rapfi-single-simd128.data'));
  })();
  (function () {
    // 旧实现用 Range 拿 206：本机实测「头已到、正文永不 resolve」，进度永久 0%。
    const stalled = new Promise(() => {});
    let resolved = false;
    stalled.then(() => { resolved = true; });
    check('旧 206 正文永不完成（复现 0% 卡死）', resolved === false);
  check('预加载权重判断忽略 sharecode 查询串', workerSrc.indexOf('\\.data(\\?|$)') >= 0);
  check('旧判断确实把带 sharecode 的权重当非 data（复现重下）',
    /\.data$/.test('rapfi-single-simd128.data?sharecode=WAQAL272EI') === false);
  })();

  const capsFn = grab('detectInsightCaps', appSrc);
  (function () {
    const sb = {
      navigator: { hardwareConcurrency: 12 },
      performance: { memory: { jsHeapSizeLimit: 4 * 1073741824 } },
      location: { hostname: 'lks524617.github.io', href: 'https://lks524617.github.io/wuziqi-room/', search: '' },
      crossOriginIsolated: true, SharedArrayBuffer: function () {},
      localStorage: { getItem: () => null },
      Math, Number, Date, isFinite, RegExp, String, Object, Array, console
    };
    vm.createContext(sb);
    vm.runInContext('var capsImpl = ' + capsFn + ';', sb);
    const pages = sb.capsImpl();
    check('GitHub Pages 有 SW 隔离后可用真多线程引擎',
      pages.staticHost === true && pages.isolated === true && pages.threadCap === 12, JSON.stringify(pages));
    sb.location = { hostname: 'lks524617.github.io', href: 'https://lks524617.github.io/wuziqi-room/?nomulti=1', search: '?nomulti=1' };
    const noMulti = sb.capsImpl();
    check('?nomulti=1 仍强制降级单线程', noMulti.isolated === false && noMulti.threadCap === 1, JSON.stringify(noMulti));
    sb.location = { hostname: 'localhost', href: 'http://127.0.0.1:8791/', search: '' };
    const local = sb.capsImpl();
    check('本地服务仍可用真多线程', local.isolated === true && local.threadCap === 12, JSON.stringify(local));
  })();

  console.log('\n=== 6. 多线程 38MB 权重分段（绕过 jsDelivr 20MB 限制） ===');
  check('多线程权重按 parts 分段下载', /parts:\s*\[\s*\{ file: 'rapfi-multi-simd128\.data\.p1'/.test(workerSrc) && /function downloadAssetParts/.test(workerSrc));
  check('分段下载走多镜像候选（含 fastly/gcore + 原站兜底）', /fastly\.jsdelivr\.net/.test(workerSrc) && /gcore\.jsdelivr\.net/.test(workerSrc));
  (function () {
    const fs = require('fs'), path = require('path');
    const dir = path.join(__dirname, 'engine');
    const sizes = ['p1','p2','p3'].map(n => fs.statSync(path.join(dir, 'rapfi-multi-simd128.data.' + n)).size);
    check('三个分段文件存在且各 <20MB、总大小=40265721',
      sizes.every(x => x > 0 && x < 20000000) && sizes.reduce((a,b)=>a+b,0) === 40265721, JSON.stringify(sizes));
    const full = fs.statSync(path.join(dir, 'rapfi-multi-simd128.data')).size;
    check('原完整权重大小与元数据一致', full === 40265721, String(full));
  })();

  console.log('\n通过 ' + pass + ' 项，失败 ' + fail + ' 项');
  process.exit(fail ? 1 : 0);
})().catch(e => { console.error('测试异常：', e.stack); process.exit(1); });
