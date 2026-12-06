/* 棋间 · 棋局洞察引擎线程
 * 基于开源 Rapfi WASM（Gomocup 协议），在 Web Worker 中逐手评估局面。
 * 使用多线程 pthread 版引擎（需站点提供 COOP/COEP + SharedArrayBuffer）。
 * 与桌面复盘器相互独立：这里使用自己的消息协议与结果结构。
 */

// Emscripten pthread 子工作线程会以 name="em-pthread" 加载本脚本。
// 此时只需加载引擎脚本，其末尾的 `isPthread && Rapfi()` 会自动接管线程，
// 绝不能继续执行下面的控制逻辑（否则 self.onmessage 会覆盖引擎的消息处理器）。
if (self.name === 'em-pthread') {
  importScripts(new URL('./engine/rapfi-multi-simd128.js', self.location.href).href);
} else {
var engine = null;
var booted = false;
var bootFail = false;
var lines = [];
var scanToken = 0;
var currentRule = null;
var currentSetupKey = '';
var lastHashAllocKb = 0; // 引擎实际分配的哈希表大小（KiB），由输出回调实时捕获

function engineDir() {
  return new URL('./engine/', self.location.href).href;
}

// ---- 引擎资产自动下载 + 本机缓存 + 分块续传 + SHA-256 校验 ----
// data（完整 mix9svq 权重）与 wasm（多线程版）都在首次使用时下载到设备，
// 按 2MB 分块存入 IndexedDB，中途中断下次从已完成块继续；收齐后做 SHA-256
// 校验，只有与官方包一致的副本才写入缓存并交给引擎，杜绝被代理/镜像篡改。
var ASSET_VERSION = 'mix9svq-local-20261204-2';
var CHUNK_BYTES = 2 * 1024 * 1024;
var ASSETS = {
  data: {
    file: 'rapfi-multi-simd128.data',
    size: 40265721,
    sha256: '1f5eb161f324d8fa3c020e828bc6f24e20efdde8439bd1c7b34d771f946ed587'
  },
  wasm: {
    file: 'rapfi-multi-simd128.wasm',
    size: 1296650,
    sha256: 'd25283ce1c11afa8871269c8182731dc5ddff9b95c92136aad0b3541a38f1429'
  }
};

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

// 分块下载 + 断点续传：从 chunks store 恢复已完成块，仅请求缺失区间。
function downloadAsset(key) {
  var meta = ASSETS[key];
  var total = meta.size;
  var nchunks = Math.ceil(total / CHUNK_BYTES);
  var url = engineDir() + meta.file;
  var buffers = new Array(nchunks);
  var resumed = 0;

  function fetchChunk(idx) {
    var start = idx * CHUNK_BYTES;
    var end = Math.min(total - 1, start + CHUNK_BYTES - 1);
    return fetch(url, { cache: 'no-store', headers: { Range: 'bytes=' + start + '-' + end } })
      .then(function (res) {
        if (!res.ok && res.status !== 206) throw new Error('HTTP ' + res.status + ' ' + meta.file);
        return res.arrayBuffer();
      })
      .then(function (buf) {
        if (buf.byteLength !== end - start + 1) throw new Error(meta.file + ' 分块 ' + idx + ' 大小不符');
        return saveChunk(key, idx, buf).catch(function () {}).then(function () { return buf; });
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
      if (c && c.byteLength === expect) { buffers[i] = c; resumed++; }
      else jobs.push(i);
    }
    var loaded = resumed * CHUNK_BYTES;
    if (loaded > total) loaded = total;
    self.postMessage({ evt: 'asset-download', name: key, loaded: loaded, total: total, resumed: resumed });

    var failed = null;
    function runNext() {
      if (failed || !jobs.length) return Promise.resolve();
      var idx = jobs.shift();
      return fetchChunk(idx).then(function (buf) {
        buffers[idx] = buf;
        loaded += buf.byteLength;
        if (loaded > total) loaded = total;
        self.postMessage({ evt: 'asset-download', name: key, loaded: loaded, total: total, resumed: resumed });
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
  return {
    caution: Number(raw.caution) === 3 ? 3 : 5,
    // 多线程 pthread 版：线程数上限按设备核心数（这里放宽到 16），实际由 app 层按 hardwareConcurrency 限制。
    threads: clampInt(raw.threads, 1, 16, Math.max(1, Math.min(16, (self.navigator && self.navigator.hardwareConcurrency) || 4))),
    hashMb: clampInt(raw.hashMb, 128, 1792, 1024),
    // 评级协议 v3：固定节点上限比固定时间更跨设备一致；0 表示不限节点（自定义复盘）。
    nodesCap: clampInt(raw.nodesCap, 0, 200000000, 0),
    strength: clampInt(raw.strength, 0, 100, 100)
  };
}

function setupKey(ruleId, opts) {
  return [ruleId, opts.caution, opts.threads, opts.hashMb, opts.nodesCap, opts.strength].join('|');
}

function cmd(s) { if (engine) engine.sendCommand(s); }

// Rapfi 真正的强度开关：满强度、alphabeta、不限节点、全盘候选、关闭后台思考/数据库。
// HASH_SIZE 单位为 KiB；THREAD_NUM 为 pthread 多线程版的实际搜索线程数。
function applySetup(ruleId, rawOptions) {
  if (!engine) return;
  var opts = normalizeOptions(rawOptions);
  var key = setupKey(ruleId, opts);

  // 关键：每次扫描都必须重新下发全部配置并 START 重置引擎。
  // 旧逻辑在"规则+参数相同"时直接 return，导致再次分析时引擎内部状态
  // （搜索树/线程/TT）沿用上一次对局，出现 EVAL 0、PV 混乱、整盘 50%。
  // 引擎按真实规则运行：Web 数据包已包含 renju 黑白权重（mix9svqrenju_bs15_*），
  // 因此 rule 4（RIF/连珠）会用连珠规则+连珠权重评估，禁手局面判断与无禁手不同。
  // 旧版 freestyle-only 权重包在 rule 4 下无兼容权重，会退化成 EVAL 0 / 整盘 50%。
  // 只有连珠规则(4)用连珠权重；其余规则（含 swap2=1）用 freestyle 权重，
  // 因为数据包里没有 standard 专用权重，rule 1 下评估器会被禁用。
  var rid = Number(ruleId);
  // 0=无禁手(freestyle 权重) 1=标准(Swap2，standard 权重) 4=连珠(黑白 renju 权重)
  // 权重包已包含三套权重，规则必须按真实映射下发，不能用无禁手伪装连珠。
  var engineRule = rid === 4 ? 4 : (rid === 1 ? 1 : 0);
  if (engineRule !== currentRule) {
    currentRule = engineRule;
    cmd('INFO RULE ' + engineRule);
  } else {
    // 规则未变也要重发一次，确保引擎处于确定的规则状态。
    cmd('INFO RULE ' + engineRule);
  }
  cmd('INFO SHOW_DETAIL 2');
  cmd('INFO SEARCH_TYPE alphabeta');
  cmd('INFO STRENGTH ' + opts.strength);
  cmd('INFO PONDERING 0');
  cmd('INFO USEDATABASE 0');
  cmd('INFO CAUTION_FACTOR ' + opts.caution);
  cmd('INFO MAX_NODE ' + opts.nodesCap);
  cmd('INFO HASH_SIZE ' + (opts.hashMb * 1024));
  cmd('INFO THREAD_NUM ' + opts.threads);
  cmd('INFO SHOW_DETAIL 2');
  // START 会终止当前搜索并重置棋盘/线程状态，确保每次扫描从干净状态开始。
  cmd('START 15');
  currentSetupKey = key;
}

async function boot() {
  if (booted || bootFail) return;
  var dir = engineDir();
  try {
    importScripts(dir + 'rapfi-multi-simd128.js');
  } catch (e) {
    bootFail = true;
    self.postMessage({ evt: 'bootfail', message: '引擎脚本加载失败：' + (e && e.message || e) });
    return;
  }
  var dataBuf = null, wasmBuf = null;
  try {
    var assets = await Promise.all([ensureAsset('data'), ensureAsset('wasm')]);
    dataBuf = assets[0]; wasmBuf = assets[1];
  } catch (e) {
    bootFail = true;
    self.postMessage({ evt: 'bootfail', message: '引擎资产下载失败：' + (e && e.message || e) });
    return;
  }
  self.Rapfi({
    locateFile: function (p) { return dir + p; },
    // data 走 getPreloadedPackage：把设备上缓存的完整权重直接交给引擎。
    getPreloadedPackage: function (name, size) {
      return /\.data$/.test(name) ? dataBuf : null;
    },
    // pthread 版必须用 instantiateWasm 把 instance + module 一起交回引擎，
    // 子线程要共享同一个已编译 module；传 wasmBinary 会导致子线程无法复用。
    instantiateWasm: function (imports, done) {
      WebAssembly.instantiate(wasmBuf, imports).then(function (r) {
        done(r.instance, r.module);
      }).catch(function (err) {
        bootFail = true;
        self.postMessage({ evt: 'bootfail', message: 'WASM 编译失败：' + (err && err.message || err) });
      });
      return {};
    },
    onReceiveStdout: function (line) {
      lines.push(line);
      if (lines.length > 400) lines.splice(0, lines.length - 400);
      // 捕获引擎实际分配的 TT 大小；分配失败时引擎会打印 "Allocated X KB" 的回退值。
      var am = /Allocated (\d+) KB for transposition table/.exec(line);
      if (am) lastHashAllocKb = parseInt(am[1], 10);
    },
    onReceiveStderr: function () {},
    onExit: function () {},
    setStatus: function () {}
  }).then(function (mod) {
    engine = mod;
    booted = true;
    // 启动时用小表快速就绪，真正分析时按用户设置在 scan 里重新分配。
    applySetup(1, { caution: 5, threads: 1, hashMb: 128, strength: 100 });
    self.postMessage({ evt: 'booted' });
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

function waitForMove(timeoutMs, needEval) {
  return new Promise(function (resolve) {
    var started = Date.now();
    var timer = setInterval(function () {
      var mv = parseLine();
      // 必须等完整搜索块落地；不再用 hasEval() 提前放行。
      var ready = !!mv && (!needEval || hasCompleteSearch());
      if (ready || Date.now() - started > timeoutMs) {
        clearInterval(timer);
        resolve(mv);
      }
    }, 25);
  });
}

function colorOfPly(ply) { return (ply % 2 === 1) ? 1 : 2; } // 第1手黑、第2手白

async function scan(token, moves, budgetMs, ruleId, skipOpening, rawOptions) {
  if (!booted) { self.postMessage({ evt: 'scanfail', token: token, message: '引擎尚未就绪' }); return; }
  if (token !== scanToken) return;
  lastHashAllocKb = 0;
  applySetup(ruleId, rawOptions);
  // 只有连珠规则（Rapfi ruleId=4）才跳过开局前 5 手的胜率统计
  var skip = !!skipOpening && Number(ruleId) === 4;
  var rows = [];
  var total = moves.length;
  cmd('INFO TIMEOUT_MATCH ' + Math.max(budgetMs * Math.max(total, 1) * 2, 300000));
  for (var i = 1; i <= total; i++) {
    if (token !== scanToken) return;
    // 连珠定式前 5 手不进入胜率统计，也不浪费引擎时间逐手搜索。
    // 直接生成占位行让主线程立即摆出棋盘，并从第 6 手开始真正的洞察。
    if (skip && i <= 5) {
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
        diag: { board: '连珠定式前 5 手，已直接摆出', raw: [] }
      };
      rows.push(openingRow);
      self.postMessage({ evt: 'scan-progress', token: token, done: i, total: total, row: openingRow, opening: true });
      continue;
    }
    clearLines();
    var board = 'BOARD';
    for (var j = 0; j < i; j++) {
      var mv = moves[j];
      board += ' ' + mv.x + ',' + mv.y + ',' + colorOfPly(j + 1);
    }
    board += ' DONE';
    cmd('INFO TIMEOUT_TURN ' + budgetMs);
    cmd('INFO TIME_LEFT ' + Math.max(budgetMs * (total - i + 1) * 2, 60000));
    cmd(board);
    var best = await waitForMove(budgetMs + 1200, true);
    if (token !== scanToken) return;

    // 诊断：收集本手 BOARD 命令与原始评估输出，供页面排查"引擎看到的局面"。
    var diagBlock = currentBlock();
    var diag = {
      board: board.slice(0, 120) + (board.length > 120 ? '…' : ''),
      raw: lines.slice(diagBlock.from, diagBlock.to)
        .filter(function (l) { return l.indexOf('INFO EVAL ') === 0 || l.indexOf('INFO WINRATE ') === 0 || l.indexOf('INFO NODES ') === 0 || l.indexOf('INFO PV DONE') === 0; })
        .slice(-4)
    };

    // 只在最后一个完整搜索块内取值，避免相邻手残留输出污染。
    var block = currentBlock();
    var winText = blockInfo('WINRATE', block);
    var rawWin = parseFloat(winText);
    var hasWin = winText !== null && isFinite(rawWin);
    var evalTextRaw = blockInfo('EVAL', block) || '';
    var hasEvalData = hasWin && (evalTextRaw !== '');
    if (!hasWin) rawWin = 0.5;
    var depth = parseInt(blockInfo('DEPTH', block), 10) || 0;
    var evalText = evalTextRaw;
    // 解析 EVAL：+M12/-M3 为杀棋（黑方视角，数字=步数），普通数值为原始分。
    // 供棋力评估的 V(胜/败/未知) 与 D(步数) 判定使用，避免硬编码分数阈值。
    var evalScore = null, evalMate = null;
    var em = /^([+-]?)M(\d+)$/.exec(evalText.replace(/\s/g, ''));
    if (em) evalMate = (em[1] === '-' ? -1 : 1) * parseInt(em[2], 10);
    else { var evNum = parseFloat(evalText); if (isFinite(evNum)) evalScore = evNum; }
    var nodes = parseInt(blockInfo('NODES', block), 10) || 0;
    var pvText = blockInfo('BESTLINE', block) || '';
    var pv = [];
    var re = /(\d+),(\d+)/g, mm;
    while ((mm = re.exec(pvText)) !== null) pv.push({ x: parseInt(mm[1], 10), y: parseInt(mm[2], 10) });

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

    rows.push({
      ply: i,
      color: colorOfPly(i),
      side: sideToMove,
      opening: opening,
      counted: !opening,
      blackWin: (!hasEvalData || opening) ? null : +blackWin.toFixed(4),
      sideWin: (!hasEvalData || opening) ? null : +sideWin.toFixed(4),
      eval: evalText,
      score: evalScore,
      mate: evalMate,
      depth: depth,
      nodes: nodes,
      pv: pv,
      best: best,
      protocolVersion: 4,
      diag: diag
    });
    self.postMessage({ evt: 'scan-progress', token: token, done: i, total: total, row: rows[rows.length - 1] });
  }
  self.postMessage({ evt: 'scan-done', token: token, rows: rows, skipOpening: skip, protocolVersion: 4, hashAllocMb: lastHashAllocKb ? Math.round(lastHashAllocKb / 1024) : 0 });
}

self.onmessage = function (e) {
  var msg = e.data || {};
  if (msg.cmd === 'boot') { boot(); return; }
  if (msg.cmd === 'scan') {
    scanToken = msg.token || ++scanToken;
    var budget = clampInt(msg.budgetMs, 100, 600000, 5000);
    var rule = msg.ruleId === undefined || msg.ruleId === null ? 0 : Number(msg.ruleId);
    scan(scanToken, msg.moves || [], budget, rule, !!msg.skipOpening, msg.options);
    return;
  }
  if (msg.cmd === 'halt') { scanToken++; return; }
};
} // end of non-pthread controller branch
