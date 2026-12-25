/* 棋间 · 棋局洞察引擎线程
 * 基于开源 Rapfi WASM（Gomocup 协议），在 Web Worker 中逐手评估局面。
 * 使用多线程 pthread 版引擎（需站点提供 COOP/COEP + SharedArrayBuffer）。
 * 与桌面复盘器相互独立：这里使用自己的消息协议与结果结构。
 *
 * 引擎来源（v291 起全部接入点统一替换）：
 *   Rapfi 0.44.1 WebAssembly 调试构建（single / multi simd128 + 统一 40MB NNUE 权重）
 *   由 Meter-Gomoku 网页版专门调试提供：
 *   https://github.com/xiaoxu4452/Meter-Gomoku/tree/main/calc/engine
 *   上游开源项目 Rapfi（作者 dhbloo，GPLv3）：https://github.com/dhbloo/rapfi
 */

var QJ_WORKER_VERSION = 92; // v302: 默认候选范围回到本地 Meter 的 square3_line4(3)，支持 INFO DEEP_ANALYSIS

// Emscripten pthread 子工作线程会以 name="em-pthread" 加载本脚本。
// 此时只需加载引擎脚本，其末尾的 `isPthread && Rapfi()` 会自动接管线程，
// 绝不能继续执行下面的控制逻辑（否则 self.onmessage 会覆盖引擎的消息处理器）。
if (self.name === 'em-pthread') {
  // 子线程上下文不经过下方函数声明的初始化，必须内联构造 URL（含 sharecode）。
  var _eu = new URL('./engine/rapfi-multi-464-simd128.js', self.location.href);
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

// ===== 拆棋分析会话（#/analysis）=====
// 与逐手 scan / 人机 ai 完全独立：分析是「无限搜索 + 实时推帧」，
// 用户可随时摆子/停手。会话状态只在 analyze 命令下激活，其余命令不受影响。
var anSession = null; // { token, mode, active, startedAt, lastEmit, movetimeMs }
var AN_EMIT_MS = 220; // 实时推帧节流间隔
// 单线程 Rapfi WASM 的 YXNBEST 会同步阻塞 worker 事件循环；无限分析拆成短段，
// 每段结束后立刻让出事件循环处理落子/停止/新分析命令（旧值 8000ms 导致每下一手要等上好几秒）。
var AN_CHUNK_MS = 300;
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
    return 'https://cdn.jsdelivr.net/gh/' + m[1] + '/' + parts[0] + '@main/engine/' + file + '?v=' + encodeURIComponent(ENGINE_SCRIPT_CACHE_VER);
  } catch (e) { return fallback; }
}
// 下载候选源：jsDelivr 主站 + fastly/gcore 镜像 + 原站兜底（去重）。
// 注意 jsDelivr 单文件上限 20MB：多线程 38MB 权重必须拆成 .p1/.p2/.p3 分发，
// 否则 jsDelivr 直接 403、只能落到很慢的 GitHub Pages 原站。
function assetUrlCandidates(file) {
  var primary = assetDownloadUrl(file);
  var list = [primary];
  if (/^https:\/\/cdn\.jsdelivr\.net\//.test(primary)) {
    list.push(primary.replace('//cdn.jsdelivr.net/', '//fastly.jsdelivr.net/'));
    list.push(primary.replace('//cdn.jsdelivr.net/', '//gcore.jsdelivr.net/'));
  }
  list.push(assetUrl(file));
  return list.filter(function (u, i, a) { return a.indexOf(u) === i; });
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
var ENGINE_MULTI = false;
var ENGINE_SCRIPT = 'rapfi-single-464-simd128.js';
var ASSET_VERSION = 'rapfi464-20261224-1';
var CHUNK_BYTES = 2 * 1024 * 1024;
var ASSETS = null;
function chooseEngine(multi) {
  var isolated = (typeof crossOriginIsolated !== 'undefined' && crossOriginIsolated) &&
    (typeof SharedArrayBuffer !== 'undefined');
  ENGINE_MULTI = !!multi && !!isolated;
  // 使用最新上游 Meter-Gomoku Rapfi 0.44.1 源码 + 本轮 WASM NNUE SIMD/多线程优化构建（-464-）。
  // single / multi 共用同一份 40MB 权重（rapfi-464.data）。
  // 权重在仓库里拆成 3 个 <20MB 的分段（jsDelivr 单文件上限 20MB），下载后拼回并做 SHA-256。
  ENGINE_SCRIPT = ENGINE_MULTI ? 'rapfi-multi-464-simd128.js' : 'rapfi-single-464-simd128.js';
  ASSET_VERSION = 'rapfi464-20261224-1';
  var DATA_464 = {
    file: 'rapfi-464.data',
    size: 40264098,
    parts: [
      { file: 'rapfi-464.data.p1', size: 13500000 },
      { file: 'rapfi-464.data.p2', size: 13500000 },
      { file: 'rapfi-464.data.p3', size: 13264098 }
    ],
    sha256: 'dfa9f49a9dfdad94aea0f913089a21a85acbf36c63981704c16e6457ae6c72fe'
  };
  ASSETS = ENGINE_MULTI ? {
    data: DATA_464,
    wasm: {
      file: 'rapfi-multi-464-simd128.wasm',
      size: 1179123,
      sha256: '0c95d4c708ab4274fbf2adce1e4989ebf9ed066c4c6d333763dca4340bb9a495'
    }
  } : {
    data: DATA_464,
    wasm: {
      file: 'rapfi-single-464-simd128.wasm',
      size: 1195515,
      sha256: '972ee5d2fb3d83978763744d3984c9d9c56663ebc72b4a7a0d7825f45f34f4c3'
    }
  };
}
chooseEngine(false); // 默认单线程；boot 消息到达时按用户设置覆盖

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

function sha256(buffer) {
  if (!self.crypto || !self.crypto.subtle) return Promise.resolve('');
  return self.crypto.subtle.digest('SHA-256', buffer).then(function (d) {
    var v = new Uint8Array(d), s = '';
    for (var i = 0; i < v.length; i++) s += ('0' + v[i].toString(16)).slice(-2);
    return s;
  }).catch(function () { return ''; });
}

// 从 files store 读取已完成资产；版本/大小/哈希三者全对才算命中。
function loadCachedAsset(key) {
  var meta = ASSETS[key];
  return dbGet('files', meta.file).then(function (rec) {
    if (!rec || rec.version !== ASSET_VERSION || !rec.buffer || rec.buffer.byteLength !== meta.size) return null;
    if (rec.sha256 && rec.sha256 !== meta.sha256) return null;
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
// 多段资产（多线程权重）：3 段并发从镜像下载、流式报总进度；单段 15 秒无数据即
// 中止并切换下一个镜像，避免某个慢/挂起的 CDN 拖死整个 38MB 下载。
// 多镜像测速：并发探测各下载源的前 128KB，谁先送到就用谁。
// 旧实现按固定顺序只用 jsDelivr 主域，遇到限速（实测 20~30KB/s）会一直拖，
// 不会触发「15 秒无数据」超时，38MB 权重能拖十几分钟；这里直接选最快源。
function probeFastestUrl(urls) {
  if (!urls || urls.length <= 1) return Promise.resolve(urls && urls[0] || null);
  return new Promise(function (resolve) {
    var settled = false, pending = urls.length, ctrls = [];
    function finish(u) {
      if (settled) return; settled = true;
      for (var i = 0; i < ctrls.length; i++) { try { ctrls[i].abort(); } catch (e) {} }
      resolve(u);
    }
    urls.forEach(function (url) {
      var ctl = (typeof AbortController === 'function') ? new AbortController() : null;
      if (ctl) ctrls.push(ctl);
      var done = false;
      var timer = setTimeout(function () {
        if (done) return; done = true;
        try { ctl && ctl.abort(); } catch (e) {}
        if (--pending <= 0) finish(null);
      }, 4500);
      fetch(url, { cache: 'no-store', signal: ctl ? ctl.signal : undefined }).then(function (res) {
        if (!res || !res.ok) throw new Error('HTTP ' + (res && res.status));
        if (!res.body || !res.body.getReader) return res.arrayBuffer().then(function (b) { return b.byteLength; });
        var reader = res.body.getReader(), got = 0;
        function pump() {
          return reader.read().then(function (r) {
            if (done || settled) return got;
            if (r.done) return got;
            got += r.value.byteLength;
            if (got >= 131072) return got;
            return pump();
          });
        }
        return pump();
      }).then(function (bytes) {
        clearTimeout(timer);
        if (done) return; done = true;
        if (bytes > 0) finish(url);
        else if (--pending <= 0) finish(null);
      }).catch(function () {
        clearTimeout(timer);
        if (done) return; done = true;
        if (--pending <= 0) finish(null);
      });
    });
  });
}

function downloadAssetParts(key) {
  var meta = ASSETS[key], parts = meta.parts, total = meta.size;
  var gotByPart = parts.map(function () { return 0; });
  function sumGot() {
    var s = 0;
    for (var k = 0; k < gotByPart.length; k++) s += gotByPart[k];
    return Math.min(total, s);
  }
  self.postMessage({ evt: 'asset-download', name: key, loaded: 0, total: total, resumed: 0 });
  function fetchPart(part, idx, urls) {
    var i = 0;
    function tryNext() {
      if (i >= urls.length) return Promise.reject(new Error('所有下载源均失败：' + part.file));
      var url = urls[i++];
      gotByPart[idx] = 0;
      var ctrl = (typeof AbortController === 'function') ? new AbortController() : null;
      var timer = 0;
      function arm() {
        if (!ctrl) return;
        clearTimeout(timer);
        timer = setTimeout(function () { try { ctrl.abort(); } catch (e) {} }, 15000);
      }
      arm();
      return fetch(url, { cache: 'no-store', signal: ctrl ? ctrl.signal : undefined }).then(function (res) {
        if (!res.ok) throw new Error('HTTP ' + res.status + ' ' + part.file);
        if (!res.body || !res.body.getReader) {
          return res.arrayBuffer().then(function (buf) {
            if (buf.byteLength !== part.size) throw new Error(part.file + ' 大小不符（' + buf.byteLength + '/' + part.size + '）');
            gotByPart[idx] = part.size;
            self.postMessage({ evt: 'asset-download', name: key, loaded: sumGot(), total: total, resumed: 0 });
            return buf;
          });
        }
        var reader = res.body.getReader(), chunks = [], got = 0;
        var winT = Date.now(), winB = 0;
        function pump() {
          arm();
          return reader.read().then(function (r) {
            if (r.done) {
              clearTimeout(timer);
              if (got !== part.size) throw new Error(part.file + ' 大小不符（' + got + '/' + part.size + '）');
              var out = new Uint8Array(got), off = 0;
              for (var k = 0; k < chunks.length; k++) { out.set(chunks[k], off); off += chunks[k].byteLength; }
              gotByPart[idx] = part.size;
              self.postMessage({ evt: 'asset-download', name: key, loaded: sumGot(), total: total, resumed: 0 });
              return out.buffer;
            }
            chunks.push(r.value); got += r.value.byteLength;
            if (Date.now() - winT >= 6000) {
              if (got - winB < 180 * 1024) { try { reader.cancel(); } catch (e) {} throw new Error('下载速度过慢'); }
              winT = Date.now(); winB = got;
            }
            gotByPart[idx] = Math.min(part.size, got);
            self.postMessage({ evt: 'asset-download', name: key, loaded: sumGot(), total: total, resumed: 0 });
            return pump();
          });
        }
        return pump();
      }).catch(function (e) {
        clearTimeout(timer);
        gotByPart[idx] = 0;
        self.postMessage({ evt: 'asset-retry', name: key, message: '下载源失败，切换备用：' + ((e && e.message) || e) });
        return tryNext();
      });
    }
    return tryNext();
  }
  var firstUrls = assetUrlCandidates(parts[0].file);
  return probeFastestUrl(firstUrls).then(function (best) {
    var bestIdx = best ? firstUrls.indexOf(best) : -1;
    return Promise.all(parts.map(function (part, idx) {
      var urls = assetUrlCandidates(part.file);
      if (bestIdx >= 0 && bestIdx < urls.length) {
        var chosen = urls[bestIdx];
        urls = [chosen].concat(urls.filter(function (u) { return u !== chosen; }));
      }
      return fetchPart(part, idx, urls);
    }));
  }).then(function (buffers) {
    var out = new Uint8Array(total), off = 0;
    for (var k = 0; k < buffers.length; k++) { out.set(new Uint8Array(buffers[k]), off); off += buffers[k].byteLength; }
    if (off !== total) throw new Error(meta.file + ' 分段总大小不符（' + off + '/' + total + '）');
    var buffer = out.buffer;
    self.postMessage({ evt: 'asset-verify', name: key });
    return sha256(buffer).then(function (hash) {
      if (hash && hash !== meta.sha256) throw new Error(meta.file + ' 校验失败，已丢弃损坏副本');
      return dbPut('files', meta.file, {
        version: ASSET_VERSION, buffer: buffer, sha256: hash || meta.sha256, savedAt: Date.now()
      }).catch(function () {}).then(function () { return buffer; });
    });
  });
}

function downloadAsset(key) {
  var meta = ASSETS[key];
  if (meta.parts && meta.parts.length) return downloadAssetParts(key);
  var total = meta.size;
  var nchunks = Math.ceil(total / CHUNK_BYTES);
  var buffers = new Array(nchunks);
  var resumed = 0;
  var resumedBytes = 0;
  var fullFile = null;
  // 镜像优先，原站兜底；本地/自建托管时两者相同，自动去重。
  var urls = assetUrlCandidates(meta.file);
  var bestPromise = probeFastestUrl(urls);

  function fetchOne(url) {
    return fetch(url, { cache: 'no-store' }).then(function (res) {
      if (!res.ok) throw new Error('HTTP ' + res.status + ' ' + meta.file);
      // 平台可能回压缩过的 200；content-length 只是给进度条参考，真实大小以读到的正文为准。
      if (!res.body || !res.body.getReader) return res.arrayBuffer();
      var reader = res.body.getReader(), parts = [], got = 0;
      var winT = Date.now(), winB = 0;
      function pump() {
        return reader.read().then(function (r) {
          if (r.done) {
            var out = new Uint8Array(got), off = 0;
            for (var i = 0; i < parts.length; i++) { out.set(parts[i], off); off += parts[i].byteLength; }
            return out.buffer;
          }
          parts.push(r.value);
          got += r.value.byteLength;
          if (Date.now() - winT >= 6000) {
            if (got - winB < 180 * 1024) { try { reader.cancel(); } catch (e) {} throw new Error('下载速度过慢'); }
            winT = Date.now(); winB = got;
          }
          var shown = Math.min(total, resumedBytes + Math.min(got, Math.max(0, total - resumedBytes)));
          self.postMessage({ evt: 'asset-download', name: key, loaded: shown, total: total, resumed: resumed });
          return pump();
        });
      }
      return pump();
    }).then(function (buf) {
      if (buf.byteLength !== total) throw new Error(meta.file + ' 整文件大小不符（' + buf.byteLength + '/' + total + '）');
      return buf;
    });
  }

  function fetchFull() {
    if (fullFile) return Promise.resolve(fullFile);
    return bestPromise.then(function (best) {
      var list = urls;
      if (best) {
        var chosen = urls.filter(function (u) { return u.indexOf(best.replace(/[^/]*$/, '')) === 0 || u === best; });
        // probe 返回的是实际请求 URL；按候选次序保留同一镜像为首选，其余兜底。
        list = urls.slice().sort(function (a, b) { return (a === best ? -1 : 0) - (b === best ? -1 : 0); });
      }
      var i = 0;
      function next() {
        if (i >= list.length) return Promise.reject(new Error('所有下载源均失败：' + meta.file));
        var url = list[i++];
        self.postMessage({ evt: 'asset-download', name: key, loaded: resumedBytes, total: total, resumed: resumed });
        return fetchOne(url).catch(function (e) {
          self.postMessage({ evt: 'asset-retry', name: key, message: '下载源失败，切换备用：' + ((e && e.message) || e) });
          return next();
        });
      }
      return next();
    }).then(function (buf) {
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
    return sha256(buffer).then(function (hash) {
      if (hash && hash !== meta.sha256) {
        // 副本与官方哈希不符：清掉所有块，下次从头重下。
        return dbClear('chunks').then(function () {
          throw new Error(meta.file + ' 校验失败，已丢弃损坏副本');
        });
      }
      return dbPut('files', meta.file, {
        version: ASSET_VERSION, buffer: buffer, sha256: hash || meta.sha256, savedAt: Date.now()
      }).catch(function () {}).then(function () {
        return dbClear('chunks').catch(function () {}).then(function () { return buffer; });
      });
    });
  });
}

// 同一资产最多尝试两次；缓存命中直接返回。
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
    threads: ENGINE_MULTI ? clampInt(raw.threads, 1, 16, 1) : 1,
    hashMb: clampInt(raw.hashMb, 128, 1792, 512),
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

function cmd(s) { if (engine) engine.sendCommand(s); }
// applySetup 改过此项后必须记住，否则扫描临时切到 CAUTION_FACTOR 3 后，
// 下一次普通分析会继承 3（候选范围变窄），或反之扫描继承 5（候选暴涨）。
var currentCaution = 3;
var currentDeep = 0;

// Rapfi 真正的强度开关：满强度、alphabeta、不限节点、全盘候选、关闭后台思考/数据库。
// HASH_SIZE 单位为 KiB；THREAD_NUM 为 pthread 多线程版的实际搜索线程数。
function applySetup(ruleId, rawOptions, forceReset) {
  if (!engine) return null;
  var opts = normalizeOptions(rawOptions);
  var key = setupKey(ruleId, opts);
  // 同一局内配置不变时不重发 HASH_SIZE / START：START 会清空置换表，
  // 复盘·最强与人机档都依赖相邻局面的 TT 复用换 1–2 层深度。
  // 规则/档位变化、或主线程标记新局时才强制重置。
  if (key === currentSetupKey && !forceReset) return opts;

  var rid = Number(ruleId);
  var engineRule = rid === 4 ? 4 : (rid === 1 ? 1 : 0);
  currentRule = engineRule;
  cmd('INFO RULE ' + engineRule);
  cmd('INFO SHOW_DETAIL 2');
  cmd('INFO SEARCH_TYPE alphabeta');
  cmd('INFO STRENGTH ' + opts.strength);
  cmd('INFO MAX_DEPTH 99');
  cmd('INFO PONDERING 0');
  cmd('INFO USEDATABASE 0');
  cmd('INFO CAUTION_FACTOR ' + opts.caution);
  currentCaution = opts.caution;
  cmd('INFO DEEP_ANALYSIS ' + (opts.deepAnalysis ? 1 : 0));
  currentDeep = opts.deepAnalysis ? 1 : 0;
  cmd('INFO MAX_NODE ' + opts.nodesCap);
  // 纯节点档把时间上限放到 1 小时，实际截止完全由 MAX_NODE 决定；
  // 时间档在 applyLimits() 里按每手 movetime 覆盖。
  cmd('INFO TIMEOUT_TURN 3600000');
  cmd('INFO TIME_LEFT 2147483647');
  cmd('INFO HASH_SIZE ' + (opts.hashMb * 1024));
  cmd('INFO THREAD_NUM ' + opts.threads);
  cmd('INFO SHOW_DETAIL 2');
  cmd('START 15');
  if (opts.ttClear === 'move') cmd('YXHASHCLEAR');
  lastHashAllocKb = 0;
  currentSetupKey = key;
  return opts;
}

// 每手截止条件。纯节点档不在这里下发时间，只依赖 MAX_NODE；
// 混合档同时下发 MAX_NODE 与 TIMEOUT_TURN，先到者为准。
function applyLimits(opts) {
  cmd('INFO MAX_NODE ' + opts.nodesCap);
  if (opts.cutoff !== 'nodes' && opts.movetimeMs > 0) {
    // 照抄 Meter Gomoku 复盘器：TIME_LEFT 给一个远超单手预算的极大值，
    // 让 Rapfi 的 timectl 不去按"全局剩余时间"拆分/提前收手，
    // 每手的实际截止完全由 TIMEOUT_TURN 决定。
    // 旧实现下发 TIME_LEFT=预算*4（如 10 秒档只给 40 秒全局），引擎据此在
    // 预算到达前提前结束（advanced_stop_ratio=0.9），用户设的秒数因此"无效"。
    // 探针实测：同样 TIMEOUT_TURN=1000，TIME_LEFT=6000000 比 *4 多跑 40% 时间、深 4 层。
    cmd('INFO TIMEOUT_TURN ' + Math.round(opts.movetimeMs));
    cmd('INFO TIME_LEFT 6000000');
  } else {
    cmd('INFO TIMEOUT_TURN 3600000');
    cmd('INFO TIME_LEFT 2147483647');
  }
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
      var base = 'https://cdn.jsdelivr.net/gh/' + m[1] + '/' + parts[0] + '@main/engine/' + ENGINE_SCRIPT;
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
var ENGINE_SCRIPT_CACHE_VER = '20261225-rapfi464-v302';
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

// 引擎初始化预热：START/哈希表/NNUE 权重加载和线程池首次创建都发生在第一轮搜索里，
// 旧实现 booted 后第一次分析还要白等 ~2 秒。boot 阶段先跑一轮极短搜索（64 节点），
// 确保内核真正热起来再通知主线程 booted；配合进入拆棋页后的静默预热，点击即出结果。
var bootWarmPending = false, bootWarmFinish = null, bootWarmTimer = 0;
function warmupEngine() {
  return new Promise(function (resolve) {
    if (!engine) { resolve(); return; }
    var done = false;
    function finish() {
      if (done) return; done = true;
      bootWarmPending = false; bootWarmFinish = null;
      clearTimeout(bootWarmTimer); bootWarmTimer = 0;
      resolve();
    }
    bootWarmPending = true;
    bootWarmFinish = finish;
    clearLines();
    bootWarmTimer = setTimeout(finish, 4000);
    try {
      cmd('YXBLOCKRESET');
      cmd('YXBOARD DONE');
      cmd('INFO MAX_NODE 64');
      cmd('INFO TIMEOUT_TURN 3600000');
      cmd('INFO TIME_LEFT 2147483647');
      cmd('YXNBEST 1');
    } catch (e) { finish(); }
  });
}

async function boot(bootOpts) {
  if (booted || bootFail) return;
  bootOpts = bootOpts || {};
  // 按主线程传入的设备自检结果选择引擎：multi 需要跨源隔离，否则强制 single。
  chooseEngine(!!bootOpts.multi);
  try {
    await loadEngineScript();
  } catch (e) {
    bootFail = true;
    self.postMessage({ evt: 'bootfail', message: '引擎脚本加载失败：' + (e && e.message || e) });
    return;
  }
  var dataBuf = null, wasmBuf = null;
  try {
    var assets = await Promise.all([ensureAsset('data'), ensureAsset('wasm')]);
    dataBuf = assets[0]; wasmBuf = assets[1];
    if (!wasmBuf || !WebAssembly.validate(wasmBuf)) {
      // 本机缓存的 wasm 损坏（极少见）：清掉缓存重新下载一次。
      await dbDelete('files', ASSETS.wasm.file).catch(function () {});
      wasmBuf = await ensureAsset('wasm');
      if (!wasmBuf || !WebAssembly.validate(wasmBuf)) throw new Error('WASM 文件校验失败');
    }
  } catch (e) {
    bootFail = true;
    self.postMessage({ evt: 'bootfail', message: '引擎资产下载失败：' + (e && e.message || e) });
    return;
  }
  self.Rapfi({
    arguments: [],
    // 044 版 Emscripten 运行时不再自动回退 self.location.href 作为 pthread 主脚本地址；
    // 本线程由 Blob 引导脚本 eval 起来，必须显式告知 pthread 子线程加载同一个引导脚本
    // （引导脚本里的 em-pthread 分支会 importScripts 044 multi 内核）。
    mainScriptUrlOrBlob: self.location.href,
    locateFile: function (p) {
      // 044 版脚本内部仍写着旧的默认资源名（rapfi-*-simd128.wasm/.data）；
      // 这里统一映射到本机缓存的 044 资产名，避免请求到仓库里遗留的旧版文件。
      var s = String(p || '');
      if (/\.wasm(\?|$)/.test(s)) return assetUrl(ASSETS.wasm.file);
      if (/\.data(\?|$)/.test(s)) return assetUrl(ASSETS.data.file);
      return assetUrl(s);
    },
    // ★ 关键提速：Rapfi 这版 Emscripten 构建不读取 wasmBinary，仍会自己 fetch 一次
    // rapfi-*-044-simd128.wasm（~1.2MB，GitHub Pages 在国内常要几秒到几十秒，正是
    // 「已从本机读取缓存（NNUE 权重），正在启动引擎…」久等的元凶）。这里用官方支持的
    // instantiateWasm 钩子直接把本机 IndexedDB 里已校验的 wasmBuf 交给 WebAssembly，
    // 暖启动完全不发 wasm 网络请求。
    instantiateWasm: function (imports, successCallback) {
      var fail = function (err) {
        try { self.postMessage({ evt: 'workerfault', token: 0, message: 'WASM 初始化失败：' + ((err && err.message) || err) }); } catch (e) {}
      };
      try {
        WebAssembly.instantiate(wasmBuf, imports).then(function (out) {
          try { successCallback(out.instance, out.module); } catch (e) { fail(e); }
        }, fail);
      } catch (e) { fail(e); }
      return {};
    },
    // data 走 getPreloadedPackage：把设备上缓存的完整权重直接交给引擎。
    getPreloadedPackage: function (name, size) {
      // locateFile 会给文件名追加 ?sharecode=...，这里必须忽略查询串再判断，
      // 否则本机缓存的 10MB 权重被丢弃，引擎改从 Pages 慢速重下（表现为卡在启动）。
      return /\.data(\?|$)/.test(String(name || '')) ? dataBuf : null;
    },
    // data/wasm 都来自本机缓存；pthread 子线程由引擎脚本自己派生。
    wasmBinary: new Uint8Array(wasmBuf).buffer,
    onReceiveStdout: function (line) {
      lines.push(line);
      // 扫描（YXSEARCHDEFEND）每轮输出 60+ 条 PV、每秒上万行，必须能装下完整一轮；
      // 平时 400 行足够。批量裁剪避免每行 splice 移位拖慢引擎输出线程。
      var _lim = scanJob ? 6000 : 400;
      if (lines.length > _lim * 1.5) lines.splice(0, lines.length - _lim);
      // 捕获引擎实际分配的 TT 大小；分配失败时引擎会打印 "Allocated X KB" 的回退值。
      var am = /Allocated (\d+) KB for transposition table/.exec(line);
      if (am) lastHashAllocKb = parseInt(am[1], 10);
      var _trimLine = String(line).trim();
      var _isCoord = /^\d{1,2},\d{1,2}$/.test(_trimLine);
      var _isScanCoord = /^\d{1,2},\d{1,2}(?:\s+\d{1,2},\d{1,2})*$/.test(_trimLine);
      // 拆棋分析：一轮 PV 输出完成时推一帧给主线程（含完整变化图）。
      if (anSession && anSession.active && line.indexOf('INFO PV DONE') === 0) anEmitFrame(false);
      // 空棋盘/定式局面：引擎直接吐坐标后结束，根本没有 PV DONE。
      // 旧实现只盯 PV DONE，一帧都不推 → 界面永远 50%、候选空白，
      // 表现为「点了计算分析引擎根本不动」。坐标行必须同样触发兜底帧。
      if (anSession && anSession.active && _isCoord) anEmitFrame(!anSession.infinite, true);
      // 扫描：引擎吐最终坐标行即本次 YXSEARCHDEFEND 结束（单线程超时/多线程 STOP 后），
      // 延后一拍收尾，避免在引擎同步回调内重入解析与 postMessage。
      if (scanJob && !scanJob.done && (_isScanCoord || _isCoord)) {
        scanOnCoord(scanJob.token);
      }
      // 启动预热搜索完成（吐坐标行）即认为内核已真正就绪，结束 warmupEngine 等待。
      if (bootWarmPending && _isCoord && typeof bootWarmFinish === 'function') bootWarmFinish();
      // 被 STOP 中断的搜索最终一定会吐坐标行；这就是 Rapfi 已空闲的确认信号。
      if (anEngineDirty && _isCoord) anReleaseEngineIdle();
    },
    onReceiveStderr: function () {},
    onExit: function () {},
    setStatus: function () {}
  }).then(function (mod) {
    engine = mod;
    booted = true;
    // 启动时按用户设置初始化：分析会话有意不重发 START，必须在这里把 THREAD_NUM/HASH_SIZE 设对。
    // 单线程引擎下 threads>1 无意义，钳到 1；多线程引擎按用户选择。
    var bootThreads = ENGINE_MULTI
      ? clampInt(bootOpts.threads, 1, 16, 2)
      : 1;
    var bootHash = clampInt(bootOpts.hashMb, 128, 1536, 512);
    applySetup(1, { caution: 3, threads: bootThreads, hashMb: bootHash, cutoff: 'nodes', nodesCap: 0, ttClear: 'game', strength: 100 }, true);
    self.postMessage({ evt: 'boot-status', message: '正在预热引擎线程与权重…' });
    warmupEngine().then(function () {
      try {
        cmd('INFO MAX_NODE 0');
        cmd('YXBLOCKRESET');
      } catch (e) {}
      clearLines();
      self.postMessage({ evt: 'booted', multi: !!ENGINE_MULTI, threads: bootThreads, hashMb: bootHash });
    });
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
    if (m) return { x: parseInt(m[1], 10), y: parseInt(m[2], 10) };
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
  return mm ? { x: parseInt(mm[1], 10), y: parseInt(mm[2], 10) } : null;
}

/* ===== 拆棋分析：多候选 + 完整变化图解析 ===== */
// Rapfi 每轮把每个 PV 依次输出：INFO PV i / INFO DEPTH i / INFO WINRATE i /
// INFO BESTLINE i ... / INFO PV DONE。同一 PV idx 在迭代中多次输出，取最深的即可。
// 与 parseMultiPV 不同，这里保留完整 BESTLINE（变化图），并带出 depth/nodes/speed。
function anParseCandidates() {
  var byIdx = {}, cur = null;
  for (var i = 0; i < lines.length; i++) {
    var l = lines[i];
    if (/^INFO PV \d+$/.test(l)) {
      var idx = parseInt(l.slice(8), 10);
      cur = byIdx[idx] || { idx: idx, win: null, eval: '', depth: 0, seldepth: 0, nodes: 0, nps: 0, pv: [] };
      byIdx[idx] = cur;
    } else if (l.indexOf('INFO PV DONE') === 0) {
      cur = null;
    } else if (cur) {
      if (l.indexOf('INFO WINRATE ') === 0) {
        var w = parseFloat(l.slice(13));
        if (isFinite(w)) cur.win = Math.max(0, Math.min(1, w));
      } else if (l.indexOf('INFO EVAL ') === 0) {
        cur.eval = l.slice(10).trim();
      } else if (l.indexOf('INFO DEPTH ') === 0) {
        cur.depth = parseInt(l.slice(11), 10) || 0;
      } else if (l.indexOf('INFO SELDEPTH ') === 0) {
        cur.seldepth = parseInt(l.slice(13), 10) || 0;
      } else if (l.indexOf('INFO NODES ') === 0) {
        cur.nodes = parseInt(l.slice(11), 10) || 0;
      } else if (l.indexOf('INFO SPEED ') === 0) {
        cur.nps = parseInt(l.slice(11), 10) || 0;
      } else if (l.indexOf('INFO BESTLINE ') === 0) {
        var pv = [], re = /(\d+),(\d+)/g, mm;
        var txt = l.slice(13);
        while ((mm = re.exec(txt)) !== null) pv.push({ x: parseInt(mm[1], 10), y: parseInt(mm[2], 10) });
        cur.pv = pv;
      }
    }
  }
  var out = [];
  for (var k in byIdx) {
    var c = byIdx[k];
    if (c.pv.length) out.push(c);
  }
  out.sort(function (a, b) {
    var wa = a.win == null ? -1 : a.win, wb = b.win == null ? -1 : b.win;
    if (wb !== wa) return wb - wa;
    return a.idx - b.idx;
  });
  return out;
}

// 引擎直接给坐标（空盘天元、定式、胜势秒杀）时没有 INFO PV / PV DONE。
// 这里从同一输出块里拼出一个可读候选，保证空棋盘也能立刻看到引擎落点与胜率。
function anFallbackCandidates() {
  var cands = anParseCandidates();
  if (cands.length) return cands;
  var best = parseLine();
  if (!best) return [];
  var block = currentBlock();
  var wTxt = blockInfo('WINRATE', block);
  var w = wTxt == null ? null : parseFloat(wTxt);
  if (w != null && isFinite(w)) w = Math.max(0, Math.min(1, w)); else w = null;
  var pv = [], bl = blockInfo('BESTLINE', block) || '', re = /(\d+),(\d+)/g, mm;
  while ((mm = re.exec(bl)) !== null) pv.push({ x: parseInt(mm[1], 10), y: parseInt(mm[2], 10) });
  if (!pv.length) pv = [best];
  return [{
    idx: 0, win: w, eval: blockInfo('EVAL', block) || '',
    depth: parseInt(blockInfo('DEPTH', block), 10) || 0,
    seldepth: 0,
    nodes: parseInt(blockInfo('NODES', block), 10) || 0,
    nps: parseInt(blockInfo('SPEED', block), 10) || 0,
    pv: pv, book: true
  }];
}

function anStats(cands) {
  var depth = 0, nodes = 0, nps = 0, time = 0, sel = 0, evalTxt = '', win = 0.5, pv = [];
  for (var i = 0; i < cands.length; i++) {
    var c = cands[i];
    if (c.depth > depth) depth = c.depth;
    if (c.seldepth > sel) sel = c.seldepth;
    if ((c.nodes || 0) > nodes) nodes = c.nodes; // 取各 PV 中最大，不相加
    if ((c.nps || 0) > nps) nps = c.nps;         // NPS 取最大，不相加
  }
  // 全局累计值优先（引擎的 TOTALTIME/TOTALNODES/SPEED 才是真实总吞吐）
  var tl = lastInfo('TOTALTIME'); if (tl != null) time = parseInt(tl, 10) || 0;
  var tn = lastInfo('TOTALNODES'); if (tn != null && (+tn) > nodes) nodes = +tn;
  var sp = lastInfo('SPEED'); if (sp != null && (+sp) > nps) nps = +sp;
  if (cands.length) {
    var top = cands[0];
    evalTxt = top.eval || ''; win = top.win == null ? 0.5 : top.win; pv = top.pv || [];
  }
  return { depth: depth, seldepth: sel, eval: evalTxt, win: win, nodes: nodes, nps: nps, time: time, pv: pv };
}

function anParseBalance() {
  // YXBALANCEONE / YXBALANCETWO 与普通搜索共用 INFO PV 0 输出：BESTLINE 的前 1~2 个坐标即平衡点。
  // 取最后一个完整的 INFO PV 0 轮次；单线程分段搜索/多线程实时迭代都按最新值刷新。
  var res = null;
  for (var i = 0; i < lines.length; i++) {
    if (!/^INFO PV 0$/.test(lines[i])) continue;
    var cur = { win: null, eval: '', depth: 0, seldepth: 0, nodes: 0, nps: 0, bestline: '' };
    var j = i + 1;
    for (; j < lines.length; j++) {
      var t = lines[j];
      if (/^INFO PV \d+$/.test(t) || t.indexOf('INFO PV DONE') === 0) break;
      if (t.indexOf('INFO WINRATE ') === 0) { var w = parseFloat(t.slice(13)); cur.win = isFinite(w) ? Math.max(0, Math.min(1, w)) : null; }
      else if (t.indexOf('INFO EVAL ') === 0) cur.eval = t.slice(10).trim();
      else if (t.indexOf('INFO DEPTH ') === 0) cur.depth = parseInt(t.slice(11), 10) || 0;
      else if (t.indexOf('INFO SELDEPTH ') === 0) cur.seldepth = parseInt(t.slice(13), 10) || 0;
      else if (t.indexOf('INFO NODES ') === 0) cur.nodes = parseInt(t.slice(11), 10) || 0;
      else if (t.indexOf('INFO SPEED ') === 0) cur.nps = parseInt(t.slice(11), 10) || 0;
      else if (t.indexOf('INFO BESTLINE ') === 0) cur.bestline = t.slice(13);
    }
    var pv = [], re = /(\d+),(\d+)/g, mm;
    while ((mm = re.exec(cur.bestline)) !== null) {
      var bx = parseInt(mm[1], 10), by = parseInt(mm[2], 10);
      if (bx >= 0 && bx < 15 && by >= 0 && by < 15) pv.push({ x: bx, y: by });
    }
    if (pv.length) { cur.pv = pv; cur.best = pv[0]; res = cur; }
    i = j - 1;
  }
  return res;
}

function anEmitFrame(final, heartbeat) {
  if (!anSession || !anSession.active) return;
  var now = Date.now();
  if (!final && !heartbeat && now - anSession.lastEmit < AN_EMIT_MS) return;
  anSession.lastEmit = now;
  if (anSession.mode === 'balance') {
    var bp = anParseBalance();
    var bc = bp ? [{ idx: 0, win: bp.win, eval: bp.eval, depth: bp.depth, seldepth: bp.seldepth,
      nodes: bp.nodes, nps: bp.nps, pv: bp.pv, best: bp.best }] : [];
    var bstats = anStats(bc);
    if (!bstats.depth && bp) bstats.depth = bp.depth || 0;
    if (anSession.bestDepth > 0 && bstats.depth < anSession.bestDepth) bstats.depth = anSession.bestDepth;
    if (bstats.depth > anSession.bestDepth) anSession.bestDepth = bstats.depth;
    self.postMessage({
      evt: final ? 'analyze-done' : 'analyze-frame', token: anSession.token,
      mode: 'balance', stats: bstats, candidates: bc, final: !!final, heartbeat: !!heartbeat,
      balance: bp ? { x: bp.best.x, y: bp.best.y, win: bp.win, eval: bp.eval, depth: bp.depth } : null,
      linesLen: lines.length, tail: lines.slice(-3), bootTail: anBootTail, multi: !!ENGINE_MULTI
    });
    return;
  }
  var cands = anFallbackCandidates();
  // 还没收到任何 PV：普通帧不发空内容；但心跳帧要发（带 stats 让面板显示引擎在算），
  // final 帧也要发（STOP 时哪怕没候选也要收尾）。
  if (!cands.length && !final && !heartbeat) return;
  var stats = anStats(cands);
  // 分段搜索每一段都会从浅层快速迭代（虽然 TT 命中很快），
  // 显示深度取历史最高值，避免数字回落造成「自动重算」的观感；
  // 引擎真实深度仍在累积，超过历史最高值后继续递增。
  if (anSession) {
    if (!(anSession.bestDepth > 0) || stats.depth > anSession.bestDepth) anSession.bestDepth = stats.depth;
    if (stats.depth < anSession.bestDepth) stats.depth = anSession.bestDepth;
  }
  stats.book = !!(cands.length && cands[0].book);
  self.postMessage({
    evt: final ? 'analyze-done' : 'analyze-frame', token: anSession.token,
    mode: anSession.mode, stats: stats, candidates: cands, final: !!final,
    heartbeat: !!heartbeat,
    // ?diag=1 诊断用：把引擎原始输出尾部带回主线程，定位「引擎不动」时到底卡在哪一步。
    linesLen: lines.length, tail: lines.slice(-3), bootTail: anBootTail, multi: !!ENGINE_MULTI
  });
}
// 持续分析心跳：每 600ms 推一帧 stats（深度/节点/用时/NPS 随引擎迭代更新）。
// 引擎每轮 PV DONE 也会推帧（含完整候选），心跳只是保证「看得到引擎在动」。
function anStartHeartbeat() {
  anStopHeartbeat();
  anHeartbeat = setInterval(function () {
    if (!anSession || !anSession.active) { anStopHeartbeat(); return; }
    anEmitFrame(false, true);
  }, 600);
}
function anStopHeartbeat() {
  if (anHeartbeat) { clearInterval(anHeartbeat); anHeartbeat = 0; }
}

// ---- 引擎空闲握手 ----
function anReleaseEngineIdle() {
  if (!anEngineDirty) return;
  anEngineDirty = false;
  clearTimeout(anIdleTimer); anIdleTimer = 0;
  self.postMessage({ evt: 'analyze-idle', waiting: false });
  var pendingScan = anPendingScanMsg; anPendingScanMsg = null;
  if (pendingScan) {
    setTimeout(function () {
      try { analyzeScan(pendingScan); } catch (e) { reportFault('scanboardfault', pendingScan.token, e); }
    }, 30);
    return;
  }
  var pending = anPendingStartMsg; anPendingStartMsg = null;
  if (pending) {
    // 等一个事件循环再下发，避免 STOP 的收尾输出与新搜索交错。
    setTimeout(function () { try { analyzeStartCore(pending); } catch (e) { reportFault('analyzefault', pending && pending.token, e); } }, 30);
  }
}
function anWaitEngineIdle(ms) {
  anEngineDirty = true;
  clearTimeout(anIdleTimer);
  anIdleDeadline = Date.now() + Math.max(1000, ms || 4000);
  self.postMessage({ evt: 'analyze-idle', waiting: true });
  try { cmd('STOP'); } catch (e) {}
  (function tick() {
    if (!anEngineDirty) return;
    if (Date.now() >= anIdleDeadline) {
      // 超时兜底：不能把队列永久卡死，放行后由下一次命令尽量接管引擎。
      anReleaseEngineIdle();
      return;
    }
    try { cmd('STOP'); } catch (e) {}
    anIdleTimer = setTimeout(tick, 400);
  })();
}
// 启动/停止分析。moves 为 [{x,y,color}]，下一手行棋方由调用端在 UI 显示。
function analyzeStart(msg) {
  anPendingScanMsg = null; // 最新指令优先：排队的扫描作废
  // 扫描进行中切回分析/平衡点：多发 STOP 让扫描收手；多线程需等坐标行确认空闲。
  if (scanJob && !scanJob.done) {
    cancelScanJob();
    if (ENGINE_MULTI) { anPendingStartMsg = msg; anWaitEngineIdle(4000); return; }
    anEngineDirty = false;
  }
  // 只有引擎确实处于「刚 STOP、尚未确认空闲」状态时才排队握手；
  // 单线程引擎首次启动直接下发命令，避免STOP后等不到坐标行而卡住队列。
  if (ENGINE_MULTI && anEngineDirty) { anPendingStartMsg = msg; anWaitEngineIdle(4000); return; }
  analyzeStartCore(msg);
}
function analyzeStartCore(msg) {
  var token = msg.token || ++scanToken;
  scanToken = token;
  if (!booted) { self.postMessage({ evt: 'analyze-fail', token: token, message: '引擎尚未就绪' }); return; }
  var mode = msg.mode === 'scan' ? 'scan' : (msg.mode === 'balance' ? 'balance' : 'analysis');
  var rule = msg.ruleId == null ? 0 : Number(msg.ruleId);
  // 单线程引擎在 boot 时已经完成 START/哈希表分配。这里只切规则和截止条件，
  // 绝不重发 HASH_SIZE + START：那会让浏览器端重新初始化，YXNBEST 长时间无输出。
  var opts = normalizeOptions(msg.options);
  var engineRule = rule === 4 ? 4 : (rule === 1 ? 1 : 0);
  if (currentRule !== engineRule) {
    currentRule = engineRule;
    cmd('INFO RULE ' + engineRule);
    cmd('INFO SHOW_DETAIL 2');
  }
  // 扫描（YXSEARCHDEFEND）会把候选范围临时切到 3；普通分析/平衡点用用户口径。
  var wantCaution = mode === 'scan' ? 3 : opts.caution;
  if (currentCaution !== wantCaution) {
    currentCaution = wantCaution;
    cmd('INFO CAUTION_FACTOR ' + wantCaution);
  }
  var wantDeep = opts.deepAnalysis ? 1 : 0;
  if (currentDeep !== wantDeep) {
    currentDeep = wantDeep;
    cmd('INFO DEEP_ANALYSIS ' + wantDeep);
  }
  anBootTail = lines.slice(-6);
  clearLines();
  // 分析用 NBEST 多候选；平衡点只需 PV0 的前几个坐标。
  var n = mode === 'analysis' ? clampInt(msg.count, 1, 20, 5) : 1;
  var board = 'YXBOARD';
  var moves = msg.moves || [];
  for (var j = 0; j < moves.length; j++) {
    var m = moves[j];
    board += ' ' + m.x + ',' + m.y + ',' + (m.color === 2 ? 2 : 1);
  }
  board += ' DONE';
  // 持续分析（Meter Gomoku 同款）：movetimeMs===0 表示无限——TIMEOUT_TURN 给 3600000，
  // 引擎持续迭代、每轮 PV DONE 推一帧，只有用户点「停止」发 STOP 才结束。
  // 限时分析：按调用端给的 movetimeMs 由引擎截止。
  // 注意：不能用 clampInt(msg.movetimeMs, 200, ...) —— 会把 0（无限）夹成 200ms，
  // 引擎算 200ms 就停，表现为「点了分析引擎根本不动」。0 必须原样保留为无限。
  // 单线程 YXNBEST 会同步阻塞，不能给 TIMEOUT_TURN 1 小时，否则 STOP/摆子/心跳都进不来。
  // 无限分析改为 AN_CHUNK_MS（300ms）短段连续续算：段内正常推 PV 帧，段间让出事件循环，
  // 用户落子/停止/换局面能在一段之内被 worker 收到并立刻开算新局；用户不点停止就一直算。
  // 将来若把 pthread 引擎迁到独立真实 Worker，可切回无限 TIMEOUT_TURN。
  var infinite = !(Number(msg.movetimeMs) > 0);
  var chunked = infinite && !ENGINE_MULTI;
  // 平衡点单线程分段给 450ms，避免 300ms 段太浅时连第一个 PV 都未成形。
  var chunkMs = mode === 'balance' ? 450 : AN_CHUNK_MS;
  var movetimeMs = infinite ? (chunked ? chunkMs : 0) : clampInt(msg.movetimeMs, 200, 3600000, 5000);
  applyLimits({ cutoff: (infinite && !chunked) ? 'nodes' : 'movetime', movetimeMs: movetimeMs, nodesCap: opts.nodesCap });
  // 必须先置 anSession：YBALANCE / YXNBEST 会在 sendCommand 内同步吐出 PV 行。
  if (anSession && anSession.active) anStopHeartbeat();
  var searchCmd = mode === 'balance' ? 'YXBALANCEONE 0' : ('YXNBEST ' + n);
  anSession = { token: token, mode: mode, active: true, infinite: infinite, startedAt: Date.now(), lastEmit: 0, movetimeMs: movetimeMs, board: board, n: n, searchCmd: searchCmd, bestDepth: 0 };
  anStartHeartbeat();
  cmd('YXBLOCKRESET');
  cmd(board);
  cmd(searchCmd);
  if (chunked) anContinueChunk(token);
  self.postMessage({ evt: 'analyze-start', token: token, mode: mode });
}

// 无限分析分段续算：每段先重发 YXBOARD（校正单线程引擎行棋方），再 YXNBEST，绝不清块。
// 实测（qj-depth-probe）：清块重发整局面时第二段深度从 2 重新爬到 15，
// 用户看到的就是「自动重算」；不清块（保留置换表）时深度能快速复用并继续累积；
// 只发 YXNBEST 不重发 YXBOARD 则会让单线程引擎翻行棋方（详见 v268 修复说明）。
function anContinueChunk(token) {
  setTimeout(function () {
    if (!anSession || !anSession.active || anSession.token !== token) return;
    // ★ 单线程引擎分段续算必须重发 YXBOARD 重置盘面/行棋方。
    // 实测（Rapfi single WASM）：一次搜索超时后只重发 YXNBEST，引擎会按「对侧行棋」继续，
    // 下一段 WINRATE/EVAL 整体取反、PV 盘面漂移——界面表现为分析到 8 秒后
    // 黑方胜率从 68% 突然跳成 28%、候选分数由 + 变 -、甚至冒出 -M17 这种荒谬杀棋。
    // 重发 YXBOARD 不重发 YXBLOCKRESET，置换表保留，深度继续累积，视角全程稳定。
    // 平衡点搜索会改引擎盘面，续算前重发 block reset + 真实盘面；TT 保留。
    if (anSession.mode === 'balance') cmd('YXBLOCKRESET');
    cmd(anSession.board);
    cmd(anSession.searchCmd || ('YXNBEST ' + anSession.n));
    anContinueChunk(token);
  }, 20);
}
function analyzeStop(msg) {
  var tok = msg && msg.token != null ? msg.token : null;
  // 停止请求同时作废「还在等引擎空闲」的排队任务，否则用户点了停止它又自己开算。
  if (anPendingStartMsg && (tok == null || anPendingStartMsg.token === tok)) anPendingStartMsg = null;
  if (anPendingScanMsg && (tok == null || anPendingScanMsg.token === tok)) anPendingScanMsg = null;
  if (scanJob && !scanJob.done && (tok == null || scanJob.token === tok)) {
    stopScanJob();
    return;
  }
  if (!anSession || !anSession.active) return;
  anStopHeartbeat();
  anEmitFrame(true); // 先推最后一帧，保留当前最深结果
  anSession.active = false;
  scanToken++;
  // 多线程引擎在独立线程里搜索，必须发 STOP 并等坐标行确认空闲；
  // 单线程 WASM 的 YXNBEST 同步阻塞 worker，能走到这里说明当前段已返回、引擎已空闲，
  // 再发 STOP 等 4 秒只会白白拖慢「下一手 → 新结果」的响应（旧实现每手多等 4~12 秒）。
  if (ENGINE_MULTI) { anWaitEngineIdle(4000); }
  else { anEngineDirty = false; anReleaseEngineIdle(); }
}

/* ---------------- 拆棋·全盘扫描（YXSEARCHDEFEND） ----------------
 * 旧实现逐点串行 aiSearch：每个空点各搜 1.5 秒，40+ 个点要一两分钟，
 * 进度每 4 点才推一次、且整轮结束前棋盘不画任何结果 → 又慢又像卡死。
 * 新实现用 Rapfi 原生 YXSEARCHDEFEND：一次搜索给引擎候选范围内的每个空点
 * 分配根 PV，每秒可迭代多轮；worker 每 ~220ms 解析最新完整一轮并推帧，
 * 前端扫描圈实时出现、胜率随深度刷新，默认 1.5 秒内整体收敛。
 */
var scanJob = null;        // { token, done, stopping, infinite, chunked, sawCoord, budget, stopTimer, emitTimer, chunkTimer, board }
var anPendingScanMsg = null;

function scanPointsFromLines() {
  var cands = parseMultiPV() || [];
  var pts = [], maxDepth = 0;
  for (var i = 0; i < cands.length; i++) {
    var c = cands[i];
    if (!c || !c.best || c.win === null || c.win === undefined || !isFinite(c.win)) continue;
    if ((c.depth || 0) > maxDepth) maxDepth = c.depth || 0;
    pts.push({ x: c.best.x, y: c.best.y, win: c.win, depth: c.depth || 0, eval: c.eval || '', score: c.score, mate: c.mate });
  }
  // 稳定排序：胜率高在前，前端 top8 列表与棋盘绘制顺序一致，帧间不抖动。
  pts.sort(function (a, b) { return b.win - a.win || a.y - b.y || a.x - b.x; });
  return { points: pts, depth: maxDepth };
}

function emitScanProgress(job) {
  if (!job || job.done) return;
  var r = scanPointsFromLines();
  if (!r.points.length) return;
  self.postMessage({
    evt: 'scanboard-progress', token: job.token,
    done: r.points.length, total: r.points.length, points: r.points, depth: r.depth
  });
}

function finishScan(stopped) {
  var job = scanJob;
  if (!job || job.done) return;
  job.done = true;
  clearTimeout(job.stopTimer);
  clearInterval(job.emitTimer);
  clearTimeout(job.chunkTimer);
  scanJob = null;
  var r = scanPointsFromLines();
  self.postMessage({
    evt: 'scanboard-done', token: job.token, points: r.points, depth: r.depth, stopped: !!stopped
  });
  // 多线程被 STOP 打断且未收到坐标行时，补一次空闲握手；单线程分段已同步返回，直接空闲。
  if (ENGINE_MULTI && !job.sawCoord) anWaitEngineIdle(3000);
}

function cancelScanJob() {
  var job = scanJob;
  if (!job || job.done) return;
  job.done = true;
  job.stopping = true;
  clearTimeout(job.stopTimer);
  clearInterval(job.emitTimer);
  clearTimeout(job.chunkTimer);
  scanJob = null;
  if (ENGINE_MULTI) { try { cmd('STOP'); } catch (e) {} }
}

function stopScanJob() {
  var job = scanJob;
  if (!job || job.done) return;
  if (job.stopping) return;
  job.stopping = true;
  clearInterval(job.emitTimer);
  clearTimeout(job.chunkTimer);
  if (ENGINE_MULTI) {
    try { cmd('STOP'); } catch (e) {}
    clearTimeout(job.stopTimer);
    job.stopTimer = setTimeout(function () {
      if (scanJob === job && !job.done) finishScan(true);
    }, 2500);
  } else {
    clearTimeout(job.stopTimer);
    job.stopTimer = setTimeout(function () {
      if (scanJob === job && !job.done) finishScan(true);
    }, 0);
  }
}

function scanIssueChunk(job) {
  if (!job || scanJob !== job || job.done || job.stopping) return;
  clearLines();
  job.sawCoord = false;
  cmd(job.board);
  cmd('YXSEARCHDEFEND');
}

function scanOnCoord(token) {
  var job = scanJob;
  if (!job || job.done || job.token !== token) return;
  job.sawCoord = true;
  if (job.stopping) {
    setTimeout(function () { if (scanJob === job && !job.done) finishScan(true); }, 0);
    return;
  }
  if (job.infinite) {
    // 持续扫描：单线程分段续算（TT 保留）；多线程若自行结束则重开一轮，直到用户停止。
    if (job.chunked) emitScanProgress(job);
    clearTimeout(job.chunkTimer);
    job.chunkTimer = setTimeout(function () {
      if (!job || scanJob !== job || job.done || job.stopping) return;
      scanIssueChunk(job);
    }, job.chunked ? 20 : 50);
    return;
  }
  clearTimeout(job.stopTimer);
  job.stopTimer = setTimeout(function () { if (scanJob === job && !job.done) finishScan(false); }, 0);
}

function analyzeScan(msg) {
  var token = msg.token || ++scanToken;
  scanToken = token;
  if (!booted) { self.postMessage({ evt: 'scanboard-fail', token: token, message: '引擎尚未就绪' }); return; }
  anPendingStartMsg = null; // 最新指令优先：排队的分析/平衡点作废
  var wasBusy = false;
  if (scanJob && !scanJob.done) {
    cancelScanJob();
    wasBusy = (wasBusy || ENGINE_MULTI);
  }
  if (anSession && anSession.active) {
    anStopHeartbeat();
    anEmitFrame(true);
    anSession.active = false;
    if (ENGINE_MULTI) { try { cmd('STOP'); } catch (e) {} wasBusy = true; }
    else { anEngineDirty = false; }
  }
  if (wasBusy || (ENGINE_MULTI && anEngineDirty)) {
    // 引擎还在思考/收尾：排队等它吐坐标确认空闲后再真正下发扫描，避免命令被吞造成「点了没反应」。
    anPendingScanMsg = msg;
    anWaitEngineIdle(4000);
    return;
  }
  scanStartCore(msg);
}

function scanStartCore(msg) {
  var token = msg.token || ++scanToken;
  scanToken = token;
  var rule = msg.ruleId == null ? 0 : Number(msg.ruleId);
  var opts = normalizeOptions(msg.options);
  var engineRule = rule === 4 ? 4 : (rule === 1 ? 1 : 0);
  if (currentRule !== engineRule) {
    currentRule = engineRule;
    cmd('INFO RULE ' + engineRule);
    cmd('INFO SHOW_DETAIL 2');
  }
  // 扫描固定用 CAUTION_FACTOR 3（square3_line4）：每颗棋子 7x7 加四向延伸 4 格，
  // 与 Meter/Banbu 的 YXSEARCHDEFEND 扫描候选集一致；下次普通分析会恢复用户口径。
  if (currentCaution !== 3) {
    currentCaution = 3;
    cmd('INFO CAUTION_FACTOR 3');
  }
  var wantDeep = opts.deepAnalysis ? 1 : 0;
  if (currentDeep !== wantDeep) {
    currentDeep = wantDeep;
    cmd('INFO DEEP_ANALYSIS ' + wantDeep);
  }
  // movetimeMs<=0 表示持续扫描（Meter 同款）：多线程无限跑直到 STOP；单线程每 300ms 续算。
  var infinite = !(Number(msg.movetimeMs) > 0);
  var chunked = infinite && !ENGINE_MULTI;
  var budget = infinite ? (chunked ? AN_CHUNK_MS : 0) : clampInt(msg.movetimeMs, 100, 10000, 1200);
  applyLimits({ cutoff: (infinite && !chunked) ? 'nodes' : 'movetime', movetimeMs: infinite ? (chunked ? AN_CHUNK_MS : 0) : budget, nodesCap: 0 });
  var moves = msg.moves || [];
  var board = 'YXBOARD';
  for (var j = 0; j < moves.length; j++) {
    var m = moves[j];
    board += ' ' + m.x + ',' + m.y + ',' + (m.color === 2 ? 2 : 1);
  }
  board += ' DONE';
  anBootTail = lines.slice(-6);
  clearLines();
  scanJob = { token: token, done: false, stopping: false, infinite: infinite, chunked: chunked,
    sawCoord: false, budget: budget, stopTimer: 0, emitTimer: 0, chunkTimer: 0, board: board };
  // 先推空帧再下发：单线程首段同步返回时，空帧不会覆盖刚算出的 60+ 点。
  self.postMessage({ evt: 'scanboard-progress', token: token, done: 0, total: 0, points: [], depth: 0 });
  cmd('YXBLOCKRESET');
  scanIssueChunk(scanJob);
  if (!scanJob || scanJob.done) return;
  scanJob.emitTimer = setInterval(function () {
    if (scanJob && !scanJob.done) emitScanProgress(scanJob);
  }, 220);
  if (!infinite) {
    scanJob.stopTimer = setTimeout(function () {
      if (!scanJob || scanJob.done) return;
      if (ENGINE_MULTI) stopScanJob(); else finishScan(false);
    }, budget + (ENGINE_MULTI ? 30 : 200));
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
      var settle = hardStop || (lastWatchdogFired ? ready : (waitFullBudget ? expired : (ready || expired)));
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
  aggressive: { weight: 0.02,   tolerance: 0.030, label: '激进' }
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
  var board = 'YXBOARD';
  for (var j = 0; j < moves.length; j++) {
    var m = moves[j];
    board += ' ' + m.x + ',' + m.y + ',' + (m.color === 2 ? 2 : 1);
  }
  board += ' DONE';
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
    while ((mm = re.exec(pvText)) !== null) pv.push({ x: parseInt(mm[1], 10), y: parseInt(mm[2], 10) });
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
function parseMultiPV() {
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
      while ((mm = re.exec(l.slice(13))) !== null) pv.push({ x: parseInt(mm[1], 10), y: parseInt(mm[2], 10) });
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
  if (!groups.length) return [];
  // WINRATE 是行棋方视角，这里正是 AI 视角，无需换算。
  // 取候选数最多的一组（最深、最完整的最终迭代）；候选数相同时取更晚的一组——
  // 越晚的迭代越深，若一轮被 STOP 截断，其候选数必然少于之前的完整轮次。
  var final = groups[0];
  for (var g = 1; g < groups.length; g++) {
    if (groups[g].length >= final.length) final = groups[g];
  }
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
  var board = 'YXBOARD';
  for (var j = 0; j < moves.length; j++) {
    var m = moves[j];
    board += ' ' + m.x + ',' + m.y + ',' + (m.color === 2 ? 2 : 1);
  }
  board += ' DONE';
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
 * 用户表现就是引擎不应手。这里改为固定 1.2 秒搜索 + 2.2 秒看门狗，
 * 超时或未返回坐标立刻用棋形候选兜底落子，保证每一手都有回应。 */
function puzzleReply(token, moves, aiColor, banned) {
  if (!booted) {
    self.postMessage({ evt: 'ai-fail', token: token, message: '引擎尚未就绪' });
    return;
  }
  scanToken = token;
  var board = aiBoardFromMoves(moves);
  var ban = Object.create(null);
  for (var bi = 0; bi < (banned || []).length; bi++) ban[banned[bi].x + ',' + banned[bi].y] = 1;
  var opts = {
    cutoff: 'movetime', nodesCap: 0, movetimeMs: 1200, ttClear: 'game',
    strength: 100, threads: 2, hashMb: 128, watchdogMs: 2200
  };
  applySetup(1, opts, false);
  clearLines();
  var boardCmd = 'YXBOARD';
  for (var j = 0; j < moves.length; j++) {
    var m = moves[j] || {};
    boardCmd += ' ' + (m.x | 0) + ',' + (m.y | 0) + ',' + (m.color === 2 ? 2 : 1);
  }
  boardCmd += ' DONE';
  cmd('YXBLOCKRESET');
  cmd(boardCmd);
  cmd('YXNBEST 1');
  return waitForMove(2600, false, 2200).then(function (best) {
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
      budgetMs: 1200, candidates: [{ x: best.x, y: best.y, win: 0.5, primary: true }],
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
  // 照抄复盘器：匹配总超时给极大值，避免引擎按总时长提前收手；
  // 真正的单手截止由 applyLimits 的 TIMEOUT_TURN 决定，卡死兜底交给主线程 watchdog。
  cmd('INFO TIMEOUT_MATCH 6000000');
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
  if (!style.weight && !(opts.slipRate > 0)) {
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
  self.postMessage({ evt: 'ai-progress', token: token, stage: 'primary', message: '引擎正在推演多候选…' });
  var multi = await aiSearchMulti(moves, formalBudget, candCount || 5, opts, watchdogMs);
  if (token !== scanToken) return;
  if (!multi.best) { sendFallback('引擎未返回着法，已应急落子'); return; }

  var usable = multi.cands.filter(legal);
  var results = usable.map(function (c, i) {
    var x = c.best.x, y = c.best.y;
    var tmp = board.slice();
    aiPut(tmp, x, y, aiColor);
    var pair = aiFive(tmp, x, y, aiColor)
      ? { attack: 1, defense: 0 }
      : {
          attack: Math.min(1, aiPatternScore(board, x, y, aiColor) / 20000),
          defense: Math.min(1, aiPatternScore(board, x, y, 3 - aiColor) / 20000)
        };
    var bias = style.weight * (pair.attack - pair.defense);
    return {
      x: x, y: y, win: +c.win.toFixed(4),
      attack: +pair.attack.toFixed(3), defense: +pair.defense.toFixed(3),
      score: +(c.win + bias).toFixed(4), primary: i === 0 || (multi.best && x === multi.best.x && y === multi.best.y)
    };
  });
  if (!results.length) {
    var fb = multi.best;
    results = [{ x: fb.x, y: fb.y, win: 0.5, score: 0.5, attack: 0, defense: 0, primary: true }];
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
  var chosen = eligible[0];
  // 【人机降档 2500 / 2800】引擎仍是满强度 Rapfi，只在 multiPV 真实候选里做「有限损失」取舍：
  // 以 slipRate 概率改走胜率损失 ≤ slipLoss 的次优候选；损失超过 slipLoss 的候选一律不选。
  // 这样基本防守/定式/简单杀与 3000+ 同源（不会变弱智），差距只落在本来就有多个可下点、
  // 或唯一解只有微弱差距（≤ slipLoss）的复杂局面上。风格（保守/激进）先选完，再叠加 slip。
  if (opts.slipRate > 0 && Math.random() < opts.slipRate) {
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
  cmd('INFO TIMEOUT_MATCH 6000000');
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
  // v87：引擎已判出必胜/必败或简单和棋后，剩余手数自动切换为短预算收尾，
  // 不再按用户设定的每手大预算逐手空等；每手仍输出真实引擎评估供明细/评级使用。
  var fastMode = false, fastDecisive = false;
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
  // 照抄复盘器：整局扫描时匹配总超时给极大值，让每手 TIMEOUT_TURN 真正跑满；
  // 单手卡死由主线程 watchdog（safetyMs）兜底，不再用总时长约束引擎。
  cmd('INFO TIMEOUT_MATCH 6000000');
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
    clearLines();
    var moveOpts = scanOptions;
    if (fastMode) {
      moveOpts = {};
      for (var ok in scanOptions) moveOpts[ok] = scanOptions[ok];
      if (moveOpts.cutoff !== 'nodes' && moveOpts.movetimeMs > 0) moveOpts.movetimeMs = Math.min(moveOpts.movetimeMs, 150);
      moveOpts.nodesCap = moveOpts.nodesCap > 0 ? Math.min(moveOpts.nodesCap, 30000) : 30000;
    }
    // 可复现档每手清哈希；复盘最强/快速预览整局保留置换表以多换 1–2 层深度。
    if (moveOpts.ttClear === 'move') cmd('YXHASHCLEAR');
    applyLimits(moveOpts);
    // 评级必须用「落子前同一轮搜索」的候选胜率。旧实现只取单 best，
    // 再把上一手行胜率当一选、下一手行胜率当实战，跨局面重新搜索会把
    // 引擎推荐手自己判成 100% 损失（报告里第 28/29/32/38/39 手）。
    var board = 'YXBOARD';
    for (var j = 0; j < i; j++) {
      var mv = moves[j];
      board += ' ' + mv.x + ',' + mv.y + ',' + colorOfPly(j + 1);
    }
    board += ' DONE';
    cmd(board);
    cmd('YXNBEST 8');
    var moveFullBudget = moveOpts.cutoff === 'nodes' ? 0 : (moveOpts.movetimeMs || fullBudgetMs || 0);
    var moveWaitFull = moveFullBudget > 0;
    var moveWatchdog = fastMode ? Math.min(safetyMs, 2500) : safetyMs;
    var moveTimeout = moveWaitFull
      ? (fastMode ? Math.min(moveFullBudget + 130, fullBudgetMs + 800) : fullBudgetMs + 800)
      : moveWatchdog + 1200;
    var best = await waitForMove(moveTimeout, true, moveWatchdog, moveWaitFull);
    if (token !== scanToken) return;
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
      raw: lines.slice(diagBlock.from, diagBlock.to)
        .filter(function (l) { return l.indexOf('INFO EVAL ') === 0 || l.indexOf('INFO WINRATE ') === 0 || l.indexOf('INFO NODES ') === 0 || l.indexOf('INFO PV DONE') === 0; })
        .slice(-4)
    };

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
      nodes = parseInt(blockInfo('NODES', block), 10) || 0;
      nps = parseInt(blockInfo('SPEED', block), 10) || 0;
      pv = [];
      var pvText = blockInfo('BESTLINE', block) || '';
      var re0 = /(\d+),(\d+)/g, mm0;
      while ((mm0 = re0.exec(pvText)) !== null) pv.push({ x: parseInt(mm0[1], 10), y: parseInt(mm0[2], 10) });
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
      nodes: nodes,
      nps: nps,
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
    if (!opening) {
      var mateNow = (typeof evalMate === 'number' && isFinite(evalMate) && evalMate !== 0);
      var decisiveNow = hasEvalData && (rawWin >= 0.995 || rawWin <= 0.005);
      var simpleDrawNow = !mateNow && !decisiveNow && evalScore !== null && isFinite(evalScore) && Math.abs(evalScore) < 1e-9 &&
        Math.abs(rawWin - 0.5) <= 0.05 && depth >= 8 && i >= 20;
      if (mateNow || decisiveNow) { fastMode = true; fastDecisive = true; }
      else if (simpleDrawNow) { fastMode = true; }
      else if (fastMode && !fastDecisive) { fastMode = false; }
    }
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
    // 同一 token + 同一起始手 + 同一分片已经有一轮在跑：重复投递直接丢弃，绝不并发两轮搜索。
    // 分片模式下每片 shard 不同，去重键必须带上 shard，否则并行分片会被误判为重复而被吞。
    var scanKey = String(msg.token || 0) + '|' + clampInt(msg.startPly, 1, (msg.moves || []).length, 1) + '|' + (msg.shard || 0);
    if (scanInflightKey === scanKey) return;
    scanInflightKey = scanKey;
    scanToken = msg.token || ++scanToken;
    var budget = clampInt(msg.budgetMs, 100, 600000, 5000);
    var rule = msg.ruleId === undefined || msg.ruleId === null ? 0 : Number(msg.ruleId);
    Promise.resolve(scan(scanToken, msg.moves || [], budget, rule, !!msg.skipOpening, msg.options,
      clampInt(msg.startPly, 1, (msg.moves || []).length, 1), clampInt(msg.watchdogMs, 500, 1800000, 15000),
      msg.endPly == null ? null : Number(msg.endPly), Number(msg.shard) || 0, Number(msg.shardCount) || 1))
      .catch(function (err) { reportFault('scanfault', msg.token, err); })
      .then(function () { if (scanInflightKey === scanKey) scanInflightKey = ''; });
    return;
  }
  if (msg.cmd === 'ai' && (msg.purpose === 'puzzle-opponent' || msg.purpose === 'puzzle-hint')) {
    puzzleReply(msg.token, msg.moves || [], msg.aiColor, msg.banned || []);
    return;
  }
  if (msg.cmd === 'ai') {
    scanToken = msg.token || ++scanToken;
    // 单手预算硬上限 20s：局时再长也不允许一步吞掉几分钟，否则观感就是「一直不下子」。
    // app 侧上限 12s，这里留余量给局面复杂度系数（最高 1.5×）。
    var AIbudget = clampInt(msg.budgetMs, 200, 20000, 1500);
    var AIrule = msg.ruleId === undefined || msg.ruleId === null ? 0 : Number(msg.ruleId);
    Promise.resolve(aiMove(scanToken, msg.moves || [], AIbudget, AIrule, msg.options, msg.style, msg.aiColor,
      msg.banned || [], clampInt(msg.candCount, 1, 10, 5), clampInt(msg.watchdogMs, 500, 1800000, 15000)))
      .catch(function (err) { reportFault('aifault', msg.token, err); });
    return;
  }
  if (msg.cmd === 'ai-candidates') {
    scanToken = msg.token || ++scanToken;
    var Cbudget = clampInt(msg.budgetMs, 400, 20000, 1600);
    var Crule = msg.ruleId === undefined || msg.ruleId === null ? 0 : Number(msg.ruleId);
    Promise.resolve(aiCandidateSearch(scanToken, msg.moves || [], Cbudget, Crule, msg.options,
      clampInt(msg.count, 1, 30, 2), msg.aiColor, msg.banned || [],
      clampInt(msg.watchdogMs, 500, 1800000, 15000)))
      .catch(function (err) { reportFault('candidatesfault', msg.token, err); });
    return;
  }
  if (msg.cmd === 'analyze') { analyzeStart(msg); return; }
  if (msg.cmd === 'analyze-stop') { analyzeStop(msg); return; }
  if (msg.cmd === 'analyze-scan') { analyzeScan(msg); return; }
  if (msg.cmd === 'halt') {
    if (scanJob && !scanJob.done) cancelScanJob();
    anPendingScanMsg = null;
    anPendingStartMsg = null;
    if (anSession) anSession.active = false;
    anStopHeartbeat(); // 离开页面/全局停止时一并清掉持续分析心跳
    scanToken++;
    scanInflightKey = ''; // 允许之后用新 token 从断点续算
    if (ENGINE_MULTI) { cmd('STOP'); anWaitEngineIdle(4000); }
    else { anEngineDirty = false; try { cmd('STOP'); } catch (e) {} }
    return;
  }
}
} // end of non-pthread controller branch
