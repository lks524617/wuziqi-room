/* 棋间 · 棋局洞察引擎线程
 * 基于开源 Rapfi WASM（Gomocup 协议），在 Web Worker 中逐手评估局面。
 * 使用 Rapfi 0.44.01 官方多线程 pthread 版引擎（需站点提供 COOP/COEP + SharedArrayBuffer）。
 * 与桌面复盘器相互独立：这里使用自己的消息协议与结果结构。
 *
 * 引擎来源（v291 起全部接入点统一替换）：
 *   Rapfi 0.44.01 WebAssembly 构建（multi / single simd128 + 40MB NNUE 权重）
 *   由 Meter-Gomoku 网页版专门调试提供：
 *   https://github.com/xiaoxu4452/Meter-Gomoku/tree/main/calc/engine
 *   上游开源项目 Rapfi（作者 dhbloo，GPLv3）：https://github.com/dhbloo/rapfi
 */

var QJ_WORKER_VERSION = 106; // v333: 引擎资产校验加固——加载缓存的 wasm 也要 WebAssembly.validate（坏缓存自动删除重下）；SHA-256 在 crypto.subtle 不可用时用纯 JS 兜底，空哈希不再放行；下载后额外要求 wasm 可校验才写入缓存；镜像两轮失败后强制同源 ./engine/ 兜底重试（彻底修复「WASM 文件校验失败」）。v329: 超激进改为「进攻大师」——真实威胁分级(活四/四三/双三/活三/静手做杀) + 引擎主变(PV)验证 + 惩罚无后续废冲四 + 远离主战场奇兵加权，预算内仍服从引擎胜率；v326: 解题陪练/提示引擎规则修复——puzzleReply 不再硬编码 Rapfi 规则 1(Swap2)，改用题目 ruleId(连珠有禁手 4 / 无禁手 0)并 setRuleForce 强制重发；思考预算 1.2s→按调用方(陪练 1.7s / 提示 2.0s)，线程/哈希沿用当前配置

// Emscripten pthread 子工作线程会以 name="em-pthread" 加载本脚本。
// 此时只需加载引擎脚本，其末尾的 `isPthread && Rapfi()` 会自动接管线程，
// 绝不能继续执行下面的控制逻辑（否则 self.onmessage 会覆盖引擎的消息处理器）。
if (self.name === 'em-pthread') {
  // 子线程上下文不经过下方函数声明的初始化，必须内联构造 URL（含 sharecode）。
  var _eu = new URL('./engine/rapfi-multi-044-simd128.js', self.location.href);
  var _sc = new URLSearchParams(self.location.search).get('sharecode');
  if (_sc) _eu.searchParams.set('sharecode', _sc);
  importScripts(_eu.href);
} else {
// 顶层全局错误捕获：脚本加载后再发生的任何未捕获异常（含顶层、异步、setTimeout 回调）
// 都带 stack 回传主线程，避免只显示「分析线程发生错误」却没有任何详情的黑箱。
try {
  self.addEventListener('error', function (ev) {
    try {
      var d = (ev && ev.message) || (ev && ev.error && (ev.error.stack || ev.error.message)) || '顶层脚本错误';
      self.postMessage({ evt: 'workerfault', token: 0, message: String(d).slice(0, 800) });
    } catch (e) {}
  });
  self.addEventListener('unhandledrejection', function (ev) {
    try {
      var r = ev && ev.reason;
      var d = (r && (r.stack || r.message)) || String(r || '未处理的异步错误');
      self.postMessage({ evt: 'workerfault', token: 0, message: String(d).slice(0, 800) });
    } catch (e) {}
  });
} catch (e) {}
var engine = null;
var booted = false;
var bootFail = false;
var lines = [];
var scanToken = 0;
// ★ 同一轮 scan 的去重键：token|startPly。真实 Worker 里 onmessage 与
// addEventListener 会各投递一次同一个 MessageEvent，若不去重同一条 scan 会被执行
// 两次（两轮并发搜索共用一个引擎）——表现为「胜率出来一下就被空壳行覆盖」、
// 每手耗时翻倍、看门狗次数虚高、完成后逐手全 —。这里在消息层兜底。
var scanInflightKey = '';
var qjHandledEvents = (typeof WeakSet === 'function') ? new WeakSet() : null;
var currentRule = null;
var currentSetupKey = '';
var lastHashAllocKb = 0; // 引擎实际分配的哈希表大小（KiB），由输出回调实时捕获
var lastWatchdogFired = false; // 本次搜索是否被看门狗 STOP 截断
// 串行命令泵状态（v95）：所有引擎输入必须经此队列逐条间隔下发
var cmdQueue = [];
var cmdPumpTimer = 0;
var lastCmdSentAt = 0, lastStopSentAt = 0;
var CMD_GAP_MS = 32;

// ===== 拆棋分析会话（#/analysis）=====
// 与逐手 scan / 人机 ai 完全独立：分析是「无限搜索 + 实时推帧」，
// 用户可随时摆子/停手。会话状态只在 analyze 命令下激活，其余命令不受影响。
var anSession = null; // { token, mode, msgMode, active, startedAt, lastEmit, movetimeMs }
var AN_EMIT_MS = 200; // 实时推帧节流间隔（只推已提交完整轮）
// 单线程 Rapfi WASM 的 YXNBEST 会同步阻塞 worker 事件循环；非隔离兜底按 1000ms 段长续算（保留 TT、减少重启损耗）。
var AN_CHUNK_MS = 1000;
var anHeartbeat = 0;  // 持续分析心跳定时器：即使引擎迭代慢也定期刷新 stats，让用户看到引擎在动
// Rapfi 在 thinking 时只认 STOP，其它命令（包括 YXBOARD/YXNBEST）会被直接吞掉。
// 参考 Meter 实现：每次开新搜索前先 STOP，等引擎吐出被中断搜索的坐标行证明空闲。
var anEngineDirty = false, anIdleTimer = 0, anIdleDeadline = 0, anPendingStartMsg = null;
var anBootTail = []; // 诊断：analyzeStart 清缓冲前的引擎输出，确认 stdout 回调是否真的收到过引擎消息

function engineDir() {
  // Blob 引导 Worker 的 self.location 是 blob:，无法解析相对路径；
  // 主线程在 eval 本脚本前注入绝对引擎目录。
  if (self.__QJ_ENGINE_BASE__) return self.__QJ_ENGINE_BASE__;
  return new URL('./engine/', self.location.href).href;
}

// 托管平台对静态资源做分享码校验：worker/子资源请求不带 sharecode 时会拿到 HTML 外壳，
// 表现为「脚本加载失败（无错误详情）」或引擎资产下载失败。所有引擎资源都显式透传。
function shareCode() {
  if (typeof self.__QJ_SHARECODE__ === 'string') return self.__QJ_SHARECODE__;
  try { return new URLSearchParams(self.location.search).get('sharecode') || ''; }
  catch (e) { return ''; }
}
function assetUrl(file) {
  var url = engineDir() + file;
  var sc = shareCode();
  if (sc) url += (url.indexOf('?') >= 0 ? '&' : '?') + 'sharecode=' + encodeURIComponent(sc);
  return url;
}
// 大文件（10MB 权重 / 1.2MB wasm）优先走 jsDelivr 同源仓库镜像：
// 实测 GitHub Pages 直连在部分网络正文极慢，jsDelivr 浏览器端 1~4 秒完成。
// 镜像失败自动回退 Pages 原地址，不影响本地/自建托管。
function assetDownloadUrl(file) {
  var fallback = assetUrl(file);
  try {
    var u = new URL(engineDir());
    var m = /^([^.]+)\.github\.io$/i.exec(u.hostname || '');
    var parts = (u.pathname || '').split('/').filter(Boolean);
    if (!m || !parts.length) return fallback;
    return 'https://cdn.jsdelivr.net/gh/' + m[1] + '/' + parts[0] + '@f71d32ca26340b478e50a60b081bc22b628b3974/engine/' + file + '?v=' + encodeURIComponent(ENGINE_SCRIPT_CACHE_VER);
  } catch (e) { return fallback; }
}
// 下载候选源：jsDelivr 主站 + fastly/gcore 镜像 + 原站兜底（去重）。
// 注意 jsDelivr 单文件上限 20MB：多线程 38MB 权重必须拆成 .p1/.p2/.p3 分发，
// 否则 jsDelivr 直接 403、只能落到很慢的 GitHub Pages 原站。
function assetUrlCandidates(file) {
  var primary = assetDownloadUrl(file);
  if (/^https:\/\/cdn\.jsdelivr\.net\//.test(primary)) {
    var fastly = primary.replace('//cdn.jsdelivr.net/', '//fastly.jsdelivr.net/');
    var testingcf = primary.replace('//cdn.jsdelivr.net/', '//testingcf.jsdelivr.net/');
    return [fastly, primary, testingcf].filter(function (u, i, a) { return a.indexOf(u) === i; });
  }
  return [primary];
}

// ---- 引擎资产自动下载 + 本机缓存 + 分块续传 + SHA-256 校验 ----
// data（完整 mix9svq 权重）与 wasm（多线程版）都在首次使用时下载到设备，
// 按 2MB 分块存入 IndexedDB，中途中断下次从已完成块继续；收齐后做 SHA-256
// 校验，只有与官方包一致的副本才写入缓存并交给引擎，杜绝被代理/镜像篡改。
// 引擎版本由主线程在 boot 消息里按「跨源隔离 + 用户线程设置」决定：
// - 跨源隔离可用且用户选择多线程：pthread 版（40MB 权重，真并行、深度持续加深）。
// - 否则：单线程版（10MB 权重，8 秒分段续算降级）。
// 关键：pthread 子线程派生用的是引擎脚本闭包内的 _scriptName = self.location.href，
// 外部赋值改不到。所以多线程必须走真实 Worker URL（带 sharecode），
// 让 em-pthread 分支从真实 insight-worker.js 派生；Blob Worker 的 blob: 地址会失败。
// 引擎内核：与本地 Meter Gomoku 同版本的上游 Rapfi 0.44.01 官方网页构建（-044-）。
// 跨源隔离可用时使用 multi-044（支持 pthread 真多线程 + 后台协议线程非阻塞搜索），
// 非隔离环境兜底 single-044（注意：multi 构建即使 THREAD_NUM=1 也能非阻塞连续搜索，
// 但 SharedArrayBuffer 仅在跨源隔离下存在，非隔离时必须用 single 构建）。
var ENGINE_MULTI = false;
var ENGINE_SCRIPT = 'rapfi-single-044-simd128.js';
var ASSET_VERSION = 'rapfi044-20261225-v308';
var CHUNK_BYTES = 2 * 1024 * 1024;
var ASSETS = null;
function chooseEngine(multi) {
  var isolated = (typeof crossOriginIsolated !== 'undefined' && crossOriginIsolated) &&
    (typeof SharedArrayBuffer !== 'undefined');
  ENGINE_MULTI = !!multi && !!isolated;
  ENGINE_SCRIPT = ENGINE_MULTI ? 'rapfi-multi-044-simd128.js' : 'rapfi-single-044-simd128.js';
  ASSET_VERSION = 'rapfi044-20261225-v308';
  // 本地 Meter Gomoku 同款 rapfi-044.data（无 value_readout_knots 参数覆盖；SHA-256 实测核验）。
  var DATA_044 = {
    file: 'rapfi-044.data',
    size: 40264694,
    parts: [
      { file: 'rapfi-044.data.p1', size: 13500000 },
      { file: 'rapfi-044.data.p2', size: 13500000 },
      { file: 'rapfi-044.data.p3', size: 13264694 }
    ],
    sha256: 'f40f4c110b5c678683e0eafbd60047ea73922cfc288409d707e558a6dff8a759'
  };
  ASSETS = ENGINE_MULTI ? {
    data: DATA_044,
    wasm: {
      file: 'rapfi-multi-044-simd128.wasm',
      size: 1228469,
      sha256: 'b0be2080d83b144686e01d0e6c4065a8debb1d76f3d158348d1435fdcf83740a'
    }
  } : {
    data: DATA_044,
    wasm: {
      file: 'rapfi-single-044-simd128.wasm',
      size: 1198861,
      sha256: '1aa6a4e095785a289fdb071a8c8a0abc96476856ae69dddba9575f3a49fef689'
    }
  };
}
chooseEngine(false); // 默认单线程；boot 消息到达时按跨源隔离结果覆盖

function openAssetDb() {
  return new Promise(function (resolve, reject) {
    if (!self.indexedDB) { reject(new Error('此浏览器不支持 IndexedDB')); return; }
    var req = indexedDB.open('rapfi-assets', 2);
    req.onupgradeneeded = function () {
      var db = req.result;
      if (!db.objectStoreNames.contains('files')) db.createObjectStore('files');
      if (!db.objectStoreNames.contains('chunks')) db.createObjectStore('chunks');
    };
    req.onsuccess = function () { resolve(req.result); };
    req.onerror = function () { reject(req.error || new Error('无法打开资产缓存')); };
  });
}

function dbGet(store, key) {
  return openAssetDb().then(function (db) {
    return new Promise(function (resolve, reject) {
      var tx = db.transaction(store, 'readonly');
      var req = tx.objectStore(store).get(key);
      req.onsuccess = function () { resolve(req.result || null); };
      req.onerror = function () { reject(req.error || new Error('读取缓存失败')); };
      tx.oncomplete = function () { db.close(); };
    });
  });
}

function dbPut(store, key, val) {
  return openAssetDb().then(function (db) {
    return new Promise(function (resolve, reject) {
      var tx = db.transaction(store, 'readwrite');
      tx.objectStore(store).put(val, key);
      tx.oncomplete = function () { db.close(); resolve(); };
      tx.onerror = function () { reject(tx.error || new Error('写入缓存失败')); };
    });
  });
}

function dbDelete(store, key) {
  return openAssetDb().then(function (db) {
    return new Promise(function (resolve) {
      var tx = db.transaction(store, 'readwrite');
      tx.objectStore(store).delete(key);
      tx.oncomplete = function () { db.close(); resolve(); };
      tx.onerror = function () { try { db.close(); } catch (e) {} resolve(); };
    });
  });
}

function dbClear(store) {
  return openAssetDb().then(function (db) {
    return new Promise(function (resolve) {
      var tx = db.transaction(store, 'readwrite');
      tx.objectStore(store).clear();
      tx.oncomplete = function () { db.close(); resolve(); };
      tx.onerror = function () { try { db.close(); } catch (e) {} resolve(); };
    });
  });
}

// 纯 JS SHA-256：某些内嵌浏览器/WebView 的 Worker 里 crypto.subtle 不可用或 digest 失败，
// 过去直接返回空串会让校验被「静默跳过」，坏字节被写进缓存后永久报「WASM 文件校验失败」。
function sha256Js(buffer) {
  try {
    var K = [0x428a2f98,0x71374491,0xb5c0fbcf,0xe9b5dba5,0x3956c25b,0x59f111f1,0x923f82a4,0xab1c5ed5,
      0xd807aa98,0x12835b01,0x243185be,0x550c7dc3,0x72be5d74,0x80deb1fe,0x9bdc06a7,0xc19bf174,
      0xe49b69c1,0xefbe4786,0x0fc19dc6,0x240ca1cc,0x2de92c6f,0x4a7484aa,0x5cb0a9dc,0x76f988da,
      0x983e5152,0xa831c66d,0xb00327c8,0xbf597fc7,0xc6e00bf3,0xd5a79147,0x06ca6351,0x14292967,
      0x27b70a85,0x2e1b2138,0x4d2c6dfc,0x53380d13,0x650a7354,0x766a0abb,0x81c2c92e,0x92722c85,
      0xa2bfe8a1,0xa81a664b,0xc24b8b70,0xc76c51a3,0xd192e819,0xd6990624,0xf40e3585,0x106aa070,
      0x19a4c116,0x1e376c08,0x2748774c,0x34b0bcb5,0x391c0cb3,0x4ed8aa4a,0x5b9cca4f,0x682e6ff3,
      0x748f82ee,0x78a5636f,0x84c87814,0x8cc70208,0x90befffa,0xa4506ceb,0xbef9a3f7,0xc67178f2];
    var H = [0x6a09e667,0xbb67ae85,0x3c6ef372,0xa54ff53a,0x510e527f,0x9b05688c,0x1f83d9ab,0x5be0cd19];
    var u = (buffer instanceof Uint8Array) ? buffer : new Uint8Array(buffer);
    var ml = u.length, total = ((ml + 9 + 63) >> 6) << 6;
    var p = new Uint8Array(total); p.set(u); p[ml] = 0x80;
    var dv = new DataView(p.buffer);
    dv.setUint32(total - 8, Math.floor(ml / 0x20000000) >>> 0);
    dv.setUint32(total - 4, (ml << 3) >>> 0);
    var W = new Int32Array(64);
    for (var off = 0; off < total; off += 64) {
      for (var i = 0; i < 16; i++) W[i] = dv.getUint32(off + i * 4);
      for (var j = 16; j < 64; j++) {
        var x = W[j - 15], y = W[j - 2];
        var s0 = ((x >>> 7) | (x << 25)) ^ ((x >>> 18) | (x << 14)) ^ (x >>> 3);
        var s1 = ((y >>> 17) | (y << 15)) ^ ((y >>> 19) | (y << 13)) ^ (y >>> 10);
        W[j] = (W[j - 16] + s0 + W[j - 7] + s1) | 0;
      }
      var a = H[0], b = H[1], c = H[2], d = H[3], e = H[4], f = H[5], g = H[6], h = H[7];
      for (var t = 0; t < 64; t++) {
        var S1 = ((e >>> 6) | (e << 26)) ^ ((e >>> 11) | (e << 21)) ^ ((e >>> 25) | (e << 7));
        var ch = (e & f) ^ (~e & g);
        var t1 = (h + S1 + ch + K[t] + W[t]) | 0;
        var S0 = ((a >>> 2) | (a << 30)) ^ ((a >>> 13) | (a << 19)) ^ ((a >>> 22) | (a << 10));
        var maj = (a & b) ^ (a & c) ^ (b & c);
        var t2 = (S0 + maj) | 0;
        h = g; g = f; f = e; e = (d + t1) | 0; d = c; c = b; b = a; a = (t1 + t2) | 0;
      }
      H[0] = (H[0] + a) | 0; H[1] = (H[1] + b) | 0; H[2] = (H[2] + c) | 0; H[3] = (H[3] + d) | 0;
      H[4] = (H[4] + e) | 0; H[5] = (H[5] + f) | 0; H[6] = (H[6] + g) | 0; H[7] = (H[7] + h) | 0;
    }
    var hex = '';
    for (var k = 0; k < 8; k++) hex += ('00000000' + (H[k] >>> 0).toString(16)).slice(-8);
    return hex;
  } catch (e) { return ''; }
}

function sha256(buffer) {
  if (self.crypto && self.crypto.subtle) {
    return self.crypto.subtle.digest('SHA-256', buffer).then(function (d) {
      var v = new Uint8Array(d), s = '';
      for (var i = 0; i < v.length; i++) s += ('0' + v[i].toString(16)).slice(-2);
      return s;
    }).catch(function () { return sha256Js(buffer); });
  }
  return Promise.resolve(sha256Js(buffer));
}

// 从 files store 读取已完成资产；版本/大小/哈希三者全对才算命中，wasm 还要能通过 WebAssembly.validate。
// 历史坏缓存（空 hash 时被写入）必须在这里识别并删除，否则每次启动都会直接拿坏字节 → 「WASM 文件校验失败」。
function loadCachedAsset(key) {
  var meta = ASSETS[key];
  return dbGet('files', meta.file).then(function (rec) {
    if (!rec || rec.version !== ASSET_VERSION || !rec.buffer || rec.buffer.byteLength !== meta.size) return null;
    if (rec.sha256 && rec.sha256 !== meta.sha256) return null;
    if (key === 'wasm') {
      var okWasm = false;
      try { okWasm = WebAssembly.validate(rec.buffer); } catch (e) { okWasm = false; }
      if (!okWasm) {
        dbDelete('files', meta.file).catch(function () {});
        return null;
      }
    }
    return rec.buffer;
  }).catch(function () { return null; });
}

function chunkKey(key, idx) { return ASSETS[key].file + '|' + ASSET_VERSION + '|' + idx; }

function saveChunk(key, idx, buf) { return dbPut('chunks', chunkKey(key, idx), buf); }
function getChunk(key, idx) { return dbGet('chunks', chunkKey(key, idx)); }

// 整文件下载 + 本机分块缓存 + 断点续传。
// 关键：不再发 Range 请求——GitHub Pages 的 206 响应在部分网络下「头已到、正文永不来」，
// 表现为进度永久停在 0%。改为一次 GET 拿整文件，用 ReadableStream 实时报进度，
// 到达后本地切成 2MB 块写 IndexedDB；下次只补缺失块，仍然支持断点续传。
// v313 竞速下载：完整读入正文才返回；8.5s 无字节立即中止；10s 宽限期后每 5s 窗口不足 450KB 判为降速流淘汰。
// 单流异常断连/大小不符/SHA-256 错误均 reject，交给外层多源竞速自动重开新连接。
function fetchStreamBuffer(url, expectBytes, ctl, onBytes, hardMs, slowOk) {
  return new Promise(function (resolve, reject) {
    var done = false, hardTimer = 0, idleTimer = 0, winTimer = 0, winBytes = 0;
    var tStart = Date.now(), got = 0;
    function cleanup() { clearTimeout(hardTimer); clearTimeout(idleTimer); clearInterval(winTimer); }
    function fail(msg) {
      if (done) return; done = true; cleanup();
      try { ctl && ctl.abort(); } catch (e) {}
      reject(new Error(msg));
    }
    function armIdle() {
      clearTimeout(idleTimer);
      idleTimer = setTimeout(function () { fail(slowOk ? '30s 无数据' : '8.5s 无数据'); }, slowOk ? 30000 : 8500);
    }
    armIdle();
    hardTimer = setTimeout(function () { fail('超过硬时限 ' + hardMs + 'ms'); }, hardMs || 50000);
    var opts = { cache: 'no-store' };
    if (ctl) opts.signal = ctl.signal;
    fetch(url, opts).then(function (res) {
      if (done) return;
      if (!res.ok) { fail('HTTP ' + res.status); return; }
      if (!res.body || !res.body.getReader) {
        return res.arrayBuffer().then(function (b) {
          if (done) return;
          if (expectBytes && b.byteLength !== expectBytes) { fail('大小不符 ' + b.byteLength); return; }
          done = true; cleanup(); onBytes && onBytes(b.byteLength);
          resolve(b);
        });
      }
      var reader = res.body.getReader(), chunks = [];
      winBytes = 0;
      winTimer = setInterval(function () {
        if (done) return;
        var now = Date.now();
        if (!slowOk && now - tStart > 10000 && got - winBytes < 450 * 1024) {
          try { reader.cancel(); } catch (e) {}
          fail('流降速淘汰 (' + (got - winBytes) + 'B/5s)');
        }
        winBytes = got;
      }, 5000);
      function pump() {
        if (done) return;
        return reader.read().then(function (r) {
          if (done) return;
          if (r.done) {
            if (expectBytes && got !== expectBytes) { fail('大小不符 ' + got + '/' + expectBytes); return; }
            var out = new Uint8Array(got), off = 0;
            for (var i = 0; i < chunks.length; i++) { out.set(chunks[i], off); off += chunks[i].byteLength; }
            done = true; cleanup();
            resolve(out.buffer);
            return;
          }
          chunks.push(r.value); got += r.value.byteLength;
          onBytes && onBytes(got);
          armIdle();
          return pump();
        });
      }
      return pump().catch(function () { fail('读取中断'); });
    }).catch(function () { fail('连接失败'); });
  });
}

function fetchPartRaced(file, expectBytes, onGot, forceOrigin) {
  // forceOrigin：镜像两轮都校验失败后，强制走同源 ./engine/ 兜底（不经固定 commit 镜像）。
  var sources = forceOrigin ? [{ u: assetUrl(file), d: 0 }] : partRaceSources(file);
  var maxRounds = forceOrigin ? 2 : 4;
  function runRound(roundNo) {
    return new Promise(function (resolve, reject) {
      var settled = false, finishedFails = 0, ctrls = [], timers = [];
      var candGot = sources.map(function () { return 0; });
      function report() {
        var m = 0;
        for (var k = 0; k < candGot.length; k++) if (candGot[k] > m) m = candGot[k];
        onGot(m);
      }
      function abortAll() {
        ctrls.forEach(function (c) { try { c.abort(); } catch (e) {} });
        timers.forEach(function (t) { clearTimeout(t); });
      }
      function oneFail() {
        if (settled) return;
        if (++finishedFails >= sources.length) {
          settled = true; abortAll();
          if (roundNo < maxRounds) {
            onGot(0);
            setTimeout(function () { runRound(roundNo + 1).then(resolve, reject); }, 600);
          } else {
            reject(new Error('所有下载源均失败：' + file + '（已重试' + maxRounds + '轮）'));
          }
        }
      }
      sources.forEach(function (src, i) {
        var t = setTimeout(function () {
          if (settled) return;
          var u = src.u;
          if (roundNo > 1) u += (u.indexOf('?') >= 0 ? '&' : '?') + '_r=' + roundNo + '_' + Date.now() + '_' + i;
          var ctl = (typeof AbortController === 'function') ? new AbortController() : null;
          if (ctl) ctrls.push(ctl);
          var hardMs = forceOrigin ? 180000 : (roundNo === 1 ? 45000 : 40000);
          fetchStreamBuffer(u, expectBytes, ctl, function (bytes) { candGot[i] = bytes; report(); }, hardMs, !!forceOrigin)
            .then(function (buf) {
              if (settled) return;
              settled = true; abortAll();
              onGot(expectBytes);
              resolve(buf);
            }).catch(function () { oneFail(); });
        }, roundNo === 1 ? src.d : src.d * 0.5);
        timers.push(t);
      });
    });
  }
  return runRound(1);
}

// 多段资产（多线程权重）：3 段并行，每段同时竞速 fastly / cdn（0ms 立即发）与 testingcf（1.2s 保底加入），
// 谁先完整读完该段正文用谁并立即中止其余流；彻底摒弃 15KB/s 的 Pages 原站与挂死的 gcore。
function partRaceSources(file) {
  var primary = assetDownloadUrl(file);
  if (/^https:\/\/cdn\.jsdelivr\.net\//.test(primary)) {
    return [
      { u: primary.replace('//cdn.jsdelivr.net/', '//fastly.jsdelivr.net/'), d: 0 },
      { u: primary, d: 0 },
      { u: primary.replace('//cdn.jsdelivr.net/', '//testingcf.jsdelivr.net/'), d: 1200 }
    ];
  }
  return [{ u: primary, d: 0 }];
}

// 资产完整性校验：SHA-256 必须真实算出来且与官方值一致（空哈希一律不信任）；
// wasm 额外要求 WebAssembly.validate 通过，确保坏字节永远不会被写入缓存。
function verifyAssetBuffer(key, buffer, meta) {
  if (key === 'wasm') {
    var okW = false;
    try { okW = WebAssembly.validate(buffer); } catch (e) { okW = false; }
    if (!okW) return Promise.resolve(false);
  }
  return sha256(buffer).then(function (hash) {
    return !!hash && hash === meta.sha256;
  });
}

function downloadAssetParts(key, forceOrigin) {
  var meta = ASSETS[key], parts = meta.parts, total = meta.size;
  var gotByPart = parts.map(function () { return 0; });
  function sumGot() {
    var s = 0;
    for (var k = 0; k < gotByPart.length; k++) s += gotByPart[k];
    return Math.min(total, s);
  }
  self.postMessage({ evt: 'asset-download', name: key, loaded: 0, total: total, resumed: 0 });
  return Promise.all(parts.map(function (part, idx) {
    return fetchPartRaced(part.file, part.size, function (g) {
      gotByPart[idx] = g;
      self.postMessage({ evt: 'asset-download', name: key, loaded: sumGot(), total: total, resumed: 0 });
    }, forceOrigin).then(function (buf) {
      if (!buf || buf.byteLength !== part.size) throw new Error(part.file + ' 下载后大小不符');
      return buf;
    });
  })).then(function (buffers) {
    var out = new Uint8Array(total), off = 0;
    for (var k = 0; k < buffers.length; k++) { out.set(new Uint8Array(buffers[k]), off); off += buffers[k].byteLength; }
    if (off !== total) throw new Error(meta.file + ' 分段总大小不符（' + off + '/' + total + '）');
    var buffer = out.buffer;
    self.postMessage({ evt: 'asset-verify', name: key });
    return verifyAssetBuffer(key, buffer, meta).then(function (ok) {
      if (!ok) return dbClear('chunks').then(function () { throw new Error(meta.file + ' 校验失败，已丢弃损坏副本'); });
      return dbPut('files', meta.file, {
        version: ASSET_VERSION, buffer: buffer, sha256: meta.sha256, savedAt: Date.now()
      }).catch(function () {}).then(function () { return buffer; });
    });
  });
}

function downloadAsset(key, forceOrigin) {
  var meta = ASSETS[key];
  if (meta.parts && meta.parts.length) return downloadAssetParts(key, forceOrigin);
  var total = meta.size;
  var nchunks = Math.ceil(total / CHUNK_BYTES);
  var buffers = new Array(nchunks);
  var resumed = 0;
  var resumedBytes = 0;
  var fullFile = null;
  // v313：wasm 等小体积二进制同样用 fastly/cdn/testingcf 完整正文竞速，杜绝 15KB/s 原站挂起。
  var fullFile = null;
  function fetchFull() {
    if (fullFile) return Promise.resolve(fullFile);
    return fetchPartRaced(meta.file, total, function (shown) {
      self.postMessage({ evt: 'asset-download', name: key, loaded: Math.max(resumedBytes, shown), total: total, resumed: resumed });
    }, forceOrigin).then(function (buf) {
      fullFile = buf;
      self.postMessage({ evt: 'asset-download', name: key, loaded: total, total: total, resumed: resumed });
      return buf;
    });
  }

  function fetchChunk(idx) {
    var start = idx * CHUNK_BYTES;
    var end = Math.min(total - 1, start + CHUNK_BYTES - 1);
    return fetchFull().then(function (buf) {
      var slice = buf.slice(start, end + 1);
      return saveChunk(key, idx, slice).catch(function () {}).then(function () { return slice; });
    });
  }

  // 先并行探测本地已有块，缺的才走网络。
  var restores = [];
  for (var r = 0; r < nchunks; r++) restores.push(getChunk(key, r));
  return Promise.all(restores).then(function (cached) {
    var jobs = [];
    for (var i = 0; i < nchunks; i++) {
      var expect = Math.min(CHUNK_BYTES, total - i * CHUNK_BYTES);
      var c = cached[i];
      if (c && c.byteLength === expect) { buffers[i] = c; resumed++; resumedBytes += expect; }
      else jobs.push(i);
    }
    if (resumedBytes > total) resumedBytes = total;
    self.postMessage({ evt: 'asset-download', name: key, loaded: resumedBytes, total: total, resumed: resumed });

    var failed = null;
    function runNext() {
      if (failed || !jobs.length) return Promise.resolve();
      var idx = jobs.shift();
      return fetchChunk(idx).then(function (buf) {
        buffers[idx] = buf;
        // 下载进度已在 fetchFull 的流读取里逐块上报，这里不再重复累加，避免 0→200%。
      }).catch(function (e) { failed = e; }).then(runNext);
    }
    return runNext().then(function () {
      if (failed) throw failed;
      var out = new Uint8Array(total), off = 0;
      for (var k = 0; k < nchunks; k++) {
        if (!buffers[k]) throw new Error(meta.file + ' 分块 ' + k + ' 缺失');
        out.set(new Uint8Array(buffers[k]), off);
        off += buffers[k].byteLength;
      }
      return out.buffer;
    });
  }).then(function (buffer) {
    self.postMessage({ evt: 'asset-verify', name: key });
    return verifyAssetBuffer(key, buffer, meta).then(function (ok) {
      if (!ok) {
        // 副本与官方哈希不符或 wasm 无法校验：清掉所有块，下次从头重下。
        return dbClear('chunks').then(function () {
          throw new Error(meta.file + ' 校验失败，已丢弃损坏副本');
        });
      }
      return dbPut('files', meta.file, {
        version: ASSET_VERSION, buffer: buffer, sha256: meta.sha256, savedAt: Date.now()
      }).catch(function () {}).then(function () {
        return dbClear('chunks').catch(function () {}).then(function () { return buffer; });
      });
    });
  });
}

// 缓存命中直接返回；镜像下载失败重试一次；仍失败则强制走同源 ./engine/ 兜底再试一次。
function ensureAsset(key) {
  return loadCachedAsset(key).then(function (buf) {
    if (buf) { self.postMessage({ evt: 'asset-cached', name: key }); return buf; }
    self.postMessage({ evt: 'asset-start', name: key });
    return downloadAsset(key).catch(function (e1) {
      // 第一次失败多为网络抖动/损坏块，清块后再试一次。
      return dbClear('chunks').catch(function () {}).then(function () {
        self.postMessage({ evt: 'asset-retry', name: key, message: (e1 && e1.message) || '下载失败，正在重试' });
        return downloadAsset(key);
      });
    }).catch(function (e2) {
      // 镜像源两轮都校验失败（CDN 返回坏内容/旧版本/被劫持）：清掉缓存与分块，改走同源原站再试一次。
      return dbClear('chunks').catch(function () {}).then(function () {
        return dbDelete('files', ASSETS[key].file).catch(function () {});
      }).then(function () {
        self.postMessage({ evt: 'asset-retry', name: key, message: '镜像校验失败，改用原站重试' });
        return downloadAsset(key, true);
      });
    }).then(function (buf) {
      self.postMessage({ evt: 'asset-saved', name: key });
      return buf;
    });
  });
}

function clampInt(v, min, max, fallback) {
  var n = Math.round(Number(v));
  if (!isFinite(n)) return fallback;
  return Math.max(min, Math.min(max, n));
}

function normalizeOptions(raw) {
  raw = raw || {};
  // HASH_SIZE 单位 KiB，直接传给引擎的 setMemoryLimit；wasm 线性内存上限 2GB，
  // 留余量给 NNUE 权重/栈/堆，哈希表最高 1792MB（约 1.75GB）。
  var cutoff = raw.cutoff === 'hybrid' || raw.cutoff === 'movetime' ? raw.cutoff : 'nodes';
  return {
    // Rapfi 的 CAUTION_FACTOR：3 = square3_line4（本地 Meter 默认，推荐），5 = 全盘（慢且浅）。
    // 只有调用方明确选 5 才用全盘，其余一律回到本地 Meter 默认 3。
    caution: Number(raw.caution) === 5 ? 5 : 3,
    // 多线程 pthread 版：按调用端（拆棋 / 洞察设备自检）传入的线程数，上限 16。
    // 单线程引擎仍固定 1，避免给 single build 下发 pthread 参数。
    // 旧实现这里硬编码 threads:1，导致界面设多少线程引擎都只跑 1 线程（速度只有几十 K nps）。
    // 实测 i5-12400(6P/12T) 上 threads=8 + hashMb=256（与官方 Meter 网页版默认完全一致）收敛最深最稳：
    // P13 10s 达 d22 J6 54.7%/d22、12s 达 d23 稳定不回跳；512MB 哈希/超 8 线程反而增加 TT 争用拖慢加深。
    threads: ENGINE_MULTI ? clampInt(raw.threads, 1, 16, Math.min(16, Math.max(1, Number(navigator.hardwareConcurrency) || 8))) : 1,
    hashMb: clampInt(raw.hashMb, 128, 1536, 256),
    // 评级档只走 nodes，绝不下发有效的 TIMEOUT_TURN；其它档按节点/时间先到为准。
    cutoff: cutoff,
    nodesCap: clampInt(raw.nodesCap, 0, 200000000, 0),
    movetimeMs: clampInt(raw.movetimeMs, 0, 600000, 0),
    ttClear: raw.ttClear === 'move' ? 'move' : 'game',
    watchdogMs: clampInt(raw.watchdogMs, 500, 1800000, 15000),
    reset: !!raw.reset,
    strength: clampInt(raw.strength, 0, 100, 100),
    deepAnalysis: raw.deepAnalysis ? 1 : 0,
    // 人机档「选择性失误」（JS 侧选点策略，不是引擎参数，不进 setupKey）：
    // 满强度 Rapfi 给出 multiPV 候选后，以 slipRate 概率改走胜率损失 ≤ slipLoss 的次优候选。
    // 目的：模拟职业高手在复杂局面的判断偏差，而不是整局砍深度（砍深度会连定式/基本防守都走错）。
    slipRate: Math.max(0, Math.min(1, Number(raw.slipRate) || 0)),
    slipLoss: Math.max(0, Math.min(0.40, Number(raw.slipLoss) || 0))
  };
}

function setupKey(ruleId, opts) {
  return [ruleId, opts.caution, opts.threads, opts.hashMb, opts.cutoff,
    opts.nodesCap, opts.movetimeMs, opts.ttClear, opts.strength, opts.deepAnalysis].join('|');
}

// 串行命令泵（v95 核心修复）：
// 1) multi-044 WASM 胶水层 Module.sendCommand 每次 push 一行并 loop_ready++，而 std::cin 会把
//    stdin_queue 里所有行一次性预读进内部缓冲——同一 JS tick 无间隔连发多条命令时，最后一条命令
//    会滞留在 std::cin 缓冲里而 loop_ready 已归零，协议线程永久休眠（实测 YXNBEST 滞留 10~12 秒
//    直到外部再发 STOP 才突然唤醒，引发后续 YXBOARD 在 thinking 下被吞）。逐条间隔 CMD_GAP_MS(32ms)
//    下发已在 WASM 实测 100% 杜绝命令滞留。
// 2) 引擎 thinking 时 runProtocol 直接丢弃除 STOP 以外的所有命令（含 INFO RULE / THREAD_NUM /
//    YXBLOCKRESET / YXBOARD / YXNBEST），所以非 STOP 命令一律等 engineBusy=false（裸坐标回调确认空闲）
//    后再发出；若引擎仍在思考而队列积压新指令，泵自动先补发 STOP 把引擎收回空闲态。
function pumpSchedule(delayMs) {
  if (cmdPumpTimer) return;
  cmdPumpTimer = setTimeout(function () {
    cmdPumpTimer = 0;
    pumpStep();
  }, Math.max(0, delayMs || 0));
}

function pumpStep() {
  if (!engine || !booted) { cmdQueue.length = 0; return; }
  if (!cmdQueue.length) return;
  var now = Date.now();
  var wait = CMD_GAP_MS - (now - lastCmdSentAt);
  if (wait > 0) { pumpSchedule(wait); return; }
  var head = cmdQueue[0];
  var isStop = /^STOP\b/.test(head);
  if (engineBusy && !isStop) {
    if (now - lastStopSentAt > 700) {
      lastCmdSentAt = now; lastStopSentAt = now;
      try { engine.sendCommand('STOP'); } catch (e) {}
      pumpSchedule(CMD_GAP_MS);
    } else {
      pumpSchedule(100);
    }
    return;
  }
  cmdQueue.shift();
  now = Date.now();
  lastCmdSentAt = now;
  if (isStop) lastStopSentAt = now;
  // v316：屏障命令真正下发到引擎后开始计时等 FORBID 应答
  if (/^YXSHOWFORBID\b/.test(head) && anPrepBarrier && !anPrepBarrier.sent) {
    anPrepBarrier.sent = true;
    anArmPrepTimer(anPrepBarrier.token);
  }
  if (/^(YXNBEST|YXSEARCHDEFEND|YXBALANCEONE|YXBALANCETWO|BEGIN|BOARD|TURN|YXTURN)\b/.test(head)) engineBusy = true;
  if (/^(YXNBEST|YXSEARCHDEFEND|YXBALANCEONE|YXBALANCETWO)\b/.test(head) && anSession && anSession.active) anSession.dispatched = true;
  try {
    engine.sendCommand(head);
  } catch (e) {
    if (/^(YXNBEST|YXSEARCHDEFEND|YXBALANCEONE|YXBALANCETWO)\b/.test(head)) engineBusy = false;
  }
  // 单线程 build 的 sendCommand 会同步阻塞到本段搜索结束（onReceiveStdout 已同步把 engineBusy 归 false），
  // 因此无论单/多线程都在 sendCommand 返回后再排下一次泵，绝不并发重叠。
  pumpSchedule(CMD_GAP_MS);
}

function cmd(s) {
  if (!engine) return;
  var t = String(s || '');
  if (!t) return;
  if (/^STOP\b/.test(t)) {
    for (var si = 0; si < cmdQueue.length; si++) { if (/^STOP\b/.test(cmdQueue[si])) return; }
  }
  cmdQueue.push(t);
  pumpSchedule(0);
}
// applySetup 改过此项后必须记住，否则扫描临时切到 CAUTION_FACTOR 3 后，
// 下一次普通分析会继承 3（候选范围变窄），或反之扫描继承 5（候选暴涨）。
var currentCaution = 3;
var currentDeep = 0;
var currentHashMb = 0, currentThreads = 0, currentMaxDepth = -1, currentMaxNode = -1;
var currentStrength = -1, currentPondering = -1, currentUseDb = -1;
var currentTimeoutTurn = -1, currentTimeLeft = -1, currentTimeoutMatch = -1;

// YXBOARD C4 精确编码（站点 config.toml 为 coord_conversion_mode="flipY_X"，已在 WASM 上非对称坐标实测验证）：
// - 站点 {x=列号 A=0..O=14, y=距顶行号(0=第15行)}，与引擎内部 Pos(col,rank0) 映射要求输入 token 为 (y, x, flag)，
//   即第一个数是 m.y（距顶行号），第二个数是 m.x（列号）；实测非对角唯一胜 C11(x=2,y=4) 输入 '4,2'、引擎回 '4,2'；
// - 输出坐标对同样按 (p,q) = (y, x) 还原为站点 {x: q, y: p}（两个数交换！），例：裸输出 '4,2' -> {x:2,y:4}='C11'，
//   FORBID '0806' -> {x:06, y:08}={x:6,y:8}='G7'（非对角禁手实测一致）；
// - flag 1=SELF(黑)、2=OPPO(白)（首 flag 为 1 时引擎设定 selfColor=BLACK）；
// - 首子为白时前置 '-1,-1,1'（黑方 PASS，使后续 flag=2 被识别为白子）；行尾必须带 ' DONE'。
function buildYxboard(moves) {
  moves = moves || [];
  var parts = [];
  if (moves.length > 0 && Number(moves[0].color) === 2) parts.push('-1,-1,1');
  for (var j = 0; j < moves.length; j++) {
    var m = moves[j];
    var fl = Number(m.color) === 2 ? 2 : (Number(m.color) === 1 ? 1 : (j % 2 === 0 ? 1 : 2));
    parts.push((m.y | 0) + ',' + (m.x | 0) + ',' + fl);
  }
  return 'YXBOARD' + (parts.length ? ' ' + parts.join(' ') : '') + ' DONE';
}

function setRule(ruleId) {
  var rid = Number(ruleId);
  var engineRule = rid === 4 ? 4 : (rid === 2 ? 2 : (rid === 1 ? 1 : (rid === 5 ? 5 : (rid === 6 ? 6 : 0))));
  if (currentRule !== engineRule) {
    currentRule = engineRule;
    cmd('INFO RULE ' + engineRule);
    currentCaution = 0; // 切换规则可能重置候选范围/内部局面参数，下一行 diff 补发
  }
  if (currentDeep !== 2) { currentDeep = 2; cmd('INFO SHOW_DETAIL 2'); }
}

// v316：每次分析开局强制重发 INFO RULE / SHOW_DETAIL（幂等；Rapfi 仅在规则值变化时清空 TT）。
// 即使历史上某条 INFO RULE 在引擎 thinking 时被丢弃、或 JS 缓存 currentRule 与引擎真实规则脱节，
// 下一次分析也一定把规则校正为界面所选规则，杜绝「界面有禁手、引擎按自由规则算」。
function setRuleForce(ruleId) {
  var rid = Number(ruleId);
  var engineRule = rid === 4 ? 4 : (rid === 2 ? 2 : (rid === 1 ? 1 : (rid === 5 ? 5 : (rid === 6 ? 6 : 0))));
  currentRule = engineRule;
  cmd('INFO RULE ' + engineRule);
  currentCaution = 0; // 强制随后的 applyConfig 重发 CAUTION_FACTOR 3/5
  currentDeep = 2;
  cmd('INFO SHOW_DETAIL 2');
}

// 只在配置真正变化时下发 THREAD_NUM / HASH_SIZE / CAUTION_FACTOR：
// 避免每步重发 HASH_SIZE 重分配哈希表（清 TT、卡内存）和 CAUTION_FACTOR 触发内部重建。
function applyConfig(opts) {
  opts = opts || {};
  var wantT = ENGINE_MULTI ? clampInt(opts.threads, 1, 16, Math.min(16, Math.max(1, Number(navigator.hardwareConcurrency) || 8))) : 1;
  if (wantT !== currentThreads) { currentThreads = wantT; cmd('INFO THREAD_NUM ' + wantT); }
  var wantH = clampInt(opts.hashMb, 128, 1536, 256);
  if (wantH !== currentHashMb) { currentHashMb = wantH; lastHashAllocKb = 0; cmd('INFO HASH_SIZE ' + (wantH * 1024)); }
  var wantC = Number(opts.caution) === 5 ? 5 : 3;
  if (wantC !== currentCaution) { currentCaution = wantC; cmd('INFO CAUTION_FACTOR ' + wantC); }
}

// 满强度搜索参数（本地 Meter 同口径）：MAX_DEPTH 99、MAX_NODE 0（分析不限节点）、STRENGTH 100、
// PONDERING 0、USEDATABASE 0。绝不发送 INFO SEARCH_TYPE（C++ 源码会 Engine.clear(true) 清空 TT）、
// 绝不发送 INFO DEEP_ANALYSIS（044 内核不支持该参数，会刷 Unknown Info Parameter）。
function applyStrength(opts) {
  opts = opts || {};
  var md = clampInt(opts.maxDepth, 1, 200, 99);
  if (md !== currentMaxDepth) { currentMaxDepth = md; cmd('INFO MAX_DEPTH ' + md); }
  var mn = opts.nodesCap != null ? clampInt(opts.nodesCap, 0, 200000000, 0) : 0;
  if (mn !== currentMaxNode) { currentMaxNode = mn; cmd('INFO MAX_NODE ' + mn); }
  var st = clampInt(opts.strength, 0, 100, 100);
  if (st !== currentStrength) { currentStrength = st; cmd('INFO STRENGTH ' + st); }
  if (currentPondering !== 0) { currentPondering = 0; cmd('INFO PONDERING 0'); }
  if (currentUseDb !== 0) { currentUseDb = 0; cmd('INFO USEDATABASE 0'); }
}

// 时间控制（v99 真无限分析模式）：
//   movetimeMs <= 0（拆棋页「计算分析」/全盘扫描/单点深算的持续分析）：
//     TIMEOUT_MATCH 0 + TIMEOUT_TURN 0 -> Rapfi setTimeControl(0, 0) 进入 Infinite（timeLimit=false、
//     isAnalysisMode()=true）。搜索不再受 OptiTime 时间管理约束、也不会从 TIME_LEFT 扣减余额，
//     只有 STOP（用户停止/摆子/切规则）或引擎秒解（立即成五）才会吐出裸坐标。
//   v98 及以前发的是 TIMEOUT_TURN 3600000 + TIME_LEFT/TIMEOUT_MATCH 6000000，timeLimit=true：
//     引擎跑完自己的 OptiTime（20261226 原生 044 实测 OptiTime 285s / MaxTime 857s）会自然打印裸坐标，
//     worker 把它当「分析完成」发 analyze-done，界面便莫名停算、要再点一次计算分析；更糟的是每次搜索还从
//     TIME_LEFT 扣减用时，拆棋越久预算越短（OptiTime 约 = 剩余时间/22），最后几秒就停。
//   movetimeMs > 0（复盘报告/逐手洞察/有限思考）：Turn-only 计时：TIMEOUT_MATCH 0 + TIMEOUT_TURN=N。
// 发送顺序固定先 TIMEOUT_MATCH 再 TIMEOUT_TURN：后发的 TIMEOUT_TURN 会按「当前 matchTime」重新 setTimeControl，
// 必须确保那时 matchTime 已是 0，否则会被解析成 Match+Turn 模式而不是 Turn-only / Infinite。
function applyTimeControl(movetimeMs) {
  var turn = Number(movetimeMs) > 0 ? Math.round(Number(movetimeMs)) : 0;
  if (currentTimeoutMatch !== 0) { currentTimeoutMatch = 0; cmd('INFO TIMEOUT_MATCH 0'); }
  if (turn !== currentTimeoutTurn) { currentTimeoutTurn = turn; cmd('INFO TIMEOUT_TURN ' + turn); }
  if (currentTimeLeft !== 2147483647) { currentTimeLeft = 2147483647; cmd('INFO TIME_LEFT 2147483647'); }
}

function applySetup(ruleId, rawOptions, forceReset) {
  if (!engine) return null;
  var opts = normalizeOptions(rawOptions);
  setRule(ruleId);
  applyConfig(opts);
  applyStrength(opts);
  applyTimeControl(opts.cutoff !== 'nodes' && opts.movetimeMs > 0 ? opts.movetimeMs : 0);
  if (forceReset || opts.ttClear === 'move') cmd('YXHASHCLEAR');
  currentSetupKey = setupKey(ruleId, opts);
  return opts;
}

function applyLimits(opts) {
  opts = opts || {};
  applyStrength(opts);
  applyTimeControl(opts.cutoff !== 'nodes' && opts.movetimeMs > 0 ? opts.movetimeMs : 0);
}

/* ===== 官方 Meter calc worker 同款整轮提交解析（pend / commitRound / sortPvs） =====
 * 只把「完整一轮所有 MultiPV 都收到 INFO PV DONE」的结果提交到 rPvs；
 * 新轮 PV0 单独到达时只进 pend，绝不与上一轮 PV1..Pn 拼成半轮假帧推给 UI。
 * 所有 PV 使用互不改写的独立对象，提交后的 rPvs 在下一轮结束前保持不变。
 */
var rPvs = [], rPend = [], rPendNumPv = 0, rPvIdx = -1, rCur = null;
var rGlob = { speed: 0, totaltime: 0, totalnodes: 0 };
var rLastBare = [], rSawPv = false;

function resetRoundParser() {
  rPvs = []; rPend = []; rPendNumPv = 0; rPvIdx = -1; rCur = null;
  rGlob = { speed: 0, totaltime: 0, totalnodes: 0 };
  rLastBare = []; rSawPv = false;
}

function rEvalNum(v) {
  if (v == null || v === '') return null;
  var s = String(v).trim(), sign = 1;
  if (s[0] === '-') { sign = -1; s = s.slice(1); } else if (s[0] === '+') { s = s.slice(1); }
  if (/^M/i.test(s)) return sign * (9900 + (parseInt(s.slice(1), 10) || 0));
  var n = parseFloat(s);
  return Number.isFinite(n) ? sign * n : null;
}

function rSortPvs(list, upto) {
  var held = [];
  for (var i = 0; i <= upto && i < list.length; i++) if (list[i] && list[i].pv && list[i].pv.length) held.push(list[i]);
  held.sort(function (a, b) {
    var va = rEvalNum(a.eval), vb = rEvalNum(b.eval);
    if (va == null && vb == null) return 0;
    if (va == null) return 1;
    if (vb == null) return -1;
    return vb - va;
  });
  var j = 0;
  for (var k = 0; k <= upto && k < list.length; k++) if (list[k] && list[k].pv && list[k].pv.length) list[k] = held[j++];
}

var rLastCommitAt = 0;
function rCommitRound() {
  rPvIdx = -1; rCur = null;
  var n = rPendNumPv > 0 ? rPendNumPv : rPend.length;
  var out = [];
  for (var i = 0; i < rPend.length && i < n; i++) {
    var p = rPend[i];
    if (p && p.pv && p.pv.length) out.push(p);
  }
  if (!out.length) return false;
  rPvs = out;
  rLastCommitAt = Date.now();
  rPend = []; rPendNumPv = 0;
  return true;
}

function roundFeed(raw) {
  var line = String(raw || '').replace(/\r/g, '').trim();
  var res = { isBare: false, committed: false };
  if (!line) return res;
  if (line === 'INFO PV DONE') {
    var doneIdx = rPvIdx;
    if (doneIdx >= 0 && rCur) { rPend[doneIdx] = rCur; rSortPvs(rPend, doneIdx); }
    rCur = null; rPvIdx = -1;
    if (doneIdx >= 0 && rPendNumPv > 0 && doneIdx + 1 >= rPendNumPv) {
      res.committed = rCommitRound();
    }
    return res;
  }
  if (line.indexOf('INFO PV ') === 0) {
    var idx = +line.slice(8);
    if (!Number.isFinite(idx) || idx < 0) return res;
    if (idx === 0) { rPend = []; rPendNumPv = 0; }
    rPvIdx = idx;
    rCur = { win: null, eval: '', depth: 0, seldepth: 0, nodes: 0, nps: 0, pv: [] };
    rPend[idx] = rCur;
    rSawPv = true;
    return res;
  }
  if (line.indexOf('INFO ') === 0) {
    var sp = line.indexOf(' '), sp2 = line.indexOf(' ', sp + 1);
    var key = line.slice(sp + 1, sp2 > 0 ? sp2 : undefined);
    var val = sp2 > 0 ? line.slice(sp2 + 1).trim() : '';
    if (key === 'TOTALTIME') rGlob.totaltime = +val || 0;
    else if (key === 'TOTALNODES') rGlob.totalnodes = +val || 0;
    else if (key === 'SPEED') rGlob.speed = +val || 0;
    else if (key === 'NUMPV') {
      var npv = +val;
      if (Number.isFinite(npv) && npv >= 0) { rPendNumPv = npv; if (rPend.length > npv) rPend.length = npv; }
    }
    var p = rCur;
    if (!p) return res;
    if (key === 'DEPTH') p.depth = +val || 0;
    else if (key === 'SELDEPTH') p.seldepth = +val || 0;
    else if (key === 'EVAL') p.eval = val;
    else if (key === 'WINRATE') { var w = parseFloat(val); p.win = Number.isFinite(w) ? (w > 1.0001 ? w / 100 : w) : null; }
    else if (key === 'SPEED') p.nps = +val || 0;
    else if (key === 'NODES') p.nodes = +val || 0;
    else if (key === 'BESTLINE') {
      var pv = [], re = /(\d{1,2}),(\d{1,2})/g, mm;
      while ((mm = re.exec(val)) !== null) pv.push({ x: +mm[2], y: +mm[1] }); // C4: (p,q)=(y,x) -> {x:q,y:p}
      p.pv = pv;
    }
    return res;
  }
  if (/^-?\d{1,2},-?\d{1,2}(?:\s+-?\d{1,2},-?\d{1,2})*$/.test(line)) {
    var pts = line.split(/\s+/).map(function (s) { var a = s.split(','); return { x: +a[1], y: +a[0] }; }) // C4 swap
      .filter(function (q) { return q.x >= 0 && q.x < 15 && q.y >= 0 && q.y < 15; });
    if (pts.length) { rLastBare = pts; res.isBare = true; res.pts = pts; res.committed = rCommitRound(); }
  }
  return res;
}

// 引擎内核脚本只有 ~50KB，但 GitHub Pages 原域在国内经常 10~30 秒无响应甚至 503；
// 旧实现用 importScripts 裸拉原域，既没有超时也没有 CDN 回退，表现为一直卡在
// 「已从本机读取缓存（NNUE 权重），正在启动引擎…」。这里改成带超时的多源 fetch，
// 拿到源码后 eval（Worker 本身是 Blob URL，引擎的 pthread 子线程由外层引导脚本接管，
// 不依赖 importScripts 的脚本 URL）。
function engineScriptCandidates() {
  var list = [];
  // 同源放最前：升级自旧版的用户，SW 缓存里通常已有引擎内核，无查询串差异可直接命中（实测 ~20ms），
  // 避免再绕一圈 CDN；新用户走 SW 的镜像兜底，同时并发竞速下面几个 CDN 源。
  try { list.push(assetUrl(ENGINE_SCRIPT)); } catch (e) {}
  try {
    var u = new URL(engineDir());
    var m = /^([^.]+)\.github\.io$/i.exec(u.hostname || '');
    var parts = (u.pathname || '').split('/').filter(Boolean);
    if (m && parts.length) {
      var base = 'https://cdn.jsdelivr.net/gh/' + m[1] + '/' + parts[0] + '@f71d32ca26340b478e50a60b081bc22b628b3974/engine/' + ENGINE_SCRIPT;
      list.push(base);
      list.push(base.replace('//cdn.jsdelivr.net/', '//fastly.jsdelivr.net/'));
      list.push(base.replace('//cdn.jsdelivr.net/', '//gcore.jsdelivr.net/'));
    }
  } catch (e) {}
  return list.filter(function (u, i, a) { return u && a.indexOf(u) === i; });
}
// 引擎内核 JS（~50KB）本机缓存：之前每次打开都 fetch(cache:'no-store') 走网络/镜像，
// 实测暖启动仍要 2 秒多；按引擎文件名存进同一个 IndexedDB，下次毫秒级读取。
// 引擎文件有更新时同步递增 ENGINE_SCRIPT_CACHE_VER（清理旧缓存由覆盖同名键完成）。
var ENGINE_SCRIPT_CACHE_VER = '20261225-rapfi044-v308';
function engineScriptCacheKey() { return '__engine_script__|' + ENGINE_SCRIPT; }
function loadCachedEngineScript() {
  return dbGet('files', engineScriptCacheKey()).then(function (rec) {
    if (!rec || rec.version !== ENGINE_SCRIPT_CACHE_VER || typeof rec.source !== 'string' || rec.source.length < 500) return null;
    if (rec.source.indexOf('var Rapfi') < 0) return null;
    return rec.source;
  }).catch(function () { return null; });
}
function saveCachedEngineScript(src) {
  try {
    dbPut('files', engineScriptCacheKey(), {
      version: ENGINE_SCRIPT_CACHE_VER, source: src, savedAt: Date.now()
    }).catch(function () {});
  } catch (e) {}
}
function loadEngineScript() {
  // v292：044 引擎内核脚本已随 app.js 内嵌注入 Worker，直接本机 eval，
  // 彻底消除 GitHub Pages / jsDelivr 抖动导致的「引擎脚本装载失败：请求超时」。
  try {
    var emb = self.__QJ_ENGINE_SRCS__ && self.__QJ_ENGINE_SRCS__[ENGINE_SCRIPT];
    if (typeof emb === 'string' && emb.indexOf('var Rapfi') >= 0) {
      try { (0, eval)(emb); return Promise.resolve(); } catch (eEmb) {}
    }
  } catch (e) {}
  var urls = engineScriptCandidates();
  self.postMessage({ evt: 'boot-status', message: '正在加载引擎内核…' });
  return loadCachedEngineScript().then(function (cached) {
    if (cached) {
      try { (0, eval)(cached); return; } catch (e) {
        dbDelete('files', engineScriptCacheKey()).catch(function () {});
      }
    }
    // 多源并发竞速：旧实现按顺序每个源等 7 秒，CDN 抖动时会叠加出 28 秒才回退；
    // 现在同源（常命中 SW 缓存 ~20ms）与各 CDN 同时发出，谁先返回可用脚本就用谁，其余立即中止。
    return new Promise(function (resolve, reject) {
      var settled = false, pending = urls.length, lastErr = null, ctrls = [];
      if (!urls.length) { reject(new Error('所有下载源均失败')); return; }
      function fail(err) {
        lastErr = err;
        if (settled) return;
        if (--pending <= 0) reject(new Error('所有下载源均失败：' + ((lastErr && lastErr.message) || lastErr)));
      }
      urls.forEach(function (url) {
        var ctl = (typeof AbortController === 'function') ? new AbortController() : null;
        if (ctl) ctrls.push(ctl);
        var done = false;
        var timer = setTimeout(function () {
          if (done) return; done = true;
          try { ctl && ctl.abort(); } catch (e) {}
          fail(new Error('请求超时'));
        }, 10000);
        fetch(url, { cache: 'no-store', signal: ctl ? ctl.signal : undefined }).then(function (r) {
          if (!r.ok) throw new Error('HTTP ' + r.status);
          return r.text();
        }).then(function (src) {
          if (done) return; done = true; clearTimeout(timer);
          if (settled) return;
          if (!src || src.indexOf('var Rapfi') < 0) { fail(new Error('响应不是引擎脚本')); return; }
          try {
            (0, eval)(src);
          } catch (e) { fail(e); return; }
          settled = true;
          for (var k = 0; k < ctrls.length; k++) { try { ctrls[k].abort(); } catch (e) {} }
          saveCachedEngineScript(src);
          resolve();
        }).catch(function (err) {
          if (done) return; done = true; clearTimeout(timer);
          fail(err);
        });
      });
    });
  });
}

// 引擎初始化预热：提前完成线程池派生、NNUE 权重装载与首轮图搜索内存分配，
// 让 booted 通知发出后用户第一次点「计算分析」就能直接满速出帧。
// 与本地 Meter 原生 config.toml 完全对齐：本地 config.toml 特意移除了 value_readout_knots。
// Meter 作者实测注释：knots 会把 classical value 放大、缩小 NNUE 切换余量，使更多节点回退到较弱的古典评估；
// 去掉 knots 后连珠规则对战 Rapfi-YixinBoard 胜率由 0.438 提升到 0.667（总分 0.514 -> 0.625）。
// 实现：rapfi-044.data 的虚拟文件系统里 /config.toml 位于包偏移 start=0,end=1781（共 1781 字节）。
// 这里仅复制一份喂给预加载的 ArrayBuffer 内存副本，把 4 行 value_readout_knots* 首字符 'v' 替换为 '#' 注释，
// 字节长度严格不变（不挪动后续任何权重文件的 start/end 偏移），不修改 IndexedDB / 网络原始包，也不触发重下。
// 注意：getPreloadedPackage 返回的必须是 ArrayBuffer（胶水校验 constructor.name === 'ArrayBuffer'）。
function patchDataConfigNoKnots(srcBuf) {
  try {
    if (!srcBuf || typeof srcBuf.byteLength !== 'number' || srcBuf.byteLength < 1781) return srcBuf;
    var buf = (srcBuf instanceof ArrayBuffer) ? srcBuf.slice(0) : new Uint8Array(srcBuf).slice().buffer;
    var u8 = new Uint8Array(buf);
    var hdr = '';
    for (var i = 0; i < 1781; i++) hdr += String.fromCharCode(u8[i]);
    if (hdr.indexOf('[requirement]') < 0 || hdr.indexOf('[model]') < 0 || hdr.indexOf('value_readout_knots') < 0) return srcBuf;
    var nl = hdr.indexOf('\r\n') >= 0 ? '\r\n' : '\n';
    var lines = hdr.split(nl);
    var replaced = 0;
    for (var k = 0; k < lines.length; k++) {
      if (lines[k].indexOf('value_readout_knots') === 0) { lines[k] = '#' + lines[k].slice(1); replaced++; }
    }
    if (replaced !== 4) return srcBuf;
    var out = lines.join(nl);
    if (out.length !== 1781) return srcBuf;
    for (var j = 0; j < 1781; j++) u8[j] = out.charCodeAt(j);
    return buf;
  } catch (e) {
    return srcBuf;
  }
}

var bootWarmPending = false, bootWarmFinish = null, bootWarmTimer = 0;
function warmupEngine() {
  return new Promise(function (resolve) {
    if (!engine) { resolve(); return; }
    var done = false;
    function finish() {
      if (done) return; done = true;
      bootWarmPending = false; bootWarmFinish = null;
      clearTimeout(bootWarmTimer); bootWarmTimer = 0;
      try {
        if (ENGINE_MULTI && engineBusy) cmd('STOP');
      } catch (e) {}
      setTimeout(function () {
        try { cmd('INFO MAX_NODE 0'); cmd('YXBLOCKRESET'); } catch (e) {}
        clearLines();
        resetRoundParser();
        engineBusy = false;
        resolve();
      }, 80);
    }
    bootWarmPending = true;
    bootWarmFinish = finish;
    clearLines();
    resetRoundParser();
    bootWarmTimer = setTimeout(finish, 3500);
    try {
      cmd('INFO MAX_NODE 64');
      // v99：预热沿用 boot 的无限分析模式（TIMEOUT_TURN 0），不再单独改成 3600000；预热由 MAX_NODE 64 收束。
      cmd('YXBLOCKRESET');
      cmd('YXBOARD DONE');
      cmd('YXNBEST 1');
    } catch (e) { finish(); }
  });
}

async function boot(bootOpts) {
  if (booted || bootFail) return;
  bootOpts = bootOpts || {};
  chooseEngine(!!bootOpts.multi);
  // 1) 优先从真实同源 URL importScripts 引擎脚本：脚本内 scriptDirectory 正确、pthread 子线程可继承加载；
  //    失败（例如极端网络抖动）再退回多镜像 fetch + eval 兜底。mainScriptUrlOrBlob 始终传同源真实 JS URL。
  var engineJsHttpUrl = assetUrl(ENGINE_SCRIPT);
  var loadedByImport = false;
  try {
    self.postMessage({ evt: 'boot-status', message: '正在加载 Rapfi 0.44.01 引擎内核…' });
    importScripts(engineJsHttpUrl);
    loadedByImport = (typeof self.Rapfi === 'function');
  } catch (eImp) { loadedByImport = false; }
  if (!loadedByImport) {
    try {
      await loadEngineScript();
    } catch (e) {
      bootFail = true;
      self.postMessage({ evt: 'bootfail', message: '引擎脚本加载失败：' + (e && e.message || e) });
      return;
    }
  }
  // 2) 权重与 wasm：优先 IndexedDB 缓存，缺失时多镜像下载 + SHA-256 校验（沿用进度事件供主界面进度条与超时看门狗使用）。
  var dataBuf = null;
  try {
    var assets = await Promise.all([ensureAsset('data'), ensureAsset('wasm')]);
    dataBuf = assets[0];
    var wasmCheckBuf = assets[1];
    if (!wasmCheckBuf || !WebAssembly.validate(wasmCheckBuf)) {
      await dbDelete('files', ASSETS.wasm.file).catch(function () {});
      wasmCheckBuf = await ensureAsset('wasm');
      if (!wasmCheckBuf || !WebAssembly.validate(wasmCheckBuf)) throw new Error('WASM 文件校验失败');
    }
  } catch (e) {
    bootFail = true;
    self.postMessage({ evt: 'bootfail', message: '引擎资产下载失败：' + (e && e.message || e) });
    return;
  }
  dataBuf = patchDataConfigNoKnots(dataBuf);
  self.Rapfi({
    arguments: [],
    // pthread 子线程脚本地址：必须是真实 HTTP(S) 同源引擎 JS URL，绝不能是 insight-worker.js 或 Blob URL。
    mainScriptUrlOrBlob: engineJsHttpUrl,
    // v98：直接喂入已从 jsDelivr 下载并 SHA-256 校验的 1.2MB wasm 字节，彻底避免 Emscripten 再向慢速原站回源拉 .wasm。
    // 胶水原生走 mb()/ob() -> WebAssembly.instantiate -> 原生 receiveInstance（含 pthread 共享 module），不改任何搜索/NNUE。
    wasmBinary: wasmCheckBuf,
    locateFile: function (p) {
      var s = String(p || '');
      if (/\.wasm(\?|$)/.test(s)) return assetUrl(ASSETS.wasm.file);
      if (/\.data(\?|$)/.test(s)) return assetUrl(ASSETS.data.file);
      return assetUrl(s);
    },
    // 直接以本机已校验的权重 ArrayBuffer 喂给 Emscripten 预加载包，权重只加载一次（所有 pthread 共享线性内存）。
    getPreloadedPackage: function (name, size) {
      return /\.data(\?|$)/.test(String(name || '')) ? dataBuf : null;
    },
    onReceiveStdout: function (line) {
      var s = String(line == null ? '' : line).replace(/\r/g, '');
      lines.push(s);
      var _lim = (scanJob || bizInflight > 0) ? 12000 : 3000;
      if (lines.length > _lim * 1.5) lines.splice(0, lines.length - _lim);
      var am = /Allocated (\d+) KB for transposition table/.exec(s);
      if (am) lastHashAllocKb = parseInt(am[1], 10);
      var rEv = roundFeed(s);
      // v316：屏障/规则真值探针的 FORBID 应答（YXSHOWFORBID 输出）。
      // 收到它说明引擎此刻空闲，且排在它之前的 INFO RULE / CAUTION / YXBOARD 已全部执行完毕。
      if (/^FORBID\b/.test(s)) anOnForbidLine();
      if (rEv.isBare) {
        engineBusy = false;
        pumpSchedule(0); // 引擎确认空闲：立即唤醒串行命令泵（泵内仍遵守 CMD_GAP_MS 间隔）
        if (bootWarmPending && rEv.pts.length === 1 && typeof bootWarmFinish === 'function') bootWarmFinish();
        if (scanJob && !scanJob.done) scanOnCoord(scanJob.token, true);
        var _skipRelease = false;
        if (anSession && anSession.active && !anSession.chunked && anSession.dispatched === true && !anEngineDirty) {
          // v316：YXNBEST 刚发出、本轮还没吐过任何 PV 就收到裸坐标，多半是上一条 STOP 的迟到确认（旧搜索中止）。
          // 首轮先按“迟到确认”自愈重放；重放后再次无 PV 立即吐坐标则按自然终局收尾（兼容开局即终局的极端盘面）。
          var _sinceDisp = Date.now() - (anSession.dispatchedAt || 0);
          if (!anSession.sawOutput && (anSession.attempt || 0) === 0 && _sinceDisp < 1200) _skipRelease = anRecoverSession('stale-bare');
          else anFinishByBare();
        } else if (anSession && anSession.active && anSession.chunked && !anSession.stopping && !anEngineDirty) {
          anContinueChunk(anSession.token);
        }
        if (anEngineDirty && !_skipRelease) anReleaseEngineIdle();
      } else {
        if (anSession && anSession.active && anSession.dispatched && !anSession.sawOutput && (s.indexOf('INFO PV ') === 0 || rEv.committed)) {
          anSession.sawOutput = true;
          clearTimeout(anWatchTimer); anWatchTimer = 0;
        }
        if (anSession && anSession.active && rEv.committed) anScheduleEmit(false);
      }
    },
    onReceiveStderr: function () {},
    onExit: function () {},
    setStatus: function () {}
  }).then(function (mod) {
    engine = mod;
    booted = true;
    // 新引擎实例参数缓存清零，确保初始参数全部真实下发。
    currentRule = -1; currentCaution = 0; currentDeep = -1;
    currentHashMb = 0; currentThreads = 0; currentMaxDepth = -1; currentMaxNode = -1;
    currentStrength = -1; currentPondering = -1; currentUseDb = -1;
    currentTimeoutTurn = -1; currentTimeLeft = -1; currentTimeoutMatch = -1;
    engineBusy = false; anEngineDirty = false;

    var bootThreads = ENGINE_MULTI
      ? clampInt(bootOpts.threads, 1, 16, Math.min(16, Math.max(1, Number(navigator.hardwareConcurrency) || 8)))
      : 1;
    var bootHash = clampInt(bootOpts.hashMb, 128, 1536, 256);
    try { cmd('START 15'); } catch (e0) {}
    self.postMessage({ evt: 'boot-status', message: '正在初始化搜索线程与哈希表…' });
    setTimeout(function () {
      try {
        setRule(bootOpts.ruleId != null ? bootOpts.ruleId : 4);
        applyConfig({ threads: bootThreads, hashMb: bootHash, caution: 3 });
        applyStrength({ maxDepth: 99, nodesCap: 0, strength: 100 });
        applyTimeControl(0);
      } catch (e1) {}
      setTimeout(function () {
        warmupEngine().then(function () {
          self.postMessage({ evt: 'booted', multi: !!ENGINE_MULTI, threads: bootThreads, hashMb: bootHash, engine: '0.44.01', noKnots: true });
        });
      }, 260);
    }, 480); // Emscripten pthread 池需约 300~500ms 完成派生后再下发 THREAD_NUM 才能稳定拉起全部子线程
  }).catch(function (e) {
    bootFail = true;
    self.postMessage({ evt: 'bootfail', message: '引擎初始化失败：' + (e && e.message || e) });
  });
}

function lastInfo(key) {
  var val = null;
  for (var i = 0; i < lines.length; i++) {
    if (lines[i].indexOf('INFO ' + key + ' ') === 0) val = lines[i].slice(6 + key.length);
  }
  return val;
}

function parseLine() {
  // 引擎输出形如 "6,8" 表示本次搜索完成
  var re = /^(\d{1,2}),(\d{1,2})$/;
  for (var i = lines.length - 1; i >= 0; i--) {
    var m = re.exec(lines[i].trim());
    if (m) return { x: parseInt(m[2], 10), y: parseInt(m[1], 10) }; // C4 swap
  }
  return null;
}

function clearLines() { lines.length = 0; }

// Rapfi 每次搜索的输出以 "INFO PV DONE" 收尾，走法行 "x,y" 紧随其后。
// 多线程下相邻手的残留输出会混进 lines，若直接在整个缓冲里取最后一个 WINRATE，
// 会出现 BESTLINE 来自本手、WINRATE 却取到残留默认 0.5 的错配（整盘几乎全 50%）。
// 因此必须在"最后一个完整搜索块"内取值。
function hasBlockDone() {
  for (var i = 0; i < lines.length; i++) {
    if (lines[i].indexOf('INFO PV DONE') === 0) return true;
  }
  return false;
}

function hasEval() {
  for (var i = 0; i < lines.length; i++) {
    if (lines[i].indexOf('INFO WINRATE ') === 0 || lines[i].indexOf('INFO EVAL ') === 0) return true;
  }
  return false;
}

// 返回最后一个以 INFO PV DONE 结束的完整输出块范围 [from, to)
function currentBlock() {
  var doneIdx = -1;
  for (var i = lines.length - 1; i >= 0; i--) {
    if (lines[i].indexOf('INFO PV DONE') === 0) { doneIdx = i; break; }
  }
  if (doneIdx < 0) return { from: 0, to: lines.length };
  var from = 0;
  for (var j = doneIdx - 1; j >= 0; j--) {
    if (lines[j].indexOf('INFO PV DONE') === 0) { from = j + 1; break; }
  }
  return { from: from, to: doneIdx + 1 };
}

function blockInfo(key, b) {
  var val = null;
  for (var i = b.from; i < b.to; i++) {
    if (lines[i].indexOf('INFO ' + key + ' ') === 0) val = lines[i].slice(6 + key.length);
  }
  return val;
}

// 一次完整搜索的标志是 "INFO PV DONE" 之后紧跟走法行 "x,y"。
// 绝不能只看 WINRATE：Rapfi 会先输出 WINRATE，再输出 EVAL/DEPTH/NODES/BESTLINE，
// 若在 WINRATE 刚到时就结算，会拿到 blackWin=null（主线程随后误显示为 50%）。
function hasCompleteSearch() {
  for (var i = lines.length - 1; i >= 0; i--) {
    if (/^\d{1,2},\d{1,2}$/.test(lines[i].trim())) {
      for (var j = i - 1; j >= 0; j--) {
        if (lines[j].indexOf('INFO PV DONE') === 0) return true;
        // 遇到上一个走法行仍未看到 PV DONE，说明这是残留行，本次搜索未完成。
        if (/^\d{1,2},\d{1,2}$/.test(lines[j].trim())) return false;
      }
      return false;
    }
  }
  return false;
}

// 引擎在 STOP / 时间截止时偶尔只输出 INFO PV DONE + BESTLINE，不输出独立坐标行。
// 过去这会让 best=null、L 值全空、逐手一览显示「…」，用户看到「只落子不分析」。
// 这里把同一完整搜索块里的 BESTLINE 首点当作一选，保证每手都有可读结论。
function completeSearchBest() {
  var block = currentBlock();
  var done = false;
  for (var i = block.from; i < block.to; i++) {
    if (lines[i].indexOf('INFO PV DONE') === 0) { done = true; break; }
  }
  if (!done) return null;
  var txt = blockInfo('BESTLINE', block) || '';
  var mm = /(?:^|\s)(\d{1,2}),(\d{1,2})/.exec(txt);
  return mm ? { x: parseInt(mm[2], 10), y: parseInt(mm[1], 10) } : null; // C4 swap
}

/* ===== 拆棋分析 / 扫描会话（v93：连续不切片深搜 + STOP 握手 + 整轮 pend 提交推帧） =====
 * 多线程 multi-044：sendCommand 非阻塞，后台协议线程独立搜索，可连续搜到自然终局或用户 STOP，
 *   绝不按 300ms 切片重启（旧切片导致深度卡在 16–19 层、评估在浅层与深层之间反复跳变）。
 * 单线程 single-044（非跨源隔离兜底）：YXNBEST 同步阻塞 JS，按 1000ms 段长连续续算，段间保留 TT，
 *   让出 25ms 消息循环接收落子/停止/新分析命令。
 */
var scanJob = null;
var anPendingScanMsg = null;
var anPendingCustom = null;
var engineBusy = false;
var bizInflight = 0;
var anChunkTimer = 0, anEmitTimer = 0;
// v316：预处理屏障（YXSHOWFORBID -> FORBID 应答）与派发自愈状态
var anPrepBarrier = null;   // { token, sent }：本轮预处理屏障
var anPrepTimer = 0;        // 屏障应答超时
var anWatchTimer = 0;       // YXNBEST 发出后无 PV 输出看门狗
var anStaleForbid = 0;      // 已取消会话遗留的在途 FORBID 应答（收到即丢弃，自愈时清零）
var anRecoverBusy = false;  // 自愈重放已挂起（等 STOP 握手）

function anClearPending() {
  anPendingStartMsg = null; anPendingScanMsg = null; anPendingCustom = null;
}

function anClearJobTimers() {
  clearTimeout(anChunkTimer); anChunkTimer = 0;
  clearTimeout(anEmitTimer); anEmitTimer = 0;
  anStopHeartbeat();
}

function anStopHeartbeat() {
  if (anHeartbeat) { clearInterval(anHeartbeat); anHeartbeat = 0; }
}

function anStartHeartbeat() {
  anStopHeartbeat();
  // 心跳只重发「已提交的完整一轮」快照；尚无完整轮次时不推空候选，避免清空棋盘候选圈。
  anHeartbeat = setInterval(function () {
    if (anSession && anSession.active && rPvs.length) anEmitFrame(false, true);
  }, 700);
}

function anBuildCandidates() {
  var src = rPvs && rPvs.length ? rPvs.slice() : [];
  src.sort(function (a, b) {
    var va = rEvalNum(a.eval), vb = rEvalNum(b.eval);
    if (va != null && vb != null && va !== vb) return vb - va;
    var wa = typeof a.win === 'number' ? a.win : -1, wb = typeof b.win === 'number' ? b.win : -1;
    return wb - wa;
  });
  var out = [], seen = {};
  for (var i = 0; i < src.length; i++) {
    var p = src[i];
    if (!p || !p.pv || !p.pv.length) continue;
    var k = p.pv[0].x + ',' + p.pv[0].y;
    if (seen[k]) continue;
    seen[k] = true;
    out.push({
      idx: out.length,
      win: typeof p.win === 'number' && isFinite(p.win) ? Math.max(0, Math.min(1, p.win)) : null,
      eval: p.eval || '',
      depth: p.depth || 0,
      seldepth: p.seldepth || p.depth || 0,
      nodes: p.nodes || 0,
      nps: p.nps || rGlob.speed || 0,
      pv: p.pv.map(function (q) { return { x: q.x, y: q.y }; })
    });
  }
  if (!out.length && rLastBare.length) {
    out.push({
      idx: 0, win: 0.5, eval: '', depth: 0, seldepth: 0, nodes: 0, nps: rGlob.speed || 0,
      pv: rLastBare.map(function (q) { return { x: q.x, y: q.y }; })
    });
  }
  return out;
}

function anStatsObj(cands) {
  var depth = 0, seldepth = 0;
  for (var i = 0; i < rPvs.length; i++) {
    if (rPvs[i].depth > depth) depth = rPvs[i].depth;
    if (rPvs[i].seldepth > seldepth) seldepth = rPvs[i].seldepth;
  }
  var c0 = cands[0] || null;
  if (!depth && c0) depth = c0.depth || 0;
  if (!seldepth) seldepth = depth;
  var elapsed = (anSession && anSession.startedAt) ? Math.max(0, Date.now() - anSession.startedAt) : 0;
  return {
    depth: depth,
    seldepth: seldepth,
    eval: c0 ? (c0.eval || '') : '',
    win: c0 && c0.win != null ? c0.win : null,
    nodes: rGlob.totalnodes || (c0 && c0.nodes) || 0,
    nps: rGlob.speed || (c0 && c0.nps) || 0,
    time: (anSession && anSession.infinite) ? elapsed : (rGlob.totaltime || elapsed),
    commitAge: rLastCommitAt ? Math.max(0, Date.now() - rLastCommitAt) : elapsed,
    topN: anSession ? (anSession.n || 0) : 0,
    pv: c0 ? c0.pv : [],
    book: !rSawPv
  };
}

function anEmitFrame(final, heartbeat) {
  if (!anSession) return;
  if (!anSession.active && !final) return;
  var now = Date.now();
  if (!final && !heartbeat && anSession.lastEmit && now - anSession.lastEmit < 30) return;
  anSession.lastEmit = now;
  clearTimeout(anEmitTimer); anEmitTimer = 0;
  var cands = anBuildCandidates();
  var stats = anStatsObj(cands);
  self.postMessage({
    evt: final ? 'analyze-done' : 'analyze-frame',
    token: anSession.token,
    mode: anSession.msgMode || anSession.mode || 'analysis',
    stats: stats,
    candidates: cands,
    final: !!final,
    heartbeat: !!heartbeat
  });
}

function anScheduleEmit(force) {
  if (!anSession || !anSession.active) return;
  var elapsed = Date.now() - (anSession.lastEmit || 0);
  if (force || elapsed >= AN_EMIT_MS) { anEmitFrame(false, false); return; }
  if (!anEmitTimer) {
    anEmitTimer = setTimeout(function () {
      anEmitTimer = 0;
      if (anSession && anSession.active) anEmitFrame(false, false);
    }, Math.max(16, AN_EMIT_MS - elapsed));
  }
}

// 引擎自然结束（裸坐标行已到，rCommitRound 已把最后一轮提交到 rPvs）时的收尾。
function anFinishByBare() {
  if (!anSession || !anSession.active || anSession.chunked) return;
  // 新会话的 YXNBEST 尚未真正发给引擎前收到的裸坐标，只属于上一轮被 STOP 的旧搜索，绝不能结束新会话。
  if (anSession.dispatched !== true || anEngineDirty) return;
  clearTimeout(anPrepTimer); anPrepTimer = 0;
  clearTimeout(anWatchTimer); anWatchTimer = 0;
  anPrepBarrier = null;
  // 若正在给排队的新任务让路（非用户主动 stop），直接静默结束旧会话，新任务马上接棒。
  var silent = anEngineDirty && !anSession.stopping && (anPendingStartMsg || anPendingScanMsg || anPendingCustom);
  anSession.stopping = false;
  if (!silent) anEmitFrame(true);
  anSession.active = false;
  anClearJobTimers();
}

// 空闲握手：STOP 中断后台搜索，裸坐标行在引擎 thinking=false 之后打印，收到即确认引擎可接新命令。
function anRequestIdle(ms) {
  if (!ENGINE_MULTI) {
    anEngineDirty = false; engineBusy = false;
    anReleaseEngineIdle();
    return;
  }
  anEngineDirty = true;
  clearTimeout(anIdleTimer);
  anIdleDeadline = Date.now() + Math.max(500, ms || 2000);
  if (engineBusy) { try { cmd('STOP'); } catch (e) {} }
  var tick = function () {
    if (!anEngineDirty) return;
    if (Date.now() >= anIdleDeadline) {
      // 超时保护：若仍未收到裸坐标，再发一次 STOP 并短暂再等一轮，绝不无限卡死界面。
      if (!tick.extended) {
        tick.extended = true;
        anIdleDeadline = Date.now() + 1500;
        try { cmd('STOP'); } catch (e) {}
      } else {
        engineBusy = false;
        anReleaseEngineIdle();
        return;
      }
    }
    if (engineBusy && Date.now() - lastStopSentAt > 700) { try { cmd('STOP'); } catch (e) {} }
    anIdleTimer = setTimeout(tick, 250);
  };
  anIdleTimer = setTimeout(tick, 150);
}

function anReleaseEngineIdle() {
  if (!anEngineDirty && !anPendingStartMsg && !anPendingScanMsg && !anPendingCustom) return;
  anEngineDirty = false;
  engineBusy = false;
  clearTimeout(anIdleTimer); anIdleTimer = 0;
  self.postMessage({ evt: 'analyze-idle' });
  var fn = anPendingCustom, mStart = anPendingStartMsg, mScan = anPendingScanMsg;
  anClearPending();
  if (fn) setTimeout(fn, 0);
  else if (mStart) setTimeout(function () { analyzeStartCore(mStart); }, 0);
  else if (mScan) setTimeout(function () { analyzeScanStartCore(mScan); }, 0);
}


// ===== v316：规则/摆盘屏障 + 派发自愈 =====
// 背景：Rapfi 的 runProtocol 在 thinking==true 时只认 STOP，其余命令（INFO RULE/YXBOARD/YXNBEST…）全部丢弃；
// 而 WASM 胶水的 std::cin 会预读队列，高负载时协议线程响应可延迟数百 ms。旧版把 BLOCKRESET/BOARD/YXNBEST
// 一次性入队，一旦引擎仍在思考或旧 STOP 的裸坐标迟到，就会出现：命令被吞、JS currentRule 与引擎脱节（规则失步）、
// 旧搜索帧被新会话接管、新会话被迟到裸坐标误收尾（界面“分析几秒自己停了”）。
// 现在：预处理（RULE/CAUTION/SHOW_DETAIL/HASHCLEAR/BLOCKRESET/YXBOARD）后紧跟一条 YXSHOWFORBID 作屏障，
// 协议线程逐行执行，它的 FORBID 应答只会在上述每一行都已生效、且引擎空闲时打印出来；收到应答才发 YXNBEST。

function anCancelBarrier(countStale) {
  clearTimeout(anPrepTimer); anPrepTimer = 0;
  var b = anPrepBarrier;
  anPrepBarrier = null;
  if (b && b.sent && countStale && anStaleForbid < 4) anStaleForbid++;
}

function anResetPrepState() {
  anCancelBarrier(true);
  clearTimeout(anWatchTimer); anWatchTimer = 0;
  anRecoverBusy = false;
}

function anPurgeQueueForSearch() {
  try {
    var keepQ = [];
    for (var qi = 0; qi < cmdQueue.length; qi++) {
      var qc = cmdQueue[qi];
      if (/^(STOP|YXNBEST|YXSEARCHDEFEND|YXBALANCEONE|YXBALANCETWO|YXBLOCKRESET|YXBOARD|YXSHOWFORBID|BEGIN|BOARD|TURN|YXTURN)\b/.test(qc)) continue;
      keepQ.push(qc);
    }
    cmdQueue.length = 0;
    for (var qk = 0; qk < keepQ.length; qk++) cmdQueue.push(keepQ[qk]);
  } catch (eQ) {}
}

// 屏障应答看门狗：YXSHOWFORBID 已发到引擎，但 1300ms 内没有 FORBID 应答（会话在等、未派发搜索）
function anArmPrepTimer(token) {
  clearTimeout(anPrepTimer);
  anPrepTimer = setTimeout(function () {
    anPrepTimer = 0;
    var b = anPrepBarrier;
    if (!b || b.token !== token) return;
    if (!anSession || !anSession.active || anSession.token !== token || anSession.dispatched) { anPrepBarrier = null; return; }
    anRecoverSession('prep-timeout');
  }, 1300);
}

// 派发后看门狗：YXNBEST 已发出，但 1500ms 内没有任何 INFO PV / 完整轮次输出
function anArmDispatchWatch(token) {
  clearTimeout(anWatchTimer);
  anWatchTimer = setTimeout(function () {
    anWatchTimer = 0;
    if (!anSession || !anSession.active || anSession.token !== token || !anSession.dispatched || anSession.stopping) return;
    if (anSession.sawOutput) return;
    anRecoverSession('dispatch-no-output');
  }, 1500);
}

// 下发本轮预处理批次并以 YXSHOWFORBID 收尾作屏障
function anIssuePrep(sess) {
  if (!sess || !sess.active || !engine) return;
  anCancelBarrier(false);
  clearTimeout(anWatchTimer); anWatchTimer = 0;
  anPrepBarrier = { token: sess.token, sent: false };
  anBootTail = lines.slice(-6);
  clearLines();
  resetRoundParser();
  anCancelChunkTimerOnly();
  anPurgeQueueForSearch();
  // 强制重发规则/配置（幂等），确保 js 缓存与引擎真实状态无关都会收敛到所选规则
  setRuleForce(sess.ruleId);
  applyConfig({ threads: sess.opts.threads, hashMb: sess.opts.hashMb, caution: sess.opts.caution });
  applyStrength({ maxDepth: 99, nodesCap: 0, strength: 100 });
  if (sess.resetReq) cmd('YXHASHCLEAR');
  cmd('YXBLOCKRESET');
  cmd(sess.board);
  cmd('YXSHOWFORBID');
  // 泵被占等原因迟迟没发出 YXSHOWFORBID 时的兜底超时
  anArmPrepTimer(sess.token);
}

// 收到 FORBID 应答：这是本轮预处理全部生效的屏障确认 -> 立即下发真正的搜索命令
function anOnForbidLine() {
  var b = anPrepBarrier;
  // 屏障尚未进入等待（未轮到发送或本轮无屏障）：纯属迟到应答，直接丢弃
  if (!b || b.sent !== true) return;
  if (anStaleForbid > 0) { anStaleForbid--; return; }
  if (!anSession || !anSession.active || anSession.token !== b.token || anSession.dispatched) { anPrepBarrier = null; clearTimeout(anPrepTimer); anPrepTimer = 0; return; }
  anPrepBarrier = null;
  clearTimeout(anPrepTimer); anPrepTimer = 0;
  var sess = anSession;
  sess.dispatched = true;
  sess.dispatchedAt = Date.now();
  sess.sawOutput = false;
  cmd(sess.searchCmd);
  anArmDispatchWatch(sess.token);
}

// 派发自愈：按 STOP 握手确认引擎空闲 -> 重放本轮预处理（含强制 INFO RULE 与 YXBOARD）-> 再派发搜索
function anRecoverSession(reason) {
  var sess = anSession;
  if (!sess || !sess.active || sess.stopping || !ENGINE_MULTI) return false;
  if (anRecoverBusy) return true;
  anCancelBarrier(false);
  clearTimeout(anWatchTimer); anWatchTimer = 0;
  anStaleForbid = 0; // 与迟到应答重新对齐，防止计数错位吞掉后续真应答
  sess.attempt = (sess.attempt || 0) + 1;
  if (sess.attempt > 5) {
    sess.active = false;
    anClearJobTimers();
    self.postMessage({ evt: 'analyze-fail', token: sess.token, message: '引擎未正常响应，请重试分析' });
    return false;
  }
  anRecoverBusy = true;
  sess.dispatched = false;
  sess.sawOutput = false;
  anPurgeQueueForSearch();
  var replay = function () {
    anRecoverBusy = false;
    if (!anSession || anSession !== sess || !sess.active) return;
    anIssuePrep(sess);
  };
  // 强制命令泵走 STOP 握手：引擎若仍在思考旧搜索，在裸坐标返回前绝不发新预处理命令
  anEngineDirty = true;
  engineBusy = true;
  anPendingCustom = replay;
  try { cmd('STOP'); } catch (e) {}
  anRequestIdle(1000);
  return true;
}

function analyzeStart(msg) {
  anPendingScanMsg = null; anPendingCustom = null;
  if (!engine || !booted) {
    self.postMessage({ evt: 'analyze-fail', token: msg && msg.token, message: '引擎尚未就绪' });
    return;
  }
  if (scanJob && !scanJob.done) cancelScanJob();
  // 若后台还有洞察 scan / AI 思考在跑，取消它们的 token 并等它们退出（防止共用引擎互相吐坐标）。
  if (bizInflight > 0) {
    scanToken++;
    anPendingStartMsg = msg;
    var t0 = Date.now();
    var waitBiz = function () {
      if (anPendingStartMsg !== msg) return;
      if ((bizInflight === 0 && !engineBusy && !anEngineDirty) || Date.now() - t0 > 2500) {
        anPendingStartMsg = null;
        anEngineDirty = false; engineBusy = false;
        setTimeout(function () { analyzeStartCore(msg); }, 20);
        return;
      }
      if (ENGINE_MULTI && engineBusy) { try { cmd('STOP'); } catch (e) {} }
      setTimeout(waitBiz, 100);
    };
    setTimeout(waitBiz, 50);
    return;
  }
  anCancelAndCloseSession();
  if (ENGINE_MULTI && engineBusy) {
    anPendingStartMsg = msg;
    anRequestIdle(2000);
    return;
  }
  anEngineDirty = false;
  analyzeStartCore(msg);
}

// 关闭当前会话但不往正在搜索的引擎里乱塞命令；返回 true 表示已关闭一个活动会话。
function anCancelAndCloseSession(emitFinal) {
  anCancelChunkTimerOnly();
  if (anSession && anSession.active) {
    if (emitFinal) anEmitFrame(true);
    anSession.active = false;
    anClearJobTimers();
    return true;
  }
  return false;
}

function anCancelChunkTimerOnly() {
  clearTimeout(anChunkTimer); anChunkTimer = 0;
}

function analyzeStartCore(msg) {
  if (!engine || !msg) return;
  var token = msg.token || 0;
  var rawMode = msg.mode || 'analysis';
  var mode = rawMode === 'balance' ? 'balance' : 'analysis';
  var msgMode = rawMode === 'focus' ? 'focus' : mode;
  var opts = normalizeOptions(msg.options || {});
  var ruleId = msg.ruleId == null ? 4 : Number(msg.ruleId);
  anResetPrepState(); // v316：清掉上一会话遗留的屏障/看门狗/自愈挂起
  setRuleForce(ruleId);
  applyConfig({ threads: opts.threads, hashMb: opts.hashMb, caution: opts.caution });
  // 拆棋分析始终满强度、不限节点、最大深度 99（与本地 Meter 分析模式一致）。
  applyStrength({ maxDepth: 99, nodesCap: 0, strength: 100 });

  var infinite = !(Number(msg.movetimeMs) > 0);
  var chunked = infinite && !ENGINE_MULTI;
  var chunkMs = mode === 'balance' ? 600 : AN_CHUNK_MS;
  // v99：多线程无限分析传 0（真 Infinite），只有单线程分段兜底才用 chunkMs 限时收尾。
  var turnMs = infinite ? (chunked ? chunkMs : 0) : clampInt(msg.movetimeMs, 100, 3600000, 5000);
  applyTimeControl(turnMs);

  if (!ENGINE_MULTI && msg.options && msg.options.reset) cmd('YXHASHCLEAR'); // 多线程在 anIssuePrep 屏障批次内发（避免 thinking 时被吞）

  var n = mode === 'balance' ? 1 : (rawMode === 'focus' ? 1 : clampInt(msg.count, 1, 20, 2));
  var board = buildYxboard(msg.moves || []);
  var searchCmd = mode === 'balance' ? 'YXBALANCEONE 0' : ('YXNBEST ' + n);

  anBootTail = lines.slice(-6);
  clearLines();
  resetRoundParser();
  try { clearTimeout(anIdleTimer); } catch (eT) {}
  anIdleTimer = 0;
  // v316：清除命令队列里残留的 STOP / 上一会话未发出的搜索与摆盘 / 旧屏障 YXSHOWFORBID。
  anPurgeQueueForSearch();
  anSession = {
    token: token, mode: mode, msgMode: msgMode, active: true, dispatched: false,
    infinite: infinite, chunked: chunked, startedAt: Date.now(), lastEmit: 0,
    movetimeMs: turnMs, board: board, n: n, searchCmd: searchCmd, stopping: false,
    ruleId: ruleId, opts: { threads: opts.threads, hashMb: opts.hashMb, caution: opts.caution },
    resetReq: !!(msg.options && msg.options.reset), attempt: 0, sawOutput: false, dispatchedAt: 0
  };
  anStartHeartbeat();
  self.postMessage({ evt: 'analyze-start', token: token, mode: msgMode });
  if (ENGINE_MULTI) {
    // v316：先下发预处理批次 + YXSHOWFORBID 屏障，收到 FORBID 应答（引擎空闲且规则/棋盘已生效）后才发 YXNBEST。
    anIssuePrep(anSession);
    return;
  }
  cmd('YXBLOCKRESET');
  cmd(board);
  cmd(searchCmd);
  if (!anSession || !anSession.active) return;
  if (chunked) anContinueChunk(token);
  else if (!ENGINE_MULTI && anSession.active) anFinishByBare();
}

function anContinueChunk(token) {
  clearTimeout(anChunkTimer);
  anChunkTimer = setTimeout(function () {
    anChunkTimer = 0;
    if (!anSession || !anSession.active || anSession.token !== token || anSession.stopping) return;
    if (engineBusy) { anContinueChunk(token); return; } // 上一段仍在跑：不堆积命令，等空闲后续算
    // 单线程分段续算：重发 YXBOARD 校正面板行棋方，不重发 YXHASHCLEAR，TT 保留累积深度。
    // 不在这里自我循环重排，下一段由 onReceiveStdout 裸坐标回调里的 anContinueChunk 精确触发。
    if (anSession.mode === 'balance') cmd('YXBLOCKRESET');
    cmd(anSession.board);
    cmd(anSession.searchCmd || ('YXNBEST ' + anSession.n));
  }, 25);
}

function analyzeStop(msg) {
  var tok = msg && msg.token != null ? msg.token : null;
  if (anPendingStartMsg && (tok == null || anPendingStartMsg.token === tok)) anPendingStartMsg = null;
  if (anPendingScanMsg && (tok == null || anPendingScanMsg.token === tok)) anPendingScanMsg = null;
  if (tok == null) anPendingCustom = null;
  anResetPrepState();
  if (scanJob && !scanJob.done && (tok == null || scanJob.token === tok)) {
    stopScanJob();
    return;
  }
  if (!anSession || !anSession.active) {
    if (ENGINE_MULTI && engineBusy) anRequestIdle(1500);
    return;
  }
  anSession.stopping = true;
  anEmitFrame(true); // 最后一帧只包含已提交的完整轮次
  anSession.active = false;
  anClearJobTimers();
  if (ENGINE_MULTI && engineBusy) anRequestIdle(1500);
  else { anEngineDirty = false; engineBusy = false; }
}

/* ---------------- 拆棋·全盘扫描（YXSEARCHDEFEND，同样走整轮 pend 提交） ---------------- */
function scanPointsFromRound() {
  var src = rPvs || [];
  var pts = [], maxDepth = 0;
  for (var i = 0; i < src.length; i++) {
    var p = src[i];
    if (!p || !p.pv || !p.pv.length || p.win == null || !isFinite(p.win)) continue;
    if ((p.depth || 0) > maxDepth) maxDepth = p.depth || 0;
    pts.push({ x: p.pv[0].x, y: p.pv[0].y, win: p.win, depth: p.depth || 0, eval: p.eval || '' });
  }
  pts.sort(function (a, b) { return b.win - a.win || a.y - b.y || a.x - b.x; });
  return { points: pts, depth: maxDepth };
}

function emitScanProgress(job) {
  if (!job || job.done) return;
  var r = scanPointsFromRound();
  if (!r.points.length) return;
  self.postMessage({
    evt: 'scanboard-progress', token: job.token,
    done: r.points.length, total: r.points.length, points: r.points, depth: r.depth
  });
}

function finishScan(stopped, skipIdle) {
  var job = scanJob;
  if (!job || job.done) return;
  job.done = true;
  clearTimeout(job.stopTimer);
  clearTimeout(job.stopGuard);
  clearInterval(job.emitTimer);
  clearTimeout(job.chunkTimer);
  scanJob = null;
  var r = scanPointsFromRound();
  if (!r.points.length && job.lastPoints && job.lastPoints.length) r = { points: job.lastPoints, depth: job.lastDepth || 0 };
  self.postMessage({
    evt: 'scanboard-done', token: job.token, points: r.points, depth: r.depth, stopped: !!stopped
  });
  if (!skipIdle) {
    if (ENGINE_MULTI && engineBusy && !job.sawCoord) anRequestIdle(1500);
    else anReleaseEngineIdle();
  }
}

function cancelScanJob() {
  var job = scanJob;
  if (!job || job.done) return;
  job.done = true;
  clearTimeout(job.stopTimer);
  clearTimeout(job.stopGuard);
  clearInterval(job.emitTimer);
  clearTimeout(job.chunkTimer);
  scanJob = null;
  if (ENGINE_MULTI && engineBusy) { try { cmd('STOP'); } catch (e) {} }
  if (job.pendingAfterCancel && typeof job.pendingAfterCancel === 'function') {
    var cb = job.pendingAfterCancel;
    job.pendingAfterCancel = null;
    if (ENGINE_MULTI) {
      anPendingCustom = cb;
      if (engineBusy) anRequestIdle(2000); else { anEngineDirty = false; engineBusy = false; anReleaseEngineIdle(); }
    } else setTimeout(cb, 10);
  } else if (ENGINE_MULTI && engineBusy) anRequestIdle(1500);
  else { anEngineDirty = false; engineBusy = false; }
}

function scanOnCoord(token, fromBare) {
  var job = scanJob;
  if (!job || job.done || job.token !== token) return;
  job.sawCoord = true;
  job.wasInfinite = job.infinite;
  job.hasPv = rSawPv;
  var r = scanPointsFromRound();
  if (r.points.length) { job.lastPoints = r.points; job.lastDepth = r.depth; }
  // 延迟一拍收尾，确保在引擎同步回调栈外做 postMessage 与释放握手。
  setTimeout(function () {
    if (!scanJob || scanJob !== job || job.done) return;
    finishScan(true);
  }, 10);
}

function stopScanJob() {
  var job = scanJob;
  if (!job || job.done || job.stopping) return;
  job.stopping = true;
  // 先立即推一次已有完整轮次，再发 STOP 收尾。
  emitScanProgress(job);
  if (ENGINE_MULTI) {
    cmd('STOP');
    job.stopGuard = setTimeout(function () {
      if (scanJob && scanJob === job && !job.done) finishScan(true);
    }, 1200);
  } else {
    // 单线程 sendCommand 返回即已空闲；若尚未见坐标（理论少见）延后一拍收尾。
    setTimeout(function () { finishScan(true); }, 30);
  }
}

function scanIssueChunk(job) {
  if (!job || job.done) return;
  cmd(job.board);
  cmd('YXSEARCHDEFEND');
}

function analyzeScan(msg) {
  anPendingStartMsg = null; anPendingCustom = null;
  if (!engine || !booted) {
    self.postMessage({ evt: 'scanboard-fail', token: msg && msg.token, message: '引擎尚未就绪' });
    return;
  }
  if (anSession && anSession.active) {
    anSession.stopping = true;
    anEmitFrame(true);
    anSession.active = false;
    anClearJobTimers();
  }
  if (scanJob && !scanJob.done) {
    var prev = scanJob;
    prev.pendingAfterCancel = null;
    cancelScanJob();
  }
  if (ENGINE_MULTI && engineBusy) {
    anPendingScanMsg = msg;
    anRequestIdle(2000);
    return;
  }
  anEngineDirty = false; engineBusy = false;
  analyzeScanStartCore(msg);
}

function analyzeScanStartCore(msg) {
  if (!engine) return;
  var token = msg.token || 0;
  var rule = msg.ruleId == null ? 4 : Number(msg.ruleId);
  var opts = normalizeOptions(Object.assign({}, msg.options || {}, { caution: 3 }));
  setRule(rule);
  applyConfig({ threads: opts.threads, hashMb: opts.hashMb, caution: 3 });
  applyStrength({ maxDepth: 99, nodesCap: 0, strength: 100 });
  var infinite = !(Number(msg.movetimeMs) > 0);
  var chunked = infinite && !ENGINE_MULTI;
  var budget = infinite ? (chunked ? AN_CHUNK_MS : 0) : clampInt(msg.movetimeMs, 100, 10000, 1500);
  applyTimeControl(infinite ? (chunked ? AN_CHUNK_MS : 0) : budget);
  var board = buildYxboard(msg.moves || []);
  clearLines();
  resetRoundParser();
  anBootTail = lines.slice(-6);
  scanJob = { token: token, done: false, stopping: false, infinite: infinite, chunked: chunked,
    sawCoord: false, budget: budget, stopTimer: 0, emitTimer: 0, chunkTimer: 0, board: board, lastPoints: [], lastDepth: 0 };
  self.postMessage({ evt: 'scanboard-progress', token: token, done: 0, total: 0, points: [], depth: 0 });
  cmd('YXBLOCKRESET');
  scanIssueChunk(scanJob);
  if (!scanJob || scanJob.done) return;
  scanJob.emitTimer = setInterval(function () {
    if (scanJob && !scanJob.done) emitScanProgress(scanJob);
  }, AN_EMIT_MS);
  if (chunked) {
    var sjob = scanJob;
    var loop = function (j) {
      if (!scanJob || scanJob !== j || j.done || j.stopping) return;
      j.chunkTimer = setTimeout(function () {
        if (!scanJob || scanJob !== j || j.done || j.stopping) return;
        emitScanProgress(j);
        // 单线程：上一段 YXSEARCHDEFEND 已同步跑完，重发盘面续下一段（保留 TT）。
        scanIssueChunk(j);
        loop(j);
      }, 25);
    };
    loop(sjob);
  } else if (!infinite) {
    scanJob.stopTimer = setTimeout(function () {
      if (!scanJob || scanJob.done) return;
      if (ENGINE_MULTI) stopScanJob(); else finishScan(false);
    }, budget + (ENGINE_MULTI ? 50 : 250));
  }
}

// 逐手洞察 scan / AI 落子 / 候选搜索 / 解题应答 与拆棋分析共用同一引擎时的互斥调度：
// 先停掉拆棋分析/扫描会话，多线程等 STOP 裸坐标确认空闲后再启动业务任务（fn 只执行一次）。
function runBusinessWhenIdle(fn) {
  anClearPending();
  anPendingCustom = fn;
  if (scanJob && !scanJob.done) {
    var sjob = scanJob;
    sjob.done = true; sjob.pendingAfterCancel = null;
    clearTimeout(sjob.stopTimer); clearTimeout(sjob.stopGuard);
    clearInterval(sjob.emitTimer); clearTimeout(sjob.chunkTimer);
    scanJob = null;
  }
  anCancelAndCloseSession(false);
  if (ENGINE_MULTI && engineBusy) {
    anRequestIdle(2000);
  } else {
    anEngineDirty = false; engineBusy = false;
    anReleaseEngineIdle();
  }
}

// v19 审计修复：把三个时间概念彻底分开——
//   ① 正常 movetime 到期：按设定预算做完整结算，绝不记成 watchdog；
//   ② grace 等待：到期后再给引擎一个很短的窗口吐出最后一块结果；
//   ③ 真正卡死的安全看门狗：只有 safety 计时器（wd）触发才置 lastWatchdogFired。
// 旧实现 `if (expired) lastWatchdogFired = true` 把每一次正常截止都算成看门狗，
// 于是固定 1 秒档 8 手全被记成「看门狗触发 8 次」，纯属误报。
function waitForMove(timeoutMs, needEval, watchdogMs, waitFullBudget) {
  lastWatchdogFired = false;
  return new Promise(function (resolve) {
    var started = Date.now();
    var wd = null;
    if (watchdogMs > 0) {
      wd = setTimeout(function () {
        // 只有安全计时器触发才是真看门狗：STOP 让引擎吐最后一块结果。
        lastWatchdogFired = true;
        cmd('STOP');
      }, watchdogMs);
    }
    var firstMvAt = 0;
    var timer = setInterval(function () {
      var mv = parseLine();
      // ★ 必须等「INFO PV DONE + 独立坐标行」完整落地才结算。
      // Rapfi 在一次搜索里每个迭代都会输出一组 EVAL/WINRATE/BESTLINE/PV DONE，
      // 曾把 BESTLINE 当成提前完成信号，结果 0.5 秒就出一手（一秒十多手），
      // 评分取的是浅层迭代值，整盘乱评。BESTLINE 兜底只允许在超时后使用。
      // 例外：044 版在空盘/定式一手等“直接给坐标”的局面上不会输出任何 INFO PV DONE，
      // 只吐一行坐标（如空盘 7,7）。若死等 PV DONE，AI 会在开局/提示时卡到看门狗超时。
      if (mv && !firstMvAt) firstMvAt = Date.now();
      var elapsed = Date.now() - started;
      var complete = hasCompleteSearch();
      var coordOnly = !!mv && !!firstMvAt && !complete && (Date.now() - firstMvAt >= 100);
      var ready = !!mv && (!needEval || complete || coordOnly);
      var expired = elapsed > timeoutMs;
      // STOP 之后引擎若仍不吐结果，必须有硬上限，否则 worker 永久卡在这手。
      // 硬上限只在 watchdog 触发后才生效，远大于正常预算，不影响正常结算。
      var hardStop = lastWatchdogFired && elapsed > timeoutMs + 3000;
      // 时间档必须跑满用户设定的每手预算：第一个 PV DONE 只是浅层迭代，
      // 旧实现一看到它立刻结算，短思考时间下胜率会在相邻手之间剧烈跳。
      // 看门狗触发后引擎会因 STOP 吐出最后结果，ready 时收尾；正常到期则直接结算。
      // v319：ready 已要求「INFO PV DONE + 独立裸坐标」，裸坐标只在本次搜索结束时输出；
      // 到点自然结束应立即结算，不再白等 timeout 里额外的 800ms。
      var settle = hardStop || (lastWatchdogFired ? ready : (ready || expired));
      if (settle) {
        clearInterval(timer);
        if (wd) clearTimeout(wd);
        if (!ready && (expired || lastWatchdogFired)) cmd('STOP');
        // 只有超时/看门狗且引擎没给独立坐标行时，才从最后一个完整块的 BESTLINE 取一选，
        // 避免「只落子不分析」，但绝不提前结算。
        resolve(mv || ((expired || lastWatchdogFired) ? completeSearchBest() : null));
      }
    }, 25);
  });
}

// v319：STOP 之后必须等引擎吐出裸坐标确认空闲，再清行缓冲/发下一手命令。
// 旧实现收尾直接 resolve，下一手 clearLines() 后上一条 STOP 的尾块才到，会混进新一手 lines。
function waitEngineIdle(ms) {
  return new Promise(function (resolve) {
    var deadline = Date.now() + Math.max(100, ms || 1500);
    (function tick() {
      if (!engineBusy || Date.now() >= deadline) { resolve(!engineBusy); return; }
      setTimeout(tick, 25);
    })();
  });
}

function colorOfPly(ply) { return (ply % 2 === 1) ? 1 : 2; } // 第1手黑、第2手白

/* ---------------- 人机对弈（Rapfi 本地引擎） ----------------
 * 与逐手洞察不同：这里只搜索当前局面一步，再对若干候选点各做一次
 * 「对手应手」小预算搜索，用得到的胜率 + 棋形攻防特征做风格化选点。
 * 风格只在引擎胜率接近（tolerance 内）的候选间起作用，不会走出明显弱手。
 */
// 风格只在「引擎自己用同一深度算出的 multiPV 候选」之间做轻微取舍。
// 权重/容差刻意压得很小：风格是微调，绝不允许盖过引擎的真实胜率。
var AI_STYLES = {
  defensive:  { weight: -0.02, tolerance: 0.020, label: '保守' },
  balanced:   { weight: 0,      tolerance: 0,     label: '均衡' },
  aggressive: { weight: 0.02,   tolerance: 0.030, label: '激进' },
  // v322 超保守/超激进：真实同深度 multiPV 候选中做“计算型风格”，而不是乱下：
  //   - 损失预算收紧到 ≤10%（防守）/≤12%（进攻），并随当前最优胜率自适应收缩（topWin*0.25，最低 4%）；
  //   - 候选绝对胜率不得低于 max(30%, topWin*72%)，彻底排除 2% 胜率的崩盘手/送子手；
  //   - attack/defense 用 aiThreatScore 的真实五连窗口棋形分（活三/冲四/活四/双威胁），堵死的死四不再得分；
  //   - 没有真实三/四进攻机会（或真实封堵价值）时按引擎最高胜率落子，不为风格硬走亏棋。
  // 两者都保留战术底线：能立即成五必走；对手下一手能成五必堵。
  ultra_conservative: { weight: 0, tolerance: 0, label: '超保守', mode: 'ultra_defense', minCandidates: 6, lossBudget: 0.10, styleMin: 200 },
  // v329 超激进「进攻大师」：不再数到四就冲。候选仍取引擎同深度 multiPV，
  // 选点改看「这一手能不能引出真正的杀」：活四/双四、四三、双活三、活三、
  // 看似平淡但引擎主变下一手就是必胜威胁的静手做杀（暗藏杀招），并惩罚没有后续的废冲四。
  ultra_aggressive:   { weight: 0, tolerance: 0, label: '超激进', mode: 'ultra_attack',  minCandidates: 6, lossBudget: 0.08 }
};
var AI_DIRS = [[1, 0], [0, 1], [1, 1], [1, -1]];
var AI_N = 15;

function aiAt(b, x, y) {
  return (x < 0 || y < 0 || x >= AI_N || y >= AI_N) ? -1 : b[y * AI_N + x];
}
function aiPut(b, x, y, c) { b[y * AI_N + x] = c; }
function aiBoardFromMoves(moves) {
  var b = new Int8Array(AI_N * AI_N);
  for (var i = 0; i < moves.length; i++) {
    var m = moves[i] || {};
    aiPut(b, m.x | 0, m.y | 0, m.color === 2 ? 2 : 1);
  }
  return b;
}
function aiFive(b, x, y, c) {
  for (var d = 0; d < AI_DIRS.length; d++) {
    var n = 1, dx = AI_DIRS[d][0], dy = AI_DIRS[d][1], k;
    for (k = 1; k < AI_N; k++) { if (aiAt(b, x + dx * k, y + dy * k) !== c) break; n++; }
    for (k = 1; k < AI_N; k++) { if (aiAt(b, x - dx * k, y - dy * k) !== c) break; n++; }
    if (n >= 5) return true;
  }
  return false;
}
// 落子棋形分：活四/冲四/活三/眠三/活二权重，供保守/激进风格在等效点间取舍。
function aiPatternScore(b, x, y, c) {
  var total = 0, best = 0;
  aiPut(b, x, y, c);
  for (var d = 0; d < AI_DIRS.length; d++) {
    var dx = AI_DIRS[d][0], dy = AI_DIRS[d][1], n = 1, k;
    for (k = 1; k < AI_N; k++) { if (aiAt(b, x + dx * k, y + dy * k) !== c) break; n++; }
    for (k = 1; k < AI_N; k++) { if (aiAt(b, x - dx * k, y - dy * k) !== c) break; n++; }
    var open = (aiAt(b, x + dx * n, y + dy * n) === 0 ? 1 : 0) +
               (aiAt(b, x - dx * n, y - dy * n) === 0 ? 1 : 0);
    var s;
    if (n >= 5) s = 100000;
    else if (n === 4) s = open >= 2 ? 20000 : 8000;
    else if (n === 3) s = open >= 2 ? 3000 : 900;
    else if (n === 2) s = open >= 2 ? 300 : 90;
    else s = 20;
    total += s;
    if (s > best) best = s;
  }
  aiPut(b, x, y, 0);
  return total + best * 0.5;
}
// v322 真实威胁棋形分：枚举穿过落点的全部五连窗口；窗口内被对手或边界挡住则作废。
// 这样能识别活三、冲四、活四、双三，且两端被堵死的“死四”不会像 v321 的连续长度法那样拿到高分。
function aiThreatScore(b, x, y, c) {
  var total = 0, opp = 3 - c;
  aiPut(b, x, y, c);
  for (var d = 0; d < AI_DIRS.length; d++) {
    var dx = AI_DIRS[d][0], dy = AI_DIRS[d][1];
    for (var s = -4; s <= 0; s++) {
      var stones = 0, blocked = false;
      for (var k = 0; k < 5; k++) {
        var v = aiAt(b, x + dx * (s + k), y + dy * (s + k));
        if (v === -1 || v === opp) { blocked = true; break; }
        if (v === c) stones++;
      }
      if (blocked) continue;
      if (stones >= 5) total += 1000000;
      else if (stones === 4) total += 30000;
      else if (stones === 3) total += 2500;
      else if (stones === 2) total += 250;
      else if (stones === 1) total += 15;
    }
  }
  aiPut(b, x, y, 0);
  return total;
}
// ===== v329 超激进「进攻大师」：真实威胁分级 + 引擎主变验证 + 奇兵识别 =====
// aiFiveThreat(b,x,y,c)：假设 c 已在 (x,y)，枚举穿过它的全部五连窗口。窗口被对手或边界挡住即作废，
//   所以“死四/死三”不会得分。返回 five（已成五）与 winCount（下一手能直接成五的不同空点数：
//   ≥2 = 活四/双四，人人皆知无法全堵；1 = 冲四，对手必须堵；0 = 没有四）。
function aiFiveThreat(b, x, y, c) {
  var opp = 3 - c, res = { five: false, winCount: 0, winMap: Object.create(null) };
  for (var d = 0; d < AI_DIRS.length; d++) {
    var dx = AI_DIRS[d][0], dy = AI_DIRS[d][1];
    for (var s = -4; s <= 0; s++) {
      var stones = 0, empties = 0, ex = 0, ey = 0, blocked = false;
      for (var k = 0; k < 5; k++) {
        var px = x + dx * (s + k), py = y + dy * (s + k);
        var v = aiAt(b, px, py);
        if (v === -1 || v === opp) { blocked = true; break; }
        if (v === c) stones++;
        else { empties++; ex = px; ey = py; }
      }
      if (blocked) continue;
      if (stones >= 5) { res.five = true; return res; }
      if (stones === 4 && empties === 1) {
        var key = ex + ',' + ey;
        if (!res.winMap[key]) { res.winMap[key] = 1; res.winCount++; }
      }
    }
  }
  return res;
}
// aiMoveThreat(b,x,y,c)：把 c 落在 (x,y) 后，沿四条线找“下一手能做成活四/冲四”的点：
//   openThreeDirs：能做成活四（下一手两个成五点）的方向数——≥2 双活三，1 活三；
//   latentDirs   ：能做成单四（下一手一个成五点）的方向数——≥1 眠三伏笔，≥2 双眠三做杀雏形。
function aiMoveThreat(b, x, y, c) {
  aiPut(b, x, y, c);
  var ft = aiFiveThreat(b, x, y, c);
  var out = { five: ft.five, winCount: ft.winCount, openFour: ft.winCount >= 2, four: ft.winCount === 1 && !ft.five,
    openThreeDirs: 0, latentDirs: 0 };
  if (!ft.five) {
    var d, k, dd, qx, qy, w2;
    var dirOpen = [0, 0, 0, 0], dirLat = [0, 0, 0, 0];
    for (d = 0; d < AI_DIRS.length; d++) {
      var dx = AI_DIRS[d][0], dy = AI_DIRS[d][1];
      for (k = -4; k <= 4; k++) {
        if (!k) continue;
        qx = x + dx * k; qy = y + dy * k;
        if (aiAt(b, qx, qy) !== 0) continue;
        aiPut(b, qx, qy, c);
        w2 = aiFiveThreat(b, qx, qy, c);
        aiPut(b, qx, qy, 0);
        if (w2.five) continue;
        if (w2.winCount >= 2) dirOpen[d] = 1;
        else if (w2.winCount === 1) dirLat[d] = 1;
      }
    }
    for (dd = 0; dd < 4; dd++) { out.openThreeDirs += dirOpen[dd]; out.latentDirs += dirLat[dd]; }
  }
  aiPut(b, x, y, 0);
  return out;
}
// aiPvChain：在棋盘副本上按引擎给出的主变(PV)推演——我方落子后，对手最强应手、我方下一手……
// 统计 PV 里我方后续有几手是“真实先手威胁”（成五/活四/四三/双三/活三/四/眠三），
// 以及 PV 是否演成必胜；PV[2] 就是必胜级威胁时记为 nextKiller（静手做杀 / 暗藏杀招）。
function aiPvChain(board, x, y, aiColor, pvMoves) {
  var sim = board.slice();
  aiPut(sim, x, y, aiColor);
  var opp = 3 - aiColor, atkMoves = 0, mate = false, nextKiller = false, sawOpp = false;
  for (var i = 1; i < pvMoves.length && i < 15; i++) {
    var p = pvMoves[i];
    if (!p || p.x < 0 || p.y < 0 || p.x >= AI_N || p.y >= AI_N) break;
    if (aiAt(sim, p.x, p.y) !== 0) break;
    var col = (i % 2 === 1) ? opp : aiColor;
    if (col === aiColor) {
      var th = aiMoveThreat(sim, p.x, p.y, aiColor);
      var strong = th.five || th.openFour || (th.four && th.openThreeDirs >= 1) || th.openThreeDirs >= 2;
      var forcing = strong || th.four || th.openThreeDirs >= 1;
      if (i === 2 && strong) nextKiller = true;
      if (th.five) { mate = true; aiPut(sim, p.x, p.y, col); break; }
      if (forcing) atkMoves++;
    } else sawOpp = true;
    aiPut(sim, p.x, p.y, col);
  }
  return { atkMoves: atkMoves, mate: mate, nextKiller: nextKiller, sawOpp: sawOpp };
}
// aiMainCluster：找棋盘上棋子最密集的 5×5 区域中心作为「主战场」中心。
function aiMainCluster(board) {
  var best = -1, bx = 7, by = 7;
  for (var y = 0; y < AI_N; y++) for (var x = 0; x < AI_N; x++) {
    var n = 0;
    for (var dy = -2; dy <= 2; dy++) for (var dx = -2; dx <= 2; dx++) if (aiAt(board, x + dx, y + dy) > 0) n++;
    if (n > best) { best = n; bx = x; by = y; }
  }
  return { x: bx, y: by, density: best };
}
// aiAttackProfile：把一手棋的进攻价值分级打分（越大越像人类顶尖进攻高手的杀招）：
//   成五 100000 > 活四/双四 9400+ > 四三 8800 > 双活三 8600 > 静手做杀（主变下一手即必胜威胁）6200
//   > 活三 5200 > 后续攻势（静手主变里还有两手以上先手）4600 > 双眠三 3400 > 眠三伏笔 900 > 单冲四 800（仅有主变证明能连成杀时才抬升，
//   无后续的“白送先手冲四”反而扣分）。
//   引擎主变里我方每多一手真实先手 +500，主变演成必胜 +3000；脱离主战场（离最密集区 ≥3 格）
//   且确有威胁结构的奇兵 +400。
function aiAttackProfile(board, x, y, c, pvMoves, mateHint) {
  var th = aiMoveThreat(board, x, y, c);
  var chain = aiPvChain(board, x, y, c, pvMoves || []);
  var main = aiMainCluster(board);
  var remote = Math.max(Math.abs(x - main.x), Math.abs(y - main.y)) >= 3;
  var score = 0, tags = [];
  if (th.five) { score = 100000; tags.push('成五'); }
  else {
    if (th.openFour) { score = 9000 + Math.min(4, th.winCount) * 200; tags.push('活四'); }
    else if (th.four && th.openThreeDirs >= 1) { score = 8800; tags.push('四三'); }
    else if (th.openThreeDirs >= 2) { score = 8600; tags.push('双活三'); }
    else if (th.four) { score = 800; tags.push('冲四'); }
    else if (th.openThreeDirs === 1) { score = 5200; tags.push('活三'); }
    else if (chain.nextKiller) { score = 6200; tags.push('静手做杀'); }
    else if (chain.atkMoves >= 2) { score = 4600; tags.push('后续攻势'); }
    else if (th.latentDirs >= 2) { score = 3400; tags.push('双眠三'); }
    else if (th.latentDirs === 1) { score = 900; tags.push('眠三伏笔'); }
    else { score = 0; tags.push('平淡'); }
    score += Math.min(4, chain.atkMoves) * 500;
    if (th.four && !th.openFour && th.openThreeDirs === 0 && !th.five) {
      if (chain.mate) score += 6000;
      else if (chain.atkMoves >= 2) score += 1800;
      else if (chain.atkMoves === 1) score += 500;
      else { score -= 600; tags.push('废冲四'); }
    }
    if ((chain.mate || mateHint > 0) && !th.five) { score += 3000; tags.push('主变必胜'); }
    if (remote && score >= 900) { score += 400; tags.push('奇兵'); }
  }
  return { score: score, tags: tags, remote: remote, chain: chain, threat: th };
}
function aiNearCount(b, x, y) {
  var n = 0;
  for (var dy = -2; dy <= 2; dy++) for (var dx = -2; dx <= 2; dx++) {
    if (!dx && !dy) continue;
    if (aiAt(b, x + dx, y + dy) > 0) n++;
  }
  return n;
}
function aiCandidates(b, moves, aiColor, primary, banned, limit) {
  var seen = Object.create(null), list = [], ban = Object.create(null);
  for (var i = 0; i < banned.length; i++) ban[banned[i].x + ',' + banned[i].y] = 1;
  function add(x, y) {
    if (x < 0 || y < 0 || x >= AI_N || y >= AI_N) return;
    var key = x + ',' + y;
    if (seen[key] || ban[key] || aiAt(b, x, y) !== 0) return;
    seen[key] = 1;
    var near = aiNearCount(b, x, y);
    // 开局首手只在天元附近选；之后只考虑已有棋子周围两点内的空位。
    if (!near) {
      if (moves.length === 0) { if (Math.abs(x - 7) > 1 || Math.abs(y - 7) > 1) return; }
      else return;
    }
    var attack = aiPatternScore(b, x, y, aiColor);
    var defense = aiPatternScore(b, x, y, 3 - aiColor);
    var center = 15 - (Math.abs(x - 7) + Math.abs(y - 7));
    list.push({
      x: x, y: y, attack: attack, defense: defense,
      rank: Math.max(attack, defense) + (attack + defense) * 0.25 + near * 30 + center,
      primary: !!(primary && primary.x === x && primary.y === y)
    });
  }
  if (primary) add(primary.x, primary.y);
  // 引擎首选周围 + 全盘高分点，保证风格有足够的可选空间。
  if (primary) {
    for (var dy = -2; dy <= 2; dy++) for (var dx = -2; dx <= 2; dx++) add(primary.x + dx, primary.y + dy);
  }
  var scored = [];
  for (var yy = 0; yy < AI_N; yy++) for (var xx = 0; xx < AI_N; xx++) {
    if (aiAt(b, xx, yy) !== 0) continue;
    var n = aiNearCount(b, xx, yy);
    if (n) scored.push({ x: xx, y: yy, n: n });
  }
  scored.sort(function (a, c) {
    var sa = Math.max(aiPatternScore(b, a.x, a.y, aiColor), aiPatternScore(b, a.x, a.y, 3 - aiColor)) + a.n * 30;
    var sc = Math.max(aiPatternScore(b, c.x, c.y, aiColor), aiPatternScore(b, c.x, c.y, 3 - aiColor)) + c.n * 30;
    return sc - sa;
  });
  for (var s = 0; s < scored.length && list.length < limit + 8; s++) add(scored[s].x, scored[s].y);
  list.sort(function (p, q) {
    if (p.primary !== q.primary) return p.primary ? -1 : 1;
    return q.rank - p.rank;
  });
  return list.slice(0, Math.min(limit, list.length));
}

function aiSearch(moves, budgetMs, opts, watchdogMs) {
  clearLines();
  var board = buildYxboard(moves);
  applyLimits(opts);
  // 044 版与 Meter-Gomoku 同序列：YXBLOCKRESET → YXBOARD → YXNBEST 才真正开始搜索；
  // 旧 043 的 BOARD 兼容命令只摆盘不启动搜索，044 不再隐式触发。
  cmd('YXBLOCKRESET');
  cmd(board);
  cmd('YXNBEST 1');
  return waitForMove((watchdogMs || budgetMs) + 1200, true, watchdogMs).then(function (best) {
    var block = currentBlock();
    var wt = blockInfo('WINRATE', block);
    var win = wt === null ? 0.5 : parseFloat(wt);
    if (!isFinite(win)) win = 0.5;
    var ev = blockInfo('EVAL', block) || '';
    var node = parseInt(blockInfo('NODES', block), 10) || 0;
    var dep = parseInt(blockInfo('DEPTH', block), 10) || 0;
    var sel = parseInt(blockInfo('SELDEPTH', block), 10) || 0;
    var nps = parseInt(blockInfo('SPEED', block), 10) || 0;
    var pvText = blockInfo('BESTLINE', block) || '';
    var pv = [], re = /(\d+),(\d+)/g, mm;
    while ((mm = re.exec(pvText)) !== null) pv.push({ x: parseInt(mm[2], 10), y: parseInt(mm[1], 10) }); // C4 swap
    return { best: best, win: Math.max(0, Math.min(1, win)), eval: ev, nodes: node,
      depth: dep, seldepth: sel, nps: nps, pv: pv, watchdog: lastWatchdogFired };
  });
}

// 解析引擎原生 multiPV 的全部候选块。
// 关键（v19 审计修复）：Rapfi 每个迭代会输出一整组 PV 0..N-1，同一 PV idx
// 在多个迭代里重复出现。旧实现「按 idx 保留最后一次」会把不同迭代的候选混在
// 一起；更严重的是 WINRATE/EVAL/DEPTH/NODES 都从 currentBlock()（最后一个
// PV 块）取，而 best 来自独立坐标行、pv 从 idx=0 取——三者可能来自不同候选，
// 于是出现「最佳点 H7、PV 却从 I7 起、胜率对不上」。
// 新实现：按「轮次」分组，只取最后一个完整轮次；每个候选自带
// win/eval/score/mate/depth/seldepth/nodes/nps/pv，全部同源。
function parseMultiPVGroups() {
  var groups = [], group = [], cur = null;
  function closeCandidate() {
    if (cur && cur.win !== null && cur.best) group.push(cur);
    cur = null;
  }
  function closeGroup() {
    closeCandidate();
    if (group.length) { groups.push(group); group = []; }
  }
  for (var i = 0; i < lines.length; i++) {
    var l = lines[i];
    var pvHead = /^INFO PV (\d+)$/.exec(l);
    if (pvHead) {
      var idx = parseInt(pvHead[1], 10);
      // PV 编号回到 0 意味着新一轮迭代开始（上一轮完整结束）。
      if (idx === 0 && group.length) closeGroup();
      cur = { idx: idx, win: null, best: null, pv: [], eval: '', score: null, mate: null,
        depth: 0, seldepth: 0, nodes: 0, nps: 0 };
      continue;
    }
    if (l.indexOf('INFO PV DONE') === 0) { closeCandidate(); continue; }
    if (!cur) continue;
    if (l.indexOf('INFO WINRATE ') === 0) {
      var v = parseFloat(l.slice(13));
      if (isFinite(v)) cur.win = Math.max(0, Math.min(1, v));
    } else if (l.indexOf('INFO BESTLINE ') === 0) {
      var pv = [], re = /(\d+),(\d+)/g, mm;
      while ((mm = re.exec(l.slice(13))) !== null) pv.push({ x: parseInt(mm[2], 10), y: parseInt(mm[1], 10) }); // C4 swap
      cur.pv = pv;
      cur.best = pv[0] || null;
    } else if (l.indexOf('INFO EVAL ') === 0) {
      cur.eval = l.slice(10).trim();
      var em = /^([+-]?)M(\d+)$/.exec(cur.eval.replace(/\s/g, ''));
      if (em) cur.mate = (em[1] === '-' ? -1 : 1) * parseInt(em[2], 10);
      else { var evn = parseFloat(cur.eval); if (isFinite(evn)) cur.score = evn; }
    } else if (l.indexOf('INFO DEPTH ') === 0) cur.depth = parseInt(l.slice(11), 10) || 0;
    else if (l.indexOf('INFO SELDEPTH ') === 0) cur.seldepth = parseInt(l.slice(13), 10) || 0;
    else if (l.indexOf('INFO NODES ') === 0) cur.nodes = parseInt(l.slice(11), 10) || 0;
    else if (l.indexOf('INFO SPEED ') === 0) cur.nps = parseInt(l.slice(11), 10) || 0;
  }
  closeGroup();
  return groups;
}
// v329：超激进专用候选补全——时间截止常把最后一轮迭代打断（只剩 1 个 PV），
// 只剩一个候选就无从谈风格。这里在「深度不低于最深轮次-1」的轮次里挑候选最全的一轮，
// 以最深轮次为基准去重合并（仅超激进 aiMove 使用；洞察/复盘仍走 parseMultiPV 的最深轮次口径）。
function aiStyleCandidates(wantN) {
  try {
    var groups = parseMultiPVGroups();
    if (!groups || !groups.length) return [];
    var deepest = -1, gi, gj, gd, gdep;
    for (gi = 0; gi < groups.length; gi++) {
      gd = 0;
      for (gj = 0; gj < groups[gi].length; gj++) { gdep = groups[gi][gj].depth || 0; if (gdep > gd) gd = gdep; }
      groups[gi].__d = gd;
      if (gd > deepest) deepest = gd;
    }
    var base = groups[groups.length - 1], bestFull = null, bestFullN = 0;
    for (gi = 0; gi < groups.length; gi++) {
      if (groups[gi].__d === deepest) base = groups[gi];
      if (groups[gi].__d >= deepest - 1 && groups[gi].length > bestFullN) { bestFull = groups[gi]; bestFullN = groups[gi].length; }
    }
    var seen = Object.create(null), out = [];
    function pushC(c) { if (!c || !c.best) return; var k = c.best.x + ',' + c.best.y; if (seen[k]) return; seen[k] = 1; out.push(c); }
    for (gi = 0; gi < base.length; gi++) pushC(base[gi]);
    if (bestFull && bestFull !== base) for (gi = 0; gi < bestFull.length && out.length < (wantN || 6); gi++) pushC(bestFull[gi]);
    out.sort(function (a, b) { return a.idx - b.idx; });
    return out.length ? out : (base || []);
  } catch (e) { return []; }
}
// v319：按「最深迭代」选组，同深度取更晚的一组。
// 旧实现按候选数最多选组：STOP 打断最后一轮时（只剩 3~5 个候选），会把前面
// 浅层 8 候选整组当成最终结果，与独立 best/下一局面搜索冲突（候选 59% vs 落子后 44%，
// 于是 0 损失却被评良、一选被标成转折）。候选数会随深度因剪枝变少，不能当质量指标。
function parseMultiPV() {
  var groups = parseMultiPVGroups();
  if (!groups.length) return [];
  var final = null, bestGroupDepth = -1;
  for (var gi = 0; gi < groups.length; gi++) {
    var grp = groups[gi], gd = 0;
    for (var gj = 0; gj < grp.length; gj++) {
      var gdep = grp[gj].depth || 0;
      if (gdep > gd) gd = gdep;
    }
    if (gd >= bestGroupDepth) { bestGroupDepth = gd; final = grp; }
  }
  final = final || groups[groups.length - 1];
  final.sort(function (a, b) { return a.idx - b.idx; });
  return final;
}

// 唯一的「主候选」选择器：best / win / eval / depth / nodes / pv 必须同源于此。
// 1) 优先用独立坐标行 best 精确匹配候选；2) 匹配不到时取最终迭代胜率最高者，
// 绝不默认取 PV 编号 0（编号按引擎内部顺序，与胜率无关）。
function pickPrimaryCandidate(cands, best) {
  var pool = (cands || []).filter(function (c) {
    return c && c.best && c.win !== null && isFinite(c.win);
  });
  if (!pool.length) return null;
  var primary = null;
  if (best) {
    for (var i = 0; i < pool.length; i++) {
      if (pool[i].best.x === best.x && pool[i].best.y === best.y) { primary = pool[i]; break; }
    }
  }
  if (!primary) {
    var byWin = pool.slice().sort(function (a, b) { return b.win - a.win || a.idx - b.idx; });
    primary = byWin[0];
  }
  return primary;
}

// 用引擎原生 nbest 一次给出多个候选，全部由同一深度的真实搜索评估。
async function aiSearchMulti(moves, budgetMs, n, opts, watchdogMs) {
  clearLines();
  var board = buildYxboard(moves);
  applyLimits(opts);
  cmd('YXBLOCKRESET');
  cmd(board);
  cmd('YXNBEST ' + Math.max(2, n));
  return waitForMove((watchdogMs || budgetMs) + 1200, true, watchdogMs).then(function (best) {
    var cands = parseMultiPV();
    var block = currentBlock();
    return {
      best: best, cands: cands,
      eval: blockInfo('EVAL', block) || '',
      nodes: parseInt(blockInfo('NODES', block), 10) || 0,
      depth: parseInt(blockInfo('DEPTH', block), 10) || 0,
      seldepth: parseInt(blockInfo('SELDEPTH', block), 10) || 0,
      nps: parseInt(blockInfo('SPEED', block), 10) || 0,
      watchdog: lastWatchdogFired
    };
  });
}

// ===== 动态用时（参考 KataGo obviousMovesTimeFactor）=====
// 先用很短的预算让引擎自己给出多候选胜率，据此判断局面"明显度"：
//   - 强制手 / 胜率极端悬殊 → 着法明显 → 少算
//   - 头名与次名胜率接近 → 复杂难判 → 多算
// 注意：probe 只决定"该想多久"，绝不参与选点；落子始终来自后面的正式搜索。
function aiObviousFactor(cands, best) {
  if (!cands || cands.length < 2) return { factor: 1, label: 'standard' };
  var w1 = cands[0].win === null || cands[0].win === undefined ? 0.5 : cands[0].win;
  var w2 = cands[1].win === null || cands[1].win === undefined ? 0.5 : cands[1].win;
  var dev = Math.abs(w1 - 0.5);              // 首选偏离均势的程度
  var sep = Math.abs(w1 - w2);               // 头两名胜率分离度
  if (dev > 0.44 || sep > 0.22) return { factor: 0.45, label: 'obvious' }; // 明显手/一边倒
  if (dev < 0.035 && sep < 0.03) return { factor: 1.5, label: 'complex' }; // 多方均势、难分高下
  // 线性：分离度越小、局面越接近均势，分配越多时间
  var t = Math.max(0, Math.min(1, sep / 0.22));
  var factor = 1.5 - t * 1.0;                 // 1.5（复杂） → 0.5（明显）
  return { factor: factor, label: factor >= 1.18 ? 'complex' : (factor <= 0.72 ? 'obvious' : 'standard') };
}

// 短 probe：用引擎自己的 nbest 输出评估局面明显度；预算很小，不计入选点。
async function aiProbe(moves, probeMs, aiColor, n) {
  // probe 只判断局面明显度，绝不能消耗正式档的节点预算。
  var probeOpts = { cutoff: 'movetime', nodesCap: 0, movetimeMs: probeMs, ttClear: 'game' };
  var res = await aiSearchMulti(moves, probeMs, Math.max(3, n), probeOpts, probeMs + 800);
  var cands = (res.cands || []).slice().sort(function (a, b) {
    var wa = a.win === null || a.win === undefined ? -1 : a.win;
    var wb = b.win === null || b.win === undefined ? -1 : b.win;
    return wb - wa;
  });
  return aiObviousFactor(cands, res.best);
}

/* 解题专用对手/提示：不走洞察式 probe→multiPV→风格微调长流水线。
 * 那套流程在解题页会出现「收到 ai 请求、只有 ai-progress、永远没有 ai-done」，
 * 用户表现就是引擎不应手。这里改为固定时间搜索 + 看门狗，
 * 超时或未返回坐标立刻用棋形候选兜底落子，保证每一手都有回应。
 * v326 修复：规则必须用调用方给的 ruleId（连珠有禁手=4 / 无禁手=0），
 * 旧版硬编码 applySetup(1, ...) 是 Rapfi 规则 1（Swap2 长连不胜）——
 * 黑无禁手、长连不算胜，连珠题面的评估整体反了，白棋明明能胜却当成必败乱下。 */
function puzzleReply(token, moves, aiColor, banned, ruleId, budgetMs) {
  if (!booted) {
    self.postMessage({ evt: 'ai-fail', token: token, message: '引擎尚未就绪' });
    return;
  }
  scanToken = token;
  var board = aiBoardFromMoves(moves);
  var ban = Object.create(null);
  for (var bi = 0; bi < (banned || []).length; bi++) ban[banned[bi].x + ',' + banned[bi].y] = 1;
  var rule = (ruleId === undefined || ruleId === null || ruleId === '') ? 4 : Number(ruleId);
  if (isNaN(rule)) rule = 4;
  var budget = clampInt(budgetMs, 500, 8000, 1700);
  var opts = {
    cutoff: 'movetime', nodesCap: 0, movetimeMs: budget, ttClear: 'game', strength: 100,
    // 线程/哈希沿用当前配置：不把拆棋页设好的线程数改小、也不重复重分配哈希表
    threads: currentThreads || clampInt(Number(navigator.hardwareConcurrency) || 4, 1, 16, 4),
    hashMb: currentHashMb || 256, watchdogMs: budget + 1200
  };
  // setRuleForce 强制重发 INFO RULE（与拆棋分析同一套防失步口径：规则值变化时引擎自己清 TT）
  setRuleForce(rule);
  applySetup(rule, opts, false);
  clearLines();
  var boardCmd = buildYxboard(moves);
  cmd('YXBLOCKRESET');
  cmd(boardCmd);
  cmd('YXNBEST 1');
  return waitForMove(budget + 2600, false, budget + 1200).then(function (best) {
    if (!best || best.x < 0 || best.y < 0 || best.x >= AI_N || best.y >= AI_N ||
        aiAt(board, best.x, best.y) !== 0 || ban[best.x + ',' + best.y]) {
      var alt = aiCandidates(board, moves, aiColor, null, banned || [], 1);
      best = alt.length ? { x: alt[0].x, y: alt[0].y } : null;
    }
    if (!best) {
      self.postMessage({ evt: 'ai-fail', token: token, message: '解题引擎无可用落点' });
      return;
    }
    self.postMessage({
      evt: 'ai-done', token: token, move: best, win: 0.5, score: 0.5,
      style: 'balanced', primary: best, complexity: 'puzzle',
      budgetMs: budget, candidates: [{ x: best.x, y: best.y, win: 0.5, primary: true }],
      eval: '', nodes: 0, depth: 0, seldepth: 0, nps: 0, watchdog: false, elapsed: 0
    });
  });
}

async function aiMove(token, moves, budgetMs, ruleId, rawOptions, styleKey, aiColor, banned, candCount, watchdogMs) {
  if (!booted) { self.postMessage({ evt: 'ai-fail', token: token, message: '引擎尚未就绪' }); return; }
  if (token !== scanToken) return;
  var started = Date.now();
  var opts = applySetup(ruleId, rawOptions, rawOptions && rawOptions.reset) || normalizeOptions(rawOptions);
  // ★ 自定义局时真正生效：把动态预算转成引擎的纯时间截止条件，
  // 覆盖档位写死的 movetimeMs（3000 档 = 3 秒）和固定节点上限。
  // 棋力档位差异保留在 threads / hashMb / strength 上，不再靠"固定思考时间"卡。
  // 具体 movetimeMs 在下方 probe 算出 obvious.factor 后写入，让复杂度系数也生效。
  opts.cutoff = 'movetime';
  opts.nodesCap = 0;
  // v315：时间限制统一交给下方 aiSearch/aiSearchMulti -> applyLimits -> applyTimeControl 下发（TIMEOUT_MATCH 0 + Turn-only）。
  // 旧版在这里手写 TIMEOUT_MATCH 6000000 会绕过 worker 的时间控制缓存，导致引擎残留 matchTime 污染后续无限分析。
  var style = AI_STYLES[styleKey] || AI_STYLES.balanced;
  var board = aiBoardFromMoves(moves);
  var ban = Object.create(null);
  for (var bi = 0; bi < (banned || []).length; bi++) ban[banned[bi].x + ',' + banned[bi].y] = 1;
  function legal(c) {
    return c && c.best && !ban[c.best.x + ',' + c.best.y] && aiAt(board, c.best.x, c.best.y) === 0;
  }
  // 兜底：引擎超时/异常没回着法时，也必须落一个合法子，绝不让用户「等半天一个子都不下」。
  // 用几何棋形选点（与风格微调同源），不是随机点。
  function sendFallback(reason) {
    var alt = aiCandidates(board, moves, aiColor, null, banned || [], 1);
    if (!alt.length) {
      self.postMessage({ evt: 'ai-fail', token: token, message: reason || '引擎超时且无可用落点' });
      return;
    }
    self.postMessage({
      evt: 'ai-done', token: token, move: { x: alt[0].x, y: alt[0].y },
      win: 0.5, score: 0.5, style: styleKey, primary: null,
      complexity: 'fallback', budgetMs: formalBudget, candidates: [],
      eval: '', nodes: 0, depth: 0, seldepth: 0, nps: 0, watchdog: true,
      elapsed: Date.now() - started, warning: reason || '引擎超时，已按棋形应急落子'
    });
  }

  // 动态用时：短 probe 只判断局面明显度，决定正式搜索该花多少时间。
  // 着法本身完全由下面的正式搜索给出，probe 绝不参与选点（避免削棋力）。
  var probeMs = Math.max(220, Math.min(600, Math.round(budgetMs * 0.12)));
  var obvious = { factor: 1, label: 'standard' };
  try {
    obvious = await aiProbe(moves, probeMs, aiColor, candCount);
  } catch (e) { obvious = { factor: 1, label: 'standard' }; }
  if (token !== scanToken) return;
  var formalBudget = Math.max(450, Math.round(budgetMs * obvious.factor));
  // ★ 把本手正式预算真正下发给引擎（纯时间截止，无节点上限）。
  // 这一步是自定义局时生效的关键：旧版引擎仍按档位写死的 3000ms / 固定节点搜索。
  opts.movetimeMs = Math.max(200, formalBudget);
  self.postMessage({
    evt: 'ai-progress', token: token, stage: 'probe',
    message: (obvious.label === 'complex' ? '局面复杂，增加思考…' : (obvious.label === 'obvious' ? '着法明显，快速应对…' : '正在推演…')) +
      ' [' + (formalBudget / 1000).toFixed(1) + 's]'
  });

  // 【均衡】完全服从引擎原生最佳手：这是 Rapfi 的真实棋力，不做任何二次重评。
  // 旧版用 320ms 短搜索去推翻 4500ms 主搜索，等于把引擎削成弱手，已废弃。
  // 唯一例外：带 slipRate 的人机降档（2500 / 2800）走下面的 multiPV 分支——
  // 引擎本身仍是满强度，只是在「候选胜率损失 ≤ slipLoss」的范围内按 slipRate 概率改走次优。
  if (!style.weight && !style.mode && !(opts.slipRate > 0)) {
    self.postMessage({ evt: 'ai-progress', token: token, stage: 'primary', message: '引擎正在推演…' });
    var primary = await aiSearch(moves, formalBudget, opts, watchdogMs);
    if (token !== scanToken) return;
    if (!primary.best) { sendFallback('引擎未返回着法，已应急落子'); return; }
    var mv = primary.best;
    if (ban[mv.x + ',' + mv.y] || aiAt(board, mv.x, mv.y) !== 0) {
      var alt = aiCandidates(board, moves, aiColor, mv, banned || [], 1);
      if (!alt.length) { self.postMessage({ evt: 'ai-fail', token: token, message: '首选被禁，无可用落点' }); return; }
      mv = { x: alt[0].x, y: alt[0].y };
    }
    var cplx = obvious.label === 'obvious' && primary.win > 0.9 ? 'forced' : obvious.label;
    self.postMessage({
      evt: 'ai-done', token: token, move: mv, win: primary.win, score: primary.win,
      style: styleKey, primary: primary.best, complexity: cplx, budgetMs: formalBudget,
      candidates: [{ x: mv.x, y: mv.y, win: primary.win, score: primary.win, primary: true }],
      eval: primary.eval, nodes: primary.nodes, depth: primary.depth,
      seldepth: primary.seldepth, nps: primary.nps, watchdog: primary.watchdog,
      elapsed: Date.now() - started
    });
    return;
  }

  // 【保守 / 激进】用引擎原生 multiPV 给出的一组同等深度候选，
  // 只在这组真实候选里、且胜率差落在极小容差内时按棋形偏好微调；
  // 引擎候选不可用时直接退回引擎最佳手，绝不自己造候选、绝不短搜索重评。
  self.postMessage({ evt: 'ai-progress', token: token, stage: 'primary', message: style.mode ? '引擎正在按风格推演多候选…' : '引擎正在推演多候选…' });
  var ultra = style.mode === 'ultra_attack' || style.mode === 'ultra_defense';
  var multiN = Math.max(candCount || 5, style.minCandidates || 0);
  var multi = await aiSearchMulti(moves, formalBudget, multiN, opts, watchdogMs);
  if (token !== scanToken) return;
  if (!multi.best) { sendFallback('引擎未返回着法，已应急落子'); return; }

  // v329：超激进取「合并后的同深度候选」（避免时间截止只剩 1 个 PV 时无从做风格取舍）
  var styleCands = ultra ? aiStyleCandidates(multiN) : null;
  var usable = ((styleCands && styleCands.length > multi.cands.length) ? styleCands : multi.cands).filter(legal);
  var results = usable.map(function (c, i) {
    var x = c.best.x, y = c.best.y;
    var tmp = board.slice();
    aiPut(tmp, x, y, aiColor);
    var isFive = aiFive(tmp, x, y, aiColor);
    var attRaw = isFive ? 1000000 : aiThreatScore(board, x, y, aiColor);
    var defRaw = isFive ? 0 : aiThreatScore(board, x, y, 3 - aiColor);
    var pair = { attack: Math.min(1, attRaw / 20000), defense: Math.min(1, defRaw / 20000) };
    var bias = style.weight * (pair.attack - pair.defense);
    // v329：超激进候选额外做「进攻大师」评估（真实威胁分级 + 引擎主变验证 + 是否远离主战场）
    var prof = ultra ? aiAttackProfile(board, x, y, aiColor, c.pv || [], c.mate || 0) : null;
    return {
      x: x, y: y, win: +c.win.toFixed(4),
      attack: +pair.attack.toFixed(3), defense: +pair.defense.toFixed(3),
      attackRaw: attRaw, defenseRaw: defRaw,
      five: isFive ? 1 : 0,
      styleScore: prof ? prof.score : 0, tags: prof ? prof.tags : null,
      pv: (c.pv || []).slice(0, 10),
      score: +(c.win + bias).toFixed(4), primary: i === 0 || (multi.best && x === multi.best.x && y === multi.best.y)
    };
  });
  if (!results.length) {
    var fb = multi.best;
    results = [{ x: fb.x, y: fb.y, win: 0.5, score: 0.5, attack: 0, defense: 0, attackRaw: 0, defenseRaw: 0, five: 0, primary: true }];
  }
  var ultraChosen = null;
  if (ultra) {
    var byWinAll = results.slice().sort(function (a, b) { return b.win - a.win; });
    var topWin = byWinAll.length ? byWinAll[0].win : 0;
    var isAttack = style.mode === 'ultra_attack';
    // v329：损失预算随局面自适应收紧，绝不允许为了风格把胜率打到崩盘。
    // 超激进：≤8%（且 ≤ 最优胜率×18%，最低 3%），候选绝对胜率 ≥ max(30%, 最优×78%)。
    // 超保守沿用 v322：≤10%（且 ≤ 最优胜率×25%，最低 4%），候选绝对胜率 ≥ max(30%, 最优×72%)。
    var baseBudget = style.lossBudget || (isAttack ? 0.08 : 0.10);
    var lossBudget = Math.min(baseBudget, Math.max(isAttack ? 0.03 : 0.04, topWin * (isAttack ? 0.18 : 0.25)));
    var floorWin = Math.max(0.30, topWin * (isAttack ? 0.78 : 0.72));
    var pool = results.filter(function (r) { return topWin - r.win <= lossBudget && r.win >= floorWin; });
    if (!pool.length) pool = byWinAll.slice(0, 1);
    // 战术底线①：能立即成五，任何风格都直接赢。
    var fiveNow = results.filter(function (r) { return r.five; });
    if (fiveNow.length) {
      fiveNow.sort(function (a, b) { return b.win - a.win; });
      ultraChosen = fiveNow[0];
    } else {
      // 战术底线②：对手下一手能成五，先堵住，绝不为风格把棋直接送输。
      var threats = Object.create(null), threatCount = 0;
      for (var ty = 0; ty < AI_N; ty++) for (var tx = 0; tx < AI_N; tx++) {
        if (aiAt(board, tx, ty) !== 0) continue;
        var tb = board.slice(); aiPut(tb, tx, ty, 3 - aiColor);
        if (aiFive(tb, tx, ty, 3 - aiColor)) { threats[tx + ',' + ty] = 1; threatCount++; }
      }
      if (threatCount) {
        var blocks = results.filter(function (r) { return !!threats[r.x + ',' + r.y]; });
        if (blocks.length) pool = blocks;
      }
      if (isAttack) {
        // v329 超激进「进攻大师」：
        //   ① 预算池内按 styleScore（真实杀招分级 + 引擎主变验证 + 奇兵加权）选点；
        //   ② 只有进攻质量分 ≥1800 且比“胜率最高候选”高出 800 分以上才改走，
        //      否则服从引擎最高胜率——没有真实杀招/先手就绝不乱冲；
        //   ③ 无后续的废冲四（styleScore ≤ 200）永远压不过引擎一选。
        var poolByWin = pool.slice().sort(function (a, b) { return b.win - a.win; });
        var topPool = poolByWin[0];
        var atkPool = pool.slice().sort(function (a, b) {
          if ((b.styleScore || 0) !== (a.styleScore || 0)) return (b.styleScore || 0) - (a.styleScore || 0);
          return b.win - a.win;
        });
        var atkBest = atkPool[0];
        if (atkBest && atkBest === topPool) ultraChosen = topPool;
        else if (atkBest && (atkBest.styleScore || 0) >= 1800 && (atkBest.styleScore || 0) - (topPool.styleScore || 0) >= 800) ultraChosen = atkBest;
        else ultraChosen = topPool;
      } else {
        // 超保守沿用 v322：有真实封堵价值（defenseRaw ≥ styleMin）就优先补厚防守，否则按胜率优先。
        var minStyle = style.styleMin || 200;
        var styleBest = pool.slice().sort(function (a, b) {
          if (b.defenseRaw !== a.defenseRaw) return b.defenseRaw - a.defenseRaw;
          return b.win - a.win;
        })[0];
        var styleBestVal = styleBest ? styleBest.defenseRaw : 0;
        if (styleBest && styleBestVal >= minStyle) {
          ultraChosen = styleBest;
        } else {
          var byWinPool = pool.slice().sort(function (a, b) {
            if (b.win !== a.win) return b.win - a.win;
            return b.defenseRaw - a.defenseRaw;
          });
          ultraChosen = byWinPool[0] || byWinAll[0];
        }
      }
    }
  }
  var maxWin = -1;
  for (var r0 = 0; r0 < results.length; r0++) maxWin = Math.max(maxWin, results[r0].win);
  var eligible = results.filter(function (r) { return maxWin - r.win <= style.tolerance; });
  if (!eligible.length) eligible = results;
  eligible.sort(function (a, b) {
    if (a.primary !== b.primary) return a.primary ? -1 : 1;
    if (b.win !== a.win) return b.win - a.win;
    return b.score - a.score;
  });
  var chosen = ultraChosen;
  if (!chosen) chosen = eligible[0];
  // 【人机降档 2500 / 2800】引擎仍是满强度 Rapfi，只在 multiPV 真实候选里做「有限损失」取舍：
  // 以 slipRate 概率改走胜率损失 ≤ slipLoss 的次优候选；损失超过 slipLoss 的候选一律不选。
  // 超保守/超激进档位本身已是完整风格取舍，不再叠加 slip 随机，避免把风格特色冲掉。
  if (!ultra && opts.slipRate > 0 && Math.random() < opts.slipRate) {
    var byWin = results.slice().sort(function (a, b) { return b.win - a.win; });
    var bestRes = byWin[0];
    var slipAlts = byWin.slice(1).filter(function (r) { return bestRes.win - r.win <= opts.slipLoss; });
    if (slipAlts.length) chosen = slipAlts[Math.floor(Math.random() * slipAlts.length)];
  }
  self.postMessage({
    evt: 'ai-done', token: token, move: { x: chosen.x, y: chosen.y },
    win: chosen.win, score: chosen.score, style: styleKey,
    primary: multi.best, candidates: results, complexity: obvious.label, budgetMs: formalBudget,
    eval: multi.eval, nodes: multi.nodes, depth: multi.depth,
    seldepth: multi.seldepth, nps: multi.nps, watchdog: multi.watchdog,
    elapsed: Date.now() - started
  });
}

// 开局指南没有记载这一分支的 a 打点时，用引擎自己在同一搜索深度上
// 给出真正的候选点；绝不拿天元周围的随机空点冒充定式候选。
var AI_TRANSFORMS = [
  function (x, y) { return [x, y]; },
  function (x, y) { return [y, 14 - x]; },
  function (x, y) { return [14 - x, 14 - y]; },
  function (x, y) { return [14 - y, x]; },
  function (x, y) { return [14 - x, y]; },
  function (x, y) { return [x, 14 - y]; },
  function (x, y) { return [y, x]; },
  function (x, y) { return [14 - y, 14 - x]; }
];
function aiPointSignature(board, x, y, color) {
  var b = board.slice();
  b[y * AI_N + x] = color;
  var best = '';
  for (var t = 0; t < AI_TRANSFORMS.length; t++) {
    var s = '';
    for (var yy = 0; yy < AI_N; yy++) for (var xx = 0; xx < AI_N; xx++) {
      var p = AI_TRANSFORMS[t](xx, yy), v = b[p[1] * AI_N + p[0]];
      s += v === 1 ? '1' : (v === 2 ? '2' : '.');
    }
    if (!best || s < best) best = s;
  }
  return best;
}
async function aiCandidateSearch(token, moves, budgetMs, ruleId, rawOptions, count, aiColor, banned, watchdogMs) {
  if (!booted) { self.postMessage({ evt: 'ai-candidates-fail', token: token, message: '引擎尚未就绪' }); return; }
  if (token !== scanToken) return;
  var opts = applySetup(ruleId, rawOptions, rawOptions && rawOptions.reset) || normalizeOptions(rawOptions);
  // v315：时间限制由 aiSearchMulti -> applyLimits -> applyTimeControl 统一下发，不再手写 TIMEOUT_MATCH 6000000。
  var board = aiBoardFromMoves(moves);
  var ban = Object.create(null);
  for (var i = 0; i < (banned || []).length; i++) ban[banned[i].x + ',' + banned[i].y] = 1;
  var res;
  try {
    res = await aiSearchMulti(moves, budgetMs, Math.max(count * 2, 8), opts, watchdogMs);
  } catch (e) {
    self.postMessage({ evt: 'ai-candidates-fail', token: token, message: '候选搜索失败' });
    return;
  }
  if (token !== scanToken) return;
  var seen = Object.create(null), out = [];
  var raw = (res.cands || []).slice().sort(function (a, b) {
    var wa = a.win === null || a.win === undefined ? -1 : a.win;
    var wb = b.win === null || b.win === undefined ? -1 : b.win;
    return wb - wa;
  });
  if (res.best && !raw.some(function (c) { return c.best && c.best.x === res.best.x && c.best.y === res.best.y; })) {
    raw.unshift({ best: res.best, win: res.win });
  }
  for (var k = 0; k < raw.length && out.length < count; k++) {
    var c = raw[k];
    if (!c || !c.best) continue;
    var x = c.best.x, y = c.best.y, key = x + ',' + y;
    if (ban[key] || seen[key] || aiAt(board, x, y) !== 0) continue;
    // 引擎在连珠规则下不会输出黑方禁手点；这里再做一次对称去重。
    var sig = aiPointSignature(board, x, y, aiColor === 2 ? 2 : 1);
    if (seen['sig' + sig]) continue;
    seen[key] = 1; seen['sig' + sig] = 1;
    out.push({ x: x, y: y, win: c.win === null || c.win === undefined ? null : +c.win.toFixed(4) });
  }
  if (out.length < count) {
    var extra = aiCandidates(board, moves, aiColor, res.best, banned || [], count);
    for (var j = 0; j < extra.length && out.length < count; j++) {
      var e = extra[j], ek = e.x + ',' + e.y;
      if (ban[ek] || seen[ek] || aiAt(board, e.x, e.y) !== 0) continue;
      var es = aiPointSignature(board, e.x, e.y, aiColor === 2 ? 2 : 1);
      if (seen['sig' + es]) continue;
      seen[ek] = 1; seen['sig' + es] = 1;
      out.push({ x: e.x, y: e.y, win: null });
    }
  }
  if (!out.length) { self.postMessage({ evt: 'ai-candidates-fail', token: token, message: '引擎未返回可用候选' }); return; }
  self.postMessage({ evt: 'ai-candidates-done', token: token, points: out, eval: res.eval, nodes: res.nodes, depth: res.depth });
}

// 规则终局：统计落子方向的连续同色子数；连珠黑方长连不算胜（由主线程按禁手判负）。
function countDirection(board, x, y, color, dx, dy) {
  var n = 1, k = 1;
  while (true) {
    var nx = x + dx * k, ny = y + dy * k;
    if (nx < 0 || ny < 0 || nx >= 15 || ny >= 15 || board[ny * 15 + nx] !== color) break;
    n++; k++;
  }
  k = 1;
  while (true) {
    var px = x - dx * k, py = y - dy * k;
    if (px < 0 || py < 0 || px >= 15 || py >= 15 || board[py * 15 + px] !== color) break;
    n++; k++;
  }
  return n;
}
// v19 审计修复：与主线程 gomoku.js winResult 完全同一口径，杜绝 Swap2/标准规则
// 「长连不胜」被误判成胜利。Rapfi 规则号：0 自由 / 1 Swap2 长连不胜 / 4 连珠黑禁手 / 5 自由一手交换。
//   - freestyle(0) / oneswap(5)：黑白长连都算胜；
//   - swap2(1)：黑白都必须恰好五；
//   - renju(4)：黑恰好五（长连是禁手，由主线程判负），白长连可胜。
// 注意：这只是 worker 提前停搜的近似；最终权威仍是主线程 G.winResult + forbiddenMove，
// 由主线程通过 options.authoritativeTerminal 下发，worker 一旦收到就以其为准。
function makesFive(board, x, y, color, ruleId) {
  var rid = Number(ruleId);
  var exactOnly = (rid === 1) || (rid !== 0 && rid !== 5 && color === 1);
  var dirs = [[1, 0], [0, 1], [1, 1], [1, -1]];
  for (var d = 0; d < dirs.length; d++) {
    var n = countDirection(board, x, y, color, dirs[d][0], dirs[d][1]);
    if (exactOnly ? n === 5 : n >= 5) return true;
  }
  return false;
}

async function scan(token, moves, budgetMs, ruleId, skipOpening, rawOptions, startPly, watchdogMs, endPly, shard, shardCount) {
  if (!booted) { self.postMessage({ evt: 'scanfail', token: token, message: '引擎尚未就绪' }); return; }
  if (token !== scanToken) return;
  lastHashAllocKb = 0;
  var requested = normalizeOptions(rawOptions);
  // 节点预算来自档位配置；只有纯节点档的 0 才回退到按局时换算。
  // 复盘·最强的自定义秒数走纯时间截止，节点必须保持 0（不限），否则强机会在
  // 2M 节点处约 2 秒提前结束，用户设定的 30 秒根本跑不满。
  var fixedNodes = requested.nodesCap > 0
    ? requested.nodesCap
    : (requested.cutoff === 'nodes' ? Math.max(20000, Math.round(budgetMs * 50)) : 0);
  var safetyMs = clampInt(watchdogMs, 500, 1800000, Math.max(1200, Math.round(budgetMs * 1.5)));
  var fullBudgetMs = requested.cutoff === 'nodes' ? 0 : (requested.movetimeMs || budgetMs || 0);
  var waitFullBudget = fullBudgetMs > 0;
  var scanOptions = {
    caution: requested.caution, threads: requested.threads, hashMb: requested.hashMb,
    cutoff: requested.cutoff, nodesCap: fixedNodes, movetimeMs: requested.movetimeMs,
    ttClear: requested.ttClear, watchdogMs: safetyMs, strength: requested.strength,
    deepAnalysis: requested.deepAnalysis
  };
  var deterministic = requested.cutoff === 'nodes' && requested.threads === 1
    && requested.ttClear === 'move' && fixedNodes > 0;
  var watchdogHits = 0;
  // 分片模式（显式 endPly）里每个 worker 虽是新实例，但 boot 时按 ruleId=1 做过 setup；
  // 强制重置保证规则/哈希按本片参数生效，绝不继承 boot 的口径。
  var hasEndPly = endPly !== undefined && endPly !== null && Number(endPly) > 0;
  var isShard = hasEndPly;
  applySetup(ruleId, scanOptions, isShard || clampInt(startPly, 1, moves.length, 1) <= 1);
  // 只有连珠规则（Rapfi ruleId=4）才跳过开局前 5 手的胜率统计
  var skip = !!skipOpening && Number(ruleId) === 4;
  var rows = [];
  var total = moves.length;
  // v319：删除「判出必胜/必败或和棋后自动切 150ms/30K 节点收尾」的 fastMode。
  // 30 秒档下后盘只剩浅层搜索，杀棋会被浅评反复翻转，是「后盘完全乱分析」的主因。
  var boardArr = new Array(225).fill(0);
  var terminalPly = 0, terminalWinner = null;
  // ★ v19：权威终局由主线程用 G.winResult + forbiddenMove 判定后下发（options.authoritativeTerminal）。
  // worker 自带的 makesFive 只是近似，无法识别禁手/长连不胜；一旦主线程给了权威终局，
  // 就完全以其为准并从该手起停止搜索，杜绝「三三禁手后继续搜索、胜率曲线混入非法局面」。
  var authTerminal = rawOptions && rawOptions.authoritativeTerminal;
  if (authTerminal && Number(authTerminal.ply) > 0 && Number(authTerminal.ply) <= total) {
    terminalPly = Number(authTerminal.ply);
    terminalWinner = authTerminal.winner || '规则终局';
  }
  // 断点续算：主线程保留已完成的手，只把未完成区间交给 worker。
  // 这里先把已完成的手摆回内部棋盘；没有权威终局时才用 makesFive 兜底检测。
  var begin = clampInt(startPly, 1, total, 1);
  // 多 Worker 分片：只算 [begin, finish]，缺省仍到末尾（单线程/断点续算路径完全不变）。
  // 单 worker 整局扫描不会传 endPly（handleMessage 会归一到 0），
  // 旧写法把 0 当成合法数字 clamp 成 begin，导致每次只扫到起始手：
  // 连珠前 5 手被跳过时整局 0 手真实引擎计算，0.1 秒就“完成”。
  var finish = hasEndPly ? clampInt(endPly, begin, total, total) : total;
  for (var p = 1; p < begin; p++) {
    var pm = moves[p - 1], pc = colorOfPly(p);
    boardArr[pm.y * 15 + pm.x] = pc;
    if (!authTerminal && !terminalPly && makesFive(boardArr, pm.x, pm.y, pc, Number(ruleId))) {
      terminalPly = p;
      terminalWinner = pc === 1 ? '黑胜' : '白胜';
    }
  }
  // v315：每手时间限制统一由 applyLimits -> applyTimeControl 下发（TIMEOUT_MATCH 0 + Turn-only），
  // 不再手写 TIMEOUT_MATCH 6000000（绕过缓存会污染后续拆棋无限分析）；单手卡死仍由主线程 watchdog 兜底。
  for (var i = begin; i <= finish; i++) {
    if (token !== scanToken) return;
    // 连珠定式前 5 手不进入胜率统计，也不浪费引擎时间逐手搜索。
    // 直接生成占位行让主线程立即摆出棋盘，并从第 6 手开始真正的洞察。
    if (skip && i <= 4) {
      var openingRow = {
        ply: i,
        color: colorOfPly(i),
        side: (i % 2 === 0) ? 1 : 2,
        opening: true,
        counted: false,
        blackWin: null,
        sideWin: null,
        eval: '',
        score: null,
        mate: null,
        depth: 0,
        nodes: 0,
        pv: [],
        best: null,
        protocolVersion: 4,
        diag: { board: '连珠定式前 4 手，已直接摆出', raw: [] }
      };
      rows.push(openingRow);
      self.postMessage({ evt: 'scan-progress', token: token, done: i, total: total, row: openingRow, opening: true });
      continue;
    }
    var mvNow = moves[i - 1], colorNow = colorOfPly(i);
    boardArr[mvNow.y * 15 + mvNow.x] = colorNow;
    if (!authTerminal && !terminalPly && makesFive(boardArr, mvNow.x, mvNow.y, colorNow, Number(ruleId))) {
      terminalPly = i;
      terminalWinner = colorNow === 1 ? '黑胜' : '白胜';
    }
    // 注意：terminalPly 表示「终局发生在第几手」，只要它还没到，本手仍要正常搜索。
    // 旧实现写成 if (terminalPly)，从第 1 手起就被当成终局后手，整局 0 次引擎计算。
    if (terminalPly && i >= terminalPly) {
      var terminalRow = {
        ply: i,
        color: colorOfPly(i),
        side: (i % 2 === 0) ? 1 : 2,
        opening: false,
        counted: false,
        terminal: terminalPly === i,
        postTerminal: terminalPly < i,
        winner: terminalPly === i ? terminalWinner : null,
        blackWin: null,
        sideWin: null,
        eval: '',
        score: null,
        mate: null,
        depth: 0,
        nodes: 0,
        pv: [],
        best: null,
        protocolVersion: 4,
        diag: { board: '规则终局' + (terminalPly === i ? '（' + terminalWinner + '）' : '后手数'), raw: [] }
      };
      rows.push(terminalRow);
      self.postMessage({ evt: 'scan-progress', token: token, done: i, total: total, row: terminalRow, terminal: terminalPly === i });
      continue;
    }
    // v319：上一手若被 STOP 截断仍忙，先等空闲再清缓冲，避免残留块污染本手。
    if (engineBusy) {
      try { cmd('STOP'); } catch (eIdle0) {}
      await waitEngineIdle(1500);
      if (token !== scanToken) return;
    }
    clearLines();
    var moveOpts = scanOptions;
    // 可复现档每手清哈希；复盘最强/快速预览整局保留置换表以多换 1–2 层深度。
    if (moveOpts.ttClear === 'move') cmd('YXHASHCLEAR');
    applyLimits(moveOpts);
    // 评级必须用「落子前同一轮搜索」的候选胜率。旧实现只取单 best，
    // 再把上一手行胜率当一选、下一手行胜率当实战，跨局面重新搜索会把
    // 引擎推荐手自己判成 100% 损失（报告里第 28/29/32/38/39 手）。
    var board = buildYxboard(moves.slice(0, i));
    cmd(board);
    cmd('YXNBEST 8');
    var moveFullBudget = moveOpts.cutoff === 'nodes' ? 0 : (moveOpts.movetimeMs || fullBudgetMs || 0);
    var moveWaitFull = moveFullBudget > 0;
    var moveWatchdog = safetyMs;
    var moveTimeout = moveWaitFull
      ? (fullBudgetMs + 800)
      : (moveWatchdog + 1200);
    var best = await waitForMove(moveTimeout, true, moveWatchdog, moveWaitFull);
    if (token !== scanToken) return;
    // v319：超时/看门狗发出 STOP 后，等引擎空闲并把 STOP 后的最终输出纳入本手评估，
    // 防止上一搜索尾块留到下一手才被解析。
    if (engineBusy) {
      try { cmd('STOP'); } catch (eIdle1) {}
      await waitEngineIdle(1500);
      if (token !== scanToken) return;
    }
    // ★ v19：正常的时间档到期、看门狗安全截断是两件事。waitForMove 现在只在
    // 真正的安全计时器触发时才置 lastWatchdogFired；这里保留计数用于状态欄说明。
    if (lastWatchdogFired) watchdogHits++;
    // 每个候选的 win 都是本局面行棋方视角、同一轮同一深度，可直接互相比。
    // 候选对象整份携带自己的 eval/score/mate/depth/seldepth/nodes/nps/pv。
    var parsedCands = parseMultiPV();
    var scanCands = parsedCands.filter(function (c) { return c && c.best && c.win !== null; })
      .map(function (c) {
        return { idx: c.idx, x: c.best.x, y: c.best.y, win: c.win, pv: c.pv || [],
          eval: c.eval || '', score: c.score, mate: c.mate,
          depth: c.depth || 0, seldepth: c.seldepth || 0, nodes: c.nodes || 0, nps: c.nps || 0 };
      });

    // 诊断：收集本手 BOARD 命令与原始评估输出，供页面排查"引擎看到的局面"。
    var diagBlock = currentBlock();
    var diag = {
      board: board.slice(0, 120) + (board.length > 120 ? '…' : ''),
      raw: lines.slice(-8)
    };
    // v319：节点/速度取引擎全局统计（INFO TOTALNODES / TOTALTIME / SPEED）。
    // 旧实现取 INFO NODES，它是单个 multiPV 候选子树的节点数（常仅几百~两万），
    // 造成「速度 838K/s、节点 18K」「很多手只有十几节点」的假数据。
    var globalNodes = parseInt(lastInfo('TOTALNODES'), 10);
    if (!isFinite(globalNodes) || globalNodes < 0) globalNodes = 0;
    var globalTime = parseInt(lastInfo('TOTALTIME'), 10);
    if (!isFinite(globalTime) || globalTime < 0) globalTime = 0;
    var globalSpeed = parseInt(lastInfo('SPEED'), 10);
    if (!isFinite(globalSpeed) || globalSpeed < 0) globalSpeed = 0;

    // ★★ v19 核心：best / win / eval / depth / nodes / pv 全部来自同一主候选。
    // 旧实现把「独立 best 坐标 + 最后 PV 块的 WINRATE + idx0 的 pv」拼在一起，
    // 三者可能属于不同候选，导致「H7 一选却配 I7 的 PV、胜率还对不上」。
    // 兜底：引擎没给 multiPV（如某些定式局面）时，才回退到 currentBlock 聚合值。
    var primary = pickPrimaryCandidate(parsedCands, best);
    var block = currentBlock();
    var rawWin, evalText, evalScore, evalMate, depth, seldepth, nodes, nps, pv, primarySource;
    if (primary) {
      rawWin = primary.win;
      evalText = primary.eval || '';
      evalScore = primary.score;
      evalMate = primary.mate;
      depth = primary.depth || 0;
      seldepth = primary.seldepth || 0;
      nodes = primary.nodes || 0;
      nps = primary.nps || 0;
      pv = (primary.pv || []).slice();
      best = primary.best; // 独立坐标行与候选一致，显式收敛到主候选，确保 row.best === row.pv[0]
      primarySource = 'multipv';
    } else {
      var winText = blockInfo('WINRATE', block);
      rawWin = parseFloat(winText);
      evalText = blockInfo('EVAL', block) || '';
      evalScore = null; evalMate = null;
      var em = /^([+-]?)M(\d+)$/.exec(evalText.replace(/\s/g, ''));
      if (em) evalMate = (em[1] === '-' ? -1 : 1) * parseInt(em[2], 10);
      else { var evNum = parseFloat(evalText); if (isFinite(evNum)) evalScore = evNum; }
      depth = parseInt(blockInfo('DEPTH', block), 10) || 0;
      seldepth = parseInt(blockInfo('SELDEPTH', block), 10) || 0;
      nodes = parseInt(blockInfo('TOTALNODES', block) || blockInfo('NODES', block), 10) || 0;
      nps = parseInt(blockInfo('SPEED', block), 10) || 0;
      pv = [];
      var pvText = blockInfo('BESTLINE', block) || '';
      var re0 = /(\d+),(\d+)/g, mm0;
      while ((mm0 = re0.exec(pvText)) !== null) pv.push({ x: parseInt(mm0[2], 10), y: parseInt(mm0[1], 10) }); // C4 swap
      if (!best && pv.length) best = pv[0];
      primarySource = 'block';
    }
    var hasWin = isFinite(rawWin);
    // ★ v22：胜率的唯一来源是本轮 WINRATE（hasWin），EVAL 只是给人看的分数文本。
    // 旧写法 hasEvalData = hasWin && (evalText !== '') 会在引擎给出 WINRATE、
    // 但 EVAL 行缺失或被 parseMultiPV 分到别的迭代块时，把 blackWin/sideWin 全置 null，
    // 用户看到的就是「胜率一出来又没了 / 逐手全 —」。waitForMove 已用 hasCompleteSearch
    // 保证结算时搜索完整，无需再用 EVAL 文本当有效性门槛；拿不到 WINRATE 仍保持 null，
    // 绝不伪造 50%。
    var hasEvalData = hasWin;
    if (!hasWin) rawWin = 0.5;
    var hashMb = lastHashAllocKb ? Math.round(lastHashAllocKb / 1024) : scanOptions.hashMb;
    // 主候选一致性硬约束（审计要求）：primary.pv[0] 必须等于 best；
    // 若候选给了 PV 但首点与 best 冲突，以主候选为准覆盖 best，绝不各取一份。
    if (primary && pv.length) best = pv[0];

    // ★ 视角换算（实测确认）：Rapfi 的 INFO WINRATE 是「当前行棋方视角」。
    //   证据：黑先手交替落子的均势局面，走完奇数手(轮白)时 WINRATE≈0.05、
    //   走完偶数手(轮黑)时 WINRATE≈0.96 —— 原始值随行棋方翻转。
    //   若直接把 rawWin 当黑方胜率透传，黑方曲线就会变成 5%→96%→6%→100% 的锯齿。
    //   注意：EVAL/score/mate 沿用原有口径供评级事件层使用，此处不改动。
    //   正确做法：rawWin 是行棋方胜率(sideWin)，黑方胜率需按行棋方是否黑来换算。
    var sideToMove = (i % 2 === 0) ? 1 : 2; // 走完 i 手后，轮到黑(1)或白(2)
    var sideWin = Math.max(0, Math.min(1, rawWin));
    var blackWin = (sideToMove === 1) ? sideWin : 1 - sideWin;
    var opening = skip && i <= 5;
    // v87：第 5 手仍需保持 opening（定式占位、不计分、不显示胜率），但必须保留真实
    // 引擎评估与候选，供主线程用它评估第 6 手（落子前局面）并计入开局阶段。
    var openingPlaceholder = opening && i < 5;

    var displayNodes = globalNodes > 0 ? globalNodes : (nodes || 0);
    var displaySpeed = globalSpeed > 0 ? globalSpeed : (globalNodes > 0 && globalTime > 0 ? Math.round(globalNodes / globalTime * 1000) : (nps || 0));
    rows.push({
      ply: i,
      color: colorOfPly(i),
      side: sideToMove,
      opening: opening,
      counted: !opening,
      blackWin: (!hasEvalData || openingPlaceholder) ? null : +blackWin.toFixed(4),
      sideWin: (!hasEvalData || openingPlaceholder) ? null : +sideWin.toFixed(4),
      eval: evalText,
      score: evalScore,
      mate: evalMate,
      depth: depth,
      seldepth: seldepth,
      nodes: displayNodes,
      nps: displaySpeed,
      timeMs: globalTime || 0,
      candidateNodes: nodes || 0,
      hashMb: hashMb,
      watchdog: lastWatchdogFired,
      primarySource: primarySource,
      pv: pv,
      cands: scanCands,
      best: best,
      protocolVersion: 4,
      diag: diag
    });
    self.postMessage({ evt: 'scan-progress', token: token, done: i, total: total, row: rows[rows.length - 1] });
    // v319：不再因单行接近 0%/100% 就自动降档；剩余手数一律按用户设定预算完整搜索。
  }
  self.postMessage({ evt: 'scan-done', token: token, rows: rows, skipOpening: skip, protocolVersion: 4,
    startPly: begin, endPly: finish, shard: shard || 0, shardCount: shardCount || 1,
    deterministic: deterministic, threads: scanOptions.threads,
    cutoff: scanOptions.cutoff, movetimeMs: scanOptions.movetimeMs,
    nodesCap: fixedNodes, watchdogHits: watchdogHits,
    terminalPly: terminalPly, terminalWinner: terminalWinner,
    hashAllocMb: lastHashAllocKb ? Math.round(lastHashAllocKb / 1024) : 0 });
}

// 把 worker 内部异常转成消息发回主线程：过去任何未捕获异常都会让 worker 静默死掉，
// 主线程只看到「进度 0/N 卡住」或「分析线程发生错误」，完全定位不到根因。
function reportFault(evt, token, err) {
  var detail = '';
  try { detail = String((err && (err.stack || err.message)) || err || '未知错误'); }
  catch (e) { detail = '未知错误'; }
  self.postMessage({ evt: evt, token: token, message: detail.slice(0, 800) });
}
function qjWorkerMessage(e) {
  var msg = e.data || {};
  // ★ 根因修复：真实 Worker 中 self.onmessage 与 addEventListener('message') 是
  // 同一目标上的两个监听器，同一条消息会分别触发一次（同一个 MessageEvent 实例）。
  // 不去重就会把每条命令执行两遍：scan 变成两轮并发搜索，第二轮拿不到 WINRATE，
  // 于是每手「先出胜率 1 秒内又被空壳行覆盖」，最后 scan-done 也可能用空 rows 覆盖全部结果。
  if (qjHandledEvents && e && typeof e === 'object') {
    if (qjHandledEvents.has(e)) return;
    qjHandledEvents.add(e);
  }
  // pthread 引擎会接管 self.onmessage 处理 zb:* 消息；我们的业务命令走
  // addEventListener 注册的独立监听器，两者互不覆盖。
  try { handleMessage(msg); }
  catch (err) { reportFault('workerfault', msg && msg.token, err); }
}
if (typeof self.addEventListener === 'function') self.addEventListener('message', qjWorkerMessage);
// 测试与旧环境仍直接调用 self.onmessage；引擎导入后它会换成 pthread 处理器。
self.onmessage = qjWorkerMessage;
function handleMessage(msg) {
  if (msg.cmd === 'boot') { boot(msg); return; }
  if (msg.cmd === 'scan') {
    var scanKey = String(msg.token || 0) + '|' + clampInt(msg.startPly, 1, (msg.moves || []).length, 1) + '|' + (msg.shard || 0);
    if (scanInflightKey === scanKey) return;
    scanInflightKey = scanKey;
    var myToken = msg.token || (++scanToken);
    var budget = clampInt(msg.budgetMs, 100, 600000, 5000);
    var rule = msg.ruleId === undefined || msg.ruleId === null ? 0 : Number(msg.ruleId);
    runBusinessWhenIdle(function () {
      bizInflight++;
      scanToken = myToken;
      Promise.resolve(scan(myToken, msg.moves || [], budget, rule, !!msg.skipOpening, msg.options,
        clampInt(msg.startPly, 1, (msg.moves || []).length, 1), clampInt(msg.watchdogMs, 500, 1800000, 15000),
        msg.endPly == null ? null : Number(msg.endPly), Number(msg.shard) || 0, Number(msg.shardCount) || 1))
        .catch(function (err) { reportFault('scanfault', myToken, err); })
        .then(function () {
          bizInflight = Math.max(0, bizInflight - 1);
          if (scanInflightKey === scanKey) scanInflightKey = '';
        });
    });
    return;
  }
  if (msg.cmd === 'ai' && (msg.purpose === 'puzzle-opponent' || msg.purpose === 'puzzle-hint')) {
    runBusinessWhenIdle(function () {
      bizInflight++;
      Promise.resolve(puzzleReply(msg.token, msg.moves || [], msg.aiColor, msg.banned || [], msg.ruleId, msg.budgetMs))
        .catch(function (err) { reportFault('puzzlefault', msg.token, err); })
        .then(function () { bizInflight = Math.max(0, bizInflight - 1); });
    });
    return;
  }
  if (msg.cmd === 'ai') {
    var AIbudget = clampInt(msg.budgetMs, 200, 20000, 1500);
    var AIrule = msg.ruleId === undefined || msg.ruleId === null ? 0 : Number(msg.ruleId);
    runBusinessWhenIdle(function () {
      bizInflight++;
      var ait = msg.token || (++scanToken);
      scanToken = ait;
      Promise.resolve(aiMove(ait, msg.moves || [], AIbudget, AIrule, msg.options, msg.style, msg.aiColor,
        msg.banned || [], clampInt(msg.candCount, 1, 10, 5), clampInt(msg.watchdogMs, 500, 1800000, 15000)))
        .catch(function (err) { reportFault('aifault', ait, err); })
        .then(function () { bizInflight = Math.max(0, bizInflight - 1); });
    });
    return;
  }
  if (msg.cmd === 'ai-candidates') {
    var Cbudget = clampInt(msg.budgetMs, 400, 20000, 1600);
    var Crule = msg.ruleId === undefined || msg.ruleId === null ? 0 : Number(msg.ruleId);
    runBusinessWhenIdle(function () {
      bizInflight++;
      var ct = msg.token || (++scanToken);
      scanToken = ct;
      Promise.resolve(aiCandidateSearch(ct, msg.moves || [], Cbudget, Crule, msg.options,
        clampInt(msg.count, 1, 30, 2), msg.aiColor, msg.banned || [],
        clampInt(msg.watchdogMs, 500, 1800000, 15000)))
        .catch(function (err) { reportFault('candidatesfault', ct, err); })
        .then(function () { bizInflight = Math.max(0, bizInflight - 1); });
    });
    return;
  }
  if (msg.cmd === 'analyze') { analyzeStart(msg); return; }
  if (msg.cmd === 'analyze-stop') { analyzeStop(msg); return; }
  if (msg.cmd === 'analyze-scan') { analyzeScan(msg); return; }
  if (msg.cmd === 'halt') {
    if (scanJob && !scanJob.done) cancelScanJob();
    anClearPending();
    anCancelAndCloseSession(false);
    scanToken++;
    scanInflightKey = '';
    if (ENGINE_MULTI && engineBusy) anRequestIdle(1500);
    else { anEngineDirty = false; engineBusy = false; try { cmd('STOP'); } catch (e) {} }
    return;
  }
}
} // end of non-pthread controller branch
