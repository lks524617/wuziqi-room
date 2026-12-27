/* 棋间 · 五子棋 —— 界面与交互 */
/* QJ_EMBED_BEGIN */
window.__QJ_WORKER_SRC__ = "/* 棋间 · 棋局洞察引擎线程\n * 基于开源 Rapfi WASM（Gomocup 协议），在 Web Worker 中逐手评估局面。\n * 使用 Rapfi 0.44.01 官方多线程 pthread 版引擎（需站点提供 COOP/COEP + SharedArrayBuffer）。\n * 与桌面复盘器相互独立：这里使用自己的消息协议与结果结构。\n *\n * 引擎来源（v291 起全部接入点统一替换）：\n *   Rapfi 0.44.01 WebAssembly 构建（multi / single simd128 + 40MB NNUE 权重）\n *   由 Meter-Gomoku 网页版专门调试提供：\n *   https://github.com/xiaoxu4452/Meter-Gomoku/tree/main/calc/engine\n *   上游开源项目 Rapfi（作者 dhbloo，GPLv3）：https://github.com/dhbloo/rapfi\n */\n\nvar QJ_WORKER_VERSION = 105; // v329: 超激进改为「进攻大师」——真实威胁分级(活四/四三/双三/活三/静手做杀) + 引擎主变(PV)验证 + 惩罚无后续废冲四 + 远离主战场奇兵加权，预算内仍服从引擎胜率；v326: 解题陪练/提示引擎规则修复——puzzleReply 不再硬编码 Rapfi 规则 1(Swap2)，改用题目 ruleId(连珠有禁手 4 / 无禁手 0)并 setRuleForce 强制重发；思考预算 1.2s→按调用方(陪练 1.7s / 提示 2.0s)，线程/哈希沿用当前配置\n\n// Emscripten pthread 子工作线程会以 name=\"em-pthread\" 加载本脚本。\n// 此时只需加载引擎脚本，其末尾的 `isPthread && Rapfi()` 会自动接管线程，\n// 绝不能继续执行下面的控制逻辑（否则 self.onmessage 会覆盖引擎的消息处理器）。\nif (self.name === 'em-pthread') {\n  // 子线程上下文不经过下方函数声明的初始化，必须内联构造 URL（含 sharecode）。\n  var _eu = new URL('./engine/rapfi-multi-044-simd128.js', self.location.href);\n  var _sc = new URLSearchParams(self.location.search).get('sharecode');\n  if (_sc) _eu.searchParams.set('sharecode', _sc);\n  importScripts(_eu.href);\n} else {\n// 顶层全局错误捕获：脚本加载后再发生的任何未捕获异常（含顶层、异步、setTimeout 回调）\n// 都带 stack 回传主线程，避免只显示「分析线程发生错误」却没有任何详情的黑箱。\ntry {\n  self.addEventListener('error', function (ev) {\n    try {\n      var d = (ev && ev.message) || (ev && ev.error && (ev.error.stack || ev.error.message)) || '顶层脚本错误';\n      self.postMessage({ evt: 'workerfault', token: 0, message: String(d).slice(0, 800) });\n    } catch (e) {}\n  });\n  self.addEventListener('unhandledrejection', function (ev) {\n    try {\n      var r = ev && ev.reason;\n      var d = (r && (r.stack || r.message)) || String(r || '未处理的异步错误');\n      self.postMessage({ evt: 'workerfault', token: 0, message: String(d).slice(0, 800) });\n    } catch (e) {}\n  });\n} catch (e) {}\nvar engine = null;\nvar booted = false;\nvar bootFail = false;\nvar lines = [];\nvar scanToken = 0;\n// ★ 同一轮 scan 的去重键：token|startPly。真实 Worker 里 onmessage 与\n// addEventListener 会各投递一次同一个 MessageEvent，若不去重同一条 scan 会被执行\n// 两次（两轮并发搜索共用一个引擎）——表现为「胜率出来一下就被空壳行覆盖」、\n// 每手耗时翻倍、看门狗次数虚高、完成后逐手全 —。这里在消息层兜底。\nvar scanInflightKey = '';\nvar qjHandledEvents = (typeof WeakSet === 'function') ? new WeakSet() : null;\nvar currentRule = null;\nvar currentSetupKey = '';\nvar lastHashAllocKb = 0; // 引擎实际分配的哈希表大小（KiB），由输出回调实时捕获\nvar lastWatchdogFired = false; // 本次搜索是否被看门狗 STOP 截断\n// 串行命令泵状态（v95）：所有引擎输入必须经此队列逐条间隔下发\nvar cmdQueue = [];\nvar cmdPumpTimer = 0;\nvar lastCmdSentAt = 0, lastStopSentAt = 0;\nvar CMD_GAP_MS = 32;\n\n// ===== 拆棋分析会话（#/analysis）=====\n// 与逐手 scan / 人机 ai 完全独立：分析是「无限搜索 + 实时推帧」，\n// 用户可随时摆子/停手。会话状态只在 analyze 命令下激活，其余命令不受影响。\nvar anSession = null; // { token, mode, msgMode, active, startedAt, lastEmit, movetimeMs }\nvar AN_EMIT_MS = 200; // 实时推帧节流间隔（只推已提交完整轮）\n// 单线程 Rapfi WASM 的 YXNBEST 会同步阻塞 worker 事件循环；非隔离兜底按 1000ms 段长续算（保留 TT、减少重启损耗）。\nvar AN_CHUNK_MS = 1000;\nvar anHeartbeat = 0;  // 持续分析心跳定时器：即使引擎迭代慢也定期刷新 stats，让用户看到引擎在动\n// Rapfi 在 thinking 时只认 STOP，其它命令（包括 YXBOARD/YXNBEST）会被直接吞掉。\n// 参考 Meter 实现：每次开新搜索前先 STOP，等引擎吐出被中断搜索的坐标行证明空闲。\nvar anEngineDirty = false, anIdleTimer = 0, anIdleDeadline = 0, anPendingStartMsg = null;\nvar anBootTail = []; // 诊断：analyzeStart 清缓冲前的引擎输出，确认 stdout 回调是否真的收到过引擎消息\n\nfunction engineDir() {\n  // Blob 引导 Worker 的 self.location 是 blob:，无法解析相对路径；\n  // 主线程在 eval 本脚本前注入绝对引擎目录。\n  if (self.__QJ_ENGINE_BASE__) return self.__QJ_ENGINE_BASE__;\n  return new URL('./engine/', self.location.href).href;\n}\n\n// 托管平台对静态资源做分享码校验：worker/子资源请求不带 sharecode 时会拿到 HTML 外壳，\n// 表现为「脚本加载失败（无错误详情）」或引擎资产下载失败。所有引擎资源都显式透传。\nfunction shareCode() {\n  if (typeof self.__QJ_SHARECODE__ === 'string') return self.__QJ_SHARECODE__;\n  try { return new URLSearchParams(self.location.search).get('sharecode') || ''; }\n  catch (e) { return ''; }\n}\nfunction assetUrl(file) {\n  var url = engineDir() + file;\n  var sc = shareCode();\n  if (sc) url += (url.indexOf('?') >= 0 ? '&' : '?') + 'sharecode=' + encodeURIComponent(sc);\n  return url;\n}\n// 大文件（10MB 权重 / 1.2MB wasm）优先走 jsDelivr 同源仓库镜像：\n// 实测 GitHub Pages 直连在部分网络正文极慢，jsDelivr 浏览器端 1~4 秒完成。\n// 镜像失败自动回退 Pages 原地址，不影响本地/自建托管。\nfunction assetDownloadUrl(file) {\n  var fallback = assetUrl(file);\n  try {\n    var u = new URL(engineDir());\n    var m = /^([^.]+)\\.github\\.io$/i.exec(u.hostname || '');\n    var parts = (u.pathname || '').split('/').filter(Boolean);\n    if (!m || !parts.length) return fallback;\n    return 'https://cdn.jsdelivr.net/gh/' + m[1] + '/' + parts[0] + '@f71d32ca26340b478e50a60b081bc22b628b3974/engine/' + file + '?v=' + encodeURIComponent(ENGINE_SCRIPT_CACHE_VER);\n  } catch (e) { return fallback; }\n}\n// 下载候选源：jsDelivr 主站 + fastly/gcore 镜像 + 原站兜底（去重）。\n// 注意 jsDelivr 单文件上限 20MB：多线程 38MB 权重必须拆成 .p1/.p2/.p3 分发，\n// 否则 jsDelivr 直接 403、只能落到很慢的 GitHub Pages 原站。\nfunction assetUrlCandidates(file) {\n  var primary = assetDownloadUrl(file);\n  if (/^https:\\/\\/cdn\\.jsdelivr\\.net\\//.test(primary)) {\n    var fastly = primary.replace('//cdn.jsdelivr.net/', '//fastly.jsdelivr.net/');\n    var testingcf = primary.replace('//cdn.jsdelivr.net/', '//testingcf.jsdelivr.net/');\n    return [fastly, primary, testingcf].filter(function (u, i, a) { return a.indexOf(u) === i; });\n  }\n  return [primary];\n}\n\n// ---- 引擎资产自动下载 + 本机缓存 + 分块续传 + SHA-256 校验 ----\n// data（完整 mix9svq 权重）与 wasm（多线程版）都在首次使用时下载到设备，\n// 按 2MB 分块存入 IndexedDB，中途中断下次从已完成块继续；收齐后做 SHA-256\n// 校验，只有与官方包一致的副本才写入缓存并交给引擎，杜绝被代理/镜像篡改。\n// 引擎版本由主线程在 boot 消息里按「跨源隔离 + 用户线程设置」决定：\n// - 跨源隔离可用且用户选择多线程：pthread 版（40MB 权重，真并行、深度持续加深）。\n// - 否则：单线程版（10MB 权重，8 秒分段续算降级）。\n// 关键：pthread 子线程派生用的是引擎脚本闭包内的 _scriptName = self.location.href，\n// 外部赋值改不到。所以多线程必须走真实 Worker URL（带 sharecode），\n// 让 em-pthread 分支从真实 insight-worker.js 派生；Blob Worker 的 blob: 地址会失败。\n// 引擎内核：与本地 Meter Gomoku 同版本的上游 Rapfi 0.44.01 官方网页构建（-044-）。\n// 跨源隔离可用时使用 multi-044（支持 pthread 真多线程 + 后台协议线程非阻塞搜索），\n// 非隔离环境兜底 single-044（注意：multi 构建即使 THREAD_NUM=1 也能非阻塞连续搜索，\n// 但 SharedArrayBuffer 仅在跨源隔离下存在，非隔离时必须用 single 构建）。\nvar ENGINE_MULTI = false;\nvar ENGINE_SCRIPT = 'rapfi-single-044-simd128.js';\nvar ASSET_VERSION = 'rapfi044-20261225-v308';\nvar CHUNK_BYTES = 2 * 1024 * 1024;\nvar ASSETS = null;\nfunction chooseEngine(multi) {\n  var isolated = (typeof crossOriginIsolated !== 'undefined' && crossOriginIsolated) &&\n    (typeof SharedArrayBuffer !== 'undefined');\n  ENGINE_MULTI = !!multi && !!isolated;\n  ENGINE_SCRIPT = ENGINE_MULTI ? 'rapfi-multi-044-simd128.js' : 'rapfi-single-044-simd128.js';\n  ASSET_VERSION = 'rapfi044-20261225-v308';\n  // 本地 Meter Gomoku 同款 rapfi-044.data（无 value_readout_knots 参数覆盖；SHA-256 实测核验）。\n  var DATA_044 = {\n    file: 'rapfi-044.data',\n    size: 40264694,\n    parts: [\n      { file: 'rapfi-044.data.p1', size: 13500000 },\n      { file: 'rapfi-044.data.p2', size: 13500000 },\n      { file: 'rapfi-044.data.p3', size: 13264694 }\n    ],\n    sha256: 'f40f4c110b5c678683e0eafbd60047ea73922cfc288409d707e558a6dff8a759'\n  };\n  ASSETS = ENGINE_MULTI ? {\n    data: DATA_044,\n    wasm: {\n      file: 'rapfi-multi-044-simd128.wasm',\n      size: 1228469,\n      sha256: 'b0be2080d83b144686e01d0e6c4065a8debb1d76f3d158348d1435fdcf83740a'\n    }\n  } : {\n    data: DATA_044,\n    wasm: {\n      file: 'rapfi-single-044-simd128.wasm',\n      size: 1198861,\n      sha256: '1aa6a4e095785a289fdb071a8c8a0abc96476856ae69dddba9575f3a49fef689'\n    }\n  };\n}\nchooseEngine(false); // 默认单线程；boot 消息到达时按跨源隔离结果覆盖\n\nfunction openAssetDb() {\n  return new Promise(function (resolve, reject) {\n    if (!self.indexedDB) { reject(new Error('此浏览器不支持 IndexedDB')); return; }\n    var req = indexedDB.open('rapfi-assets', 2);\n    req.onupgradeneeded = function () {\n      var db = req.result;\n      if (!db.objectStoreNames.contains('files')) db.createObjectStore('files');\n      if (!db.objectStoreNames.contains('chunks')) db.createObjectStore('chunks');\n    };\n    req.onsuccess = function () { resolve(req.result); };\n    req.onerror = function () { reject(req.error || new Error('无法打开资产缓存')); };\n  });\n}\n\nfunction dbGet(store, key) {\n  return openAssetDb().then(function (db) {\n    return new Promise(function (resolve, reject) {\n      var tx = db.transaction(store, 'readonly');\n      var req = tx.objectStore(store).get(key);\n      req.onsuccess = function () { resolve(req.result || null); };\n      req.onerror = function () { reject(req.error || new Error('读取缓存失败')); };\n      tx.oncomplete = function () { db.close(); };\n    });\n  });\n}\n\nfunction dbPut(store, key, val) {\n  return openAssetDb().then(function (db) {\n    return new Promise(function (resolve, reject) {\n      var tx = db.transaction(store, 'readwrite');\n      tx.objectStore(store).put(val, key);\n      tx.oncomplete = function () { db.close(); resolve(); };\n      tx.onerror = function () { reject(tx.error || new Error('写入缓存失败')); };\n    });\n  });\n}\n\nfunction dbDelete(store, key) {\n  return openAssetDb().then(function (db) {\n    return new Promise(function (resolve) {\n      var tx = db.transaction(store, 'readwrite');\n      tx.objectStore(store).delete(key);\n      tx.oncomplete = function () { db.close(); resolve(); };\n      tx.onerror = function () { try { db.close(); } catch (e) {} resolve(); };\n    });\n  });\n}\n\nfunction dbClear(store) {\n  return openAssetDb().then(function (db) {\n    return new Promise(function (resolve) {\n      var tx = db.transaction(store, 'readwrite');\n      tx.objectStore(store).clear();\n      tx.oncomplete = function () { db.close(); resolve(); };\n      tx.onerror = function () { try { db.close(); } catch (e) {} resolve(); };\n    });\n  });\n}\n\nfunction sha256(buffer) {\n  if (!self.crypto || !self.crypto.subtle) return Promise.resolve('');\n  return self.crypto.subtle.digest('SHA-256', buffer).then(function (d) {\n    var v = new Uint8Array(d), s = '';\n    for (var i = 0; i < v.length; i++) s += ('0' + v[i].toString(16)).slice(-2);\n    return s;\n  }).catch(function () { return ''; });\n}\n\n// 从 files store 读取已完成资产；版本/大小/哈希三者全对才算命中。\nfunction loadCachedAsset(key) {\n  var meta = ASSETS[key];\n  return dbGet('files', meta.file).then(function (rec) {\n    if (!rec || rec.version !== ASSET_VERSION || !rec.buffer || rec.buffer.byteLength !== meta.size) return null;\n    if (rec.sha256 && rec.sha256 !== meta.sha256) return null;\n    return rec.buffer;\n  }).catch(function () { return null; });\n}\n\nfunction chunkKey(key, idx) { return ASSETS[key].file + '|' + ASSET_VERSION + '|' + idx; }\n\nfunction saveChunk(key, idx, buf) { return dbPut('chunks', chunkKey(key, idx), buf); }\nfunction getChunk(key, idx) { return dbGet('chunks', chunkKey(key, idx)); }\n\n// 整文件下载 + 本机分块缓存 + 断点续传。\n// 关键：不再发 Range 请求——GitHub Pages 的 206 响应在部分网络下「头已到、正文永不来」，\n// 表现为进度永久停在 0%。改为一次 GET 拿整文件，用 ReadableStream 实时报进度，\n// 到达后本地切成 2MB 块写 IndexedDB；下次只补缺失块，仍然支持断点续传。\n// v313 竞速下载：完整读入正文才返回；8.5s 无字节立即中止；10s 宽限期后每 5s 窗口不足 450KB 判为降速流淘汰。\n// 单流异常断连/大小不符/SHA-256 错误均 reject，交给外层多源竞速自动重开新连接。\nfunction fetchStreamBuffer(url, expectBytes, ctl, onBytes, hardMs) {\n  return new Promise(function (resolve, reject) {\n    var done = false, hardTimer = 0, idleTimer = 0, winTimer = 0, winBytes = 0;\n    var tStart = Date.now(), got = 0;\n    function cleanup() { clearTimeout(hardTimer); clearTimeout(idleTimer); clearInterval(winTimer); }\n    function fail(msg) {\n      if (done) return; done = true; cleanup();\n      try { ctl && ctl.abort(); } catch (e) {}\n      reject(new Error(msg));\n    }\n    function armIdle() {\n      clearTimeout(idleTimer);\n      idleTimer = setTimeout(function () { fail('8.5s 无数据'); }, 8500);\n    }\n    armIdle();\n    hardTimer = setTimeout(function () { fail('超过硬时限 ' + hardMs + 'ms'); }, hardMs || 50000);\n    var opts = { cache: 'no-store' };\n    if (ctl) opts.signal = ctl.signal;\n    fetch(url, opts).then(function (res) {\n      if (done) return;\n      if (!res.ok) { fail('HTTP ' + res.status); return; }\n      if (!res.body || !res.body.getReader) {\n        return res.arrayBuffer().then(function (b) {\n          if (done) return;\n          if (expectBytes && b.byteLength !== expectBytes) { fail('大小不符 ' + b.byteLength); return; }\n          done = true; cleanup(); onBytes && onBytes(b.byteLength);\n          resolve(b);\n        });\n      }\n      var reader = res.body.getReader(), chunks = [];\n      winBytes = 0;\n      winTimer = setInterval(function () {\n        if (done) return;\n        var now = Date.now();\n        if (now - tStart > 10000 && got - winBytes < 450 * 1024) {\n          try { reader.cancel(); } catch (e) {}\n          fail('流降速淘汰 (' + (got - winBytes) + 'B/5s)');\n        }\n        winBytes = got;\n      }, 5000);\n      function pump() {\n        if (done) return;\n        return reader.read().then(function (r) {\n          if (done) return;\n          if (r.done) {\n            if (expectBytes && got !== expectBytes) { fail('大小不符 ' + got + '/' + expectBytes); return; }\n            var out = new Uint8Array(got), off = 0;\n            for (var i = 0; i < chunks.length; i++) { out.set(chunks[i], off); off += chunks[i].byteLength; }\n            done = true; cleanup();\n            resolve(out.buffer);\n            return;\n          }\n          chunks.push(r.value); got += r.value.byteLength;\n          onBytes && onBytes(got);\n          armIdle();\n          return pump();\n        });\n      }\n      return pump().catch(function () { fail('读取中断'); });\n    }).catch(function () { fail('连接失败'); });\n  });\n}\n\nfunction fetchPartRaced(file, expectBytes, onGot) {\n  var sources = partRaceSources(file);\n  function runRound(roundNo) {\n    return new Promise(function (resolve, reject) {\n      var settled = false, finishedFails = 0, ctrls = [], timers = [];\n      var candGot = sources.map(function () { return 0; });\n      function report() {\n        var m = 0;\n        for (var k = 0; k < candGot.length; k++) if (candGot[k] > m) m = candGot[k];\n        onGot(m);\n      }\n      function abortAll() {\n        ctrls.forEach(function (c) { try { c.abort(); } catch (e) {} });\n        timers.forEach(function (t) { clearTimeout(t); });\n      }\n      function oneFail() {\n        if (settled) return;\n        if (++finishedFails >= sources.length) {\n          settled = true; abortAll();\n          if (roundNo < 4) {\n            onGot(0);\n            setTimeout(function () { runRound(roundNo + 1).then(resolve, reject); }, 600);\n          } else {\n            reject(new Error('所有下载源均失败：' + file + '（已重试4轮）'));\n          }\n        }\n      }\n      sources.forEach(function (src, i) {\n        var t = setTimeout(function () {\n          if (settled) return;\n          var u = src.u;\n          if (roundNo > 1) u += (u.indexOf('?') >= 0 ? '&' : '?') + '_r=' + roundNo + '_' + Date.now() + '_' + i;\n          var ctl = (typeof AbortController === 'function') ? new AbortController() : null;\n          if (ctl) ctrls.push(ctl);\n          fetchStreamBuffer(u, expectBytes, ctl, function (bytes) { candGot[i] = bytes; report(); }, roundNo === 1 ? 45000 : 40000)\n            .then(function (buf) {\n              if (settled) return;\n              settled = true; abortAll();\n              onGot(expectBytes);\n              resolve(buf);\n            }).catch(function () { oneFail(); });\n        }, roundNo === 1 ? src.d : src.d * 0.5);\n        timers.push(t);\n      });\n    });\n  }\n  return runRound(1);\n}\n\n// 多段资产（多线程权重）：3 段并行，每段同时竞速 fastly / cdn（0ms 立即发）与 testingcf（1.2s 保底加入），\n// 谁先完整读完该段正文用谁并立即中止其余流；彻底摒弃 15KB/s 的 Pages 原站与挂死的 gcore。\nfunction partRaceSources(file) {\n  var primary = assetDownloadUrl(file);\n  if (/^https:\\/\\/cdn\\.jsdelivr\\.net\\//.test(primary)) {\n    return [\n      { u: primary.replace('//cdn.jsdelivr.net/', '//fastly.jsdelivr.net/'), d: 0 },\n      { u: primary, d: 0 },\n      { u: primary.replace('//cdn.jsdelivr.net/', '//testingcf.jsdelivr.net/'), d: 1200 }\n    ];\n  }\n  return [{ u: primary, d: 0 }];\n}\n\nfunction downloadAssetParts(key) {\n  var meta = ASSETS[key], parts = meta.parts, total = meta.size;\n  var gotByPart = parts.map(function () { return 0; });\n  function sumGot() {\n    var s = 0;\n    for (var k = 0; k < gotByPart.length; k++) s += gotByPart[k];\n    return Math.min(total, s);\n  }\n  self.postMessage({ evt: 'asset-download', name: key, loaded: 0, total: total, resumed: 0 });\n  return Promise.all(parts.map(function (part, idx) {\n    return fetchPartRaced(part.file, part.size, function (g) {\n      gotByPart[idx] = g;\n      self.postMessage({ evt: 'asset-download', name: key, loaded: sumGot(), total: total, resumed: 0 });\n    }).then(function (buf) {\n      if (!buf || buf.byteLength !== part.size) throw new Error(part.file + ' 下载后大小不符');\n      return buf;\n    });\n  })).then(function (buffers) {\n    var out = new Uint8Array(total), off = 0;\n    for (var k = 0; k < buffers.length; k++) { out.set(new Uint8Array(buffers[k]), off); off += buffers[k].byteLength; }\n    if (off !== total) throw new Error(meta.file + ' 分段总大小不符（' + off + '/' + total + '）');\n    var buffer = out.buffer;\n    self.postMessage({ evt: 'asset-verify', name: key });\n    return sha256(buffer).then(function (hash) {\n      if (hash && hash !== meta.sha256) throw new Error(meta.file + ' 校验失败，已丢弃损坏副本');\n      return dbPut('files', meta.file, {\n        version: ASSET_VERSION, buffer: buffer, sha256: hash || meta.sha256, savedAt: Date.now()\n      }).catch(function () {}).then(function () { return buffer; });\n    });\n  });\n}\n\nfunction downloadAsset(key) {\n  var meta = ASSETS[key];\n  if (meta.parts && meta.parts.length) return downloadAssetParts(key);\n  var total = meta.size;\n  var nchunks = Math.ceil(total / CHUNK_BYTES);\n  var buffers = new Array(nchunks);\n  var resumed = 0;\n  var resumedBytes = 0;\n  var fullFile = null;\n  // v313：wasm 等小体积二进制同样用 fastly/cdn/testingcf 完整正文竞速，杜绝 15KB/s 原站挂起。\n  var fullFile = null;\n  function fetchFull() {\n    if (fullFile) return Promise.resolve(fullFile);\n    return fetchPartRaced(meta.file, total, function (shown) {\n      self.postMessage({ evt: 'asset-download', name: key, loaded: Math.max(resumedBytes, shown), total: total, resumed: resumed });\n    }).then(function (buf) {\n      fullFile = buf;\n      self.postMessage({ evt: 'asset-download', name: key, loaded: total, total: total, resumed: resumed });\n      return buf;\n    });\n  }\n\n  function fetchChunk(idx) {\n    var start = idx * CHUNK_BYTES;\n    var end = Math.min(total - 1, start + CHUNK_BYTES - 1);\n    return fetchFull().then(function (buf) {\n      var slice = buf.slice(start, end + 1);\n      return saveChunk(key, idx, slice).catch(function () {}).then(function () { return slice; });\n    });\n  }\n\n  // 先并行探测本地已有块，缺的才走网络。\n  var restores = [];\n  for (var r = 0; r < nchunks; r++) restores.push(getChunk(key, r));\n  return Promise.all(restores).then(function (cached) {\n    var jobs = [];\n    for (var i = 0; i < nchunks; i++) {\n      var expect = Math.min(CHUNK_BYTES, total - i * CHUNK_BYTES);\n      var c = cached[i];\n      if (c && c.byteLength === expect) { buffers[i] = c; resumed++; resumedBytes += expect; }\n      else jobs.push(i);\n    }\n    if (resumedBytes > total) resumedBytes = total;\n    self.postMessage({ evt: 'asset-download', name: key, loaded: resumedBytes, total: total, resumed: resumed });\n\n    var failed = null;\n    function runNext() {\n      if (failed || !jobs.length) return Promise.resolve();\n      var idx = jobs.shift();\n      return fetchChunk(idx).then(function (buf) {\n        buffers[idx] = buf;\n        // 下载进度已在 fetchFull 的流读取里逐块上报，这里不再重复累加，避免 0→200%。\n      }).catch(function (e) { failed = e; }).then(runNext);\n    }\n    return runNext().then(function () {\n      if (failed) throw failed;\n      var out = new Uint8Array(total), off = 0;\n      for (var k = 0; k < nchunks; k++) {\n        if (!buffers[k]) throw new Error(meta.file + ' 分块 ' + k + ' 缺失');\n        out.set(new Uint8Array(buffers[k]), off);\n        off += buffers[k].byteLength;\n      }\n      return out.buffer;\n    });\n  }).then(function (buffer) {\n    self.postMessage({ evt: 'asset-verify', name: key });\n    return sha256(buffer).then(function (hash) {\n      if (hash && hash !== meta.sha256) {\n        // 副本与官方哈希不符：清掉所有块，下次从头重下。\n        return dbClear('chunks').then(function () {\n          throw new Error(meta.file + ' 校验失败，已丢弃损坏副本');\n        });\n      }\n      return dbPut('files', meta.file, {\n        version: ASSET_VERSION, buffer: buffer, sha256: hash || meta.sha256, savedAt: Date.now()\n      }).catch(function () {}).then(function () {\n        return dbClear('chunks').catch(function () {}).then(function () { return buffer; });\n      });\n    });\n  });\n}\n\n// 同一资产最多尝试两次；缓存命中直接返回。\nfunction ensureAsset(key) {\n  return loadCachedAsset(key).then(function (buf) {\n    if (buf) { self.postMessage({ evt: 'asset-cached', name: key }); return buf; }\n    self.postMessage({ evt: 'asset-start', name: key });\n    return downloadAsset(key).catch(function (e1) {\n      // 第一次失败多为网络抖动/损坏块，清块后再试一次。\n      return dbClear('chunks').catch(function () {}).then(function () {\n        self.postMessage({ evt: 'asset-retry', name: key, message: (e1 && e1.message) || '下载失败，正在重试' });\n        return downloadAsset(key);\n      });\n    }).then(function (buf) {\n      self.postMessage({ evt: 'asset-saved', name: key });\n      return buf;\n    });\n  });\n}\n\nfunction clampInt(v, min, max, fallback) {\n  var n = Math.round(Number(v));\n  if (!isFinite(n)) return fallback;\n  return Math.max(min, Math.min(max, n));\n}\n\nfunction normalizeOptions(raw) {\n  raw = raw || {};\n  // HASH_SIZE 单位 KiB，直接传给引擎的 setMemoryLimit；wasm 线性内存上限 2GB，\n  // 留余量给 NNUE 权重/栈/堆，哈希表最高 1792MB（约 1.75GB）。\n  var cutoff = raw.cutoff === 'hybrid' || raw.cutoff === 'movetime' ? raw.cutoff : 'nodes';\n  return {\n    // Rapfi 的 CAUTION_FACTOR：3 = square3_line4（本地 Meter 默认，推荐），5 = 全盘（慢且浅）。\n    // 只有调用方明确选 5 才用全盘，其余一律回到本地 Meter 默认 3。\n    caution: Number(raw.caution) === 5 ? 5 : 3,\n    // 多线程 pthread 版：按调用端（拆棋 / 洞察设备自检）传入的线程数，上限 16。\n    // 单线程引擎仍固定 1，避免给 single build 下发 pthread 参数。\n    // 旧实现这里硬编码 threads:1，导致界面设多少线程引擎都只跑 1 线程（速度只有几十 K nps）。\n    // 实测 i5-12400(6P/12T) 上 threads=8 + hashMb=256（与官方 Meter 网页版默认完全一致）收敛最深最稳：\n    // P13 10s 达 d22 J6 54.7%/d22、12s 达 d23 稳定不回跳；512MB 哈希/超 8 线程反而增加 TT 争用拖慢加深。\n    threads: ENGINE_MULTI ? clampInt(raw.threads, 1, 16, Math.min(16, Math.max(1, Number(navigator.hardwareConcurrency) || 8))) : 1,\n    hashMb: clampInt(raw.hashMb, 128, 1536, 256),\n    // 评级档只走 nodes，绝不下发有效的 TIMEOUT_TURN；其它档按节点/时间先到为准。\n    cutoff: cutoff,\n    nodesCap: clampInt(raw.nodesCap, 0, 200000000, 0),\n    movetimeMs: clampInt(raw.movetimeMs, 0, 600000, 0),\n    ttClear: raw.ttClear === 'move' ? 'move' : 'game',\n    watchdogMs: clampInt(raw.watchdogMs, 500, 1800000, 15000),\n    reset: !!raw.reset,\n    strength: clampInt(raw.strength, 0, 100, 100),\n    deepAnalysis: raw.deepAnalysis ? 1 : 0,\n    // 人机档「选择性失误」（JS 侧选点策略，不是引擎参数，不进 setupKey）：\n    // 满强度 Rapfi 给出 multiPV 候选后，以 slipRate 概率改走胜率损失 ≤ slipLoss 的次优候选。\n    // 目的：模拟职业高手在复杂局面的判断偏差，而不是整局砍深度（砍深度会连定式/基本防守都走错）。\n    slipRate: Math.max(0, Math.min(1, Number(raw.slipRate) || 0)),\n    slipLoss: Math.max(0, Math.min(0.40, Number(raw.slipLoss) || 0))\n  };\n}\n\nfunction setupKey(ruleId, opts) {\n  return [ruleId, opts.caution, opts.threads, opts.hashMb, opts.cutoff,\n    opts.nodesCap, opts.movetimeMs, opts.ttClear, opts.strength, opts.deepAnalysis].join('|');\n}\n\n// 串行命令泵（v95 核心修复）：\n// 1) multi-044 WASM 胶水层 Module.sendCommand 每次 push 一行并 loop_ready++，而 std::cin 会把\n//    stdin_queue 里所有行一次性预读进内部缓冲——同一 JS tick 无间隔连发多条命令时，最后一条命令\n//    会滞留在 std::cin 缓冲里而 loop_ready 已归零，协议线程永久休眠（实测 YXNBEST 滞留 10~12 秒\n//    直到外部再发 STOP 才突然唤醒，引发后续 YXBOARD 在 thinking 下被吞）。逐条间隔 CMD_GAP_MS(32ms)\n//    下发已在 WASM 实测 100% 杜绝命令滞留。\n// 2) 引擎 thinking 时 runProtocol 直接丢弃除 STOP 以外的所有命令（含 INFO RULE / THREAD_NUM /\n//    YXBLOCKRESET / YXBOARD / YXNBEST），所以非 STOP 命令一律等 engineBusy=false（裸坐标回调确认空闲）\n//    后再发出；若引擎仍在思考而队列积压新指令，泵自动先补发 STOP 把引擎收回空闲态。\nfunction pumpSchedule(delayMs) {\n  if (cmdPumpTimer) return;\n  cmdPumpTimer = setTimeout(function () {\n    cmdPumpTimer = 0;\n    pumpStep();\n  }, Math.max(0, delayMs || 0));\n}\n\nfunction pumpStep() {\n  if (!engine || !booted) { cmdQueue.length = 0; return; }\n  if (!cmdQueue.length) return;\n  var now = Date.now();\n  var wait = CMD_GAP_MS - (now - lastCmdSentAt);\n  if (wait > 0) { pumpSchedule(wait); return; }\n  var head = cmdQueue[0];\n  var isStop = /^STOP\\b/.test(head);\n  if (engineBusy && !isStop) {\n    if (now - lastStopSentAt > 700) {\n      lastCmdSentAt = now; lastStopSentAt = now;\n      try { engine.sendCommand('STOP'); } catch (e) {}\n      pumpSchedule(CMD_GAP_MS);\n    } else {\n      pumpSchedule(100);\n    }\n    return;\n  }\n  cmdQueue.shift();\n  now = Date.now();\n  lastCmdSentAt = now;\n  if (isStop) lastStopSentAt = now;\n  // v316：屏障命令真正下发到引擎后开始计时等 FORBID 应答\n  if (/^YXSHOWFORBID\\b/.test(head) && anPrepBarrier && !anPrepBarrier.sent) {\n    anPrepBarrier.sent = true;\n    anArmPrepTimer(anPrepBarrier.token);\n  }\n  if (/^(YXNBEST|YXSEARCHDEFEND|YXBALANCEONE|YXBALANCETWO|BEGIN|BOARD|TURN|YXTURN)\\b/.test(head)) engineBusy = true;\n  if (/^(YXNBEST|YXSEARCHDEFEND|YXBALANCEONE|YXBALANCETWO)\\b/.test(head) && anSession && anSession.active) anSession.dispatched = true;\n  try {\n    engine.sendCommand(head);\n  } catch (e) {\n    if (/^(YXNBEST|YXSEARCHDEFEND|YXBALANCEONE|YXBALANCETWO)\\b/.test(head)) engineBusy = false;\n  }\n  // 单线程 build 的 sendCommand 会同步阻塞到本段搜索结束（onReceiveStdout 已同步把 engineBusy 归 false），\n  // 因此无论单/多线程都在 sendCommand 返回后再排下一次泵，绝不并发重叠。\n  pumpSchedule(CMD_GAP_MS);\n}\n\nfunction cmd(s) {\n  if (!engine) return;\n  var t = String(s || '');\n  if (!t) return;\n  if (/^STOP\\b/.test(t)) {\n    for (var si = 0; si < cmdQueue.length; si++) { if (/^STOP\\b/.test(cmdQueue[si])) return; }\n  }\n  cmdQueue.push(t);\n  pumpSchedule(0);\n}\n// applySetup 改过此项后必须记住，否则扫描临时切到 CAUTION_FACTOR 3 后，\n// 下一次普通分析会继承 3（候选范围变窄），或反之扫描继承 5（候选暴涨）。\nvar currentCaution = 3;\nvar currentDeep = 0;\nvar currentHashMb = 0, currentThreads = 0, currentMaxDepth = -1, currentMaxNode = -1;\nvar currentStrength = -1, currentPondering = -1, currentUseDb = -1;\nvar currentTimeoutTurn = -1, currentTimeLeft = -1, currentTimeoutMatch = -1;\n\n// YXBOARD C4 精确编码（站点 config.toml 为 coord_conversion_mode=\"flipY_X\"，已在 WASM 上非对称坐标实测验证）：\n// - 站点 {x=列号 A=0..O=14, y=距顶行号(0=第15行)}，与引擎内部 Pos(col,rank0) 映射要求输入 token 为 (y, x, flag)，\n//   即第一个数是 m.y（距顶行号），第二个数是 m.x（列号）；实测非对角唯一胜 C11(x=2,y=4) 输入 '4,2'、引擎回 '4,2'；\n// - 输出坐标对同样按 (p,q) = (y, x) 还原为站点 {x: q, y: p}（两个数交换！），例：裸输出 '4,2' -> {x:2,y:4}='C11'，\n//   FORBID '0806' -> {x:06, y:08}={x:6,y:8}='G7'（非对角禁手实测一致）；\n// - flag 1=SELF(黑)、2=OPPO(白)（首 flag 为 1 时引擎设定 selfColor=BLACK）；\n// - 首子为白时前置 '-1,-1,1'（黑方 PASS，使后续 flag=2 被识别为白子）；行尾必须带 ' DONE'。\nfunction buildYxboard(moves) {\n  moves = moves || [];\n  var parts = [];\n  if (moves.length > 0 && Number(moves[0].color) === 2) parts.push('-1,-1,1');\n  for (var j = 0; j < moves.length; j++) {\n    var m = moves[j];\n    var fl = Number(m.color) === 2 ? 2 : (Number(m.color) === 1 ? 1 : (j % 2 === 0 ? 1 : 2));\n    parts.push((m.y | 0) + ',' + (m.x | 0) + ',' + fl);\n  }\n  return 'YXBOARD' + (parts.length ? ' ' + parts.join(' ') : '') + ' DONE';\n}\n\nfunction setRule(ruleId) {\n  var rid = Number(ruleId);\n  var engineRule = rid === 4 ? 4 : (rid === 2 ? 2 : (rid === 1 ? 1 : (rid === 5 ? 5 : (rid === 6 ? 6 : 0))));\n  if (currentRule !== engineRule) {\n    currentRule = engineRule;\n    cmd('INFO RULE ' + engineRule);\n    currentCaution = 0; // 切换规则可能重置候选范围/内部局面参数，下一行 diff 补发\n  }\n  if (currentDeep !== 2) { currentDeep = 2; cmd('INFO SHOW_DETAIL 2'); }\n}\n\n// v316：每次分析开局强制重发 INFO RULE / SHOW_DETAIL（幂等；Rapfi 仅在规则值变化时清空 TT）。\n// 即使历史上某条 INFO RULE 在引擎 thinking 时被丢弃、或 JS 缓存 currentRule 与引擎真实规则脱节，\n// 下一次分析也一定把规则校正为界面所选规则，杜绝「界面有禁手、引擎按自由规则算」。\nfunction setRuleForce(ruleId) {\n  var rid = Number(ruleId);\n  var engineRule = rid === 4 ? 4 : (rid === 2 ? 2 : (rid === 1 ? 1 : (rid === 5 ? 5 : (rid === 6 ? 6 : 0))));\n  currentRule = engineRule;\n  cmd('INFO RULE ' + engineRule);\n  currentCaution = 0; // 强制随后的 applyConfig 重发 CAUTION_FACTOR 3/5\n  currentDeep = 2;\n  cmd('INFO SHOW_DETAIL 2');\n}\n\n// 只在配置真正变化时下发 THREAD_NUM / HASH_SIZE / CAUTION_FACTOR：\n// 避免每步重发 HASH_SIZE 重分配哈希表（清 TT、卡内存）和 CAUTION_FACTOR 触发内部重建。\nfunction applyConfig(opts) {\n  opts = opts || {};\n  var wantT = ENGINE_MULTI ? clampInt(opts.threads, 1, 16, Math.min(16, Math.max(1, Number(navigator.hardwareConcurrency) || 8))) : 1;\n  if (wantT !== currentThreads) { currentThreads = wantT; cmd('INFO THREAD_NUM ' + wantT); }\n  var wantH = clampInt(opts.hashMb, 128, 1536, 256);\n  if (wantH !== currentHashMb) { currentHashMb = wantH; lastHashAllocKb = 0; cmd('INFO HASH_SIZE ' + (wantH * 1024)); }\n  var wantC = Number(opts.caution) === 5 ? 5 : 3;\n  if (wantC !== currentCaution) { currentCaution = wantC; cmd('INFO CAUTION_FACTOR ' + wantC); }\n}\n\n// 满强度搜索参数（本地 Meter 同口径）：MAX_DEPTH 99、MAX_NODE 0（分析不限节点）、STRENGTH 100、\n// PONDERING 0、USEDATABASE 0。绝不发送 INFO SEARCH_TYPE（C++ 源码会 Engine.clear(true) 清空 TT）、\n// 绝不发送 INFO DEEP_ANALYSIS（044 内核不支持该参数，会刷 Unknown Info Parameter）。\nfunction applyStrength(opts) {\n  opts = opts || {};\n  var md = clampInt(opts.maxDepth, 1, 200, 99);\n  if (md !== currentMaxDepth) { currentMaxDepth = md; cmd('INFO MAX_DEPTH ' + md); }\n  var mn = opts.nodesCap != null ? clampInt(opts.nodesCap, 0, 200000000, 0) : 0;\n  if (mn !== currentMaxNode) { currentMaxNode = mn; cmd('INFO MAX_NODE ' + mn); }\n  var st = clampInt(opts.strength, 0, 100, 100);\n  if (st !== currentStrength) { currentStrength = st; cmd('INFO STRENGTH ' + st); }\n  if (currentPondering !== 0) { currentPondering = 0; cmd('INFO PONDERING 0'); }\n  if (currentUseDb !== 0) { currentUseDb = 0; cmd('INFO USEDATABASE 0'); }\n}\n\n// 时间控制（v99 真无限分析模式）：\n//   movetimeMs <= 0（拆棋页「计算分析」/全盘扫描/单点深算的持续分析）：\n//     TIMEOUT_MATCH 0 + TIMEOUT_TURN 0 -> Rapfi setTimeControl(0, 0) 进入 Infinite（timeLimit=false、\n//     isAnalysisMode()=true）。搜索不再受 OptiTime 时间管理约束、也不会从 TIME_LEFT 扣减余额，\n//     只有 STOP（用户停止/摆子/切规则）或引擎秒解（立即成五）才会吐出裸坐标。\n//   v98 及以前发的是 TIMEOUT_TURN 3600000 + TIME_LEFT/TIMEOUT_MATCH 6000000，timeLimit=true：\n//     引擎跑完自己的 OptiTime（20261226 原生 044 实测 OptiTime 285s / MaxTime 857s）会自然打印裸坐标，\n//     worker 把它当「分析完成」发 analyze-done，界面便莫名停算、要再点一次计算分析；更糟的是每次搜索还从\n//     TIME_LEFT 扣减用时，拆棋越久预算越短（OptiTime 约 = 剩余时间/22），最后几秒就停。\n//   movetimeMs > 0（复盘报告/逐手洞察/有限思考）：Turn-only 计时：TIMEOUT_MATCH 0 + TIMEOUT_TURN=N。\n// 发送顺序固定先 TIMEOUT_MATCH 再 TIMEOUT_TURN：后发的 TIMEOUT_TURN 会按「当前 matchTime」重新 setTimeControl，\n// 必须确保那时 matchTime 已是 0，否则会被解析成 Match+Turn 模式而不是 Turn-only / Infinite。\nfunction applyTimeControl(movetimeMs) {\n  var turn = Number(movetimeMs) > 0 ? Math.round(Number(movetimeMs)) : 0;\n  if (currentTimeoutMatch !== 0) { currentTimeoutMatch = 0; cmd('INFO TIMEOUT_MATCH 0'); }\n  if (turn !== currentTimeoutTurn) { currentTimeoutTurn = turn; cmd('INFO TIMEOUT_TURN ' + turn); }\n  if (currentTimeLeft !== 2147483647) { currentTimeLeft = 2147483647; cmd('INFO TIME_LEFT 2147483647'); }\n}\n\nfunction applySetup(ruleId, rawOptions, forceReset) {\n  if (!engine) return null;\n  var opts = normalizeOptions(rawOptions);\n  setRule(ruleId);\n  applyConfig(opts);\n  applyStrength(opts);\n  applyTimeControl(opts.cutoff !== 'nodes' && opts.movetimeMs > 0 ? opts.movetimeMs : 0);\n  if (forceReset || opts.ttClear === 'move') cmd('YXHASHCLEAR');\n  currentSetupKey = setupKey(ruleId, opts);\n  return opts;\n}\n\nfunction applyLimits(opts) {\n  opts = opts || {};\n  applyStrength(opts);\n  applyTimeControl(opts.cutoff !== 'nodes' && opts.movetimeMs > 0 ? opts.movetimeMs : 0);\n}\n\n/* ===== 官方 Meter calc worker 同款整轮提交解析（pend / commitRound / sortPvs） =====\n * 只把「完整一轮所有 MultiPV 都收到 INFO PV DONE」的结果提交到 rPvs；\n * 新轮 PV0 单独到达时只进 pend，绝不与上一轮 PV1..Pn 拼成半轮假帧推给 UI。\n * 所有 PV 使用互不改写的独立对象，提交后的 rPvs 在下一轮结束前保持不变。\n */\nvar rPvs = [], rPend = [], rPendNumPv = 0, rPvIdx = -1, rCur = null;\nvar rGlob = { speed: 0, totaltime: 0, totalnodes: 0 };\nvar rLastBare = [], rSawPv = false;\n\nfunction resetRoundParser() {\n  rPvs = []; rPend = []; rPendNumPv = 0; rPvIdx = -1; rCur = null;\n  rGlob = { speed: 0, totaltime: 0, totalnodes: 0 };\n  rLastBare = []; rSawPv = false;\n}\n\nfunction rEvalNum(v) {\n  if (v == null || v === '') return null;\n  var s = String(v).trim(), sign = 1;\n  if (s[0] === '-') { sign = -1; s = s.slice(1); } else if (s[0] === '+') { s = s.slice(1); }\n  if (/^M/i.test(s)) return sign * (9900 + (parseInt(s.slice(1), 10) || 0));\n  var n = parseFloat(s);\n  return Number.isFinite(n) ? sign * n : null;\n}\n\nfunction rSortPvs(list, upto) {\n  var held = [];\n  for (var i = 0; i <= upto && i < list.length; i++) if (list[i] && list[i].pv && list[i].pv.length) held.push(list[i]);\n  held.sort(function (a, b) {\n    var va = rEvalNum(a.eval), vb = rEvalNum(b.eval);\n    if (va == null && vb == null) return 0;\n    if (va == null) return 1;\n    if (vb == null) return -1;\n    return vb - va;\n  });\n  var j = 0;\n  for (var k = 0; k <= upto && k < list.length; k++) if (list[k] && list[k].pv && list[k].pv.length) list[k] = held[j++];\n}\n\nvar rLastCommitAt = 0;\nfunction rCommitRound() {\n  rPvIdx = -1; rCur = null;\n  var n = rPendNumPv > 0 ? rPendNumPv : rPend.length;\n  var out = [];\n  for (var i = 0; i < rPend.length && i < n; i++) {\n    var p = rPend[i];\n    if (p && p.pv && p.pv.length) out.push(p);\n  }\n  if (!out.length) return false;\n  rPvs = out;\n  rLastCommitAt = Date.now();\n  rPend = []; rPendNumPv = 0;\n  return true;\n}\n\nfunction roundFeed(raw) {\n  var line = String(raw || '').replace(/\\r/g, '').trim();\n  var res = { isBare: false, committed: false };\n  if (!line) return res;\n  if (line === 'INFO PV DONE') {\n    var doneIdx = rPvIdx;\n    if (doneIdx >= 0 && rCur) { rPend[doneIdx] = rCur; rSortPvs(rPend, doneIdx); }\n    rCur = null; rPvIdx = -1;\n    if (doneIdx >= 0 && rPendNumPv > 0 && doneIdx + 1 >= rPendNumPv) {\n      res.committed = rCommitRound();\n    }\n    return res;\n  }\n  if (line.indexOf('INFO PV ') === 0) {\n    var idx = +line.slice(8);\n    if (!Number.isFinite(idx) || idx < 0) return res;\n    if (idx === 0) { rPend = []; rPendNumPv = 0; }\n    rPvIdx = idx;\n    rCur = { win: null, eval: '', depth: 0, seldepth: 0, nodes: 0, nps: 0, pv: [] };\n    rPend[idx] = rCur;\n    rSawPv = true;\n    return res;\n  }\n  if (line.indexOf('INFO ') === 0) {\n    var sp = line.indexOf(' '), sp2 = line.indexOf(' ', sp + 1);\n    var key = line.slice(sp + 1, sp2 > 0 ? sp2 : undefined);\n    var val = sp2 > 0 ? line.slice(sp2 + 1).trim() : '';\n    if (key === 'TOTALTIME') rGlob.totaltime = +val || 0;\n    else if (key === 'TOTALNODES') rGlob.totalnodes = +val || 0;\n    else if (key === 'SPEED') rGlob.speed = +val || 0;\n    else if (key === 'NUMPV') {\n      var npv = +val;\n      if (Number.isFinite(npv) && npv >= 0) { rPendNumPv = npv; if (rPend.length > npv) rPend.length = npv; }\n    }\n    var p = rCur;\n    if (!p) return res;\n    if (key === 'DEPTH') p.depth = +val || 0;\n    else if (key === 'SELDEPTH') p.seldepth = +val || 0;\n    else if (key === 'EVAL') p.eval = val;\n    else if (key === 'WINRATE') { var w = parseFloat(val); p.win = Number.isFinite(w) ? (w > 1.0001 ? w / 100 : w) : null; }\n    else if (key === 'SPEED') p.nps = +val || 0;\n    else if (key === 'NODES') p.nodes = +val || 0;\n    else if (key === 'BESTLINE') {\n      var pv = [], re = /(\\d{1,2}),(\\d{1,2})/g, mm;\n      while ((mm = re.exec(val)) !== null) pv.push({ x: +mm[2], y: +mm[1] }); // C4: (p,q)=(y,x) -> {x:q,y:p}\n      p.pv = pv;\n    }\n    return res;\n  }\n  if (/^-?\\d{1,2},-?\\d{1,2}(?:\\s+-?\\d{1,2},-?\\d{1,2})*$/.test(line)) {\n    var pts = line.split(/\\s+/).map(function (s) { var a = s.split(','); return { x: +a[1], y: +a[0] }; }) // C4 swap\n      .filter(function (q) { return q.x >= 0 && q.x < 15 && q.y >= 0 && q.y < 15; });\n    if (pts.length) { rLastBare = pts; res.isBare = true; res.pts = pts; res.committed = rCommitRound(); }\n  }\n  return res;\n}\n\n// 引擎内核脚本只有 ~50KB，但 GitHub Pages 原域在国内经常 10~30 秒无响应甚至 503；\n// 旧实现用 importScripts 裸拉原域，既没有超时也没有 CDN 回退，表现为一直卡在\n// 「已从本机读取缓存（NNUE 权重），正在启动引擎…」。这里改成带超时的多源 fetch，\n// 拿到源码后 eval（Worker 本身是 Blob URL，引擎的 pthread 子线程由外层引导脚本接管，\n// 不依赖 importScripts 的脚本 URL）。\nfunction engineScriptCandidates() {\n  var list = [];\n  // 同源放最前：升级自旧版的用户，SW 缓存里通常已有引擎内核，无查询串差异可直接命中（实测 ~20ms），\n  // 避免再绕一圈 CDN；新用户走 SW 的镜像兜底，同时并发竞速下面几个 CDN 源。\n  try { list.push(assetUrl(ENGINE_SCRIPT)); } catch (e) {}\n  try {\n    var u = new URL(engineDir());\n    var m = /^([^.]+)\\.github\\.io$/i.exec(u.hostname || '');\n    var parts = (u.pathname || '').split('/').filter(Boolean);\n    if (m && parts.length) {\n      var base = 'https://cdn.jsdelivr.net/gh/' + m[1] + '/' + parts[0] + '@f71d32ca26340b478e50a60b081bc22b628b3974/engine/' + ENGINE_SCRIPT;\n      list.push(base);\n      list.push(base.replace('//cdn.jsdelivr.net/', '//fastly.jsdelivr.net/'));\n      list.push(base.replace('//cdn.jsdelivr.net/', '//gcore.jsdelivr.net/'));\n    }\n  } catch (e) {}\n  return list.filter(function (u, i, a) { return u && a.indexOf(u) === i; });\n}\n// 引擎内核 JS（~50KB）本机缓存：之前每次打开都 fetch(cache:'no-store') 走网络/镜像，\n// 实测暖启动仍要 2 秒多；按引擎文件名存进同一个 IndexedDB，下次毫秒级读取。\n// 引擎文件有更新时同步递增 ENGINE_SCRIPT_CACHE_VER（清理旧缓存由覆盖同名键完成）。\nvar ENGINE_SCRIPT_CACHE_VER = '20261225-rapfi044-v308';\nfunction engineScriptCacheKey() { return '__engine_script__|' + ENGINE_SCRIPT; }\nfunction loadCachedEngineScript() {\n  return dbGet('files', engineScriptCacheKey()).then(function (rec) {\n    if (!rec || rec.version !== ENGINE_SCRIPT_CACHE_VER || typeof rec.source !== 'string' || rec.source.length < 500) return null;\n    if (rec.source.indexOf('var Rapfi') < 0) return null;\n    return rec.source;\n  }).catch(function () { return null; });\n}\nfunction saveCachedEngineScript(src) {\n  try {\n    dbPut('files', engineScriptCacheKey(), {\n      version: ENGINE_SCRIPT_CACHE_VER, source: src, savedAt: Date.now()\n    }).catch(function () {});\n  } catch (e) {}\n}\nfunction loadEngineScript() {\n  // v292：044 引擎内核脚本已随 app.js 内嵌注入 Worker，直接本机 eval，\n  // 彻底消除 GitHub Pages / jsDelivr 抖动导致的「引擎脚本装载失败：请求超时」。\n  try {\n    var emb = self.__QJ_ENGINE_SRCS__ && self.__QJ_ENGINE_SRCS__[ENGINE_SCRIPT];\n    if (typeof emb === 'string' && emb.indexOf('var Rapfi') >= 0) {\n      try { (0, eval)(emb); return Promise.resolve(); } catch (eEmb) {}\n    }\n  } catch (e) {}\n  var urls = engineScriptCandidates();\n  self.postMessage({ evt: 'boot-status', message: '正在加载引擎内核…' });\n  return loadCachedEngineScript().then(function (cached) {\n    if (cached) {\n      try { (0, eval)(cached); return; } catch (e) {\n        dbDelete('files', engineScriptCacheKey()).catch(function () {});\n      }\n    }\n    // 多源并发竞速：旧实现按顺序每个源等 7 秒，CDN 抖动时会叠加出 28 秒才回退；\n    // 现在同源（常命中 SW 缓存 ~20ms）与各 CDN 同时发出，谁先返回可用脚本就用谁，其余立即中止。\n    return new Promise(function (resolve, reject) {\n      var settled = false, pending = urls.length, lastErr = null, ctrls = [];\n      if (!urls.length) { reject(new Error('所有下载源均失败')); return; }\n      function fail(err) {\n        lastErr = err;\n        if (settled) return;\n        if (--pending <= 0) reject(new Error('所有下载源均失败：' + ((lastErr && lastErr.message) || lastErr)));\n      }\n      urls.forEach(function (url) {\n        var ctl = (typeof AbortController === 'function') ? new AbortController() : null;\n        if (ctl) ctrls.push(ctl);\n        var done = false;\n        var timer = setTimeout(function () {\n          if (done) return; done = true;\n          try { ctl && ctl.abort(); } catch (e) {}\n          fail(new Error('请求超时'));\n        }, 10000);\n        fetch(url, { cache: 'no-store', signal: ctl ? ctl.signal : undefined }).then(function (r) {\n          if (!r.ok) throw new Error('HTTP ' + r.status);\n          return r.text();\n        }).then(function (src) {\n          if (done) return; done = true; clearTimeout(timer);\n          if (settled) return;\n          if (!src || src.indexOf('var Rapfi') < 0) { fail(new Error('响应不是引擎脚本')); return; }\n          try {\n            (0, eval)(src);\n          } catch (e) { fail(e); return; }\n          settled = true;\n          for (var k = 0; k < ctrls.length; k++) { try { ctrls[k].abort(); } catch (e) {} }\n          saveCachedEngineScript(src);\n          resolve();\n        }).catch(function (err) {\n          if (done) return; done = true; clearTimeout(timer);\n          fail(err);\n        });\n      });\n    });\n  });\n}\n\n// 引擎初始化预热：提前完成线程池派生、NNUE 权重装载与首轮图搜索内存分配，\n// 让 booted 通知发出后用户第一次点「计算分析」就能直接满速出帧。\n// 与本地 Meter 原生 config.toml 完全对齐：本地 config.toml 特意移除了 value_readout_knots。\n// Meter 作者实测注释：knots 会把 classical value 放大、缩小 NNUE 切换余量，使更多节点回退到较弱的古典评估；\n// 去掉 knots 后连珠规则对战 Rapfi-YixinBoard 胜率由 0.438 提升到 0.667（总分 0.514 -> 0.625）。\n// 实现：rapfi-044.data 的虚拟文件系统里 /config.toml 位于包偏移 start=0,end=1781（共 1781 字节）。\n// 这里仅复制一份喂给预加载的 ArrayBuffer 内存副本，把 4 行 value_readout_knots* 首字符 'v' 替换为 '#' 注释，\n// 字节长度严格不变（不挪动后续任何权重文件的 start/end 偏移），不修改 IndexedDB / 网络原始包，也不触发重下。\n// 注意：getPreloadedPackage 返回的必须是 ArrayBuffer（胶水校验 constructor.name === 'ArrayBuffer'）。\nfunction patchDataConfigNoKnots(srcBuf) {\n  try {\n    if (!srcBuf || typeof srcBuf.byteLength !== 'number' || srcBuf.byteLength < 1781) return srcBuf;\n    var buf = (srcBuf instanceof ArrayBuffer) ? srcBuf.slice(0) : new Uint8Array(srcBuf).slice().buffer;\n    var u8 = new Uint8Array(buf);\n    var hdr = '';\n    for (var i = 0; i < 1781; i++) hdr += String.fromCharCode(u8[i]);\n    if (hdr.indexOf('[requirement]') < 0 || hdr.indexOf('[model]') < 0 || hdr.indexOf('value_readout_knots') < 0) return srcBuf;\n    var nl = hdr.indexOf('\\r\\n') >= 0 ? '\\r\\n' : '\\n';\n    var lines = hdr.split(nl);\n    var replaced = 0;\n    for (var k = 0; k < lines.length; k++) {\n      if (lines[k].indexOf('value_readout_knots') === 0) { lines[k] = '#' + lines[k].slice(1); replaced++; }\n    }\n    if (replaced !== 4) return srcBuf;\n    var out = lines.join(nl);\n    if (out.length !== 1781) return srcBuf;\n    for (var j = 0; j < 1781; j++) u8[j] = out.charCodeAt(j);\n    return buf;\n  } catch (e) {\n    return srcBuf;\n  }\n}\n\nvar bootWarmPending = false, bootWarmFinish = null, bootWarmTimer = 0;\nfunction warmupEngine() {\n  return new Promise(function (resolve) {\n    if (!engine) { resolve(); return; }\n    var done = false;\n    function finish() {\n      if (done) return; done = true;\n      bootWarmPending = false; bootWarmFinish = null;\n      clearTimeout(bootWarmTimer); bootWarmTimer = 0;\n      try {\n        if (ENGINE_MULTI && engineBusy) cmd('STOP');\n      } catch (e) {}\n      setTimeout(function () {\n        try { cmd('INFO MAX_NODE 0'); cmd('YXBLOCKRESET'); } catch (e) {}\n        clearLines();\n        resetRoundParser();\n        engineBusy = false;\n        resolve();\n      }, 80);\n    }\n    bootWarmPending = true;\n    bootWarmFinish = finish;\n    clearLines();\n    resetRoundParser();\n    bootWarmTimer = setTimeout(finish, 3500);\n    try {\n      cmd('INFO MAX_NODE 64');\n      // v99：预热沿用 boot 的无限分析模式（TIMEOUT_TURN 0），不再单独改成 3600000；预热由 MAX_NODE 64 收束。\n      cmd('YXBLOCKRESET');\n      cmd('YXBOARD DONE');\n      cmd('YXNBEST 1');\n    } catch (e) { finish(); }\n  });\n}\n\nasync function boot(bootOpts) {\n  if (booted || bootFail) return;\n  bootOpts = bootOpts || {};\n  chooseEngine(!!bootOpts.multi);\n  // 1) 优先从真实同源 URL importScripts 引擎脚本：脚本内 scriptDirectory 正确、pthread 子线程可继承加载；\n  //    失败（例如极端网络抖动）再退回多镜像 fetch + eval 兜底。mainScriptUrlOrBlob 始终传同源真实 JS URL。\n  var engineJsHttpUrl = assetUrl(ENGINE_SCRIPT);\n  var loadedByImport = false;\n  try {\n    self.postMessage({ evt: 'boot-status', message: '正在加载 Rapfi 0.44.01 引擎内核…' });\n    importScripts(engineJsHttpUrl);\n    loadedByImport = (typeof self.Rapfi === 'function');\n  } catch (eImp) { loadedByImport = false; }\n  if (!loadedByImport) {\n    try {\n      await loadEngineScript();\n    } catch (e) {\n      bootFail = true;\n      self.postMessage({ evt: 'bootfail', message: '引擎脚本加载失败：' + (e && e.message || e) });\n      return;\n    }\n  }\n  // 2) 权重与 wasm：优先 IndexedDB 缓存，缺失时多镜像下载 + SHA-256 校验（沿用进度事件供主界面进度条与超时看门狗使用）。\n  var dataBuf = null;\n  try {\n    var assets = await Promise.all([ensureAsset('data'), ensureAsset('wasm')]);\n    dataBuf = assets[0];\n    var wasmCheckBuf = assets[1];\n    if (!wasmCheckBuf || !WebAssembly.validate(wasmCheckBuf)) {\n      await dbDelete('files', ASSETS.wasm.file).catch(function () {});\n      wasmCheckBuf = await ensureAsset('wasm');\n      if (!wasmCheckBuf || !WebAssembly.validate(wasmCheckBuf)) throw new Error('WASM 文件校验失败');\n    }\n  } catch (e) {\n    bootFail = true;\n    self.postMessage({ evt: 'bootfail', message: '引擎资产下载失败：' + (e && e.message || e) });\n    return;\n  }\n  dataBuf = patchDataConfigNoKnots(dataBuf);\n  self.Rapfi({\n    arguments: [],\n    // pthread 子线程脚本地址：必须是真实 HTTP(S) 同源引擎 JS URL，绝不能是 insight-worker.js 或 Blob URL。\n    mainScriptUrlOrBlob: engineJsHttpUrl,\n    // v98：直接喂入已从 jsDelivr 下载并 SHA-256 校验的 1.2MB wasm 字节，彻底避免 Emscripten 再向慢速原站回源拉 .wasm。\n    // 胶水原生走 mb()/ob() -> WebAssembly.instantiate -> 原生 receiveInstance（含 pthread 共享 module），不改任何搜索/NNUE。\n    wasmBinary: wasmCheckBuf,\n    locateFile: function (p) {\n      var s = String(p || '');\n      if (/\\.wasm(\\?|$)/.test(s)) return assetUrl(ASSETS.wasm.file);\n      if (/\\.data(\\?|$)/.test(s)) return assetUrl(ASSETS.data.file);\n      return assetUrl(s);\n    },\n    // 直接以本机已校验的权重 ArrayBuffer 喂给 Emscripten 预加载包，权重只加载一次（所有 pthread 共享线性内存）。\n    getPreloadedPackage: function (name, size) {\n      return /\\.data(\\?|$)/.test(String(name || '')) ? dataBuf : null;\n    },\n    onReceiveStdout: function (line) {\n      var s = String(line == null ? '' : line).replace(/\\r/g, '');\n      lines.push(s);\n      var _lim = (scanJob || bizInflight > 0) ? 12000 : 3000;\n      if (lines.length > _lim * 1.5) lines.splice(0, lines.length - _lim);\n      var am = /Allocated (\\d+) KB for transposition table/.exec(s);\n      if (am) lastHashAllocKb = parseInt(am[1], 10);\n      var rEv = roundFeed(s);\n      // v316：屏障/规则真值探针的 FORBID 应答（YXSHOWFORBID 输出）。\n      // 收到它说明引擎此刻空闲，且排在它之前的 INFO RULE / CAUTION / YXBOARD 已全部执行完毕。\n      if (/^FORBID\\b/.test(s)) anOnForbidLine();\n      if (rEv.isBare) {\n        engineBusy = false;\n        pumpSchedule(0); // 引擎确认空闲：立即唤醒串行命令泵（泵内仍遵守 CMD_GAP_MS 间隔）\n        if (bootWarmPending && rEv.pts.length === 1 && typeof bootWarmFinish === 'function') bootWarmFinish();\n        if (scanJob && !scanJob.done) scanOnCoord(scanJob.token, true);\n        var _skipRelease = false;\n        if (anSession && anSession.active && !anSession.chunked && anSession.dispatched === true && !anEngineDirty) {\n          // v316：YXNBEST 刚发出、本轮还没吐过任何 PV 就收到裸坐标，多半是上一条 STOP 的迟到确认（旧搜索中止）。\n          // 首轮先按“迟到确认”自愈重放；重放后再次无 PV 立即吐坐标则按自然终局收尾（兼容开局即终局的极端盘面）。\n          var _sinceDisp = Date.now() - (anSession.dispatchedAt || 0);\n          if (!anSession.sawOutput && (anSession.attempt || 0) === 0 && _sinceDisp < 1200) _skipRelease = anRecoverSession('stale-bare');\n          else anFinishByBare();\n        } else if (anSession && anSession.active && anSession.chunked && !anSession.stopping && !anEngineDirty) {\n          anContinueChunk(anSession.token);\n        }\n        if (anEngineDirty && !_skipRelease) anReleaseEngineIdle();\n      } else {\n        if (anSession && anSession.active && anSession.dispatched && !anSession.sawOutput && (s.indexOf('INFO PV ') === 0 || rEv.committed)) {\n          anSession.sawOutput = true;\n          clearTimeout(anWatchTimer); anWatchTimer = 0;\n        }\n        if (anSession && anSession.active && rEv.committed) anScheduleEmit(false);\n      }\n    },\n    onReceiveStderr: function () {},\n    onExit: function () {},\n    setStatus: function () {}\n  }).then(function (mod) {\n    engine = mod;\n    booted = true;\n    // 新引擎实例参数缓存清零，确保初始参数全部真实下发。\n    currentRule = -1; currentCaution = 0; currentDeep = -1;\n    currentHashMb = 0; currentThreads = 0; currentMaxDepth = -1; currentMaxNode = -1;\n    currentStrength = -1; currentPondering = -1; currentUseDb = -1;\n    currentTimeoutTurn = -1; currentTimeLeft = -1; currentTimeoutMatch = -1;\n    engineBusy = false; anEngineDirty = false;\n\n    var bootThreads = ENGINE_MULTI\n      ? clampInt(bootOpts.threads, 1, 16, Math.min(16, Math.max(1, Number(navigator.hardwareConcurrency) || 8)))\n      : 1;\n    var bootHash = clampInt(bootOpts.hashMb, 128, 1536, 256);\n    try { cmd('START 15'); } catch (e0) {}\n    self.postMessage({ evt: 'boot-status', message: '正在初始化搜索线程与哈希表…' });\n    setTimeout(function () {\n      try {\n        setRule(bootOpts.ruleId != null ? bootOpts.ruleId : 4);\n        applyConfig({ threads: bootThreads, hashMb: bootHash, caution: 3 });\n        applyStrength({ maxDepth: 99, nodesCap: 0, strength: 100 });\n        applyTimeControl(0);\n      } catch (e1) {}\n      setTimeout(function () {\n        warmupEngine().then(function () {\n          self.postMessage({ evt: 'booted', multi: !!ENGINE_MULTI, threads: bootThreads, hashMb: bootHash, engine: '0.44.01', noKnots: true });\n        });\n      }, 260);\n    }, 480); // Emscripten pthread 池需约 300~500ms 完成派生后再下发 THREAD_NUM 才能稳定拉起全部子线程\n  }).catch(function (e) {\n    bootFail = true;\n    self.postMessage({ evt: 'bootfail', message: '引擎初始化失败：' + (e && e.message || e) });\n  });\n}\n\nfunction lastInfo(key) {\n  var val = null;\n  for (var i = 0; i < lines.length; i++) {\n    if (lines[i].indexOf('INFO ' + key + ' ') === 0) val = lines[i].slice(6 + key.length);\n  }\n  return val;\n}\n\nfunction parseLine() {\n  // 引擎输出形如 \"6,8\" 表示本次搜索完成\n  var re = /^(\\d{1,2}),(\\d{1,2})$/;\n  for (var i = lines.length - 1; i >= 0; i--) {\n    var m = re.exec(lines[i].trim());\n    if (m) return { x: parseInt(m[2], 10), y: parseInt(m[1], 10) }; // C4 swap\n  }\n  return null;\n}\n\nfunction clearLines() { lines.length = 0; }\n\n// Rapfi 每次搜索的输出以 \"INFO PV DONE\" 收尾，走法行 \"x,y\" 紧随其后。\n// 多线程下相邻手的残留输出会混进 lines，若直接在整个缓冲里取最后一个 WINRATE，\n// 会出现 BESTLINE 来自本手、WINRATE 却取到残留默认 0.5 的错配（整盘几乎全 50%）。\n// 因此必须在\"最后一个完整搜索块\"内取值。\nfunction hasBlockDone() {\n  for (var i = 0; i < lines.length; i++) {\n    if (lines[i].indexOf('INFO PV DONE') === 0) return true;\n  }\n  return false;\n}\n\nfunction hasEval() {\n  for (var i = 0; i < lines.length; i++) {\n    if (lines[i].indexOf('INFO WINRATE ') === 0 || lines[i].indexOf('INFO EVAL ') === 0) return true;\n  }\n  return false;\n}\n\n// 返回最后一个以 INFO PV DONE 结束的完整输出块范围 [from, to)\nfunction currentBlock() {\n  var doneIdx = -1;\n  for (var i = lines.length - 1; i >= 0; i--) {\n    if (lines[i].indexOf('INFO PV DONE') === 0) { doneIdx = i; break; }\n  }\n  if (doneIdx < 0) return { from: 0, to: lines.length };\n  var from = 0;\n  for (var j = doneIdx - 1; j >= 0; j--) {\n    if (lines[j].indexOf('INFO PV DONE') === 0) { from = j + 1; break; }\n  }\n  return { from: from, to: doneIdx + 1 };\n}\n\nfunction blockInfo(key, b) {\n  var val = null;\n  for (var i = b.from; i < b.to; i++) {\n    if (lines[i].indexOf('INFO ' + key + ' ') === 0) val = lines[i].slice(6 + key.length);\n  }\n  return val;\n}\n\n// 一次完整搜索的标志是 \"INFO PV DONE\" 之后紧跟走法行 \"x,y\"。\n// 绝不能只看 WINRATE：Rapfi 会先输出 WINRATE，再输出 EVAL/DEPTH/NODES/BESTLINE，\n// 若在 WINRATE 刚到时就结算，会拿到 blackWin=null（主线程随后误显示为 50%）。\nfunction hasCompleteSearch() {\n  for (var i = lines.length - 1; i >= 0; i--) {\n    if (/^\\d{1,2},\\d{1,2}$/.test(lines[i].trim())) {\n      for (var j = i - 1; j >= 0; j--) {\n        if (lines[j].indexOf('INFO PV DONE') === 0) return true;\n        // 遇到上一个走法行仍未看到 PV DONE，说明这是残留行，本次搜索未完成。\n        if (/^\\d{1,2},\\d{1,2}$/.test(lines[j].trim())) return false;\n      }\n      return false;\n    }\n  }\n  return false;\n}\n\n// 引擎在 STOP / 时间截止时偶尔只输出 INFO PV DONE + BESTLINE，不输出独立坐标行。\n// 过去这会让 best=null、L 值全空、逐手一览显示「…」，用户看到「只落子不分析」。\n// 这里把同一完整搜索块里的 BESTLINE 首点当作一选，保证每手都有可读结论。\nfunction completeSearchBest() {\n  var block = currentBlock();\n  var done = false;\n  for (var i = block.from; i < block.to; i++) {\n    if (lines[i].indexOf('INFO PV DONE') === 0) { done = true; break; }\n  }\n  if (!done) return null;\n  var txt = blockInfo('BESTLINE', block) || '';\n  var mm = /(?:^|\\s)(\\d{1,2}),(\\d{1,2})/.exec(txt);\n  return mm ? { x: parseInt(mm[2], 10), y: parseInt(mm[1], 10) } : null; // C4 swap\n}\n\n/* ===== 拆棋分析 / 扫描会话（v93：连续不切片深搜 + STOP 握手 + 整轮 pend 提交推帧） =====\n * 多线程 multi-044：sendCommand 非阻塞，后台协议线程独立搜索，可连续搜到自然终局或用户 STOP，\n *   绝不按 300ms 切片重启（旧切片导致深度卡在 16–19 层、评估在浅层与深层之间反复跳变）。\n * 单线程 single-044（非跨源隔离兜底）：YXNBEST 同步阻塞 JS，按 1000ms 段长连续续算，段间保留 TT，\n *   让出 25ms 消息循环接收落子/停止/新分析命令。\n */\nvar scanJob = null;\nvar anPendingScanMsg = null;\nvar anPendingCustom = null;\nvar engineBusy = false;\nvar bizInflight = 0;\nvar anChunkTimer = 0, anEmitTimer = 0;\n// v316：预处理屏障（YXSHOWFORBID -> FORBID 应答）与派发自愈状态\nvar anPrepBarrier = null;   // { token, sent }：本轮预处理屏障\nvar anPrepTimer = 0;        // 屏障应答超时\nvar anWatchTimer = 0;       // YXNBEST 发出后无 PV 输出看门狗\nvar anStaleForbid = 0;      // 已取消会话遗留的在途 FORBID 应答（收到即丢弃，自愈时清零）\nvar anRecoverBusy = false;  // 自愈重放已挂起（等 STOP 握手）\n\nfunction anClearPending() {\n  anPendingStartMsg = null; anPendingScanMsg = null; anPendingCustom = null;\n}\n\nfunction anClearJobTimers() {\n  clearTimeout(anChunkTimer); anChunkTimer = 0;\n  clearTimeout(anEmitTimer); anEmitTimer = 0;\n  anStopHeartbeat();\n}\n\nfunction anStopHeartbeat() {\n  if (anHeartbeat) { clearInterval(anHeartbeat); anHeartbeat = 0; }\n}\n\nfunction anStartHeartbeat() {\n  anStopHeartbeat();\n  // 心跳只重发「已提交的完整一轮」快照；尚无完整轮次时不推空候选，避免清空棋盘候选圈。\n  anHeartbeat = setInterval(function () {\n    if (anSession && anSession.active && rPvs.length) anEmitFrame(false, true);\n  }, 700);\n}\n\nfunction anBuildCandidates() {\n  var src = rPvs && rPvs.length ? rPvs.slice() : [];\n  src.sort(function (a, b) {\n    var va = rEvalNum(a.eval), vb = rEvalNum(b.eval);\n    if (va != null && vb != null && va !== vb) return vb - va;\n    var wa = typeof a.win === 'number' ? a.win : -1, wb = typeof b.win === 'number' ? b.win : -1;\n    return wb - wa;\n  });\n  var out = [], seen = {};\n  for (var i = 0; i < src.length; i++) {\n    var p = src[i];\n    if (!p || !p.pv || !p.pv.length) continue;\n    var k = p.pv[0].x + ',' + p.pv[0].y;\n    if (seen[k]) continue;\n    seen[k] = true;\n    out.push({\n      idx: out.length,\n      win: typeof p.win === 'number' && isFinite(p.win) ? Math.max(0, Math.min(1, p.win)) : null,\n      eval: p.eval || '',\n      depth: p.depth || 0,\n      seldepth: p.seldepth || p.depth || 0,\n      nodes: p.nodes || 0,\n      nps: p.nps || rGlob.speed || 0,\n      pv: p.pv.map(function (q) { return { x: q.x, y: q.y }; })\n    });\n  }\n  if (!out.length && rLastBare.length) {\n    out.push({\n      idx: 0, win: 0.5, eval: '', depth: 0, seldepth: 0, nodes: 0, nps: rGlob.speed || 0,\n      pv: rLastBare.map(function (q) { return { x: q.x, y: q.y }; })\n    });\n  }\n  return out;\n}\n\nfunction anStatsObj(cands) {\n  var depth = 0, seldepth = 0;\n  for (var i = 0; i < rPvs.length; i++) {\n    if (rPvs[i].depth > depth) depth = rPvs[i].depth;\n    if (rPvs[i].seldepth > seldepth) seldepth = rPvs[i].seldepth;\n  }\n  var c0 = cands[0] || null;\n  if (!depth && c0) depth = c0.depth || 0;\n  if (!seldepth) seldepth = depth;\n  var elapsed = (anSession && anSession.startedAt) ? Math.max(0, Date.now() - anSession.startedAt) : 0;\n  return {\n    depth: depth,\n    seldepth: seldepth,\n    eval: c0 ? (c0.eval || '') : '',\n    win: c0 && c0.win != null ? c0.win : null,\n    nodes: rGlob.totalnodes || (c0 && c0.nodes) || 0,\n    nps: rGlob.speed || (c0 && c0.nps) || 0,\n    time: (anSession && anSession.infinite) ? elapsed : (rGlob.totaltime || elapsed),\n    commitAge: rLastCommitAt ? Math.max(0, Date.now() - rLastCommitAt) : elapsed,\n    topN: anSession ? (anSession.n || 0) : 0,\n    pv: c0 ? c0.pv : [],\n    book: !rSawPv\n  };\n}\n\nfunction anEmitFrame(final, heartbeat) {\n  if (!anSession) return;\n  if (!anSession.active && !final) return;\n  var now = Date.now();\n  if (!final && !heartbeat && anSession.lastEmit && now - anSession.lastEmit < 30) return;\n  anSession.lastEmit = now;\n  clearTimeout(anEmitTimer); anEmitTimer = 0;\n  var cands = anBuildCandidates();\n  var stats = anStatsObj(cands);\n  self.postMessage({\n    evt: final ? 'analyze-done' : 'analyze-frame',\n    token: anSession.token,\n    mode: anSession.msgMode || anSession.mode || 'analysis',\n    stats: stats,\n    candidates: cands,\n    final: !!final,\n    heartbeat: !!heartbeat\n  });\n}\n\nfunction anScheduleEmit(force) {\n  if (!anSession || !anSession.active) return;\n  var elapsed = Date.now() - (anSession.lastEmit || 0);\n  if (force || elapsed >= AN_EMIT_MS) { anEmitFrame(false, false); return; }\n  if (!anEmitTimer) {\n    anEmitTimer = setTimeout(function () {\n      anEmitTimer = 0;\n      if (anSession && anSession.active) anEmitFrame(false, false);\n    }, Math.max(16, AN_EMIT_MS - elapsed));\n  }\n}\n\n// 引擎自然结束（裸坐标行已到，rCommitRound 已把最后一轮提交到 rPvs）时的收尾。\nfunction anFinishByBare() {\n  if (!anSession || !anSession.active || anSession.chunked) return;\n  // 新会话的 YXNBEST 尚未真正发给引擎前收到的裸坐标，只属于上一轮被 STOP 的旧搜索，绝不能结束新会话。\n  if (anSession.dispatched !== true || anEngineDirty) return;\n  clearTimeout(anPrepTimer); anPrepTimer = 0;\n  clearTimeout(anWatchTimer); anWatchTimer = 0;\n  anPrepBarrier = null;\n  // 若正在给排队的新任务让路（非用户主动 stop），直接静默结束旧会话，新任务马上接棒。\n  var silent = anEngineDirty && !anSession.stopping && (anPendingStartMsg || anPendingScanMsg || anPendingCustom);\n  anSession.stopping = false;\n  if (!silent) anEmitFrame(true);\n  anSession.active = false;\n  anClearJobTimers();\n}\n\n// 空闲握手：STOP 中断后台搜索，裸坐标行在引擎 thinking=false 之后打印，收到即确认引擎可接新命令。\nfunction anRequestIdle(ms) {\n  if (!ENGINE_MULTI) {\n    anEngineDirty = false; engineBusy = false;\n    anReleaseEngineIdle();\n    return;\n  }\n  anEngineDirty = true;\n  clearTimeout(anIdleTimer);\n  anIdleDeadline = Date.now() + Math.max(500, ms || 2000);\n  if (engineBusy) { try { cmd('STOP'); } catch (e) {} }\n  var tick = function () {\n    if (!anEngineDirty) return;\n    if (Date.now() >= anIdleDeadline) {\n      // 超时保护：若仍未收到裸坐标，再发一次 STOP 并短暂再等一轮，绝不无限卡死界面。\n      if (!tick.extended) {\n        tick.extended = true;\n        anIdleDeadline = Date.now() + 1500;\n        try { cmd('STOP'); } catch (e) {}\n      } else {\n        engineBusy = false;\n        anReleaseEngineIdle();\n        return;\n      }\n    }\n    if (engineBusy && Date.now() - lastStopSentAt > 700) { try { cmd('STOP'); } catch (e) {} }\n    anIdleTimer = setTimeout(tick, 250);\n  };\n  anIdleTimer = setTimeout(tick, 150);\n}\n\nfunction anReleaseEngineIdle() {\n  if (!anEngineDirty && !anPendingStartMsg && !anPendingScanMsg && !anPendingCustom) return;\n  anEngineDirty = false;\n  engineBusy = false;\n  clearTimeout(anIdleTimer); anIdleTimer = 0;\n  self.postMessage({ evt: 'analyze-idle' });\n  var fn = anPendingCustom, mStart = anPendingStartMsg, mScan = anPendingScanMsg;\n  anClearPending();\n  if (fn) setTimeout(fn, 0);\n  else if (mStart) setTimeout(function () { analyzeStartCore(mStart); }, 0);\n  else if (mScan) setTimeout(function () { analyzeScanStartCore(mScan); }, 0);\n}\n\n\n// ===== v316：规则/摆盘屏障 + 派发自愈 =====\n// 背景：Rapfi 的 runProtocol 在 thinking==true 时只认 STOP，其余命令（INFO RULE/YXBOARD/YXNBEST…）全部丢弃；\n// 而 WASM 胶水的 std::cin 会预读队列，高负载时协议线程响应可延迟数百 ms。旧版把 BLOCKRESET/BOARD/YXNBEST\n// 一次性入队，一旦引擎仍在思考或旧 STOP 的裸坐标迟到，就会出现：命令被吞、JS currentRule 与引擎脱节（规则失步）、\n// 旧搜索帧被新会话接管、新会话被迟到裸坐标误收尾（界面“分析几秒自己停了”）。\n// 现在：预处理（RULE/CAUTION/SHOW_DETAIL/HASHCLEAR/BLOCKRESET/YXBOARD）后紧跟一条 YXSHOWFORBID 作屏障，\n// 协议线程逐行执行，它的 FORBID 应答只会在上述每一行都已生效、且引擎空闲时打印出来；收到应答才发 YXNBEST。\n\nfunction anCancelBarrier(countStale) {\n  clearTimeout(anPrepTimer); anPrepTimer = 0;\n  var b = anPrepBarrier;\n  anPrepBarrier = null;\n  if (b && b.sent && countStale && anStaleForbid < 4) anStaleForbid++;\n}\n\nfunction anResetPrepState() {\n  anCancelBarrier(true);\n  clearTimeout(anWatchTimer); anWatchTimer = 0;\n  anRecoverBusy = false;\n}\n\nfunction anPurgeQueueForSearch() {\n  try {\n    var keepQ = [];\n    for (var qi = 0; qi < cmdQueue.length; qi++) {\n      var qc = cmdQueue[qi];\n      if (/^(STOP|YXNBEST|YXSEARCHDEFEND|YXBALANCEONE|YXBALANCETWO|YXBLOCKRESET|YXBOARD|YXSHOWFORBID|BEGIN|BOARD|TURN|YXTURN)\\b/.test(qc)) continue;\n      keepQ.push(qc);\n    }\n    cmdQueue.length = 0;\n    for (var qk = 0; qk < keepQ.length; qk++) cmdQueue.push(keepQ[qk]);\n  } catch (eQ) {}\n}\n\n// 屏障应答看门狗：YXSHOWFORBID 已发到引擎，但 1300ms 内没有 FORBID 应答（会话在等、未派发搜索）\nfunction anArmPrepTimer(token) {\n  clearTimeout(anPrepTimer);\n  anPrepTimer = setTimeout(function () {\n    anPrepTimer = 0;\n    var b = anPrepBarrier;\n    if (!b || b.token !== token) return;\n    if (!anSession || !anSession.active || anSession.token !== token || anSession.dispatched) { anPrepBarrier = null; return; }\n    anRecoverSession('prep-timeout');\n  }, 1300);\n}\n\n// 派发后看门狗：YXNBEST 已发出，但 1500ms 内没有任何 INFO PV / 完整轮次输出\nfunction anArmDispatchWatch(token) {\n  clearTimeout(anWatchTimer);\n  anWatchTimer = setTimeout(function () {\n    anWatchTimer = 0;\n    if (!anSession || !anSession.active || anSession.token !== token || !anSession.dispatched || anSession.stopping) return;\n    if (anSession.sawOutput) return;\n    anRecoverSession('dispatch-no-output');\n  }, 1500);\n}\n\n// 下发本轮预处理批次并以 YXSHOWFORBID 收尾作屏障\nfunction anIssuePrep(sess) {\n  if (!sess || !sess.active || !engine) return;\n  anCancelBarrier(false);\n  clearTimeout(anWatchTimer); anWatchTimer = 0;\n  anPrepBarrier = { token: sess.token, sent: false };\n  anBootTail = lines.slice(-6);\n  clearLines();\n  resetRoundParser();\n  anCancelChunkTimerOnly();\n  anPurgeQueueForSearch();\n  // 强制重发规则/配置（幂等），确保 js 缓存与引擎真实状态无关都会收敛到所选规则\n  setRuleForce(sess.ruleId);\n  applyConfig({ threads: sess.opts.threads, hashMb: sess.opts.hashMb, caution: sess.opts.caution });\n  applyStrength({ maxDepth: 99, nodesCap: 0, strength: 100 });\n  if (sess.resetReq) cmd('YXHASHCLEAR');\n  cmd('YXBLOCKRESET');\n  cmd(sess.board);\n  cmd('YXSHOWFORBID');\n  // 泵被占等原因迟迟没发出 YXSHOWFORBID 时的兜底超时\n  anArmPrepTimer(sess.token);\n}\n\n// 收到 FORBID 应答：这是本轮预处理全部生效的屏障确认 -> 立即下发真正的搜索命令\nfunction anOnForbidLine() {\n  var b = anPrepBarrier;\n  // 屏障尚未进入等待（未轮到发送或本轮无屏障）：纯属迟到应答，直接丢弃\n  if (!b || b.sent !== true) return;\n  if (anStaleForbid > 0) { anStaleForbid--; return; }\n  if (!anSession || !anSession.active || anSession.token !== b.token || anSession.dispatched) { anPrepBarrier = null; clearTimeout(anPrepTimer); anPrepTimer = 0; return; }\n  anPrepBarrier = null;\n  clearTimeout(anPrepTimer); anPrepTimer = 0;\n  var sess = anSession;\n  sess.dispatched = true;\n  sess.dispatchedAt = Date.now();\n  sess.sawOutput = false;\n  cmd(sess.searchCmd);\n  anArmDispatchWatch(sess.token);\n}\n\n// 派发自愈：按 STOP 握手确认引擎空闲 -> 重放本轮预处理（含强制 INFO RULE 与 YXBOARD）-> 再派发搜索\nfunction anRecoverSession(reason) {\n  var sess = anSession;\n  if (!sess || !sess.active || sess.stopping || !ENGINE_MULTI) return false;\n  if (anRecoverBusy) return true;\n  anCancelBarrier(false);\n  clearTimeout(anWatchTimer); anWatchTimer = 0;\n  anStaleForbid = 0; // 与迟到应答重新对齐，防止计数错位吞掉后续真应答\n  sess.attempt = (sess.attempt || 0) + 1;\n  if (sess.attempt > 5) {\n    sess.active = false;\n    anClearJobTimers();\n    self.postMessage({ evt: 'analyze-fail', token: sess.token, message: '引擎未正常响应，请重试分析' });\n    return false;\n  }\n  anRecoverBusy = true;\n  sess.dispatched = false;\n  sess.sawOutput = false;\n  anPurgeQueueForSearch();\n  var replay = function () {\n    anRecoverBusy = false;\n    if (!anSession || anSession !== sess || !sess.active) return;\n    anIssuePrep(sess);\n  };\n  // 强制命令泵走 STOP 握手：引擎若仍在思考旧搜索，在裸坐标返回前绝不发新预处理命令\n  anEngineDirty = true;\n  engineBusy = true;\n  anPendingCustom = replay;\n  try { cmd('STOP'); } catch (e) {}\n  anRequestIdle(1000);\n  return true;\n}\n\nfunction analyzeStart(msg) {\n  anPendingScanMsg = null; anPendingCustom = null;\n  if (!engine || !booted) {\n    self.postMessage({ evt: 'analyze-fail', token: msg && msg.token, message: '引擎尚未就绪' });\n    return;\n  }\n  if (scanJob && !scanJob.done) cancelScanJob();\n  // 若后台还有洞察 scan / AI 思考在跑，取消它们的 token 并等它们退出（防止共用引擎互相吐坐标）。\n  if (bizInflight > 0) {\n    scanToken++;\n    anPendingStartMsg = msg;\n    var t0 = Date.now();\n    var waitBiz = function () {\n      if (anPendingStartMsg !== msg) return;\n      if ((bizInflight === 0 && !engineBusy && !anEngineDirty) || Date.now() - t0 > 2500) {\n        anPendingStartMsg = null;\n        anEngineDirty = false; engineBusy = false;\n        setTimeout(function () { analyzeStartCore(msg); }, 20);\n        return;\n      }\n      if (ENGINE_MULTI && engineBusy) { try { cmd('STOP'); } catch (e) {} }\n      setTimeout(waitBiz, 100);\n    };\n    setTimeout(waitBiz, 50);\n    return;\n  }\n  anCancelAndCloseSession();\n  if (ENGINE_MULTI && engineBusy) {\n    anPendingStartMsg = msg;\n    anRequestIdle(2000);\n    return;\n  }\n  anEngineDirty = false;\n  analyzeStartCore(msg);\n}\n\n// 关闭当前会话但不往正在搜索的引擎里乱塞命令；返回 true 表示已关闭一个活动会话。\nfunction anCancelAndCloseSession(emitFinal) {\n  anCancelChunkTimerOnly();\n  if (anSession && anSession.active) {\n    if (emitFinal) anEmitFrame(true);\n    anSession.active = false;\n    anClearJobTimers();\n    return true;\n  }\n  return false;\n}\n\nfunction anCancelChunkTimerOnly() {\n  clearTimeout(anChunkTimer); anChunkTimer = 0;\n}\n\nfunction analyzeStartCore(msg) {\n  if (!engine || !msg) return;\n  var token = msg.token || 0;\n  var rawMode = msg.mode || 'analysis';\n  var mode = rawMode === 'balance' ? 'balance' : 'analysis';\n  var msgMode = rawMode === 'focus' ? 'focus' : mode;\n  var opts = normalizeOptions(msg.options || {});\n  var ruleId = msg.ruleId == null ? 4 : Number(msg.ruleId);\n  anResetPrepState(); // v316：清掉上一会话遗留的屏障/看门狗/自愈挂起\n  setRuleForce(ruleId);\n  applyConfig({ threads: opts.threads, hashMb: opts.hashMb, caution: opts.caution });\n  // 拆棋分析始终满强度、不限节点、最大深度 99（与本地 Meter 分析模式一致）。\n  applyStrength({ maxDepth: 99, nodesCap: 0, strength: 100 });\n\n  var infinite = !(Number(msg.movetimeMs) > 0);\n  var chunked = infinite && !ENGINE_MULTI;\n  var chunkMs = mode === 'balance' ? 600 : AN_CHUNK_MS;\n  // v99：多线程无限分析传 0（真 Infinite），只有单线程分段兜底才用 chunkMs 限时收尾。\n  var turnMs = infinite ? (chunked ? chunkMs : 0) : clampInt(msg.movetimeMs, 100, 3600000, 5000);\n  applyTimeControl(turnMs);\n\n  if (!ENGINE_MULTI && msg.options && msg.options.reset) cmd('YXHASHCLEAR'); // 多线程在 anIssuePrep 屏障批次内发（避免 thinking 时被吞）\n\n  var n = mode === 'balance' ? 1 : (rawMode === 'focus' ? 1 : clampInt(msg.count, 1, 20, 2));\n  var board = buildYxboard(msg.moves || []);\n  var searchCmd = mode === 'balance' ? 'YXBALANCEONE 0' : ('YXNBEST ' + n);\n\n  anBootTail = lines.slice(-6);\n  clearLines();\n  resetRoundParser();\n  try { clearTimeout(anIdleTimer); } catch (eT) {}\n  anIdleTimer = 0;\n  // v316：清除命令队列里残留的 STOP / 上一会话未发出的搜索与摆盘 / 旧屏障 YXSHOWFORBID。\n  anPurgeQueueForSearch();\n  anSession = {\n    token: token, mode: mode, msgMode: msgMode, active: true, dispatched: false,\n    infinite: infinite, chunked: chunked, startedAt: Date.now(), lastEmit: 0,\n    movetimeMs: turnMs, board: board, n: n, searchCmd: searchCmd, stopping: false,\n    ruleId: ruleId, opts: { threads: opts.threads, hashMb: opts.hashMb, caution: opts.caution },\n    resetReq: !!(msg.options && msg.options.reset), attempt: 0, sawOutput: false, dispatchedAt: 0\n  };\n  anStartHeartbeat();\n  self.postMessage({ evt: 'analyze-start', token: token, mode: msgMode });\n  if (ENGINE_MULTI) {\n    // v316：先下发预处理批次 + YXSHOWFORBID 屏障，收到 FORBID 应答（引擎空闲且规则/棋盘已生效）后才发 YXNBEST。\n    anIssuePrep(anSession);\n    return;\n  }\n  cmd('YXBLOCKRESET');\n  cmd(board);\n  cmd(searchCmd);\n  if (!anSession || !anSession.active) return;\n  if (chunked) anContinueChunk(token);\n  else if (!ENGINE_MULTI && anSession.active) anFinishByBare();\n}\n\nfunction anContinueChunk(token) {\n  clearTimeout(anChunkTimer);\n  anChunkTimer = setTimeout(function () {\n    anChunkTimer = 0;\n    if (!anSession || !anSession.active || anSession.token !== token || anSession.stopping) return;\n    if (engineBusy) { anContinueChunk(token); return; } // 上一段仍在跑：不堆积命令，等空闲后续算\n    // 单线程分段续算：重发 YXBOARD 校正面板行棋方，不重发 YXHASHCLEAR，TT 保留累积深度。\n    // 不在这里自我循环重排，下一段由 onReceiveStdout 裸坐标回调里的 anContinueChunk 精确触发。\n    if (anSession.mode === 'balance') cmd('YXBLOCKRESET');\n    cmd(anSession.board);\n    cmd(anSession.searchCmd || ('YXNBEST ' + anSession.n));\n  }, 25);\n}\n\nfunction analyzeStop(msg) {\n  var tok = msg && msg.token != null ? msg.token : null;\n  if (anPendingStartMsg && (tok == null || anPendingStartMsg.token === tok)) anPendingStartMsg = null;\n  if (anPendingScanMsg && (tok == null || anPendingScanMsg.token === tok)) anPendingScanMsg = null;\n  if (tok == null) anPendingCustom = null;\n  anResetPrepState();\n  if (scanJob && !scanJob.done && (tok == null || scanJob.token === tok)) {\n    stopScanJob();\n    return;\n  }\n  if (!anSession || !anSession.active) {\n    if (ENGINE_MULTI && engineBusy) anRequestIdle(1500);\n    return;\n  }\n  anSession.stopping = true;\n  anEmitFrame(true); // 最后一帧只包含已提交的完整轮次\n  anSession.active = false;\n  anClearJobTimers();\n  if (ENGINE_MULTI && engineBusy) anRequestIdle(1500);\n  else { anEngineDirty = false; engineBusy = false; }\n}\n\n/* ---------------- 拆棋·全盘扫描（YXSEARCHDEFEND，同样走整轮 pend 提交） ---------------- */\nfunction scanPointsFromRound() {\n  var src = rPvs || [];\n  var pts = [], maxDepth = 0;\n  for (var i = 0; i < src.length; i++) {\n    var p = src[i];\n    if (!p || !p.pv || !p.pv.length || p.win == null || !isFinite(p.win)) continue;\n    if ((p.depth || 0) > maxDepth) maxDepth = p.depth || 0;\n    pts.push({ x: p.pv[0].x, y: p.pv[0].y, win: p.win, depth: p.depth || 0, eval: p.eval || '' });\n  }\n  pts.sort(function (a, b) { return b.win - a.win || a.y - b.y || a.x - b.x; });\n  return { points: pts, depth: maxDepth };\n}\n\nfunction emitScanProgress(job) {\n  if (!job || job.done) return;\n  var r = scanPointsFromRound();\n  if (!r.points.length) return;\n  self.postMessage({\n    evt: 'scanboard-progress', token: job.token,\n    done: r.points.length, total: r.points.length, points: r.points, depth: r.depth\n  });\n}\n\nfunction finishScan(stopped, skipIdle) {\n  var job = scanJob;\n  if (!job || job.done) return;\n  job.done = true;\n  clearTimeout(job.stopTimer);\n  clearTimeout(job.stopGuard);\n  clearInterval(job.emitTimer);\n  clearTimeout(job.chunkTimer);\n  scanJob = null;\n  var r = scanPointsFromRound();\n  if (!r.points.length && job.lastPoints && job.lastPoints.length) r = { points: job.lastPoints, depth: job.lastDepth || 0 };\n  self.postMessage({\n    evt: 'scanboard-done', token: job.token, points: r.points, depth: r.depth, stopped: !!stopped\n  });\n  if (!skipIdle) {\n    if (ENGINE_MULTI && engineBusy && !job.sawCoord) anRequestIdle(1500);\n    else anReleaseEngineIdle();\n  }\n}\n\nfunction cancelScanJob() {\n  var job = scanJob;\n  if (!job || job.done) return;\n  job.done = true;\n  clearTimeout(job.stopTimer);\n  clearTimeout(job.stopGuard);\n  clearInterval(job.emitTimer);\n  clearTimeout(job.chunkTimer);\n  scanJob = null;\n  if (ENGINE_MULTI && engineBusy) { try { cmd('STOP'); } catch (e) {} }\n  if (job.pendingAfterCancel && typeof job.pendingAfterCancel === 'function') {\n    var cb = job.pendingAfterCancel;\n    job.pendingAfterCancel = null;\n    if (ENGINE_MULTI) {\n      anPendingCustom = cb;\n      if (engineBusy) anRequestIdle(2000); else { anEngineDirty = false; engineBusy = false; anReleaseEngineIdle(); }\n    } else setTimeout(cb, 10);\n  } else if (ENGINE_MULTI && engineBusy) anRequestIdle(1500);\n  else { anEngineDirty = false; engineBusy = false; }\n}\n\nfunction scanOnCoord(token, fromBare) {\n  var job = scanJob;\n  if (!job || job.done || job.token !== token) return;\n  job.sawCoord = true;\n  job.wasInfinite = job.infinite;\n  job.hasPv = rSawPv;\n  var r = scanPointsFromRound();\n  if (r.points.length) { job.lastPoints = r.points; job.lastDepth = r.depth; }\n  // 延迟一拍收尾，确保在引擎同步回调栈外做 postMessage 与释放握手。\n  setTimeout(function () {\n    if (!scanJob || scanJob !== job || job.done) return;\n    finishScan(true);\n  }, 10);\n}\n\nfunction stopScanJob() {\n  var job = scanJob;\n  if (!job || job.done || job.stopping) return;\n  job.stopping = true;\n  // 先立即推一次已有完整轮次，再发 STOP 收尾。\n  emitScanProgress(job);\n  if (ENGINE_MULTI) {\n    cmd('STOP');\n    job.stopGuard = setTimeout(function () {\n      if (scanJob && scanJob === job && !job.done) finishScan(true);\n    }, 1200);\n  } else {\n    // 单线程 sendCommand 返回即已空闲；若尚未见坐标（理论少见）延后一拍收尾。\n    setTimeout(function () { finishScan(true); }, 30);\n  }\n}\n\nfunction scanIssueChunk(job) {\n  if (!job || job.done) return;\n  cmd(job.board);\n  cmd('YXSEARCHDEFEND');\n}\n\nfunction analyzeScan(msg) {\n  anPendingStartMsg = null; anPendingCustom = null;\n  if (!engine || !booted) {\n    self.postMessage({ evt: 'scanboard-fail', token: msg && msg.token, message: '引擎尚未就绪' });\n    return;\n  }\n  if (anSession && anSession.active) {\n    anSession.stopping = true;\n    anEmitFrame(true);\n    anSession.active = false;\n    anClearJobTimers();\n  }\n  if (scanJob && !scanJob.done) {\n    var prev = scanJob;\n    prev.pendingAfterCancel = null;\n    cancelScanJob();\n  }\n  if (ENGINE_MULTI && engineBusy) {\n    anPendingScanMsg = msg;\n    anRequestIdle(2000);\n    return;\n  }\n  anEngineDirty = false; engineBusy = false;\n  analyzeScanStartCore(msg);\n}\n\nfunction analyzeScanStartCore(msg) {\n  if (!engine) return;\n  var token = msg.token || 0;\n  var rule = msg.ruleId == null ? 4 : Number(msg.ruleId);\n  var opts = normalizeOptions(Object.assign({}, msg.options || {}, { caution: 3 }));\n  setRule(rule);\n  applyConfig({ threads: opts.threads, hashMb: opts.hashMb, caution: 3 });\n  applyStrength({ maxDepth: 99, nodesCap: 0, strength: 100 });\n  var infinite = !(Number(msg.movetimeMs) > 0);\n  var chunked = infinite && !ENGINE_MULTI;\n  var budget = infinite ? (chunked ? AN_CHUNK_MS : 0) : clampInt(msg.movetimeMs, 100, 10000, 1500);\n  applyTimeControl(infinite ? (chunked ? AN_CHUNK_MS : 0) : budget);\n  var board = buildYxboard(msg.moves || []);\n  clearLines();\n  resetRoundParser();\n  anBootTail = lines.slice(-6);\n  scanJob = { token: token, done: false, stopping: false, infinite: infinite, chunked: chunked,\n    sawCoord: false, budget: budget, stopTimer: 0, emitTimer: 0, chunkTimer: 0, board: board, lastPoints: [], lastDepth: 0 };\n  self.postMessage({ evt: 'scanboard-progress', token: token, done: 0, total: 0, points: [], depth: 0 });\n  cmd('YXBLOCKRESET');\n  scanIssueChunk(scanJob);\n  if (!scanJob || scanJob.done) return;\n  scanJob.emitTimer = setInterval(function () {\n    if (scanJob && !scanJob.done) emitScanProgress(scanJob);\n  }, AN_EMIT_MS);\n  if (chunked) {\n    var sjob = scanJob;\n    var loop = function (j) {\n      if (!scanJob || scanJob !== j || j.done || j.stopping) return;\n      j.chunkTimer = setTimeout(function () {\n        if (!scanJob || scanJob !== j || j.done || j.stopping) return;\n        emitScanProgress(j);\n        // 单线程：上一段 YXSEARCHDEFEND 已同步跑完，重发盘面续下一段（保留 TT）。\n        scanIssueChunk(j);\n        loop(j);\n      }, 25);\n    };\n    loop(sjob);\n  } else if (!infinite) {\n    scanJob.stopTimer = setTimeout(function () {\n      if (!scanJob || scanJob.done) return;\n      if (ENGINE_MULTI) stopScanJob(); else finishScan(false);\n    }, budget + (ENGINE_MULTI ? 50 : 250));\n  }\n}\n\n// 逐手洞察 scan / AI 落子 / 候选搜索 / 解题应答 与拆棋分析共用同一引擎时的互斥调度：\n// 先停掉拆棋分析/扫描会话，多线程等 STOP 裸坐标确认空闲后再启动业务任务（fn 只执行一次）。\nfunction runBusinessWhenIdle(fn) {\n  anClearPending();\n  anPendingCustom = fn;\n  if (scanJob && !scanJob.done) {\n    var sjob = scanJob;\n    sjob.done = true; sjob.pendingAfterCancel = null;\n    clearTimeout(sjob.stopTimer); clearTimeout(sjob.stopGuard);\n    clearInterval(sjob.emitTimer); clearTimeout(sjob.chunkTimer);\n    scanJob = null;\n  }\n  anCancelAndCloseSession(false);\n  if (ENGINE_MULTI && engineBusy) {\n    anRequestIdle(2000);\n  } else {\n    anEngineDirty = false; engineBusy = false;\n    anReleaseEngineIdle();\n  }\n}\n\n// v19 审计修复：把三个时间概念彻底分开——\n//   ① 正常 movetime 到期：按设定预算做完整结算，绝不记成 watchdog；\n//   ② grace 等待：到期后再给引擎一个很短的窗口吐出最后一块结果；\n//   ③ 真正卡死的安全看门狗：只有 safety 计时器（wd）触发才置 lastWatchdogFired。\n// 旧实现 `if (expired) lastWatchdogFired = true` 把每一次正常截止都算成看门狗，\n// 于是固定 1 秒档 8 手全被记成「看门狗触发 8 次」，纯属误报。\nfunction waitForMove(timeoutMs, needEval, watchdogMs, waitFullBudget) {\n  lastWatchdogFired = false;\n  return new Promise(function (resolve) {\n    var started = Date.now();\n    var wd = null;\n    if (watchdogMs > 0) {\n      wd = setTimeout(function () {\n        // 只有安全计时器触发才是真看门狗：STOP 让引擎吐最后一块结果。\n        lastWatchdogFired = true;\n        cmd('STOP');\n      }, watchdogMs);\n    }\n    var firstMvAt = 0;\n    var timer = setInterval(function () {\n      var mv = parseLine();\n      // ★ 必须等「INFO PV DONE + 独立坐标行」完整落地才结算。\n      // Rapfi 在一次搜索里每个迭代都会输出一组 EVAL/WINRATE/BESTLINE/PV DONE，\n      // 曾把 BESTLINE 当成提前完成信号，结果 0.5 秒就出一手（一秒十多手），\n      // 评分取的是浅层迭代值，整盘乱评。BESTLINE 兜底只允许在超时后使用。\n      // 例外：044 版在空盘/定式一手等“直接给坐标”的局面上不会输出任何 INFO PV DONE，\n      // 只吐一行坐标（如空盘 7,7）。若死等 PV DONE，AI 会在开局/提示时卡到看门狗超时。\n      if (mv && !firstMvAt) firstMvAt = Date.now();\n      var elapsed = Date.now() - started;\n      var complete = hasCompleteSearch();\n      var coordOnly = !!mv && !!firstMvAt && !complete && (Date.now() - firstMvAt >= 100);\n      var ready = !!mv && (!needEval || complete || coordOnly);\n      var expired = elapsed > timeoutMs;\n      // STOP 之后引擎若仍不吐结果，必须有硬上限，否则 worker 永久卡在这手。\n      // 硬上限只在 watchdog 触发后才生效，远大于正常预算，不影响正常结算。\n      var hardStop = lastWatchdogFired && elapsed > timeoutMs + 3000;\n      // 时间档必须跑满用户设定的每手预算：第一个 PV DONE 只是浅层迭代，\n      // 旧实现一看到它立刻结算，短思考时间下胜率会在相邻手之间剧烈跳。\n      // 看门狗触发后引擎会因 STOP 吐出最后结果，ready 时收尾；正常到期则直接结算。\n      // v319：ready 已要求「INFO PV DONE + 独立裸坐标」，裸坐标只在本次搜索结束时输出；\n      // 到点自然结束应立即结算，不再白等 timeout 里额外的 800ms。\n      var settle = hardStop || (lastWatchdogFired ? ready : (ready || expired));\n      if (settle) {\n        clearInterval(timer);\n        if (wd) clearTimeout(wd);\n        if (!ready && (expired || lastWatchdogFired)) cmd('STOP');\n        // 只有超时/看门狗且引擎没给独立坐标行时，才从最后一个完整块的 BESTLINE 取一选，\n        // 避免「只落子不分析」，但绝不提前结算。\n        resolve(mv || ((expired || lastWatchdogFired) ? completeSearchBest() : null));\n      }\n    }, 25);\n  });\n}\n\n// v319：STOP 之后必须等引擎吐出裸坐标确认空闲，再清行缓冲/发下一手命令。\n// 旧实现收尾直接 resolve，下一手 clearLines() 后上一条 STOP 的尾块才到，会混进新一手 lines。\nfunction waitEngineIdle(ms) {\n  return new Promise(function (resolve) {\n    var deadline = Date.now() + Math.max(100, ms || 1500);\n    (function tick() {\n      if (!engineBusy || Date.now() >= deadline) { resolve(!engineBusy); return; }\n      setTimeout(tick, 25);\n    })();\n  });\n}\n\nfunction colorOfPly(ply) { return (ply % 2 === 1) ? 1 : 2; } // 第1手黑、第2手白\n\n/* ---------------- 人机对弈（Rapfi 本地引擎） ----------------\n * 与逐手洞察不同：这里只搜索当前局面一步，再对若干候选点各做一次\n * 「对手应手」小预算搜索，用得到的胜率 + 棋形攻防特征做风格化选点。\n * 风格只在引擎胜率接近（tolerance 内）的候选间起作用，不会走出明显弱手。\n */\n// 风格只在「引擎自己用同一深度算出的 multiPV 候选」之间做轻微取舍。\n// 权重/容差刻意压得很小：风格是微调，绝不允许盖过引擎的真实胜率。\nvar AI_STYLES = {\n  defensive:  { weight: -0.02, tolerance: 0.020, label: '保守' },\n  balanced:   { weight: 0,      tolerance: 0,     label: '均衡' },\n  aggressive: { weight: 0.02,   tolerance: 0.030, label: '激进' },\n  // v322 超保守/超激进：真实同深度 multiPV 候选中做“计算型风格”，而不是乱下：\n  //   - 损失预算收紧到 ≤10%（防守）/≤12%（进攻），并随当前最优胜率自适应收缩（topWin*0.25，最低 4%）；\n  //   - 候选绝对胜率不得低于 max(30%, topWin*72%)，彻底排除 2% 胜率的崩盘手/送子手；\n  //   - attack/defense 用 aiThreatScore 的真实五连窗口棋形分（活三/冲四/活四/双威胁），堵死的死四不再得分；\n  //   - 没有真实三/四进攻机会（或真实封堵价值）时按引擎最高胜率落子，不为风格硬走亏棋。\n  // 两者都保留战术底线：能立即成五必走；对手下一手能成五必堵。\n  ultra_conservative: { weight: 0, tolerance: 0, label: '超保守', mode: 'ultra_defense', minCandidates: 6, lossBudget: 0.10, styleMin: 200 },\n  // v329 超激进「进攻大师」：不再数到四就冲。候选仍取引擎同深度 multiPV，\n  // 选点改看「这一手能不能引出真正的杀」：活四/双四、四三、双活三、活三、\n  // 看似平淡但引擎主变下一手就是必胜威胁的静手做杀（暗藏杀招），并惩罚没有后续的废冲四。\n  ultra_aggressive:   { weight: 0, tolerance: 0, label: '超激进', mode: 'ultra_attack',  minCandidates: 6, lossBudget: 0.08 }\n};\nvar AI_DIRS = [[1, 0], [0, 1], [1, 1], [1, -1]];\nvar AI_N = 15;\n\nfunction aiAt(b, x, y) {\n  return (x < 0 || y < 0 || x >= AI_N || y >= AI_N) ? -1 : b[y * AI_N + x];\n}\nfunction aiPut(b, x, y, c) { b[y * AI_N + x] = c; }\nfunction aiBoardFromMoves(moves) {\n  var b = new Int8Array(AI_N * AI_N);\n  for (var i = 0; i < moves.length; i++) {\n    var m = moves[i] || {};\n    aiPut(b, m.x | 0, m.y | 0, m.color === 2 ? 2 : 1);\n  }\n  return b;\n}\nfunction aiFive(b, x, y, c) {\n  for (var d = 0; d < AI_DIRS.length; d++) {\n    var n = 1, dx = AI_DIRS[d][0], dy = AI_DIRS[d][1], k;\n    for (k = 1; k < AI_N; k++) { if (aiAt(b, x + dx * k, y + dy * k) !== c) break; n++; }\n    for (k = 1; k < AI_N; k++) { if (aiAt(b, x - dx * k, y - dy * k) !== c) break; n++; }\n    if (n >= 5) return true;\n  }\n  return false;\n}\n// 落子棋形分：活四/冲四/活三/眠三/活二权重，供保守/激进风格在等效点间取舍。\nfunction aiPatternScore(b, x, y, c) {\n  var total = 0, best = 0;\n  aiPut(b, x, y, c);\n  for (var d = 0; d < AI_DIRS.length; d++) {\n    var dx = AI_DIRS[d][0], dy = AI_DIRS[d][1], n = 1, k;\n    for (k = 1; k < AI_N; k++) { if (aiAt(b, x + dx * k, y + dy * k) !== c) break; n++; }\n    for (k = 1; k < AI_N; k++) { if (aiAt(b, x - dx * k, y - dy * k) !== c) break; n++; }\n    var open = (aiAt(b, x + dx * n, y + dy * n) === 0 ? 1 : 0) +\n               (aiAt(b, x - dx * n, y - dy * n) === 0 ? 1 : 0);\n    var s;\n    if (n >= 5) s = 100000;\n    else if (n === 4) s = open >= 2 ? 20000 : 8000;\n    else if (n === 3) s = open >= 2 ? 3000 : 900;\n    else if (n === 2) s = open >= 2 ? 300 : 90;\n    else s = 20;\n    total += s;\n    if (s > best) best = s;\n  }\n  aiPut(b, x, y, 0);\n  return total + best * 0.5;\n}\n// v322 真实威胁棋形分：枚举穿过落点的全部五连窗口；窗口内被对手或边界挡住则作废。\n// 这样能识别活三、冲四、活四、双三，且两端被堵死的“死四”不会像 v321 的连续长度法那样拿到高分。\nfunction aiThreatScore(b, x, y, c) {\n  var total = 0, opp = 3 - c;\n  aiPut(b, x, y, c);\n  for (var d = 0; d < AI_DIRS.length; d++) {\n    var dx = AI_DIRS[d][0], dy = AI_DIRS[d][1];\n    for (var s = -4; s <= 0; s++) {\n      var stones = 0, blocked = false;\n      for (var k = 0; k < 5; k++) {\n        var v = aiAt(b, x + dx * (s + k), y + dy * (s + k));\n        if (v === -1 || v === opp) { blocked = true; break; }\n        if (v === c) stones++;\n      }\n      if (blocked) continue;\n      if (stones >= 5) total += 1000000;\n      else if (stones === 4) total += 30000;\n      else if (stones === 3) total += 2500;\n      else if (stones === 2) total += 250;\n      else if (stones === 1) total += 15;\n    }\n  }\n  aiPut(b, x, y, 0);\n  return total;\n}\n// ===== v329 超激进「进攻大师」：真实威胁分级 + 引擎主变验证 + 奇兵识别 =====\n// aiFiveThreat(b,x,y,c)：假设 c 已在 (x,y)，枚举穿过它的全部五连窗口。窗口被对手或边界挡住即作废，\n//   所以“死四/死三”不会得分。返回 five（已成五）与 winCount（下一手能直接成五的不同空点数：\n//   ≥2 = 活四/双四，人人皆知无法全堵；1 = 冲四，对手必须堵；0 = 没有四）。\nfunction aiFiveThreat(b, x, y, c) {\n  var opp = 3 - c, res = { five: false, winCount: 0, winMap: Object.create(null) };\n  for (var d = 0; d < AI_DIRS.length; d++) {\n    var dx = AI_DIRS[d][0], dy = AI_DIRS[d][1];\n    for (var s = -4; s <= 0; s++) {\n      var stones = 0, empties = 0, ex = 0, ey = 0, blocked = false;\n      for (var k = 0; k < 5; k++) {\n        var px = x + dx * (s + k), py = y + dy * (s + k);\n        var v = aiAt(b, px, py);\n        if (v === -1 || v === opp) { blocked = true; break; }\n        if (v === c) stones++;\n        else { empties++; ex = px; ey = py; }\n      }\n      if (blocked) continue;\n      if (stones >= 5) { res.five = true; return res; }\n      if (stones === 4 && empties === 1) {\n        var key = ex + ',' + ey;\n        if (!res.winMap[key]) { res.winMap[key] = 1; res.winCount++; }\n      }\n    }\n  }\n  return res;\n}\n// aiMoveThreat(b,x,y,c)：把 c 落在 (x,y) 后，沿四条线找“下一手能做成活四/冲四”的点：\n//   openThreeDirs：能做成活四（下一手两个成五点）的方向数——≥2 双活三，1 活三；\n//   latentDirs   ：能做成单四（下一手一个成五点）的方向数——≥1 眠三伏笔，≥2 双眠三做杀雏形。\nfunction aiMoveThreat(b, x, y, c) {\n  aiPut(b, x, y, c);\n  var ft = aiFiveThreat(b, x, y, c);\n  var out = { five: ft.five, winCount: ft.winCount, openFour: ft.winCount >= 2, four: ft.winCount === 1 && !ft.five,\n    openThreeDirs: 0, latentDirs: 0 };\n  if (!ft.five) {\n    var d, k, dd, qx, qy, w2;\n    var dirOpen = [0, 0, 0, 0], dirLat = [0, 0, 0, 0];\n    for (d = 0; d < AI_DIRS.length; d++) {\n      var dx = AI_DIRS[d][0], dy = AI_DIRS[d][1];\n      for (k = -4; k <= 4; k++) {\n        if (!k) continue;\n        qx = x + dx * k; qy = y + dy * k;\n        if (aiAt(b, qx, qy) !== 0) continue;\n        aiPut(b, qx, qy, c);\n        w2 = aiFiveThreat(b, qx, qy, c);\n        aiPut(b, qx, qy, 0);\n        if (w2.five) continue;\n        if (w2.winCount >= 2) dirOpen[d] = 1;\n        else if (w2.winCount === 1) dirLat[d] = 1;\n      }\n    }\n    for (dd = 0; dd < 4; dd++) { out.openThreeDirs += dirOpen[dd]; out.latentDirs += dirLat[dd]; }\n  }\n  aiPut(b, x, y, 0);\n  return out;\n}\n// aiPvChain：在棋盘副本上按引擎给出的主变(PV)推演——我方落子后，对手最强应手、我方下一手……\n// 统计 PV 里我方后续有几手是“真实先手威胁”（成五/活四/四三/双三/活三/四/眠三），\n// 以及 PV 是否演成必胜；PV[2] 就是必胜级威胁时记为 nextKiller（静手做杀 / 暗藏杀招）。\nfunction aiPvChain(board, x, y, aiColor, pvMoves) {\n  var sim = board.slice();\n  aiPut(sim, x, y, aiColor);\n  var opp = 3 - aiColor, atkMoves = 0, mate = false, nextKiller = false, sawOpp = false;\n  for (var i = 1; i < pvMoves.length && i < 15; i++) {\n    var p = pvMoves[i];\n    if (!p || p.x < 0 || p.y < 0 || p.x >= AI_N || p.y >= AI_N) break;\n    if (aiAt(sim, p.x, p.y) !== 0) break;\n    var col = (i % 2 === 1) ? opp : aiColor;\n    if (col === aiColor) {\n      var th = aiMoveThreat(sim, p.x, p.y, aiColor);\n      var strong = th.five || th.openFour || (th.four && th.openThreeDirs >= 1) || th.openThreeDirs >= 2;\n      var forcing = strong || th.four || th.openThreeDirs >= 1;\n      if (i === 2 && strong) nextKiller = true;\n      if (th.five) { mate = true; aiPut(sim, p.x, p.y, col); break; }\n      if (forcing) atkMoves++;\n    } else sawOpp = true;\n    aiPut(sim, p.x, p.y, col);\n  }\n  return { atkMoves: atkMoves, mate: mate, nextKiller: nextKiller, sawOpp: sawOpp };\n}\n// aiMainCluster：找棋盘上棋子最密集的 5×5 区域中心作为「主战场」中心。\nfunction aiMainCluster(board) {\n  var best = -1, bx = 7, by = 7;\n  for (var y = 0; y < AI_N; y++) for (var x = 0; x < AI_N; x++) {\n    var n = 0;\n    for (var dy = -2; dy <= 2; dy++) for (var dx = -2; dx <= 2; dx++) if (aiAt(board, x + dx, y + dy) > 0) n++;\n    if (n > best) { best = n; bx = x; by = y; }\n  }\n  return { x: bx, y: by, density: best };\n}\n// aiAttackProfile：把一手棋的进攻价值分级打分（越大越像人类顶尖进攻高手的杀招）：\n//   成五 100000 > 活四/双四 9400+ > 四三 8800 > 双活三 8600 > 静手做杀（主变下一手即必胜威胁）6200\n//   > 活三 5200 > 后续攻势（静手主变里还有两手以上先手）4600 > 双眠三 3400 > 眠三伏笔 900 > 单冲四 800（仅有主变证明能连成杀时才抬升，\n//   无后续的“白送先手冲四”反而扣分）。\n//   引擎主变里我方每多一手真实先手 +500，主变演成必胜 +3000；脱离主战场（离最密集区 ≥3 格）\n//   且确有威胁结构的奇兵 +400。\nfunction aiAttackProfile(board, x, y, c, pvMoves, mateHint) {\n  var th = aiMoveThreat(board, x, y, c);\n  var chain = aiPvChain(board, x, y, c, pvMoves || []);\n  var main = aiMainCluster(board);\n  var remote = Math.max(Math.abs(x - main.x), Math.abs(y - main.y)) >= 3;\n  var score = 0, tags = [];\n  if (th.five) { score = 100000; tags.push('成五'); }\n  else {\n    if (th.openFour) { score = 9000 + Math.min(4, th.winCount) * 200; tags.push('活四'); }\n    else if (th.four && th.openThreeDirs >= 1) { score = 8800; tags.push('四三'); }\n    else if (th.openThreeDirs >= 2) { score = 8600; tags.push('双活三'); }\n    else if (th.four) { score = 800; tags.push('冲四'); }\n    else if (th.openThreeDirs === 1) { score = 5200; tags.push('活三'); }\n    else if (chain.nextKiller) { score = 6200; tags.push('静手做杀'); }\n    else if (chain.atkMoves >= 2) { score = 4600; tags.push('后续攻势'); }\n    else if (th.latentDirs >= 2) { score = 3400; tags.push('双眠三'); }\n    else if (th.latentDirs === 1) { score = 900; tags.push('眠三伏笔'); }\n    else { score = 0; tags.push('平淡'); }\n    score += Math.min(4, chain.atkMoves) * 500;\n    if (th.four && !th.openFour && th.openThreeDirs === 0 && !th.five) {\n      if (chain.mate) score += 6000;\n      else if (chain.atkMoves >= 2) score += 1800;\n      else if (chain.atkMoves === 1) score += 500;\n      else { score -= 600; tags.push('废冲四'); }\n    }\n    if ((chain.mate || mateHint > 0) && !th.five) { score += 3000; tags.push('主变必胜'); }\n    if (remote && score >= 900) { score += 400; tags.push('奇兵'); }\n  }\n  return { score: score, tags: tags, remote: remote, chain: chain, threat: th };\n}\nfunction aiNearCount(b, x, y) {\n  var n = 0;\n  for (var dy = -2; dy <= 2; dy++) for (var dx = -2; dx <= 2; dx++) {\n    if (!dx && !dy) continue;\n    if (aiAt(b, x + dx, y + dy) > 0) n++;\n  }\n  return n;\n}\nfunction aiCandidates(b, moves, aiColor, primary, banned, limit) {\n  var seen = Object.create(null), list = [], ban = Object.create(null);\n  for (var i = 0; i < banned.length; i++) ban[banned[i].x + ',' + banned[i].y] = 1;\n  function add(x, y) {\n    if (x < 0 || y < 0 || x >= AI_N || y >= AI_N) return;\n    var key = x + ',' + y;\n    if (seen[key] || ban[key] || aiAt(b, x, y) !== 0) return;\n    seen[key] = 1;\n    var near = aiNearCount(b, x, y);\n    // 开局首手只在天元附近选；之后只考虑已有棋子周围两点内的空位。\n    if (!near) {\n      if (moves.length === 0) { if (Math.abs(x - 7) > 1 || Math.abs(y - 7) > 1) return; }\n      else return;\n    }\n    var attack = aiPatternScore(b, x, y, aiColor);\n    var defense = aiPatternScore(b, x, y, 3 - aiColor);\n    var center = 15 - (Math.abs(x - 7) + Math.abs(y - 7));\n    list.push({\n      x: x, y: y, attack: attack, defense: defense,\n      rank: Math.max(attack, defense) + (attack + defense) * 0.25 + near * 30 + center,\n      primary: !!(primary && primary.x === x && primary.y === y)\n    });\n  }\n  if (primary) add(primary.x, primary.y);\n  // 引擎首选周围 + 全盘高分点，保证风格有足够的可选空间。\n  if (primary) {\n    for (var dy = -2; dy <= 2; dy++) for (var dx = -2; dx <= 2; dx++) add(primary.x + dx, primary.y + dy);\n  }\n  var scored = [];\n  for (var yy = 0; yy < AI_N; yy++) for (var xx = 0; xx < AI_N; xx++) {\n    if (aiAt(b, xx, yy) !== 0) continue;\n    var n = aiNearCount(b, xx, yy);\n    if (n) scored.push({ x: xx, y: yy, n: n });\n  }\n  scored.sort(function (a, c) {\n    var sa = Math.max(aiPatternScore(b, a.x, a.y, aiColor), aiPatternScore(b, a.x, a.y, 3 - aiColor)) + a.n * 30;\n    var sc = Math.max(aiPatternScore(b, c.x, c.y, aiColor), aiPatternScore(b, c.x, c.y, 3 - aiColor)) + c.n * 30;\n    return sc - sa;\n  });\n  for (var s = 0; s < scored.length && list.length < limit + 8; s++) add(scored[s].x, scored[s].y);\n  list.sort(function (p, q) {\n    if (p.primary !== q.primary) return p.primary ? -1 : 1;\n    return q.rank - p.rank;\n  });\n  return list.slice(0, Math.min(limit, list.length));\n}\n\nfunction aiSearch(moves, budgetMs, opts, watchdogMs) {\n  clearLines();\n  var board = buildYxboard(moves);\n  applyLimits(opts);\n  // 044 版与 Meter-Gomoku 同序列：YXBLOCKRESET → YXBOARD → YXNBEST 才真正开始搜索；\n  // 旧 043 的 BOARD 兼容命令只摆盘不启动搜索，044 不再隐式触发。\n  cmd('YXBLOCKRESET');\n  cmd(board);\n  cmd('YXNBEST 1');\n  return waitForMove((watchdogMs || budgetMs) + 1200, true, watchdogMs).then(function (best) {\n    var block = currentBlock();\n    var wt = blockInfo('WINRATE', block);\n    var win = wt === null ? 0.5 : parseFloat(wt);\n    if (!isFinite(win)) win = 0.5;\n    var ev = blockInfo('EVAL', block) || '';\n    var node = parseInt(blockInfo('NODES', block), 10) || 0;\n    var dep = parseInt(blockInfo('DEPTH', block), 10) || 0;\n    var sel = parseInt(blockInfo('SELDEPTH', block), 10) || 0;\n    var nps = parseInt(blockInfo('SPEED', block), 10) || 0;\n    var pvText = blockInfo('BESTLINE', block) || '';\n    var pv = [], re = /(\\d+),(\\d+)/g, mm;\n    while ((mm = re.exec(pvText)) !== null) pv.push({ x: parseInt(mm[2], 10), y: parseInt(mm[1], 10) }); // C4 swap\n    return { best: best, win: Math.max(0, Math.min(1, win)), eval: ev, nodes: node,\n      depth: dep, seldepth: sel, nps: nps, pv: pv, watchdog: lastWatchdogFired };\n  });\n}\n\n// 解析引擎原生 multiPV 的全部候选块。\n// 关键（v19 审计修复）：Rapfi 每个迭代会输出一整组 PV 0..N-1，同一 PV idx\n// 在多个迭代里重复出现。旧实现「按 idx 保留最后一次」会把不同迭代的候选混在\n// 一起；更严重的是 WINRATE/EVAL/DEPTH/NODES 都从 currentBlock()（最后一个\n// PV 块）取，而 best 来自独立坐标行、pv 从 idx=0 取——三者可能来自不同候选，\n// 于是出现「最佳点 H7、PV 却从 I7 起、胜率对不上」。\n// 新实现：按「轮次」分组，只取最后一个完整轮次；每个候选自带\n// win/eval/score/mate/depth/seldepth/nodes/nps/pv，全部同源。\nfunction parseMultiPVGroups() {\n  var groups = [], group = [], cur = null;\n  function closeCandidate() {\n    if (cur && cur.win !== null && cur.best) group.push(cur);\n    cur = null;\n  }\n  function closeGroup() {\n    closeCandidate();\n    if (group.length) { groups.push(group); group = []; }\n  }\n  for (var i = 0; i < lines.length; i++) {\n    var l = lines[i];\n    var pvHead = /^INFO PV (\\d+)$/.exec(l);\n    if (pvHead) {\n      var idx = parseInt(pvHead[1], 10);\n      // PV 编号回到 0 意味着新一轮迭代开始（上一轮完整结束）。\n      if (idx === 0 && group.length) closeGroup();\n      cur = { idx: idx, win: null, best: null, pv: [], eval: '', score: null, mate: null,\n        depth: 0, seldepth: 0, nodes: 0, nps: 0 };\n      continue;\n    }\n    if (l.indexOf('INFO PV DONE') === 0) { closeCandidate(); continue; }\n    if (!cur) continue;\n    if (l.indexOf('INFO WINRATE ') === 0) {\n      var v = parseFloat(l.slice(13));\n      if (isFinite(v)) cur.win = Math.max(0, Math.min(1, v));\n    } else if (l.indexOf('INFO BESTLINE ') === 0) {\n      var pv = [], re = /(\\d+),(\\d+)/g, mm;\n      while ((mm = re.exec(l.slice(13))) !== null) pv.push({ x: parseInt(mm[2], 10), y: parseInt(mm[1], 10) }); // C4 swap\n      cur.pv = pv;\n      cur.best = pv[0] || null;\n    } else if (l.indexOf('INFO EVAL ') === 0) {\n      cur.eval = l.slice(10).trim();\n      var em = /^([+-]?)M(\\d+)$/.exec(cur.eval.replace(/\\s/g, ''));\n      if (em) cur.mate = (em[1] === '-' ? -1 : 1) * parseInt(em[2], 10);\n      else { var evn = parseFloat(cur.eval); if (isFinite(evn)) cur.score = evn; }\n    } else if (l.indexOf('INFO DEPTH ') === 0) cur.depth = parseInt(l.slice(11), 10) || 0;\n    else if (l.indexOf('INFO SELDEPTH ') === 0) cur.seldepth = parseInt(l.slice(13), 10) || 0;\n    else if (l.indexOf('INFO NODES ') === 0) cur.nodes = parseInt(l.slice(11), 10) || 0;\n    else if (l.indexOf('INFO SPEED ') === 0) cur.nps = parseInt(l.slice(11), 10) || 0;\n  }\n  closeGroup();\n  return groups;\n}\n// v329：超激进专用候选补全——时间截止常把最后一轮迭代打断（只剩 1 个 PV），\n// 只剩一个候选就无从谈风格。这里在「深度不低于最深轮次-1」的轮次里挑候选最全的一轮，\n// 以最深轮次为基准去重合并（仅超激进 aiMove 使用；洞察/复盘仍走 parseMultiPV 的最深轮次口径）。\nfunction aiStyleCandidates(wantN) {\n  try {\n    var groups = parseMultiPVGroups();\n    if (!groups || !groups.length) return [];\n    var deepest = -1, gi, gj, gd, gdep;\n    for (gi = 0; gi < groups.length; gi++) {\n      gd = 0;\n      for (gj = 0; gj < groups[gi].length; gj++) { gdep = groups[gi][gj].depth || 0; if (gdep > gd) gd = gdep; }\n      groups[gi].__d = gd;\n      if (gd > deepest) deepest = gd;\n    }\n    var base = groups[groups.length - 1], bestFull = null, bestFullN = 0;\n    for (gi = 0; gi < groups.length; gi++) {\n      if (groups[gi].__d === deepest) base = groups[gi];\n      if (groups[gi].__d >= deepest - 1 && groups[gi].length > bestFullN) { bestFull = groups[gi]; bestFullN = groups[gi].length; }\n    }\n    var seen = Object.create(null), out = [];\n    function pushC(c) { if (!c || !c.best) return; var k = c.best.x + ',' + c.best.y; if (seen[k]) return; seen[k] = 1; out.push(c); }\n    for (gi = 0; gi < base.length; gi++) pushC(base[gi]);\n    if (bestFull && bestFull !== base) for (gi = 0; gi < bestFull.length && out.length < (wantN || 6); gi++) pushC(bestFull[gi]);\n    out.sort(function (a, b) { return a.idx - b.idx; });\n    return out.length ? out : (base || []);\n  } catch (e) { return []; }\n}\n// v319：按「最深迭代」选组，同深度取更晚的一组。\n// 旧实现按候选数最多选组：STOP 打断最后一轮时（只剩 3~5 个候选），会把前面\n// 浅层 8 候选整组当成最终结果，与独立 best/下一局面搜索冲突（候选 59% vs 落子后 44%，\n// 于是 0 损失却被评良、一选被标成转折）。候选数会随深度因剪枝变少，不能当质量指标。\nfunction parseMultiPV() {\n  var groups = parseMultiPVGroups();\n  if (!groups.length) return [];\n  var final = null, bestGroupDepth = -1;\n  for (var gi = 0; gi < groups.length; gi++) {\n    var grp = groups[gi], gd = 0;\n    for (var gj = 0; gj < grp.length; gj++) {\n      var gdep = grp[gj].depth || 0;\n      if (gdep > gd) gd = gdep;\n    }\n    if (gd >= bestGroupDepth) { bestGroupDepth = gd; final = grp; }\n  }\n  final = final || groups[groups.length - 1];\n  final.sort(function (a, b) { return a.idx - b.idx; });\n  return final;\n}\n\n// 唯一的「主候选」选择器：best / win / eval / depth / nodes / pv 必须同源于此。\n// 1) 优先用独立坐标行 best 精确匹配候选；2) 匹配不到时取最终迭代胜率最高者，\n// 绝不默认取 PV 编号 0（编号按引擎内部顺序，与胜率无关）。\nfunction pickPrimaryCandidate(cands, best) {\n  var pool = (cands || []).filter(function (c) {\n    return c && c.best && c.win !== null && isFinite(c.win);\n  });\n  if (!pool.length) return null;\n  var primary = null;\n  if (best) {\n    for (var i = 0; i < pool.length; i++) {\n      if (pool[i].best.x === best.x && pool[i].best.y === best.y) { primary = pool[i]; break; }\n    }\n  }\n  if (!primary) {\n    var byWin = pool.slice().sort(function (a, b) { return b.win - a.win || a.idx - b.idx; });\n    primary = byWin[0];\n  }\n  return primary;\n}\n\n// 用引擎原生 nbest 一次给出多个候选，全部由同一深度的真实搜索评估。\nasync function aiSearchMulti(moves, budgetMs, n, opts, watchdogMs) {\n  clearLines();\n  var board = buildYxboard(moves);\n  applyLimits(opts);\n  cmd('YXBLOCKRESET');\n  cmd(board);\n  cmd('YXNBEST ' + Math.max(2, n));\n  return waitForMove((watchdogMs || budgetMs) + 1200, true, watchdogMs).then(function (best) {\n    var cands = parseMultiPV();\n    var block = currentBlock();\n    return {\n      best: best, cands: cands,\n      eval: blockInfo('EVAL', block) || '',\n      nodes: parseInt(blockInfo('NODES', block), 10) || 0,\n      depth: parseInt(blockInfo('DEPTH', block), 10) || 0,\n      seldepth: parseInt(blockInfo('SELDEPTH', block), 10) || 0,\n      nps: parseInt(blockInfo('SPEED', block), 10) || 0,\n      watchdog: lastWatchdogFired\n    };\n  });\n}\n\n// ===== 动态用时（参考 KataGo obviousMovesTimeFactor）=====\n// 先用很短的预算让引擎自己给出多候选胜率，据此判断局面\"明显度\"：\n//   - 强制手 / 胜率极端悬殊 → 着法明显 → 少算\n//   - 头名与次名胜率接近 → 复杂难判 → 多算\n// 注意：probe 只决定\"该想多久\"，绝不参与选点；落子始终来自后面的正式搜索。\nfunction aiObviousFactor(cands, best) {\n  if (!cands || cands.length < 2) return { factor: 1, label: 'standard' };\n  var w1 = cands[0].win === null || cands[0].win === undefined ? 0.5 : cands[0].win;\n  var w2 = cands[1].win === null || cands[1].win === undefined ? 0.5 : cands[1].win;\n  var dev = Math.abs(w1 - 0.5);              // 首选偏离均势的程度\n  var sep = Math.abs(w1 - w2);               // 头两名胜率分离度\n  if (dev > 0.44 || sep > 0.22) return { factor: 0.45, label: 'obvious' }; // 明显手/一边倒\n  if (dev < 0.035 && sep < 0.03) return { factor: 1.5, label: 'complex' }; // 多方均势、难分高下\n  // 线性：分离度越小、局面越接近均势，分配越多时间\n  var t = Math.max(0, Math.min(1, sep / 0.22));\n  var factor = 1.5 - t * 1.0;                 // 1.5（复杂） → 0.5（明显）\n  return { factor: factor, label: factor >= 1.18 ? 'complex' : (factor <= 0.72 ? 'obvious' : 'standard') };\n}\n\n// 短 probe：用引擎自己的 nbest 输出评估局面明显度；预算很小，不计入选点。\nasync function aiProbe(moves, probeMs, aiColor, n) {\n  // probe 只判断局面明显度，绝不能消耗正式档的节点预算。\n  var probeOpts = { cutoff: 'movetime', nodesCap: 0, movetimeMs: probeMs, ttClear: 'game' };\n  var res = await aiSearchMulti(moves, probeMs, Math.max(3, n), probeOpts, probeMs + 800);\n  var cands = (res.cands || []).slice().sort(function (a, b) {\n    var wa = a.win === null || a.win === undefined ? -1 : a.win;\n    var wb = b.win === null || b.win === undefined ? -1 : b.win;\n    return wb - wa;\n  });\n  return aiObviousFactor(cands, res.best);\n}\n\n/* 解题专用对手/提示：不走洞察式 probe→multiPV→风格微调长流水线。\n * 那套流程在解题页会出现「收到 ai 请求、只有 ai-progress、永远没有 ai-done」，\n * 用户表现就是引擎不应手。这里改为固定时间搜索 + 看门狗，\n * 超时或未返回坐标立刻用棋形候选兜底落子，保证每一手都有回应。\n * v326 修复：规则必须用调用方给的 ruleId（连珠有禁手=4 / 无禁手=0），\n * 旧版硬编码 applySetup(1, ...) 是 Rapfi 规则 1（Swap2 长连不胜）——\n * 黑无禁手、长连不算胜，连珠题面的评估整体反了，白棋明明能胜却当成必败乱下。 */\nfunction puzzleReply(token, moves, aiColor, banned, ruleId, budgetMs) {\n  if (!booted) {\n    self.postMessage({ evt: 'ai-fail', token: token, message: '引擎尚未就绪' });\n    return;\n  }\n  scanToken = token;\n  var board = aiBoardFromMoves(moves);\n  var ban = Object.create(null);\n  for (var bi = 0; bi < (banned || []).length; bi++) ban[banned[bi].x + ',' + banned[bi].y] = 1;\n  var rule = (ruleId === undefined || ruleId === null || ruleId === '') ? 4 : Number(ruleId);\n  if (isNaN(rule)) rule = 4;\n  var budget = clampInt(budgetMs, 500, 8000, 1700);\n  var opts = {\n    cutoff: 'movetime', nodesCap: 0, movetimeMs: budget, ttClear: 'game', strength: 100,\n    // 线程/哈希沿用当前配置：不把拆棋页设好的线程数改小、也不重复重分配哈希表\n    threads: currentThreads || clampInt(Number(navigator.hardwareConcurrency) || 4, 1, 16, 4),\n    hashMb: currentHashMb || 256, watchdogMs: budget + 1200\n  };\n  // setRuleForce 强制重发 INFO RULE（与拆棋分析同一套防失步口径：规则值变化时引擎自己清 TT）\n  setRuleForce(rule);\n  applySetup(rule, opts, false);\n  clearLines();\n  var boardCmd = buildYxboard(moves);\n  cmd('YXBLOCKRESET');\n  cmd(boardCmd);\n  cmd('YXNBEST 1');\n  return waitForMove(budget + 2600, false, budget + 1200).then(function (best) {\n    if (!best || best.x < 0 || best.y < 0 || best.x >= AI_N || best.y >= AI_N ||\n        aiAt(board, best.x, best.y) !== 0 || ban[best.x + ',' + best.y]) {\n      var alt = aiCandidates(board, moves, aiColor, null, banned || [], 1);\n      best = alt.length ? { x: alt[0].x, y: alt[0].y } : null;\n    }\n    if (!best) {\n      self.postMessage({ evt: 'ai-fail', token: token, message: '解题引擎无可用落点' });\n      return;\n    }\n    self.postMessage({\n      evt: 'ai-done', token: token, move: best, win: 0.5, score: 0.5,\n      style: 'balanced', primary: best, complexity: 'puzzle',\n      budgetMs: budget, candidates: [{ x: best.x, y: best.y, win: 0.5, primary: true }],\n      eval: '', nodes: 0, depth: 0, seldepth: 0, nps: 0, watchdog: false, elapsed: 0\n    });\n  });\n}\n\nasync function aiMove(token, moves, budgetMs, ruleId, rawOptions, styleKey, aiColor, banned, candCount, watchdogMs) {\n  if (!booted) { self.postMessage({ evt: 'ai-fail', token: token, message: '引擎尚未就绪' }); return; }\n  if (token !== scanToken) return;\n  var started = Date.now();\n  var opts = applySetup(ruleId, rawOptions, rawOptions && rawOptions.reset) || normalizeOptions(rawOptions);\n  // ★ 自定义局时真正生效：把动态预算转成引擎的纯时间截止条件，\n  // 覆盖档位写死的 movetimeMs（3000 档 = 3 秒）和固定节点上限。\n  // 棋力档位差异保留在 threads / hashMb / strength 上，不再靠\"固定思考时间\"卡。\n  // 具体 movetimeMs 在下方 probe 算出 obvious.factor 后写入，让复杂度系数也生效。\n  opts.cutoff = 'movetime';\n  opts.nodesCap = 0;\n  // v315：时间限制统一交给下方 aiSearch/aiSearchMulti -> applyLimits -> applyTimeControl 下发（TIMEOUT_MATCH 0 + Turn-only）。\n  // 旧版在这里手写 TIMEOUT_MATCH 6000000 会绕过 worker 的时间控制缓存，导致引擎残留 matchTime 污染后续无限分析。\n  var style = AI_STYLES[styleKey] || AI_STYLES.balanced;\n  var board = aiBoardFromMoves(moves);\n  var ban = Object.create(null);\n  for (var bi = 0; bi < (banned || []).length; bi++) ban[banned[bi].x + ',' + banned[bi].y] = 1;\n  function legal(c) {\n    return c && c.best && !ban[c.best.x + ',' + c.best.y] && aiAt(board, c.best.x, c.best.y) === 0;\n  }\n  // 兜底：引擎超时/异常没回着法时，也必须落一个合法子，绝不让用户「等半天一个子都不下」。\n  // 用几何棋形选点（与风格微调同源），不是随机点。\n  function sendFallback(reason) {\n    var alt = aiCandidates(board, moves, aiColor, null, banned || [], 1);\n    if (!alt.length) {\n      self.postMessage({ evt: 'ai-fail', token: token, message: reason || '引擎超时且无可用落点' });\n      return;\n    }\n    self.postMessage({\n      evt: 'ai-done', token: token, move: { x: alt[0].x, y: alt[0].y },\n      win: 0.5, score: 0.5, style: styleKey, primary: null,\n      complexity: 'fallback', budgetMs: formalBudget, candidates: [],\n      eval: '', nodes: 0, depth: 0, seldepth: 0, nps: 0, watchdog: true,\n      elapsed: Date.now() - started, warning: reason || '引擎超时，已按棋形应急落子'\n    });\n  }\n\n  // 动态用时：短 probe 只判断局面明显度，决定正式搜索该花多少时间。\n  // 着法本身完全由下面的正式搜索给出，probe 绝不参与选点（避免削棋力）。\n  var probeMs = Math.max(220, Math.min(600, Math.round(budgetMs * 0.12)));\n  var obvious = { factor: 1, label: 'standard' };\n  try {\n    obvious = await aiProbe(moves, probeMs, aiColor, candCount);\n  } catch (e) { obvious = { factor: 1, label: 'standard' }; }\n  if (token !== scanToken) return;\n  var formalBudget = Math.max(450, Math.round(budgetMs * obvious.factor));\n  // ★ 把本手正式预算真正下发给引擎（纯时间截止，无节点上限）。\n  // 这一步是自定义局时生效的关键：旧版引擎仍按档位写死的 3000ms / 固定节点搜索。\n  opts.movetimeMs = Math.max(200, formalBudget);\n  self.postMessage({\n    evt: 'ai-progress', token: token, stage: 'probe',\n    message: (obvious.label === 'complex' ? '局面复杂，增加思考…' : (obvious.label === 'obvious' ? '着法明显，快速应对…' : '正在推演…')) +\n      ' [' + (formalBudget / 1000).toFixed(1) + 's]'\n  });\n\n  // 【均衡】完全服从引擎原生最佳手：这是 Rapfi 的真实棋力，不做任何二次重评。\n  // 旧版用 320ms 短搜索去推翻 4500ms 主搜索，等于把引擎削成弱手，已废弃。\n  // 唯一例外：带 slipRate 的人机降档（2500 / 2800）走下面的 multiPV 分支——\n  // 引擎本身仍是满强度，只是在「候选胜率损失 ≤ slipLoss」的范围内按 slipRate 概率改走次优。\n  if (!style.weight && !style.mode && !(opts.slipRate > 0)) {\n    self.postMessage({ evt: 'ai-progress', token: token, stage: 'primary', message: '引擎正在推演…' });\n    var primary = await aiSearch(moves, formalBudget, opts, watchdogMs);\n    if (token !== scanToken) return;\n    if (!primary.best) { sendFallback('引擎未返回着法，已应急落子'); return; }\n    var mv = primary.best;\n    if (ban[mv.x + ',' + mv.y] || aiAt(board, mv.x, mv.y) !== 0) {\n      var alt = aiCandidates(board, moves, aiColor, mv, banned || [], 1);\n      if (!alt.length) { self.postMessage({ evt: 'ai-fail', token: token, message: '首选被禁，无可用落点' }); return; }\n      mv = { x: alt[0].x, y: alt[0].y };\n    }\n    var cplx = obvious.label === 'obvious' && primary.win > 0.9 ? 'forced' : obvious.label;\n    self.postMessage({\n      evt: 'ai-done', token: token, move: mv, win: primary.win, score: primary.win,\n      style: styleKey, primary: primary.best, complexity: cplx, budgetMs: formalBudget,\n      candidates: [{ x: mv.x, y: mv.y, win: primary.win, score: primary.win, primary: true }],\n      eval: primary.eval, nodes: primary.nodes, depth: primary.depth,\n      seldepth: primary.seldepth, nps: primary.nps, watchdog: primary.watchdog,\n      elapsed: Date.now() - started\n    });\n    return;\n  }\n\n  // 【保守 / 激进】用引擎原生 multiPV 给出的一组同等深度候选，\n  // 只在这组真实候选里、且胜率差落在极小容差内时按棋形偏好微调；\n  // 引擎候选不可用时直接退回引擎最佳手，绝不自己造候选、绝不短搜索重评。\n  self.postMessage({ evt: 'ai-progress', token: token, stage: 'primary', message: style.mode ? '引擎正在按风格推演多候选…' : '引擎正在推演多候选…' });\n  var ultra = style.mode === 'ultra_attack' || style.mode === 'ultra_defense';\n  var multiN = Math.max(candCount || 5, style.minCandidates || 0);\n  var multi = await aiSearchMulti(moves, formalBudget, multiN, opts, watchdogMs);\n  if (token !== scanToken) return;\n  if (!multi.best) { sendFallback('引擎未返回着法，已应急落子'); return; }\n\n  // v329：超激进取「合并后的同深度候选」（避免时间截止只剩 1 个 PV 时无从做风格取舍）\n  var styleCands = ultra ? aiStyleCandidates(multiN) : null;\n  var usable = ((styleCands && styleCands.length > multi.cands.length) ? styleCands : multi.cands).filter(legal);\n  var results = usable.map(function (c, i) {\n    var x = c.best.x, y = c.best.y;\n    var tmp = board.slice();\n    aiPut(tmp, x, y, aiColor);\n    var isFive = aiFive(tmp, x, y, aiColor);\n    var attRaw = isFive ? 1000000 : aiThreatScore(board, x, y, aiColor);\n    var defRaw = isFive ? 0 : aiThreatScore(board, x, y, 3 - aiColor);\n    var pair = { attack: Math.min(1, attRaw / 20000), defense: Math.min(1, defRaw / 20000) };\n    var bias = style.weight * (pair.attack - pair.defense);\n    // v329：超激进候选额外做「进攻大师」评估（真实威胁分级 + 引擎主变验证 + 是否远离主战场）\n    var prof = ultra ? aiAttackProfile(board, x, y, aiColor, c.pv || [], c.mate || 0) : null;\n    return {\n      x: x, y: y, win: +c.win.toFixed(4),\n      attack: +pair.attack.toFixed(3), defense: +pair.defense.toFixed(3),\n      attackRaw: attRaw, defenseRaw: defRaw,\n      five: isFive ? 1 : 0,\n      styleScore: prof ? prof.score : 0, tags: prof ? prof.tags : null,\n      pv: (c.pv || []).slice(0, 10),\n      score: +(c.win + bias).toFixed(4), primary: i === 0 || (multi.best && x === multi.best.x && y === multi.best.y)\n    };\n  });\n  if (!results.length) {\n    var fb = multi.best;\n    results = [{ x: fb.x, y: fb.y, win: 0.5, score: 0.5, attack: 0, defense: 0, attackRaw: 0, defenseRaw: 0, five: 0, primary: true }];\n  }\n  var ultraChosen = null;\n  if (ultra) {\n    var byWinAll = results.slice().sort(function (a, b) { return b.win - a.win; });\n    var topWin = byWinAll.length ? byWinAll[0].win : 0;\n    var isAttack = style.mode === 'ultra_attack';\n    // v329：损失预算随局面自适应收紧，绝不允许为了风格把胜率打到崩盘。\n    // 超激进：≤8%（且 ≤ 最优胜率×18%，最低 3%），候选绝对胜率 ≥ max(30%, 最优×78%)。\n    // 超保守沿用 v322：≤10%（且 ≤ 最优胜率×25%，最低 4%），候选绝对胜率 ≥ max(30%, 最优×72%)。\n    var baseBudget = style.lossBudget || (isAttack ? 0.08 : 0.10);\n    var lossBudget = Math.min(baseBudget, Math.max(isAttack ? 0.03 : 0.04, topWin * (isAttack ? 0.18 : 0.25)));\n    var floorWin = Math.max(0.30, topWin * (isAttack ? 0.78 : 0.72));\n    var pool = results.filter(function (r) { return topWin - r.win <= lossBudget && r.win >= floorWin; });\n    if (!pool.length) pool = byWinAll.slice(0, 1);\n    // 战术底线①：能立即成五，任何风格都直接赢。\n    var fiveNow = results.filter(function (r) { return r.five; });\n    if (fiveNow.length) {\n      fiveNow.sort(function (a, b) { return b.win - a.win; });\n      ultraChosen = fiveNow[0];\n    } else {\n      // 战术底线②：对手下一手能成五，先堵住，绝不为风格把棋直接送输。\n      var threats = Object.create(null), threatCount = 0;\n      for (var ty = 0; ty < AI_N; ty++) for (var tx = 0; tx < AI_N; tx++) {\n        if (aiAt(board, tx, ty) !== 0) continue;\n        var tb = board.slice(); aiPut(tb, tx, ty, 3 - aiColor);\n        if (aiFive(tb, tx, ty, 3 - aiColor)) { threats[tx + ',' + ty] = 1; threatCount++; }\n      }\n      if (threatCount) {\n        var blocks = results.filter(function (r) { return !!threats[r.x + ',' + r.y]; });\n        if (blocks.length) pool = blocks;\n      }\n      if (isAttack) {\n        // v329 超激进「进攻大师」：\n        //   ① 预算池内按 styleScore（真实杀招分级 + 引擎主变验证 + 奇兵加权）选点；\n        //   ② 只有进攻质量分 ≥1800 且比“胜率最高候选”高出 800 分以上才改走，\n        //      否则服从引擎最高胜率——没有真实杀招/先手就绝不乱冲；\n        //   ③ 无后续的废冲四（styleScore ≤ 200）永远压不过引擎一选。\n        var poolByWin = pool.slice().sort(function (a, b) { return b.win - a.win; });\n        var topPool = poolByWin[0];\n        var atkPool = pool.slice().sort(function (a, b) {\n          if ((b.styleScore || 0) !== (a.styleScore || 0)) return (b.styleScore || 0) - (a.styleScore || 0);\n          return b.win - a.win;\n        });\n        var atkBest = atkPool[0];\n        if (atkBest && atkBest === topPool) ultraChosen = topPool;\n        else if (atkBest && (atkBest.styleScore || 0) >= 1800 && (atkBest.styleScore || 0) - (topPool.styleScore || 0) >= 800) ultraChosen = atkBest;\n        else ultraChosen = topPool;\n      } else {\n        // 超保守沿用 v322：有真实封堵价值（defenseRaw ≥ styleMin）就优先补厚防守，否则按胜率优先。\n        var minStyle = style.styleMin || 200;\n        var styleBest = pool.slice().sort(function (a, b) {\n          if (b.defenseRaw !== a.defenseRaw) return b.defenseRaw - a.defenseRaw;\n          return b.win - a.win;\n        })[0];\n        var styleBestVal = styleBest ? styleBest.defenseRaw : 0;\n        if (styleBest && styleBestVal >= minStyle) {\n          ultraChosen = styleBest;\n        } else {\n          var byWinPool = pool.slice().sort(function (a, b) {\n            if (b.win !== a.win) return b.win - a.win;\n            return b.defenseRaw - a.defenseRaw;\n          });\n          ultraChosen = byWinPool[0] || byWinAll[0];\n        }\n      }\n    }\n  }\n  var maxWin = -1;\n  for (var r0 = 0; r0 < results.length; r0++) maxWin = Math.max(maxWin, results[r0].win);\n  var eligible = results.filter(function (r) { return maxWin - r.win <= style.tolerance; });\n  if (!eligible.length) eligible = results;\n  eligible.sort(function (a, b) {\n    if (a.primary !== b.primary) return a.primary ? -1 : 1;\n    if (b.win !== a.win) return b.win - a.win;\n    return b.score - a.score;\n  });\n  var chosen = ultraChosen;\n  if (!chosen) chosen = eligible[0];\n  // 【人机降档 2500 / 2800】引擎仍是满强度 Rapfi，只在 multiPV 真实候选里做「有限损失」取舍：\n  // 以 slipRate 概率改走胜率损失 ≤ slipLoss 的次优候选；损失超过 slipLoss 的候选一律不选。\n  // 超保守/超激进档位本身已是完整风格取舍，不再叠加 slip 随机，避免把风格特色冲掉。\n  if (!ultra && opts.slipRate > 0 && Math.random() < opts.slipRate) {\n    var byWin = results.slice().sort(function (a, b) { return b.win - a.win; });\n    var bestRes = byWin[0];\n    var slipAlts = byWin.slice(1).filter(function (r) { return bestRes.win - r.win <= opts.slipLoss; });\n    if (slipAlts.length) chosen = slipAlts[Math.floor(Math.random() * slipAlts.length)];\n  }\n  self.postMessage({\n    evt: 'ai-done', token: token, move: { x: chosen.x, y: chosen.y },\n    win: chosen.win, score: chosen.score, style: styleKey,\n    primary: multi.best, candidates: results, complexity: obvious.label, budgetMs: formalBudget,\n    eval: multi.eval, nodes: multi.nodes, depth: multi.depth,\n    seldepth: multi.seldepth, nps: multi.nps, watchdog: multi.watchdog,\n    elapsed: Date.now() - started\n  });\n}\n\n// 开局指南没有记载这一分支的 a 打点时，用引擎自己在同一搜索深度上\n// 给出真正的候选点；绝不拿天元周围的随机空点冒充定式候选。\nvar AI_TRANSFORMS = [\n  function (x, y) { return [x, y]; },\n  function (x, y) { return [y, 14 - x]; },\n  function (x, y) { return [14 - x, 14 - y]; },\n  function (x, y) { return [14 - y, x]; },\n  function (x, y) { return [14 - x, y]; },\n  function (x, y) { return [x, 14 - y]; },\n  function (x, y) { return [y, x]; },\n  function (x, y) { return [14 - y, 14 - x]; }\n];\nfunction aiPointSignature(board, x, y, color) {\n  var b = board.slice();\n  b[y * AI_N + x] = color;\n  var best = '';\n  for (var t = 0; t < AI_TRANSFORMS.length; t++) {\n    var s = '';\n    for (var yy = 0; yy < AI_N; yy++) for (var xx = 0; xx < AI_N; xx++) {\n      var p = AI_TRANSFORMS[t](xx, yy), v = b[p[1] * AI_N + p[0]];\n      s += v === 1 ? '1' : (v === 2 ? '2' : '.');\n    }\n    if (!best || s < best) best = s;\n  }\n  return best;\n}\nasync function aiCandidateSearch(token, moves, budgetMs, ruleId, rawOptions, count, aiColor, banned, watchdogMs) {\n  if (!booted) { self.postMessage({ evt: 'ai-candidates-fail', token: token, message: '引擎尚未就绪' }); return; }\n  if (token !== scanToken) return;\n  var opts = applySetup(ruleId, rawOptions, rawOptions && rawOptions.reset) || normalizeOptions(rawOptions);\n  // v315：时间限制由 aiSearchMulti -> applyLimits -> applyTimeControl 统一下发，不再手写 TIMEOUT_MATCH 6000000。\n  var board = aiBoardFromMoves(moves);\n  var ban = Object.create(null);\n  for (var i = 0; i < (banned || []).length; i++) ban[banned[i].x + ',' + banned[i].y] = 1;\n  var res;\n  try {\n    res = await aiSearchMulti(moves, budgetMs, Math.max(count * 2, 8), opts, watchdogMs);\n  } catch (e) {\n    self.postMessage({ evt: 'ai-candidates-fail', token: token, message: '候选搜索失败' });\n    return;\n  }\n  if (token !== scanToken) return;\n  var seen = Object.create(null), out = [];\n  var raw = (res.cands || []).slice().sort(function (a, b) {\n    var wa = a.win === null || a.win === undefined ? -1 : a.win;\n    var wb = b.win === null || b.win === undefined ? -1 : b.win;\n    return wb - wa;\n  });\n  if (res.best && !raw.some(function (c) { return c.best && c.best.x === res.best.x && c.best.y === res.best.y; })) {\n    raw.unshift({ best: res.best, win: res.win });\n  }\n  for (var k = 0; k < raw.length && out.length < count; k++) {\n    var c = raw[k];\n    if (!c || !c.best) continue;\n    var x = c.best.x, y = c.best.y, key = x + ',' + y;\n    if (ban[key] || seen[key] || aiAt(board, x, y) !== 0) continue;\n    // 引擎在连珠规则下不会输出黑方禁手点；这里再做一次对称去重。\n    var sig = aiPointSignature(board, x, y, aiColor === 2 ? 2 : 1);\n    if (seen['sig' + sig]) continue;\n    seen[key] = 1; seen['sig' + sig] = 1;\n    out.push({ x: x, y: y, win: c.win === null || c.win === undefined ? null : +c.win.toFixed(4) });\n  }\n  if (out.length < count) {\n    var extra = aiCandidates(board, moves, aiColor, res.best, banned || [], count);\n    for (var j = 0; j < extra.length && out.length < count; j++) {\n      var e = extra[j], ek = e.x + ',' + e.y;\n      if (ban[ek] || seen[ek] || aiAt(board, e.x, e.y) !== 0) continue;\n      var es = aiPointSignature(board, e.x, e.y, aiColor === 2 ? 2 : 1);\n      if (seen['sig' + es]) continue;\n      seen[ek] = 1; seen['sig' + es] = 1;\n      out.push({ x: e.x, y: e.y, win: null });\n    }\n  }\n  if (!out.length) { self.postMessage({ evt: 'ai-candidates-fail', token: token, message: '引擎未返回可用候选' }); return; }\n  self.postMessage({ evt: 'ai-candidates-done', token: token, points: out, eval: res.eval, nodes: res.nodes, depth: res.depth });\n}\n\n// 规则终局：统计落子方向的连续同色子数；连珠黑方长连不算胜（由主线程按禁手判负）。\nfunction countDirection(board, x, y, color, dx, dy) {\n  var n = 1, k = 1;\n  while (true) {\n    var nx = x + dx * k, ny = y + dy * k;\n    if (nx < 0 || ny < 0 || nx >= 15 || ny >= 15 || board[ny * 15 + nx] !== color) break;\n    n++; k++;\n  }\n  k = 1;\n  while (true) {\n    var px = x - dx * k, py = y - dy * k;\n    if (px < 0 || py < 0 || px >= 15 || py >= 15 || board[py * 15 + px] !== color) break;\n    n++; k++;\n  }\n  return n;\n}\n// v19 审计修复：与主线程 gomoku.js winResult 完全同一口径，杜绝 Swap2/标准规则\n// 「长连不胜」被误判成胜利。Rapfi 规则号：0 自由 / 1 Swap2 长连不胜 / 4 连珠黑禁手 / 5 自由一手交换。\n//   - freestyle(0) / oneswap(5)：黑白长连都算胜；\n//   - swap2(1)：黑白都必须恰好五；\n//   - renju(4)：黑恰好五（长连是禁手，由主线程判负），白长连可胜。\n// 注意：这只是 worker 提前停搜的近似；最终权威仍是主线程 G.winResult + forbiddenMove，\n// 由主线程通过 options.authoritativeTerminal 下发，worker 一旦收到就以其为准。\nfunction makesFive(board, x, y, color, ruleId) {\n  var rid = Number(ruleId);\n  var exactOnly = (rid === 1) || (rid !== 0 && rid !== 5 && color === 1);\n  var dirs = [[1, 0], [0, 1], [1, 1], [1, -1]];\n  for (var d = 0; d < dirs.length; d++) {\n    var n = countDirection(board, x, y, color, dirs[d][0], dirs[d][1]);\n    if (exactOnly ? n === 5 : n >= 5) return true;\n  }\n  return false;\n}\n\nasync function scan(token, moves, budgetMs, ruleId, skipOpening, rawOptions, startPly, watchdogMs, endPly, shard, shardCount) {\n  if (!booted) { self.postMessage({ evt: 'scanfail', token: token, message: '引擎尚未就绪' }); return; }\n  if (token !== scanToken) return;\n  lastHashAllocKb = 0;\n  var requested = normalizeOptions(rawOptions);\n  // 节点预算来自档位配置；只有纯节点档的 0 才回退到按局时换算。\n  // 复盘·最强的自定义秒数走纯时间截止，节点必须保持 0（不限），否则强机会在\n  // 2M 节点处约 2 秒提前结束，用户设定的 30 秒根本跑不满。\n  var fixedNodes = requested.nodesCap > 0\n    ? requested.nodesCap\n    : (requested.cutoff === 'nodes' ? Math.max(20000, Math.round(budgetMs * 50)) : 0);\n  var safetyMs = clampInt(watchdogMs, 500, 1800000, Math.max(1200, Math.round(budgetMs * 1.5)));\n  var fullBudgetMs = requested.cutoff === 'nodes' ? 0 : (requested.movetimeMs || budgetMs || 0);\n  var waitFullBudget = fullBudgetMs > 0;\n  var scanOptions = {\n    caution: requested.caution, threads: requested.threads, hashMb: requested.hashMb,\n    cutoff: requested.cutoff, nodesCap: fixedNodes, movetimeMs: requested.movetimeMs,\n    ttClear: requested.ttClear, watchdogMs: safetyMs, strength: requested.strength,\n    deepAnalysis: requested.deepAnalysis\n  };\n  var deterministic = requested.cutoff === 'nodes' && requested.threads === 1\n    && requested.ttClear === 'move' && fixedNodes > 0;\n  var watchdogHits = 0;\n  // 分片模式（显式 endPly）里每个 worker 虽是新实例，但 boot 时按 ruleId=1 做过 setup；\n  // 强制重置保证规则/哈希按本片参数生效，绝不继承 boot 的口径。\n  var hasEndPly = endPly !== undefined && endPly !== null && Number(endPly) > 0;\n  var isShard = hasEndPly;\n  applySetup(ruleId, scanOptions, isShard || clampInt(startPly, 1, moves.length, 1) <= 1);\n  // 只有连珠规则（Rapfi ruleId=4）才跳过开局前 5 手的胜率统计\n  var skip = !!skipOpening && Number(ruleId) === 4;\n  var rows = [];\n  var total = moves.length;\n  // v319：删除「判出必胜/必败或和棋后自动切 150ms/30K 节点收尾」的 fastMode。\n  // 30 秒档下后盘只剩浅层搜索，杀棋会被浅评反复翻转，是「后盘完全乱分析」的主因。\n  var boardArr = new Array(225).fill(0);\n  var terminalPly = 0, terminalWinner = null;\n  // ★ v19：权威终局由主线程用 G.winResult + forbiddenMove 判定后下发（options.authoritativeTerminal）。\n  // worker 自带的 makesFive 只是近似，无法识别禁手/长连不胜；一旦主线程给了权威终局，\n  // 就完全以其为准并从该手起停止搜索，杜绝「三三禁手后继续搜索、胜率曲线混入非法局面」。\n  var authTerminal = rawOptions && rawOptions.authoritativeTerminal;\n  if (authTerminal && Number(authTerminal.ply) > 0 && Number(authTerminal.ply) <= total) {\n    terminalPly = Number(authTerminal.ply);\n    terminalWinner = authTerminal.winner || '规则终局';\n  }\n  // 断点续算：主线程保留已完成的手，只把未完成区间交给 worker。\n  // 这里先把已完成的手摆回内部棋盘；没有权威终局时才用 makesFive 兜底检测。\n  var begin = clampInt(startPly, 1, total, 1);\n  // 多 Worker 分片：只算 [begin, finish]，缺省仍到末尾（单线程/断点续算路径完全不变）。\n  // 单 worker 整局扫描不会传 endPly（handleMessage 会归一到 0），\n  // 旧写法把 0 当成合法数字 clamp 成 begin，导致每次只扫到起始手：\n  // 连珠前 5 手被跳过时整局 0 手真实引擎计算，0.1 秒就“完成”。\n  var finish = hasEndPly ? clampInt(endPly, begin, total, total) : total;\n  for (var p = 1; p < begin; p++) {\n    var pm = moves[p - 1], pc = colorOfPly(p);\n    boardArr[pm.y * 15 + pm.x] = pc;\n    if (!authTerminal && !terminalPly && makesFive(boardArr, pm.x, pm.y, pc, Number(ruleId))) {\n      terminalPly = p;\n      terminalWinner = pc === 1 ? '黑胜' : '白胜';\n    }\n  }\n  // v315：每手时间限制统一由 applyLimits -> applyTimeControl 下发（TIMEOUT_MATCH 0 + Turn-only），\n  // 不再手写 TIMEOUT_MATCH 6000000（绕过缓存会污染后续拆棋无限分析）；单手卡死仍由主线程 watchdog 兜底。\n  for (var i = begin; i <= finish; i++) {\n    if (token !== scanToken) return;\n    // 连珠定式前 5 手不进入胜率统计，也不浪费引擎时间逐手搜索。\n    // 直接生成占位行让主线程立即摆出棋盘，并从第 6 手开始真正的洞察。\n    if (skip && i <= 4) {\n      var openingRow = {\n        ply: i,\n        color: colorOfPly(i),\n        side: (i % 2 === 0) ? 1 : 2,\n        opening: true,\n        counted: false,\n        blackWin: null,\n        sideWin: null,\n        eval: '',\n        score: null,\n        mate: null,\n        depth: 0,\n        nodes: 0,\n        pv: [],\n        best: null,\n        protocolVersion: 4,\n        diag: { board: '连珠定式前 4 手，已直接摆出', raw: [] }\n      };\n      rows.push(openingRow);\n      self.postMessage({ evt: 'scan-progress', token: token, done: i, total: total, row: openingRow, opening: true });\n      continue;\n    }\n    var mvNow = moves[i - 1], colorNow = colorOfPly(i);\n    boardArr[mvNow.y * 15 + mvNow.x] = colorNow;\n    if (!authTerminal && !terminalPly && makesFive(boardArr, mvNow.x, mvNow.y, colorNow, Number(ruleId))) {\n      terminalPly = i;\n      terminalWinner = colorNow === 1 ? '黑胜' : '白胜';\n    }\n    // 注意：terminalPly 表示「终局发生在第几手」，只要它还没到，本手仍要正常搜索。\n    // 旧实现写成 if (terminalPly)，从第 1 手起就被当成终局后手，整局 0 次引擎计算。\n    if (terminalPly && i >= terminalPly) {\n      var terminalRow = {\n        ply: i,\n        color: colorOfPly(i),\n        side: (i % 2 === 0) ? 1 : 2,\n        opening: false,\n        counted: false,\n        terminal: terminalPly === i,\n        postTerminal: terminalPly < i,\n        winner: terminalPly === i ? terminalWinner : null,\n        blackWin: null,\n        sideWin: null,\n        eval: '',\n        score: null,\n        mate: null,\n        depth: 0,\n        nodes: 0,\n        pv: [],\n        best: null,\n        protocolVersion: 4,\n        diag: { board: '规则终局' + (terminalPly === i ? '（' + terminalWinner + '）' : '后手数'), raw: [] }\n      };\n      rows.push(terminalRow);\n      self.postMessage({ evt: 'scan-progress', token: token, done: i, total: total, row: terminalRow, terminal: terminalPly === i });\n      continue;\n    }\n    // v319：上一手若被 STOP 截断仍忙，先等空闲再清缓冲，避免残留块污染本手。\n    if (engineBusy) {\n      try { cmd('STOP'); } catch (eIdle0) {}\n      await waitEngineIdle(1500);\n      if (token !== scanToken) return;\n    }\n    clearLines();\n    var moveOpts = scanOptions;\n    // 可复现档每手清哈希；复盘最强/快速预览整局保留置换表以多换 1–2 层深度。\n    if (moveOpts.ttClear === 'move') cmd('YXHASHCLEAR');\n    applyLimits(moveOpts);\n    // 评级必须用「落子前同一轮搜索」的候选胜率。旧实现只取单 best，\n    // 再把上一手行胜率当一选、下一手行胜率当实战，跨局面重新搜索会把\n    // 引擎推荐手自己判成 100% 损失（报告里第 28/29/32/38/39 手）。\n    var board = buildYxboard(moves.slice(0, i));\n    cmd(board);\n    cmd('YXNBEST 8');\n    var moveFullBudget = moveOpts.cutoff === 'nodes' ? 0 : (moveOpts.movetimeMs || fullBudgetMs || 0);\n    var moveWaitFull = moveFullBudget > 0;\n    var moveWatchdog = safetyMs;\n    var moveTimeout = moveWaitFull\n      ? (fullBudgetMs + 800)\n      : (moveWatchdog + 1200);\n    var best = await waitForMove(moveTimeout, true, moveWatchdog, moveWaitFull);\n    if (token !== scanToken) return;\n    // v319：超时/看门狗发出 STOP 后，等引擎空闲并把 STOP 后的最终输出纳入本手评估，\n    // 防止上一搜索尾块留到下一手才被解析。\n    if (engineBusy) {\n      try { cmd('STOP'); } catch (eIdle1) {}\n      await waitEngineIdle(1500);\n      if (token !== scanToken) return;\n    }\n    // ★ v19：正常的时间档到期、看门狗安全截断是两件事。waitForMove 现在只在\n    // 真正的安全计时器触发时才置 lastWatchdogFired；这里保留计数用于状态欄说明。\n    if (lastWatchdogFired) watchdogHits++;\n    // 每个候选的 win 都是本局面行棋方视角、同一轮同一深度，可直接互相比。\n    // 候选对象整份携带自己的 eval/score/mate/depth/seldepth/nodes/nps/pv。\n    var parsedCands = parseMultiPV();\n    var scanCands = parsedCands.filter(function (c) { return c && c.best && c.win !== null; })\n      .map(function (c) {\n        return { idx: c.idx, x: c.best.x, y: c.best.y, win: c.win, pv: c.pv || [],\n          eval: c.eval || '', score: c.score, mate: c.mate,\n          depth: c.depth || 0, seldepth: c.seldepth || 0, nodes: c.nodes || 0, nps: c.nps || 0 };\n      });\n\n    // 诊断：收集本手 BOARD 命令与原始评估输出，供页面排查\"引擎看到的局面\"。\n    var diagBlock = currentBlock();\n    var diag = {\n      board: board.slice(0, 120) + (board.length > 120 ? '…' : ''),\n      raw: lines.slice(-8)\n    };\n    // v319：节点/速度取引擎全局统计（INFO TOTALNODES / TOTALTIME / SPEED）。\n    // 旧实现取 INFO NODES，它是单个 multiPV 候选子树的节点数（常仅几百~两万），\n    // 造成「速度 838K/s、节点 18K」「很多手只有十几节点」的假数据。\n    var globalNodes = parseInt(lastInfo('TOTALNODES'), 10);\n    if (!isFinite(globalNodes) || globalNodes < 0) globalNodes = 0;\n    var globalTime = parseInt(lastInfo('TOTALTIME'), 10);\n    if (!isFinite(globalTime) || globalTime < 0) globalTime = 0;\n    var globalSpeed = parseInt(lastInfo('SPEED'), 10);\n    if (!isFinite(globalSpeed) || globalSpeed < 0) globalSpeed = 0;\n\n    // ★★ v19 核心：best / win / eval / depth / nodes / pv 全部来自同一主候选。\n    // 旧实现把「独立 best 坐标 + 最后 PV 块的 WINRATE + idx0 的 pv」拼在一起，\n    // 三者可能属于不同候选，导致「H7 一选却配 I7 的 PV、胜率还对不上」。\n    // 兜底：引擎没给 multiPV（如某些定式局面）时，才回退到 currentBlock 聚合值。\n    var primary = pickPrimaryCandidate(parsedCands, best);\n    var block = currentBlock();\n    var rawWin, evalText, evalScore, evalMate, depth, seldepth, nodes, nps, pv, primarySource;\n    if (primary) {\n      rawWin = primary.win;\n      evalText = primary.eval || '';\n      evalScore = primary.score;\n      evalMate = primary.mate;\n      depth = primary.depth || 0;\n      seldepth = primary.seldepth || 0;\n      nodes = primary.nodes || 0;\n      nps = primary.nps || 0;\n      pv = (primary.pv || []).slice();\n      best = primary.best; // 独立坐标行与候选一致，显式收敛到主候选，确保 row.best === row.pv[0]\n      primarySource = 'multipv';\n    } else {\n      var winText = blockInfo('WINRATE', block);\n      rawWin = parseFloat(winText);\n      evalText = blockInfo('EVAL', block) || '';\n      evalScore = null; evalMate = null;\n      var em = /^([+-]?)M(\\d+)$/.exec(evalText.replace(/\\s/g, ''));\n      if (em) evalMate = (em[1] === '-' ? -1 : 1) * parseInt(em[2], 10);\n      else { var evNum = parseFloat(evalText); if (isFinite(evNum)) evalScore = evNum; }\n      depth = parseInt(blockInfo('DEPTH', block), 10) || 0;\n      seldepth = parseInt(blockInfo('SELDEPTH', block), 10) || 0;\n      nodes = parseInt(blockInfo('TOTALNODES', block) || blockInfo('NODES', block), 10) || 0;\n      nps = parseInt(blockInfo('SPEED', block), 10) || 0;\n      pv = [];\n      var pvText = blockInfo('BESTLINE', block) || '';\n      var re0 = /(\\d+),(\\d+)/g, mm0;\n      while ((mm0 = re0.exec(pvText)) !== null) pv.push({ x: parseInt(mm0[2], 10), y: parseInt(mm0[1], 10) }); // C4 swap\n      if (!best && pv.length) best = pv[0];\n      primarySource = 'block';\n    }\n    var hasWin = isFinite(rawWin);\n    // ★ v22：胜率的唯一来源是本轮 WINRATE（hasWin），EVAL 只是给人看的分数文本。\n    // 旧写法 hasEvalData = hasWin && (evalText !== '') 会在引擎给出 WINRATE、\n    // 但 EVAL 行缺失或被 parseMultiPV 分到别的迭代块时，把 blackWin/sideWin 全置 null，\n    // 用户看到的就是「胜率一出来又没了 / 逐手全 —」。waitForMove 已用 hasCompleteSearch\n    // 保证结算时搜索完整，无需再用 EVAL 文本当有效性门槛；拿不到 WINRATE 仍保持 null，\n    // 绝不伪造 50%。\n    var hasEvalData = hasWin;\n    if (!hasWin) rawWin = 0.5;\n    var hashMb = lastHashAllocKb ? Math.round(lastHashAllocKb / 1024) : scanOptions.hashMb;\n    // 主候选一致性硬约束（审计要求）：primary.pv[0] 必须等于 best；\n    // 若候选给了 PV 但首点与 best 冲突，以主候选为准覆盖 best，绝不各取一份。\n    if (primary && pv.length) best = pv[0];\n\n    // ★ 视角换算（实测确认）：Rapfi 的 INFO WINRATE 是「当前行棋方视角」。\n    //   证据：黑先手交替落子的均势局面，走完奇数手(轮白)时 WINRATE≈0.05、\n    //   走完偶数手(轮黑)时 WINRATE≈0.96 —— 原始值随行棋方翻转。\n    //   若直接把 rawWin 当黑方胜率透传，黑方曲线就会变成 5%→96%→6%→100% 的锯齿。\n    //   注意：EVAL/score/mate 沿用原有口径供评级事件层使用，此处不改动。\n    //   正确做法：rawWin 是行棋方胜率(sideWin)，黑方胜率需按行棋方是否黑来换算。\n    var sideToMove = (i % 2 === 0) ? 1 : 2; // 走完 i 手后，轮到黑(1)或白(2)\n    var sideWin = Math.max(0, Math.min(1, rawWin));\n    var blackWin = (sideToMove === 1) ? sideWin : 1 - sideWin;\n    var opening = skip && i <= 5;\n    // v87：第 5 手仍需保持 opening（定式占位、不计分、不显示胜率），但必须保留真实\n    // 引擎评估与候选，供主线程用它评估第 6 手（落子前局面）并计入开局阶段。\n    var openingPlaceholder = opening && i < 5;\n\n    var displayNodes = globalNodes > 0 ? globalNodes : (nodes || 0);\n    var displaySpeed = globalSpeed > 0 ? globalSpeed : (globalNodes > 0 && globalTime > 0 ? Math.round(globalNodes / globalTime * 1000) : (nps || 0));\n    rows.push({\n      ply: i,\n      color: colorOfPly(i),\n      side: sideToMove,\n      opening: opening,\n      counted: !opening,\n      blackWin: (!hasEvalData || openingPlaceholder) ? null : +blackWin.toFixed(4),\n      sideWin: (!hasEvalData || openingPlaceholder) ? null : +sideWin.toFixed(4),\n      eval: evalText,\n      score: evalScore,\n      mate: evalMate,\n      depth: depth,\n      seldepth: seldepth,\n      nodes: displayNodes,\n      nps: displaySpeed,\n      timeMs: globalTime || 0,\n      candidateNodes: nodes || 0,\n      hashMb: hashMb,\n      watchdog: lastWatchdogFired,\n      primarySource: primarySource,\n      pv: pv,\n      cands: scanCands,\n      best: best,\n      protocolVersion: 4,\n      diag: diag\n    });\n    self.postMessage({ evt: 'scan-progress', token: token, done: i, total: total, row: rows[rows.length - 1] });\n    // v319：不再因单行接近 0%/100% 就自动降档；剩余手数一律按用户设定预算完整搜索。\n  }\n  self.postMessage({ evt: 'scan-done', token: token, rows: rows, skipOpening: skip, protocolVersion: 4,\n    startPly: begin, endPly: finish, shard: shard || 0, shardCount: shardCount || 1,\n    deterministic: deterministic, threads: scanOptions.threads,\n    cutoff: scanOptions.cutoff, movetimeMs: scanOptions.movetimeMs,\n    nodesCap: fixedNodes, watchdogHits: watchdogHits,\n    terminalPly: terminalPly, terminalWinner: terminalWinner,\n    hashAllocMb: lastHashAllocKb ? Math.round(lastHashAllocKb / 1024) : 0 });\n}\n\n// 把 worker 内部异常转成消息发回主线程：过去任何未捕获异常都会让 worker 静默死掉，\n// 主线程只看到「进度 0/N 卡住」或「分析线程发生错误」，完全定位不到根因。\nfunction reportFault(evt, token, err) {\n  var detail = '';\n  try { detail = String((err && (err.stack || err.message)) || err || '未知错误'); }\n  catch (e) { detail = '未知错误'; }\n  self.postMessage({ evt: evt, token: token, message: detail.slice(0, 800) });\n}\nfunction qjWorkerMessage(e) {\n  var msg = e.data || {};\n  // ★ 根因修复：真实 Worker 中 self.onmessage 与 addEventListener('message') 是\n  // 同一目标上的两个监听器，同一条消息会分别触发一次（同一个 MessageEvent 实例）。\n  // 不去重就会把每条命令执行两遍：scan 变成两轮并发搜索，第二轮拿不到 WINRATE，\n  // 于是每手「先出胜率 1 秒内又被空壳行覆盖」，最后 scan-done 也可能用空 rows 覆盖全部结果。\n  if (qjHandledEvents && e && typeof e === 'object') {\n    if (qjHandledEvents.has(e)) return;\n    qjHandledEvents.add(e);\n  }\n  // pthread 引擎会接管 self.onmessage 处理 zb:* 消息；我们的业务命令走\n  // addEventListener 注册的独立监听器，两者互不覆盖。\n  try { handleMessage(msg); }\n  catch (err) { reportFault('workerfault', msg && msg.token, err); }\n}\nif (typeof self.addEventListener === 'function') self.addEventListener('message', qjWorkerMessage);\n// 测试与旧环境仍直接调用 self.onmessage；引擎导入后它会换成 pthread 处理器。\nself.onmessage = qjWorkerMessage;\nfunction handleMessage(msg) {\n  if (msg.cmd === 'boot') { boot(msg); return; }\n  if (msg.cmd === 'scan') {\n    var scanKey = String(msg.token || 0) + '|' + clampInt(msg.startPly, 1, (msg.moves || []).length, 1) + '|' + (msg.shard || 0);\n    if (scanInflightKey === scanKey) return;\n    scanInflightKey = scanKey;\n    var myToken = msg.token || (++scanToken);\n    var budget = clampInt(msg.budgetMs, 100, 600000, 5000);\n    var rule = msg.ruleId === undefined || msg.ruleId === null ? 0 : Number(msg.ruleId);\n    runBusinessWhenIdle(function () {\n      bizInflight++;\n      scanToken = myToken;\n      Promise.resolve(scan(myToken, msg.moves || [], budget, rule, !!msg.skipOpening, msg.options,\n        clampInt(msg.startPly, 1, (msg.moves || []).length, 1), clampInt(msg.watchdogMs, 500, 1800000, 15000),\n        msg.endPly == null ? null : Number(msg.endPly), Number(msg.shard) || 0, Number(msg.shardCount) || 1))\n        .catch(function (err) { reportFault('scanfault', myToken, err); })\n        .then(function () {\n          bizInflight = Math.max(0, bizInflight - 1);\n          if (scanInflightKey === scanKey) scanInflightKey = '';\n        });\n    });\n    return;\n  }\n  if (msg.cmd === 'ai' && (msg.purpose === 'puzzle-opponent' || msg.purpose === 'puzzle-hint')) {\n    runBusinessWhenIdle(function () {\n      bizInflight++;\n      Promise.resolve(puzzleReply(msg.token, msg.moves || [], msg.aiColor, msg.banned || [], msg.ruleId, msg.budgetMs))\n        .catch(function (err) { reportFault('puzzlefault', msg.token, err); })\n        .then(function () { bizInflight = Math.max(0, bizInflight - 1); });\n    });\n    return;\n  }\n  if (msg.cmd === 'ai') {\n    var AIbudget = clampInt(msg.budgetMs, 200, 20000, 1500);\n    var AIrule = msg.ruleId === undefined || msg.ruleId === null ? 0 : Number(msg.ruleId);\n    runBusinessWhenIdle(function () {\n      bizInflight++;\n      var ait = msg.token || (++scanToken);\n      scanToken = ait;\n      Promise.resolve(aiMove(ait, msg.moves || [], AIbudget, AIrule, msg.options, msg.style, msg.aiColor,\n        msg.banned || [], clampInt(msg.candCount, 1, 10, 5), clampInt(msg.watchdogMs, 500, 1800000, 15000)))\n        .catch(function (err) { reportFault('aifault', ait, err); })\n        .then(function () { bizInflight = Math.max(0, bizInflight - 1); });\n    });\n    return;\n  }\n  if (msg.cmd === 'ai-candidates') {\n    var Cbudget = clampInt(msg.budgetMs, 400, 20000, 1600);\n    var Crule = msg.ruleId === undefined || msg.ruleId === null ? 0 : Number(msg.ruleId);\n    runBusinessWhenIdle(function () {\n      bizInflight++;\n      var ct = msg.token || (++scanToken);\n      scanToken = ct;\n      Promise.resolve(aiCandidateSearch(ct, msg.moves || [], Cbudget, Crule, msg.options,\n        clampInt(msg.count, 1, 30, 2), msg.aiColor, msg.banned || [],\n        clampInt(msg.watchdogMs, 500, 1800000, 15000)))\n        .catch(function (err) { reportFault('candidatesfault', ct, err); })\n        .then(function () { bizInflight = Math.max(0, bizInflight - 1); });\n    });\n    return;\n  }\n  if (msg.cmd === 'analyze') { analyzeStart(msg); return; }\n  if (msg.cmd === 'analyze-stop') { analyzeStop(msg); return; }\n  if (msg.cmd === 'analyze-scan') { analyzeScan(msg); return; }\n  if (msg.cmd === 'halt') {\n    if (scanJob && !scanJob.done) cancelScanJob();\n    anClearPending();\n    anCancelAndCloseSession(false);\n    scanToken++;\n    scanInflightKey = '';\n    if (ENGINE_MULTI && engineBusy) anRequestIdle(1500);\n    else { anEngineDirty = false; engineBusy = false; try { cmd('STOP'); } catch (e) {} }\n    return;\n  }\n}\n} // end of non-pthread controller branch\n";
window.__QJ_WORKER_EMBED_VERSION__ = 103;
window.__QJ_ENGINE_SRCS__ = {
  "rapfi-single-044-simd128.js": "\r\nvar Rapfi = (() => {\r\n  var _scriptName = typeof document != 'undefined' ? document.currentScript?.src : undefined;\r\n  if (typeof __filename != 'undefined') _scriptName = _scriptName || __filename;\r\n  return (\r\nfunction(moduleArg = {}) {\r\n  var moduleRtn;\r\n\r\nvar h=moduleArg,aa,ba,ca=new Promise((a,b)=>{aa=a;ba=b}),da=\"object\"==typeof window,ea=\"undefined\"!=typeof WorkerGlobalScope,fa=\"object\"==typeof process&&\"object\"==typeof process.versions&&\"string\"==typeof process.versions.node&&\"renderer\"!=process.type;h.expectedDataFileDownloads??(h.expectedDataFileDownloads=0);h.expectedDataFileDownloads++;\r\n(()=>{var a=\"undefined\"!=typeof ENVIRONMENT_IS_WASM_WORKER&&ENVIRONMENT_IS_WASM_WORKER;if(!(\"undefined\"!=typeof ENVIRONMENT_IS_PTHREAD&&ENVIRONMENT_IS_PTHREAD||a)){var b=\"object\"===typeof process&&\"object\"===typeof process.versions&&\"string\"===typeof process.versions.node;(function(c){function d(m,q,z,A){b?require(\"fs\").readFile(m,(r,t)=>{r?A(r):z(t.buffer)}):(h.dataFileDownloads??(h.dataFileDownloads={}),fetch(m).catch(r=>Promise.reject(Error(`Network Error: ${m}`,{cause:r}))).then(r=>{if(!r.ok)return Promise.reject(Error(`${r.status}: ${r.url}`));\r\nif(!r.body&&r.arrayBuffer)return r.arrayBuffer().then(z);const t=r.body.getReader(),C=()=>t.read().then(J).catch(Q=>Promise.reject(Error(`Unexpected error while handling : ${r.url} ${Q}`,{cause:Q}))),K=[],V=Number(r.headers.get(\"Content-Length\")??q);let ya=0;const J=({done:Q,value:tb})=>{if(Q){var ka=new Uint8Array(K.map(Ua=>Ua.length).reduce((Ua,Gc)=>Ua+Gc,0));Q=0;for(var la of K)ka.set(la,Q),Q+=la.length;z(ka.buffer)}else{K.push(tb);ya+=tb.length;h.dataFileDownloads[m]={loaded:ya,total:V};Q=la=\r\n0;for(ka of Object.values(h.dataFileDownloads))la+=ka.loaded,Q+=ka.total;h.setStatus?.(`Downloading data... (${la}/${Q})`);return C()}};h.setStatus?.(\"Downloading data...\");return C()}))}function e(m){console.error(\"package error:\",m)}function f(m){function q(t,C,K){this.start=t;this.end=C;this.audio=K}function z(t){if(!t)throw\"Loading data file failed.\"+Error().stack;if(t.constructor.name!==ArrayBuffer.name)throw\"bad input to processPackageData\"+Error().stack;t=new Uint8Array(t);q.prototype.rb=t;\r\nt=c.files;for(var C=0;C<t.length;++C)q.prototype.gb[t[C].filename].onload();m.removeRunDependency(\"datafile_rapfi-single-simd128.data\")}q.prototype={gb:{},open:function(t,C){this.name=C;this.gb[C]=this;m.addRunDependency(`fp ${this.name}`)},send:function(){},onload:function(){this.qb(this.rb.subarray(this.start,this.end))},qb:function(t){m.FS_createDataFile(this.name,null,t,!0,!0,!0);m.removeRunDependency(`fp ${this.name}`);this.gb[this.name]=null}};for(var A=c.files,r=0;r<A.length;++r)(new q(A[r].start,\r\nA[r].end,A[r].audio||0)).open(\"GET\",A[r].filename);m.addRunDependency(\"datafile_rapfi-single-simd128.data\");m.preloadResults??(m.preloadResults={});m.preloadResults[\"rapfi-single-simd128.data\"]={ac:!1};n?(z(n),n=null):l=z}\"object\"===typeof window?window.encodeURIComponent(window.location.pathname.substring(0,window.location.pathname.lastIndexOf(\"/\"))+\"/\"):\"undefined\"===typeof process&&\"undefined\"!==typeof location&&encodeURIComponent(location.pathname.substring(0,location.pathname.lastIndexOf(\"/\"))+\r\n\"/\");var g=h.locateFile?h.locateFile(\"rapfi-single-simd128.data\",\"\"):\"rapfi-single-simd128.data\",k=c.remote_package_size,l=null,n=h.getPreloadedPackage?h.getPreloadedPackage(g,k):null;n||d(g,k,m=>{l?(l(m),l=null):n=m},e);h.calledRun?f(h):(h.preRun??(h.preRun=[])).push(f)})({files:[{filename:\"/config.toml\",start:0,end:1781},{filename:\"/mix9svqfreestyle_bsmix.bin.lz4\",start:1781,end:10032179},{filename:\"/mix9svqrenju_bs15_black.bin.lz4\",start:10032179,end:20016351},{filename:\"/mix9svqrenju_bs15_white.bin.lz4\",\r\nstart:20016351,end:29861295},{filename:\"/mix9svqstandard_bs15.bin.lz4\",start:29861295,end:40207070},{filename:\"/model260809.bin\",start:40207070,end:40264694}],remote_package_size:40264694})}})();h.sendCommand=h.sendCommand||null;h.terminate=h.terminate||null;h.onReceiveStdout=h.onReceiveStdout||(a=>console.log(a));h.onReceiveStderr=h.onReceiveStderr||(a=>console.error(a));h.onExit=h.onExit||(a=>console.log(\"exited with code \"+a));h.noExitRuntime=!0;h.preRun||(h.preRun=[]);\r\nh.preRun.push(function(){let a=[];var b=\"\",c=0;let d=\"\",e=\"\";const f=h.onReceiveStdout,g=h.onReceiveStderr;ha(function(){return c<b.length?b.charCodeAt(c++):0<a.length?(b=a.shift(),c=0,b.charCodeAt(c++)):null},function(l){l&&10!=l?d+=String.fromCharCode(l):(f(d),d=\"\")},function(l){l&&10!=l?e+=String.fromCharCode(l):(g(e),e=\"\")});const k=h.cwrap(\"gomocupLoopOnce\",\"number\",[]);h.sendCommand=function(l){a.push(l+\"\\n\");k()};h.terminate=function(){h._emscripten_force_exit(0)}});\r\nvar ia=Object.assign({},h),ja=[],ma=\"./this.program\",na=(a,b)=>{throw b;},p=\"\",oa,pa;\r\nif(fa){var fs=require(\"fs\");require(\"path\");p=__dirname+\"/\";pa=a=>{a=qa(a)?new URL(a):a;return fs.readFileSync(a)};oa=async a=>{a=qa(a)?new URL(a):a;return fs.readFileSync(a,void 0)};!h.thisProgram&&1<process.argv.length&&(ma=process.argv[1].replace(/\\\\/g,\"/\"));ja=process.argv.slice(2);na=(a,b)=>{process.exitCode=a;throw b;}}else if(da||ea)ea?p=self.location.href:\"undefined\"!=typeof document&&document.currentScript&&(p=document.currentScript.src),_scriptName&&(p=_scriptName),p.startsWith(\"blob:\")?\r\np=\"\":p=p.substr(0,p.replace(/[?#].*/,\"\").lastIndexOf(\"/\")+1),ea&&(pa=a=>{var b=new XMLHttpRequest;b.open(\"GET\",a,!1);b.responseType=\"arraybuffer\";b.send(null);return new Uint8Array(b.response)}),oa=async a=>{if(qa(a))return new Promise((c,d)=>{var e=new XMLHttpRequest;e.open(\"GET\",a,!0);e.responseType=\"arraybuffer\";e.onload=()=>{200==e.status||0==e.status&&e.response?c(e.response):d(e.status)};e.onerror=d;e.send(null)});var b=await fetch(a,{credentials:\"same-origin\"});if(b.ok)return b.arrayBuffer();\r\nthrow Error(b.status+\" : \"+b.url);};var ra=h.print||console.log.bind(console),sa=h.printErr||console.error.bind(console);Object.assign(h,ia);ia=null;h.arguments&&(ja=h.arguments);h.thisProgram&&(ma=h.thisProgram);var ta=h.wasmBinary,ua,va=!1,wa,u,v,xa,w,x;\r\nfunction za(){var a=ua.buffer;h.HEAP8=u=new Int8Array(a);h.HEAP16=xa=new Int16Array(a);h.HEAPU8=v=new Uint8Array(a);h.HEAPU16=new Uint16Array(a);h.HEAP32=w=new Int32Array(a);h.HEAPU32=x=new Uint32Array(a);h.HEAPF32=new Float32Array(a);h.HEAPF64=new Float64Array(a)}h.wasmMemory?ua=h.wasmMemory:ua=new WebAssembly.Memory({initial:(h.INITIAL_MEMORY||16777216)/65536,maximum:32768});za();var Aa=[],Ba=[],Ca=[],Da=[],Ea=[],Fa=!1;function Ga(){var a=h.preRun.shift();Aa.unshift(a)}var Ha=0,Ia=null;\r\nfunction Ja(){Ha++;h.monitorRunDependencies?.(Ha)}function Ka(){Ha--;h.monitorRunDependencies?.(Ha);if(0==Ha&&Ia){var a=Ia;Ia=null;a()}}function La(a){h.onAbort?.(a);a=\"Aborted(\"+a+\")\";sa(a);va=!0;a=new WebAssembly.RuntimeError(a+\". Build with -sASSERTIONS for more info.\");ba(a);throw a;}var Ma=a=>a.startsWith(\"data:application/octet-stream;base64,\"),qa=a=>a.startsWith(\"file://\"),Na;\r\nasync function Oa(a){if(!ta)try{var b=await oa(a);return new Uint8Array(b)}catch{}if(a==Na&&ta)a=new Uint8Array(ta);else if(pa)a=pa(a);else throw\"both async and sync fetching of the wasm failed\";return a}async function Pa(a,b){try{var c=await Oa(a);return await WebAssembly.instantiate(c,b)}catch(d){sa(`failed to asynchronously prepare wasm: ${d}`),La(d)}}\r\nasync function Qa(a){var b=Na;if(!(ta||\"function\"!=typeof WebAssembly.instantiateStreaming||Ma(b)||qa(b)||fa)&&\"function\"==typeof fetch)try{var c=fetch(b,{credentials:\"same-origin\"});return await WebAssembly.instantiateStreaming(c,a)}catch(d){sa(`wasm streaming compile failed: ${d}`),sa(\"falling back to ArrayBuffer instantiation\")}return Pa(b,a)}var y,B;class Ra{name=\"ExitStatus\";constructor(a){this.message=`Program terminated with exit(${a})`;this.status=a}}\r\nvar Sa=a=>{for(;0<a.length;)a.shift()(h)},Ta=h.noExitRuntime||!1,Va=[],Wa=0,D=0;function Xa(a,b,c){x[a.hb+16>>2]=0;x[a.hb+4>>2]=b;x[a.hb+8>>2]=c}class Ya{constructor(a){this.Cb=a;this.hb=a-24}}\r\nvar ab=a=>{var b=D;if(!b)return Za(0),0;var c=new Ya(b);x[c.hb+16>>2]=b;var d=x[c.hb+4>>2];if(!d)return Za(0),b;for(var e of a){if(0===e||e===d)break;if($a(e,d,c.hb+16))return Za(e),b}Za(d);return b},E=()=>{var a=w[+bb>>2];bb+=4;return a},cb=(a,b)=>{for(var c=0,d=a.length-1;0<=d;d--){var e=a[d];\".\"===e?a.splice(d,1):\"..\"===e?(a.splice(d,1),c++):c&&(a.splice(d,1),c--)}if(b)for(;c;c--)a.unshift(\"..\");return a},db=a=>{var b=\"/\"===a.charAt(0),c=\"/\"===a.substr(-1);(a=cb(a.split(\"/\").filter(d=>!!d),!b).join(\"/\"))||\r\nb||(a=\".\");a&&c&&(a+=\"/\");return(b?\"/\":\"\")+a},eb=a=>{var b=/^(\\/?|)([\\s\\S]*?)((?:\\.{1,2}|[^\\/]+?|)(\\.[^.\\/]*|))(?:[\\/]*)$/.exec(a).slice(1);a=b[0];b=b[1];if(!a&&!b)return\".\";b&&=b.substr(0,b.length-1);return a+b},fb=a=>{if(\"/\"===a)return\"/\";a=db(a);a=a.replace(/\\/$/,\"\");var b=a.lastIndexOf(\"/\");return-1===b?a:a.substr(b+1)},gb=()=>{if(\"object\"==typeof crypto&&\"function\"==typeof crypto.getRandomValues)return c=>crypto.getRandomValues(c);if(fa)try{var a=require(\"crypto\");if(a.randomFillSync)return c=>\r\na.randomFillSync(c);var b=a.randomBytes;return c=>(c.set(b(c.byteLength)),c)}catch(c){}La(\"initRandomDevice\")},hb=a=>(hb=gb())(a),ib=(...a)=>{for(var b=\"\",c=!1,d=a.length-1;-1<=d&&!c;d--){c=0<=d?a[d]:\"/\";if(\"string\"!=typeof c)throw new TypeError(\"Arguments to path.resolve must be strings\");if(!c)return\"\";b=c+\"/\"+b;c=\"/\"===c.charAt(0)}b=cb(b.split(\"/\").filter(e=>!!e),!c).join(\"/\");return(c?\"/\":\"\")+b||\".\"},jb=(a,b)=>{function c(g){for(var k=0;k<g.length&&\"\"===g[k];k++);for(var l=g.length-1;0<=l&&\"\"===\r\ng[l];l--);return k>l?[]:g.slice(k,l-k+1)}a=ib(a).substr(1);b=ib(b).substr(1);a=c(a.split(\"/\"));b=c(b.split(\"/\"));for(var d=Math.min(a.length,b.length),e=d,f=0;f<d;f++)if(a[f]!==b[f]){e=f;break}d=[];for(f=e;f<a.length;f++)d.push(\"..\");d=d.concat(b.slice(e));return d.join(\"/\")},kb=\"undefined\"!=typeof TextDecoder?new TextDecoder:void 0,F=(a,b=0)=>{for(var c=b+NaN,d=b;a[d]&&!(d>=c);)++d;if(16<d-b&&a.buffer&&kb)return kb.decode(a.subarray(b,d));for(c=\"\";b<d;){var e=a[b++];if(e&128){var f=a[b++]&63;if(192==\r\n(e&224))c+=String.fromCharCode((e&31)<<6|f);else{var g=a[b++]&63;e=224==(e&240)?(e&15)<<12|f<<6|g:(e&7)<<18|f<<12|g<<6|a[b++]&63;65536>e?c+=String.fromCharCode(e):(e-=65536,c+=String.fromCharCode(55296|e>>10,56320|e&1023))}}else c+=String.fromCharCode(e)}return c},lb=[],mb=a=>{for(var b=0,c=0;c<a.length;++c){var d=a.charCodeAt(c);127>=d?b++:2047>=d?b+=2:55296<=d&&57343>=d?(b+=4,++c):b+=3}return b},nb=(a,b,c,d)=>{if(!(0<d))return 0;var e=c;d=c+d-1;for(var f=0;f<a.length;++f){var g=a.charCodeAt(f);\r\nif(55296<=g&&57343>=g){var k=a.charCodeAt(++f);g=65536+((g&1023)<<10)|k&1023}if(127>=g){if(c>=d)break;b[c++]=g}else{if(2047>=g){if(c+1>=d)break;b[c++]=192|g>>6}else{if(65535>=g){if(c+2>=d)break;b[c++]=224|g>>12}else{if(c+3>=d)break;b[c++]=240|g>>18;b[c++]=128|g>>12&63}b[c++]=128|g>>6&63}b[c++]=128|g&63}}b[c]=0;return c-e};function ob(a){var b=Array(mb(a)+1);a=nb(a,b,0,b.length);b.length=a;return b}var pb=[];function qb(a,b){pb[a]={input:[],output:[],nb:b};rb(a,sb)}\r\nvar sb={open(a){var b=pb[a.node.rdev];if(!b)throw new G(43);a.tty=b;a.seekable=!1},close(a){a.tty.nb.fsync(a.tty)},fsync(a){a.tty.nb.fsync(a.tty)},read(a,b,c,d){if(!a.tty||!a.tty.nb.Fb)throw new G(60);for(var e=0,f=0;f<d;f++){try{var g=a.tty.nb.Fb(a.tty)}catch(k){throw new G(29);}if(void 0===g&&0===e)throw new G(6);if(null===g||void 0===g)break;e++;b[c+f]=g}e&&(a.node.atime=Date.now());return e},write(a,b,c,d){if(!a.tty||!a.tty.nb.xb)throw new G(60);try{for(var e=0;e<d;e++)a.tty.nb.xb(a.tty,b[c+e])}catch(f){throw new G(29);\r\n}d&&(a.node.mtime=a.node.ctime=Date.now());return e}},ub={Fb(){a:{if(!lb.length){var a=null;if(fa){var b=Buffer.alloc(256),c=0,d=process.stdin.fd;try{c=fs.readSync(d,b,0,256)}catch(e){if(e.toString().includes(\"EOF\"))c=0;else throw e;}0<c&&(a=b.slice(0,c).toString(\"utf-8\"))}else\"undefined\"!=typeof window&&\"function\"==typeof window.prompt&&(a=window.prompt(\"Input: \"),null!==a&&(a+=\"\\n\"));if(!a){a=null;break a}lb=ob(a)}a=lb.shift()}return a},xb(a,b){null===b||10===b?(ra(F(a.output)),a.output=[]):0!=\r\nb&&a.output.push(b)},fsync(a){a.output&&0<a.output.length&&(ra(F(a.output)),a.output=[])},Mb(){return{Xb:25856,Zb:5,Wb:191,Yb:35387,Vb:[3,28,127,21,4,0,1,0,17,19,26,0,18,15,23,22,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0]}},Nb(){return 0},Ob(){return[24,80]}},vb={xb(a,b){null===b||10===b?(sa(F(a.output)),a.output=[]):0!=b&&a.output.push(b)},fsync(a){a.output&&0<a.output.length&&(sa(F(a.output)),a.output=[])}};\r\nfunction wb(a,b){var c=a.bb?a.bb.length:0;c>=b||(b=Math.max(b,c*(1048576>c?2:1.125)>>>0),0!=c&&(b=Math.max(b,256)),c=a.bb,a.bb=new Uint8Array(b),0<a.eb&&a.bb.set(c.subarray(0,a.eb),0))}\r\nvar H={mb:null,jb(){return H.createNode(null,\"/\",16895,0)},createNode(a,b,c,d){if(24576===(c&61440)||4096===(c&61440))throw new G(63);H.mb||(H.mb={dir:{node:{kb:H.ab.kb,ib:H.ab.ib,lookup:H.ab.lookup,tb:H.ab.tb,rename:H.ab.rename,unlink:H.ab.unlink,rmdir:H.ab.rmdir,readdir:H.ab.readdir,symlink:H.ab.symlink},stream:{lb:H.cb.lb}},file:{node:{kb:H.ab.kb,ib:H.ab.ib},stream:{lb:H.cb.lb,read:H.cb.read,write:H.cb.write,yb:H.cb.yb,wb:H.cb.wb,Ib:H.cb.Ib}},link:{node:{kb:H.ab.kb,ib:H.ab.ib,readlink:H.ab.readlink},\r\nstream:{}},zb:{node:{kb:H.ab.kb,ib:H.ab.ib},stream:xb}});c=yb(a,b,c,d);I(c.mode)?(c.ab=H.mb.dir.node,c.cb=H.mb.dir.stream,c.bb={}):32768===(c.mode&61440)?(c.ab=H.mb.file.node,c.cb=H.mb.file.stream,c.eb=0,c.bb=null):40960===(c.mode&61440)?(c.ab=H.mb.link.node,c.cb=H.mb.link.stream):8192===(c.mode&61440)&&(c.ab=H.mb.zb.node,c.cb=H.mb.zb.stream);c.atime=c.mtime=c.ctime=Date.now();a&&(a.bb[b]=c,a.atime=a.mtime=a.ctime=c.atime);return c},bc(a){return a.bb?a.bb.subarray?a.bb.subarray(0,a.eb):new Uint8Array(a.bb):\r\nnew Uint8Array(0)},ab:{kb(a){var b={};b.dev=8192===(a.mode&61440)?a.id:1;b.ino=a.id;b.mode=a.mode;b.nlink=1;b.uid=0;b.gid=0;b.rdev=a.rdev;I(a.mode)?b.size=4096:32768===(a.mode&61440)?b.size=a.eb:40960===(a.mode&61440)?b.size=a.link.length:b.size=0;b.atime=new Date(a.atime);b.mtime=new Date(a.mtime);b.ctime=new Date(a.ctime);b.Jb=4096;b.blocks=Math.ceil(b.size/b.Jb);return b},ib(a,b){for(var c of[\"mode\",\"atime\",\"mtime\",\"ctime\"])b[c]&&(a[c]=b[c]);void 0!==b.size&&(b=b.size,a.eb!=b&&(0==b?(a.bb=null,\r\na.eb=0):(c=a.bb,a.bb=new Uint8Array(b),c&&a.bb.set(c.subarray(0,Math.min(b,a.eb))),a.eb=b)))},lookup(){throw H.Ab;},tb(a,b,c,d){return H.createNode(a,b,c,d)},rename(a,b,c){try{var d=L(b,c)}catch(f){}if(d){if(I(a.mode))for(var e in d.bb)throw new G(55);zb(d)}delete a.parent.bb[a.name];b.bb[c]=a;a.name=c;b.ctime=b.mtime=a.parent.ctime=a.parent.mtime=Date.now()},unlink(a,b){delete a.bb[b];a.ctime=a.mtime=Date.now()},rmdir(a,b){var c=L(a,b),d;for(d in c.bb)throw new G(55);delete a.bb[b];a.ctime=a.mtime=\r\nDate.now()},readdir(a){return[\".\",\"..\",...Object.keys(a.bb)]},symlink(a,b,c){a=H.createNode(a,b,41471,0);a.link=c;return a},readlink(a){if(40960!==(a.mode&61440))throw new G(28);return a.link}},cb:{read(a,b,c,d,e){var f=a.node.bb;if(e>=a.node.eb)return 0;a=Math.min(a.node.eb-e,d);if(8<a&&f.subarray)b.set(f.subarray(e,e+a),c);else for(d=0;d<a;d++)b[c+d]=f[e+d];return a},write(a,b,c,d,e,f){b.buffer===u.buffer&&(f=!1);if(!d)return 0;a=a.node;a.mtime=a.ctime=Date.now();if(b.subarray&&(!a.bb||a.bb.subarray)){if(f)return a.bb=\r\nb.subarray(c,c+d),a.eb=d;if(0===a.eb&&0===e)return a.bb=b.slice(c,c+d),a.eb=d;if(e+d<=a.eb)return a.bb.set(b.subarray(c,c+d),e),d}wb(a,e+d);if(a.bb.subarray&&b.subarray)a.bb.set(b.subarray(c,c+d),e);else for(f=0;f<d;f++)a.bb[e+f]=b[c+f];a.eb=Math.max(a.eb,e+d);return d},lb(a,b,c){1===c?b+=a.position:2===c&&32768===(a.node.mode&61440)&&(b+=a.node.eb);if(0>b)throw new G(28);return b},yb(a,b,c){wb(a.node,b+c);a.node.eb=Math.max(a.node.eb,b+c)},wb(a,b,c,d,e){if(32768!==(a.node.mode&61440))throw new G(43);\r\na=a.node.bb;if(e&2||!a||a.buffer!==u.buffer){d=!0;La();e=void 0;if(!e)throw new G(48);if(a){if(0<c||c+b<a.length)a.subarray?a=a.subarray(c,c+b):a=Array.prototype.slice.call(a,c,c+b);u.set(a,e)}}else d=!1,e=a.byteOffset;return{hb:e,Ub:d}},Ib(a,b,c,d){H.cb.write(a,b,0,d,c,!1);return 0}}},Ab=async a=>{a=await oa(a);return new Uint8Array(a)},Bb=h.preloadPlugins||[],Cb=(a,b,c,d)=>{\"undefined\"!=typeof Browser&&Xa(Browser);var e=!1;Bb.forEach(f=>{!e&&f.canHandle(b)&&(f.handle(a,b,c,d),e=!0)});return e},\r\nEb=(a,b,c,d,e,f,g,k,l,n)=>{function m(A){function r(t){n?.();k||Db(a,b,t,d,e,l);f?.();Ka(z)}Cb(A,q,r,()=>{g?.();Ka(z)})||r(A)}var q=b?ib(db(a+\"/\"+b)):a,z=`cp ${q}`;Ja(z);\"string\"==typeof c?Ab(c).then(m,g):m(c)},Fb=(a,b)=>{var c=0;a&&(c|=365);b&&(c|=146);return c},Gb=null,Hb={},M=[],Ib=1,N=null,Jb=!1,Kb=!0,G=class{name=\"ErrnoError\";constructor(a){this.fb=a}},Lb={},Mb=class{gb={};node=null;get flags(){return this.gb.flags}set flags(a){this.gb.flags=a}get position(){return this.gb.position}set position(a){this.gb.position=\r\na}},Nb=class{ab={};cb={};ob=null;constructor(a,b,c,d){a||=this;this.parent=a;this.jb=a.jb;this.id=Ib++;this.name=b;this.mode=c;this.rdev=d;this.atime=this.mtime=this.ctime=Date.now()}get read(){return 365===(this.mode&365)}set read(a){a?this.mode|=365:this.mode&=-366}get write(){return 146===(this.mode&146)}set write(a){a?this.mode|=146:this.mode&=-147}get Qb(){return I(this.mode)}get Pb(){return 8192===(this.mode&61440)}};\r\nfunction O(a,b={}){if(!a)return{path:\"\",node:null};b.ub??(b.ub=!0);\"/\"===a.charAt(0)||(a=\"//\"+a);var c=0;a:for(;40>c;c++){a=a.split(\"/\").filter(k=>!!k&&\".\"!==k);for(var d=Gb,e=\"/\",f=0;f<a.length;f++){var g=f===a.length-1;if(g&&b.parent)break;if(\"..\"===a[f])e=eb(e),d=d.parent;else{e=db(e+\"/\"+a[f]);try{d=L(d,a[f])}catch(k){if(44===k?.fb&&g&&b.Sb)return{path:e};throw k;}!d.ob||g&&!b.ub||(d=d.ob.root);if(40960===(d.mode&61440)&&(!g||b.sb)){if(!d.ab.readlink)throw new G(52);d=d.ab.readlink(d);\"/\"===d.charAt(0)||\r\n(d=eb(e)+\"/\"+d);a=d+\"/\"+a.slice(f+1).join(\"/\");continue a}}}return{path:e,node:d}}throw new G(32);}function Ob(a){for(var b;;){if(a===a.parent)return a=a.jb.Hb,b?\"/\"!==a[a.length-1]?`${a}/${b}`:a+b:a;b=b?`${a.name}/${b}`:a.name;a=a.parent}}function Pb(a,b){for(var c=0,d=0;d<b.length;d++)c=(c<<5)-c+b.charCodeAt(d)|0;return(a+c>>>0)%N.length}function Qb(a){var b=Pb(a.parent.id,a.name);a.pb=N[b];N[b]=a}\r\nfunction zb(a){var b=Pb(a.parent.id,a.name);if(N[b]===a)N[b]=a.pb;else for(b=N[b];b;){if(b.pb===a){b.pb=a.pb;break}b=b.pb}}function L(a,b){var c=I(a.mode)?(c=Rb(a,\"x\"))?c:a.ab.lookup?0:2:54;if(c)throw new G(c);for(c=N[Pb(a.id,b)];c;c=c.pb){var d=c.name;if(c.parent.id===a.id&&d===b)return c}return a.ab.lookup(a,b)}function yb(a,b,c,d){a=new Nb(a,b,c,d);Qb(a);return a}function I(a){return 16384===(a&61440)}function Sb(a){var b=[\"r\",\"w\",\"rw\"][a&3];a&512&&(b+=\"w\");return b}\r\nfunction Rb(a,b){if(Kb)return 0;if(!b.includes(\"r\")||a.mode&292){if(b.includes(\"w\")&&!(a.mode&146)||b.includes(\"x\")&&!(a.mode&73))return 2}else return 2;return 0}function Tb(a,b){if(!I(a.mode))return 54;try{return L(a,b),20}catch(c){}return Rb(a,\"wx\")}function Ub(a,b,c){try{var d=L(a,b)}catch(e){return e.fb}if(a=Rb(a,\"wx\"))return a;if(c){if(!I(d.mode))return 54;if(d===d.parent||\"/\"===Ob(d))return 10}else if(I(d.mode))return 31;return 0}function P(a){a=M[a];if(!a)throw new G(8);return a}\r\nfunction Vb(a,b=-1){a=Object.assign(new Mb,a);if(-1==b)a:{for(b=0;4096>=b;b++)if(!M[b])break a;throw new G(33);}a.fd=b;return M[b]=a}function Wb(a,b=-1){a=Vb(a,b);a.cb?.$b?.(a);return a}var xb={open(a){a.cb=Hb[a.node.rdev].cb;a.cb.open?.(a)},lb(){throw new G(70);}};function rb(a,b){Hb[a]={cb:b}}\r\nfunction Xb(a,b){var c=\"/\"===b;if(c&&Gb)throw new G(10);if(!c&&b){var d=O(b,{ub:!1});b=d.path;d=d.node;if(d.ob)throw new G(10);if(!I(d.mode))throw new G(54);}b={type:a,cc:{},Hb:b,Rb:[]};a=a.jb(b);a.jb=b;b.root=a;c?Gb=a:d&&(d.ob=b,d.jb&&d.jb.Rb.push(b))}function Yb(a,b,c){var d=O(a,{parent:!0}).node;a=fb(a);if(!a||\".\"===a||\"..\"===a)throw new G(28);var e=Tb(d,a);if(e)throw new G(e);if(!d.ab.tb)throw new G(63);return d.ab.tb(d,a,b,c)}function Zb(a,b=438){return Yb(a,b&4095|32768,0)}\r\nfunction R(a){return Yb(a,16895,0)}function $b(a,b,c){\"undefined\"==typeof c&&(c=b,b=438);return Yb(a,b|8192,c)}function ac(a,b){if(!ib(a))throw new G(44);var c=O(b,{parent:!0}).node;if(!c)throw new G(44);b=fb(b);var d=Tb(c,b);if(d)throw new G(d);if(!c.ab.symlink)throw new G(63);c.ab.symlink(c,b,a)}function bc(a){var b=O(a,{parent:!0}).node;a=fb(a);var c=L(b,a),d=Ub(b,a,!0);if(d)throw new G(d);if(!b.ab.rmdir)throw new G(63);if(c.ob)throw new G(10);b.ab.rmdir(b,a);zb(c)}\r\nfunction cc(a){var b=O(a,{parent:!0}).node;if(!b)throw new G(44);a=fb(a);var c=L(b,a),d=Ub(b,a,!1);if(d)throw new G(d);if(!b.ab.unlink)throw new G(63);if(c.ob)throw new G(10);b.ab.unlink(b,a);zb(c)}function dc(a,b){a=\"string\"==typeof a?O(a,{sb:!0}).node:a;if(!a.ab.ib)throw new G(63);a.ab.ib(a,{mode:b&4095|a.mode&-4096,ctime:Date.now()})}\r\nfunction ec(a,b,c=438){if(\"\"===a)throw new G(44);if(\"string\"==typeof b){var d={r:0,\"r+\":2,w:577,\"w+\":578,a:1089,\"a+\":1090}[b];if(\"undefined\"==typeof d)throw Error(`Unknown file open mode: ${b}`);b=d}c=b&64?c&4095|32768:0;\"object\"==typeof a?d=a:(a=O(a,{sb:!(b&131072),Sb:!0}),d=a.node,a=a.path);var e=!1;if(b&64)if(d){if(b&128)throw new G(20);}else d=Yb(a,c,0),e=!0;if(!d)throw new G(44);8192===(d.mode&61440)&&(b&=-513);if(b&65536&&!I(d.mode))throw new G(54);if(!e&&(c=d?40960===(d.mode&61440)?32:I(d.mode)&&\r\n(\"r\"!==Sb(b)||b&512)?31:Rb(d,Sb(b)):44))throw new G(c);if(b&512&&!e){c=d;c=\"string\"==typeof c?O(c,{sb:!0}).node:c;if(!c.ab.ib)throw new G(63);if(I(c.mode))throw new G(31);if(32768!==(c.mode&61440))throw new G(28);if(e=Rb(c,\"w\"))throw new G(e);c.ab.ib(c,{size:0,timestamp:Date.now()})}b&=-131713;d=Vb({node:d,path:Ob(d),flags:b,seekable:!0,position:0,cb:d.cb,Tb:[],error:!1});d.cb.open&&d.cb.open(d);!h.logReadFiles||b&1||a in Lb||(Lb[a]=1);return d}\r\nfunction fc(a){if(null===a.fd)throw new G(8);a.vb&&(a.vb=null);try{a.cb.close&&a.cb.close(a)}catch(b){throw b;}finally{M[a.fd]=null}a.fd=null}function gc(a,b,c){if(null===a.fd)throw new G(8);if(!a.seekable||!a.cb.lb)throw new G(70);if(0!=c&&1!=c&&2!=c)throw new G(28);a.position=a.cb.lb(a,b,c);a.Tb=[]}\r\nfunction hc(a,b,c,d,e,f){if(0>d||0>e)throw new G(28);if(null===a.fd)throw new G(8);if(0===(a.flags&2097155))throw new G(8);if(I(a.node.mode))throw new G(31);if(!a.cb.write)throw new G(28);a.seekable&&a.flags&1024&&gc(a,0,2);var g=\"undefined\"!=typeof e;if(!g)e=a.position;else if(!a.seekable)throw new G(70);b=a.cb.write(a,b,c,d,e,f);g||(a.position+=b);return b}\r\nfunction ha(a,b,c){Jb=!0;a??=h.stdin;b??=h.stdout;c??=h.stderr;a?S(\"/dev\",\"stdin\",a):ac(\"/dev/tty\",\"/dev/stdin\");b?S(\"/dev\",\"stdout\",null,b):ac(\"/dev/tty\",\"/dev/stdout\");c?S(\"/dev\",\"stderr\",null,c):ac(\"/dev/tty1\",\"/dev/stderr\");ec(\"/dev/stdin\",0);ec(\"/dev/stdout\",1);ec(\"/dev/stderr\",1)}function ic(a,b){a=\"string\"==typeof a?a:Ob(a);for(b=b.split(\"/\").reverse();b.length;){var c=b.pop();if(c){var d=db(a+\"/\"+c);try{R(d)}catch(e){}a=d}}return d}\r\nfunction jc(a,b,c,d){a=db((\"string\"==typeof a?a:Ob(a))+\"/\"+b);return Zb(a,Fb(c,d))}function Db(a,b,c,d,e,f){var g=b;a&&(a=\"string\"==typeof a?a:Ob(a),g=b?db(a+\"/\"+b):a);a=Fb(d,e);g=Zb(g,a);if(c){if(\"string\"==typeof c){b=Array(c.length);d=0;for(e=c.length;d<e;++d)b[d]=c.charCodeAt(d);c=b}dc(g,a|146);b=ec(g,577);hc(b,c,0,c.length,0,f);fc(b);dc(g,a)}}\r\nfunction S(a,b,c,d){a=db((\"string\"==typeof a?a:Ob(a))+\"/\"+b);b=Fb(!!c,!!d);S.Gb??(S.Gb=64);var e=S.Gb++<<8|0;rb(e,{open(f){f.seekable=!1},close(){d?.buffer?.length&&d(10)},read(f,g,k,l){for(var n=0,m=0;m<l;m++){try{var q=c()}catch(z){throw new G(29);}if(void 0===q&&0===n)throw new G(6);if(null===q||void 0===q)break;n++;g[k+m]=q}n&&(f.node.atime=Date.now());return n},write(f,g,k,l){for(var n=0;n<l;n++)try{d(g[k+n])}catch(m){throw new G(29);}l&&(f.node.mtime=f.node.ctime=Date.now());return n}});return $b(a,\r\nb,e)}function kc(a){if(!(a.Pb||a.Qb||a.link||a.bb)){if(\"undefined\"!=typeof XMLHttpRequest)throw Error(\"Lazy loading should have been performed (contents set) in createLazyFile, but it was not. Lazy loading only works in web workers. Use --embed-file or --preload-file in emcc on the main thread.\");try{a.bb=pa(a.url),a.eb=a.bb.length}catch(b){throw new G(29);}}}\r\nfunction lc(a,b,c,d,e){class f{rb=!1;gb=[];qb=void 0;Db=0;Bb=0;get(m){if(!(m>this.length-1||0>m)){var q=m%this.chunkSize;return this.qb(m/this.chunkSize|0)[q]}}Kb(m){this.qb=m}Eb(){var m=new XMLHttpRequest;m.open(\"HEAD\",c,!1);m.send(null);if(!(200<=m.status&&300>m.status||304===m.status))throw Error(\"Couldn't load \"+c+\". Status: \"+m.status);var q=Number(m.getResponseHeader(\"Content-length\")),z,A=(z=m.getResponseHeader(\"Accept-Ranges\"))&&\"bytes\"===z;m=(z=m.getResponseHeader(\"Content-Encoding\"))&&\"gzip\"===\r\nz;var r=1048576;A||(r=q);var t=this;t.Kb(C=>{var K=C*r,V=(C+1)*r-1;V=Math.min(V,q-1);if(\"undefined\"==typeof t.gb[C]){var ya=t.gb;if(K>V)throw Error(\"invalid range (\"+K+\", \"+V+\") or no bytes requested!\");if(V>q-1)throw Error(\"only \"+q+\" bytes available! programmer error!\");var J=new XMLHttpRequest;J.open(\"GET\",c,!1);q!==r&&J.setRequestHeader(\"Range\",\"bytes=\"+K+\"-\"+V);J.responseType=\"arraybuffer\";J.overrideMimeType&&J.overrideMimeType(\"text/plain; charset=x-user-defined\");J.send(null);if(!(200<=J.status&&\r\n300>J.status||304===J.status))throw Error(\"Couldn't load \"+c+\". Status: \"+J.status);K=void 0!==J.response?new Uint8Array(J.response||[]):ob(J.responseText||\"\");ya[C]=K}if(\"undefined\"==typeof t.gb[C])throw Error(\"doXHR failed!\");return t.gb[C]});if(m||!q)r=q=1,r=q=this.qb(0).length,ra(\"LazyFiles on gzip forces download of the whole file when length is accessed\");this.Db=q;this.Bb=r;this.rb=!0}get length(){this.rb||this.Eb();return this.Db}get chunkSize(){this.rb||this.Eb();return this.Bb}}if(\"undefined\"!=\r\ntypeof XMLHttpRequest){if(!ea)throw\"Cannot do synchronous binary XHRs outside webworkers in modern browsers. Use --embed-file or --preload-file in emcc\";var g=new f;var k=void 0}else k=c,g=void 0;var l=jc(a,b,d,e);g?l.bb=g:k&&(l.bb=null,l.url=k);Object.defineProperties(l,{eb:{get:function(){return this.bb.length}}});var n={};Object.keys(l.cb).forEach(m=>{var q=l.cb[m];n[m]=(...z)=>{kc(l);return q(...z)}});n.read=(m,q,z,A,r)=>{kc(l);m=m.node.bb;if(r>=m.length)q=0;else{A=Math.min(m.length-r,A);if(m.slice)for(var t=\r\n0;t<A;t++)q[z+t]=m[r+t];else for(t=0;t<A;t++)q[z+t]=m.get(r+t);q=A}return q};n.wb=()=>{kc(l);La();throw new G(48);};l.cb=n;return l}var T={};function mc(a,b){if(\"/\"===b.charAt(0))return b;a=-100===a?\"/\":P(a).path;if(0==b.length)throw new G(44);return a+\"/\"+b}\r\nvar bb=void 0,nc=0,oc={},pc=a=>{a instanceof Ra||\"unwind\"==a||na(1,a)},qc=a=>{wa=a;Ta||0<nc||(h.onExit?.(a),va=!0);na(a,new Ra(a))},tc=a=>{wa=a;if(!(Ta||0<nc)){rc();Sa(Da);Jb=!1;sc(0);for(var b=0;b<M.length;b++){var c=M[b];c&&fc(c)}Fa=!0}qc(a)},uc=a=>{if(!Fa&&!va)try{if(a(),!(Fa||Ta||0<nc))try{tc(wa)}catch(b){pc(b)}}catch(b){pc(b)}},vc=a=>{Ta=!1;nc=0;tc(a)};h._emscripten_force_exit=vc;\r\nvar wc={},yc=()=>{if(!xc){var a={USER:\"web_user\",LOGNAME:\"web_user\",PATH:\"/\",PWD:\"/\",HOME:\"/home/web_user\",LANG:(\"object\"==typeof navigator&&navigator.languages&&navigator.languages[0]||\"C\").replace(\"-\",\"_\")+\".UTF-8\",_:ma||\"./this.program\"},b;for(b in wc)void 0===wc[b]?delete a[b]:a[b]=wc[b];var c=[];for(b in a)c.push(`${b}=${a[b]}`);xc=c}return xc},xc,Ac=a=>{var b=mb(a)+1,c=zc(b);nb(a,v,c,b);return c},Bc=[],Cc,U=a=>{var b=Bc[a];b||(a>=Bc.length&&(Bc.length=a+1),Bc[a]=b=Cc.get(a));return b},Dc=(a,\r\nb,c,d)=>{var e={string:n=>{var m=0;null!==n&&void 0!==n&&0!==n&&(m=Ac(n));return m},array:n=>{var m=zc(n.length);u.set(n,m);return m}};a=h[\"_\"+a];var f=[],g=0;if(d)for(var k=0;k<d.length;k++){var l=e[c[k]];l?(0===g&&(g=W()),f[k]=l(d[k])):f[k]=d[k]}c=a(...f);return c=function(n){0!==g&&X(g);return\"string\"===b?n?F(v,n):\"\":\"boolean\"===b?!!n:n}(c)};N=Array(4096);Xb(H,\"/\");R(\"/tmp\");R(\"/home\");R(\"/home/web_user\");\r\n(function(){R(\"/dev\");rb(259,{read:()=>0,write:(d,e,f,g)=>g,lb:()=>0});$b(\"/dev/null\",259);qb(1280,ub);qb(1536,vb);$b(\"/dev/tty\",1280);$b(\"/dev/tty1\",1536);var a=new Uint8Array(1024),b=0,c=()=>{0===b&&(b=hb(a).byteLength);return a[--b]};S(\"/dev\",\"random\",c);S(\"/dev\",\"urandom\",c);R(\"/dev/shm\");R(\"/dev/shm/tmp\")})();\r\n(function(){R(\"/proc\");var a=R(\"/proc/self\");R(\"/proc/self/fd\");Xb({jb(){var b=yb(a,\"fd\",16895,73);b.cb={lb:H.cb.lb};b.ab={lookup(c,d){c=+d;var e=P(c);c={parent:null,jb:{Hb:\"fake\"},ab:{readlink:()=>e.path},id:c+1};return c.parent=c},readdir(){return Array.from(M.entries()).filter(([,c])=>c).map(([c])=>c.toString())}};return b}},\"/proc/self/fd\")})();h.FS_createPath=ic;h.FS_createDataFile=Db;h.FS_createPreloadedFile=Eb;h.FS_unlink=cc;h.FS_createLazyFile=lc;h.FS_createDevice=S;H.Ab=new G(44);\r\nH.Ab.stack=\"<generic error, no stack>\";\r\nvar yd={n:a=>{var b=new Ya(a);0==u[b.hb+12]&&(u[b.hb+12]=1,Wa--);u[b.hb+13]=0;Va.push(b);Ec(a);return Fc(a)},q:()=>{Y(0,0);var a=Va.pop();Hc(a.Cb);D=0},b:()=>ab([]),f:a=>ab([a]),H:(a,b)=>ab([a,b]),m:(a,b,c)=>ab([a,b,c]),I:()=>{var a=Va.pop();a||La(\"no exception to throw\");var b=a.Cb;0==u[a.hb+13]&&(Va.push(a),u[a.hb+13]=1,u[a.hb+12]=0,Wa++);D=b;throw D;},s:(a,b,c)=>{Xa(new Ya(a),b,c);D=a;Wa++;throw D;},wa:()=>Wa,h:a=>{D||=a;throw D;},J:function(a,b,c){bb=c;try{var d=P(a);switch(b){case 0:var e=E();\r\nif(0>e)break;for(;M[e];)e++;return Wb(d,e).fd;case 1:case 2:return 0;case 3:return d.flags;case 4:return e=E(),d.flags|=e,0;case 12:return e=E(),xa[e+0>>1]=2,0;case 13:case 14:return 0}return-28}catch(f){if(\"undefined\"==typeof T||\"ErrnoError\"!==f.name)throw f;return-f.fb}},pa:function(a,b){try{if(0===b)return-28;var c=mb(\"/\")+1;if(b<c)return-68;nb(\"/\",v,a,b);return c}catch(d){if(\"undefined\"==typeof T||\"ErrnoError\"!==d.name)throw d;return-d.fb}},va:function(a,b,c){bb=c;try{var d=P(a);switch(b){case 21509:return d.tty?\r\n0:-59;case 21505:if(!d.tty)return-59;if(d.tty.nb.Mb){a=[3,28,127,21,4,0,1,0,17,19,26,0,18,15,23,22,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0];var e=E();w[e>>2]=25856;w[e+4>>2]=5;w[e+8>>2]=191;w[e+12>>2]=35387;for(var f=0;32>f;f++)u[e+f+17]=a[f]||0}return 0;case 21510:case 21511:case 21512:return d.tty?0:-59;case 21506:case 21507:case 21508:if(!d.tty)return-59;if(d.tty.nb.Nb)for(e=E(),a=[],f=0;32>f;f++)a.push(u[e+f+17]);return 0;case 21519:if(!d.tty)return-59;e=E();return w[e>>2]=0;case 21520:return d.tty?-28:\r\n-59;case 21531:e=E();if(!d.cb.Lb)throw new G(59);return d.cb.Lb(d,b,e);case 21523:if(!d.tty)return-59;d.tty.nb.Ob&&(f=[24,80],e=E(),xa[e>>1]=f[0],xa[e+2>>1]=f[1]);return 0;case 21524:return d.tty?0:-59;case 21515:return d.tty?0:-59;default:return-28}}catch(g){if(\"undefined\"==typeof T||\"ErrnoError\"!==g.name)throw g;return-g.fb}},K:function(a,b,c,d){bb=d;try{b=b?F(v,b):\"\";b=mc(a,b);var e=d?E():0;return ec(b,c,e).fd}catch(f){if(\"undefined\"==typeof T||\"ErrnoError\"!==f.name)throw f;return-f.fb}},la:function(a,\r\nb,c,d){try{b=b?F(v,b):\"\";d=d?F(v,d):\"\";b=mc(a,b);d=mc(c,d);a=b;var e=eb(a),f=eb(d),g=fb(a),k=fb(d);var l=O(a,{parent:!0});var n=l.node;l=O(d,{parent:!0});var m=l.node;if(!n||!m)throw new G(44);if(n.jb!==m.jb)throw new G(75);var q=L(n,g),z=jb(a,f);if(\".\"!==z.charAt(0))throw new G(28);z=jb(d,e);if(\".\"!==z.charAt(0))throw new G(55);try{var A=L(m,k)}catch(C){}if(q!==A){var r=I(q.mode),t=Ub(n,g,r);if(t)throw new G(t);if(t=A?Ub(m,k,r):Tb(m,k))throw new G(t);if(!n.ab.rename)throw new G(63);if(q.ob||A&&A.ob)throw new G(10);\r\nif(m!==n&&(t=Rb(n,\"w\")))throw new G(t);zb(q);try{n.ab.rename(q,m,k),q.parent=m}catch(C){throw C;}finally{Qb(q)}}return 0}catch(C){if(\"undefined\"==typeof T||\"ErrnoError\"!==C.name)throw C;return-C.fb}},ma:function(a){try{return a=a?F(v,a):\"\",bc(a),0}catch(b){if(\"undefined\"==typeof T||\"ErrnoError\"!==b.name)throw b;return-b.fb}},oa:function(a,b){try{a=a?F(v,a):\"\";var c=O(a,{sb:!0}).node;if(!c)throw new G(44);if(!c.ab.kb)throw new G(63);var d=c.ab.kb(c);w[b>>2]=d.dev;w[b+4>>2]=d.mode;x[b+8>>2]=d.nlink;\r\nw[b+12>>2]=d.uid;w[b+16>>2]=d.gid;w[b+20>>2]=d.rdev;B=[d.size>>>0,(y=d.size,1<=+Math.abs(y)?0<y?+Math.floor(y/4294967296)>>>0:~~+Math.ceil((y-+(~~y>>>0))/4294967296)>>>0:0)];w[b+24>>2]=B[0];w[b+28>>2]=B[1];w[b+32>>2]=4096;w[b+36>>2]=d.blocks;var e=d.atime.getTime(),f=d.mtime.getTime(),g=d.ctime.getTime();B=[Math.floor(e/1E3)>>>0,(y=Math.floor(e/1E3),1<=+Math.abs(y)?0<y?+Math.floor(y/4294967296)>>>0:~~+Math.ceil((y-+(~~y>>>0))/4294967296)>>>0:0)];w[b+40>>2]=B[0];w[b+44>>2]=B[1];x[b+48>>2]=e%1E3*1E6;\r\nB=[Math.floor(f/1E3)>>>0,(y=Math.floor(f/1E3),1<=+Math.abs(y)?0<y?+Math.floor(y/4294967296)>>>0:~~+Math.ceil((y-+(~~y>>>0))/4294967296)>>>0:0)];w[b+56>>2]=B[0];w[b+60>>2]=B[1];x[b+64>>2]=f%1E3*1E6;B=[Math.floor(g/1E3)>>>0,(y=Math.floor(g/1E3),1<=+Math.abs(y)?0<y?+Math.floor(y/4294967296)>>>0:~~+Math.ceil((y-+(~~y>>>0))/4294967296)>>>0:0)];w[b+72>>2]=B[0];w[b+76>>2]=B[1];x[b+80>>2]=g%1E3*1E6;B=[d.ino>>>0,(y=d.ino,1<=+Math.abs(y)?0<y?+Math.floor(y/4294967296)>>>0:~~+Math.ceil((y-+(~~y>>>0))/4294967296)>>>\r\n0:0)];w[b+88>>2]=B[0];w[b+92>>2]=B[1];return 0}catch(k){if(\"undefined\"==typeof T||\"ErrnoError\"!==k.name)throw k;return-k.fb}},na:function(a,b,c){try{return b=b?F(v,b):\"\",b=mc(a,b),0===c?cc(b):512===c?bc(b):La(\"Invalid flags passed to unlinkat\"),0}catch(d){if(\"undefined\"==typeof T||\"ErrnoError\"!==d.name)throw d;return-d.fb}},ka:()=>La(\"\"),$:(a,b,c)=>v.copyWithin(a,b,b+c),ia:()=>{Ta=!1;nc=0},ja:(a,b)=>{oc[a]&&(clearTimeout(oc[a].id),delete oc[a]);if(!b)return 0;var c=setTimeout(()=>{delete oc[a];uc(()=>\r\nIc(a,performance.now()))},b);oc[a]={id:c,dc:b};return 0},qa:(a,b,c,d)=>{var e=(new Date).getFullYear(),f=(new Date(e,0,1)).getTimezoneOffset();e=(new Date(e,6,1)).getTimezoneOffset();x[a>>2]=60*Math.max(f,e);w[b>>2]=Number(f!=e);b=g=>{var k=Math.abs(g);return`UTC${0<=g?\"-\":\"+\"}${String(Math.floor(k/60)).padStart(2,\"0\")}${String(k%60).padStart(2,\"0\")}`};a=b(f);b=b(e);e<f?(nb(a,v,c,17),nb(b,v,d,17)):(nb(a,v,d,17),nb(b,v,c,17))},aa:function(a,b,c,d){if(!(0<=a&&3>=a))return 28;a=Math.round(1E6*(0===a?\r\nDate.now():performance.now()));B=[a>>>0,(y=a,1<=+Math.abs(y)?0<y?+Math.floor(y/4294967296)>>>0:~~+Math.ceil((y-+(~~y>>>0))/4294967296)>>>0:0)];w[d>>2]=B[0];w[d+4>>2]=B[1];return 0},fa:vc,R:a=>{var b=v.length;a>>>=0;if(2147483648<a)return!1;for(var c=1;4>=c;c*=2){var d=b*(1+.2/c);d=Math.min(d,a+100663296);a:{d=(Math.min(2147483648,65536*Math.ceil(Math.max(a,d)/65536))-ua.buffer.byteLength+65535)/65536|0;try{ua.grow(d);za();var e=1;break a}catch(f){}e=void 0}if(e)return!0}return!1},ra:(a,b)=>{var c=\r\n0;yc().forEach((d,e)=>{var f=b+c;e=x[a+4*e>>2]=f;for(f=0;f<d.length;++f)u[e++]=d.charCodeAt(f);u[e]=0;c+=d.length+1});return 0},sa:(a,b)=>{var c=yc();x[a>>2]=c.length;var d=0;c.forEach(e=>d+=e.length+1);x[b>>2]=d;return 0},ea:tc,F:function(a){try{var b=P(a);fc(b);return 0}catch(c){if(\"undefined\"==typeof T||\"ErrnoError\"!==c.name)throw c;return c.fb}},ua:function(a,b,c,d){try{a:{var e=P(a);a=b;for(var f,g=b=0;g<c;g++){var k=x[a>>2],l=x[a+4>>2];a+=8;var n=e,m=f,q=u;if(0>l||0>m)throw new G(28);if(null===\r\nn.fd)throw new G(8);if(1===(n.flags&2097155))throw new G(8);if(I(n.node.mode))throw new G(31);if(!n.cb.read)throw new G(28);var z=\"undefined\"!=typeof m;if(!z)m=n.position;else if(!n.seekable)throw new G(70);var A=n.cb.read(n,q,k,l,m);z||(n.position+=A);var r=A;if(0>r){var t=-1;break a}b+=r;if(r<l)break;\"undefined\"!=typeof f&&(f+=r)}t=b}x[d>>2]=t;return 0}catch(C){if(\"undefined\"==typeof T||\"ErrnoError\"!==C.name)throw C;return C.fb}},_:function(a,b,c,d,e){b=c+2097152>>>0<4194305-!!b?(b>>>0)+4294967296*\r\nc:NaN;try{if(isNaN(b))return 61;var f=P(a);gc(f,b,d);B=[f.position>>>0,(y=f.position,1<=+Math.abs(y)?0<y?+Math.floor(y/4294967296)>>>0:~~+Math.ceil((y-+(~~y>>>0))/4294967296)>>>0:0)];w[e>>2]=B[0];w[e+4>>2]=B[1];f.vb&&0===b&&0===d&&(f.vb=null);return 0}catch(g){if(\"undefined\"==typeof T||\"ErrnoError\"!==g.name)throw g;return g.fb}},ta:function(a,b,c,d){try{a:{var e=P(a);a=b;for(var f,g=b=0;g<c;g++){var k=x[a>>2],l=x[a+4>>2];a+=8;var n=hc(e,u,k,l,f);if(0>n){var m=-1;break a}b+=n;if(n<l)break;\"undefined\"!=\r\ntypeof f&&(f+=n)}m=b}x[d>>2]=m;return 0}catch(q){if(\"undefined\"==typeof T||\"ErrnoError\"!==q.name)throw q;return q.fb}},da:Jc,ba:Kc,ga:Lc,e:Mc,v:Nc,c:Oc,d:Pc,t:Qc,ca:Rc,r:Sc,p:Tc,x:Uc,z:Vc,G:Wc,E:Xc,V:Yc,L:Zc,M:$c,N:ad,Z:bd,O:cd,Y:dd,P:ed,Q:fd,i:gd,l:hd,g:jd,C:kd,j:ld,k:md,o:nd,U:od,y:pd,w:qd,B:rd,D:sd,T:td,A:ud,S:vd,W:wd,X:xd,u:a=>a,a:ua,ha:qc},Z;\r\n(async function(){function a(d){Z=d.exports;Cc=Z.Aa;Ba.unshift(Z.xa);Ka(\"wasm-instantiate\");return Z}Ja(\"wasm-instantiate\");var b={a:yd};if(h.instantiateWasm)try{return h.instantiateWasm(b,a)}catch(d){sa(`Module.instantiateWasm callback failed with error: ${d}`),ba(d)}Na??=Ma(\"rapfi-single-simd128.wasm\")?\"rapfi-single-simd128.wasm\":h.locateFile?h.locateFile(\"rapfi-single-simd128.wasm\",p):p+\"rapfi-single-simd128.wasm\";try{var c=await Qa(b);a(c.instance);return c}catch(d){ba(d)}})();\r\nh._gomocupLoopOnce=()=>(h._gomocupLoopOnce=Z.ya)();\r\nvar zd=h._main=(a,b)=>(zd=h._main=Z.za)(a,b),rc=()=>(rc=Z.Ba)(),sc=a=>(sc=Z.Ca)(a),Ic=(a,b)=>(Ic=Z.Da)(a,b),Y=(a,b)=>(Y=Z.Ea)(a,b),Za=a=>(Za=Z.Fa)(a),X=a=>(X=Z.Ga)(a),zc=a=>(zc=Z.Ha)(a),W=()=>(W=Z.Ia)(),Hc=a=>(Hc=Z.Ja)(a),Ec=a=>(Ec=Z.Ka)(a),$a=(a,b,c)=>($a=Z.La)(a,b,c),Fc=a=>(Fc=Z.Ma)(a),Ad=h.dynCall_iij=(a,b,c,d)=>(Ad=h.dynCall_iij=Z.Na)(a,b,c,d),Bd=h.dynCall_ji=(a,b)=>(Bd=h.dynCall_ji=Z.Oa)(a,b),Cd=h.dynCall_j=a=>(Cd=h.dynCall_j=Z.Pa)(a),Dd=h.dynCall_iiiiij=(a,b,c,d,e,f,g)=>(Dd=h.dynCall_iiiiij=\r\nZ.Qa)(a,b,c,d,e,f,g),Ed=h.dynCall_jiii=(a,b,c,d)=>(Ed=h.dynCall_jiii=Z.Ra)(a,b,c,d),Fd=h.dynCall_viiij=(a,b,c,d,e,f)=>(Fd=h.dynCall_viiij=Z.Sa)(a,b,c,d,e,f),Gd=h.dynCall_vijii=(a,b,c,d,e,f)=>(Gd=h.dynCall_vijii=Z.Ta)(a,b,c,d,e,f),Hd=h.dynCall_vij=(a,b,c,d)=>(Hd=h.dynCall_vij=Z.Ua)(a,b,c,d),Id=h.dynCall_iiiiiiiji=(a,b,c,d,e,f,g,k,l,n)=>(Id=h.dynCall_iiiiiiiji=Z.Va)(a,b,c,d,e,f,g,k,l,n),Jd=h.dynCall_viiiiifji=(a,b,c,d,e,f,g,k,l,n)=>(Jd=h.dynCall_viiiiifji=Z.Wa)(a,b,c,d,e,f,g,k,l,n),Kd=h.dynCall_viiiiijiiiii=\r\n(a,b,c,d,e,f,g,k,l,n,m,q,z)=>(Kd=h.dynCall_viiiiijiiiii=Z.Xa)(a,b,c,d,e,f,g,k,l,n,m,q,z),Ld=h.dynCall_viij=(a,b,c,d,e)=>(Ld=h.dynCall_viij=Z.Ya)(a,b,c,d,e),Md=h.dynCall_jii=(a,b,c)=>(Md=h.dynCall_jii=Z.Za)(a,b,c),Nd=h.dynCall_iiij=(a,b,c,d,e)=>(Nd=h.dynCall_iiij=Z._a)(a,b,c,d,e),Od=h.dynCall_iiiij=(a,b,c,d,e,f)=>(Od=h.dynCall_iiiij=Z.$a)(a,b,c,d,e,f);function Oc(a,b,c){var d=W();try{return U(a)(b,c)}catch(e){X(d);if(e!==e+0)throw e;Y(1,0)}}\r\nfunction Pc(a,b,c,d){var e=W();try{return U(a)(b,c,d)}catch(f){X(e);if(f!==f+0)throw f;Y(1,0)}}function ld(a,b,c,d){var e=W();try{U(a)(b,c,d)}catch(f){X(e);if(f!==f+0)throw f;Y(1,0)}}function jd(a,b,c){var d=W();try{U(a)(b,c)}catch(e){X(d);if(e!==e+0)throw e;Y(1,0)}}function gd(a){var b=W();try{U(a)()}catch(c){X(b);if(c!==c+0)throw c;Y(1,0)}}function Mc(a,b){var c=W();try{return U(a)(b)}catch(d){X(c);if(d!==d+0)throw d;Y(1,0)}}\r\nfunction Vc(a,b,c,d,e,f,g){var k=W();try{return U(a)(b,c,d,e,f,g)}catch(l){X(k);if(l!==l+0)throw l;Y(1,0)}}function hd(a,b){var c=W();try{U(a)(b)}catch(d){X(c);if(d!==d+0)throw d;Y(1,0)}}function md(a,b,c,d,e){var f=W();try{U(a)(b,c,d,e)}catch(g){X(f);if(g!==g+0)throw g;Y(1,0)}}function Lc(a){var b=W();try{return U(a)()}catch(c){X(b);if(c!==c+0)throw c;Y(1,0)}}function Uc(a,b,c,d,e,f){var g=W();try{return U(a)(b,c,d,e,f)}catch(k){X(g);if(k!==k+0)throw k;Y(1,0)}}\r\nfunction Qc(a,b,c,d,e){var f=W();try{return U(a)(b,c,d,e)}catch(g){X(f);if(g!==g+0)throw g;Y(1,0)}}function nd(a,b,c,d,e,f){var g=W();try{U(a)(b,c,d,e,f)}catch(k){X(g);if(k!==k+0)throw k;Y(1,0)}}function Nc(a,b,c){var d=W();try{return U(a)(b,c)}catch(e){X(d);if(e!==e+0)throw e;Y(1,0)}}function pd(a,b,c,d,e,f,g){var k=W();try{U(a)(b,c,d,e,f,g)}catch(l){X(k);if(l!==l+0)throw l;Y(1,0)}}function Sc(a,b,c,d,e,f){var g=W();try{return U(a)(b,c,d,e,f)}catch(k){X(g);if(k!==k+0)throw k;Y(1,0)}}\r\nfunction Tc(a,b,c,d,e,f,g){var k=W();try{return U(a)(b,c,d,e,f,g)}catch(l){X(k);if(l!==l+0)throw l;Y(1,0)}}function qd(a,b,c,d,e,f,g,k){var l=W();try{U(a)(b,c,d,e,f,g,k)}catch(n){X(l);if(n!==n+0)throw n;Y(1,0)}}function kd(a,b,c,d,e,f,g){var k=W();try{U(a)(b,c,d,e,f,g)}catch(l){X(k);if(l!==l+0)throw l;Y(1,0)}}function Jc(a,b){var c=W();try{return U(a)(b)}catch(d){X(c);if(d!==d+0)throw d;Y(1,0)}}\r\nfunction Rc(a,b,c,d,e,f){var g=W();try{return U(a)(b,c,d,e,f)}catch(k){X(g);if(k!==k+0)throw k;Y(1,0)}}function Wc(a,b,c,d,e,f,g,k){var l=W();try{return U(a)(b,c,d,e,f,g,k)}catch(n){X(l);if(n!==n+0)throw n;Y(1,0)}}function Xc(a,b,c,d,e,f,g,k,l,n,m,q){var z=W();try{return U(a)(b,c,d,e,f,g,k,l,n,m,q)}catch(A){X(z);if(A!==A+0)throw A;Y(1,0)}}function rd(a,b,c,d,e,f,g,k,l,n,m){var q=W();try{U(a)(b,c,d,e,f,g,k,l,n,m)}catch(z){X(q);if(z!==z+0)throw z;Y(1,0)}}\r\nfunction sd(a,b,c,d,e,f,g,k,l,n,m,q,z,A,r,t){var C=W();try{U(a)(b,c,d,e,f,g,k,l,n,m,q,z,A,r,t)}catch(K){X(C);if(K!==K+0)throw K;Y(1,0)}}function Kc(a,b,c){var d=W();try{return U(a)(b,c)}catch(e){X(d);if(e!==e+0)throw e;Y(1,0)}}function bd(a,b,c,d){var e=W();try{return Ad(a,b,c,d)}catch(f){X(e);if(f!==f+0)throw f;Y(1,0)}}function dd(a,b){var c=W();try{return Bd(a,b)}catch(d){X(c);if(d!==d+0)throw d;Y(1,0)}}\r\nfunction ud(a,b,c,d,e,f){var g=W();try{Fd(a,b,c,d,e,f)}catch(k){X(g);if(k!==k+0)throw k;Y(1,0)}}function xd(a,b,c,d,e,f){var g=W();try{Gd(a,b,c,d,e,f)}catch(k){X(g);if(k!==k+0)throw k;Y(1,0)}}function wd(a,b,c,d){var e=W();try{Hd(a,b,c,d)}catch(f){X(e);if(f!==f+0)throw f;Y(1,0)}}function Yc(a,b,c,d,e,f,g,k,l,n){var m=W();try{return Id(a,b,c,d,e,f,g,k,l,n)}catch(q){X(m);if(q!==q+0)throw q;Y(1,0)}}\r\nfunction od(a,b,c,d,e,f,g,k,l,n){var m=W();try{Jd(a,b,c,d,e,f,g,k,l,n)}catch(q){X(m);if(q!==q+0)throw q;Y(1,0)}}function td(a,b,c,d,e,f,g,k,l,n,m,q,z){var A=W();try{Kd(a,b,c,d,e,f,g,k,l,n,m,q,z)}catch(r){X(A);if(r!==r+0)throw r;Y(1,0)}}function vd(a,b,c,d,e){var f=W();try{Ld(a,b,c,d,e)}catch(g){X(f);if(g!==g+0)throw g;Y(1,0)}}function fd(a,b,c,d){var e=W();try{return Ed(a,b,c,d)}catch(f){X(e);if(f!==f+0)throw f;Y(1,0)}}\r\nfunction ed(a,b,c){var d=W();try{return Md(a,b,c)}catch(e){X(d);if(e!==e+0)throw e;Y(1,0)}}function cd(a){var b=W();try{return Cd(a)}catch(c){X(b);if(c!==c+0)throw c;Y(1,0)}}function ad(a,b,c,d,e){var f=W();try{return Nd(a,b,c,d,e)}catch(g){X(f);if(g!==g+0)throw g;Y(1,0)}}function $c(a,b,c,d,e,f){var g=W();try{return Od(a,b,c,d,e,f)}catch(k){X(g);if(k!==k+0)throw k;Y(1,0)}}function Zc(a,b,c,d,e,f,g){var k=W();try{return Dd(a,b,c,d,e,f,g)}catch(l){X(k);if(l!==l+0)throw l;Y(1,0)}}\r\nh.addRunDependency=Ja;h.removeRunDependency=Ka;h.cwrap=(a,b,c,d)=>{var e=!c||c.every(f=>\"number\"===f||\"boolean\"===f);return\"string\"!==b&&e&&!d?h[\"_\"+a]:(...f)=>Dc(a,b,c,f)};h.FS_createPreloadedFile=Eb;h.FS_unlink=a=>cc(a);h.FS_createPath=ic;h.FS_createDevice=S;h.FS_createDataFile=(a,b,c,d,e,f)=>{Db(a,b,c,d,e,f)};h.FS_createLazyFile=lc;var Pd;Ia=function Qd(){Pd||Rd();Pd||(Ia=Qd)};\r\nfunction Sd(a=[]){var b=zd;a.unshift(ma);var c=a.length,d=zc(4*(c+1)),e=d;a.forEach(g=>{x[e>>2]=Ac(g);e+=4});x[e>>2]=0;try{var f=b(c,d);tc(f,!0)}catch(g){pc(g)}}\r\nfunction Rd(){var a=ja;function b(){if(!Pd&&(Pd=!0,h.calledRun=!0,!va)){h.noFSInit||Jb||ha();Kb=!1;Sa(Ba);Sa(Ca);aa(h);h.onRuntimeInitialized?.();Td&&Sd(a);if(h.postRun)for(\"function\"==typeof h.postRun&&(h.postRun=[h.postRun]);h.postRun.length;){var c=h.postRun.shift();Ea.unshift(c)}Sa(Ea)}}if(!(0<Ha)){if(h.preRun)for(\"function\"==typeof h.preRun&&(h.preRun=[h.preRun]);h.preRun.length;)Ga();Sa(Aa);0<Ha||(h.setStatus?(h.setStatus(\"Running...\"),setTimeout(()=>{setTimeout(()=>h.setStatus(\"\"),1);b()},\r\n1)):b())}}if(h.preInit)for(\"function\"==typeof h.preInit&&(h.preInit=[h.preInit]);0<h.preInit.length;)h.preInit.pop()();var Td=!0;h.noInitialRun&&(Td=!1);Rd();moduleRtn=ca;\r\n\r\n\r\n  return moduleRtn;\r\n}\r\n);\r\n})();\r\nif (typeof exports === 'object' && typeof module === 'object') {\r\n  module.exports = Rapfi;\r\n  // This default export looks redundant, but it allows TS to import this\r\n  // commonjs style module.\r\n  module.exports.default = Rapfi;\r\n} else if (typeof define === 'function' && define['amd'])\r\n  define([], () => Rapfi);\r\n",
  "rapfi-multi-044-simd128.js": "\r\nvar Rapfi = (() => {\r\n  var _scriptName = typeof document != 'undefined' ? document.currentScript?.src : undefined;\r\n  if (typeof __filename != 'undefined') _scriptName = _scriptName || __filename;\r\n  return (\r\nfunction(moduleArg = {}) {\r\n  var moduleRtn;\r\n\r\nfunction h(){p.buffer!=aa.buffer&&u();return aa}function ba(){p.buffer!=aa.buffer&&u();return ca}function ea(){p.buffer!=aa.buffer&&u();return fa}function v(){p.buffer!=aa.buffer&&u();return ha}function w(){p.buffer!=aa.buffer&&u();return ia}function ja(){p.buffer!=aa.buffer&&u();return ka}\r\nvar x=moduleArg,la,ma,na=new Promise((a,b)=>{la=a;ma=b}),oa=\"object\"==typeof window,pa=\"undefined\"!=typeof WorkerGlobalScope,y=\"object\"==typeof process&&\"object\"==typeof process.versions&&\"string\"==typeof process.versions.node&&\"renderer\"!=process.type,z=pa&&self.name?.startsWith(\"em-pthread\");if(y){var qa=require(\"worker_threads\");global.Worker=qa.Worker;z=(pa=!qa.Lc)&&\"em-pthread\"==qa.workerData}let ra;(ra=x).expectedDataFileDownloads??(ra.expectedDataFileDownloads=0);x.expectedDataFileDownloads++;\r\n(()=>{var a=\"undefined\"!=typeof ENVIRONMENT_IS_WASM_WORKER&&ENVIRONMENT_IS_WASM_WORKER;if(!(\"undefined\"!=typeof z&&z||a)){var b=\"object\"===typeof process&&\"object\"===typeof process.versions&&\"string\"===typeof process.versions.node;(function(c){function d(m,q,B,D){b?require(\"fs\").readFile(m,(r,t)=>{r?D(r):B(t.buffer)}):(x.dataFileDownloads??(x.dataFileDownloads={}),fetch(m).catch(r=>Promise.reject(Error(`Network Error: ${m}`,{cause:r}))).then(r=>{if(!r.ok)return Promise.reject(Error(`${r.status}: ${r.url}`));\r\nif(!r.body&&r.arrayBuffer)return r.arrayBuffer().then(B);const t=r.body.getReader(),E=()=>t.read().then(K).catch(V=>Promise.reject(Error(`Unexpected error while handling : ${r.url} ${V}`,{cause:V}))),L=[],da=Number(r.headers.get(\"Content-Length\")??q);let La=0;const K=({done:V,value:Wb})=>{if(V){var ta=new Uint8Array(L.map(lb=>lb.length).reduce((lb,Sd)=>lb+Sd,0));V=0;for(var ua of L)ta.set(ua,V),V+=ua.length;B(ta.buffer)}else{L.push(Wb);La+=Wb.length;x.dataFileDownloads[m]={loaded:La,total:da};V=ua=\r\n0;for(ta of Object.values(x.dataFileDownloads))ua+=ta.loaded,V+=ta.total;x.setStatus?.(`Downloading data... (${ua}/${V})`);return E()}};x.setStatus?.(\"Downloading data...\");return E()}))}function e(m){console.error(\"package error:\",m)}function f(m){function q(t,E,L){this.start=t;this.end=E;this.audio=L}function B(t){if(!t)throw\"Loading data file failed.\"+Error().stack;if(t.constructor.name!==ArrayBuffer.name)throw\"bad input to processPackageData\"+Error().stack;t=new Uint8Array(t);q.prototype.Nb=t;\r\nt=c.files;for(var E=0;E<t.length;++E)q.prototype.Bb[t[E].filename].onload();m.removeRunDependency(\"datafile_rapfi-multi-simd128.data\")}q.prototype={Bb:{},open:function(t,E){this.name=E;this.Bb[E]=this;m.addRunDependency(`fp ${this.name}`)},send:function(){},onload:function(){this.Mb(this.Nb.subarray(this.start,this.end))},Mb:function(t){m.FS_createDataFile(this.name,null,t,!0,!0,!0);m.removeRunDependency(`fp ${this.name}`);this.Bb[this.name]=null}};for(var D=c.files,r=0;r<D.length;++r)(new q(D[r].start,\r\nD[r].end,D[r].audio||0)).open(\"GET\",D[r].filename);m.addRunDependency(\"datafile_rapfi-multi-simd128.data\");m.preloadResults??(m.preloadResults={});m.preloadResults[\"rapfi-multi-simd128.data\"]={Jc:!1};n?(B(n),n=null):l=B}\"object\"===typeof window?window.encodeURIComponent(window.location.pathname.substring(0,window.location.pathname.lastIndexOf(\"/\"))+\"/\"):\"undefined\"===typeof process&&\"undefined\"!==typeof location&&encodeURIComponent(location.pathname.substring(0,location.pathname.lastIndexOf(\"/\"))+\r\n\"/\");var g=x.locateFile?x.locateFile(\"rapfi-multi-simd128.data\",\"\"):\"rapfi-multi-simd128.data\",k=c.remote_package_size,l=null,n=x.getPreloadedPackage?x.getPreloadedPackage(g,k):null;n||d(g,k,m=>{l?(l(m),l=null):n=m},e);x.calledRun?f(x):(x.preRun??(x.preRun=[])).push(f)})({files:[{filename:\"/config.toml\",start:0,end:1781},{filename:\"/mix9svqfreestyle_bsmix.bin.lz4\",start:1781,end:10032179},{filename:\"/mix9svqrenju_bs15_black.bin.lz4\",start:10032179,end:20016351},{filename:\"/mix9svqrenju_bs15_white.bin.lz4\",\r\nstart:20016351,end:29861295},{filename:\"/mix9svqstandard_bs15.bin.lz4\",start:29861295,end:40207070},{filename:\"/model260809.bin\",start:40207070,end:40264694}],remote_package_size:40264694})}})();x.sendCommand=x.sendCommand||null;x.terminate=x.terminate||null;x.onReceiveStdout=x.onReceiveStdout||(a=>console.log(a));x.onReceiveStderr=x.onReceiveStderr||(a=>console.error(a));x.onExit=x.onExit||(a=>console.log(\"exited with code \"+a));x.noExitRuntime=!0;x.preRun||(x.preRun=[]);\r\nx.preRun.push(function(){let a=[];var b=\"\",c=0;let d=\"\",e=\"\";const f=x.onReceiveStdout,g=x.onReceiveStderr;sa(function(){return c<b.length?b.charCodeAt(c++):0<a.length?(b=a.shift(),c=0,b.charCodeAt(c++)):null},function(l){l&&10!=l?d+=String.fromCharCode(l):(f(d),d=\"\")},function(l){l&&10!=l?e+=String.fromCharCode(l):(g(e),e=\"\")});const k=x.cwrap(\"gomocupLoopOnce\",\"number\",[]);x.sendCommand=function(l){a.push(l+\"\\n\");k()};x.terminate=function(){x._emscripten_force_exit(0)}});\r\nvar va=Object.assign({},x),wa=[],xa=\"./this.program\",ya=(a,b)=>{throw b;},A=\"\",za,Aa;\r\nif(y){var fs=require(\"fs\");require(\"path\");A=__dirname+\"/\";Aa=a=>{a=Ba(a)?new URL(a):a;return fs.readFileSync(a)};za=async a=>{a=Ba(a)?new URL(a):a;return fs.readFileSync(a,void 0)};!x.thisProgram&&1<process.argv.length&&(xa=process.argv[1].replace(/\\\\/g,\"/\"));wa=process.argv.slice(2);ya=(a,b)=>{process.exitCode=a;throw b;}}else if(oa||pa)pa?A=self.location.href:\"undefined\"!=typeof document&&document.currentScript&&(A=document.currentScript.src),_scriptName&&(A=_scriptName),A.startsWith(\"blob:\")?\r\nA=\"\":A=A.substr(0,A.replace(/[?#].*/,\"\").lastIndexOf(\"/\")+1),y||(pa&&(Aa=a=>{var b=new XMLHttpRequest;b.open(\"GET\",a,!1);b.responseType=\"arraybuffer\";b.send(null);return new Uint8Array(b.response)}),za=async a=>{if(Ba(a))return new Promise((c,d)=>{var e=new XMLHttpRequest;e.open(\"GET\",a,!0);e.responseType=\"arraybuffer\";e.onload=()=>{200==e.status||0==e.status&&e.response?c(e.response):d(e.status)};e.onerror=d;e.send(null)});var b=await fetch(a,{credentials:\"same-origin\"});if(b.ok)return b.arrayBuffer();\r\nthrow Error(b.status+\" : \"+b.url);});var Ca=console.log.bind(console),Da=console.error.bind(console);y&&(Ca=(...a)=>fs.writeSync(1,a.join(\" \")+\"\\n\"),Da=(...a)=>fs.writeSync(2,a.join(\" \")+\"\\n\"));var Ea=x.print||Ca,C=x.printErr||Da;Object.assign(x,va);va=null;x.arguments&&(wa=x.arguments);x.thisProgram&&(xa=x.thisProgram);var Fa=x.wasmBinary,p,Ga,Ha=!1,Ia,aa,ca,fa,ha,ia,ka;\r\nfunction u(){var a=p.buffer;x.HEAP8=aa=new Int8Array(a);x.HEAP16=fa=new Int16Array(a);x.HEAPU8=ca=new Uint8Array(a);x.HEAPU16=new Uint16Array(a);x.HEAP32=ha=new Int32Array(a);x.HEAPU32=ia=new Uint32Array(a);x.HEAPF32=new Float32Array(a);x.HEAPF64=ka=new Float64Array(a)}\r\nif(z){var Ja;if(y){var Ka=qa.parentPort;Ka.on(\"message\",c=>onmessage({data:c}));Object.assign(globalThis,{self:global,postMessage:c=>Ka.postMessage(c)})}var Ma=!1;function a(...c){c=c.join(\" \");y?fs.writeSync(2,c+\"\\n\"):console.error(c)}x.printErr||(C=a);self.alert=function(...c){postMessage({Eb:\"alert\",text:c.join(\" \"),xc:Na()})};self.onunhandledrejection=c=>{throw c.reason||c;};function b(c){try{var d=c.data,e=d.Eb;if(\"load\"===e){let f=[];self.onmessage=g=>f.push(g);self.startWorker=()=>{postMessage({Eb:\"loaded\"});\r\nfor(let g of f)b(g);self.onmessage=b};for(const g of d.lc)if(!x[g]||x[g].proxy)x[g]=(...k)=>{postMessage({Eb:\"callHandler\",kc:g,args:k})},\"print\"==g&&(Ea=x[g]),\"printErr\"==g&&(C=x[g]);p=d.Ac;u();Ja(d.Bc)}else if(\"run\"===e){Oa(d.Ib);Pa(d.Ib,0,0,1,0,0);Qa();Ra(d.Ib);Ma||=!0;try{Sa(d.vc,d.Rb)}catch(f){if(\"unwind\"!=f)throw f;}}else\"setimmediate\"!==d.target&&(\"checkMailbox\"===e?Ma&&Ta():e&&(C(`worker: received unknown command ${e}`),C(d)))}catch(f){throw Ua(),f;}}self.onmessage=b}\r\nz||(x.wasmMemory?p=x.wasmMemory:p=new WebAssembly.Memory({initial:(x.INITIAL_MEMORY||16777216)/65536,maximum:32768,shared:!0}),u());var Va=[],Wa=[],Xa=[],Ya=[],Za=[],$a=!1;function ab(){z?startWorker(x):(x.noFSInit||bb||sa(),cb=!1,db(Wa))}var eb=0,fb=null;function gb(){eb++;x.monitorRunDependencies?.(eb)}function hb(){eb--;x.monitorRunDependencies?.(eb);if(0==eb&&fb){var a=fb;fb=null;a()}}\r\nfunction ib(a){x.onAbort?.(a);a=\"Aborted(\"+a+\")\";C(a);Ha=!0;a=new WebAssembly.RuntimeError(a+\". Build with -sASSERTIONS for more info.\");ma(a);throw a;}var jb=a=>a.startsWith(\"data:application/octet-stream;base64,\"),Ba=a=>a.startsWith(\"file://\"),kb;async function mb(a){if(!Fa)try{var b=await za(a);return new Uint8Array(b)}catch{}if(a==kb&&Fa)a=new Uint8Array(Fa);else if(Aa)a=Aa(a);else throw\"both async and sync fetching of the wasm failed\";return a}\r\nasync function nb(a,b){try{var c=await mb(a);return await WebAssembly.instantiate(c,b)}catch(d){C(`failed to asynchronously prepare wasm: ${d}`),ib(d)}}async function ob(a){var b=kb;if(!(Fa||\"function\"!=typeof WebAssembly.instantiateStreaming||jb(b)||Ba(b)||y)&&\"function\"==typeof fetch)try{var c=fetch(b,{credentials:\"same-origin\"});return await WebAssembly.instantiateStreaming(c,a)}catch(d){C(`wasm streaming compile failed: ${d}`),C(\"falling back to ArrayBuffer instantiation\")}return nb(b,a)}\r\nfunction pb(){qb={n:rb,q:sb,b:tb,f:ub,J:vb,m:wb,L:xb,t:yb,ya:zb,Ea:Ab,g:Bb,M:Cb,sa:Db,xa:Eb,za:Fb,oa:Gb,pa:Hb,ra:Ib,qa:Jb,Aa:Kb,Ha:Lb,Da:Mb,Fa:Nb,la:Ob,O:Pb,Ga:Ra,K:Qb,ma:Rb,ta:Sb,ea:Tb,P:Ub,Q:Vb,ja:Xb,z:Yb,na:Zb,Ca:$b,fa:ac,ua:bc,va:cc,H:dc,N:ec,wa:fc,da:gc,Ba:hc,ia:ic,ga:jc,E:kc,e:lc,w:mc,c:nc,d:oc,s:pc,ha:qc,r:rc,p:sc,x:tc,y:uc,I:vc,G:wc,_:xc,R:yc,S:zc,T:Ac,ca:Bc,U:Cc,ba:Dc,V:Ec,W:Fc,j:Gc,k:Hc,h:Ic,D:Jc,i:Kc,l:Lc,o:Mc,Z:Nc,A:Oc,v:Pc,C:Qc,F:Rc,Y:Sc,B:Tc,X:Uc,$:Vc,aa:Wc,u:Xc,a:p,ka:Yc};return{a:qb}}\r\nvar F,G;class Zc{name=\"ExitStatus\";constructor(a){this.message=`Program terminated with exit(${a})`;this.status=a}}\r\nvar $c=a=>{a.terminate();a.onmessage=()=>{}},ed=a=>{if(0==ad.length){var b=_scriptName;x.mainScriptUrlOrBlob&&(b=x.mainScriptUrlOrBlob,\"string\"!=typeof b&&(b=URL.createObjectURL(b)));b=new Worker(b,{workerData:\"em-pthread\",name:\"em-pthread\"});ad.push(b);bd()}b=ad.pop();if(!b)return 6;cd.push(b);dd[a.Ib]=b;b.Ib=a.Ib;var c={Eb:\"run\",vc:a.uc,Rb:a.Rb,Ib:a.Ib};y&&b.unref();b.postMessage(c,a.ec);return 0},H=0,ac=()=>fd||0<H,M=(a,b,...c)=>{for(var d=c.length,e=I(),f=gd(8*d),g=f>>3,k=0;k<c.length;k++){var l=\r\nc[k];ja()[g+k]=l}a=hd(a,0,d,f,b);J(e);return a};function Yc(a){if(z)return M(0,1,a);Ia=a;fd||0<H||(jd(),x.onExit?.(a),Ha=!0);ya(a,new Zc(a))}var kd=a=>{a instanceof Zc||\"unwind\"==a||ya(1,a)};function ld(a){if(z)return M(1,0,a);--H;dc(a)}\r\nvar dc=a=>{Ia=a;if(z)throw ld(a),\"unwind\";if(!(fd||0<H||z)){md();db(Ya);bb=!1;nd(0);for(var b=0;b<od.length;b++){var c=od[b];c&&pd(c)}jd();$a=!0}Yc(a)},ad=[],cd=[],qd=[],dd={},jd=()=>{for(var a of cd)$c(a);for(a of ad)$c(a);ad=[];cd=[];dd={}},sd=a=>{var b=a.Ib;delete dd[b];ad.push(a);cd.splice(cd.indexOf(a),1);a.Ib=0;y&&a.unref();rd(b)};function Qa(){qd.forEach(a=>a())}\r\nvar bd=()=>{var a=ad[0];new Promise(b=>{a.onmessage=f=>{f=f.data;var g=f.Eb;if(f.Qb&&f.Qb!=Na()){var k=dd[f.Qb];k?k.postMessage(f,f.ec):C(`Internal error! Worker sent a message \"${g}\" to target pthread ${f.Qb}, but that thread no longer exists!`)}else if(\"checkMailbox\"===g)Ta();else if(\"spawnThread\"===g)ed(f);else if(\"cleanupThread\"===g)sd(dd[f.wc]);else if(\"loaded\"===g)a.loaded=!0,b(a);else if(\"alert\"===g)alert(`Thread ${f.xc}: ${f.text}`);else if(\"setimmediate\"===f.target)a.postMessage(f);else if(\"callHandler\"===\r\ng)x[f.kc](...f.args);else g&&C(`worker sent an unknown command ${g}`)};a.onerror=f=>{C(`${\"worker sent an error!\"} ${f.filename}:${f.lineno}: ${f.message}`);throw f;};y&&(a.on(\"message\",f=>a.onmessage({data:f})),a.on(\"error\",f=>a.onerror(f)));var c=[],d=[\"onExit\",\"onAbort\",\"print\",\"printErr\"],e;for(e of d)x.propertyIsEnumerable(e)&&c.push(e);a.postMessage({Eb:\"load\",lc:c,Ac:p,Bc:Ga})})},db=a=>{for(;0<a.length;)a.shift()(x)},Oa=a=>{u();var b=w()[a+52>>2];a=w()[a+56>>2];td(b,b-a);J(b)},ud=[],vd,N=a=>\r\n{var b=ud[a];b||(a>=ud.length&&(ud.length=a+1),ud[a]=b=vd.get(a));return b},Sa=(a,b)=>{fd=H=0;a=N(a)(b);fd||0<H?Ia=a:wd(a)},fd=x.noExitRuntime||!1,xd=[],yd=0,rb=a=>{var b=new zd(a);if(0==h()[b.Ab+12]){var c=1;h()[b.Ab+12]=c;yd--}c=0;h()[b.Ab+13]=c;xd.push(b);Ad(a);return Bd(a)},Cd=0,sb=()=>{O(0,0);var a=xd.pop();Dd(a.$b);Cd=0};function Ed(a,b,c){w()[a.Ab+16>>2]=0;w()[a.Ab+4>>2]=b;w()[a.Ab+8>>2]=c}class zd{constructor(a){this.$b=a;this.Ab=a-24}}\r\nvar Bb=a=>{Cd||=a;throw Cd;},Hd=a=>{var b=Cd;if(!b)return Fd(0),0;var c=new zd(b);w()[c.Ab+16>>2]=b;var d=w()[c.Ab+4>>2];if(!d)return Fd(0),b;for(var e of a){if(0===e||e===d)break;if(Gd(e,d,c.Ab+16))return Fd(e),b}Fd(d);return b},tb=()=>Hd([]),ub=a=>Hd([a]),vb=(a,b)=>Hd([a,b]),wb=(a,b,c)=>Hd([a,b,c]),xb=()=>{var a=xd.pop();a||ib(\"no exception to throw\");var b=a.$b;if(0==h()[a.Ab+13]){xd.push(a);var c=1;h()[a.Ab+13]=c;c=0;h()[a.Ab+12]=c;yd++}Cd=b;throw Cd;},yb=(a,b,c)=>{Ed(new zd(a),b,c);Cd=a;yd++;\r\nthrow Cd;},zb=()=>yd;function Id(a,b,c,d){return z?M(2,1,a,b,c,d):Ab(a,b,c,d)}\r\nvar Ab=(a,b,c,d)=>{if(\"undefined\"==typeof SharedArrayBuffer)return 6;var e=[];if(z&&0===e.length)return Id(a,b,c,d);a={uc:c,Ib:a,Rb:d,ec:e};return z?(a.Eb=\"spawnThread\",postMessage(a,e),0):ed(a)},P=()=>{var a=v()[+Jd>>2];Jd+=4;return a},Kd=(a,b)=>{for(var c=0,d=a.length-1;0<=d;d--){var e=a[d];\".\"===e?a.splice(d,1):\"..\"===e?(a.splice(d,1),c++):c&&(a.splice(d,1),c--)}if(b)for(;c;c--)a.unshift(\"..\");return a},Ld=a=>{var b=\"/\"===a.charAt(0),c=\"/\"===a.substr(-1);(a=Kd(a.split(\"/\").filter(d=>!!d),!b).join(\"/\"))||\r\nb||(a=\".\");a&&c&&(a+=\"/\");return(b?\"/\":\"\")+a},Md=a=>{var b=/^(\\/?|)([\\s\\S]*?)((?:\\.{1,2}|[^\\/]+?|)(\\.[^.\\/]*|))(?:[\\/]*)$/.exec(a).slice(1);a=b[0];b=b[1];if(!a&&!b)return\".\";b&&=b.substr(0,b.length-1);return a+b},Nd=a=>{if(\"/\"===a)return\"/\";a=Ld(a);a=a.replace(/\\/$/,\"\");var b=a.lastIndexOf(\"/\");return-1===b?a:a.substr(b+1)},Od=()=>{if(\"object\"==typeof crypto&&\"function\"==typeof crypto.getRandomValues)return c=>(c.set(crypto.getRandomValues(new Uint8Array(c.byteLength))),c);if(y)try{var a=require(\"crypto\");\r\nif(a.randomFillSync)return c=>a.randomFillSync(c);var b=a.randomBytes;return c=>(c.set(b(c.byteLength)),c)}catch(c){}ib(\"initRandomDevice\")},Pd=a=>(Pd=Od())(a),Qd=(...a)=>{for(var b=\"\",c=!1,d=a.length-1;-1<=d&&!c;d--){c=0<=d?a[d]:\"/\";if(\"string\"!=typeof c)throw new TypeError(\"Arguments to path.resolve must be strings\");if(!c)return\"\";b=c+\"/\"+b;c=\"/\"===c.charAt(0)}b=Kd(b.split(\"/\").filter(e=>!!e),!c).join(\"/\");return(c?\"/\":\"\")+b||\".\"},Rd=(a,b)=>{function c(g){for(var k=0;k<g.length&&\"\"===g[k];k++);\r\nfor(var l=g.length-1;0<=l&&\"\"===g[l];l--);return k>l?[]:g.slice(k,l-k+1)}a=Qd(a).substr(1);b=Qd(b).substr(1);a=c(a.split(\"/\"));b=c(b.split(\"/\"));for(var d=Math.min(a.length,b.length),e=d,f=0;f<d;f++)if(a[f]!==b[f]){e=f;break}d=[];for(f=e;f<a.length;f++)d.push(\"..\");d=d.concat(b.slice(e));return d.join(\"/\")},Td=\"undefined\"!=typeof TextDecoder?new TextDecoder:void 0,Ud=(a,b=0)=>{for(var c=b+NaN,d=b;a[d]&&!(d>=c);)++d;if(16<d-b&&a.buffer&&Td)return Td.decode(a.buffer instanceof ArrayBuffer?a.subarray(b,\r\nd):a.slice(b,d));for(c=\"\";b<d;){var e=a[b++];if(e&128){var f=a[b++]&63;if(192==(e&224))c+=String.fromCharCode((e&31)<<6|f);else{var g=a[b++]&63;e=224==(e&240)?(e&15)<<12|f<<6|g:(e&7)<<18|f<<12|g<<6|a[b++]&63;65536>e?c+=String.fromCharCode(e):(e-=65536,c+=String.fromCharCode(55296|e>>10,56320|e&1023))}}else c+=String.fromCharCode(e)}return c},Vd=[],Wd=a=>{for(var b=0,c=0;c<a.length;++c){var d=a.charCodeAt(c);127>=d?b++:2047>=d?b+=2:55296<=d&&57343>=d?(b+=4,++c):b+=3}return b},Xd=(a,b,c,d)=>{if(!(0<\r\nd))return 0;var e=c;d=c+d-1;for(var f=0;f<a.length;++f){var g=a.charCodeAt(f);if(55296<=g&&57343>=g){var k=a.charCodeAt(++f);g=65536+((g&1023)<<10)|k&1023}if(127>=g){if(c>=d)break;b[c++]=g}else{if(2047>=g){if(c+1>=d)break;b[c++]=192|g>>6}else{if(65535>=g){if(c+2>=d)break;b[c++]=224|g>>12}else{if(c+3>=d)break;b[c++]=240|g>>18;b[c++]=128|g>>12&63}b[c++]=128|g>>6&63}b[c++]=128|g&63}}b[c]=0;return c-e};function Yd(a){var b=Array(Wd(a)+1);a=Xd(a,b,0,b.length);b.length=a;return b}var Zd=[];\r\nfunction $d(a,b){Zd[a]={input:[],output:[],Jb:b};ae(a,be)}\r\nvar be={open(a){var b=Zd[a.node.rdev];if(!b)throw new Q(43);a.tty=b;a.seekable=!1},close(a){a.tty.Jb.fsync(a.tty)},fsync(a){a.tty.Jb.fsync(a.tty)},read(a,b,c,d){if(!a.tty||!a.tty.Jb.ac)throw new Q(60);for(var e=0,f=0;f<d;f++){try{var g=a.tty.Jb.ac(a.tty)}catch(k){throw new Q(29);}if(void 0===g&&0===e)throw new Q(6);if(null===g||void 0===g)break;e++;b[c+f]=g}e&&(a.node.atime=Date.now());return e},write(a,b,c,d){if(!a.tty||!a.tty.Jb.Vb)throw new Q(60);try{for(var e=0;e<d;e++)a.tty.Jb.Vb(a.tty,b[c+e])}catch(f){throw new Q(29);\r\n}d&&(a.node.mtime=a.node.ctime=Date.now());return e}},ce={ac(){a:{if(!Vd.length){var a=null;if(y){var b=Buffer.alloc(256),c=0,d=process.stdin.fd;try{c=fs.readSync(d,b,0,256)}catch(e){if(e.toString().includes(\"EOF\"))c=0;else throw e;}0<c&&(a=b.slice(0,c).toString(\"utf-8\"))}else\"undefined\"!=typeof window&&\"function\"==typeof window.prompt&&(a=window.prompt(\"Input: \"),null!==a&&(a+=\"\\n\"));if(!a){a=null;break a}Vd=Yd(a)}a=Vd.shift()}return a},Vb(a,b){null===b||10===b?(Ea(Ud(a.output)),a.output=[]):0!=\r\nb&&a.output.push(b)},fsync(a){a.output&&0<a.output.length&&(Ea(Ud(a.output)),a.output=[])},nc(){return{Fc:25856,Hc:5,Ec:191,Gc:35387,Dc:[3,28,127,21,4,0,1,0,17,19,26,0,18,15,23,22,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0]}},oc(){return 0},pc(){return[24,80]}},de={Vb(a,b){null===b||10===b?(C(Ud(a.output)),a.output=[]):0!=b&&a.output.push(b)},fsync(a){a.output&&0<a.output.length&&(C(Ud(a.output)),a.output=[])}};\r\nfunction ee(a,b){var c=a.wb?a.wb.length:0;c>=b||(b=Math.max(b,c*(1048576>c?2:1.125)>>>0),0!=c&&(b=Math.max(b,256)),c=a.wb,a.wb=new Uint8Array(b),0<a.yb&&a.wb.set(c.subarray(0,a.yb),0))}\r\nvar R={Hb:null,Db(){return R.createNode(null,\"/\",16895,0)},createNode(a,b,c,d){if(24576===(c&61440)||4096===(c&61440))throw new Q(63);R.Hb||(R.Hb={dir:{node:{Fb:R.vb.Fb,Cb:R.vb.Cb,lookup:R.vb.lookup,Pb:R.vb.Pb,rename:R.vb.rename,unlink:R.vb.unlink,rmdir:R.vb.rmdir,readdir:R.vb.readdir,symlink:R.vb.symlink},stream:{Gb:R.xb.Gb}},file:{node:{Fb:R.vb.Fb,Cb:R.vb.Cb},stream:{Gb:R.xb.Gb,read:R.xb.read,write:R.xb.write,Xb:R.xb.Xb,Ub:R.xb.Ub,dc:R.xb.dc}},link:{node:{Fb:R.vb.Fb,Cb:R.vb.Cb,readlink:R.vb.readlink},\r\nstream:{}},Yb:{node:{Fb:R.vb.Fb,Cb:R.vb.Cb},stream:fe}});c=ge(a,b,c,d);S(c.mode)?(c.vb=R.Hb.dir.node,c.xb=R.Hb.dir.stream,c.wb={}):32768===(c.mode&61440)?(c.vb=R.Hb.file.node,c.xb=R.Hb.file.stream,c.yb=0,c.wb=null):40960===(c.mode&61440)?(c.vb=R.Hb.link.node,c.xb=R.Hb.link.stream):8192===(c.mode&61440)&&(c.vb=R.Hb.Yb.node,c.xb=R.Hb.Yb.stream);c.atime=c.mtime=c.ctime=Date.now();a&&(a.wb[b]=c,a.atime=a.mtime=a.ctime=c.atime);return c},Kc(a){return a.wb?a.wb.subarray?a.wb.subarray(0,a.yb):new Uint8Array(a.wb):\r\nnew Uint8Array(0)},vb:{Fb(a){var b={};b.dev=8192===(a.mode&61440)?a.id:1;b.ino=a.id;b.mode=a.mode;b.nlink=1;b.uid=0;b.gid=0;b.rdev=a.rdev;S(a.mode)?b.size=4096:32768===(a.mode&61440)?b.size=a.yb:40960===(a.mode&61440)?b.size=a.link.length:b.size=0;b.atime=new Date(a.atime);b.mtime=new Date(a.mtime);b.ctime=new Date(a.ctime);b.jc=4096;b.blocks=Math.ceil(b.size/b.jc);return b},Cb(a,b){for(var c of[\"mode\",\"atime\",\"mtime\",\"ctime\"])b[c]&&(a[c]=b[c]);void 0!==b.size&&(b=b.size,a.yb!=b&&(0==b?(a.wb=null,\r\na.yb=0):(c=a.wb,a.wb=new Uint8Array(b),c&&a.wb.set(c.subarray(0,Math.min(b,a.yb))),a.yb=b)))},lookup(){throw R.Zb;},Pb(a,b,c,d){return R.createNode(a,b,c,d)},rename(a,b,c){try{var d=T(b,c)}catch(f){}if(d){if(S(a.mode))for(var e in d.wb)throw new Q(55);he(d)}delete a.parent.wb[a.name];b.wb[c]=a;a.name=c;b.ctime=b.mtime=a.parent.ctime=a.parent.mtime=Date.now()},unlink(a,b){delete a.wb[b];a.ctime=a.mtime=Date.now()},rmdir(a,b){var c=T(a,b),d;for(d in c.wb)throw new Q(55);delete a.wb[b];a.ctime=a.mtime=\r\nDate.now()},readdir(a){return[\".\",\"..\",...Object.keys(a.wb)]},symlink(a,b,c){a=R.createNode(a,b,41471,0);a.link=c;return a},readlink(a){if(40960!==(a.mode&61440))throw new Q(28);return a.link}},xb:{read(a,b,c,d,e){var f=a.node.wb;if(e>=a.node.yb)return 0;a=Math.min(a.node.yb-e,d);if(8<a&&f.subarray)b.set(f.subarray(e,e+a),c);else for(d=0;d<a;d++)b[c+d]=f[e+d];return a},write(a,b,c,d,e,f){b.buffer===h().buffer&&(f=!1);if(!d)return 0;a=a.node;a.mtime=a.ctime=Date.now();if(b.subarray&&(!a.wb||a.wb.subarray)){if(f)return a.wb=\r\nb.subarray(c,c+d),a.yb=d;if(0===a.yb&&0===e)return a.wb=b.slice(c,c+d),a.yb=d;if(e+d<=a.yb)return a.wb.set(b.subarray(c,c+d),e),d}ee(a,e+d);if(a.wb.subarray&&b.subarray)a.wb.set(b.subarray(c,c+d),e);else for(f=0;f<d;f++)a.wb[e+f]=b[c+f];a.yb=Math.max(a.yb,e+d);return d},Gb(a,b,c){1===c?b+=a.position:2===c&&32768===(a.node.mode&61440)&&(b+=a.node.yb);if(0>b)throw new Q(28);return b},Xb(a,b,c){ee(a.node,b+c);a.node.yb=Math.max(a.node.yb,b+c)},Ub(a,b,c,d,e){if(32768!==(a.node.mode&61440))throw new Q(43);\r\na=a.node.wb;if(e&2||!a||a.buffer!==h().buffer){d=!0;ib();e=void 0;if(!e)throw new Q(48);if(a){if(0<c||c+b<a.length)a.subarray?a=a.subarray(c,c+b):a=Array.prototype.slice.call(a,c,c+b);h().set(a,e)}}else d=!1,e=a.byteOffset;return{Ab:e,Cc:d}},dc(a,b,c,d){R.xb.write(a,b,0,d,c,!1);return 0}}},ie=async a=>{a=await za(a);return new Uint8Array(a)},je=x.preloadPlugins||[],ke=(a,b,c,d)=>{\"undefined\"!=typeof Browser&&Ed(Browser);var e=!1;je.forEach(f=>{!e&&f.canHandle(b)&&(f.handle(a,b,c,d),e=!0)});return e},\r\nme=(a,b,c,d,e,f,g,k,l,n)=>{function m(D){function r(t){n?.();k||le(a,b,t,d,e,l);f?.();hb(B)}ke(D,q,r,()=>{g?.();hb(B)})||r(D)}var q=b?Qd(Ld(a+\"/\"+b)):a,B=`cp ${q}`;gb(B);\"string\"==typeof c?ie(c).then(m,g):m(c)},ne=(a,b)=>{var c=0;a&&(c|=365);b&&(c|=146);return c},oe=null,pe={},od=[],qe=1,re=null,bb=!1,cb=!0,Q=class{name=\"ErrnoError\";constructor(a){this.zb=a}},se={},te=class{Bb={};node=null;get flags(){return this.Bb.flags}set flags(a){this.Bb.flags=a}get position(){return this.Bb.position}set position(a){this.Bb.position=\r\na}},ue=class{vb={};xb={};Kb=null;constructor(a,b,c,d){a||=this;this.parent=a;this.Db=a.Db;this.id=qe++;this.name=b;this.mode=c;this.rdev=d;this.atime=this.mtime=this.ctime=Date.now()}get read(){return 365===(this.mode&365)}set read(a){a?this.mode|=365:this.mode&=-366}get write(){return 146===(this.mode&146)}set write(a){a?this.mode|=146:this.mode&=-147}get rc(){return S(this.mode)}get qc(){return 8192===(this.mode&61440)}};\r\nfunction U(a,b={}){if(!a)return{path:\"\",node:null};b.Sb??(b.Sb=!0);\"/\"===a.charAt(0)||(a=\"//\"+a);var c=0;a:for(;40>c;c++){a=a.split(\"/\").filter(k=>!!k&&\".\"!==k);for(var d=oe,e=\"/\",f=0;f<a.length;f++){var g=f===a.length-1;if(g&&b.parent)break;if(\"..\"===a[f])e=Md(e),d=d.parent;else{e=Ld(e+\"/\"+a[f]);try{d=T(d,a[f])}catch(k){if(44===k?.zb&&g&&b.tc)return{path:e};throw k;}!d.Kb||g&&!b.Sb||(d=d.Kb.root);if(40960===(d.mode&61440)&&(!g||b.Ob)){if(!d.vb.readlink)throw new Q(52);d=d.vb.readlink(d);\"/\"===d.charAt(0)||\r\n(d=Md(e)+\"/\"+d);a=d+\"/\"+a.slice(f+1).join(\"/\");continue a}}}return{path:e,node:d}}throw new Q(32);}function ve(a){for(var b;;){if(a===a.parent)return a=a.Db.cc,b?\"/\"!==a[a.length-1]?`${a}/${b}`:a+b:a;b=b?`${a.name}/${b}`:a.name;a=a.parent}}function we(a,b){for(var c=0,d=0;d<b.length;d++)c=(c<<5)-c+b.charCodeAt(d)|0;return(a+c>>>0)%re.length}function xe(a){var b=we(a.parent.id,a.name);a.Lb=re[b];re[b]=a}\r\nfunction he(a){var b=we(a.parent.id,a.name);if(re[b]===a)re[b]=a.Lb;else for(b=re[b];b;){if(b.Lb===a){b.Lb=a.Lb;break}b=b.Lb}}function T(a,b){var c=S(a.mode)?(c=ye(a,\"x\"))?c:a.vb.lookup?0:2:54;if(c)throw new Q(c);for(c=re[we(a.id,b)];c;c=c.Lb){var d=c.name;if(c.parent.id===a.id&&d===b)return c}return a.vb.lookup(a,b)}function ge(a,b,c,d){a=new ue(a,b,c,d);xe(a);return a}function S(a){return 16384===(a&61440)}function ze(a){var b=[\"r\",\"w\",\"rw\"][a&3];a&512&&(b+=\"w\");return b}\r\nfunction ye(a,b){if(cb)return 0;if(!b.includes(\"r\")||a.mode&292){if(b.includes(\"w\")&&!(a.mode&146)||b.includes(\"x\")&&!(a.mode&73))return 2}else return 2;return 0}function Ae(a,b){if(!S(a.mode))return 54;try{return T(a,b),20}catch(c){}return ye(a,\"wx\")}function Be(a,b,c){try{var d=T(a,b)}catch(e){return e.zb}if(a=ye(a,\"wx\"))return a;if(c){if(!S(d.mode))return 54;if(d===d.parent||\"/\"===ve(d))return 10}else if(S(d.mode))return 31;return 0}function Ce(a){a=od[a];if(!a)throw new Q(8);return a}\r\nfunction De(a,b=-1){a=Object.assign(new te,a);if(-1==b)a:{for(b=0;4096>=b;b++)if(!od[b])break a;throw new Q(33);}a.fd=b;return od[b]=a}function Ee(a,b=-1){a=De(a,b);a.xb?.Ic?.(a);return a}var fe={open(a){a.xb=pe[a.node.rdev].xb;a.xb.open?.(a)},Gb(){throw new Q(70);}};function ae(a,b){pe[a]={xb:b}}\r\nfunction Fe(a,b){var c=\"/\"===b;if(c&&oe)throw new Q(10);if(!c&&b){var d=U(b,{Sb:!1});b=d.path;d=d.node;if(d.Kb)throw new Q(10);if(!S(d.mode))throw new Q(54);}b={type:a,Mc:{},cc:b,sc:[]};a=a.Db(b);a.Db=b;b.root=a;c?oe=a:d&&(d.Kb=b,d.Db&&d.Db.sc.push(b))}function Ge(a,b,c){var d=U(a,{parent:!0}).node;a=Nd(a);if(!a||\".\"===a||\"..\"===a)throw new Q(28);var e=Ae(d,a);if(e)throw new Q(e);if(!d.vb.Pb)throw new Q(63);return d.vb.Pb(d,a,b,c)}function He(a,b=438){return Ge(a,b&4095|32768,0)}\r\nfunction W(a){return Ge(a,16895,0)}function Ie(a,b,c){\"undefined\"==typeof c&&(c=b,b=438);return Ge(a,b|8192,c)}function Je(a,b){if(!Qd(a))throw new Q(44);var c=U(b,{parent:!0}).node;if(!c)throw new Q(44);b=Nd(b);var d=Ae(c,b);if(d)throw new Q(d);if(!c.vb.symlink)throw new Q(63);c.vb.symlink(c,b,a)}function Ke(a){var b=U(a,{parent:!0}).node;a=Nd(a);var c=T(b,a),d=Be(b,a,!0);if(d)throw new Q(d);if(!b.vb.rmdir)throw new Q(63);if(c.Kb)throw new Q(10);b.vb.rmdir(b,a);he(c)}\r\nfunction Le(a){var b=U(a,{parent:!0}).node;if(!b)throw new Q(44);a=Nd(a);var c=T(b,a),d=Be(b,a,!1);if(d)throw new Q(d);if(!b.vb.unlink)throw new Q(63);if(c.Kb)throw new Q(10);b.vb.unlink(b,a);he(c)}function Me(a,b){a=U(a,{Ob:!b}).node;if(!a)throw new Q(44);if(!a.vb.Fb)throw new Q(63);return a.vb.Fb(a)}function Ne(a){return Me(a,!0)}function Oe(a,b){a=\"string\"==typeof a?U(a,{Ob:!0}).node:a;if(!a.vb.Cb)throw new Q(63);a.vb.Cb(a,{mode:b&4095|a.mode&-4096,ctime:Date.now()})}\r\nfunction Pe(a,b,c=438){if(\"\"===a)throw new Q(44);if(\"string\"==typeof b){var d={r:0,\"r+\":2,w:577,\"w+\":578,a:1089,\"a+\":1090}[b];if(\"undefined\"==typeof d)throw Error(`Unknown file open mode: ${b}`);b=d}c=b&64?c&4095|32768:0;\"object\"==typeof a?d=a:(a=U(a,{Ob:!(b&131072),tc:!0}),d=a.node,a=a.path);var e=!1;if(b&64)if(d){if(b&128)throw new Q(20);}else d=Ge(a,c,0),e=!0;if(!d)throw new Q(44);8192===(d.mode&61440)&&(b&=-513);if(b&65536&&!S(d.mode))throw new Q(54);if(!e&&(c=d?40960===(d.mode&61440)?32:S(d.mode)&&\r\n(\"r\"!==ze(b)||b&512)?31:ye(d,ze(b)):44))throw new Q(c);if(b&512&&!e){c=d;c=\"string\"==typeof c?U(c,{Ob:!0}).node:c;if(!c.vb.Cb)throw new Q(63);if(S(c.mode))throw new Q(31);if(32768!==(c.mode&61440))throw new Q(28);if(e=ye(c,\"w\"))throw new Q(e);c.vb.Cb(c,{size:0,timestamp:Date.now()})}b&=-131713;d=De({node:d,path:ve(d),flags:b,seekable:!0,position:0,xb:d.xb,yc:[],error:!1});d.xb.open&&d.xb.open(d);!x.logReadFiles||b&1||a in se||(se[a]=1);return d}\r\nfunction pd(a){if(null===a.fd)throw new Q(8);a.Tb&&(a.Tb=null);try{a.xb.close&&a.xb.close(a)}catch(b){throw b;}finally{od[a.fd]=null}a.fd=null}function Qe(a,b,c){if(null===a.fd)throw new Q(8);if(!a.seekable||!a.xb.Gb)throw new Q(70);if(0!=c&&1!=c&&2!=c)throw new Q(28);a.position=a.xb.Gb(a,b,c);a.yc=[]}\r\nfunction Re(a,b,c,d,e,f){if(0>d||0>e)throw new Q(28);if(null===a.fd)throw new Q(8);if(0===(a.flags&2097155))throw new Q(8);if(S(a.node.mode))throw new Q(31);if(!a.xb.write)throw new Q(28);a.seekable&&a.flags&1024&&Qe(a,0,2);var g=\"undefined\"!=typeof e;if(!g)e=a.position;else if(!a.seekable)throw new Q(70);b=a.xb.write(a,b,c,d,e,f);g||(a.position+=b);return b}\r\nfunction sa(a,b,c){bb=!0;a??=x.stdin;b??=x.stdout;c??=x.stderr;a?X(\"/dev\",\"stdin\",a):Je(\"/dev/tty\",\"/dev/stdin\");b?X(\"/dev\",\"stdout\",null,b):Je(\"/dev/tty\",\"/dev/stdout\");c?X(\"/dev\",\"stderr\",null,c):Je(\"/dev/tty1\",\"/dev/stderr\");Pe(\"/dev/stdin\",0);Pe(\"/dev/stdout\",1);Pe(\"/dev/stderr\",1)}function Se(a,b){a=\"string\"==typeof a?a:ve(a);for(b=b.split(\"/\").reverse();b.length;){var c=b.pop();if(c){var d=Ld(a+\"/\"+c);try{W(d)}catch(e){}a=d}}return d}\r\nfunction Te(a,b,c,d){a=Ld((\"string\"==typeof a?a:ve(a))+\"/\"+b);return He(a,ne(c,d))}function le(a,b,c,d,e,f){var g=b;a&&(a=\"string\"==typeof a?a:ve(a),g=b?Ld(a+\"/\"+b):a);a=ne(d,e);g=He(g,a);if(c){if(\"string\"==typeof c){b=Array(c.length);d=0;for(e=c.length;d<e;++d)b[d]=c.charCodeAt(d);c=b}Oe(g,a|146);b=Pe(g,577);Re(b,c,0,c.length,0,f);pd(b);Oe(g,a)}}\r\nfunction X(a,b,c,d){a=Ld((\"string\"==typeof a?a:ve(a))+\"/\"+b);b=ne(!!c,!!d);X.bc??(X.bc=64);var e=X.bc++<<8|0;ae(e,{open(f){f.seekable=!1},close(){d?.buffer?.length&&d(10)},read(f,g,k,l){for(var n=0,m=0;m<l;m++){try{var q=c()}catch(B){throw new Q(29);}if(void 0===q&&0===n)throw new Q(6);if(null===q||void 0===q)break;n++;g[k+m]=q}n&&(f.node.atime=Date.now());return n},write(f,g,k,l){for(var n=0;n<l;n++)try{d(g[k+n])}catch(m){throw new Q(29);}l&&(f.node.mtime=f.node.ctime=Date.now());return n}});return Ie(a,\r\nb,e)}function Ue(a){if(!(a.qc||a.rc||a.link||a.wb)){if(\"undefined\"!=typeof XMLHttpRequest)throw Error(\"Lazy loading should have been performed (contents set) in createLazyFile, but it was not. Lazy loading only works in web workers. Use --embed-file or --preload-file in emcc on the main thread.\");try{a.wb=Aa(a.url),a.yb=a.wb.length}catch(b){throw new Q(29);}}}\r\nfunction Ve(a,b,c,d,e){class f{Nb=!1;Bb=[];Mb=void 0;hc=0;fc=0;get(m){if(!(m>this.length-1||0>m)){var q=m%this.chunkSize;return this.Mb(m/this.chunkSize|0)[q]}}ic(m){this.Mb=m}Wb(){var m=new XMLHttpRequest;m.open(\"HEAD\",c,!1);m.send(null);if(!(200<=m.status&&300>m.status||304===m.status))throw Error(\"Couldn't load \"+c+\". Status: \"+m.status);var q=Number(m.getResponseHeader(\"Content-length\")),B,D=(B=m.getResponseHeader(\"Accept-Ranges\"))&&\"bytes\"===B;m=(B=m.getResponseHeader(\"Content-Encoding\"))&&\"gzip\"===\r\nB;var r=1048576;D||(r=q);var t=this;t.ic(E=>{var L=E*r,da=(E+1)*r-1;da=Math.min(da,q-1);if(\"undefined\"==typeof t.Bb[E]){var La=t.Bb;if(L>da)throw Error(\"invalid range (\"+L+\", \"+da+\") or no bytes requested!\");if(da>q-1)throw Error(\"only \"+q+\" bytes available! programmer error!\");var K=new XMLHttpRequest;K.open(\"GET\",c,!1);q!==r&&K.setRequestHeader(\"Range\",\"bytes=\"+L+\"-\"+da);K.responseType=\"arraybuffer\";K.overrideMimeType&&K.overrideMimeType(\"text/plain; charset=x-user-defined\");K.send(null);if(!(200<=\r\nK.status&&300>K.status||304===K.status))throw Error(\"Couldn't load \"+c+\". Status: \"+K.status);L=void 0!==K.response?new Uint8Array(K.response||[]):Yd(K.responseText||\"\");La[E]=L}if(\"undefined\"==typeof t.Bb[E])throw Error(\"doXHR failed!\");return t.Bb[E]});if(m||!q)r=q=1,r=q=this.Mb(0).length,Ea(\"LazyFiles on gzip forces download of the whole file when length is accessed\");this.hc=q;this.fc=r;this.Nb=!0}get length(){this.Nb||this.Wb();return this.hc}get chunkSize(){this.Nb||this.Wb();return this.fc}}\r\nif(\"undefined\"!=typeof XMLHttpRequest){if(!pa)throw\"Cannot do synchronous binary XHRs outside webworkers in modern browsers. Use --embed-file or --preload-file in emcc\";var g=new f;var k=void 0}else k=c,g=void 0;var l=Te(a,b,d,e);g?l.wb=g:k&&(l.wb=null,l.url=k);Object.defineProperties(l,{yb:{get:function(){return this.wb.length}}});var n={};Object.keys(l.xb).forEach(m=>{var q=l.xb[m];n[m]=(...B)=>{Ue(l);return q(...B)}});n.read=(m,q,B,D,r)=>{Ue(l);m=m.node.wb;if(r>=m.length)q=0;else{D=Math.min(m.length-\r\nr,D);if(m.slice)for(var t=0;t<D;t++)q[B+t]=m[r+t];else for(t=0;t<D;t++)q[B+t]=m.get(r+t);q=D}return q};n.Ub=()=>{Ue(l);ib();throw new Q(48);};l.xb=n;return l}var Y={},We=a=>a?Ud(ba(),a):\"\";function Xe(a,b,c){if(\"/\"===b.charAt(0))return b;a=-100===a?\"/\":Ce(a).path;if(0==b.length){if(!c)throw new Q(44);return a}return a+\"/\"+b}\r\nfunction Ye(a,b,c){a=a(b);v()[c>>2]=a.dev;v()[c+4>>2]=a.mode;w()[c+8>>2]=a.nlink;v()[c+12>>2]=a.uid;v()[c+16>>2]=a.gid;v()[c+20>>2]=a.rdev;G=[a.size>>>0,(F=a.size,1<=+Math.abs(F)?0<F?+Math.floor(F/4294967296)>>>0:~~+Math.ceil((F-+(~~F>>>0))/4294967296)>>>0:0)];v()[c+24>>2]=G[0];v()[c+28>>2]=G[1];v()[c+32>>2]=4096;v()[c+36>>2]=a.blocks;b=a.atime.getTime();var d=a.mtime.getTime(),e=a.ctime.getTime();G=[Math.floor(b/1E3)>>>0,(F=Math.floor(b/1E3),1<=+Math.abs(F)?0<F?+Math.floor(F/4294967296)>>>0:~~+Math.ceil((F-\r\n+(~~F>>>0))/4294967296)>>>0:0)];v()[c+40>>2]=G[0];v()[c+44>>2]=G[1];w()[c+48>>2]=b%1E3*1E6;G=[Math.floor(d/1E3)>>>0,(F=Math.floor(d/1E3),1<=+Math.abs(F)?0<F?+Math.floor(F/4294967296)>>>0:~~+Math.ceil((F-+(~~F>>>0))/4294967296)>>>0:0)];v()[c+56>>2]=G[0];v()[c+60>>2]=G[1];w()[c+64>>2]=d%1E3*1E6;G=[Math.floor(e/1E3)>>>0,(F=Math.floor(e/1E3),1<=+Math.abs(F)?0<F?+Math.floor(F/4294967296)>>>0:~~+Math.ceil((F-+(~~F>>>0))/4294967296)>>>0:0)];v()[c+72>>2]=G[0];v()[c+76>>2]=G[1];w()[c+80>>2]=e%1E3*1E6;G=[a.ino>>>\r\n0,(F=a.ino,1<=+Math.abs(F)?0<F?+Math.floor(F/4294967296)>>>0:~~+Math.ceil((F-+(~~F>>>0))/4294967296)>>>0:0)];v()[c+88>>2]=G[0];v()[c+92>>2]=G[1];return 0}var Jd=void 0;\r\nfunction Cb(a,b,c){if(z)return M(3,1,a,b,c);Jd=c;try{var d=Ce(a);switch(b){case 0:var e=P();if(0>e)break;for(;od[e];)e++;return Ee(d,e).fd;case 1:case 2:return 0;case 3:return d.flags;case 4:return e=P(),d.flags|=e,0;case 12:return e=P(),ea()[e+0>>1]=2,0;case 13:case 14:return 0}return-28}catch(f){if(\"undefined\"==typeof Y||\"ErrnoError\"!==f.name)throw f;return-f.zb}}var Ze=(a,b)=>{Xd(a,ba(),b,17)};\r\nfunction Db(a,b){if(z)return M(5,1,a,b);try{if(0===b)return-28;var c=Wd(\"/\")+1;if(b<c)return-68;Xd(\"/\",ba(),a,b);return c}catch(d){if(\"undefined\"==typeof Y||\"ErrnoError\"!==d.name)throw d;return-d.zb}}\r\nfunction Eb(a,b,c){if(z)return M(6,1,a,b,c);Jd=c;try{var d=Ce(a);switch(b){case 21509:return d.tty?0:-59;case 21505:if(!d.tty)return-59;if(d.tty.Jb.nc){a=[3,28,127,21,4,0,1,0,17,19,26,0,18,15,23,22,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0];var e=P();v()[e>>2]=25856;v()[e+4>>2]=5;v()[e+8>>2]=191;v()[e+12>>2]=35387;for(var f=0;32>f;f++)h()[e+f+17]=a[f]||0}return 0;case 21510:case 21511:case 21512:return d.tty?0:-59;case 21506:case 21507:case 21508:if(!d.tty)return-59;if(d.tty.Jb.oc)for(e=P(),v(),v(),v(),v(),\r\na=[],f=0;32>f;f++)a.push(h()[e+f+17]);return 0;case 21519:if(!d.tty)return-59;e=P();return v()[e>>2]=0;case 21520:return d.tty?-28:-59;case 21531:e=P();if(!d.xb.mc)throw new Q(59);return d.xb.mc(d,b,e);case 21523:if(!d.tty)return-59;d.tty.Jb.pc&&(f=[24,80],e=P(),ea()[e>>1]=f[0],ea()[e+2>>1]=f[1]);return 0;case 21524:return d.tty?0:-59;case 21515:return d.tty?0:-59;default:return-28}}catch(g){if(\"undefined\"==typeof Y||\"ErrnoError\"!==g.name)throw g;return-g.zb}}\r\nfunction Fb(a,b,c,d){if(z)return M(9,1,a,b,c,d);Jd=d;try{b=We(b);b=Xe(a,b);var e=d?P():0;return Pe(b,c,e).fd}catch(f){if(\"undefined\"==typeof Y||\"ErrnoError\"!==f.name)throw f;return-f.zb}}\r\nfunction Gb(a,b,c,d){if(z)return M(10,1,a,b,c,d);try{b=We(b);d=We(d);b=Xe(a,b);d=Xe(c,d);a=b;var e=Md(a),f=Md(d),g=Nd(a),k=Nd(d);var l=U(a,{parent:!0});var n=l.node;l=U(d,{parent:!0});var m=l.node;if(!n||!m)throw new Q(44);if(n.Db!==m.Db)throw new Q(75);var q=T(n,g),B=Rd(a,f);if(\".\"!==B.charAt(0))throw new Q(28);B=Rd(d,e);if(\".\"!==B.charAt(0))throw new Q(55);try{var D=T(m,k)}catch(E){}if(q!==D){var r=S(q.mode),t=Be(n,g,r);if(t)throw new Q(t);if(t=D?Be(m,k,r):Ae(m,k))throw new Q(t);if(!n.vb.rename)throw new Q(63);\r\nif(q.Kb||D&&D.Kb)throw new Q(10);if(m!==n&&(t=ye(n,\"w\")))throw new Q(t);he(q);try{n.vb.rename(q,m,k),q.parent=m}catch(E){throw E;}finally{xe(q)}}return 0}catch(E){if(\"undefined\"==typeof Y||\"ErrnoError\"!==E.name)throw E;return-E.zb}}function Hb(a){if(z)return M(11,1,a);try{return a=We(a),Ke(a),0}catch(b){if(\"undefined\"==typeof Y||\"ErrnoError\"!==b.name)throw b;return-b.zb}}\r\nfunction Ib(a,b){if(z)return M(12,1,a,b);try{return a=We(a),Ye(Me,a,b)}catch(c){if(\"undefined\"==typeof Y||\"ErrnoError\"!==c.name)throw c;return-c.zb}}function Jb(a,b,c){if(z)return M(13,1,a,b,c);try{return b=We(b),b=Xe(a,b),0===c?Le(b):512===c?Ke(b):ib(\"Invalid flags passed to unlinkat\"),0}catch(d){if(\"undefined\"==typeof Y||\"ErrnoError\"!==d.name)throw d;return-d.zb}}\r\nvar Kb=()=>ib(\"\"),Lb=a=>{Pa(a,!pa,1,!oa,2097152,!1);Qa()},$e=a=>{if(!$a&&!Ha)try{if(a(),!($a||fd||0<H))try{z?wd(Ia):dc(Ia)}catch(b){kd(b)}}catch(b){kd(b)}},Ra=a=>{\"function\"===typeof Atomics.zc&&(Atomics.zc(v(),a>>2,a).value.then(Ta),a+=128,Atomics.store(v(),a>>2,1))},Ta=()=>{var a=Na();a&&(Ra(a),$e(af))},Mb=(a,b)=>{a==b?setTimeout(Ta):z?postMessage({Qb:a,Eb:\"checkMailbox\"}):(a=dd[a])&&a.postMessage({Eb:\"checkMailbox\"})},bf=[],Nb=(a,b,c,d,e)=>{bf.length=d;b=e>>3;for(c=0;c<d;c++)bf[c]=ja()[b+c];return(0,cf[a])(...bf)},\r\nOb=()=>{fd=!1;H=0},Pb=a=>{z?postMessage({Eb:\"cleanupThread\",wc:a}):sd(dd[a])},Qb=a=>{y&&dd[a].ref()},df={},Yb=()=>performance.timeOrigin+performance.now();function Rb(a,b){if(z)return M(14,1,a,b);df[a]&&(clearTimeout(df[a].id),delete df[a]);if(!b)return 0;var c=setTimeout(()=>{delete df[a];$e(()=>ef(a,performance.timeOrigin+performance.now()))},b);df[a]={id:c,Nc:b};return 0}\r\nvar Sb=(a,b,c,d)=>{var e=(new Date).getFullYear(),f=(new Date(e,0,1)).getTimezoneOffset();e=(new Date(e,6,1)).getTimezoneOffset();var g=Math.max(f,e);w()[a>>2]=60*g;v()[b>>2]=Number(f!=e);b=k=>{var l=Math.abs(k);return`UTC${0<=k?\"-\":\"+\"}${String(Math.floor(l/60)).padStart(2,\"0\")}${String(l%60).padStart(2,\"0\")}`};a=b(f);b=b(e);e<f?(Ze(a,c),Ze(b,d)):(Ze(a,d),Ze(b,c))},ff=1;\r\nfunction Tb(a,b,c,d){if(!(0<=a&&3>=a))return 28;if(0===a)a=Date.now();else if(ff)a=performance.timeOrigin+performance.now();else return 52;a=Math.round(1E6*a);G=[a>>>0,(F=a,1<=+Math.abs(F)?0<F?+Math.floor(F/4294967296)>>>0:~~+Math.ceil((F-+(~~F>>>0))/4294967296)>>>0:0)];v()[d>>2]=G[0];v()[d+4>>2]=G[1];return 0}var Ub=()=>{},Vb=()=>{H+=1;throw\"unwind\";};function Xb(a){if(z)return M(15,1,a);fd=!1;H=0;dc(a)}x._emscripten_force_exit=Xb;\r\nvar Zb=()=>y?require(\"os\").cpus().length:navigator.hardwareConcurrency,$b=a=>{var b=ba().length;a>>>=0;if(a<=b||2147483648<a)return!1;for(var c=1;4>=c;c*=2){var d=b*(1+.2/c);d=Math.min(d,a+100663296);a:{d=(Math.min(2147483648,65536*Math.ceil(Math.max(a,d)/65536))-p.buffer.byteLength+65535)/65536|0;try{p.grow(d);u();var e=1;break a}catch(f){}e=void 0}if(e)return!0}return!1},gf={},jf=()=>{if(!hf){var a={USER:\"web_user\",LOGNAME:\"web_user\",PATH:\"/\",PWD:\"/\",HOME:\"/home/web_user\",LANG:(\"object\"==typeof navigator&&\r\nnavigator.languages&&navigator.languages[0]||\"C\").replace(\"-\",\"_\")+\".UTF-8\",_:xa||\"./this.program\"},b;for(b in gf)void 0===gf[b]?delete a[b]:a[b]=gf[b];var c=[];for(b in a)c.push(`${b}=${a[b]}`);hf=c}return hf},hf;function bc(a,b){if(z)return M(16,1,a,b);var c=0;jf().forEach((d,e)=>{var f=b+c;e=w()[a+4*e>>2]=f;for(f=0;f<d.length;++f)h()[e++]=d.charCodeAt(f);h()[e]=0;c+=d.length+1});return 0}\r\nfunction cc(a,b){if(z)return M(17,1,a,b);var c=jf();w()[a>>2]=c.length;var d=0;c.forEach(e=>d+=e.length+1);w()[b>>2]=d;return 0}function ec(a){if(z)return M(18,1,a);try{var b=Ce(a);pd(b);return 0}catch(c){if(\"undefined\"==typeof Y||\"ErrnoError\"!==c.name)throw c;return c.zb}}\r\nfunction fc(a,b,c,d){if(z)return M(19,1,a,b,c,d);try{a:{var e=Ce(a);a=b;for(var f,g=b=0;g<c;g++){var k=w()[a>>2],l=w()[a+4>>2];a+=8;var n=e,m=h(),q=f;if(0>l||0>q)throw new Q(28);if(null===n.fd)throw new Q(8);if(1===(n.flags&2097155))throw new Q(8);if(S(n.node.mode))throw new Q(31);if(!n.xb.read)throw new Q(28);var B=\"undefined\"!=typeof q;if(!B)q=n.position;else if(!n.seekable)throw new Q(70);var D=n.xb.read(n,m,k,l,q);B||(n.position+=D);var r=D;if(0>r){var t=-1;break a}b+=r;if(r<l)break;\"undefined\"!=\r\ntypeof f&&(f+=r)}t=b}w()[d>>2]=t;return 0}catch(E){if(\"undefined\"==typeof Y||\"ErrnoError\"!==E.name)throw E;return E.zb}}\r\nfunction gc(a,b,c,d,e){if(z)return M(20,1,a,b,c,d,e);b=c+2097152>>>0<4194305-!!b?(b>>>0)+4294967296*c:NaN;try{if(isNaN(b))return 61;var f=Ce(a);Qe(f,b,d);G=[f.position>>>0,(F=f.position,1<=+Math.abs(F)?0<F?+Math.floor(F/4294967296)>>>0:~~+Math.ceil((F-+(~~F>>>0))/4294967296)>>>0:0)];v()[e>>2]=G[0];v()[e+4>>2]=G[1];f.Tb&&0===b&&0===d&&(f.Tb=null);return 0}catch(g){if(\"undefined\"==typeof Y||\"ErrnoError\"!==g.name)throw g;return g.zb}}\r\nfunction hc(a,b,c,d){if(z)return M(21,1,a,b,c,d);try{a:{var e=Ce(a);a=b;for(var f,g=b=0;g<c;g++){var k=w()[a>>2],l=w()[a+4>>2];a+=8;var n=Re(e,h(),k,l,f);if(0>n){var m=-1;break a}b+=n;if(n<l)break;\"undefined\"!=typeof f&&(f+=n)}m=b}w()[d>>2]=m;return 0}catch(q){if(\"undefined\"==typeof Y||\"ErrnoError\"!==q.name)throw q;return q.zb}}\r\nvar Xc=a=>a,kf=a=>{var b=Wd(a)+1,c=gd(b);Xd(a,ba(),c,b);return c},lf=(a,b,c,d)=>{var e={string:n=>{var m=0;null!==n&&void 0!==n&&0!==n&&(m=kf(n));return m},array:n=>{var m=gd(n.length);h().set(n,m);return m}};a=x[\"_\"+a];var f=[],g=0;if(d)for(var k=0;k<d.length;k++){var l=e[c[k]];l?(0===g&&(g=I()),f[k]=l(d[k])):f[k]=d[k]}c=a(...f);return c=function(n){0!==g&&J(g);return\"string\"===b?We(n):\"boolean\"===b?!!n:n}(c)};z||Va.unshift(()=>{gb(\"loading-workers\");hb(\"loading-workers\")});re=Array(4096);Fe(R,\"/\");\r\nW(\"/tmp\");W(\"/home\");W(\"/home/web_user\");(function(){W(\"/dev\");ae(259,{read:()=>0,write:(d,e,f,g)=>g,Gb:()=>0});Ie(\"/dev/null\",259);$d(1280,ce);$d(1536,de);Ie(\"/dev/tty\",1280);Ie(\"/dev/tty1\",1536);var a=new Uint8Array(1024),b=0,c=()=>{0===b&&(b=Pd(a).byteLength);return a[--b]};X(\"/dev\",\"random\",c);X(\"/dev\",\"urandom\",c);W(\"/dev/shm\");W(\"/dev/shm/tmp\")})();\r\n(function(){W(\"/proc\");var a=W(\"/proc/self\");W(\"/proc/self/fd\");Fe({Db(){var b=ge(a,\"fd\",16895,73);b.xb={Gb:R.xb.Gb};b.vb={lookup(c,d){c=+d;var e=Ce(c);c={parent:null,Db:{cc:\"fake\"},vb:{readlink:()=>e.path},id:c+1};return c.parent=c},readdir(){return Array.from(od.entries()).filter(([,c])=>c).map(([c])=>c.toString())}};return b}},\"/proc/self/fd\")})();x.FS_createPath=Se;x.FS_createDataFile=le;x.FS_createPreloadedFile=me;x.FS_unlink=Le;x.FS_createLazyFile=Ve;x.FS_createDevice=X;R.Zb=new Q(44);\r\nR.Zb.stack=\"<generic error, no stack>\";\r\nvar cf=[Yc,ld,Id,Cb,function(a,b){if(z)return M(4,1,a,b);try{var c=Ce(a);return Ye(Me,c.path,b)}catch(d){if(\"undefined\"==typeof Y||\"ErrnoError\"!==d.name)throw d;return-d.zb}},Db,Eb,function(a,b){if(z)return M(7,1,a,b);try{return a=We(a),Ye(Ne,a,b)}catch(c){if(\"undefined\"==typeof Y||\"ErrnoError\"!==c.name)throw c;return-c.zb}},function(a,b,c,d){if(z)return M(8,1,a,b,c,d);try{b=We(b);var e=d&256;b=Xe(a,b,d&4096);return Ye(e?Ne:Me,b,c)}catch(f){if(\"undefined\"==typeof Y||\"ErrnoError\"!==f.name)throw f;\r\nreturn-f.zb}},Fb,Gb,Hb,Ib,Jb,Rb,Xb,bc,cc,ec,fc,gc,hc],qb,Z;\r\n(async function(){function a(d,e){Z=d.exports;qd.push(Z.Na);vd=Z.Ma;Wa.unshift(Z.Ia);Ga=e;hb(\"wasm-instantiate\");return Z}gb(\"wasm-instantiate\");var b=pb();if(x.instantiateWasm)try{return x.instantiateWasm(b,a)}catch(d){C(`Module.instantiateWasm callback failed with error: ${d}`),ma(d)}if(z)return new Promise(d=>{Ja=e=>{var f=new WebAssembly.Instance(e,pb());a(f,e);d()}});kb??=jb(\"rapfi-multi-simd128.wasm\")?\"rapfi-multi-simd128.wasm\":x.locateFile?x.locateFile(\"rapfi-multi-simd128.wasm\",A):A+\"rapfi-multi-simd128.wasm\";\r\ntry{var c=await ob(b);a(c.instance,c.module);return c}catch(d){ma(d)}})();x._gomocupLoopOnce=()=>(x._gomocupLoopOnce=Z.Ja)();var Na=()=>(Na=Z.Ka)();x._main=(a,b)=>(x._main=Z.La)(a,b);\r\nvar mf=x.__emscripten_proxy_main=(a,b)=>(mf=x.__emscripten_proxy_main=Z.Oa)(a,b),md=()=>(md=Z.Pa)(),Pa=(a,b,c,d,e,f)=>(Pa=Z.Qa)(a,b,c,d,e,f),Ua=()=>(Ua=Z.Ra)(),nd=a=>(nd=Z.Sa)(a),hd=(a,b,c,d,e)=>(hd=Z.Ta)(a,b,c,d,e),rd=a=>(rd=Z.Ua)(a),wd=a=>(wd=Z.Va)(a),ef=(a,b)=>(ef=Z.Wa)(a,b),af=()=>(af=Z.Xa)(),O=(a,b)=>(O=Z.Ya)(a,b),Fd=a=>(Fd=Z.Za)(a),td=(a,b)=>(td=Z._a)(a,b),J=a=>(J=Z.$a)(a),gd=a=>(gd=Z.ab)(a),I=()=>(I=Z.bb)(),Dd=a=>(Dd=Z.cb)(a),Ad=a=>(Ad=Z.db)(a),Gd=(a,b,c)=>(Gd=Z.eb)(a,b,c),Bd=a=>(Bd=Z.fb)(a),\r\nnf=x.dynCall_jiii=(a,b,c,d)=>(nf=x.dynCall_jiii=Z.gb)(a,b,c,d),of=x.dynCall_viiij=(a,b,c,d,e,f)=>(of=x.dynCall_viiij=Z.hb)(a,b,c,d,e,f),pf=x.dynCall_vijii=(a,b,c,d,e,f)=>(pf=x.dynCall_vijii=Z.ib)(a,b,c,d,e,f),qf=x.dynCall_j=a=>(qf=x.dynCall_j=Z.jb)(a),rf=x.dynCall_iij=(a,b,c,d)=>(rf=x.dynCall_iij=Z.kb)(a,b,c,d),sf=x.dynCall_iiiiij=(a,b,c,d,e,f,g)=>(sf=x.dynCall_iiiiij=Z.lb)(a,b,c,d,e,f,g),tf=x.dynCall_ji=(a,b)=>(tf=x.dynCall_ji=Z.mb)(a,b),uf=x.dynCall_vij=(a,b,c,d)=>(uf=x.dynCall_vij=Z.nb)(a,b,c,\r\nd),vf=x.dynCall_iiiiiiiji=(a,b,c,d,e,f,g,k,l,n)=>(vf=x.dynCall_iiiiiiiji=Z.ob)(a,b,c,d,e,f,g,k,l,n),wf=x.dynCall_viiiiifji=(a,b,c,d,e,f,g,k,l,n)=>(wf=x.dynCall_viiiiifji=Z.pb)(a,b,c,d,e,f,g,k,l,n),xf=x.dynCall_viiiiijiiiii=(a,b,c,d,e,f,g,k,l,n,m,q,B)=>(xf=x.dynCall_viiiiijiiiii=Z.qb)(a,b,c,d,e,f,g,k,l,n,m,q,B),yf=x.dynCall_viij=(a,b,c,d,e)=>(yf=x.dynCall_viij=Z.rb)(a,b,c,d,e),zf=x.dynCall_jii=(a,b,c)=>(zf=x.dynCall_jii=Z.sb)(a,b,c),Af=x.dynCall_iiij=(a,b,c,d,e)=>(Af=x.dynCall_iiij=Z.tb)(a,b,c,d,e),\r\nBf=x.dynCall_iiiij=(a,b,c,d,e,f)=>(Bf=x.dynCall_iiiij=Z.ub)(a,b,c,d,e,f);function nc(a,b,c){var d=I();try{return N(a)(b,c)}catch(e){J(d);if(e!==e+0)throw e;O(1,0)}}function oc(a,b,c,d){var e=I();try{return N(a)(b,c,d)}catch(f){J(e);if(f!==f+0)throw f;O(1,0)}}function Kc(a,b,c,d){var e=I();try{N(a)(b,c,d)}catch(f){J(e);if(f!==f+0)throw f;O(1,0)}}function Ic(a,b,c){var d=I();try{N(a)(b,c)}catch(e){J(d);if(e!==e+0)throw e;O(1,0)}}\r\nfunction Gc(a){var b=I();try{N(a)()}catch(c){J(b);if(c!==c+0)throw c;O(1,0)}}function lc(a,b){var c=I();try{return N(a)(b)}catch(d){J(c);if(d!==d+0)throw d;O(1,0)}}function uc(a,b,c,d,e,f,g){var k=I();try{return N(a)(b,c,d,e,f,g)}catch(l){J(k);if(l!==l+0)throw l;O(1,0)}}function Hc(a,b){var c=I();try{N(a)(b)}catch(d){J(c);if(d!==d+0)throw d;O(1,0)}}function tc(a,b,c,d,e,f){var g=I();try{return N(a)(b,c,d,e,f)}catch(k){J(g);if(k!==k+0)throw k;O(1,0)}}\r\nfunction Lc(a,b,c,d,e){var f=I();try{N(a)(b,c,d,e)}catch(g){J(f);if(g!==g+0)throw g;O(1,0)}}function pc(a,b,c,d,e){var f=I();try{return N(a)(b,c,d,e)}catch(g){J(f);if(g!==g+0)throw g;O(1,0)}}function Mc(a,b,c,d,e,f){var g=I();try{N(a)(b,c,d,e,f)}catch(k){J(g);if(k!==k+0)throw k;O(1,0)}}function mc(a,b,c){var d=I();try{return N(a)(b,c)}catch(e){J(d);if(e!==e+0)throw e;O(1,0)}}function kc(a){var b=I();try{return N(a)()}catch(c){J(b);if(c!==c+0)throw c;O(1,0)}}\r\nfunction Pc(a,b,c,d,e,f,g,k){var l=I();try{N(a)(b,c,d,e,f,g,k)}catch(n){J(l);if(n!==n+0)throw n;O(1,0)}}function Oc(a,b,c,d,e,f,g){var k=I();try{N(a)(b,c,d,e,f,g)}catch(l){J(k);if(l!==l+0)throw l;O(1,0)}}function rc(a,b,c,d,e,f){var g=I();try{return N(a)(b,c,d,e,f)}catch(k){J(g);if(k!==k+0)throw k;O(1,0)}}function sc(a,b,c,d,e,f,g){var k=I();try{return N(a)(b,c,d,e,f,g)}catch(l){J(k);if(l!==l+0)throw l;O(1,0)}}\r\nfunction Jc(a,b,c,d,e,f,g){var k=I();try{N(a)(b,c,d,e,f,g)}catch(l){J(k);if(l!==l+0)throw l;O(1,0)}}function ic(a,b){var c=I();try{return N(a)(b)}catch(d){J(c);if(d!==d+0)throw d;O(1,0)}}function qc(a,b,c,d,e,f){var g=I();try{return N(a)(b,c,d,e,f)}catch(k){J(g);if(k!==k+0)throw k;O(1,0)}}function vc(a,b,c,d,e,f,g,k){var l=I();try{return N(a)(b,c,d,e,f,g,k)}catch(n){J(l);if(n!==n+0)throw n;O(1,0)}}\r\nfunction wc(a,b,c,d,e,f,g,k,l,n,m,q){var B=I();try{return N(a)(b,c,d,e,f,g,k,l,n,m,q)}catch(D){J(B);if(D!==D+0)throw D;O(1,0)}}function Qc(a,b,c,d,e,f,g,k,l,n,m){var q=I();try{N(a)(b,c,d,e,f,g,k,l,n,m)}catch(B){J(q);if(B!==B+0)throw B;O(1,0)}}function Rc(a,b,c,d,e,f,g,k,l,n,m,q,B,D,r,t){var E=I();try{N(a)(b,c,d,e,f,g,k,l,n,m,q,B,D,r,t)}catch(L){J(E);if(L!==L+0)throw L;O(1,0)}}function jc(a,b,c){var d=I();try{return N(a)(b,c)}catch(e){J(d);if(e!==e+0)throw e;O(1,0)}}\r\nfunction Bc(a,b,c,d){var e=I();try{return rf(a,b,c,d)}catch(f){J(e);if(f!==f+0)throw f;O(1,0)}}function Tc(a,b,c,d,e,f){var g=I();try{of(a,b,c,d,e,f)}catch(k){J(g);if(k!==k+0)throw k;O(1,0)}}function Dc(a,b){var c=I();try{return tf(a,b)}catch(d){J(c);if(d!==d+0)throw d;O(1,0)}}function Wc(a,b,c,d,e,f){var g=I();try{pf(a,b,c,d,e,f)}catch(k){J(g);if(k!==k+0)throw k;O(1,0)}}function Vc(a,b,c,d){var e=I();try{uf(a,b,c,d)}catch(f){J(e);if(f!==f+0)throw f;O(1,0)}}\r\nfunction xc(a,b,c,d,e,f,g,k,l,n){var m=I();try{return vf(a,b,c,d,e,f,g,k,l,n)}catch(q){J(m);if(q!==q+0)throw q;O(1,0)}}function Nc(a,b,c,d,e,f,g,k,l,n){var m=I();try{wf(a,b,c,d,e,f,g,k,l,n)}catch(q){J(m);if(q!==q+0)throw q;O(1,0)}}function Sc(a,b,c,d,e,f,g,k,l,n,m,q,B){var D=I();try{xf(a,b,c,d,e,f,g,k,l,n,m,q,B)}catch(r){J(D);if(r!==r+0)throw r;O(1,0)}}function Uc(a,b,c,d,e){var f=I();try{yf(a,b,c,d,e)}catch(g){J(f);if(g!==g+0)throw g;O(1,0)}}\r\nfunction Fc(a,b,c,d){var e=I();try{return nf(a,b,c,d)}catch(f){J(e);if(f!==f+0)throw f;O(1,0)}}function Ec(a,b,c){var d=I();try{return zf(a,b,c)}catch(e){J(d);if(e!==e+0)throw e;O(1,0)}}function Cc(a){var b=I();try{return qf(a)}catch(c){J(b);if(c!==c+0)throw c;O(1,0)}}function Ac(a,b,c,d,e){var f=I();try{return Af(a,b,c,d,e)}catch(g){J(f);if(g!==g+0)throw g;O(1,0)}}function zc(a,b,c,d,e,f){var g=I();try{return Bf(a,b,c,d,e,f)}catch(k){J(g);if(k!==k+0)throw k;O(1,0)}}\r\nfunction yc(a,b,c,d,e,f,g){var k=I();try{return sf(a,b,c,d,e,f,g)}catch(l){J(k);if(l!==l+0)throw l;O(1,0)}}x.addRunDependency=gb;x.removeRunDependency=hb;x.cwrap=(a,b,c,d)=>{var e=!c||c.every(f=>\"number\"===f||\"boolean\"===f);return\"string\"!==b&&e&&!d?x[\"_\"+a]:(...f)=>lf(a,b,c,f)};x.FS_createPreloadedFile=me;x.FS_unlink=a=>Le(a);x.FS_createPath=Se;x.FS_createDevice=X;x.FS_createDataFile=(a,b,c,d,e,f)=>{le(a,b,c,d,e,f)};x.FS_createLazyFile=Ve;var Cf;fb=function Df(){Cf||Ef();Cf||(fb=Df)};\r\nfunction Ff(a=[]){var b=mf;H+=1;a.unshift(xa);var c=a.length,d=gd(4*(c+1)),e=d;a.forEach(g=>{w()[e>>2]=kf(g);e+=4});w()[e>>2]=0;try{var f=b(c,d);dc(f,!0)}catch(g){kd(g)}}\r\nfunction Ef(){var a=wa;function b(){if(!Cf&&(Cf=!0,x.calledRun=!0,!Ha&&(ab(),z||db(Xa),la(x),x.onRuntimeInitialized?.(),Gf&&Ff(a),!z))){if(x.postRun)for(\"function\"==typeof x.postRun&&(x.postRun=[x.postRun]);x.postRun.length;){var c=x.postRun.shift();Za.unshift(c)}db(Za)}}if(!(0<eb))if(z)la(x),ab();else{if(x.preRun)for(\"function\"==typeof x.preRun&&(x.preRun=[x.preRun]);x.preRun.length;)Va.unshift(x.preRun.shift());db(Va);0<eb||(x.setStatus?(x.setStatus(\"Running...\"),setTimeout(()=>{setTimeout(()=>\r\nx.setStatus(\"\"),1);b()},1)):b())}}if(x.preInit)for(\"function\"==typeof x.preInit&&(x.preInit=[x.preInit]);0<x.preInit.length;)x.preInit.pop()();var Gf=!0;x.noInitialRun&&(Gf=!1);Ef();moduleRtn=na;\r\n\r\n\r\n  return moduleRtn;\r\n}\r\n);\r\n})();\r\nif (typeof exports === 'object' && typeof module === 'object') {\r\n  module.exports = Rapfi;\r\n  // This default export looks redundant, but it allows TS to import this\r\n  // commonjs style module.\r\n  module.exports.default = Rapfi;\r\n} else if (typeof define === 'function' && define['amd'])\r\n  define([], () => Rapfi);\r\nvar isPthread = globalThis.self?.name?.startsWith('em-pthread');\r\nvar isNode = typeof globalThis.process?.versions?.node == 'string';\r\nif (isNode) isPthread = require('worker_threads').workerData === 'em-pthread'\r\n\r\n// When running as a pthread, construct a new instance on startup\r\nisPthread && Rapfi();\r\n"
};
/* QJ_EMBED_END *//* QJ_EMBED_END */
 (function () {
  'use strict';
  const G = window.Gomoku, N = G.N, B = G.B, W = G.W;
  const $ = s => document.querySelector(s);
  const $$ = s => Array.from(document.querySelectorAll(s));

  // ---- 构建号：与 index.html 内联脚本、version.json 三处必须一致 ----
  // 用于识别「浏览器跑的是旧缓存代码」，并在检测到新版本时自动刷新。
  const QJ_BUILD = '20261227-2224';
  window.QJ_BUILD = QJ_BUILD;

  // ---- 版本自动刷新的「忙碌」闸门 ----
  // index.html 的构建号轮询一旦发现新构建就整页刷新。正在对局、在房间里、
  // 或洞察/解题引擎在跑时刷新会直接冲掉进行中的对局与分析（洞察最长可跑数小时），
  // 所以周期检查前先问一句；空闲后下一轮检查照常刷新，不影响「旧页面必刷」这条铁律。
  window.QJ_BUSY = function () {
    try {
      // room / mode / game 离开对应页面后都不会被清空（只有 startLocal/startAI 才重置）。
      // 不看当前页面就判「忙」，用户从房间回首页后闸门会永久闭嘴，一直跑旧代码——
      // 正好是铁律 2 要防的「部署了但用户跑旧缓存」。
      const parts = (location.hash || '').replace(/^#\/?/, '').split('/');
      const isRoomGame = parts[0] === 'game' && parts[1] === 'room';
      if ((parts[0] === 'room' || isRoomGame) && room) return true;
      // 对局页的入口是 #/local 与 #/ai（房间对局才是 #/game/room/CODE），三个都要认。
      const onBoard = parts[0] === 'local' || parts[0] === 'ai' || isRoomGame;
      if (onBoard && game && game.status === 'playing' &&
          (mode === 'local' || mode === 'ai' || mode === 'room')) return true;
      if (insightBusy || puzzleBusy) return true;
      // ★ 教训：过去「洞察工作视图可见就永久拦刷新」，用户一旦停在洞察页，
      // 后面所有修复都送不到（页面一直跑旧代码，旧 bug 反复出现）。
      // 现在只在引擎真正跑（insightBusy）时拦一下避免打断分析；
      // 分析完成 / 暂停查看态一律放行——结果早已写入 localStorage 缓存，
      // 刷新后自动秒开恢复，不会丢。这样既保结果又能把新版本送到用户。
      if (parts[0] === 'insight') {
        if (insightBusy) return true;
      }
      // 拆棋分析进行中也不刷新，避免冲掉正在跑的引擎分析。
      if ((parts[0] === 'analysis') && anRunning) return true;
    } catch (e) { return false; }
    return false;
  };

  // ---- 端侧设计切换：手机启用独立设计系统（mobile.css），桌面保持原样 ----
  // 断点与样式表 760px 一致；触摸设备无论宽度都走手机设计（平板/触屏笔记本）。
  const mobileMQ = window.matchMedia('(max-width:760px)');
  const coarsePointer = window.matchMedia('(pointer:coarse)').matches;
  function applyDeviceMode() {
    const mobile = mobileMQ.matches || (coarsePointer && window.innerWidth <= 1024);
    document.documentElement.classList.toggle('is-mobile', mobile);
    document.documentElement.classList.toggle('is-desktop', !mobile);
    // 地址栏配色跟随主题：手机深色，桌面保持原来米色。
    const themeMeta = document.querySelector('meta[name="theme-color"]');
    if (themeMeta) themeMeta.setAttribute('content', mobile ? '#0f1418' : '#f6f3ed');
    // 通知棋盘按当前容器尺寸重绘（主题切换后 canvas 尺寸可能变化）
    if (window.Gomoku && typeof window.dispatchEvent === 'function') window.dispatchEvent(new Event('resize'));
  }
  applyDeviceMode();
  if (mobileMQ.addEventListener) mobileMQ.addEventListener('change', applyDeviceMode);
  else if (mobileMQ.addListener) mobileMQ.addListener(applyDeviceMode);

  // ---- 手机端：把 App 内嵌浏览器底部工具栏占用高度同步给 CSS ----
  // 部分手机浏览器（尤其 App 内嵌 WebView）会把工具栏浮在页面底部，
  // position:fixed 的导航会被压住。用 visualViewport 算出被遮挡的高度，
  // 写入 --chrome-b，让底部导航与内容 padding 一起上移，避免被盖住。
  let lastChromeB = 0;
  function syncBrowserChrome() {
    const root = document.documentElement;
    if (!root.classList.contains('is-mobile')) { root.style.setProperty('--chrome-b', '0px'); return; }
    const vv = window.visualViewport;
    // 软键盘弹出时 vv.height 会骤减，双指缩放时 vv.scale 也不为 1。
    // 这两种情况都不是「浏览器工具栏遮挡」，此时沿用上一次的取值，
    // 否则底部导航会被凭空顶起 140px 压在键盘上方。
    const ae = document.activeElement;
    const typing = !!ae && !!ae.matches && ae.matches('input,textarea,select,[contenteditable="true"],[contenteditable=""]');
    if (vv && !typing && vv.scale === 1) {
      // innerHeight 含被工具栏覆盖区域，visualViewport.height 是实际可见高度。
      lastChromeB = Math.max(0, Math.round(window.innerHeight - vv.height - vv.offsetTop));
    }
    // 限制在合理范围，避免极端值把导航顶飞。
    root.style.setProperty('--chrome-b', Math.min(lastChromeB, 140) + 'px');
  }
  syncBrowserChrome();
  if (window.visualViewport) {
    window.visualViewport.addEventListener('resize', syncBrowserChrome);
    window.visualViewport.addEventListener('scroll', syncBrowserChrome);
  }
  window.addEventListener('resize', syncBrowserChrome);

  // 云服务公共配置（来自 WorkBuddy 云服务环境）
  const publicConfig = {
    resourceId: 'wbcs_F5l8mSIJ332MP7lQvgPIuc',
    endpoint: 'https://wzq-room.app.workbuddy.host',
    oauthRelayBaseUrl: 'https://www.workbuddy.cn/v2/as/genie-baas/oauth',
    publishableKey: 'wbpk_yrNFgrHmGChd6vxc1D7qYU_5BIWATHookuddnD0C3CRZWp7c0DUzIAa'
  };
  const SDK = window.WorkBuddyCloud;
  const cloud = SDK ? SDK.createWorkBuddyCloud(publicConfig) : null;
  const cloudReady = !!cloud;

  // 用「标签页」维度生成身份：同一浏览器开两个窗口可以分别坐黑/白，
  // 不再因为共用 localStorage 身份导致第二个窗口被当成房主。
  // 不再接受 ?uid= 覆盖身份：座位判定只比 clientId，而房间状态里的成员 id 对所有
  // 客户端可见，带上别人的 id 就能直接冒用其座位/房主权限。
  let clientId = null;
  try { clientId = sessionStorage.getItem('qj_client_id'); } catch (e) { clientId = null; }
  if (!clientId) { clientId = Math.random().toString(36).slice(2, 12); try { sessionStorage.setItem('qj_client_id', clientId); } catch (e) {} }
  // mode: local 本地对战 / ai 人机对弈 / room 联机房间
  let mode = 'local', game = null, history = [], room = null, mySeat = null, roomRev = 0;
  // 人机对弈配置：难度按本站棋力测评刻度标定（约 2000 / 约 2300 / 约 2500 / 约 2800 / 3000+）
  // 棋力只由引擎真实参数（strength / nodesCap / threads）区分，不再用固定思考时间卡棋力。
  // 每步思考时间改为「玩家设定的局时 + 局面复杂度」动态分配，见 aiTimeBudget()。
  // 档位只保留展示名与候选数；线程/哈希/节点预算统一由 engine-profiles.js 决定。
  const AI_LEVELS = {
    2000: { label: '入门', rating: '约 2000', candCount: 5 },
    2300: { label: '提高', rating: '约 2300', candCount: 4 },
    2500: { label: '进阶', rating: '约 2500', candCount: 4 },
    2800: { label: '高手', rating: '约 2800', candCount: 5 },
    3000: { label: '顶尖', rating: '3000+', candCount: 6 }
  };
  // 动态用时（参考 KataGo obviousMovesTimeFactor）：玩家定局时，AI 按剩余时间/预计步数分配，
  // 复杂局面多算、简单局面少算。局时是每方总时间，走完扣实际耗时。
  const AI_TIME_MIN = 1, AI_TIME_MAX = 600; // 每方局时自定义范围（分钟）
  const AI_PLY_ESTIMATE = 46;               // 一盘棋预计总手数（双方），用于估算每步可用时间
  // 前 15 手统一走 Rapfi 满血一选：真实 2500+ 职业选手的开局不会走弱手（开局定式/研究不会走错），
  // 因此把棋力限制（strength/nodesCap/threads）推迟到第 16 手才按所选档位生效。
  // 三档通用，包括 2500——档位差距只体现在中后盘的复杂局面/复杂杀唯一解判断上；
  // 若把开局也按低 strength 压深度，2500 档会连定式都走偏，反而不是「降棋力」而是「降常识」。
  const AI_FULL_POWER_PLIES = 15;
  // 低两档更早进入自身棋力档位，避免 2000/2300 也全程照搬 15 手满血开局。
  const AI_FULL_POWER_BY_LEVEL = { 2000: 7, 2300: 11, 2500: 15, 2800: 15, 3000: 15 };
  function aiFullPowerPlies() { return AI_FULL_POWER_BY_LEVEL[aiLevel] || AI_FULL_POWER_PLIES; }
  function aiIsFullPower() { return !!game && game.moves.length < aiFullPowerPlies(); }
  function aiPowerLabel(full) {
    const st = AI_STYLES[aiStyle];
    if (full && st && st.fromStart) return AI_LEVELS[aiLevel].rating + ' · ' + st.label + ' · 开局满血（前' + aiFullPowerPlies() + '手）';
    return full ? '开局满血一选（前' + aiFullPowerPlies() + '手）' : (AI_LEVELS[aiLevel].rating + ' · ' + AI_STYLES[aiStyle].label);
  }
  // 低两档思考预算也按档位缩短：2000 用 40%，2300 用 65%，2500+ 不变。
  const AI_BUDGET_SCALE = { 2000: 0.4, 2300: 0.65 };
  const AI_STYLES = {
    ultra_conservative: { label: '超保守', note: '极致铁壁：在真实封堵价值与 ≤10% 胜率预算内优先补厚防守，优势局同样稳字当头', fromStart: true },
    defensive:  { label: '保守', note: '稳固防线，优先消解对手威胁' },
    balanced:   { label: '均衡', note: '攻守兼备，完全服从引擎最佳胜率' },
    aggressive: { label: '激进', note: '主动进攻，偏好活三与冲四的压迫手' },
    ultra_aggressive:   { label: '超激进', note: '进攻大师：不冲废四，偏爱活三/四三/双活三/静手做杀与脱离主战场的奇兵，主变验证后愿在 ≤8% 胜率预算内大胆进攻', fromStart: true }
  };
  // 一手交换＝边角开局：黑 1 若下天元或四线及以上的强点，后手一交换即可拿走必胜。
  // 15 路研究结论：26–28 点（F2/G2/H2 及上下镜像）才是真正的基本平衡点；
  // 43 点仅为近似，22 点必败、45 点必胜。AI 坐先手方时只走这组边二线平衡点。
  const ONESWAP_FIRST_POINTS = [[5, 13], [6, 13], [7, 13], [5, 1], [6, 1], [7, 1]];
  function aiOneSwapFirstPoint() {
    const p = ONESWAP_FIRST_POINTS[Math.floor(Math.random() * ONESWAP_FIRST_POINTS.length)];
    return { x: p[0], y: p[1] };
  }
  // AI 坐后手方：对手黑 1 在四线及以上（强点）就交换执黑；越靠边角越弱则保持白棋。
  function aiOneSwapChooseColor(g) {
    const m = g && g.moves[0];
    if (!m) return B;
    const edge = Math.min(m.x, 14 - m.x, m.y, 14 - m.y);
    return edge >= 3 ? B : W;
  }
  let aiLevel = 2300, aiStyle = 'balanced', aiHumanColor = B, aiThinking = false, aiBanned = [], aiLastInfo = '';
  // 动态用时账本：aiGameMinutes 玩家设定局时；aiClock 本方剩余毫秒；aiBudgetLast 最近一步实际分到的预算
  let aiGameMinutes = 10, aiClock = 0, aiBudgetLast = 0, aiLastMoveMs = 0;
  // 人机开局：按《漱星阁开局指南》的平衡打数选开局；aiOpening 为假先方自己选定的开局，
  // aiOpeningMatch 为识别出的对手开局（含对称变换），用于交换 / N 打 / 候选点决策。
  let aiOpening = null, aiOpeningMatch = null;
  // 指南没有该分支的 a 打点时，开局候选交给引擎真实搜索，避免随机点冒充定式。
  let aiCandidatePending = false, aiCandidateCtx = null;
  let pollHandle = null, pollGen = 0, lastPlayedKey = '', knownGameStart = 0;
  let authUser = null, lastRecordKey = '', recordPendingKey = '', recordRetries = {};
  let recordsTab = 'online', localRecords = [], localRecordKey = '', renderedRecords = [], replayState = null;
  let renjuLib = null, renjuLibFiltered = [], renjuLibLimit = 40;
  let libLoaderWorker = null, libLoadPromise = null;
  let pendingCandidates = [], hover = null, timerHandle = null, toastTimer = null;
  let localTimerConfig = null; // 本地对战计时设置，独立于房间配置，保存在本设备
  let soundOn = localStorage.getItem('qj_sound') !== '0';
  let showNumbers = localStorage.getItem('qj_numbers') === '1';
  let showCoords = localStorage.getItem('qj_coords') !== '0';

  /* ---------------- 音效 ---------------- */
  let audioCtx = null, audioOut = null;
  function ensureAudio() {
    if (!audioCtx) audioCtx = new (window.AudioContext || window.webkitAudioContext)();
    if (!audioOut) {
      // 统一输出总线：总增益放大 + 压缩限幅，声音更清晰且不削波失真
      const master = audioCtx.createGain(); master.gain.value = 2.2;
      const comp = audioCtx.createDynamicsCompressor();
      comp.threshold.value = -14; comp.knee.value = 12; comp.ratio.value = 4;
      comp.attack.value = 0.002; comp.release.value = 0.12;
      master.connect(comp).connect(audioCtx.destination);
      audioOut = master;
    }
    if (audioCtx.state === 'suspended') audioCtx.resume();
    return audioCtx;
  }
  let lastStoneSoundIdx = -1;
  function playStone(color) {
    if (!soundOn) return;
    try {
      // Sabaki 皮肤：播放官方 5 个落子声之一，随机且不连着重复（与 Sabaki sound.js 一致）。
      const curTheme = BOARD_THEMES[boardThemeKey];
      if (curTheme && curTheme.sabakiSound && SK_IMG.sounds.length) {
        let idx = Math.floor(Math.random() * SK_IMG.sounds.length);
        if (SK_IMG.sounds.length > 1) {
          while (idx === lastStoneSoundIdx) idx = Math.floor(Math.random() * SK_IMG.sounds.length);
        }
        lastStoneSoundIdx = idx;
        const a = SK_IMG.sounds[idx].cloneNode();
        a.volume = 0.95;
        const pr = a.play();
        if (pr && typeof pr.catch === 'function') pr.catch(() => {});
        return;
      }
      const ctx = ensureAudio(), t = ctx.currentTime;
      // 清脆的“嗒”：极短高频噪声，去掉低闷成分
      const len = Math.floor(ctx.sampleRate * 0.028);
      const buf = ctx.createBuffer(1, len, ctx.sampleRate), data = buf.getChannelData(0);
      for (let i = 0; i < len; i++) data[i] = (Math.random() * 2 - 1) * Math.pow(1 - i / len, 5);
      const src = ctx.createBufferSource(); src.buffer = buf;
      const hp = ctx.createBiquadFilter(); hp.type = 'highpass'; hp.frequency.value = color === B ? 1800 : 2200; hp.Q.value = 0.7;
      const peak = ctx.createBiquadFilter(); peak.type = 'peaking'; peak.frequency.value = color === B ? 3200 : 3800; peak.Q.value = 1.4; peak.gain.value = 8;
      const ng = ctx.createGain(); ng.gain.setValueAtTime(0.5, t); ng.gain.exponentialRampToValueAtTime(0.001, t + 0.045);
      src.connect(hp).connect(peak).connect(ng).connect(audioOut); src.start(t);
      // 短促的木质高频共振，模拟棋子落在木盘上的脆响
      const base = color === B ? 1650 : 1950;
      [1, 1.62].forEach((m, i) => {
        const o = ctx.createOscillator(), g = ctx.createGain();
        o.type = 'sine'; o.frequency.setValueAtTime(base * m, t);
        o.frequency.exponentialRampToValueAtTime(base * m * 0.82, t + 0.022);
        g.gain.setValueAtTime(i ? 0.11 : 0.18, t);
        g.gain.exponentialRampToValueAtTime(0.001, t + (i ? 0.032 : 0.045));
        o.connect(g).connect(audioOut); o.start(t); o.stop(t + 0.06);
      });
      // 低频木质厚度：让"嗒"声不只尖薄，而是有落子的实在感
      const body = ctx.createOscillator(), bg = ctx.createGain();
      body.type = 'triangle'; body.frequency.setValueAtTime(color === B ? 880 : 1040, t);
      body.frequency.exponentialRampToValueAtTime(color === B ? 620 : 740, t + 0.018);
      bg.gain.setValueAtTime(0.09, t); bg.gain.exponentialRampToValueAtTime(0.001, t + 0.03);
      body.connect(bg).connect(audioOut); body.start(t); body.stop(t + 0.035);
    } catch (e) { /* 音频不可用时静默降级 */ }
  }
  function playChime() {
    if (!soundOn) return;
    try {
      const ctx = ensureAudio(), t = ctx.currentTime;
      [523.25, 659.25, 783.99].forEach((f, i) => {
        const o = ctx.createOscillator(), g = ctx.createGain();
        o.type = 'sine'; o.frequency.value = f;
        g.gain.setValueAtTime(0, t + i * 0.1); g.gain.linearRampToValueAtTime(0.12, t + i * 0.1 + 0.015);
        g.gain.exponentialRampToValueAtTime(0.001, t + i * 0.1 + 0.5);
        o.connect(g).connect(audioOut); o.start(t + i * 0.1); o.stop(t + i * 0.1 + 0.55);
      });
    } catch (e) { }
  }
  function playTap() {
    if (!soundOn) return;
    try {
      const ctx = ensureAudio(), t = ctx.currentTime, o = ctx.createOscillator(), g = ctx.createGain();
      o.type = 'sine'; o.frequency.value = 720; g.gain.setValueAtTime(0.05, t); g.gain.exponentialRampToValueAtTime(0.001, t + 0.035);
      o.connect(g).connect(audioOut); o.start(t); o.stop(t + 0.04);
    } catch (e) { }
  }

  /* ---------------- 通用 UI ---------------- */
  function toast(msg) {
    const el = $('#toast'); if (!el) return; el.textContent = msg; el.classList.add('show');
    clearTimeout(toastTimer); toastTimer = setTimeout(() => el.classList.remove('show'), 2100);
  }
  function qjBanner(text) {
    const el = $('#qj-banner');
    if (!el) return;
    el.textContent = text;
    el.hidden = false;
  }
  // 分析线程自动恢复/回退成功后清掉旧的红色错误条，避免「已经能正常分析，红条却一直挂着」。
  function qjClearBanner(re) {
    const el = $('#qj-banner');
    if (!el || el.hidden) return;
    if (re && !re.test(el.textContent || '')) return;
    el.textContent = '';
    el.hidden = true;
    if (/^⚠/.test(document.title)) document.title = '棋间 · 五子棋';
  }
  /* 未捕获异常可视化：任何脚本错误都写明到页面顶部红条 + toast，
     避免出现「点了没反应、也看不出原因」的黑箱。 */
  function qjReportError(label, err) {
    let msg = '';
    try { msg = String((err && (err.message || err.reason)) || err || '未知错误'); } catch (e) { msg = '未知错误'; }
    const text = label + '：' + msg + '（界面 ' + QJ_BUILD + '）';
    try { toast(text); } catch (e) { }
    try { qjBanner(text); } catch (e) { }
    try { if (!/^⚠/.test(document.title)) document.title = '⚠ ' + text; } catch (e) { }
    const st = $('#insight-status'); if (st) st.textContent = text;
    try { console.error('[QJ]', label, err); } catch (e) { }
  }
  window.addEventListener('error', function (e) {
    qjReportError('脚本错误', e && (e.error || e.message));
  });
  window.addEventListener('unhandledrejection', function (e) {
    qjReportError('异步任务失败', e && e.reason);
  });
  function openModal(title, desc, buttons) {
    const card = $('#modal-card');
    card.innerHTML = '<h3>' + title + '</h3><p>' + desc + '</p><div class="modal-actions"></div>';
    const box = card.querySelector('.modal-actions');
    buttons.forEach(b => {
      const el = document.createElement('button');
      el.className = 'btn ' + (b.primary ? 'btn-primary' : 'btn-secondary');
      el.textContent = b.label;
      el.onclick = () => { closeModal(); if (b.onClick) b.onClick(); };
      box.appendChild(el);
    });
    $('#modal').classList.remove('hidden');
    document.body.classList.add('modal-open');
  }
  function closeModal() {
    $('#modal').classList.add('hidden');
    const themeModal = $('#theme-modal');
    if (themeModal) themeModal.classList.add('hidden');
    // 复盘/皮肤弹窗可能仍开着的，避免误解除滚动锁
    if ($('#replay-modal').classList.contains('hidden') && (!themeModal || themeModal.classList.contains('hidden'))) {
      document.body.classList.remove('modal-open');
    }
  }
  function promptName(title, desc, initial, onConfirm) {
    openModal(title, desc, [
      { label: '取消' },
      { label: '确定', primary: true, onClick: () => { } }
    ]);
    const card = $('#modal-card');
    const input = document.createElement('input');
    input.type = 'text'; input.maxLength = 8; input.value = initial || '';
    input.placeholder = '例如：小林';
    input.style.cssText = 'width:100%;padding:10px 12px;border:1px solid #e4dfd4;border-radius:9px;margin-bottom:14px;outline:none';
    card.insertBefore(input, card.querySelector('.modal-actions'));
    const confirm = card.querySelector('.modal-actions .btn-primary');
    confirm.onclick = () => {
      const name = input.value.trim() || ('玩家' + ((mySeat === null ? 0 : mySeat) + 1));
      const ok = onConfirm(name);
      if (ok !== false) closeModal();
    };
    setTimeout(() => { input.focus(); input.select(); }, 30);
  }
  function copyText(text, msg) {
    const done = () => toast(msg || '已复制到剪贴板');
    if (navigator.clipboard && window.isSecureContext) navigator.clipboard.writeText(text).then(done).catch(() => fallback());
    else fallback();
    function fallback() {
      const i = document.createElement('textarea'); i.value = text; document.body.appendChild(i); i.select();
      try { document.execCommand('copy'); done(); } catch (e) { toast('复制失败，请手动复制'); }
      document.body.removeChild(i);
    }
  }
  function appUrl(hash) {
    const u = new URL(location.href);
    u.searchParams.delete('uid'); u.searchParams.delete('r');
    u.hash = hash || location.hash;
    return u.href;
  }
  function esc(s) { return String(s == null ? '' : s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c])); }
  function fmtTime(sec) {
    sec = Math.max(0, Math.ceil(sec));
    return String(Math.floor(sec / 60)).padStart(2, '0') + ':' + String(sec % 60).padStart(2, '0');
  }
  // 玩家卡时钟下方的副标题：加秒制显示加秒量；包干制显示步时（无限时为 ∞）
  function clockSubText(game, color) {
    if (!game || !game.timerEnabled) return '';
    if (game.timeMode === 'increment') return '+' + (game.incrementSec || 5) + '秒/步';
    return game.moveClocks ? '步时 ' + fmtTime(game.moveClocks[color]) : '步时 ∞';
  }

  /* ---------------- 棋盘 / 棋子皮肤 ---------------- */
  // 每套皮肤只描述颜色与质感参数，绘制逻辑共用 drawBoard，保证落子/复盘/PDF 完全一致。
  const BOARD_THEMES = {
    classic: {
      name: '经典木纹', desc: '细密榉木直纹与莹润玻璃子，复刻实体棋盘',
      board: { bg: ['#e9cb8d', '#e3c17e', '#dbb06c'], grain: '#7a501c', grainAlpha: .2, grainMode: 'fine', vignette: 'rgba(120,80,24,.08)', grid: 'rgba(52,42,30,.82)', border: 'rgba(48,38,26,.88)', coord: 'rgba(62,46,26,.72)', star: 'rgba(40,32,20,.9)', last: 'rgba(190,70,40,.9)' },
      pieces: { shadow: 'rgba(35,22,8,.38)', black: ['#5a5d61', '#1d1f22', '#050506'], white: ['#ffffff', '#fafbfa', '#d2d4d5'], blackStroke: 'rgba(0,0,0,.42)', whiteStroke: 'rgba(120,124,128,.38)', blackHi: 'rgba(255,255,255,.16)', whiteHi: 'rgba(255,255,255,.5)', blackNum: 'rgba(255,255,255,.9)', whiteNum: 'rgba(45,45,48,.85)', blackDot: '#f2e4cb', whiteDot: '#9c5c22' },
      win: 'rgba(201,138,66,.92)', winGlow: 'rgba(201,138,66,.8)'
    },
    ebony: {
      name: '深夜黑檀', desc: '黑檀木色棋盘，金色刻线沉稳内敛',
      board: { bg: ['#3c312a', '#251e19', '#15110f'], grain: '#8b6842', grainAlpha: .1, vignette: 'rgba(0,0,0,.5)', grid: 'rgba(216,185,132,.42)', border: 'rgba(232,202,148,.55)', coord: 'rgba(232,202,148,.66)', star: 'rgba(238,210,158,.82)', last: 'rgba(235,184,101,.9)' },
      pieces: { shadow: 'rgba(0,0,0,.6)', black: ['#626c78', '#252c35', '#05080c'], white: ['#fffdf4', '#e9e3cf', '#b9af93'], blackStroke: 'rgba(0,0,0,.7)', whiteStroke: 'rgba(80,70,50,.55)', blackHi: 'rgba(180,210,255,.16)', whiteHi: 'rgba(255,255,255,.7)', blackNum: 'rgba(255,255,255,.9)', whiteNum: 'rgba(60,50,35,.85)', blackDot: '#e8c07a', whiteDot: '#7a5423' },
      win: 'rgba(235,184,101,.95)', winGlow: 'rgba(235,184,101,.8)'
    },
    jade: {
      name: '青玉竹林', desc: '竹青底盘配玉质棋子，清雅通透',
      board: { bg: ['#dcead6', '#bed5b6', '#90ae8b'], grain: '#4f7a52', grainAlpha: .12, vignette: 'rgba(28,72,40,.16)', grid: 'rgba(34,70,42,.7)', border: 'rgba(28,60,35,.82)', coord: 'rgba(30,66,40,.72)', star: 'rgba(28,60,35,.86)', last: 'rgba(190,115,45,.88)' },
      pieces: { shadow: 'rgba(22,50,28,.4)', black: ['#5f6769', '#252c2e', '#060909'], white: ['#ffffff', '#f4f7f1', '#cdd8c9'], blackStroke: 'rgba(0,0,0,.55)', whiteStroke: 'rgba(90,110,90,.5)', blackHi: 'rgba(220,255,225,.16)', whiteHi: 'rgba(255,255,255,.72)', blackNum: 'rgba(255,255,255,.9)', whiteNum: 'rgba(45,65,48,.85)', blackDot: '#d8eccf', whiteDot: '#6b8c5b' },
      win: 'rgba(190,115,45,.92)', winGlow: 'rgba(190,115,45,.8)'
    },
    marble: {
      name: '云石纹', desc: '冷白大理石纹路，黑白子对比鲜明',
      board: { bg: ['#f7f7f5', '#e8e9e6', '#d5d8d6'], grain: '#9aa0a0', grainAlpha: .1, vignette: 'rgba(90,100,110,.12)', grid: 'rgba(60,70,80,.62)', border: 'rgba(50,60,70,.78)', coord: 'rgba(60,70,80,.7)', star: 'rgba(50,60,70,.85)', last: 'rgba(150,90,50,.85)' },
      pieces: { shadow: 'rgba(60,70,80,.36)', black: ['#5b656d', '#20272d', '#05080b'], white: ['#ffffff', '#f7f7f7', '#d8d8d8'], blackStroke: 'rgba(0,0,0,.6)', whiteStroke: 'rgba(120,130,140,.5)', blackHi: 'rgba(255,255,255,.14)', whiteHi: 'rgba(255,255,255,.68)', blackNum: 'rgba(255,255,255,.9)', whiteNum: 'rgba(55,60,65,.85)', blackDot: '#e8eef2', whiteDot: '#8a6a52' },
      win: 'rgba(120,130,145,.95)', winGlow: 'rgba(120,130,145,.8)'
    },
    maple: {
      name: '枫叶暖木', desc: '红枫木暖色纹理，棋子温润哑光',
      board: { bg: ['#f2c79b', '#e3a472', '#c47c45'], grain: '#9a4f22', grainAlpha: .14, vignette: 'rgba(120,45,10,.18)', grid: 'rgba(80,38,16,.76)', border: 'rgba(70,30,12,.86)', coord: 'rgba(90,45,20,.72)', star: 'rgba(70,30,12,.88)', last: 'rgba(90,45,20,.9)' },
      pieces: { shadow: 'rgba(80,30,5,.4)', black: ['#6d645d', '#302a26', '#0a0807'], white: ['#fffaf0', '#f0e7d6', '#c9bca6'], blackStroke: 'rgba(0,0,0,.55)', whiteStroke: 'rgba(130,100,70,.5)', blackHi: 'rgba(255,235,205,.14)', whiteHi: 'rgba(255,255,255,.65)', blackNum: 'rgba(255,248,235,.9)', whiteNum: 'rgba(60,45,30,.85)', blackDot: '#f4e2c8', whiteDot: '#9a5b28' },
      win: 'rgba(138,66,30,.94)', winGlow: 'rgba(138,66,30,.8)'
    },
    nebula: {
      name: '深蓝星云', desc: '幽蓝棋盘与冷光棋子，夜色对弈',
      board: { bg: ['#2e5075', '#1b3552', '#0c1b31'], grain: '#7aa8d6', grainAlpha: .1, vignette: 'rgba(0,5,20,.55)', grid: 'rgba(185,216,255,.4)', border: 'rgba(205,232,255,.56)', coord: 'rgba(205,232,255,.66)', star: 'rgba(225,242,255,.85)', last: 'rgba(255,200,110,.9)' },
      pieces: { shadow: 'rgba(0,5,20,.6)', black: ['#5c7690', '#1e2e40', '#050a12'], white: ['#ffffff', '#e9f3ff', '#b6cde6'], blackStroke: 'rgba(0,0,0,.7)', whiteStroke: 'rgba(110,150,190,.5)', blackHi: 'rgba(150,210,255,.2)', whiteHi: 'rgba(255,255,255,.75)', blackNum: 'rgba(230,245,255,.92)', whiteNum: 'rgba(40,60,85,.9)', blackDot: '#9fd4ff', whiteDot: '#4a86b8' },
      win: 'rgba(127,209,255,.95)', winGlow: 'rgba(127,209,255,.8)'
    },
    lizzie: {
      name: 'Lizzie 原木', desc: 'Lizzie 官方原版榉木棋盘与立体棋子，原样照抄', texture: 'board', stoneTex: true,
      board: { bg: ['#e6bf82', '#dfb476', '#d6a868'], grain: '#8b5a21', grainAlpha: 0, vignette: 'rgba(94,54,13,.10)', grid: 'rgba(70,48,24,.72)', border: 'rgba(54,35,15,.82)', coord: 'rgba(69,45,20,.72)', star: 'rgba(54,35,15,.88)', last: 'rgba(180,105,35,.9)' },
      pieces: { shadow: 'rgba(30,18,6,.36)', black: ['#5a5d61', '#1d1f22', '#050506'], white: ['#ffffff', '#fafbfa', '#d2d4d5'], blackStroke: 'rgba(0,0,0,.35)', whiteStroke: 'rgba(120,124,128,.32)', blackHi: 'rgba(255,255,255,.14)', whiteHi: 'rgba(255,255,255,.5)', blackNum: 'rgba(255,255,255,.92)', whiteNum: 'rgba(45,45,48,.9)', blackDot: '#f2e4cb', whiteDot: '#9c5c22' },
      win: 'rgba(201,138,66,.92)', winGlow: 'rgba(201,138,66,.8)'
    },
    // 榉木经典：经典木纹的浅色板与线条 + Lizzie 自然木纹纹理 + Lizzie 立体棋子。
    // bg 用经典色板（供皮肤面板预览缩略图与贴图未就绪时的渐变兜底），底纹实际走调色贴图。
    amber: {
      name: '榉木经典', desc: '经典木纹浅色 + Lizzie 自然纹理 + 原版立体棋子', texture: 'boardClassic', stoneTex: true,
      board: { bg: ['#e9cb8d', '#e3c17e', '#dbb06c'], grain: '#7a501c', grainAlpha: 0, vignette: 'rgba(120,80,24,.07)', grid: 'rgba(52,42,30,.82)', border: 'rgba(48,38,26,.88)', coord: 'rgba(62,46,26,.72)', star: 'rgba(40,32,20,.9)', last: 'rgba(190,70,40,.9)' },
      pieces: { shadow: 'rgba(35,22,8,.38)', black: ['#5a5d61', '#1d1f22', '#050506'], white: ['#ffffff', '#fafbfa', '#d2d4d5'], blackStroke: 'rgba(0,0,0,.35)', whiteStroke: 'rgba(120,124,128,.32)', blackHi: 'rgba(255,255,255,.14)', whiteHi: 'rgba(255,255,255,.5)', blackNum: 'rgba(255,255,255,.92)', whiteNum: 'rgba(45,45,48,.9)', blackDot: '#f2e4cb', whiteDot: '#9c5c22' },
      win: 'rgba(201,138,66,.92)', winGlow: 'rgba(201,138,66,.8)'
    },
    // Sabaki 默认皮肤：官方 board.png 木纹 + 官方黑白棋子 SVG + 官方落子声。
    // 线色/边框/底色按 Shudan goban.css 的 CSS 变量原样搬（#F1B458 / #5E2E0C / #CA933A）。
    sabaki: {
      name: 'Sabaki 经典', desc: 'Sabaki 官方默认棋盘棋子与清脆落子声，原样照搬', texture: 'board', stoneTex: true, pool: 'sabaki', sabakiSound: true,
      board: { bg: ['#f3bd66', '#f1b458', '#eaa949'], grain: '#5e2e0c', grainAlpha: 0, vignette: 'rgba(23,10,2,.05)', grid: 'rgba(94,46,12,.85)', border: '#ca933a', coord: 'rgba(94,46,12,.8)', star: 'rgba(94,46,12,.92)', last: 'rgba(190,70,40,.9)' },
      pieces: { shadow: 'rgba(23,10,2,.4)', black: ['#636363', '#222222', '#0b0b0b'], white: ['#ffffff', '#e8eeff', '#c9d1ff'], blackStroke: 'rgba(0,0,0,.5)', whiteStroke: 'rgba(195,195,195,.9)', blackHi: 'rgba(255,255,255,.12)', whiteHi: 'rgba(255,255,255,.8)', blackNum: 'rgba(255,255,255,.92)', whiteNum: 'rgba(34,34,34,.9)', blackDot: '#f2e4cb', whiteDot: '#9c5c22' },
      win: 'rgba(201,138,66,.92)', winGlow: 'rgba(201,138,66,.8)'
    }
  };
  // Lizzie 贴图预加载：异步解码，加载完成后统一重绘所有棋盘。
  // boardClassic = Lizzie 自然木纹重调成经典木纹浅色板，供「榉木经典」皮肤用。
  const LZ_IMG = { board: null, boardClassic: null, black: null, white: null, ready: false };
  (function loadLizzieTextures() {
    const P = window.QJ_LIZZIE;
    if (!P || !P.board) return;
    const keys = ['board', 'boardClassic', 'black', 'white'].filter(k => P[k]);
    let done = 0;
    const step = () => { if (++done >= keys.length) { LZ_IMG.ready = true; if (typeof redraw === 'function') redraw(); } };
    keys.forEach(k => {
      const im = new Image();
      im.onload = step; im.onerror = step;
      im.src = P[k];
      LZ_IMG[k] = im;
    });
  })();
  // Sabaki 官方默认贴图（Shudan board.png + 黑白棋子 SVG），独立资源池。
  const SK_IMG = { board: null, black: null, white: null, ready: false, sounds: [] };
  (function loadSabakiTextures() {
    const P = window.QJ_SABAKI;
    if (!P || !P.board) return;
    let done = 0;
    const step = () => { if (++done >= 3) { SK_IMG.ready = true; if (typeof redraw === 'function') redraw(); } };
    ['board', 'black', 'white'].forEach(k => {
      const im = new Image();
      im.onload = step; im.onerror = step;
      im.src = P[k];
      SK_IMG[k] = im;
    });
    // 落子声：5 个官方 mp3 预解码（data URI），播放时随机取一个，避免连着重复。
    try {
      (P.sounds || []).forEach(src => {
        const a = new Audio(); a.preload = 'auto'; a.src = src; SK_IMG.sounds.push(a);
      });
    } catch (e) {}
  })();
  // 按主题返回贴图资源池：sabaki 用 SK_IMG，其余贴图皮肤用 LZ_IMG。
  function skinPool(T) { return T.pool === 'sabaki' ? SK_IMG : LZ_IMG; }
  const THEME_KEYS = Object.keys(BOARD_THEMES);
  let boardThemeKey = 'lizzie';
  try { boardThemeKey = localStorage.getItem('qj_board_theme') || 'lizzie'; } catch (e) {}
  if (!BOARD_THEMES[boardThemeKey]) boardThemeKey = 'lizzie';
  // 迁移：默认必须是 Lizzie 原木贴图。历史上多次出现「打开一次对、再打开又变老竖纹」——
  // 根因是旧页面/旧脚本把 qj_board_theme 写回 classic 等旧值，而一次性迁移标记早已写过不再纠正。
  // 新规则：只有用户「主动点过皮肤面板」（qj_theme_user_picked=1）才尊重其选择；
  // 其余情况每个新构建号都无条件把主题纠正回 lizzie，杜绝旧缓存/旧脚本污染。
  try {
    const MIG_VER = '20261211-2250';
    const userPicked = localStorage.getItem('qj_theme_user_picked') === '1';
    if (!userPicked && localStorage.getItem('qj_theme_lizzie_v2') !== MIG_VER) {
      boardThemeKey = 'lizzie';
      localStorage.setItem('qj_board_theme', 'lizzie');
      localStorage.setItem('qj_theme_lizzie_v2', MIG_VER);
    }
  } catch (e) {}
  // ?theme=xxx 可临时强制主题（分享/验收用），只影响本次会话，不改本地偏好。
  try {
    const forced = new URLSearchParams(location.search).get('theme');
    if (forced && BOARD_THEMES[forced]) boardThemeKey = forced;
  } catch (e) {}
  // 验收诊断：?diag=1 时把运行时主题/贴图状态写进 title，便于无控制台环境读取。
  try {
    if (new URLSearchParams(location.search).get('diag') === '1') {
      setTimeout(() => {
        const L = (typeof QJ_LIZZIE !== 'undefined' && window.QJ_LIZZIE) || {};
        const SK = (typeof QJ_SABAKI !== 'undefined' && window.QJ_SABAKI) || {};
        document.title = 'DIAG build=' + QJ_BUILD + ' theme=' + boardThemeKey +
          ' lzReady=' + (typeof LZ_IMG !== 'undefined' && LZ_IMG.ready) +
          ' skReady=' + (typeof SK_IMG !== 'undefined' && SK_IMG.ready) +
          ' skSounds=' + (typeof SK_IMG !== 'undefined' && SK_IMG.sounds.length) +
          ' assets=' + !!L.board + ' qjl=' + !!(window.QJ_LIZZIE) + ' qjs=' + !!SK.board +
          ' coi=' + (typeof crossOriginIsolated !== 'undefined' ? crossOriginIsolated : 'na') +
          ' sab=' + (typeof SharedArrayBuffer !== 'undefined');
      }, 1500);
    }
  } catch (e) {}

  /* ---------------- 棋盘绘制 ---------------- */
  // 真实棋子的「棋子本体」渲染：主题贴图或球体渐变 + 反光弧 + 描边 + 高光。
  // 拆棋悬停变化复用同一函数，保证变化里的子和盘上已下的子外观完全一致（同尺寸、同材质）。
  function anPaintStoneBody(ctx, x, y, R, c, useStoneTex, T, POOL) {
    if (useStoneTex) {
      ctx.shadowColor = T.pieces.shadow; ctx.shadowBlur = R * .3; ctx.shadowOffsetY = R * .14;
      ctx.drawImage(c === B ? POOL.black : POOL.white, x - R, y - R, R * 2, R * 2);
      ctx.shadowColor = 'transparent';
    } else {
      ctx.shadowColor = T.pieces.shadow; ctx.shadowBlur = R * .38; ctx.shadowOffsetY = R * .18;
      ctx.beginPath(); ctx.arc(x, y, R, 0, Math.PI * 2);
      const g = ctx.createRadialGradient(x - R * .32, y - R * .38, R * .04, x + R * .05, y + R * .08, R * 1.15);
      const shades = c === B ? T.pieces.black : T.pieces.white;
      g.addColorStop(0, shades[0]); g.addColorStop(c === B ? .28 : .42, shades[1]); g.addColorStop(1, shades[2]);
      ctx.fillStyle = g; ctx.fill();
      ctx.shadowColor = 'transparent';
      ctx.save();
      ctx.beginPath(); ctx.arc(x, y, R * .985, 0, Math.PI * 2); ctx.clip();
      const rim = ctx.createLinearGradient(x - R, y - R, x + R, y + R);
      rim.addColorStop(0, 'rgba(255,255,255,0)'); rim.addColorStop(.58, 'rgba(255,255,255,0)');
      rim.addColorStop(1, c === B ? 'rgba(120,126,134,.28)' : 'rgba(150,156,162,.34)');
      ctx.fillStyle = rim; ctx.fillRect(x - R, y - R, R * 2, R * 2);
      ctx.restore();
      ctx.strokeStyle = c === B ? T.pieces.blackStroke : T.pieces.whiteStroke; ctx.lineWidth = .6; ctx.stroke();
      ctx.save();
      ctx.beginPath(); ctx.arc(x, y, R * .93, 0, Math.PI * 2); ctx.clip();
      const hg = ctx.createRadialGradient(x - R * .34, y - R * .42, R * .02, x - R * .34, y - R * .42, R * .72);
      const hi = c === B ? T.pieces.blackHi : T.pieces.whiteHi;
      hg.addColorStop(0, hi); hg.addColorStop(1, 'rgba(255,255,255,0)');
      ctx.fillStyle = hg; ctx.fillRect(x - R, y - R, R * 2, R * 2);
      ctx.restore();
    }
  }

  function drawBoard(canvas, state, opt) {
    opt = opt || {};
    const rect = canvas.getBoundingClientRect();
    if (!rect.width || !rect.height || !isFinite(rect.width) || !isFinite(rect.height)) return;
    // 防御：异常布局下 rect 可能极大，限制画布物理尺寸避免超大位图
    const cssW = Math.min(rect.width, 1400), cssH = Math.min(rect.height, 1400);
    const dpr = Math.min(window.devicePixelRatio || 1, 3);
    canvas.width = Math.round(cssW * dpr); canvas.height = Math.round(cssH * dpr);
    const ctx = canvas.getContext('2d');
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    const S = Math.min(cssW, cssH), pad = S * 0.055, cell = (S - pad * 2) / (N - 1);
    const px = x => pad + x * cell, py = y => pad + y * cell;
    const T = BOARD_THEMES[boardThemeKey] || BOARD_THEMES.classic;
    // 允许调用方覆盖悬停点与候选点（复盘摆棋盘复用棋盘绘制）。
    // pick 步骤的候选点直接画在棋盘上，用户点击棋盘即可选择，不再只依赖坐标按钮。
    const hov = Object.prototype.hasOwnProperty.call(opt, 'hover') ? opt.hover : hover;
    const stepNow = state.status === 'playing' ? G.currentStep(state) : null;
    const pickMode = !Object.prototype.hasOwnProperty.call(opt, 'candidates') && !!(stepNow && stepNow.t === 'pick');
    const cands = Object.prototype.hasOwnProperty.call(opt, 'candidates')
      ? opt.candidates : (pickMode ? (state.candidates || []) : pendingCandidates);

    // 棋盘底纹（按皮肤切换）。贴图皮肤直接用木纹贴图铺满，纹理自然不规则。
    // T.texture 指明用哪张贴图（board=Lizzie 原色 / boardClassic=Lizzie 纹理配经典浅色）。
    const POOL = skinPool(T);
    const texImg = T.texture ? POOL[T.texture] : null;
    const lizzieBoard = texImg && POOL.ready && texImg.complete && texImg.naturalWidth;
    if (lizzieBoard) {
      ctx.drawImage(texImg, 0, 0, S, S);
    } else {
      const wood = ctx.createLinearGradient(0, 0, S, S);
      wood.addColorStop(0, T.board.bg[0]); wood.addColorStop(.45, T.board.bg[1]); wood.addColorStop(1, T.board.bg[2]);
      ctx.fillStyle = wood; ctx.fillRect(0, 0, S, S);
    }
    ctx.save(); ctx.globalAlpha = T.board.grainAlpha; ctx.strokeStyle = T.board.grain;
    if (T.texture) {
      // 贴图皮肤不再叠加程序化木纹。
    } else if (T.board.grainMode === 'fine') {
      // 竖向细密木纹：贴近实体榉木棋盘，纹理沿纵向、细而多、带轻微漂移与浓淡。
      const lines = Math.max(90, Math.round(S / 5));
      for (let i = 0; i < lines; i++) {
        const baseX = (i / lines) * S;
        ctx.lineWidth = Math.max(.35, S * (i % 9 === 0 ? .0009 : .00042));
        ctx.globalAlpha = T.board.grainAlpha * (i % 9 === 0 ? .85 : (.28 + .5 * Math.abs(Math.sin(i * 1.31))));
        ctx.beginPath();
        for (let y = 0; y <= S; y += 14) {
          const dx = Math.sin(y * .011 + i * .63) * S * .0016 + Math.sin(y * .003 + i * .17) * S * .001;
          if (y === 0) ctx.moveTo(baseX + dx, y); else ctx.lineTo(baseX + dx, y);
        }
        ctx.stroke();
      }
      // 稀疏的横向年轮，增强木质天然感（不喧宾夺主）
      ctx.globalAlpha = T.board.grainAlpha * .35;
      ctx.lineWidth = Math.max(.4, S * .0007);
      for (let j = 0; j < 5; j++) {
        const y0 = ((j + 1) / 6) * S;
        ctx.beginPath();
        for (let x = 0; x <= S; x += 16) {
          const dy = Math.sin(x * .006 + j * 2.3) * S * .004;
          if (x === 0) ctx.moveTo(x, y0 + dy); else ctx.lineTo(x, y0 + dy);
        }
        ctx.stroke();
      }
    } else {
      ctx.lineWidth = Math.max(.5, S * .0012);
      for (let i = 0; i < 34; i++) {
        const y = (i / 34) * S + Math.sin(i * 2.1) * 2;
        ctx.beginPath(); ctx.moveTo(0, y);
        for (let x = 0; x <= S; x += 16) ctx.lineTo(x, y + Math.sin(x * .018 + i * 1.7) * (2 + (i % 4)));
        ctx.stroke();
      }
    }
    ctx.restore();
    const vig = ctx.createRadialGradient(S / 2, S / 2, S * .2, S / 2, S / 2, S * .78);
    vig.addColorStop(0, 'rgba(255,255,255,0)'); vig.addColorStop(1, T.board.vignette);
    ctx.fillStyle = vig; ctx.fillRect(0, 0, S, S);

    // 网格与星位
    ctx.strokeStyle = T.board.grid; ctx.lineWidth = Math.max(.8, S * .0016);
    ctx.beginPath();
    for (let i = 0; i < N; i++) {
      ctx.moveTo(px(0), py(i)); ctx.lineTo(px(N - 1), py(i));
      ctx.moveTo(px(i), py(0)); ctx.lineTo(px(i), py(N - 1));
    }
    ctx.stroke();
    // 最外圈边线略粗，贴近实体棋盘观感
    ctx.strokeStyle = T.board.border; ctx.lineWidth = Math.max(1.2, S * .0025);
    ctx.strokeRect(px(0), py(0), px(N - 1) - px(0), py(N - 1) - py(0));
    if (showCoords && !opt.hero) {
      ctx.fillStyle = T.board.coord; ctx.font = Math.max(8, S * .018) + 'px system-ui';
      ctx.textAlign = 'center'; ctx.textBaseline = 'middle';
      for (let i = 0; i < N; i++) {
        ctx.fillText(String(G.coord(i, 0)).charAt(0), px(i), pad * .5);
        ctx.fillText(String(N - i), pad * .45, py(i));
      }
    }
    ctx.fillStyle = T.board.star;
    [[3, 3], [3, 11], [11, 3], [11, 11], [7, 7]].forEach(([x, y]) => {
      ctx.beginPath(); ctx.arc(px(x), py(y), Math.max(2.2, S * .0055), 0, Math.PI * 2); ctx.fill();
    });

    // 最后一手提示框
    if (state.lastMove && !opt.hero) {
      const { x, y } = state.lastMove, r = cell * .26;
      ctx.strokeStyle = T.board.last; ctx.lineWidth = Math.max(1.2, S * .0022);
      ctx.strokeRect(px(x) - r, py(y) - r, r * 2, r * 2);
    }

    // 悬停十字线与虚影
    if (hov && !opt.hero && state.status === 'playing') {
      ctx.save(); ctx.strokeStyle = 'rgba(120,78,32,.18)'; ctx.lineWidth = 1;
      ctx.beginPath(); ctx.moveTo(px(0), py(hov.y)); ctx.lineTo(px(N - 1), py(hov.y));
      ctx.moveTo(px(hov.x), py(0)); ctx.lineTo(px(hov.x), py(N - 1)); ctx.stroke(); ctx.restore();
    }

    // 棋子
    const R = cell * .455;
    const useStoneTex = !!(T.stoneTex && POOL.ready && POOL.black && POOL.white &&
      POOL.black.complete && POOL.white.complete && POOL.black.naturalWidth && POOL.white.naturalWidth);
    for (const m of state.moves) {
      const x = px(m.x), y = py(m.y), c = m.color;
      ctx.save();
      // 原版棋子贴图（Lizzie 蛤棋石 / Sabaki 官方 SVG）或球体渐变，统一走 anPaintStoneBody，
      // 拆棋悬停变化复用同一实现，保证「变化的子」和「已下的子」外观逐像素一致。
      anPaintStoneBody(ctx, x, y, R, c, useStoneTex, T, POOL);
      // numbers 语义：true=强制显示，false=强制隐藏（压过全局 showNumbers），缺省=跟随全局开关。
      const wantNums = opt.numbers === true || (opt.numbers === undefined && showNumbers);
      if (wantNums && !opt.hero) {
        ctx.fillStyle = c === B ? T.pieces.blackNum : T.pieces.whiteNum;
        ctx.textAlign = 'center'; ctx.textBaseline = 'middle';
        if (opt.insight && m.winLabel) {
          // 洞察复盘：手数上移，棋子下半部显示「下这一手的一方」的引擎胜率
          // （行棋方视角）。没有胜率（开局/未算）的棋子保持原来居中样式。
          ctx.font = '700 ' + Math.max(8, R * .6) + 'px system-ui';
          ctx.fillText(String(m.n), x, y - R * .34);
          ctx.font = '700 ' + Math.max(7, R * .56) + 'px system-ui';
          ctx.fillText(m.winLabel, x, y + R * .4);
        } else {
          ctx.font = '600 ' + Math.max(8, R * .72) + 'px system-ui';
          ctx.fillText(String(m.n), x, y + R * .04);
        }
      }
      if (!opt.hero && state.lastMove && state.lastMove.x === m.x && state.lastMove.y === m.y) {
        ctx.beginPath(); ctx.arc(x, y, R * .19, 0, Math.PI * 2);
        ctx.fillStyle = c === B ? T.pieces.blackDot : T.pieces.whiteDot; ctx.fill();
        ctx.lineWidth = 1; ctx.strokeStyle = c === B ? 'rgba(0,0,0,.4)' : 'rgba(255,255,255,.7)'; ctx.stroke();
      }
      ctx.restore();
    }

    // 胜利连线
    if (state.winLine && state.winLine.length) {
      ctx.save(); ctx.strokeStyle = T.win; ctx.lineWidth = Math.max(2, cell * .075);
      ctx.lineCap = 'round'; ctx.shadowColor = T.winGlow; ctx.shadowBlur = 10;
      ctx.beginPath();
      state.winLine.forEach((p, i) => i ? ctx.lineTo(px(p.x), py(p.y)) : ctx.moveTo(px(p.x), py(p.y)));
      ctx.stroke(); ctx.restore();
    }

    // 候选点标记：pick 步骤画成空心编号圈，避免被误认为已落子
    if (cands.length && !opt.hero) {
      cands.forEach((p, i) => {
        const x = px(p.x), y = py(p.y);
        ctx.beginPath(); ctx.arc(x, y, R * .6, 0, Math.PI * 2);
        if (pickMode) {
          ctx.fillStyle = 'rgba(255,248,232,.86)';
          ctx.fill();
          ctx.strokeStyle = '#b87333'; ctx.lineWidth = Math.max(1.4, R * .12); ctx.stroke();
          ctx.beginPath(); ctx.arc(x, y, R * .84, 0, Math.PI * 2);
          ctx.strokeStyle = 'rgba(184,115,51,.45)'; ctx.lineWidth = 1; ctx.stroke();
        } else {
          ctx.fillStyle = 'rgba(201,138,66,.35)'; ctx.fill();
        }
        ctx.fillStyle = pickMode ? '#8a4b12' : '#7a4a16';
        ctx.font = '700 ' + Math.max(9, R * .62) + 'px system-ui';
        ctx.textAlign = 'center'; ctx.textBaseline = 'middle'; ctx.fillText(String(i + 1), x, y);
      });
    }

    // 虚影
    if (hov && !opt.hero && state.status === 'playing') {
      const step = G.currentStep(state);
      const isPick = step && step.t === 'pick';
      const allowed = isPick ? state.candidates.some(p => p.x === hov.x && p.y === hov.y) : true;
      if (allowed && at(state.board, hov.x, hov.y) === G.E) {
        let c = step && step.t === 'move' ? step.color : state.turn;
        ctx.save(); ctx.globalAlpha = .42;
        ctx.beginPath(); ctx.arc(px(hov.x), py(hov.y), R, 0, Math.PI * 2);
        ctx.fillStyle = c === B ? T.pieces.black[1] : T.pieces.white[0]; ctx.fill();
        ctx.restore();
      }
    }
  }
  const at = (b, x, y) => b[y * N + x];

  function redraw() {
    if (!$('#view-game').classList.contains('hidden') && game) drawBoard($('#board-canvas'), game);
    if (!$('#view-home').classList.contains('hidden')) drawHero();
    if (!$('#view-insight').classList.contains('hidden')) {
      const entry = $('#insight-entry');
      if (entry && !entry.classList.contains('hidden')) setupRender();
      else if (insightMoves.length) insightRender();
      // 视图刚显示时画布才有真实宽度，必须重绘一次，否则曲线按隐藏宽度画好后被拉伸压扁。
      requestAnimationFrame(insightDrawCurve);
    }
    if (!$('#view-puzzle').classList.contains('hidden')) puzzleRender();
    // 手数/坐标/皮肤是全局设置：拆棋页与战绩复盘弹窗也必须跟着刷新，
    // 否则在这些页面切换设置后棋盘不更新，看起来「开关没用」。
    if (!$('#view-analysis').classList.contains('hidden') && typeof anDraw === 'function') anDraw();
    if (!$('#replay-modal').classList.contains('hidden') && replayState) replayRender();
  }

  function drawHero() {
    const canvas = $('#hero-canvas'); if (!canvas) return;
    const fake = G.createState('freestyle');
    [[7, 7, B], [7, 8, W], [8, 7, B], [6, 8, W], [9, 6, B], [5, 9, W], [8, 9, B], [6, 6, W], [10, 5, B], [7, 9, W], [9, 8, B]]
      .forEach((p, i) => { const s = { x: p[0], y: p[1], color: p[2], n: i + 1 }; fake.moves.push(s); fake.lastMove = s; });
    drawBoard(canvas, fake, { hero: true });
  }

  function setBoardTheme(key) {
    if (!BOARD_THEMES[key]) return;
    boardThemeKey = key;
    localStorage.setItem('qj_board_theme', key);
    // 用户主动点选皮肤后，迁移逻辑不再覆盖其选择。
    try { localStorage.setItem('qj_theme_user_picked', '1'); } catch (e) {}
    redraw();
    if (!$('#replay-modal').classList.contains('hidden') && replayState) replayRender();
  }

  // 统一棋盘设置条：手数/坐标/皮肤/音效。注入到每个 [data-pref-host] 容器，
  // 所有按钮都带 data-board-pref，共用同一套委托逻辑（见 bindGlobal 的 click 委托）。
  function buildBoardPrefBar() {
    return '<button class="tool-chip" data-board-pref="numbers" title="显示/隐藏手数"><span class="chip-dot"></span>手数</button>' +
      '<button class="tool-chip" data-board-pref="coords" title="显示/隐藏坐标"><span class="chip-dot"></span>坐标</button>' +
      '<button class="tool-chip" data-board-pref="theme" title="切换棋盘皮肤"><span class="chip-dot"></span>皮肤</button>' +
      '<button class="tool-chip" data-board-pref="sound" title="开启/关闭落子音效"><span class="chip-dot"></span>音效</button>';
  }
  function mountBoardPrefBars() {
    $$('[data-pref-host]').forEach(host => {
      if (host.getAttribute('data-pref-mounted') === '1') return;
      host.innerHTML = buildBoardPrefBar();
      host.setAttribute('data-pref-mounted', '1');
    });
    syncBoardPrefs();
  }

  // 同步所有棋盘设置按钮的开关外观：对局/拆棋/解题/洞察/复盘弹窗里同类按钮保持一致。
  function syncBoardPrefs() {
    const state = { numbers: showNumbers, coords: showCoords, sound: soundOn };
    $$('[data-board-pref]').forEach(el => {
      const pref = el.getAttribute('data-board-pref');
      if (pref === 'theme') return;
      const on = !!state[pref];
      el.classList.toggle('active', on);
      el.classList.toggle('sound-off', pref === 'sound' && !on);
      el.setAttribute('aria-pressed', on ? 'true' : 'false');
    });
  }

  function openThemePicker() {
    const modal = $('#theme-modal'), grid = $('#theme-grid');
    if (!modal || !grid) return;
    grid.innerHTML = THEME_KEYS.map(k => {
      const t = BOARD_THEMES[k], active = k === boardThemeKey;
      const bg = t.board.bg.join(',');
      const previewStyle = 'background:linear-gradient(135deg,' + bg + ');--tgrid:' + t.board.grid;
      const blackStyle = 'background:radial-gradient(circle at 32% 28%,' + t.pieces.black.join(',') + ')';
      const whiteStyle = 'background:radial-gradient(circle at 32% 28%,' + t.pieces.white.join(',') + ')';
      return '<button class="theme-item' + (active ? ' selected' : '') + '" data-theme="' + k + '">' +
        '<span class="theme-preview-wrap" style="' + previewStyle + '">' +
        '<b class="theme-stone b" style="' + blackStyle + '"></b>' +
        '<b class="theme-stone w" style="' + whiteStyle + '"></b></span>' +
        '<span class="theme-name">' + esc(t.name) + (active ? '<i>使用中</i>' : '') + '</span>' +
        '<span class="theme-desc">' + esc(t.desc) + '</span></button>';
    }).join('');
    modal.classList.remove('hidden');
    document.body.classList.add('modal-open');
    grid.querySelectorAll('.theme-item').forEach(el => {
      el.onclick = () => {
        const key = el.dataset.theme;
        setBoardTheme(key);
        closeModal();
        toast('已切换为「' + BOARD_THEMES[key].name + '」');
      };
    });
    $('#theme-close').onclick = closeModal;
  }

  /* ================= 拆棋分析（#/analysis） =================
   * 自由摆棋 + Rapfi 引擎实时分析。复用洞察的同一个 worker（含 40MB 权重缓存），
   * 新增 analyze / analyze-stop / analyze-scan 命令；引擎事件由 analysisOnWorkerMessage
   * 独立分发，带 token 校验，不影响洞察/解题/对局。
   */
  let anMoves = [];            // [{x,y,color}] 当前局面（黑先交替，可悔棋重做）
  let anRedo = [];             // 悔棋后的重做栈
  let anToken = 0;             // 分析请求 token（区分新旧搜索）
  let anRunning = false;       // 分析/扫描进行中
  let anMode = 'analysis';     // analysis | scan
  // v317：持续分析意愿（粘性）。旧实现只在 anRunning 为 true 时落子/悔棋/切规则才续算；
  // 引擎在持续分析中自然算尽（算出必杀 / 定式速算 / 终局）会发 analyze-done 把 anRunning 置回 false，
  // 此后落子被当成「未在分析」不再续算，界面停在「引擎就绪 · 可分析」，用户感觉走两手就莫名停下。
  // 这里把「用户在持续分析」独立记录：自然算尽只暂停显示，下一手落子 / 悔棋 / 重做 / 切规则 / 载入仍自动续算；
  // 只有用户主动点停止、扫描、平衡点、计算一手、清空棋盘等才解除。
  let anContinuous = false;
  let anNaturalStopNote = '';  // 自然算尽后状态栏提示（如「本轮已算尽（+M3）· 再落子自动续算」）
  let anWarmTimer = 0, anWarmTries = 0, anWarmInProgress = false, anWarmCheckPending = false; // 静默预热引擎
  let anBootLastStatus = '';   // 最近一次引擎启动进度文案（用户中途点击时立即显示）
  let anStats = null;          // 最近一帧的引擎统计
  let anCands = [];            // 最近一帧的候选 [{win,pv,...}]
  let anScanPoints = [];       // 扫描全盘的每点胜率 [{x,y,win}]
  let anSelCand = 0;           // 当前选中的候选下标（用于高亮变化图）
  let anHover = null;          // 悬停交叉点
  let anHoverCand = -1;        // 悬停命中的候选下标（-1 无）；Lizzie 式悬停变化用
  let anHoverStep = 1;         // 悬停变化当前揭示到第几手（滚轮逐步展开，从 1 起）
  let anHoverScan = null;      // 悬停命中的扫描点 {x,y,win}
  let anFocus = null;          // 单点深算（「只分析此点」）：{x,y,color,pv,win,eval,depth}。非空时引擎把全部算力锁在该点后续变化上
  let anCtxXy = null;          // 右键菜单针对的棋盘点 {x,y}
  let anPinCand = -1;          // 点击路线后钉在棋盘上的候选下标（-1 无）
  let anPinStep = 0;           // 钉住候选揭示到第几手
  let anAiB = false, anAiW = false, anAiTimer = 0, anAiSeq = 0; // AI 执黑/执白与自动落子调度
  let anBalanceOn = false;     // 平衡点模式：正在扫描或已标出平衡点
  let anBalanceMarks = [];     // 扫描得到的平衡点 [{x,y,win,eval}]
  let anScanFmt = 'win';       // 扫描点显示：win 胜率 | score 评分
  try { if (localStorage.getItem('qj_analysis_scanfmt') === 'score') anScanFmt = 'score'; } catch (e) {}
  let anInited = false;
  let anStateRestored = false, anStateSig = '';
  const AN_STATE_KEY = 'qj_analysis_state_v1';
  function anSaveAnalysisState() {
    try {
      const sel = $('#an-rule');
      const rule = sel ? sel.value : '';
      const moves = anMoves.map(m => ({ x: m.x, y: m.y, color: m.color }));
      const sig = rule + '|' + moves.map(m => m.x + ',' + m.y + ',' + m.color).join(';');
      if (sig === anStateSig) return;
      anStateSig = sig;
      localStorage.setItem(AN_STATE_KEY, JSON.stringify({ moves, rule }));
    } catch (e) {}
  }
  function anRestoreAnalysisState() {
    if (anStateRestored) return;
    anStateRestored = true;
    if (anMoves.length) return;
    try {
      const st = JSON.parse(localStorage.getItem(AN_STATE_KEY) || 'null');
      if (!st || !Array.isArray(st.moves) || !st.moves.length) return;
      const moves = st.moves.filter(m => m && Number.isInteger(m.x) && Number.isInteger(m.y) &&
        m.x >= 0 && m.x < N && m.y >= 0 && m.y < N && (m.color === 1 || m.color === 2)).slice(0, N * N);
      if (!moves.length) return;
      anMoves = moves; anRedo = [];
      if (st.rule) anSetRule(st.rule);
    } catch (e) {}
  }
  let anFirstFrameShown = false;   // 本轮分析是否已显示过首帧（首帧立即显示，之后显示节流）
  let anLastPaintAt = 0;           // 上次显示层重绘时间（节流用）
  const AN_PAINT_MS = 200;         // 分析过程中 UI 重绘最小间隔：数据照常每帧更新，显示最多 5 次/秒
  function anThrottledRender() {
    const force = !anFirstFrameShown; // 首帧强制立即显示
    const now = Date.now();
    if (!force && now - anLastPaintAt < AN_PAINT_MS) return;
    anLastPaintAt = now;
    anFirstFrameShown = true; // 首帧渲染完成后才置位，保证首帧一定 force 通过
    anRender(); renderAnPV();
  }

  // ?diag=1 时在拆棋页顶部露出一行只读诊断值，便于直接核对 worker 是否真的进入搜索。
  function anDiag(s) {
    const el = $('#an-debug');
    if (!el || !/[?&]diag=1(?:&|$)/.test(location.search)) return;
    el.classList.remove('hidden');
    el.value = String(s).slice(0, 180);
    document.title = 'DIAG ' + el.value;
  }

  // 下一手颜色按「最后一手取反」而不是手数奇偶——插入黑子/白子后手数奇偶会被打破，
  // 若仍用 %2 判断，插入一个黑子再落子就会错落成黑，整盘颜色全乱。
  function anNextColor() { return anMoves.length && anMoves[anMoves.length - 1].color === W ? B : (anMoves.length && anMoves[anMoves.length - 1].color === B ? W : B); }
  function anBoard() {
    const b = new Int8Array(N * N);
    for (const m of anMoves) b[m.y * N + m.x] = m.color;
    return b;
  }
  function anRuleId() {
    const key = $('#an-rule') ? $('#an-rule').value : 'freestyle';
    return INSIGHT_RULE_ID[key] === undefined ? 0 : INSIGHT_RULE_ID[key];
  }
  const AN_RULE_LABEL = { freestyle: '无禁手', forbidden: '有禁手（连珠）', standard: '六不胜' };
  const AN_RULE_HINT = {
    freestyle: '双方长连算胜，无禁手限制',
    forbidden: '黑方三三 / 四四 / 长连禁手 · 白方长连可胜',
    standard: '双方恰好五连才胜，六连不算胜'
  };
  // 本站规则 key → 拆棋页三种引擎口径（有禁手 4 / 六不胜 1 / 无禁手 0）。
  function anMapRuleKey(key) {
    if (!key) return '';
    if (key === 'freestyle' || key === 'forbidden' || key === 'standard') return key;
    const id = INSIGHT_RULE_ID[key];
    if (id === 4) return 'forbidden';
    if (id === 1) return 'standard';
    if (id === 0 || id === 5) return 'freestyle';
    return '';
  }
  function anSyncRuleChip() {
    const chip = $('#an-rule-chip'), sel = $('#an-rule');
    if (!chip) return;
    const key = sel ? sel.value : 'freestyle';
    chip.textContent = '规则：' + (AN_RULE_LABEL[key] || key);
    chip.dataset.rule = key;
    chip.classList.toggle('is-renju', key === 'forbidden');
    chip.classList.toggle('is-standard', key === 'standard');
    const bar = $('#an-rulebar');
    if (bar) {
      bar.querySelectorAll('[data-an-rule]').forEach(b => {
        const on = b.dataset.anRule === key;
        b.classList.toggle('is-active', on);
        b.setAttribute('aria-pressed', on ? 'true' : 'false');
      });
      const hint = $('#an-rulebar-hint');
      if (hint) hint.textContent = AN_RULE_HINT[key] || '';
    }
  }
  function anSetRule(key) {
    const mapped = anMapRuleKey(key);
    const sel = $('#an-rule');
    if (!sel || !mapped) { anSyncRuleChip(); return false; }
    if (sel.value !== mapped) {
      sel.value = mapped;
      try { localStorage.setItem('qj_analysis_rule', mapped); } catch (e) {}
    }
    anSyncRuleChip();
    return true;
  }
  // 拆棋分析线程/哈希：与棋力洞察同一套设备自检上限，用户在上限内自定义并持久化。
  // 跨源隔离可用时线程上限=逻辑核心数（真正并行）；否则强制 1（单线程降级）。
  function anCaps() {
    const caps = (typeof detectInsightCaps === 'function')
      ? (insightCaps || detectInsightCaps())
      : (() => {
        const cores = Math.max(1, Number(navigator.hardwareConcurrency) || 4);
        const coi = typeof crossOriginIsolated !== 'undefined' ? !!crossOriginIsolated
          : (typeof SharedArrayBuffer !== 'undefined');
        const sab = typeof SharedArrayBuffer !== 'undefined';
        const isolated = coi && sab;
        const memGB = navigator.deviceMemory ? Number(navigator.deviceMemory)
          : (performance.memory ? performance.memory.jsHeapSizeLimit / 1073741824 : 4);
        return { cores, threadCap: isolated ? Math.max(1, Math.min(16, cores)) : 1,
          hashCap: Math.max(256, Math.min(1536, Math.floor((Number(memGB) || 4) * 256))),
          isolated: !!isolated, coi: !!coi, sab: !!sab, memGB: Number(memGB) || 4 };
      })();
    return caps;
  }
  function anClampThreads(v) { const caps = anCaps(), n = Math.round(Number(v)); return Math.max(1, Math.min(caps.threadCap, isFinite(n) ? n : 1)); }
  function anClampHash(v) {
    const caps = anCaps(), n = Math.round(Number(v) / 128) * 128;
    return Math.max(128, Math.min(caps.hashCap, isFinite(n) && n > 0 ? n : 256));
  }
  // v315：线程上限由物理 8 放开到逻辑核心数（<=16）。旧版滑块默认/回填可能把 8 写进 qj_analysis_threads（当时没有
  // 「用户手选」标记），升级后若不迁移，12 线程机器仍被旧值 8 卡在旧速度。只在用户从未手动改过时清掉旧值，回到新的
  // caps.threadCap；手选过（qj_analysis_threads_v315_explicit=1）的尊重用户选择。
  function anMigrateThreadsV315() {
    try {
      if (localStorage.getItem('qj_analysis_threads_v315_migrated') === '1') return;
      localStorage.setItem('qj_analysis_threads_v315_migrated', '1');
      const caps = anCaps();
      if (!caps.isolated || caps.threadCap <= 8) return;
      if (localStorage.getItem('qj_analysis_threads_v315_explicit') === '1') return;
      const saved = Number(localStorage.getItem('qj_analysis_threads'));
      if (Number.isFinite(saved) && saved >= 1 && saved <= 8) localStorage.removeItem('qj_analysis_threads');
    } catch (e) {}
  }
  function anSetCountValue(v) {
    const n = clampNum(v, 1, 20, 2);
    try { localStorage.setItem('qj_analysis_count', String(n)); } catch (e) {}
    const cEl = $('#an-count'); if (cEl && String(cEl.value) !== String(n)) cEl.value = String(n);
    const num = $('#an-count-num'); if (num) num.textContent = String(n);
    if (anSelCand >= n) anSelCand = 0;
    if (anPinCand >= n) { anPinCand = -1; anPinStep = 0; }
    anDraw(); renderAnCandidates(); renderAnPV();
  }
  function anSyncBudgetUI() {
    const b = $('#an-budget'), cur = b ? clampNum(b.value, 0.2, 600, 5) : 5;
    document.querySelectorAll('#an-settings-modal [data-an-budget]').forEach(btn => {
      btn.classList.toggle('is-on', Number(btn.dataset.anBudget) === cur);
    });
  }
  // 拆棋分析哈希默认 128MB：Rapfi 首轮搜索会清零整张置换表，512MB 在部分电脑上要多等 1.5–2 秒；
  // 128MB 对交互式持续分析已足够，启动明显更快。老版本默认留下的 512 做一次迁移。
  // v308：默认哈希对齐本地 Meter Gomoku 的 512MB（NNUE 盘面缓存充足，不再把 512 强降级到 256）。
  const AN_HASH_DEFAULT = 256; // v310：官方 Meter 网页版默认 256MB，实测 P13 在 256MB 下 10s 达 d22（J6 54.7%）且稳定爬升，512MB 反而易停滞
  function anSavedHash() {
    let raw = null;
    try {
      raw = localStorage.getItem('qj_analysis_hash');
      const explicit = localStorage.getItem('qj_analysis_hash_explicit') === '1';
      if ((raw === null || raw === '') && !explicit) {
        const oldInsight = localStorage.getItem('qj_insight_hash_max');
        if (oldInsight !== null && oldInsight !== '') raw = oldInsight;
      }
    } catch (e) {}
    const n = Number(raw);
    return Number.isFinite(n) && n >= 128 ? n : AN_HASH_DEFAULT;
  }
  function anFillPerformance() {
    anMigrateThreadsV315();
    const caps = anCaps();
    const tEl = $('#an-threads'), hEl = $('#an-hash'), cEl = $('#an-count');
    // 分析点数：自定义 1–20，改完立即重画候选圈与候选列表，不用重新分析。
    if (cEl) {
      cEl.min = '1'; cEl.max = '20'; cEl.step = '1'; cEl.disabled = false;
      // v309 一次性迁移：旧出厂默认 6 点使 YXNBEST 触发多 PV 强杀轮（单轮 4–8 秒），本地 Meter 默认 nbest=2；
      // 把旧默认 6 迁移到默认 2 点（深搜快、每轮约 1 秒更新），用户之后手动选择仍尊重保存值。
      if (localStorage.getItem('qj_analysis_count_v309_migrated') !== '1') {
        try { localStorage.setItem('qj_analysis_count_v309_migrated', '1'); } catch (eM) {}
        const prevN = Number(localStorage.getItem('qj_analysis_count'));
        if (!Number.isFinite(prevN) || prevN <= 0 || prevN === 6) {
          try { localStorage.setItem('qj_analysis_count', '2'); } catch (eS) {}
        }
      }
      const savedN = Number(localStorage.getItem('qj_analysis_count'));
      cEl.value = String(clampNum(Number.isFinite(savedN) && savedN >= 1 ? savedN : 2, 1, 20, 2));
      cEl.onchange = () => anSetCountValue(cEl.value);
      cEl.oninput = () => anSetCountValue(cEl.value);
    }
    const numEl = $('#an-count-num'); if (numEl) numEl.textContent = String(anCandCount());
    if (tEl) {
      tEl.min = '1'; tEl.max = String(caps.threadCap); tEl.step = '1'; tEl.disabled = false;
      const saved = Number(localStorage.getItem('qj_analysis_threads'));
      let wantT = Number.isFinite(saved) && saved >= 1 ? saved : caps.threadCap;
      // v299 一次性迁移：旧版本可能把 1 线程写进 qj_analysis_threads（例如旧默认/旧评级残留），
      // 在已跨源隔离、多核可用时会把拆棋永久锁死在单线程。迁移后若用户再手动选 1 则尊重用户选择。
      try {
        if (saved === 1 && caps.isolated && caps.threadCap > 1 &&
            localStorage.getItem('qj_analysis_threads_v299_migrated') !== '1') {
          wantT = caps.threadCap;
          localStorage.setItem('qj_analysis_threads', String(wantT));
        }
        localStorage.setItem('qj_analysis_threads_v299_migrated', '1');
      } catch (e) {}
      tEl.value = String(anClampThreads(wantT));
      tEl.onchange = () => {
        tEl.value = String(anClampThreads(tEl.value));
        localStorage.setItem('qj_analysis_threads', tEl.value);
        try { localStorage.setItem('qj_analysis_threads_v315_explicit', '1'); } catch (eEx) {}
        anUpdateCapNote();
      };
    }
    if (hEl) {
      hEl.min = '128'; hEl.max = String(caps.hashCap); hEl.step = '128'; hEl.disabled = false;
      try {
        if (localStorage.getItem('qj_analysis_hash_explicit') !== '1' && localStorage.getItem('qj_analysis_hash_v310_opt') !== '1') {
          const curH = Number(localStorage.getItem('qj_analysis_hash'));
          if (!curH || curH === 512) localStorage.setItem('qj_analysis_hash', String(AN_HASH_DEFAULT));
          localStorage.setItem('qj_analysis_hash_v310_opt', '1');
        }
      } catch (e) {}
      hEl.value = String(anClampHash(anSavedHash()));
      hEl.onchange = () => {
        hEl.value = String(anClampHash(hEl.value));
        try {
          localStorage.setItem('qj_analysis_hash', hEl.value);
          localStorage.setItem('qj_analysis_hash_explicit', '1');
        } catch (e) {}
        anUpdateCapNote();
      };
    }
    const cau = $('#an-caution');
    if (cau) {
      let saved = Number(localStorage.getItem('qj_analysis_caution'));
      try {
        // v302：旧版把 Rapfi 的 CAUTION_FACTOR 标反了——5 = 全盘（慢且浅），
        // 3 = square3_line4（本地 Meter 默认）。旧默认 5 会拖慢搜索，迁移一次回 3。
        if (!localStorage.getItem('qj_analysis_caution_v302')) {
          localStorage.setItem('qj_analysis_caution_v302', '1');
          if (saved === 5) { saved = 3; localStorage.setItem('qj_analysis_caution', '3'); }
        }
      } catch (e) {}
      cau.value = saved === 5 ? '5' : '3';
      cau.onchange = () => {
        cau.value = cau.value === '5' ? '5' : '3';
        try { localStorage.setItem('qj_analysis_caution', cau.value); } catch (e) {}
      };
    }
    const nodes = $('#an-nodes');
    if (nodes) {
      const saved = String(localStorage.getItem('qj_analysis_nodes') || '0');
      if (Array.from(nodes.options).some(o => o.value === saved)) nodes.value = saved;
      nodes.onchange = () => { try { localStorage.setItem('qj_analysis_nodes', nodes.value); } catch (e) {} };
    }
    const budget = $('#an-budget');
    if (budget) {
      const saved = Number(localStorage.getItem('qj_analysis_budget'));
      if (isFinite(saved) && saved >= 0.2) budget.value = String(clampNum(saved, 0.2, 600, 5));
      budget.oninput = () => { try { localStorage.setItem('qj_analysis_budget', String(clampNum(budget.value, 0.2, 600, 5))); } catch (e) {} anSyncBudgetUI(); };
      budget.onchange = () => { budget.value = String(clampNum(budget.value, 0.2, 600, 5)); budget.oninput(); };
    }
    anSyncBudgetUI();
    if (typeof anSyncScanFmtUI === 'function') anSyncScanFmtUI();
    anUpdateCapNote();
  }
  function anUpdateCapNote() {
    const caps = anCaps(), note = $('#an-setting-note');
    if (!note) return;
    const t = $('#an-threads') ? $('#an-threads').value : '1';
    const h = $('#an-hash') ? $('#an-hash').value : '256';
    const why = caps.isolated
      ? '跨源隔离与 SharedArrayBuffer 均可用，可多线程并行'
      : (!caps.sab
        ? '浏览器未提供 SharedArrayBuffer，WASM 线程无法创建（建议改用 Chrome / Edge 打开）'
        : (!caps.coi ? '浏览器未形成跨源隔离，建议改用 Chrome / Edge 打开' : '当前环境不支持 WASM 线程'));
    note.textContent = '自检：' + caps.cores + ' 核心 · 线程上限 ' + caps.threadCap +
      '（' + (caps.isolated ? '已启用多线程' : '降级单线程') + '）' +
      ' · 隔离 ' + (caps.coi ? '✓' : '✗') + ' / SAB ' + (caps.sab ? '✓' : '✗') +
      ' · 哈希上限 ' + caps.hashCap + 'MB（设备约 ' + caps.memGB + 'GB）· 当前 ' + t + ' 线程 / ' + h + 'MB。' +
      why + '。引擎为 Rapfi 0.44.01（与本地 Meter 同版本内核，来源：Meter-Gomoku calc/engine）。首次分析需下载约 40MB 统一权重，支持断点续传。改线程或哈希后请点「停止」再重新分析。';
  }
  function anOptions() {
    const threadsEl = $('#an-threads'), hashEl = $('#an-hash');
    const threads = threadsEl ? anClampThreads(threadsEl.value) : 1;
    const hashMb = hashEl ? anClampHash(hashEl.value) : anSavedHash();
    const cautionEl = $('#an-caution');
    const caution = cautionEl && Number(cautionEl.value) === 5 ? 5 : 3;
    const nodesEl = $('#an-nodes');
    const nodesCap = nodesEl ? clampNum(nodesEl.value, 0, 200000000, 0) : 0;
    // 拆棋分析属于离线复盘/研究：与本地 Meter「复盘」一致，走深度分析（不因已见杀/唯一解提前收手，跑满预算）。
    return { threads, hashMb, caution, cutoff: 'movetime', nodesCap, ttClear: 'game', strength: 100, deepAnalysis: 1 };
  }
  function clampNum(v, lo, hi, def) { const n = Math.round(Number(v)); return isFinite(n) ? Math.max(lo, Math.min(hi, n)) : def; }
  // 分析点数（棋盘上最多显示几个候选圈 + 候选条数）：用户可自定义 1–20，持久化。
  function anCandCount() { const el = $('#an-count'); return clampNum(el ? el.value : 2, 1, 20, 2); }
  // 候选圈第二行的评分文字：普通分带正负号，杀棋显示 +M12 / -M3，超长数字自动缩写。
  function anScoreLabel(v) {
    const raw = v == null ? '' : String(v).trim();
    if (!raw || raw === '—' || raw === '-') return '';
    const clean = raw.replace(/\s+/g, '');
    const mate = /^([+-]?)M(\d+)$/i.exec(clean);
    if (mate) return (mate[1] === '-' ? '-M' : '+M') + mate[2];
    const n = parseFloat(clean);
    if (!isFinite(n)) return '';
    const abs = Math.abs(n);
    if (abs >= 10000) return (n > 0 ? '+' : '-') + Math.round(abs / 1000) + 'k';
    const txt = String(Math.round(n));
    return (n > 0 ? '+' : '') + txt;
  }
  // ===== 拆棋分析页统一显示「轮到方（当前行棋方）」胜率/分数 =====
  // 引擎 INFO WINRATE / EVAL 原生就是当前行棋方视角：轮到黑显示黑方，轮到白显示白方
  // （用户 2026-12-20：白方落子时不要显示黑方胜率，整页换成轮到方口径）。
  // 普通候选、扫描点都是「轮到方走这一手」的视角，原样显示，不再换算成黑方；
  // 只有单点深算焦点模式引擎返回的是焦点手对方视角，需翻回焦点手方（＝轮到方）。
  // 拿不到 WINRATE 时保持 null，界面显示「—」而不是伪造 50%。
  function anSideName() { return anMoves.length % 2 === 0 ? '黑' : '白'; }
  function anToMoveName() { return anMoves.length % 2 === 0 ? '黑' : '白'; }
  function anToMoveOther() { return anMoves.length % 2 === 0 ? '白' : '黑'; }
  // 开局极早期（可摆奇/偶任意手数）：引擎对自由规则的先手优势会给出接近 100% 的极端值，
  // 这是真实判断但极易被误读成「某一手必胜」。此阶段给出明确提示，不篡改数字。
  function anIsOpening() { return anMoves.length <= 2; }
  function anNegScore(raw) {
    const s = String(raw == null ? '' : raw).trim();
    if (!s) return '';
    const mate = /^([+-]?)M(\d+)$/i.exec(s.replace(/\s+/g, ''));
    if (mate) return (mate[1] === '-' ? '+M' : '-M') + mate[2];
    const n = parseFloat(s);
    return isFinite(n) ? anScoreLabel(-n) : '';
  }
  // 单点深算焦点手方（＝当前轮到方）视角：焦点手是假设落下的一手，
  // 引擎返回的是对手视角，因此胜率取 1-raw、分数取反；与真实手数奇偶无关。
  function anFocusMoverWin(w) {
    if (w === null || w === undefined || !isFinite(Number(w))) return null;
    const v = Math.max(0, Math.min(1, Number(w)));
    return 1 - v;
  }
  function anFocusMoverScore(v) { return anNegScore(v); }
  // 显示层只负责格式化：输入已经是「轮到方视角」的 0–1 胜率 / 带符号分数字符串。
  function anShownWinText(w) {
    if (w === null || w === undefined || !isFinite(Number(w))) return '—';
    return Math.round(Math.max(0, Math.min(1, Number(w))) * 100) + '%';
  }
  function anShownScore(v) { return anScoreLabel(v); }
  // 把引擎在「假设焦点手已落」局面下返回的对方视角候选，合成一条焦点变化线：
  // pv 首点＝焦点手，其后是对方应手；win/eval 翻回焦点手方（轮到方）视角。
  function anFocusCandsFrom(rawCands, focus) {
    rawCands = rawCands || [];
    if (!focus || !rawCands.length) return rawCands;
    const top = rawCands[0];
    const fp = { x: focus.x, y: focus.y };
    const pv = [fp].concat((top.pv || []).filter(p => !(p.x === fp.x && p.y === fp.y)));
    const fw = top.win == null ? null : anFocusMoverWin(top.win);
    return [{
      idx: 0, x: fp.x, y: fp.y, focus: true, win: fw,
      eval: anFocusMoverScore(top.eval), depth: top.depth || 0,
      nodes: top.nodes || 0, nps: top.nps || 0, pv: pv
    }];
  }
  // 候选 **次序配色**（参考 Meter-Gomoku calc 的 ANA 调色板）：
  // 第 1 选青蓝、第 2 选绿、第 3 选黄绿，第 4 选起沿黄绿逐级变淡。
  // 旧实现在圆内左上角叠一个带数字的小徽标表示第几选，数字会压住圈内的胜率；
  // 现在去掉徽标，颜色本身就是次序（圆内只保留胜率 + 评分两行）。
  const AN_CAND_PALETTE = [
    { fill: 'rgba(0,194,201,.44)', ring: 'rgba(0,210,218,.98)', solid: 'rgb(0,190,198)' },
    { fill: 'rgba(96,200,120,.40)', ring: 'rgba(110,214,134,.96)', solid: 'rgb(92,196,116)' },
    { fill: 'rgba(196,216,86,.40)', ring: 'rgba(212,228,104,.96)', solid: 'rgb(196,214,92)' },
    { fill: 'rgba(196,216,86,.30)', ring: 'rgba(212,228,104,.84)', solid: 'rgb(208,224,112)' },
    { fill: 'rgba(196,216,86,.24)', ring: 'rgba(212,228,104,.74)', solid: 'rgb(215,229,134)' },
    { fill: 'rgba(196,216,86,.20)', ring: 'rgba(212,228,104,.66)', solid: 'rgb(221,233,152)' },
    { fill: 'rgba(196,216,86,.16)', ring: 'rgba(212,228,104,.58)', solid: 'rgb(226,236,168)' },
    { fill: 'rgba(196,216,86,.13)', ring: 'rgba(212,228,104,.50)', solid: 'rgb(230,239,182)' }
  ];
  function anCandPalette(i) {
    const P = AN_CAND_PALETTE;
    return P[Math.max(0, Math.min(i | 0, P.length - 1))];
  }
  // 候选圈文字：浅色半透明底上用深墨字 + 白色描边晕（与 Meter 同款），木纹底上两级都读得清。
  const AN_CAND_INK = '#0b2530';
  // 胜率→颜色：颜色本身就是好坏信号，小屏不用堆文字也能读出强弱。
  // 遵循站内红涨绿跌约定：偏红=轮到方优势，偏绿=轮到方劣势，近灰蓝=均势。
  // 色相固定在红/绿两侧，只让饱和度随「偏离 50% 的程度」增大，
  // 避免 HSL 从灰蓝线性插值到红色时穿过绿黄区间造成误读。
  function anHeatColor(bw) {
    const p = Math.max(0, Math.min(1, bw == null ? 0.5 : Number(bw) || 0.5));
    const dev = Math.abs(p - 0.5) * 2;                 // 0 均势 → 1 极端
    const hue = p >= 0.5 ? 2 : 146;                    // 优势红 / 劣势绿
    const sat = 14 + dev * 66;                         // 近灰 → 鲜艳
    const lit = 45 - dev * 4;                          // 优势略加深
    return {
      fill: 'hsla(' + hue + ',' + sat.toFixed(0) + '%,' + lit.toFixed(0) + '%,.94)',
      ring: 'hsla(' + hue + ',' + Math.max(52, sat + 8).toFixed(0) + '%,25%,1)'
    };
  }

  // 局面代码：A1–O15 连续无空格，或 x,y x,y（黑先白后交替）。
  function anEncode() { return anMoves.map(m => String(G.coord(m.x, 0)).charAt(0) + (N - m.y)).join(''); }
  function anDecode(text) {
    text = String(text || '').trim();
    if (!text) return null;
    let moves = [];
    const coordPairs = /(\d{1,2})\s*,\s*(\d{1,2})/g;
    let mm;
    while ((mm = coordPairs.exec(text)) !== null) {
      const x = +mm[1], y = +mm[2];
      if (x < 0 || y < 0 || x >= N || y >= N) return null;
      moves.push({ x, y, color: moves.length % 2 === 0 ? B : W });
    }
    if (!moves.length) {
      const clean = text.replace(/[\s,;]+/g, '').toUpperCase();
      let i = 0;
      while (i < clean.length) {
        const col = clean.charAt(i);
        if (col < 'A' || col > 'O') return null;
        i++;
        let num = '';
        while (i < clean.length && clean.charAt(i) >= '0' && clean.charAt(i) <= '9') { num += clean.charAt(i); i++; }
        if (!num) return null;
        const row = +num;
        if (row < 1 || row > N) return null;
        moves.push({ x: col.charCodeAt(0) - 65, y: N - row, color: moves.length % 2 === 0 ? B : W });
      }
    }
    // 校验落点唯一
    const seen = new Set();
    for (const m of moves) { const k = m.x + ',' + m.y; if (seen.has(k)) return null; seen.add(k); }
    return moves;
  }

  // 扫描点保持引擎原始的「轮到方视角」（每个点＝轮到方下在这里后的胜率），不做黑白换算。
  function anNormalizeScanPoints(points) {
    return (points || []).map(p => ({
      x: p.x, y: p.y, depth: p.depth || 0,
      eval: p.eval == null ? '' : String(p.eval),
      win: (p.win === null || p.win === undefined || !isFinite(Number(p.win)))
        ? null : Math.max(0, Math.min(1, Number(p.win)))
    }));
  }
  // 局面代码面板：自动同步当前代码与坐标，用户正在输入时不覆盖。
  function anSyncCodeUI(force) {
    const inp = $('#an-code-input'); if (!inp) return;
    if (force || document.activeElement !== inp) inp.value = anEncode();
    const alt = $('#an-code-alt');
    if (alt) alt.textContent = anMoves.length ? ('坐标：' + anMoves.map(m => m.x + ',' + m.y).join(' ')) : '坐标：—';
  }
  function anSyncScanFmtUI() {
    $$('[data-an-fmt]').forEach(el => {
      const on = el.getAttribute('data-an-fmt') === anScanFmt;
      el.classList.toggle('is-on', on);
      el.setAttribute('aria-pressed', on ? 'true' : 'false');
    });
    const box = $('#an-route-fmt');
    if (box) box.hidden = !(anMode === 'scan' && anScanPoints.length > 0);
  }
  function anSetScanFmt(fmt) {
    anScanFmt = fmt === 'score' ? 'score' : 'win';
    try { localStorage.setItem('qj_analysis_scanfmt', anScanFmt); } catch (e) {}
    anSyncScanFmtUI();
    anDraw(); renderAnCandidates();
    if (anMode === 'scan' && anScanPoints.length) toast('扫描标记：' + (anScanFmt === 'score' ? '评分' : '胜率'));
  }
  function anScanLabel(p) {
    if (anScanFmt === 'score') return anShownScore(p && p.eval) || anShownWinText(p && p.win);
    return anShownWinText(p && p.win);
  }

  function anDraw() {
    const canvas = $('#analysis-board');
    if (!canvas) return;
    const rect = canvas.getBoundingClientRect();
    if (!rect.width || !rect.height) return;
    const fake = { status: anMoves.length ? 'playing' : 'finished', moves: anMoves.map((m, i) => ({ ...m, n: i + 1 })), board: anBoard(), lastMove: anMoves.length ? anMoves[anMoves.length - 1] : null, winLine: null, flow: [], flowIndex: 0 };
    // drawBoard 在 status==='playing' 时会调 G.currentStep(state)（读 state.flow[state.flowIndex]），
    // 拆棋的 fake 没有真实对局流程，必须带空 flow，否则 currentStep 读 undefined.flow 抛错，棋盘整块空白。
    // 候选圈全部由下方 drawBoard 之后的绘制统一完成（彩色大圆 + 胜率/评分）。
    // 不再把候选传给底层 drawBoard——它会先画一个浅色小圈+编号，和新圈重叠发糊。
    drawBoard(canvas, fake, { hover: anHover, candidates: [] });
    // 在棋盘上叠加分析标注（drawBoard 每次重设画布，标注必须在其后绘制）
    const ctx = canvas.getContext('2d');
    const dpr = Math.min(window.devicePixelRatio || 1, 3);
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    const S = Math.min(rect.width, rect.height), pad = S * 0.055, cell = (S - pad * 2) / (N - 1);
    const px = x => pad + x * cell, py = y => pad + y * cell;
    const R = cell * .455;
    // 扫描模式：每个扫描点画半透明圆 + 胜率百分比
    if (anMode === 'scan' && anScanPoints.length) {
      for (const p of anScanPoints) {
        const x = px(p.x), y = py(p.y);
        // 扫描点数字与配色统一为轮到方胜率（红=轮到方优），和大卡同口径；可切换显示评分。
        const pctLabel = anScanLabel(p);
        const heat = anHeatColor(p.win);
        ctx.beginPath(); ctx.arc(x, y, R * .82, 0, Math.PI * 2);
        ctx.fillStyle = heat.fill; ctx.fill();
        ctx.strokeStyle = heat.ring;
        ctx.lineWidth = Math.max(1, cell * .03); ctx.stroke();
        ctx.fillStyle = '#fff';
        const fs = anScanFmt === 'score' ? Math.max(8, cell * (String(pctLabel).length > 4 ? .21 : .25)) : Math.max(9, cell * .27);
        ctx.font = '800 ' + fs + 'px system-ui';
        ctx.textAlign = 'center'; ctx.textBaseline = 'middle';
        ctx.lineWidth = 2.4; ctx.strokeStyle = 'rgba(0,0,0,.55)'; ctx.strokeText(pctLabel, x, y);
        ctx.fillText(pctLabel, x, y);
      }
    } else if (anCands.length) {
      // 候选点：Meter 同款圆圈——圈内只放「胜率 + 评分」两行，不再叠排名小徽标；
      // 次序改由颜色表示：第 1 选青蓝、第 2 选绿、第 3 选黄绿、第 4 选起同色系逐级变淡。
      const nCand = anCandCount();
      const placed = new Set(anMoves.map(m => m.x + ',' + m.y));
      const drawnPts = new Set(); // 同一点只画一个圈：多候选共享首着时，旧实现会画两个圈叠成一坨
      const shown = anCands.slice(0, nCand);
      shown.forEach((c, i) => {
        if (!c.pv || !c.pv[0]) return;
        const p0 = c.pv[0];
        const ptKey = p0.x + ',' + p0.y;
        if (placed.has(ptKey)) return; // 不与已落棋子重叠
        if (drawnPts.has(ptKey)) return; // 同点去重，避免圈圈相压
        drawnPts.add(ptKey);
        const x = px(p0.x), y = py(p0.y);
        // 候选圈数字统一为轮到方胜率（与大卡同口径）；颜色只表示次序（见 AN_CAND_PALETTE）。
        const pctTxt = anShownWinText(c.win);
        const pal = anCandPalette(i);
        // 手机屏幕小：候选圈只显示胜率一个数字；桌面端保留「胜率 + 评分」两行。
        const compact = document.documentElement.classList.contains('is-mobile');
        // 圈半径收小到格距的 0.36（原 0.455，几乎占满整格）：相邻候选点的圈不再互相压。
        const rad = cell * (compact ? 0.33 : 0.36);
        // 选中候选加金色外圈（内衬一圈深色，木纹底上金圈边界更清楚）
        if (i === anSelCand) {
          ctx.beginPath(); ctx.arc(x, y, rad + Math.max(2.5, cell * .09), 0, Math.PI * 2);
          ctx.strokeStyle = 'rgba(120,74,12,.55)'; ctx.lineWidth = Math.max(3.4, cell * .095); ctx.stroke();
          ctx.strokeStyle = 'rgba(255,214,90,.98)'; ctx.lineWidth = Math.max(2, cell * .055); ctx.stroke();
        }
        ctx.beginPath(); ctx.arc(x, y, rad, 0, Math.PI * 2);
        ctx.fillStyle = pal.fill; ctx.fill();
        ctx.strokeStyle = pal.ring; ctx.lineWidth = Math.max(1.4, cell * .045); ctx.stroke();
        // 圈内文字＝浅底深墨字 + 白色描边晕（Meter 同款），木纹/深色皮肤上都读得清。
        ctx.textAlign = 'center'; ctx.textBaseline = 'middle';
        ctx.font = '800 ' + Math.max(compact ? 10 : 9, cell * (compact ? .27 : .25)) + 'px system-ui';
        ctx.lineWidth = Math.max(2.4, cell * .085); ctx.strokeStyle = 'rgba(255,255,255,.92)';
        ctx.strokeText(pctTxt, x, compact ? y : y - cell * .04);
        ctx.fillStyle = AN_CAND_INK;
        ctx.fillText(pctTxt, x, compact ? y : y - cell * .04);
        if (!compact) {
          // 第二行：评分同样为轮到方口径，与胜率同向（轮到方优为正）。
          const scoreTxt = anShownScore(c.eval);
          if (scoreTxt) {
            ctx.font = '700 ' + Math.max(7, cell * .16) + 'px system-ui';
            ctx.lineWidth = Math.max(1.8, cell * .06); ctx.strokeStyle = 'rgba(255,255,255,.88)';
            ctx.strokeText(scoreTxt, x, y + cell * .2);
            ctx.fillStyle = 'rgba(18,48,58,.92)';
            ctx.fillText(scoreTxt, x, y + cell * .2);
          }
        }
      });
      // 变化图只在下方「选中变化」卡片里按坐标顺序展示，棋盘上不再标后续手，
      // 否则用户自定义的候选圈之外还会多出一串数字点，画面很乱。
      if (anSelCand >= anCands.length) anSelCand = 0;
    }
    // 平衡点：引擎 YXBALANCE 给出的落点，琥珀金双圈高亮；再点「平衡点」即落子
    if (anBalanceMarks.length) {
      for (const p of anBalanceMarks) {
        if (!p || p.x < 0 || p.y < 0) continue;
        const x = px(p.x), y = py(p.y);
        ctx.beginPath(); ctx.arc(x, y, R * .98, 0, Math.PI * 2);
        ctx.strokeStyle = 'rgba(255,253,246,.96)'; ctx.lineWidth = Math.max(4.4, cell * .13); ctx.stroke();
        ctx.strokeStyle = 'rgba(185,119,46,.98)'; ctx.lineWidth = Math.max(2.6, cell * .078); ctx.stroke();
        // 中心小菱形提示落点
        ctx.beginPath(); ctx.arc(x, y, Math.max(2.2, cell * .085), 0, Math.PI * 2);
        ctx.fillStyle = 'rgba(185,119,46,.95)'; ctx.fill();
        if (p.win !== null && p.win !== undefined && isFinite(Number(p.win))) {
          const lbl = Math.round(Number(p.win) * 100) + '%';
          ctx.font = '800 ' + Math.max(9, cell * .22) + 'px system-ui';
          ctx.textAlign = 'center'; ctx.textBaseline = 'middle';
          ctx.lineWidth = Math.max(2.6, cell * .08); ctx.strokeStyle = 'rgba(255,253,246,.94)';
          ctx.strokeText(lbl, x, y + R + cell * .34);
          ctx.fillStyle = '#7a4a14';
          ctx.fillText(lbl, x, y + R + cell * .34);
        }
      }
    }
    // ===== Lizzie 式悬停变化：悬停到某个候选/空点时，在盘上叠加它的后续变化序列 =====
    // 数据完全复用引擎已算好的 anCands[i].pv，不额外发引擎请求，绝无并发竞态。
    const hvCand = anHoverCand >= 0 ? anCands[anHoverCand] : null;
    const pinCand = (anHoverCand < 0 && anPinCand >= 0 && anCands[anPinCand]) ? anCands[anPinCand] : null;
    if (hvCand && hvCand.pv && hvCand.pv.length > 1) {
      anDrawVariation(ctx, px, py, cell, hvCand.pv, anMoves.length, hvCand.win, anHoverStep);
    } else if (pinCand && pinCand.pv && pinCand.pv.length > 1) {
      // 点击分析路线后把该路线钉在棋盘上预览（悬停优先）
      anDrawVariation(ctx, px, py, cell, pinCand.pv, anMoves.length, pinCand.win, Math.max(1, anPinStep || pinCand.pv.length));
    } else if (anMode === 'scan' && anHoverScan) {
      // 扫描模式悬停：在点上画一个放大的胜率气泡，直接读数
      const hx = px(anHoverScan.x), hy = py(anHoverScan.y);
      const br = cell * .46;
      const heat = anHeatColor(anHoverScan.win);
      ctx.beginPath(); ctx.arc(hx, hy, br, 0, Math.PI * 2);
      ctx.fillStyle = heat.fill; ctx.fill();
      ctx.strokeStyle = heat.ring; ctx.lineWidth = Math.max(1.5, cell * .04); ctx.stroke();
      ctx.fillStyle = '#fff'; ctx.textAlign = 'center'; ctx.textBaseline = 'middle';
      ctx.font = '800 ' + Math.max(9, cell * (anScanFmt === 'score' ? .24 : .3)) + 'px system-ui';
      ctx.lineWidth = 2.6; ctx.strokeStyle = 'rgba(0,0,0,.6)';
      const t = anScanLabel(anHoverScan);
      ctx.strokeText(t, hx, hy); ctx.fillText(t, hx, hy);
    }
  }

  // 在棋盘上画一条变着：与真实落子完全同款的棋子（同尺寸/同材质/同样式）+ 手数 + 连接虚线。
  // pv[0] 是候选落点（轮到方），其后交替。滚轮逐步展开：只画前 step 手，最后揭示的一手带「刚落子」圆点，
  // 让变化里的子和盘上已下的子看起来一模一样，按顺序一眼看清。
  function anDrawVariation(ctx, px, py, cell, pv, baseLen, win, step) {
    if (!pv || pv.length < 2) return;
    const mover = baseLen % 2 === 0 ? B : W; // 轮到方＝这条变化首子的颜色
    const R = cell * .455;                    // 与 drawBoard 的真实棋子同半径
    const T = BOARD_THEMES[boardThemeKey] || BOARD_THEMES.classic;
    const POOL = skinPool(T);
    const useStoneTex = !!(T.stoneTex && POOL.ready && POOL.black && POOL.white &&
      POOL.black.complete && POOL.white.complete && POOL.black.naturalWidth && POOL.white.naturalWidth);
    const max = pv.length;
    const shown = Math.max(1, Math.min(typeof step === 'number' ? step : max, max));
    ctx.save();
    // 连接虚线：沿已揭示的 PV 依序相连（未揭示的手不画，保持「逐步展开」的干净画面）
    ctx.setLineDash([cell * .12, cell * .12]);
    ctx.lineWidth = Math.max(1, cell * .028);
    ctx.strokeStyle = 'rgba(214,58,47,.55)';
    ctx.beginPath();
    for (let i = 0; i < shown; i++) {
      const x = px(pv[i].x), y = py(pv[i].y);
      if (i === 0) ctx.moveTo(x, y); else ctx.lineTo(x, y);
    }
    ctx.stroke();
    ctx.setLineDash([]);
    // 变着棋子：调用与真实落子同一个 anPaintStoneBody，外观逐像素一致（不再用半透明小棋子）
    for (let i = 0; i < shown; i++) {
      const p = pv[i], x = px(p.x), y = py(p.y);
      const c = (mover === B ? (i % 2 === 0 ? B : W) : (i % 2 === 0 ? W : B));
      ctx.save();
      anPaintStoneBody(ctx, x, y, R, c, useStoneTex, T, POOL);
      ctx.restore();
      // 手数/胜率文字：与真实棋子上的手数同一位置和配色
      ctx.save();
      ctx.textAlign = 'center'; ctx.textBaseline = 'middle';
      ctx.fillStyle = c === B ? T.pieces.blackNum : T.pieces.whiteNum;
      const label = i === 0 ? anShownWinText(win) : String(i + 1);
      ctx.font = '700 ' + Math.max(8, R * .66) + 'px system-ui';
      ctx.fillText(label, x, y + R * .04);
      ctx.restore();
    }
    // 刚揭示的那一手：和真实棋子「最后一手」同样的小圆点，突出滚轮走到哪一手
    const last = pv[shown - 1], lx = px(last.x), ly = py(last.y);
    const lc = (mover === B ? ((shown - 1) % 2 === 0 ? B : W) : ((shown - 1) % 2 === 0 ? W : B));
    ctx.beginPath(); ctx.arc(lx, ly, R * .19, 0, Math.PI * 2);
    ctx.fillStyle = lc === B ? T.pieces.blackDot : T.pieces.whiteDot; ctx.fill();
    ctx.lineWidth = 1; ctx.strokeStyle = lc === B ? 'rgba(0,0,0,.4)' : 'rgba(255,255,255,.7)'; ctx.stroke();
    ctx.restore();
  }

  function anMovesLabel() {
    const n = anMoves.length;
    return n + ' 手 · ' + (n % 2 === 0 ? '黑先' : '白先');
  }
  function anRender() {
    const st = $('#analysis-status');
    if (st) {
      let txt;
      if (anRunning) {
        if (anMode === 'scan') txt = '扫描中 · 持续加深（再点「扫描」停止）…';
        else if (anMode === 'balance') txt = anBalanceMarks.length
          ? ('平衡点搜索中 · ' + G.coord(anBalanceMarks[0].x, anBalanceMarks[0].y) + (anBalanceMarks[0].depth ? ' · 深度 ' + anBalanceMarks[0].depth : '') + '（持续修正）')
          : '平衡点搜索中…';
        else if (anMode === 'focus') txt = '单点深算中 · 算力集中一点…';
        else if (anMode === 'playone') txt = (anAiB || anAiW) ? 'AI 思考中…' : '计算一手中…';
        else txt = '分析中…';
      } else {
        txt = anBalanceMarks.length
          ? ('平衡点：' + G.coord(anBalanceMarks[0].x, anBalanceMarks[0].y) + ' · 再点「平衡点」落子')
          : ((anMode === 'scan' && anScanPoints.length)
            ? ('扫描已停止 · 保留 ' + anScanPoints.length + ' 个点')
            : (anFocus ? '单点深算已停 · 焦点线保留（落子/重开即退出）'
              : ((anContinuous && anMode === 'analysis' && anNaturalStopNote)
                ? anNaturalStopNote
                : (insightBooted ? '引擎就绪 · 可分析' : (insightBootFailed ? '引擎加载失败，点「计算分析」重试'
                  : ((anWarmInProgress && insightWorker) ? '引擎预热中 · 就绪后可直接分析' : '引擎待命 · 按需加载'))))));
      }
      st.textContent = txt;
      st.classList.toggle('is-running', anRunning);
    }
    const pos = $('#an-pos'); if (pos) pos.textContent = anMovesLabel();
    const undo = $('#an-undo'), redo = $('#an-redo');
    if (undo) undo.disabled = anMoves.length === 0;
    if (redo) redo.disabled = anRedo.length === 0;
    const analyzeBtn = $('#an-analyze'), stopBtn = $('#an-stop');
    if (analyzeBtn) {
      const analyzing = anRunning && (anMode === 'analysis' || anMode === 'focus' || anMode === 'playone');
      analyzeBtn.disabled = anRunning && anMode === 'analysis';
      analyzeBtn.classList.toggle('is-on', analyzing);
      analyzeBtn.setAttribute('aria-pressed', analyzing ? 'true' : 'false');
    }
    if (stopBtn) stopBtn.disabled = !anRunning;
    const scanBtn = $('#an-scan');
    if (scanBtn) {
      const scanning = anRunning && anMode === 'scan';
      scanBtn.classList.toggle('is-on', scanning);
      scanBtn.setAttribute('aria-pressed', scanning ? 'true' : 'false');
      scanBtn.title = scanning ? '扫描分析持续加深中，再点停止（结果保留）' : '持续扫描全盘候选点胜率，再点停止';
    }
    const aiB = $('#an-ai-b'), aiW = $('#an-ai-w');
    if (aiB) { aiB.classList.toggle('is-on', anAiB); aiB.setAttribute('aria-pressed', anAiB ? 'true' : 'false'); }
    if (aiW) { aiW.classList.toggle('is-on', anAiW); aiW.setAttribute('aria-pressed', anAiW ? 'true' : 'false'); }
    const balBtn = $('#an-balance');
    if (balBtn) {
      const on = anBalanceOn || anBalanceMarks.length > 0;
      balBtn.classList.toggle('is-on', on);
      balBtn.setAttribute('aria-pressed', on ? 'true' : 'false');
      balBtn.title = anBalanceMarks.length ? '再点一次在平衡点落子' : (anRunning && anMode === 'balance' ? '平衡点搜索中，再点取消' : '用引擎 YXBALANCE 搜索平衡点');
    }
    const countNum = $('#an-count-num');
    if (countNum) countNum.textContent = String(anCandCount());
    // 评估卡：统一显示「轮到方（当前行棋方）」胜率——轮到白就显示白方胜率（用户口径）。
    const inFocus = !!anFocus;
    const mName = anToMoveName(), otherName = anToMoveOther();
    // 普通局面引擎原始 win 就是轮到方视角；焦点模式引擎返回的是对手视角，翻回焦点手方（＝轮到方）。
    const rawWin = anStats ? (inFocus ? anFocusMoverWin(anStats.win) : Number(anStats.win)) : null;
    const vWin = (rawWin === null || rawWin === undefined || !isFinite(rawWin)) ? null : Math.max(0, Math.min(1, rawWin));
    const showWin = vWin === null ? 0.5 : vWin;
    const pct = Math.round(showWin * 100);
    const titleEl = $('#an-eval-title'); if (titleEl) titleEl.textContent = mName + '方胜率';
    const big = $('#an-eval-big'); if (big) big.textContent = (vWin === null ? '—' : pct + '%');
    const opening = anIsOpening() && vWin !== null;
    const sideLabel = $('#an-eval-side');
    if (sideLabel) {
      sideLabel.textContent = inFocus
        ? (mName + '方胜率 · 单点深算 ' + G.coord(anFocus.x, anFocus.y))
        : (opening ? '先手趋势 · ' : '') + '轮到' + mName + '方';
      sideLabel.classList.toggle('is-opening', opening && !inFocus);
    }
    if (big) big.classList.toggle('is-opening', opening);
    const sub = $('#an-eval-sub');
    if (sub) {
      sub.textContent = vWin === null ? '等待引擎胜率'
        : (mName + ' ' + pct + '% · ' + otherName + ' ' + (100 - pct) + '%'
          + (inFocus ? '｜假设落子，不进棋谱' : (opening ? '｜开局先手趋势，非真实胜负概率' : '')));
      sub.classList.toggle('is-opening', opening && !inFocus);
    }
    const wrB = $('#an-wr-b'), wrW = $('#an-wr-w');
    const blackPct = vWin === null ? 50 : (mName === '黑' ? pct : 100 - pct);
    if (wrB) wrB.textContent = (vWin === null ? '—' : blackPct + '%');
    if (wrW) wrW.textContent = (vWin === null ? '—' : (100 - blackPct) + '%');
    // 胜率条：左黑右白（参考 Meter-Gomoku），#an-eval-fill 控制左侧黑方占比
    const fill = $('#an-eval-fill'); if (fill) fill.style.width = (vWin === null ? 50 : blackPct) + '%';
    const dep = $('#an-eval-depth'); if (dep) dep.textContent = anStats && anStats.depth ? String(anStats.depth) : '—';
    const nodes = $('#an-eval-nodes'); if (nodes) nodes.textContent = anStats && anStats.nodes ? anStats.nodes.toLocaleString() : '—';
    const timeEl = $('#an-eval-time'); if (timeEl) timeEl.textContent = anStats && anStats.time ? (anStats.time / 1000).toFixed(1) + 's' : '—';
    const nps = $('#an-eval-nps'); if (nps) nps.textContent = anStats && anStats.nps ? anStats.nps.toLocaleString() : '—';
    const score = $('#an-eval-score');
    if (score) {
      const sc = anStats && anStats.eval ? (inFocus ? anFocusMoverScore(anStats.eval) : anShownScore(anStats.eval)) : '';
      score.textContent = sc ? (mName + '方分数 ' + sc) : '分数 —';
    }
    anSyncCodeUI();
    anSyncScanFmtUI();
    anXfBounds();
    // 候选列表
    renderAnCandidates();
    anDraw();
    rjSyncPly();
    anSaveAnalysisState();
  }
  function renderAnCandidates() {
    const box = $('#an-candidates'); if (!box) return;
    const meta = $('#an-cand-meta');
    if (meta) meta.textContent = anFocus
      ? (anToMoveName() + '方胜率 · 单点深算 ' + G.coord(anFocus.x, anFocus.y) + ' · 假设落子，不进棋谱')
      : (anMode === 'balance'
        ? '平衡点：引擎持续搜索 · 再点「平衡点」落子'
        : (anMode === 'scan' && anScanPoints.length
          ? '扫描：每点=轮到方下在此处的胜率 · 持续加深中 · 点行落子'
          : '点选路线在棋盘预览变化 · 滚轮展开悬停变化'));
    if (anMode === 'balance') {
      if (anBalanceMarks.length) {
        const p = anBalanceMarks[0];
        const pct = anShownWinText(p.win);
        const sc = anShownScore(p.eval) || '';
        box.innerHTML = '<button type="button" class="an-route-row is-sel is-bal" data-bal="1">'
          + '<span class="an-route-rank" style="background:#b9772e;color:#fff">1</span>'
          + '<span class="an-route-moves"><span class="an-route-mv">' + G.coord(p.x, p.y) + '</span><span class="an-route-tag">平衡点</span>' + (p.depth ? '<span class="an-route-tag">深度 ' + p.depth + '</span>' : '') + '</span>'
          + '<span class="an-route-ev">' + pct + (sc ? '<i class="an-route-score">' + sc + '</i>' : '') + '</span></button>';
      } else {
        box.innerHTML = '<div class="an-empty">' + (anRunning ? '平衡点搜索中，深度增加后自动修正…' : '本局面未找到平衡点') + '</div>';
      }
    } else if (anMode === 'scan' && anScanPoints.length) {
      const moverScore = p => {
        if (p.win === null || p.win === undefined || !isFinite(Number(p.win))) return -1;
        return Number(p.win);
      };
      const balSet = new Set(anBalanceMarks.map(p => p.x + ',' + p.y));
      const sorted = anScanPoints.slice().sort((a, b) => {
        const ab = balSet.has(a.x + ',' + a.y) ? 1 : 0, bb = balSet.has(b.x + ',' + b.y) ? 1 : 0;
        return (bb - ab) || (moverScore(b) - moverScore(a));
      }).slice(0, 8);
      box.innerHTML = sorted.map((p, i) => {
        const isBal = balSet.has(p.x + ',' + p.y);
        const ev = anScanLabel(p);
        const subSc = anScanFmt === 'score' ? anShownWinText(p.win) : (anShownScore(p.eval) || '');
        return '<button type="button" class="an-route-row' + (i === 0 ? ' is-sel' : '') + (isBal ? ' is-bal' : '') + '" data-x="' + p.x + '" data-y="' + p.y + '">'
          + '<span class="an-route-rank">' + (i + 1) + '</span>'
          + '<span class="an-route-moves"><span class="an-route-mv">' + G.coord(p.x, p.y) + '</span>' + (isBal ? '<span class="an-route-tag">平衡点</span>' : '') + '</span>'
          + '<span class="an-route-ev">' + ev + (subSc ? '<i class="an-route-score">' + subSc + '</i>' : '') + '</span></button>';
      }).join('');
    } else if (anCands.length) {
      box.innerHTML = anCands.slice(0, anCandCount()).map((c, i) => {
        if (!c.pv || !c.pv[0]) return '';
        const moves = c.pv.map((p, k) => '<span class="an-route-mv" data-step="' + (k + 1) + '" title="点击预览到第 ' + (k + 1) + ' 手">' + G.coord(p.x, p.y) + '</span>').join('');
        const pct = anShownWinText(c.win);
        const sc = anShownScore(c.eval);
        const pal = anCandPalette(i);
        const sel = i === (anPinCand >= 0 ? anPinCand : anSelCand);
        return '<button type="button" class="an-route-row' + (sel ? ' is-sel' : '') + '" data-idx="' + i + '"><span class="an-route-rank" style="background:' + pal.solid + ';color:' + AN_CAND_INK + '">' + (i + 1) + '</span><span class="an-route-moves">' + moves + '</span><span class="an-route-ev">' + pct + (sc ? '<i class="an-route-score">' + sc + '</i>' : '') + '</span></button>';
      }).join('');
    } else {
      box.innerHTML = '<div class="an-empty">点「计算分析」后显示引擎持续加深的多条变化图</div>';
    }
    box.querySelectorAll('.an-route-row').forEach(el => {
      el.onclick = (e) => {
        if (el.dataset.bal === '1') { anToggleBalance(); return; }
        if (el.dataset.idx !== undefined) {
          const idx = +el.dataset.idx;
          anSelCand = idx;
          const mv = e.target && e.target.closest ? e.target.closest('.an-route-mv') : null;
          if (mv && mv.dataset.step) {
            anPinCand = idx;
            anPinStep = Math.max(1, +mv.dataset.step || 1);
          } else {
            anPinCand = idx;
            const pvLen = (anCands[idx] && anCands[idx].pv) ? anCands[idx].pv.length : 1;
            anPinStep = Math.max(1, pvLen); // 整条引擎主变化钉在棋盘预览（不截断）
          }
          anDraw(); renderAnCandidates(); renderAnPV();
        } else { // 扫描点：点击落子
          anPlace(+el.dataset.x, +el.dataset.y);
        }
      };
    });
    anSyncScanFmtUI();
  }
  function renderAnPV() {
    const box = $('#an-pv'); if (!box) return;
    const idx = anHoverCand >= 0 ? anHoverCand : ((anPinCand >= 0 && anCands[anPinCand]) ? anPinCand : anSelCand);
    const sel = anCands[idx];
    if (sel && sel.pv && sel.pv.length) {
      const hovering = anHoverCand >= 0;
      const pinned = !hovering && anPinCand === idx && anPinStep > 0;
      const tag = sel.focus ? ('单点深算 ' + G.coord(sel.x, sel.y))
        : (hovering ? '悬停预览' : (pinned ? '棋盘预览' : ('第 ' + (idx + 1) + ' 候选')));
      const max = sel.pv.length;
      const revealN = hovering ? Math.min(anHoverStep, max) : (pinned ? Math.min(anPinStep, max) : max);
      const stepTxt = ((hovering || pinned) && sel.pv.length > 1)
        ? ' · 已展开 ' + revealN + '/' + max + ' 手' : (' · 主变化 ' + max + ' 手');
      $('#an-pv-meta').textContent = tag + ' · ' + anToMoveName() + '方 ' + anShownWinText(sel.win) + ' · ' + (sel.depth || 0) + ' 层' + stepTxt;
      box.innerHTML = sel.pv.map((p, i) => {
        const cls = 'an-pv-step' + (i === 0 ? ' is-first' : '') + (i < revealN ? ' is-shown' : '');
        return '<span class="' + cls + '" data-idx="' + idx + '" data-step="' + (i + 1) + '" title="点击在棋盘预览到第 ' + (i + 1) + ' 手">' + G.coord(p.x, p.y) + '</span>';
      }).join('<span class="an-pv-arrow">→</span>');
    } else {
      $('#an-pv-meta').textContent = '引擎主变化';
      box.innerHTML = '<span class="an-empty">暂无变化图 · 悬停候选点可预览后续</span>';
    }
  }

  // ===== AI 自动落子（AI执黑 / AI执白）=====
  function anCancelAiTimer() { anAiSeq++; if (anAiTimer) { clearTimeout(anAiTimer); anAiTimer = 0; } }
  function anMaybeAiMove(delay) {
    anCancelAiTimer();
    if (!anAiB && !anAiW) return;
    if (anRunning || anMode === 'scan' || anBalanceOn) return;
    const color = anNextColor();
    if (!(color === B ? anAiB : anAiW)) return;
    const seq = anAiSeq;
    anAiTimer = setTimeout(() => {
      if (seq !== anAiSeq) return;
      if (anRunning || anMode === 'scan' || anBalanceOn) return;
      const c2 = anNextColor();
      if (!(c2 === B ? anAiB : anAiW)) return;
      anAiTimer = 0;
      anPlayOne(true);
    }, delay == null ? 180 : delay);
  }
  function anToggleAi(side) {
    if (side === 'b') anAiB = !anAiB; else anAiW = !anAiW;
    const on = side === 'b' ? anAiB : anAiW;
    const label = side === 'b' ? 'AI执黑' : 'AI执白';
    try { toast(label + (on ? '已开启' : '已关闭')); } catch (e) {}
    if (on) {
      anCancelAiTimer();
      anContinuous = false; anNaturalStopNote = ''; // v317：AI 自动落子接管，解除持续分析意愿
      anStopAnalysis();
      anBalanceOn = false; anBalanceMarks = [];
      anCands = []; anStats = null; anScanPoints = [];
      anPinCand = -1; anPinStep = 0;
      anMode = 'analysis';
      anRender(); renderAnPV();
      anMaybeAiMove(140);
    } else {
      anCancelAiTimer();
      if (anMode === 'playone') { anStopAnalysis(); anMode = 'analysis'; }
      anRender();
      anMaybeAiMove(140);
    }
  }

  // ===== 平衡点：引擎原生 YXBALANCEONE 持续搜索；再点一次落子 =====
  function anStartBalance() {
    anCancelAiTimer();
    anPinCand = -1; anPinStep = 0;
    anEnsureEngineThen(() => {
      if (!insightWorker || !insightBooted) return;
      anContinuous = false; anNaturalStopNote = ''; // v317：平衡点模式接管
      anStopAnalysis();
      if (!anMoves.length) {
        try { toast('空盘没有平衡点，请先落一手'); } catch (e) {}
        anRunning = false; anBalanceOn = false; anBalanceMarks = [];
        anMode = 'analysis'; anRender(); renderAnPV();
        return;
      }
      anMode = 'balance'; anRunning = true; anBalanceOn = true;
      anBalanceMarks = []; anScanPoints = []; anCands = []; anStats = null; anSelCand = 0;
      anToken = ++insightToken;
      try {
        insightWorker.postMessage({
          cmd: 'analyze', token: anToken, mode: 'balance', moves: anMoves,
          ruleId: anRuleId(), options: anOptions(), count: 1, movetimeMs: 0
        });
      } catch (e) { anRunning = false; anBalanceOn = false; }
      anRender(); renderAnPV();
    });
  }
  function anToggleBalance() {
    if (anBalanceMarks.length) {
      const p = anBalanceMarks[0];
      anCancelAiTimer();
      anStopAnalysis();
      anBalanceOn = false; anBalanceMarks = []; anRunning = false;
      const onBoard = anBoard();
      if (p && onBoard[p.y * N + p.x] === G.E) {
        try { toast('已在平衡点落子 ' + G.coord(p.x, p.y)); } catch (e) {}
        anPlace(p.x, p.y);
      } else {
        anMode = 'analysis'; anRender(); renderAnPV();
      }
      return;
    }
    if (anRunning && anMode === 'balance') {
      anCancelAiTimer();
      anStopAnalysis();
      anBalanceOn = false; anBalanceMarks = []; anMode = 'analysis';
      anRender(); renderAnPV();
      try { toast('已取消平衡点计算'); } catch (e) {}
      return;
    }
    if (!anMoves.length) { try { toast('空盘没有平衡点，请先落一手'); } catch (e) {} return; }
    anStartBalance();
  }

  // ===== 局面变换：旋转 / 翻转 / 对角 / 逐格平移 =====
  function anXfBounds() {
    const panelBtn = $('#an-transform-toggle');
    if (panelBtn) panelBtn.disabled = !anMoves.length && !anRedo.length;
    const pts = anMoves.concat(anRedo);
    let minX = N, maxX = -1, minY = N, maxY = -1;
    for (const m of pts) { if (m.x < minX) minX = m.x; if (m.x > maxX) maxX = m.x; if (m.y < minY) minY = m.y; if (m.y > maxY) maxY = m.y; }
    const noStones = !pts.length;
    const set = (kind, dis) => { const el = document.querySelector('[data-an-xf="' + kind + '"]'); if (el) el.disabled = noStones || !!dis; };
    set('up', minY <= 0); set('down', maxY >= N - 1); set('left', minX <= 0); set('right', maxX >= N - 1);
  }
  function anToggleXf(open) {
    const panel = $('#an-xf-panel'), btn = $('#an-transform-toggle');
    if (!panel) return;
    const want = open == null ? panel.hidden : !!open;
    panel.hidden = !want;
    if (btn) btn.setAttribute('aria-expanded', want ? 'true' : 'false');
    if (want) anXfBounds();
  }
  function anApplyTransform(kind) {
    if (!anMoves.length && !anRedo.length) { try { toast('当前没有棋子可变换'); } catch (e) {} return; }
    const sym = {
      rot: (x, y) => [N - 1 - y, x],
      fliph: (x, y) => [N - 1 - x, y],
      flipv: (x, y) => [x, N - 1 - y],
      diag: (x, y) => [y, x],
      anti: (x, y) => [N - 1 - y, N - 1 - x]
    };
    const pans = { up: [0, -1], down: [0, 1], left: [-1, 0], right: [1, 0] };
    const names = { rot: '旋转 90°', fliph: '左右翻转', flipv: '上下翻转', diag: '主对角', anti: '副对角', up: '上移', down: '下移', left: '左移', right: '右移' };
    let map;
    if (sym[kind]) {
      const f = sym[kind];
      map = m => ({ x: f(m.x, m.y)[0], y: f(m.x, m.y)[1], color: m.color });
    } else if (pans[kind]) {
      const d = pans[kind];
      const all = anMoves.concat(anRedo);
      if (all.some(m => m.x + d[0] < 0 || m.x + d[0] >= N || m.y + d[1] < 0 || m.y + d[1] >= N)) {
        try { toast('该方向已到棋盘边缘，无法继续平移'); } catch (e) {}
        anXfBounds();
        return;
      }
      map = m => ({ x: m.x + d[0], y: m.y + d[1], color: m.color });
    } else return;
    const wasRunning = anContinuous && anMode === 'analysis'; // v317：自然算尽暂停后切变换也续算
    const before = anEncode();
    anCancelAiTimer();
    anStopAnalysis();
    anMoves = anMoves.map(map);
    anRedo = anRedo.map(map);
    const moved = anEncode() !== before;
    anCands = []; anStats = null; anScanPoints = []; anSelCand = 0;
    anPinCand = -1; anPinStep = 0; anBalanceOn = false; anBalanceMarks = [];
    anMode = 'analysis';
    anRender(); renderAnPV(); anXfBounds();
    if (moved) {
      try { toast('已变换：' + names[kind]); } catch (e) {}
      if (wasRunning) anResumeAfterPositionChange();
      else anMaybeAiMove(150);
    }
  }

  function anPlace(x, y) {
    if (x < 0 || y < 0 || x >= N || y >= N) return;
    const b = anBoard();
    if (b[y * N + x] !== G.E) return;
    // 持续分析中落子：记住这个状态，清空旧结果后自动对新局面接着算（Meter 同款）。
    // v317：用粘性 anContinuous 判断，引擎自然算尽（必杀/定式/终局）后再落子也会自动续算。
    const resume = anContinuous && anMode === 'analysis';
    anCancelAiTimer();
    anMoves.push({ x, y, color: anNextColor() });
    anRedo = [];
    anStopAnalysis();
    try { playStone(anMoves[anMoves.length - 1].color); } catch (e) {}
    anCands = []; anStats = null; anScanPoints = []; anSelCand = 0;
    anPinCand = -1; anPinStep = 0; anBalanceOn = false; anBalanceMarks = [];
    anMode = 'analysis';
    anRender(); renderAnPV();
    if (resume) setTimeout(() => { anStartAnalyze(); }, 60);
    else anMaybeAiMove(170);
  }
  // 局面切换（落子/悔棋/重做）后保持持续分析：Meter 同款，倒一步也对新局面接着算。
  // 旧实现只在 anPlace 里做了 resume，anUndo/anRedoMove 直接停掉，用户「往后倒一步就停止分析」。
  function anResumeAfterPositionChange() {
    anCands = []; anStats = null; anScanPoints = []; anSelCand = 0; anPinCand = -1; anPinStep = 0;
    anRender(); renderAnPV();
    const seq = ++anResumeSeq;
    setTimeout(() => { if (seq === anResumeSeq && anMode === 'analysis') anStartAnalyze(); }, 60);
  }
  let anResumeSeq = 0;
  function anUndo() {
    if (!anMoves.length) return;
    const resume = anContinuous && anMode === 'analysis'; // v317：粘性持续分析
    anCancelAiTimer();
    anRedo.push(anMoves.pop());
    anStopAnalysis();
    anPinCand = -1; anPinStep = 0; anBalanceOn = false; anBalanceMarks = [];
    if (resume) { anResumeAfterPositionChange(); return; }
    anCands = []; anStats = null; anScanPoints = []; anMode = 'analysis';
    anRender(); renderAnPV(); anMaybeAiMove(140);
  }
  function anRedoMove() {
    if (!anRedo.length) return;
    const resume = anContinuous && anMode === 'analysis'; // v317：粘性持续分析
    anCancelAiTimer();
    anMoves.push(anRedo.pop());
    anStopAnalysis();
    anPinCand = -1; anPinStep = 0; anBalanceOn = false; anBalanceMarks = [];
    if (resume) { anResumeAfterPositionChange(); return; }
    anCands = []; anStats = null; anScanPoints = []; anMode = 'analysis';
    anRender(); renderAnPV(); anMaybeAiMove(140);
  }
  function anRestart() {
    anCancelAiTimer();
    anContinuous = false; anNaturalStopNote = ''; // v317：清空棋盘解除持续分析
    anStopAnalysis();
    anAiB = false; anAiW = false;
    anMoves = []; anRedo = []; anCands = []; anStats = null; anScanPoints = []; anSelCand = 0;
    anPinCand = -1; anPinStep = 0; anBalanceOn = false; anBalanceMarks = [];
    anMode = 'analysis';
    anRender(); renderAnPV(); anSyncCodeUI(true);
  }
  function anStopAnalysis() {
    anResumeSeq++; // 作废尚未执行的「局面切换后续算」定时器
    anNaturalStopNote = ''; // v317：局面/会话已变，自然算尽提示作废（持续分析意愿 anContinuous 不在此清除）
    anClearFocus(); // 退出单点深算模式（落子/悔棋/重开/停分析都回到普通分析）
    // 限时分析由引擎自己截止时，主线程 anRunning 已置 false，但 worker 里的
    // anSession 可能仍 active 并继续推心跳帧；所以只要 worker 存在就发一次停止，
    // worker 侧对无会话的停止请求会直接忽略，不会误伤洞察/AI。
    if (insightWorker) {
      try { insightWorker.postMessage({ cmd: 'analyze-stop', token: anToken }); } catch (e) {}
    }
    anRunning = false;
    // 关键：立即作废当前 token。worker 处理 analyze-stop 时会先推一帧 analyze-done
    // （携带旧 token + 旧局面的候选/胜率）。旧实现只改 anRunning、不改 token，
    // 这一帧在 anPlace 清空候选之后异步到达，token 校验通过，旧局面的分析标注
    // 又被画回棋盘——用户看到的就是「落下一子后仍停留在上一个局面的分析中」。
    // 递增后该帧（以及残留心跳帧）会被 analysisOnWorkerMessage 直接丢弃。
    anToken = ++insightToken;
  }

  function anSetBootMask(show, text) {
    const m = $('#an-boot-mask');
    if (!m) return;
    if (show) {
      m.classList.remove('hidden');
      const t = $('#an-boot-text');
      if (t && text) t.textContent = text;
    } else {
      m.classList.add('hidden');
    }
  }
  function anEnsureEngineThen(cb) {
    anDiag('ensure: booted=' + !!insightBooted + ' worker=' + !!insightWorker + ' failed=' + !!insightBootFailed);
    if (insightBooted) { cb(); return; }
    anCancelWarmEngine();
    anPendingStart = cb;
    if (!insightWorker) insightEnsureWorker();
    else if (insightBootFailed) rebuildInsightWorker('拆棋分析重新加载引擎');
    const msg = insightBootFailed ? '引擎加载失败，正在重试…' : (anBootLastStatus || '正在加载引擎，就绪后自动开始…');
    $('#analysis-status').textContent = msg;
    anSetBootMask(true, msg);
  }
  let anPendingStart = null;

  function anStartAnalyze() {
    anCancelAiTimer();
    anBalanceOn = false; anBalanceMarks = [];
    anPinCand = -1; anPinStep = 0;
    anEnsureEngineThen(() => {
      if (!insightWorker || !insightBooted) return;
      // 空棋盘不再自动落天元：棋盘保持空盘，引擎对空盘会直接给出天元候选（走 anFallbackCandidates
      // 的兜底候选），以「候选圈」形式显示，让用户自己决定要不要落子。
      // 旧实现会自动替用户落一颗黑 H8，等于偷偷改了局面，用户很容易误以为是自己点的。
      anContinuous = true; anNaturalStopNote = ''; // v317：进入持续分析（粘性，引擎自然算尽后仍保持）
      anMode = 'analysis';
      anFirstFrameShown = false; // 新一轮：首帧立即显示，然后进入 200ms 显示节流
      anLastPaintAt = 0;
      anRunning = true; anCands = []; anStats = null; anScanPoints = []; anSelCand = 0;
      anToken = ++insightToken;
      // 「计算分析」始终持续分析（Meter 同款开关语义）：只有用户点停止/摆子才结束。
      // 思考时间只约束「计算一手」和「扫描」，不再让分析几秒后自然停住。
      const infinite = true;
      const budget = clampNum($('#an-budget').value, 0.2, 600, 5) * 1000;
      const count = clampNum($('#an-count').value, 1, 20, 2);
      try {
        insightWorker.postMessage({ cmd: 'analyze', token: anToken, mode: 'analysis', moves: anMoves, ruleId: anRuleId(), options: anOptions(), count, movetimeMs: infinite ? 0 : budget });
        anDiag('sent analyze token=' + anToken + ' moves=' + anMoves.length + ' infinite=' + infinite);
      } catch (e) { anRunning = false; anDiag('post analyze failed: ' + e.message); }
      anRender(); renderAnPV();
    });
  }
  function anStartScan() {
    anCancelAiTimer();
    anContinuous = false; anNaturalStopNote = ''; // v317：扫描模式接管，解除持续分析意愿
    anPinCand = -1; anPinStep = 0;
    anEnsureEngineThen(() => {
      if (!insightWorker || !insightBooted) return;
      anStopAnalysis();
      // 空棋盘没有待分析的「上一手」，扫描直接提示先落子。
      if (!anMoves.length) {
        try { toast('棋盘还是空的：先落一手，再扫描其余点位的胜率'); } catch (e) {}
        anRunning = false; anBalanceOn = false; anBalanceMarks = [];
        anMode = 'analysis'; anRender(); renderAnPV();
        return;
      }
      anMode = 'scan'; anRunning = true; anScanPoints = []; anCands = []; anStats = null; anSelCand = 0;
      anBalanceOn = false; anBalanceMarks = [];
      anToken = ++insightToken;
      try {
        // movetimeMs=0：持续扫描，直到用户再点「扫描」/「停止」/改局面（Meter 同款）
        insightWorker.postMessage({ cmd: 'analyze-scan', token: anToken, moves: anMoves, ruleId: anRuleId(), options: anOptions(), movetimeMs: 0 });
      } catch (e) { anRunning = false; }
      anRender(); renderAnPV();
    });
  }
  function anToggleScan() {
    if (anRunning && anMode === 'scan') {
      anCancelAiTimer();
      anStopAnalysis();
      anBalanceOn = false; anBalanceMarks = [];
      anRender(); renderAnPV();
      try { toast('扫描已停止，结果保留'); } catch (e) {}
      return;
    }
    anStartScan();
  }
  function anPlayOne(auto) {
    anCancelAiTimer();
    const autoPlay = !!auto;
    // v317：计算一手是一步一停的限时操作，解除持续分析意愿（自动 AI 依赖 anPlayOne(true) 后不再自动续算）
    anContinuous = false; anNaturalStopNote = '';
    anStopAnalysis();
    anEnsureEngineThen(() => {
      if (!insightWorker || !insightBooted) return;
      anRunning = true; anToken = ++insightToken;
      anFirstFrameShown = false; anLastPaintAt = 0;
      // 复用 analyze 限时搜索，done 时取一选落子
      anMode = 'playone'; anCands = []; anStats = null; anScanPoints = []; anSelCand = 0;
      anPinCand = -1; anPinStep = 0; anBalanceOn = false; anBalanceMarks = [];
      const budget = clampNum($('#an-budget').value, 0.2, 600, 5) * 1000;
      try {
        insightWorker.postMessage({ cmd: 'analyze', token: anToken, mode: 'analysis', moves: anMoves, ruleId: anRuleId(), options: anOptions(), count: 1, movetimeMs: budget });
      } catch (e) { anRunning = false; }
      anRender();
      if (autoPlay) anRender();
    });
  }

  /* ---------------- 棋谱库搜索（同一手数局面） ----------------
   * 用户摆出局面 → 一键在 16.6 万局 RenjuNet 棋谱里找出「第 N 手局面完全相同」的对局。
   * 68MB 棋谱库的下载/解析/索引/扫描全部放在独立 Worker（renju-search-worker.js），
   * 不占用主线程，不影响棋盘交互与引擎分析。
   * 两种口径可切换，默认逐手顺序（seq）：第 N 手的落子先后与用户摆的完全一致，
   * 保证局面越深结果越少；「同盘面任意次序」（set）只看黑白落点集合，同色内重排也算。
   */
  let rjWorker = null;
  let rjFallback = false;      // Worker 不可用时改在主线程检索，结果口径完全一致
  let rjFallbackToken = 0;
  let rjToken = 0;
  const RJ_PAGE = 30;
  let rjState = {
    rows: [], total: 0, ply: 0, counts: null, capped: 0, elapsed: 0,
    libTotal: 0, busy: false, err: '', shown: 0, sort: 'date', mode: 'seq', dirty: false, progress: ''
  };

  function rjShare() {
    try { return new URLSearchParams(location.search).get('sharecode') || ''; } catch (e) { return ''; }
  }
  function rjUseFallback(reason) {
    rjFallback = true;
    try { if (rjWorker) rjWorker.terminate(); } catch (e) {}
    rjWorker = null;
    rjFallbackToken = ++rjToken;
    rjState.busy = true;
    rjState.err = '';
    rjState.progress = '检索线程不可用，已切换主线程继续检索…';
    rjRender();
    rjRunFallback({
      cmd: 'search', token: rjFallbackToken,
      moves: anMoves.map(m => ({ x: m.x, y: m.y, color: m.color })),
      rule: $('#an-search-rule') ? $('#an-search-rule').value : '',
      result: $('#an-search-result') ? $('#an-search-result').value : '',
      minRating: clampNum($('#an-search-rating') ? $('#an-search-rating').value : 0, 0, 3000, 0),
      sort: rjSortValue(), mode: rjModeValue(), maxRows: 2000
    });
  }
  function rjRunFallback(msg) {
    const run = window.__qjRenjuMainFallback;
    if (typeof run !== 'function') { rjFail('棋谱库检索失败：检索线程不可用，且兜底脚本未载入'); return; }
    try {
      run(msg, m => {
        if (m && m.token === rjFallbackToken) rjOnMessage(m);
      });
    } catch (e) { rjFail('棋谱库检索失败：' + (e && e.message ? e.message : e)); }
  }
  function rjEnsureWorker() {
    if (rjFallback) return null;
    if (rjWorker) return rjWorker;
    const sc = rjShare();
    // 固定脚本版本号 + 构建号 cache-buster：每次发版都是全新缓存键，SW 不会把
    // 发版瞬间抓到的旧版检索 worker 锁在缓存里；旧缓存自然绕过。
    let url = 'renju-search-worker.js?v=5&cb=' + encodeURIComponent(QJ_BUILD);
    if (sc) url += '&sharecode=' + encodeURIComponent(sc);
    try { rjWorker = new Worker(url); } catch (e) { rjUseFallback('worker-new'); return null; }
    rjWorker.onmessage = e => rjOnMessage(e.data || {});
    rjWorker.onerror = e => {
      // 脚本加载/网络被浏览器拦时，Worker 只给模糊的 Failed to fetch；
      // 这里立刻换主线程重跑同一 token，用户不会看到红字。
      rjUseFallback('worker-error');
    };
    return rjWorker;
  }
  function rjSortValue() {
    const el = $('#an-search-sort');
    return el && el.value === 'rating' ? 'rating' : 'date';
  }
  function rjModeValue() {
    const el = $('#an-search-mode');
    return el && el.value === 'set' ? 'set' : 'seq';
  }
  function rjSort(rows, sort) {
    const byRating = sort === 'rating';
    return (rows || []).slice().sort((a, b) => {
      if (byRating) {
        const ra = Math.max(a.blackRating || 0, a.whiteRating || 0);
        const rb = Math.max(b.blackRating || 0, b.whiteRating || 0);
        if (rb !== ra) return rb - ra;
      }
      const da = String(a.date || ''), db = String(b.date || '');
      if (da !== db) return da < db ? 1 : -1;
      return 0;
    });
  }
  function rjProgressText(phase, done, total) {
    if (phase === 'cache') return '正在读取本地棋谱库缓存…';
    if (phase === 'load') {
      if (!total) return '正在载入棋谱库 ' + (done / 1048576).toFixed(1) + 'MB…';
      const pct = Math.max(1, Math.min(99, Math.round(done / total * 100)));
      return '正在载入棋谱库 ' + pct + '%（' + (done / 1048576).toFixed(1) + ' / ' + (total / 1048576).toFixed(1) + 'MB，仅首次；已自动备用线路）';
    }
    if (phase === 'parse') return '正在解析棋谱库（约 68MB）…';
    if (phase === 'index') return '正在建立局面索引…' + (total ? ' ' + Math.round(done / total * 100) + '%' : '');
    return '正在检索…';
  }
  function rjOnMessage(m) {
    if (m.evt === 'progress') {
      rjState.progress = rjProgressText(m.phase, m.done || 0, m.total || 0);
      if (rjState.busy) rjRender();
      return;
    }
    if (m.evt === 'ready') {
      rjState.libTotal = m.total || rjState.libTotal;
      if (rjState.busy && !rjState.rows.length) rjState.progress = '棋谱库已就绪（' + rjState.libTotal.toLocaleString() + ' 局），正在检索…';
      if (rjState.busy) rjRender();
      return;
    }
    if (m.evt === 'error') {
      if (m.token && m.token !== rjToken) return;
      // Worker 里加载失败（三条线路都不通/被浏览器拦截/缓存差异）时，主线程用同一份
      // 共享加载器再试一次；主线程也失败才展示错误，避免直接给用户红字。
      if (!rjFallback) {
        rjUseFallback('worker-fetch');
        return;
      }
      rjFail('棋谱库检索失败：' + (m.message || '未知错误'));
      return;
    }
    if (m.evt !== 'done' || m.token !== rjToken) return;
    rjState.busy = false;
    rjState.err = '';
    rjState.total = m.total || 0;
    rjState.ply = m.ply || anMoves.length;
    rjState.counts = m.counts || { b: 0, w: 0, d: 0 };
    rjState.capped = m.capped || 0;
    rjState.elapsed = m.elapsed || 0;
    rjState.libTotal = m.libTotal || rjState.libTotal;
    rjState.rows = rjSort(m.rows || [], rjSortValue());
    rjState.sort = rjSortValue();
    rjState.mode = rjModeValue();
    rjState.shown = Math.min(rjState.rows.length, RJ_PAGE);
    rjState.dirty = false;
    rjRender();
  }
  function rjFail(msg) {
    rjState.busy = false;
    rjState.err = String(msg || '检索失败');
    rjRender();
  }
  function rjSearch() {
    if (!anMoves.length) { toast('先在棋盘上摆出局面，再搜索棋谱库'); return; }
    if (rjState.busy) return;
    const w = rjEnsureWorker();
    if (!w) return;
    const rule = $('#an-search-rule') ? $('#an-search-rule').value : '';
    const result = $('#an-search-result') ? $('#an-search-result').value : '';
    const minRating = clampNum($('#an-search-rating') ? $('#an-search-rating').value : 0, 0, 3000, 0);
    if ($('#an-search-rating')) $('#an-search-rating').value = String(minRating);
    rjToken++;
    rjState.busy = true; rjState.err = ''; rjState.rows = []; rjState.total = 0;
    rjState.counts = null; rjState.capped = 0; rjState.shown = 0; rjState.dirty = false;
    rjState.ply = anMoves.length; rjState.sort = rjSortValue(); rjState.mode = rjModeValue();
    rjState.progress = '正在准备检索…';
    rjRender();
    if (!w) return; // rjUseFallback 已经启动主线程检索
    try {
      w.postMessage({
        cmd: 'search', token: rjToken,
        moves: anMoves.map(m => ({ x: m.x, y: m.y, color: m.color })),
        rule: rule, result: result, minRating: minRating, sort: rjState.sort,
        mode: rjModeValue(), maxRows: 2000
      });
    } catch (e) { rjUseFallback('postMessage'); return; }
    try { localStorage.setItem('qj_search_rating', String(minRating)); } catch (e) {}
  }
  function rjRowHtml(g) {
    const kind = libResultText(g);
    const resCls = kind === '黑胜' ? 'is-b' : kind === '白胜' ? 'is-w' : 'is-d';
    const bName = libCnName(g.black, g) || g.black || '—';
    const wName = libCnName(g.white, g) || g.white || '—';
    const meta = [g.date, libRuleName(g.rule), g.tournamentName].filter(Boolean).map(s => esc(String(s))).join(' · ');
    const rating = libRating(g);
    return '<div class="an-srow">' +
      '<div class="an-srow-top">' +
        '<span class="an-srow-dot is-b" title="黑方"></span><b title="' + esc(g.black || '') + '">' + esc(bName) + '</b>' +
        '<span class="an-srow-vs">vs</span>' +
        '<span class="an-srow-dot is-w" title="白方"></span><b title="' + esc(g.white || '') + '">' + esc(wName) + '</b>' +
        '<span class="an-srow-res ' + resCls + '">' + esc(kind) + '</span>' +
      '</div>' +
      '<div class="an-srow-meta">' + (meta || '无日期 / 赛事信息') + '</div>' +
      '<div class="an-srow-foot"><span>' + esc(rating || '无等级分') + '</span>' +
        '<button class="an-srow-load" type="button" data-load="' + esc(String(g.id)) + '">载入拆棋</button>' +
      '</div>' +
      '</div>';
  }
  function rjRender() {
    const stat = $('#an-search-stat'), list = $('#an-search-list'), moreWrap = $('#an-search-more-wrap');
    const plyEl = $('#an-search-ply'), sub = $('#an-search-sub'), go = $('#an-search-go');
    if (plyEl) plyEl.textContent = anMoves.length + ' 手';
    if (go) go.disabled = rjState.busy || !anMoves.length;
    if (sub) sub.textContent = '同手数局面匹配';
    if (!stat || !list) return;
    if (rjState.busy) {
      stat.textContent = rjState.progress || '正在检索棋谱库…';
      stat.classList.add('is-busy');
      list.innerHTML = '<div class="an-search-empty is-loading"><i></i>正在检索 16 万局棋谱…</div>';
      if (moreWrap) moreWrap.classList.add('hidden');
      return;
    }
    stat.classList.remove('is-busy');
    if (rjState.err) {
      stat.textContent = rjState.err;
      list.innerHTML = '<div class="an-search-empty is-err">' + esc(rjState.err) + '</div>';
      if (moreWrap) moreWrap.classList.add('hidden');
      return;
    }
    if (!rjState.ply) {
      stat.textContent = anMoves.length
        ? '点「搜索此局面」，只搜同一手数下完全相同的局面'
        : '先在棋盘上摆出局面，再点「搜索此局面」';
      list.innerHTML = '<div class="an-search-empty">' +
        (anMoves.length ? '当前第 ' + anMoves.length + ' 手 · 规则与结果可按需筛选' : '也可先「载入对局」或输入局面代码') + '</div>';
      if (moreWrap) moreWrap.classList.add('hidden');
      return;
    }
    const c = rjState.counts || { b: 0, w: 0, d: 0 };
    const modeTxt = (rjState.mode === 'set') ? '同盘面任意次序' : '逐手顺序';
    let statTxt = '第 ' + rjState.ply + ' 手局面（' + modeTxt + '）· 共 ' + rjState.total.toLocaleString() + ' 局';
    if (rjState.total) statTxt += ' · 黑胜 ' + c.b + ' / 白胜 ' + c.w + ' / 和 ' + c.d;
    if (rjState.elapsed) statTxt += ' · ' + (rjState.elapsed / 1000).toFixed(2) + 's';
    if (rjState.capped) statTxt += '（显示前 ' + rjState.rows.length + ' 局）';
    if (rjState.dirty) statTxt += ' · 筛选条件已改，点搜索重新检索';
    stat.textContent = statTxt;
    stat.classList.toggle('is-stale', rjState.dirty || (rjState.ply !== anMoves.length));
    if (!rjState.rows.length) {
      list.innerHTML = '<div class="an-search-empty">第 ' + rjState.ply + ' 手没有出现这个局面。' +
        '<br>棋谱库里 16 万局都没走到过这个局面；可以少摆几手再搜（手数必须相同）。</div>';
      if (moreWrap) moreWrap.classList.add('hidden');
      return;
    }
    const shown = rjState.rows.slice(0, rjState.shown || RJ_PAGE);
    list.innerHTML = shown.map(rjRowHtml).join('');
    if (moreWrap) moreWrap.classList.toggle('hidden', shown.length >= rjState.rows.length);
    const moreBtn = $('#an-search-more');
    if (moreBtn) moreBtn.textContent = '加载更多（还有 ' + (rjState.rows.length - shown.length) + ' 局）';
  }
  function rjLoadGame(id) {
    const row = rjState.rows.find(r => String(r.id) === String(id));
    if (!row) { toast('这条记录不在当前结果里，请重新搜索'); return; }
    const lib = (typeof RenjuSearch !== 'undefined') ? RenjuSearch : (window.RenjuSearch || null);
    const moves = lib && lib.decode ? lib.decode(row.code) : [];
    if (!moves.length) { toast('这盘棋的棋谱为空，无法载入'); return; }
    const ply = Math.max(1, Math.min(rjState.ply || anMoves.length, moves.length));
    const resume = anContinuous && anMode === 'analysis'; // v317：粘性持续分析
    try { if (row.rule) anSetRule(row.rule); } catch (e) {}
    anCancelAiTimer();
    anStopAnalysis();
    // 只载入到匹配手数：棋盘局面与用户摆的完全一模一样，不会跳走。
    anMoves = moves.slice(0, ply).map(m => ({ x: m.x, y: m.y, color: m.color }));
    // 后续真实手序放进重做栈（栈顶是下一手）：按「下一步」可沿这盘棋走完。
    anRedo = moves.slice(ply).map(m => ({ x: m.x, y: m.y, color: m.color })).reverse();
    anCands = []; anStats = null; anScanPoints = []; anSelCand = 0;
    anPinCand = -1; anPinStep = 0; anBalanceOn = false; anBalanceMarks = []; anMode = 'analysis';
    anRender(); renderAnPV();
    const rest = moves.length - ply;
    const bName = libCnName(row.black, row) || row.black || '黑方';
    const wName = libCnName(row.white, row) || row.white || '白方';
    toast('已载入 ' + bName + ' vs ' + wName + ' · 第 ' + ply + ' 手局面' + (rest ? '，后续 ' + rest + ' 手可点「下一步」走完' : ''));
    if (resume) setTimeout(() => { if (anMode === 'analysis') anStartAnalyze(); }, 80);
    else anMaybeAiMove(150);
  }
  let rjPlyCache = -1;
  function rjSyncPly() {
    if (rjPlyCache === anMoves.length) return;
    rjPlyCache = anMoves.length;
    const plyEl = $('#an-search-ply');
    if (plyEl) plyEl.textContent = anMoves.length + ' 手';
    const go = $('#an-search-go');
    if (go) go.disabled = rjState.busy || !anMoves.length;
    const stat = $('#an-search-stat');
    if (stat && rjState.ply && !rjState.busy) stat.classList.toggle('is-stale', rjState.ply !== anMoves.length || rjState.dirty);
  }
  function rjInit() {
    const ratingEl = $('#an-search-rating');
    if (ratingEl && !ratingEl.dataset.inited) {
      ratingEl.dataset.inited = '1';
      let saved = 0;
      try { saved = Number(localStorage.getItem('qj_search_rating')) || 0; } catch (e) {}
      ratingEl.value = String(clampNum(saved, 0, 3000, 0));
    }
    rjRender();
  }

  // worker 事件独立分发（在 insightWorker.onmessage 顶部调用）
  function analysisOnWorkerMessage(m) {
    // 空闲握手内部事件不占用诊断标题，避免把刚完成的 scanboard-done 结果覆盖掉。
    if (m.evt === 'analyze-idle') return;
    if (m.evt==='__qj_bootstrap_ok' || m.evt==='booted' || m.evt==='bootfail' || m.evt==='workerfault' ||
        (m.evt && m.evt.indexOf('analyze') === 0) || (m.evt && m.evt.indexOf('scanboard') === 0)) {
      anDiag('msg ' + m.evt + ' token=' + (m.token == null ? '-' : m.token) +
        ' cands=' + (m.candidates ? m.candidates.length : '-') +
        ' pts=' + (m.points ? m.points.length : '-') +
        ' depth=' + (m.stats ? m.stats.depth : (m.depth != null ? m.depth : '-')) +
        ' book=' + (m.stats && m.stats.book ? 1 : 0) +
        (m.multi == null ? '' : ' multi=' + (m.multi ? 1 : 0)) +
        ' L=' + (m.linesLen == null ? '-' : m.linesLen) +
        (m.tail && m.tail.length ? ' tail=' + String(m.tail[m.tail.length - 1]).slice(0, 40) : '') +
        (m.bootTail && m.bootTail.length ? ' boot=' + String(m.bootTail[m.bootTail.length - 1]).slice(0, 40) : ' boot=NONE') +
        ' real=' + (insightWorker && insightWorker._qjReal ? 1 : 0) +
        ' want=' + (insightBootMulti ? 1 : 0) + ' allow=' + (insightAllowRealWorker ? 1 : 0) +
        (m.message ? ' err=' + String(m.message).slice(0, 60) : '') +
        (() => { const b = $('#qj-banner'); return (b && !b.hidden && b.textContent) ? ' BNR=' + String(b.textContent).slice(0, 60) : ''; })());
    }
    if (m.evt==='booted') {
      anWarmInProgress = false;
      if (anPendingStart) { const cb = anPendingStart; anPendingStart = null; setTimeout(() => { try { cb(); } catch (e) {} }, 40); }
      else {
        const as = $('#analysis-status');
        const av = $('#view-analysis');
        if (as && av && !av.classList.contains('hidden') && !anRunning) as.textContent = '引擎就绪 · 可分析';
      }
      return;
    }
    if (m.evt==='bootfail') {
      // 脚本装载失败/多线程不可用时主线程会自动重建重试，保留挂起任务让 booted 后自动续上；
      // 不可重试的失败（如资产下载失败）才清掉并显示错误。
      anWarmInProgress = false;
      const retryable = /装载失败|脚本加载失败/.test(m.message || '') || (insightAllowRealWorker && insightBootMulti);
      const st = $('#analysis-status');
      const failTxt = (retryable && anPendingStart) ? '引擎加载失败，正在重试…' : ('引擎加载失败：' + (m.message || ''));
      if (anPendingStart) {
        if (st) st.textContent = failTxt;
        anSetBootMask(true, failTxt);
      } else if (st) {
        st.textContent = retryable ? '引擎预热遇到网络波动，正在自动重试…' : '引擎加载失败，点「计算分析」重试';
      }
      if (!retryable) anPendingStart = null;
      return;
    }
    if (['analyze-start', 'analyze-frame', 'analyze-done', 'analyze-fail', 'scanboard-progress', 'scanboard-done', 'scanboard-fail'].indexOf(m.evt) < 0) return;
    if (m.token !== anToken) return;
    if (m.evt === 'analyze-start') return;
    if (m.evt === 'analyze-fail' || m.evt === 'scanboard-fail') {
      anRunning = false;
      anContinuous = false; anNaturalStopNote = ''; // v317：失败后不自动续算，避免坏局面反复重试
      $('#analysis-status').textContent = '分析失败：' + (m.message || '未知原因');
      anRender(); return;
    }
    if (m.evt === 'scanboard-progress') {
      if (anMode !== 'scan') return;
      // 新协议每帧带当前已算出的全部扫描点：边算边画，不再等整轮结束才一次性铺图。
      if (Array.isArray(m.points) && m.points.length) anScanPoints = anNormalizeScanPoints(m.points);
      const st = $('#analysis-status');
      if (st) st.textContent = (anBalanceOn ? '平衡点计算中 ' : '扫描中 ') + (anScanPoints.length || m.done || 0) + ' 个点' + (m.depth ? ' · 深度 ' + m.depth : '') + '…';
      anDraw();
      renderAnCandidates();
      return;
    }
    if (m.evt === 'scanboard-done') {
      if (anMode === 'scan') {
        if (Array.isArray(m.points) && m.points.length) anScanPoints = anNormalizeScanPoints(m.points);
        anRunning = false;
        anRender(); renderAnPV();
      }
      return;
    }
    // 平衡点帧：analyze-frame 携带持续更新的 YXBALANCE 落点
    if (m.mode === 'balance' || anMode === 'balance') {
      if (anMode !== 'balance') return;
      anStats = m.stats || anStats;
      const bc = (m.candidates && m.candidates[0]) || null;
      const bp = bc && bc.pv && bc.pv[0] ? bc.pv[0] : null;
      if (bp && bp.x >= 0 && bp.y >= 0 && anBoard()[bp.y * N + bp.x] === G.E) {
        anBalanceMarks = [{ x: bp.x, y: bp.y, win: bc.win, eval: bc.eval,
          depth: bc.depth || (anStats && anStats.depth) || 0 }];
      }
      const isBalDone = m.evt === 'analyze-done';
      if (isBalDone) anRunning = false;
      if (isBalDone) { anRender(); renderAnPV(); } else anThrottledRender();
      return;
    }
    // analyze-frame / analyze-done
    anStats = m.stats || anStats;
    const rawCands = m.candidates || [];
    // 普通模式：引擎原始候选就是「轮到方视角」，原样保留（win 归一到 0–1，eval 统一格式化），不换算成黑方。
    // 单点深算（「只分析此点」）：引擎收到的是「假设焦点手已落」的局面，返回的候选是
    // 对方应手、win/eval 是对方视角。这里合成一条焦点变化线并把胜率/分数翻回焦点手方
    // （＝轮到方）视角，伪装成一条候选，从而复用候选圈/悬停/滚轮/变化卡的全部逻辑。
    anCands = (anMode === 'focus')
      ? anFocusCandsFrom(rawCands, anFocus)
      : rawCands.map(c => Object.assign({}, c, {
          win: (c.win === null || c.win === undefined || !isFinite(Number(c.win)))
            ? null : Math.max(0, Math.min(1, Number(c.win))),
          eval: anShownScore(c.eval)
        }));
    if (anPinCand >= anCands.length) { anPinCand = -1; anPinStep = 0; }
    const isDone = m.evt === 'analyze-done';
    if (isDone) {
      anRunning = false;
      if (anMode === 'playone') {
        // 先退回 analysis 再落子，anPlace 才会据此触发下一手 AI 自动应手
        anMode = 'analysis';
        if (anCands.length && anCands[0].pv && anCands[0].pv[0]) {
          const p = anCands[0].pv[0];
          if (anBoard()[p.y * N + p.x] === G.E) anPlace(p.x, p.y);
        }
      }
      // 单点深算被 STOP 收尾时保留 focus 模式（棋盘仍显示焦点线），不要退回普通分析。
      if (anMode !== 'focus') anMode = 'analysis';
      // v317：持续分析中引擎自然算尽（必杀/定式/终局）时如实标注原因，并保持 anContinuous，
      // 下一次落子/悔棋/重做/切规则/载入会自动重新分析，不再停在空闲态让用户以为「莫名停下」。
      if (anContinuous && anMode === 'analysis') {
        const sc = anStats && anStats.eval ? anShownScore(anStats.eval) : '';
        anNaturalStopNote = /^[+-]M\d+$/i.test(sc)
          ? ('本轮已算尽（' + sc + '）· 再落子自动续算')
          : ((anStats && anStats.book) ? '定式速算完成 · 再落子自动续算' : '本轮搜索已结束 · 再落子自动续算');
      } else if (!anContinuous) {
        anNaturalStopNote = '';
      }
    }
    // 引擎每帧都推数据：深度/节点/用时/速度一秒几十次写入 DOM，看得眼花。
    // 数据层照常每帧更新（不丢最新结果）；显示层：结束帧立即渲染最终值，中间帧最多 5 次/秒。
    if (isDone) { anFirstFrameShown = false; anRender(); renderAnPV(); }
    else anThrottledRender();
    // 定式/秒杀局面没有迭代过程，明确告诉用户引擎给了什么，避免被误认为没启动。
    if (m.stats && m.stats.book && anCands.length && anCands[0].pv && anCands[0].pv[0]) {
      const p = anCands[0].pv[0], st = $('#analysis-status');
      if (st) st.textContent = '定式速算 · 引擎一手 ' + G.coord(p.x, p.y) + '（此局面无后续迭代）';
    }
  }

  // 自动预热引擎只在「隔离/单多线程状态已经稳定」后触发：
  // 首次访问 GitHub Pages 时 SW 还没接管、页面尚未隔离，此时预热会先下错单线程 10MB 权重，
  // 紧接着 SW 接管自动刷新又要重下多线程 38MB；因此未稳定前安静等待刷新，不做重复下载。
  function anEngineStateSettled() {
    try {
      var coi = (typeof crossOriginIsolated !== 'undefined') ? !!crossOriginIsolated : false;
      if (coi) return true;
      if (!('serviceWorker' in navigator)) return true;
      if (window.__qjSwFailed) return true;
      if (navigator.serviceWorker.controller) {
        if (sessionStorage.getItem('qj_iso_reload_givenup') === '1') return true; // 已尝试隔离刷新仍未隔离（浏览器不支持）
        return false;
      }
      return false;
    } catch (e) { return true; }
  }
  function anCancelWarmEngine() {
    if (anWarmTimer) { clearTimeout(anWarmTimer); anWarmTimer = 0; }
  }
  // 回访桌面端首页时先确认本机 IndexedDB 里确实已有对应版本的权重，避免缓存被清后
  // 在首页静默触发 38MB 重新下载。只读 keys（不反序列化 40MB 值），开销毫秒级。
  function anCheckCachedEngineAsset(cb) {
    try {
      var wantMulti = false;
      try {
        var caps = typeof anCaps === 'function' ? anCaps() : (insightCaps || (typeof detectInsightCaps === 'function' ? detectInsightCaps() : null));
        wantMulti = !!(insightAllowRealWorker && caps && caps.isolated && caps.threadCap > 1);
      } catch (e) {}
      var wantKey = 'rapfi-044.data'; // single/multi 共用 Rapfi 0.44 统一权重
      if (!window.indexedDB) { cb(false); return; }
      var req = indexedDB.open('rapfi-assets');
      req.onupgradeneeded = function () { try { req.transaction.abort(); } catch (e) {} };
      req.onerror = function () { cb(false); };
      req.onsuccess = function () {
        var db = req.result;
        try {
          if (!db.objectStoreNames.contains('files')) { db.close(); cb(false); return; }
          var tx = db.transaction('files', 'readonly');
          var g = tx.objectStore('files').getAllKeys();
          g.onsuccess = function () {
            var ok = false;
            try { ok = Array.isArray(g.result) && g.result.indexOf(wantKey) >= 0; } catch (e) {}
            try { db.close(); } catch (e) {}
            cb(ok);
          };
          g.onerror = function () { try { db.close(); } catch (e) {} cb(false); };
        } catch (e) { try { db.close(); } catch (x) {} cb(false); }
      };
    } catch (e) { cb(false); }
  }
  function anBeginWarmEngine() {
    anWarmInProgress = true;
    anDiag('warm: auto preboot engine');
    try {
      if (!insightEnsureWorker()) { anWarmInProgress = false; return; }
    } catch (e) { anWarmInProgress = false; return; }
    var as = $('#analysis-status');
    if (as && !anRunning) as.textContent = '引擎预热中 · 就绪后可直接分析';
  }
  function anWarmEngineTick() {
    anWarmTimer = 0;
    if (insightBooted || insightWorker || anRunning || anPendingStart || insightBootFailed) return;
    var av = $('#view-analysis'), hv = $('#view-home');
    var onAnalysis = !!(av && !av.classList.contains('hidden'));
    var homePrewarm = false;
    try {
      homePrewarm = !onAnalysis && !!(hv && !hv.classList.contains('hidden')) &&
        !document.documentElement.classList.contains('is-mobile') &&
        localStorage.getItem('qj_engine_ready_once') === '1';
    } catch (e) {}
    if (!onAnalysis && !homePrewarm) return;
    if (!anEngineStateSettled()) {
      if (anWarmTries++ < 14) anWarmTimer = setTimeout(anWarmEngineTick, 500);
      return;
    }
    if (homePrewarm) {
      if (anWarmCheckPending) return;
      anWarmCheckPending = true;
      anCheckCachedEngineAsset(function (ok) {
        anWarmCheckPending = false;
        if (!ok || insightBooted || insightWorker || anRunning || anPendingStart) return;
        var av2 = $('#view-analysis'), hv2 = $('#view-home');
        if (!(av2 && !av2.classList.contains('hidden')) && !(hv2 && !hv2.classList.contains('hidden'))) return;
        anBeginWarmEngine();
      });
      return;
    }
    anBeginWarmEngine();
  }
  function anScheduleWarmEngine(delay) {
    if (anWarmTimer || anWarmTries >= 14 || insightBooted || insightWorker || anRunning || insightBootFailed) return;
    anWarmTimer = setTimeout(anWarmEngineTick, delay == null ? 320 : delay);
  }
  function anPrewarmHomeSoon() {
    try {
      if (localStorage.getItem('qj_engine_ready_once') !== '1') return;
      if (document.documentElement.classList.contains('is-mobile')) return;
      anWarmTries = 0;
      anScheduleWarmEngine(30);
    } catch (e) {}
  }
  window.__qjResumeWarm = function () {
    try {
      var view = $('#view-analysis');
      if (view && !view.classList.contains('hidden')) {
        anWarmTries = 0;
        anScheduleWarmEngine(120);
        return;
      }
      var iv = $('#view-insight');
      if (iv && !iv.classList.contains('hidden') && !insightWorker && anEngineStateSettled()) {
        $('#insight-status').textContent = '引擎首次使用需下载权重与引擎文件并保存到本机（支持断点续传与 SHA-256 校验），请稍候。';
        insightEnsureWorker();
      }
    } catch (e) {}
  };
  function analysisEnter() {
    if (!anInited) {
      anInited = true;
      fillAnalysisRules();
      bindAnalysisEvents();
    }
    anRestoreAnalysisState();
    anFillPerformance();
    anEnhanceAnalysisSelects();
    anSyncCodeUI(true);
    anRender(); renderAnPV();
    rjInit();
    requestAnimationFrame(anDraw);
    if (!insightBootFailed) anWarmTries = 0;
    anScheduleWarmEngine(80);
  }
  const AN_RULE_FALLBACK = [
    { key: 'freestyle', name: '无禁手', desc: '双方长连算胜，无禁手限制' },
    { key: 'forbidden', name: '有禁手', desc: '黑方三三、四四、长连禁手' },
    { key: 'standard', name: '六不胜', desc: '双方恰好五连才胜，六连不算胜' }
  ];
  function fillAnalysisRules() {
    const sel = $('#an-rule'); if (!sel) return;
    if (!sel.options.length) {
      sel.innerHTML = AN_RULE_FALLBACK.map(r =>
        '<option value="' + r.key + '" data-desc="' + r.desc + '">' + r.name + '</option>').join('');
    }
    let saved = 'forbidden';
    try {
      // v303：默认口径改为「有禁手（连珠）」——之前默认无禁手会让同一局面评估与本地
      // Meter 完全相反（例：H8G8J8F7J7G7G9H9E6I7 无禁手黑 86%，连珠实际均势偏白）。
      // 一次性迁移旧默认值；迁移后仍尊重用户手动选择并持久化。
      if (!localStorage.getItem('qj_analysis_rule_v303_renju')) {
        localStorage.setItem('qj_analysis_rule_v303_renju', '1');
        localStorage.setItem('qj_analysis_rule', 'forbidden');
      }
      const v = localStorage.getItem('qj_analysis_rule');
      if (v && Array.from(sel.options).some(o => o.value === v)) saved = v;
    } catch (e) {}
    sel.value = saved;
    anSyncRuleChip();
  }

  /* ---------------- 拆棋页自定义下拉：原生 select 只保留取值，弹层统一暖纸 / 深墨金质感 ---------------- */
  let anSelectActive = null;
  let anSelectPop = null;
  function anSelectEnsurePop() {
    if (anSelectPop) return anSelectPop;
    const pop = document.createElement('div');
    pop.className = 'an-select-pop';
    pop.id = 'an-select-pop';
    pop.setAttribute('role', 'listbox');
    pop.tabIndex = -1;
    pop.hidden = true;
    document.body.appendChild(pop);
    anSelectPop = pop;
    pop.addEventListener('click', e => {
      if (!anSelectActive) return;
      const opt = e.target && e.target.closest ? e.target.closest('.an-select-opt') : null;
      if (!opt) return;
      anSelectChoose(anSelectActive, Number(opt.dataset.idx));
    });
    pop.addEventListener('mousemove', e => {
      if (!anSelectActive) return;
      const opt = e.target && e.target.closest ? e.target.closest('.an-select-opt') : null;
      if (!opt) return;
      const idx = Number(opt.dataset.idx);
      if (idx !== anSelectActive.index) anSelectSetActive(anSelectActive, idx, false);
    });
    pop.addEventListener('keydown', e => {
      if (!anSelectActive) return;
      const a = anSelectActive, n = a.options.length;
      if (e.key === 'ArrowDown') { e.preventDefault(); anSelectSetActive(a, (a.index + 1) % n, true); }
      else if (e.key === 'ArrowUp') { e.preventDefault(); anSelectSetActive(a, (a.index - 1 + n) % n, true); }
      else if (e.key === 'Home') { e.preventDefault(); anSelectSetActive(a, 0, true); }
      else if (e.key === 'End') { e.preventDefault(); anSelectSetActive(a, n - 1, true); }
      else if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); anSelectChoose(a, a.index); }
      else if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); const tr = a.trigger; anSelectClose(); if (tr) tr.focus(); }
      else if (e.key === 'Tab') { anSelectClose(); }
    });
    document.addEventListener('pointerdown', e => {
      if (!anSelectActive) return;
      if (anSelectActive.wrap.contains(e.target) || pop.contains(e.target)) return;
      anSelectClose();
    }, true);
    document.addEventListener('keydown', e => {
      if (!anSelectActive || e.key !== 'Escape') return;
      e.preventDefault(); e.stopPropagation();
      const tr = anSelectActive.trigger;
      anSelectClose();
      if (tr) tr.focus();
    }, true);
    window.addEventListener('resize', () => { if (anSelectActive) anSelectPlace(anSelectActive); });
    let scrollRaf = 0;
    window.addEventListener('scroll', e => {
      if (!anSelectActive) return;
      if (e.target === pop || (e.target && anSelectActive.wrap.contains(e.target))) return;
      if (scrollRaf) return;
      scrollRaf = requestAnimationFrame(() => {
        scrollRaf = 0;
        if (anSelectActive) anSelectPlace(anSelectActive);
      });
    }, true);
    window.addEventListener('hashchange', () => { if (anSelectActive) anSelectClose(); });
    return pop;
  }
  function anSelectPlace(a) {
    const pop = anSelectPop;
    if (!a || !pop || pop.hidden) return;
    const rect = a.trigger.getBoundingClientRect();
    if (!a.trigger.isConnected || (rect.width === 0 && rect.height === 0)) { anSelectClose(); return; }
    const hasDesc = a.options.some(o => o.desc);
    const longest = a.options.reduce((m, o) => Math.max(m, (o.label || '').length), 0);
    let w = Math.max(rect.width, hasDesc ? 250 : (longest > 11 ? 224 : 168));
    w = Math.min(w, Math.min(380, Math.max(150, window.innerWidth - 16)));
    let left = rect.left;
    if (left + w > window.innerWidth - 8) left = Math.max(8, rect.right - w);
    if (left < 8) left = 8;
    pop.style.width = w + 'px';
    pop.style.left = left + 'px';
    pop.style.top = (rect.bottom + 6) + 'px';
    pop.classList.remove('is-up');
    const mh = pop.offsetHeight;
    if (rect.bottom + 6 + mh > window.innerHeight - 8 && rect.top - 6 - mh >= 8) {
      pop.style.top = (rect.top - 6 - mh) + 'px';
      pop.classList.add('is-up');
    }
  }
  function anSelectClose() {
    if (!anSelectActive) return;
    const a = anSelectActive;
    a.trigger.setAttribute('aria-expanded', 'false');
    a.wrap.classList.remove('is-open');
    if (anSelectPop) {
      anSelectPop.hidden = true;
      anSelectPop.classList.remove('is-up');
      anSelectPop.innerHTML = '';
    }
    anSelectActive = null;
  }
  function anHideSettingsModal() {
    const m = $('#an-settings-modal');
    if (!m || m.classList.contains('hidden')) return;
    anSelectClose();
    m.classList.add('hidden');
    document.documentElement.classList.remove('an-modal-open');
  }
  function anSelectSetActive(a, idx, scroll) {
    if (!a || !anSelectPop) return;
    const opts = anSelectPop.querySelectorAll('.an-select-opt');
    if (!opts.length) return;
    const i = Math.max(0, Math.min(opts.length - 1, idx));
    a.index = i;
    opts.forEach((el, k) => el.classList.toggle('is-active', k === i));
    anSelectPop.setAttribute('aria-activedescendant', 'an-select-opt-' + i);
    if (scroll) {
      try { opts[i].scrollIntoView({ block: 'nearest' }); } catch (e) {}
    }
  }
  function anSelectChoose(a, idx) {
    if (!a) return;
    const opt = a.options[idx];
    if (!opt || opt.disabled) return;
    const desc = Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, 'value');
    desc.set.call(a.sel, opt.value);
    a.sync();
    const tr = a.trigger;
    anSelectClose();
    try { a.sel.dispatchEvent(new Event('change', { bubbles: true })); } catch (e) {}
    if (tr && tr.isConnected) { try { tr.focus({ preventScroll: true }); } catch (e) {} }
  }
  function anSelectOpen(a, startKey) {
    if (!a) return;
    if (anSelectActive) anSelectClose();
    try { a.sync(); } catch (e) {}
    a.options = Array.from(a.sel.options).map(o => ({
      value: o.value, label: (o.textContent || '').trim(), desc: o.dataset.desc || '', disabled: !!o.disabled
    }));
    if (!a.options.length) return;
    const pop = anSelectEnsurePop();
    pop.innerHTML = '';
    let selectedIdx = 0;
    a.options.forEach((o, i) => {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'an-select-opt';
      btn.id = 'an-select-opt-' + i;
      btn.dataset.idx = String(i);
      btn.disabled = !!o.disabled;
      btn.setAttribute('role', 'option');
      const isSel = o.value === a.sel.value;
      if (isSel) { btn.classList.add('is-selected'); selectedIdx = i; }
      btn.setAttribute('aria-selected', isSel ? 'true' : 'false');
      const main = document.createElement('span');
      main.className = 'an-select-opt-main';
      const label = document.createElement('span');
      label.className = 'an-select-opt-label';
      label.textContent = o.label;
      main.appendChild(label);
      if (o.desc) {
        const sub = document.createElement('small');
        sub.className = 'an-select-opt-desc';
        sub.textContent = o.desc;
        main.appendChild(sub);
      }
      btn.appendChild(main);
      const check = document.createElement('span');
      check.className = 'an-select-opt-check';
      check.innerHTML = '<svg viewBox="0 0 16 16" aria-hidden="true"><path d="M3.1 8.4 6.5 11.6 12.9 4.8"/></svg>';
      btn.appendChild(check);
      pop.appendChild(btn);
    });
    pop.hidden = false;
    // 先量高度再决定是否向上展开，避免弹层被视口底部截断。
    anSelectPlace(a);
    a.trigger.setAttribute('aria-expanded', 'true');
    a.wrap.classList.add('is-open');
    a.trigger.setAttribute('aria-controls', pop.id);
    anSelectActive = a;
    const idx = startKey === 'last' ? a.options.length - 1 : (startKey === 'first' ? 0 : selectedIdx);
    anSelectSetActive(a, idx, false);
    try { pop.focus({ preventScroll: true }); } catch (e) {}
  }
  function anEnhanceSelect(sel) {
    if (!sel || sel.dataset.anEnhanced === '1') return null;
    if (sel.multiple || (sel.size && sel.size > 1)) return null;
    const readOptions = () => Array.from(sel.options).map(o => ({
      value: o.value, label: (o.textContent || '').trim(), desc: o.dataset.desc || '', disabled: !!o.disabled
    }));
    let options = readOptions();
    if (!options.length) return null;
    sel.dataset.anEnhanced = '1';
    sel.classList.add('an-native-select');
    sel.setAttribute('tabindex', '-1');
    const compact = !!sel.closest('.an-search-filters,.ai-row,.puzzle-filters,.rating-toolbar,.deep-lib-bar,.lt-row,.lib-filters,.ie-row,.ip-grid');
    const inline = sel.id === 'local-rule-select';
    const wrap = document.createElement('span');
    wrap.className = 'an-select' + (sel.closest('.an-search-filters') ? ' an-select--sm' : '') +
      (compact ? ' an-select--compact' : '') + (inline ? ' an-select--inline' : '');
    const trigger = document.createElement('button');
    trigger.type = 'button';
    trigger.className = 'an-select-trigger';
    trigger.setAttribute('aria-haspopup', 'listbox');
    trigger.setAttribute('aria-expanded', 'false');
    let aria = sel.getAttribute('aria-label') || '';
    if (!aria) {
      const row = sel.closest('.an-set-row');
      const b = row && row.querySelector('.an-set-label b');
      if (b) aria = b.textContent.trim();
      else {
        const lab = sel.closest('label');
        if (lab && lab.firstChild && lab.firstChild.nodeType === 3) aria = lab.firstChild.textContent.trim();
      }
    }
    if (aria) trigger.setAttribute('aria-label', aria);
    const valSpan = document.createElement('span');
    valSpan.className = 'an-select-value';
    const caret = document.createElement('span');
    caret.className = 'an-select-caret';
    caret.innerHTML = '<svg viewBox="0 0 12 8" aria-hidden="true"><path d="M1.5 1.75 6 6.25l4.5-4.5"/></svg>';
    trigger.appendChild(valSpan);
    trigger.appendChild(caret);
    wrap.appendChild(trigger);
    sel.parentNode.insertBefore(wrap, sel.nextSibling);
    const nativeDesc = Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, 'value');
    let api = null;
    const optionSig = () => options.map(o => o.label + '\u0001' + (o.desc || '')).join('\u0002');
    const sync = () => {
      options = readOptions();
      const cur = options.find(o => o.value === sel.value) || options[0];
      valSpan.textContent = cur ? cur.label : '';
      if (aria) trigger.setAttribute('aria-label', aria + '：' + (cur ? cur.label : ''));
      const isHidden = !!sel.hidden || sel.style.display === 'none' || sel.classList.contains('hidden');
      wrap.classList.toggle('hidden', isHidden);
      wrap.classList.toggle('is-disabled', !!sel.disabled);
      trigger.disabled = !!sel.disabled;
      if (api && anSelectActive && anSelectActive.sel === sel) {
        const nextSig = optionSig();
        if (api.optionSig && api.optionSig !== nextSig) anSelectClose();
        api.optionSig = nextSig;
      } else if (api) {
        api.optionSig = optionSig();
      }
    };
    try {
      Object.defineProperty(sel, 'value', {
        configurable: true,
        get() { return nativeDesc.get.call(this); },
        set(v) { nativeDesc.set.call(this, v); sync(); }
      });
    } catch (e) {}
    sel.addEventListener('change', sync);
    api = { sel, wrap, trigger, options, index: 0, sync, optionSig: '' };
    sync();
    try {
      const mo = new MutationObserver(() => { sync(); });
      mo.observe(sel, { childList: true, subtree: true, attributes: true, attributeFilter: ['disabled', 'hidden', 'class', 'style'] });
    } catch (e) {}
    trigger.addEventListener('click', e => {
      e.preventDefault();
      e.stopPropagation();
      if (Date.now() - (api.keyOpenedAt || 0) < 140) { api.keyOpenedAt = 0; return; }
      if (anSelectActive && anSelectActive.wrap === wrap) { anSelectClose(); return; }
      anSelectOpen(api);
    });
    trigger.addEventListener('keydown', e => {
      if (e.key === 'ArrowDown' || e.key === 'ArrowUp' || e.key === 'Enter' || e.key === ' ') {
        e.preventDefault(); e.stopPropagation();
        if (e.repeat) return;
        api.keyOpenedAt = Date.now();
        if (anSelectActive && anSelectActive.wrap === wrap) anSelectClose();
        else anSelectOpen(api, e.key === 'ArrowUp' ? 'last' : 'first');
      }
    });
    return api;
  }
  function qjEnhanceSelects(root) {
    const scope = root && root.querySelectorAll ? root : document;
    const list = [];
    if (scope.matches && scope.matches('select')) list.push(scope);
    scope.querySelectorAll('select').forEach(s => list.push(s));
    list.forEach(s => {
      try { if (!s.closest('.an-select')) anEnhanceSelect(s); } catch (e) {}
    });
  }
  function anEnhanceAnalysisSelects() {
    ['an-rule', 'an-caution', 'an-nodes', 'an-search-rule', 'an-search-result', 'an-search-sort', 'an-search-mode']
      .forEach(id => { const el = $('#' + id); if (el) anEnhanceSelect(el); });
  }
  // 悬停命中判定：优先命中候选圈首点，其次命中扫描点。返回是否命中（决定要不要重绘卡片）。
  function anUpdateHover(x, y) {
    const inBoard = x >= 0 && y >= 0 && x < N && y < N;
    anHover = inBoard ? { x, y } : null;
    let cand = -1, scan = null;
    if (inBoard) {
      const n = anCandCount();
      const list = (anMode === 'scan' && anScanPoints.length) ? null : anCands;
      if (list) {
        const seen = new Set();
        for (let i = 0; i < Math.min(n, list.length); i++) {
          const c = list[i]; if (!c.pv || !c.pv[0]) continue;
          const p0 = c.pv[0], k = p0.x + ',' + p0.y;
          if (seen.has(k)) continue; seen.add(k);
          if (p0.x === x && p0.y === y) { cand = i; break; }
        }
      }
      if (anMode === 'scan' && anScanPoints.length) {
        scan = anScanPoints.find(p => p.x === x && p.y === y) || null;
      }
    }
    const changed = cand !== anHoverCand || (scan ? scan.x : -1) !== (anHoverScan ? anHoverScan.x : -1) || (scan ? scan.y : -1) !== (anHoverScan ? anHoverScan.y : -1);
    anHoverCand = cand; anHoverScan = scan;
    // 换了一条变化就从第一手重新揭示，避免停留在上一条的第 N 手造成误读
    if (changed) anHoverStep = 1;
    return changed;
  }
  function anClearHover() {
    const changed = anHoverCand !== -1 || !!anHoverScan;
    anHover = null; anHoverCand = -1; anHoverScan = null; anHoverStep = 1;
    return changed;
  }
  // 滚轮逐步展开悬停变化：向下揭示下一手，向上退回上一手，到末/首手循环（Lizzie 同款）。
  // 循环后永远有下一手可去，wheel 一律 preventDefault，绝不把页面往下拉。返回是否真的变了。
  function anStepHover(deltaY) {
    if (anHoverCand < 0) return false;
    const cand = anCands[anHoverCand];
    if (!cand || !cand.pv || cand.pv.length < 2) return false;
    const max = cand.pv.length;
    const dir = deltaY > 0 ? 1 : (deltaY < 0 ? -1 : 0);
    if (!dir) return false;
    // 循环：((step-1+dir) mod max + max) mod max + 1。max>=2 时每次必变，不会停在边界。
    const next = ((anHoverStep - 1 + dir) % max + max) % max + 1;
    if (next === anHoverStep) return false;
    anHoverStep = next;
    return true;
  }

  // 单点深算（Lizzie「只分析此点」）：把用户选的点当作「假设落子」加入发给引擎的局面，
  // count=1 让引擎全部算力压在这一点的后续变化上。关键：不改 anMoves、不在真实棋盘落子，
  // 因此可分析任意空点（含候选圈之外的点），随时悔棋/落子/重开即退出焦点模式回到普通分析。
  function anAnalyzeFocus(x, y) {
    if (x < 0 || y < 0 || x >= N || y >= N) return;
    if (anBoard()[y * N + x] !== G.E) { toast('这个点已有棋子，换个空点再分析'); return; }
    anCancelAiTimer();
    anPinCand = -1; anPinStep = 0; anBalanceOn = false; anBalanceMarks = [];
    anEnsureEngineThen(() => {
      if (!insightWorker || !insightBooted) return;
      anStopAnalysis();               // 停掉正在进行的全盘分析，把算力让给单点
      const color = anNextColor();
      anFocus = { x, y, color };
      anMode = 'focus'; anRunning = true;
      anCands = []; anStats = null; anScanPoints = []; anSelCand = 0;
      anFirstFrameShown = false; anLastPaintAt = 0;
      anClearHover();
      anToken = ++insightToken;
      // 假设落子：把焦点手追加到局面末尾，规则/视角由它的颜色决定，引擎只算这一条线。
      const moves = anMoves.concat([{ x, y, color }]);
      try {
        insightWorker.postMessage({
          cmd: 'analyze', token: anToken, mode: 'focus', moves,
          ruleId: anRuleId(), options: anOptions(), count: 1, movetimeMs: 0
        });
        anDiag('sent focus token=' + anToken + ' at ' + G.coord(x, y) + ' moves=' + moves.length);
      } catch (e) { anRunning = false; anDiag('post focus failed: ' + e.message); }
      anRender(); renderAnPV();
      toast('集中算力分析 ' + G.coord(x, y) + '（假设落子，不进棋谱）');
    });
  }
  function anClearFocus() { anFocus = null; if (anMode === 'focus') anMode = 'analysis'; }

  // 指定颜色落子（右键菜单「插入黑子/白子」）。与 anPlace 的区别：颜色由用户指定，
  // 不走 anNextColor——这正是摆局面/复盘拆招要的。落子后若正在分析则对新局面续算。
  function anInsertStone(x, y, color) {
    if (x < 0 || y < 0 || x >= N || y >= N) return;
    if (anBoard()[y * N + x] !== G.E) { toast('这个点已有棋子'); return; }
    const resume = anContinuous && anMode === 'analysis'; // v317：粘性持续分析
    anCancelAiTimer();
    anMoves.push({ x, y, color });
    anRedo = [];
    anStopAnalysis();
    try { playStone(color); } catch (e) {}
    anCands = []; anStats = null; anScanPoints = []; anSelCand = 0;
    anPinCand = -1; anPinStep = 0; anBalanceOn = false; anBalanceMarks = []; anMode = 'analysis';
    anClearHover();
    anRender(); renderAnPV();
    anHideCtxMenu();
    if (resume) setTimeout(() => { anStartAnalyze(); }, 60);
    else anMaybeAiMove(150);
  }

  // ---- 右键菜单 ----
  const AN_CTX_ITEMS = [
    { act: 'analyze-here', icon: '◎', label: '只分析此点', hint: '算力集中此点' },
    { act: 'analyze-all', icon: '⊞', label: '分析所有点', hint: '全盘扫描胜率' },
    { act: 'sep1', sep: true },
    { act: 'insert-b', icon: '●', label: '插入黑子', hint: '' },
    { act: 'insert-w', icon: '○', label: '插入白子', hint: '' },
    { act: 'sep2', sep: true },
    { act: 'toggle-numbers', icon: '1', label: '显示/隐藏手数', hint: '' },
    { act: 'undo', icon: '↩', label: '上一手', hint: '' },
    { act: 'redo', icon: '↪', label: '下一手', hint: '' },
    { act: 'copy-code', icon: '⧉', label: '复制局面代码', hint: '' },
    { act: 'restart', icon: '✕', label: '清空棋盘', hint: '' }
  ];
  function anBuildCtxMenu() {
    const m = $('#an-ctx-menu'); if (!m) return;
    m.innerHTML = AN_CTX_ITEMS.map(it => it.sep
      ? '<div class="an-ctx-sep"></div>'
      : '<button class="an-ctx-item" data-act="' + it.act + '"><span class="an-ctx-ico">' + it.icon + '</span><span class="an-ctx-label">' + it.label + '</span>' + (it.hint ? '<span class="an-ctx-hint">' + it.hint + '</span>' : '') + '</button>'
    ).join('');
  }
  function anShowCtxMenu(x, y, clientX, clientY) {
    const m = $('#an-ctx-menu'); if (!m) return;
    anCtxXy = { x, y };
    if (!m.children.length) anBuildCtxMenu();
    m.classList.remove('hidden');
    // 定位在视口内，靠近点击处但不越界
    const r = m.getBoundingClientRect();
    const left = Math.min(clientX, window.innerWidth - r.width - 8);
    const top = Math.min(clientY, window.innerHeight - r.height - 8);
    m.style.left = Math.max(4, left) + 'px';
    m.style.top = Math.max(4, top) + 'px';
  }
  function anHideCtxMenu() {
    const m = $('#an-ctx-menu'); if (m) m.classList.add('hidden');
    anCtxXy = null;
  }
  function anCtxAction(act) {
    const p = anCtxXy;
    anHideCtxMenu();
    if (act === 'analyze-here') {
      if (!p) return;
      // Lizzie「只分析此点」：无论是否在候选范围内，都把算力集中到这一点深算，
      // 绝不落子（不改真实手序）。焦点手作为「假设落子」只进入引擎局面。
      anAnalyzeFocus(p.x, p.y);
      return;
    }
    if (act === 'analyze-all') { anStartScan(); return; }
    if (act === 'insert-b') { if (p) anInsertStone(p.x, p.y, B); return; }
    if (act === 'insert-w') { if (p) anInsertStone(p.x, p.y, W); return; }
    if (act === 'toggle-numbers') {
      // 独立的「手数」大按钮已从操作栏移除；棋盘下方全局设置条里的「手数」chip 仍是唯一开关，
      // 右键菜单复用同一个开关（走 data-board-pref 委托），保证状态与其它视图同步。
      const chip = document.querySelector('.an-board-shell [data-board-pref="numbers"]') || document.querySelector('[data-board-pref="numbers"]');
      if (chip) chip.click();
      return;
    }
    if (act === 'undo') { anUndo(); return; }
    if (act === 'redo') { anRedoMove(); return; }
    if (act === 'copy-code') {
      const code = anEncode();
      try { navigator.clipboard.writeText(code).then(() => toast('已复制：' + code)); }
      catch (e) { toast('局面代码：' + code); }
      return;
    }
    if (act === 'restart') { anRestart(); toast('棋盘已清空'); return; }
  }

  function bindAnalysisEvents() {
    const canvas = $('#analysis-board');
    if (canvas) {
      const toXY = e => {
        const rect = canvas.getBoundingClientRect();
        const S = Math.min(rect.width, rect.height), pad = S * 0.055, cell = (S - pad * 2) / (N - 1);
        const cx = e.clientX - rect.left, cy = e.clientY - rect.top;
        return { x: Math.round((cx - pad) / cell), y: Math.round((cy - pad) / cell) };
      };
      // 棋盘点击一律落子——拆棋要能在引擎给的选点上直接走子（旧版拦截候选圈做「选中」，
      // 导致点在候选圈上落不了子）。选候选看变化图用下方「分析路线」列表点选。
      canvas.addEventListener('click', e => { anHideCtxMenu(); const p = toXY(e); anPlace(p.x, p.y); });
      // 右键：弹出功能菜单（不再直接悔棋）
      canvas.addEventListener('contextmenu', e => {
        e.preventDefault();
        const p = toXY(e);
        anShowCtxMenu(p.x, p.y, e.clientX, e.clientY);
      });
      canvas.addEventListener('mousemove', e => {
        const p = toXY(e);
        if (anUpdateHover(p.x, p.y)) { anDraw(); renderAnPV(); }
        else anDraw();
      });
      canvas.addEventListener('mouseleave', () => { if (anClearHover()) renderAnPV(); anDraw(); });
      // 滚轮逐步展开悬停变化（Lizzie 同款）：命中候选时一律拦截页面滚动，变化到末手循环回首手。
      canvas.addEventListener('wheel', e => {
        if (anHoverCand < 0) return;              // 没命中候选就交给页面正常滚动
        // 命中候选：无论 anStepHover 是否改变步数都拦截，页面绝不被拉下去。
        e.preventDefault();
        if (anStepHover(e.deltaY)) { anDraw(); renderAnPV(); }
      }, { passive: false });
      // 手机长按（500ms）弹右键菜单：记录触点，超时未移动则弹菜单，并阻止随后的 click 落子
      let longTimer = null, longFired = false, touchStart = null;
      canvas.addEventListener('touchstart', e => {
        if (e.touches.length !== 1) return;
        const t = e.touches[0], p = toXY(t);
        touchStart = { x: t.clientX, y: t.clientY }; longFired = false;
        clearTimeout(longTimer);
        longTimer = setTimeout(() => {
          longFired = true;
          anShowCtxMenu(p.x, p.y, t.clientX, t.clientY);
        }, 500);
      }, { passive: true });
      canvas.addEventListener('touchmove', e => {
        if (!touchStart || !e.touches.length) return;
        const t = e.touches[0];
        if (Math.abs(t.clientX - touchStart.x) > 12 || Math.abs(t.clientY - touchStart.y) > 12) { clearTimeout(longTimer); longFired = false; }
      }, { passive: true });
      canvas.addEventListener('touchend', e => {
        clearTimeout(longTimer);
        if (longFired) { e.preventDefault(); longFired = false; }
      }, { passive: false });
    }
    // 菜单事件（document 级委托，避免绑定失效）
    const menu = $('#an-ctx-menu');
    if (menu) {
      menu.addEventListener('click', e => {
        const btn = e.target.closest('.an-ctx-item');
        if (btn) { e.stopPropagation(); anCtxAction(btn.dataset.act); }
      });
    }
    document.addEventListener('click', e => {
      if (menu && !menu.classList.contains('hidden') && !menu.contains(e.target)) anHideCtxMenu();
    }, true);
    document.addEventListener('keydown', e => {
      const t = e.target;
      const typing = !!(t && (t.tagName === 'INPUT' || t.tagName === 'TEXTAREA' || t.tagName === 'SELECT' || t.isContentEditable));
      if (e.key === 'Escape') {
        anHideCtxMenu();
        anHideSettingsModal();
        const xf = $('#an-xf-panel'); if (xf && !xf.hidden) anToggleXf(false);
        return;
      }
      if (typing) return;
      const view = $('#view-analysis'); if (!view || view.classList.contains('hidden')) return;
      if (e.key === 'ArrowLeft') { e.preventDefault(); anUndo(); }
      else if (e.key === 'ArrowRight') { e.preventDefault(); anRedoMove(); }
    });
    const bind = (id, fn) => { const el = $('#' + id); if (el) el.onclick = fn; };
    bind('an-undo', anUndo); bind('an-redo', anRedoMove); bind('an-restart', anRestart);
    // 手数开关：走全局 data-board-pref 委托（与对局/解题/复盘共用同一 showNumbers），
    // 这里只保证绑定分析事件时 active 状态是最新的，不再单独 onclick（否则一次点击切两次）。
    syncBoardPrefs();
    bind('an-analyze', anStartAnalyze);
    bind('an-stop', () => {
      anCancelAiTimer();
      anContinuous = false; anNaturalStopNote = ''; // v317：用户主动停止，解除粘性持续分析
      anStopAnalysis();
      if (anMode === 'balance') {
        anBalanceOn = false;
        if (!anBalanceMarks.length) anMode = 'analysis';
      }
      anRender(); renderAnPV();
    });
    bind('an-scan', anToggleScan);
    bind('an-play-one', () => anPlayOne(false));
    bind('an-ai-b', () => anToggleAi('b'));
    bind('an-ai-w', () => anToggleAi('w'));
    bind('an-balance', anToggleBalance);
    bind('an-count-btn', () => { const n = anCandCount(); anSetCountValue(n >= 8 ? 1 : n + 1); });
    bind('an-transform-toggle', () => { const p = $('#an-xf-panel'); anToggleXf(!p || p.hidden); });
    bind('an-xf-close', () => anToggleXf(false));
    document.querySelectorAll('[data-an-xf]').forEach(btn => { btn.onclick = () => anApplyTransform(btn.dataset.anXf); });
    const modal = $('#an-settings-modal');
    bind('an-settings-open', () => {
      anFillPerformance();
      if (modal) { modal.classList.remove('hidden'); document.documentElement.classList.add('an-modal-open'); }
    });
    if (modal) modal.querySelectorAll('[data-an-close]').forEach(el => { el.onclick = () => anHideSettingsModal(); });
    document.querySelectorAll('[data-an-fmt]').forEach(btn => { btn.onclick = () => anSetScanFmt(btn.dataset.anFmt); });
    document.querySelectorAll('#an-settings-modal [data-an-budget]').forEach(btn => {
      btn.onclick = () => {
        const b = $('#an-budget'); if (!b) return;
        b.value = btn.dataset.anBudget;
        try { localStorage.setItem('qj_analysis_budget', b.value); } catch (e) {}
        anSyncBudgetUI();
      };
    });
    bind('an-reset-defaults', () => {
      try { ['qj_analysis_count', 'qj_analysis_threads', 'qj_analysis_hash', 'qj_analysis_caution', 'qj_analysis_nodes', 'qj_analysis_budget', 'qj_analysis_scanfmt', 'qj_analysis_rule'].forEach(k => localStorage.removeItem(k)); } catch (e) {}
      anFillPerformance(); anSyncScanFmtUI();
      const ruleReset = $('#an-rule'); if (ruleReset) { ruleReset.value = 'forbidden'; anSyncRuleChip(); }
      const cauReset = $('#an-caution'); if (cauReset) cauReset.value = '3';
      try { toast('已恢复默认设置'); } catch (e) {}
    });
    const pvBox = $('#an-pv');
    if (pvBox) pvBox.addEventListener('click', e => {
      const st = e.target && e.target.closest ? e.target.closest('.an-pv-step') : null;
      if (!st || st.dataset.idx === undefined) return;
      const idx = +st.dataset.idx;
      anSelCand = idx; anPinCand = idx;
      anPinStep = Math.max(1, +st.dataset.step || 1);
      anDraw(); renderAnCandidates(); renderAnPV();
    });
    const codeIn = $('#an-code-input');
    if (codeIn) codeIn.addEventListener('keydown', e => {
      if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) { e.preventDefault(); const b = $('#an-code-load'); if (b) b.click(); }
    });
    bind('an-load-current', () => {
      const src = (game && game.moves && game.moves.length) ? game.moves : null;
      if (!src) { toast('当前没有对局棋谱可载入'); return; }
      const cont = anContinuous && anMode === 'analysis'; // v317：粘性持续分析
      try { if (game && game.rule) anSetRule(game.rule); } catch (e) {}
      anCancelAiTimer(); anMoves = src.map(m => ({ x: m.x, y: m.y, color: m.color }));
      anRedo = []; anStopAnalysis(); anCands = []; anStats = null; anScanPoints = []; anPinCand = -1; anPinStep = 0; anBalanceOn = false; anBalanceMarks = [];
      anRender(); renderAnPV(); toast('已载入 ' + anMoves.length + ' 手');
      if (cont) setTimeout(() => { if (anMode === 'analysis') anStartAnalyze(); }, 80);
      else anMaybeAiMove(150);
    });
    bind('an-code-load', () => {
      const moves = anDecode($('#an-code-input').value);
      const msg = $('#an-code-msg');
      if (!moves) { if (msg) msg.textContent = '局面代码无法识别'; return; }
      const codeWasRunning = anContinuous && anMode === 'analysis'; // v317：粘性持续分析
      anCancelAiTimer(); anMoves = moves; anRedo = []; anStopAnalysis(); anCands = []; anStats = null; anScanPoints = []; anSelCand = 0; anPinCand = -1; anPinStep = 0; anBalanceOn = false; anBalanceMarks = [];
      if (msg) msg.textContent = '已载入 ' + moves.length + ' 手';
      anRender(); renderAnPV(); anSyncCodeUI(true); anMaybeAiMove(150);
      if (codeWasRunning) setTimeout(() => { anStartAnalyze(); }, 80);
    });
    bind('an-code-copy', () => {
      const code = anEncode(), msg = $('#an-code-msg');
      try { navigator.clipboard.writeText(code).then(() => { if (msg) msg.textContent = '已复制：' + code; }); }
      catch (e) { if (msg) msg.textContent = '请手动复制：' + code; }
    });
    const inf = $('#an-infinite');
    if (inf) {
      try { const savedInf = localStorage.getItem('qj_analysis_infinite'); if (savedInf === '0') inf.checked = false; } catch (e) {}
      inf.onchange = () => {
        // 计算分析始终持续；该勾选项只作为偏好保留，不再禁用「计算一手/扫描」的思考时间
        try { localStorage.setItem('qj_analysis_infinite', inf.checked ? '1' : '0'); } catch (e) {}
      };
    }
    const ruleSel = $('#an-rule');
    if (ruleSel) ruleSel.onchange = () => {
      try { localStorage.setItem('qj_analysis_rule', ruleSel.value); } catch (e) {}
      const wasRunning = anContinuous && anMode === 'analysis'; // v317：粘性持续分析
      anSyncRuleChip();
      anCancelAiTimer(); anStopAnalysis(); anCands = []; anStats = null; anScanPoints = []; anPinCand = -1; anPinStep = 0; anBalanceOn = false; anBalanceMarks = []; anRender(); renderAnPV();
      // 规则口径变化后若原本正在分析，自动在新规则下续算（由 worker 串行泵保证空闲后再下发 INFO RULE）
      if (wasRunning) setTimeout(() => { anStartAnalyze(); }, 80);
    };
    const ruleChip = $('#an-rule-chip');
    if (ruleChip) ruleChip.onclick = () => { const b = $('#an-settings-open'); if (b) b.click(); };
    const ruleBar = $('#an-rulebar');
    if (ruleBar) ruleBar.addEventListener('click', e => {
      const btn = e.target && e.target.closest ? e.target.closest('[data-an-rule]') : null;
      if (!btn) return;
      const sel = $('#an-rule');
      if (!sel) return;
      sel.value = btn.dataset.anRule;
      try { sel.dispatchEvent(new Event('change', { bubbles: true })); } catch (err) {}
    });
    anSyncRuleChip();
    // 棋谱库搜索：一键检索同手数局面；结果行可「载入拆棋」按真实后续走完。
    bind('an-search-go', rjSearch);
    const searchList = $('#an-search-list');
    if (searchList) {
      searchList.addEventListener('click', e => {
        const btn = e.target.closest('[data-load]');
        if (btn) rjLoadGame(btn.dataset.load);
      });
    }
    bind('an-search-more', () => {
      rjState.shown = Math.min(rjState.rows.length, (rjState.shown || RJ_PAGE) + RJ_PAGE);
      rjRender();
    });
    ['an-search-rule', 'an-search-result', 'an-search-rating', 'an-search-mode'].forEach(id => {
      const el = $('#' + id);
      if (el) el.onchange = () => { rjState.dirty = true; rjRender(); };
    });
    bind('an-search-sort', () => {
      rjState.sort = rjSortValue();
      rjState.rows = rjSort(rjState.rows, rjState.sort);
      rjState.shown = Math.min(rjState.rows.length, Math.max(rjState.shown || RJ_PAGE, RJ_PAGE));
      rjRender();
    });
    window.addEventListener('resize', () => { if (!$('#view-analysis').classList.contains('hidden')) anDraw(); });
  }

  /* ---------------- 首页 / 规则页 ---------------- */
  // 房间自动过期清理：房间表按「容量×时长」持续扣云服务资源点，废弃房间不删会一直累积。
  // 每天最多清一次（localStorage 记日期），只删超过 2 天没心跳的房间（RLS 还限制只能删 1 天以上的），
  // 活跃对局有持续心跳、updated_at 很新，绝不会被误删。失败静默，绝不阻塞首页。
  const ROOM_CLEAN_KEY = 'qj_room_clean_date';
  function cleanupStaleRooms() {
    if (!cloudReady) return;
    const now = new Date();
    const today = now.getFullYear() + '-' + String(now.getMonth() + 1).padStart(2, '0') + '-' + String(now.getDate()).padStart(2, '0');
    try { if (localStorage.getItem(ROOM_CLEAN_KEY) === today) return; } catch (e) {}
    const cutoff = new Date(Date.now() - 2 * 24 * 3600 * 1000).toISOString();
    // 先写标记再发请求：即使请求失败，也不让每天反复重试白耗调用点；明天自然会再试。
    try { localStorage.setItem(ROOM_CLEAN_KEY, today); } catch (e) {}
    try {
      cloud.database.from('rooms').delete().lt('updated_at', cutoff).then(() => {}, () => {});
    } catch (e) {}
  }
  function renderHome() {
    cleanupStaleRooms();
    $('#rule-grid').innerHTML = G.RULES.map(r =>
      '<button class="rule-card" data-rule="' + r.key + '"><div class="rc-top"><span class="rc-icon">' + r.icon + '</span><span class="rc-tag">' + r.tag + '</span></div><h3>' + r.name + '</h3><p>' + r.short + '</p></button>').join('');
    $$('.rule-card').forEach(el => el.onclick = () => {
      const rule = el.dataset.rule;
      showView('game'); startLocal(rule);
      window.history.replaceState(null, '', location.pathname + location.search + '#/local/' + rule);
    });
    $('#rules-detail').innerHTML = G.RULES.map(r =>
      '<div class="rule-detail-card"><h3>' + r.name + '<span class="detail-tag">' + (r.group === 'renju' || r.key === 'forbidden' ? '有禁手' : '无禁手') + '</span></h3><ol>' + r.detail.map(d => '<li>' + d + '</li>').join('') + '</ol></div>').join('');
    drawHero();
  }

  /* ---------------- 路由 ---------------- */
  // 首次打开一律落首页：房间/对局/本地规则这类明确分享链接仍直达目标，
  // 但残留的 #/insight、#/records 等会把入口带偏，统一规范化为 #/home。
  // 注意：外层有走子历史变量 history，浏览器 API 必须显式写 window.history。
  function initialRoute() {
    const parts = String(location.hash || '').replace(/^#\/?/, '').split('/').filter(Boolean);
    const head = parts[0] || '';
    // analysis 也纳入深链白名单：拆棋页用户常刷新/分享当前局面，若被规范化回首页会丢失分析现场。
    const keepDeepLink = ['room', 'game', 'local', 'ai', 'insight', 'analysis', 'library', 'puzzle', 'learn'].includes(head);
    // 明确的分享/对局/拆棋深链：即使新标签首次打开也直达目标，不再被规范回首页；
    // 过去 analysis 没进这个名单，刷新/重开标签时会被 initialRoute 强制跳回首页并清空现场。
    const shareDeepLink = keepDeepLink;
    // 会话首次落地标记：用 sessionStorage（刷新保留、新标签/新会话重置）。
    // 首次打开一律进首页、清掉浏览器残留的 #/insight、#/analysis 等；
    // 而用户在同一会话内刷新洞察/拆棋（landed=true）时仍走深链恢复现场，两者不冲突。
    let landed = false;
    try { landed = sessionStorage.getItem('qj_landed') === '1'; } catch (e) {}
    try { sessionStorage.setItem('qj_landed', '1'); } catch (e) {}
    if (!landed && !shareDeepLink) {
      if (location.hash && location.hash !== '#/home') {
        window.history.replaceState(null, '', location.pathname + location.search + '#/home');
      }
      showView('home'); renderHome(); anPrewarmHomeSoon(); return;
    }
    if (!keepDeepLink) {
      if (head && head !== 'home') {
        window.history.replaceState(null, '', location.pathname + location.search + '#/home');
      }
      showView('home'); renderHome(); anPrewarmHomeSoon(); return;
    }
    route();
  }
  function route() {
    const h = location.hash.replace(/^#\/?/, '') || 'home';
    const parts = h.split('/');
    closeModal();
    if (typeof anHideSettingsModal === 'function') anHideSettingsModal();
    // 切换页面时清掉上一页的临时提示，避免「PDF 已生成 / 请先输入棋谱」串到别的页面。
    clearTimeout(toastTimer);
    const toastEl = $('#toast'); if (toastEl) toastEl.classList.remove('show');
    // 离开洞察页就停掉后台分析，避免隐藏页面还在跑引擎。
    // v19 审计修复：离开/切到拆棋分析页都要停洞察并转成可继续的暂停态，
    // 不能让 insightBusy 停留在 true（返回后假进行、进度不动、暂停键禁用）。
    // 拆棋分析复用同一 worker，二者不能同时下发搜索命令，统一在这里串行化。
    if (parts[0] !== 'insight') {
      if (typeof insightSuspendOnLeave === 'function') insightSuspendOnLeave();
      else if (insightWorker) { insightWorker.postMessage({ cmd: 'halt' }); insightToken++; }
    }
    if (parts[0] !== 'analysis' && typeof anRunning !== 'undefined' && anRunning) { anStopAnalysis(); }
    // 离开房间/对局页就停掉轮询，避免无关页面持续请求云端。
    if (parts[0] !== 'room' && !(parts[0] === 'game' && parts[1] === 'room')) {
      stopPolling();
      // P2P 联机：释放 WebRTC peer，避免 guest/host 占着死连接无法重开新房间。
      // 旧适配层无此方法时是空操作。
      try { if (cloud && cloud.database && typeof cloud.database.onLeave === 'function') cloud.database.onLeave(); } catch (e) {}
    }
    if (parts[0] === 'game' && parts[1] === 'room' && parts[2]) { openRoomGame(parts[2].toUpperCase()); return; }
    if (parts[0] === 'local') {
      const rule = parts[1] && G.RULE_MAP[parts[1]] ? parts[1] : (sessionStorage.getItem('qj_last_rule') || 'freestyle');
      showView('game'); startLocal(rule); return;
    }
    if (parts[0] === 'ai') {
      const rule = parts[1] && G.RULE_MAP[parts[1]] ? parts[1] : (localStorage.getItem('qj_ai_rule') || 'freestyle');
      showView('game'); startAI(rule); return;
    }
    if (parts[0] === 'rules') { showView('rules'); renderHome(); return; }
    if (parts[0] === 'records') { showView('records'); loadRecords(); return; }
    if (parts[0] === 'library') { showView('library'); initLibrary(); return; }
    if (parts[0] === 'puzzle') { showView('puzzle'); puzzleEnter(); return; }
    if (parts[0] === 'learn') { showView('learn'); learnEnter(); return; }
    if (parts[0] === 'insight') { showView('insight'); fillInsightRules(); fillInsightPerformance(); insightEnter(true); return; }
    if (parts[0] === 'analysis') {
      showView('analysis'); analysisEnter();
      // ?autoanalyze=1 供诊断使用：进页面即自动点「计算分析」，无需人工点击即可核对 worker 链路。
      if (/[?&]autoanalyze=1(?:&|$)/.test(location.search)) setTimeout(() => { try { anStartAnalyze(); } catch (e) { anDiag('autostart failed: ' + e.message); } }, 200);
      // ?autoscan=1 诊断全盘扫描链路：自动开始扫描，配合 ?diag=1 从标题栏核对实时推帧与收尾。
      if (/[?&]autoscan=1(?:&|$)/.test(location.search)) setTimeout(() => { try { anStartScan(); } catch (e) { anDiag('autoscan failed: ' + e.message); } }, 200);
      return;
    }
    if (parts[0] === 'room') {
      let code = parts[1], requestedMode = 'single';
      if (code === 'team') { code = null; requestedMode = 'team'; }
      else if (parts[2] === 'team') requestedMode = 'team';
      if (!code) {
        code = Math.random().toString(36).slice(2, 6).toUpperCase();
        // 异地联机：标记「本标签页是创房者」，P2P 适配层据此秒开 host，
        // 加入者（带着别人分享的房间码进来）无此标记，才走连接 host 的流程。
        try { sessionStorage.setItem('qj_p2p_created_code', code); } catch (e) {}
        location.replace('#/room/' + code + (requestedMode === 'team' ? '/team' : ''));
        return;
      }
      showView('room'); enterRoom(code, requestedMode); return;
    }
    showView('home'); renderHome(); anPrewarmHomeSoon();
  }
  function showView(name) {
    ['home', 'rules', 'room', 'records', 'game', 'analysis', 'insight', 'puzzle', 'library', 'learn'].forEach(v => $('#view-' + v).classList.toggle('hidden', v !== name));
    // 人机对弈面板只在 AI 模式显示；离开对局页停掉引擎后台搜索。
    const aiPanel = $('#ai-panel');
    if (aiPanel) aiPanel.classList.toggle('hidden', !(name === 'game' && mode === 'ai'));
    if (name !== 'game' && mode === 'ai') aiThinking = false;
    $('#view-game').classList.toggle('is-ai', name === 'game' && mode === 'ai');
    $$('#site-nav a').forEach(a => a.classList.toggle('active', a.dataset.nav === name ||
      (name === 'game' && a.dataset.nav === (mode === 'ai' ? 'ai' : 'local'))));
    $$('#mobile-nav a').forEach(a => a.classList.toggle('active', a.dataset.nav === name ||
      (name === 'game' && a.dataset.nav === 'game') ||
      (name === 'room' && a.dataset.nav === 'game')));
    window.scrollTo({ top: 0, behavior: 'instant' });
    try { qjEnhanceSelects($('#view-' + name)); } catch (e) {}
    requestAnimationFrame(() => { try { qjEnhanceSelects($('#view-' + name)); } catch (e) {} redraw(); });
    if (name === 'insight') requestAnimationFrame(() => requestAnimationFrame(insightDrawCurve));
    if (name === 'puzzle') requestAnimationFrame(() => requestAnimationFrame(puzzleRender));
    if (name === 'learn') requestAnimationFrame(() => { try { learnRender(); } catch (e) {} });
    if (name === 'analysis') {
      try {
        // 从当前对局/棋谱进入拆棋（空盘）时自动继承对局规则，避免连珠局面被无禁手口径误算。
        if (!anMoves.length && game && game.rule) anSetRule(game.rule);
        else anSyncRuleChip();
      } catch (e) {}
    }
  }
  // route() / 规则卡片都是先 showView('game') 再 startLocal/startAI，
  // showView 跑的时候 mode 还是上一页的旧值，AI 面板、is-ai 布局类、导航高亮都会算错。
  // 这里按新 mode 重算一遍，AI→本地不再残留面板，本地→AI 导航不再高亮错位。
  function syncGameModeChrome() {
    const aiPanel = $('#ai-panel');
    if (aiPanel) aiPanel.classList.toggle('hidden', mode !== 'ai');
    $('#view-game').classList.toggle('is-ai', mode === 'ai');
    $$('#site-nav a').forEach(a => a.classList.toggle('active',
      a.dataset.nav === 'game' || a.dataset.nav === (mode === 'ai' ? 'ai' : 'local')));
  }

  /* ================= 解题训练 · v323 全面重构 =================
   * 数据：轻量 manifest（内嵌在 app.js）+ 按题集懒加载 puzzle-data/*.json（2.4MB 拆分为 48 套）。
   * 题型：
   *  - VCF：本地正解线 / 真实 VCF 规则（每手必须带四，守方唯一防点自动应手；活四双四守方无解）。
   *  - 选点 / 选择题：对照 options 即时判题，支持多选提交、错点标红、漏点提示。
   *  - 三手胜 / VCT / 残局：Rapfi 引擎按需启动陪练 + 一选提示；引擎首次启动不阻塞题库浏览。
   * 进度：按题集记录已解、上次位置；错题本 / 收藏 / 每日一题 / 连胜全部本地持久化。
   */
  var PUZZLE_MANIFEST = {"v":3,"builtAt":"2026-12-27T07:00:28.971Z","localCount":6011,"webCount":7430,"sets":[{"id":"renju-01","name":"入门 · 黑先一手詰","file":"puzzle-data/renju-01.json","count":130,"level":1,"category":"basics","source":"renju.pages.dev","desc":"连珠经典入门题集，从一手诘、三手诘打好计算基本功。","modes":{"vcf":130},"modeSummary":"VCF","url":"https://renju.pages.dev/puzzle/json/%E5%85%A5%E9%97%A8-%E4%B8%80%E6%89%8B%E8%A9%B0_puzzle.json","bytes":8233},{"id":"renju-02","name":"入门 · 黑先三手詰","file":"puzzle-data/renju-02.json","count":200,"level":1,"category":"basics","source":"renju.pages.dev","desc":"连珠经典入门题集，从一手诘、三手诘打好计算基本功。","modes":{"san":148,"vcf":52},"modeSummary":"三手胜 148 / VCF 52","url":"https://renju.pages.dev/puzzle/json/%E5%85%A5%E9%97%A8-%E4%B8%89%E6%89%8B%E8%A9%B0_puzzle.json","bytes":13641},{"id":"renju-03","name":"入门 · 黑先五手詰","file":"puzzle-data/renju-03.json","count":75,"level":1,"category":"basics","source":"renju.pages.dev","desc":"连珠经典入门题集，从一手诘、三手诘打好计算基本功。","modes":{"san":69,"vcf":6},"modeSummary":"三手胜 69 / VCF 6","url":"https://renju.pages.dev/puzzle/json/%E5%85%A5%E9%97%A8-%E4%BA%94%E6%89%8B%E8%A9%B0_puzzle.json","bytes":5614},{"id":"renju-05","name":"入门 · 白先三手詰","file":"puzzle-data/renju-05.json","count":199,"level":1,"category":"basics","source":"renju.pages.dev","desc":"连珠经典入门题集，从一手诘、三手诘打好计算基本功。","modes":{"san":139,"vct":11,"vcf":49},"modeSummary":"三手胜 139 / VCT 11 / VCF 49","url":"https://renju.pages.dev/puzzle/json/%E5%85%A5%E9%97%A8-%E7%99%BD%E5%85%88%E4%B8%89%E6%89%8B%E8%A9%B0_puzzle.json","bytes":14428},{"id":"renju-15","name":"三手胜五子棋题解","file":"puzzle-data/renju-15.json","count":121,"level":3,"category":"san","source":"renju.pages.dev","desc":"三手胜专项：综合活三、四三与 VCF，在三手内找出取胜路线。","modes":{"san":112,"vct":9},"modeSummary":"三手胜 112 / VCT 9","url":"https://renju.pages.dev/puzzle/json/%E4%B8%89%E6%89%8B%E8%83%9C%E4%BA%94%E5%AD%90%E6%A3%8B%E9%A2%98%E8%A7%A3_puzzle.json","bytes":8049},{"id":"renju-19","name":"实战VCF","file":"puzzle-data/renju-19.json","count":678,"level":3,"category":"vcf","source":"renju.pages.dev","desc":"连续冲四（VCF）专项训练：每一手都要带四，直到成五。","modes":{"vcf":678},"modeSummary":"VCF","url":"https://renju.pages.dev/puzzle/json/%E5%AE%9E%E6%88%98VCF.json","bytes":80422},{"id":"renju-20","name":"黑先VCF","file":"puzzle-data/renju-20.json","count":504,"level":3,"category":"vcf","source":"renju.pages.dev","desc":"连续冲四（VCF）专项训练：每一手都要带四，直到成五。","modes":{"vcf":504},"modeSummary":"VCF","url":"https://renju.pages.dev/puzzle/json/%E9%BB%91%E5%85%88VCF_puzzle.json","bytes":39136},{"id":"renju-21","name":"白先VCF","file":"puzzle-data/renju-21.json","count":548,"level":3,"category":"vcf","source":"renju.pages.dev","desc":"连续冲四（VCF）专项训练：每一手都要带四，直到成五。","modes":{"vcf":548},"modeSummary":"VCF","url":"https://renju.pages.dev/puzzle/json/%E7%99%BD%E5%85%88VCF_puzzle.json","bytes":46958},{"id":"vcf-material","name":"VCF 实战精粹","file":"puzzle-data/vcf-material.json","count":763,"level":4,"category":"vcf","source":"qijian","desc":"取材真实对局的 VCF 片段，带完整正解线，最接近实战计算。","modes":{"vcf":763},"levelFilter":0},{"id":"vcf-batch-1001","name":"VCF 基础训练","file":"puzzle-data/vcf-batch-1001.json","count":500,"level":2,"category":"vcf","source":"qijian","desc":"从三手连续冲四开始，练熟“冲四 → 唯一防点 → 再冲四”的基本杀法。","modes":{"vcf":500},"levelFilter":0},{"id":"vcf-batch-2002","name":"VCF 进阶训练","file":"puzzle-data/vcf-batch-2002.json","count":1000,"level":3,"category":"vcf","source":"qijian","desc":"更长连续冲四链与多分支制胜，适合已经掌握基础 VCF 的棋友。","modes":{"vcf":1000},"levelFilter":0},{"id":"vcf-batch-3003","name":"VCF 强化训练","file":"puzzle-data/vcf-batch-3003.json","count":3748,"level":4,"category":"vcf","source":"qijian","desc":"大容量强化题库，覆盖复杂反四、带防与长链 VCF。","modes":{"vcf":3748},"levelFilter":0},{"id":"renju-04","name":"入门 · 黑先四追い","file":"puzzle-data/renju-04.json","count":200,"level":1,"category":"basics","source":"renju.pages.dev","desc":"连珠经典入门题集，从一手诘、三手诘打好计算基本功。","modes":{"vcf":200},"modeSummary":"VCF","url":"https://renju.pages.dev/puzzle/json/%E5%85%A5%E9%97%A8-%E5%9B%9B%E8%BF%BD%E3%81%84_puzzle.json","bytes":15725},{"id":"renju-12","name":"連珠苦楽部詰連珠","file":"puzzle-data/renju-12.json","count":94,"level":1,"category":"vcf","source":"renju.pages.dev","desc":"连续冲四（VCF）专项训练：每一手都要带四，直到成五。","modes":{"san":14,"vct":10,"vcf":70},"modeSummary":"三手胜 14 / VCT 10 / VCF 70","url":"https://renju.pages.dev/puzzle/json/%E9%80%A3%E7%8F%A0%E8%8B%A6%E6%A5%BD%E9%83%A8%E8%A9%B0%E9%80%A3%E7%8F%A0_puzzle.json","bytes":6607},{"id":"renju-31","name":"连珠俱乐部","file":"puzzle-data/renju-31.json","count":30,"level":3,"category":"vcf","source":"renju.pages.dev","desc":"连续冲四（VCF）专项训练：每一手都要带四，直到成五。","modes":{"san":9,"vct":1,"vcf":20},"modeSummary":"三手胜 9 / VCT 1 / VCF 20","url":"https://renju.pages.dev/puzzle/json/%E8%BF%9E%E7%8F%A0%E4%BF%B1%E4%B9%90%E9%83%A8_puzzle.json","bytes":2358},{"id":"renju-33","name":"高村政则诘连珠","file":"puzzle-data/renju-33.json","count":42,"level":5,"category":"vcf","source":"renju.pages.dev","desc":"连续冲四（VCF）专项训练：每一手都要带四，直到成五。","modes":{"vcf":42},"modeSummary":"VCF","url":"https://renju.pages.dev/puzzle/json/%E9%AB%98%E6%9D%91%E6%94%BF%E5%88%99%E8%AF%98%E8%BF%9E%E7%8F%A0_puzzle.json","bytes":6721},{"id":"renju-07","name":"五子棋阶梯训练第一章","file":"puzzle-data/renju-07.json","count":90,"level":2,"category":"san","source":"renju.pages.dev","desc":"三手胜专项：综合活三、四三与 VCF，在三手内找出取胜路线。","modes":{"vcf":10,"san":73,"vct":7},"modeSummary":"VCF 10 / 三手胜 73 / VCT 7","url":"https://renju.pages.dev/puzzle/json/%E4%BA%94%E5%AD%90%E6%A3%8B%E9%98%B6%E6%A2%AF%E8%AE%AD%E7%BB%83%E7%AC%AC%E4%B8%80%E7%AB%A0_puzzle.json","bytes":5771},{"id":"renju-17","name":"趣味连珠习题","file":"puzzle-data/renju-17.json","count":487,"level":3,"category":"san","source":"renju.pages.dev","desc":"三手胜专项：综合活三、四三与 VCF，在三手内找出取胜路线。","modes":{"san":483,"vct":3,"vcf":1},"modeSummary":"三手胜 483 / VCT 3 / VCF 1","url":"https://renju.pages.dev/puzzle/json/%E8%B6%A3%E5%91%B3%E8%BF%9E%E7%8F%A0%E4%B9%A0%E9%A2%98_puzzle.json","bytes":30960},{"id":"renju-08","name":"ひとりでも楽しめる詰連珠の部屋","file":"puzzle-data/renju-08.json","count":481,"level":3,"category":"san","source":"renju.pages.dev","desc":"三手胜专项：综合活三、四三与 VCF，在三手内找出取胜路线。","modes":{"san":479,"vcf":1,"vct":1},"modeSummary":"三手胜 479 / VCF 1 / VCT 1","url":"https://renju.pages.dev/puzzle/json/%E3%81%B2%E3%81%A8%E3%82%8A%E3%81%A7%E3%82%82%E6%A5%BD%E3%81%97%E3%82%81%E3%82%8B%E8%A9%B0%E9%80%A3%E7%8F%A0%E3%81%AE%E9%83%A8%E5%B1%8B_puzzle.json","bytes":29979},{"id":"renju-10","name":"珠々の詰連珠","file":"puzzle-data/renju-10.json","count":388,"level":3,"category":"san","source":"renju.pages.dev","desc":"三手胜专项：综合活三、四三与 VCF，在三手内找出取胜路线。","modes":{"vcf":23,"san":255,"vct":110},"modeSummary":"VCF 23 / 三手胜 255 / VCT 110","url":"https://renju.pages.dev/puzzle/json/%E7%8F%A0%E3%80%85%E3%81%AE%E8%A9%B0%E9%80%A3%E7%8F%A0_puzzle.json","bytes":23064},{"id":"renju-06","name":"一手の詰連珠HT","file":"puzzle-data/renju-06.json","count":136,"level":3,"category":"san","source":"renju.pages.dev","desc":"三手胜专项：综合活三、四三与 VCF，在三手内找出取胜路线。","modes":{"vcf":13,"san":122,"vct":1},"modeSummary":"VCF 13 / 三手胜 122 / VCT 1","url":"https://renju.pages.dev/puzzle/json/%E4%B8%80%E6%89%8B%E3%81%AE%E8%A9%B0%E9%80%A3%E7%8F%A0HT_puzzle.json","bytes":8870},{"id":"renju-09","name":"詰連珠・入門 ～5までの追詰め問題","file":"puzzle-data/renju-09.json","count":116,"level":3,"category":"san","source":"renju.pages.dev","desc":"三手胜专项：综合活三、四三与 VCF，在三手内找出取胜路线。","modes":{"vcf":21,"san":83,"vct":12},"modeSummary":"VCF 21 / 三手胜 83 / VCT 12","url":"https://renju.pages.dev/puzzle/json/%E8%A9%B0%E9%80%A3%E7%8F%A0%E3%83%BB%E5%85%A5%E9%96%80%20%EF%BD%9E5%E3%81%BE%E3%81%A7%E3%81%AE%E8%BF%BD%E8%A9%B0%E3%82%81%E5%95%8F%E9%A1%8C%EF%BD%9E_puzzle.json","bytes":6934},{"id":"renju-16","name":"冈部宽连珠习题","file":"puzzle-data/renju-16.json","count":114,"level":3,"category":"san","source":"renju.pages.dev","desc":"三手胜专项：综合活三、四三与 VCF，在三手内找出取胜路线。","modes":{"san":67,"vct":30,"vcf":17},"modeSummary":"三手胜 67 / VCT 30 / VCF 17","url":"https://renju.pages.dev/puzzle/json/%E5%86%88%E9%83%A8%E5%AE%BD%E8%BF%9E%E7%8F%A0%E4%B9%A0%E9%A2%98_puzzle.json","bytes":7736},{"id":"renju-14","name":"白先胜100题","file":"puzzle-data/renju-14.json","count":100,"level":3,"category":"san","source":"renju.pages.dev","desc":"三手胜专项：综合活三、四三与 VCF，在三手内找出取胜路线。","modes":{"vct":47,"san":53},"modeSummary":"VCT 47 / 三手胜 53","url":"https://renju.pages.dev/puzzle/json/%E7%99%BD%E5%85%88%E8%83%9C100%E9%A2%98_puzzle.json","bytes":6391},{"id":"renju-28","name":"天狗道场","file":"puzzle-data/renju-28.json","count":124,"level":2,"category":"vct","source":"renju.pages.dev","desc":"VCT 连续进攻专项：活三、冲四、做杀组合，锻炼中盘攻杀计算。","modes":{"san":33,"vct":90,"free":1},"modeSummary":"三手胜 33 / VCT 90 / 残局 1","url":"https://renju.pages.dev/puzzle/json/%E5%A4%A9%E7%8B%97%E9%81%93%E5%9C%BA_puzzle.json","bytes":9552},{"id":"renju-26","name":"六路连珠5","file":"puzzle-data/renju-26.json","count":84,"level":2,"category":"vct","source":"renju.pages.dev","desc":"VCT 连续进攻专项：活三、冲四、做杀组合，锻炼中盘攻杀计算。","modes":{"vct":84},"modeSummary":"VCT","url":"https://renju.pages.dev/puzzle/json/%E5%85%AD%E8%B7%AF%E8%BF%9E%E7%8F%A0%E4%B9%A0%E9%A2%985_puzzle.json","bytes":6354},{"id":"renju-25","name":"六路连珠4","file":"puzzle-data/renju-25.json","count":48,"level":2,"category":"vct","source":"renju.pages.dev","desc":"VCT 连续进攻专项：活三、冲四、做杀组合，锻炼中盘攻杀计算。","modes":{"vct":44,"vcf":4},"modeSummary":"VCT 44 / VCF 4","url":"https://renju.pages.dev/puzzle/json/%E5%85%AD%E8%B7%AF%E8%BF%9E%E7%8F%A0%E4%B9%A0%E9%A2%984_puzzle.json","bytes":3734},{"id":"renju-24","name":"六路连珠3","file":"puzzle-data/renju-24.json","count":47,"level":2,"category":"vct","source":"renju.pages.dev","desc":"VCT 连续进攻专项：活三、冲四、做杀组合，锻炼中盘攻杀计算。","modes":{"vct":42,"vcf":5},"modeSummary":"VCT 42 / VCF 5","url":"https://renju.pages.dev/puzzle/json/%E5%85%AD%E8%B7%AF%E8%BF%9E%E7%8F%A0%E4%B9%A0%E9%A2%983_puzzle.json","bytes":3730},{"id":"renju-22","name":"六路连珠1","file":"puzzle-data/renju-22.json","count":44,"level":2,"category":"vct","source":"renju.pages.dev","desc":"VCT 连续进攻专项：活三、冲四、做杀组合，锻炼中盘攻杀计算。","modes":{"vct":40,"vcf":4},"modeSummary":"VCT 40 / VCF 4","url":"https://renju.pages.dev/puzzle/json/%E5%85%AD%E8%B7%AF%E8%BF%9E%E7%8F%A0%E4%B9%A0%E9%A2%981_puzzle.json","bytes":3511},{"id":"renju-23","name":"六路连珠2","file":"puzzle-data/renju-23.json","count":44,"level":2,"category":"vct","source":"renju.pages.dev","desc":"VCT 连续进攻专项：活三、冲四、做杀组合，锻炼中盘攻杀计算。","modes":{"vct":40,"vcf":4},"modeSummary":"VCT 40 / VCF 4","url":"https://renju.pages.dev/puzzle/json/%E5%85%AD%E8%B7%AF%E8%BF%9E%E7%8F%A0%E4%B9%A0%E9%A2%982_puzzle.json","bytes":3494},{"id":"renju-18","name":"高飞习题合集","file":"puzzle-data/renju-18.json","count":252,"level":3,"category":"vct","source":"renju.pages.dev","desc":"VCT 连续进攻专项：活三、冲四、做杀组合，锻炼中盘攻杀计算。","modes":{"vct":228,"san":24},"modeSummary":"VCT 228 / 三手胜 24","url":"https://renju.pages.dev/puzzle/json/%E9%AB%98%E9%A3%9E%E4%B9%A0%E9%A2%98_puzzle.json","bytes":15431},{"id":"renju-27","name":"美味诘连珠.中村茂","file":"puzzle-data/renju-27.json","count":101,"level":3,"category":"vct","source":"renju.pages.dev","desc":"VCT 连续进攻专项：活三、冲四、做杀组合，锻炼中盘攻杀计算。","modes":{"san":30,"vct":70,"vcf":1},"modeSummary":"三手胜 30 / VCT 70 / VCF 1","url":"https://renju.pages.dev/puzzle/json/%E7%BE%8E%E5%91%B3%E8%AF%98%E8%BF%9E%E7%8F%A0.%E4%B8%AD%E6%9D%91%E8%8C%82_puzzle.json","bytes":8186},{"id":"renju-13","name":"黑先胜100题","file":"puzzle-data/renju-13.json","count":100,"level":3,"category":"vct","source":"renju.pages.dev","desc":"VCT 连续进攻专项：活三、冲四、做杀组合，锻炼中盘攻杀计算。","modes":{"san":40,"vct":60},"modeSummary":"三手胜 40 / VCT 60","url":"https://renju.pages.dev/puzzle/json/%E9%BB%91%E5%85%88%E8%83%9C100%E9%A2%98_puzzle.json","bytes":6914},{"id":"renju-29","name":"新图巧百番","file":"puzzle-data/renju-29.json","count":102,"level":4,"category":"vct","source":"renju.pages.dev","desc":"VCT 连续进攻专项：活三、冲四、做杀组合，锻炼中盘攻杀计算。","modes":{"san":24,"vct":76,"vcf":2},"modeSummary":"三手胜 24 / VCT 76 / VCF 2","url":"https://renju.pages.dev/puzzle/json/%E6%96%B0%E5%9B%BE%E5%B7%A7%E7%99%BE%E7%95%AA_puzzle.json","bytes":8924},{"id":"renju-35","name":"五子棋标准26开局速记","file":"puzzle-data/renju-35.json","count":208,"level":1,"category":"point","source":"renju.pages.dev","desc":"要点/选点题型：找出全部要点或在选项中指出正确点。","modes":{"point":208},"modeSummary":"选点","url":"https://renju.pages.dev/puzzle/json/%E4%BA%94%E5%AD%90%E6%A3%8B%E6%A0%87%E5%87%8626%E5%BC%80%E5%B1%80%E9%80%9F%E8%AE%B0_puzzle.json","bytes":36569},{"id":"renju-44","name":"五子茶馆解题大赛21~47届","file":"puzzle-data/renju-44.json","count":228,"level":3,"category":"point","source":"renju.pages.dev","desc":"要点/选点题型：找出全部要点或在选项中指出正确点。","modes":{"point":119,"engine":109},"modeSummary":"选点 119 / 实战演算 109","url":"https://renju.pages.dev/puzzle/json/%E8%A7%A3%E9%A2%98%E5%A4%A7%E8%B5%9B%E5%90%88%E9%9B%86_07_(21~47)_puzzle.json","bytes":32472},{"id":"renju-43","name":"五子茶馆解题大赛11~20届","file":"puzzle-data/renju-43.json","count":214,"level":3,"category":"point","source":"renju.pages.dev","desc":"要点/选点题型：找出全部要点或在选项中指出正确点。","modes":{"point":123,"engine":91},"modeSummary":"选点 123 / 实战演算 91","url":"https://renju.pages.dev/puzzle/json/%E8%A7%A3%E9%A2%98%E5%A4%A7%E8%B5%9B%E5%90%88%E9%9B%86_06_(11~20)_puzzle.json","bytes":30956},{"id":"renju-42","name":"五子茶馆解题大赛01~10届","file":"puzzle-data/renju-42.json","count":200,"level":3,"category":"point","source":"renju.pages.dev","desc":"要点/选点题型：找出全部要点或在选项中指出正确点。","modes":{"point":129,"engine":71},"modeSummary":"选点 129 / 实战演算 71","url":"https://renju.pages.dev/puzzle/json/%E8%A7%A3%E9%A2%98%E5%A4%A7%E8%B5%9B%E5%90%88%E9%9B%86_05_(1~10)_puzzle.json","bytes":22634},{"id":"renju-36","name":"五子茶馆小题目大全","file":"puzzle-data/renju-36.json","count":153,"level":3,"category":"point","source":"renju.pages.dev","desc":"要点/选点题型：找出全部要点或在选项中指出正确点。","modes":{"engine":97,"point":56},"modeSummary":"实战演算 97 / 选点 56","url":"https://renju.pages.dev/puzzle/json/%E4%BA%94%E5%AD%90%E8%8C%B6%E9%A6%86%E5%B0%8F%E9%A2%98%E7%9B%AE%E5%A4%A7%E5%85%A8.json","bytes":13435},{"id":"renju-41","name":"五子茶馆解题大赛双杀赛11-14期","file":"puzzle-data/renju-41.json","count":130,"level":3,"category":"point","source":"renju.pages.dev","desc":"要点/选点题型：找出全部要点或在选项中指出正确点。","modes":{"engine":130},"modeSummary":"实战演算","url":"https://renju.pages.dev/puzzle/json/%E8%A7%A3%E9%A2%98%E5%A4%A7%E8%B5%9B%E5%90%88%E9%9B%86_04_(46%2C48%2C49%2C50)_puzzle.json","bytes":12301},{"id":"renju-40","name":"五子茶馆解题大赛双杀赛07-10期","file":"puzzle-data/renju-40.json","count":120,"level":3,"category":"point","source":"renju.pages.dev","desc":"要点/选点题型：找出全部要点或在选项中指出正确点。","modes":{"engine":120},"modeSummary":"实战演算","url":"https://renju.pages.dev/puzzle/json/%E8%A7%A3%E9%A2%98%E5%A4%A7%E8%B5%9B%E5%90%88%E9%9B%86_03_(36%2C40%2C42%2C43)_puzzle.json","bytes":9576},{"id":"renju-39","name":"五子茶馆解题大赛双杀赛04-06期","file":"puzzle-data/renju-39.json","count":93,"level":3,"category":"point","source":"renju.pages.dev","desc":"要点/选点题型：找出全部要点或在选项中指出正确点。","modes":{"engine":93},"modeSummary":"实战演算","url":"https://renju.pages.dev/puzzle/json/%E8%A7%A3%E9%A2%98%E5%A4%A7%E8%B5%9B%E5%90%88%E9%9B%86_02_(25%2C28%2C31)_puzzle.json","bytes":7451},{"id":"renju-38","name":"五子茶馆解题大赛双杀赛01-03期","file":"puzzle-data/renju-38.json","count":88,"level":3,"category":"point","source":"renju.pages.dev","desc":"要点/选点题型：找出全部要点或在选项中指出正确点。","modes":{"engine":88},"modeSummary":"实战演算","url":"https://renju.pages.dev/puzzle/json/%E8%A7%A3%E9%A2%98%E5%A4%A7%E8%B5%9B%E5%90%88%E9%9B%86_01_(12%2C22%2C23)_puzzle.json","bytes":7132},{"id":"renju-37","name":"第一届画眉杯双杀赛","file":"puzzle-data/renju-37.json","count":10,"level":3,"category":"point","source":"renju.pages.dev","desc":"要点/选点题型：找出全部要点或在选项中指出正确点。","modes":{"engine":8,"point":2},"modeSummary":"实战演算 8 / 选点 2","url":"https://renju.pages.dev/puzzle/json/%E7%AC%AC%E4%B8%80%E5%B1%8A%E7%94%BB%E7%9C%89%E6%9D%AF%E5%8F%8C%E6%9D%80%E8%B5%9B_puzzle.json","bytes":1124},{"id":"renju-34","name":"五子棋发阳论残本1.4","file":"puzzle-data/renju-34.json","count":53,"level":2,"category":"other","source":"renju.pages.dev","desc":"综合连珠习题，配合引擎陪练与提示逐步演算。","modes":{"free":53},"modeSummary":"残局","url":"https://renju.pages.dev/puzzle/json/%E4%BA%94%E5%AD%90%E6%A3%8B%E5%8F%91%E9%98%B3%E8%AE%BA%E6%AE%8B%E6%9C%AC1.4_puzzle.json","bytes":4615},{"id":"renju-11","name":"異着・正着詰連珠","file":"puzzle-data/renju-11.json","count":100,"level":3,"category":"other","source":"renju.pages.dev","desc":"综合连珠习题，配合引擎陪练与提示逐步演算。","modes":{"san":49,"vct":48,"vcf":3},"modeSummary":"三手胜 49 / VCT 48 / VCF 3","url":"https://renju.pages.dev/puzzle/json/%E7%95%B0%E7%9D%80%E3%83%BB%E6%AD%A3%E7%9D%80%E8%A9%B0%E9%80%A3%E7%8F%A0_puzzle.json","bytes":8569},{"id":"renju-30","name":"超级五子棋","file":"puzzle-data/renju-30.json","count":94,"level":3,"category":"other","source":"renju.pages.dev","desc":"综合连珠习题，配合引擎陪练与提示逐步演算。","modes":{"san":43,"vct":10,"vcf":41},"modeSummary":"三手胜 43 / VCT 10 / VCF 41","url":"https://renju.pages.dev/puzzle/json/%E8%B6%85%E7%BA%A7%E4%BA%94%E5%AD%90%E6%A3%8B_puzzle.json","bytes":7652},{"id":"renju-32","name":"坂田吾郎九段连珠教室","file":"puzzle-data/renju-32.json","count":60,"level":3,"category":"other","source":"renju.pages.dev","desc":"综合连珠习题，配合引擎陪练与提示逐步演算。","modes":{"san":29,"vcf":31},"modeSummary":"三手胜 29 / VCF 31","url":"https://renju.pages.dev/puzzle/json/%E5%9D%82%E7%94%B0%E5%90%BE%E9%83%8E%E4%B9%9D%E6%AE%B5%E8%BF%9E%E7%8F%A0%E6%95%99%E5%AE%A4_puzzle.json","bytes":4016}],"total":13441,"setCount":48};

  var puzzleReady = false, puzzleSet = null, puzzleSource = [], puzzleItems = [], puzzleIdx = 0;
  var puzzleItem = null, puzzleState = null, puzzleMyColor = B, puzzleMode = 'engine';
  var puzzleBookMode = null, puzzleBusy = false, puzzleDone = false, puzzleSolvedThis = false;
  var puzzleToken = 900000, puzzlePending = null, puzzleHintToken = null, puzzleHintMode = 'hint', puzzleDiagLog = [];
  var puzzleWebCache = {};
  var puzzleDataMemo = {};
  var puzzleLoadSeq = 0, puzzleLoadFailedSet = '';
  var puzzleSelected = [], puzzleReveal = null, puzzleHintPoint = null, puzzleBadPoint = null, puzzleHover = null, puzzleHoverRaf = 0;
  var puzzleUndoStack = [], puzzleLineCursor = 0, puzzlePlayerMoves = 0, puzzleAttempts = 0;
  var puzzleTimer = null, puzzleStartAt = 0, puzzleElapsed = 0;
  var puzzleLibCollapsed = false, puzzleCat = 'all', puzzleSearch = '';
  var puzzleSolvedInRound = 0;
  var PUZZLE_MODE_SHORT = { 32: 'VCF', 64: 'VCT', 67: '三手胜', 96: '残局', 192: '选点题', 193: '选择题', 194: '找活三点', 195: '找复活三点', 196: '找眠三点', 197: '找活四点', 198: '找冲四点', 199: '找禁手点', 200: '找三三禁点', 201: '找四四禁点', 202: '找长连点', 203: '找防冲四抓禁点', 204: '找做V点', 205: '找做43点', 206: '找做44点', 207: '找VCF防点', 208: '找VCF反防点', 209: '找狭义双杀点', 210: '找狭义双防点', 211: '找两手四三胜点' };
  var PUZZLE_CATS = [['all', '全部'], ['basics', '入门'], ['vcf', 'VCF'], ['san', '三手胜'], ['vct', 'VCT'], ['point', '要点题'], ['other', '综合']];
  var PUZZLE_FAV_KEY = 'qj_puzzle_fav_v1', PUZZLE_WRONG_KEY = 'qj_puzzle_wrong_v1';
  var PUZZLE_PROGRESS_KEY = 'qj_puzzle_progress_v2';

  function pzEsc(s) { return String(s == null ? '' : s).replace(/[&<>"']/g, function (c) { return ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]; }); }
  function pzOther(c) { return c === B ? W : B; }
  function pzColorName(c) { return c === B ? '黑' : '白'; }
  function pzCoord(x, y) { return (typeof G !== 'undefined' && G.coord) ? G.coord(x, y) : ('ABCDEFGHIJKLMNO'.charAt(x) + (15 - y)); }
  function pzTodayKey() { var d = new Date(); return d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0') + '-' + String(d.getDate()).padStart(2, '0'); }
  function pzDateOffset(key, days) { try { var p = key.split('-').map(Number); var d = new Date(p[0], p[1] - 1, p[2]); d.setDate(d.getDate() + days); return d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0') + '-' + String(d.getDate()).padStart(2, '0'); } catch (e) { return ''; } }

  /* ---------------- 进度 / 错题本 / 收藏 ---------------- */
  function pzLoadProgress() {
    var o = null;
    try { o = JSON.parse(localStorage.getItem(PUZZLE_PROGRESS_KEY) || 'null'); } catch (e) {}
    if (!o || typeof o !== 'object') o = {};
    if (!o.sets || typeof o.sets !== 'object') o.sets = {};
    if (!o.total) o.total = 0;
    if (!o.streak) o.streak = 0;
    if (!o.lastDate) o.lastDate = '';
    if (!o.daily || typeof o.daily !== 'object') o.daily = {};
    if (!o.lastSetId) o.lastSetId = '';
    return o;
  }
  function pzSaveProgress(p) {
    try { localStorage.setItem(PUZZLE_PROGRESS_KEY, JSON.stringify(p || pzLoadProgress())); } catch (e) {}
  }
  function pzProgressOf(setId) {
    var p = pzLoadProgress();
    if (!p.sets[setId]) p.sets[setId] = { solved: {}, last: 0 };
    if (!p.sets[setId].solved) p.sets[setId].solved = {};
    return p.sets[setId];
  }
  function pzSetSolvedCount(setId, total) {
    var rec = pzProgressOf(setId);
    var keys = Object.keys(rec.solved || {});
    var n = 0;
    for (var i = 0; i < keys.length; i++) { var idx = Number(keys[i].replace(/^i/, '')); if (idx >= 0 && idx < total) n++; }
    return n;
  }
  function pzBookStorageKey(kind) { return kind === 'fav' ? PUZZLE_FAV_KEY : PUZZLE_WRONG_KEY; }
  function pzBookLoad(kind) {
    try { var o = JSON.parse(localStorage.getItem(pzBookStorageKey(kind)) || '{}'); return (o && typeof o === 'object' && !Array.isArray(o)) ? o : {}; } catch (e) { return {}; }
  }
  function pzBookSave(kind, obj) { try { localStorage.setItem(pzBookStorageKey(kind), JSON.stringify(obj)); } catch (e) {} }
  function pzBookCount(kind) { return Object.keys(pzBookLoad(kind)).length; }
  function pzBookHas(kind, key) { return !!(key && pzBookLoad(kind)[key]); }
  function pzBookRemove(kind, key) {
    if (key === undefined) key = puzzleItem && puzzleItem._key;
    if (!key) return false;
    var book = pzBookLoad(kind);
    if (!book[key]) return false;
    delete book[key]; pzBookSave(kind, book);
    pzRefreshBookUI();
    return true;
  }
  function pzBookAdd(kind) {
    if (!puzzleItem) return false;
    var key = puzzleItem._key, book = pzBookLoad(kind);
    var snap = {};
    Object.keys(puzzleItem).forEach(function (k) { if (k !== '_wrongCount' && k !== '_wrongAdded') snap[k] = puzzleItem[k]; });
    var rec = {
      k: key, setId: puzzleItem._setId || (puzzleSet && puzzleSet.id) || '',
      setName: puzzleItem._setName || (puzzleSet && puzzleSet.name) || '',
      mode: puzzleItem._type, item: snap, ts: Date.now(),
      n: (book[key] && Number(book[key].n)) || 0
    };
    if (kind === 'wrong') rec.n += 1;
    book[key] = rec; pzBookSave(kind, book);
    pzRefreshBookUI();
    return true;
  }
  function pzToggleFav() {
    if (!puzzleItem) { toast('请先选择一道题'); return; }
    var key = puzzleItem._key;
    if (pzBookHas('fav', key)) { pzBookRemove('fav', key); toast('已取消收藏'); }
    else { pzBookAdd('fav'); toast('已收藏本题'); }
    pzUpdateBookButton();
  }
  function pzRemoveWrong() {
    if (!puzzleItem) return;
    if (pzBookRemove('wrong', puzzleItem._key)) toast('已移出错题本');
  }
  function pzRefreshBookUI() {
    var p = pzLoadProgress();
    var wrongN = pzBookCount('wrong'), favN = pzBookCount('fav');
    var wm = $('#pz-wrong-meta'), fm = $('#pz-fav-meta');
    if (wm) wm.textContent = wrongN ? (wrongN + ' 道 · 点击重练') : '答错自动收录';
    if (fm) fm.textContent = favN ? (favN + ' 道 · 点击重练') : '手动收藏题目';
    var totalEl = $('#puzzle-head-stat');
    if (totalEl && PUZZLE_MANIFEST) totalEl.innerHTML = '<b>' + (PUZZLE_MANIFEST.total || 0).toLocaleString() + '</b> 道题 · ' + (PUZZLE_MANIFEST.setCount || 0) + ' 套题集 · 已解 <b>' + (p.total || 0) + '</b> · 连胜 <b>' + (p.streak || 0) + '</b>';
    var streakEl = $('#puzzle-streak-chip'); if (streakEl) streakEl.textContent = '连胜 ' + (p.streak || 0);
  }
  function pzUpdateBookButton() {
    var favBtn = $('#puzzle-fav'), unWrong = $('#puzzle-unwrong');
    if (favBtn) {
      var on = !!(puzzleItem && pzBookHas('fav', puzzleItem._key));
      favBtn.textContent = on ? '★ 已收藏' : '☆ 收藏';
      favBtn.classList.toggle('on', on);
    }
    if (unWrong) {
      var inWrong = !!(puzzleItem && pzBookHas('wrong', puzzleItem._key));
      unWrong.style.display = inWrong ? '' : 'none';
    }
  }

  /* ---------------- 题面解析 / 规范化 ---------------- */
  function pzParseCoordToken(tok) {
    if (!tok) return null;
    var m = /^([A-Oa-o])(\d{1,2})$/.exec(String(tok).trim());
    if (!m) return null;
    var x = m[1].toUpperCase().charCodeAt(0) - 65, num = Number(m[2]);
    if (x < 0 || x >= N || num < 1 || num > 15) return null;
    return { x: x, y: 15 - num };
  }
  function pzCoordsFromString(str) {
    var out = [], re = /[A-Oa-o]\d{1,2}/g, m, guard = 0;
    while ((m = re.exec(String(str || ''))) && guard++ < 500) {
      var p = pzParseCoordToken(m[0]);
      if (p) out.push([p.x, p.y]);
    }
    return out;
  }
  function pzNormStonesArr(raw, firstColor) {
    var b = [], w = [];
    for (var i = 0; i < raw.length; i++) {
      var x = raw[i][0], y = raw[i][1];
      if (!Number.isInteger(x) || !Number.isInteger(y) || x < 0 || y < 0 || x >= N || y >= N) continue;
      var c = (i % 2 === 0) ? firstColor : pzOther(firstColor);
      (c === B ? b : w).push([x, y]);
    }
    return { b: b, w: w };
  }
  function pzDefaultComment(type) {
    if (type === 'vcf') return '连续冲四（VCF）取胜：每一手都必须制造冲四或活四，守方会走唯一防点；注意对手反击四必须先挡。';
    if (type === 'san') return '三手胜：综合活三、四三与连续冲四，在有限手数内找出取胜路线。';
    if (type === 'vct') return 'VCT 连续进攻：活用活三、冲四、做杀组合，打破守方防线。';
    if (type === 'point') return '在棋盘上选出全部要点后点击「提交答案」；选择题点击对应选项即可判定。';
    if (type === 'free') return '残局演算：你执题面待走方，先连成五子即算解出。';
    return '实战演算：走出正解后继续进攻，直到成五；引擎会实时应对。';
  }
  function pzNormalizeItem(raw, setMeta, idx) {
    if (raw && raw._norm) {
      var clone = Object.assign({}, raw);
      if (!clone._key) clone._key = (setMeta.id || 'set') + '#' + idx;
      return clone;
    }
    var item = { _norm: true, _idx: idx, _setId: setMeta.id || '', _setName: setMeta.name || '', _source: setMeta.source || '', _key: (setMeta.id || 'set') + '#' + idx };
    if (raw && Array.isArray(raw.b) && Array.isArray(raw.w)) {
      // 本地 VCF 题库
      item._b = raw.b.map(function (p) { return [p[0], p[1]]; });
      item._w = raw.w.map(function (p) { return [p[0], p[1]]; });
      item._myColor = raw.s === 'w' ? W : B;
      item._rule = 'forbidden';
      item._type = 'vcf'; item._modeCode = 32; item._modeName = 'VCF';
      item._title = raw.t || ('第 ' + (idx + 1) + ' 题');
      item._comment = raw.c || pzDefaultComment('vcf');
      item._level = Number(raw.lv || setMeta.level || 3) || 3;
      item._firstColor = raw.s === 'w' ? W : B;
      var line = [];
      var seq = Array.isArray(raw.l) ? raw.l : [];
      var hasColors = seq.some(function (e) { return Array.isArray(e) && e[2] !== undefined; });
      for (var i = 0; i < seq.length; i++) {
        var e = seq[i]; if (!Array.isArray(e)) continue;
        var x = e[0], y = e[1]; if (!Number.isInteger(x) || !Number.isInteger(y) || x < 0 || y < 0 || x >= N || y >= N) continue;
        var c;
        if (hasColors) c = e[2] === 'b' || e[2] === 1 ? B : (e[2] === 'w' || e[2] === 2 ? W : ((i % 2 === 0) ? item._myColor : pzOther(item._myColor)));
        else c = item._myColor; // 本地批量题库：l 为攻方连续冲四手顺（不含守方应手）
        line.push({ x: x, y: y, c: c });
      }
      item._line = line;
      item._lineFull = hasColors;
      item._atkLine = []; item._atkFullIndex = [];
      for (var li = 0; li < line.length; li++) if (line[li].c === item._myColor) { item._atkLine.push({ x: line[li].x, y: line[li].y }); item._atkFullIndex.push(li); }
      item._options = []; item._labels = [];
      return item;
    }
    // renju.pages.dev 结构
    var side = raw.side === 2 ? 2 : 1;
    var firstColor = side === 2 ? W : B;
    var b = [], w = [], myColor = firstColor;
    if (typeof raw.st === 'string' && raw.st) {
      var pts = pzCoordsFromString(raw.st).filter(function (p) { return p[0] >= 0 && p[0] < N && p[1] >= 0 && p[1] < N; });
      var norm = pzNormStonesArr(pts, firstColor);
      b = norm.b; w = norm.w;
      myColor = (pts.length % 2 === 0) ? firstColor : pzOther(firstColor);
    } else {
      b = pzCoordsFromString(raw.bs || '');
      w = pzCoordsFromString(raw.ws || '');
      myColor = firstColor;
    }
    // 去掉重复/冲突（异常题面兜底）
    var seen = {};
    function clean(arr, color) { return arr.filter(function (p) { var k = p[1] * N + p[0]; if (seen[k]) return false; seen[k] = color; return true; }); }
    b = clean(b, B); w = clean(w, W);
    item._b = b; item._w = w; item._myColor = myColor;
    item._rule = raw.rule === 0 ? 'free' : 'forbidden';
    if (typeof raw.st === 'string' && raw.st) item._firstColor = firstColor;
    else if (raw.bs || raw.ws) item._firstColor = side === 2 ? W : B;
    else item._firstColor = firstColor;
    var m = raw.m === undefined ? 32 : raw.m;
    item._modeCode = m;
    item._modeName = PUZZLE_MODE_SHORT[m] || ('模式' + m);
    if (m === 32) item._type = 'vcf';
    else if (m === 67) item._type = 'san';
    else if (m === 64) item._type = 'vct';
    else if (m === 96) item._type = 'free';
    else if (m >= 192 && raw.opt) item._type = 'point';
    else item._type = 'engine';
    item._options = raw.opt ? pzCoordsFromString(raw.opt) : [];
    item._labels = [];
    (raw.lb || []).forEach(function (s) {
      var str = String(s || ''), comma = str.search(/[,，]/);
      if (comma < 0) return;
      var p = pzParseCoordToken(str.slice(0, comma));
      if (p) item._labels.push({ x: p.x, y: p.y, text: str.slice(comma + 1).trim() });
    });
    item._title = raw.t || ('第 ' + (idx + 1) + ' 题');
    item._comment = raw.c || (m >= 192 && !raw.opt ? '本题为选点/做棋类无标准答案题：你执题面待走方，与 Rapfi 引擎实战陪练，先连成五子即算解出。' : pzDefaultComment(item._type));
    item._level = Number(raw.lv || setMeta.level || 3) || 3;
    item._line = []; item._lineFull = false; item._atkLine = []; item._atkFullIndex = [];
    item._seq = raw.sq || 0;
    return item;
  }

  /* ---------------- 题集加载（懒加载 + Cache Storage 缓存） ---------------- */
  function pzManifest() { return PUZZLE_MANIFEST && PUZZLE_MANIFEST.sets ? PUZZLE_MANIFEST : null; }
  function pzFindSet(id) { var m = pzManifest(); return m ? m.sets.find(function (s) { return s.id === id; }) : null; }
  function pzFetchWithTimeout(url, ms) {
    var ctl = (typeof AbortController !== 'undefined') ? new AbortController() : null;
    var timer = setTimeout(function () { try { ctl && ctl.abort(); } catch (e) {} }, ms || 12000);
    return fetch(url, { cache: 'default', signal: ctl ? ctl.signal : undefined }).then(function (r) {
      clearTimeout(timer); if (!r.ok) throw new Error('HTTP ' + r.status); return r;
    }, function (e) { clearTimeout(timer); throw e; });
  }
  function pzReadCachedSet(url) {
    if (!window.caches || location.protocol === 'file:') return Promise.resolve(null);
    return caches.open('qj-puzzle-data-v3').then(function (c) { return c.match(url); }).then(function (r) {
      return r ? r.json() : null;
    }).catch(function () { return null; });
  }
  function pzCacheSet(url, response) {
    if (!window.caches || location.protocol === 'file:') return;
    try {
      var copy = response.clone();
      caches.open('qj-puzzle-data-v3').then(function (c) { return c.put(url, copy); }).catch(function () {});
    } catch (e) {}
  }
  function pzLoadSetData(set, token) {
    if (puzzleDataMemo[set.id]) return Promise.resolve(puzzleDataMemo[set.id]);
    var url = './' + set.file + '?v=' + (pzManifest().v || 3);
    return pzReadCachedSet(url).then(function (cached) {
      if (cached && cached.items && cached.items.length) return cached;
      var attempts = [url];
      if (set.url) attempts.push(set.url);
      attempts.push('https://cdn.jsdelivr.net/gh/lks524617/wuziqi-room@main/' + set.file);
      var chain = Promise.reject(new Error('no source'));
      attempts.forEach(function (u) {
        chain = chain.catch(function () {
          return pzFetchWithTimeout(u, 15000).then(function (r) {
            pzCacheSet(url, r.clone());
            return r.json();
          });
        });
      });
      return chain;
    }).then(function (data) {
      if (!data || !data.items) throw new Error('题集数据格式异常');
      var items = data.items.map(function (raw, i) { return pzNormalizeItem(raw, set, i); });
      puzzleDataMemo[set.id] = items;
      return items;
    });
  }
  function pzStartSet(id, opts) {
    opts = opts || {};
    var set = pzFindSet(id);
    if (!set) { toast('题集不存在'); return; }
    var token = ++puzzleLoadSeq;
    puzzleBookMode = null; puzzleSet = set; puzzleLoadFailedSet = '';
    puzzleSetPending = true;
    pzStopTimer();
    puzzleDone = false; puzzleBusy = false; puzzlePending = null; puzzleHintToken = null;
    var stEl = $('#puzzle-status'); if (stEl) { stEl.className = 'puzzle-status'; stEl.textContent = '正在加载「' + set.name + '」（' + set.count + ' 题，按需只加载这一套）…'; }
    var rs = $('#puzzle-result'); if (rs) { rs.className = 'puzzle-result'; rs.textContent = '题库清单已就绪，正在拉取当前题集数据…'; }
    pzSyncSetSelect(set.id);
    pzSetActiveCard(set.id);
    pzLoadSetData(set, token).then(function (items) {
      if (token !== puzzleLoadSeq) return;
      puzzleSetPending = false;
      puzzleSet = set; puzzleSource = items;
      var p = pzLoadProgress();
      var last = Number(opts.idx !== undefined ? opts.idx : ((p.sets[set.id] && p.sets[set.id].last) || 0));
      puzzleIdx = Math.max(0, Math.min(items.length - 1, isFinite(last) ? last : 0));
      if (opts.random) puzzleIdx = Math.floor(Math.random() * items.length);
      pzApplyFilter(false, true);
      if (opts.scroll) { var w = $('#puzzle-work'); if (w && w.scrollIntoView) try { w.scrollIntoView({ behavior: 'smooth', block: 'start' }); } catch (e) {} }
    }).catch(function (err) {
      if (token !== puzzleLoadSeq) return;
      puzzleSetPending = false; puzzleLoadFailedSet = set.id;
      if (stEl) { stEl.className = 'puzzle-status bad'; stEl.textContent = '❌ 题集加载失败：' + ((err && err.message) || '网络异常') + '（点「重做」重试）'; }
      if (rs) { rs.className = 'puzzle-result bad'; rs.textContent = '题库清单已加载成功，仅当前题集文件拉取失败；可点「重做」重试或换一套题。'; }
    });
  }
  function pzSetPending(v) { puzzleSetPending = v; }
  var puzzleSetPending = false;

  function pzStartBook(kind) {
    var book = pzBookLoad(kind);
    var recs = Object.keys(book).map(function (k) { return book[k]; }).sort(function (a, b) { return (b.ts || 0) - (a.ts || 0); });
    if (!recs.length) { toast(kind === 'wrong' ? '错题本还是空的，答错或看解答的题会自动收录' : '还没有收藏，点「☆ 收藏」即可加入'); return; }
    ++puzzleLoadSeq; pzStopTimer();
    puzzleBookMode = kind;
    puzzleSet = { id: 'book-' + kind, name: kind === 'wrong' ? '错题本' : '我的收藏', count: recs.length, level: 0, source: 'book', category: 'other' };
    puzzleSource = recs.map(function (r, i) {
      var raw = r.item || {};
      var it = pzNormalizeItem(raw._norm ? raw : Object.assign({}, raw, { t: r.setName + ' · 第 ' + (raw._idx !== undefined ? raw._idx + 1 : i + 1) + ' 题' }), { id: r.setId || ('book-' + kind), name: r.setName || (kind === 'wrong' ? '错题本' : '我的收藏'), level: 3, source: r.mode || 'vcf' }, i);
      it._key = r.k || it._key; it._idx = (raw._idx !== undefined ? raw._idx : i);
      it._setId = r.setId || it._setId; it._setName = r.setName || it._setName;
      var bt = r.mode === 'answer' ? 'vcf' : (r.mode || it._type);
      if (bt === 'vcf' || it._type === 'vcf') { it._type = 'vcf'; it._modeName = 'VCF'; it._modeCode = 32; }
      else it._type = bt;
      it._wrongCount = r.n || 0;
      return it;
    });
    puzzleItems = puzzleSource.slice(); puzzleIdx = 0; puzzleSolvedInRound = 0;
    puzzleLoadFailedSet = ''; puzzleSetPending = false;
    pzSyncSetSelect(''); pzSetActiveCard('');
    pzLoadCurrent();
    pzRefreshBookUI();
  }

  function pzApplyFilter(reset, keepIdx) {
    if (!puzzleSet) return;
    var lvlSel = $('#puzzle-level-select'), lvl = lvlSel ? Number(lvlSel.value || 0) : 0;
    var items = puzzleSource.filter(function (it) {
      if (!lvl) return true;
      var lv = it._level || 3;
      if (lvl === 1) return lv <= 2;
      return lv === lvl;
    });
    if (!items.length) {
      var rs = $('#puzzle-result'); if (rs) rs.textContent = '当前难度筛选下没有题目，已自动恢复全部题目';
      items = puzzleSource.slice();
      if (lvlSel) lvlSel.value = '0';
    }
    puzzleItems = items;
    if (reset) puzzleIdx = 0;
    else if (!keepIdx && puzzleIdx >= puzzleItems.length) puzzleIdx = 0;
    // 保持当前题在筛选后的位置
    if (!reset && puzzleItem) {
      var at = puzzleItems.indexOf(puzzleItem);
      if (at >= 0) puzzleIdx = at;
      else if (puzzleIdx >= puzzleItems.length) puzzleIdx = 0;
    }
    pzLoadCurrent();
  }

  /* ---------------- 当前题加载 ---------------- */
  function pzStopTimer() { if (puzzleTimer) { clearInterval(puzzleTimer); puzzleTimer = null; } }
  function pzStartTimer() {
    pzStopTimer(); puzzleStartAt = Date.now(); puzzleElapsed = 0;
    pzUpdateTimerText();
    puzzleTimer = setInterval(function () {
      if (!puzzleDone && puzzleItem) { puzzleElapsed = Math.floor((Date.now() - puzzleStartAt) / 1000); pzUpdateTimerText(); }
    }, 500);
  }
  function pzUpdateTimerText() {
    var el = $('#puzzle-timer'); if (!el) return;
    var s = puzzleDone && puzzleElapsed ? puzzleElapsed : (puzzleItem ? Math.floor((Date.now() - puzzleStartAt) / 1000) : 0);
    if (s < 0) s = 0;
    el.textContent = String(Math.floor(s / 60)).padStart(2, '0') + ':' + String(s % 60).padStart(2, '0');
  }
  function pzTypeLabel(it) {
    if (!it) return '—';
    if (it._type === 'point') return it._modeName || (it._modeCode === 193 ? '选择题' : '选点题');
    if (it._type === 'vcf') return 'VCF';
    if (it._type === 'san') return '三手胜';
    if (it._type === 'vct') return 'VCT';
    if (it._type === 'free') return '残局';
    return it._modeName && /^找/.test(it._modeName) ? (it._modeName + ' · 实战') : '引擎陪练';
  }
  function pzLoadCurrent() {
    if (!puzzleItems.length) { puzzleItem = null; puzzleState = null; pzRender(); return; }
    if (puzzleIdx < 0) puzzleIdx = 0;
    if (puzzleIdx >= puzzleItems.length) puzzleIdx = 0;
    var it = puzzleItems[puzzleIdx];
    puzzleItem = it;
    puzzleToken++; puzzlePending = null; puzzleHintToken = null; puzzleBusy = false;
    puzzleDone = false; puzzleSolvedThis = false; puzzleSelected = []; puzzleReveal = null;
    puzzleHintPoint = null; puzzleBadPoint = null; puzzleUndoStack = []; puzzleLineCursor = 0; puzzleHover = null;
    puzzlePlayerMoves = 0; puzzleAttempts = 0; puzzleMode = it._type;
    it._wrongAdded = false;
    puzzleMyColor = it._myColor;
    var st = G.createState('renju');
    st.rule = it._rule === 'free' ? 'freestyle' : 'forbidden';
    st.board = new Array(N * N).fill(0);
    st.moves = []; st.lastMove = null; st.winner = 0; st.winLine = []; st.status = 'playing';
    var badSeeds = 0;
    function seed(x, y, c) {
      if (!Number.isInteger(x) || !Number.isInteger(y) || x < 0 || y < 0 || x >= N || y >= N) { badSeeds++; return; }
      if (st.board[y * N + x] !== 0) { badSeeds++; return; }
      st.board[y * N + x] = c;
      st.moves.push({ x: x, y: y, color: c, n: st.moves.length + 1 });
    }
    var bs = it._b || [], ws = it._w || [];
    // 题面用连续交替顺序铺棋（只为显示/引擎重建，题面不显示手数）
    var firstWhite = ws.length > bs.length;
    for (var i = 0; i < bs.length || i < ws.length; i++) {
      if (firstWhite) { if (i < ws.length) seed(ws[i][0], ws[i][1], W); if (i < bs.length) seed(bs[i][0], bs[i][1], B); }
      else { if (i < bs.length) seed(bs[i][0], bs[i][1], B); if (i < ws.length) seed(ws[i][0], ws[i][1], W); }
    }
    st.turn = puzzleMyColor;
    st.lastMove = null; // 题面最后一手不标，避免误以为是玩家刚下的
    puzzleState = st;
    puzzleBadSeeds = badSeeds;
    pzUpdateMetaUI();
    pzUpdateBookButton();
    pzStartTimer();
    pzRender();
    // 记录上次位置（题集/错题本）
    var p = pzLoadProgress();
    if (puzzleSet && puzzleSet.id && !/^book-/.test(puzzleSet.id)) {
      p.lastSetId = puzzleSet.id;
      if (!p.sets[puzzleSet.id]) p.sets[puzzleSet.id] = { solved: {}, last: 0 };
      p.sets[puzzleSet.id].last = puzzleIdx;
      pzSaveProgress(p);
    }
  }
  var puzzleBadSeeds = 0;

  function pzUpdateMetaUI() {
    var it = puzzleItem;
    var stEl = $('#puzzle-status'), rsEl = $('#puzzle-result'), alEl = $('#puzzle-answer-line');
    if (!it) { return; }
    var bookTag = puzzleBookMode ? (' · ' + (puzzleBookMode === 'wrong' ? '错题重练' : '收藏重练')) : '';
    var sn = $('#puzzle-set-name'); if (sn) sn.textContent = (it._setName || (puzzleSet && puzzleSet.name) || '') + bookTag;
    var ti = $('#puzzle-title'); if (ti) ti.textContent = it._title || ('第 ' + (puzzleIdx + 1) + ' 题');
    var lb = $('#puzzle-level-badge'); if (lb) lb.textContent = '难度 ' + (it._level || 3) + '/5';
    var mb = $('#puzzle-mode-badge'); if (mb) mb.textContent = pzTypeLabel(it);
    var side = pzColorName(puzzleMyColor);
    var first = (it._b && it._w) ? ((pzColorName(it._firstColor || ((it._w.length > it._b.length) ? W : B)) + '先')) : '—';
    var ruleText = it._rule === 'free' ? '无禁手' : '连珠有禁手';
    var meta = $('#puzzle-meta');
    if (meta) meta.textContent = pzTypeLabel(it) + ' · ' + ruleText + ' · ' + first + ' · 你执' + side + ' · 题面 ' + ((it._b || []).length + (it._w || []).length) + ' 子' + (it._wrongCount ? ' · 曾错 ' + it._wrongCount + ' 次' : '');
    var pr = $('#puzzle-prompt'); if (pr) pr.textContent = it._comment || '';
    var ms = $('#puzzle-my-side'); if (ms) ms.textContent = side;
    var tip = $('#puzzle-tip-extra');
    if (tip) {
      if (it._type === 'point') tip.textContent = ' · 在棋盘上选点后提交';
      else if (it._type === 'vcf') tip.textContent = ' · 每手必须冲四/活四，守方自动应手';
      else tip.textContent = ' · Rapfi 引擎陪练按需启动';
    }
    if (rsEl) {
      rsEl.className = 'puzzle-result';
      if (it._type === 'point') rsEl.textContent = (it._modeCode === 193 ? '点击棋盘上标有选项的点，立即判定。' : '选出你认为的全部要点（可多选），再点「提交答案」。');
      else if (it._type === 'vcf') rsEl.textContent = '从当前局面开始连续冲四，守方会走唯一防点；先成五即解出。';
      else if (it._type === 'free') rsEl.textContent = '轮到你落子 · 先连成五子获胜';
      else rsEl.textContent = '轮到你落子 · 引擎陪练会在首次落子时自动加载';
    }
    if (alEl) alEl.textContent = '';
    if (stEl) {
      stEl.className = 'puzzle-status';
      if (it._type === 'point') stEl.textContent = '第 ' + (puzzleIdx + 1) + ' 题 · 选出要点后提交答案' + (puzzleBadSeeds ? '（题面有 ' + puzzleBadSeeds + ' 颗非法子已忽略）' : '');
      else if (it._type === 'vcf') stEl.textContent = '第 ' + (puzzleIdx + 1) + ' 题 · 你执' + side + ' · 连续冲四取胜' + (it._line && it._line.length ? ' · 带正解校验' : '') + ' · 请落子';
      else stEl.textContent = '第 ' + (puzzleIdx + 1) + ' 题 · 你执' + side + ' · ' + pzTypeLabel(it) + ' · 请落子';
    }
    var sub = $('#puzzle-submit'), clr = $('#puzzle-clear');
    if (sub) sub.style.display = it._type === 'point' && it._modeCode !== 193 ? '' : 'none';
    if (clr) clr.style.display = it._type === 'point' ? '' : 'none';
    var solBtn = $('#puzzle-solution'); if (solBtn) solBtn.style.display = '';
    var hintBtn = $('#puzzle-hint'); if (hintBtn) hintBtn.textContent = it._type === 'point' ? '提示一点' : '提示一步';
    var undoBtn = $('#puzzle-undo'); if (undoBtn) undoBtn.disabled = false;
  }

  function pzUpdateRoundUI() {
    var total = puzzleItems.length, solvedTotal = 0;
    if (puzzleSet && puzzleSet.id && !/^book-/.test(puzzleSet.id)) solvedTotal = pzSetSolvedCount(puzzleSet.id, puzzleSet.count || total);
    else if (puzzleBookMode) { puzzleItems.forEach(function (it) { if (pzBookHas('fav', it._key)) { /* noop */ } }); solvedTotal = 0; }
    var done = puzzleBookMode ? 0 : solvedTotal;
    var pc = $('#puzzle-count');
    if (pc) pc.textContent = '本题集已解 ' + done + ' / ' + (puzzleSet ? puzzleSet.count || total : total) + ' 题 · 当前第 ' + (puzzleIdx + 1) + ' / ' + total + ' 题' + (puzzleItem && puzzleItem._level ? ' · 难度 ' + puzzleItem._level + '/5' : '');
    var bar = $('#puzzle-progress-bar');
    if (bar) bar.style.width = (puzzleSet && puzzleSet.count ? Math.min(100, done / puzzleSet.count * 100) : (total ? (puzzleIdx + 1) / total * 100 : 0)) + '%';
    pzRefreshBookUI();
  }

  /* ---------------- 棋盘绘制与覆盖标记 ---------------- */
  function pzRender() {
    var canvas = $('#puzzle-board');
    if (!canvas || !canvas.offsetParent) return;
    if (!puzzleState) {
      var empty = G.createState('renju');
      drawBoard(canvas, empty, { insight: true, candidates: [], hero: false });
      return;
    }
    drawBoard(canvas, puzzleState, { insight: true, candidates: [], numbers: false });
    pzDrawOverlay(canvas);
    pzUpdateRoundUI();
    pzUpdateTimerText();
    pzUpdateBookButton();
  }
  function puzzleRender() { pzRender(); }
  // 轻量重绘：只重画棋盘与标记层，不碰右侧面板/计时/题库卡片，用于鼠标悬停预览
  function pzRepaint() {
    var canvas = $('#puzzle-board');
    if (!canvas || !canvas.offsetParent || !puzzleState) return;
    drawBoard(canvas, puzzleState, { insight: true, candidates: [], numbers: false });
    pzDrawOverlay(canvas);
  }
  function pzDrawOverlay(canvas) {
    var it = puzzleItem; if (!it) return;
    var rect = canvas.getBoundingClientRect(); if (!rect.width || !rect.height) return;
    var S = Math.min(rect.width, rect.height), pad = S * 0.055, cell = (S - pad * 2) / (N - 1);
    var dpr = canvas.width ? canvas.width / rect.width : 1;
    var ctx = canvas.getContext('2d'); if (!ctx) return;
    ctx.save(); ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    var px = function (x) { return pad + x * cell; }, py = function (y) { return pad + y * cell; };
    var R = cell * 0.455;
    function ring(x, y, color, width, fill) {
      ctx.beginPath(); ctx.arc(px(x), py(y), R * 0.82, 0, Math.PI * 2);
      if (fill) { ctx.fillStyle = fill; ctx.fill(); }
      ctx.strokeStyle = color; ctx.lineWidth = width || 3; ctx.stroke();
    }
    function cross(x, y, color) {
      var d = cell * 0.28; ctx.strokeStyle = color; ctx.lineWidth = Math.max(2.5, cell * 0.09); ctx.lineCap = 'round';
      ctx.beginPath(); ctx.moveTo(px(x) - d, py(y) - d); ctx.lineTo(px(x) + d, py(y) + d); ctx.moveTo(px(x) + d, py(y) - d); ctx.lineTo(px(x) - d, py(y) + d); ctx.stroke();
    }
    function check(x, y, color) {
      var d = cell * 0.23; ctx.strokeStyle = color; ctx.lineWidth = Math.max(2.2, cell * 0.075); ctx.lineCap = 'round'; ctx.lineJoin = 'round';
      ctx.beginPath(); ctx.moveTo(px(x) - d, py(y)); ctx.lineTo(px(x) - d * 0.15, py(y) + d * 0.8); ctx.lineTo(px(x) + d, py(y) - d * 0.75); ctx.stroke();
    }
    if (it._type === 'point') {
      // 选项标签
      (it._labels || []).forEach(function (lb) {
        var sel = puzzleSelected.some(function (p) { return p.x === lb.x && p.y === lb.y; });
        var fsz = Math.max(9, Math.min(14, S * 0.026));
        ctx.font = '700 ' + fsz + 'px "PingFang SC","Microsoft YaHei",system-ui,sans-serif';
        var tw = ctx.measureText(lb.text).width + 10, th = fsz + 6;
        var cx = px(lb.x), cy = py(lb.y) - R * 1.35;
        if (cy - th < 2) cy = py(lb.y) + R * 1.35 + th * 0.5;
        var rx = Math.max(2, Math.min(S - tw - 2, cx - tw / 2));
        ctx.fillStyle = sel ? 'rgba(201,138,66,.95)' : 'rgba(255,251,242,.94)';
        ctx.strokeStyle = sel ? '#8a5a20' : 'rgba(169,107,39,.55)'; ctx.lineWidth = 1;
        ctx.beginPath(); if (ctx.roundRect) ctx.roundRect(rx, cy - th / 2, tw, th, 5); else ctx.rect(rx, cy - th / 2, tw, th);
        ctx.fill(); ctx.stroke();
        ctx.fillStyle = sel ? '#fff' : '#6e4518'; ctx.textAlign = 'center'; ctx.textBaseline = 'middle';
        ctx.fillText(lb.text, rx + tw / 2, cy + 0.5);
      });
      puzzleSelected.forEach(function (p) {
        ring(p.x, p.y, '#c98a42', Math.max(2, cell * 0.075), 'rgba(201,138,66,.24)');
        if (it._modeCode !== 193) {
          ctx.fillStyle = '#8a4b12'; ctx.font = '700 ' + Math.max(9, R * 0.68) + 'px system-ui'; ctx.textAlign = 'center'; ctx.textBaseline = 'middle';
          var n = 0; puzzleSelected.forEach(function (q, i) { if (q.x === p.x && q.y === p.y) n = i + 1; });
          ctx.fillText(String(n), px(p.x), py(p.y));
        }
      });
      if (puzzleReveal) {
        var correctSet = {};
        puzzleReveal.correct.forEach(function (p) { correctSet[p.x + ',' + p.y] = 1; });
        var pickedSet = {};
        puzzleReveal.picked.forEach(function (p) { pickedSet[p.x + ',' + p.y] = 1; });
        puzzleReveal.correct.forEach(function (p) {
          if (!pickedSet[p.x + ',' + p.y]) { ring(p.x, p.y, '#3f8f68', Math.max(2, cell * 0.07), 'rgba(63,143,104,.16)'); check(p.x, p.y, '#2f7a54'); }
        });
        puzzleReveal.picked.forEach(function (p) {
          if (!correctSet[p.x + ',' + p.y]) { ring(p.x, p.y, '#c2544a', Math.max(2, cell * 0.07), 'rgba(194,84,74,.15)'); cross(p.x, p.y, '#c2544a'); }
        });
        puzzleReveal.correct.forEach(function (p) { if (pickedSet[p.x + ',' + p.y]) { ring(p.x, p.y, '#3f8f68', Math.max(2, cell * 0.075), 'rgba(63,143,104,.22)'); check(p.x, p.y, '#2f7a54'); } });
      }
    }
    if (puzzleHintPoint) {
      ring(puzzleHintPoint.x, puzzleHintPoint.y, '#d59a55', Math.max(2.5, cell * 0.09), 'rgba(213,154,85,.2)');
      ctx.fillStyle = '#8a4b12'; ctx.font = '700 ' + Math.max(10, cell * 0.32) + 'px system-ui'; ctx.textAlign = 'center'; ctx.textBaseline = 'middle';
      ctx.fillText('?', px(puzzleHintPoint.x), py(puzzleHintPoint.y));
    }
    if (puzzleBadPoint) cross(puzzleBadPoint.x, puzzleBadPoint.y, '#d24b40');
    // 鼠标悬停前瞻：空点画出半透明「我这一手」的棋子 + 四角括号定位；
    // 选点题改用虚线圈 + 淡填充，避免被误解为已经落子。
    if (puzzleHover && puzzleState && puzzleState.status === 'playing' && !puzzleDone && pzAt(puzzleHover.x, puzzleHover.y) === 0) {
      var hx = px(puzzleHover.x), hy = py(puzzleHover.y);
      var hc = puzzleMyColor === W ? W : B;
      ctx.save();
      // 四角括号：比满盘十字线更清晰，也不会和棋盘格线混在一起
      var br = R * 1.24, ln = cell * 0.2;
      ctx.strokeStyle = 'rgba(138,75,18,.5)'; ctx.lineWidth = Math.max(1.2, cell * 0.045); ctx.lineCap = 'round';
      [[-1, -1], [1, -1], [-1, 1], [1, 1]].forEach(function (q) {
        ctx.beginPath();
        ctx.moveTo(hx + q[0] * br, hy + q[1] * br - q[1] * ln);
        ctx.lineTo(hx + q[0] * br, hy + q[1] * br);
        ctx.lineTo(hx + q[0] * br - q[0] * ln, hy + q[1] * br);
        ctx.stroke();
      });
      if (it._type === 'point') {
        ctx.fillStyle = 'rgba(201,138,66,.14)';
        ctx.beginPath(); ctx.arc(hx, hy, R * 0.96, 0, Math.PI * 2); ctx.fill();
        ctx.setLineDash([Math.max(3, cell * 0.13), Math.max(2.5, cell * 0.11)]);
        ctx.lineWidth = Math.max(1.6, cell * 0.06);
        ctx.strokeStyle = 'rgba(201,138,66,.9)';
        ctx.beginPath(); ctx.arc(hx, hy, R * 0.96, 0, Math.PI * 2); ctx.stroke();
      } else {
        ctx.save();
        ctx.shadowColor = 'rgba(60,40,15,.32)'; ctx.shadowBlur = cell * 0.16; ctx.shadowOffsetY = cell * 0.045;
        var g = ctx.createRadialGradient(hx - R * 0.34, hy - R * 0.38, R * 0.08, hx, hy, R * 1.02);
        if (hc === B) { g.addColorStop(0, '#7a7a7a'); g.addColorStop(0.6, '#2b2b2b'); g.addColorStop(1, '#121212'); }
        else { g.addColorStop(0, '#ffffff'); g.addColorStop(0.6, '#f7f5f0'); g.addColorStop(1, '#d3cec4'); }
        ctx.globalAlpha = 0.6;
        ctx.beginPath(); ctx.arc(hx, hy, R, 0, Math.PI * 2); ctx.fillStyle = g; ctx.fill();
        ctx.restore();
        // 高光：让预览更像一颗真棋子，而不是一团灰影
        var hg = ctx.createRadialGradient(hx - R * 0.33, hy - R * 0.38, R * 0.02, hx - R * 0.3, hy - R * 0.33, R * 0.6);
        hg.addColorStop(0, hc === B ? 'rgba(255,255,255,.5)' : 'rgba(255,255,255,.8)');
        hg.addColorStop(1, 'rgba(255,255,255,0)');
        ctx.globalAlpha = 0.55;
        ctx.beginPath(); ctx.arc(hx, hy, R * 0.72, 0, Math.PI * 2); ctx.fillStyle = hg; ctx.fill();
        ctx.globalAlpha = 0.62;
        ctx.lineWidth = Math.max(1, cell * 0.03);
        ctx.strokeStyle = hc === B ? 'rgba(0,0,0,.3)' : 'rgba(122,110,92,.4)';
        ctx.beginPath(); ctx.arc(hx, hy, R, 0, Math.PI * 2); ctx.stroke();
      }
      ctx.restore();
    }
    ctx.restore();
  }

  /* ---------------- 棋盘状态操作 ---------------- */
  function pzAt(x, y) { return (puzzleState && puzzleState.board && x >= 0 && y >= 0 && x < N && y < N) ? puzzleState.board[y * N + x] : -1; }
  function pzForbiddenAt(board, x, y, color) {
    if (color !== B || !puzzleItem || puzzleItem._rule === 'free' || typeof G.forbiddenMove !== 'function') return null;
    var old = board[y * N + x]; board[y * N + x] = B;
    try { return G.forbiddenMove(board, x, y); } catch (e) { return null; }
    finally { board[y * N + x] = old; }
  }
  function pzWinRule() { return (puzzleItem && puzzleItem._rule === 'free') ? 'freestyle' : 'forbidden'; }
  function pzCheckWinAt(board, x, y, color) {
    try {
      var wr = G.winResult(board, x, y, pzWinRule());
      if (wr && wr.color === color) return wr;
    } catch (e) {}
    return null;
  }
  function pzPlace(x, y, color) {
    if (!puzzleState || !puzzleState.board) return null;
    puzzleState.board[y * N + x] = color;
    var mv = { x: x, y: y, color: color, n: puzzleState.moves.length + 1 };
    puzzleState.moves.push(mv); puzzleState.lastMove = mv; puzzleState.turn = pzOther(color);
    // 落子音效：与对局/拆棋共用同一套 playStone（Sabaki 皮肤音效或合成木质脆响）
    try { playStone(color); } catch (e) {}
    var wr = pzCheckWinAt(puzzleState.board, x, y, color);
    if (wr) { puzzleState.status = 'finished'; puzzleState.winner = wr.color; puzzleState.winLine = wr.line || []; }
    else if (puzzleState.moves.length >= N * N) { puzzleState.status = 'finished'; puzzleState.winner = 3; }
    return mv;
  }
  function pzTakeSnapshot() {
    if (!puzzleState) return;
    puzzleUndoStack.push({
      moves: puzzleState.moves.map(function (m) { return { x: m.x, y: m.y, color: m.color, n: m.n }; }),
      board: puzzleState.board.slice(), turn: puzzleState.turn, status: puzzleState.status,
      winner: puzzleState.winner, winLine: (puzzleState.winLine || []).map(function (p) { return { x: p.x, y: p.y }; }),
      lastMove: puzzleState.lastMove ? Object.assign({}, puzzleState.lastMove) : null,
      lineCursor: puzzleLineCursor, playerMoves: puzzlePlayerMoves, attempts: puzzleAttempts
    });
    if (puzzleUndoStack.length > 40) puzzleUndoStack.shift();
  }
  function pzUndo() {
    if (!puzzleItem) return;
    if (puzzleDone) { toast('本题已结束，点「重做」重新开始'); return; }
    if (puzzleItem._type === 'point') {
      if (!puzzleSelected.length) { toast('还没有选点'); return; }
      puzzleSelected.pop(); puzzleReveal = null; pzRender();
      var rs = $('#puzzle-result'); if (rs) rs.textContent = '已撤销一个选点，当前选中 ' + puzzleSelected.length + ' 个点';
      return;
    }
    if (!puzzleUndoStack.length) { toast('还没有可悔的棋步'); return; }
    var s = puzzleUndoStack.pop();
    puzzleState.moves = s.moves.map(function (m) { return Object.assign({}, m); });
    puzzleState.board = s.board.slice();
    puzzleState.turn = s.turn; puzzleState.status = s.status; puzzleState.winner = s.winner;
    puzzleState.winLine = s.winLine.map(function (p) { return { x: p.x, y: p.y }; });
    puzzleState.lastMove = s.lastMove;
    puzzleLineCursor = s.lineCursor; puzzlePlayerMoves = s.playerMoves; puzzleAttempts = s.attempts;
    puzzleDone = false; puzzleBusy = false; puzzlePending = null; puzzleHintToken = null; puzzleHintPoint = null; puzzleBadPoint = null;
    puzzleToken++;
    var st = $('#puzzle-status'); if (st) { st.className = 'puzzle-status'; st.textContent = '已撤销上一手，继续思考'; }
    var rs = $('#puzzle-result'); if (rs) { rs.className = 'puzzle-result'; rs.textContent = '已撤回上一轮，换个落点再试。'; }
    pzRender();
  }

  /* ---------------- 题集列表 / 快捷入口 ---------------- */
  function pzCatLabel(cat) { var x = PUZZLE_CATS.find(function (c) { return c[0] === cat; }); return x ? x[1] : cat; }
  function pzRenderCats() {
    var box = $('#pz-cats'); if (!box) return;
    box.innerHTML = PUZZLE_CATS.map(function (c) {
      return '<button type="button" class="pz-cat' + (puzzleCat === c[0] ? ' active' : '') + '" data-cat="' + c[0] + '">' + pzEsc(c[1]) + '</button>';
    }).join('');
    box.querySelectorAll('.pz-cat').forEach(function (b) {
      b.onclick = function () { puzzleCat = b.dataset.cat; pzRenderCats(); pzRenderSetCards(); };
    });
  }
  function pzSetCardProgress(set) {
    var n = pzSetSolvedCount(set.id, set.count || 0);
    return { n: n, pct: set.count ? Math.round(n / set.count * 100) : 0 };
  }
  function pzRenderSetCards() {
    var box = $('#puzzle-sets'); if (!box || !pzManifest()) return;
    var q = puzzleSearch.trim().toLowerCase();
    var list = pzManifest().sets.filter(function (s) {
      if (puzzleCat !== 'all' && s.category !== puzzleCat) return false;
      if (q && (String(s.name + ' ' + (s.desc || '') + ' ' + (s.modeSummary || '')).toLowerCase().indexOf(q) < 0)) return false;
      return true;
    });
    var lc = $('#pz-lib-count'); if (lc) lc.textContent = '共 ' + list.length + ' 套 / ' + (pzManifest().setCount || 0) + ' 套';
    box.innerHTML = list.map(function (s) {
      var pr = pzSetCardProgress(s);
      var active = puzzleSet && puzzleSet.id === s.id;
      return '<button type="button" class="pz-set' + (active ? ' active' : '') + '" data-set="' + pzEsc(s.id) + '">' +
        '<span class="pz-set-badge">' + pzEsc(pzCatLabel(s.category)) + '</span>' +
        '<div class="pz-set-name">' + pzEsc(s.name) + '</div>' +
        '<div class="pz-set-meta">' + s.count + ' 题 · 难度 ' + (s.level || 3) + '/5' + (s.modeSummary ? ' · ' + pzEsc(s.modeSummary) : '') + '</div>' +
        '<div class="pz-set-desc">' + pzEsc(s.desc || '') + '</div>' +
        '<div class="pz-set-prog"><i style="width:' + pr.pct + '%"></i></div>' +
        '<div class="pz-set-sub">' + (pr.n ? ('已解 ' + pr.n + ' / ' + s.count) : ('未解 · ' + s.count + ' 题')) + '</div>' +
        '</button>';
    }).join('');
    if (!list.length) box.innerHTML = '<div class="pz-empty">没有找到匹配的题集，换个关键词或分类试试。</div>';
    box.querySelectorAll('.pz-set').forEach(function (btn) {
      btn.onclick = function () { pzStartSet(btn.dataset.set, { scroll: true }); };
    });
  }
  function pzSetActiveCard(id) {
    var box = $('#puzzle-sets'); if (!box) return;
    box.querySelectorAll('.pz-set').forEach(function (b) { b.classList.toggle('active', !!id && b.dataset.set === id); });
  }
  function pzSyncSetSelect(id) {
    var sel = $('#puzzle-set-select'); if (!sel) return;
    if (!sel.options.length && pzManifest()) {
      var opts = '<option value="">选择题集…</option>';
      pzManifest().sets.forEach(function (s) {
        opts += '<option value="' + pzEsc(s.id) + '">' + pzEsc(s.name) + '（' + s.count + '）</option>';
      });
      sel.innerHTML = opts;
    }
    sel.value = id || '';
  }
  function pzQuickUpdate() {
    var p = pzLoadProgress();
    var set = p.lastSetId ? pzFindSet(p.lastSetId) : null;
    var cont = $('#pz-quick-continue-sub');
    if (cont) {
      if (set) {
        var last = (p.sets[set.id] && Number(p.sets[set.id].last)) || 0;
        cont.textContent = set.name + ' · 第 ' + (Math.max(0, last) + 1) + ' 题';
      } else cont.textContent = '从入门题开始';
    }
    var daily = pzDailyPick();
    var dEl = $('#pz-quick-daily-sub');
    if (dEl) {
      var done = p.daily && p.daily[daily.date] && p.daily[daily.date].done;
      dEl.textContent = done ? '今日已解 ✓ · 明天再来' : ('今日一题 · ' + (pzFindSet(daily.setId) ? pzFindSet(daily.setId).name : ''));
    }
    pzRefreshBookUI();
  }
  function pzHash(str) { var h = 2166136261; for (var i = 0; i < str.length; i++) { h ^= str.charCodeAt(i); h = Math.imul(h, 16777619); } return h >>> 0; }
  function pzDailyPick() {
    var m = pzManifest(), date = pzTodayKey();
    if (!m) return { date: date, setId: '', idx: 0 };
    var pool = m.sets.filter(function (s) { return (s.category === 'basics' || s.category === 'vcf' || s.category === 'san') && s.count >= 30 && s.count <= 1100 && s.id !== 'vcf-batch-3003'; });
    if (!pool.length) pool = m.sets;
    var h = pzHash('qj-daily-' + date);
    var set = pool[h % pool.length];
    var idx = Math.floor(h / 131) % Math.max(1, set.count);
    return { date: date, setId: set.id, idx: idx };
  }
  function pzQuickContinue() {
    var p = pzLoadProgress(), set = p.lastSetId ? pzFindSet(p.lastSetId) : null;
    if (set) pzStartSet(set.id, { idx: (p.sets[set.id] && p.sets[set.id].last) || 0, scroll: true });
    else { var first = pzManifest().sets[0]; if (first) pzStartSet(first.id, { scroll: true }); }
  }
  function pzQuickDaily() {
    var d = pzDailyPick();
    if (d.setId) pzStartSet(d.setId, { idx: d.idx, scroll: true });
  }
  function pzQuickRandom() {
    var m = pzManifest(); if (!m || !m.sets.length) return;
    var set = m.sets[Math.floor(Math.random() * m.sets.length)];
    pzRandomIntent = true;
    pzStartSet(set.id, { random: true, scroll: true });
  }
  var pzRandomIntent = false;

  function pzRenderLibrary() {
    pzRenderCats();
    pzRenderSetCards();
    var lib = $('#pz-library'); if (lib) lib.classList.toggle('collapsed', puzzleLibCollapsed);
    var tb = $('#pz-lib-toggle'); if (tb) tb.textContent = puzzleLibCollapsed ? '展开题集库 ▾' : '收起题集库 ▴';
    pzQuickUpdate();
  }

  /* ---------------- 引擎（仅三手胜 / VCT / 实战陪练 / 引擎提示按需启动） ---------------- */
  function puzzleEnsureWorker() { return (typeof insightEnsureWorker === 'function') ? insightEnsureWorker() : null; }
  function puzzleEngineBooted() { return typeof insightBooted !== 'undefined' && insightBooted; }
  function puzzleSendAi(token, aiColor, extra) {
    return function () {
      if (token !== puzzleToken) return;
      var w = puzzleEnsureWorker();
      if (!w) { puzzleBusy = false; puzzlePending = null; puzzleHintToken = null; var st = $('#puzzle-status'); if (st) st.textContent = '引擎不可用'; return; }
      var payload = {
        cmd: 'ai', token: token, moves: puzzleState.moves.map(function (m) { return { x: m.x, y: m.y, color: m.color }; }),
        // 规则与题目一致：连珠有禁手=4，无禁手=0（worker 侧按此 ruleId 设引擎规则）
        ruleId: puzzleItem && puzzleItem._rule === 'free' ? 0 : 4,
        budgetMs: (extra && extra.hintOnly) ? 2000 : 1700,
        aiColor: aiColor
      };
      if (extra) Object.keys(extra).forEach(function (k) { if (extra[k] !== undefined) payload[k] = extra[k]; });
      puzzleDiagLog.push((payload.purpose || 'ai') + '#SEND t=' + token + ' color=' + aiColor);
      if (puzzleDiagLog.length > 16) puzzleDiagLog.shift();
      w.postMessage(payload);
    };
  }
  function puzzleWhenEngineReady(send) {
    if (!puzzleEngineBooted()) {
      puzzleEnsureWorker();
      var st = $('#puzzle-status');
      if (st) { st.className = 'puzzle-status'; st.textContent = '引擎陪练首次加载中（Rapfi 权重约 40MB，加载一次后会缓存）…'; }
    } else { send(); return; }
    var wait = function () {
      if (puzzleEngineBooted()) { send(); return; }
      if (typeof insightBootFailed !== 'undefined' && insightBootFailed) {
        puzzlePending = null; puzzleHintToken = null; puzzleBusy = false;
        var s2 = $('#puzzle-status'); if (s2) { s2.className = 'puzzle-status bad'; s2.textContent = '引擎加载失败，可先做 VCF / 选点题，或检查网络后点「重做」重试'; }
        return;
      }
      setTimeout(wait, 200);
    };
    setTimeout(wait, 200);
  }
  function pzEngineRespond() {
    if (!puzzleState || puzzleState.status === 'finished' || puzzleDone) return;
    puzzleBusy = true; puzzleToken++;
    var token = puzzleToken, foe = pzOther(puzzleMyColor);
    puzzlePending = { kind: 'opponent', token: token, banned: [] };
    var st = $('#puzzle-status');
    if (st) { st.className = 'puzzle-status'; st.textContent = '引擎（执' + pzColorName(foe) + '）正在应手…'; }
    puzzleWhenEngineReady(puzzleSendAi(token, foe, { purpose: 'puzzle-opponent', banned: [] }));
  }
  function pzHandleEngineDone(msg) {
    if (!puzzlePending || msg.token !== puzzlePending.token) return;
    var req = puzzlePending; puzzlePending = null; puzzleBusy = false;
    var m = msg.move, foe = pzOther(puzzleMyColor);
    if (!m || !Number.isInteger(m.x) || !Number.isInteger(m.y) || m.x < 0 || m.y < 0 || m.x >= N || m.y >= N) { pzFatalFail('引擎未给出可用应手，请点「重做」再试', false); return; }
    if (pzAt(m.x, m.y) !== 0 || pzForbiddenAt(puzzleState.board, m.x, m.y, foe)) {
      if (req.banned.length < 3) {
        var list = req.banned.concat([{ x: m.x, y: m.y }]); puzzleBusy = true; puzzleToken++;
        var token = puzzleToken; puzzlePending = { kind: 'opponent', token: token, banned: list };
        puzzleWhenEngineReady(puzzleSendAi(token, foe, { purpose: 'puzzle-opponent', banned: list }));
        return;
      }
      pzFatalFail('引擎连续给出非法应手，请换一题再试', false); return;
    }
    pzPlace(m.x, m.y, foe);
    if (puzzleState.status === 'finished') {
      if (puzzleState.winner === foe) pzFatalFail('引擎（执' + pzColorName(foe) + '）连成五子，本题失败，已收入错题本', true);
      else pzFatalFail('棋盘下满仍未分胜负，本题失败，已收入错题本', true);
      pzRender(); return;
    }
    var st = $('#puzzle-status'); if (st) { st.className = 'puzzle-status'; st.textContent = '引擎应手 ' + pzCoord(m.x, m.y) + ' · 轮到你继续进攻'; }
    var rs = $('#puzzle-result'); if (rs) { rs.className = 'puzzle-result'; rs.textContent = '第 ' + (puzzlePlayerMoves + 1) + ' 手 · 引擎已应手，继续思考'; }
    pzRender();
  }
  function pzHintEngine(mode) {
    if (puzzleBusy) { toast('引擎正在思考，请稍候'); return; }
    puzzleBusy = true; puzzleToken++; puzzlePending = null;
    puzzleHintMode = mode || 'hint';
    var token = puzzleToken; puzzleHintToken = token;
    var al = $('#puzzle-answer-line'); if (al) al.textContent = (puzzleHintMode === 'reveal' ? '正在计算参考解答…' : '引擎正在计算提示…');
    puzzleWhenEngineReady(puzzleSendAi(token, puzzleMyColor, { purpose: 'puzzle-hint', hintOnly: true }));
  }
  function puzzleOnWorkerMessage(d) {
    if (!d) return;
    if (d.evt && /^ai-/.test(d.evt)) {
      puzzleDiagLog.push(d.evt + '#RECV t=' + d.token + (d.move ? (' mv=' + d.move.x + ',' + d.move.y) : ''));
      if (puzzleDiagLog.length > 16) puzzleDiagLog.shift();
    }
    if (d.evt === 'ai-done') {
      if (puzzleHintToken === d.token) {
        puzzleHintToken = null; puzzleBusy = false;
        if (d.move) {
          puzzleHintPoint = { x: d.move.x, y: d.move.y };
          var revealMode = puzzleHintMode === 'reveal';
          var st = $('#puzzle-status'); if (st) { st.className = 'puzzle-status'; st.textContent = (revealMode ? '已显示解答 · 参考一选 ' : '提示：引擎一选 ') + pzCoord(d.move.x, d.move.y); }
          var al = $('#puzzle-answer-line'); if (al) al.textContent = revealMode ? ('参考一选 ' + pzCoord(d.move.x, d.move.y) + '（引擎给出，建议点「重做」自己算一遍）') : ('引擎提示 ' + pzCoord(d.move.x, d.move.y) + '（仅标出位置，仍需自己算完后续）');
          var rs = $('#puzzle-result'); if (rs && revealMode) { rs.className = 'puzzle-result'; rs.textContent = '已显示参考解答，可点「重做」自己再走一遍。'; }
          pzRender();
        } else { var al2 = $('#puzzle-answer-line'); if (al2) al2.textContent = '引擎未给出可用落点'; }
      } else if (puzzlePending && puzzlePending.token === d.token) pzHandleEngineDone(d);
    } else if (d.evt === 'ai-fail') {
      if (puzzleHintToken === d.token) { puzzleHintToken = null; puzzleBusy = false; var al = $('#puzzle-answer-line'); if (al) al.textContent = '引擎提示失败：' + (d.message || '未知'); }
      else if (puzzlePending && puzzlePending.token === d.token) { puzzlePending = null; puzzleBusy = false; pzFatalFail('引擎应手失败：' + (d.message || '未知'), false); }
    }
  }

  /* ---------------- VCF 规则与求解 ---------------- */
  function pzNearEmpty(board) {
    var mark = new Uint8Array(N * N), out = [];
    for (var y = 0; y < N; y++) for (var x = 0; x < N; x++) {
      if (!board[y * N + x]) continue;
      for (var dy = -2; dy <= 2; dy++) for (var dx = -2; dx <= 2; dx++) {
        if (!dx && !dy) continue;
        var nx = x + dx, ny = y + dy;
        if (nx < 0 || ny < 0 || nx >= N || ny >= N) continue;
        var k = ny * N + nx;
        if (board[k] === 0 && !mark[k]) { mark[k] = 1; out.push({ x: nx, y: ny }); }
      }
    }
    return out;
  }
  function pzWinCells(board, color) {
    var out = [], cells = pzNearEmpty(board), rule = pzWinRule();
    for (var i = 0; i < cells.length; i++) {
      var c = cells[i], idx = c.y * N + c.x;
      if (pzForbiddenAt(board, c.x, c.y, color)) continue;
      board[idx] = color;
      var wr = null;
      try { wr = G.winResult(board, c.x, c.y, rule); } catch (e) {}
      board[idx] = 0;
      if (wr && wr.color === color) out.push(c);
    }
    return out;
  }
  function pzWinCellsNear(board, color, cx, cy, rad) {
    var out = [], rule = pzWinRule(), r = rad || 4;
    for (var dy = -r; dy <= r; dy++) for (var dx = -r; dx <= r; dx++) {
      if (!dx && !dy) continue;
      var nx = cx + dx, ny = cy + dy;
      if (nx < 0 || ny < 0 || nx >= N || ny >= N) continue;
      var idx = ny * N + nx;
      if (board[idx] !== 0) continue;
      if (pzForbiddenAt(board, nx, ny, color)) continue;
      board[idx] = color;
      var wr = null; try { wr = G.winResult(board, nx, ny, rule); } catch (e) {}
      board[idx] = 0;
      if (wr && wr.color === color) out.push({ x: nx, y: ny });
    }
    return out;
  }
  function pzVcfSearch(board, atk, def, depth, state) {
    if (Date.now() > state.deadline || state.nodes++ > state.maxNodes) return null;
    var atkWins = pzWinCells(board, atk);
    if (atkWins.length) return atkWins[0];
    var oppWins = pzWinCells(board, def);
    if (oppWins.length > 1) return null;
    var cells = oppWins.length === 1 ? oppWins : pzNearEmpty(board);
    for (var i = 0; i < cells.length; i++) {
      if ((i & 7) === 0 && (Date.now() > state.deadline || state.nodes++ > state.maxNodes)) return null;
      var c = cells[i], ci = c.y * N + c.x;
      if (board[ci] !== 0) continue;
      if (pzForbiddenAt(board, c.x, c.y, atk)) continue;
      board[ci] = atk;
      var wr = null; try { wr = G.winResult(board, c.x, c.y, pzWinRule()); } catch (e) {}
      var madeFive = !!(wr && wr.color === atk);
      if (madeFive) { board[ci] = 0; return c; }
      var wins = pzWinCellsNear(board, atk, c.x, c.y, 4);
      if (!wins.length) { board[ci] = 0; continue; }
      if (depth >= 2 && wins.length >= 2) { board[ci] = 0; return c; }
      if (depth <= 1 || wins.length !== 1) { board[ci] = 0; continue; }
      var dcell = wins[0], di = dcell.y * N + dcell.x;
      if (pzForbiddenAt(board, dcell.x, dcell.y, def)) { board[ci] = 0; if (depth >= 2) return c; else continue; }
      board[di] = def;
      var dwr = null; try { dwr = G.winResult(board, dcell.x, dcell.y, pzWinRule()); } catch (e2) {}
      var defFive = !!(dwr && dwr.color === def);
      var sub = defFive ? null : pzVcfSearch(board, atk, def, depth - 1, state);
      board[di] = 0; board[ci] = 0;
      if (sub) return c;
    }
    return null;
  }
  function pzVcfHint(allowEngineFallback) {
    if (!puzzleState) return null;
    var atk = puzzleMyColor, def = pzOther(atk);
    // 1) 正解手顺下一手优先（本地批量题库 l 为攻方手顺；vcf-material 为带颜色的完整攻防线）
    var atkLine = puzzleItem._atkLine || [];
    var exp = puzzleLineCursor >= 0 ? atkLine[puzzleLineCursor] : null;
    if (exp && exp.c === atk && pzAt(exp.x, exp.y) === 0 && !pzForbiddenAt(puzzleState.board, exp.x, exp.y, atk)) return { x: exp.x, y: exp.y };
    // 2) 本地 VCF 搜索
    var state = { deadline: Date.now() + 750, maxNodes: 30000, nodes: 0 };
    var mv = null;
    try { mv = pzVcfSearch(puzzleState.board.slice(), atk, def, 12, state); } catch (e) { mv = null; }
    if (mv) return mv;
    if (allowEngineFallback) pzHintEngine();
    return null;
  }

  /* ---------------- 判题 / 结算 ---------------- */
  function pzFlashBad(x, y) {
    puzzleBadPoint = { x: x, y: y };
    pzRender();
    setTimeout(function () { if (puzzleBadPoint && puzzleBadPoint.x === x && puzzleBadPoint.y === y) { puzzleBadPoint = null; pzRender(); } }, 900);
  }
  function pzWrongAttempt(msg, x, y) {
    puzzleAttempts++;
    try { playTap(); } catch (e) {}
    var rs = $('#puzzle-result'), st = $('#puzzle-status');
    if (rs) { rs.className = 'puzzle-result bad'; rs.textContent = msg; }
    if (st) { st.className = 'puzzle-status bad'; st.textContent = '❌ ' + msg; }
    if (puzzleItem && x !== undefined) pzFlashBad(x, y);
    else pzRender();
  }
  function pzAddWrongOnce() {
    if (!puzzleItem) return;
    var key = puzzleItem._key;
    var book = pzBookLoad('wrong');
    if (!book[key] || !puzzleItem._wrongAdded) { pzBookAdd('wrong'); puzzleItem._wrongAdded = true; }
  }
  function pzMarkSolved() {
    if (!puzzleItem) return;
    puzzleSolvedThis = true;
    var it = puzzleItem, p = pzLoadProgress();
    var setId = it._setId || (puzzleSet && puzzleSet.id) || '';
    if (!/^book-/.test(setId)) {
      if (!p.sets[setId]) p.sets[setId] = { solved: {}, last: puzzleIdx };
      if (!p.sets[setId].solved) p.sets[setId].solved = {};
      var sk = 'i' + (it._idx !== undefined ? it._idx : puzzleIdx);
      if (!p.sets[setId].solved[sk]) {
        p.sets[setId].solved[sk] = Date.now();
        p.total = (p.total || 0) + 1;
        var today = pzTodayKey(), yest = pzDateOffset(today, -1);
        if (p.lastDate === today) { if (!p.streak) p.streak = 1; }
        else if (p.lastDate === yest) p.streak = (p.streak || 0) + 1;
        else p.streak = 1;
        p.lastDate = today;
      }
      p.sets[setId].last = puzzleIdx;
      p.lastSetId = setId;
      var dp = pzDailyPick();
      if (dp.setId === setId && dp.idx === (it._idx !== undefined ? it._idx : puzzleIdx)) {
        p.daily[dp.date] = { done: true, setId: dp.setId, idx: dp.idx, ts: Date.now() };
      }
      pzSaveProgress(p);
    }
    pzBookRemove('wrong', it._key);
    pzRefreshBookUI();
    pzRenderSetCards();
    pzQuickUpdate();
  }
  function pzSolveSuccess(msg) {
    puzzleDone = true; puzzleBusy = false; puzzlePending = null; puzzleHintToken = null;
    try { playChime(); } catch (e) {}
    var stEl = $('#puzzle-status'), rs = $('#puzzle-result'), al = $('#puzzle-answer-line');
    if (puzzleElapsed <= 0) puzzleElapsed = Math.max(0, Math.floor((Date.now() - puzzleStartAt) / 1000));
    pzStopTimer(); pzUpdateTimerText();
    pzMarkSolved();
    if (stEl) { stEl.className = 'puzzle-status ok'; stEl.textContent = '✓ ' + (msg || '回答正确，本题解出！'); }
    if (rs) { rs.className = 'puzzle-result ok'; rs.textContent = '🎉 ' + (msg || '回答正确，本题解出！') + ' 用时 ' + puzzleElapsed + ' 秒，点「下一题」继续。'; }
    if (al) {
      if (puzzleItem && puzzleItem._line && puzzleItem._line.length) {
        al.textContent = '参考正解线：' + puzzleItem._line.map(function (m) { return pzCoord(m.x, m.y); }).join(' → ');
      } else if (puzzleItem && puzzleItem._type === 'point') {
        al.textContent = '正确要点：' + (puzzleItem._options || []).map(function (p) { return pzCoord(p[0], p[1]); }).join('、');
      }
    }
    pzUpdateBookButton();
    pzRender();
  }
  function pzFatalFail(msg, addWrong) {
    puzzleDone = true; puzzleBusy = false; puzzlePending = null; puzzleHintToken = null;
    if (puzzleElapsed <= 0) puzzleElapsed = Math.max(0, Math.floor((Date.now() - puzzleStartAt) / 1000));
    pzStopTimer(); pzUpdateTimerText();
    if (addWrong) pzAddWrongOnce();
    var stEl = $('#puzzle-status'), rs = $('#puzzle-result');
    if (stEl) { stEl.className = 'puzzle-status bad'; stEl.textContent = '❌ ' + msg; }
    if (rs) { rs.className = 'puzzle-result bad'; rs.textContent = msg; }
    var al = $('#puzzle-answer-line');
    if (al && puzzleItem && puzzleItem._line && puzzleItem._line.length) al.textContent = '参考正解线：' + puzzleItem._line.map(function (m) { return pzCoord(m.x, m.y); }).join(' → ');
    pzRender();
  }
  function pzRevealAnswer() {
    if (!puzzleItem || !puzzleState) return;
    pzStopTimer();
    if (!puzzleDone) {
      puzzleDone = true; puzzleBusy = false; puzzlePending = null; puzzleHintToken = null; puzzleToken++;
    }
    var stEl = $('#puzzle-status'), rs = $('#puzzle-result'), al = $('#puzzle-answer-line');
    if (puzzleItem._type === 'point') {
      puzzleReveal = { correct: puzzleItem._options.map(function (p) { return { x: p[0], y: p[1] }; }), picked: puzzleSelected.slice() };
      if (rs) { rs.className = 'puzzle-result'; rs.textContent = '已显示答案：绿色圈为正确要点，红叉为多选/错选。'; }
      if (stEl) { stEl.className = 'puzzle-status'; stEl.textContent = '已显示解答 · 点「重做」再试一次'; }
      if (al) al.textContent = '正确要点：' + (puzzleItem._options || []).map(function (p) { return pzCoord(p[0], p[1]); }).join('、');
      pzRender(); return;
    }
    if (puzzleItem._type === 'vcf') {
      var line = puzzleItem._line && puzzleItem._line.length ? puzzleItem._line.map(function (m) { return pzCoord(m.x, m.y); }).join(' → ') : '';
      if (line) {
        if (stEl) { stEl.className = 'puzzle-status'; stEl.textContent = '已显示正解线 · 点「重做」自己再走一遍'; }
        if (rs) { rs.className = 'puzzle-result'; rs.textContent = '参考正解线已显示在下方；建议点「重做」跟着摆一遍。'; }
        if (al) al.textContent = '正解线：' + line;
        pzRender(); return;
      }
    }
    // 引擎题型 / 无解线 VCF：请求引擎一选并直接标出
    if (stEl) { stEl.className = 'puzzle-status'; stEl.textContent = '正在请求引擎给出参考一选…'; }
    if (puzzleItem._type === 'vcf') {
      var mv = pzVcfHint(false);
      if (mv) {
        puzzleHintPoint = mv;
        if (stEl) { stEl.className = 'puzzle-status'; stEl.textContent = '已显示解答 · 参考首手 ' + pzCoord(mv.x, mv.y); }
        if (al) al.textContent = '参考首手：' + pzCoord(mv.x, mv.y) + '（VCF 连续冲四）';
        if (rs) { rs.className = 'puzzle-result'; rs.textContent = '已标出参考首手，仍可点「重做」自己完成整条 VCF。'; }
        pzRender(); return;
      }
    }
    pzHintEngine('reveal');
    if (rs) { rs.className = 'puzzle-result'; rs.textContent = '已请求引擎参考一选，稍后标在棋盘上。'; }
  }

  function pzIsDone() { return puzzleDone || !!puzzleSolvedThis; }

  /* ---------------- 玩家落子：选点题 ---------------- */
  function pzPointToggle(x, y) {
    if (pzIsDone()) { toast('本题已结束，点「重做」或「下一题」'); return; }
    if (pzAt(x, y) !== 0) { toast('这里已有棋子，请选择空点'); return; }
    if (puzzleReveal) { puzzleReveal = null; }
    var idx = puzzleSelected.findIndex(function (p) { return p.x === x && p.y === y; });
    if (puzzleItem._modeCode === 193) {
      // 选择题：只能点带标签的选项（若 labels 存在）
      if ((puzzleItem._labels || []).length && !puzzleItem._labels.some(function (l) { return l.x === x && l.y === y; })) {
        toast('请点击棋盘上标有选项的点'); return;
      }
      puzzleSelected = [{ x: x, y: y }];
      pzRender();
      pzSubmitPoints();
      return;
    }
    if (idx >= 0) puzzleSelected.splice(idx, 1); else puzzleSelected.push({ x: x, y: y });
    try { playTap(); } catch (e) {}
    var st = $('#puzzle-status');
    if (st) { st.className = 'puzzle-status'; st.textContent = '已选 ' + puzzleSelected.length + ' 个点 · 选完后点「提交答案」'; }
    pzRender();
  }
  function pzSamePoints(a, b) {
    if (a.length !== b.length) return false;
    var m = {}; a.forEach(function (p) { m[p.x + ',' + p.y] = 1; });
    return b.every(function (p) { return !!m[p.x + ',' + p.y]; });
  }
  function pzSubmitPoints() {
    if (!puzzleItem || puzzleItem._type !== 'point') return;
    if (pzIsDone()) { toast('本题已判定'); return; }
    if (!puzzleSelected.length) { toast('请先在棋盘上选点'); return; }
    var correct = puzzleItem._options.map(function (p) { return { x: p[0], y: p[1] }; });
    if (pzSamePoints(puzzleSelected, correct)) {
      puzzleReveal = { correct: correct, picked: puzzleSelected.slice() };
      pzSolveSuccess('回答正确！');
      return;
    }
    var picked = puzzleSelected.slice();
    var wrongPicked = picked.filter(function (p) { return !correct.some(function (q) { return q.x === p.x && q.y === p.y; }); });
    var missing = correct.filter(function (p) { return !picked.some(function (q) { return q.x === p.x && q.y === p.y; }); });
    pzAddWrongOnce();
    puzzleAttempts++;
    if (puzzleAttempts >= 2) {
      puzzleReveal = { correct: correct, picked: picked };
      puzzleDone = true; puzzleBusy = false; pzStopTimer();
      var st = $('#puzzle-status'), rs = $('#puzzle-result'), al = $('#puzzle-answer-line');
      if (st) { st.className = 'puzzle-status bad'; st.textContent = '❌ 仍未选全：漏选 ' + missing.length + ' 个，错选 ' + wrongPicked.length + ' 个'; }
      if (rs) { rs.className = 'puzzle-result bad'; rs.textContent = '两次提交未全对，已显示答案：绿色为应选点，红叉为错选点；点「重做」再练一次。'; }
      if (al) al.textContent = '正确要点：' + correct.map(function (p) { return pzCoord(p.x, p.y); }).join('、');
      pzRender(); return;
    }
    // 第一次错：只标红错选点，提示漏选数量，允许修改再交
    puzzleReveal = { correct: [], picked: wrongPicked };
    var st2 = $('#puzzle-status'), rs2 = $('#puzzle-result');
    if (st2) { st2.className = 'puzzle-status bad'; st2.textContent = '❌ 选点不对：错选 ' + wrongPicked.length + ' 个' + (missing.length ? '，还漏了 ' + missing.length + ' 个' : '') + '（已收入错题本，可继续调整）'; }
    if (rs2) { rs2.className = 'puzzle-result bad'; rs2.textContent = '红叉为多选/错选的点，已保留你的选择；去掉错点或补选后再提交一次。'; }
    var al2 = $('#puzzle-answer-line'); if (al2) al2.textContent = '最多可提交两次；第二次仍错会自动显示答案。';
    pzRender();
  }

  /* ---------------- 玩家落子：VCF ---------------- */
  function pzVcfPlayerMove(x, y) {
    if (pzIsDone()) { toast('本题已结束，点「重做」或「下一题」'); return; }
    if (puzzleBusy) { toast('请稍候'); return; }
    if (pzAt(x, y) !== 0) return;
    var atk = puzzleMyColor, def = pzOther(atk);
    if (pzForbiddenAt(puzzleState.board, x, y, atk)) { pzWrongAttempt('禁手点不能落子，换一个位置', x, y); return; }
    pzTakeSnapshot();
    var board = puzzleState.board.slice();
    var oppWinsBefore = pzWinCells(board, def);
    // 立即成五永远优先
    board[y * N + x] = atk;
    var madeFive = !!pzCheckWinAt(board, x, y, atk);
    board[y * N + x] = 0;
    if (oppWinsBefore.length) {
      if (oppWinsBefore.length > 1) { puzzleUndoStack.pop(); pzWrongAttempt('守方有双成五点，必须直接成五；这题当前不能这样走', x, y); return; }
      var must = oppWinsBefore[0];
      if (!madeFive && (must.x !== x || must.y !== y)) {
        puzzleUndoStack.pop();
        pzWrongAttempt('守方下一手就能成五！这手必须带四并挡住 ' + pzCoord(must.x, must.y), x, y); return;
      }
    }
    if (!madeFive) {
      board[y * N + x] = atk;
      var myWins = pzWinCells(board, atk);
      board[y * N + x] = 0;
      if (!myWins.length) {
        puzzleUndoStack.pop();
        try { playTap(); } catch (e) {}
        pzAddWrongOnce();
        var st0 = $('#puzzle-status'), rs0 = $('#puzzle-result');
        if (st0) { st0.className = 'puzzle-status bad'; st0.textContent = '❌ 这手没有制造冲四，VCF 要求每一手都带四（已自动撤回，可再试）'; }
        if (rs0) { rs0.className = 'puzzle-result bad'; rs0.textContent = '提示：找能形成“四”的点——落子后存在一手成五点（活四/冲四）；已记入错题本。'; }
        return;
      }
    }
    // 正式落子
    pzPlace(x, y, atk);
    puzzlePlayerMoves++;
    if (madeFive || (puzzleState.status === 'finished' && puzzleState.winner === atk)) {
      puzzleSelected = []; pzSolveSuccess('连续冲四成功，五连取胜！');
      return;
    }
    board = puzzleState.board;
    var winsAfter = pzWinCells(board, atk);
    if (!winsAfter.length) { pzSolveSuccess('形成不可防守的杀棋，胜局已定！'); return; }
    if (winsAfter.length >= 2) { pzSolveSuccess('形成活四 / 双四，守方无法全防，胜局已定！'); return; }
    // 正解线防守优先（仅当玩家落在正解攻方手顺上）
    var defReply = null;
    var atkLine = puzzleItem._atkLine || [];
    var expAtk = puzzleLineCursor >= 0 ? atkLine[puzzleLineCursor] : null;
    if (expAtk && expAtk.x === x && expAtk.y === y) {
      if (puzzleItem._lineFull && puzzleItem._atkFullIndex && puzzleItem._atkFullIndex[puzzleLineCursor] !== undefined) {
        var expDef = puzzleItem._line[puzzleItem._atkFullIndex[puzzleLineCursor] + 1];
        if (expDef && expDef.c === def && winsAfter.some(function (p) { return p.x === expDef.x && p.y === expDef.y; })) defReply = { x: expDef.x, y: expDef.y };
      }
      puzzleLineCursor++;
    } else {
      puzzleLineCursor = -1;
    }
    if (!defReply) defReply = winsAfter[0] || null;
    if (!defReply) {
      // 没有任何防守点：胜局已定
      pzSolveSuccess('形成不可防守的四，胜局已定！');
      return;
    }
    // 守方应手
    var defForbidden = pzForbiddenAt(puzzleState.board, defReply.x, defReply.y, def);
    if (defForbidden) {
      pzSolveSuccess('守方无法阻挡，形成绝杀！');
      return;
    }
    pzPlace(defReply.x, defReply.y, def);
    if (puzzleState.status === 'finished') {
      if (puzzleState.winner === def) { pzFatalFail('守方应手反成五，本题失败，已收入错题本', true); pzRender(); return; }
    }
    var st = $('#puzzle-status'), rs = $('#puzzle-result');
    if (st) {
      st.className = 'puzzle-status';
      st.textContent = '你冲四 ' + pzCoord(x, y) + ' → 守方 ' + (winsAfter.length > 1 ? '无法全防，挡 ' : '唯一防 ') + pzCoord(defReply.x, defReply.y) + ' · 继续冲四';
    }
    if (rs) {
      rs.className = 'puzzle-result';
      rs.textContent = winsAfter.length > 1 ? '好手！形成活四/双四，守方只能挡一处；下一手在另一处成五即可。' : ('已形成冲四，守方被逼挡 ' + pzCoord(defReply.x, defReply.y) + '；轮到你继续算下一手冲四。');
    }
    pzRender();
  }

  /* ---------------- 玩家落子：引擎陪练题型 ---------------- */
  function pzEnginePlayerMove(x, y) {
    if (pzIsDone()) { toast('本题已结束，点「重做」或「下一题」'); return; }
    if (puzzleBusy) { toast('引擎正在思考，请稍候'); return; }
    if (pzAt(x, y) !== 0) return;
    var bad = pzForbiddenAt(puzzleState.board, x, y, puzzleMyColor);
    if (bad) { pzWrongAttempt('这里对你是' + bad + '，请换一个落点', x, y); return; }
    pzTakeSnapshot();
    pzPlace(x, y, puzzleMyColor);
    puzzlePlayerMoves++;
    if (puzzleState.status === 'finished') {
      if (puzzleState.winner === puzzleMyColor) pzSolveSuccess('五连取胜，本题解出！');
      else { pzFatalFail('棋盘下满仍未连五，本题失败，已收入错题本', true); pzRender(); }
      return;
    }
    var st = $('#puzzle-status'), rs = $('#puzzle-result');
    if (st) { st.className = 'puzzle-status'; st.textContent = '已落 ' + pzCoord(x, y) + ' · 引擎思考中…'; }
    if (rs) { rs.className = 'puzzle-result'; rs.textContent = '第 ' + puzzlePlayerMoves + ' 手已下，等待引擎应手（首次需加载引擎权重）。'; }
    pzRender();
    pzEngineRespond();
  }

  /* ---------------- 提示 ---------------- */
  function pzHint() {
    if (!puzzleItem) { toast('请先选择题集'); return; }
    if (pzIsDone()) { toast('本题已结束，点「重做」或「下一题」'); return; }
    if (puzzleItem._type === 'point') {
      var correct = puzzleItem._options.map(function (p) { return { x: p[0], y: p[1] }; });
      var missing = correct.find(function (p) { return !puzzleSelected.some(function (q) { return q.x === p.x && q.y === p.y; }); }) || correct[0];
      if (!missing) return;
      puzzleHintPoint = { x: missing.x, y: missing.y };
      var st = $('#puzzle-status'); if (st) { st.className = 'puzzle-status'; st.textContent = '提示：' + pzCoord(missing.x, missing.y) + ' 是正确要点之一'; }
      var al = $('#puzzle-answer-line'); if (al) al.textContent = '已用提示标出一个正确点（只是其中之一，仍需找全所有要点）';
      pzRender(); return;
    }
    if (puzzleItem._type === 'vcf') {
      if (puzzleBusy) { toast('请稍候'); return; }
      var mv = pzVcfHint(true);
      if (mv) {
        puzzleHintPoint = { x: mv.x, y: mv.y };
        var st2 = $('#puzzle-status'); if (st2) { st2.className = 'puzzle-status'; st2.textContent = '提示：' + pzCoord(mv.x, mv.y) + ' 是下一手冲四 / 取胜点'; }
        var atkLine = puzzleItem._atkLine || [];
        var al2 = $('#puzzle-answer-line'); if (al2) al2.textContent = 'VCF 提示：' + pzCoord(mv.x, mv.y) + (puzzleLineCursor >= 0 && atkLine[puzzleLineCursor] ? '（正解手顺下一手）' : '（VCF 搜索首手）');
        pzRender(); return;
      }
      if (puzzleBusy) return;
      var st3 = $('#puzzle-status'); if (st3) { st3.className = 'puzzle-status bad'; st3.textContent = '暂未在本地搜到 VCF 首手，可点「看解答」看参考线'; }
      return;
    }
    pzHintEngine();
  }

  /* ---------------- 交互事件 ---------------- */
  function pzBoardClick(x, y) {
    if (!puzzleItem || !puzzleState) { toast('请先选择题集'); return; }
    if (puzzleItem._type === 'point') { pzPointToggle(x, y); return; }
    if (puzzleItem._type === 'vcf') { pzVcfPlayerMove(x, y); return; }
    pzEnginePlayerMove(x, y);
  }
  function puzzleBindBoard() {
    var canvas = $('#puzzle-board'); if (!canvas || canvas._pzBound) return;
    canvas._pzBound = true;
    var locate = function (e) {
      var rect = canvas.getBoundingClientRect(), S = Math.min(rect.width, rect.height), pad = S * 0.055, cell = (S - pad * 2) / (N - 1);
      var cx = e.clientX - rect.left, cy = e.clientY - rect.top;
      var x = Math.round((cx - pad) / cell), y = Math.round((cy - pad) / cell);
      return x >= 0 && y >= 0 && x < N && y < N && Math.abs(cx - (pad + x * cell)) < cell * 0.62 && Math.abs(cy - (pad + y * cell)) < cell * 0.62 ? { x: x, y: y } : null;
    };
    canvas.addEventListener('click', function (e) { var p = locate(e); if (p) pzBoardClick(p.x, p.y); });
    // 悬停前瞻：与对局一致，鼠标移动即刷新半透明落子预览（rAF 合并高频移动）
    var hoverAt = function (p) {
      if ((p && puzzleHover && p.x === puzzleHover.x && p.y === puzzleHover.y) || (!p && !puzzleHover)) return;
      puzzleHover = p;
      if (puzzleHoverRaf) return;
      puzzleHoverRaf = (window.requestAnimationFrame || function (fn) { return setTimeout(fn, 16); })(function () {
        puzzleHoverRaf = 0;
        if (puzzleState && !puzzleDone) pzRepaint();
      });
    };
    canvas.addEventListener('mousemove', function (e) { hoverAt(locate(e)); });
    canvas.addEventListener('mouseleave', function () { hoverAt(null); });
    canvas.addEventListener('blur', function () { hoverAt(null); });
    try { canvas.style.cursor = 'pointer'; } catch (e) {}
  }
  function pzNext() {
    if (!puzzleItems.length) { toast('请先选择题集'); return; }
    var rand = $('#puzzle-random');
    if (rand && rand.checked && puzzleItems.length > 1) {
      var n = puzzleIdx; for (var k = 0; k < 12 && n === puzzleIdx; k++) n = Math.floor(Math.random() * puzzleItems.length);
      puzzleIdx = n;
    } else puzzleIdx = (puzzleIdx + 1) % puzzleItems.length;
    pzLoadCurrent();
  }
  function pzPrev() {
    if (!puzzleItems.length) { toast('请先选择题集'); return; }
    puzzleIdx = (puzzleIdx - 1 + puzzleItems.length) % puzzleItems.length;
    pzLoadCurrent();
  }
  function pzRetry() {
    if (puzzleLoadFailedSet) { pzStartSet(puzzleLoadFailedSet, { scroll: false }); return; }
    if (!puzzleItems.length) { toast('请先选择题集'); return; }
    pzLoadCurrent();
  }
  function pzUpdateTimerTick() { pzUpdateTimerText(); }

  function puzzleInit() {
    if (puzzleReady) return;
    if (typeof window !== 'undefined' && window.innerWidth <= 760) puzzleLibCollapsed = true;
    if (!pzManifest()) {
      var h = $('#puzzle-head-stat'); if (h) h.textContent = '题库清单未加载';
      return;
    }
    pzRenderLibrary();
    pzSyncSetSelect('');
    var bind = function (id, fn) { var el = $(id); if (el) el.onclick = fn; };
    bind('#pz-quick-continue', pzQuickContinue);
    bind('#pz-quick-daily', pzQuickDaily);
    bind('#pz-quick-random', pzQuickRandom);
    bind('#pz-book-wrong', function () { pzStartBook('wrong'); });
    bind('#pz-book-fav', function () { pzStartBook('fav'); });
    bind('#puzzle-hint', pzHint);
    bind('#puzzle-undo', pzUndo);
    bind('#puzzle-retry', pzRetry);
    bind('#puzzle-solution', pzRevealAnswer);
    bind('#puzzle-fav', pzToggleFav);
    bind('#puzzle-unwrong', pzRemoveWrong);
    bind('#puzzle-submit', pzSubmitPoints);
    bind('#puzzle-clear', function () { puzzleSelected = []; puzzleReveal = null; pzRender(); var st = $('#puzzle-status'); if (st) { st.className = 'puzzle-status'; st.textContent = '已清空选点，重新选择题面要点'; } });
    bind('#puzzle-next', pzNext);
    bind('#puzzle-prev', pzPrev);
    bind('#puzzle-pick-set', function () {
      puzzleLibCollapsed = false; pzRenderLibrary();
      var lib = $('#pz-library'); if (lib && lib.scrollIntoView) try { lib.scrollIntoView({ behavior: 'smooth', block: 'start' }); } catch (e) {}
    });
    bind('#pz-lib-toggle', function () { puzzleLibCollapsed = !puzzleLibCollapsed; var lib = $('#pz-library'); if (lib) lib.classList.toggle('collapsed', puzzleLibCollapsed); var tb = $('#pz-lib-toggle'); if (tb) tb.textContent = puzzleLibCollapsed ? '展开题集库 ▾' : '收起题集库 ▴'; });
    var search = $('#puzzle-search'); if (search) search.oninput = function () { puzzleSearch = search.value || ''; pzRenderSetCards(); };
    var lvlSel = $('#puzzle-level-select'); if (lvlSel) lvlSel.onchange = function () { pzApplyFilter(true); };
    var setSel = $('#puzzle-set-select'); if (setSel) setSel.onchange = function (e) { var v = e.target.value; if (v) pzStartSet(v, { scroll: true }); };
    var rand = $('#puzzle-random'); if (rand) rand.checked = false;
    var note = $('#puzzle-note');
    if (note) note.textContent = '题库按题集懒加载并缓存：首次打开某套题只拉取这一套 JSON，之后秒开。VCF 与选点题即时判题；三手胜 / VCT 由 Rapfi 引擎按需陪练。';
    try { qjEnhanceSelects($('#view-puzzle')); } catch (e) {}
    puzzleReady = true;
  }

  function puzzleEnter() {
    puzzleInit();
    requestAnimationFrame(pzRender);
    // v330 学习中心：从「每日一题 / 错题本 / 专项训练」跳来时，先消费跳转意图，
    // 再走默认的「续练上次题集」，避免被 lastSetId 覆盖。
    var learnIntent = null;
    try { learnIntent = window.__qjPuzzleIntent || null; window.__qjPuzzleIntent = null; } catch (e) {}
    if (learnIntent && learnRunPuzzleIntent(learnIntent)) return;
    var p = pzLoadProgress();
    if (p.lastSetId && pzFindSet(p.lastSetId)) {
      pzStartSet(p.lastSetId, { idx: (p.sets[p.lastSetId] && p.sets[p.lastSetId].last) || 0, scroll: false });
    } else if (pzManifest() && pzManifest().sets.length) {
      var first = pzManifest().sets[0];
      pzStartSet(first.id, { idx: 0, scroll: false });
    }
  }
  // 兼容旧入口命名（showView / redraw / 消息钩子会调用）
  function puzzleUpdateBookUI() { pzUpdateBookButton(); pzRefreshBookUI(); }
  // 重绘时如果计时器在跑，顺便刷新时间
  var _pzOldRedraw = null;
  /* ---------------- 本地对局 ---------------- */
  function startLocal(rule) {
    mode = 'local'; room = null; mySeat = null;
    // 人机对局里引擎可能正在思考或等候选点，切到本地局必须作废，
    // 否则状态栏一直停在「引擎思考中」。
    aiThinking = false; aiBanned = []; aiLastInfo = '';
    aiCandidatePending = false; aiCandidateCtx = null;
    syncGameModeChrome();
    sessionStorage.setItem('qj_last_rule', rule);
    const cfg = getLocalTimerConfig();
    game = G.createState(rule, Object.assign({ timerEnabled: !!cfg.timerEnabled }, gameTimeOpts(cfg)));
    game.startedAt = Date.now();
    history = []; pendingCandidates = []; hover = null; lastRecordKey = ''; localRecordKey = '';
    $('#game-subtitle').textContent = '本地对战';
    $('#game-back').href = '#/home';
    $('#board-overlay').classList.add('hidden');
    updateGameUI(); startTimer();
  }

  /* ---------------- 人机对弈（Rapfi 本地引擎） ---------------- */
  function humanActor() { return aiHumanColor === B ? 0 : 1; }
  function aiActor() { return aiHumanColor === B ? 1 : 0; }
  // 交换规则可能改变座位执色，因此 AI 执色始终从座位实时读取。
  function aiColor() { return game ? G.colorBySeat(game, aiActor()) : G.other(aiHumanColor); }
  function loadAIConfig() {
    const lv = Number(localStorage.getItem('qj_ai_level'));
    if (AI_LEVELS[lv]) aiLevel = lv;
    const st = localStorage.getItem('qj_ai_style');
    if (AI_STYLES[st]) aiStyle = st;
    const hc = Number(localStorage.getItem('qj_ai_color'));
    if (hc === B || hc === W) aiHumanColor = hc;
    const mins = Number(localStorage.getItem('qj_ai_minutes'));
    if (Number.isFinite(mins) && mins >= AI_TIME_MIN && mins <= AI_TIME_MAX) aiGameMinutes = mins;
  }
  // 动态时间：按本方剩余时间与预计剩余手数算出基础预算，交给 worker 用局面明显度再调节。
  // 只决定"想多久"，不决定"下哪里"——落子仍完全由引擎正式搜索给出。
  // 单手思考上限：局时再长也不能让一步吞掉几分钟，否则观感就是「等半天一个子都不下」。
  // 局时仍有意义：1 分钟约 1.2s、10 分钟约 6s、60 分钟约 10s、600 分钟约 12s（对数曲线）。
  const AI_MOVE_BUDGET_CAP = 12000;
  function aiTimeBudget() {
    const pliesLeft = Math.max(6, AI_PLY_ESTIMATE - (game ? game.moves.length : 0));
    const remainMs = Math.max(0, aiClock);
    const levelScale = AI_BUDGET_SCALE[aiLevel] || 1;
    const scaled = Math.round(Math.log2(1 + aiGameMinutes) / Math.log2(11) * 6000 * levelScale);
    const cap = Math.max(600, Math.min(AI_MOVE_BUDGET_CAP, scaled));
    const base = Math.min(cap, remainMs / Math.max(4, pliesLeft / 2));
    return Math.max(600, Math.round(Math.min(base, remainMs * 0.3, AI_MOVE_BUDGET_CAP)));
  }
  function fmtAiClock(ms) {
    const s = Math.max(0, Math.round(ms / 1000));
    return Math.floor(s / 60) + ':' + String(s % 60).padStart(2, '0');
  }
  function aiEngineOptions() {
    const caps = insightCaps || detectInsightCaps();
    // 前 15 手统一满血一选（不限节点）；之后按档位。
    // 档位棋力：2500/2800 用满强度引擎 + 有限损失取舍（slipRate/slipLoss）；
    // 2000/2300 改用 Rapfi 原生 INFO STRENGTH 限深+随机选点（65≈12层 / 78≈14层），
    // 避免旧版 strength 40（9层）连基本防守都走错的弱智档，又明显弱于 2500/2800。
    if (aiIsFullPower()) {
      const p = engineProfile('full');
      return {
        caution: 3, threads: p.threads, hashMb: p.hashMb,
        cutoff: 'nodes', nodesCap: 0, movetimeMs: 0,
        ttClear: 'game', expectMs: p.expectMs, watchdogMs: p.watchdogMs,
        strength: 100, reset: game.moves.length <= 1
      };
    }
    const p = engineProfile('ai' + aiLevel);
    return {
      caution: 3, threads: p.threads, hashMb: p.hashMb,
      cutoff: p.cutoff, nodesCap: p.nodes, movetimeMs: p.movetimeMs,
      ttClear: 'game', expectMs: p.expectMs, watchdogMs: p.watchdogMs,
      strength: (typeof p.strength === 'number' ? p.strength : 100),
      slipRate: (typeof p.slipRate === 'number' ? p.slipRate : 0),
      slipLoss: (typeof p.slipLoss === 'number' ? p.slipLoss : 0),
      reset: game.moves.length <= 1
    };
  }
  function renderAIPanel() {
    const panel = $('#ai-panel');
    if (!panel) return;
    $$('#ai-levels button').forEach(b => b.classList.toggle('active', Number(b.dataset.level) === aiLevel));
    $$('#ai-styles button').forEach(b => b.classList.toggle('active', b.dataset.style === aiStyle));
    const colorSel = $('#ai-color'); if (colorSel) colorSel.value = String(aiHumanColor);
    const ruleSel = $('#ai-rule'); if (ruleSel) ruleSel.value = game ? game.rule : (localStorage.getItem('qj_ai_rule') || 'freestyle');
    const timeInput = $('#ai-time');
    if (timeInput && document.activeElement !== timeInput) timeInput.value = String(aiGameMinutes);
    const clockEl = $('#ai-clock');
    if (clockEl) {
      clockEl.textContent = 'AI 用时 ' + fmtAiClock(aiClock) + ' / ' + aiGameMinutes + '分' + (aiBudgetLast ? ' · 上步预算 ' + (aiBudgetLast / 1000).toFixed(1) + 's' : '');
      clockEl.classList.toggle('low', mode === 'ai' && aiClock > 0 && aiClock < 60000);
    }
    const info = $('#ai-panel-status');
    if (info) {
      let infoText = aiLastInfo || (aiThinking ? '引擎思考中…' : '引擎待命中');
      if (mode === 'ai' && game && game.status === 'playing') {
        const humanColorNow = G.colorBySeat(game, humanActor());
        if (humanColorNow !== aiHumanColor && !/交换/.test(infoText)) {
          infoText = '已交换 · 你执' + colorName(humanColorNow) + (infoText ? ' · ' + infoText : '');
        }
      }
      info.textContent = infoText;
      info.classList.toggle('busy', !!aiThinking);
    }
    const openingEl = $('#ai-opening');
    if (openingEl) {
      const label = (mode === 'ai' && game) ? aiOpeningSummary() : '';
      openingEl.textContent = label ? '开局 · ' + label : '开局 · 由对局过程决定';
      openingEl.classList.toggle('hidden', !label);
    }
    const lv = AI_LEVELS[aiLevel], st = AI_STYLES[aiStyle];
    $('#game-subtitle').textContent = '人机对弈 · ' + lv.label + ' ' + lv.rating + ' · ' + st.label;
  }
  function startAI(rule) {
    mode = 'ai'; room = null; mySeat = null;
    aiThinking = false; aiBanned = []; aiLastInfo = '';
    aiCandidatePending = false; aiCandidateCtx = null;
    loadAIConfig();
    aiClock = aiGameMinutes * 60 * 1000; aiBudgetLast = 0; aiLastMoveMs = 0;
    if (!G.RULE_MAP[rule]) rule = 'freestyle';
    localStorage.setItem('qj_ai_rule', rule);
    const cfg = getLocalTimerConfig();
    // 人机对弈不启用倒计时：引擎思考不应偷走玩家时钟。
    game = G.createState(rule, Object.assign({ timerEnabled: false }, gameTimeOpts(cfg)));
    game.startedAt = Date.now();
    aiOpening = null; aiOpeningMatch = null;
    // 连珠规则下 AI 若坐在假先方，按指南选一个符合该规则平衡打数的开局
    if (window.AIOpening && AIOpening.RENJU.includes(rule) && aiActor() === game.firstSeat) {
      aiOpening = AIOpening.pickOpening(rule, Date.now());
      if (aiOpening && rule === 'yamaguchi') game.n = AIOpening.numberFor(rule, aiOpening, 1, 1, 30);
      if (aiOpening && rule === 'sosof8') game.n = AIOpening.numberFor(rule, aiOpening, 1, 1, 8);
    }
    history = []; pendingCandidates = []; hover = null; lastRecordKey = ''; localRecordKey = '';
    $('#board-overlay').classList.add('hidden');
    const panel = $('#ai-panel'); if (panel) panel.classList.remove('hidden');
    $('#view-game').classList.add('is-ai');
    syncGameModeChrome();
    renderAIPanel(); updateGameUI(); startTimer();
    aiMaybeMove();
  }
  function aiAbort() {
    if (insightWorker) { insightWorker.postMessage({ cmd: 'halt' }); insightToken++; }
    aiThinking = false;
  }
  function aiPlayPoint(x, y) {
    pushHistory();
    const res = G.playMove(game, x, y, aiActor());
    if (!res.ok) { toast('AI 开局落点无效：' + res.reason + '，已交由引擎选择'); return aiDecision(); }
    applyState(res.state, true); playTap(); aiMaybeMove();
  }
  function aiMaybeMove() {
    if (mode !== 'ai' || !game || game.status !== 'playing' || aiThinking || aiCandidatePending) return;
    if ($('#view-game').classList.contains('hidden')) return;
    const step = G.currentStep(game);
    if (step) {
      // 开局流程中的 move 步骤可能按角色指定落子方，turn 不一定等于 AI 执色。
      if (actorOf(game) !== aiActor()) return;
      if (step.t === 'move') {
        // 一手交换：AI 坐先手方时黑 1 必须走边角平衡点，绝不能让引擎下天元/强点送掉先手。
        if (game.rule === 'oneswap' && game.moves.length === 0) {
          const p = aiOneSwapFirstPoint();
          aiLastInfo = '一手交换 · 黑 1 边角平衡点 ' + G.coord(p.x, p.y);
          aiPlayPoint(p.x, p.y); return;
        }
        // 连珠开局一律先按《漱星阁开局指南》的定式手走：无论 AI 是假先方摆前三手，
        // 还是后手交换成黑方后的黑 3、白 4、黑 5，都不能让引擎直接算「最强点」——
        // 引擎最强手会开出黑必胜局，对手一交换就能拿走大优势。匹配不到定式才交给引擎。
        const AO = window.AIOpening;
        let pt = null;
        if (AO && AO.RENJU.includes(game.rule)) {
          // 假先方：优先沿用自己选定的那一个变例（前几手一致时才用）
          if (aiOpening && game.moves.length < aiOpening.moves.length &&
              aiOpening.moves.slice(0, game.moves.length).every((p, i) => p[0] === game.moves[i].x && p[1] === game.moves[i].y)) {
            pt = { x: aiOpening.moves[game.moves.length][0], y: aiOpening.moves[game.moves.length][1] };
          }
          if (!pt) pt = AO.guideMovePoint(G, game, step, game.rule);
          if (pt) {
            if (step.area === 'center' && (pt.x !== 7 || pt.y !== 7)) pt = null;
            else if (typeof step.area === 'number' && (Math.abs(pt.x - 7) > step.area || Math.abs(pt.y - 7) > step.area)) pt = null;
            else if (game.board[pt.y * G.N + pt.x] !== G.E) pt = null;
          }
        }
          if (pt) {
            if (aiOpening || aiLastInfo !== '') aiLastInfo = '开局定式 · ' + aiOpeningSummary();
            aiPlayPoint(pt.x, pt.y); return;
          }
        // 非连珠规则或指南无记载的开局手才交给引擎算点。
        aiEngineMove(); return;
      }
      aiDecision(); return;
    }
    if (game.turn !== aiColor()) return;
    aiEngineMove();
  }
  function aiEngineMove() {
    if (mode !== 'ai' || !game || game.status !== 'playing' || aiThinking) return;
    aiThinking = true;
    const fullPower = aiIsFullPower();
    // 普通风格在满血开局期先走一选；超保守/超激进从第一手起就按自身风格选点，
    // 让玩家从开局就能感受到铁壁/高压的风格差异。
    const styleFromStart = !!AI_STYLES[aiStyle].fromStart;
    const moveStyle = (fullPower && !styleFromStart) ? 'balanced' : aiStyle;
    const powerLabel = aiPowerLabel(fullPower);
    aiLastInfo = '引擎思考中 · ' + powerLabel;
    renderAIPanel(); updateGameUI();
    const token = ++insightToken;
    if (!insightBooted) {
      // 首次调用先启动引擎；booted 事件回来后会重新调度这一手。
      if (!insightEnsureWorker()) { aiThinking = false; toast('引擎启动失败'); renderAIPanel(); }
      return;
    }
    const lv = AI_LEVELS[aiLevel];
    const opts = aiEngineOptions();
    aiBudgetLast = aiTimeBudget();
    // ★ 显示与执行必须同源：面板显示的是玩家自定义局时分到的动态预算，
    // 引擎也按这个预算截止（worker 用 budgetMs 覆盖档位写死的 movetime/节点）。
    // 旧版这里读档位固定值（3000 档正好 3 秒），玩家设多少局时都显示/执行 3 秒。
    const budgetText = (aiBudgetLast / 1000).toFixed(1) + 's/手 · 自定义局时 ' + aiGameMinutes + ' 分';
    aiLastInfo = '引擎思考中 · ' + powerLabel + ' · ' + budgetText + ' · 余 ' + fmtAiClock(aiClock);
    renderAIPanel();
    insightWorker.postMessage({
      cmd: 'ai', token: token,
      moves: game.moves.map(m => ({ x: m.x, y: m.y, color: m.color })),
      ruleId: INSIGHT_RULE_ID[game.rule] === undefined ? 0 : INSIGHT_RULE_ID[game.rule],
      options: opts, style: moveStyle, aiColor: aiColor(),
      banned: aiBanned.slice(), budgetMs: aiBudgetLast,
      // 看门狗随动态预算放宽，否则档位固定的 12s 看门狗会先 STOP，长局时照样卡死。
      watchdogMs: Math.max(opts.watchdogMs, Math.round(aiBudgetLast * 1.7) + 3000), candCount: lv.candCount
    });
  }
  function aiOpeningSummary() {
    const AO = window.AIOpening;
    const o = (aiOpeningMatch && aiOpeningMatch.opening) || aiOpening;
    if (!AO || !o) return '';
    return '开局 ' + AO.openingLabel(o, game && game.rule);
  }
  function aiDecision() {
    const step = G.currentStep(game);
    if (!step) return;
    const AO = window.AIOpening;
    const renju = AO && AO.RENJU.includes(game.rule);
    if (renju) {
      const k = Math.min(4, Math.max(2, game.moves.length));
      if (!aiOpeningMatch || aiOpeningMatch.k !== k) {
        const hint = game.moves.map(m => ({ x: m.x, y: m.y, color: m.color }));
        aiOpeningMatch = AO.matchBoard(game.board, k, hint) || null;
        if (aiOpeningMatch) {
          aiOpeningMatch.k = k;
          // 前几手相同会有多个变例，假先方优先沿用自己选定的那一个
          if (aiOpening && aiOpeningMatch.opening.moves.slice(0, k).every((p, i) => p[0] === hint[i].x && p[1] === hint[i].y)) {
            aiOpeningMatch.opening = aiOpening; aiOpeningMatch.t = 0;
          }
        }
      }
    }
    const matched = aiOpeningMatch;
    const chosen = matched ? matched.opening : aiOpening;
    const myColor = G.colorBySeat(game, aiActor());
    let payload = null, swapChoice = null;
    if (step.t === 'swap') {
      // 对手摆出不平衡开局：直接按指南倾向选择执黑 / 执白；平衡开局保持原色。
      let sw = false;
      if (chosen) {
        const n = game.rule === 'rif' ? 2 : (game.rule === 'taraguchi10' ? 10 : (game.n || 0));
        sw = AO.swapByOpening(chosen, myColor, n);
      } else if (game.rule === 'oneswap') {
        sw = aiOneSwapChooseColor(game) !== myColor;
      }
      payload = { swap: sw };
      swapChoice = sw;
    } else if (step.t === 'chooseColor') {
      if (game.rule === 'oneswap') {
        const want = aiOneSwapChooseColor(game);
        payload = { color: want };
        swapChoice = want === B;
      } else payload = { color: aiColor() };
    }
    else if (step.t === 'chooseOption') {
      let opt = aiColor() === B ? 'takeBlack' : 'takeWhite';
      if (chosen) {
        const favor = AO.balanceInfo(chosen).favor;
        if (favor === B) opt = 'takeBlack'; else if (favor === W) opt = 'takeWhite';
      } else if (game.moves.length === 3) {
        const near = game.moves.filter(m => Math.abs(m.x - 7) <= 2 && Math.abs(m.y - 7) <= 2).length;
        opt = aiColor() === W && near === 3 ? 'takeBlack' : opt;
      }
      payload = { option: opt };
      if (chosen) aiLastInfo = aiOpeningSummary() + ' · ' + opt;
    } else if (step.t === 'number') {
      const o = chosen || aiOpening;
      payload = { value: AO ? AO.numberFor(game.rule, o, step.min, 1, step.max) : 1 };
      if (o) aiLastInfo = '山口' + payload.value + '打 · ' + aiOpeningSummary();
    } else if (step.t === 'branch') {
      // 只要能给出 10 个合法候选，就走山口 10 打：塔拉交换末尾会再给白方一次交换，
      // 黑方一旦开出优势局，对手能直接换走黑棋。宁可少一次交换也不把胜势送出去。
      const ten = AO && AO.candidatePoints(G, game, step, matched, 10).length >= 10;
      payload = { option: ten ? 'yamaguchi' : 'tarala' };
      aiLastInfo = payload.option === 'yamaguchi' ? '塔十 · 山口 10 打' : '塔十 · 塔拉交换（不足 10 候选）';
    } else if (step.t === 'candidates') {
      const count = step.count === 'n' ? game.n : step.count;
      const guideMatch = matched || (aiOpening ? { opening: aiOpening, t: 0 } : null);
      // 优先用指南记载的 a 打点；没有记载时交给引擎算，绝不用随机空点凑数。
      const guide = AO ? AO.guidePoints(G, game, guideMatch, count) : [];
      if (guide.length < count) {
        aiEngineCandidates(count, guide, guideMatch);
        return;
      }
      payload = { points: guide };
      if (chosen) aiLastInfo = payload.points.length + ' 打候选 · ' + aiOpeningSummary();
    }
    if (!payload) {
      // pick 步骤：白方按指南剔除黑方强点，留下对黑最弱的一手。
      const p = (AO ? AO.pickCandidate(G, game, matched) : null) || (game.candidates && game.candidates[0]);
      if (!p) { toast('AI 无可用候选点'); return; }
      pushHistory();
      const res = G.playMove(game, p.x, p.y, aiActor());
      if (res.ok) { applyState(res.state, true); renderAIPanel(); aiMaybeMove(); }
      else toast(res.reason);
      return;
    }
    const res = G.decide(game, aiActor(), payload);
    if (!res.ok) { toast('AI 开局决策失败：' + res.reason); return; }
    pushHistory(); applyState(res.state, false); playTap();
    if (swapChoice !== null) {
      const aiNow = G.colorBySeat(res.state, aiActor());
      const label = (swapChoice ? '交换' : '不交换') + ' · Rapfi 执' + colorName(aiNow) + '，你执' + colorName(G.other(aiNow));
      aiLastInfo = label + (aiOpeningSummary() ? ' · ' + aiOpeningSummary() : '') +
        (game.rule === 'oneswap' && game.moves[0] ? ' · 黑 1 ' + G.coord(game.moves[0].x, game.moves[0].y) : '');
    }
    renderAIPanel();
    aiMaybeMove();
  }

  // 指南没有这条分支的定式打点时，让引擎按真实规则给出候选点。
  // 候选点代表黑方第 5 手，白方会挑对黑最弱的一手，因此必须来自引擎搜索而非随机空点。
  function aiEngineCandidates(count, prefer, matched) {
    if (!insightBooted) {
      if (!insightEnsureWorker()) { aiCandidateFallback(count, prefer, matched); return; }
      aiCandidatePending = true;
      aiCandidateCtx = { count, prefer, matched };
      aiLastInfo = '等待引擎就绪后给出候选点…'; renderAIPanel();
      return;
    }
    aiCandidatePending = true;
    aiCandidateCtx = { count, prefer, matched };
    aiThinking = true;
    const token = ++insightToken;
    aiLastInfo = '引擎正在给出第 5 手候选点…'; renderAIPanel();
    insightWorker.postMessage({
      cmd: 'ai-candidates', token: token,
      moves: game.moves.map(m => ({ x: m.x, y: m.y, color: m.color })),
      ruleId: INSIGHT_RULE_ID[game.rule] === undefined ? 0 : INSIGHT_RULE_ID[game.rule],
      options: aiEngineOptions(), aiColor: aiColor(), count: count,
      budgetMs: Math.max(1200, Math.min(3000, aiTimeBudget())),
      watchdogMs: aiEngineOptions().watchdogMs, banned: aiBanned.slice()
    });
  }
  function aiCandidateFallback(count, prefer, matched) {
    const AO = window.AIOpening;
    let pts = AO ? AO.candidatePoints(G, game, { t: 'candidates', count }, matched, count) : [];
    const seen = new Set();
    pts = pts.filter(p => {
      const k = p.x + ',' + p.y;
      if (seen.has(k)) return false;
      seen.add(k); return true;
    });
    if (pts.length < count) { toast('AI 无法给出足够候选点，请换用无禁手规则'); aiCandidatePending = false; aiThinking = false; return; }
    aiCandidateApply(pts, matched);
  }
  function aiCandidateApply(points, matched) {
    if (!aiCandidatePending) return;
    const ctx = aiCandidateCtx || { count: points.length, matched };
    aiCandidatePending = false; aiCandidateCtx = null; aiThinking = false;
    const AO = window.AIOpening;
    const seen = new Set(), sigs = new Set(), pts = [];
    for (const p of points) {
      if (!p || p.x < 0 || p.y < 0 || p.x >= N || p.y >= N) continue;
      const k = p.x + ',' + p.y;
      if (seen.has(k) || game.board[p.y * N + p.x] !== G.E) continue;
      const tmp = game.board.slice(); tmp[p.y * N + p.x] = B;
      if (G.forbiddenMove(tmp, p.x, p.y)) continue;
      const sig = AO ? AO.pointSignature(G, game.board, p.x, p.y) : '';
      if (sig && sigs.has(sig)) continue;
      seen.add(k); if (sig) sigs.add(sig);
      pts.push({ x: p.x, y: p.y });
      if (pts.length >= ctx.count) break;
    }
    if (pts.length < ctx.count) { toast('AI 候选点不足，请重开对局'); renderAIPanel(); return; }
    const res = G.decide(game, aiActor(), { points: pts });
    if (!res.ok) { toast('AI 开局决策失败：' + res.reason); renderAIPanel(); return; }
    pushHistory(); applyState(res.state, false); playTap();
    aiLastInfo = pts.length + ' 打候选 · 引擎实算 · ' + aiOpeningSummary();
    renderAIPanel();
    aiMaybeMove();
  }

  /* ---------------- 云端房间 ---------------- */
  const DEFAULT_CONFIG = {
    rule: 'freestyle', timerEnabled: false,
    timeMode: 'cumulative',       // cumulative 包干制 | increment 加秒制
    gameMinutes: 10,              // 局时 / 基础时间
    moveMinutes: 2,               // 包干制步时；0 = 无限步时
    incrementSec: 5,              // 加秒制每步加秒（秒）
    timerSeconds: 120
  };
  function getLocalTimerConfig() {
    if (!localTimerConfig) {
      let saved = {};
      try { saved = JSON.parse(localStorage.getItem('qj_local_timer') || '{}') || {}; } catch (e) { saved = {}; }
      localTimerConfig = Object.assign({}, DEFAULT_CONFIG, saved);
    }
    return localTimerConfig;
  }
  function timeOptions(cfg) {
    const gm = Number(cfg.gameMinutes) > 0 ? Number(cfg.gameMinutes) : 10;
    const mode = cfg.timeMode === 'increment' ? 'increment' : 'cumulative';
    let mm;
    if (cfg.moveMinutes === 0 || cfg.moveMinutes === '0') mm = 0;              // 无限步时
    else if (Number(cfg.moveMinutes) > 0) mm = Number(cfg.moveMinutes);
    else mm = Number(cfg.timerSeconds) > 0 ? Number(cfg.timerSeconds) / 60 : 2;
    const inc = Number(cfg.incrementSec) > 0 ? Number(cfg.incrementSec) : 5;
    return {
      timeMode: mode,
      gameSeconds: gm * 60,
      moveSeconds: mode === 'increment' ? 0 : mm * 60,  // 加秒制无步时限制
      incrementSec: inc
    };
  }
  // 由配置生成引擎所需的计时参数
  function gameTimeOpts(cfg) {
    const t = timeOptions(cfg);
    return {
      timeMode: t.timeMode, gameSeconds: t.gameSeconds,
      moveSeconds: t.moveSeconds, incrementSec: t.incrementSec,
      timerSeconds: t.moveSeconds || 30
    };
  }
  function newRoomState(code, roomMode) {
    const name = (authUser && authUser.name) || localStorage.getItem('qj_name') || ('玩家' + Math.floor(Math.random() * 90 + 10));
    const team = roomMode === 'team';
    const members = { 0: { id: clientId, name, lastSeen: Date.now() }, 1: null };
    // 2v2 联棋：座位 0/2 为黑队，1/3 为白队；同队两人交替落子。
    if (team) { members[2] = null; members[3] = null; }
    return {
      code,
      roomMode: team ? 'team' : 'single',
      members,
      config: Object.assign({}, DEFAULT_CONFIG),
      game: null,
      history: [],
      pendingUndo: null
    };
  }
  function roomSeatCount(r) { return r && r.roomMode === 'team' ? 4 : 2; }
  function teamOfSeat(seat) {
    if (seat === 0 || seat === 2) return 0; // 黑队
    if (seat === 1 || seat === 3) return 1; // 白队
    return null;
  }
  function sameTeam(a, b) { return a !== null && b !== null && teamOfSeat(a) === teamOfSeat(b); }
  function seatLabel(seat) { return seat === 0 ? '黑队 1' : seat === 1 ? '白队 1' : seat === 2 ? '黑队 2' : '白队 2'; }
  function allySeatOf(seat) { return seat === 0 ? 2 : seat === 2 ? 0 : seat === 1 ? 3 : 1; }
  function parseRoomRow(row) {
    if (!row) return null;
    const s = typeof row.state === 'string' ? JSON.parse(row.state) : row.state;
    return { state: s, rev: Number(row.rev) };
  }
  function cloudFail(e) {
    const msg = e && (e.message || e.code);
    if (msg) console.warn('[cloud]', msg);
    toast('本机房间同步异常，请刷新页面重试');
  }

  /* ---------------- 登录（名字 + 密码） ---------------- */
  function updateAuthUI() {
    const btn = $('#auth-btn'), rbtn = $('#records-auth-btn');
    if (btn) {
      btn.textContent = authUser ? (authUser.name.slice(0, 8) + ' · 退出') : '登录';
      btn.classList.toggle('signed-in', !!authUser);
    }
    if (rbtn) rbtn.textContent = authUser ? '退出登录' : '登录';
  }
  function loginError(msg) { const el = $('#login-error'); if (el) el.textContent = msg || ''; }
  function passwordHash(name, password) {
    if (!window.crypto || !crypto.subtle) return Promise.reject(new Error('当前浏览器不支持安全登录，请更新浏览器'));
    const key = crypto.subtle.importKey('raw', new TextEncoder().encode(password), 'PBKDF2', false, ['deriveBits']);
    return key.then(k => crypto.subtle.deriveBits({
      name: 'PBKDF2', salt: new TextEncoder().encode('qijian|' + name.toLowerCase()), iterations: 120000, hash: 'SHA-256'
    }, k, 256)).then(bits => Array.from(new Uint8Array(bits)).map(b => b.toString(16).padStart(2, '0')).join(''));
  }
  function newToken() {
    const a = new Uint8Array(24); crypto.getRandomValues(a);
    return Array.from(a).map(b => b.toString(16).padStart(2, '0')).join('');
  }
  // 存储可能被禁用或写满：写失败不能让登录流程卡在弹窗里，登录态照常进内存。
  function persistAuth(u) { authUser = u; try { localStorage.setItem('qj_auth', JSON.stringify(u)); } catch (e) {} updateAuthUI(); }
  async function restoreAuth() {
    try {
      const saved = JSON.parse(localStorage.getItem('qj_auth') || 'null');
      if (saved && saved.token) {
        const { data, error } = await cloud.database.rpc('wzq_me', { p_token: saved.token });
        if (!error && data && data.ok) authUser = { name: data.name, token: saved.token };
        else localStorage.removeItem('qj_auth');
      }
    } catch (e) { /* 暂时离线时保留本地身份，下次进入再校验 */ }
    updateAuthUI();
  }
  async function submitNameLogin() {
    const name = ($('#login-name').value || '').trim();
    const pass = $('#login-pass').value || '';
    if (!/^[\u4e00-\u9fa5A-Za-z0-9_-]{1,16}$/.test(name)) { loginError('名字需为 1–16 位中文、字母、数字、下划线或短横线'); return; }
    if (pass.length < 6) { loginError('密码至少 6 位'); return; }
    loginError('');
    const btn = $('#login-submit'); btn.disabled = true; btn.textContent = '登录中…';
    try {
      const hash = await passwordHash(name, pass);
      const { data, error } = await cloud.database.rpc('wzq_login', { p_name: name, p_hash: hash });
      if (error) throw error;
      if (data && data.ok) {
        persistAuth({ name: data.name, token: data.token });
      } else if (data && data.exists) {
        loginError('名字或密码不正确'); return;
      } else {
        const reg = await cloud.database.rpc('wzq_register', { p_name: name, p_hash: hash, p_token: newToken() });
        if (reg.error) throw reg.error;
        if (!reg.data || !reg.data.ok) { loginError((reg.data && reg.data.error) || '注册失败，请重试'); return; }
        persistAuth({ name: reg.data.name, token: reg.data.token });
      }
      closeModal(); toast(authUser.name + '，登录成功'); loadRecords();
    } catch (e) {
      loginError((e && e.message) || '登录失败，请检查网络后重试');
    } finally {
      if (btn) { btn.disabled = false; btn.textContent = '登录 / 注册'; }
    }
  }
  function openLogin() {
    if (authUser) {
      openModal('已登录', '当前账号：' + esc(authUser.name), [
        { label: '关闭' }, { label: '退出登录', primary: true, onClick: signOut }
      ]);
      return;
    }
    $('#modal-card').innerHTML = '<h3>登录棋间</h3><p>输入一个未被使用的名字和密码即可注册；已注册的名字用密码登录。登录后自动保存战绩；不登录也能正常下棋，只是不留记录。</p>' +
      '<div class="login-panel">' +
      '<div class="login-row"><input class="login-field" id="login-name" placeholder="你的名字（1–16 字）" maxlength="16" autocomplete="username"></div>' +
      '<div class="login-row"><input class="login-field" id="login-pass" type="password" placeholder="密码（至少 6 位）" autocomplete="current-password"></div>' +
      '<div class="login-error" id="login-error"></div>' +
      '<button class="btn btn-primary login-primary" id="login-submit">登录 / 注册</button>' +
      '<div class="login-hint">同名不可重复注册；密码经浏览器加密后传输。</div></div>';
    $('#modal').classList.remove('hidden');
    $('#login-submit').onclick = submitNameLogin;
    $('#login-pass').onkeydown = e => { if (e.key === 'Enter') submitNameLogin(); };
    setTimeout(() => { const el = $('#login-name'); if (el) el.focus(); }, 30);
  }
  function signOut() {
    authUser = null; localStorage.removeItem('qj_auth'); updateAuthUI(); closeModal(); toast('已退出登录');
    if (!$('#view-records').classList.contains('hidden')) loadRecords();
  }

  /* ---------------- 战绩 ---------------- */
  const LOCAL_RECORDS_KEY = 'qj_local_records';
  function recordResultLabel(r) { return r === 'win' ? '胜' : r === 'lose' ? '负' : '和'; }
  function loadLocalRecords() {
    try { localRecords = JSON.parse(localStorage.getItem(LOCAL_RECORDS_KEY) || '[]'); }
    catch { localRecords = []; }
  }
  function saveLocalRecord() {
    // 本地对战与人机对弈都记战绩，但只存本设备，不上传、不计入联机战绩。
    if (!game || game.status !== 'finished') return;
    const isAI = mode === 'ai';
    const key = [mode, isAI ? aiLevel + ':' + aiStyle + ':' + aiHumanColor : '', game.startedAt || '', game.rule, game.moves.length, game.winner, game.endReason || ''].join('|');
    if (key === localRecordKey) return;
    localRecordKey = key;
    // 交换后实际执色会变，战绩必须按当前座位颜色判定胜负。
    const myColor = isAI ? G.colorBySeat(game, humanActor()) : B;
    const result = game.winner === 3 ? 'draw' : (game.winner === myColor ? 'win' : 'lose');
    localRecords.unshift({
      result: result, rule: game.rule, my_color: myColor, moves: game.moves.length,
      code: game.moves.map(m => G.coord(m.x, m.y)).join(''),
      created_at: new Date().toISOString(),
      opponent: isAI ? ('Rapfi ' + AI_LEVELS[aiLevel].rating + ' · ' + AI_STYLES[aiStyle].label) : '本地白方',
      end_reason: game.endReason || '', local: true
    });
    if (localRecords.length > 300) localRecords.length = 300;
    try { localStorage.setItem(LOCAL_RECORDS_KEY, JSON.stringify(localRecords)); } catch {}
  }
  /* ---- 战绩复盘：棋盘 + 逐手坐标 + 一键导入洞察 ---- */
  function recordCode(r) {
    if (!r) return '';
    if (typeof r.code === 'string' && r.code) return r.code;
    if (typeof r.moves_code === 'string' && r.moves_code) return r.moves_code;
    if (typeof r.movesCode === 'string' && r.movesCode) return r.movesCode;
    const d = r.detail;
    if (d && typeof d === 'object') {
      if (typeof d.movesCode === 'string' && d.movesCode) return d.movesCode;
      if (typeof d.moves_code === 'string' && d.moves_code) return d.moves_code;
    }
    return '';
  }
  function recordTimeText(r) {
    const t = new Date(r && r.created_at);
    return isNaN(t.getTime()) ? '' : t.toLocaleString('zh-CN', { month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit' });
  }
  function closeRecordReplay() {
    const modal = $('#replay-modal');
    if (modal) modal.classList.add('hidden');
    if ($('#modal').classList.contains('hidden')) document.body.classList.remove('modal-open');
    replayState = null;
  }
  function replayRender() {
    const st = replayState, modal = $('#replay-modal'), canvas = $('#replay-board');
    if (!st || !canvas || !modal || modal.classList.contains('hidden')) return;
    const total = st.moves.length;
    st.pos = Math.max(0, Math.min(total, Number(st.pos) || 0));
    const s = G.createState(st.rule);
    for (let i = 0; i < st.pos; i++) {
      const mv = st.moves[i], stone = { x: mv.x, y: mv.y, color: i % 2 === 0 ? B : W, n: i + 1 };
      s.moves.push(stone); s.board[mv.y * N + mv.x] = stone.color; s.lastMove = stone;
    }
    if (st.pos === total && st.detail && Array.isArray(st.detail.winLine)) s.winLine = st.detail.winLine;
    drawBoard(canvas, s, { insight: true, hover: null, candidates: [] });
    const posEl = $('#replay-pos');
    if (posEl) posEl.textContent = st.pos + ' / ' + total;
    const list = $('#replay-move-list');
    if (list) {
      list.innerHTML = st.moves.map((mv, i) => '<div class="replay-move' + (i + 1 === st.pos ? ' active' : '') + '" data-replay-ply="' + (i + 1) + '">' +
        '<span class="rm-n">' + (i + 1) + '.</span>' +
        '<span class="rm-stone ' + (i % 2 === 0 ? 'b' : 'w') + '"></span>' +
        '<span class="rm-coord">' + G.coord(mv.x, mv.y) + '</span></div>').join('');
      // 只滚动列表容器内部，不用 scrollIntoView——后者会连带滚动整个页面/弹窗，
      // 把顶部的双方名字、等级分等信息顶出可视区。
      const active = list.querySelector('.replay-move.active');
      if (active) {
        const top = active.offsetTop - list.offsetTop;
        const bottom = top + active.offsetHeight;
        if (top < list.scrollTop) list.scrollTop = Math.max(0, top - 4);
        else if (bottom > list.scrollTop + list.clientHeight) list.scrollTop = bottom - list.clientHeight + 4;
      }
    }
  }
  function bindRecordReplay() {
    const modal = $('#replay-modal');
    if (!modal || modal.dataset.bound) return;
    modal.dataset.bound = '1';
    $('#replay-close').onclick = closeRecordReplay;
    modal.onclick = e => { if (e.target === modal) closeRecordReplay(); };
    $('#replay-first').onclick = () => { if (replayState) { replayState.pos = 0; replayRender(); } };
    $('#replay-prev').onclick = () => { if (replayState) { replayState.pos--; replayRender(); } };
    $('#replay-next').onclick = () => { if (replayState) { replayState.pos++; replayRender(); } };
    $('#replay-last').onclick = () => { if (replayState) { replayState.pos = replayState.moves.length; replayRender(); } };
    const list = $('#replay-move-list');
    if (list) list.addEventListener('click', e => {
      const row = e.target.closest('[data-replay-ply]');
      if (!row || !replayState) return;
      replayState.pos = Number(row.dataset.replayPly);
      replayRender();
    });
    $('#replay-import').onclick = () => {
      const st = replayState;
      if (!st) return;
      const code = st.code, rule = st.rule, count = st.moves.length;
      const libGame = st.detail && st.detail.libGame;
      closeRecordReplay();
      location.hash = '#/insight';
      setTimeout(() => {
        showView('insight'); fillInsightRules(); fillInsightPerformance(); insightEnter();
        const input = $('#insight-input'); if (input) input.value = code;
        const ruleSel = $('#insight-rule');
        if (ruleSel) { ruleSel.value = rule; updateInsightRuleHint(); }
        setInsightGameMeta(libGame ? Object.assign({}, libGame, { code }) : null);
        insightStart();
        toast('已导入 ' + count + ' 手棋谱，开始洞察');
      }, 0);
    };
  }
  function openRecordReplay(r) {
    const code = recordCode(r);
    if (!code) { toast('这局没有保存棋谱代码，只有更新后完成的对局才能复盘'); return; }
    const parsed = parseInsightMoves(code);
    if (!parsed || parsed.error) { toast((parsed && parsed.error) || '这局棋谱代码为空，无法复盘'); return; }
    bindRecordReplay();
    const rule = G.RULE_MAP[r.rule] ? r.rule : 'freestyle';
    replayState = { code, moves: parsed.moves, rule, pos: parsed.moves.length, detail: r.detail || {} };
    const ruleName = G.RULE_MAP[rule] ? G.RULE_MAP[rule].name : rule;
    const meta = $('#replay-meta');
    const tip = $('#replay-tip');
    const libGame = r.detail && r.detail.libGame;
    if (libGame) {
      // 棋谱库导入：完整对局信息固定在复盘上方，不随棋盘导航消失。
      setReplayInfo(libGame, parsed.moves.length);
      setReplayPlayers('');
      if (meta) { meta.textContent = ''; meta.classList.add('hidden'); }
      if (tip) tip.textContent = 'RenjuNet 职业对局 · 点击任一手跳转，或一键导入棋局洞察';
    } else {
      setReplayInfo(null);
      if (meta) { meta.classList.remove('hidden'); meta.textContent = ruleName + ' · ' + recordResultLabel(r.result) + ' · ' + (r.moves || parsed.moves.length) + ' 手 · ' + recordTimeText(r) + (r.local ? ' · 本地对局' : ' · 联机对局'); }
      if (tip) tip.textContent = '点击任一手可直接跳转 · 棋盘显示落子顺序';
      if (r && (r.opponent || r.my_color !== undefined)) {
        const myIsBlack = r.my_color === B;
        setReplayPlayers('<span class="rp-side"><i class="rp-stone ' + (myIsBlack ? 'b' : 'w') + '"></i><b>' + (myIsBlack ? '黑 · 我' : '白 · 我') + '</b></span>' +
          '<span class="rp-vs">对</span>' +
          '<span class="rp-side"><i class="rp-stone ' + (myIsBlack ? 'w' : 'b') + '"></i><b>' + (myIsBlack ? '白' : '黑') + '</b>' + esc(r.opponent || '对手') + '</span>');
      } else {
        setReplayPlayers('');
      }
    }
    $('#replay-modal').classList.remove('hidden');
    document.body.classList.add('modal-open');
    // 打开时从弹窗顶部看起，确保双方名字/等级分等头部信息可见。
    const card = $('#replay-modal .replay-card');
    if (card) card.scrollTop = 0;
    requestAnimationFrame(replayRender);
  }
  function renderRecords(rows) {
    const sum = $('#records-summary'), list = $('#records-list');
    const isLocal = recordsTab === 'local';
    $$('.records-tab').forEach(b => b.classList.toggle('active', b.dataset.tab === recordsTab));
    if (isLocal) loadLocalRecords();
    const data = isLocal ? localRecords : (rows || []);
    renderedRecords = data;

    if (!isLocal && !authUser) {
      sum.innerHTML = '';
      list.innerHTML = '<div class="record-empty">联机记录需要登录后查看。<br><br>' +
        '本地对局记录无需登录，点上方「本地记录」查看。<br><br><button class="btn btn-primary" id="records-empty-login">登录</button></div>';
      $('#records-empty-login').onclick = openLogin;
      return;
    }
    const wins = data.filter(r => r.result === 'win').length;
    const losses = data.filter(r => r.result === 'lose').length;
    const draws = data.filter(r => r.result === 'draw').length;
    // 只统计场次，不计算胜率
    sum.innerHTML = [
      ['总对局', data.length], ['胜', wins], ['负', losses], ['和', draws]
    ].map(([label, value]) => '<div class="record-stat"><b>' + value + '</b><span>' + label + '</span></div>').join('');
    if (!data.length) {
      list.innerHTML = '<div class="record-empty">' + (isLocal
        ? '还没有本地对局记录。完成一局本地对战后，这里会自动保存在本设备（无需登录）。'
        : '还没有联机对局记录。登录后完成一局联机对战，这里会自动保存。') + '</div>';
      return;
    }
    list.innerHTML = data.map((r, i) => {
      const time = recordTimeText(r);
      const rule = G.RULE_MAP[r.rule] ? G.RULE_MAP[r.rule].name : r.rule;
      const color = r.my_color === B ? '执黑' : '执白';
      const reason = r.end_reason ? ' · ' + esc(r.end_reason) : '';
      const hasCode = !!recordCode(r);
      return '<div class="record-row">' +
        '<div class="record-result ' + esc(r.result) + '">' + recordResultLabel(r.result) + '</div>' +
        '<div><b>' + esc(rule) + '</b><div class="record-sub">' + esc(color) + ' · ' + esc(r.moves) + ' 手</div></div>' +
        (isLocal
          ? '<div>本地对战<div class="record-sub">同机双人' + reason + '</div></div>'
          : '<div>对手：' + esc(r.opponent || '—') + '<div class="record-sub">' + esc(r.room_code ? '房间 ' + r.room_code : '—') + '</div></div>') +
        '<div>' + esc(time) + '</div>' +
        '<div class="record-sub">' + (isLocal ? '仅存本设备' : (r.result === 'win' ? '胜局入账' : r.result === 'lose' ? '再接再厉' : '握手言和')) + '</div>' +
        '<button class="record-view" data-replay-index="' + i + '"' + (hasCode ? '' : ' disabled') + '>' + (hasCode ? '查看棋谱' : '无棋谱') + '</button>' +
        '</div>';
    }).join('');
    if (!list.dataset.replayBound) {
      list.dataset.replayBound = '1';
      list.addEventListener('click', e => {
        const btn = e.target.closest('[data-replay-index]');
        if (!btn || btn.disabled) return;
        const r = renderedRecords[Number(btn.dataset.replayIndex)];
        if (r) openRecordReplay(r);
      });
    }
  }
  /* ---------------- 职业棋谱库（RenjuNet 公开对局） ---------------- */
  // 棋手罗马字名 → 中文名（中文搜索/展示用； RenjuNet 原始名以罗马字存储）
  const LIB_T2S = {"樹": "树", "術": "术", "國": "国", "學": "学", "實": "实", "體": "体", "戰": "战", "勝": "胜", "將": "将", "軍": "军", "榮": "荣", "譽": "誉", "豐": "丰", "田": "田", "邊": "边", "澤": "泽", "瀨": "濑", "長": "长", "門": "门", "馬": "马", "鳥": "鸟", "魚": "鱼", "龍": "龙", "鳳": "凤", "龜": "龟", "鶴": "鹤", "靜": "静", "動": "动", "業": "业", "產": "产", "發": "发", "達": "达", "聲": "声", "稱": "称", "號": "号", "統": "统", "經": "经", "濟": "济", "資": "资", "訊": "讯", "無": "无", "與": "与", "這": "这", "個": "个", "們": "们", "來": "来", "時": "时", "對": "对", "開": "开", "關": "关", "問": "问", "題": "题", "現": "现", "際": "际", "會": "会", "員": "员", "館": "馆", "倉": "仓", "偉": "伟", "傑": "杰", "優": "优", "德": "德", "徹": "彻", "憲": "宪", "懿": "懿", "幫": "帮", "廣": "广", "東": "东", "楊": "杨", "樂": "乐", "權": "权", "橫": "横", "橋": "桥", "樺": "桦", "歡": "欢", "歲": "岁", "歷": "历", "親": "亲", "規": "规", "覺": "觉", "覽": "览", "觸": "触", "訂": "订", "計": "计", "訪": "访", "設": "设", "許": "许", "診": "诊", "註": "注", "詞": "词", "試": "试", "詩": "诗", "語": "语", "誠": "诚", "誤": "误", "說": "说", "読": "读", "調": "调", "談": "谈", "請": "请", "諸": "诸", "諾": "诺", "謀": "谋", "謂": "谓", "講": "讲", "謝": "谢", "證": "证", "識": "识", "譯": "译", "議": "议", "護": "护", "讀": "读", "變": "变", "讓": "让", "豊": "丰", "穎": "颖", "稔": "稔", "穩": "稳", "積": "积", "税": "税", "稲": "稻", "紋": "纹", "純": "纯", "紘": "纮", "絵": "绘", "維": "维", "綱": "纲", "綿": "绵", "紅": "红", "紀": "纪", "紹": "绍", "繼": "继", "繆": "缪", "羅": "罗", "義": "义", "羿": "羿", "翰": "翰", "翼": "翼", "耀": "耀", "聖": "圣", "聰": "聪", "肇": "肇", "肖": "肖", "育": "育", "胤": "胤", "騰": "腾", "舘": "馆", "舜": "舜", "航": "航", "艷": "艳", "藝": "艺", "蘇": "苏", "薔": "蔷", "蓮": "莲", "蕭": "萧", "薰": "薰", "藤": "藤", "虞": "虞", "衛": "卫", "衣": "衣", "袁": "袁", "裕": "裕", "褚": "褚", "觀": "观", "角": "角", "解": "解", "言": "言", "詠": "咏", "詣": "诣", "詹": "詹", "谷": "谷", "豈": "岂", "象": "象", "豪": "豪", "豹": "豹", "貴": "贵", "賜": "赐", "賢": "贤", "貝": "贝", "賀": "贺", "貽": "贻", "賺": "赚", "趙": "赵", "超": "超", "越": "越", "跡": "迹", "軒": "轩", "輔": "辅", "輝": "辉", "輪": "轮", "軼": "轶", "辛": "辛", "辰": "辰", "辺": "边", "辻": "辻", "邁": "迈", "迎": "迎", "進": "进", "遠": "远", "迪": "迪", "造": "造", "連": "连", "逸": "逸", "道": "道", "鄧": "邓", "邢": "邢", "那": "那", "邱": "邱", "邵": "邵", "鄒": "邹", "郁": "郁", "郎": "郎", "鄭": "郑", "郝": "郝", "部": "部", "郭": "郭", "都": "都", "釉": "釉", "重": "重", "野": "野", "金": "金", "釘": "钉", "鈞": "钧", "鈴": "铃", "鑒": "鉴", "鍾": "钟", "鎮": "镇", "鑫": "鑫", "欽": "钦", "鈺": "钰", "錢": "钱", "鐵": "铁", "銘": "铭", "銀": "银", "鋒": "锋", "銳": "锐", "錦": "锦", "镒": "镒", "鏑": "镝", "間": "间", "閔": "闵", "閆": "闫", "聞": "闻", "阪": "阪", "陽": "阳", "阿": "阿", "陸": "陆", "陳": "陈", "陶": "陶", "隆": "隆", "隋": "隋", "雋": "隽", "雄": "雄", "雅": "雅", "雨雪": "雨雪", "雯": "雯", "雷": "雷", "震": "震", "霍": "霍", "霏": "霏", "霖": "霖", "霜": "霜", "霞": "霞", "霨": "霨", "霰": "霰", "露": "露", "青": "青", "靖": "靖", "非": "非", "靳": "靳", "韋": "韦", "韓": "韩", "韜": "韬", "頌": "颂", "頔": "颉", "顕": "显", "項": "项", "順": "顺", "顧": "顾", "頗": "颇", "頤": "颐", "颯": "飒", "飛": "飞", "飯": "饭", "饒": "饶", "馗": "馗", "香": "香", "馨": "馨", "馮": "冯", "驥": "骥", "驰": "驰", "駿": "骏", "騫": "骞", "骥": "骥", "高": "高", "魁": "魁", "魏": "魏", "鴻": "鸿", "鷲": "鹫", "鳴": "鸣", "鵬": "鹏", "麟": "麟", "麻": "麻", "黃": "黄", "黎": "黎", "黒": "黑", "黠": "黠", "鼎": "鼎", "齋": "斋", "齊": "齐", "龔": "龚", "亀": "龟", "戸": "户", "沢": "泽", "舗": "铺", "伝": "传", "頼": "赖", "対": "对", "抜": "拔", "圧": "压", "島": "岛", "岡": "冈", "嵐": "岚", "嶋": "岛", "嶽": "岳", "広": "广", "彌": "弥", "获取当前": "获取当前", "並": "并", "丈": "丈", "亚": "亚", "亨": "亨", "亭": "亭", "亮": "亮", "仇": "仇", "介": "介", "仕": "仕", "佶": "佶", "佺": "佺", "侃": "侃", "侯": "侯", "保": "保", "俞": "俞", "信": "信", "俣": "俣", "修": "修", "倩": "倩", "倪": "倪", "健": "健", "偲": "偲", "傅": "傅", "允": "允", "兆": "兆", "先": "先", "光": "光", "克": "克", "全": "全", "兰": "兰", "兴": "兴", "兵": "兵", "其": "其", "典": "典", "内": "内", "再": "再", "军": "军", "冠": "冠", "冬": "冬", "冯": "冯", "冰": "冰", "冲": "冲", "凌": "凌", "凡": "凡", "凤": "凤", "凯": "凯", "刚": "刚", "初": "初", "利": "利", "则": "则", "前": "前", "剑": "剑", "副": "副", "创": "创", "力": "力", "加": "加", "劲": "劲", "劼": "劼", "勇": "勇", "勤": "勤", "勋": "勋", "勳": "勋", "包": "包", "北": "北", "千": "千", "升": "升", "华": "华", "卓": "卓", "协": "协", "博": "博", "卢": "卢", "卫": "卫", "印": "印", "卿": "卿", "厉": "厉", "厚": "厚", "原": "原", "又": "又", "友": "友", "双": "双", "发": "发", "叶": "叶", "司": "司", "吉": "吉", "名": "名", "向": "向", "吕": "吕", "君": "君", "听": "听", "启": "启", "吴": "吴", "吾": "吾", "呈": "呈", "周": "周", "和": "和", "品": "品", "哉": "哉", "响": "响", "哲": "哲", "唐": "唐", "善": "善", "喆": "喆", "喜": "喜", "喻": "喻", "嗣": "嗣", "嘉": "嘉", "国": "国", "园": "园", "土": "土", "圣": "圣", "地": "地", "坂": "坂", "均": "均", "坤": "坤", "埜": "野", "基": "基", "堃": "堃", "堵": "堵", "塚": "冢", "増": "增", "墨": "墨", "士": "士", "夏": "夏", "夕": "夕", "多": "多", "天": "天", "太": "太", "夫": "夫", "奇": "奇", "奈": "奈", "奕": "奕", "奚": "奚", "奥": "奥", "好": "好", "如": "如", "妍": "妍", "妘": "妘", "姚": "姚", "姜": "姜", "姣": "姣", "姿": "姿", "威": "威", "娄": "娄", "娇": "娇", "娜": "娜", "娟": "娟", "婉": "婉", "婕": "婕", "婧": "婧", "婵": "婵", "婷": "婷", "媚": "媚", "媛": "媛", "嫻": "娴", "孔": "孔", "孙": "孙", "孝": "孝", "学": "学", "宁": "宁", "宇": "宇", "安": "安", "宋": "宋", "宏": "宏", "宗": "宗", "定": "定", "宜": "宜", "宝": "宝", "实": "实", "宣": "宣", "宫": "宫", "家": "家", "宸": "宸", "宽": "宽", "寅": "寅", "富": "富", "寛": "宽", "寵": "宠", "寿": "寿", "将": "将", "小": "小", "少": "少", "尚": "尚", "尹": "尹", "尾": "尾", "居": "居", "展": "展", "山": "山", "岑": "岑", "岩": "岩", "岳": "岳", "岸": "岸", "峥": "峥", "峰": "峰", "崇": "崇", "崎": "崎", "崔": "崔", "嵩": "嵩", "巍": "巍", "川": "川", "工": "工", "巧": "巧", "巩": "巩", "巳": "巳", "市": "市", "帅": "帅", "帆": "帆", "师": "师", "希": "希", "平": "平", "幸": "幸", "庄": "庄", "庞": "庞", "庭": "庭", "康": "康", "廖": "廖", "延": "延", "建": "建", "弈": "弈", "弋": "弋", "弘": "弘", "弛": "弛", "张": "张", "弢": "弢", "彤": "彤", "彦": "彦", "彧": "彧", "彩": "彩", "彪": "彪", "彬": "彬", "彭": "彭", "彰": "彰", "影": "影", "征": "征", "徐": "徐", "心": "心", "志": "志", "忠": "忠", "怀": "怀", "思": "思", "怡": "怡", "恂": "恂", "恒": "恒", "恩": "恩", "恺": "恺", "悌": "悌", "悟": "悟", "悠": "悠", "悦": "悦", "惟": "惟", "惠": "惠", "慈": "慈", "慎": "慎", "慧": "慧", "戈": "戈", "成": "成", "戴": "戴", "房": "房", "所": "所", "手": "手", "才": "才", "扬": "扬", "承": "承", "拓": "拓", "择": "择", "振": "振", "挺": "挺", "捷": "捷", "掛": "挂", "政": "政", "敏": "敏", "敬": "敬", "文": "文", "斌": "斌", "斎": "斋", "斗": "斗", "斯": "斯", "新": "新", "方": "方", "施": "施", "日": "日", "旦": "旦", "早": "早", "旭": "旭", "时": "时", "旻": "旻", "昀": "昀", "昂": "昂", "昊": "昊", "昌": "昌", "明": "明", "易": "易", "昕": "昕", "星": "星", "映": "映", "春": "春", "昭": "昭", "昱": "昱", "显": "显", "晃": "晃", "晓": "晓", "晖": "晖", "晗": "晗", "晙": "晙", "晟": "晟", "晨": "晨", "景": "景", "晴": "晴", "智": "智", "畅": "畅", "曦": "曦", "书": "书", "曹": "曹", "曾": "曾", "月": "月", "有": "有", "朋": "朋", "朔": "朔", "朗": "朗", "望": "望", "木": "木", "末": "末", "本": "本", "朱": "朱", "权": "权", "杉": "杉", "李": "李", "村": "村", "杜": "杜", "来": "来", "杨": "杨", "杰": "杰", "松": "松", "林": "林", "枝": "枝", "柏": "柏", "柚": "柚", "查": "查", "柯": "柯", "柱": "柱", "柳": "柳", "柴": "柴", "栋": "栋", "栗": "栗", "校": "校", "栢": "柏", "根": "根", "桐": "桐", "桜": "樱", "桢": "桢", "梁": "梁", "梅": "梅", "梓": "梓", "梦": "梦", "棋": "棋", "森": "森", "楚": "楚", "楠": "楠", "楽": "乐", "榕": "榕", "榛": "榛", "樊": "樊", "樋": "樋", "次": "次", "欣": "欣", "钦": "钦", "歆": "歆", "正": "正", "武": "武", "段": "段", "殷": "殷", "殿": "殿", "毅": "毅", "毓": "毓", "比": "比", "毛": "毛", "民": "民", "水": "水", "永": "永", "汇": "汇", "汉": "汉", "江": "江", "池": "池", "汤": "汤", "汪": "汪", "汰": "汰", "沁": "沁", "沈": "沈", "河": "河", "治": "治", "沼": "沼", "泉": "泉", "泓": "泓", "法": "法", "波": "波", "泰": "泰", "泳": "泳", "泽": "泽", "洁": "洁", "洋": "洋", "津": "津", "洪": "洪", "洲": "洲", "洵": "洵", "浦": "浦", "浩": "浩", "海": "海", "涛": "涛", "润": "润", "涵": "涵", "淋": "淋", "淑": "淑", "淩": "凌", "深": "深", "淳": "淳", "添": "添", "淼": "淼", "清": "清", "渊": "渊", "渡": "渡", "游": "游", "湯": "汤", "源": "源", "溦": "溦", "温": "温", "溱": "溱", "满": "满", "潇": "潇", "潍": "潍", "潘": "潘", "潞": "潞", "潮": "潮", "澄": "澄", "澎": "澎", "滨": "滨", "瀚": "瀚", "炎": "炎", "炜": "炜", "炯": "炯", "炳": "炳", "烨": "烨", "焕": "焕", "焦": "焦", "然": "然", "煜": "煜", "照": "照", "熙": "熙", "熠": "熠", "燁": "烨", "燈": "灯", "燕": "燕", "燚": "燚", "爱": "爱", "爽": "爽", "片": "片", "牧": "牧", "献": "献", "玄": "玄", "玉": "玉", "王": "王", "玮": "玮", "玲": "玲", "珂": "珂", "珅": "珅", "珍": "珍", "珵": "珵", "琇": "琇", "琛": "琛", "琦": "琦", "琪": "琪", "琴": "琴", "琼": "琼", "瑀": "瑀", "瑛": "瑛", "瑜": "瑜", "瑞": "瑞", "瑶": "瑶", "瑾": "瑾", "璇": "璇", "璐": "璐", "璜": "璜", "瓒": "瓒", "生": "生", "申": "申", "男": "男", "甸": "甸", "町": "町", "畑": "畑", "白": "白", "皇": "皇", "皓": "皓", "盈": "盈", "益": "益", "盛": "盛", "直": "直", "相": "相", "真": "真", "睦": "睦", "睿": "睿", "矢": "矢", "知": "知", "石": "石", "砂": "砂", "硕": "硕", "碧": "碧", "磊": "磊", "磨": "磨", "磯": "矶", "礼": "礼", "祁": "祁", "祐": "祐", "祖": "祖", "祝": "祝", "神": "神", "祥": "祥", "祺": "祺", "祿": "禄", "福": "福", "禹": "禹", "禾": "禾", "秀": "秀", "秋": "秋", "科": "科", "程": "程", "穆": "穆", "立": "立", "竞": "竞", "章": "章", "竣": "竣", "竹": "竹", "筱": "筱", "管": "管", "简": "简", "粟": "粟", "纪": "纪", "美": "美", "群": "群", "羽": "羽", "翀": "翀", "翊": "翊", "翟": "翟", "耕": "耕", "耿": "耿", "聂": "聂", "胡": "胡", "至": "至", "致": "致", "舒": "舒", "良": "良", "艳": "艳", "艺": "艺", "艾": "艾", "芝": "芝", "芦": "芦", "芬": "芬", "芳": "芳", "芹": "芹", "苏": "苏", "苗": "苗", "若": "若", "英": "英", "茂": "茂", "范": "范", "荆": "荆", "草": "草", "荒": "荒", "荟": "荟", "荷": "荷", "莎": "莎", "莹": "莹", "菁": "菁", "菅": "菅", "菊": "菊", "萌": "萌", "萍": "萍", "萱": "萱", "葛": "葛", "董": "董", "蒋": "蒋", "蒙": "蒙", "蓁": "蓁", "蓉": "蓉", "蔚": "蔚", "蔡": "蔡", "蔵": "藏", "蕊": "蕊", "薛": "薛", "行": "行", "西": "西", "赵": "赵", "轩": "轩", "邓": "邓", "邹": "邹", "闵": "闵", "闫": "闫", "闻": "闻", "阳": "阳", "陆": "陆", "陈": "陈", "雨": "雨", "雪": "雪", "韦": "韦", "韩": "韩", "顶": "顶", "顺": "顺", "顾": "顾", "颖": "颖", "飞": "飞", "饭": "饭", "马": "马", "骏": "骏", "骞": "骞", "鸿": "鸿", "鸣": "鸣", "鹏": "鹏", "黄": "黄", "黑": "黑", "斋": "斋", "齐": "齐", "龙": "龙", "龚": "龚", "龟": "龟", "户": "户", "铺": "铺", "传": "传", "赖": "赖", "对": "对", "拔": "拔", "压": "压", "岛": "岛", "冈": "冈", "岚": "岚", "弥": "弥", "并": "并", "叹": "叹", "坚": "坚", "头": "头", "审": "审", "宪": "宪", "强": "强", "挂": "挂", "乐": "乐", "荣": "荣", "横": "横", "桥": "桥", "歌": "歌", "禄": "禄", "纹": "纹", "纯": "纯", "维": "维", "纲": "纲", "绵": "绵", "红": "红", "绍": "绍", "经": "经", "继": "继", "罗": "罗", "义": "义", "聪": "聪", "腾": "腾", "莲": "莲", "萧": "萧", "观": "观", "咏": "咏", "诣": "诣", "誉": "誉", "谢": "谢", "议": "议", "岂": "岂", "贵": "贵", "赐": "赐", "贤": "贤", "贺": "贺", "辅": "辅", "辉": "辉", "轮": "轮", "轶": "轶", "边": "边", "迈": "迈", "进": "进", "远": "远", "连": "连", "郑": "郑", "钉": "钉", "钧": "钧", "铃": "铃", "鉴": "鉴", "钟": "钟", "镇": "镇", "钰": "钰", "钱": "钱", "铁": "铁", "铭": "铭", "银": "银", "锋": "锋", "锐": "锐", "锦": "锦", "镝": "镝", "间": "间", "隽": "隽", "韬": "韬", "颂": "颂", "项": "项", "颇": "颇", "颐": "颐", "饶": "饶", "鹤": "鹤", "場": "场", "帯": "带", "帰": "归", "気": "气", "経": "经", "約": "约", "級": "级", "続": "续", "総": "总", "練": "练", "線": "线", "細": "细", "研": "研", "県": "县", "覚": "觉", "視": "视", "証": "证", "評": "评", "変": "变", "鉄": "铁", "関": "关", "隣": "邻", "頭": "头", "顔": "颜", "願": "愿", "類": "类", "験": "验", "髙": "高", "鬥": "斗", "鬼": "鬼"};
  // 繁体/日文汉字 -> 简体，供中文搜索归一化
  const LIB_CN_ALIAS = {
    "A Avots": "阿沃茨",
    "Aivo Oll": "奥尔",
    "Albert Poghosyan": "波戈相",
    "Aldis Reims": "雷姆斯",
    "Aleksandra Bova": "博娃",
    "Aleksandra Zvereva": "兹韦列娃",
    "Alexander Klimashin": "克利马申",
    "Alexander Lisyutin": "利修京",
    "Alexander Mikhailov": "米哈伊洛夫",
    "Alexander Nadtochy": "纳兹托奇",
    "Alexander Nosovsky": "诺索夫斯基",
    "Alexander Pinsky": "平斯基",
    "Alexander Talkovsky": "塔尔科夫斯基",
    "Alexey Ivanov": "伊万诺夫",
    "Anastasiya Sokolova": "索科洛娃",
    "Ando Meritee": "梅里提",
    "Andrey Antonov": "安东诺夫",
    "Andry Purk": "普尔克",
    "Angelina Kozenkova": "科津科娃",
    "Anna Bragina": "布拉金娜",
    "Anna Fokicheva": "福基切娃",
    "Ants Soosõrv": "索瑟夫",
    "Arina Evgrafova": "叶夫格拉福娃",
    "Armen Khurshudjan": "胡尔舒贾恩",
    "Arnis Veidemanis": "韦德马尼斯",
    "Arsen Bakanyan": "巴卡尼扬",
    "Arseniy Sankovsky": "桑科夫斯基",
    "Artem Antsiferov": "安齐费罗夫",
    "Artem Izhmiakov": "伊日米亚科夫",
    "Artem Perfilev": "佩尔菲列夫",
    "Artem Sedunov": "谢杜诺夫",
    "Artem Zolotarev": "佐洛塔廖夫",
    "Artis Gaujens": "高延斯",
    "Artur Gorshenkov": "戈尔申科夫",
    "Bjorn Eriksson": "埃里克松",
    "Cai Ziyang": "蔡子阳",
    "Cao Dong": "曹冬",
    "Cha Seung-hyun": "车胜铉",
    "Chang Yi-Feng": "张逸峰",
    "Chang Yung-Chuan": "张永川",
    "Chen Chao": "陈超",
    "Chen Haoyuan": "陈浩源",
    "Chen Ko-Han": "陈科翰",
    "Chou Huang Yu-Chien": "周皇宇谦",
    "Cui Zhanming": "崔战明",
    "Dai Xiaohan": "戴小涵",
    "Danila Ananyev": "阿纳尼耶夫",
    "Danila Gromov": "格罗莫夫",
    "Darina Nikitina": "尼基京娜",
    "Darina Pleshkova": "普列什科娃",
    "Denis Fedotov": "费多托夫",
    "Denis Kachaev": "卡恰耶夫",
    "Dmitry Epifanov": "叶皮法诺夫",
    "Dmitry Ilyin": "伊林",
    "Dmitry Krasnonosov": "克拉斯诺诺索夫",
    "Dmitry Slepukhin": "斯列普欣",
    "Eduard Voskanyan": "沃斯坎扬",
    "Egor Pavlovskiy": "巴甫洛夫斯基",
    "Ekaterina Repnitsina": "列普尼齐娜",
    "Ekaterina Rumyantseva": "鲁缅采娃",
    "Erko Olumets": "奥卢梅茨",
    "Ester Eggert": "埃格特",
    "Eva Gasanova": "加萨诺娃",
    "Evgeniy Bobkov": "博布科夫",
    "Fukada Ren": "深田莲",
    "Gakumazawa Hideaki": "学泽秀明",
    "Gennady Beloutov": "别洛乌托夫",
    "Georg-Romet Topkin": "托普金",
    "Gleb Kalandarov": "卡拉达罗夫",
    "Gleb Malkov": "马尔科夫",
    "Hasegawa Kazuto": "长谷川一人",
    "Hayakawa Yoshimi": "早川芳美",
    "He Shujun": "何书俊",
    "Heo Jeong-bin": "许正彬",
    "Hou I-Cheng": "侯宜成",
    "Huang Daxing": "黄大兴",
    "Huang Jianguang": "黄建光",
    "Huang Jin-xian": "黄金贤",
    "Iaroslav Rogozinskii": "罗戈津斯基",
    "Igor Sinyov": "西尼奥夫",
    "Iio Yoshihiro": "饭尾义弘",
    "Ilya Gavryshkiv": "加夫里什基夫",
    "Ingvar Sundling": "松德林",
    "Inna Shulgina": "舒尔金娜",
    "Inoue Fumiya": "井上文也",
    "Irene Karlsson": "卡尔松",
    "Ishitani Shin-ichi": "石谷真一",
    "Isobe Taizan": "矶部泰山",
    "Ivan Ivanov": "伊万诺夫",
    "Jan Palmgren": "帕尔姆格伦",
    "Jiao Zhengrui": "焦正瑞",
    "Joachim Gaulitz": "高利茨",
    "Johann Lents": "伦茨",
    "Kamiya Shunsuke": "神谷俊介",
    "Kang Sang-min": "姜相敏",
    "Kang Tingrui": "康廷瑞",
    "Kang Zheming": "康哲明",
    "Kato Daisuke": "加藤大辅",
    "Kawaai Hitoshi": "河合仁",
    "Kawada Miki": "川田美树",
    "Kawamoto Shoma": "川本翔马",
    "Kawamura Norihiko": "川村范彦",
    "Kawano Takahisa": "川野贵久",
    "Kim Byoung-Jun": "金炳俊",
    "Kim Doh-hyoung": "金道亨",
    "Kim Ji-woo": "金智宇",
    "Kim Ra-on": "金罗温",
    "Konstantin Borodin": "博罗金",
    "Konstantin Chingin": "钦金",
    "Konstantin Kazantsev": "卡赞采夫",
    "Konstantin Nikonov": "尼科诺夫",
    "Konstantin Zolotarev": "佐洛塔廖夫",
    "Koyama Jun": "小山纯",
    "Kuga Akio": "久贺昭夫",
    "Kuno Kolk": "科尔克",
    "Lan Zhiren": "蓝志仁",
    "Lee Ho June": "李浩俊",
    "Lee Hyeon": "李铉",
    "Lee Hyeon-woo": "李铉宇",
    "Lee Young-hoon": "李英勋",
    "Li Jiajun": "李佳俊",
    "Li Kun-Ning": "李坤宁",
    "Li Xiaoqing": "李小青",
    "Liang Zhong": "梁中",
    "Liao Junhao": "廖俊豪",
    "Lilia Ivanova": "伊万诺娃",
    "Lin Chiao-Ying": "林巧英",
    "Lin Huang-Yu": "林晃宇",
    "Lin Liu-Min": "林柳敏",
    "Lin Sheng-Min": "林圣敏",
    "Lin Shu-Hsuan": "林书轩",
    "Liu Qin": "刘勤",
    "Lu Hai": "陆海",
    "Lu Yi": "陆毅",
    "Ma Zixuan": "马子轩",
    "Maksim Averin": "阿韦林",
    "Maksim Startsev": "斯塔尔采夫",
    "Mano Yoshihisa": "真野义久",
    "Margarita Ananyeva": "阿纳尼耶娃",
    "Martin Carlsson": "卡尔松",
    "Martin Hõbemägi": "海贝马吉",
    "Maruyama Yasushi": "丸山安",
    "Matvei Letovaltsev": "列托瓦利采夫",
    "Maxim Karasyov": "卡拉肖夫",
    "Maxim Lutsev": "卢采夫",
    "Mei Fan": "梅凡",
    "Meng Jiehuan": "孟洁欢",
    "Michael Unterweger": "翁特韦格",
    "Mihkel Veer": "韦尔",
    "Mikhail Kazarin": "卡扎林",
    "Mikhail Kozhin": "科任",
    "Mikhail Kuleshov": "库列绍夫",
    "Mikhail Sidorov": "西多罗夫",
    "Milana Kazantseva": "卡赞采娃",
    "Miyamoto Syunju": "宫本俊寿",
    "Morishita Hiroyoshi": "森下义吉",
    "Nakamura Shigeru": "中村茂",
    "Nakayama Tomoharu": "中山智晴",
    "Nara Hideki": "奈良秀树",
    "Nataliya Zvezdina": "兹韦兹金娜",
    "Natalya Nikonova": "尼科诺娃",
    "Ni Zhongxing": "倪中星",
    "Nikita Chesnokov": "切斯诺科夫",
    "Nikita Strashnenkov": "斯特拉什年科夫",
    "Nikolai Burtsev": "布尔采夫",
    "Nikolay Alexandrov": "亚历山德罗夫",
    "Nikolay Mikhailov": "米哈伊洛夫",
    "Nishimura Toshio": "西村敏雄",
    "Nishiyama Atsushi": "西山敦",
    "Nishizono Norio": "西园典生",
    "Nonna Salnikova": "萨尔尼科娃",
    "Okabe Hiroshi": "冈部弘",
    "Oleg Bezkrovny": "别兹克罗夫内",
    "Oleg Erin": "叶林",
    "Oleg Fedorkin": "费多尔金",
    "Oleg Kalnitsky": "卡尔尼茨基",
    "Olga Samsonova": "萨姆索诺娃",
    "Ondřej Nykl": "尼克尔",
    "Ono Takayuki": "小野隆之",
    "Oosumi Yuuki": "大隅悠希",
    "Pan Wei": "潘伟",
    "Pavel Makarov": "马卡罗夫",
    "Pavel Noskov": "诺斯科夫",
    "Pavel Salnikov": "萨尔尼科夫",
    "Pavel Varakin": "瓦拉金",
    "Peng Weigang": "彭卫刚",
    "Petter Gardström": "加德斯特罗姆",
    "Polina Kovaleva": "科瓦列娃",
    "Qi Guan": "祁观",
    "Robert Bakanyan": "巴卡尼扬",
    "Sagara Takashi": "相良高",
    "Sato Ryuya": "佐藤龙也",
    "Seo Tae-woong": "徐泰雄",
    "Sergey Artemiev": "阿尔捷米耶夫",
    "Sergey Artemyev": "阿尔捷米耶夫",
    "Sergey Filippov": "菲利波夫",
    "Sergey Kalashnik": "卡拉什尼克",
    "Sergey Smirnov": "斯米尔诺夫",
    "Shimura Hiroki": "志村博树",
    "Stefan Karlsson": "卡尔松",
    "Stepan Peskov": "佩斯科夫",
    "Stepan Potapov": "波塔波夫",
    "Suzuki Yuta": "铃木悠太",
    "Tachi Masaya": "馆正也",
    "Tai Han-Yu": "戴涵宇",
    "Taisiia Goncharova": "贡恰罗娃",
    "Takahashi Hisashi": "高桥久",
    "Takazawa Nagayoshi": "高泽长吉",
    "Tamara Merzlaya": "梅尔兹拉亚",
    "Tang Kai Lam": "邓启林",
    "Tanno Yoshitaka": "丹野义隆",
    "Tauri Purk": "普尔克",
    "Timo Ilu": "伊卢",
    "Tong Chen": "童晨",
    "Tord Andersson": "安德松",
    "Tristan Krabi": "克拉比",
    "Tunnet Taimla": "泰姆拉",
    "V. Zavorotkin": "扎沃罗特金",
    "Valeria Ovcharenko": "奥夫恰连科",
    "Valeria Vereshagina": "韦列夏金娜",
    "Victor Zarubin": "扎鲁宾",
    "Victoria Al": "阿尔",
    "Viktor Balabhai": "巴拉巴伊",
    "Viktor Golosov": "戈洛索夫",
    "Villem Mesila": "梅西拉",
    "Vjacheslav Brover": "布罗韦尔",
    "Vladimir Filinov": "菲利诺夫",
    "Vladimir Sushkov": "苏什科夫",
    "Vsevolod Zubov": "祖博夫",
    "Wai Chan Keong": "韦陈强",
    "Wan Junhong": "万俊宏",
    "Wang Jiaxin": "王佳欣",
    "Wang Junkai": "王俊凯",
    "Wang Qingqing": "王青青",
    "Wu Di": "吴迪",
    "Xia Jianjin": "夏建金",
    "Xiao Yikang": "肖一康",
    "Xu Jiaqi": "徐佳琪",
    "Xu Yepeng": "徐业鹏",
    "Yamaguchi Yusui": "山口悠水",
    "Yamamoto Yasuhiro": "山本泰弘",
    "Yelena Lebedeva": "列别杰娃",
    "Yoda Takesi": "依田武",
    "Yu Ning": "于宁",
    "Yulia Savrasova": "萨夫拉索娃",
    "Yuriy Tarannikov": "塔兰尼科夫",
    "Yury Malikov": "马利科夫",
    "Zhang Jinyu": "张金宇",
    "Zhang Shuo": "张硕",
    "Zhang Xiaojian": "张晓建",
    "Zhang Xinyi": "张欣怡",
    "Zhao Yun": "赵云",
    "Zhong Yuyang": "钟宇阳",
    "Zhou Nan": "周南",
    "Zhu Jianfeng": "朱建锋",
    "Zhuang Yixiang": "庄逸翔",
  };
  function libRuleName(key) { return G.RULE_MAP[key] ? G.RULE_MAP[key].name : (key || '未知'); }
  function libResultText(g) {
    // RenjuNet result 为两位：第 1 位=黑方格(W=Win/B=Loss)，第 2 位=白方格
    const r = String(g.result || '').toUpperCase();
    if (r === 'WB' || r === 'W') return '黑胜';
    if (r === 'BW' || r === 'B') return '白胜';
    if (r === 'D' || r === 'DRAW') return '和棋';
    return '结果未知';
  }
  function libRating(g) {
    const parts = [];
    if (g.blackRating) parts.push('黑 ' + g.blackRating);
    if (g.whiteRating) parts.push('白 ' + g.whiteRating);
    return parts.join(' · ');
  }
  function libMoveCount(code) { return (String(code || '').match(/[a-o]\d{1,2}/gi) || []).length; }
  function libCnName(name, g) {
    // 优先用 RenjuNet 官方 native_name（仅当它是中文），否则回退到手工别名表
    let native = '';
    if (g) {
      if (g.black === name) native = g.blackCn || '';
      if (g.white === name) native = g.whiteCn || '';
    }
    if (/[\u4e00-\u9fff]/.test(native)) return native;
    return LIB_CN_ALIAS[name] || '';
  }
  function libCnNameHtml(name, g) { const cn = libCnName(name, g); return cn ? '<span class="lib-cn">' + esc(cn) + '</span>' : ''; }
  function libSideHtml(name, color, g) {
    const cn = libCnName(name, g);
    return '<span class="lib-side"><i class="lib-stone ' + color + '"></i><span class="lib-color">' + (color === 'b' ? '黑' : '白') + '</span><b>' + esc(name || '—') + '</b>' + (cn ? '<span class="lib-cn">' + esc(cn) + '</span>' : '') + '</span>';
  }
  function setReplayPlayers(html) {
    const el = $('#replay-players');
    if (!el) return;
    if (html) { el.innerHTML = html; el.classList.remove('hidden'); }
    else { el.innerHTML = ''; el.classList.add('hidden'); }
  }
  // 复盘上方的完整对局信息卡：双方姓名、当时等级分、规则、结果、日期、手数、赛事。
  function setReplayInfo(g, moveCount) {
    const el = $('#replay-info');
    if (!el) return;
    if (!g) { el.innerHTML = ''; el.classList.add('hidden'); return; }
    const cell = (label, value) => '<div class="ri-cell"><span class="ri-label">' + label + '</span><span class="ri-val">' + esc(value || '—') + '</span></div>';
    const player = (name, side, rating) => {
      const cn = libCnName(name, g);
      return '<span class="ri-player"><i class="rp-stone ' + side + '"></i><b>' + esc(name || '—') + '</b>' +
        (cn ? '<span class="rp-cn">' + esc(cn) + '</span>' : '') +
        (rating ? '<span class="ri-rating">等级分 ' + esc(rating) + '</span>' : '') + '</span>';
    };
    el.innerHTML =
      '<div class="ri-sides">' + player(g.black, 'b', g.blackRating) + '<span class="ri-vs">对</span>' + player(g.white, 'w', g.whiteRating) + '</div>' +
      cell('对局规则', libRuleName(g.rule)) +
      cell('对局结果', libResultText(g)) +
      cell('对局日期', g.date) +
      cell('总手数', (moveCount || 0) + ' 手') +
      cell('赛事', g.tournamentName || (g.tournamentId ? '#' + g.tournamentId : ''));
    el.classList.remove('hidden');
  }
  function libSideRatingHtml(g, side) {
    if (!g) return '';
    const v = side === 'b' ? g.blackRating : g.whiteRating;
    return v ? '<span class="rp-rating">R ' + esc(v) + '</span>' : '';
  }
  function replayPlayersHtml(blackName, whiteName, g) {
    const bc = libCnName(blackName, g), wc = libCnName(whiteName, g);
    return '<span class="rp-side"><i class="rp-stone b"></i><b>黑</b>' + esc(blackName || '—') + (bc ? '<span class="rp-cn">' + esc(bc) + '</span>' : '') + libSideRatingHtml(g, 'b') + '</span>' +
      '<span class="rp-vs">对</span>' +
      '<span class="rp-side"><i class="rp-stone w"></i><b>白</b>' + esc(whiteName || '—') + (wc ? '<span class="rp-cn">' + esc(wc) + '</span>' : '') + libSideRatingHtml(g, 'w') + '</span>';
  }
  function libS2T(s) { return String(s || '').replace(/[\u4e00-\u9fff]/g, ch => LIB_T2S[ch] || ch); }
  function libNameHit(name, q, g) {
    const k = String(name || '');
    if (k.toLowerCase().includes(q)) return true;
    // 同时匹配官方中文名（归一化简繁）与手工别名表（覆盖旧译名/音译）
    const native = g ? ((g.black === name ? g.blackCn : '') || (g.white === name ? g.whiteCn : '')) : '';
    if (/[\u4e00-\u9fff]/.test(native) && libS2T(native).toLowerCase().includes(q)) return true;
    let cn = LIB_CN_ALIAS[k] || '';
    // RenjuNet XML 的姓名顺序是「名 姓」，旧库/别名表是「姓 名」，反转后再查一次
    if (!cn) { const p = k.split(/\s+/); if (p.length === 2) cn = LIB_CN_ALIAS[p[1] + ' ' + p[0]] || ''; }
    return libS2T(cn).toLowerCase().includes(q);
  }
  function setLibStatusText(text) {
    const src = $('#lib-source');
    if (src) src.textContent = text;
  }
  function stopLibWorker() {
    if (libLoaderWorker) { try { libLoaderWorker.terminate(); } catch (e) {} libLoaderWorker = null; }
  }
  function finishLibraryLoad(lib) {
    if (!lib || !Array.isArray(lib.games) || !lib.games.length) throw new Error('棋谱库数据格式异常');
    renjuLib = lib;
    libLoadPromise = null;
    setLibStatusText('RenjuNet 公开棋谱 · ' + renjuLib.games.length.toLocaleString() + ' 局 · 更新于 ' + String(renjuLib.fetchedAt || '').slice(0, 10));
    fillLibraryFilters(); bindLibraryEvents(); applyLibraryFilter();
  }
  function failLibraryLoad(msg) {
    stopLibWorker();
    libLoadPromise = null;
    const src = $('#lib-source');
    if (src) {
      src.innerHTML = '棋谱库加载失败' + (msg ? '：' + esc(msg) : '') +
        ' · <button type="button" class="lib-retry" id="lib-retry">重试</button>';
      const btn = $('#lib-retry');
      if (btn) btn.onclick = () => { initLibrary(true); };
    }
    const list = $('#lib-list');
    if (list && !list.children.length) {
      list.innerHTML = '<div class="record-empty">棋谱库暂时无法加载，请点击上方「重试」再试一次</div>';
    }
  }
  // Worker 不可用时退回主线程加载（主线程解析 68MB 会停顿一两秒，仅作最后兜底）。
  async function loadLibraryMainFallback(shareCode) {
    const sc = shareCode ? '?sharecode=' + encodeURIComponent(shareCode) : '';
    const urls = [
      'renju-library.json' + sc,
      'https://raw.githubusercontent.com/lks524617/wuziqi-room/main/renju-library.json'
    ];
    let lastErr = null;
    for (let i = 0; i < urls.length; i++) {
      try {
        setLibStatusText(i === 0 ? '正在加载棋谱库…' : '备用线路 · 正在加载棋谱库…');
        const res = await fetch(urls[i], { credentials: 'omit' });
        if (!res.ok) throw new Error('HTTP ' + res.status);
        const json = await res.json();
        if (!json || !Array.isArray(json.games) || !json.games.length) throw new Error('数据格式异常');
        return json;
      } catch (e) { lastErr = e; }
    }
    throw lastErr || new Error('无法加载');
  }
  function initLibrary(force) {
    if (renjuLib) { fillLibraryFilters(); applyLibraryFilter(); return Promise.resolve(); }
    if (libLoadPromise && !force) return libLoadPromise;
    if (force) { stopLibWorker(); libLoadPromise = null; }
    let shareCode = '';
    try { shareCode = new URLSearchParams(location.search).get('sharecode') || ''; } catch (e) {}
    setLibStatusText('正在加载棋谱库…');
    const list = $('#lib-list');
    if (list) list.innerHTML = '';
    libLoadPromise = new Promise(resolve => {
      let settled = false;
      const done = (fn) => { if (settled) return; settled = true; try { fn(); } catch (e) { console.warn('[library]', e); } resolve(); };
      let worker = null;
      try {
        const url = 'library-worker.js?v=1' + (shareCode ? '&sharecode=' + encodeURIComponent(shareCode) : '');
        worker = new Worker(url);
        libLoaderWorker = worker;
      } catch (e) {
        loadLibraryMainFallback(shareCode).then(lib => done(() => finishLibraryLoad(lib)),
          err => done(() => failLibraryLoad((err && err.message) || '加载失败')));
        return;
      }
      let keepWorkerForCache = false;
      worker.onmessage = ev => {
        const d = (ev && ev.data) || {};
        if (d.evt === 'cached') {
          keepWorkerForCache = false;
          stopLibWorker();
          return;
        }
        if (d.evt === 'status') {
          setLibStatusText(d.text || (d.phase === 'cache' ? '正在读取本地缓存…' : '正在加载棋谱库…'));
        } else if (d.evt === 'progress' && d.phase === 'network') {
          const pct = Math.max(0, Math.min(99, Number(d.pct) || 0));
          setLibStatusText((d.source && d.source !== 'site' ? '备用线路 · ' : '') + '正在加载棋谱库… ' + pct + '%');
        } else if (d.evt === 'ready') {
          const readyFromCache = !!d.fromCache || d.source === 'memory';
          done(() => finishLibraryLoad(d.lib));
          if (readyFromCache) stopLibWorker();
          else {
            keepWorkerForCache = true;
            setTimeout(() => { if (keepWorkerForCache) { keepWorkerForCache = false; stopLibWorker(); } }, 15000);
            keepWorkerForCache = true;
          }
        } else if (d.evt === 'error') {
          done(() => failLibraryLoad(d.message || '加载失败'));
        }
      };
      worker.onerror = () => {
        if (settled) return;
        stopLibWorker();
        loadLibraryMainFallback(shareCode).then(lib => done(() => finishLibraryLoad(lib)),
          err => done(() => failLibraryLoad((err && err.message) || '加载失败')));
      };
      worker.postMessage({ cmd: 'load', shareCode: shareCode });
    });
    return libLoadPromise;
  }
  function fillLibraryFilters() {
    const ruleSel = $('#lib-rule');
    if (ruleSel && !ruleSel.dataset.filled) {
      const rules = {};
      renjuLib.games.forEach(g => { if (g.rule) rules[g.rule] = 1; });
      ruleSel.insertAdjacentHTML('beforeend', Object.keys(rules).sort().map(k => '<option value="' + k + '">' + esc(libRuleName(k)) + '</option>').join(''));
      ruleSel.dataset.filled = '1';
    }
    const yearSel = $('#lib-year');
    if (yearSel && !yearSel.dataset.filled) {
      const years = {};
      renjuLib.games.forEach(g => { if (g.date) years[g.date.slice(0, 4)] = 1; });
      yearSel.insertAdjacentHTML('beforeend', Object.keys(years).sort().reverse().map(y => '<option value="' + y + '">' + y + '</option>').join(''));
      yearSel.dataset.filled = '1';
    }
    try { qjEnhanceSelects($('.lib-filters')); } catch (e) {}
  }
  function bindLibraryEvents() {
    const wrap = $('.lib-filters');
    if (wrap && !wrap.dataset.bound) {
      wrap.dataset.bound = '1';
      $('#lib-search').onclick = applyLibraryFilter;
      $('#lib-reset').onclick = () => {
        ['lib-q', 'lib-tournament'].forEach(id => { const el = $('#' + id); if (el) el.value = ''; });
        ['lib-rule', 'lib-rating', 'lib-year'].forEach(id => { const el = $('#' + id); if (el) el.value = ''; });
        applyLibraryFilter();
      };
      ['lib-q', 'lib-tournament'].forEach(id => {
        const el = $('#' + id);
        if (el) el.addEventListener('keydown', e => { if (e.key === 'Enter') applyLibraryFilter(); });
      });
    }
    const more = $('#lib-more');
    if (more && !more.dataset.bound) {
      more.dataset.bound = '1';
      more.onclick = () => { renjuLibLimit += 40; renderLibrary(); };
    }
    const list = $('#lib-list');
    if (list && !list.dataset.bound) {
      list.dataset.bound = '1';
      list.addEventListener('click', e => {
        const btn = e.target.closest('[data-lib-id]');
        if (btn) openLibraryGame(btn.dataset.libId);
      });
    }
  }
  function applyLibraryFilter() {
    if (!renjuLib) return;
    const q = libS2T(($('#lib-q').value || '').trim()).toLowerCase();
    const rule = $('#lib-rule').value;
    const rating = parseInt($('#lib-rating').value, 10) || 0;
    const year = $('#lib-year').value;
    const tour = ($('#lib-tournament').value || '').trim().toLowerCase();
    renjuLibFiltered = renjuLib.games.filter(g => {
      if (q && !(libNameHit(g.black, q, g) || libNameHit(g.white, q, g))) return false;
      if (rule && g.rule !== rule) return false;
      if (rating && (g.blackRating || 0) < rating && (g.whiteRating || 0) < rating) return false;
      if (year && !(g.date || '').startsWith(year)) return false;
      if (tour && !String(g.tournamentId || '').includes(tour) && !(g.url || '').toLowerCase().includes(tour)) return false;
      return true;
    });
    renjuLibLimit = 40;
    renderLibrary();
  }
  function renderLibrary() {
    const stat = $('#lib-stat'), list = $('#lib-list'), moreWrap = $('#lib-more-wrap');
    if (!renjuLib) return;
    if (stat) stat.textContent = '找到 ' + renjuLibFiltered.length + ' 局' + (renjuLibFiltered.length > renjuLibLimit ? '（显示前 ' + Math.min(renjuLibLimit, renjuLibFiltered.length) + ' 局）' : '');
    const shown = renjuLibFiltered.slice(0, renjuLibLimit);
    if (!shown.length) {
      if (list) list.innerHTML = '<div class="record-empty">没有符合条件的棋谱，换个筛选试试</div>';
      if (moreWrap) moreWrap.classList.add('hidden');
      return;
    }
    if (list) list.innerHTML = shown.map(g => {
      const rate = libRating(g);
      return '<div class="lib-row">' +
        '<div class="lib-vs">' + libSideHtml(g.black, 'b', g) + '<span class="lib-x">vs</span>' + libSideHtml(g.white, 'w', g) + '</div>' +
        '<div class="lib-meta">' + esc(libRuleName(g.rule)) + ' · ' + esc(libResultText(g)) + ' · ' + libMoveCount(g.code) + ' 手' + (g.opening ? ' · 开局 ' + esc(String(g.opening).toUpperCase()) : '') + '</div>' +
        '<div class="lib-sub">' + (rate ? esc(rate) + ' · ' : '') + (g.date ? esc(g.date) : '') + (g.tournamentName ? ' · ' + esc(g.tournamentName) : (g.tournamentId ? ' · 赛事 #' + esc(g.tournamentId) : '')) + '</div>' +
        '<button class="lib-view" data-lib-id="' + esc(g.id) + '">复盘分析</button>' +
        '</div>';
    }).join('');
    if (moreWrap) moreWrap.classList.toggle('hidden', renjuLibFiltered.length <= renjuLibLimit);
  }
  function openLibraryGame(id) {
    if (!renjuLib) return;
    const g = renjuLib.games.find(x => x.id === id);
    if (!g) return;
    const code = String(g.code || '').toUpperCase();
    const parsed = parseInsightMoves(code);
    if (!parsed || parsed.error || !parsed.moves) { toast('棋谱解析失败：' + ((parsed && parsed.error) || '空棋谱')); return; }
    const fake = {
      detail: { movesCode: code, winLine: [], libGame: g },
      rule: G.RULE_MAP[g.rule] ? g.rule : 'rif',
      result: 'draw', moves: parsed.moves.length, opponent: g.white || ''
    };
    openRecordReplay(fake);
  }

  async function loadRecords() {
    if ($('#view-records').classList.contains('hidden')) return;
    if (recordsTab === 'local') { renderRecords(); return; }
    renderRecords();
    if (!authUser) return;
    const { data, error } = await cloud.database.rpc('wzq_list_records', { p_token: authUser.token });
    if (error) { toast('战绩加载失败'); if (error.message) console.warn('[records]', error.message); return; }
    if (data && !data.ok) { authUser = null; localStorage.removeItem('qj_auth'); updateAuthUI(); renderRecords(); toast('登录已失效，请重新登录'); return; }
    if (recordsTab === 'online') renderRecords((data && data.records) || []);
  }
  async function saveMatchRecord() {
    // 联机战绩存云端；本地战绩在 saveLocalRecord 中仅存本设备。
    if (mode !== 'room') return;
    if (!authUser || !game || game.status !== 'finished') return;
    let myColor, opponent;
    const isTeam = mode === 'room' && room.roomMode === 'team';
    if (mode === 'room') {
      if (mySeat === null) return;
      myColor = G.colorBySeat(game, mySeat);
      const enemyColor = G.other(myColor);
      if (isTeam) {
        // 联棋记两人名字，避免把队友错记成对手
        opponent = [0, 1, 2, 3].filter(s => G.colorBySeat(game, s) === enemyColor)
          .map(s => room.members[s] ? room.members[s].name : '玩家').join(' / ');
      } else {
        const otherSeat = G.seatByColor(game, enemyColor);
        opponent = room.members[otherSeat] ? room.members[otherSeat].name : '对手';
      }
    } else { myColor = B; opponent = '本地白方'; }
    const key = [room ? room.code : 'local', game.startedAt || '', game.rule, game.moves.length, game.winner, myColor].join('|');
    if (key === lastRecordKey) return;
    if (key === recordPendingKey) return; // 同一局正在保存，避免并发重复写入
    recordPendingKey = key;
    const result = game.winner === 3 ? 'draw' : (game.winner === myColor ? 'win' : 'lose');
    try {
      const { data, error } = await cloud.database.rpc('wzq_add_record', {
        p_token: authUser.token,
        p_rule: game.rule,
        p_opponent: opponent,
        p_my_color: myColor,
        p_result: result,
        p_moves: game.moves.length,
        p_room_code: room ? room.code : null,
        p_detail: {
          winner: game.winner, winLine: game.winLine || [],
          movesCode: game.moves.map(m => G.coord(m.x, m.y)).join(''),
          teamMode: isTeam,
          mySeat: mode === 'room' ? mySeat : null,
          playerNames: mode === 'room' && game.playerNames ? game.playerNames : null,
          teams: isTeam ? {
            black: [0, 2].map(s => room.members[s] ? room.members[s].name : '玩家'),
            white: [1, 3].map(s => room.members[s] ? room.members[s].name : '玩家')
          } : null
        }
      });
      if (error) {
        const n = recordRetries[key] || 0;
        if (n < 2) {
          recordRetries[key] = n + 1;
          toast('战绩保存失败，正在重试…');
          setTimeout(() => { recordPendingKey = ''; saveMatchRecord(); }, 2500 * (n + 1));
        } else {
          lastRecordKey = key; // 放弃自动重试，避免反复提示；不阻断对局体验
          toast('战绩保存失败，请稍后在战绩页刷新重试');
        }
        if (error.message) console.warn('[records]', error.message);
        return;
      }
      if (data && !data.ok) { toast('登录已失效，请重新登录'); return; }
      lastRecordKey = key;
      delete recordRetries[key];
      toast('本局战绩已保存');
    } finally {
      // 失败时清掉在途标记，下一次 updateGameUI/轮询会自然重试。
      if (recordPendingKey === key) recordPendingKey = '';
    }
  }
  async function cloudFetch(code) {
    const { data, error } = await cloud.database.from('rooms').select('state, rev').eq('code', code).maybeSingle();
    if (error) throw error;
    return parseRoomRow(data);
  }
  async function cloudEnsure(code, roomMode) {
    let got = await cloudFetch(code);
    if (got) return got;
    const state = newRoomState(code, roomMode);
    const { data, error } = await cloud.database.from('rooms').insert({ code, rev: 1, state }).select('state, rev');
    if (error) {
      if (error.code === '23505') {
        got = await cloudFetch(code);
        if (got) return got;
      }
      throw error;
    }
    // 异地联机：guest 建连后 insert 会返回 host 的权威副本，必须采用它，
    // 否则 guest 用自己 newRoomState 的本地副本会与 host 分叉（座位/棋谱错乱）。
    // 本机版 insert 返回的也是同一份 {state, rev}，行为不变。
    return (data && data[0]) ? { state: data[0].state, rev: data[0].rev } : { state, rev: 1 };
  }
  // 乐观锁写入：优先用本地已知 rev 直接提交（省一次往返，落子更跟手）；
  // 若 rev 已过期则冲突，回退到「先取最新版本再合并」的完整重试。
  async function cloudSave(mutator, opts) {
    if (!room || !cloudReady) return false;
    opts = opts || {};
    // 快路径：本地副本上执行修改，按已知 rev 条件更新。rev 条件保证不会覆盖他人写入。
    // 注意：这里绝不能顺手写 lastSeen——本地副本里的成员状态可能已经过期，
    //  heartbeat 必须走 fresh 路径，只改自己的 lastSeen，否则会把对方的落子/心跳覆盖掉。
    if (!opts.fresh) {
      const next = JSON.parse(JSON.stringify(room));
      if (mutator(next) === false) { room = next; return false; }
      const rev = roomRev + 1;
      let data = null, error = null;
      // 网络异常必须接住：否则是一次 unhandledrejection，且本地已乐观更新、
      // roomRev 却没前进，pollRoom 会因 rev 不变而一直丢弃远端响应，棋盘与云端永久不一致。
      try {
        ({ data, error } = await cloud.database.from('rooms')
          .update({ state: next, rev, updated_at: new Date().toISOString() })
          .eq('code', room.code).eq('rev', roomRev).select('rev'));
      } catch (e) { error = e; }
      if (!error && data && data.length) {
        room = next; roomRev = rev; mySeat = mySeatInRoom(); return true;
      }
      // rev 冲突或写入失败 → 落入下方完整路径重新对齐
    }
    for (let i = 0; i < 6; i++) {
      let fresh;
      try { fresh = await cloudFetch(room.code); } catch (e) { cloudFail(e); return false; }
      if (!fresh) {
        try { await cloudEnsure(room.code); } catch (e) { cloudFail(e); return false; }
        continue;
      }
      // 基线校验：整份覆盖 draft.game 的修改（落子/悔棋/认输/超时）必须基于同一局面。
      // 冲突期间对方若已落子，再把本地旧快照写回去会静默吃掉对方那一手，
      // 所以这里直接放弃本次写入、对齐到最新状态，让调用方重试。
      if (opts.baseGameKey !== undefined && gameBaseKey(fresh.state.game) !== opts.baseGameKey) {
        adoptRoom(fresh);
        toast('对方刚刚落子，已同步最新局面，请重试'); return false;
      }
      const next = JSON.parse(JSON.stringify(fresh.state));
      if (mutator(next) === false) { room = next; roomRev = fresh.rev; return false; }
      const rev = fresh.rev + 1;
      let data = null, error = null;
      try {
        ({ data, error } = await cloud.database.from('rooms')
          .update({ state: next, rev, updated_at: new Date().toISOString() })
          .eq('code', room.code).eq('rev', fresh.rev).select('rev'));
      } catch (e) { error = e; }
      if (!error && data && data.length) {
        room = next; roomRev = rev; mySeat = mySeatInRoom(); return true;
      }
    }
    // 重试耗尽：本地可能已乐观更新过，必须拉回服务端状态，否则棋盘会停在假局面上。
    try { const fresh = await cloudFetch(room.code); if (fresh) adoptRoom(fresh); } catch (e) {}
    toast('同步冲突，请稍后重试'); return false;
  }
  // 局面基线标识：同一局（startedAt）+ 手数与最后一手，用来判断「对方是否已经走过」。
  function gameBaseKey(g) { return g ? (g.startedAt || 0) + '|' + moveKey(g) : 'none'; }
  function adoptRoom(fresh) {
    room = fresh.state; roomRev = fresh.rev; history = room.history || [];
    knownGameStart = room.game ? room.game.startedAt || 0 : 0;
    mySeat = mySeatInRoom();
    if (mode === 'room' && room.game && !$('#view-game').classList.contains('hidden')) { game = room.game; updateGameUI(); }
  }
  function saveRoom(mutator, opts) { return cloudSave(mutator || (() => true), opts); }
  function moveKey(s) { return s && s.lastMove ? s.moves.length + ':' + s.lastMove.x + ',' + s.lastMove.y : ''; }
  // 自适应轮询：对局进行中且轮到对方时高频拉取（≈350ms），显著降低落子延迟；
  // 等待自己落子时中频（900ms），非对局/后台时低频，兼顾实时性与请求量。
  // 资源点治理：联机轮询是唯一持续扣点的调用源（每 tick 一次云端 SELECT）。
  // 在不牺牲跟手感的前提下整体降频，落子延迟从 ~350ms 放宽到 ~800ms 仍远快于人类反应；
  // 心跳 8s（在线判定 PRESENCE_TTL=45s，留 5 倍以上余量），后台页进一步拉到 6s。
  function pollInterval() {
    if (document.hidden) return 6000;
    if (mode === 'room' && game && game.status === 'playing' && !$('#view-game').classList.contains('hidden')) {
      const actor = actorOf(game);
      const waitingForOther = mySeat === null || actor !== mySeat;
      return waitingForOther ? 800 : 1200;
    }
    return 2000;
  }
  function startPolling() {
    stopPolling();
    const gen = pollGen;
    const tick = async () => {
      if (gen !== pollGen) return;
      try { await pollRoom(); } catch (e) { /* 静默 */ }
      if (gen === pollGen) pollHandle = setTimeout(tick, pollInterval());
    };
    pollHandle = setTimeout(tick, 80);
  }
  function stopPolling() {
    pollGen++;
    if (pollHandle) { clearTimeout(pollHandle); pollHandle = null; }
  }
  async function pollRoom() {
    if (!room || !cloudReady || document.hidden) return;
    try {
      const got = await cloudFetch(room.code);
      // 拉取期间本地可能刚完成落子/心跳写入；旧 rev 的响应必须丢弃，
      // 否则会把已经落下的棋和棋谱重新覆盖成旧局面。
      if (!got || got.rev <= roomRev) return;
      const beforeMoves = room.game ? room.game.moves.length : 0;
      const beforeMembers = JSON.stringify(room.members);
      const beforePending = JSON.stringify({ undo: room.pendingUndo || null, draw: room.pendingDraw || null });
      const prevStart = room.game && room.game.startedAt || 0;
      const newStart = got.state.game && got.state.game.startedAt || 0;
      const newlyStarted = !!newStart && newStart !== prevStart && newStart !== knownGameStart;
      const prevSeat = mySeat;
      room = got.state; roomRev = got.rev; history = room.history || [];
      // 房主可能刚打乱过座位，成员表一换座位号就失效；不重算会让 canAct() 恒假、无法落子。
      mySeat = mySeatInRoom();
      knownGameStart = newStart;
      if (newlyStarted && !$('#view-room').classList.contains('hidden') && room.game) {
        window.history.replaceState(null, '', location.pathname + location.search + '#/game/room/' + room.code);
        enterGameView();
        toast('对局已开始，黑方先行');
        return;
      }
      const membersChanged = JSON.stringify(room.members) !== beforeMembers;
      const pendingChanged = JSON.stringify({ undo: room.pendingUndo || null, draw: room.pendingDraw || null }) !== beforePending;
      if (mode === 'room' && !$('#view-game').classList.contains('hidden')) {
        if (room.game) {
          const changed = JSON.stringify(game) !== JSON.stringify(room.game);
          // 本地计时比云端同步更实时：用当前行棋方的本地读数覆盖云端快照，避免时钟回跳
          let keepColor = null, keepClock = null, keepMove = null;
          if (game && game.timerEnabled && game.status === 'playing') {
            keepColor = G.colorBySeat(game, actorOf(game));
            keepClock = game.clocks[keepColor];
            keepMove = game.moveClocks ? game.moveClocks[keepColor] : null;
          }
          game = room.game;
          if (keepColor !== null && game.timerEnabled) {
            game.clocks[keepColor] = keepClock;
            if (keepMove !== null && game.moveClocks) game.moveClocks[keepColor] = keepMove;
          }
          if (changed) {
            const k = moveKey(game);
            if (game.moves.length > beforeMoves && k !== lastPlayedKey) playStone(game.lastMove && game.lastMove.color);
            lastPlayedKey = k;
            $('#board-overlay').classList.add('hidden');
          }
          if (changed || mySeat !== prevSeat) updateGameUI();
          else if (pendingChanged) renderAction();
          else if (membersChanged) renderPresenceOnly();
        }
      }
      if (!$('#view-room').classList.contains('hidden')) renderRoom();
    } catch (e) { /* 轮询失败静默，下次重试 */ }
  }
  async function enterRoom(code, requestedMode) {
    code = code.toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 8) || code;
    if (!cloudReady) { toast('本机房间未就绪，暂无法对战'); return; }
    let got;
    try { got = await cloudEnsure(code, requestedMode); } catch (e) { cloudFail(e); return; }
    room = got.state; roomRev = got.rev; history = room.history || [];
    knownGameStart = room.game ? room.game.startedAt || 0 : 0;
    mySeat = mySeatInRoom();
    mode = 'room'; game = null;
    $('#board-overlay').classList.add('hidden');
    renderRoom(); startPolling();
  }
  function seatInState(st) {
    if (!st) return null;
    for (let s = 0; s < roomSeatCount(st); s++) {
      if (st.members[s] && st.members[s].id === clientId) return s;
    }
    return null;
  }
  function mySeatInRoom() { return seatInState(room); }

  /* 在线状态：每个客户端顺带写 lastSeen，超过 15 秒未更新视为离线 */
  const PRESENCE_TTL = 45000;
  function memberOnline(m) {
    if (!m) return false;
    if (!m.lastSeen) return true; // 兼容旧房间，没有心跳字段时先按在线显示
    return Date.now() - m.lastSeen < PRESENCE_TTL;
  }
  function presenceLabel(m) {
    if (!m) return '空位';
    return memberOnline(m) ? '在线' : '离线';
  }
  // 自己永远按在线显示；只有对方才需要根据 lastSeen 判断，避免心跳抖动把自己标离线。
  function seatOnline(seat) {
    if (mode !== 'room') return true;
    if (seat === mySeat) return true;
    return memberOnline(room && room.members[seat]);
  }
  function heartbeat(force) {
    if (!room || !cloudReady) return;
    if ($('#view-room').classList.contains('hidden') && $('#view-game').classList.contains('hidden')) return;
    const s = mySeatInRoom();
    if (s === null) return;
    const last = room.members[s] && room.members[s].lastSeen || 0;
    // 资源点治理：心跳写入是 fresh 路径（一次云端读 + 一次写），从 5s 放宽到 8s。
    // PRESENCE_TTL=45s，8s 心跳仍有 5 倍以上余量，不会把在线玩家误判离线。
    if (!force && Date.now() - last < 8000) return;
    // 心跳必须先拉取云端最新状态，再只改自己的 lastSeen。
    // 用本地旧快照直接写会覆盖对手刚落的棋，是联机掉线/棋谱不更新的根因。
    saveRoom(next => {
      // 座位必须按「即将写入的这份状态」算：房主打乱座位后，全局 room 里的成员顺序
      // 可能已经过期，照它取座会把心跳写到别人头上。
      const seat = seatInState(next);
      if (seat === null || !next.members[seat]) return false;
      next.members[seat] = Object.assign({}, next.members[seat], { lastSeen: Date.now() });
    }, { fresh: true }).catch(() => {});
  }
  function refreshPresenceUI() {
    if (!room) return;
    if (!$('#view-room').classList.contains('hidden')) renderRoom();
    else if (!$('#view-game').classList.contains('hidden') && game) renderPresenceOnly();
  }
  function renderRoom() {
    if (!room) return;
    mySeat = mySeatInRoom();
    const active = !!(room.game && room.game.status === 'playing');
    const finished = !!(room.game && room.game.status === 'finished');
    // 对手可能通过心跳写入先拿到新局状态（此时 rev 已被更新，pollRoom 不会再触发），
    // 所以只要房间页看到一个新的 startedAt，就直接把已入座玩家带进对局页。
    if (active && room.game.startedAt && room.game.startedAt !== knownGameStart && mySeat !== null) {
      knownGameStart = room.game.startedAt;
      setTimeout(() => {
        if ($('#view-room').classList.contains('hidden') || !room || !room.game) return;
        window.history.replaceState(null, '', location.pathname + location.search + '#/game/room/' + room.code);
        enterGameView();
        toast('对局已开始，黑方先行');
      }, 0);
      return;
    }
    $('#room-code-display').textContent = room.code;
    const seats = roomSeatCount(room), isTeam = room.roomMode === 'team';
    $('#room-mode-badge').textContent = isTeam ? '双人联棋 2v2' : '单人对弈 1v1';
    $('#room-mode-tip').textContent = isTeam ? '同队两人交替落子 · 队友共享棋色与计时' : '两人轮流落子';
    [2, 3].forEach(s => $('#seat-' + s).classList.toggle('hidden', !isTeam));
    $$('.team-label').forEach(el => el.classList.toggle('hidden', !isTeam));
    const seated = Array.from({ length: seats }, (_, s) => s);
    $('#room-member-count').textContent = seated.filter(s => !!room.members[s] && seatOnline(s)).length;
    seated.forEach(s => {
      const card = $('#seat-' + s), m = room.members[s];
      const online = seatOnline(s);
      card.classList.toggle('occupied', !!m); card.classList.toggle('mine', mySeat === s);
      card.classList.toggle('offline', !!m && !online);
      card.classList.toggle('ally', isTeam && mySeat !== null && sameTeam(mySeat, s));
      card.querySelector('.seat-avatar').textContent = m ? (m.name || '玩').slice(0, 1) : String(s + 1);
      card.querySelector('.seat-info b').textContent = m ? m.name : '玩家 ' + (s + 1);
      card.querySelector('.seat-info span').textContent = m
        ? (s === 0 ? '房主 · ' : '') + (isTeam ? seatLabel(s) + ' · ' : '') + (mySeat === s ? '（我） · ' : '') + (online ? '在线' : '离线')
        : (isTeam ? seatLabel(s) + ' · 等待加入' : '等待加入');
      const btn = card.querySelector('.seat-btn');
      btn.textContent = mySeat === s ? '改名' : (m ? (active ? '对局中' : '已入座') : '加入');
      btn.disabled = !!m && mySeat !== s;
    });
    const allSeated = seated.every(s => !!room.members[s]);
    const readyText = isTeam ? '四人已就位 · 等待房主开始' : '双方已就位 · 等待房主开始';
    if (mySeat === null) $('#room-status').textContent = allSeated && !active && !finished
      ? readyText : '选择座位加入游戏，也可仅观战';
    else if (active) $('#room-status').textContent = '对局进行中 · ' + (mySeat === 0 ? '你是房主' : '你已入座');
    else if (finished) $('#room-status').textContent = '上一局已结束 · 可改规则后开下一局';
    else if (allSeated) $('#room-status').textContent = readyText;
    else $('#room-status').textContent = isTeam ? '已入座，等待其他玩家加入（满 4 人开始）' : '已入座，等待对方加入';
    $('#my-identity').textContent = mySeat === null ? '当前身份：观战者' : '当前身份：' + room.members[mySeat].name + ' · ' +
      (mySeat === 0 ? '房主 / ' + (isTeam ? '黑队先手' : '先手') : isTeam ? seatLabel(mySeat) : '后手');
    const canStart = allSeated && mySeat === 0 && !active;
    $('#room-start').disabled = !canStart;
    $('#room-start').textContent = finished ? '开始下一局' : '开始游戏';
    $('#room-shuffle').disabled = !canStart;
    $('#room-shuffle').textContent = isTeam ? (finished ? '队内换位再开' : '队内换位并开始') : (finished ? '打乱再开' : '打乱座位并开始');
    $('#room-continue').hidden = !room.game;
    $('#room-continue').textContent = finished ? '查看上一局' : (active ? (mySeat === null ? '观战对局' : '进入对局') : '继续对局');
    $('#room-leave').hidden = mySeat === null;

    // 对局进行时锁定配置，避免中途换规则导致双方理解不一致；结束后解锁下一局配置。
    const cfgLocked = active || mySeat !== 0;
    $$('.rule-opt').forEach(b => { b.disabled = cfgLocked; b.classList.toggle('active', b.dataset.rule === (room.config || DEFAULT_CONFIG).rule); });
    const tsw = $('#room-timer-switch'); tsw.disabled = cfgLocked;
    $$('#time-mode-row button').forEach(b => b.disabled = cfgLocked);
    $$('#game-time-quick button').forEach(b => b.disabled = cfgLocked);
    $$('#move-time-quick button').forEach(b => b.disabled = cfgLocked);
    $$('#increment-time-quick button').forEach(b => b.disabled = cfgLocked);
    ['#game-minutes', '#move-minutes', '#increment-sec'].forEach(id => { $(id).disabled = cfgLocked; });
    $('#room-config-role').textContent = mySeat === 0 ? '房主可修改' : '仅房主可修改';
    $('#room-config-hint').textContent = active
      ? '对局进行中，规则与计时已锁定；本局结束后可修改并开下一局。'
      : (finished ? '上一局已结束：在此修改规则/计时，再点「开始下一局」。' : '房主可修改本局规则与计时；' + (isTeam ? '四人入座后开始。' : '双方入座后开始。'));

    const cfg = room.config || DEFAULT_CONFIG;
    tsw.classList.toggle('on', !!cfg.timerEnabled); tsw.setAttribute('aria-checked', String(!!cfg.timerEnabled));
    $('#timer-options').classList.toggle('hidden', !cfg.timerEnabled);
    const mode = cfg.timeMode === 'increment' ? 'increment' : 'cumulative';
    $$('#time-mode-row button').forEach(b => b.classList.toggle('active', b.dataset.mode === mode));
    $('#cumulative-options').classList.toggle('hidden', mode !== 'cumulative');
    $('#increment-options').classList.toggle('hidden', mode !== 'increment');
    const gm = Number(cfg.gameMinutes) > 0 ? Number(cfg.gameMinutes) : 10;
    let mm;
    if (cfg.moveMinutes === 0 || cfg.moveMinutes === '0') mm = 0;
    else if (Number(cfg.moveMinutes) > 0) mm = Number(cfg.moveMinutes);
    else mm = Number(cfg.timerSeconds) > 0 ? Number(cfg.timerSeconds) / 60 : 2;
    const inc = Number(cfg.incrementSec) > 0 ? Number(cfg.incrementSec) : 5;
    if (document.activeElement !== $('#game-minutes')) $('#game-minutes').value = gm;
    if (document.activeElement !== $('#move-minutes')) $('#move-minutes').value = mm;
    if (document.activeElement !== $('#increment-sec')) $('#increment-sec').value = inc;
    $$('#game-time-quick button').forEach(b => b.classList.toggle('active', Number(b.dataset.min) === gm));
    $$('#move-time-quick button').forEach(b => b.classList.toggle('active', Number(b.dataset.min) === mm));
    $$('#increment-time-quick button').forEach(b => b.classList.toggle('active', Number(b.dataset.sec) === inc));
    $('#time-hint').textContent = mode === 'increment'
      ? '加秒制：每方基础时间独立倒计时，每走一步系统自动把加秒补回该方时钟；无步时限制，基础时间用完即判负。'
      : '包干制：轮到谁走谁计时，局时累计、步时每步刷新，任一用完即判负；步时可选「无限」只计局时。';
    $('#game-time-label').textContent = mode === 'increment' ? '每方基础时间' : '每方总时间';
    $$('.rule-opt').forEach(b => b.classList.toggle('active', b.dataset.rule === cfg.rule));
  }
  function renderRoomOptions() {
    const html = g => G.RULES.filter(r => r.group === g).map(r => '<button class="rule-opt" data-rule="' + r.key + '">' + r.name + '</button>').join('');
    $('#room-rules-free').innerHTML = html('free'); $('#room-rules-renju').innerHTML = html('renju');
    $$('.rule-opt').forEach(b => b.onclick = async () => {
      if (!room || mySeat !== 0) { toast('仅房主可修改本局配置'); return; }
      if (room.game && room.game.status === 'playing') { toast('对局进行中，规则已锁定；结束后可修改'); renderRoom(); return; }
      const rule = b.dataset.rule;
      if ((room.config || DEFAULT_CONFIG).rule === rule) return;
      $$('.rule-opt').forEach(x => x.classList.toggle('active', x.dataset.rule === rule));
      playTap();
      const ok = await saveRoom(draft => { draft.config.rule = rule; });
      if (!ok) toast('规则修改失败，请重试');
      renderRoom();
    });
  }
  // 对局页使用独立 hash（#/game/room/CODE），这样左上角和底部返回键
  // 指向的 #/room/CODE 与当前地址不同，hashchange 才会真正触发。
  async function openRoomGame(code) {
    code = code.toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 8) || code;
    if (!cloudReady) { toast('本机房间未就绪，暂无法对战'); location.replace('#/room/' + code); return; }
    if (!room || room.code !== code) {
      try {
        const got = await cloudEnsure(code);
        room = got.state; roomRev = got.rev; history = room.history || [];
        knownGameStart = room.game ? room.game.startedAt || 0 : 0;
        mySeat = mySeatInRoom();
      } catch (e) { cloudFail(e); return; }
    }
    // 从首页/其他页返回对局时轮询可能已被停掉，这里无条件恢复。
    startPolling();
    if (!room.game) { toast('本房间还没有开始对局'); location.replace('#/room/' + code); return; }
    enterGameView();
  }
  function enterGameView() {
    mode = 'room'; game = room.game; history = room.history || []; pendingCandidates = [];
    // 进对局页前按当前成员表重算座位：房主「打乱座位并开始」会换掉成员顺序，
    // 沿用旧座位号会让客人整局都无法落子。
    mySeat = mySeatInRoom();
    knownGameStart = game && game.startedAt || 0;
    lastPlayedKey = moveKey(game);
    $('#game-subtitle').textContent = '房间 ' + room.code + (room.roomMode === 'team' ? ' · 双人联棋 2v2' : '');
    $('#game-back').href = '#/room/' + room.code;
    $('#board-overlay').classList.add('hidden');
    showView('game'); updateGameUI(); startTimer();
  }
  async function startRoomGame(shuffle) {
    if (!room || mySeat !== 0) return;
    const cfg = room.config;
    const isTeam = room.roomMode === 'team';
    const count = isTeam ? 4 : 2;
    const nextGame = G.createState(cfg.rule, Object.assign({ firstSeat: 0, secondSeat: 1, timerEnabled: cfg.timerEnabled, seatCount: count }, gameTimeOpts(cfg)));
    nextGame.startedAt = Date.now();
    nextGame.roomMode = isTeam ? 'team' : 'single';
    const ok = await saveRoom(draft => {
      if (shuffle) {
        // 联棋只在同一队内换位，避免打乱黑/白队座位映射
        if (isTeam) {
          if (Math.random() < .5) { const m = draft.members[0]; draft.members[0] = draft.members[2]; draft.members[2] = m; }
          if (Math.random() < .5) { const m = draft.members[1]; draft.members[1] = draft.members[3]; draft.members[3] = m; }
        } else if (Math.random() < .5) { const m = draft.members[0]; draft.members[0] = draft.members[1]; draft.members[1] = m; }
      }
      nextGame.playerNames = {};
      for (let s = 0; s < count; s++) nextGame.playerNames[s] = draft.members[s] ? draft.members[s].name : '玩家 ' + (s + 1);
      draft.game = nextGame; draft.history = []; draft.pendingUndo = null; draft.pendingDraw = null;
    });
    if (!ok) return;
    knownGameStart = nextGame.startedAt;
    history = []; lastRecordKey = '';
    window.history.replaceState(null, '', location.pathname + location.search + '#/game/room/' + room.code);
    enterGameView();
    toast(room.roomMode === 'team' ? '联棋开始，黑队先手' : '对局开始，黑方先行');
  }

  /* ---------------- 对局控制 ---------------- */
  function actorOf(s) {
    const step = G.currentStep(s);
    if (!step) return G.seatByColor(s, s.turn);
    if (step.t === 'move') return step.actorByRole ? (step.actorByRole === 'first' ? s.firstSeat : s.secondSeat) : G.seatByColor(s, step.color);
    return G.stepChooser(s, step);
  }
  function myActor() { return mode === 'ai' ? humanActor() : (mode === 'local' ? actorOf(game) : mySeat); }
  function canAct() {
    if (!game || game.status !== 'playing') return false;
    if (mode === 'ai') return !aiThinking && actorOf(game) === humanActor();
    return mode === 'local' || mySeat === actorOf(game);
  }
  function colorName(c) { return c === B ? '黑方' : '白方'; }
  function memberName(seat) {
    if (mode === 'local') return colorName(seat === 0 ? B : W);
    if (room && room.members[seat] && room.members[seat].name) return room.members[seat].name;
    if (game && game.playerNames && game.playerNames[seat]) return game.playerNames[seat];
    return '玩家 ' + (seat + 1);
  }

  function statusText(s) {
    if (s.status === 'finished') {
      if (s.winner === 3) return s.endReason === '协商和棋' ? '和棋 · 双方同意' : '和棋 · 棋盘已满';
      if (s.endReason) return colorName(s.winner) + '胜 · ' + colorName(G.other(s.winner)) + s.endReason;
      return colorName(s.winner) + '胜 · 五子连珠';
    }
    const step = G.currentStep(s);
    if (step) {
      const chooser = mode === 'local' ? actorOf(s) : G.stepChooser(s, step);
      const who = step.t === 'move' ? colorName(step.color) : (chooser === null ? '' : memberName(chooser));
      return (who ? who + '：' : '') + step.label;
    }
    if (mode === 'ai') return colorName(s.turn) + '落子 · ' + (G.seatByColor(s, s.turn) === humanActor() ? '你' : 'Rapfi');
    const seat = G.seatByColor(s, s.turn);
    return colorName(s.turn) + '落子 · ' + memberName(seat);
  }

  function updateGameUI() {
    if (!game) return;
    // 交换会改变座位执色；人机面板的“你 / Rapfi”必须按当前执色显示，
    // 不能沿用开局时选定的 aiHumanColor，否则交换后会误以为 AI 卡住。
    const humanColorNow = mode === 'ai' ? G.colorBySeat(game, humanActor()) : aiHumanColor;
    const r = G.RULE_MAP[game.rule];
    $('#game-rule-badge').textContent = r.name;
    const sel = $('#local-rule-select');
    // 本地对战已有规则下拉，隐藏徽标避免同一规则名出现两次。
    $('#game-rule-badge').classList.toggle('hidden', mode === 'local');
    sel.classList.toggle('hidden', mode !== 'local');
    if (mode === 'local' && sel.value !== game.rule) sel.value = game.rule;
    const ltBtn = $('#btn-local-timer');
    if (ltBtn) {
      ltBtn.classList.toggle('hidden', mode !== 'local');
      const lcfg = getLocalTimerConfig();
      ltBtn.textContent = lcfg.timerEnabled ? '计时 ' + (lcfg.gameMinutes || 10) + '分' : '计时';
    }
    const actorSeat = actorOf(game), actorColor = G.colorBySeat(game, actorSeat);
    let st = statusText(game);
    if (mode === 'room' && game.status === 'playing' && actorSeat !== null && actorSeat !== mySeat && !seatOnline(actorSeat)) st += ' · ' + memberName(actorSeat) + ' 离线，等待重连';
    const stepNow = G.currentStep(game);
    if (mode === 'ai' && game.status === 'playing' && stepNow && stepNow.t === 'move' && actorSeat === humanActor()) {
      st += ' · 你执' + colorName(humanColorNow) + '，请落子';
    }
    $('#board-status').textContent = st;
    const spectator = mode === 'room' && mySeat === null;
    ['#btn-undo', '#btn-draw', '#btn-resign', '#btn-restart'].forEach(id => { const el = $(id); if (el) el.disabled = spectator; });
    [B, W].forEach(c => {
      const card = $(c === B ? '#player-top' : '#player-white');
      if (!card) return;
      const seat = G.seatByColor(game, c);
      const member = mode === 'room' && room ? room.members[seat] : null;
      const online = seatOnline(seat);
      card.classList.toggle('active', game.status === 'playing' && actorColor === c);
      card.classList.toggle('offline', !online);
      card.classList.toggle('is-timed', !!game.timerEnabled);
      const isAI = mode === 'ai', isHumanSide = c === humanColorNow;
      const who = isAI ? (isHumanSide ? '你' : 'Rapfi') : (c === B ? '黑方' : '白方');
      const pill = isAI ? (isHumanSide ? '玩家' : '引擎') : (mode === 'room' ? memberName(seat) : '思考中');
      // 昵称来自房间成员，可由他人写入，必须转义后再拼 HTML。
      card.querySelector('.player-name').innerHTML = esc(who) + ' <span class="turn-pill">' + esc(pill) + '</span><span class="player-nick"></span>';
      const nickEl = card.querySelector('.player-nick');
      if (nickEl) nickEl.textContent = isAI ? (isHumanSide ? '' : AI_LEVELS[aiLevel].rating + ' · ' + AI_STYLES[aiStyle].label) : (mode === 'room' ? (memberName(seat) || '') : '');
      const isTeam = mode === 'room' && room.roomMode === 'team';
      let sub;
      if (isTeam) {
        const ally = allySeatOf(seat);
        sub = (c === B ? '黑队' : '白队') + ' · 队友 ' + memberName(ally) + (seatOnline(ally) ? '' : '（离线）') + ' · ' + (online ? '在线' : '离线');
      } else if (mode === 'ai') {
        sub = (c === B ? '先手' : '后手') + ' · ' + (isHumanSide ? '你' : 'Rapfi ' + AI_LEVELS[aiLevel].rating + ' · ' + AI_STYLES[aiStyle].label);
      } else {
        sub = (c === B ? '先手' : '后手') + ' · ' + (mode === 'room' ? (seat === 0 ? '玩家 1' : '玩家 2') + ' · ' + (online ? '在线' : '离线') : (c === B ? 'BLACK' : 'WHITE'));
      }
      card.querySelector('.player-sub').textContent = sub;
      card.classList.toggle('is-team', isTeam);
      const total = game.gameSeconds || 600, left = game.clocks[c] || 0;
      card.querySelector('.clock-time').textContent = game.timerEnabled ? fmtTime(left) : '--:--';
      const mvEl = card.querySelector('.clock-move');
      if (mvEl) mvEl.textContent = clockSubText(game, c);
      card.querySelector('.progress').style.strokeDashoffset = String(106.8 * (1 - Math.max(0, Math.min(1, left / total))));
    });
    renderAction(); renderMoves(); redraw();
    if (game.status === 'finished') showResult();
  }

  // 仅刷新在线标记，不重建操作区，避免每隔几秒把用户正在输入的内容冲掉。
  function renderPresenceOnly() {
    if (!game) return;
    const actorSeat = actorOf(game);
    let st = statusText(game);
    if (mode === 'room' && game.status === 'playing' && actorSeat !== null && actorSeat !== mySeat && !seatOnline(actorSeat)) st += ' · ' + memberName(actorSeat) + ' 离线，等待重连';
    $('#board-status').textContent = st;
    [B, W].forEach(c => {
      const card = $(c === B ? '#player-top' : '#player-white');
      if (!card) return;
      const seat = G.seatByColor(game, c);
      const online = seatOnline(seat);
      const isTeam = mode === 'room' && room.roomMode === 'team';
      card.classList.toggle('offline', !online);
      card.classList.toggle('is-timed', !!game.timerEnabled);
      const nickEl = card.querySelector('.player-nick');
      if (nickEl) nickEl.textContent = mode === 'room' ? (memberName(seat) || '') : '';
      if (isTeam) {
        const ally = allySeatOf(seat);
        card.querySelector('.player-sub').textContent = (c === B ? '黑队' : '白队') + ' · 队友 ' + memberName(ally) + (seatOnline(ally) ? '' : '（离线）') + ' · ' + (online ? '在线' : '离线');
      } else {
        card.querySelector('.player-sub').textContent = (c === B ? '先手' : '后手') + ' · ' +
          (mode === 'room' ? (seat === 0 ? '玩家 1' : '玩家 2') + ' · ' + (online ? '在线' : '离线') : (c === B ? 'BLACK' : 'WHITE'));
      }
    });
  }

  function renderAction() {
    const box = $('#action-body'), title = $('#action-title'), desc = $('#action-desc');
    const actorSeat = actorOf(game);
    const waitName = mode === 'room' && actorSeat !== null ? memberName(actorSeat) : '对方';
    box.innerHTML = ''; title.textContent = '准备落子'; desc.textContent = '当前轮到 ' + colorName(game.turn);
    if (game.status === 'finished') { title.textContent = '对局结束'; desc.textContent = statusText(game); return; }
    if (mode === 'room' && room.pendingUndo) {
      if (sameTeam(room.pendingUndo.by, mySeat)) {
        title.textContent = '悔棋请求'; desc.textContent = '已向对方队伍发送悔棋请求，等待回应…';
        // 对方可能已离线，必须允许请求方撤回，否则操作区永久卡死。
        box.innerHTML = '<button class="btn btn-secondary" id="undo-cancel">撤回请求</button>';
        $('#undo-cancel').onclick = async () => {
          const ok = await saveRoom(draft => { if (draft.pendingUndo && draft.pendingUndo.by === mySeat) draft.pendingUndo = null; });
          if (ok) { toast('已撤回悔棋请求'); playTap(); }
          else toast('撤回失败，请重试');
          updateGameUI();
        };
        return;
      } else if (mySeat !== null) {
        title.textContent = '对方队伍请求悔棋'; desc.textContent = '是否撤回上一手棋？';
        box.innerHTML = '<button class="btn btn-primary" id="undo-agree">同意悔棋</button><button class="btn btn-secondary" id="undo-deny">拒绝</button>';
        $('#undo-agree').onclick = () => { doUndo(true); playTap(); };
        $('#undo-deny').onclick = async () => {
          const ok = await saveRoom(draft => { draft.pendingUndo = null; });
          toast(ok ? '已拒绝悔棋' : '操作失败，请重试');
          updateGameUI();
        };
        return;
      } else {
        // 观战者无权同意或拒绝，只展示状态，避免替对局玩家做决定。
        title.textContent = '悔棋请求中'; desc.textContent = '对方正在请求悔棋，等待对局玩家回应…';
        return;
      }
    }
    if (mode === 'room' && room.pendingDraw) {
      if (sameTeam(room.pendingDraw.by, mySeat)) {
        title.textContent = '提和请求'; desc.textContent = '已向对方队伍提出和棋，等待回应…';
        box.innerHTML = '<button class="btn btn-secondary" id="draw-cancel">撤回请求</button>';
        $('#draw-cancel').onclick = async () => {
          const ok = await saveRoom(draft => { if (draft.pendingDraw && draft.pendingDraw.by === mySeat) draft.pendingDraw = null; });
          if (ok) { toast('已撤回提和请求'); playTap(); }
          else toast('撤回失败，请重试');
          updateGameUI();
        };
        return;
      } else if (mySeat !== null) {
        title.textContent = '对方队伍请求和棋'; desc.textContent = '对方提议本局作和，是否同意？';
        box.innerHTML = '<button class="btn btn-primary" id="draw-agree">同意和棋</button><button class="btn btn-secondary" id="draw-deny">拒绝</button>';
        $('#draw-agree').onclick = () => { doDraw(true); playTap(); };
        $('#draw-deny').onclick = async () => {
          const ok = await saveRoom(draft => { draft.pendingDraw = null; });
          toast(ok ? '已拒绝和棋' : '操作失败，请重试');
          updateGameUI();
        };
        return;
      } else {
        title.textContent = '和棋请求中'; desc.textContent = '对方正在提议和棋，等待对局玩家回应…';
        return;
      }
    }
    const step = G.currentStep(game);
    if (!step) {
      if (mode === 'ai' && G.seatByColor(game, game.turn) !== humanActor()) {
        title.textContent = aiThinking ? '引擎思考中' : '引擎即将落子';
        desc.textContent = 'Rapfi 正在推演最佳着法，请稍候…';
        return;
      }
      title.textContent = '轮到 ' + colorName(game.turn);
      desc.textContent = mode === 'local' ? '双方共用同一棋盘，请在棋盘上落子。'
        : (mode === 'ai' ? '请在棋盘上落子。' : (canAct() ? '请在棋盘上落子。' : (seatOnline(actorSeat) ? '等待 ' + waitName + ' 落子…' : waitName + ' 当前离线，可稍等或返回房间。')));
      return;
    }
    title.textContent = step.label;
    desc.textContent = mode === 'local' ? '按规则完成当前步骤'
      : (canAct() ? '由你完成当前步骤' : (seatOnline(actorSeat) ? '等待 ' + waitName + ' 操作…' : waitName + ' 当前离线，可稍等或返回房间。'));
    if (mode === 'room' && mySeat !== actorSeat) { desc.textContent = '等待 ' + waitName + ' 操作…'; return; }

    if (step.t === 'swap') {
      box.innerHTML = '<button class="btn btn-secondary" id="act-no">不交换，继续对局</button><button class="btn btn-primary" id="act-yes">交换黑白</button>';
      $('#act-no').onclick = () => applyDecision({ swap: false }); $('#act-yes').onclick = () => applyDecision({ swap: true });
    } else if (step.t === 'chooseColor') {
      box.innerHTML = '<button class="btn btn-secondary" id="act-white">执白</button><button class="btn btn-primary" id="act-black">执黑</button>';
      $('#act-black').onclick = () => applyDecision({ color: B }); $('#act-white').onclick = () => applyDecision({ color: W });
    } else if (step.t === 'chooseOption') {
      const labels = { takeBlack: '执黑（对方落白 4）', takeWhite: '执白（我落白 4）', placeTwo: '摆白 4 黑 5，由先手选色' };
      box.innerHTML = step.options.map((o, i) => '<button class="btn ' + (i === 1 ? 'btn-primary' : 'btn-secondary') + '" data-opt="' + o + '">' + labels[o] + '</button>').join('');
      $$('#action-body [data-opt]').forEach(b => b.onclick = () => applyDecision({ option: b.dataset.opt }));
    } else if (step.t === 'number') {
      const count = step.count === 'n' ? game.n : step.count;
      box.innerHTML = '<input type="number" id="act-number" min="' + step.min + '" max="' + step.max + '" placeholder="输入 ' + step.min + '–' + step.max + '"><button class="btn btn-primary" id="act-number-ok">确定' + (count ? '' : '') + '</button>';
      $('#act-number-ok').onclick = () => applyDecision({ value: $('#act-number').value });
    } else if (step.t === 'candidates') {
      const count = step.count === 'n' ? game.n : step.count;
      box.innerHTML = '<p style="font-size:11px;color:#8c8b84;margin:0 0 6px">在棋盘上依次点击 ' + count + ' 个候选点（不可对称等价、不可为禁手）</p>' +
        '<div class="opt-row">' + pendingCandidates.map((p, i) => '<button class="active">' + (i + 1) + '. ' + G.coord(p.x, p.y) + '</button>').join('') + '</div>' +
        '<button class="btn btn-primary" id="act-cands" ' + (pendingCandidates.length === count ? '' : 'disabled') + '>确认候选点</button>' +
        '<button class="btn btn-secondary" id="act-clear">清空重选</button>';
      $('#act-cands').onclick = () => applyDecision({ points: pendingCandidates.slice() });
      $('#act-clear').onclick = () => { pendingCandidates = []; updateGameUI(); };
    } else if (step.t === 'pick') {
      box.innerHTML = '<p style="font-size:12px;line-height:1.6;margin:0">棋盘上带编号的空心圈是可选点（共 ' + game.candidates.length + ' 个），直接点击对应位置即可选定。</p>';
    } else if (step.t === 'branch') {
      box.innerHTML = '<button class="btn btn-secondary" id="act-yama">山口 10（10 打）</button><button class="btn btn-primary" id="act-tara">塔拉（继续交换）</button>';
      $('#act-yama').onclick = () => applyDecision({ option: 'yamaguchi' }); $('#act-tara').onclick = () => applyDecision({ option: 'tarala' });
    } else if (step.t === 'move') {
      desc.textContent += ' · 落点限制：' + G.areaName(step.area);
    }
  }

  function renderMoves() {
    $('#move-count').textContent = game.moves.length + ' 手';
    const list = $('#move-list');
    if (!game.moves.length) { list.innerHTML = '<div class="move-empty">落子后显示棋谱</div>'; }
    else list.innerHTML = game.moves.map(m => '<div class="move-item"><span class="mn">' + m.n + '.</span><span class="mstone ' + (m.color === B ? 'b' : 'w') + '"></span><span class="mcoord">' + G.coord(m.x, m.y) + '</span></div>').join('');
    list.scrollTop = list.scrollHeight;
    const forbidden = ['forbidden', 'rif', 'yamaguchi', 'sosof8', 'taraguchi10'].includes(game.rule);
    $('#forbidden-hint').textContent = forbidden ? '黑方禁手：三三 / 四四 / 长连' : '';
  }

  function showResult() {
    if (mode === 'local' || mode === 'ai') saveLocalRecord(); else saveMatchRecord();
    const overlay = $('#board-overlay');
    if (!overlay.classList.contains('hidden')) return;
    const win = game.winner === 3 ? '和棋' : colorName(game.winner) + '胜';
    $('#overlay-title').textContent = win;
    $('#overlay-desc').textContent = game.winner === 3
      ? (game.endReason === '协商和棋' ? '双方同意和棋 · 共 ' + game.moves.length + ' 手' : '棋盘已满，握手言和')
      : (game.endReason ? colorName(G.other(game.winner)) + game.endReason + '，' + colorName(game.winner) + '获胜 · 共 ' + game.moves.length + ' 手'
        : '五子连珠，胜局已定 · 共 ' + game.moves.length + ' 手');
    const host = mode !== 'room' || mySeat === 0;
    const spectator = mode === 'room' && mySeat === null;
    $('#overlay-again').textContent = mode === 'room' ? '沿用规则再来' : '再来一局';
    $('#overlay-again').disabled = !host;
    $('#overlay-change').classList.toggle('hidden', mode !== 'room');
    $('#overlay-change').disabled = !host;
    // 非房主/观战者不能重开，明确告诉他们在等谁，而不是面对一堆灰按钮。
    $('#overlay-desc').textContent += spectator
      ? ' · 你正在观战，等待房主开下一局'
      : (mode === 'room' && !host ? ' · 等待房主开下一局' : '');
    overlay.querySelector('.overlay-mark').textContent = game.winner === 3 ? '½' : (game.winner === B ? '●' : '○');
    overlay.classList.remove('hidden');
    overlay.querySelector('.overlay-mark').style.color = game.winner === W ? '#9a9a9a' : '#1e2226';
    playChime();
  }

  function pushHistory() { history.push(G.clone(game)); if (history.length > 300) history.shift(); }
  function applyState(s, sound) {
    const baseGameKey = gameBaseKey(game);
    game = s; pendingCandidates = [];
    if (mode === 'room') {
      lastPlayedKey = moveKey(s);
      // 先乐观更新本地房间快照，保证落子方自己的棋谱立刻刷新；
      // 云端写入仍走乐观锁，冲突时由 pollRoom 重新对齐。
      room = Object.assign({}, room, { game: s, history: history.slice() });
      saveRoom(draft => { draft.game = s; draft.history = history; }, { baseGameKey });
    }
    updateGameUI();
    if (sound) playStone(s.lastMove && s.lastMove.color);
  }
  function handleBoardClick(x, y) {
    if (!game || game.status === 'finished') return;
    if (!canAct()) { toast(mode === 'room' ? '等待轮到你落子' : '当前步骤不可落子'); return; }
    const step = G.currentStep(game);
    if (step && step.t === 'candidates') {
      const count = step.count === 'n' ? game.n : step.count;
      if (pendingCandidates.some(p => p.x === x && p.y === y)) return;
      if (pendingCandidates.length >= count) { toast('已选满 ' + count + ' 个候选点'); return; }
      if (at(game.board, x, y) !== G.E) { toast('候选点必须是空位'); return; }
      pendingCandidates.push({ x, y }); playTap(); updateGameUI(); return;
    }
    const res = G.playMove(game, x, y, myActor());
    if (!res.ok) { toast(res.reason); return; }
    pushHistory(); applyState(res.state, true);
    if (mode === 'ai') aiMaybeMove();
  }
  function applyDecision(payload) {
    const res = G.decide(game, myActor(), payload);
    if (!res.ok) { toast(res.reason); return; }
    pushHistory(); applyState(res.state, false); playTap();
    if (mode === 'ai') aiMaybeMove();
    if (mode === 'room') {
      lastPlayedKey = moveKey(res.state);
      room = Object.assign({}, room, { game: res.state, history: history.slice() });
    }
  }
  async function doUndo(agreed) {
    if (!history.length) { toast('没有可悔的棋'); return; }
    if (mode === 'ai') {
      aiAbort();
      const steps = Math.min(2, history.length);
      for (let i = 0; i < steps; i++) game = history.pop();
      aiBanned = []; aiLastInfo = '';
      $('#board-overlay').classList.add('hidden');
      updateGameUI(); toast(steps === 2 ? '已撤回你与引擎各一手' : '已悔棋');
      aiMaybeMove();
      return;
    }
    if (mode === 'room') {
      if (mySeat === null) { toast('观战者不能悔棋'); return; }
      if (!agreed) {
        const ok = await saveRoom(draft => { draft.pendingUndo = { by: mySeat }; });
        toast(ok ? '已发送悔棋请求' : '发送失败，请重试');
        if (ok) updateGameUI();
        return;
      }
      // 同意方必须是对方队伍成员，且请求确实存在，避免观战者/队友或 stale 状态替人同意。
      if (!room.pendingUndo || room.pendingUndo.by === null || sameTeam(room.pendingUndo.by, mySeat)) {
        toast('没有待你处理的悔棋请求'); updateGameUI(); return;
      }
    }
    const baseGameKey = gameBaseKey(game);
    game = history.pop(); pendingCandidates = [];
    if (mode === 'room') {
      lastPlayedKey = moveKey(game);
      saveRoom(draft => { draft.game = game; draft.history = history; draft.pendingUndo = null; }, { baseGameKey });
    }
    $('#board-overlay').classList.add('hidden');
    updateGameUI(); toast('已悔棋');
  }
  function finishAsDraw() {
    // 协商和棋：棋盘未满但双方同意，复用 winner=3 的和棋结算通道（战绩记 draw）。
    if (!game || game.status !== 'playing') return;
    const baseGameKey = gameBaseKey(game);
    game = G.clone(game);
    game.status = 'finished'; game.winner = 3; game.winLine = []; game.endReason = '协商和棋';
    if (mode === 'room') saveRoom(draft => { draft.game = game; draft.pendingUndo = null; draft.pendingDraw = null; }, { baseGameKey });
    $('#board-overlay').classList.add('hidden');
    updateGameUI();
  }
  async function doDraw(agreed) {
    if (!game || game.status !== 'playing') { toast('对局未在进行中'); return; }
    if (mode === 'ai') { toast('人机对弈不支持提和，落子或认输结束本局'); return; }
    if (mode === 'local') {
      // 本地对弈无对手，弹窗确认后直接判和。
      openModal('确认和棋', '双方同意结束本局并记为和棋，确定吗？', [
        { label: '取消' },
        { label: '同意和棋', primary: true, onClick: () => { finishAsDraw(); toast('双方和棋'); } }
      ]);
      return;
    }
    if (mySeat === null) { toast('观战者不能提和'); return; }
    if (!agreed) {
      if (room.pendingDraw) { toast('已有和棋请求在处理中'); return; }
      const ok = await saveRoom(draft => { draft.pendingDraw = { by: mySeat }; draft.pendingUndo = null; });
      toast(ok ? '已发送提和请求' : '发送失败，请重试');
      if (ok) updateGameUI();
      return;
    }
    // 同意方必须是对方队伍成员，且请求确实存在，避免观战者/队友或 stale 状态替人同意。
    if (!room.pendingDraw || room.pendingDraw.by === null || sameTeam(room.pendingDraw.by, mySeat)) {
      toast('没有待你处理的和棋请求'); updateGameUI(); return;
    }
    finishAsDraw();
    toast('双方同意和棋');
  }
  function resign() {
    if (!game || game.status !== 'playing') return;
    if (mode === 'ai') aiAbort();
    if (mode === 'room' && mySeat === null) { toast('观战者不能认输'); return; }
    const seat = myActor();
    const c = G.colorBySeat(game, seat);
    const baseGameKey = gameBaseKey(game);
    game = G.clone(game); game.status = 'finished'; game.winner = G.other(c); game.winLine = []; game.endReason = '认输';
    if (mode === 'room') saveRoom(draft => { draft.game = game; draft.pendingUndo = null; }, { baseGameKey });
    updateGameUI(); toast(colorName(c) + '认输');
  }
  function restart() {
    if (!game) return;
    if (mode === 'ai') { aiAbort(); startAI(game.rule); toast('新局开始'); return; }
    let count = 2;
    if (mode === 'room') {
      if (mySeat !== 0) { toast('仅房主可以重开，请等待房主操作'); return; }
      count = roomSeatCount(room);
      const seats = Array.from({ length: count }, (_, s) => s);
      if (!seats.every(s => !!room.members[s])) { toast(count === 4 ? '需要四人都在座位上才能重开' : '需要双方都在座位上才能重开'); return; }
    }
    const cfg = mode === 'room' ? room.config : Object.assign({}, getLocalTimerConfig(), { rule: game.rule });
    game = G.createState(cfg.rule, Object.assign({ firstSeat: 0, secondSeat: 1, timerEnabled: cfg.timerEnabled, seatCount: count }, gameTimeOpts(cfg)));
    game.startedAt = Date.now();
    history = []; pendingCandidates = []; lastRecordKey = '';
    if (mode === 'room') {
      lastPlayedKey = '';
      game.playerNames = {};
      for (let s = 0; s < count; s++) game.playerNames[s] = room.members[s] ? room.members[s].name : '玩家 ' + (s + 1);
      saveRoom(draft => { draft.game = game; draft.history = []; draft.pendingUndo = null; draft.pendingDraw = null; });
    }
    $('#board-overlay').classList.add('hidden'); updateGameUI(); startTimer(); toast('新局开始');
  }
  function startTimer() {
    if (timerHandle) clearInterval(timerHandle);
    let lastSync = 0, lastTickAt = 0;
    timerHandle = setInterval(() => {
      // 每跳固定扣 0.25 秒的话，主线程一被占住（导出 PDF、跑分析）或浏览器节流，
      // 时钟就会比真实时间走得慢。改成按真实间隔扣减；
      // 上限 1.5 秒是防止页面被系统冻结后一恢复就把整局时间一次扣光。
      const now = Date.now();
      const dt = lastTickAt ? Math.min(1.5, Math.max(0, (now - lastTickAt) / 1000)) : 0.25;
      lastTickAt = now;
      if (!game || game.status !== 'playing' || !game.timerEnabled) return;
      // 离开对局页或切到后台就不要继续扣时间，避免回到房间时时钟已被偷走。
      if ($('#view-game').classList.contains('hidden') || !$('#modal').classList.contains('hidden') || document.hidden) return;
      const actor = actorOf(game);
      const c = G.colorBySeat(game, actor);
      game.clocks[c] = Math.max(0, game.clocks[c] - dt);
      if (game.moveClocks) game.moveClocks[c] = Math.max(0, game.moveClocks[c] - dt);
      const card = $(c === B ? '#player-top' : '#player-white');
      if (card) {
        card.querySelector('.clock-time').textContent = fmtTime(game.clocks[c]);
        const mvEl = card.querySelector('.clock-move');
        if (mvEl) mvEl.textContent = clockSubText(game, c);
        const ratio = Math.max(0, Math.min(1, game.clocks[c] / (game.gameSeconds || 600)));
        card.querySelector('.progress').style.strokeDashoffset = String(106.8 * (1 - ratio));
      }
      // 每 2 秒把时钟同步到云端：只有当前行棋方写，避免双方同时写同一份时钟互相覆盖。
      // 行棋方离线时由另一方接管写入，保证计时不会因离线而停摆。
      if (mode === 'room' && Date.now() - lastSync >= 2000) {
        const actorOnline = seatOnline(actor);
        const iAmActor = mySeat === actor;
        const takeOver = !actorOnline && mySeat !== null;
        if (iAmActor || takeOver) {
          lastSync = Date.now();
          const clocks = JSON.parse(JSON.stringify(game.clocks));
          const moveClocks = game.moveClocks ? JSON.parse(JSON.stringify(game.moveClocks)) : null;
          saveRoom(draft => {
            if (!draft.game) return false;
            draft.game.clocks = clocks;
            draft.game.moveClocks = moveClocks;
          });
        }
      }
      if (game.clocks[c] <= 0 || (game.moveClocks && game.moveClocks[c] <= 0)) {
        const reason = game.clocks[c] <= 0 ? '局时' : '步时';
        const baseGameKey = gameBaseKey(game);
        game = G.clone(game); game.status = 'finished'; game.winner = G.other(c); game.winLine = []; game.endReason = reason + '超时';
        if (mode === 'room') saveRoom(draft => { draft.game = game; draft.pendingUndo = null; }, { baseGameKey });
        showResult(); toast(colorName(c) + game.endReason);
      }
    }, 250);
  }

  async function saveTimePatch(patch, failMsg) {
    if (!room || mySeat !== 0) { toast('仅房主可修改本局配置'); renderRoom(); return; }
    if (room.game && room.game.status === 'playing') { toast('对局进行中，计时已锁定；结束后可修改'); renderRoom(); return; }
    playTap();
    const ok = await saveRoom(draft => { Object.assign(draft.config, patch); });
    if (!ok) toast(failMsg || '时间设置失败，请重试');
    renderRoom();
  }
  function setTimeMode(mode) {
    if (mode !== 'cumulative' && mode !== 'increment') return;
    if ((room.config || DEFAULT_CONFIG).timeMode === mode) { renderRoom(); return; }
    $$('#time-mode-row button').forEach(b => b.classList.toggle('active', b.dataset.mode === mode));
    $('#cumulative-options').classList.toggle('hidden', mode !== 'cumulative');
    $('#increment-options').classList.toggle('hidden', mode !== 'increment');
    saveTimePatch({ timeMode: mode }, '计时方式修改失败');
  }
  function setGameMinutes(v) {
    const g = Number(v);
    if (!Number.isFinite(g) || g < 1 || g > 180) { toast('局时需在 1–180 分钟之间'); renderRoom(); return; }
    saveTimePatch({ gameMinutes: Math.round(g * 10) / 10 });
  }
  function setMoveMinutes(v) {
    const m = Number(v);
    if (!Number.isFinite(m) || (m !== 0 && (m < 0.1 || m > 30))) { toast('步时需在 0.1–30 分钟之间，或填 0 表示无限'); renderRoom(); return; }
    const val = Math.round(m * 10) / 10;
    saveTimePatch({ moveMinutes: val, timerSeconds: val * 60 });
  }
  function setIncrementSec(v) {
    const s = Number(v);
    if (!Number.isFinite(s) || s < 1 || s > 120) { toast('加秒需在 1–120 秒之间'); renderRoom(); return; }
    saveTimePatch({ incrementSec: Math.round(s) }, '加秒设置失败');
  }

  // 本地对战计时入口：复用同一套时间语义，但配置只保存在本设备。
  function openLocalTimer() {
    if (mode !== 'local') return;
    const cfg = Object.assign({}, getLocalTimerConfig());
    $('#modal-card').innerHTML =
      '<h3>本地对战计时</h3><p>设置后立即按新配置重新开局。包干制可设无限步时，加秒制每步自动补回基础时间。</p>' +
      '<div class="local-timer-form">' +
      '<label class="lt-row"><span>计时</span><select id="lt-enabled"><option value="0">关闭</option><option value="1">开启</option></select></label>' +
      '<label class="lt-row"><span>计时方式</span><select id="lt-mode"><option value="cumulative">包干制</option><option value="increment">加秒制</option></select></label>' +
      '<label class="lt-row"><span>局时 / 基础时间</span><span class="lt-input"><input type="number" id="lt-game" min="1" max="180" step="1" value="' + (cfg.gameMinutes || 10) + '"><i>分钟</i></span></label>' +
      '<label class="lt-row" id="lt-move-row"><span>步时（0 = 无限）</span><span class="lt-input"><input type="number" id="lt-move" min="0" max="30" step="0.5" value="' + (cfg.moveMinutes == 0 ? 0 : (cfg.moveMinutes || 2)) + '"><i>分钟</i></span></label>' +
      '<label class="lt-row hidden" id="lt-inc-row"><span>每步加秒</span><span class="lt-input"><input type="number" id="lt-inc" min="1" max="120" step="1" value="' + (cfg.incrementSec || 5) + '"><i>秒</i></span></label>' +
      '</div><div class="modal-actions"><button class="btn btn-secondary" id="lt-cancel">取消</button><button class="btn btn-primary" id="lt-save">保存并重新开局</button></div>';
    $('#modal').classList.remove('hidden');
    document.body.classList.add('modal-open');
    try { qjEnhanceSelects($('#modal')); } catch (e) {}
    $('#lt-enabled').value = cfg.timerEnabled ? '1' : '0';
    $('#lt-mode').value = cfg.timeMode === 'increment' ? 'increment' : 'cumulative';
    const syncRows = () => {
      const inc = $('#lt-mode').value === 'increment';
      $('#lt-move-row').classList.toggle('hidden', inc);
      $('#lt-inc-row').classList.toggle('hidden', !inc);
    };
    syncRows();
    $('#lt-mode').onchange = syncRows;
    $('#lt-cancel').onclick = closeModal;
    $('#lt-save').onclick = () => {
      const gm = Number($('#lt-game').value), mm = Number($('#lt-move').value), inc = Number($('#lt-inc').value);
      if (!Number.isFinite(gm) || gm < 1 || gm > 180) { toast('局时需在 1–180 分钟之间'); return; }
      if (!Number.isFinite(mm) || (mm !== 0 && (mm < 0.1 || mm > 30))) { toast('步时需在 0.1–30 分钟之间，或填 0 表示无限'); return; }
      if (!Number.isFinite(inc) || inc < 1 || inc > 120) { toast('加秒需在 1–120 秒之间'); return; }
      const next = Object.assign({}, cfg, {
        timerEnabled: $('#lt-enabled').value === '1',
        timeMode: $('#lt-mode').value,
        gameMinutes: gm,
        moveMinutes: Math.round(mm * 10) / 10,
        timerSeconds: Math.round(mm * 60),
        incrementSec: Math.round(inc)
      });
      localTimerConfig = next;
      try { localStorage.setItem('qj_local_timer', JSON.stringify(next)); } catch (e) { }
      closeModal();
      startLocal((game && game.rule) || sessionStorage.getItem('qj_last_rule') || 'freestyle');
      toast(next.timerEnabled ? '计时已开启并重新开局' : '计时已关闭并重新开局');
    };
  }

  /* ---------------- 棋局洞察（Rapfi 引擎复盘） ---------------- */
  let insightWorker = null, insightBooted = false, insightBootFailed = false, insightToken = 0;
  let insightWorkerObjectUrl = null; // Blob 引导 worker 的 objectURL，重建时回收
  let insightProgressAt = 0, insightBootStartedAt = 0;
  // worker 顶层加载失败（onerror message 常为空）时自动重建重试，避免"进度 0/N 卡死却无可挽回"。
  let insightWorkerRetries = 0, insightPendingReplay = '', insightRebuilding = false;
  // 跨源隔离时用真实 Worker URL（em-pthread 子线程才能从真实脚本派生 → 多线程可用）；
  // 真实 Worker 若加载失败则回退 Blob 引导（单线程降级）。false 表示已回退，不再重试真实路径。
  let insightAllowRealWorker = true;
  let insightBootMulti = false, insightBootThreads = 1, insightBootHash = 512;
  let insightLastBootFallback = ''; // 多线程启动失败回退单线程的实际原因（用于控制台诊断与提示）
  let insightMoves = [], insightRows = [], insightPos = 0, insightBusy = false, insightCurveDirty = false;
  let insightGameMeta = null; // 棋谱库导入时携带的对局元数据，展示在洞察页并写入导出的 PDF
  let insightRuleKey = 'freestyle', insightSkipOpening = false, insightCaps = null;
  let insightScanStartedAt = 0; // B7：本轮分析起始时间，用于完成时显示耗时与 nps
  let insightLastProgressAt = 0; // 上一手完成时刻：用于显示"每手实际耗时"，确认深度复盘真的跑满设定时间
  function setInsightLastMove(text) {
    ['insight-last-move', 'insight-last-move-work'].forEach(id => {
      const el = document.getElementById(id);
      if (el) el.textContent = text;
    });
  }
  let insightAnalyzedRule = 'freestyle'; // 结果页展示「本次实际使用的规则」，与当前对局规则区分
  let insightOptions = null, insightAnalysis = null, insightTerminal = null, insightLastNodesCap = 0;
  // 同一个 requestId 的终局消息只写回一次，防止暂停/切手后旧搜索覆盖新结果。
  const insightAppliedTokens = new Set();
  // 多 Worker 并行洞察（GitHub Pages 无 COOP/COEP、引擎只能单线程时的多核加速）。
  // 主 insightWorker 仍服务拆棋/AI/解题；并行池只在洞察逐手分析这条路径上启用。
  let insightPool = [];              // [{ worker, url, from, to, idx, done }]
  let insightPoolActive = false;     // 本轮是否走并行
  let insightPoolReady = 0;          // 已 booted 的分片数
  let insightPoolToken = 0;          // 并行轮次 token（与 insightToken 同步）
  let insightPoolMeta = null;        // 本轮参数快照，用于收尾与降级
  let insightOnlyMistakes = false, insightPaused = false, insightPausedAt = 0, insightActiveCacheKey = '';
  const INSIGHT_CACHE_KEY = 'qj_insight_cache_v1';
  // 复盘摆棋：独立的一组落子（黑先白后），与棋谱输入框互不影响，可一键导入
  let setupMoves = [], setupHover = null, setupBound = false;

  // 强度档位：与 engine-profiles.js 的配置表一一对应。
  // quick=快速预览，review=复盘最强（不清哈希），rating=纯节点可复现。
  const INSIGHT_PROFILES = {
    standard: { caution: 3, label: '快速预览', profile: 'quick' },
    max: { caution: 3, label: '复盘·最强', profile: 'review' },
    rating: { caution: 3, label: '评级·可复现', profile: 'rating', nodesCap: 300000 }
  };

  // 本站规则 → Rapfi 规则编号（0 自由 / 1 标准长连不胜 / 4 连珠黑禁手 / 5 自由一手交换）
  const INSIGHT_RULE_ID = {
    freestyle: 0, standard: 1, oneswap: 5, swap2: 1, forbidden: 4,
    rif: 4, yamaguchi: 4, sosof8: 4, taraguchi10: 4
  };
  // 动态说明：只有连珠类规则存在正式开局定式，前 5 手才不计胜率；自由类规则无此阶段。
  const OPENING_FREE_HINT = '该规则没有开局阶段，全部手数都计入胜率评估。';
  const OPENING_RENJU_HINT = '连珠规则有正式开局定式，前 5 手会直接摆到棋盘上，不计入胜率曲线与逐手评分；分析从第 6 手开始。';
  const OPENING_SWAP2_HINT = '三手交换属于开局摆子，但并非连珠禁手规则，全部手数都计入胜率评估。';
  function insightOpeningHint(key) {
    if (key === 'swap2') return OPENING_SWAP2_HINT;
    if (key === 'forbidden') return '黑方有禁手但无开局定式，全部手数都计入胜率评估。';
    return isRenjuInsightRule(key) ? OPENING_RENJU_HINT : OPENING_FREE_HINT;
  }
  function updateInsightRuleHint() {
    const sel = $('#insight-rule'), hint = $('#insight-rule-hint');
    if (!sel || !hint) return;
    hint.textContent = insightOpeningHint(sel.value);
    hint.classList.toggle('renju', isRenjuInsightRule(sel.value));
  }
  function fillInsightRules() {
    const sel = $('#insight-rule'); if (!sel || sel.options.length) return;
    sel.innerHTML = G.RULES.map(r => '<option value="' + r.key + '">' + r.name + '</option>').join('');
    if (game && INSIGHT_RULE_ID[game.rule] !== undefined) sel.value = game.rule;
    try { qjEnhanceSelects($('#view-insight')); } catch (e) {}
    if (!sel.dataset.bound) {
      sel.dataset.bound = '1';
      sel.addEventListener('change', updateInsightRuleHint);
    }
    updateInsightRuleHint();
  }
  function isRenjuInsightRule(key) {
    const rule = G.RULE_MAP[key];
    return !!(rule && rule.group === 'renju');
  }
  // 连珠开局基本合法性提示（不阻断分析）：天元 / 3×3 / 5×5 是最低要求。
  // 五手两打等打点选择无法由线性棋谱完整表达，仍按用户录入的摆子结果处理并明确提示。
  function renjuOpeningWarning(moves, key) {
    if (!isRenjuInsightRule(key) || moves.length < 1) return '';
    const ch = G.coord;
    const a = moves[0];
    const b = moves.length >= 2 ? moves[1] : null;
    const c = moves.length >= 3 ? moves[2] : null;
    // RIF / 山口 / 索索夫8 / 塔十：黑 1 必须在天元 H8。
    if (a.x !== 7 || a.y !== 7) return '第 1 手 ' + ch(a.x, a.y) + ' 不在允许的开局首点（天元 H8）';
    if (b) {
      const d = Math.max(Math.abs(b.x - 7), Math.abs(b.y - 7));
      if (d > 1) return '第 2 手 ' + ch(b.x, b.y) + ' 不在白 2 允许的天元 3×3 邻域';
      if (d === 0) return '第 2 手 ' + ch(b.x, b.y) + ' 落在天元（已被黑 1 占据），不合法';
    }
    if (c) {
      const d = Math.max(Math.abs(c.x - 7), Math.abs(c.y - 7));
      // 黑 3 限制：RIF/索索夫8 为天元 5×5 内且禁一手双三双四；
      // 山口/塔十的黑 3 同样须落在 5×5 指定区域。这里做统一的区域下限校验，
      // 双三/双四等形状限制由引擎与摆棋规则层处理，线性棋谱无法完整表达时仅提示核对。
      if (d > 2) return '第 3 手 ' + ch(c.x, c.y) + ' 不在黑 3 允许的天元 5×5 区域';
      if (c.x === 7 && c.y === 7) return '第 3 手 ' + ch(c.x, c.y) + ' 落在天元（已被黑 1 占据），不合法';
      if (b && c.x === b.x && c.y === b.y) return '第 3 手与白 2 重复落点';
    }
    return '';
  }
  function detectInsightCaps() {
    const cores = Math.max(1, Number(navigator.hardwareConcurrency) || 4);
    // 站点以 Node HTTP 服务部署并注入 COOP/COEP，crossOriginIsolated=true、
    // SharedArrayBuffer 可用，Rapfi pthread 多线程版可真正并行。线程上限按逻辑核心数。
    // 部分移动内核不暴露 crossOriginIsolated 属性但仍兑现 COOP/COEP 并给出 SAB；
    // 此时以 SAB 为准尝试多线程，worker 启动失败会自动回退单线程，不会把用户白锁在 1 线程。
    const coi = typeof crossOriginIsolated !== 'undefined' ? !!crossOriginIsolated
      : (typeof SharedArrayBuffer !== 'undefined');
    const sab = typeof SharedArrayBuffer !== 'undefined';
    // GitHub Pages 上 sw.js 会给导航补 COOP/COEP，页面刷新一次后 crossOriginIsolated=true，
    // 同样可以启用 Rapfi pthread 多线程引擎。多线程 38MB 权重已拆成 3 个 <20MB 分段
    // 走 jsDelivr 镜像（单文件限制 20MB），不再被静态托管的慢速原站卡住；
    // 首次加载时若隔离尚未生效，下面的 SW 注册逻辑会自动刷新一次拿到隔离环境。
    const staticHost = typeof location !== 'undefined' &&
      (/(^|\.)github\.io$/i.test(location.hostname || '') || /\.github\.io\//i.test(location.href || ''));
    // 诊断开关：?nomulti=1 强制按「无跨源隔离」跑，便于复现多 Worker 分片降级路径。
    const forceNoIso = typeof location !== 'undefined' && /[?&]nomulti=1/.test(location.search || '');
    const isolated = !forceNoIso && coi && sab;
    // v315：线程上限放开到设备全部逻辑核心（<=16）。本机 i5-12400（6C/12T）同局面同位置 12s 实测（WASM 044 精确内核）：
    // 8 线程 0.49~0.74M NPS、10 线程 0.67~0.73M、12 线程 0.75~0.78M（+25~55%，且 15s 内深度更高）。
    // WASM 只有 128-bit SIMD、无法用 AVX-VNNI，放宽线程数是不改评估与规则的唯一提速杠杆；
    // 4~8 逻辑核心的机器仍按 cores 封顶（手机/轻薄本行为不变）。
    const threadCap = isolated ? Math.max(1, Math.min(16, cores)) : 1;
    const memGB = navigator.deviceMemory
      ? Number(navigator.deviceMemory)
      : (performance.memory ? performance.memory.jsHeapSizeLimit / 1073741824 : 4);
    // wasm 线性内存上限 2GB，预留给权重/栈/堆，哈希表最高给 1536MB。
    // 按设备内存分级：4GB→1024MB，6GB+→1536MB；最低 256MB。
    const hashCap = Math.max(256, Math.min(1536, Math.floor((Number(memGB) || 4) * 256)));
    return { cores, threadCap, hashCap, isolated, coi, sab, staticHost: !!staticHost, memGB: Number(memGB) || 4 };
  }
  // v299 一次性迁移：旧版本可能把 1 线程写进全局 qj_insight_threads / qj_insight_threads_max
// （评级档残留或旧默认），在已跨源隔离的多核机器上会把复盘锁成单线程。清掉这两个旧值，
// 让复盘回到档位推荐线程；迁移后用户再手动选 1 仍按用户选择保存并生效。
  function insightMigrateLegacyThreadsV299() {
    try {
      if (localStorage.getItem('qj_insight_threads_v299_migrated') === '1') return;
      const caps = insightCaps || detectInsightCaps();
      if (caps.isolated && caps.threadCap > 1) {
        if (Number(localStorage.getItem('qj_insight_threads_max')) === 1) localStorage.removeItem('qj_insight_threads_max');
        if (Number(localStorage.getItem('qj_insight_threads')) === 1) localStorage.removeItem('qj_insight_threads');
      }
      localStorage.setItem('qj_insight_threads_v299_migrated', '1');
    } catch (e) {}
  }
  // 每个档位独立记住用户的线程/哈希设置；没改过就沿用配置表推荐值。
  function insightCustomThreads(profileKey) {
    const v = Number(localStorage.getItem('qj_insight_threads_' + profileKey));
    return Number.isFinite(v) && v >= 1 ? v : null;
  }
  function insightCustomHash(profileKey) {
    const v = Number(localStorage.getItem('qj_insight_hash_' + profileKey));
    return Number.isFinite(v) && v >= 128 ? v : null;
  }
  function clampInsightThreads(v) {
    const caps = insightCaps || detectInsightCaps();
    const n = Math.round(Number(v));
    return Math.max(1, Math.min(caps.threadCap, Number.isFinite(n) ? n : 1));
  }
  function clampInsightHash(v) {
    const caps = insightCaps || detectInsightCaps();
    const n = Math.round(Number(v) / 128) * 128;
    return Math.max(128, Math.min(caps.hashCap, Number.isFinite(n) && n > 0 ? n : 256));
  }
  // 每手思考秒数：0.1–600，默认 10 秒（深度复盘可用）；只在「复盘·最强」档生效。
  function clampInsightBudget(v) {
    // v19 审计修复：全新环境没有 qj_insight_budget 时，Number(null)=0 会被钳到 0.1 秒，
    // 于是默认成了「极浅扫描」。没有有效值（null/空/NaN）一律回落到 10 秒。
    if (v === null || v === undefined || v === '') return 10;
    const n = Number(v);
    if (!Number.isFinite(n)) return 10;
    return Math.round(Math.min(600, Math.max(0.1, n)) * 10) / 10;
  }
  function syncBudgetPresets(v) {
    $$('#insight-budget-presets button').forEach(b => b.classList.toggle('active', Number(b.dataset.sec) === v));
  }
  function fillInsightPerformance() {
    insightCaps = detectInsightCaps();
    insightMigrateLegacyThreadsV299();
    const threadsEl = $('#insight-threads'), hashEl = $('#insight-hash'), profileEl = $('#insight-profile');
    if (!threadsEl || !hashEl || !profileEl) return;
    let profile = localStorage.getItem('qj_insight_profile') || 'max';
    if (!INSIGHT_PROFILES[profile]) profile = 'max';
    profileEl.value = profile;
    // 上限全部来自设备自检：线程受跨源隔离与逻辑核心数约束，哈希受设备内存约束。
    threadsEl.min = '1'; threadsEl.max = String(insightCaps.threadCap); threadsEl.step = '1';
    hashEl.min = '128'; hashEl.max = String(insightCaps.hashCap); hashEl.step = '128';
    threadsEl.disabled = false; hashEl.disabled = false;
    const capText = '自检：' + insightCaps.cores + ' 逻辑核心 · 线程上限 ' + insightCaps.threadCap
      + (insightCaps.isolated ? '（跨源隔离已启用）' : '（未启用跨源隔离，强制 1 线程）')
      + ' · 哈希上限 ' + insightCaps.hashCap + ' MB（设备内存约 ' + insightCaps.memGB + 'GB）';
    const cap = $('#insight-cap-info'); if (cap) cap.textContent = capText;
    const tLimit = $('#insight-threads-limit'); if (tLimit) tLimit.textContent = '上限 ' + insightCaps.threadCap + ' 线程';
    const hLimit = $('#insight-hash-limit'); if (hLimit) hLimit.textContent = '上限 ' + insightCaps.hashCap + ' MB';
    const budgetEl = $('#insight-budget');
    // 历史遗留：有人把每手思考存成 0.1 秒（浅到没有任何复盘价值），发版时一次性提到 10 秒。
    const storedBudget = Number(localStorage.getItem('qj_insight_budget'));
    let budgetMigrated = false;
    let budget = clampInsightBudget(localStorage.getItem('qj_insight_budget'));
    if (storedBudget > 0 && storedBudget < 1) {
      budget = 10; budgetMigrated = true;
      localStorage.setItem('qj_insight_budget', '10');
    }
    if (budgetEl) budgetEl.value = String(budget);
    syncBudgetPresets(budget);
    const currentProfileKey = () => INSIGHT_PROFILES[profileEl.value] ? profileEl.value : 'max';
    const recommended = () => {
      const meta = INSIGHT_PROFILES[currentProfileKey()] || INSIGHT_PROFILES.max;
      const p = engineProfile(meta.profile);
      return { threads: clampInsightThreads(p.threads), hashMb: clampInsightHash(p.hashMb) };
    };
    const updatePerfNote = () => {
      const note = $('#insight-perf-note');
      if (!note) return;
      const sec = clampInsightBudget(budgetEl && budgetEl.value);
      const key = currentProfileKey();
      const t = clampInsightThreads(threadsEl.value);
      const h = clampInsightHash(hashEl.value);
      const ratingNodes = engineProfile('rating').nodes;
      const modeNote = key === 'rating'
        ? (t === 1 && ratingNodes === INSIGHT_PROFILES.rating.nodesCap
          ? ' 评级档维持单线程 + ' + (INSIGHT_PROFILES.rating.nodesCap / 1000) + 'K 纯节点 + 每手清哈希，结果可复现并计入等级。'
          : ' 评级档当前 ' + t + ' 线程 / ' + ratingNodes + ' 节点，不满足可复现验收，本局不计等级；需单线程且节点预算未被低配自适应折半。')
        : (key === 'max'
          ? ' 复盘·最强当前每手 ' + sec + ' 秒（0.1–600 可调，纯时间截止、不设节点上限）'
            + (sec < 1 ? '。⚠ 当前不足 1 秒，属于极浅扫描，深度复盘建议至少 10 秒' : '')
            + '。' + (insightMoves.length
              ? '按本局 ' + insightMoves.length + ' 手估算约 ' + Math.round(insightMoves.length * sec / 60) + ' 分钟。'
              : '深度复盘可选 30 / 60 / 120 / 300 秒。')
          : ' 快速预览按固定节点预算，不使用时间；要自定义秒数会自动切到「复盘·最强」。');
      note.textContent = capText + ' 当前档位 ' + t + ' 线程 / ' + h + ' MB（可在上限内自定义，切换档位会恢复该档上次设置）。'
        + ' 评级·可复现要求单线程 / 纯 300K 节点 / 每手清哈希，同局三次结果必须一致。' + modeNote
        + (budgetMigrated ? ' 已将历史遗留的 0.1 秒设置自动调整为 10 秒。' : '');
    };
    const syncValues = () => {
      const key = currentProfileKey(), rec = recommended();
      // 只信任「当前档位专属」的自定义值。旧版把各档位的线程/哈希写到全局
      // qj_insight_threads / qj_insight_hash，评级档保存的 1 线程 / 256MB 会污染复盘档，
      // 导致用户在复盘时被悄悄锁成单线程、小哈希（速度只有预期的几分之一）。
      const customT = insightCustomThreads(key), customH = insightCustomHash(key);
      const t = customT !== null ? customT : rec.threads;
      const h = customH !== null ? customH : rec.hashMb;
      threadsEl.value = String(clampInsightThreads(t));
      hashEl.value = String(clampInsightHash(h));
      threadsEl.disabled = false; hashEl.disabled = false;
      updatePerfNote();
    };
    // 改每手思考时自动切到「复盘·最强」：其它档位是按节点算的，秒数不生效。
    function ensureDeepProfile() {
      const sel = $('#insight-profile');
      if (!sel || sel.value === 'max') return;
      sel.value = 'max';
      localStorage.setItem('qj_insight_profile', 'max');
      syncValues();
      toast('已自动切换到「复盘·最强」，自定义每手时间才会真正生效');
    }
    const bindNumber = (el, parse, apply) => {
      if (!el || el.dataset.bound) return;
      el.dataset.bound = '1';
      el.addEventListener('change', () => {
        const v = parse(el.value);
        el.value = String(v);
        apply(v);
        updatePerfNote();
      });
    };
    bindNumber(threadsEl, clampInsightThreads, v => {
      // 只写当前档位的专属键；全局旧键不再写入，避免评级档的 1 线程污染复盘档。
      localStorage.setItem('qj_insight_threads_' + currentProfileKey(), String(v));
    });
    bindNumber(hashEl, clampInsightHash, v => {
      localStorage.setItem('qj_insight_hash_' + currentProfileKey(), String(v));
    });
    if (!profileEl.dataset.boundProfile) {
      profileEl.dataset.boundProfile = '1';
      profileEl.addEventListener('change', () => {
        localStorage.setItem('qj_insight_profile', profileEl.value);
        syncValues();
      });
    }
    if (budgetEl && !budgetEl.dataset.bound) {
      budgetEl.dataset.bound = '1';
      budgetEl.addEventListener('change', () => {
        budget = clampInsightBudget(budgetEl.value);
        budgetEl.value = String(budget);
        localStorage.setItem('qj_insight_budget', String(budget));
        syncBudgetPresets(budget);
        ensureDeepProfile();
        updatePerfNote();
      });
    }
    $$('#insight-budget-presets button').forEach(btn => {
      if (btn.dataset.bound) return;
      btn.dataset.bound = '1';
      btn.addEventListener('click', () => {
        budget = clampInsightBudget(btn.dataset.sec);
        if (budgetEl) budgetEl.value = String(budget);
        localStorage.setItem('qj_insight_budget', String(budget));
        syncBudgetPresets(budget);
        ensureDeepProfile();
        updatePerfNote();
      });
    });
    syncValues();
  }
  function engineProfile(id) {
    const caps = insightCaps || detectInsightCaps();
    const api = window.ENGINE_PROFILES || { adapt: () => ({ key: id, label: id, threads: 1, hashMb: 256, cutoff: 'nodes', nodes: 0, movetimeMs: 0, ttClear: 'game', expectMs: 5000, watchdogMs: 15000, deterministic: false }) };
    return api.adapt(id, {
      cores: caps.cores, threadCap: caps.threadCap, hashCap: caps.hashCap,
      isolated: !!caps.isolated,
      isMobile: document.documentElement.classList.contains('is-mobile'),
      deviceMemory: navigator.deviceMemory || 0
    });
  }
  function readInsightOptions() {
    const profileKey = ($('#insight-profile') && $('#insight-profile').value) || 'max';
    const meta = INSIGHT_PROFILES[profileKey] || INSIGHT_PROFILES.max;
    const p = engineProfile(meta.profile);
    // 用户在设备自检上限内自定义的计算线程 / 哈希表覆盖档位推荐值。
    const threadsEl = $('#insight-threads'), hashEl = $('#insight-hash');
    if (threadsEl) p.threads = clampInsightThreads(threadsEl.value);
    if (hashEl) p.hashMb = clampInsightHash(hashEl.value);
    p.adapted = !!(p.adapted || (threadsEl && insightCustomThreads(profileKey) !== null)
      || (hashEl && insightCustomHash(profileKey) !== null));
    // 可复现要求：评级档 + 单线程 + 纯节点 + 每手清哈希。改线程就不再计等级。
    // 低配自适应会把节点预算折半（300K → 150K → 75K），那已经不是同一把尺子，
    // 跨设备结果不可比，必须一并判为不可复现、不计入等级。
    const reproducible = p.key === 'rating' && p.cutoff === 'nodes' && p.threads === 1
      && p.ttClear === 'move' && p.nodes === INSIGHT_PROFILES.rating.nodesCap;
    p.deterministic = p.deterministic && reproducible;
    const budgetEl = $('#insight-budget');
    const budgetMs = Math.round(clampInsightBudget(budgetEl && budgetEl.value) * 1000);
    // 复盘·最强：每手思考完全由用户决定（纯时间截止、无节点上限）；
    // 固定 2M 节点会在强机上约 2 秒就提前结束，达不到自定秒数，所以这里改为 0。
    // 看门狗按用户秒数放宽；评级档仍是纯节点、绝不下发有效时间。
    if (p.key === 'review') {
      p.cutoff = 'movetime';
      p.nodes = 0;
      p.movetimeMs = budgetMs;
      p.expectMs = budgetMs;
      p.watchdogMs = Math.min(1800000, Math.max(5000, budgetMs + Math.max(5000, Math.round(budgetMs * 0.25))));
    }
    return {
      profileKey, caution: meta.caution,
      profileId: p.key, label: p.label,
      threads: p.threads, hashMb: p.hashMb,
      cutoff: p.cutoff, nodesCap: p.nodes, movetimeMs: p.movetimeMs,
      ttClear: p.ttClear, expectMs: p.expectMs, watchdogMs: p.watchdogMs,
      deterministic: p.deterministic, adapted: p.adapted,
      strength: 100, ratingMode: profileKey === 'rating' && reproducible,
      reproducible, protocolVersion: RATING_PROTOCOL_VERSION
    };
  }

  /* ---------- 洞察复盘增强：缓存 / 转折点 / 表现分 / 逐手详情 ---------- */
  function insightCacheFingerprint() {
    const code = insightMoves.map(m => G.coord(m.x, m.y)).join('');
    const budget = String(clampInsightBudget(($('#insight-budget') && $('#insight-budget').value)));
    const profile = ($('#insight-profile') && $('#insight-profile').value) || 'max';
    const threads = ($('#insight-threads') && $('#insight-threads').value) || '1';
    const hashMb = ($('#insight-hash') && $('#insight-hash').value) || '1024';
    // 用「评级协议版本」而非构建号做失效闸门：结算逻辑真变了（v18 等）协议版本会升级，
    // 旧缓存自动失效；而 UI/搜索/易用性发版不该让用户已分析好的结果凭空作废——
    // 过去把 QJ_BUILD 塞进键，每发一版就丢一次结果，正是「分析出来一下又没了」的根因之一。
    return [RATING_PROTOCOL_VERSION, insightRuleKey, budget, profile, threads, hashMb, code].join('|');
  }
  function loadInsightCache() {
    try { return JSON.parse(localStorage.getItem(INSIGHT_CACHE_KEY) || '{}') || {}; } catch (e) { return {}; }
  }
  // 缓存有效性：一份「只摆子不分析」的残缺结果（rows 长度够但每手都无引擎数据）必须视为无效，
  // 否则命中后会直接显示全空画面、再也不重算——这正是用户反馈的「只落子不分析」根因。
  function insightCacheHasEngineData(rec) {
    if (!rec || !Array.isArray(rec.rows) || !rec.rows.length) return false;
    // 只要有任何一手（非连珠定式占位）带真实引擎结论就认为有效。
    return rec.rows.some(r => r && !r.opening &&
      (r.blackWin !== null && r.blackWin !== undefined || (r.eval && String(r.eval).trim()) || (r.pv && r.pv.length)));
  }
  function getInsightCache(key) {
    const store = loadInsightCache();
    let rec = store[key];
    if (!rec) {
      // 一次性迁移：旧版键是 [协议版本, 构建号, 其余字段]，新版去掉了构建号段。
      // 只要协议版本一致（评级口径没变），就把旧结果认领过来，救回升级前已分析好的局面；
      // 构建号那一段用通配匹配，不写死具体版本号。
      const parts = String(key).split('|');
      if (parts.length >= 3) {
        const proto = parts[0], tail = parts.slice(1).join('|');
        for (const k of Object.keys(store)) {
          const kp = String(k).split('|');
          if (kp.length === parts.length + 1 && kp[0] === proto && kp.slice(2).join('|') === tail) {
            rec = store[k]; break;
          }
        }
      }
    }
    if (!rec || !Array.isArray(rec.rows) || !rec.rows.length) return null;
    if (!insightCacheHasEngineData(rec)) return null; // 残缺缓存作废，触发重算
    // v19：MultiPV 主候选同源修复改变了胜率/评估来源。旧缓存的分析行没有 primarySource
    // 标记，数据口径已过时——只让这些旧条目重算一次（新行带上标记后即恢复秒开），
    // 不做全局协议升级，避免又把所有已分析好的结果一次性清空。
    const stale = rec.rows.some(r => r && !r.opening && !r.terminal && !r.postTerminal &&
      r.blackWin !== null && r.blackWin !== undefined && r.primarySource === undefined);
    if (stale) return null;
    return rec;
  }
  function putInsightCache(key, rec) {
    const store = loadInsightCache();
    store[key] = Object.assign({ ts: Date.now() }, rec);
    // 升序排、shift 淘汰最旧：时间戳同毫秒时稳定排序保持插入序，
    // 降序 + pop 会把刚写进去的那份当最旧删掉。
    const keys = Object.keys(store).sort((a, b) => (store[a].ts || 0) - (store[b].ts || 0));
    // 一份缓存就是整局逐手结果，24 份足以撑爆 localStorage 约 5MB 的配额，
    // 写不进去就等于缓存彻底失效。保留最近 6 份，写失败再按最旧逐份淘汰。
    while (keys.length > 6) delete store[keys.shift()];
    try { localStorage.setItem(INSIGHT_CACHE_KEY, JSON.stringify(store)); }
    catch (e) {
      while (keys.length > 1) {
        delete store[keys.shift()];
        try { localStorage.setItem(INSIGHT_CACHE_KEY, JSON.stringify(store)); return; } catch (e2) { /* 继续淘汰 */ }
      }
    }
  }
  // 失误集合：评级为不精确/失误/败着，或出现漏防/错杀事件的手。

  // 强制更新前的现场落盘：把当前洞察结果写进跨版本缓存，刷新后秒开恢复。
  // 只在确实有引擎数据时写，避免把残缺空结果灌进缓存触发「只摆子不分析」。
  window.QJ_FLUSH_INSIGHT_CACHE = function () {
    try {
      if (!insightActiveCacheKey || !insightRows || insightRows.length !== insightMoves.length) return;
      if (!insightCacheHasEngineData({ rows: insightRows })) return;
      putInsightCache(insightActiveCacheKey, {
        rows: insightRows, terminal: insightTerminal, nodesCap: insightLastNodesCap,
        ruleKey: insightRuleKey, code: insightMoves.map(mv => G.coord(mv.x, mv.y)).join('')
      });
    } catch (e) {}
  };
  function insightMistakeSet(a) {
    const out = new Set();
    if (!a || !a.moves) return out;
    a.moves.forEach((m, i) => {
      // v19：无评估/终局后手不是失误，绝不能混进「只看失误」。
      if (m.evalMissing || m.postTerminal || m.terminal) return;
      if (['imprecise', 'mistake', 'blunder'].includes(m.key) || m.allowWin || m.missedWin) out.add(i + 1);
    });
    return out;
  }
  // 转折点：相邻两个分析局面的黑方胜率变化绝对值最大的 3 手。
  // v19 审计修复：moves 里根本没有 m.blackWin 字段（旧实现全回退 0.5→0.5，
  // 于是「转」标记和曲线转折点永远不触发）。改为直接取 insightRows 的黑方胜率，
  // 与曲线共用同一份数据，并过滤未分析/定式/终局后手。
  function insightTurnPointSet(a) {
    const out = new Set();
    if (!a || !a.moves) return out;
    // v319：与 computeTurnRows / 逐手明细 / 曲线完全同源，统一用 analyzeInsight 的
    // wAfterPlayed 换算黑方胜率。旧实现用 insightRows[i].blackWin（下一局面独立搜索值），
    // 与评级用的同轮候选值不是一套数，才会出现「明细 0 损失却是转折」「表中 7/42/93、
    // 曲线上却标 108/115」。
    const blackWinOf = m => {
      if (!m || m.evalMissing || m.opening || m.terminal || m.postTerminal) return null;
      if (typeof m.wAfterPlayed !== 'number' || !isFinite(m.wAfterPlayed)) return null;
      return m.side === 'W' ? 1 - m.wAfterPlayed : m.wAfterPlayed;
    };
    const diffs = [];
    for (let i = 1; i < a.moves.length; i++) {
      const w0 = blackWinOf(a.moves[i - 1]), w1 = blackWinOf(a.moves[i]);
      if (w0 === null || w1 === null) continue;
      const mv = a.moves[i];
      const loss = (mv && typeof mv.L === 'number' && isFinite(mv.L)) ? mv.L : 0;
      if (loss <= 0.03) continue; // 一选/无损失着法不标转折
      const d = Math.abs(w1 - w0);
      if (d <= 0.03) continue;
      diffs.push({ ply: i + 1, d: d });
    }
    diffs.sort((x, y) => y.d - x.d).slice(0, 3)
      .forEach(x => out.add(x.ply));
    return out;
  }


  /* QJ_INSIGHT_FACTS_BEGIN */
/* 棋间 · 复盘报告衍生分析核心（落点分布 / 局势转折点 / 分阶段吻合度 / 棋风威胁链 / VCF·VCT）
 * 设计为独立 UMD 模块：浏览器挂到 window.QJInsightFactsCore，Node 单测可直接 require。
 * 只依赖 window.Gomoku（gomoku.js / renju-forbidden.js）的规则与禁手判定；不依赖 DOM / Worker。
 *
 * 口径要点（报告内同步展示说明）：
 *  - 威胁等级按「每手落子后形成的最高棋形」计一次：成五 > 活四 > 冲四 > 活三 > 活二；
 *    活四 = 同方向成五点 >= 2；冲四 = 至少一个成五点（多方向冲四/双四按「冲四」计）；
 *    活三 = 下一手可形成活四的落点存在；活二 = 下一手可形成活三的落点存在。
 *  - 黑方在禁手规则下（有禁手/RIF/山口/索索夫/塔拉）所有威胁点均排除三三/四四/长连禁手点。
 *  - 「显著威胁」= 活三 / 冲四 / 活四；防守应对只看对手显著威胁后的下一手：
 *    占住对手活三的活四形成点、或唯一成五点/直接成五 → 封堵；自己形成冲四/活四 → 反先；其余 → 未及时封堵。
 *    未及时封堵 ≠ 必败（对手下一手未必能兑现）。
 *  - VCF：连续冲四取胜，深度 8 步（进攻方落子数），带节点/时间上限；
 *    VCT：连续活三/冲四/双威胁组合取胜，深度 4 步，防守方覆盖全部活四形成点与反先冲四，带节点/时间上限；
 *    未检出仅表示有限搜索内未找到，不代表局面没有杀。
 */
(function (global) {
  'use strict';

  const N = 15;
  const E = 0, B = 1, W = 2;
  const DIRS = [[1, 0], [0, 1], [1, 1], [1, -1]];
  const LETTERS = 'ABCDEFGHIJKLMNO';
  const other = c => (c === B ? W : B);
  const inb = (x, y) => x >= 0 && y >= 0 && x < N && y < N;
  const idxOf = (x, y) => y * N + x;
  const coordOf = (x, y) => LETTERS[x] + (N - y);
  const sideOf = c => (c === B ? 'B' : 'W');
  const colorOf = side => (side === 'B' ? B : W);

  function exactOnlyFor(ruleKey, color) {
    if (ruleKey === 'swap2' || ruleKey === 'standard') return true;
    if (color === B && (ruleKey === 'forbidden' || ruleKey === 'rif' || ruleKey === 'yamaguchi' ||
        ruleKey === 'sosof8' || ruleKey === 'taraguchi10')) return true;
    return false;
  }
  function hasForbiddenForBlack(ruleKey) {
    return ruleKey === 'forbidden' || ruleKey === 'rif' || ruleKey === 'yamaguchi' ||
      ruleKey === 'sosof8' || ruleKey === 'taraguchi10';
  }
  function isBlackForbidden(board, x, y, ruleKey) {
    if (!hasForbiddenForBlack(ruleKey)) return false;
    const G = global.Gomoku;
    if (!G || typeof G.forbiddenMove !== 'function') return false;
    return !!G.forbiddenMove(board, x, y);
  }

  // ---- 所有长度 5 的连续线段（横 165 / 竖 165 / 两条斜线各 121，共 572） ----
  const LINES = [];
  (function buildLines() {
    for (const [dx, dy] of DIRS) {
      for (let y = 0; y < N; y++) {
        for (let x = 0; x < N; x++) {
          const ex = x + 4 * dx, ey = y + 4 * dy;
          if (!inb(ex, ey)) continue;
          LINES.push([
            idxOf(x, y), idxOf(x + dx, y + dy), idxOf(x + 2 * dx, y + 2 * dy),
            idxOf(x + 3 * dx, y + 3 * dy), idxOf(ex, ey)
          ]);
        }
      }
    }
  })();

  function runLen(board, x, y, dx, dy, c) {
    let n = 1;
    for (let k = 1; ; k++) {
      const nx = x + dx * k, ny = y + dy * k;
      if (!inb(nx, ny) || board[idxOf(nx, ny)] !== c) break;
      n++;
    }
    for (let k = 1; ; k++) {
      const nx = x - dx * k, ny = y - dy * k;
      if (!inb(nx, ny) || board[idxOf(nx, ny)] !== c) break;
      n++;
    }
    return n;
  }
  function isWinAt(board, x, y, c, ruleKey) {
    if (board[idxOf(x, y)] !== c) return false;
    const exact = exactOnlyFor(ruleKey, c);
    for (const [dx, dy] of DIRS) {
      const len = runLen(board, x, y, dx, dy, c);
      if (len >= 5 && (!exact || len === 5)) return true;
    }
    return false;
  }

  // 落子 (x,y) 后，沿指定方向、包含 mustIdx 的五格窗口里，所有「再补一子成五」的点
  function winPointsInDir(board, x, y, dx, dy, c, ruleKey, out, mustIdx) {
    for (let s = -4; s <= 0; s++) {
      const sx = x + s * dx, sy = y + s * dy;
      if (!inb(sx, sy) || !inb(sx + 4 * dx, sy + 4 * dy)) continue;
      let own = 0, gap = -1, ok = true, hasMust = (mustIdx === undefined || mustIdx < 0);
      for (let k = 0; k < 5; k++) {
        const gi = idxOf(sx + k * dx, sy + k * dy);
        if (gi === mustIdx) hasMust = true;
        const v = board[gi];
        if (v === c) own++;
        else if (v === E) gap = gi;
        else { ok = false; break; }
      }
      if (!ok || !hasMust || own !== 4 || gap < 0) continue;
      const gx = gap % N, gy = (gap / N) | 0;
      board[gap] = c;
      const wins = isWinAt(board, gx, gy, c, ruleKey);
      board[gap] = E;
      if (wins) out.add(gap);
    }
  }

  function winPointsThrough(board, x, y, c, ruleKey) {
    const all = new Set();
    const byDir = [];
    for (const [dx, dy] of DIRS) {
      const s = new Set();
      winPointsInDir(board, x, y, dx, dy, c, ruleKey, s, idxOf(x, y));
      s.forEach(i => all.add(i));
      byDir.push(Array.from(s));
    }
    return { all: Array.from(all), byDir: byDir };
  }

  function allWinningPoints(board, c, ruleKey) {
    const out = [];
    const seen = new Set();
    for (let li = 0; li < LINES.length; li++) {
      const line = LINES[li];
      let own = 0, gap = -1, ok = true;
      for (let k = 0; k < 5; k++) {
        const v = board[line[k]];
        if (v === c) own++;
        else if (v === E) gap = line[k];
        else { ok = false; break; }
      }
      if (!ok || own !== 4 || gap < 0 || seen.has(gap)) continue;
      const gx = gap % N, gy = (gap / N) | 0;
      board[gap] = c;
      const wins = isWinAt(board, gx, gy, c, ruleKey);
      board[gap] = E;
      if (wins) { seen.add(gap); out.push(gap); }
    }
    return out;
  }

  // (x,y) 已有 c 子；找出本方向内所有空点 e：c 落在 e 后可形成「包含 mustIdx 的活四」
  function openFourPointsInDir(board, x, y, dx, dy, c, ruleKey, mustIdx) {
    const res = [];
    for (let k = -4; k <= 4; k++) {
      if (!k) continue;
      const ex = x + dx * k, ey = y + dy * k;
      if (!inb(ex, ey)) continue;
      const ei = idxOf(ex, ey);
      if (board[ei] !== E) continue;
      board[ei] = c;
      let legal = true;
      if (c === B && hasForbiddenForBlack(ruleKey)) legal = !isBlackForbidden(board, ex, ey, ruleKey);
      if (legal) {
        const s = new Set();
        winPointsInDir(board, ex, ey, dx, dy, c, ruleKey, s, mustIdx);
        if (s.size >= 2) res.push(ei);
      }
      board[ei] = E;
    }
    return res;
  }

  // (x,y) 已放好 c 子后，分类这一手形成的最高棋形
  function classifyPlaced(board, x, y, c, ruleKey) {
    const orig = idxOf(x, y);
    if (isWinAt(board, x, y, c, ruleKey)) return { kind: 'five', winPts: [], fourPoints: [] };
    const wp = winPointsThrough(board, x, y, c, ruleKey);
    let openFour = false;
    for (const s of wp.byDir) if (s.length >= 2) { openFour = true; break; }
    if (openFour) return { kind: 'openFour', winPts: wp.all, fourPoints: [] };
    if (wp.all.length) return { kind: 'four', winPts: wp.all, fourPoints: [] };
    const ft = new Set();
    for (const [dx, dy] of DIRS) {
      openFourPointsInDir(board, x, y, dx, dy, c, ruleKey, orig).forEach(i => ft.add(i));
    }
    if (ft.size) return { kind: 'openThree', winPts: [], fourPoints: Array.from(ft) };
    for (const [dx, dy] of DIRS) {
      for (let k = -4; k <= 4; k++) {
        if (!k) continue;
        const ex = x + dx * k, ey = y + dy * k;
        if (!inb(ex, ey)) continue;
        const ei = idxOf(ex, ey);
        if (board[ei] !== E) continue;
        board[ei] = c;
        let legal = true;
        if (c === B && hasForbiddenForBlack(ruleKey)) legal = !isBlackForbidden(board, ex, ey, ruleKey);
        let ok = false;
        if (legal) {
          const pts = openFourPointsInDir(board, ex, ey, dx, dy, c, ruleKey, orig);
          if (pts.length) ok = true;
        }
        board[ei] = E;
        if (ok) return { kind: 'openTwo', winPts: [], fourPoints: [] };
      }
    }
    return { kind: 'none', winPts: [], fourPoints: [] };
  }

  const KIND_LABEL = {
    five: '成五', openFour: '活四', four: '冲四', openThree: '活三', openTwo: '活二', none: '无'
  };
  const KIND_RANK = { none: 0, openTwo: 1, openThree: 2, four: 3, openFour: 4, five: 5 };
  const SIG_KINDS = { openThree: 1, four: 1, openFour: 1, five: 1 };

  // 逐手重建棋盘并记录每手形成的棋形与威胁点
  function scanMoveThreats(moves, ruleKey) {
    const board = new Int8Array(N * N);
    const out = [];
    for (let i = 0; i < moves.length; i++) {
      const m = moves[i];
      if (!m || !Number.isFinite(m.x) || !Number.isFinite(m.y) || !inb(m.x, m.y)) {
        out.push({ kind: 'none', winPts: [], fourPoints: [], skipped: true });
        continue;
      }
      const x = m.x, y = m.y, c = colorOf(m.side), pi = idxOf(x, y);
      if (board[pi] !== E) {
        out.push({ kind: 'none', winPts: [], fourPoints: [], skipped: true });
        continue;
      }
      board[pi] = c;
      let info;
      if (isWinAt(board, x, y, c, ruleKey)) {
        info = { kind: 'five', winPts: [], fourPoints: [], forbidden: false };
      } else if (c === B && isBlackForbidden(board, x, y, ruleKey)) {
        info = { kind: 'none', winPts: [], fourPoints: [], forbidden: true };
      } else {
        info = classifyPlaced(board, x, y, c, ruleKey);
        info.forbidden = false;
      }
      info.ply = i + 1;
      info.side = m.side;
      info.point = m.point || coordOf(x, y);
      info.x = x; info.y = y;
      out.push(info);
    }
    return out;
  }

  function formatCoordIdx(i) {
    return coordOf(i % N, (i / N) | 0);
  }

  // ---- 落点分布 ----
  function computePlacement(moves) {
    const grid = [[0, 0, 0], [0, 0, 0], [0, 0, 0]];
    const stones = [];
    const seen = new Set();
    let black = 0, white = 0;
    for (const m of (moves || [])) {
      if (!m || !Number.isFinite(m.x) || !Number.isFinite(m.y) || !inb(m.x, m.y)) continue;
      const g = idxOf(m.x, m.y);
      if (seen.has(g)) continue;
      seen.add(g);
      const c = colorOf(m.side);
      stones.push({ x: m.x, y: m.y, c: c, ply: stones.length + 1 });
      if (c === B) black++; else white++;
      const col = Math.floor(m.x / 5);
      const row = Math.floor(m.y / 5); // y=0 是棋盘顶部（15 路），行 0=上/行 2=下
      grid[row][col]++;
    }
    let left = 0, midCol = 0, right = 0, top = 0, midRow = 0, bottom = 0;
    const bx = [0, 0, 0], by = [0, 0, 0];
    stones.forEach(s => {
      const col = Math.floor(s.x / 5), row = Math.floor(s.y / 5);
      bx[col]++; by[row]++;
    });
    left = bx[0]; midCol = bx[1]; right = bx[2];
    top = by[0]; midRow = by[1]; bottom = by[2];
    let adjacent = 0;
    for (let i = 0; i < stones.length; i++) {
      for (let j = i + 1; j < stones.length; j++) {
        if (Math.abs(stones[i].x - stones[j].x) + Math.abs(stones[i].y - stones[j].y) === 1) adjacent++;
      }
    }
    let longest = 0;
    const stoneMap = new Map();
    stones.forEach(s => stoneMap.set(s.y * N + s.x, s.c));
    for (const s of stones) {
      for (const [dx, dy] of DIRS) {
        let n = 1;
        for (let k = 1; ; k++) {
          const xx = s.x + dx * k, yy = s.y + dy * k;
          if (!inb(xx, yy) || stoneMap.get(yy * N + xx) !== s.c) break;
          n++;
        }
        for (let k = 1; ; k++) {
          const xx = s.x - dx * k, yy = s.y - dy * k;
          if (!inb(xx, yy) || stoneMap.get(yy * N + xx) !== s.c) break;
          n++;
        }
        if (n > longest) longest = n;
      }
    }
    const total = stones.length;
    const whereX = left >= midCol && left >= right ? '左' : (right >= midCol && right >= left ? '右' : '中');
    const whereY = top >= midRow && top >= bottom ? '上' : (bottom >= midRow && bottom >= top ? '下' : '中');
    return {
      total: total, black: black, white: white, grid: grid,
      left: left, midCol: midCol, right: right,
      top: top, midRow: midRow, bottom: bottom,
      adjacent: adjacent, longestSameLine: longest,
      whereX: whereX, whereY: whereY
    };
  }

  // ---- 分阶段一选命中（AI 吻合度） ----
  function computePhases(a) {
    const pInfo = (a && a.phaseInfo) || {};
    const total = a && a.moves ? a.moves.length : 0;
    const oe = Number.isFinite(pInfo.openingEnd) ? Math.max(0, Math.min(pInfo.openingEnd, total)) : Math.min(15, total);
    const es = Number.isFinite(pInfo.endgameStart) ? Math.max(oe + 1, Math.min(pInfo.endgameStart, total + 1)) : total + 1;
    const defs = [
      { key: 'opening', name: '开局', range: oe >= 1 ? '第 1–' + oe + ' 手' : '未进入' },
      { key: 'main', name: '中盘', range: (es - 1) >= (oe + 1) ? '第 ' + (oe + 1) + '–' + (es - 1) + ' 手' : '未进入' },
      { key: 'endgame', name: '尾盘', range: es <= total ? '第 ' + es + '–' + total + ' 手' : '未进入' }
    ];
    return defs.map(def => {
      const b = a && a.B && a.B.phases && a.B.phases[def.key];
      const w = a && a.W && a.W.phases && a.W.phases[def.key];
      const pack = s => {
        if (!s || !s.keyTotal) return { n: s ? (s.nEval || 0) : 0, hit: 0, total: 0, rate: null };
        return { n: s.nEval || 0, hit: s.keyHit || 0, total: s.keyTotal || 0, rate: s.keyRate };
      };
      return { key: def.key, name: def.name, range: def.range, B: pack(b), W: pack(w) };
    });
  }

  // ---- 局势转折点 ----
  function computeTurnRows(a) {
    const moves = (a && a.moves) || [];
    const blackWin = m => {
      if (!m || m.evalMissing || m.opening || m.terminal || m.postTerminal) return null;
      if (typeof m.wAfterPlayed !== 'number' || !isFinite(m.wAfterPlayed)) return null;
      return m.side === 'W' ? 1 - m.wAfterPlayed : m.wAfterPlayed;
    };
    const swings = [];
    for (let i = 1; i < moves.length; i++) {
      const m = moves[i], prev = moves[i - 1];
      const w0 = blackWin(prev), w1 = blackWin(m);
      if (w0 === null || w1 === null) continue;
      // v319：一选/无损失着法（L<=3pp）不标转折：跨局面搜索有 3–5pp 级抖动，
      // 一枚引擎一选却因位置值 ±几 pp 被判「转折」既不合理，也会和「极/优」评级互相矛盾。
      const loss = (typeof m.L === 'number' && isFinite(m.L)) ? m.L : 0;
      if (loss <= 0.03) continue;
      const d = w1 - w0;
      if (Math.abs(d) <= 0.03) continue;
      swings.push({ index: i, ply: i + 1, m: m, before: w0, after: w1, delta: d, abs: Math.abs(d) });
    }
    swings.sort((x, y) => y.abs - x.abs);
    const picked = swings.slice(0, 3).sort((x, y) => x.ply - y.ply);
    return picked.map(x => {
      const sideName = x.m.side === 'B' ? '黑方' : '白方';
      const pp = Math.round(x.delta * 100);
      let text;
      if (x.delta > 0) {
        if (x.m.side === 'B') text = x.before < 0.5 && x.after >= 0.5 ? '黑方反超、转占优' : '黑方好手，优势扩大';
        else text = x.before < 0.5 && x.after >= 0.5 ? '白方重大失误，黑方反超' : '白方失误，黑方追回';
      } else {
        if (x.m.side === 'W') text = x.before > 0.5 && x.after <= 0.5 ? '白方反超、转占优' : '白方好手，优势扩大';
        else text = x.before > 0.5 && x.after <= 0.5 ? '黑方重大失误，白方反超' : '黑方失误，白方追回';
      }
      return {
        ply: x.ply, side: x.m.side, sideName: sideName, point: x.m.point || coordOf(x.m.x, x.m.y),
        before: x.before, after: x.after, delta: x.delta, deltaPp: pp, text: text,
        phase: x.m.phase || 'main'
      };
    });
  }

  // ---- 棋风 / 威胁链 / 防守应对 ----
  function computeStyleAndChains(moves, threats) {
    const sides = ['B', 'W'];
    const result = {};
    for (const side of sides) {
      const counts = { openTwo: 0, openThree: 0, four: 0, openFour: 0, five: 0 };
      const items = [];
      let curChain = 0, maxChain = 0;
      for (let i = 0; i < moves.length; i++) {
        const m = moves[i], th = threats[i];
        if (!m || m.side !== side || !th) continue;
        const k = th.kind;
        if (counts[k] !== undefined) counts[k]++;
        if (KIND_RANK[k] >= KIND_RANK.openTwo) {
          items.push({ ply: i + 1, point: m.point || coordOf(m.x, m.y), kind: k, label: KIND_LABEL[k] });
        }
        if (k === 'openThree' || k === 'four' || k === 'openFour' || k === 'five') {
          curChain++;
          if (curChain > maxChain) maxChain = curChain;
        } else {
          curChain = 0;
        }
      }
      const mainThreats = items.slice().sort((x, y) => {
        const dr = KIND_RANK[y.kind] - KIND_RANK[x.kind];
        return dr !== 0 ? dr : (y.ply - x.ply);
      }).slice(0, 6);
      result[side] = {
        counts: counts,
        attacks: counts.openThree + counts.four + counts.openFour + counts.five,
        significant: counts.openThree + counts.four + counts.openFour + counts.five,
        chain: { maxLen: maxChain, totalSig: counts.openThree + counts.four + counts.openFour + counts.five, items: mainThreats }
      };
    }
    // 防守应对：对手每一手显著威胁（活三/冲四/活四）后的我方下一手
    for (const side of sides) {
      const opp = side === 'B' ? 'W' : 'B';
      const def = { threats: 0, blocked: 0, counter: 0, leak: 0, details: [] };
      for (let i = 0; i < moves.length; i++) {
        const m = moves[i], th = threats[i];
        if (!m || m.side !== opp || !th) continue;
        if (th.kind !== 'openThree' && th.kind !== 'four' && th.kind !== 'openFour') continue;
        if (i + 1 >= moves.length) continue; // 对手威胁后没有下一手（终局）
        const rep = moves[i + 1], rth = threats[i + 1];
        if (!rep || rep.side !== side) continue;
        def.threats++;
        const rIdx = idxOf(rep.x, rep.y);
        let outcome = 'leak';
        if (rep.allowWin) {
          outcome = 'leak';
        } else if (rth && rth.kind === 'five') {
          outcome = 'blocked';
        } else if (th.kind === 'openThree') {
          if (th.fourPoints && th.fourPoints.indexOf(rIdx) >= 0) outcome = 'blocked';
          else if (rth && (rth.kind === 'four' || rth.kind === 'openFour')) outcome = 'counter';
        } else {
          // 对手冲四/活四：单成五点被占 → 封堵；双成点（活四/双四）一子难尽封
          if (th.winPts && th.winPts.length === 1 && th.winPts[0] === rIdx) outcome = 'blocked';
          else if (rth && (rth.kind === 'four' || rth.kind === 'openFour')) outcome = 'counter';
        }
        def[outcome]++;
        def.details.push({ ply: i + 1, point: m.point || coordOf(m.x, m.y), kind: th.kind, replyPly: i + 2,
          replyPoint: rep.point || coordOf(rep.x, rep.y), outcome: outcome });
      }
      result[side].defense = def;
    }
    // 棋风标签：风格只描述进攻/防守倾向，不混用「防守偏弱」等能力短板词
    for (const side of sides) {
      const r = result[side];
      const att = r.attacks, blk = r.defense.blocked;
      let label = '攻守均衡型';
      if (r.defense.threats === 0 && att < 2) label = '样本较少';
      else if (blk >= att + 2) label = '稳守反击型';
      else if (att >= blk + 2) label = '主动进攻型';
      r.styleLabel = label;
      r.summary = label + '：主动进攻 ' + att + ' 次（活三 ' + r.counts.openThree + ' · 冲四 ' + r.counts.four +
        ' · 活四 ' + r.counts.openFour + ' · 成五 ' + r.counts.five + '），化解对手显著威胁 ' + blk +
        ' 次（反先 ' + r.defense.counter + ' 次、未及时封堵 ' + r.defense.leak + ' 次），活二 ' + r.counts.openTwo + ' 次。';
      const c = r.chain;
      r.chainText = c.totalSig === 0
        ? '本局未形成活三及以上显著威胁'
        : ('最大连续威胁 ' + c.maxLen + ' 手 · 共 ' + c.totalSig + ' 次显著威胁' +
          (c.maxLen >= 3 ? '，连续施压能力较强' : (c.totalSig >= 3 ? '，多波次进攻' : '，威胁较分散')));
      r.defenseText = r.defense.threats === 0
        ? '对手本局未形成活三及以上显著威胁'
        : ('对手显著威胁 ' + r.defense.threats + ' 次：及时封堵 ' + r.defense.blocked +
          ' 次、反先 ' + r.defense.counter + ' 次、未及时封堵 ' + r.defense.leak + ' 次');
    }
    return result;
  }

  // ---- VCF / VCT 有限搜索 ----
  function makeCtx(maxNodes, ms) {
    return { nodes: 0, maxNodes: maxNodes, deadline: Date.now() + ms, truncated: false };
  }
  function tickCtx(ctx) {
    if (ctx.nodes++ > ctx.maxNodes || Date.now() > ctx.deadline) { ctx.truncated = true; return false; }
    return true;
  }
  function candidateThreatMoves(board, color, ruleKey, includeOpenThree, limit, ctx) {
    const map = new Map();
    const needOwn = includeOpenThree ? 2 : 3;
    for (let li = 0; li < LINES.length; li++) {
      const line = LINES[li];
      let own = 0, ok = true;
      for (let k = 0; k < 5; k++) {
        const v = board[line[k]];
        if (v === color) own++;
        else if (v !== E) { ok = false; break; }
      }
      if (!ok || own < needOwn) continue;
      for (let k = 0; k < 5; k++) {
        const idx = line[k];
        if (board[idx] !== E) continue;
        const x = idx % N, y = (idx / N) | 0;
        const center = 7 - Math.max(Math.abs(x - 7), Math.abs(y - 7));
        const cur = map.get(idx);
        if (cur) { cur.score += own * 2; }
        else map.set(idx, { x: x, y: y, idx: idx, score: own * 2 + center });
      }
    }
    let arr = Array.from(map.values());
    arr.sort((a, b) => b.score - a.score);
    if (arr.length > limit) {
      arr = arr.slice(0, limit);
      if (ctx) ctx.truncated = true;
    }
    return arr;
  }
  function openFourPointsAllForMove(board, x, y, c, ruleKey) {
    const orig = idxOf(x, y);
    const set = new Set();
    for (const [dx, dy] of DIRS) {
      openFourPointsInDir(board, x, y, dx, dy, c, ruleKey, orig).forEach(i => set.add(i));
    }
    return Array.from(set);
  }
  function placeMove(board, x, y, c, ruleKey) {
    board[idxOf(x, y)] = c;
    if (c === B && hasForbiddenForBlack(ruleKey) && !isWinAt(board, x, y, c, ruleKey) &&
        isBlackForbidden(board, x, y, ruleKey)) {
      board[idxOf(x, y)] = E;
      return false;
    }
    return true;
  }

  // VCF：只允许连续冲四（含活四/双四）与成五
  function vcfSearch(board, color, ruleKey, depth, ctx) {
    if (depth <= 0) return null;
    if (!tickCtx(ctx)) return null;
    const opp = other(color);
    const myWins = allWinningPoints(board, color, ruleKey);
    if (myWins.length) {
      const i = myWins[0];
      return { line: [{ x: i % N, y: (i / N) | 0, side: sideOf(color), kind: 'five' }] };
    }
    if (allWinningPoints(board, opp, ruleKey).length) return null;
    const cands = candidateThreatMoves(board, color, ruleKey, false, 24, ctx);
    for (const mv of cands) {
      if (!placeMove(board, mv.x, mv.y, color, ruleKey)) continue;
      const wp = winPointsThrough(board, mv.x, mv.y, color, ruleKey);
      if (wp.all.length >= 2) {
        const wi = wp.all[0];
        board[mv.idx] = E;
        return { line: [
          { x: mv.x, y: mv.y, side: sideOf(color), kind: 'four' },
          { x: wi % N, y: (wi / N) | 0, side: sideOf(color), kind: 'five' }
        ] };
      }
      if (wp.all.length === 1) {
        const wi = wp.all[0], wx = wi % N, wy = (wi / N) | 0;
        board[wi] = opp;
        if (!isWinAt(board, wx, wy, opp, ruleKey)) {
          const sub = vcfSearch(board, color, ruleKey, depth - 1, ctx);
          if (sub) {
            board[wi] = E; board[mv.idx] = E;
            return { line: [
              { x: mv.x, y: mv.y, side: sideOf(color), kind: 'four' },
              { x: wx, y: wy, side: sideOf(opp), kind: 'block' }
            ].concat(sub.line) };
          }
        }
        board[wi] = E;
      }
      board[mv.idx] = E;
    }
    return null;
  }

  // VCT：允许活三 / 冲四 / 活四 / 成五；防守方枚举活四形成点、反先冲四与立即成五
  function vctSearch(board, color, ruleKey, depth, ctx) {
    if (depth <= 0) return null;
    if (!tickCtx(ctx)) return null;
    const opp = other(color);
    const myWins = allWinningPoints(board, color, ruleKey);
    if (myWins.length) {
      const i = myWins[0];
      return { line: [{ x: i % N, y: (i / N) | 0, side: sideOf(color), kind: 'five' }] };
    }
    if (allWinningPoints(board, opp, ruleKey).length) return null;
    const cands = candidateThreatMoves(board, color, ruleKey, true, 12, ctx);
    for (const mv of cands) {
      if (!placeMove(board, mv.x, mv.y, color, ruleKey)) continue;
      const wp = winPointsThrough(board, mv.x, mv.y, color, ruleKey);
      if (wp.all.length >= 2) {
        const wi = wp.all[0];
        board[mv.idx] = E;
        return { line: [
          { x: mv.x, y: mv.y, side: sideOf(color), kind: 'four' },
          { x: wi % N, y: (wi / N) | 0, side: sideOf(color), kind: 'five' }
        ] };
      }
      if (wp.all.length === 1) {
        const wi = wp.all[0], wx = wi % N, wy = (wi / N) | 0;
        board[wi] = opp;
        let defWin = false;
        if (opp === B && hasForbiddenForBlack(ruleKey)) defWin = true; // 不应发生；保守视为封堵失败
        if (!defWin && !isWinAt(board, wx, wy, opp, ruleKey)) {
          const sub = vctSearch(board, color, ruleKey, depth - 1, ctx);
          if (sub) {
            board[wi] = E; board[mv.idx] = E;
            return { line: [
              { x: mv.x, y: mv.y, side: sideOf(color), kind: 'four' },
              { x: wx, y: wy, side: sideOf(opp), kind: 'block' }
            ].concat(sub.line) };
          }
        }
        board[wi] = E;
      } else {
        // 活三：列出对手所有有效的防守/反先应手
        const replyIdxs = new Set();
        openFourPointsAllForMove(board, mv.x, mv.y, color, ruleKey).forEach(i => replyIdxs.add(i));
        allWinningPoints(board, opp, ruleKey).forEach(i => replyIdxs.add(i));
        const oppFour = candidateThreatMoves(board, opp, ruleKey, false, 16, ctx);
        oppFour.forEach(c => replyIdxs.add(c.idx));
        // 若没有任何四威胁形成点，说明不是有效活三
        if (replyIdxs.size) {
          const replies = Array.from(replyIdxs);
          let forced = true, sampleReply = -1, sampleSub = null;
          for (const ri of replies) {
            if (board[ri] !== E) continue;
            const rx = ri % N, ry = (ri / N) | 0;
            if (!placeMove(board, rx, ry, opp, ruleKey)) continue; // 禁手点不能作为防守
            const defWins = isWinAt(board, rx, ry, opp, ruleKey);
            let sub = null;
            if (!defWins) sub = vctSearch(board, color, ruleKey, depth - 1, ctx);
            board[ri] = E;
            if (defWins || !sub) { forced = false; break; }
            if (sampleReply < 0) { sampleReply = ri; sampleSub = sub; }
          }
          if (forced && sampleReply >= 0 && sampleSub) {
            board[mv.idx] = E;
            return { line: [
              { x: mv.x, y: mv.y, side: sideOf(color), kind: 'openThree' },
              { x: sampleReply % N, y: (sampleReply / N) | 0, side: sideOf(opp), kind: 'block' }
            ].concat(sampleSub.line) };
          }
        }
      }
      board[mv.idx] = E;
    }
    return null;
  }

  function summarizeSearch(res, ctx, maxDepth) {
    if (res && res.line && res.line.length) {
      const first = res.line[0];
      const seq = res.line.map(s => coordOf(s.x, s.y));
      const attackerSide = first.side;
      const attackerPlies = res.line.filter(s => s.side === attackerSide).length;
      return {
        found: true, first: coordOf(first.x, first.y), firstX: first.x, firstY: first.y,
        line: seq, rawLine: res.line, attackerPlies: attackerPlies,
        bounded: !!ctx.truncated, depth: maxDepth
      };
    }
    return {
      found: false, first: null, line: [], rawLine: [], attackerPlies: 0,
      truncated: !!ctx.truncated, depth: maxDepth
    };
  }

  function analyzePosition(a, moves, threats, plyBefore, side, ruleKey) {
    // plyBefore: 落子前已完成的实际手数（board 放前 plyBefore 手）；side 为轮到方
    const board = new Int8Array(N * N);
    const upto = Math.max(0, Math.min(plyBefore, moves.length));
    for (let i = 0; i < upto; i++) {
      const m = moves[i];
      if (!m || !Number.isFinite(m.x) || !Number.isFinite(m.y) || !inb(m.x, m.y)) continue;
      if (board[idxOf(m.x, m.y)] === E) board[idxOf(m.x, m.y)] = colorOf(m.side);
    }
    const color = colorOf(side);
    const boardCount = board.reduce((n, v) => n + (v ? 1 : 0), 0);
    const base = {
      plyBefore: plyBefore, side: side, sideName: side === 'B' ? '黑方' : '白方',
      title: (plyBefore <= 0 ? '开局局面' : ('第 ' + plyBefore + ' 手' + (plyBefore < moves.length ? '落子前' : '后') + ' · 轮到' + (side === 'B' ? '黑方' : '白方'))),
      vcf: null, vct: null, skipped: false
    };
    if (boardCount < 4) {
      base.skipped = true;
      base.vcf = { found: false, first: null, line: [], attackerPlies: 0, truncated: false, depth: 8, insufficient: true };
      base.vct = { found: false, first: null, line: [], attackerPlies: 0, truncated: false, depth: 4, insufficient: true };
      return base;
    }
    // VCF
    let ctx = makeCtx(18000, 320);
    let res = vcfSearch(board, color, ruleKey, 8, ctx);
    base.vcf = summarizeSearch(res, ctx, 8);
    // 已找到 VCF 时不再跑 VCT；未找到则跑 VCT
    if (base.vcf.found) {
      base.vct = { skipped: true, reason: 'vcf', found: false, first: null, line: [], attackerPlies: 0, truncated: false, depth: 4 };
    } else {
      ctx = makeCtx(12000, 500);
      res = vctSearch(board, color, ruleKey, 4, ctx);
      base.vct = summarizeSearch(res, ctx, 4);
      // 若 VCT 找到的线路只用冲四/成五（没有活三），按更严格口径仍算 VCT 检出，界面标注 VCT 即可
    }
    return base;
  }

  function pickVcfVctPositions(a) {
    const moves = (a && a.moves) || [];
    const total = moves.length;
    if (!total) return { mid: null, end: null };
    let midPly = null;
    let bestLoss = -1;
    for (let i = 0; i < total; i++) {
      const m = moves[i];
      if (!m || m.phase !== 'main' || m.evalMissing || m.terminal || m.postTerminal || m.counted === false) continue;
      if (typeof m.L !== 'number' || !isFinite(m.L)) continue;
      if (m.L > bestLoss) { bestLoss = m.L; midPly = i + 1; }
    }
    if (midPly === null) {
      const pInfo = (a && a.phaseInfo) || {};
      const oe = Number.isFinite(pInfo.openingEnd) ? Math.max(0, Math.min(pInfo.openingEnd, total)) : Math.min(15, total);
      midPly = Math.min(total + 1, oe + 1);
    }
    const midSide = midPly <= total ? moves[midPly - 1].side : (total % 2 === 0 ? 'B' : 'W');
    let endPly, endSide;
    if (a.terminalPly && a.terminalPly >= 1 && a.terminalPly <= total) {
      endPly = a.terminalPly;
      endSide = moves[endPly - 1].side;
    } else {
      endPly = total + 1;
      endSide = total % 2 === 0 ? 'B' : 'W';
    }
    return {
      mid: { plyBefore: midPly - 1, side: midSide, label: '中盘关键局面' },
      end: { plyBefore: endPly - 1, side: endSide, label: '终局前局面' }
    };
  }

  function computeVcfVct(a, threats, ruleKey) {
    const moves = (a && a.moves) || [];
    const picks = pickVcfVctPositions(a);
    const make = (pick, fallbackLabel) => {
      if (!pick) return null;
      const r = analyzePosition(a, moves, threats, pick.plyBefore, pick.side, ruleKey);
      r.label = pick.label || fallbackLabel;
      return r;
    };
    return { mid: make(picks.mid, '中盘关键局面'), end: make(picks.end, '终局前局面') };
  }

  // ---- 总入口 ----
  function insightDerivedFacts(a, ruleKey, opts) {
    if (!a || !Array.isArray(a.moves) || !a.moves.length) return null;
    const rk = ruleKey || a.ruleKey || 'freestyle';
    const moves = a.moves;
    const threats = scanMoveThreats(moves, rk);
    const placement = computePlacement(moves);
    const phases = computePhases(a);
    const turnRows = computeTurnRows(a);
    const style = computeStyleAndChains(moves, threats);
    const out = {
      ruleKey: rk, placement: placement, phases: phases, turnRows: turnRows, style: style,
      threatByPly: threats, vcfVct: null
    };
    if (opts && opts.withVcfVct) {
      out.vcfVct = computeVcfVct(a, threats, rk);
    }
    return out;
  }

  const API = {
    N: N, B: B, W: W,
    insightDerivedFacts: insightDerivedFacts,
    _internal: {
      scanMoveThreats: scanMoveThreats,
      classifyPlaced: classifyPlaced,
      isWinAt: isWinAt,
      allWinningPoints: allWinningPoints,
      winPointsThrough: winPointsThrough,
      openFourPointsAllForMove: openFourPointsAllForMove,
      computePlacement: computePlacement,
      computeTurnRows: computeTurnRows,
      computePhases: computePhases,
      coordOf: coordOf
    }
  };
  if (typeof module !== 'undefined' && module.exports) module.exports = API;
  global.QJInsightFactsCore = API;
})(typeof window !== 'undefined' ? window : globalThis);
  /* QJ_INSIGHT_FACTS_END */

  // 复盘衍生分析缓存：轻量 / 含 VCF-VCT 各占一个槽，互不覆盖；同一份分析结果只算一次。
  const _insightFactsCache = { q: null, s: null };
  function insightDerivedFactsCached(a, withSearch) {
    if (!a || !window.QJInsightFactsCore) return null;
    const slot = withSearch ? 's' : 'q';
    const mvs = a.moves || [];
    let code = '';
    for (let i = 0; i < mvs.length; i++) code += (mvs[i].point || '');
    const key = [a.analyzedCount || 0, mvs.length, insightRuleKey || '', code, withSearch ? 'S' : 'Q'].join('|');
    const hit = _insightFactsCache[slot];
    if (hit && hit.a === a && hit.key === key) return hit.val;
    try {
      const val = window.QJInsightFactsCore.insightDerivedFacts(a, insightRuleKey, { withVcfVct: !!withSearch });
      _insightFactsCache[slot] = { a: a, key: key, val: val };
      return val;
    } catch (e) {
      return null;
    }
  }

  // 一句话失误归因：把四个并列计数翻成「第几手、哪一方、错在哪、损失多少」。
  function insightMoveReason(m, mv, ply) {
    if (!m || !mv) return '';
    // B3/B4：规则终局手只记结果，其后手数整行不计分；两类都不能再挂事件判语
    // （旧版终局手即使 key 改成 good，allowWin 仍为 true，会输出「漏防…胜率 −0%」）。
    // v19：未分析手同样不生成归因。
    if (m.terminal || m.postTerminal || m.evalMissing) return '';
    const at = '第 ' + ply + ' 手 ' + G.coord(mv.x, mv.y);
    const loss = Math.round((m.Le === null || m.Le === undefined ? (m.L || 0) : m.Le) * 100);
    if (m.allowWin) return at + ' 漏防对方杀点，胜率 −' + loss + '%';
    if (m.missedWin) return at + ' 放走必胜，胜率 −' + loss + '%';
    if (m.key === 'blunder') return at + ' 判成败着，胜率 −' + loss + '%';
    if (m.key === 'mistake') return at + ' 判成失误，胜率 −' + loss + '%';
    if (m.key === 'imprecise') return at + ' 不够精确，胜率 −' + loss + '%';
    return '';
  }
  // 本局表现分：0–100，与长期等级分完全分离。样本不足时仍给参考分，但不写等级样本。
  function insightPerformance(s) {
    if (!s || !s.nEval) return null;
    const asl = Math.max(0, Number(s.ASLw) || 0);
    const penalty = asl * 220 + (Number(s.blunderPer100) || 0) * 0.9 +
      (Number(s.missDefense) || 0) * 2.5 + (Number(s.missedWin) || 0) * 1.5;
    const score = Math.max(0, Math.min(100, Math.round(100 - penalty)));
    const tips = [];
    if (s.missDefense) tips.push('漏防 ' + s.missDefense + ' 手：先看对方冲四/活三的必防点');
    if (s.missedWin) tips.push('放走必胜 ' + s.missedWin + ' 手：优势局面先算自己的连续杀');
    if (s.blunderPer100 >= 10) tips.push('败着 ' + s.blunderPer100.toFixed(1) + '/百手：落子前核对一选与实战差');
    if (s.keyRate < 0.35) tips.push('一选命中 ' + Math.round(s.keyRate * 100) + '%：复盘时优先记引擎一选');
    if (!tips.length) tips.push('保持当前节奏，继续用评级模式积累同规则族样本');
    return { score: score, tips: tips.slice(0, 3), small: s.nEval < 8 };
  }
  function renderInsightPerformance(a) {
    const box = $('#insight-performance'); if (!box || !a) return;
    const row = (side, name) => {
      const p = insightPerformance(side === 'B' ? a.B : a.W);
      if (!p) return '<div class="perf-row"><b>' + name + '</b><span>暂无有效手</span></div>';
      return '<div class="perf-row"><div class="perf-score">' + p.score + '<small>/100</small></div>' +
        '<div><b>' + name + (p.small ? '（小样本参考）' : '') + '</b><div class="perf-tips">' +
        p.tips.map(t => '<span>· ' + esc(t) + '</span>').join('') + '</div></div></div>';
    };
    box.innerHTML = row('B', '黑方') + row('W', '白方') +
      '<div class="rp-note">本局表现分只看这一盘、有效手 &lt;8 也给参考分；长期等级分仍等样本够了再出，两者不混用。' +
      '表现分按胜率损失打分，好手率只算「极佳 + 优秀」（引擎一选）、「良好/本手」单列——两者口径不同，' +
      '出现「好手率 0% 但表现分较高」表示几乎没犯错但没给出引擎级一选，并非计算矛盾。</div>';
  }
  function insightTerminalNote() {
    const rule = insightAnalyzedRule || insightRuleKey;
    return (rule === 'forbidden' || isRenjuInsightRule(rule)) ? '（五连 / 禁手）' : '（五连）';
  }
  function renderInsightTerminal(a) {
    const box = $('#insight-terminal-banner'); if (!box) return;
    const t = a && a.terminalPly ? { ply: a.terminalPly, winner: a.terminalWinner } : insightTerminal;
    if (!t) { box.classList.remove('show'); box.textContent = ''; return; }
    box.classList.add('show');
    box.textContent = '规则终局：第 ' + t.ply + ' 手 ' + (t.winner || '终局') + insightTerminalNote() + '，其后手数不计分。';
  }
  // 逐手详情：用户复盘最需要「我该下哪、差多少、接下来怎么走」。
  function renderInsightMoveDetail(a) {
    const box = $('#insight-move-detail'); if (!box) return;
    const pos = insightPos;
    if (!pos || pos > insightMoves.length) { box.classList.add('empty'); box.textContent = '点开某一手，查看引擎一选、胜率损失与推荐变化。'; return; }
    const row = insightRows[pos - 1] || {};
    const meta = a && a.moves[pos - 1];
    const actual = insightMoves[pos - 1];
    // 评级用的是「落子前」局面的引擎一选（analyzeInsight 的 rowStar）。
    // 详情面板此前取 row.best（落子后局面），于是出现「一选 I6、实战 I7 却判极佳」这种自相矛盾。
    const prevRow = pos > 1 ? insightRows[pos - 2] : null;
    const pvPoints = (prevRow && prevRow.pv || []).slice(0, 5);
    const pv = pvPoints.map(p => G.coord(p.x, p.y));
    let bestPoint = (prevRow && prevRow.best) || (pvPoints.length ? pvPoints[0] : null);
    if (!bestPoint && meta && meta.bestLine && meta.bestLine.length) {
      const cell = String(meta.bestLine[0] || '');
      const mm = /^([A-O])(\d{1,2})$/.exec(cell);
      if (mm) bestPoint = { x: mm[1].charCodeAt(0) - 65, y: 15 - Number(mm[2]) };
    }
    const loss = meta && typeof meta.L === 'number' ? meta.L.toFixed(3) : '—';
    const lossNet = meta && typeof meta.Le === 'number' ? meta.Le.toFixed(3) : '—';
    const rawBefore = meta && typeof meta.wBefore === 'number' ? Math.round(meta.wBefore * 100) + '%' : '—';
    const rawAfter = meta && typeof meta.wAfterPlayed === 'number' ? Math.round(meta.wAfterPlayed * 100) + '%' : '—';
    const tag = meta && meta.terminal ? '规则终局' : (meta && meta.postTerminal ? '终局后手数' :
      (meta && meta.forced ? '唯一防守' : (meta && meta.trivialWin ? '成五手' :
      (meta && meta.deadWater ? '局末死水' : (meta && meta.flat ? '多解一选' : '')))));
    box.classList.remove('empty');
    box.innerHTML = '<div class="imd-head"><b>第 ' + pos + ' 手 · ' + (pos % 2 === 1 ? '黑' : '白') + '方 ' + G.coord(actual.x, actual.y) + '</b>' +
      (tag ? '<span class="imd-tag">' + esc(tag) + '</span>' : '<span class="imd-tag">逐手复盘</span>') + '</div>' +
      '<div class="imd-grid">' +
      '<div class="imd-item"><span>落子前引擎一选</span><b>' + (bestPoint ? G.coord(bestPoint.x, bestPoint.y) : '—') + '</b></div>' +
      '<div class="imd-item"><span>L 值（胜率损失）</span><b>' + loss + '</b></div>' +
      '<div class="imd-item"><span>扣噪声后</span><b>' + lossNet + '</b></div>' +
      '<div class="imd-item"><span>实战落点</span><b>' + G.coord(actual.x, actual.y) + '</b></div>' +
      '</div><div class="imd-raw">引擎原始胜率（行棋方视角）：落子前 ' + rawBefore + ' → 落子后 ' + rawAfter +
      '；页面胜率为固定黑方视角的引擎绝对值，杀棋直接判 100% / 0%。</div>' +
      '<div class="imd-pv"><span class="im-pv-line">落子前推荐变化（前 5 手）</span>' +
      (pv.length ? pv.map(c => '<span class="pv-chip">' + esc(c) + '</span>').join('<span class="pv-arrow">→</span>') : '本手无推荐变化') + '</div>';
  }

  // v292：分析线程内核与 Rapfi 044 引擎内核脚本全部内嵌在 app.js 中，直接在本机组装
  // Blob Worker 启动，不再 fetch insight-worker.js / engine/*.js —— 网络抖动或 CDN 超时
  // 也不会再出现「引擎脚本装载失败：请求超时」。网络加载逻辑保留为内嵌缺失时的兜底。
  function qjEmbeddedWorkerBootSrc(engineBase, shareCode) {
    var wsrc = (typeof window.__QJ_WORKER_SRC__ === 'string') ? window.__QJ_WORKER_SRC__ : '';
    if (!/QJ_WORKER_VERSION = (9[3-9]|[1-9]\d\d)\b/.test(wsrc)) return '';
    var esrcs = window.__QJ_ENGINE_SRCS__ || {};
    if (!esrcs['rapfi-single-044-simd128.js'] || !esrcs['rapfi-multi-044-simd128.js']) return '';
    var esrcsJson = JSON.stringify(esrcs).replace(/\u2028/g, '\\u2028').replace(/\u2029/g, '\\u2029');
    return [
      'self.__QJ_ENGINE_BASE__ = ' + JSON.stringify(engineBase) + ';',
      'self.__QJ_SHARECODE__ = ' + JSON.stringify(shareCode) + ';',
      'self.__QJ_ENGINE_SRCS__ = ' + esrcsJson + ';',
      'if (self.name === "em-pthread") {',
      '  var _msrc = (self.__QJ_ENGINE_SRCS__ || {})["rapfi-multi-044-simd128.js"];',
      '  if (_msrc) { (0, eval)(_msrc); } else {',
      '    var _eu = self.__QJ_ENGINE_BASE__ + "rapfi-multi-044-simd128.js";',
      '    if (self.__QJ_SHARECODE__) _eu += "?sharecode=" + encodeURIComponent(self.__QJ_SHARECODE__);',
      '    importScripts(_eu);',
      '  }',
      '} else {',
      wsrc,
      '}'
    ].join('\n');
  }

  // worker 加载失败后的统一重建入口：带去重保护（onerror + 顶层 fault 可能同时触发），
  // 最多重试 2 次，重建成功后由 booted 分支依据 insightPendingReplay 自动重跑任务。
  function rebuildInsightWorker(detail) {
    // 预热阶段（进入洞察页、尚未点开始）也会加载 worker；此时 insightBusy=false，
    // 过去因此跳过重建，导致红条一直挂着只能手动刷新。预热失败同样要自愈。
    if (insightRebuilding || insightWorkerRetries >= 3) return false;
    insightRebuilding = true;
    insightWorkerRetries++;
    // 只有真的有任务在跑才重放；预热阶段失败重建后不该替用户自动开一整局分析。
    insightPendingReplay = insightBusy ? 'scan' : (mode === 'ai' ? 'ai' : '');
    try { insightWorker && insightWorker.terminate(); } catch (e) {}
    try { if (insightWorkerObjectUrl) URL.revokeObjectURL(insightWorkerObjectUrl); } catch (e) {}
    insightWorkerObjectUrl = null;
    insightWorker = null; insightBooted = false; insightBootFailed = false;
    anBootLastStatus = ''; anWarmInProgress = false;
    insightProgressAt = 0; insightBootStartedAt = 0;
    const retryText = '分析线程加载失败（' + String(detail || '未知原因').slice(0, 100) + '），正在自动重建重试（第 ' + insightWorkerRetries + ' 次）…';
    $('#insight-status').textContent = retryText;
    try { qjBanner(retryText); } catch (e) {}
    setTimeout(() => {
      insightRebuilding = false;
      try { insightEnsureWorker(); } catch (e) {
        const t2 = '分析线程重建失败：' + (e && e.message || e) + '（界面 ' + QJ_BUILD + '）';
        $('#insight-status').textContent = t2; try { qjBanner(t2); } catch (e2) {}
      }
    }, 150);
    return true;
  }

  /* ---------- 多 Worker 并行洞察（无 COOP/COEP 时的多核加速） ----------
   * GitHub Pages 不发 COOP/COEP → crossOriginIsolated=false → Rapfi 只能单线程。
   * 但逐手洞察天然可并行：第 i 手只依赖前 i 手落子，与其他手的分析结果无关。
   * 这里把整局切成 N 段，每段一个独立 worker（各自单线程引擎），并行算完再按
   * ply 合并。分片消息复用现有 scan-progress / scan-done 收尾逻辑，评级/缓存/
   * 状态栏零改动。主 insightWorker 不参与，拆棋/AI/解题路径完全不受影响。
   */
  function insightParallelCaps() {
    const caps = typeof detectInsightCaps === 'function' ? detectInsightCaps() : (insightCaps || { cores: 1, isolated: false });
    // 已跨源隔离时主 worker 就是真多线程，无需并行池；单核也没有并行意义。
    if (caps.isolated || caps.cores < 2) return { shards: 0, cores: caps.cores };
    // 上限 4 片：每片一份 10MB 权重 + 哈希表，再多移动设备内存吃紧。
    return { shards: Math.min(4, caps.cores), cores: caps.cores };
  }
  function insightPoolTerminate() {
    insightPool.forEach(s => { try { s.worker.terminate(); } catch (e) {} try { if (s.url) URL.revokeObjectURL(s.url); } catch (e) {} });
    insightPool = []; insightPoolReady = 0; insightPoolActive = false; insightPoolMeta = null;
  }
  // meta: { token, moves, ruleId, budgetMs, skipOpening, options, watchdogMs, hashMb, total }
  // 返回 true 表示已启动并行（调用方应 return，不再走单 worker scan）。
  function insightParallelStart(meta) {
    const cap = insightParallelCaps();
    window.__qjParallelLast = 0;
    if (cap.shards < 2) return false;
    const total = meta.moves.length;
    if (total < 4) return false; // 手数太少，分片反而慢
    const shards = Math.min(cap.shards, total);
    insightPoolTerminate();
    insightPoolActive = true;
    insightPoolToken = meta.token;
    insightPoolMeta = Object.assign({}, meta, { shards: shards });
    let shareCode = '';
    try { shareCode = new URLSearchParams(location.search).get('sharecode') || ''; } catch (e) {}
    const engineBase = new URL('engine/', location.href).href;
    const scriptUrl = new URL('insight-worker.js?v=105' + (shareCode ? '&sharecode=' + encodeURIComponent(shareCode) : ''), location.href).href;
    const embeddedBoot = qjEmbeddedWorkerBootSrc(engineBase, shareCode);
    const useEmbeddedShard = !!embeddedBoot;
    const bootSrc = embeddedBoot || [
      'self.__QJ_ENGINE_BASE__ = ' + JSON.stringify(engineBase) + ';',
      'self.__QJ_SHARECODE__ = ' + JSON.stringify(shareCode) + ';',
      'self.onmessage = function(e) {',
      '  if (!e.data || e.data.cmd !== "__qj_bootstrap") return;',
      '  fetch(e.data.url, { cache: "no-store" }).then(function(r) {',
      '    if (!r.ok) throw new Error("HTTP " + r.status);',
      '    return r.text();',
      '  }).then(function(src) {',
      '    (0, eval)(src);',
      '    self.postMessage({ evt: "__qj_bootstrap_ok" });',
      '  }).catch(function(err) {',
      '    self.postMessage({ evt: "bootfail", message: "分片引擎装载失败：" + ((err && err.message) || err) });',
      '  });',
      '};'
    ].join('\n');
    // 每片独立 Blob URL（各自 eval 独立的 worker 实例，避免共享作用域）。
    const sent = [];
    for (let i = 0; i < shards; i++) {
      const from = Math.floor(i * total / shards) + 1;
      const to = Math.floor((i + 1) * total / shards);
      let url = null, worker = null, directShard = false;
      try { worker = new Worker(scriptUrl); directShard = true; } catch (eUrl) {}
      if (!worker) {
        try {
          url = URL.createObjectURL(new Blob([bootSrc], { type: 'text/javascript' }));
          worker = new Worker(url);
        } catch (e) {
          insightPoolTerminate();
          return false; // 创建失败 → 退回单 worker
        }
      }
      const shard = { worker: worker, url: url, from: from, to: to, idx: i, done: false, rows: [] };
      insightPool.push(shard);
      worker.onerror = (ev) => {
        const t = '分片 ' + (i + 1) + '/' + shards + ' 引擎错误：' + ((ev && ev.message) || '未知');
        if (insightPoolActive && meta.token === insightPoolToken) insightParallelFail(t);
      };
      worker.onmessage = e => {
        const m = e.data || {};
        if (!insightPoolActive || meta.token !== insightPoolToken) return;
        if (m.evt === '__qj_bootstrap_ok') {
          try { worker.postMessage({ cmd: 'boot', multi: false, threads: 1, hashMb: meta.hashMb }); } catch (er) {}
          return;
        }
        if (m.evt === 'booted') {
          insightPoolReady++;
          if (insightPoolReady === insightPool.length) insightParallelDispatch();
          return;
        }
        if (m.evt === 'bootfail') { insightParallelFail('分片引擎加载失败：' + (m.message || '未知')); return; }
        if (m.evt === 'scan-progress' && m.row && m.row.ply) {
          // 实时归位：复用主 handler 的同一套 row 写入，让棋盘/进度逐手推进。
          insightParallelApplyRow(m.row, m.done, m.total);
          return;
        }
        if (m.evt === 'scan-done') {
          shard.rows = m.rows || [];
          shard.done = true;
          insightParallelCollect(m);
          return;
        }
        if (m.evt === 'scanfail' || m.evt === 'scanfault' || m.evt === 'workerfault') {
          insightParallelFail('分片分析失败：' + (m.message || '未知'));
        }
      };
      // 关键：Blob 引导 Worker 只有收到 __qj_bootstrap 才会 eval insight-worker.js。
      // 旧实现漏发这条消息，4 个分片永远停在 boot 前，表现为「并行中但 0/12 不动」。
      try {
        if (directShard || useEmbeddedShard) worker.postMessage({ cmd: 'boot', multi: false, threads: 1, hashMb: meta.hashMb });
        else worker.postMessage({ cmd: '__qj_bootstrap', url: scriptUrl });
      } catch (e) { insightPoolTerminate(); return false; }
      sent.push(shard);
    }
    window.__qjParallelLast = shards; // 自检探针：记录本轮是否真正启用多 Worker 分片
    $('#insight-status').textContent = '正在用 ' + shards + ' 个引擎线程并行洞察…（多核加速）';
    return true;
  }
  // 全部分片 boot 完成后统一下发，避免早到的分片先算、后到的拖尾。
  function insightParallelDispatch() {
    const meta = insightPoolMeta;
    if (!meta || !insightPoolActive) return;
    insightPool.forEach(s => {
      try {
        s.worker.postMessage({
          cmd: 'scan', token: meta.token, moves: meta.moves, ruleId: meta.ruleId,
          budgetMs: meta.budgetMs, skipOpening: meta.skipOpening, options: meta.options,
          watchdogMs: meta.watchdogMs, startPly: s.from, endPly: s.to,
          shard: s.idx, shardCount: insightPool.length
        });
      } catch (e) { insightParallelFail('分片下发失败：' + (e && e.message || e)); }
    });
  }
  // 单个分片实时行归位：按 ply 写入 insightRows，刷新进度与棋盘（与主 handler 同口径）。
  function insightParallelApplyRow(row, done, total) {
    const prev = insightRows[row.ply - 1];
    const incomingEngine = !!(row && Number(row.nodes) > 0);
    const incomingPlaceholder = !!(row && (row.opening || row.terminal || row.postTerminal));
    if (prev && !prev.opening && Number(prev.nodes) > 0 && !incomingEngine && !incomingPlaceholder) return;
    insightRows[row.ply - 1] = row;
    // 进度按已归位的最大 ply 计，多片乱序到达也不会倒退。
    let maxDone = 0;
    for (let k = 0; k < insightRows.length; k++) if (insightRows[k]) maxDone = Math.max(maxDone, k + 1);
    insightSetProgress(maxDone, total || insightMoves.length);
    setInsightLastMove('第 ' + row.ply + ' 手：' + (row.opening ? '连珠定式' :
      (row.terminal || row.postTerminal ? '规则终局手' :
        '深度 ' + (row.depth || 0) + ' · ' + Number(row.nodes || 0).toLocaleString() + ' 节点')));
  }
  // 每片 scan-done 收集，全部到齐后合成一条 scan-done 投给主 worker 的 onmessage，
  // 完整复用现有收尾（评级归档 / 缓存 / 状态栏 / 终局游标回退）。
  function insightParallelCollect(lastMsg) {
    if (!insightPoolActive) return;
    if (!insightPool.every(s => s.done)) return;
    const meta = insightPoolMeta;
    const rows = [];
    for (let k = 0; k < meta.total; k++) rows.push(insightRows[k] || null);
    // 任何分片缺失真实引擎行 → 视为失败降级，绝不把残缺结果当成功归档。
    const engineRows = rows.filter(r => r && !r.opening && Number(r.nodes) > 0).length;
    if (engineRows === 0) { insightParallelFail('所有分片均无有效引擎结果'); return; }
    const merged = {
      evt: 'scan-done', token: meta.token, rows: rows,
      startPly: 1, endPly: meta.total, shard: 0, shardCount: 1,
      skipOpening: meta.skipOpening, protocolVersion: 4,
      deterministic: false, threads: insightPool.length, cutoff: (meta.options && meta.options.cutoff) || 'nodes',
      movetimeMs: meta.budgetMs || 0, nodesCap: (meta.options && meta.options.nodesCap) || 0,
      watchdogHits: 0, terminalPly: lastMsg && lastMsg.terminalPly || 0,
      terminalWinner: lastMsg && lastMsg.terminalWinner || null,
      hashAllocMb: meta.hashMb
    };
    insightPoolTerminate();
    // 交给主 handler 的 scan-done 分支做统一收尾。
    if (insightWorker && typeof insightWorker.onmessage === 'function') {
      insightWorker.onmessage({ data: merged });
    }
  }
  function insightParallelFail(text) {
    if (!insightPoolActive) return;
    const meta = insightPoolMeta;
    insightPoolTerminate();
    if (insightBusy && meta) {
      const full = text + '（并行分析已降级，可点「继续分析」改用单线程从第 ' + (insightRows.length + 1) + ' 手续算）';
      $('#insight-status').textContent = full;
      try { qjBanner(full); } catch (e) {}
    }
  }

  function insightEnsureWorker() {
    if (insightWorker) return insightWorker;
    var shareCode = '';
    try { shareCode = new URLSearchParams(location.search).get('sharecode') || ''; } catch (e) {}
    // 真实同源 URL Worker：pthread 派生、SW 隔离头、脚本加载与缓存全部走标准浏览器路径。
    var scriptUrl = new URL('insight-worker.js?v=105' +
      (shareCode ? '&sharecode=' + encodeURIComponent(shareCode) : '') +
      (insightWorkerRetries > 0 ? '&r=' + Date.now() + '_' + insightWorkerRetries : ''), location.href).href;
    try { anMigrateThreadsV315(); } catch (eMig) {}
    const caps = detectInsightCaps();
    let desiredT = caps.threadCap;
    let savedT = null;
    try { const v = Number(localStorage.getItem('qj_analysis_threads')); if (v >= 1 && v <= (caps.threadCap || 16)) savedT = v; } catch (e) {}
    const effT = savedT || desiredT || caps.threadCap || 1;
    // 跨源隔离可用即启用 multi-044（即便线程数设为 1，也享受后台协议线程非阻塞连续搜索，绝不被 300ms 切片重启）。
    const wantMulti = !!(insightAllowRealWorker && caps.isolated);
    insightBootMulti = wantMulti;
    insightBootThreads = wantMulti ? Math.max(1, Math.min(caps.threadCap || 16, effT)) : 1;
    insightBootHash = (typeof anSavedHash === 'function') ? anSavedHash() : (AN_HASH_DEFAULT || 512);

    insightWorkerObjectUrl = null;
    try {
      insightWorker = new Worker(scriptUrl);
    } catch (eDirect) {
      // 极端浏览器拒绝 URL Worker 时才回退内嵌 Blob 引导
      try {
        const engineBase = new URL('engine/', location.href).href;
        const embeddedBoot = qjEmbeddedWorkerBootSrc(engineBase, shareCode);
        if (!embeddedBoot) throw eDirect;
        insightWorkerObjectUrl = URL.createObjectURL(new Blob([embeddedBoot], { type: 'text/javascript' }));
        insightWorker = new Worker(insightWorkerObjectUrl);
      } catch (e) {
        const bootErr = '当前浏览器无法启动分析线程：' + (e && e.message || e);
        const is0 = $('#insight-status'); if (is0) is0.textContent = bootErr;
        if (anPendingStart) { anPendingStart = null; const as = $('#analysis-status'); if (as) as.textContent = bootErr; }
        anSetBootMask(true, bootErr);
        return null;
      }
    }
    insightWorker.onmessage = e => {
      const m = e.data || {};
      // ?diag=1 时把最近的 worker 事件显示在页面底部，便于定位「引擎加载中」卡在哪一步。
      if (/[?&]diag=1/.test(location.search)) {
        let dg = $('#qj-diag-events');
        if (!dg) {
          dg = document.createElement('div');
          dg.id = 'qj-diag-events';
          dg.style.cssText = 'position:fixed;left:0;bottom:0;z-index:99999;max-width:100%;background:#000;color:#0f0;font:12px monospace;white-space:pre-wrap;padding:4px';
          document.body.appendChild(dg);
        }
        dg.textContent = (m.evt || '?') + ' ' + (m.name || '') + ' ' + String(m.message || '').slice(0, 80)
          + '\n' + dg.textContent.slice(0, 500);
      }
      // 拆棋分析事件独立分发（自带 token 校验），不干扰洞察/解题的对局分支。
      analysisOnWorkerMessage(m);
      if (m.evt === '__qj_bootstrap_ok') {
        try {
          insightWorker.postMessage({
            cmd: 'boot', multi: insightBootMulti, threads: insightBootThreads, hashMb: insightBootHash
          });
        } catch (e) {}
        return;
      }
      // 解题页复用同一 worker：ai-done/ai-fail 先分流给解题判定，再走对局逻辑。
      if (typeof puzzleOnWorkerMessage === 'function') puzzleOnWorkerMessage(m);
      const assetName = m.name === 'wasm' ? (insightBootMulti ? '多线程引擎' : '单线程引擎') : 'NNUE 权重';
      // 首次加载/下载进度同步显示到拆棋页：拆棋页看不到隐藏的 #insight-status，
      // 旧实现只写洞察页状态 → 拆棋页永远停在「正在加载引擎权重（约 38MB）」，像卡死。
      const setEngineBootStatus = (txt) => {
        // 只要在下载/校验/读缓存，就重置「2 分钟无响应」计时——慢网有进度不算卡死。
        insightBootStartedAt = Date.now();
        anBootLastStatus = txt;
        const is = $('#insight-status');
        // 洞察页已经秒开显示本机缓存结果时，后台引擎预热进度不要再把结果状态文案顶掉。
        const preserveInsightStatus = !!(is && !insightBusy && insightCacheHasEngineData({ rows: insightRows }));
        if (is && !preserveInsightStatus) is.textContent = txt;
        const as = $('#analysis-status');
        if (anPendingStart) {
          if (as) as.textContent = txt;
          anSetBootMask(true, txt);
        } else if (anWarmInProgress && as && !anRunning) {
          // 后台预热不弹棋盘遮罩，只在状态条显示进度，用户仍可正常摆子操作。
          const av = $('#view-analysis');
          if (av && !av.classList.contains('hidden')) as.textContent = txt;
        }
      };
      if (m.evt === 'boot-status') {
        setEngineBootStatus(m.message || '正在加载引擎…');
      } else if (m.evt === 'asset-start') {
        const sizeHint = m.name === 'wasm'
          ? (insightBootMulti ? '约 1.3MB' : '约 1.2MB')
          : '约 40MB';
        setEngineBootStatus('正在下载 ' + assetName + '（' + sizeHint + '），首次使用会自动保存到本机…');
      } else if (m.evt === 'asset-download') {
        const mb = a => (a / 1048576).toFixed(1);
        const pct = m.total ? Math.round(m.loaded * 100 / m.total) : 0;
        const resume = m.resumed ? '（断点续传 ' + m.resumed + ' 块）' : '';
        setEngineBootStatus('正在下载并保存 ' + assetName + '：' + mb(m.loaded) + ' / ' + mb(m.total || m.loaded) + ' MB（' + pct + '%）' + resume + '…');
      } else if (m.evt === 'asset-verify') {
        setEngineBootStatus('正在校验 ' + assetName + ' 完整性（SHA-256）…');
      } else if (m.evt === 'asset-retry') {
        setEngineBootStatus(assetName + ' 副本异常，正在重新下载…');
      } else if (m.evt === 'asset-cached') {
        setEngineBootStatus('已从本机读取缓存（' + assetName + '），正在启动引擎…');
      } else if (m.evt === 'asset-saved') {
        setEngineBootStatus(assetName + ' 已保存到本机，正在启动引擎…');
      } else if (m.evt === 'booted') {
        insightBooted = true; insightBootFailed = false;
        // 明明请求了多线程，worker 却报告单线程：不再静默降级，明确提示用户。
        if (insightBootMulti && m.multi === false) {
          try { console.warn('[QJ] 请求多线程失败：worker 以单线程启动'); } catch (e) {}
          try { toast('多线程引擎未启动，当前为单线程；请刷新页面重试'); } catch (e) {}
        }
        anWarmInProgress = false;
        anBootLastStatus = '';
        try { localStorage.setItem('qj_engine_ready_once', '1'); } catch (e) {}
        anSetBootMask(false);
        try {
          if (sessionStorage.getItem('qj_iso_resume_an') === '1') {
            sessionStorage.removeItem('qj_iso_resume_an');
            setTimeout(function () {
              try { if (!anRunning && (location.hash || '').indexOf('analysis') >= 0 && typeof anStartAnalyze === 'function') anStartAnalyze(); } catch (eR) {}
            }, 220);
          }
        } catch (eS) {}
        if (!anRunning && !anPendingStart) {
          const as = $('#analysis-status');
          const av = $('#view-analysis');
          if (as && av && !av.classList.contains('hidden')) as.textContent = '引擎就绪 · 可分析';
        }
        // 启动成功：清掉之前「正在重建重试/加载失败」的红条，恢复正常标题。
        try { qjClearBanner(/分析线程加载失败|引擎加载失败|正在自动重建|线程重建失败|分析线程发生错误/); } catch (e) {}
        if (insightLastBootFallback) {
          const fbReason = insightLastBootFallback; insightLastBootFallback = '';
          try { console.warn('[QJ] 多线程引擎启动失败，已回退单线程：' + fbReason); } catch (e) {}
          try { toast('多线程启动失败，已切换单线程；刷新页面可重试'); } catch (e) {}
        }
        // worker 曾因加载失败重建过：这次 boot 成功后自动重跑被中断的任务，无需用户再点一次。
        if (insightPendingReplay) {
          const replay = insightPendingReplay;
          insightPendingReplay = '';
          if (replay === 'scan') {
            // 关键：worker 中途出错重建后必须从已完成手续算，不能 insightStart() 从头清空。
            // 否则多线程引擎偶发异常时，用户会看到「分析出来几手又没了、反复从头」。
            const done = insightRows.length;
            if (done > 0 && done < insightMoves.length) {
              $('#insight-status').textContent = '分析线程已自动恢复，从第 ' + (done + 1) + ' 手接着算… · 界面 ' + QJ_BUILD;
              setTimeout(() => { try { insightResumeScan(done + 1, '分析线程已恢复，从第 ' + (done + 1) + ' 手接着算…'); } catch (e) { qjReportError('恢复分析失败', e); } }, 60);
            } else {
              $('#insight-status').textContent = '分析线程已自动恢复，正在重新逐手洞察… · 界面 ' + QJ_BUILD;
              setTimeout(() => { try { insightStart(); } catch (e) {} }, 60);
            }
          } else if (replay === 'ai') {
            aiThinking = false;
            $('#insight-status').textContent = '分析线程已自动恢复，正在重新思考落子… · 界面 ' + QJ_BUILD;
            setTimeout(() => { try { aiMaybeMove(); } catch (e) {} }, 60);
          }
          return;
        }
        // 洞察页已有结果/正在分析时，booted 只报告引擎就绪，绝不能覆盖
        // 缓存恢复文案或逐手分析状态（否则重进页面会看到「已完成」却写「可以开始洞察」）。
        const insightWorkVisible = $('#insight-work') && !$('#insight-work').classList.contains('hidden');
        const hasInsightState = insightWorkVisible && (insightBusy || insightPaused || (insightRows && insightRows.length > 0));
        if (!hasInsightState) $('#insight-status').textContent = '引擎 Rapfi 0.44.01 已就绪，可以开始洞察。 · 界面 ' + QJ_BUILD;
        if (mode === 'ai') {
          if (aiCandidatePending && aiCandidateCtx) {
            const ctx = aiCandidateCtx;
            aiCandidatePending = false; aiCandidateCtx = null;
            aiEngineCandidates(ctx.count, ctx.prefer, ctx.matched);
          } else { aiThinking = false; aiMaybeMove(); }
        }
      } else if (m.evt === 'ai-candidates-done' && m.token === insightToken && mode === 'ai' && aiCandidatePending) {
        const ctx = aiCandidateCtx || { count: 2, prefer: [], matched: null };
        aiCandidateApply([...(ctx.prefer || []), ...(m.points || [])], ctx.matched);
      } else if (m.evt === 'ai-candidates-fail' && m.token === insightToken && mode === 'ai' && aiCandidatePending) {
        const ctx = aiCandidateCtx || { count: 2, prefer: [], matched: null };
        aiCandidateFallback(ctx.count, ctx.prefer, ctx.matched);
      } else if (m.evt === 'ai-progress' && m.token === insightToken && mode === 'ai') {
        aiLastInfo = m.message || aiLastInfo; renderAIPanel();
      } else if (m.evt === 'ai-done' && m.token === insightToken && mode === 'ai') {
        aiThinking = false;
        const mv = m.move;
        let applied = false;
        const fullPowerNow = aiIsFullPower(); // 落子前判定（落子后手数 +1，会越过满血期边界）
        if (mv && game && game.status === 'playing') {
          const res = G.playMove(game, mv.x, mv.y, aiActor());
          if (res.ok) {
            pushHistory(); applyState(res.state, true); applied = true;
            aiBanned = [];
            // 动态用时：按引擎实际耗时扣减本方时钟，并显示局面复杂度与预算
            aiLastMoveMs = m.elapsed || 0;
            aiClock = Math.max(0, aiClock - aiLastMoveMs);
            const cplx = m.complexity === 'complex' ? '复杂局面·多算' : (m.complexity === 'obvious' ? '明显手·速下' : (m.complexity === 'forced' ? '强制手·直落' : '标准'));
            const phase = fullPowerNow
              ? (AI_STYLES[aiStyle].fromStart ? AI_LEVELS[aiLevel].rating + ' · ' + AI_STYLES[aiStyle].label + ' · 开局满血' : '开局满血一选')
              : AI_LEVELS[aiLevel].rating + ' · ' + AI_STYLES[aiStyle].label;
            aiLastInfo = '引擎落子 ' + G.coord(mv.x, mv.y) + ' · 胜率 ' + Math.round((m.win || 0) * 100) + '% · ' + phase + ' · ' + cplx + ' · 用时 ' + (aiLastMoveMs / 1000).toFixed(1) + 's · 余 ' + fmtAiClock(aiClock);
            renderAIPanel();
            aiMaybeMove();
          } else if (aiBanned.length < 3) {
            aiBanned.push({ x: mv.x, y: mv.y });
            aiLastInfo = '落点被规则拒绝，已排除并重新思考…'; renderAIPanel();
            setTimeout(aiMaybeMove, 80);
          } else {
            aiLastInfo = '引擎连续给出不可用落点，请重开或换规则'; renderAIPanel();
            toast('引擎落点被规则拒绝，请重开或换规则');
          }
        } else {
          renderAIPanel();
        }
      } else if (m.evt === 'ai-fail' && m.token === insightToken && mode === 'ai') {
        aiThinking = false;
        aiLastInfo = '引擎失误：' + (m.message || '未知原因'); renderAIPanel();
        toast('引擎思考失败：' + (m.message || '未知原因'));
      } else if (m.evt === 'bootfail') {
        insightBootFailed = true;
        insightBusy = false;
        const bmsg = String(m.message || '');
        const scriptFail = /装载失败|脚本加载失败/.test(bmsg);
        // 只有真正的多线程引擎失败（权重下载/初始化）才回退单线程；
        // 线程脚本装载失败是网络问题，保持多线程配置重建重试，不能被误判成「多线程不可用」。
        if (!scriptFail && insightAllowRealWorker && insightBootMulti) {
          if (insightWorkerRetries < 1 && rebuildInsightWorker(bmsg)) return;
          insightAllowRealWorker = false;
          insightLastBootFallback = bmsg || '多线程引擎启动失败';
          try { console.warn('[QJ] 多线程引擎启动失败，回退单线程：' + bmsg); } catch (e) {}
          if (rebuildInsightWorker('多线程引擎不可用，已切换到单线程')) return;
        }
        // 引导脚本没装上 = 这具线程从未真正启动。留着它 insightEnsureWorker 会一直返回它，
        // 用户只能手动刷新。脚本类失败可以自愈重建；资产/WASM 失败重建只会反复重下 38MB，不重试。
        if (scriptFail && rebuildInsightWorker(bmsg)) return;
        const text = '引擎加载失败：' + (bmsg || '未知原因') + '（界面 ' + QJ_BUILD + '）';
        $('#insight-status').textContent = text;
        try { qjBanner(text); } catch (e) {}
        syncInsightControls();
      } else if (m.evt === 'scan-progress' && m.token === insightToken) {
        insightProgressAt = Date.now();
        const lastAt = insightLastProgressAt;
        insightLastProgressAt = Date.now();
        // ★ v31 兜底：绝不用「没有引擎结论的空壳行」覆盖已经算好的同一手。
        // 空壳行（nodes=0、blackWin=null）一旦回写，就会出现「胜率出来不到一秒又没了、
        // 逐手列表变回 —」。正常扫描每手只该有一次 progress；这里是防重复投递的最后一道闸。
        const rowIdx = (m.row && m.row.ply ? m.row.ply : 0) - 1;
        const prevRow = rowIdx >= 0 ? insightRows[rowIdx] : null;
        const incomingEngine = !!(m.row && Number(m.row.nodes) > 0);
        const incomingPlaceholder = !!(m.row && (m.row.opening || m.row.terminal || m.row.postTerminal));
        if (prevRow && !prevRow.opening && Number(prevRow.nodes) > 0 && !incomingEngine && !incomingPlaceholder) {
          return;
        }
        insightRows[m.row.ply - 1] = m.row;
        insightSetProgress(m.done, m.total);
        // 把每手实际耗时/深度摊开显示，用户能直接确认"设定 30 秒就真的算了 30 秒"。
        // 定式手/终局手没有真实 nodes，也要给一句对应说明——否则进度条涨到 8/81，
        // 这条文案却停在上一步甚至初始占位，看起来像引擎卡住/没准备。
        if (m.row && !m.row.opening && m.row.nodes > 0) {
          const dt = lastAt ? Math.max(0, (Date.now() - lastAt) / 1000) : 0;
          setInsightLastMove('第 ' + m.row.ply + ' 手：实际 ' + dt.toFixed(1) + ' 秒 · 深度 ' + (m.row.depth || 0)
            + ' · ' + Number(m.row.nodes || 0).toLocaleString() + ' 节点 · ' + Math.round((m.row.nps || 0) / 1000) + 'K nps');
        } else if (m.row && m.row.opening && Number(m.row.nodes) > 0) {
          setInsightLastMove('第 ' + m.row.ply + ' 手：定式局面已评估，用于判定第 ' + (m.row.ply + 1) + ' 手（第 5 手本身不计分）');
        } else if (m.row && m.row.opening) {
          setInsightLastMove('第 ' + m.row.ply + ' 手：连珠开局定式，已直接摆出，不计胜率');
        } else if (m.row && m.row.postTerminal) {
          setInsightLastMove('第 ' + m.row.ply + ' 手：规则终局后的手数，不计分');
        }
        // 每分析完一手，棋盘自动前进到该手并播放落子声
        if (m.done > insightPos) {
          insightPos = m.done;
          playStone(m.done % 2 === 1 ? B : W);
        }
        insightRenderThrottled();
      } else if (m.evt === 'scan-done' && m.token === insightToken) {
        if (insightAppliedTokens.has(m.token)) return;
        insightAppliedTokens.add(m.token);
        if (insightAppliedTokens.size > 24) insightAppliedTokens.delete(insightAppliedTokens.values().next().value);
        // 断点续算时 worker 只回传未完成区间，按起始手合并回已有结果。
        const startPly = Math.max(1, Number(m.startPly) || 1);
        // ★ v31 兜底：如果这一轮回传的行里没有任何真实引擎结论，而已有结果里有，
        // 说明这是重复投递的空扫描（旧 bug 的典型症状：完成瞬间逐手全变 —）。
        // 此时保留已有结果，不拿空壳覆盖。
        const incomingEngineRows = (m.rows || []).filter(r => r && !r.opening && Number(r.nodes) > 0).length;
        const currentEngineRows = insightRows.filter(r => r && !r.opening && Number(r.nodes) > 0).length;
        if (incomingEngineRows === 0 && currentEngineRows > 0) {
          insightBusy = false; insightPaused = false; insightPausedAt = 0;
          syncInsightControls();
          insightRender();
          return;
        }
        insightRows = insightRows.slice(0, startPly - 1).concat(m.rows || []);
        insightBusy = false;
        insightPaused = false; insightPausedAt = 0;
        insightLastNodesCap = m.nodesCap || 0;
        insightTerminal = m.terminalPly ? { ply: m.terminalPly, winner: m.terminalWinner || '规则终局' } : null;
        insightSetProgress(insightRows.length, insightMoves.length, true);
        const deep = insightRows.filter(r => r && !r.opening && r.nodes > 0);
        const secs = insightScanStartedAt ? Math.max(0, (Date.now() - insightScanStartedAt) / 1000) : 0;
        const maxDepth = deep.reduce((a, r) => Math.max(a, r.depth || 0), 0);
        setInsightLastMove('分析完成：' + deep.length + ' 手真实引擎计算 · 总耗时 ' + secs.toFixed(1)
          + ' 秒 · 平均 ' + (deep.length ? (secs / deep.length).toFixed(1) : '0.0') + ' 秒/手 · 最高深度 ' + maxDepth);
        const rn = (G.RULES.find(r => r.key === insightRuleKey) || {}).name || '无禁手';
        const skipped = insightSkipOpening ? ' · 连珠前 5 手已直接摆出且不计胜率' : '';
        const terminalNote = insightTerminal ? ' · 规则终局：第 ' + insightTerminal.ply + ' 手 ' + insightTerminal.winner + '（其后手数不计分）' : '';
        const usedOptions = insightOptions || readInsightOptions();
        const deterministicNote = m.deterministic
          ? ' · 可复现：单线程 / ' + (m.hashAllocMb || usedOptions.hashMb) + 'MB / 纯 ' + m.nodesCap + ' 节点（无时间截止）/ 每手清哈希'
          : (m.cutoff === 'movetime' ? ' · 最强：' + m.threads + ' 线程 / 每手 ' + (Math.round(m.movetimeMs || 0) / 1000) + 's 自定义（纯时间、无节点上限）/ 整局保留哈希'
            : (m.cutoff === 'hybrid' ? ' · 最强：' + m.threads + ' 线程 / movetime ' + Math.round((m.movetimeMs || 0) / 1000) + 's + ' + m.nodesCap + ' 节点上限 / 整局保留哈希'
              : ' · 快速预览：' + m.threads + ' 线程 / ' + m.nodesCap + ' 节点 / 整局保留哈希'));
        const watchdogNote = m.watchdogHits ? ' · 看门狗触发 ' + m.watchdogHits + ' 次（这些手已被强制截断）' : '';
        insightAnalysis = analyzeInsight();
        const requestedHash = usedOptions.hashMb;
        let hashNote = '';
        if (m.hashAllocMb) {
          const actual = m.hashAllocMb;
          hashNote = actual < requestedHash
            ? ' · 哈希表实配 ' + actual + ' MB（请求 ' + requestedHash + ' MB，设备内存不足已回退）'
            : ' · 哈希表 ' + actual + ' MB';
        }
        const evalCore = insightAnalysis ? ((insightAnalysis.B.nEval || 0) + (insightAnalysis.W.nEval || 0)) : 0;
        const forcedSkipped = insightAnalysis ? (insightAnalysis.forcedCount || 0) : 0;
        const ratingCommit = usedOptions.ratingMode ? commitRatingResult(insightAnalysis, usedOptions) : null;
        let ratingNote = ' · 自定义复盘不计评级';
        if (usedOptions.ratingMode) {
          if (!ratingCommit.attributed) {
            ratingNote = ratingCommit.reason === 'no-name'
              ? ' · 未填棋手姓名，本局不归档等级（请在棋手等级卡填写黑/白方）'
              : ' · 可评级手不足 8 手，仅出单局点评';
          } else {
            ratingNote = ' · 已归档 ' + ratingCommit.attributed + ' 名棋手（按姓名分别累计）';
          }
        }
        $('#insight-status').textContent = '洞察完成 · Rapfi 0.44.1 · ' + rn + ' · 共录入 ' + insightMoves.length + ' 手' + terminalNote +
          deterministicNote + watchdogNote + skipped +
          (forcedSkipped ? ' · ' + forcedSkipped + ' 手强制/成五手不计好手' : '') + hashNote + ratingNote + '。';
        if (insightActiveCacheKey && insightRows.length === insightMoves.length &&
            insightCacheHasEngineData({ rows: insightRows })) {
          // 只缓存真正含引擎结论的结果：残缺（全空）结果一旦入库，下次命中就是「只摆子不分析」。
          putInsightCache(insightActiveCacheKey, {
            rows: insightRows, terminal: insightTerminal, nodesCap: insightLastNodesCap,
            ruleKey: insightRuleKey, code: insightMoves.map(mv => G.coord(mv.x, mv.y)).join('')
          });
        }
        syncInsightControls(); // 完成态：暂停键禁用，避免留下点了没反应的按钮
        // ★ v27：分析完成后绝不主动触发版本刷新。
        // v25/v26 曾在这里（800ms+200ms ≈ 1 秒）调用 QJ_CHECK_UPDATE，一旦判定 stale
        // 就 location.replace 整页重载。重载后 #/insight 不会自动恢复可见棋谱/游标，
        // 用户看到的就是「胜率全出来了过一秒又憋回去、逐手变回 —」。
        // 版本送达完全交给 index.html 的定时 check()：它会在刷新闸门里识别
        // 「洞察结果正展示」并只给可点击的更新入口，由用户自己决定何时刷新，绝不强刷。
        try { if (window.QJ_FLUSH_INSIGHT_CACHE) window.QJ_FLUSH_INSIGHT_CACHE(); } catch (e) {}
        // 终局手/终局后手按规则没有引擎评估；进度自动停在最后一手时，右侧会全空，
        // 用户会误以为「根本没分析」。完成后把游标退回最后一手真正算过的手并显示说明。
        const viewRow = insightRows[insightPos - 1];
        if (insightTerminal && (!viewRow || viewRow.terminal || viewRow.postTerminal || !(viewRow.nodes > 0))) {
          for (let k = insightRows.length; k >= 1; k--) {
            const r = insightRows[k - 1];
            if (r && !r.opening && !r.terminal && !r.postTerminal && r.nodes > 0) { insightPos = k; break; }
          }
          $('#insight-status').textContent += ' 已跳至第 ' + insightPos + ' 手查看最后一手有效引擎评估（终局手按规则不评估）。';
        }
        insightRender();
        if (ratingCommit && ratingCommit.attributed) renderRating();
      } else if (m.evt === 'scanfail' && m.token === insightToken) {
        if (insightAppliedTokens.has(m.token)) return;
        insightAppliedTokens.add(m.token);
        insightBusy = false; insightPaused = false;
        syncInsightControls();
        $('#insight-status').textContent = '洞察失败：' + (m.message || '未知原因');
      } else if ((m.evt === 'workerfault' || m.evt === 'scanfault' || m.evt === 'aifault' || m.evt === 'candidatesfault') &&
                 (m.token === insightToken || (m.evt === 'workerfault' && m.token === 0))) {
        // worker 内部异常详情：让「进度卡住」变成看得见的错误信息。
        const label = m.evt === 'scanfault' ? '洞察' : (m.evt === 'aifault' ? 'AI 落子' : '分析线程');
        const text = label + '内部错误：' + (m.message || '未知原因') + '（界面 ' + QJ_BUILD + '）';
        $('#insight-status').textContent = text;
        try { qjBanner(text); } catch (e) {}
        if (!/^⚠/.test(document.title)) document.title = '⚠ ' + text;
        // 顶层 fault（token 0）尝试重建；scanfault/aifault 是函数内异常，重建也无益，仅显示详情。
        if (m.evt === 'workerfault' && rebuildInsightWorker(m.message)) return;
        insightBusy = false; insightPaused = false;
        syncInsightControls();
      }
    };
    // 把 worker 未捕获异常的完整信息暴露出来，避免「进度 0/N 卡住却看不出原因」的黑箱。
    // 顶层脚本加载失败时 message 常为空，这类偶发失败自动重建 worker 重试（最多 2 次），
    // 重建成功后由 booted 分支自动重跑被中断的洞察/AI 任务。
    insightWorker.onerror = (ev) => {
      const parts = [
        ev && ev.message,
        ev && ev.filename && ('@' + ev.filename.split('/').pop() + ':' + ev.lineno + ':' + ev.colno),
        ev && ev.error && (ev.error.stack || ev.error.message)
      ].filter(Boolean);
      const detail = parts.join(' ') || '脚本加载失败（无错误详情）';
      // 多线程引擎运行期异常 → 永久关闭多线程，后续重建走单线程路径，
      // 避免 pthread 子线程反复起不来、用户一直卡在加载。
      if (insightAllowRealWorker && insightBootMulti && !insightBooted) {
        insightAllowRealWorker = false;
        if (ev && typeof ev.preventDefault === 'function') ev.preventDefault();
      }
      const text = '分析线程发生错误：' + detail + '（界面 ' + QJ_BUILD + '）';
      $('#insight-status').textContent = text;
      try { qjBanner(text); } catch (e) {}
      if (!/^⚠/.test(document.title)) document.title = '⚠ ' + text;
      // 自动重建重试：仅当任务还在进行中（洞察分析或 AI 对弈）且未超次数。
      if (rebuildInsightWorker(detail)) return;
      insightBusy = false;
      syncInsightControls();
    };
    insightBootStartedAt = Date.now(); insightBootFailed = false;
    // 真实 URL Worker 与内嵌引导 Blob Worker 都会在脚本执行后立即注册 message 监听；
    // 浏览器会排队保存脚本加载完成前投递的消息，直接发 boot 即可，零额外握手往返。
    try { insightWorker.postMessage({ cmd: 'boot', multi: insightBootMulti, threads: insightBootThreads, hashMb: insightBootHash }); } catch (e) {}
    return insightWorker;
  }

  function parseInsightMoves(text) {
    const LETTERS = 'ABCDEFGHIJKLMNO';
    // 主流棋谱写法是连续无空格的 A1–O15（如 H8H9J9I8），同时兼容空格/逗号/换行分隔
    let cleaned = '';
    for (let line of (text || '').split(/\r?\n/)) {
      const hash = line.indexOf('#');
      if (hash >= 0) line = line.slice(0, hash);
      // 全角括号/句点做的手数前缀（1）H8、1．H8）也要认，否则剥完括号会留下裸数字报「无法识别」。
      line = line.replace(/\d{1,3}\s*[.)、）．]\s*/g, ''); // 允许 "1. H8 2. H9" 这类手数前缀
      const s = line.replace(/[\s,;，、\[\]（）()·-]+/g, '');
      if (!s) continue;
      if (!/^[A-Oa-o0-9]+$/.test(s)) return { error: '无法识别「' + line.trim() + '」，请使用 A1–O15 坐标' };
      cleaned += s;
    }
    if (!cleaned) return null;
    const moves = [];
    const re = /([A-Oa-o])(\d{1,2})/g;
    let m, last = 0;
    while ((m = re.exec(cleaned)) !== null) {
      if (m.index !== last) return { error: '无法识别「' + cleaned.slice(last, m.index) + '」，请使用 A1–O15 坐标' };
      last = re.lastIndex;
      const row = parseInt(m[2], 10);
      if (row < 1 || row > N) return { error: '坐标「' + m[0] + '」超出棋盘范围' };
      moves.push({ x: LETTERS.indexOf(m[1].toUpperCase()), y: N - row });
    }
    if (last !== cleaned.length) return { error: '无法识别「' + cleaned.slice(last) + '」，请使用 A1–O15 坐标' };
    if (moves.length < 1) return { error: '请至少输入一手棋' };
    // 重复落点：常见于复制棋谱时混入冗余手。自动丢弃后出现的重复手（保留首次），
    // 避免用户点「开始洞察」只看到一个一闪而过的报错、误以为按钮没反应。
    const seen = new Set();
    const deduped = [];
    const duplicates = [];
    for (const mv of moves) {
      const k = mv.x + ',' + mv.y;
      if (seen.has(k)) { duplicates.push(G.coord(mv.x, mv.y)); continue; }
      seen.add(k); deduped.push(mv);
    }
    if (!deduped.length) return { error: '棋谱有效手为空，请检查坐标' };
    return { moves: deduped, duplicates };
  }

  // 三个录入源（粘贴棋谱 / 摆棋棋盘 / 载入当前对局）共用一个模型：文本框是唯一真源，
  // 摆棋棋盘只做它的可视化与快捷编辑；任何来源写入文本框后都立即同步棋盘。
  function syncSetupFromInput() {
    const input = $('#insight-input'); if (!input) return false;
    const parsed = parseInsightMoves(input.value);
    const msgEl = $('#insight-input-msg');
    if (!parsed || parsed.error) {
      // 用户正在编辑、棋谱暂时非法：隐藏旧提示即可，不打断输入。
      if (msgEl) msgEl.hidden = true;
      return false;
    }
    setupMoves = parsed.moves.slice();
    setupRender();
    return true;
  }
  function setInsightInput(code, source) {
    const input = $('#insight-input'); if (!input) return;
    input.value = code;
    syncSetupFromInput();
    if (source) toast('已用' + source + '同步 ' + setupMoves.length + ' 手棋谱');
  }

  /* ---- 复盘摆棋盘 ---- */
  function setupState() {
    const s = G.createState('freestyle');
    setupMoves.forEach((mv, i) => {
      const st = { x: mv.x, y: mv.y, color: (i % 2 === 0) ? B : W, n: i + 1 };
      s.moves.push(st);
      s.board[mv.y * N + mv.x] = st.color;
      s.lastMove = st;
    });
    return s;
  }
  function setupRender() {
    const canvas = $('#setup-board');
    if (!canvas) return;
    drawBoard(canvas, setupState(), { insight: true, hover: setupHover, candidates: [] });
    const code = setupMoves.map(m => G.coord(m.x, m.y)).join('');
    const el = $('#setup-moves');
    if (el) el.textContent = code || '棋谱代码会显示在这里';
    const st = $('#setup-status');
    if (st) st.textContent = '已摆 ' + setupMoves.length + ' 手 · ' + (setupMoves.length % 2 === 0 ? '黑方落子' : '白方落子');
  }
  function setupPlay(x, y) {
    if (setupMoves.some(m => m.x === x && m.y === y)) return;
    setupMoves.push({ x, y });
    playStone((setupMoves.length - 1) % 2 === 0 ? B : W);
    setupRender();
  }
  function setupUndo() {
    if (!setupMoves.length) return;
    setupMoves.pop(); setupRender();
  }
  function setupClear() {
    if (!setupMoves.length) return;
    setupMoves = []; setupHover = null; setupRender();
  }
  function setupImport() {
    if (!setupMoves.length) { toast('请先在棋盘上摆几手棋'); return; }
    const code = setupMoves.map(m => G.coord(m.x, m.y)).join('');
    setInsightInput(code, '摆棋棋盘');
    insightStart();
  }
  function setupBind() {
    if (setupBound) return;
    const canvas = $('#setup-board');
    if (!canvas) return;
    setupBound = true;
    function locate(e) {
      const rect = canvas.getBoundingClientRect();
      const S = Math.min(rect.width, rect.height), pad = S * 0.055, cell = (S - pad * 2) / (N - 1);
      const cx = (e.clientX - rect.left) * (rect.width / S);
      const cy = (e.clientY - rect.top) * (rect.height / S);
      const x = Math.round((cx - pad) / cell), y = Math.round((cy - pad) / cell);
      return x >= 0 && y >= 0 && x < N && y < N
        && Math.abs(cx - (pad + x * cell)) < cell * .62 && Math.abs(cy - (pad + y * cell)) < cell * .62 ? { x, y } : null;
    }
    canvas.addEventListener('mousemove', e => {
      const p = locate(e);
      if ((p && setupHover && p.x === setupHover.x && p.y === setupHover.y) || (!p && !setupHover)) return;
      setupHover = p; setupRender();
    });
    canvas.addEventListener('mouseleave', () => { setupHover = null; setupRender(); });
    canvas.addEventListener('click', e => { const p = locate(e); if (p) setupPlay(p.x, p.y); });
    const undo = $('#setup-undo'), clear = $('#setup-clear'), imp = $('#setup-import');
    if (undo) undo.onclick = setupUndo;
    if (clear) clear.onclick = setupClear;
    if (imp) imp.onclick = setupImport;
  }

  // 棋谱库对局元数据：从复盘「一键导入棋局洞察」时带过来，供洞察页展示与 PDF 导出。
  function setInsightGameMeta(g) {
    if (g) {
      insightGameMeta = {
        black: g.black || '', white: g.white || '',
        blackCn: libCnName(g.black, g), whiteCn: libCnName(g.white, g),
        blackRating: g.blackRating || 0, whiteRating: g.whiteRating || 0,
        rule: libRuleName(g.rule), result: libResultText(g),
        date: g.date || '', tournamentName: g.tournamentName || '',
        code: String(g.code || '').toUpperCase()
      };
    } else insightGameMeta = null;
    renderInsightGameMeta();
  }
  function renderInsightGameMeta() {
    const el = $('#insight-game-meta');
    if (!el) return;
    const m = insightGameMeta;
    if (!m) { el.innerHTML = ''; el.classList.add('hidden'); return; }
    const side = (name, cn, rating, color) => '<span class="igm-side"><i class="rp-stone ' + color + '"></i><b>' + esc(name || '—') + '</b>' +
      (cn && cn !== name ? '<span class="igm-cn">' + esc(cn) + '</span>' : '') +
      (rating ? '<span class="igm-rating">等级分 ' + esc(rating) + '</span>' : '') + '</span>';
    el.innerHTML = '<span class="igm-label">对局信息</span>' +
      side(m.black, m.blackCn, m.blackRating, 'b') + '<span class="igm-vs">对</span>' + side(m.white, m.whiteCn, m.whiteRating, 'w') +
      '<span class="igm-sep"></span><span class="igm-field">' + esc(m.rule) + '</span>' +
      '<span class="igm-field igm-result">' + esc(m.result) + '</span>' +
      (m.date ? '<span class="igm-field">' + esc(m.date) + '</span>' : '') +
      (m.tournamentName ? '<span class="igm-field">' + esc(m.tournamentName) + '</span>' : '');
    el.classList.remove('hidden');
  }

  // 整页刷新（版本更新闸门）后 #/insight 深链还能落回洞察页，但输入框是空的，
  // 原有缓存因此命中不到——用户看到的就是「胜率出来一秒又被撤回」。
  // 入口处从最近一份含真实引擎数据的缓存回填棋谱/规则/设置，再走正常缓存秒开路径。
  function insightRestoreLastResult() {
    try {
      const inp = $('#insight-input');
      if (!inp || String(inp.value || '').trim()) return false;
      const store = loadInsightCache();
      let best = null;
      Object.keys(store).forEach(k => {
        const rec = getInsightCache(k);
        if (!rec || !rec.code || !String(rec.code).trim()) return;
        if (!best || (rec.ts || 0) > (best.rec.ts || 0)) best = { k: k, rec: rec };
      });
      if (!best) return false;
      const ruleSel = $('#insight-rule');
      if (ruleSel) {
        const want = best.rec.ruleKey || 'freestyle';
        if (Array.prototype.some.call(ruleSel.options, o => o.value === want)) ruleSel.value = want;
      }
      // 缓存键末段是 [协议, 规则, 预算, 档位, 线程, 哈希, 棋谱]，回填设置才能命中同一份结果。
      // 从末尾取 [预算, 档位, 线程, 哈希]，兼容旧格式多一段构建号的缓存键。
      const parts = String(best.k).split('|');
      const setVal = (sel, val) => {
        const el = $(sel);
        if (el && val !== undefined && val !== null && val !== '') el.value = String(val);
      };
      if (parts.length >= 6) {
        setVal('#insight-budget', parts[parts.length - 5]);
        setVal('#insight-profile', parts[parts.length - 4]);
        setVal('#insight-threads', parts[parts.length - 3]);
        setVal('#insight-hash', parts[parts.length - 2]);
      }
      inp.value = String(best.rec.code).trim().toUpperCase();
      insightStart();
      return true;
    } catch (e) { return false; }
  }

  function insightEnter(autoResume) {
    setupBind();
    setupRender();
    const restoredFromCache = !!(autoResume && insightRestoreLastResult());
    if (!insightWorker) {
      if (anEngineStateSettled()) {
        if (!restoredFromCache) $('#insight-status').textContent = '引擎首次使用需下载权重与引擎文件并保存到本机（支持断点续传与 SHA-256 校验），请稍候。';
        insightEnsureWorker();
      } else if (!restoredFromCache) {
        // 首次访问尚未完成 SW 接管/隔离刷新：先不提前下错单线程权重，刷新后再预热。
        $('#insight-status').textContent = '正在启用离线加速与多线程环境，稍后自动准备引擎…';
      }
    }
    // v20：经导航/路由进入洞察页时，把被离开页面切断的任务自动续上；
    // 「一键导入棋局洞察」那条路径自己会 insightStart()，不能走这里，否则会重复下发。
    if (autoResume) autoResumeInsightOnEnter();
  }
  // 返回洞察页时的自愈：暂停态自动从下一手续算；从没分析过的空结果页自动重跑。
  // 已跑过引擎的结果页（即使某些手 blackWin/eval/pv 恰好为空）一律保持不动——
  // 只要 rows 里有 nodes/depth/best/pv/primarySource 任一引擎痕迹，就说明分析已发生过，
  // 绝不能 insightStart() 从头清空，这正是用户说的「胜率一出来又马上没了」。
  function insightRowsEverAnalyzed() {
    return (insightRows || []).some(r => r && !r.opening &&
      ((Number(r.nodes) || 0) > 0 || (Number(r.depth) || 0) > 0 ||
        (r.best && typeof r.best.x === 'number') || (r.pv && r.pv.length) ||
        (r.eval && String(r.eval).trim()) ||
        (r.blackWin !== null && r.blackWin !== undefined) ||
        r.terminal || r.postTerminal || r.primarySource));
  }
  function autoResumeInsightOnEnter() {
    if (insightBusy) return;
    const work = $('#insight-work');
    if (!work || work.classList.contains('hidden') || !insightMoves.length) return;
    if (insightPaused && insightPausedAt < insightMoves.length) {
      setTimeout(() => {
        if (!insightBusy && insightPaused && insightPausedAt < insightMoves.length) {
          insightResumeScan(insightPausedAt + 1, '返回洞察页，已自动从第 ' + (insightPausedAt + 1) + ' 手继续分析…');
        }
      }, 120);
      return;
    }
    if (insightPaused) return;
    // 只要分析已经跑过（或报告已在展示），就不自动重跑；否则用户正在看的胜率会被清空。
    if (insightCacheHasEngineData({ rows: insightRows }) || insightRowsEverAnalyzed()) return;
    const code = insightMoves.map(m => G.coord(m.x, m.y)).join('');
    const input = $('#insight-input');
    if (input && String(input.value || '').trim().toUpperCase() !== code) {
      input.value = code;
      syncSetupFromInput();
    }
    setTimeout(() => {
      if (!insightBusy && !insightPaused &&
          !insightCacheHasEngineData({ rows: insightRows }) && !insightRowsEverAnalyzed()) {
        insightStart();
      }
    }, 120);
  }

  function insightStart() {
    try { insightStartCore(); }
    catch (err) { qjReportError('开始洞察失败', err); }
  }

  function insightStartCore() {
    // 新一轮洞察：重置 worker 重建重试计数（重建触发的 replay 走 booted 分支，不经过这里）。
    if (!insightPendingReplay) insightWorkerRetries = 0;
    // 用户手动改成别的棋谱时，清掉棋谱库元数据，避免 PDF 带上不相干的对局信息。
    if (insightGameMeta && insightGameMeta.code !== String($('#insight-input').value || '').trim().toUpperCase()) setInsightGameMeta(null);
    const parsed = parseInsightMoves($('#insight-input').value);
    const msgEl = $('#insight-input-msg');
    const showInputMsg = (text, kind) => {
      if (!msgEl) return;
      msgEl.textContent = text;
      msgEl.className = 'ie-input-msg' + (kind === 'error' ? ' is-error' : ' is-ok');
      msgEl.hidden = false;
    };
    if (!parsed || parsed.error) {
      const err = parsed && parsed.error ? parsed.error : '请先输入棋谱';
      toast(err); showInputMsg(err, 'error');
      const st = $('#insight-status'); if (st) st.textContent = '棋谱解析失败：' + err + ' · 界面 ' + QJ_BUILD;
      const ti = $('#insight-input'); if (ti) ti.focus();
      return;
    }
    // 去重提示：重复手被自动忽略，明确告知用户，避免以为按钮没反应。
    if (parsed.duplicates && parsed.duplicates.length) {
      const d = parsed.duplicates;
      showInputMsg('已自动忽略 ' + d.length + ' 个重复落点（' + d.slice(0, 6).join('、') + (d.length > 6 ? '…' : '') + '），按 ' + parsed.moves.length + ' 手分析。', 'ok');
    } else if (msgEl) { msgEl.hidden = true; }
    const textCode = parsed.moves.map(m => G.coord(m.x, m.y)).join('');
    const setupCode = setupMoves.map(m => G.coord(m.x, m.y)).join('');
    // 文本框是唯一真源：输入时已实时同步摆棋棋盘。只有棋盘被手动摆成不同棋谱时才提示，
    // 避免用户仅粘贴文本、棋盘为空（0 手）时误弹「不一致」警告。
    if (setupMoves.length && setupCode !== textCode) toast('文本框与摆棋棋盘不一致，本次以文本框为准（点「重新录入」可同步）');
    insightMoves = parsed.moves;
    const ruleKey = $('#insight-rule').value;
    insightRuleKey = ruleKey;
    insightAnalyzedRule = ruleKey;
    insightSkipOpening = isRenjuInsightRule(ruleKey);
    const openingWarn = renjuOpeningWarning(insightMoves, ruleKey);
    if (openingWarn) toast(openingWarn + '，定式期仍按摆子处理，请核对棋谱');
    const engineRule = INSIGHT_RULE_ID[ruleKey] === undefined ? 0 : INSIGHT_RULE_ID[ruleKey];
    const engineOptions = readInsightOptions();
    insightOptions = engineOptions;
    insightAnalysis = null;
    insightTerminal = null;
    insightPaused = false; insightPausedAt = 0;
    insightActiveCacheKey = insightCacheFingerprint();
    $('#insight-entry').classList.add('hidden');
    $('#insight-work').classList.remove('hidden');
    $('#insight-list-count').textContent = insightMoves.length + ' 手';
    const skipHint = insightSkipOpening ? (' · 连珠前 ' + Math.min(5, insightMoves.length) + ' 手已直接摆出，不计胜率' + (openingWarn ? ' · ' + openingWarn : '')) : '';
    // 同一棋谱 + 同一设置直接复用上次结果，改设置（档位/局时/线程/哈希/规则）才重算。
    const cached = getInsightCache(insightActiveCacheKey);
    if (cached && cached.rows.length === insightMoves.length) {
      insightRows = cached.rows;
      insightTerminal = cached.terminal || null;
      insightLastNodesCap = cached.nodesCap || 0;
      // 恢复结果时直接落在最后一手有效引擎评估上：旧逻辑落在前 5 手定式占位，
      // 右侧必然显示「— / 等待评估 / 无引擎推荐」，看起来像分析结果丢了。
      let resumePos = insightSkipOpening ? Math.min(5, insightMoves.length) : 0;
      for (let k = insightRows.length; k >= 1; k--) {
        const r = insightRows[k - 1];
        if (r && !r.opening && !r.terminal && !r.postTerminal &&
            (Number(r.nodes) > 0 || (r.blackWin !== null && r.blackWin !== undefined) ||
             (r.pv && r.pv.length) || r.best)) { resumePos = k; break; }
      }
      insightPos = resumePos;
      insightBusy = false; insightPaused = false; insightPausedAt = 0;
      insightToken++;
      insightSetProgress(insightRows.length, insightMoves.length, true);
      const cachedDeep = insightRows.filter(r => r && !r.opening && Number(r.nodes) > 0);
      const cachedMaxDepth = cachedDeep.reduce((a, r) => Math.max(a, r.depth || 0), 0);
      setInsightLastMove('已从本机缓存载入完整结果：' + cachedDeep.length + ' 手真实引擎计算 · 最高深度 ' +
        cachedMaxDepth + ' · 当前第 ' + insightPos + ' 手（改设置后可重新分析）');
      $('#insight-status').textContent = '已从本机缓存载入完整结果（同棋谱 + 同设置秒开；改设置后会自动重算）。' +
        (insightTerminal ? ' · 规则终局：第 ' + insightTerminal.ply + ' 手 ' + insightTerminal.winner : '') +
        (openingWarn ? ' · 开局校验：' + openingWarn + '（定式期按摆子处理，请核对棋谱）' : '');
      syncInsightControls();
      insightRender();
      return;
    }
    insightRows = []; insightPos = 0; insightBusy = true; insightPaused = false; insightRenderAt = 0;
    syncInsightControls(); // v19：第二盘重新分析时必须重新启用暂停键（旧实现只有完成后才启用）
    insightScanStartedAt = Date.now(); // B7：计时锚点
    // 连珠规则前 5 手属于定式，不送引擎分析：开局直接摆到棋盘上，进度从第 6 手开始。
    const openingPlaced = insightSkipOpening ? Math.min(5, insightMoves.length) : 0;
    for (let i = 1; i <= openingPlaced; i++) {
      insightRows[i - 1] = {
        ply: i, color: (i % 2 === 1) ? 1 : 2, side: (i % 2 === 0) ? 1 : 2,
        opening: true, counted: false, blackWin: null, sideWin: null,
        eval: '', score: null, mate: null, depth: 0, nodes: 0, pv: [], best: null,
        protocolVersion: 4, diag: { board: '连珠定式前 5 手', raw: [] }
      };
    }
    insightPos = openingPlaced;
    insightToken++;
    insightSetProgress(0, insightMoves.length);
    // 分析一启动就把「最近一手」文案切到真实状态，不再让初始占位的「等待分析开始…」挂着不动，
    // 避免进度已推进却显示准备中/卡住的错觉。
    setInsightLastMove(insightBooted
      ? '正在逐手分析，引擎结果会逐手显示在这里…'
      : '引擎加载中，就绪后自动开始逐手分析…');
    $('#insight-status').textContent = insightBooted ? ('正在逐手洞察…' + skipHint) : ('引擎加载中，就绪后自动开始…' + skipHint);
    insightRender();
    const worker = insightEnsureWorker();
    if (!worker) return;
    const myToken = insightToken;
    const failScan = (text) => {
      if (!insightBusy || myToken !== insightToken || /^⚠/.test(document.title)) return;
      insightBusy = false;
      const full = text + '（界面 ' + QJ_BUILD + '）';
      $('#insight-status').textContent = full;
      try { qjBanner(full); } catch (e) {}
      if (!/^⚠/.test(document.title)) document.title = '⚠ ' + full;
      syncInsightControls();
      if (worker) worker.postMessage({ cmd: 'halt' });
    };
    const startScan = () => {
      if (myToken !== insightToken) return;
      if (!insightBooted) {
        // 引擎加载失败或长时间无响应时，停止无限轮询，给出明确错误——不能再让用户干等。
        if (insightBootFailed) { failScan('引擎加载失败，请检查网络后重试'); return; }
        if (insightBootStartedAt && Date.now() - insightBootStartedAt > 120000) {
          failScan('引擎加载超时（超过 2 分钟），请检查网络或刷新重试'); return;
        }
        setTimeout(startScan, 200); return;
      }
      if (myToken !== insightToken) return;
      $('#insight-status').textContent = '正在逐手洞察…' + skipHint;
      // 节点上限已写死的档位（评级 / 快速预览）必须纯节点截止：
      // 下发时间预算只会让 worker 的节点兜底与看门狗默认值跟着用户的秒数漂移，
      // 评级结果就不再可复现。nodesCap=0 的「开局满血」仍要靠预算换算节点，不能置 0。
      const nodePure = engineOptions.cutoff === 'nodes' && engineOptions.nodesCap > 0 && !(engineOptions.movetimeMs > 0);
      const budgetMs = nodePure ? 0
        : (engineOptions.movetimeMs || Math.round(clampInsightBudget($('#insight-budget').value) * 1000));
      insightProgressAt = Date.now();
      insightLastProgressAt = Date.now();
      // 首手看门狗：至少 60 秒；深度复盘设 120/300 秒时必须按预算放宽，
      // 否则第一手还没算完就被误判卡死。
      const firstGuardMs = Math.max(60000, Math.round(((budgetMs || engineOptions.expectMs || 0) + 5000) * 1.2));
      const firstGuard = setInterval(() => {
        if (myToken !== insightToken || !insightBusy) { clearInterval(firstGuard); return; }
        if (insightProgressAt && Date.now() - insightProgressAt > firstGuardMs) {
          clearInterval(firstGuard);
          failScan('引擎首手无响应（' + Math.round(firstGuardMs / 1000) + ' 秒未产出结果），已停止');
        }
      }, 1000);
      const scanOptions = Object.assign({}, engineOptions, {
        authoritativeTerminal: insightAuthoritativeTerminal(insightMoves, insightRuleKey)
      });
      // 多核加速：非跨源隔离环境（如 GitHub Pages）用多 worker 并行逐手分析。
      // 首手 watchdog 只针对单 worker 路径——分片路径各有自己的收尾，不走这个看门狗。
      const paraMeta = {
        token: insightToken, moves: insightMoves, ruleId: engineRule, budgetMs: budgetMs,
        skipOpening: insightSkipOpening, options: scanOptions, watchdogMs: engineOptions.watchdogMs,
        hashMb: Math.max(128, Math.min(512, Math.round(insightBootHash / Math.min(4, Math.max(1, insightParallelCaps().shards || 1))))),
        total: insightMoves.length
      };
      if (insightParallelStart(paraMeta)) { clearInterval(firstGuard); return; }
      worker.postMessage({
        cmd: 'scan', token: insightToken, moves: insightMoves, ruleId: engineRule,
        budgetMs: budgetMs, skipOpening: insightSkipOpening, options: scanOptions,
        watchdogMs: engineOptions.watchdogMs, startPly: 1
      });
    };
    startScan();
  }

  // v19 审计修复：暂停/继续按钮、状态文案统一由单一状态机驱动。
  // 旧实现在 reedit/start/complete/pause 等多个函数里零散改按钮，导致「第二盘暂停键一直是 disabled」
  // 和「完成后留着无效暂停按钮」。这里按 insightBusy/insightPaused 推导唯一正确形态，
  // 所有状态变更点都调用本函数，杜绝分散维护不一致。
  function syncInsightControls() {
    const btn = $('#insight-stop');
    if (!btn) return;
    if (insightBusy) { btn.textContent = '暂停'; btn.disabled = false; }
    else if (insightPaused) { btn.textContent = '继续分析'; btn.disabled = false; }
    else { btn.textContent = '暂停'; btn.disabled = true; } // idle / completed / failed / terminal
  }
  // 离开洞察页时把正在分析的任务转成「可继续的暂停态」，而不是停在假进行状态。
  // 返回洞察页后按钮显示「继续分析」，进度保留，点一下从下一手续算。
  function insightSuspendOnLeave() {
    if (!insightBusy && !insightPaused) return;
    if (insightPoolActive) insightPoolTerminate();
    if (insightWorker) insightWorker.postMessage({ cmd: 'halt' });
    insightToken++;
    if (insightBusy && insightRows.length < insightMoves.length) {
      insightPausedAt = insightRows.length;
      insightPaused = true;
    }
    insightBusy = false;
    syncInsightControls();
  }

  // 暂停 / 继续：已完成的手保留，继续时只把未完成区间发给引擎。
  function insightTogglePause() {
    if (insightBusy) {
      if (insightPoolActive) insightPoolTerminate();
      if (insightWorker) insightWorker.postMessage({ cmd: 'halt' });
      insightToken++;
      insightPausedAt = insightRows.length;
      insightPaused = true;
      insightBusy = false;
      syncInsightControls();
      $('#insight-status').textContent = '已暂停在第 ' + insightPausedAt + ' / ' + insightMoves.length +
        ' 手，已完成结果保留；点「继续分析」从下一手接着算。';
      insightRender();
      return;
    }
    if (!insightPaused) return;
    if (insightPausedAt >= insightMoves.length) {
      insightPaused = false; syncInsightControls(); return;
    }
    insightResumeScan(insightPausedAt + 1, '继续分析：从第 ' + (insightPausedAt + 1) + ' 手接着算…');
  }

  // 从指定手数续算，保留 insightRows 里已完成的手。用户点「继续分析」和 worker
  // 出错重建后恢复都走这里——绝不从头 insightStart()（那会 insightRows=[] 清空，
  // 让用户看到「分析出来几手又没了、反复从头」）。
  function insightResumeScan(startPly, statusText) {
    if (insightPoolActive) insightPoolTerminate();
    const worker = insightEnsureWorker();
    if (!worker) return;
    insightToken++;
    const myToken = insightToken;
    insightBusy = true; insightPaused = false;
    syncInsightControls();
    $('#insight-status').textContent = statusText || ('从第 ' + startPly + ' 手接着算…');
    const send = () => {
      insightLastProgressAt = Date.now();
      const opts = insightOptions || readInsightOptions();
      const nodePure = opts.cutoff === 'nodes' && opts.nodesCap > 0 && !(opts.movetimeMs > 0);
      const budgetMs = nodePure ? 0
        : (opts.movetimeMs || Math.round(clampInsightBudget($('#insight-budget').value) * 1000));
      const scanOptions = Object.assign({}, opts, {
        authoritativeTerminal: insightAuthoritativeTerminal(insightMoves, insightRuleKey)
      });
      worker.postMessage({
        cmd: 'scan', token: myToken, moves: insightMoves,
        ruleId: INSIGHT_RULE_ID[insightRuleKey] === undefined ? 0 : INSIGHT_RULE_ID[insightRuleKey],
        budgetMs: budgetMs, skipOpening: insightSkipOpening,
        options: scanOptions, watchdogMs: opts.watchdogMs, startPly: startPly
      });
    };
    // 等待引擎就绪期间用户可能已经离开洞察页或重开了一局；
    // 不校验 token 的话这条等待链会带着旧棋谱抢发一次 scan，把新一局顶掉。
    const waitDeadline = Date.now() + 120000;
    const wait = () => {
      if (myToken !== insightToken) return;
      if (insightBooted) { send(); return; }
      if (insightBootFailed || Date.now() > waitDeadline) {
        insightBusy = false;
        $('#insight-status').textContent = '引擎未就绪，无法继续分析，请检查网络后重试';
        return;
      }
      setTimeout(wait, 200);
    };
    if (insightBooted) send(); else wait();
  }
  function insightJumpNextMistake() {
    const a = analyzeInsight(); if (!a || !insightMoves.length) return;
    const bad = insightMistakeSet(a);
    if (!bad.size) { toast('本局没有失误手'); return; }
    const sorted = Array.from(bad).sort((x, y) => x - y);
    const next = sorted.find(p => p > insightPos) || sorted[0];
    insightPos = next; insightRender({ scrollList: true });
  }
  function insightJumpGrade(n) {
    const a = analyzeInsight(); if (!a || !insightMoves.length) return;
    const key = GRADE_KEYS[n - 1]; if (!key) return;
    for (let d = 1; d <= insightMoves.length; d++) {
      const ply = ((insightPos + d - 1) % insightMoves.length) + 1;
      const m = a.moves[ply - 1];
      if (m && m.key === key && m.counted !== false) {
        insightPos = ply; insightRender({ scrollList: true });
        toast('已跳到' + INSIGHT_GRADES[key].label + '：第 ' + ply + ' 手');
        return;
      }
    }
    toast('本局没有' + INSIGHT_GRADES[key].label + '手');
  }

  function insightSetProgress(done, total, finished) {
    const t = $('#insight-progress-text');
    if (finished) {
      // B7：跑完立刻切到完成态，给出手数/耗时/平均 nps，避免停在 N/N 被误判卡死。
      const secs = insightScanStartedAt ? Math.max(0, (Date.now() - insightScanStartedAt) / 1000) : 0;
      const npsVals = insightRows.filter(r => r && Number(r.nps) > 0).map(r => Number(r.nps));
      const avgNps = npsVals.length ? Math.round(npsVals.reduce((a, b) => a + b, 0) / npsVals.length) : 0;
      const bits = ['✓ 已完成 · ' + total + ' 手'];
      if (secs > 0) bits.push(secs.toFixed(1) + 's');
      if (avgNps > 0) bits.push('平均 ' + (avgNps / 1000).toFixed(0) + 'K nps');
      t.textContent = bits.join(' · ');
    } else {
      t.textContent = '分析进度 ' + done + ' / ' + total;
    }
    $('#insight-progress-bar').style.width = (total ? (done / total * 100) : 0) + '%';
  }

  function insightFakeState(pos) {
    const s = G.createState('freestyle');
    for (let i = 0; i < Math.min(pos, insightMoves.length); i++) {
      const mv = insightMoves[i], color = (i % 2 === 0) ? B : W;
      // 复盘棋盘逐手标注「下这一手的一方」的引擎胜率（行棋方视角），
      // 与 insightPerspective 里「走完这手后轮到谁」相反，别混用。
      // 曲线窗口仍固定黑方视角，不受这里影响。
      const moverBlack = (i % 2 === 0);
      const bw = insightDisplayWin(insightRows[i]);
      const moverWin = bw === null ? null : (moverBlack ? bw : 1 - bw);
      const st = { x: mv.x, y: mv.y, color, n: i + 1,
        winLabel: moverWin === null ? '' : Math.round(moverWin * 100) + '%' };
      s.moves.push(st); s.lastMove = st;
    }
    return s;
  }

  // 洞察统一口径：每个局面都按「轮到谁下」显示胜率。
  // 走完奇数手（黑刚落子）轮到白方，走完偶数手（白刚落子）轮到黑方。
  // row.blackWin 已由 worker 换算为固定黑方视角（引擎原始 WINRATE 是行棋方视角），
  // 曲线/评估卡/逐手列表统一用它；sideWin 为当前行棋方视角（备用）。
  // 展示层直接用引擎绝对胜率（固定黑方视角），不再做「首个分析手=50%」的相对归一化。
  // 相对归一化会把引擎已经判死的 ±M 杀棋也压回 50% 附近（浦月黑必胜却显示 53%），
  // 既违背引擎结论也无法复核，故删除。评级事件层同样用原始胜率，口径一致。
  // 杀棋时 WINRATE 可能停在 0/1 附近的整数，直接按黑方视角钉死 100% / 0%。
  function insightDisplayWin(row) {
    // v19：终局、终局后、定式占位一律视为「无评估」，不显示任何胜率数字。
    if (!row || row.opening || row.terminal || row.postTerminal) return null;
    const mate = (typeof row.mate === 'number' && isFinite(row.mate)) ? row.mate : null;
    if (mate !== null && mate !== 0) {
      const side = row.side || ((row.ply % 2 === 0) ? B : W);
      const engineSign = (side === B) ? 1 : -1;
      return engineSign * mate > 0 ? 1 : 0;
    }
    const raw = row.blackWin;
    if (raw === null || raw === undefined || !isFinite(raw)) return null;
    return Math.max(0, Math.min(1, raw));
  }
  function insightPerspective(row, pos) {
    const sideBlack = (pos % 2 === 0);
    const sideName = sideBlack ? '黑方' : '白方';
    const otherName = sideBlack ? '白方' : '黑方';
    const rawBlackWin = (row && typeof row.blackWin === 'number' && isFinite(row.blackWin)) ? row.blackWin : null;
    const blackWin = insightDisplayWin(row);
    const sideWin = blackWin === null ? null : (sideBlack ? blackWin : 1 - blackWin);
    return { sideBlack: sideBlack, sideName: sideName, otherName: otherName, blackWin: blackWin, rawBlackWin: rawBlackWin, sideWin: sideWin };
  }

  /* ---------------- 棋力分级 v19 ----------------
     历史缺陷修复：
     (1) 只用「均势手」统计 → 前中盘建立优势的关键手被剔除，后盘低区分度均势手堆积刷分；
         现改为「开局/中盘/残局分桶等权」：段内按手数平均、段间固定 20%/50%/30% 权重。
     (2) gradeMove 只看 L，不看 rank → 相邻行独立搜索的固有噪声(~4%)把引擎一选判成「疑」；
         v5 把好手与「本手」分开：好手率只算极佳+优秀，本手单列；并对 L 扣除 NOISE_FLOOR。
     (3) v6 修复「冲四唯一应手刷好手率」：对手冲四时唯一防守点、自己有成五点时，
         都只是被迫/无难度着法，不再算极佳/优秀与一选命中，也不进入 ASL 样本。
     (4) v7 修复「和棋残局满屏 50% 刷好手率」：局面长期均势且任何着法都不改变胜负时，
         走对引擎一选证明不了水平。连续惰性手判定为死水段。
     (5) v8 修正 v7 用力过猛：死水手不再降为「本手」计入好手率分母（那会把好手率稀释成虚低），
         而是整段标记不计统计，与定式期/终局化后手数同样从所有指标中剔除。
     (6) v9 曾限定死水判定只在固定局末 8 手，v10 改从前向后连续惰性触发——两者都误伤中盘：
         中盘平衡相持同样满足局部惰性，导致安度等相持型棋手被低估成强业余。
         v11 改为「从终局倒推」：只有延续到收官的连续惰性段才算死水，中盘相持后有实质手，
         倒推被截断而完整保留；不设手数上限，20 手死水全剔。
     (7) v12 修复「挡冲4/局末死水评为良反而降分」：此前这些手判为「良」留在分母里，
         一选命中率被稀释触发闸门压分，且 forcedRatio 额外扣分——同一局面被罚两次。
         现改为 forced/trivialWin/死水全部 counted=false 完全不计分（既不加也不减），
         summarizeSide 从所有分母剔除，移除 forcedRatio 折扣；局面均势门槛放宽到 ±22%
         让 60%/40% 的局末填子也能识别为死水。
     (8) v13 修复「均势多解刷成一选命中」：一盘塔拉山口 10 对局第 27–100 手胜率长期停在
         45%–55%、L≈0，但引擎首选仍被记为「极佳/唯一解命中」，把一选命中率刷到 50%–57%，
         等级分虚高到 2860–2904，与局末两次致命失误明显不符。原因是死水段只从终局倒推，
         中盘的平坦区间后面还有实质手，倒推被截断，整段照常计分。
         现新增「均势多解段」：任意位置连续 FLAT_RUN_MIN 手以上胜率贴近 50%、L 极小、
         无即时成五/胜负判定，说明一选与大量候选点胜率接近、不携带判断力信息，整段不计分；
         中间夹着唯一防守点/成五手仍视为同一段。
     (9) v14 修正 v13「用力过猛」导致的评分虚低：v13 按「连续 5 手均势」整段剔除，把段内
         的唯一解、战术手等真正有难度的着法一并剔除，有效手从 80 骤降到 7，等级分从虚高
         直接翻成虚低（2046）。按用户口径改为**逐手**判定：某一局面下多个选点与一选的胜率
         差在 5% 以下（局面胜率贴 50%±5%、一选相对实战无实质损失、无即时胜负判定）时，
         此手即便命中一选也不计分；但唯一解、战术手、强制手等有难度着法一律保留计分。
         不再有「连续段整段剔除」的概念。
     (10) v15 按用户反馈做整体标定：判据不变，仅把最终等级分整体下调 100 分（所有等级分统一 -100）；
         协议与存储键升 v15，旧 v14 样本自动迁移，用新公式重新映射。 */
  // v16：评级档改为单线程 / 256MB / 300K 纯节点 / 每手清哈希。
  // 截止口径变化，旧样本不能与新样本混算，故整体升级协议版本。
  const RATING_PROTOCOL_VERSION = 20; // v319: 修复后盘降档/MultiPV 旧轮次/节点统计后，旧复盘缓存作废
  // v15：整体等级分下调 100 分——在原有等级分结果上统一 -100，
  // 不改变 v14 的逐手判据、闸门、惩罚与分段权重。下限仍为 1000，避免低分段穿透。
  const RATING_SCORE_OFFSET = -100;
  // 死水段识别阈值。单手胜率变化低于噪声、局面没有明显胜负偏向且无任何即时胜负手段，
  // 说明「下哪里都一样」，这手不携带可证明水平的信息。
  // v12：局面均势门槛从 ±10% 放宽到 ±22%——局末大量填子胜率停在 60%/40% 这类
  // 「小优但打不穿」的区间，此前因超出 ±10% 被漏判成「良」留在分母里拉低评分。
  // 中盘相持不受影响：死水段从终局倒推，只剔延续到收官的连续惰性段。
  const INERT_L_MAX = 0.06;
  const INERT_BALANCE_MAX = 0.22;
  const DEAD_RUN_MIN = 5;
  // v14：多解一选（逐手判定，取代 v13 的连续段整段剔除）。
  // 用户口径：某一局面下有多个选点与一选的胜率差在 5% 以下时，此手命中一选也不计分。
  // 引擎每手只给一选胜率，故用「局面胜率贴 50%（±5%）+ 一选胜率与实战胜率差 ≤5%（L）」
  // 近似「一选与大量候选点胜率接近」。判定是逐手的，唯一解/战术手照常保留计分。
  const MULTI_BALANCE_MAX = 0.05; // 局面胜率距 50% 不超过 5 个百分点
  const MULTI_GAP_MAX = 0.05;     // 一选与实战胜率差不超过 5 个百分点（L 阈值）
  // v19：大后盘无难度手不再计分。
  //  1) 引擎已出现 |M| ≤ 5 的必胜/必败（M5 / -M5 及更短手数），属于执行收尾，不计分；
  //  2) 整局超过 60 手且最终和棋时，第 60 手之后胜率始终贴近 50% 的均势手不计分。
  const SHORT_MATE_MAX = 5;
  const LATE_DRAW_PLY = 60;
  const LATE_DRAW_BALANCE_MAX = 0.06;
  // 相邻两行是独立搜索（各自 BOARD + 限时），同一局面的胜率评估有固有噪声。
  // 低于该值的 L 视为搜索抖动，不应当作棋手失误（否则引擎一选也会被判「疑」）。
  const RATING_NOISE_FLOOR = 0.04;
  // v17：三阶段口径按用户定义重做——
  //   开局 = 前 15 手；中盘 = 第 16 手起至尾盘开始；
  //   尾盘 = 一方必胜（引擎判 WIN/LOSS）或死水必和出现的第一手起，直到棋谱结束。
  // 旧版「前 8 手 = 开局、末 8 手 = 残局」是拍脑袋的等长切分，段位对局常在胜负未定
  // 时就被误切进残局；且胜率终局化之后的手数全部不计分，尾盘永远没有样本。
  const PHASE_OPENING_PLIES = 15;
  const PHASE_KEYS = ['opening', 'main', 'endgame'];
  const PHASE_META = {
    opening: { name: '开局', range: '第 1–15 手' },
    main:    { name: '中盘', range: '第 16 手起' },
    endgame: { name: '尾盘', range: '胜负已定 / 死水起' }
  };
  // 阶段/综合的样本门槛：原口径单局 <8 手不给分、<20 手不给点估计，
  // 段位对局（常在 30 手内结束、扣掉定式与强制手后有效手极少）几乎全部出不了分。
  // 现在按阶段各自判定：单阶段 ≥3 手给区间、≥5 手给点估计；
  // 综合 ≥3 手给区间、≥12 手且至少覆盖两个阶段给点估计。
  const PHASE_MIN_HANDS = 3;
  const PHASE_FULL_HANDS = 5;
  const COMBINED_MIN_HANDS = 3;
  const COMBINED_FULL_HANDS = 12;
  // 开局/中盘/尾盘固定权重：后盘手再多也只占 30%，无法靠「下满棋盘」刷分。
  const PHASE_WEIGHT = { opening: 0.20, main: 0.50, endgame: 0.30 };
  function effectiveLoss(L) { return L === null || L === undefined ? null : Math.max(0, Number(L) - RATING_NOISE_FLOOR); }
  const GRADE_KEYS = ['excellent', 'great', 'good', 'imprecise', 'mistake', 'blunder'];
  const INSIGHT_GRADES = {
    excellent: { label: '极佳', short: '极', color: '#1a7f5a' },
    great:     { label: '优秀', short: '优', color: '#4f9a70' },
    good:      { label: '良好', short: '良', color: '#3a7fb5' },
    imprecise: { label: '不精确', short: '疑', color: '#c99a2e' },
    mistake:   { label: '失误', short: '误', color: '#d97b2b' },
    blunder:   { label: '败着', short: '败', color: '#c0392b' }
  };
  const RATING_LEVELS = [
    { key: 'S', name: '半神 / AI 级', minR: 2350, minKey: 0.85, ai: 'Rapfi 满算力' },
    { key: 'A', name: '职业级', minR: 2100, minKey: 0.65, ai: 'depth 16–20' },
    { key: 'B', name: '强业余', minR: 1850, minKey: 0.45, ai: 'depth 12–16' },
    { key: 'C', name: '业余中级', minR: 1600, minKey: 0.28, ai: 'depth 8–12' },
    { key: 'D', name: '业余初级', minR: 1350, minKey: 0, ai: 'depth 4–8' },
    { key: 'E', name: '入门', minR: 0, minKey: 0, ai: 'depth 2–4' }
  ];

  // RenjuNet WHR 分段锚点（2026-12）：最高活跃人类约 2881（Ling Shijie），
  // 2866 神谷俊介、2800 朱建锋/苏什科夫、2600 黄健光/费多托夫、2405 邓园羲、
  // 2220 张丛、2104 熊羡柔。因此 3000 以上不对应公开人类等级，归为 AI / 半神。
  // 画像来自这些分段棋手的公开对局统计（胜负、开局偏好）与本引擎逐手指标的映射，
  // 不是 RenjuNet 官方好手率标准，也不是对具体棋手的实力断言。
  const WHR_BANDS = [
    { min: 3000, name: 'AI / 半神', desc: '每手都逼近引擎首选，胜率损失几乎为零；RenjuNet 公开人类榜最高约 2881，故 3000+ 视为 AI 级。' },
    { min: 2800, name: '世界顶尖', desc: '关键局面多为唯一解，几乎不漏防；错误集中在极细微次序与用时压力，ASL_w 通常低于 0.02。' },
    { min: 2600, name: '顶尖职业', desc: 'VCF/VCT 判断可靠，攻守转换稳定；复杂多解局面仍会降速，但很少让出主动权。' },
    { min: 2400, name: '职业 / 强段位', desc: '能稳定识别对方杀点，中盘衔接成熟；偶有 8%–20% 的单手胜率波动，唯一解命中率约 45%–65%。' },
    { min: 2200, name: '强业余 / 准职业', desc: '常规威胁基本不漏防，但多步杀与唯一解命中不足；优势局面容易走出“够用但不够强”的棋。' },
    { min: 2000, name: '高阶业余', desc: '局面感较好，能处理简单冲四活三；面对连续杀和交换类局面时判断不稳定。' },
    { min: 1800, name: '强业余', desc: '常规威胁能应对，连续杀与唯一解命中仍不稳定；优势局面容易走出够用但不够强的棋。' },
    { min: 1600, name: '业余中级', desc: '能处理简单冲四活三，但漏防与错杀明显；胜率波动主要来自漏看一手杀。' },
    { min: 1350, name: '业余初级', desc: '基本形尚不稳固，常见漏防、错杀与顺序错误；先补防守计算。' },
    { min: 0, name: '入门 / 样本不足', desc: '样本不足或胜率损失偏大；先看漏防、错杀与一选命中，再补基本形与防守计算。' }
  ];
  function whrBand(r) {
    return WHR_BANDS.find(b => r >= b.min) || WHR_BANDS[WHR_BANDS.length - 1];
  }
  // 单局等级分估计：ASL_w 主驱动 + 唯一解闸门 + 严重事件惩罚。
  // 基础公式 3200 − 3200·ASL_w^0.55 后整体 -100（v15 分数下调）：ASL_w 0.02≈2760，0.05≈2470，0.10≈2200，0.20≈1775。
  function ratingCore(s) {
    const asl = Math.max(0, Math.min(1, Number(s.ASLw) || 0));
    let R = Math.round(3200 - 3200 * Math.pow(asl, 0.55));
    const key = Math.max(0, Math.min(1, Number(s.keyRate) || 0));
    // key_rate 是“稳而不强”的闸门：低命中率无法靠不犯错刷到高等级分。
    // keyRate 现为「一选命中率」：Rapfi 吊打人类，世界顶尖也仅 40%–55%。
    // 闸门只拦「几乎从不与引擎一致」的低命中者，不再把正常顶尖卡成低分。
    const cap = key >= 0.60 ? null : key >= 0.50 ? 3000 : key >= 0.40 ? 2900 : key >= 0.30 ? 2700 : key >= 0.20 ? 2450 : key >= 0.12 ? 2200 : 1950;
    if (cap !== null) R = Math.min(R, cap);
    // v12：被迫手/成五手/局末死水手都已 counted=false 完全不计分——既不加分也不减分。
    // 因此移除旧的 forcedRatio 折扣：否则这些手既被剔除出分母、又额外扣等级分，
    // 等于同一局面被罚两次，正是「挡对冲4反而降分」的元凶。
    R -= Math.min(150, (Number(s.missDefense) || 0) * 40 + (Number(s.missedWin) || 0) * 20);
    // v15：最终等级分整体下调 100 分——判据、闸门与惩罚均不变，只在最终结果上减 100。
    R = Math.max(1000, Math.min(3200, Math.round(R + RATING_SCORE_OFFSET)));
    const gap = Math.max(60, Math.min(300, Math.round(400 / Math.sqrt(Math.max(1, s.nEval)))));
    const band = whrBand(R);
    // 画像必须由实际指标触发：攻守比为 0（没有失误样本）不能推出「偏攻轻守」。
    let style = '均衡';
    if (asl > 0.15) style = '失误偏多';
    else if ((Number(s.missDefense) || 0) > (Number(s.missedWin) || 0)) style = '防守偏弱';
    else if ((Number(s.missedWin) || 0) > (Number(s.missDefense) || 0)) style = '进攻转化偏弱';
    else if ((Number(s.adRatio) || 0) > 2) style = '偏守反击';
    else if (key >= 0.65) style = '关键手精准';
    return { R: R, gap: gap, band: band, style: style, asl: asl, key: key, nEval: s.nEval };
  }
  function rangeOf(c, wide) {
    return { R: null, provisional: true, lo: Math.max(1000, c.R - wide), hi: Math.min(3200, c.R + wide),
      nEval: c.nEval, asl: c.asl, key: c.key, band: c.band };
  }
  // 综合评分：沿用阶段等权后的 ASLw，门槛从 8/20 降到 3/12，
  // 让 30 手以内的段位对局也能拿到区间或点估计，而不是整盘「—」。
  function estimateGameRating(s) {
    if (!s || !s.nEval || s.nEval < COMBINED_MIN_HANDS) return null;
    const c = ratingCore(s);
    if (s.nEval < COMBINED_FULL_HANDS) return rangeOf(c, Math.max(c.gap, 240));
    return { R: c.R, lo: Math.max(1000, c.R - c.gap), hi: Math.min(3200, c.R + c.gap),
      band: c.band, style: c.style, asl: c.asl, key: c.key, nEval: c.nEval };
  }
  // 单阶段评分：门槛 3/8。路径与综合完全相同，只是样本集换成该阶段的逐手。
  function estimatePhaseRating(s) {
    if (!s || !s.nEval || s.nEval < PHASE_MIN_HANDS) return null;
    const c = ratingCore(s);
    if (s.nEval < PHASE_FULL_HANDS) return rangeOf(c, Math.max(c.gap, 200));
    return { R: c.R, lo: Math.max(1000, c.R - c.gap), hi: Math.min(3200, c.R + c.gap),
      band: c.band, style: c.style, asl: c.asl, key: c.key, nEval: c.nEval };
  }

  // 把某分析行转成落子方视角的 E=(S 原始分, W 胜率, M 杀棋步数)。
  function qualEval(row, isBlackSide) {
    if (!row || typeof row.blackWin !== 'number' || !isFinite(row.blackWin)) return null;
    // blackWin 已是固定黑方视角；EVAL/score/mate 与 WINRATE 同为「行棋方视角」。
    // 必须先用 row.side 把引擎值还原成黑方视角，再按被评估方翻视角。
    // 旧代码只按 isBlackSide 翻转：白方行棋的一行被当成黑方视角，
    // 于是无禁手局面也会冒出「漏防对方杀点 / 放走必胜」这类错判。
    const side = row.side || ((row.ply % 2 === 0) ? B : W);
    const engineSign = (side === B) ? 1 : -1;
    const viewerSign = isBlackSide ? 1 : -1;
    const sign = engineSign * viewerSign;
    const winRate = isBlackSide ? row.blackWin : 1 - row.blackWin;
    const S = (typeof row.score === 'number' && isFinite(row.score)) ? sign * row.score : null;
    const M = (typeof row.mate === 'number' && isFinite(row.mate)) ? sign * row.mate : null;
    return { W: Math.max(0, Math.min(1, winRate)), S: S, M: M };
  }
  function qualVerdict(e) {
    if (!e) return { V: 'UNKNOWN', D: null };
    if (e.M !== null && e.M !== 0) return { V: e.M > 0 ? 'WIN' : 'LOSS', D: Math.abs(e.M) };
    if (e.W >= 0.995) return { V: 'WIN', D: Math.max(1, Math.round((1 - e.W) * 100)) };
    if (e.W <= 0.005) return { V: 'LOSS', D: Math.max(1, Math.round(e.W * 100)) };
    return { V: 'UNKNOWN', D: null };
  }
  // 胜率换算：杀棋按 1/0 饱和，避免饱和区被压成 50% 后丢失区分度。
  function effWin(e) {
    if (!e) return 0.5;
    if (e.M > 0) return 1;
    if (e.M < 0) return 0;
    return Math.max(0, Math.min(1, e.W));
  }
  // 即时胜点：n_safe / VCF 的子搜索在浏览器里太贵，这里只做一层的「下一手成五」检测，
  // 用于事件层（漏防 / 错杀）与唯一解降级判定，界面会标注为近似。
  function insightWinPoints(board, color) {
    const pts = [];
    for (let y = 0; y < N; y++) for (let x = 0; x < N; x++) {
      if (board[y * N + x] !== G.E) continue;
      let near = false;
      for (let dy = -2; dy <= 2 && !near; dy++) for (let dx = -2; dx <= 2; dx++) {
        const nx = x + dx, ny = y + dy;
        if (nx < 0 || ny < 0 || nx >= N || ny >= N || (!dx && !dy)) continue;
        if (board[ny * N + nx] !== G.E) { near = true; break; }
      }
      if (!near) continue;
      board[y * N + x] = color;
      const wr = G.winResult(board, x, y, insightRuleKey);
      board[y * N + x] = G.E;
      if (wr && wr.color === color) pts.push({ x: x, y: y });
    }
    return pts;
  }
  function hasPoint(list, mv) { return !!list && list.some(p => p.x === mv.x && p.y === mv.y); }
  function percentile(values, p) {
    if (!values.length) return 0;
    const arr = values.slice().sort((a, b) => a - b);
    const idx = Math.max(0, Math.min(arr.length - 1, Math.ceil(p * arr.length) - 1));
    return arr[idx];
  }
  function levelFromR(R) {
    for (const lv of RATING_LEVELS) if (R >= lv.minR) return lv.key;
    return 'E';
  }
  function levelFromKey(k) {
    if (k >= 0.85) return 'S';
    if (k >= 0.65) return 'A';
    if (k >= 0.45) return 'B';
    if (k >= 0.28) return 'C';
    return 'D';
  }
  function worseLevel(a, b) {
    return RATING_LEVELS.findIndex(l => l.key === a) >= RATING_LEVELS.findIndex(l => l.key === b) ? a : b;
  }

  // v7 分级：把「好手」与「本手」分开，并剔除强制手与死水手的好手 credit。
  //  - 好手(极佳/优秀)：命中引擎首选且胜率几乎无损失；Rapfi 吊打人类，
  //    所以只有真正走出引擎级的一选，才算好手，不能凡是不出错就算好手。
  //  - 本手(良好)：等价/略有偏差，是不出错的常规着法，不计入好手率。
  //  - rank 只保证「引擎一选不会因跨行噪声被误判成疑」，不直接等于好手。
  function gradeMove(m) {
    if (m.forbidden) return { key: 'blunder', reason: 'forbidden', note: '黑方' + m.forbidden + '，规则违规' };
    // v19：无评估手一律不给质量判档——杜绝终局后/未分析手出现「50%→50%」或虚构败着。
    if (m.evalMissing || m.postTerminal || m.terminal) return { key: 'good', reason: 'noeval', note: '无评估·不计判档' };
    // v19：事件败着必须先有实质胜率损失。L/Le 都为 0（或缺失）时，
    // 单靠 allowWin/missedWin 事件短路会产出「败着但损失 0%」的自相矛盾结论。
    const le0 = (m.Le === undefined || m.Le === null) ? effectiveLoss(m.L) : m.Le;
    const hasRealLoss = le0 !== null && le0 > 0.005;
    if (m.allowWin && hasRealLoss) return { key: 'blunder', reason: 'miss_defense', note: '漏防对方必胜' };
    if (m.missedWin && hasRealLoss) return { key: 'blunder', reason: 'missed_win', note: '错失己方必胜' };
    if (m.finalizedAfter && !m.finalizedBefore && hasRealLoss) return { key: 'blunder', reason: 'gave_win', note: '亲手交出必胜' };
    // v6/v7：无难度着法只记本手，不给好手 credit。哪怕引擎也只推荐这一点，
    // 它证明的是局面被迫/局面无区分度，不是棋手水平。
    // v19：大后盘短杀 / 60 手后均势和棋优先标出，口径更直观一致。
    if (m.shortMate) return { key: 'good', reason: 'short_mate', note: '短杀收尾（≤M5）· 完全不计分' };
    if (m.lateDraw) return { key: 'good', reason: 'late_draw', note: '60 手后均势和棋·完全不计分' };
    if (m.trivialWin) return { key: 'good', reason: 'trivial_win', note: '成五取胜·完全不计分' };
    if (m.forced) return { key: 'good', reason: 'forced_defense', note: '唯一防守点·完全不计分' };
    // 局末死水：谁下都一样，完全不计分（既不加分也不减分）。
    if (m.deadWater) return { key: 'good', reason: 'dead_water', note: '局末死水·完全不计分' };
    if (m.flat) return { key: 'good', reason: 'flat', note: '多解局面命中一选·完全不计分' };
    const Le = m.Le === undefined || m.Le === null ? effectiveLoss(m.L) : m.Le;
    if (Le === null) return { key: 'good', reason: 'noeval', note: '引擎无评估' };
    const r = Number(m.rank) || 99;
    const rawL = (m.L === null || m.L === undefined) ? Math.max(0, Number(Le) + RATING_NOISE_FLOOR) : Math.max(0, Number(m.L));
    // v20：评级以「实际胜率损失」为主，不再让「引擎第 2–5 选」的排名压制评级。
    // 损失 0–3 个百分点统一进优秀（唯一解且接近零损失为极佳），4–8 个百分点才是良好；
    // 避免 0% / 1% / 2% 损失的一选或等价好手被错评成良好，也避免 12% 损失被排名兜底成良好。
    if (r === 1) {
      // 引擎一选：损失极小才配「好手」；损失偏大说明跨行评估冲突，按实际损失降档。
      if (m.unique && Le <= 0.02) return { key: 'excellent', reason: 'only_move', note: '唯一解命中' };
      if (rawL <= 0.03) return { key: 'great', reason: 'best', note: '引擎一选' };
      if (rawL <= 0.08) return { key: 'good', reason: 'best_minor', note: '引擎一选·小幅损失' };
      if (Le <= 0.20) return { key: 'imprecise', reason: 'noisy_eval', note: '引擎一选但评估冲突' };
      if (Le <= 0.45) return { key: 'mistake', reason: 'mistake', note: '优势受损' };
      return { key: 'blunder', reason: 'blunder', note: '胜率大跌' };
    }
    if (rawL <= 0.03) {
      return { key: 'great', reason: 'near_best',
        note: (r >= 2 && r <= 5) ? '引擎候选内·几乎无损失' : '等价本手·几乎无损失' };
    }
    if (rawL <= 0.08) {
      return { key: 'good', reason: (r >= 2 && r <= 5) ? 'top_pick' : 'equivalent',
        note: (r >= 2 && r <= 5) ? '引擎候选内' : '等价本手' };
    }
    // 损失超过 8 个百分点：只按搜索噪声修正后的有效损失逐档降级。
    if (Le <= 0.20) return { key: 'imprecise', reason: 'inaccurate', note: '让出主动权' };
    if (Le <= 0.45) return { key: 'mistake', reason: 'mistake', note: '优势受损' };
    return { key: 'blunder', reason: 'blunder', note: '胜率大跌' };
  }

  // v10：单手惰性判定——只看局面本身，不按「第几手」一刀切。
  // v12：局面胜负偏向不超过 ±22%、着法几乎不改变胜负、双方都无即时成五/杀棋即为惰性。
  // 单手惰性不直接降级：需先出现连续惰性段确认局面真正进入死水。
  function isInertMove(L, wAfterPlayed, ctx) {
    return L !== null && L !== undefined && L <= INERT_L_MAX &&
      Math.abs(wAfterPlayed - 0.5) <= INERT_BALANCE_MAX &&
      ctx.myWins.length === 0 && ctx.oppWins.length === 0 && ctx.oppWinsAfter.length === 0 &&
      !ctx.wr && ctx.vStar === 'UNKNOWN' && ctx.vPlay === 'UNKNOWN';
  }

  // v11：盘末死水段——从终局往前倒推，只有「一直延续到收官」的连续惰性段才算死水。
  // 关键：中盘平衡相持同样满足局部惰性（均势 + L 小 + 无即时成五点），单看局面
  // 无法与盘末死水区分；但相持段后面还会有攻防/胜率变化/成五等实质手，倒推会被
  // 这些实质手截断，因此中盘相持手全部保留计分（安度等相持型棋手不再被低估）。
  // 只有真正从某手起一路惰性到终局的盘末填子才剔除，不设手数上限：20 手死水全剔。
  function markDeadWaterSegments(moves) {
    let end = moves.length;
    while (end > 0) {
      const m = moves[end - 1];
      if (m.counted && m.inert && !m.forced && !m.trivialWin) end--;
      else break;
    }
    if (moves.length - end < DEAD_RUN_MIN) return;
    for (let i = end; i < moves.length; i++) {
      const m = moves[i];
      m.deadWater = true;
      m.counted = false;
      m.countReason = '均势死水';
      Object.assign(m, gradeMove(m));
    }
  }

  // v14：多解一选——逐手判定，不再按「连续段」整段剔除。
  // 用户的口径：某一局面下有多个选点与一选的胜率差在 5% 以下时，此手命中一选也不计分。
  // 满足以下全部条件才判为多解一选并剔除：
  //   1) 命中引擎一选（rank=1）——只针对「命中一选」的手，非一选手本就按损失正常评分；
  //   2) 局面胜率贴近 50%（±5%）且落子后仍贴近 50%——近似「一选与大量候选点胜负接近」；
  //   3) 一选胜率与实战胜率差 ≤5%（L≤MULTI_GAP_MAX）——胜率差在 5 个百分点以内；
  //   4) 没有即时成五/胜负判定（vStar/vPlay 均 UNKNOWN，无 allowWin/missedWin）。
  // 关键：唯一解、战术手、强制手即使处于均势也保留计分，避免 v13 那种「不论难度一律不计分」。
  function isMultiSolutionBest(m) {
    if (!m || !m.counted || m.forbidden || m.deadWater || m.flat) return false;
    if (m.rank !== 1) return false;                 // 只处理命中一选的手
    if (m.unique) return false;                     // 唯一解有判断力，保留计分
    if (m.tactical || m.allowWin || m.missedWin) return false;
    if (m.vStar !== 'UNKNOWN' || m.vPlay !== 'UNKNOWN') return false;
    if (m.L === null || m.L === undefined || m.L > MULTI_GAP_MAX) return false;
    if (Math.abs(m.wBefore - 0.5) > MULTI_BALANCE_MAX) return false;
    if (Math.abs(m.wAfterPlayed - 0.5) > MULTI_BALANCE_MAX) return false;
    return true;
  }
  function markMultiSolutionBest(moves) {
    moves.forEach(m => {
      if (!isMultiSolutionBest(m)) return;
      m.counted = false;
      m.flat = true;
      m.countReason = '多解一选';
      Object.assign(m, gradeMove(m));
    });
  }

  /* v17 三阶段划分：必须在死水标记之后、多解剔除之后执行。
     尾盘起点取两者较早者：
       1) 引擎某手落完后判出 WIN/LOSS（必胜/必败），从这手起进入尾盘；
          对手存在即时胜点（oppWinsAfter）不算「必胜」，那是中盘的战术交换。
       2) 延续到棋谱最后一手的连续死水段第一手（死水必和）。
     开局固定前 15 手；若尾盘在第 15 手之前就开始，开局到尾盘前一手为止，三段严格不重叠。 */
  function assignInsightPhases(moves) {
    const total = moves.length;
    let decidedPly = null, deadPly = null;
    for (let i = 0; i < total; i++) {
      const v = moves[i].vPlay;
      if (v === 'WIN' || v === 'LOSS') { decidedPly = i + 1; break; }
    }
    if (total) {
      let j = total - 1;
      while (j >= 0 && moves[j].deadWater) j--;
      if (j < total - 1) deadPly = j + 2;
    }
    const starts = [];
    if (decidedPly) starts.push(decidedPly);
    if (deadPly) starts.push(deadPly);
    const endgameStart = starts.length ? Math.min.apply(null, starts) : total + 1;
    const openingEnd = Math.min(PHASE_OPENING_PLIES, Math.max(0, endgameStart - 1), total);
    moves.forEach((m, i) => {
      const ply = i + 1;
      m.phase = ply <= openingEnd ? 'opening' : (ply < endgameStart ? 'main' : 'endgame');
    });
    return {
      openingEnd: openingEnd,
      endgameStart: endgameStart <= total ? endgameStart : null,
      endgameReason: decidedPly && deadPly
        ? (decidedPly <= deadPly ? 'decided' : 'dead')
        : (decidedPly ? 'decided' : (deadPly ? 'dead' : null)),
      decidedPly: decidedPly, deadPly: deadPly
    };
  }

  function summarizeSide(list, opts) {
    // v12 核心：只有「有判断力含量」的手才参与评分。挡冲4(forced)、成五(trivialWin)、
    // 定式、局末死水这类手既不加分也不减分——必须从所有分母中剔除。
    // 此前它们判为「良」留在分母里，把一选命中率/好手率稀释成虚低；这是本轮修正的根因。
    const scored = list.filter(m => m.counted !== false && !m.forced && !m.trivialWin);
    // 分阶段等权：段内按手数平均、段间固定 20%/50%/30% 权重。
    const buckets = { opening: [], main: [], endgame: [] };
    scored.forEach(m => {
      // 深度评分还原的手只有 Le（已扣噪声地板）、没有原始 L，需放行；单局手两个字段都有。
      if ((m.L === null || m.L === undefined) && (m.Le === null || m.Le === undefined)) return;
      const ph = m.phase === 'opening' || m.phase === 'endgame' ? m.phase : 'main';
      buckets[ph].push(m);
    });
    const present = ['opening', 'main', 'endgame'].filter(ph => buckets[ph].length);
    const wTotal = present.reduce((a, ph) => a + PHASE_WEIGHT[ph], 0) || 1;
    let ASL = 0, ASLw = 0, goodRate = 0, solidRate = 0;
    const dist = { excellent: 0, great: 0, good: 0, imprecise: 0, mistake: 0, blunder: 0 };
    const allLe = [];
    present.forEach(ph => {
      const arr = buckets[ph], w = PHASE_WEIGHT[ph] / wTotal;
      let sL = 0, sW = 0, sC = 0, good = 0, solid = 0;
      arr.forEach(m => {
        const Le = m.Le === undefined || m.Le === null ? effectiveLoss(m.L) : m.Le;
        const c = m.complexity || 1;
        allLe.push(Le);
        sL += Le; sW += Le * c; sC += c;
        // 好手率只算「极佳+优秀」；「本手」单列，不刷好手率。
        if (m.key === 'excellent' || m.key === 'great') good++;
        if (m.key === 'good') solid++;
        if (dist[m.key] !== undefined) dist[m.key]++;
      });
      ASL += (sL / arr.length) * w;
      ASLw += (sC ? sW / sC : 0) * w;
      goodRate += (good / arr.length) * w;
      solidRate += (solid / arr.length) * w;
    });
    const blunders = scored.filter(m => m.key === 'blunder').length;
    const missDefense = scored.filter(m => m.allowWin).length;
    const missedWin = scored.filter(m => m.missedWin).length;
    // 一选命中率分母只含有判断力的手：强制手/成五手/死水手全部不计分。
    const rankTotal = scored.length;
    const rankHit = scored.filter(m => m.rank === 1).length;
    const tacticTotal = scored.filter(m => m.tactical).length;
    const tacticHit = scored.filter(m => m.tactical && m.rank === 1).length;
    const attackErr = scored.filter(m => m.missedWin).reduce((a, m) => a + (m.Le || 0), 0);
    const defenseErr = scored.filter(m => m.allowWin).reduce((a, m) => a + (m.Le || 0), 0);
    const out = {
      n: scored.length, nCore: scored.length, nEval: scored.length,
      goodRate: goodRate, solidRate: solidRate, ASL: ASL, ASLw: ASLw,
      P90: percentile(allLe, 0.9),
      blunderPer100: scored.length ? blunders / scored.length * 100 : 0,
      missDefense: missDefense, missedWin: missedWin,
      keyRate: rankTotal ? rankHit / rankTotal : 0, keyHit: rankHit, keyTotal: rankTotal,
      tacticRate: tacticTotal ? tacticHit / tacticTotal : 0, tacticHit: tacticHit, tacticTotal: tacticTotal,
      adRatio: attackErr / Math.max(defenseErr, 0.01),
      gradeDist: dist
    };
    // v17：阶段内统计用同一套 summarizeSide 递归计算（single-phase 时权重归一化为 1），
    // 保证阶段分与综合分口径完全一致。opts.noPhases 防止无限递归。
    if (!opts || !opts.noPhases) {
      out.phases = {};
      PHASE_KEYS.forEach(ph => {
        out.phases[ph] = summarizeSide(scored.filter(m => (m.phase || 'main') === ph), { noPhases: true });
      });
      out.phaseCoverage = PHASE_KEYS.filter(ph => out.phases[ph].nEval > 0).length;
    }
    return out;
  }

  // 单局评级与多局深度评分共用的统一逐手统计口径。
  // 传入已 counted 的手（或含 counted 标记的手），输出阶段等权后的 ASLw/命中率/好手率/事件指标。
  // 深度评分把多局的逐手记录还原成同样的对象再调用本函数，保证两处口径完全一致、结果可比。
  function computeSideStats(list) { return summarizeSide(list); }

  /* v18 关键修复：评级胜率必须来自「落子前同一轮多候选」。
     旧口径把「上一手行的胜率」当一选、「下一手行的胜率」当实战，两行是各自独立
     重新搜索的，短思考时间下同一推荐手的胜率会翻转，于是报告里出现
     「引擎推荐 E9，却判 E9 损失 100%」这种自相矛盾的结论。
     新口径：若 rowStar.cands 中有实战手，直接取该候选 win 作为实战胜率，
     一选与实战都来自同一次 YXNBEST；实战手跌出候选才回退到下一手行的独立评估。 */
  function insightCandidateEval(rowStar, rowPlay, mv, isBlack) {
    const clampW = v => Math.max(0, Math.min(1, Number(v) || 0));
    const toMover = blackWin => isBlack ? blackWin : 1 - blackWin;
    const toBlack = sideWin => isBlack ? sideWin : 1 - sideWin;
    const cands = (rowStar && Array.isArray(rowStar.cands))
      ? rowStar.cands.filter(c => c && isFinite(c.win) && c.x !== undefined && c.y !== undefined)
      : [];
    let bestMoverWin = null, playedMoverWin = null, rank = null, candGap = null;
    let source = cands.length ? 'multipv' : 'row';
    if (cands.length) {
      const sorted = cands.slice().sort((a, b) => Number(b.win) - Number(a.win));
      bestMoverWin = clampW(sorted[0].win);
      candGap = sorted.length > 1 ? Math.max(0, bestMoverWin - clampW(sorted[1].win)) : null;
      const hit = sorted.findIndex(c => c.x === mv.x && c.y === mv.y);
      if (hit >= 0) { rank = hit + 1; playedMoverWin = clampW(sorted[hit].win); }
    }
    if (playedMoverWin === null) {
      const bw = rowPlay && typeof rowPlay.blackWin === 'number' && isFinite(rowPlay.blackWin) ? rowPlay.blackWin : null;
      playedMoverWin = bw === null ? null : clampW(toMover(bw));
      source = 'postmove';
    }
    if (bestMoverWin === null) {
      const bw = rowStar && typeof rowStar.blackWin === 'number' && isFinite(rowStar.blackWin) ? rowStar.blackWin : null;
      bestMoverWin = bw === null ? null : clampW(toMover(bw));
    }
    const L = (bestMoverWin === null || playedMoverWin === null)
      ? null : Math.max(0, bestMoverWin - playedMoverWin);
    return {
      bestMoverWin: bestMoverWin, playedMoverWin: playedMoverWin,
      bestBlackWin: bestMoverWin === null ? null : toBlack(bestMoverWin),
      playedBlackWin: playedMoverWin === null ? null : toBlack(playedMoverWin),
      L: L, rank: rank, candGap: candGap, candTotal: cands.length, source: source
    };
  }

  // v19 审计修复：在用引擎逐手搜索之前，先用主线程权威规则（G.winResult + forbiddenMove）
  // 复算整局的规则终局并下发给 worker。worker 自带的五连近似无法识别禁手/长连不胜，
  // 曾导致三三禁手后仍继续搜索、Swap2 六连被误判黑胜、曲线混入非法局面。
  // 终局判断因此只有一个权威实现（这里），worker 收到后从该手起停止搜索并生成 postTerminal。
  function insightAuthoritativeTerminal(moves, ruleKey) {
    if (!Array.isArray(moves) || !moves.length) return null;
    const b = new Array(N * N).fill(G.E);
    const renjuOpening = isRenjuInsightRule(ruleKey);
    const forbidRule = renjuOpening || ruleKey === 'forbidden';
    for (let i = 1; i <= moves.length; i++) {
      const mv = moves[i - 1];
      if (!mv || mv.x < 0 || mv.y < 0 || mv.x >= N || mv.y >= N) break;
      const isBlack = (i % 2 === 1);
      b[mv.y * N + mv.x] = isBlack ? B : W;
      const wr = G.winResult(b, mv.x, mv.y, ruleKey);
      const forbidden = isBlack && forbidRule && (!renjuOpening || i > 5)
        ? (G.forbiddenMove(b, mv.x, mv.y) || null) : null;
      if (wr || forbidden) {
        return { ply: i, winner: wr ? (wr.color === B ? '黑胜' : '白胜') : '黑方禁手判负，白胜' };
      }
    }
    return null;
  }

  function analyzeInsight() {
    // ★ v30 根因修复：分析进行中 scan-progress 是「就地写 insightRows[i-1]=row」，
    // 数组引用与长度都不变。旧缓存键只看 rowsRef + rowsLen，于是第一次算出的
    // 空结果（当时 blackWin 还全 null）被一直复用——进度条在涨、逐手胜率却全是 —，
    // 用户看到的就是「胜率出不来 / 出来又退回」。缓存键必须包含「已出真实胜率的手数」，
    // 每多算一手就失效重算；scan-done 整体换数组时自然也失效。
    const analyzedCount = insightRows.reduce((n, r) =>
      n + (r && !r.opening && typeof r.blackWin === 'number' && isFinite(r.blackWin) ? 1 : 0), 0);
    if (insightAnalysis && insightAnalysis.token === insightToken && insightAnalysis.rowsRef === insightRows
        && insightAnalysis.rowsLen === insightRows.length && insightAnalysis.analyzedCount === analyzedCount)
      return insightAnalysis;
    if (!insightMoves.length) return null;
    const board = new Array(N * N).fill(G.E);
    const renjuOpening = isRenjuInsightRule(insightRuleKey);
    const forbidRule = renjuOpening || insightRuleKey === 'forbidden';
    const moves = [];
    let ruleTerminalPly = insightTerminal ? insightTerminal.ply : null;
    let ruleTerminalWinner = insightTerminal ? insightTerminal.winner : null;
    for (let i = 1; i <= insightMoves.length; i++) {
      const mv = insightMoves[i - 1], isBlack = (i % 2 === 1), color = isBlack ? B : W;
      const before = board.slice();
      const myWins = insightWinPoints(before, color);
      const oppWins = insightWinPoints(before, isBlack ? W : B);
      const rowStar = i > 1 ? insightRows[i - 2] : null;
      const rowPlay = insightRows[i - 1];
      const play = qualEval(rowPlay, isBlack);
      // v19 审计修复：首手没有「落子前」空盘 MultiPV，旧实现用 {W:0.5} 当引擎一选，
      // 把人为设定的均势值显示成「引擎一选 50%」。
      // 首手一律标为参考手（无真实评估），不参与严格评级，也不生成胜率/失误判语。
      // 连珠前 5 手仍生成字段，但计入定式期剔除。
      const firstHand = i === 1;
      const star = rowStar ? qualEval(rowStar, isBlack) : null;
      const ce = insightCandidateEval(rowStar, rowPlay, mv, isBlack);
      const evalMissing = (firstHand || !play || !star) && ce.source !== 'multipv';
      // v19：M5 / -M5 及更短手数的必胜必败属于收官执行，不再计入评级。
      const matedBefore = !evalMissing && !!star && star.M !== null && star.M !== 0 && Math.abs(star.M) <= SHORT_MATE_MAX;
      const matedAfter = !evalMissing && !!play && play.M !== null && play.M !== 0 && Math.abs(play.M) <= SHORT_MATE_MAX;
      const shortMate = !!(matedBefore || matedAfter);
      const candidateVerdict = w => (w === null || w === undefined)
        ? 'UNKNOWN' : (w >= 0.995 ? 'WIN' : (w <= 0.005 ? 'LOSS' : 'UNKNOWN'));
      // 有同轮候选时，事件判定也用同一轮胜率，避免下一局面独立搜索翻转 verdict。
      // v19：无真实评估时统一为 UNKNOWN/null，禁止 effWin(null) 把 50% 当结论。
      const vStar = evalMissing ? 'UNKNOWN' : (ce.source === 'multipv' ? candidateVerdict(ce.bestMoverWin) : qualVerdict(star).V);
      const vPlay = evalMissing ? 'UNKNOWN' : (ce.source === 'multipv' ? candidateVerdict(ce.playedMoverWin) : qualVerdict(play).V);
      const wBefore = evalMissing ? null : (ce.bestMoverWin !== null ? ce.bestMoverWin : effWin(star));
      const wAfterBest = wBefore;
      const wAfterPlayed = evalMissing ? null : (ce.playedMoverWin !== null ? ce.playedMoverWin : effWin(play));
      const L = evalMissing ? null : (ce.L !== null ? ce.L : Math.max(0, Math.min(1, wAfterBest - wAfterPlayed)));
      const pv = (rowStar && rowStar.pv) || [];
      const best = rowStar && rowStar.best;
      // 排名优先取同轮候选的真实名次；旧 PV 推断只作无候选时的兜底。
      const samePoint = p => p && p.x === mv.x && p.y === mv.y;
      const isTop = !!(samePoint(best) || (pv.length && samePoint(pv[0])));
      let pvSide = -1;
      for (let k = 2; k < pv.length; k += 2) if (samePoint(pv[k])) { pvSide = k; break; }
      const rank = ce.rank !== null ? ce.rank : (isTop ? 1 : (pvSide >= 0 ? 2 : 99));

      const idx = mv.y * N + mv.x;
      board[idx] = color;
      const wr = G.winResult(board, mv.x, mv.y, insightRuleKey);
      const forbidden = isBlack && forbidRule && (!renjuOpening || i > 5)
        ? (G.forbiddenMove(board, mv.x, mv.y) || null) : null;
      // 规则终局优先于引擎胜率：五连/禁手一旦出现，本手只记结果，后续手数一律不计分。
      if (!ruleTerminalPly && (wr || forbidden)) {
        ruleTerminalPly = i;
        ruleTerminalWinner = wr ? (wr.color === B ? '黑胜' : '白胜') : '黑方禁手判负，白胜';
      }
      const terminalHere = ruleTerminalPly === i;
      const postTerminal = ruleTerminalPly !== null && i > ruleTerminalPly;
      const oppWinsAfter = insightWinPoints(board, isBlack ? W : B);
      // v6：识别「没有难度」的着法。
      // forced：对手冲四/成活四，自己只有这一点能防，防住后对方不再有即时胜点。
      // trivialWin：自己已有下一手成五点，直接成五只是执行，不是判断力。
      // unavoidable：对方双四等多胜点，挡掉一个仍挡不住，不应判成玩家失误。
      const blocksOpp = oppWins.length > 0 && hasPoint(oppWins, mv);
      const forced = !!blocksOpp && oppWinsAfter.length === 0;
      // v19 审计修复：unavoidable（多胜点、怎么都挡不完）必须同时覆盖「挡了一个仍挡不住」
      // 和「实战完全没挡」两种情形——后者过去反而不算 unavoidable，被误判成漏防败着。
      // 唯一例外：只有一个胜点且实战没挡，那才是真正的漏防。
      const unavoidable = oppWins.length > 1 && oppWinsAfter.length > 0;
      const trivialWin = myWins.length > 0 && hasPoint(myWins, mv);
      const phase = i <= 8 ? 'opening' : (i >= insightMoves.length - 8 ? 'endgame' : 'main');
      // v11：惰性判定只看局面本身；是否剔除由「延续到终局」的死水段倒推决定。
      const isInert = isInertMove(L, wAfterPlayed, { myWins, oppWins, oppWinsAfter, wr, vStar, vPlay });
      const inBook = !!(insightSkipOpening && i <= 5);
      const finalizedBefore = !evalMissing && vStar !== 'UNKNOWN';
      const finalizedAfter = !evalMissing && !!(wr || vPlay !== 'UNKNOWN' || oppWinsAfter.length);
      // 放走必胜：除了杀棋判定翻转，还要抓「引擎评估从必胜(≈90%+)掉到胜/败之间」的胜率塌方，
      // 否则白方 I10 这类一手把黑方胜率从 92% 放到 51% 的着法会被误评「良」。
      const winCollapse = wBefore !== null && wAfterPlayed !== null && wBefore >= 0.88 && wAfterPlayed <= 0.65;
      // v19：所有质量事件都必须有真实评估才成立。未分析手/终局后手不得生成失误判语。
      const missedWin = !evalMissing && !!((vStar === 'WIN' && vPlay !== 'WIN') || winCollapse || (myWins.length && !hasPoint(myWins, mv)));
      // 漏防只在「对方有明确单点杀、实战没挡、且本手不是已成五取胜」时成立；
      // 局面本就必败/多胜点无法兼顾/无评估时不记玩家败着，杜绝「败着但胜率损失 0%」。
      const allowWin = !evalMissing && !trivialWin && !wr &&
        !!((vPlay === 'LOSS' && vStar !== 'LOSS' && !unavoidable) || (oppWins.length === 1 && !blocksOpp));
      // 唯一解只给「有选择余地」的局面：强制防守与直接成五都不算唯一解。
      // 有同轮候选时再要求一选与第二选有实质差距，避免均势多解被误标唯一解。
      const unique = !evalMissing && !!(!forced && !trivialWin &&
        ((rank === 1 && L !== null && L <= 0.02 && (ce.candGap === null || ce.candGap >= 0.03)) ||
         (myWins.length === 1 && hasPoint(myWins, mv))));
      const Le = effectiveLoss(L);
      const m = {
        moveNo: i, side: isBlack ? 'B' : 'W', point: G.coord(mv.x, mv.y), x: mv.x, y: mv.y,
        ruleFamily: ratingFamilyOf(insightRuleKey),
        phase: phase,
        inBook: inBook, forbidden: forbidden, evalMissing: evalMissing,
        terminal: terminalHere, postTerminal: postTerminal,
        terminalWinner: terminalHere ? ruleTerminalWinner : null,
        wBefore: wBefore, wAfterBest: wAfterBest, wAfterPlayed: wAfterPlayed, L: L, Le: Le,
        rank: rank, nCand: ce.candTotal, candGap: ce.candGap, candSource: ce.source,
        nSafe: null, unique: unique, complexity: null,
        forced: forced, trivialWin: trivialWin, unavoidable: unavoidable,
        shortMate: shortMate, lateDraw: false,
        mateBefore: star ? star.M : null, mateAfter: play ? play.M : null,
        inert: isInert, deadWater: false, flat: false,
        tactical: !!(myWins.length || oppWins.length || vStar !== 'UNKNOWN' || vPlay !== 'UNKNOWN'),
        balance: Math.abs(wBefore - 0.5) < 0.08 ? 'even' : (wBefore >= 0.58 ? 'win' : 'lose'),
        missedWin: missedWin, allowWin: allowWin,
        finalizedBefore: finalizedBefore, finalizedAfter: finalizedAfter,
        decisionBlocked: finalizedBefore, // v17：只在尾盘重新放行，其他阶段仍不计分
        irreversible: !!(finalizedAfter || oppWinsAfter.length),
        protocolVersion: RATING_PROTOCOL_VERSION,
        // v12/v14：挡冲4(forced)、成五(trivialWin) 与定式/死水/多解一选一样完全不计分。
        // 它们没有判断力含量，既不能证明水平，留在分母里又拉低一选命中率与好手率。
        counted: !inBook && !forbidden && !terminalHere && !postTerminal && !finalizedBefore && !evalMissing && !forced && !trivialWin && !shortMate,
        countReason: terminalHere ? (forbidden ? '禁手判负' : '规则终局') : (postTerminal ? '规则终局后手数' : (shortMate ? '短杀收尾（≤M5）' : (forced ? '唯一防守点' : (trivialWin ? '成五手' : null)))),
        bestLine: pv.map(p => G.coord(p.x, p.y)),
        vStar: vStar, vPlay: vPlay,
        before: wBefore, after: wAfterPlayed
      };
      Object.assign(m, gradeMove(m));
      if (terminalHere || postTerminal) {
        // 规则终局手只记结果，不给「败着」这类质量评级；后续手数同样不评级。
        // B3/B4：同时清掉事件标志，避免失误归因/统计/跳转仍把终局手当漏防。
        m.key = 'good'; m.reason = 'terminal';
        m.allowWin = false; m.missedWin = false; m.L = null; m.Le = null;
        m.note = terminalHere
          ? (forbidden ? '黑方' + forbidden + '，规则违规 · 不计统计' : (ruleTerminalWinner + ' · 不计统计'))
          : '规则终局后手数 · 不计分';
      }
      moves.push(m);
    }
    // v7：死水段标记。单手「谁下都一样」不能证明水平，必须连续出现才说明局面冻结。
    markDeadWaterSegments(moves);
    // v20：取消「多解一选」剔除——均势局面命中引擎一选同样是有效着法，
    // 不能再把第 7 手这种 49%→49%、一选零损失的正常棋标成「略」并踢出统计。
    // markMultiSolutionBest(moves);
    // v19：超过 60 手仍长期贴近 50% 的均势和棋手数不计分；实质胜负手/失误照常保留。
    const lastRowForDraw = insightRows[insightRows.length - 1] || null;
    const lastEvalDraw = !!(lastRowForDraw && !lastRowForDraw.opening && !lastRowForDraw.postTerminal && (
      (typeof lastRowForDraw.mate === 'number' && isFinite(lastRowForDraw.mate) && lastRowForDraw.mate === 0) ||
      (typeof lastRowForDraw.score === 'number' && isFinite(lastRowForDraw.score) && Math.abs(lastRowForDraw.score) <= 1) ||
      (typeof lastRowForDraw.blackWin === 'number' && isFinite(lastRowForDraw.blackWin) && Math.abs(lastRowForDraw.blackWin - 0.5) <= 0.06)));
    const metaDraw = !!(insightGameMeta && /和|draw/i.test(String(insightGameMeta.result || '')));
    const drawEnd = !ruleTerminalPly && moves.length > LATE_DRAW_PLY && (metaDraw || lastEvalDraw);
    if (drawEnd) moves.forEach((m, i) => {
      if (i + 1 <= LATE_DRAW_PLY || m.evalMissing || m.forbidden || m.terminal || m.postTerminal || m.counted === false) return;
      if (m.wBefore === null || m.wAfterPlayed === null) return;
      if (Math.abs(m.wBefore - 0.5) > LATE_DRAW_BALANCE_MAX || Math.abs(m.wAfterPlayed - 0.5) > LATE_DRAW_BALANCE_MAX) return;
      m.lateDraw = true;
      m.counted = false;
      m.countReason = '60手后均势和棋';
      Object.assign(m, gradeMove(m));
    });
    // v17：三阶段划分 + 尾盘重新计分。胜负已定之后的「执行手」过去一律不计分，
    // 导致尾盘永远没有样本；现在尾盘单独评估，只放行原本「因局面已定」被挡住的手，
    // 定式 / 禁手 / 规则终局 / 成五 / 唯一防守点 / 死水 / 多解一选依旧完全不计分。
    const phaseInfo = assignInsightPhases(moves);
    moves.forEach(m => {
      if (m.phase !== 'endgame' || !m.decisionBlocked) return;
      if (m.terminal || m.postTerminal || m.forbidden || m.inBook || m.evalMissing || m.deadWater || m.flat || m.forced || m.trivialWin || m.shortMate || m.lateDraw) return;
      m.counted = true;
      m.countReason = null;
    });
    // 规则终局（五连/禁手）之后一律不计分；引擎胜率终局化只作为尾盘起点提示，
    // 不再截断统计——否则尾盘没有任何手可评。
    let truncatedAt = ruleTerminalPly;
    let truncateKind = ruleTerminalPly ? 'rule' : null;
    if (!truncatedAt) {
      for (let i = 0; i < moves.length; i++) if (moves[i].finalizedAfter) { truncatedAt = i + 1; truncateKind = 'winrate'; break; }
    }
    if (truncatedAt !== null && truncateKind === 'rule') {
      moves.forEach((m, i) => {
        if (i + 1 > truncatedAt && !m.postTerminal) { m.counted = false; m.countReason = '规则终局后手数'; }
      });
    }
    const valid = moves.filter(m => m.counted);
    const result = {
      token: insightToken, rowsRef: insightRows, rowsLen: insightRows.length,
      analyzedCount: analyzedCount, moves: moves,
      truncatedAt: truncatedAt, truncateKind: truncateKind,
      phaseInfo: phaseInfo,
      terminalPly: ruleTerminalPly, terminalWinner: ruleTerminalWinner,
      nValid: valid.length, nCore: valid.length,
      deadCount: moves.filter(m => m.deadWater).length,
      flatCount: moves.filter(m => m.flat).length,
      forcedCount: moves.filter(m => m.forced || m.trivialWin).length,
      shortMateCount: moves.filter(m => m.shortMate).length,
      lateDrawCount: moves.filter(m => m.lateDraw).length,
      B: summarizeSide(valid.filter(m => m.side === 'B')),
      W: summarizeSide(valid.filter(m => m.side === 'W'))
    };
    insightAnalysis = result;
    return result;
  }

  function insightGradeOf(i) {
    const a = analyzeInsight();
    if (!a || i < 1 || i > a.moves.length) return null;
    const m = a.moves[i - 1];
    return m && !m.evalMissing && !m.terminal && !m.postTerminal && m.key ? m : null;
  }

  function insightRenderGrades() {
    const box = $('#insight-grade-summary');
    if (!box) return;
    const a = analyzeInsight();
    if (!a) { box.textContent = '分析完成后显示本局指标'; return; }
    // v330 学习中心：分析完成后把双方评级与教练复盘写入本机学习记录（幂等：同分同结果不重复写）
    try { if (!insightBusy) learnCaptureInsight(a); } catch (e) {}
    const renderSide = (side, name) => {
      const s = side === 'B' ? a.B : a.W;
      if (!s.n) return '<div class="grade-row"><span class="g-side ' + (side === 'B' ? 'b' : 'w') + '">' + name + '</span><div class="grade-bar"><i style="width:0%"></i></div><span class="g-level">—</span></div><div class="grade-detail">暂无有效手数</div>';
      const dist = GRADE_KEYS.map(k => '<span style="color:' + INSIGHT_GRADES[k].color + '">' + INSIGHT_GRADES[k].label + ' ' + s.gradeDist[k] + '</span>').join('');
      // 关键指标直接展示，次要指标收进「更多指标」，避免整张卡片变成一堵小字。
      const primary = '<span>ASL_w ' + s.ASLw.toFixed(3) + '</span>' +
        '<span>一选命中 ' + s.keyHit + '/' + s.keyTotal + '（' + Math.round(s.keyRate * 100) + '%）</span>' +
        '<span>败着/百手 ' + s.blunderPer100.toFixed(1) + '</span>' +
        '<span>漏防 ' + s.missDefense + '</span><span>错杀 ' + s.missedWin + '</span>';
      const secondary = '<span>ASL ' + s.ASL.toFixed(3) + '</span><span>P90 ' + s.P90.toFixed(2) + '</span>' +
        '<span>强制/成五 ' + (a.forcedCount || 0) + ' 手（不计分）</span>' +
        '<span>局末死水 ' + (a.deadCount || 0) + ' 手（不计分）</span>' +
        '<span>战术 ' + Math.round(s.tacticRate * 100) + '%</span><span>攻守比 ' + s.adRatio.toFixed(2) + '</span>' +
        // B9：好手率只算极佳+优秀，良好率单列显示，避免「好手率 0%」与「表现分 100」看似矛盾。
        '<span>良好/本手 ' + Math.round(s.solidRate * 100) + '%（单列，不计入好手率）</span>';
      return '<div class="grade-row"><span class="g-side ' + (side === 'B' ? 'b' : 'w') + '">' + name + '</span>' +
        '<div class="grade-bar"><i style="width:' + Math.round(s.goodRate * 100) + '%"></i></div>' +
        '<span class="g-level">' + Math.round(s.goodRate * 100) + '% · ' + s.nCore + ' 有效手</span></div>' +
        '<div class="grade-detail">' + dist + '</div><div class="grade-detail">' + primary + '</div>' +
        '<details class="grade-more"><summary>更多指标</summary><div class="grade-detail">' + secondary + '</div></details>';
    };
    const estB = estimateGameRating(a.B), estW = estimateGameRating(a.W);
    const renderEst = (side, name, est, s) => {
      const head = '<div class="est-row"><span class="g-side ' + (side === 'B' ? 'b' : 'w') + '">' + name + '</span>';
      const famTag = ' · ' + deepFamilyName(ratingFamilyOf(insightRuleKey)) + ' · 不可跨族比较';
      if (!est) return head + '<span class="est-score">—</span><span class="est-level">有效手 &lt;' + COMBINED_MIN_HANDS + '，样本不足' + famTag + '</span></div>';
      if (est.provisional) return head + '<span class="est-score">R ' + est.lo + '–' + est.hi + '</span>' +
        '<span class="est-level">' + COMBINED_MIN_HANDS + '–' + (COMBINED_FULL_HANDS - 1) + ' 手仅给区间，不给点估计' + famTag + '</span></div>';
      const ai = est.R >= 3000;
      const gap = Math.max(est.R - est.lo, est.hi - est.R);
      const facts = [];
      if (s.missDefense) facts.push('漏防 ' + s.missDefense);
      if (s.missedWin) facts.push('放走必胜 ' + s.missedWin);
      if (est.key >= 0.5) facts.push('一选命中 ' + Math.round(est.key * 100) + '%');
      if (est.asl <= 0.02) facts.push('胜率损失极小');
      else if (est.asl >= 0.15) facts.push('胜率损失偏大');
      return head + '<b class="est-score' + (ai ? ' ai' : '') + '">≈ ' + est.R + ' ±' + gap + '</b>' +
        '<span class="est-level">' + (ai ? 'AI / 半神' : est.band.name) + famTag + '</span></div>' +
        '<div class="est-style">画像：' + (facts.length ? facts.join(' · ') + '；' : '') + est.band.desc +
        '<br>风格：' + est.style + ' · ASL_w ' + est.asl.toFixed(3) + ' · 一选 ' + Math.round(est.key * 100) + '% · ' + s.nCore + ' 有效手</div>';
    };
    const bandList = WHR_BANDS.filter(b => b.min >= 1000);
    const bands = bandList.map((b, i) => {
      const range = b.min >= 3000 ? '3000+' : (bandList[i + 1] ? bandList[i + 1].min + '–' + (b.min - 1) : b.min + '+');
      return '<div class="band-item"><b>' + range + '</b><span>' + b.name + '：' + b.desc + '</span></div>';
    }).join('');
    const terminalBanner = a.terminalPly
      ? '<div class="terminal-banner">规则终局：第 ' + a.terminalPly + ' 手 ' + esc(a.terminalWinner || '') +
        insightTerminalNote() + '，本手只记结果，其后手数不计分。</div>'
      : '';
    const pi = a.phaseInfo || { openingEnd: Math.min(15, a.moves.length), endgameStart: null, endgameReason: null };
    const phaseRange = ph => {
      // v19：空阶段显示「未进入」，绝不拼出「第 6–5 手」这种反向区间。
      if (ph === 'opening') return pi.openingEnd >= 1 ? ('第 1–' + pi.openingEnd + ' 手') : '未进入';
      if (ph === 'main') {
        const from = pi.openingEnd + 1, to = (pi.endgameStart || (a.moves.length + 1)) - 1;
        return to >= from ? ('第 ' + from + '–' + to + ' 手') : '未进入';
      }
      return pi.endgameStart ? ('第 ' + pi.endgameStart + ' 手起 · ' + (pi.endgameReason === 'dead' ? '死水必和' : '一方必胜')) : '未进入尾盘';
    };
    const phaseCell = (s, est) => {
      const n = s ? s.nEval : 0;
      if (!est) return '<span class="pc-empty">— <i>' + n + ' 手</i></span>';
      if (est.provisional) return '<span class="pc-range">R ' + est.lo + '–' + est.hi + ' <i>' + n + ' 手</i></span>';
      return '<span class="pc-score">≈ ' + est.R + ' ±' + Math.max(est.R - est.lo, est.hi - est.R) + ' <i>' + n + ' 手</i></span>';
    };
    const phaseRows = PHASE_KEYS.map(ph => {
      const pb = a.B.phases && a.B.phases[ph], pw = a.W.phases && a.W.phases[ph];
      return '<div class="pt-row"><span class="pt-name">' + PHASE_META[ph].name + '<i>' + phaseRange(ph) + '</i></span>' +
        phaseCell(pb, estimatePhaseRating(pb)) + phaseCell(pw, estimatePhaseRating(pw)) + '</div>';
    }).join('');
    const combinedCell = s => {
      const est = estimateGameRating(s);
      if (!est) return '<span class="pc-empty">— <i>' + s.nEval + ' 手</i></span>';
      if (est.provisional) return '<span class="pc-range">R ' + est.lo + '–' + est.hi + ' <i>' + s.nEval + ' 手</i></span>';
      return '<span class="pc-score">≈ ' + est.R + ' ±' + Math.max(est.R - est.lo, est.hi - est.R) + ' <i>' + s.nEval + ' 手</i></span>';
    };
    const phaseTable = '<div class="est-head">分阶段评估 <span>开局 1–15 手 · 中盘 16 手起 · 尾盘 胜负已定/死水起</span></div>' +
      '<div class="phase-table"><div class="pt-head"><span>阶段</span><span>黑方</span><span>白方</span></div>' +
      phaseRows +
      '<div class="pt-row pt-combined"><span class="pt-name">综合<i>阶段等权 20% / 50% / 30%</i></span>' +
      combinedCell(a.B) + combinedCell(a.W) + '</div></div>' +
      '<div class="phase-note">单阶段 ≥' + PHASE_MIN_HANDS + ' 手给区间、≥' + PHASE_FULL_HANDS + ' 手给点估计；综合 ≥' + COMBINED_MIN_HANDS +
      ' 手给区间、≥' + COMBINED_FULL_HANDS + ' 手给点估计。尾盘死水必和段无判断力信息，仍不计分（阶段显示「—」属正常）。</div>';
    box.innerHTML = terminalBanner + renderSide('B', '黑方') + renderSide('W', '白方') +
      '<div class="est-head">双方等级分估计 <span>单局近似 · RenjuNet WHR 分段锚点</span></div>' +
      renderEst('B', '黑方', estB, a.B) + renderEst('W', '白方', estW, a.W) +
      phaseTable +
      '<details class="band-detail"><summary>查看 1000–3000 分段画像与锚点</summary>' +
      '<div class="band-grid">' + bands + '</div>' +
      '<div class="band-note">锚点：人类最高活跃等级分约 2881（Ling Shijie），2866 神谷俊介，2800 朱建锋/苏什科夫，2600 黄健光/费多托夫，2405 邓园羲，2220 张丛，2104 熊羡柔。RenjuNet 公开数据没有逐手质量标签，画像由等级分锚点结合本引擎指标映射得出，非官方标准。</div>' +
      '</details>' +
      '<details class="grade-note-detail"><summary>评分口径 v20（展开）</summary><div class="grade-note">有效手 ' + a.nValid +
      (a.truncatedAt ? ' · 第 ' + a.truncatedAt + ' 手后' + (a.truncateKind === 'rule' ? '规则终局' : '胜率终局化') + '截断' : '') +
      '。分级 v20：好手率只统计「极佳+优秀」（损失 0–3 个百分点即可进优秀，唯一解且接近零损失为极佳）；「良好/本手」为 4–8 个百分点损失或常规等价着法，单列不刷好手率。挡冲4唯一防守点、成五点、局末死水全部完全不计分——从好手率、一选命中率、ASL 的所有分母中剔除，既不加分也不减分，不再因为「被迫下对」而降分；盘末死水从终局往前倒推，只有延续到收官的连续 ' + DEAD_RUN_MIN + ' 手以上惰性才剔除，不设手数上限（20 手死水全剔）。v20 取消「多解一选」剔除：均势局面命中引擎一选同样计分并留在统计分母中；评级以实际胜率损失为主，损失 0–3 个百分点进优秀，4–8 个百分点为良好，不再因候选排名第 2–5 把零损失着法压成良好，也不让 12% 级别损失借排名兜底成良好。L = 一选胜率 − 实战胜率并扣除 ' + (RATING_NOISE_FLOOR*100).toFixed(0) + '% 搜索噪声地板；六档先按禁手/漏防/错杀/送胜短路。Rapfi 吊打人类，世界顶尖一选命中率也仅 40%–55%，好手率不会接近 100%。v18 三阶段：开局前 15 手、中盘第 16 手起至尾盘、尾盘自一方必胜或死水必和起至结束；分别评分再等权综合（20%/50%/30%）。单局等级分 = 3200 − 3200 × ASL_w^0.55 - 100；一选命中率闸门：≥60% 不封顶，50% 封顶 3000，40% 封顶 2900，30% 封顶 2700，20% 封顶 2450，12% 封顶 2200，其余封顶 1950；漏防每手 -40、错杀每手 -20、合计最多 -150；最终下限 1000、上限 3200。单阶段 ≥3 手给区间、≥5 手给点估计；综合 ≥3 手给区间、≥12 手给点估计。尾盘死水段无判断力信息仍不计分。≥3000 评为 AI / 半神。</div></details>';
  }

  /* ---------------- 棋手等级累计（按真实棋手分开，仅评级模式写入） ----------------
     旧版按登录账号把黑方、白方各混成一个桶：分析 A vs B、C vs D 会被算成
     同一个「黑棋手 / 白棋手」，不对应任何真实棋手，毫无意义。现在按对局元数据里的
     双方姓名分开建档：每名棋手一条档案，其执黑、执白的对局都记到自己名下；
     没有棋手姓名（手动粘贴棋谱且未填姓名）的对局不累计，避免再次混算。 */
  const RATING_STORE_KEY = 'qj_rating_v16';
  // store[owner][family] = { players: { [罗马字名小写]: { name, cn, games: [...], level } } }

  function ratingFamilyOf(key) {
    if (key === 'rif' || key === 'yamaguchi' || key === 'sosof8' || key === 'taraguchi10' || key === 'forbidden') return 'renju';
    if (key === 'oneswap' || key === 'swap2') return 'swap';
    return 'freestyle';
  }
  // v19：长期正式等级的唯一门槛常量——统计进度、展示闸门、滞回共用，杜绝
  // 「说明写 ≥8 局、代码只看 nCore≥100」这种三套口径不一致。
  const RATING_REQUIREMENTS = { minCore: 100, minGames: 8, fullCore: 200 };
  function ratingQualified(s) {
    return !!s && (Number(s.nCore) || 0) >= RATING_REQUIREMENTS.minCore
      && (Number(s.games) || 0) >= RATING_REQUIREMENTS.minGames;
  }
  function ratingOwner() { return authUser ? authUser.name : 'guest'; }
  function loadRatingStore() {
    try { return JSON.parse(localStorage.getItem(RATING_STORE_KEY) || '{}') || {}; }
    catch (e) { return {}; }
  }
  function saveRatingStore(store) {
    try { localStorage.setItem(RATING_STORE_KEY, JSON.stringify(store)); } catch (e) {}
  }
  function ratingFamilyBucket(store, owner, family) {
    store[owner] = store[owner] || {};
    store[owner][family] = store[owner][family] || { players: {} };
    const b = store[owner][family];
    if (!b.players) b.players = {};   // 兼容旧结构残片
    return b;
  }
  function ratingR(aslW) {
    const x = Math.max(0, Math.min(1, Number(aslW) || 0));
    // v15：累计等级分与单局评级使用同一 -100 偏移，避免重新分析后分数回退。
    return Math.max(1000, Math.min(3200, Math.round(3200 - 3200 * Math.pow(x, 0.55) + RATING_SCORE_OFFSET)));
  }
  function ratingPlayer(bucket, key, cn) {
    key = String(key || '').trim();
    if (!key) return null;
    const k = key.toLowerCase();
    const p = bucket.players[k] = bucket.players[k] || { name: key, cn: '', games: [], level: null };
    if (cn && String(cn).trim() && !p.cn) p.cn = String(cn).trim();
    return p;
  }
  // 单个棋手的累计指标：把他执黑、执白的全部对局放到同一个数据集里加权平均。
  function ratingPlayerStats(p) {
    const raw = (p && p.games) || [];
    const now = Date.now();
    let sw = 0, sk = 0, sg = 0, sb = 0, sm = 0, st = 0, sp = 0, sa = 0, wsum = 0, ncore = 0;
    let blackGames = 0, whiteGames = 0;
    raw.forEach(g => {
      const day = new Date((g.date || '') + 'T00:00:00').getTime();
      const days = isFinite(day) ? Math.max(0, (now - day) / 86400000) : 0;
      const core = Math.max(0, Number(g.nEval !== undefined ? g.nEval : g.nCore) || 0);
      const weight = core * Math.pow(0.98, days / 7);
      sw += (Number(g.aslW) || 0) * weight;
      sk += (Number(g.keyRate) || 0) * weight;
      sg += (Number(g.goodRate) || 0) * weight;
      sb += (Number(g.blunderPer100) || 0) * weight;
      sm += (Number(g.missDefense) || 0) * weight;
      st += (Number(g.tacticRate) || 0) * weight;
      sp += (Number(g.P90) || 0) * weight;
      sa += (g.adRatio === undefined ? 0 : Math.min(10, Number(g.adRatio) || 0)) * weight;
      if (g.side === 'W') whiteGames++; else blackGames++;
      wsum += weight; ncore += core;
    });
    const aslW = wsum ? sw / wsum : 0, keyRate = wsum ? sk / wsum : 0, goodRate = wsum ? sg / wsum : 0;
    const R = ratingR(aslW), rLevel = levelFromR(R), keyLevel = levelFromKey(keyRate);
    const confidence = (ncore >= 200 && raw.length >= 8) ? 'full' : (ncore >= 80 ? 'provisional' : 'evaluating');
    return {
      name: (p && p.name) || '', cn: (p && p.cn) || '',
      R: R, aslW: aslW, keyRate: keyRate, goodRate: goodRate,
      blunderPer100: wsum ? sb / wsum : 0, missDefense: wsum ? sm / wsum : 0,
      tacticRate: wsum ? st / wsum : 0, P90: wsum ? sp / wsum : 0, adRatio: wsum ? sa / wsum : 0,
      nCore: ncore, games: raw.length, blackGames: blackGames, whiteGames: whiteGames,
      rLevel: rLevel, keyLevel: keyLevel, level: worseLevel(rLevel, keyLevel),
      confidence: confidence, progress: { games: raw.length, nCore: ncore, needGames: 8, needCore: 200 }
    };
  }
  // 滞回：新档要连续两次评估落在同一档，且 R 越过阈值 30 分以上，才正式改级。
  function updatePlayerLevel(p) {
    const s = ratingPlayerStats(p);
    // v19：未达正式门槛前只更新「临时评估」，不推进正式等级滞回状态。
    if (!ratingQualified(s)) {
      p.level = p.level || { level: s.level, pending: null, count: 0, provisional: true };
      p.level.provisional = true;
      return;
    }
    const st = p.level || { level: s.level, pending: null, count: 0 };
    st.provisional = false;
    if (st.level === s.level) { st.pending = null; st.count = 0; }
    else {
      const lv = RATING_LEVELS.find(l => l.key === s.level) || RATING_LEVELS[RATING_LEVELS.length - 1];
      const crossed = Math.abs(s.R - lv.minR) > 30;
      if (st.pending === s.level && crossed) st.count = (st.count || 0) + 1;
      else { st.pending = s.level; st.count = 1; }
      if (st.count >= 2) { st.level = s.level; st.pending = null; st.count = 0; }
    }
    p.level = st;
  }
  function commitRatingResult(a, options) {
    if (!a || !options || !options.ratingMode) return { attributed: 0, reason: 'not-rating' };
    const meta = insightGameMeta || {};
    const nameInput = id => (typeof $ === 'function' && $(id) ? String($(id).value || '').trim() : '');
    // 输入框可手动补名；从棋谱库导入时由元数据自动带入罗马字名与中文名。
    const bKey = nameInput('#rating-black-name') || meta.black || '';
    const wKey = nameInput('#rating-white-name') || meta.white || '';
    if (!bKey && !wKey) return { attributed: 0, reason: 'no-name' };
    const family = ratingFamilyOf(insightRuleKey);
    const store = loadRatingStore(), bucket = ratingFamilyBucket(store, ratingOwner(), family);
    // v19：本地年月日（内联以免脱离主作用域时缺依赖）；UTC 会把中国凌晨记成前一天。
    const _d = new Date();
    const today = _d.getFullYear() + '-' + String(_d.getMonth() + 1).padStart(2, '0') + '-' + String(_d.getDate()).padStart(2, '0');
    let attributed = 0;
    [[bKey, meta.blackCn, 'B', a.B], [wKey, meta.whiteCn, 'W', a.W]].forEach(row => {
      const key = row[0], cn = row[1], side = row[2], s = row[3];
      if (!key || !s || !s.nEval || s.nEval < 3) return; // 与单局综合评分门槛一致（≥3 手，字面量便于独立测试抽取）
      const p = ratingPlayer(bucket, key, cn);
      if (!p) return;
      const phaseSummary = {};
      ['opening', 'main', 'endgame'].forEach(ph => {
        const ps = s.phases && s.phases[ph];
        if (ps && ps.nEval) phaseSummary[ph] = { n: ps.nEval, aslW: ps.ASLw, keyRate: ps.keyRate };
      });
      // v19：样本带唯一 gameId + 协议/构建/实际参数，供后续「同局高质量重算替换旧样本」、
      // 隔离 v16/v17/v18 旧口径样本使用；不在这里去重，以免破坏等级滞回的连续两次同档判定。
      const mvCount = (typeof insightMoves !== 'undefined' && Array.isArray(insightMoves)) ? insightMoves.length : 0;
      const gameId = family + '|' + String(meta.code || '') + '|' + mvCount;
      const proto = (typeof RATING_PROTOCOL_VERSION !== 'undefined') ? RATING_PROTOCOL_VERSION : 18;
      const buildNo = (typeof QJ_BUILD !== 'undefined') ? QJ_BUILD : '';
      p.games.push({ date: today, side: side, nCore: s.nCore, nEval: s.nEval, aslW: s.ASLw,
        keyRate: s.keyRate, goodRate: s.goodRate, blunderPer100: s.blunderPer100,
        missDefense: s.missDefense, tacticRate: s.tacticRate, P90: s.P90, adRatio: s.adRatio,
        phases: phaseSummary,
        gameId: gameId, protocolVersion: proto, build: buildNo,
        R: ratingR(s.ASLw), compute: options.threads + 'T/' + options.hashMb + 'MB' });
      if (p.games.length > 240) p.games.splice(0, p.games.length - 240);
      updatePlayerLevel(p);
      attributed++;
    });
    saveRatingStore(store);
    return { attributed: attributed, reason: attributed ? 'ok' : 'few-hands' };
  }
  /* ---------------- 深度评分：多局逐手合并（判据沿用 v15） ----------------
     现有「累计等级」只把每局的标量指标（ASLw/命中率…）加权平均，丢失逐手信息，
     阶段等权在单局内完成，本质是「平均的平均」。深度评分改为：保存每局可评级逐手
     （压缩存储），把 ≥2 局的逐手合并后重新调用 computeSideStats 统计 —— 阶段等权
     在合并后的大数据集上重新平衡，稀疏阶段被更多样本补齐；再用局间方差给动态置信
     区间，并对离群局降权/剔除。样本越多、局数越多，区间越窄、结论越稳。 */
  const DEEP_STORE_KEY = 'qj_deep_v1';           // 旧自动样本池，仅用于一次性迁移
  const DEEP_LIB_STORE_KEY = 'qj_deep_libs_v1';  // 新：用户自建/命名的深度分析库
  const DEEP_MAX_GAMES = 40;
  const DEEP_MIN_GAMES = 2;
  const DEEP_MIN_HANDS = 5;
  const DEEP_MAX_LIBS = 12;

  function loadDeepStore() {
    try { return JSON.parse(localStorage.getItem(DEEP_STORE_KEY) || '{}') || {}; } catch (e) { return {}; }
  }
  function saveDeepStore(store) {
    try { localStorage.setItem(DEEP_STORE_KEY, JSON.stringify(store)); } catch (e) {}
  }
  function loadDeepLibStore() {
    try { return JSON.parse(localStorage.getItem(DEEP_LIB_STORE_KEY) || '{}') || {}; } catch (e) { return {}; }
  }
  function saveDeepLibStore(store) {
    try { localStorage.setItem(DEEP_LIB_STORE_KEY, JSON.stringify(store)); } catch (e) {}
  }
  function deepLibId() {
    return 'dl_' + Date.now().toString(36) + '_' + Math.random().toString(36).slice(2, 8);
  }
  function deepLibOwner(store, owner) {
    store[owner] = store[owner] || { activeId: '', libs: [] };
    store[owner].libs = store[owner].libs || [];
    return store[owner];
  }
  function deepToday() {
    // v19：本地日期（内联以免脱离主作用域时缺依赖），避免中国凌晨记成前一天。
    const d = new Date();
    return d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0') + '-' + String(d.getDate()).padStart(2, '0');
  }
  function deepFamilyName(family) {
    return family === 'renju' ? '连珠族' : family === 'swap' ? '交换类' : '无禁手族';
  }
  // 首次进入新版本：把旧的按规则族自动累积的样本迁进一个默认个人库；之后不再自动收录。
  function ensureDeepLibraries() {
    const store = loadDeepLibStore();
    const os = deepLibOwner(store, ratingOwner());
    if (!os.libs.length) {
      const migrated = [];
      const old = loadDeepStore()[ratingOwner()] || {};
      Object.keys(old).forEach(family => {
        (old[family] && old[family].games || []).forEach(g => {
          migrated.push(Object.assign({}, g, { family: g.family || family, label: g.label || deepFamilyName(family) + '旧样本' }));
        });
      });
      if (migrated.length > DEEP_MAX_GAMES) migrated.splice(0, migrated.length - DEEP_MAX_GAMES);
      os.libs.push({ id: deepLibId(), name: '我的深度分析库', createdAt: deepToday(), updatedAt: deepToday(), games: migrated });
      os.activeId = os.libs[0].id;
      saveDeepLibStore(store);
    } else if (!os.libs.some(l => l.id === os.activeId)) {
      os.activeId = os.libs[0].id;
      saveDeepLibStore(store);
    }
    return os.libs.find(l => l.id === os.activeId) || os.libs[0];
  }
  function activeDeepLibrary() { return ensureDeepLibraries(); }
  function setActiveDeepLibrary(id) {
    const store = loadDeepLibStore(), os = deepLibOwner(store, ratingOwner());
    if (!os.libs.some(l => l.id === id)) return { ok: false, reason: '分析库不存在' };
    os.activeId = id; saveDeepLibStore(store); return { ok: true };
  }
  function createDeepLibrary(name) {
    const clean = String(name == null ? '' : name).trim().slice(0, 24);
    if (!clean) return { ok: false, reason: '库名不能为空' };
    const store = loadDeepLibStore(), os = deepLibOwner(store, ratingOwner());
    if (os.libs.length >= DEEP_MAX_LIBS) return { ok: false, reason: '最多建立 ' + DEEP_MAX_LIBS + ' 个分析库' };
    if (os.libs.some(l => l.name === clean)) return { ok: false, reason: '已有同名分析库' };
    const lib = { id: deepLibId(), name: clean, createdAt: deepToday(), updatedAt: deepToday(), games: [] };
    os.libs.push(lib); os.activeId = lib.id; saveDeepLibStore(store);
    return { ok: true, lib: lib };
  }
  function renameDeepLibrary(id, name) {
    const clean = String(name == null ? '' : name).trim().slice(0, 24);
    if (!clean) return { ok: false, reason: '库名不能为空' };
    const store = loadDeepLibStore(), os = deepLibOwner(store, ratingOwner());
    const lib = os.libs.find(l => l.id === id);
    if (!lib) return { ok: false, reason: '分析库不存在' };
    if (os.libs.some(l => l.id !== id && l.name === clean)) return { ok: false, reason: '已有同名分析库' };
    lib.name = clean; lib.updatedAt = deepToday(); saveDeepLibStore(store);
    return { ok: true, lib: lib };
  }
  function deleteDeepLibrary(id) {
    const store = loadDeepLibStore(), os = deepLibOwner(store, ratingOwner());
    if (os.libs.length <= 1) return { ok: false, reason: '至少保留一个分析库' };
    const idx = os.libs.findIndex(l => l.id === id);
    if (idx < 0) return { ok: false, reason: '分析库不存在' };
    const name = os.libs[idx].name;
    os.libs.splice(idx, 1);
    if (os.activeId === id) os.activeId = os.libs[0].id;
    saveDeepLibStore(store);
    return { ok: true, name: name };
  }
  function clearDeepLibrary(id) {
    const store = loadDeepLibStore(), os = deepLibOwner(store, ratingOwner());
    const lib = os.libs.find(l => l.id === id);
    if (!lib) return { ok: false, reason: '分析库不存在' };
    lib.games = []; lib.updatedAt = deepToday(); saveDeepLibStore(store);
    return { ok: true, name: lib.name };
  }
  function deepFingerprint() {
    const code = (insightMoves || []).map(m => G.coord(m.x, m.y)).join('');
    return insightRuleKey + '|' + code.length + '|' + code;
  }
  // 每手压缩成 6 个数字：[阶段(0/1/2), Le×1000, 复杂度×100, 档位索引, rank, 事件位掩码]
  function encodeDeepHand(m) {
    const ph = m.phase === 'opening' ? 0 : (m.phase === 'endgame' ? 2 : 1);
    const ki = GRADE_KEYS.indexOf(m.key);
    let flags = 0;
    if (m.tactical) flags |= 1;
    if (m.allowWin) flags |= 2;
    if (m.missedWin) flags |= 4;
    const le = (m.Le === undefined || m.Le === null) ? (effectiveLoss(m.L) || 0) : m.Le;
    return [ph, Math.max(0, Math.round(le * 1000)), Math.max(1, Math.round((m.complexity || 1) * 100)),
      ki < 0 ? 2 : ki, m.rank || 99, flags];
  }
  function decodeDeepHand(a) {
    return {
      counted: true,
      phase: a[0] === 0 ? 'opening' : (a[0] === 2 ? 'endgame' : 'main'),
      Le: (a[1] || 0) / 1000,
      complexity: (a[2] || 100) / 100,
      key: GRADE_KEYS[a[3]] || 'good',
      rank: a[4],
      tactical: !!(a[5] & 1), allowWin: !!(a[5] & 2), missedWin: !!(a[5] & 4)
    };
  }
  function deepGameLabel(g) {
    if (g && g.label) return g.label;
    const meta = g && g.meta;
    if (meta && (meta.blackCn || meta.black || meta.whiteCn || meta.white)) {
      return (meta.blackCn || meta.black || '黑') + ' vs ' + (meta.whiteCn || meta.white || '白');
    }
    return (g && g.ruleName ? g.ruleName : '棋局') + '（' + String(g && g.code || '').slice(0, 8) + '…）';
  }
  // 用户手动把当前分析结果导入指定个人库；同一库内按棋谱指纹去重，不同库可各存一份。
  function commitDeepSample(a, lib) {
    const store = loadDeepLibStore(), os = deepLibOwner(store, ratingOwner());
    const target = os.libs.find(l => l.id === (lib && lib.id || os.activeId)) || activeDeepLibrary();
    if (!target) return { ok: false, reason: '请先建立深度分析库' };
    if (!a || !a.moves || a.nCore < DEEP_MIN_HANDS * 2) {
      return { ok: false, reason: '当前棋局有效手不足 ' + (DEEP_MIN_HANDS * 2) + ' 手，无法入库' };
    }
    const fp = deepFingerprint();
    if (target.games.some(g => g.fp === fp)) return { ok: false, reason: '该棋局已在本库，未重复导入' };
    const hands = { B: [], W: [] };
    a.moves.forEach(m => {
      if (m.counted === false || m.forbidden || m.trivialWin) return;
      if (m.L === null || m.L === undefined) return;
      if (m.side !== 'B' && m.side !== 'W') return;
      hands[m.side].push(encodeDeepHand(m));
    });
    if (hands.B.length < DEEP_MIN_HANDS && hands.W.length < DEEP_MIN_HANDS) {
      return { ok: false, reason: '黑/白至少一侧有效手不足 ' + DEEP_MIN_HANDS + ' 手，无法入库' };
    }
    const family = ratingFamilyOf(insightRuleKey);
    const ruleName = G.RULE_MAP[insightRuleKey] ? G.RULE_MAP[insightRuleKey].name : insightRuleKey;
    const code = (insightMoves || []).map(m => G.coord(m.x, m.y)).join('');
    const game = {
      fp: fp, date: deepToday(), rule: insightRuleKey, ruleName: ruleName, family: family,
      code: code, label: deepGameLabel({ code: code, ruleName: ruleName, meta: insightGameMeta }),
      meta: insightGameMeta || null,
      B: hands.B, W: hands.W, nb: hands.B.length, nw: hands.W.length
    };
    target.games.push(game);
    if (target.games.length > DEEP_MAX_GAMES) target.games.splice(0, target.games.length - DEEP_MAX_GAMES);
    target.updatedAt = deepToday();
    saveDeepLibStore(store);
    return { ok: true, name: target.name, game: game };
  }
  function removeDeepSample(libId, fp) {
    const store = loadDeepLibStore(), os = deepLibOwner(store, ratingOwner());
    const lib = os.libs.find(l => l.id === libId);
    if (!lib) return { ok: false, reason: '分析库不存在' };
    const before = lib.games.length;
    lib.games = lib.games.filter(g => g.fp !== fp);
    if (lib.games.length === before) return { ok: false, reason: '样本不存在' };
    lib.updatedAt = deepToday(); saveDeepLibStore(store);
    return { ok: true };
  }
  function deepGameSideStats(g, side) {
    const hands = (g[side] || []).map(decodeDeepHand);
    if (hands.length < DEEP_MIN_HANDS) return null;
    const s = computeSideStats(hands);
    return { n: hands.length, s: s, est: estimateGameRating(s) };
  }
  function medianOf(arr) {
    if (!arr.length) return 0;
    const s = arr.slice().sort((a, b) => a - b), h = s.length >> 1;
    return s.length % 2 ? s[h] : (s[h - 1] + s[h]) / 2;
  }
  // 单侧深度评分：≥2 局 → 合并逐手重算 + 动态置信区间 + 离群抑制。
  function deepComputeSide(games, side) {
    const rows = games.map(g => {
      const hands = (g[side] || []).map(decodeDeepHand);
      const s = hands.length >= DEEP_MIN_HANDS ? computeSideStats(hands) : null;
      return { date: g.date, rule: g.rule, hands: hands, n: hands.length, s: s, est: s ? estimateGameRating(s) : null };
    }).filter(r => r.s);
    if (rows.length < DEEP_MIN_GAMES) return { ready: false, reason: 'games', count: rows.length };
    // 离群抑制：以 ASLw 中位数为基准，MAD 缩放；偏离 >2.5 的局剔除，至少保留 2 局。
    const vals = rows.map(r => r.s.ASLw);
    const med = medianOf(vals);
    const mad = medianOf(vals.map(v => Math.abs(v - med)));
    // MAD=0（多数局完全相同）时用中位数的 50% 作兜底尺度，仍能识别极端离群局。
    const scale = mad > 0.0001 ? mad * 1.4826 : Math.max(0.01, med * 0.5);
    rows.forEach(r => { r.z = Math.abs(r.s.ASLw - med) / scale; r.outlier = r.z > 2.5; });
    let use = rows.filter(r => !r.outlier);
    if (use.length < DEEP_MIN_GAMES) use = rows.slice();
    const merged = [];
    use.forEach(r => merged.push.apply(merged, r.hands));
    const stats = computeSideStats(merged);
    const est = estimateGameRating(stats);
    if (!est) return { ready: false, reason: 'empty' };
    const estMid = est.R !== null ? est.R : (est.lo + est.hi) / 2;
    // 置信区间：取「手数项」与「局间标准误」的较大者；手数/局数越多区间越窄，体现更精准。
    const rs = use.map(r => r.est ? (r.est.R !== null ? r.est.R : (r.est.lo + r.est.hi) / 2) : estMid);
    const meanR = rs.reduce((a, b) => a + b, 0) / rs.length;
    const sd = Math.sqrt(rs.reduce((a, b) => a + (b - meanR) * (b - meanR), 0) / Math.max(1, rs.length - 1));
    const seGames = rs.length >= 2 ? sd / Math.sqrt(rs.length) : 0;
    const seHands = 400 / Math.sqrt(Math.max(1, stats.nEval));
    const gap = Math.max(40, Math.min(200, Math.round(Math.max(seHands, seGames * 1.2))));
    const singleGap = rows.length
      ? Math.round(rows.reduce((a, r) => a + Math.max(60, Math.min(300, 400 / Math.sqrt(Math.max(1, r.s.nEval)))), 0) / rows.length)
      : 0;
    const level = worseLevel(levelFromR(estMid), levelFromKey(stats.keyRate));
    return {
      ready: true, R: est.R, provisional: !!est.provisional, mid: estMid,
      lo: est.provisional ? est.lo : Math.max(1000, est.R - gap),
      hi: est.provisional ? est.hi : Math.min(3200, est.R + gap),
      band: est.band, level: level, aslW: stats.ASLw, keyRate: stats.keyRate, goodRate: stats.goodRate,
      nGames: use.length, nHands: stats.nEval, nOutlier: rows.length - use.length,
      gap: gap, singleGap: singleGap,
      perGame: rows.map(r => ({ date: r.date, n: r.n,
        R: r.est ? (r.est.R !== null ? r.est.R : Math.round((r.est.lo + r.est.hi) / 2)) : null, outlier: !!r.outlier })),
      stats: stats
    };
  }
  function deepScoreLibrary(family, lib) {
    const target = lib || activeDeepLibrary();
    const games = (target && target.games ? target.games : []).filter(g =>
      (g.family || ratingFamilyOf(g.rule || 'freestyle')) === family);
    const B = deepComputeSide(games, 'B'), W = deepComputeSide(games, 'W');
    const ready = [B, W].filter(s => s.ready);
    let final = null;
    if (ready.length) {
      // 取较弱一侧作为保守结论（避免只报执黑的好成绩）。
      final = ready.reduce((a, b) => ((a.mid || a.R || 0) <= (b.mid || b.R || 0) ? a : b));
    }
    return { B: B, W: W, final: final, totalGames: games.length, library: target };
  }
  function deepScoreFamily(family) { return deepScoreLibrary(family, activeDeepLibrary()); }

  // 样本进度可视化：把 11/200 手、1/8 局讲清楚，并估算还差几盘。
  function ratingProgressHtml(familyName, core, games) {
    const needCore = Math.max(0, 200 - core), needGames = Math.max(0, 8 - games);
    const pctHands = Math.min(100, Math.round(core / 200 * 100));
    const pctGames = Math.min(100, Math.round(games / 8 * 100));
    const avg = games ? core / games : 0;
    const byHands = avg > 0 ? Math.ceil(needCore / avg) : needGames;
    const more = Math.max(needGames, byHands);
    const cal = Math.round(400 / Math.sqrt(Math.max(1, core)));
    return '<div class="rating-progress">' +
      '<div class="rp-row"><span>有效手 <b>' + core + ' / 200</b></span><span>局数 <b>' + games + ' / 8</b></span></div>' +
      '<div class="rp-bar"><i style="width:' + pctHands + '%"></i></div>' +
      '<div class="rp-bar" style="margin-top:4px"><i style="width:' + pctGames + '%"></i></div>' +
      '<div class="rp-note">' + familyName + ' · 还差 ' + needCore + ' 有效手 / ' + needGames + ' 局；' +
      (more ? '按当前每局约 ' + Math.round(avg) + ' 有效手，大约还要 ' + more + ' 盘。' : '样本已满足长期等级门槛。') +
      ' 该分段的校准误差约 ±' + cal + ' 分，勿把分数当绝对水平；不同规则族分数不可直接比较。</div></div>';
  }
  // 评级姓名输入框：从棋谱库元数据带入罗马字名，用户可改写；按规则族各自记住。
  function ratingNameKey(family) { return 'qj_rating_names_' + family; }
  function syncRatingNameInputs(family) {
    const b = $('#rating-black-name'), w = $('#rating-white-name');
    if (!b || !w) return;
    if (b.dataset.bound) return; // 用户已开始编辑，不再覆盖
    let saved = {};
    try { saved = JSON.parse(localStorage.getItem(ratingNameKey(family)) || '{}') || {}; } catch (e) {}
    b.value = saved.black !== undefined ? saved.black : ((insightGameMeta && insightGameMeta.black) || '');
    w.value = saved.white !== undefined ? saved.white : ((insightGameMeta && insightGameMeta.white) || '');
  }
  function bindRatingNameInputs(family) {
    const b = $('#rating-black-name'), w = $('#rating-white-name');
    if (!b || !w) return;
    syncRatingNameInputs(family || ratingFamilyOf(insightRuleKey));
    const persist = () => {
      b.dataset.bound = '1'; w.dataset.bound = '1';
      try { localStorage.setItem(ratingNameKey(family), JSON.stringify({ black: b.value.trim(), white: w.value.trim() })); } catch (e) {}
    };
    if (!b.dataset.nb) { b.dataset.nb = '1'; b.addEventListener('input', persist); b.addEventListener('change', persist); }
    if (!w.dataset.nb) { w.dataset.nb = '1'; w.addEventListener('input', persist); w.addEventListener('change', persist); }
  }
  function renderRating() {
    const box = $('#rating-summary'); if (!box) return;
    const sel = $('#rating-family');
    if (sel && !sel.dataset.bound) {
      sel.dataset.bound = '1';
      sel.addEventListener('change', () => { sel.dataset.touched = '1'; renderRating(); renderDeepRating(); });
    }
    const defaultFamily = ratingFamilyOf(insightRuleKey);
    if (sel && !sel.dataset.touched) sel.value = defaultFamily;
    const family = sel ? sel.value : defaultFamily;
    const src = $('#rating-source');
    if (src) src.textContent = insightOptions && insightOptions.ratingMode
      ? '评级模式 · 单线程固定 ' + (insightLastNodesCap ? (insightLastNodesCap / 1000).toFixed(0) + 'K' : '按局时换算') + ' 节点/手 · 哈希 ' + insightOptions.hashMb + 'MB'
      : '自定义复盘不计入';
    const bucket = (loadRatingStore()[ratingOwner()] || {})[family];
    const famName = family === 'renju' ? '连珠族' : family === 'swap' ? '交换类' : '无禁手族';
    const players = bucket && bucket.players
      ? Object.keys(bucket.players).map(k => bucket.players[k]).filter(p => p.games && p.games.length)
      : [];
    const nameBar = '<div class="rating-names"><label>黑方 <input type="text" id="rating-black-name" maxlength="32" placeholder="棋手姓名（评级时归档到此人）"></label>' +
      '<label>白方 <input type="text" id="rating-white-name" maxlength="32" placeholder="棋手姓名（评级时归档到此人）"></label></div>';
    if (!players.length) {
      box.innerHTML = nameBar + '<div class="rating-empty">暂无「' + famName +
        '」棋手样本。用「评级·可复现」分析棋谱并填写双方姓名后，各棋手分别累计；同一棋手执黑、执白的对局合并计算，不同棋手互不混算。</div>' +
        ratingProgressHtml(famName, 0, 0);
      bindRatingNameInputs(family);
      return;
    }
    // 归档顺序：样本局数多的在前，便于快速看到常分析的对象。
    players.sort((a, b) => (b.games.length - a.games.length) || (ratingPlayerStats(b).R - ratingPlayerStats(a).R));
    const lastKey = localStorage.getItem('qj_rating_player');
    let active = players.find(p => p.name.toLowerCase() === String(lastKey || '').toLowerCase()) || players[0];
    const nameOf = p => (p.cn && p.cn !== p.name) ? p.cn + '（' + p.name + '）' : p.name;
    const tabs = '<div class="rating-players"><span class="rp-tabs-label">已归档棋手</span>' +
      players.map(p => {
        const s = ratingPlayerStats(p);
        const selected = p === active ? ' selected' : '';
        return '<button type="button" class="rp-tab' + selected + '" data-player="' + esc(p.name) + '">' +
          esc(p.cn || p.name) + '<small>' + s.games + ' 局 · R' + s.R + '</small></button>';
      }).join('') + '</div>';
    const s = ratingPlayerStats(active);
    const qualified = ratingQualified(s);
    const stable = (active.level && active.level.level) || s.level;
    const lv = RATING_LEVELS.find(l => l.key === stable);
    const head = qualified
      ? '<div class="rating-main"><span class="rating-level ' + (s.confidence === 'provisional' ? 'provisional' : '') + '">' + stable + '</span>' +
        '<span class="rating-meta">' + esc(nameOf(active)) + '<br>' + (lv ? lv.name + ' · ≈ ' + lv.ai : '') +
        '<br>R ' + s.R + ' · ' + s.nCore + ' 有效手 / ' + s.games + ' 局</span></div>'
      : '<div class="rating-empty">' + esc(nameOf(active)) + '：等级评估中 ' + s.nCore + '/100 有效手，' + s.games + ' 局。</div>';
    const gateText = qualified
      ? '闸门：R→' + s.rLevel + ' · 一选命中→' + s.keyLevel + ' · 取低者 ' + stable
      : '闸门：每名棋手需 ≥100 有效手且 ≥8 局才开闸';
    const body = head +
      ratingProgressHtml(famName, s.nCore, s.games) +
      '<div class="rating-side"><b>执黑 ' + s.blackGames + ' 局</b><b>执白 ' + s.whiteGames + ' 局</b></div>' +
      '<div class="rating-gate">' + gateText + '</div>' +
      '<div class="rating-dims"><span>稳定：好手 ' + Math.round(s.goodRate * 100) + '% · P90 ' + s.P90.toFixed(2) + '</span>' +
      '<span>下限：败着/百手 ' + s.blunderPer100.toFixed(1) + ' · 漏防 ' + s.missDefense.toFixed(1) + '</span>' +
      '<span>上限：key ' + Math.round(s.keyRate * 100) + '% · 战术 ' + Math.round(s.tacticRate * 100) + '%</span></div>' +
      '<details class="rating-note-detail"><summary>口径说明（展开）</summary><div class="rating-note">每名棋手独立建档：其执黑、执白的评级对局合并统计，不同棋手互不混算；未填姓名的棋谱不计入。R = 3200 − 3200 × ASL_w^0.55 - 100，分阶段等权并按周 0.98 衰减；一选闸门：≥60% 不封顶，50% 封顶 3000，40% 封顶 2900，30% 封顶 2700，20% 封顶 2450，12% 封顶 2200，其余封顶 1950；漏防每手 -40、错杀每手 -20、合计最多 -150；最终下限 1000、上限 3200。等级取 R 与一选命中率两闸门的低者，变更需连续两次同档且越阈 30 分。单局有效手 ≥3 才计入档案（与单局评分门槛一致）；长期等级需该棋手 ≥100 有效手且 ≥8 局。v18 三阶段（开局前 15 手 / 中盘 / 尾盘）分开评分并等权综合，尾盘执行手重新纳入。评级档统一单线程 + 256MB + 每手 300K 纯节点（不下发时间截止）+ 每手清哈希；协议 v18，样本记录 gameId / 协议 / 构建 / 实际参数。</div></details>';
    box.innerHTML = nameBar + tabs + body;
    bindRatingNameInputs(family);
    box.querySelectorAll('.rp-tab').forEach(btn => {
      if (btn.dataset.bound) return;
      btn.dataset.bound = '1';
      btn.addEventListener('click', () => {
        localStorage.setItem('qj_rating_player', btn.dataset.player || '');
        renderRating();
      });
    });
  }
  function renderDeepRating() {
    const box = $('#deep-summary'); if (!box) return;
    const sel = $('#rating-family');
    const defaultFamily = ratingFamilyOf(insightRuleKey);
    const family = sel ? sel.value : defaultFamily;
    const lib = activeDeepLibrary();
    const d = deepScoreLibrary(family, lib);
    const famName = deepFamilyName(family);
    const libs = (loadDeepLibStore()[ratingOwner()] || {}).libs || [];
    const libOptions = libs.map(l => '<option value="' + esc(l.id) + '"' + (l.id === lib.id ? ' selected' : '') + '>' +
      esc(l.name) + '（' + l.games.length + ' 局）</option>').join('');
    const libBar = '<div class="deep-lib-bar"><label>深度分析库 <select id="deep-library-select">' + libOptions +
      '</select></label><button class="ghost-btn" id="deep-lib-new" title="新建并命名个人深度分析库">新建库</button>' +
      '<button class="ghost-btn" id="deep-lib-rename" title="重命名当前分析库">改名</button>' +
      '<button class="ghost-btn" id="deep-lib-delete" title="删除当前分析库">删除</button></div>';
    const head = '<div class="deep-head"><b>深度分析</b><span>个人库 · ' + famName + ' · ' + esc(lib.name) + '</span></div>';
    const sampleNote = '<div class="deep-sample">当前库 <b>' + d.totalGames + '</b> 局「' + famName + '」样本' +
      '（手动导入，每库上限 ' + DEEP_MAX_GAMES + ' 局）</div>';
    let body = '';
    if (!d.final) {
      const bGames = d.B.ready ? d.B.nGames : 0, wGames = d.W.ready ? d.W.nGames : 0;
      const need = Math.max(0, DEEP_MIN_GAMES - Math.max(bGames, wGames));
      body = '<div class="deep-empty">深度分析需要同一侧至少 ' + DEEP_MIN_GAMES + ' 局有效样本。' +
        (need > 0 ? '还差 ' + need + ' 局；' : '') +
        '分析棋谱后点「导入当前棋局」把结果加入本库（单局有效手 ≥ ' + (DEEP_MIN_HANDS * 2) + '）。</div>';
    } else {
      const f = d.final;
      const sideLabel = f === d.B ? '执黑' : '执白';
      const narrowPct = f.singleGap ? Math.max(0, Math.round((1 - f.gap / f.singleGap) * 100)) : 0;
      const sideRow = s => s.ready
        ? '<div class="deep-side-row"><span>' + (s === d.B ? '黑' : '白') + '</span><b>' + s.level + ' · ' +
          (s.R === null ? 'R ' + s.lo + '–' + s.hi + '（区间）' : 'R ' + s.R) +
          '</b><span>' + s.nGames + ' 局 / ' + s.nHands + ' 手 · ASL_w ' + s.aslW.toFixed(3) +
          ' · 一选 ' + Math.round(s.keyRate * 100) + '%' + (s.nOutlier ? ' · 剔除 ' + s.nOutlier + ' 局离群' : '') + '</span></div>'
        : '<div class="deep-side-row muted"><span>' + (s === d.B ? '黑' : '白') + '</span><span>样本不足（' + (s.count || 0) + '/' + DEEP_MIN_GAMES + ' 局）</span></div>';
      body = '<div class="deep-result"><span class="deep-level">' + f.level + '</span>' +
        '<div class="deep-score"><b>' + (f.R === null ? f.lo + '–' + f.hi : f.R) + '</b>' +
        '<span>' + (f.provisional ? '仅区间（合并有效手 <20，不给点估计）' : 'R ' + f.lo + '–' + f.hi + '（±' + f.gap + '）') + '</span>' +
        '<span>' + f.band.name + ' · ' + sideLabel + '样本（取较弱侧）</span></div></div>' +
        '<div class="deep-precision">合并 ' + f.nGames + ' 局 / ' + f.nHands + ' 有效手，置信区间 ±' + f.gap +
        (narrowPct > 0 ? '，较单局平均（±' + f.singleGap + '）收窄约 ' + narrowPct + '%' : '') + '。</div>' +
        '<div class="deep-sides">' + sideRow(d.B) + sideRow(d.W) + '</div>';
    }
    const libGames = (lib.games || []).filter(g => (g.family || ratingFamilyOf(g.rule || 'freestyle')) === family);
    const gameRows = libGames.map(g => {
      const b = deepGameSideStats(g, 'B'), w = deepGameSideStats(g, 'W');
      const outlier = d.final && d.final.perGame.some(p => p.date === g.date && p.outlier);
      return '<span class="deep-game' + (outlier ? ' outlier' : '') + '">' + esc(deepGameLabel(g)) +
        ' · ' + esc(g.date || '') + ' · B' + (b ? b.n : 0) + '/W' + (w ? w.n : 0) +
        ' <button class="deep-game-remove" data-fp="' + esc(g.fp) + '" title="移出本库">×</button></span>';
    }).join('');
    const gameList = libGames.length ? '<div class="deep-games">' + gameRows + '</div>' : '';
    const note = '<div class="deep-note">深度分析把本库多局的可评级逐手合并后按同一口径重新统计：开局/中盘/残局固定 ' +
      '20%/50%/30% 等权（在合并后的大数据集上重新平衡），判据与当前版本完全一致；区间由手数与局间波动共同决定，' +
      '离群局（ASL_w 偏离中位数超过 2.5 倍 MAD）自动剔除。≥' + DEEP_MIN_GAMES + ' 局才出结果，不与 1 局样本直接比较。' +
      '样本仅存于本机浏览器，按登录用户隔离；不同库互不混用。</div>';
    const actions = '<div class="deep-actions"><button class="btn btn-secondary" id="deep-import">导入当前棋局</button>' +
      '<button class="btn btn-secondary" id="deep-export-pdf">导出库 PDF</button>' +
      '<button class="btn btn-secondary" id="deep-clear">清空本库样本</button></div>';
    box.innerHTML = libBar + head + sampleNote + body + gameList + note + actions;
    try { qjEnhanceSelects(box); } catch (e) {}

    const libSel = $('#deep-library-select');
    if (libSel) libSel.onchange = () => {
      const r = setActiveDeepLibrary(libSel.value);
      if (!r.ok) { toast(r.reason); renderDeepRating(); return; }
      toast('已切换到「' + (libs.find(l => l.id === libSel.value) || {}).name + '」');
      renderDeepRating();
    };
    const newBtn = $('#deep-lib-new');
    if (newBtn) newBtn.onclick = () => {
      const name = window.prompt('新建深度分析库名称（最多 24 字）', '我的深度分析库');
      if (name === null) return;
      const r = createDeepLibrary(name);
      if (!r.ok) { toast(r.reason); return; }
      toast('已建立「' + r.lib.name + '」'); renderDeepRating();
    };
    const renameBtn = $('#deep-lib-rename');
    if (renameBtn) renameBtn.onclick = () => {
      const name = window.prompt('重命名深度分析库（最多 24 字）', lib.name);
      if (name === null) return;
      const r = renameDeepLibrary(lib.id, name);
      if (!r.ok) { toast(r.reason); return; }
      toast('已改名为「' + r.lib.name + '」'); renderDeepRating();
    };
    const delBtn = $('#deep-lib-delete');
    if (delBtn) delBtn.onclick = () => {
      if (!window.confirm('删除分析库「' + lib.name + '」？库内 ' + lib.games.length + ' 局样本将一并删除，无法恢复。')) return;
      const r = deleteDeepLibrary(lib.id);
      if (!r.ok) { toast(r.reason); return; }
      toast('已删除「' + r.name + '」'); renderDeepRating();
    };
    const importBtn = $('#deep-import');
    if (importBtn) importBtn.onclick = () => {
      const r = commitDeepSample(analyzeInsight(), lib);
      toast(r.ok ? '已导入「' + r.name + '」：' + deepGameLabel(r.game) : r.reason);
      if (r.ok) renderDeepRating();
    };
    const exportBtn = $('#deep-export-pdf');
    if (exportBtn) exportBtn.onclick = () => exportDeepLibraryPDF(lib, family, d);
    const clear = $('#deep-clear');
    if (clear) clear.onclick = () => {
      if (!window.confirm('清空「' + lib.name + '」内的 ' + lib.games.length + ' 局样本？无法恢复。')) return;
      const r = clearDeepLibrary(lib.id);
      if (!r.ok) { toast(r.reason); return; }
      toast('已清空「' + r.name + '」深度分析样本'); renderDeepRating();
    };
    box.querySelectorAll('.deep-game-remove').forEach(btn => {
      btn.onclick = () => {
        const r = removeDeepSample(lib.id, btn.dataset.fp);
        if (!r.ok) { toast(r.reason); return; }
        toast('已从本库移出该棋局'); renderDeepRating();
      };
    });
  }

  // 结果页必须标明本次分析实际采用的规则；否则用户按「无禁手」下完，
  // 却看到按有禁手口径生成的漏防/禁手提示，会误以为规则被偷偷改了。
  function updateInsightRuleBadge() {
    const el = $('#insight-used-rule'); if (!el) return;
    const rule = insightAnalyzedRule || insightRuleKey;
    const name = (G.RULE_MAP[rule] || {}).name || rule;
    const withForbidden = rule === 'forbidden' || isRenjuInsightRule(rule);
    const mismatch = !!(game && game.rule && game.rule !== rule);
    el.textContent = '本次规则：' + name + (withForbidden ? ' · 黑方有禁手' : ' · 无禁手限制') +
      (mismatch ? ' · 与当前对局不同' : '');
    el.classList.toggle('mismatch', mismatch);
  }
  // 分析期间每手都触发一次全量重算（analyzeInsight）+ 整张逐手列表重建，
  // 200 手就是 O(n²)，快速预览下会明显卡顿。分析中把重绘压到约 1.2 秒一次并保证尾帧不丢；
  // scan-done 与任何用户操作仍然即时全量重绘。
  let insightRenderAt = 0, insightRenderSkipped = false, insightRenderTimer = null;
  function insightRenderThrottled() {
    const now = Date.now();
    if (now - insightRenderAt >= 1200) {
      insightRenderAt = now; insightRenderSkipped = false;
      if (insightRenderTimer) { clearTimeout(insightRenderTimer); insightRenderTimer = null; }
      insightRender();
      return;
    }
    insightRenderSkipped = true;
    if (insightRenderTimer) return;
    insightRenderTimer = setTimeout(() => {
      insightRenderTimer = null;
      if (!insightRenderSkipped) return;
      insightRenderSkipped = false; insightRenderAt = Date.now();
      insightRender();
    }, 1200 - (now - insightRenderAt));
  }

  // 复盘深度画像（页面版）：分阶段一选命中 / 转折点 / 九宫格 / 棋风威胁链 / VCF·VCT（按需或分析结束后自动扫描）
  let _qjExtraKey = '', _qjVcfUi = null, _qjVcfPendingKey = '', _qjVcfTimer = null;
  function qjExtraKey(a) {
    const mvs = (a && a.moves) || [];
    let code = '';
    for (let i = 0; i < mvs.length; i++) code += (mvs[i].point || '');
    return [insightToken, (a && a.analyzedCount) || 0, mvs.length, insightRuleKey || '', code].join('|');
  }
  function qjRateColor(r) { return r >= 0.6 ? '#1a7f5a' : (r >= 0.35 ? '#b17f38' : '#d79a52'); }
  function qjVcfBodyHtml(a) {
    const key = qjExtraKey(a);
    const hit = (_qjVcfUi && _qjVcfUi.key === key) ? _qjVcfUi.val : null;
    if (!hit) return '<div class="qjx-vcf-hint">点击「运行扫描」计算两个关键局面（中盘最大损失手前 + 终局手前）的 VCF / VCT。</div>';
    const vv = hit.vcfVct;
    if (!vv) return '<div class="qjx-vcf-hint">当前规则不支持杀法扫描。</div>';
    const cards = [vv.mid, vv.end].filter(Boolean).map(card => {
      const vcf = card.vcf || {}, vct = card.vct || {};
      const any = !!vcf.found || !!vct.found;
      const badge = any ? '检出杀法' : ((vcf.truncated || vct.truncated) ? '未检出（搜索受限）' : '未检出');
      const vcfLine = vcf.found
        ? 'VCF：检出，首手 <b>' + esc(vcf.first || '—') + '</b>（进攻方 ' + (vcf.attackerPlies || 0) + ' 手成杀）' +
          (vcf.line && vcf.line.length > 1 ? '<div class="qjx-vcf-line">线路：' + vcf.line.slice(0, 12).map(esc).join(' → ') + '</div>' : '')
        : 'VCF：未检出' + (vcf.truncated ? '（达到搜索上限，不排除存在杀棋）' : '（深度 8 内未发现）');
      const vctTxt = vcf.found
        ? 'VCT：已由 VCF 覆盖'
        : (vct.found
          ? 'VCT：检出，首手 <b>' + esc(vct.first || '—') + '</b>（进攻方 ' + (vct.attackerPlies || 0) + ' 手成杀）' +
            (vct.line && vct.line.length > 1 ? '<div class="qjx-vcf-line">线路：' + vct.line.slice(0, 12).map(esc).join(' → ') + '</div>' : '')
          : 'VCT：未检出' + (vct.truncated ? '（达到搜索上限，不排除存在杀棋）' : '（深度 4 内未发现）'));
      return '<div class="qjx-vcf-card"><div class="qjx-vcf-head"><b>' + esc(card.label + ' · ' + card.title) + '</b>' +
        '<span class="qjx-pill' + (any ? ' ok' : '') + '">' + esc(badge) + '</span></div>' +
        '<div class="qjx-vcf-row' + (vcf.found ? ' ok' : '') + '">' + vcfLine + '</div>' +
        '<div class="qjx-vcf-row' + (vct.found ? ' ok' : '') + '">' + vctTxt + '</div></div>';
    }).join('');
    return cards + '<div class="qjx-note">VCF 深度 8 · VCT 深度 4 · 有限搜索，不构成绝对结论；未检出且提示搜索上限时仅表示未覆盖完，不代表确定无杀。</div>';
  }
  function qjRunVcfScan(a, force) {
    if (!a || !window.QJInsightFactsCore) return;
    const key = qjExtraKey(a);
    if (!force && _qjVcfUi && _qjVcfUi.key === key) return;
    const body = $('#qjx-vcf-body');
    if (body) body.innerHTML = '<div class="qjx-vcf-hint">正在搜索 VCF / VCT（最多约 1 秒）…</div>';
    const btn0 = $('#qjx-vcf-btn'); if (btn0) btn0.disabled = true;
    setTimeout(() => {
      try {
        const val = insightDerivedFactsCached(a, true);
        _qjVcfUi = { key: key, val: val };
      } catch (e) {
        _qjVcfUi = { key: key, val: null };
      }
      const cur = analyzeInsight();
      if (cur && qjExtraKey(cur) === key) {
        const b2 = $('#qjx-vcf-body');
        if (b2) b2.innerHTML = qjVcfBodyHtml(a);
        const btn = $('#qjx-vcf-btn');
        if (btn) { btn.disabled = false; btn.textContent = '重新扫描'; }
      }
    }, 30);
  }
  function renderInsightExtra(a) {
    const box = $('#insight-extra'); if (!box) return;
    if (!a || !a.moves || !a.moves.length) {
      if (_qjExtraKey !== 'empty') {
        _qjExtraKey = 'empty';
        box.innerHTML = '<div class="qjx-empty">分析完成后显示阶段吻合度、转折点、落点九宫格、棋风威胁链与杀法机会。</div>';
      }
      return;
    }
    const key = qjExtraKey(a);
    if (key === _qjExtraKey) return;
    _qjExtraKey = key;
    const f = insightDerivedFactsCached(a, false);
    if (!f) { box.innerHTML = '<div class="qjx-empty">衍生画像暂不可用。</div>'; return; }
    const phNames = { opening: '开局', main: '中盘', endgame: '尾盘' };
    const phasesHtml = ['opening', 'main', 'endgame'].map(ph => {
      const pd = (f.phases || []).find(p => p.key === ph) || null;
      const bar = sd => {
        const d = pd ? pd[sd] : null;
        const hit = d ? d.hit : 0, total = d ? d.total : 0;
        const rate = d && typeof d.rate === 'number' && isFinite(d.rate) ? Math.max(0, Math.min(1, d.rate)) : null;
        return '<div class="qjx-pbar"><span class="qjx-pb-label">' + (sd === 'B' ? '黑' : '白') +
          ' <b>' + hit + '/' + total + '</b><i>' + (rate === null ? '—' : Math.round(rate * 100) + '%') + '</i></span>' +
          '<div class="qjx-pb-track"><i style="width:' + (rate === null ? 0 : Math.max(2, Math.round(rate * 100))) +
          '%;background:' + (rate === null ? 'transparent' : qjRateColor(rate)) + '"></i></div></div>';
      };
      return '<div class="qjx-phase-row"><div class="qjx-phase-name">' + phNames[ph] + '</div>' +
        '<div class="qjx-phase-bars">' + bar('B') + bar('W') + '</div></div>';
    }).join('');
    const turns = (f.turnRows || []).slice(0, 3);
    const turnsHtml = turns.length
      ? ('<div class="qjx-turn-head"><span>手数 / 落点</span><span>黑方胜率变化</span><span>评述</span></div>' +
        turns.map(t => '<div class="qjx-turn-row"><span class="qjx-turn-mv"><b>第 ' + t.ply + ' 手</b> ' + esc(t.sideName + ' ' + t.point) + '</span>' +
          '<span class="qjx-turn-delta">' + Math.round(t.before * 100) + '% → ' + Math.round(t.after * 100) + '% <i class="' + (t.delta >= 0 ? 'up' : 'down') + '">' +
          (t.delta >= 0 ? '+' : '') + Math.round(t.deltaPp) + ' pp</i></span>' +
          '<span class="qjx-turn-text">' + esc(t.text || '') + '</span></div>').join(''))
      : '<div class="qjx-empty-line">本局未出现明显胜率转折。</div>';
    const pl = f.placement;
    let placeHtml = '<div class="qjx-empty-line">暂无落点数据</div>';
    if (pl) {
      let maxCell = 1; (pl.grid || []).forEach(r => r.forEach(v => { if (v > maxCell) maxCell = v; }));
      const grid = (pl.grid || []).map(row => row.map(v => {
        const a2 = v ? (0.10 + 0.55 * (v / maxCell)) : 0;
        return '<div class="qjx-grid-cell' + (v ? ' has' : '') + '" style="background:' +
          (v ? 'rgba(177,127,56,' + a2.toFixed(2) + ')' : '') + '"><b>' + v + '</b></div>';
      }).join('')).join('');
      placeHtml = '<div class="qjx-place-wrap"><div class="qjx-grid">' + grid + '</div>' +
        '<div class="qjx-place-stats"><div><b>' + pl.total + '</b> 手（黑 ' + pl.black + ' / 白 ' + pl.white + '）</div>' +
        '<div>九宫格：上 ' + pl.top + ' · 中 ' + pl.midRow + ' · 下 ' + pl.bottom + '；左 ' + pl.left + ' · 中 ' + pl.midCol + ' · 右 ' + pl.right + '</div>' +
        '<div>密集区域：横向' + esc(pl.whereX || '—') + ' · 纵向' + esc(pl.whereY || '—') + '</div>' +
        '<div>上下左右相邻 ' + pl.adjacent + ' 处 · 最长同色连线 ' + pl.longestSameLine + ' 子</div></div></div>';
    }
    const styleHtml = ['B', 'W'].map(sd => {
      const st = f.style && f.style[sd];
      const nm = sd === 'B' ? '黑方' : '白方';
      if (!st) return '<div class="qjx-style"><div class="qjx-style-head"><span class="g-side ' + (sd === 'B' ? 'b' : 'w') + '">' + nm +
        '</span><span class="qjx-pill">样本不足</span></div><div class="qjx-note">样本较少，暂不判断棋风。</div></div>';
      const cn = st.counts || {};
      const op = st.defense || st.opponentThreats || { threats: 0, blocked: 0, counter: 0, leak: 0 };
      const opTotal = (op.threats !== undefined ? op.threats : (op.total || 0));
      return '<div class="qjx-style"><div class="qjx-style-head"><span class="g-side ' + (sd === 'B' ? 'b' : 'w') + '">' + nm +
        '</span><span class="qjx-pill">' + esc(st.styleLabel || st.style || '—') + '</span></div>' +
        '<div class="qjx-style-sum">' + esc(st.chainText || st.summary || '') + '</div>' +
        '<div class="qjx-style-line">棋形：活二 ' + (cn.openTwo || 0) + ' · 活三 ' + (cn.openThree || 0) + ' · 冲四 ' + (cn.four || 0) +
        ' · 活四 ' + (cn.openFour || 0) + ' · 成五 ' + (cn.five || 0) + '</div>' +
        '<div class="qjx-style-line">对手显著威胁 ' + opTotal + ' 次 → 封堵 ' + (op.blocked || 0) + ' · 反先 ' + (op.counter || 0) +
        ' · 漏防 ' + (op.leak || 0) + '</div></div>';
    }).join('');
    const vcfReady = !!(_qjVcfUi && _qjVcfUi.key === key);
    box.innerHTML =
      '<div class="qjx-block"><div class="qjx-h">分阶段一选命中 <span>AI 吻合度 · 黑 / 白并列</span></div>' + phasesHtml + '</div>' +
      '<div class="qjx-block"><div class="qjx-h">局势转折点 <span>黑方胜率相邻变化最大 3 手</span></div>' + turnsHtml + '</div>' +
      '<div class="qjx-block"><div class="qjx-h">落点分布九宫格 <span>上/中/下 × 左/中/右各 5 路</span></div>' + placeHtml + '</div>' +
      '<div class="qjx-block"><div class="qjx-h">棋风与威胁链 <span>最高棋形 · 封堵 / 反先 / 漏防</span></div>' + styleHtml +
      '<div class="qjx-note">显著威胁=活三/冲四/活四/成五；未及时封堵 ≠ 必败；黑方禁手规则下已排除三三/四四/长连禁手点。</div></div>' +
      '<div class="qjx-block"><div class="qjx-h">杀法机会 VCF / VCT <button class="qjx-btn" id="qjx-vcf-btn" type="button">' +
      (vcfReady ? '重新扫描' : '运行扫描') + '</button></div>' +
      '<div id="qjx-vcf-body">' + qjVcfBodyHtml(a) + '</div></div>';
    const btn = $('#qjx-vcf-btn');
    if (btn) btn.addEventListener('click', () => { btn.disabled = true; qjRunVcfScan(a, true); });
    if (!insightBusy && !vcfReady && _qjVcfPendingKey !== key) {
      _qjVcfPendingKey = key;
      clearTimeout(_qjVcfTimer);
      _qjVcfTimer = setTimeout(() => {
        _qjVcfPendingKey = '';
        const cur = analyzeInsight();
        if (cur && qjExtraKey(cur) === key && !insightBusy) qjRunVcfScan(a, false);
      }, 350);
    }
  }

  function insightRender(opts) {
    updateInsightRuleBadge();
    const scrollList = !!(opts && opts.scrollList);
    const pos = insightPos, total = insightMoves.length;
    const fake = insightFakeState(pos);
    drawBoard($('#insight-board'), fake, { insight: true });
    $('#insight-pos').textContent = pos + ' / ' + total;
    const pvMeta = $('#insight-pv-meta');
    if (pvMeta) pvMeta.textContent = pos > 0 ? ('第 ' + pos + ' 手后引擎一选') : '引擎一选主变化';
    const analysisNow = analyzeInsight();
    renderInsightTerminal(analysisNow);
    renderInsightMoveDetail(analysisNow);
    renderInsightPerformance(analysisNow);
    const turnPoints = insightTurnPointSet(analysisNow);
    const mistakeSet = insightMistakeSet(analysisNow);

    // 当前局面评估：走完 pos 手后，轮到的一方就是当前视角。
    const row = pos > 0 ? insightRows[pos - 1] : null;
    const view = insightPerspective(row, pos);
    // 整页统一固定黑方视角：大数字、进度条、曲线、逐手列表都不再随轮到方翻转。
    const blackWin = view.blackWin;
    const pct = blackWin === null ? 0 : Math.round(blackWin * 100);
    const opening = !!(row && row.opening);
    const missing = !opening && blackWin === null;
    // 评估缺失时显示占位符，绝不能把 null 伪装成 50% 均势。
    $('#insight-eval-big').textContent = opening ? '—' : (missing ? '…' : pct + '%');
    $('#insight-eval-big').style.color = (opening || missing) ? 'var(--muted)' : (pct > 55 ? '#22272e' : (pct < 45 ? '#9a958a' : 'var(--ink)'));
    $('#insight-eval-side').textContent = opening ? '开局不计分' : ('引擎绝对胜率 · 轮到' + view.sideName);
    $('#insight-eval-sub').textContent = opening ? '连珠前 5 手不统计胜率'
      : (missing ? '等待评估' : (row && row.mate ? '引擎判杀 · ' : '') + '黑方 ' + pct + '% · 白方 ' + (100 - pct) + '%');
    $('#insight-eval-fill').style.left = (opening || missing) ? '50%' : (Math.min(50, pct) + '%');
    $('#insight-eval-fill').style.width = (opening || missing) ? '0%' : (Math.abs(pct - 50) + '%');
    $('#insight-eval-fill').style.background = pct >= 50 ? '#22272e' : '#b7b2a8';
    $('#insight-legend-left').textContent = '白方优势';
    $('#insight-legend-right').textContent = '黑方优势';
    $('#insight-eval-depth').textContent = row ? ('深度 ' + row.depth + (row.seldepth ? '/' + row.seldepth : '')) : '深度 —';
    // 同时显示 Rapfi 原始 EVAL，便于直接核对胜率换算是否一致。
    const evalText = row && row.eval ? ('EVAL（行棋方视角）' + row.eval + ' · ') : '';
    $('#insight-eval-nodes').textContent = row ? (evalText + '节点 ' + (row.nodes ? (row.nodes / 1000).toFixed(1) + 'K' : '—')) : '节点 —';
    const perfEl = $('#insight-eval-perf');
    if (perfEl) perfEl.textContent = row
      ? ('速度 ' + (row.nps ? (row.nps / 1000).toFixed(0) + 'K/s' : '—') + ' · 哈希 ' + (row.hashMb || insightOptions?.hashMb || '—') + 'MB')
      : '速度 — · 哈希 —';
    // 引擎原始输出（BOARD / INFO NODES 等）仅保留在 worker 诊断数据里，不再暴露到界面。

    // PV 主变化：区分「正在分析 / 完成但无推荐 / 不计分局 / 尚未开始」，
    // 避免进度已满 55/55 还显示「分析进行中」这种自相矛盾的文案。
    const pvBox = $('#insight-pv');
    const evalMissingNow = row && row.blackWin === null && (!row.eval || row.eval === '');
    if (row && row.pv && row.pv.length) {
      const coords = row.pv.map(p => G.coord(p.x, p.y));
      const shown = coords.slice(0, 9);
      pvBox.innerHTML = shown.map(c => '<span class="pv-chip">' + esc(c) + '</span>').join('<span class="pv-arrow">→</span>') +
        (coords.length > shown.length ? '<span class="pv-more">共 ' + coords.length + ' 手</span>' : '');
    } else if (row && row.best) {
      pvBox.innerHTML = '<b>推荐着法</b>　' + G.coord(row.best.x, row.best.y);
    } else if (insightBusy || !row) {
      pvBox.textContent = '分析进行中，稍后显示引擎推荐变化。';
    } else if (evalMissingNow) {
      pvBox.textContent = '本手评估缺失，无引擎推荐。可加大「每手思考」时间后重新分析。';
    } else if (row.counted === false || row.opening) {
      pvBox.textContent = '本手不计胜率（开局定式 / 强制手），无引擎推荐。';
    } else {
      pvBox.textContent = '本手引擎未给出推荐变化。';
    }

    // 逐手列表（支持「只看失误」筛选；转折点与一句话归因都带手数，可直接点回棋盘）
    const list = $('#insight-move-list');
    const entries = insightMoves.map((mv, i) => ({ mv: mv, i: i, ply: i + 1 }))
      .filter(e => !insightOnlyMistakes || mistakeSet.has(e.ply));
    if (!insightMoves.length) { list.innerHTML = '<div class="move-empty">暂无棋谱</div>'; }
    else if (!entries.length) { list.innerHTML = '<div class="move-empty">没有失误手。可关闭「只看失误」查看全部着法。</div>'; }
    else {
      list.innerHTML = entries.map(({ mv, i, ply }) => {
        const r = insightRows[i];
        const view = insightPerspective(r, ply);
        const opening = !!(r && r.opening);
        // 逐手按「下这一手的一方」视角显示胜率（行棋方视角）。
        // moverBlack 与 view.sideBlack（走完这手后轮到谁）恰好相反，别混用：
        // short 仍按 sideBlack 显示「轮X」，胜率则按行棋方 moverBlack 换算。
        // 曲线与评估卡继续固定黑方视角，不受此处影响。
        const moverBlack = (i % 2 === 0);
        const moverWin = view.blackWin === null ? null : (moverBlack ? view.blackWin : 1 - view.blackWin);
        const w = moverWin === null ? null : Math.round(moverWin * 100);
        const short = view.sideBlack ? '黑' : '白';
        const cls = opening ? 'mid opening' : (w === null ? 'mid' : (w >= 55 ? 'good' : (w <= 45 ? 'bad' : 'mid')));
        const label = opening ? '开局' : (w === null ? '…' : w + '%');
        const grade = insightGradeOf(ply);
        const meta = analysisNow && analysisNow.moves[i];
        const deadWater = !!(meta && meta.deadWater);
        // v14：挡冲4/成五/局末死水/多解一选都是无难度手，完全不计分，逐手一览统一显示「略」。
        const noScore = !!(meta && !meta.counted && (meta.deadWater || meta.flat || meta.forced || meta.trivialWin));
        const gradeLabel = noScore ? '略' : (grade ? INSIGHT_GRADES[grade.key].short : '—');
        const gradeTitle = noScore
          ? ('不计分 · ' + (meta.countReason || '无难度手') + '（既不加分也不减分，不影响好手率与等级）')
          : (meta && meta.evalMissing
            ? '本手引擎未给出评估，不计棋力（可加大每手思考时间后重新分析）'
          : (grade
            ? (INSIGHT_GRADES[grade.key].label + ' · L=' + grade.L.toFixed(3) +
               ' · 一选 ' + Math.round(grade.wAfterBest * 100) + '% → 实战 ' + Math.round(grade.wAfterPlayed * 100) + '%' +
               (grade.rank > 1 && grade.rank < 99 ? ' · 第 ' + grade.rank + ' 选' : '') +
               (grade.note ? ' · ' + grade.note : '') +
               (meta && !meta.counted ? '（不计统计：' + (meta.countReason || (meta.inBook ? '定式期' : (meta.forbidden ? '禁手' : '已分胜负'))) + '）' : ''))
            : (meta && meta.evalMissing ? '等待评估，不计棋力' : '定式期/等待评估，不计棋力')));
        const title = opening ? '连珠开局，前 5 手不计胜率'
          : (w === null ? '等待评估' : ('第 ' + ply + ' 手 · ' + (moverBlack ? '黑方' : '白方') + '落子后行棋方胜率 ' + w + '% · 轮到' + short + '方'));
        const truncated = meta && (meta.countReason === '终局化后手数' || deadWater);
        const reason = insightMoveReason(meta, mv, ply);
        return '<div class="im-row' + (ply === pos ? ' active' : '') + (truncated ? ' truncated' : '') + '" data-ply="' + ply + '">' +
          '<span class="im-no">' + ply + '.</span><span class="im-stone ' + (i % 2 === 0 ? 'b' : 'w') + '"></span>' +
          '<span class="im-coord">' + G.coord(mv.x, mv.y) + '</span>' +
          '<span class="im-turn ' + (view.sideBlack ? 'b' : 'w') + '" title="' + title + '">轮' + short + '</span>' +
          '<span class="im-grade ' + (grade ? grade.key : '') + '" title="' + esc(gradeTitle) + '">' + gradeLabel +
            (turnPoints.has(ply) ? '<i class="turn-dot" title="本局转折点">转</i>' : '') + '</span>' +
          '<span class="im-win ' + cls + '" title="' + title + '">' + label + '</span>' +
          (reason ? '<span class="im-reason" data-ply="' + ply + '">· ' + esc(reason) + '</span>' : '') + '</div>';
      }).join('');
      $$('.im-row').forEach(el => el.onclick = () => { insightPos = Number(el.dataset.ply); insightRender({ scrollList: true }); });
      // 仅在用户主动点击列表项/导航按钮时才滚动，且只滚动列表容器内部，
      // 不用 scrollIntoView——后者会连带滚动整个页面，把观看棋盘的用户视角拽到下方。
      if (scrollList) {
        const active = list.querySelector('.im-row.active');
        if (active) {
          const top = active.offsetTop - list.offsetTop;
          const bottom = top + active.offsetHeight;
          if (top < list.scrollTop) list.scrollTop = Math.max(0, top - 4);
          else if (bottom > list.scrollTop + list.clientHeight) list.scrollTop = bottom - list.clientHeight + 4;
        }
      }
    }
    insightRenderGrades();
    renderInsightExtra(analysisNow);
    renderRating();
    renderDeepRating();
    insightDrawCurve();
  }

  /* ---------------- 复盘报告导出（直接生成 PDF 文件） ----------------
     浏览器本地绘制 A4 报告并封装成标准 PDF（图像页 + DCTDecode），
     不打开打印窗口、不依赖第三方库；中文由系统字体在 canvas 上渲染。 */
  const PDF_FONT = '"PingFang SC","Microsoft YaHei","Hiragino Sans GB",system-ui,sans-serif';

  function pdfWrap(ctx, text, maxW) {
    const limit = Math.max(24, Number(maxW) || 240);
    const paras = String(text == null ? '' : text).split('\n');
    const out = [];
    // 超过列宽的 ASCII 串（棋谱代码 / 长文件名等）必须按字符硬切，不能整块画出去。
    const splitLong = tk => {
      const parts = [];
      let cur = '';
      for (const ch of tk) {
        if (cur && ctx.measureText(cur + ch).width > limit) {
          parts.push(cur);
          cur = ch;
        } else {
          cur += ch;
        }
      }
      if (cur) parts.push(cur);
      return parts.length ? parts : [tk];
    };
    paras.forEach(p => {
      if (!p) { out.push(''); return; }
      const tokens = p.match(/[\u3400-\u9FFF]|[A-Za-z0-9_@.\-+/:%]+|\s+|[^\s]/g) || [p];
      let line = '';
      tokens.forEach(tk => {
        if (/^\s+$/.test(tk)) {
          if (line && ctx.measureText(line + tk).width <= limit) line += tk;
          return;
        }
        const parts = ctx.measureText(tk).width > limit ? splitLong(tk) : [tk];
        parts.forEach(part => {
          if (line && ctx.measureText(line + part).width > limit) {
            out.push(line.replace(/\s+$/, ''));
            line = '';
          }
          line += part;
        });
      });
      out.push(line.replace(/\s+$/, ''));
    });
    return out.length ? out : [''];
  }

  function pdfBase64Bytes(b64) {
    const bin = atob(b64);
    const arr = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) arr[i] = bin.charCodeAt(i);
    return arr;
  }

  // 对照 Meter Gomoku 复盘报告补齐的展示板块：本局摘要 / 棋风画像 / 全局走势 /
  // 关键时刻 / 双方表现与建议。全部从现有逐手分析 a.moves 派生，只做呈现：
  // 绝不改评级口径，胜率仍是引擎绝对胜率，曲线仍固定黑方视角。
  function pdfReportSections(d) {
    const a = d && d.a, moves = a && Array.isArray(a.moves) ? a.moves : [];
    const num = v => (typeof v === 'number' && isFinite(v));
    const pct = v => num(v) ? Math.round(v * 100) + '%' : '—';
    // m.wAfterPlayed 是行棋方视角；换算成黑方视角（与曲线/页面评估卡同源）。
    const blackWin = m => {
      if (!m || !num(m.wAfterPlayed)) return null;
      const v = m.wAfterPlayed;
      return m.side === 'W' ? 1 - v : v;
    };
    const validWins = [];
    moves.forEach((m, i) => { const w = blackWin(m); if (w !== null) validWins.push({ ply: i + 1, w: w }); });

    // ① 本局摘要：规则 / 结果 / 当前黑方胜率 / 领先易手 / 波动区间。
    let leadChanges = 0, prevSide = null;
    validWins.forEach(r => {
      const side = r.w > 0.5 ? 'B' : (r.w < 0.5 ? 'W' : null);
      if (side && prevSide && side !== prevSide) leadChanges++;
      if (side) prevSide = side;
    });
    const ws = validWins.map(r => r.w);
    const lo = ws.length ? Math.min.apply(null, ws) : null;
    const hi = ws.length ? Math.max.apply(null, ws) : null;
    const last = validWins.length ? validWins[validWins.length - 1] : null;
    const result = a && a.terminalPly
      ? ('第 ' + a.terminalPly + ' 手 ' + (a.terminalWinner || '终局'))
      : (moves.length ? '下至第 ' + moves.length + ' 手未分胜负' : '—');
    const favourite = !last ? '—'
      : (last.w > 0.55 ? '黑方更被看好' : (last.w < 0.45 ? '白方更被看好' : '双方大致均势'));
    const summary = [
      '规则：' + (d.ruleName || '—') + '　结果：' + result + '　当前黑方胜率 ' + pct(last && last.w) + '，' + favourite + '。',
      '全局领先易手 ' + leadChanges + ' 次；黑方胜率在 ' + pct(lo) + ' 至 ' + pct(hi) + ' 之间波动。'
    ];

    // ② 全局走势：按洞察页实际三阶段边界统计阶段初/末黑方胜率与阶段评述。
    const pi = (a && a.phaseInfo) || {};
    const total = moves.length;
    const openingEnd = num(pi.openingEnd) ? Math.max(0, Math.min(pi.openingEnd, total)) : Math.min(15, total);
    const endgameStart = num(pi.endgameStart) ? Math.max(openingEnd + 1, Math.min(pi.endgameStart, total + 1)) : total + 1;
    const ranges = [
      { key: 'opening', name: '开局', from: 1, to: openingEnd, range: '第 1–' + openingEnd + ' 手' },
      { key: 'main', name: '中盘', from: openingEnd + 1, to: endgameStart - 1, range: '第 ' + (openingEnd + 1) + '–' + (endgameStart - 1) + ' 手' },
      { key: 'endgame', name: '尾盘', from: endgameStart, to: total, range: '第 ' + endgameStart + '–' + total + ' 手' }
    ];
    const trendRows = [];
    ranges.forEach(r => {
      if (r.from > r.to) return;
      const first = blackWin(moves[r.from - 1]), final = blackWin(moves[r.to - 1]);
      if (first === null && final === null) return;
      const delta = (num(first) && num(final)) ? final - first : 0;
      const comment = delta > 0.04 ? '黑方扩大优势' : (delta < -0.04 ? '白方扩大优势' : '双方基本均衡');
      // 阶段内最大波动手（相邻黑方胜率差绝对值最大），给一句可定位的说明。
      let swingPly = null, swing = 0;
      for (let i = r.from; i <= r.to; i++) {
        const p = i > 1 ? blackWin(moves[i - 2]) : 0.5, q = blackWin(moves[i - 1]);
        if (!num(p) || !num(q)) continue;
        const diff = Math.abs(q - p);
        if (diff > swing) { swing = diff; swingPly = i; }
      }
      const swingNote = swingPly && swing >= 0.05
        ? '　本阶段最大波动在第 ' + swingPly + ' 手（' + (moves[swingPly - 1].point || '—') + '，' + pct(swing) + '）'
        : '';
      trendRows.push({ cells: [r.name, r.range, pct(first), pct(final), comment + swingNote] });
    });
    if (!trendRows.length) trendRows.push({ cells: ['—', '—', '—', '—', '暂无可用阶段数据'] });

    // ③ 关键时刻：按胜率损失 L 排序取前 6 手，最佳→实战均为行棋方视角。
    const gradeName = k => (k && d.gradeLabels && d.gradeLabels[k]) || k || '—';
    const keyMoves = moves.map((m, i) => Object.assign({}, m, { _ply: i + 1 }))
      .filter(m => m && num(m.L) && m.counted !== false)
      .sort((x, y) => y.L - x.L).slice(0, 6);
    const keyRows = keyMoves.map(m => {
      const side = m.side === 'W' ? '白方' : '黑方';
      const line = Array.isArray(m.bestLine) ? m.bestLine : [];
      const rec = line.length ? line[0] : '—';
      const loss = pct(m.L);
      const levels = { blunder: '败着', mistake: '失误', imprecise: '不准确', good: '良好', great: '优秀', excellent: '极佳' };
      const grade = levels[m.key] || gradeName(m.key);
      const tone = m.key === 'blunder' ? '严重的败着，胜率损失很大，局面因此急转直下。'
        : m.key === 'mistake' ? '明显的失误，让对手获得了可观的胜率回报。'
        : m.key === 'imprecise' ? '略有偏差，没有抓住更好的选择，优势被削弱。'
        : '本手对走势影响较大，值得单独复盘。';
      const phaseName = m.phase === 'opening' ? '开局' : (m.phase === 'endgame' ? '收官' : '中盘');
      return {
        cells: [
          '第 ' + m._ply + ' 手 · ' + side + ' ' + (m.point || '—') + ' · ' + grade + '（胜率损失 ' + loss + '）',
          '最佳着胜率 ' + pct(m.wAfterBest) + ' → 实战 ' + pct(m.wAfterPlayed) + '（行棋方视角）；引擎推荐 ' + rec + '。',
          tone + phaseName + '阶段每一步都关系到最终走向。',
          '引擎线路：' + (line.length ? line.slice(0, 8).join(' ') : '—')
        ]
      };
    });
    if (!keyRows.length) keyRows.push({ cells: ['暂无关键时刻', '—', '分析完成后按胜率损失列出最值得复盘的 6 手。', '—'] });
    const keyItems = keyMoves.map(m => {
      const side = m.side === 'W' ? '白方' : '黑方';
      const line = Array.isArray(m.bestLine) ? m.bestLine : [];
      return {
        ply: m._ply, side: m.side, sideName: side, point: m.point || '—',
        grade: m.key || 'good', loss: (typeof m.L === 'number' && isFinite(m.L)) ? m.L : null,
        before: (typeof m.wAfterBest === 'number' && isFinite(m.wAfterBest)) ? m.wAfterBest : null,
        after: (typeof m.wAfterPlayed === 'number' && isFinite(m.wAfterPlayed)) ? m.wAfterPlayed : null,
        rec: line.length ? line[0] : '—', line: line.slice(0, 8),
        phaseName: m.phase === 'opening' ? '开局' : (m.phase === 'endgame' ? '尾盘' : '中盘')
      };
    });

    // ④ 双方表现与建议：亮点、单步最大损失、改进建议。
    const advice = [];
    ['B', 'W'].forEach(side => {
      const name = side === 'B' ? '黑方' : '白方';
      const s = side === 'B' ? a.B : a.W;
      const mine = moves.map((m, i) => ({ m: m, ply: i + 1 })).filter(x => x.m && x.m.side === side);
      const top = mine.filter(x => num(x.m.L) && x.m.counted !== false)
        .sort((x, y) => y.m.L - x.m.L)[0];
      const good = s && s.goodRate !== undefined ? Math.round(s.goodRate * 100) + '%' : '—';
      const core = s && s.nCore !== undefined ? s.nCore + ' 手' : '—';
      const asl = s && num(s.ASLw) ? s.ASLw.toFixed(3) : '—';
      const great = s && s.gradeDist ? (s.gradeDist.excellent || 0) + (s.gradeDist.great || 0) : null;
      const high = s && num(s.keyRate) && s.keyRate >= 0.5;
      const line1 = name + '好手率 ' + good + '，有效评分手 ' + core + '，ASL_w ' + asl + '。';
      const line2 = great !== null
        ? '亮点：极佳与优秀共 ' + great + ' 手；' + (top ? '单步最大胜率损失在第 ' + top.ply + ' 手（' + (top.m.point || '—') + '，' + pct(top.m.L) + '）。' : '本局无明显单步崩盘。')
        : (top ? '单步最大胜率损失在第 ' + top.ply + ' 手（' + (top.m.point || '—') + '，' + pct(top.m.L) + '）。' : '—');
      const line3 = high
        ? '建议：关键局面判断在线，继续用高强度 VCF/VCT 题打磨计算深度与次序感。'
        : '建议：先保证防守点不漏，再提升中盘攻守转换的算度；复盘时优先核对胜率损失最大的几手。';
      advice.push({ cells: [name, line1, line2, line3] });
    });
    const adviceItems = advice.map(r => ({ name: r.cells[0], line1: r.cells[1], line2: r.cells[2], line3: r.cells[3] }));
    return { summary: summary, trendRows: trendRows, keyRows: keyRows, keyItems: keyItems, adviceRows: advice, adviceItems: adviceItems };
  }

  // 把每页 JPEG + 不可见文字层包成标准 PDF：Catalog / Pages / Page / Image XObject /
  // Type0 字体 / ToUnicode CMap / Content。
  // 可见层仍是原来那张整页 canvas 图，外观逐像素不变；叠加的 Tr 3 文字层不绘制任何
  // 像素，但阅读器能选中、搜索、复制其中的文字——即「文字 + 图片」同一页。
  function pdfBuildDocument(pages, pageW, pageH, pageTexts) {
    const enc = new TextEncoder();
    const chunks = [];
    let length = 0;
    const text = s => { const b = enc.encode(s); chunks.push(b); length += b.length; };
    const bytes = b => { chunks.push(b); length += b.length; };
    const n = pages.length;
    // 三个共享对象：Type0 字体、CID 后代字体、ToUnicode 映射。
    const fontId = 3 + 3 * n, cidId = fontId + 1, cmapId = fontId + 2;
    const total = 5 + 3 * n;
    const off = new Array(total + 1).fill(0);
    text('%PDF-1.4\n');
    off[1] = length;
    text('1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n');
    off[2] = length;
    text('2 0 obj\n<< /Type /Pages /Kids [' + pages.map((_, i) => (3 + n + i) + ' 0 R').join(' ') + '] /Count ' + n + ' >>\nendobj\n');
    pages.forEach((p, i) => {
      off[3 + i] = length;
      text((3 + i) + ' 0 obj\n<< /Type /XObject /Subtype /Image /Width ' + p.w + ' /Height ' + p.h + ' /ColorSpace /DeviceRGB /BitsPerComponent 8 /Filter /DCTDecode /Length ' + p.bytes.length + ' >>\nstream\n');
      bytes(p.bytes);
      text('\nendstream\nendobj\n');
    });
    // 收集所有页绘制过的字符，码元直接映射到同一个 Unicode，复制出来就是原文字。
    const codes = {};
    (pageTexts || []).forEach(list => (list || []).forEach(rec => {
      const s = String(rec.s == null ? '' : rec.s);
      for (let k = 0; k < s.length; k++) codes[s.charCodeAt(k)] = true;
    }));
    const codeList = Object.keys(codes).map(Number).sort((a, b) => a - b);
    const hex4 = v => ('0000' + v.toString(16).toUpperCase()).slice(-4);
    pages.forEach((_, i) => {
      const id = 3 + n + i;
      off[id] = length;
      text(id + ' 0 obj\n<< /Type /Page /Parent 2 0 R /MediaBox [0 0 ' + pageW.toFixed(2) + ' ' + pageH.toFixed(2) + '] /Resources << /XObject << /Im1 ' + (3 + i) + ' 0 R >> /Font << /F1 ' + fontId + ' 0 R >> >> /Contents ' + (3 + 2 * n + i) + ' 0 R >>\nendobj\n');
    });
    pages.forEach((_, i) => {
      const id = 3 + 2 * n + i;
      let stream = 'q\n' + pageW.toFixed(2) + ' 0 0 ' + pageH.toFixed(2) + ' 0 0 cm\n/Im1 Do\nQ\n';
      ((pageTexts && pageTexts[i]) || []).forEach(rec => {
        const s = String(rec.s == null ? '' : rec.s);
        if (!s) return;
        let hex = '';
        for (let k = 0; k < s.length; k++) hex += hex4(s.charCodeAt(k));
        const size = Math.max(1, Number(rec.size) || 12);
        const w = Number(rec.w) || 0;
        let tx = Number(rec.x) || 0;
        if (rec.align === 'center') tx -= w / 2;
        else if (rec.align === 'right') tx -= w;
        const yy = Number(rec.y) || 0;
        const bl = rec.baseline || 'alphabetic';
        const baseline = bl === 'top' ? yy + size * 0.82
          : bl === 'middle' ? yy + size * 0.32
          : bl === 'bottom' ? yy - size * 0.12 : yy;
        const ty = pageH - baseline;
        // Tr 3 = 不可见渲染：文字存在且可复制，但不会覆盖原页面图像。
        stream += 'BT\n3 Tr\n/F1 ' + size.toFixed(2) + ' Tf\n1 0 0 1 ' +
          tx.toFixed(2) + ' ' + ty.toFixed(2) + ' Tm\n<' + hex + '> Tj\nET\n';
      });
      const b = enc.encode(stream);
      off[id] = length;
      text(id + ' 0 obj\n<< /Length ' + b.length + ' >>\nstream\n');
      bytes(b);
      text('\nendstream\nendobj\n');
    });
    off[fontId] = length;
    text(fontId + ' 0 obj\n<< /Type /Font /Subtype /Type0 /BaseFont /STSong-Light /Encoding /UniGB-UCS2-H /DescendantFonts [' + cidId + ' 0 R] /ToUnicode ' + cmapId + ' 0 R >>\nendobj\n');
    off[cidId] = length;
    text(cidId + ' 0 obj\n<< /Type /Font /Subtype /CIDFontType0 /BaseFont /STSong-Light /CIDSystemInfo << /Registry (Adobe) /Ordering (GB1) /Supplement 2 >> /DW 1000 >>\nendobj\n');
    const cmap = '/CIDInit /ProcSet findresource begin\n12 dict begin\nbegincmap\n' +
      '/CIDSystemInfo << /Registry (Adobe) /Ordering (UCS) /Supplement 0 >> def\n' +
      '/CMapName /Adobe-Identity-UCS def\n/CMapType 2 def\n1 begincodespacerange\n<0000> <FFFF>\nendcodespacerange\n' +
      (codeList.length ? (codeList.length + ' beginbfchar\n' + codeList.map(c => '<' + hex4(c) + '> <' + hex4(c) + '>').join('\n') + '\nendbfchar\n') : '') +
      'endcmap\nCMapName currentdict /CMap defineresource pop\nend\nend\n';
    const cb = enc.encode(cmap);
    off[cmapId] = length;
    text(cmapId + ' 0 obj\n<< /Length ' + cb.length + ' >>\nstream\n');
    bytes(cb);
    text('\nendstream\nendobj\n');
    const startxref = length;
    text('xref\n0 ' + (total + 1) + '\n0000000000 65535 f \n');
    for (let i = 1; i <= total; i++) text(String(off[i]).padStart(10, '0') + ' 00000 n \n');
    const idHex = ('00000000' + length.toString(16)).slice(-8).repeat(4);
    text('trailer\n<< /Size ' + (total + 1) + ' /Root 1 0 R /ID [<' + idHex + '><' + idHex + '>] >>\nstartxref\n' + startxref + '\n%%EOF\n');
    return new Blob(chunks, { type: 'application/pdf' });
  }

  function pdfDownloadBlob(blob, filename) {
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url; a.download = filename;
    document.body.appendChild(a); a.click(); a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 60000);
  }

  async function pdfBuildReport(d) {
    const loadImg = src => new Promise(resolve => {
      if (!src) return resolve(null);
      const img = new Image();
      img.onload = () => resolve(img);
      img.onerror = () => resolve(null);
      img.src = src;
    });
    const [board, curve] = await Promise.all([loadImg(d.boardImg), loadImg(d.curveImg)]);
    const SCALE = 2, PW = 794, PH = 1123, M = 38, CW = PW - 2 * M;
    const pages = [];
    const pageTexts = [];
    let cv = null, ctx = null, y = M;
    const newPage = () => {
      cv = document.createElement('canvas');
      cv.width = PW * SCALE; cv.height = PH * SCALE;
      ctx = cv.getContext('2d');
      ctx.scale(SCALE, SCALE);
      ctx.fillStyle = '#ffffff'; ctx.fillRect(0, 0, PW, PH);
      // 同步记录每次 fillText：PDF 里据此叠加不可见文字层，让报告文字可选中复制。
      // 只记录、不改动任何绘制调用，页面图像与改前逐像素一致。
      const texts = [];
      const drawText = ctx.fillText.bind(ctx);
      ctx.fillText = function (s, x, yy) {
        let w = 0;
        try { w = ctx.measureText(s).width; } catch (e) {}
        const fm = /([\d.]+)px/.exec(ctx.font || '');
        texts.push({
          s: String(s == null ? '' : s), x: x, y: yy, w: w,
          size: fm ? parseFloat(fm[1]) : 12,
          align: ctx.textAlign || 'left', baseline: ctx.textBaseline || 'alphabetic'
        });
        return drawText(s, x, yy);
      };
      pages.push(cv); pageTexts.push(texts); y = M;
    };
    const room = h => { if (y + h > PH - M) newPage(); };
    const para = (s, x, w, opt) => {
      const o = opt || {};
      const size = o.size || 12, lh = o.lh || size * 1.6;
      ctx.font = (o.bold ? '600 ' : '') + size + 'px ' + PDF_FONT;
      pdfWrap(ctx, s, w).forEach(ln => {
        room(lh);
        ctx.font = (o.bold ? '600 ' : '') + size + 'px ' + PDF_FONT;
        ctx.fillStyle = o.color || '#24292f';
        ctx.textBaseline = 'top';
        ctx.fillText(ln, x, y);
        y += lh;
      });
    };
    const section = title => {
      room(48);
      ctx.fillStyle = '#c08a3e'; ctx.fillRect(M, y, CW, 2);
      ctx.font = '600 15px ' + PDF_FONT;
      ctx.fillStyle = '#7a5a1e'; ctx.textBaseline = 'top';
      ctx.fillText(title, M, y + 9);
      y += 42;
    };
    const table = (headers, rows, widths, center) => {
      const headH = 24, lh = 15, fs = 11;
      // 列宽归一到正文宽度：任何调用方给错列宽都不会把表格画到页外。
      const raw = widths.map(w => (Number.isFinite(w) && w > 0 ? w : 1));
      const sum = raw.reduce((a, b) => a + b, 0) || 1;
      const safeWidths = raw.map(w => w * CW / sum);
      const clipCell = (x, yy, w, h, fn) => {
        ctx.save();
        ctx.beginPath(); ctx.rect(x + 1, yy + 1, Math.max(2, w - 2), Math.max(2, h - 2)); ctx.clip();
        fn();
        ctx.restore();
      };
      const drawHead = () => {
        room(headH);
        ctx.fillStyle = '#f6f1e6'; ctx.fillRect(M, y, CW, headH);
        let x = M;
        headers.forEach((h, i) => {
          const w = safeWidths[i] || 0;
          clipCell(x, y, w, headH, () => {
            ctx.font = '600 11px ' + PDF_FONT;
            ctx.fillStyle = '#5c4a28'; ctx.textBaseline = 'middle';
            ctx.fillText(h, x + 6, y + headH / 2);
          });
          x += w;
        });
        ctx.strokeStyle = '#e3ded3'; ctx.lineWidth = 1;
        ctx.strokeRect(M, y, CW, headH);
        y += headH;
      };
      drawHead();
      rows.forEach(r => {
        ctx.font = fs + 'px ' + PDF_FONT;
        const isSpan = !!r.span;
        const cells = isSpan ? [r.cells[0]] : r.cells;
        const ws = isSpan ? [CW] : safeWidths;
        const wrapped = cells.map((c, i) => pdfWrap(ctx, c, Math.max(24, (ws[i] || 24) - 12)));
        const lineCount = Math.max.apply(null, wrapped.map(a => a.length).concat([1]));
        const h = Math.max(20, lineCount * lh + 8);
        if (y + h > PH - M) { newPage(); drawHead(); }
        if (r.section) { ctx.fillStyle = '#fbf6ea'; ctx.fillRect(M, y, CW, h); }
        ctx.strokeStyle = '#e3ded3'; ctx.lineWidth = 1;
        ctx.strokeRect(M, y, CW, h);
        let x = M;
        wrapped.forEach((lines, i) => {
          const w = ws[i] || 24;
          clipCell(x, y, w, h, () => {
            lines.forEach((ln, li) => {
              ctx.font = (r.section ? '600 ' : '') + fs + 'px ' + PDF_FONT;
              ctx.fillStyle = r.section ? '#7a5a1e' : ((r.color && r.color[i]) || '#24292f');
              ctx.textBaseline = 'top';
              let tx = x + 6;
              if (!isSpan && center && center[i]) tx = x + (w - ctx.measureText(ln).width) / 2;
              ctx.fillText(ln, tx, y + 4 + li * lh);
            });
          });
          x += w;
        });
        y += h;
      });
      y += 8;
    };
    const fitImage = (img, x, yy, w, h) => {
      ctx.fillStyle = '#f7f7f7'; ctx.fillRect(x, yy, w, h);
      if (!img) {
        ctx.font = '12px ' + PDF_FONT; ctx.fillStyle = '#999'; ctx.textAlign = 'center';
        ctx.fillText('图像不可用', x + w / 2, yy + h / 2);
        ctx.textAlign = 'left';
        return;
      }
      const s = Math.min(w / img.width, h / img.height);
      const iw = img.width * s, ih = img.height * s;
      ctx.drawImage(img, x + (w - iw) / 2, yy + (h - ih) / 2, iw, ih);
      ctx.strokeStyle = '#e6e2d8'; ctx.strokeRect(x, yy, w, h);
    };
    const finalize = async () => {
      pages.forEach((page, idx) => {
        const c = page.getContext('2d');
        c.setTransform(SCALE, 0, 0, SCALE, 0, 0);
        c.strokeStyle = '#e6dfd2'; c.lineWidth = 1;
        c.beginPath(); c.moveTo(M, PH - 26); c.lineTo(M + CW, PH - 26); c.stroke();
        c.font = '9px ' + PDF_FONT; c.fillStyle = '#9aa0a6'; c.textBaseline = 'alphabetic';
        c.textAlign = 'left';
        c.fillText('棋间 GOMOKU · ' + (d.library ? '深度分析库报告' : '复盘报告'), M, PH - 12);
        c.textAlign = 'right';
        c.fillText('第 ' + (idx + 1) + ' / ' + pages.length + ' 页', M + CW, PH - 12);
        c.textAlign = 'left';
      });
      const jpegs = [];
      for (const page of pages) {
        // 每页 1588×2246 的 JPEG 编码都会卡住主线程；页间让出一次，导出期间界面不至于整块冻住。
        await new Promise(r => setTimeout(r, 0));
        const url = page.toDataURL('image/jpeg', 0.92);
        jpegs.push({ w: page.width, h: page.height, bytes: pdfBase64Bytes(url.split(',')[1]) });
      }
      return pdfBuildDocument(jpegs, 595.28, 841.89, pageTexts);
    };

    // 个人深度分析库：库级集成报告，复用 canvas → PDF 通道但不依赖单局棋盘/曲线。
    if (d.library) {
      const lib = d.library, result = d.result;
      newPage();
      ctx.fillStyle = '#c08a3e'; ctx.fillRect(M, y, CW, 3); y += 16;
      ctx.font = '600 22px ' + PDF_FONT; ctx.fillStyle = '#24292f'; ctx.textBaseline = 'top';
      ctx.fillText('个人深度分析库报告', M, y); y += 32;
      ctx.font = '11px ' + PDF_FONT; ctx.fillStyle = '#6b7280';
      ctx.fillText('棋间 GOMOKU · 生成于 ' + d.dateStr + ' · 引擎 Rapfi 0.44.1 · ' + d.famName, M, y); y += 26;

      room(84);
      ctx.fillStyle = '#faf7f1'; ctx.fillRect(M, y, CW, 82);
      ctx.strokeStyle = '#e6ddcc'; ctx.lineWidth = 1; ctx.strokeRect(M, y, CW, 82);
      const libInfo = [
        ['分析库', lib.name], ['规则族', d.famName],
        ['样本局数', lib.games.length + ' 局'], ['建立日期', lib.createdAt || '—']
      ];
      libInfo.forEach((it, i) => {
        const col = i % 2, row = Math.floor(i / 2);
        const x = M + 14 + col * (CW / 2), yy = y + 10 + row * 26;
        ctx.font = '11px ' + PDF_FONT; ctx.fillStyle = '#7a5a1e';
        ctx.fillText(it[0] + '：', x, yy);
        const labelW = ctx.measureText(it[0] + '：').width;
        ctx.font = '600 11px ' + PDF_FONT; ctx.fillStyle = '#24292f';
        ctx.fillText(pdfWrap(ctx, it[1], CW / 2 - labelW - 28)[0] || '', x + labelW, yy);
      });
      y += 94;

      section('集成深度分析结论');
      if (result.final) {
        const f = result.final;
        room(88);
        ctx.fillStyle = '#f5ead8'; ctx.fillRect(M, y, CW, 84);
        ctx.strokeStyle = '#e2d2b2'; ctx.strokeRect(M, y, CW, 84);
        ctx.font = '600 30px ' + PDF_FONT; ctx.fillStyle = '#8a5a17'; ctx.textBaseline = 'middle';
        ctx.fillText(f.level, M + 18, y + 42);
        ctx.font = '600 22px ' + PDF_FONT; ctx.fillStyle = '#24292f';
        ctx.fillText(f.R === null ? (f.lo + '–' + f.hi) : String(f.R), M + 84, y + 34);
        ctx.font = '11px ' + PDF_FONT; ctx.fillStyle = '#6b7280';
        ctx.fillText(f.provisional ? '仅区间（合并有效手 <20）' : ('R ' + f.lo + '–' + f.hi + '（±' + f.gap + '）'), M + 84, y + 56);
        ctx.fillText(f.band.name + ' · ' + (f === result.B ? '执黑' : '执白') + '样本（取较弱侧）', M + 250, y + 56);
        y += 96;
        const sideVal = s => s.ready ? [
          s.level + ' · ' + (s.R === null ? 'R ' + s.lo + '–' + s.hi + '（区间）' : 'R ' + s.R),
          s.provisional ? '仅区间，不给点估计' : ('R ' + s.lo + '–' + s.hi + ' · ±' + s.gap),
          s.nGames + ' 局 / ' + s.nHands + ' 手 · ASL_w ' + s.aslW.toFixed(3) + ' · 一选 ' + Math.round(s.keyRate * 100) + '%' +
          (s.nOutlier ? ' · 剔除 ' + s.nOutlier + ' 局离群' : '')
        ] : ['样本不足', '—', (s.count || 0) + '/' + DEEP_MIN_GAMES + ' 局'];
        const sideRow = label => [label].concat(sideVal(label === '黑方' ? result.B : result.W));
        table(['指标', '黑方', '白方'], [sideRow('评级'), sideRow('区间'), sideRow('样本')],
          [CW * 0.16, CW * 0.42, CW * 0.42], [false, false, false]);
      } else {
        para('样本不足：同一侧至少需要 ' + DEEP_MIN_GAMES + ' 局有效样本才能输出集成结论。请继续分析棋谱并导入本库。',
          M, CW, { size: 12, color: '#8a8172' });
      }

      section('库内样本清单');
      const sampleRows = lib.games.map((g, i) => {
        const bs = deepGameSideStats(g, 'B'), ws = deepGameSideStats(g, 'W');
        const rs = [bs && bs.est ? 'B' + bs.est.R : '', ws && ws.est ? 'W' + ws.est.R : ''].filter(Boolean).join(' / ') || '—';
        return [String(i + 1), deepGameLabel(g), g.date || '—', g.ruleName || g.rule || '—',
          String(g.nb || (g.B || []).length), String(g.nw || (g.W || []).length), rs];
      });
      if (!sampleRows.length) sampleRows.push(['—', '本库暂无样本', '—', '—', '0', '0', '—']);
      table(['#', '棋局 / 代码', '日期', '规则', '黑手', '白手', '单局 R'], sampleRows,
        [24, 210, 70, 90, 50, 50, CW - 494], [true, false, true, false, true, true, false]);

      section('集成口径说明');
      para(d.note, M, CW, { size: 10, color: '#8a8172', lh: 15 });
      return finalize();
    }

    /* ===== 单局复盘报告 v19：重新设计的编辑式版式 ===== */
    const repA = d.a, repMoves = repA.moves || [], repTotal = repMoves.length;
    const Bf = d.brief || {};
    const C = {
      ink: '#202327', sub: '#666c74', mute: '#9aa0a7', gold: '#b17f38', goldD: '#7a5720',
      cream: '#faf6ee', soft: '#f6f1e7', line: '#e4dccd', white: '#ffffff', black: '#24272c',
      green: '#1a7f5a', blue: '#3a7fb5', orange: '#bd7319', red: '#b23a2e', pale: '#fbf9f4'
    };
    const rrPath = (x, yy, w, h, r) => {
      const rad = Math.max(0, Math.min(r, w / 2, h / 2));
      ctx.beginPath();
      ctx.moveTo(x + rad, yy);
      ctx.lineTo(x + w - rad, yy); ctx.quadraticCurveTo(x + w, yy, x + w, yy + rad);
      ctx.lineTo(x + w, yy + h - rad); ctx.quadraticCurveTo(x + w, yy + h, x + w - rad, yy + h);
      ctx.lineTo(x + rad, yy + h); ctx.quadraticCurveTo(x, yy + h, x, yy + h - rad);
      ctx.lineTo(x, yy + rad); ctx.quadraticCurveTo(x, yy, x + rad, yy);
      ctx.closePath();
    };
    const box = (x, yy, w, h, r, fill, stroke, lw) => {
      rrPath(x, yy, w, h, r || 0);
      if (fill) { ctx.fillStyle = fill; ctx.fill(); }
      if (stroke) { ctx.strokeStyle = stroke; ctx.lineWidth = lw || 1; ctx.stroke(); }
    };
    const txt = (s, x, yy, size, color, opt) => {
      const o = opt || {};
      ctx.font = (o.weight || '400') + ' ' + size + 'px ' + PDF_FONT;
      ctx.fillStyle = color || C.ink;
      ctx.textAlign = o.align || 'left';
      ctx.textBaseline = o.baseline || 'top';
      ctx.fillText(String(s == null ? '' : s), x, yy);
      ctx.textAlign = 'left'; ctx.textBaseline = 'top';
    };
    const txtR = (s, xRight, yy, size, color, weight) => txt(s, xRight, yy, size, color, { align: 'right', weight: weight });
    const txtC = (s, xC, yy, size, color, weight) => txt(s, xC, yy, size, color, { align: 'center', weight: weight });
    const pillW = (s, h, fs) => {
      ctx.font = '600 ' + fs + 'px ' + PDF_FONT;
      return Math.max(h + 4, ctx.measureText(String(s == null ? '' : s)).width + 14);
    };
    const pill = (s, x, yy, h, fs, fg, bg, stroke) => {
      const w = pillW(s, h, fs);
      box(x, yy, w, h, h / 2, bg, stroke || null, 1);
      txtC(s, x + w / 2, yy + (h - fs) / 2 - 0.5, fs, fg, '600');
      return w;
    };
    const fmtPct = v => (typeof v === 'number' && isFinite(v)) ? Math.round(v * 100) + '%' : '—';
    const gradeMeta = {
      excellent: { label: '极佳', fg: C.green, bg: '#e8f4ee' },
      great: { label: '优秀', fg: '#3f8e68', bg: '#edf6f0' },
      good: { label: '良好', fg: C.blue, bg: '#eaf2f9' },
      imprecise: { label: '不精确', fg: '#a77b18', bg: '#fbf3df' },
      mistake: { label: '失误', fg: C.orange, bg: '#fbeee0' },
      blunder: { label: '败着', fg: C.red, bg: '#fbe9e6' }
    };
    const gradeOf = k => gradeMeta[k] || gradeMeta.good;
    const lastMv = repMoves[repMoves.length - 1];
    const lastBW = lastMv && typeof lastMv.wAfterPlayed === 'number' && isFinite(lastMv.wAfterPlayed)
      ? (lastMv.side === 'W' ? 1 - lastMv.wAfterPlayed : lastMv.wAfterPlayed) : null;
    const winnerText = (d.gameMeta && d.gameMeta.result) ? d.gameMeta.result
      : (repA.terminalPly ? (repA.terminalWinner || '规则终局') : (repTotal ? '未分胜负' : '—'));
    const blackName = (d.gameMeta && d.gameMeta.black)
      ? d.gameMeta.black + ((d.gameMeta.blackCn && d.gameMeta.blackCn !== d.gameMeta.black) ? '（' + d.gameMeta.blackCn + '）' : '') : '黑方棋手';
    const whiteName = (d.gameMeta && d.gameMeta.white)
      ? d.gameMeta.white + ((d.gameMeta.whiteCn && d.gameMeta.whiteCn !== d.gameMeta.white) ? '（' + d.gameMeta.whiteCn + '）' : '') : '白方棋手';
    const facts2 = pdfReportSections(d);
    let extFacts = null;
    try { extFacts = insightDerivedFactsCached(repA, true); } catch (e) { extFacts = null; }
    const pInfo = repA.phaseInfo || {};
    const openEnd = Math.max(0, Math.min(typeof pInfo.openingEnd === 'number' ? pInfo.openingEnd : 15, repTotal));
    const egStart = typeof pInfo.endgameStart === 'number' ? pInfo.endgameStart : repTotal + 1;
    const phaseRange = {
      opening: '第 1–' + openEnd + ' 手',
      main: (openEnd + 1 <= egStart - 1) ? ('第 ' + (openEnd + 1) + '–' + (egStart - 1) + ' 手') : '无',
      endgame: (egStart <= repTotal) ? ('第 ' + egStart + '–' + repTotal + ' 手') : '无'
    };
    const phaseName = { opening: '开局', main: '中盘', endgame: '尾盘' };
    const pageTop = (left, right) => {
      ctx.fillStyle = C.line; ctx.fillRect(M, 29, CW, 0.8);
      txt(left, M, 12, 9.2, C.sub, '500');
      txtR(right, M + CW, 12, 9.2, C.mute);
      y = 40;
    };
    const secBar = (no, title, sub) => {
      room(52);
      box(M, y + 2, 3.5, 20, 1.7, C.gold, null);
      txt(no, M + 12, y + 3, 9.5, C.gold, '700');
      txt(title, M + 30, y - 1, 16, C.ink, '700');
      if (sub) txtR(sub, M + CW, y + 5, 9.2, C.mute);
      ctx.strokeStyle = C.line; ctx.lineWidth = 1;
      ctx.beginPath(); ctx.moveTo(M, y + 28); ctx.lineTo(M + CW, y + 28); ctx.stroke();
      y += 38;
    };

    /* ---------- 第 1 页：标题 / 对局信息 / 棋盘与摘要 / 胜率轨迹 ---------- */
    newPage();
    ctx.fillStyle = C.gold; ctx.fillRect(M, y, CW, 3); y += 14;
    txt('棋间 GOMOKU  ·  GAME REVIEW', M, y, 10.2, C.gold, '700');
    txtR('生成于 ' + d.dateStr, M + CW, y, 9.2, C.mute);
    y += 24;
    txt('五子棋复盘报告', M, y, 28, C.ink, '700'); y += 38;
    txt('规则：' + (d.ruleName || '—') + '    ·    共 ' + repTotal + ' 手    ·    引擎 Rapfi 0.44.1' +
      (d.gameMeta && d.gameMeta.date ? '    ·    ' + d.gameMeta.date : ''), M, y, 10.2, C.sub);
    y += 22;

    const pbY = y, pbH = 104;
    box(M, pbY, CW, pbH, 12, C.cream, C.line, 1);
    ctx.fillStyle = C.black; ctx.beginPath(); ctx.arc(M + 24, pbY + 31, 6.5, 0, Math.PI * 2); ctx.fill();
    txt('黑方', M + 39, pbY + 13, 9.2, C.sub, '600');
    txt(blackName, M + 39, pbY + 29, 14.5, C.ink, '700');
    txt(d.gameMeta && d.gameMeta.blackRating ? ('对局等级分 ' + d.gameMeta.blackRating) : '执黑先行', M + 39, pbY + 51, 9, C.mute);
    ctx.fillStyle = '#e4e0d6'; ctx.strokeStyle = '#c8c1b3'; ctx.lineWidth = 1;
    ctx.beginPath(); ctx.arc(M + CW - 24, pbY + 31, 6.5, 0, Math.PI * 2); ctx.fill(); ctx.stroke();
    txtR('白方', M + CW - 39, pbY + 13, 9.2, C.sub, '600');
    txtR(whiteName, M + CW - 39, pbY + 29, 14.5, C.ink, '700');
    txtR(d.gameMeta && d.gameMeta.whiteRating ? ('对局等级分 ' + d.gameMeta.whiteRating) : '执白后行', M + CW - 39, pbY + 51, 9, C.mute);
    const wrWin = /白胜/.test(winnerText) ? '白胜' : (/黑胜/.test(winnerText) ? '黑胜' : winnerText);
    const wrTxt = wrWin.length > 8 ? wrWin.slice(0, 8) : wrWin;
    const wrPW = pillW(wrTxt, 24, 10.5);
    box(M + CW / 2 - wrPW / 2, pbY + 14, wrPW, 24, 12, '#f0dfc0', '#dcc292', 1);
    txtC(wrTxt, M + CW / 2, pbY + 19.5, 10.5, C.goldD, '700');
    txtC('对局结果', M + CW / 2, pbY + 44, 8.2, C.mute);
    ctx.strokeStyle = C.line; ctx.lineWidth = 1;
    ctx.beginPath(); ctx.moveTo(M + 16, pbY + 72); ctx.lineTo(M + CW - 16, pbY + 72); ctx.stroke();
    const metaLine = '规则：' + ((d.gameMeta && d.gameMeta.rule) || d.ruleName || '—') + '   ·   结果：' + winnerText +
      (d.gameMeta && d.gameMeta.date ? '   ·   ' + d.gameMeta.date : '') +
      (d.gameMeta && d.gameMeta.tournamentName ? '   ·   ' + d.gameMeta.tournamentName : '');
    ctx.font = '9px ' + PDF_FONT;
    const metaLines = pdfWrap(ctx, metaLine, CW - 36).slice(0, 1);
    txtC(metaLines[0] || '', M + CW / 2, pbY + 81, 9, C.sub);
    y = pbY + pbH + 14;

    const chipDefs = [
      ['总手数', repTotal + ' 手'],
      ['有效手', repA.nValid + ' 手'],
      ['计入统计', repA.nCore + ' 手'],
      ['截断口径', repA.truncatedAt ? ('第 ' + repA.truncatedAt + ' 手 · ' + (repA.truncateKind === 'rule' ? '规则终局' : '胜率终局')) : '无截断']
    ];
    const chipGap = 10, chipW = (CW - chipGap * 3) / 4;
    chipDefs.forEach((it, i) => {
      const cx = M + i * (chipW + chipGap);
      box(cx, y, chipW, 44, 8, C.white, C.line, 1);
      txt(it[0], cx + 10, y + 7, 8.2, C.mute);
      txt(it[1], cx + 10, y + 21, 12.2, C.ink, '700');
    });
    y += 44 + 15;

    const boardS = 330;
    const rightX = M + boardS + 18, rightW = CW - boardS - 18;
    box(M, y, boardS + 12, boardS + 36, 10, C.white, C.line, 1);
    fitImage(board, M + 6, y + 6, boardS, boardS);
    txtC('终局棋盘 · 第 ' + repTotal + ' 手', M + (boardS + 12) / 2, y + boardS + 15, 8.8, C.sub);
    const rTop = y;
    const sumH = 116;
    box(rightX, rTop, rightW, sumH, 10, C.cream, C.line, 1);
    txt('本局摘要', rightX + 14, rTop + 11, 9.6, C.gold, '700');
    txt(lastBW === null ? '—' : fmtPct(lastBW), rightX + 14, rTop + 29, 29, C.ink, '700');
    txt('当前黑方胜率', rightX + 14, rTop + 68, 8.7, C.sub);
    const favText = lastBW === null ? '—' : (lastBW > 0.55 ? '黑方更被看好' : (lastBW < 0.45 ? '白方更被看好' : '双方均势'));
    const favPW = pillW(favText, 20, 8.6);
    pill(favText, rightX + rightW - favPW - 12, rTop + 11, 20, 8.6, C.goldD, '#f1e4ca', '#e4d0ac');
    ctx.font = '8.7px ' + PDF_FONT;
    const sumLine = pdfWrap(ctx, facts2.summary[1] || '', rightW - 28).slice(0, 1);
    txt(sumLine[0] || '', rightX + 14, rTop + 90, 8.7, C.sub);

    const miniY = rTop + sumH + 10, miniH = 92, miniW = (rightW - 10) / 2;
    [['B', '黑方估计分'], ['W', '白方估计分']].forEach((sd, i) => {
      const b = Bf[sd[0]] || {}, mx = rightX + i * (miniW + 10), est = b.est;
      box(mx, miniY, miniW, miniH, 9, C.white, C.line, 1);
      txt(sd[1], mx + 11, miniY + 9, 8.2, C.mute);
      const big = est ? (est.provisional ? (est.lo + '–' + est.hi) : ('≈ ' + est.R)) : '—';
      txt(big, mx + 11, miniY + 24, est && est.provisional ? 15.5 : 21, C.ink, '700');
      let sub = est ? (est.provisional ? ('仅区间 · ' + (b.n || 0) + ' 手') : ('±' + Math.max(est.R - est.lo, est.hi - est.R) + ' · ' + (est.band || ''))) : '有效手不足';
      ctx.font = '8.2px ' + PDF_FONT;
      const sl = pdfWrap(ctx, sub, miniW - 22).slice(0, 1);
      txt(sl[0] || '', mx + 11, miniY + 57, 8.2, C.sub);
      txt('好手率 ' + fmtPct(b.goodRate) + '  ·  一选 ' + fmtPct(b.keyRate), mx + 11, miniY + 73, 8, C.mute);
    });

    const noteY = miniY + miniH + 10;
    const noteH = Math.max(46, rTop + boardS + 36 - noteY);
    if (noteH >= 34) {
      box(rightX, noteY, rightW, noteH, 9, '#fbf7ef', C.line, 1);
      const nList = [];
      if (repA.terminalPly) nList.push('规则终局：第 ' + repA.terminalPly + ' 手 ' + (repA.terminalWinner || '终局') + '，其后手数不计分。');
      nList.push('开局前 5 手定式不计分，第 6 手起正常评估并计入开局。');
      nList.push('M5 / -M5 及更短杀棋、60 手后均势和棋不计分。');
      let ny = noteY + 10;
      nList.forEach(ln => {
        ctx.font = '8.4px ' + PDF_FONT;
        pdfWrap(ctx, ln, rightW - 24).slice(0, noteH > 62 ? 2 : 1).forEach(t => {
          if (ny + 12 < noteY + noteH) { txt(t, rightX + 12, ny, 8.4, C.sub); ny += 12.5; }
        });
      });
    }
    y = Math.max(y + boardS + 36, noteY + noteH) + 12;

    if (y + 230 > PH - M) newPage();
    txt('胜率轨迹', M, y, 13, C.ink, '700');
    txtR('固定黑方视角 · 杀棋判 100% / 0%', M + CW, y + 2, 8.8, C.mute);
    y += 22;
    fitImage(curve, M, y, CW, 190);
    y += 198;
    txt('黑线 = 黑方胜率，浅灰线 = 白方胜率；纵轴为引擎绝对胜率，仅用于复盘，不计入评分。', M, y, 8.6, C.mute);
    y += 18;

    /* ---------- 第 2 页：双方棋力评估 / 全局走势 / 关键时刻 / 表现与建议 ---------- */
    newPage();
    pageTop('五子棋复盘报告  ·  ' + blackName + '  vs  ' + whiteName, (d.ruleName || '') + '  ·  ' + d.dateStr);
    secBar('01', '双方棋力评估', '三阶段等权 · 开局 20% / 中盘 50% / 尾盘 30%');
    const sideGap = 14, sideW = (CW - sideGap) / 2, sideH = 388;
    const drawSideCard = (sd, x, yy) => {
      const b = Bf[sd] || {}, isB = sd === 'B', nm = isB ? blackName : whiteName, est = b.est;
      box(x, yy, sideW, sideH, 12, C.white, C.line, 1);
      box(x, yy, sideW, 4, 2, isB ? C.black : C.gold, null);
      ctx.fillStyle = isB ? C.black : '#e4e0d6'; ctx.strokeStyle = '#c8c1b3'; ctx.lineWidth = 1;
      ctx.beginPath(); ctx.arc(x + 18, yy + 24, 5.5, 0, Math.PI * 2); ctx.fill(); ctx.stroke();
      txt(isB ? '黑方' : '白方', x + 32, yy + 14, 9.2, C.sub, '600');
      txt(nm, x + 32, yy + 29, 13.2, C.ink, '700');
      txt('单局估计等级分', x + 18, yy + 59, 8.2, C.mute);
      if (est) {
        if (est.provisional) {
          txt('R ' + est.lo + ' – ' + est.hi, x + 18, yy + 73, 19, C.ink, '700');
          txt('仅区间 · 有效手 ' + (b.n || 0) + '（3–11 手不给点估计）', x + 18, yy + 99, 8.4, C.sub);
        } else {
          txt('≈ ' + est.R, x + 18, yy + 69, 27, C.ink, '700');
          txt('±' + Math.max(est.R - est.lo, est.hi - est.R) + ' · ' + (est.band || '') + (est.style ? ' · ' + est.style : ''), x + 18, yy + 103, 8.6, C.sub);
        }
      } else {
        txt('数据不足', x + 18, yy + 78, 17, C.mute, '700');
        txt('有效手 ' + (b.n || 0) + ' 手', x + 18, yy + 101, 8.6, C.sub);
      }
      const stats = [
        ['好手率', fmtPct(b.goodRate)], ['有效手', (b.n || 0) + ' 手'],
        ['ASL_w', (typeof b.aslw === 'number' && isFinite(b.aslw)) ? b.aslw.toFixed(3) : '—'],
        ['一选命中', (b.keyHit || 0) + '/' + (b.keyTotal || 0) + '（' + fmtPct(b.keyRate) + '）'],
        ['漏防', String(b.missDefense || 0)], ['错杀', String(b.missedWin || 0)]
      ];
      const stX = x + 18, stY = yy + 124, stW = (sideW - 36 - 10) / 2, stH = 34;
      stats.forEach((it, i) => {
        const col = i % 2, row = Math.floor(i / 2);
        const px = stX + col * (stW + 10), py = stY + row * 40;
        box(px, py, stW, stH, 6, C.soft, null);
        txt(it[0], px + 8, py + 5, 7.8, C.mute);
        txt(it[1], px + 8, py + 16, 10.8, C.ink, '600');
      });
      ctx.strokeStyle = C.line; ctx.lineWidth = 1;
      ctx.beginPath(); ctx.moveTo(x + 18, yy + 252); ctx.lineTo(x + sideW - 18, yy + 252); ctx.stroke();
      txt('分阶段评估', x + 18, yy + 260, 8.2, C.gold, '700');
      txtR('估计分 · 一选命中', x + sideW - 16, yy + 260, 7.6, C.mute);
      ['opening', 'main', 'endgame'].forEach((ph, i) => {
        const pd = (b.phases && b.phases[ph]) || {};
        const py = yy + 278 + i * 34;
        txt(phaseName[ph], x + 18, py, 8.6, C.sub, '600');
        const phVal = pd.R !== null && pd.R !== undefined
          ? (pd.provisional ? ('R ' + pd.lo + '–' + pd.hi) : ('≈ ' + pd.R)) : '—';
        txt(phVal, x + 54, py, 8.6, C.ink, '600');
        const trackX = x + 164, trackW = sideW - 164 - 46;
        box(trackX, py + 4, trackW, 5, 2.5, '#eee9dd', null);
        if (pd.R !== null && pd.R !== undefined) {
          const fw = Math.max(4, Math.min(trackW, trackW * ((pd.R - 1000) / 2200)));
          box(trackX, py + 4, fw, 5, 2.5, pd.provisional ? '#d8c9ac' : C.gold, null);
        }
        txtR((pd.n || 0) + ' 手', x + sideW - 16, py, 8.2, C.mute);
        // 分阶段一选命中横条（AI 吻合度）
        const kr = (typeof pd.keyRate === 'number' && isFinite(pd.keyRate)) ? Math.max(0, Math.min(1, pd.keyRate)) : null;
        const kx = x + 18, kw = sideW - 18 - 72, kb = py + 17;
        box(kx, kb, kw, 5, 2.5, '#eee9dd', null);
        if (kr !== null) {
          box(kx, kb, Math.max(3, kw * kr), 5, 2.5, kr >= 0.6 ? C.green : (kr >= 0.35 ? C.gold : '#d79a52'), null);
        }
        txt('一选 ' + (pd.keyHit || 0) + '/' + (pd.keyTotal || 0) + (kr === null ? ' · —' : ' · ' + Math.round(kr * 100) + '%'), kx, py + 23, 7.8, C.sub);
        txtR('AI 吻合', x + sideW - 16, py + 23, 7.6, C.mute);
      });
    };
    drawSideCard('B', M, y);
    drawSideCard('W', M + sideW + sideGap, y);
    y += sideH + 16;

    secBar('02', '全局走势', '阶段初 → 阶段末（黑方胜率）');
    const trRows = facts2.trendRows || [];
    trRows.forEach((r, i) => {
      room(56);
      const cells = r.cells || [];
      box(M, y, CW, 48, 8, i % 2 ? C.white : C.soft, C.line, 1);
      pill(cells[0] || '—', M + 12, y + 12, 21, 9, C.goldD, '#f1e4ca');
      txt(cells[1] || '', M + 88, y + 8, 8.6, C.sub);
      txt('阶段初 ' + (cells[2] || '—') + '  →  阶段末 ' + (cells[3] || '—'), M + 174, y + 13, 10.5, C.ink, '700');
      ctx.font = '8.3px ' + PDF_FONT;
      const cl = pdfWrap(ctx, cells[4] || '', CW - 390).slice(0, 2);
      cl.forEach((ln, k) => txt(ln, M + 374, y + 9 + k * 12.5, 8.3, C.sub));
      y += 56;
    });
    y += 6;

    room(54);
    secBar('03', '关键时刻', '按胜率损失排序 · 行棋方视角');
    const kitems = facts2.keyItems || [];
    if (!kitems.length) {
      box(M, y, CW, 46, 8, C.soft, C.line, 1);
      txt('暂无关键时刻：分析完成后会按胜率损失列出最值得复盘的 6 手。', M + 14, y + 15, 9.2, C.sub);
      y += 54;
    } else {
      const kGap = 12, kW = (CW - kGap) / 2, kH = 100;
      for (let i = 0; i < kitems.length; i += 2) {
        room(kH + 10);
        for (let j = 0; j < 2; j++) {
          const it = kitems[i + j]; if (!it) continue;
          const x = M + j * (kW + kGap), ky = y;
          const gm = gradeOf(it.grade);
          box(x, ky, kW, kH, 10, C.white, C.line, 1);
          pill('第 ' + it.ply + ' 手', x + 10, ky + 9, 20, 8.8, C.goldD, '#f1e4ca');
          ctx.fillStyle = it.side === 'B' ? C.black : '#e4e0d6'; ctx.strokeStyle = '#c8c1b3'; ctx.lineWidth = 1;
          ctx.beginPath(); ctx.arc(x + 76, ky + 19.5, 4.5, 0, Math.PI * 2); ctx.fill(); ctx.stroke();
          txt(it.sideName + ' ' + it.point, x + 85, ky + 10, 10.5, C.ink, '700');
          const gw = pillW(gm.label, 20, 8.3);
          pill(gm.label, x + kW - gw - 10, ky + 9, 20, 8.3, gm.fg, gm.bg, null);
          txt('损失 ' + fmtPct(it.loss), x + kW - 10, ky + 35, 8.6, it.grade === 'blunder' ? C.red : C.sub, { align: 'right', weight: '600' });
          txt('最佳 ' + fmtPct(it.before) + ' → 实战 ' + fmtPct(it.after), x + 10, ky + 37, 9.1, C.ink, '500');
          txt('推荐 ' + it.rec + '  ·  ' + it.phaseName, x + 10, ky + 55, 8.4, C.sub);
          const lnTxt = it.line && it.line.length ? ('引擎线路：' + it.line.join(' ')) : '引擎线路：—';
          ctx.font = '8.1px ' + PDF_FONT;
          pdfWrap(ctx, lnTxt, kW - 20).slice(0, 1).forEach(t => txt(t, x + 10, ky + 74, 8.1, C.mute));
        }
        y += kH + 10;
      }
    }
    y += 6;

    if (y + 215 > PH - M) { newPage(); pageTop('五子棋复盘报告  ·  ' + blackName + '  vs  ' + whiteName, (d.ruleName || '') + '  ·  ' + d.dateStr); }
    secBar('04', '双方表现与建议', '单局画像 · 复盘重点');
    const aitems = facts2.adviceItems || [];
    aitems.forEach((it, i) => {
      room(88);
      box(M, y, CW, 80, 10, i === 0 ? C.white : C.soft, C.line, 1);
      ctx.fillStyle = i === 0 ? C.black : '#e4e0d6'; ctx.strokeStyle = '#c8c1b3'; ctx.lineWidth = 1;
      ctx.beginPath(); ctx.arc(M + 22, y + 22, 5.5, 0, Math.PI * 2); ctx.fill(); ctx.stroke();
      txt(it.name, M + 36, y + 12, 11.5, C.ink, '700');
      ctx.font = '8.8px ' + PDF_FONT;
      const l1 = pdfWrap(ctx, it.line1, CW - 58).slice(0, 1);
      const l2 = pdfWrap(ctx, it.line2, CW - 58).slice(0, 1);
      const l3 = pdfWrap(ctx, it.line3, CW - 58).slice(0, 2);
      txt(l1[0] || '', M + 36, y + 31, 8.8, C.ink);
      txt(l2[0] || '', M + 36, y + 46, 8.5, C.sub);
      l3.forEach((ln, k) => txt(ln, M + 36, y + 60 + k * 11, 8.4, C.goldD));
      y += 88;
    });

    /* ---------- 05 阶段与落点 ---------- */
    secBar('05', '阶段与落点', '分阶段 AI 吻合度 · 局势转折点 · 九宫格分布');
    const ext = extFacts || {};
    // A. 分阶段一选命中横条
    room(138);
    box(M, y, CW, 128, 10, C.white, C.line, 1);
    txt('分阶段一选命中（AI 吻合度）', M + 14, y + 10, 10.2, C.ink, '700');
    txt('一选 = 引擎第一推荐手 · 命中率 = 命中手数 / 有效评估手数', M + CW - 14, y + 13, 8, C.mute, { align: 'right' });
    const phList = ext.phases || [];
    const colW = (CW - 70 - 16) / 2;
    ['opening', 'main', 'endgame'].forEach((ph, ri) => {
      const ry = y + 34 + ri * 30;
      txt(phaseName[ph], M + 14, ry + 4, 8.8, C.sub, '600');
      const pd = phList.find(p => p.key === ph) || null;
      ['B', 'W'].forEach((sd, ci) => {
        const sideData = (pd && pd[sd]) || { n: 0, hit: 0, total: 0, rate: null };
        const cx = M + 70 + ci * (colW + 16);
        const rate = (typeof sideData.rate === 'number' && isFinite(sideData.rate)) ? Math.max(0, Math.min(1, sideData.rate)) : null;
        const label = (sd === 'B' ? '黑 ' : '白 ') + sideData.hit + '/' + sideData.total + (rate === null ? '（—）' : '（' + Math.round(rate * 100) + '%）');
        txt(label, cx, ry, 8.4, sd === 'B' ? C.ink : C.sub, '600');
        box(cx, ry + 13, colW, 5, 2.5, '#eee9dd', null);
        if (rate !== null && sideData.total > 0) {
          box(cx, ry + 13, Math.max(3, colW * rate), 5, 2.5, rate >= 0.6 ? C.green : (rate >= 0.35 ? C.gold : C.orange), null);
        }
        txtR(sideData.total ? (sideData.total + ' 手可评') : '无可评手', cx + colW, ry + 2, 7.6, C.mute);
      });
    });
    y += 136;

    // B. 局势转折点小表
    room(64);
    txt('局势转折点（黑方胜率相邻变化最大的 3 手）', M, y, 11, C.ink, '700');
    y += 20;
    const trTurns = (ext.turnRows || []).slice(0, 3);
    if (!trTurns.length) {
      room(40);
      box(M, y, CW, 34, 8, C.soft, C.line, 1);
      txt('本局未出现「非一选/有损失着法」相邻黑方胜率变化超过 3 个百分点的转折。', M + 12, y + 10, 8.8, C.sub);
      y += 42;
    } else {
      trTurns.forEach((t, i) => {
        room(40);
        box(M, y, CW, 34, 7, i % 2 ? C.white : C.soft, C.line, 1);
        pill('第 ' + t.ply + ' 手', M + 10, y + 7, 20, 8.4, C.goldD, '#f1e4ca');
        ctx.fillStyle = t.side === 'B' ? C.black : '#e4e0d6'; ctx.strokeStyle = '#c8c1b3'; ctx.lineWidth = 1;
        ctx.beginPath(); ctx.arc(M + 86, y + 17, 4.5, 0, Math.PI * 2); ctx.fill(); ctx.stroke();
        txt(t.sideName + ' ' + t.point, M + 96, y + 9, 9, C.ink, '600');
        const dir = t.delta >= 0 ? '+' : '';
        txt('黑方胜率 ' + fmtPct(t.before) + ' → ' + fmtPct(t.after) + '（' + dir + Math.round(t.deltaPp) + ' pp）', M + 186, y + 9, 8.8, C.ink, '600');
        ctx.font = '8.4px ' + PDF_FONT;
        const tl = pdfWrap(ctx, t.text || '', CW - 500).slice(0, 1);
        txt(tl[0] || '', M + CW - 12, y + 10, 8.4, t.delta > 0 ? (t.side === 'W' ? C.red : C.green) : (t.side === 'W' ? C.green : C.red), { align: 'right' });
        y += 39;
      });
    }
    y += 4;

    // C. 落点分布九宫格
    const pl = ext.placement || null;
    if (pl) {
      room(128);
      box(M, y, CW, 118, 10, C.white, C.line, 1);
      txt('落点分布九宫格', M + 14, y + 10, 10.2, C.ink, '700');
      txt('棋盘按上/中/下、左/中/右各 5 路划分为 9 区', M + CW - 14, y + 13, 8, C.mute, { align: 'right' });
      const gx = M + 16, gy = y + 32, cw = 32, ch = 24, ggap = 3;
      let maxCell = 1;
      (pl.grid || []).forEach(row => row.forEach(v => { if (v > maxCell) maxCell = v; }));
      (pl.grid || []).forEach((row, r) => row.forEach((v, c) => {
        const xx = gx + c * (cw + ggap), yy2 = gy + r * (ch + ggap);
        const a = v ? (0.10 + 0.55 * (v / maxCell)) : 0;
        box(xx, yy2, cw, ch, 5, v ? ('rgba(177,127,56,' + a.toFixed(2) + ')') : C.pale, C.line, 1);
        txtC(String(v || 0), xx + cw / 2, yy2 + 4, v ? 10 : 8.6, v ? C.goldD : C.mute, v ? '700' : '400');
      }));
      const sx = gx + 3 * (cw + ggap) + 16;
      const rows = [
        '落子总数 ' + pl.total + ' 手（黑 ' + pl.black + ' / 白 ' + pl.white + '）',
        '九宫格：上 ' + pl.top + ' · 中 ' + pl.midRow + ' · 下 ' + pl.bottom + '  ｜  左 ' + pl.left + ' · 中 ' + pl.midCol + ' · 右 ' + pl.right,
        '密集区域：横向' + (pl.whereX || '—') + ' · 纵向' + (pl.whereY || '—'),
        '上下左右相邻 ' + pl.adjacent + ' 处 · 最长同色连线 ' + pl.longestSameLine + ' 子'
      ];
      rows.forEach((ln, i) => { txt(ln, sx, y + 34 + i * 17, 8.8, i === 2 ? C.ink : C.sub, i === 2 ? '600' : '400'); });
      y += 118;
    } else {
      room(32);
      txt('落点分布：衍生分析不可用', M, y, 9, C.mute);
      y += 18;
    }
    y += 10;

    /* ---------- 06 攻防画像 ---------- */
    if (y + 240 > PH - M) { newPage(); pageTop('五子棋复盘报告  ·  ' + blackName + ' vs ' + whiteName, (d.ruleName || '') + '  ·  ' + d.dateStr); }
    secBar('06', '攻防画像', '棋风倾向 · 威胁链 · 封堵 / 反先 / 漏防');
    const styleCard = (sd, yy2) => {
      const st = (ext.style && ext.style[sd]) || null;
      const nm = sd === 'B' ? '黑方' : '白方';
      const H = 86;
      box(M, yy2, CW, H, 9, sd === 'B' ? C.white : C.soft, C.line, 1);
      box(M, yy2, 4, H, 2, sd === 'B' ? C.black : C.gold, null);
      ctx.fillStyle = sd === 'B' ? C.black : '#e4e0d6'; ctx.strokeStyle = '#c8c1b3'; ctx.lineWidth = 1;
      ctx.beginPath(); ctx.arc(M + 22, yy2 + 19, 5, 0, Math.PI * 2); ctx.fill(); ctx.stroke();
      txt(nm, M + 34, yy2 + 10, 10, C.ink, '700');
      if (!st) {
        txt('样本不足，暂不判断棋风。', M + 34, yy2 + 30, 8.6, C.mute);
        return;
      }
      const label = st.styleLabel || st.style || '—';
      pill(label, M + 78, yy2 + 9, 20, 8.6, C.goldD, '#f1e4ca', '#e4d0ac');
      ctx.font = '8.5px ' + PDF_FONT;
      const l1 = pdfWrap(ctx, st.chainText || st.summary || '', CW - 36).slice(0, 1);
      txt(l1[0] || '', M + 14, yy2 + 36, 8.5, C.ink);
      const cn = st.counts || {};
      const l2 = '棋形：活二 ' + (cn.openTwo || 0) + ' · 活三 ' + (cn.openThree || 0) + ' · 冲四 ' + (cn.four || 0) + ' · 活四 ' + (cn.openFour || 0) + ' · 成五 ' + (cn.five || 0);
      const op = st.defense || st.opponentThreats || { threats: 0, blocked: 0, counter: 0, leak: 0 };
      const opTotal = (op.threats !== undefined ? op.threats : (op.total || 0));
      const l3 = '对手显著威胁 ' + opTotal + ' 次 → 及时封堵 ' + (op.blocked || 0) + ' · 反先 ' + (op.counter || 0) + ' · 未及时封堵 ' + (op.leak || 0);
      txt(l2, M + 14, yy2 + 52, 8.3, C.sub);
      txt(l3, M + 14, yy2 + 67, 8.3, C.sub);
    };
    styleCard('B', y);
    y += 92;
    styleCard('W', y);
    y += 96;
    room(40);
    para('口径：每手落子后按形成的最高棋形计一次（成五 > 活四 > 冲四 > 活三 > 活二）；显著威胁指活三 / 冲四 / 活四 / 成五。封堵 = 占住对手活三的活四形成点、唯一成五点或直接成五；反先 = 自己形成冲四 / 活四；其余记为未及时封堵，未及时封堵 ≠ 必败。黑方在禁手规则下已排除三三 / 四四 / 长连禁手点。', M, CW, { size: 8.2, color: C.mute, lh: 12.4 });
    y += 4;

    /* ---------- 07 杀法机会 ---------- */
    if (y + 220 > PH - M) { newPage(); pageTop('五子棋复盘报告  ·  ' + blackName + ' vs ' + whiteName, (d.ruleName || '') + '  ·  ' + d.dateStr); }
    secBar('07', '杀法机会', 'VCF 深度 8 · VCT 深度 4 · 有限搜索，不构成绝对结论');
    const vv = ext.vcfVct || null;
    const vcfText = (v, name, depth) => {
      if (!v) return name + '：—';
      if (v.found) return name + '：检出，首手 ' + (v.first || '—') + '（进攻方 ' + (v.attackerPlies || 0) + ' 手成杀）';
      return name + '：未检出' + (v.truncated ? '（达到搜索上限，不排除存在杀棋）' : '（深度 ' + depth + ' 内未发现）');
    };
    const vctLine = (v, vcf) => {
      if (vcf && vcf.found) return 'VCT：已由 VCF 覆盖，无需重复搜索';
      if (!v) return 'VCT：—';
      if (v.found) return 'VCT：检出，首手 ' + (v.first || '—') + '（进攻方 ' + (v.attackerPlies || 0) + ' 手成杀）';
      return 'VCT：未检出' + (v.truncated ? '（达到搜索上限，不排除存在杀棋）' : '（深度 4 内未发现）');
    };
    const vvCards = vv ? [vv.mid, vv.end].filter(Boolean) : [];
    if (!vvCards.length) {
      box(M, y, CW, 40, 8, C.soft, C.line, 1);
      txt('杀法机会：当前规则或局面不支持衍生搜索。', M + 12, y + 13, 8.8, C.sub);
      y += 48;
    } else {
      vvCards.forEach(card => {
        room(102);
        box(M, y, CW, 94, 9, C.white, C.line, 1);
        const vcf = card.vcf || {}, vct = card.vct || {};
        const anyFound = !!vcf.found || !!vct.found;
        txt(card.label + ' · ' + card.title, M + 14, y + 11, 9.6, C.ink, '700');
        const stTxt = anyFound ? '检出杀法' : ((vcf.truncated || vct.truncated) ? '未检出（搜索受限）' : '未检出');
        pill(stTxt, M + CW - pillW(stTxt, 20, 8.4) - 12, y + 9, 20, 8.4, anyFound ? C.green : C.goldD, anyFound ? '#e8f4ee' : '#f1e4ca', null);
        let ly = y + 32;
        txt(vcfText(vcf, 'VCF', 8), M + 14, ly, 8.8, vcf.found ? C.green : C.sub, vcf.found ? '700' : '400');
        if (vcf.found && vcf.line && vcf.line.length) {
          ctx.font = '8.4px ' + PDF_FONT;
          const ll = pdfWrap(ctx, '线路：' + vcf.line.slice(0, 12).join(' → '), CW - 28).slice(0, 1);
          txt(ll[0] || '', M + 14, ly + 14, 8.4, C.ink);
          ly += 14;
        }
        ly += 15;
        txt(vctLine(vct, vcf), M + 14, ly, 8.8, vct.found ? C.green : C.sub, vct.found ? '700' : '400');
        if (vct.found && vct.line && vct.line.length && !vcf.found) {
          ctx.font = '8.4px ' + PDF_FONT;
          const vl = pdfWrap(ctx, '线路：' + vct.line.slice(0, 12).join(' → '), CW - 28).slice(0, 1);
          txt(vl[0] || '', M + 14, ly + 14, 8.4, C.ink);
        }
        y += 100;
      });
    }
    room(54);
    para('说明：中盘关键局面取中盘阶段胜率损失最大一手落子前，终局前局面取终局手落子前。VCF 只搜连续冲四 / 活四 / 双四，深度 8；VCT 允许活三 / 冲四 / 活四 / 成五，深度 4，并枚举全部活四形成点与反先冲四。搜索均带节点与时间上限；未检出且标注「达到搜索上限」仅表示有限搜索未覆盖完，不代表确定无杀。「未及时封堵」是威胁链统计口径，不等于必败。', M, CW, { size: 8.2, color: C.mute, lh: 12.4 });
    y += 6;

    /* ---------- 逐手明细（表头跨页重复） ---------- */
    if (y + 240 > PH - M - 18) {
      newPage();
      pageTop('五子棋复盘报告  ·  逐手明细', (d.ruleName || '') + '  ·  ' + repTotal + ' 手');
    }
    secBar('08', '逐手明细', 'v20 评级口径 · 每手可追溯');
    const legendKeys = ['excellent', 'great', 'good', 'imprecise', 'mistake', 'blunder'];
    let lx = M;
    legendKeys.forEach(k => {
      const gm = gradeOf(k);
      box(lx, y + 1, 8, 8, 2, gm.bg, gm.fg, 1);
      txt(gm.label, lx + 12, y - 1, 8.3, C.sub);
      lx += 12 + pillW(gm.label, 14, 8.3) + 8;
    });
    txt('略 = 不计分（定式/强制/死水/短杀/和棋）', lx + 4, y - 1, 8.3, C.mute);
    y += 18;

    const cols = [
      { key: 'ply', label: '手', w: 30, align: 'center' },
      { key: 'side', label: '方', w: 24, align: 'center' },
      { key: 'point', label: '坐标', w: 42, align: 'center' },
      { key: 'grade', label: '评级', w: 50, align: 'center' },
      { key: 'loss', label: '损失', w: 42, align: 'center' },
      { key: 'win', label: '胜率(黑) 前→后', w: 92, align: 'center' },
      { key: 'note', label: '说明 / 推荐变化', w: 0, align: 'left' }
    ];
    cols[cols.length - 1].w = CW - cols.slice(0, -1).reduce((s, c2) => s + c2.w, 0);
    let tableY = y;
    const tableHead = () => {
      box(M, tableY, CW, 26, 0, '#f1eadc', C.line, 1);
      let hx = M;
      cols.forEach(c2 => {
        if (c2.align === 'center') txt(c2.label, hx + c2.w / 2, tableY + 8, 8.6, C.goldD, { align: 'center', weight: '600' });
        else txt(c2.label, hx + 8, tableY + 8, 8.6, C.goldD, '600');
        hx += c2.w;
      });
      tableY += 26;
    };
    const tableNewPage = () => {
      newPage();
      pageTop('五子棋复盘报告  ·  逐手明细', (d.ruleName || '') + '  ·  ' + repTotal + ' 手');
      tableY = y;
      tableHead();
    };
    tableHead();
    let curPhaseKey = null, rowNo = 0;
    (d.tableRows || []).forEach(row => {
      if (row.phase !== curPhaseKey) {
        curPhaseKey = row.phase;
        if (tableY + 22 > PH - M - 16) tableNewPage();
        box(M, tableY, CW, 22, 3, '#f7f1e6', null);
        box(M, tableY, 3, 22, 1.5, C.gold, null);
        txt((phaseName[row.phase] || '中盘') + '  ·  ' + (phaseRange[row.phase] || ''), M + 10, tableY + 5, 8.8, C.goldD, '700');
        tableY += 27;
      }
      ctx.font = '8.6px ' + PDF_FONT;
      const noteLines = pdfWrap(ctx, row.note || '—', cols[6].w - 16).slice(0, 2);
      const rowH = Math.max(21, noteLines.length * 11.5 + 8);
      if (tableY + rowH > PH - M - 18) tableNewPage();
      if (!row.muted && rowNo % 2 === 0) box(M, tableY, CW, rowH, 0, C.pale, null);
      ctx.strokeStyle = '#eee9df'; ctx.lineWidth = 0.7;
      ctx.beginPath(); ctx.moveTo(M, tableY + rowH); ctx.lineTo(M + CW, tableY + rowH); ctx.stroke();
      let cx = M;
      const txtCx = (s, colIdx, size, color, weight) => {
        txt(s, cx + cols[colIdx].w / 2, tableY + (rowH - size) / 2 - 0.5, size, color, { align: 'center', weight: weight });
        cx += cols[colIdx].w;
      };
      txtCx(row.ply, 0, 8.8, row.muted ? C.mute : C.ink, row.muted ? '400' : '500');
      txtCx(row.side === 'B' ? '●' : '○', 1, 9.2, row.side === 'B' ? C.black : C.sub, '400');
      txtCx(row.point, 2, 9, row.muted ? C.mute : C.ink, '600');
      const gm = gradeOf(row.gradeKey);
      const gl = row.gradeLabel || '—';
      if (row.noScore || row.muted) {
        txtCx(gl, 3, 8.4, C.mute, '400');
      } else {
        const pw = Math.min(cols[3].w - 8, pillW(gl, 17, 8));
        const px = cx + (cols[3].w - pw) / 2, py = tableY + (rowH - 17) / 2;
        box(px, py, pw, 17, 8.5, gm.bg, null);
        txtC(gl, px + pw / 2, py + 3.5, 8, gm.fg, '600');
        cx += cols[3].w;
      }
      txtCx(row.loss === null || row.loss === undefined ? '—' : fmtPct(row.loss), 4, 8.6, row.muted ? C.mute : C.sub, '500');
      const winStr = fmtPct(row.before) + ' → ' + fmtPct(row.after);
      txtCx(winStr, 5, 8.4, row.muted ? C.mute : C.ink, '500');
      noteLines.forEach((ln, k) => txt(ln, cx + 8, tableY + 5 + k * 11.5, 8.4, row.muted ? C.mute : C.sub));
      tableY += rowH;
      rowNo++;
    });
    y = tableY + 10;
    if (y + 20 < PH - M) {
      txtR('共 ' + repTotal + ' 手  ·  有效手 ' + repA.nValid + '  ·  计入统计 ' + repA.nCore, M + CW, y, 8.5, C.mute);
      y += 16;
    }

    /* ---------- 评级口径说明 ---------- */
    if (y + 300 > PH - M) {
      newPage();
      pageTop('五子棋复盘报告  ·  评级口径说明', 'v20  ·  单局近似');
    }
    secBar('09', '评级口径说明', 'v20 · Rapfi 0.44.1');
    const hlBullets = [
      '开局前 5 手定式直接摆出、不计分；第 6 手起正常评估，并计入开局阶段。',
      '出现 M5 / -M5 及更短手数的必胜/必败，以及 60 手后贴近 50% 的均势和棋手数，均完全不计分。',
      '好手率只统计极佳 + 优秀；损失 0–3 个百分点即可进入优秀，不再因候选排名第 2–5 被压成良好。'
    ];
    room(86);
    box(M, y, CW, 78, 10, C.cream, C.line, 1);
    hlBullets.forEach((s2, i) => {
      txt('•', M + 12, y + 12 + i * 21, 10, C.gold, '700');
      txt(s2, M + 26, y + 12 + i * 21, 9, C.ink, '400');
    });
    y += 88;
    txt('完整口径', M, y, 10.8, C.ink, '700'); y += 18;
    para(d.note, M, CW, { size: 9.1, color: C.sub, lh: 14.2 });
    return finalize();
  }

  function exportInsightPDF() {
    const a = analyzeInsight();
    if (!a || !insightMoves.length) { toast('请先完成分析，再导出报告'); return; }
    const ruleName = G.RULE_MAP[insightRuleKey] ? G.RULE_MAP[insightRuleKey].name : insightRuleKey;
    const code = insightMoves.map(mv => G.coord(mv.x, mv.y)).join('');
    const now = new Date();
    const pad = v => String(v).padStart(2, '0');
    const dateStr = now.getFullYear() + '-' + pad(now.getMonth() + 1) + '-' + pad(now.getDate()) + ' ' + pad(now.getHours()) + ':' + pad(now.getMinutes());
    const stamp = now.getFullYear() + pad(now.getMonth() + 1) + pad(now.getDate()) + '_' + pad(now.getHours()) + pad(now.getMinutes());
    toast('正在生成 PDF…');

    // 终局棋盘 PNG：离屏 canvas 固定 560px，复用 drawBoard 保证样式一致
    let boardImg = '';
    try {
      const c = document.createElement('canvas');
      c.style.width = '560px'; c.style.height = '560px';
      const fake = insightFakeState(insightMoves.length);
      c.style.position = 'fixed'; c.style.left = '-10000px'; c.style.top = '0';
      document.body.appendChild(c);
      drawBoard(c, fake, { insight: true, numbers: true });
      boardImg = c.toDataURL('image/png');
      document.body.removeChild(c);
    } catch (e) { boardImg = ''; }

    // 胜率曲线 PNG：直接取当前分析页已绘制的 canvas
    let curveImg = '';
    try {
      const cv = $('#insight-curve');
      if (cv && cv.width && cv.height) curveImg = cv.toDataURL('image/png');
    } catch (e) { curveImg = ''; }

    const gradeLabel = k => INSIGHT_GRADES[k] ? INSIGHT_GRADES[k].label : '—';
    const sideRows = (side, name) => {
      const s = side === 'B' ? a.B : a.W;
      const est = estimateGameRating(s);
      if (!s.n) return [{ section: true, span: true, cells: [name + '：暂无有效手数'] }];
      const rows = [];
      const estText = !est ? '　等级分数据不足（有效手 <' + COMBINED_MIN_HANDS + '）'
        : est.provisional ? ('　估计等级分 R ' + est.lo + '–' + est.hi + '（' + COMBINED_MIN_HANDS + '–' + (COMBINED_FULL_HANDS - 1) + ' 手，仅区间）')
        : ('　估计等级分 ≈ ' + est.R + ' ±' + Math.max(est.R - est.lo, est.hi - est.R) + '（' + (est.R >= 3000 ? 'AI / 半神' : est.band.name) + '）');
      rows.push({ section: true, span: true, cells: [name + estText] });
      rows.push({ cells: [
        '好手率 ' + Math.round(s.goodRate * 100) + '%',
        '有效手 ' + s.nCore + ' 手（可评级 ' + s.nEval + '）',
        'ASL ' + s.ASL.toFixed(3),
        'ASL_w ' + s.ASLw.toFixed(3)
      ] });
      rows.push({ cells: [
        'P90 ' + s.P90.toFixed(2),
        '败着/百手 ' + s.blunderPer100.toFixed(1),
        '漏防 ' + s.missDefense,
        '错杀 ' + s.missedWin
      ] });
      rows.push({ cells: [
        '一选命中 ' + s.keyHit + '/' + s.keyTotal + '（' + Math.round(s.keyRate * 100) + '%）',
        '强制/成五 ' + (a.forcedCount || 0) + ' 手（不计分）',
        '局末死水 ' + (a.deadCount || 0) + ' 手（不计分）',
        '战术 ' + Math.round(s.tacticRate * 100) + '%'
      ] });
      if (est && !est.provisional) rows.push({ span: true, cells: ['画像：' + est.band.desc + ' · 风格：' + est.style + '（单局近似，锚定 RenjuNet WHR 分段）'] });
      // B2 修复：六档合计必须等于「有效手」。只统计 counted 的有效手，
      // 与页面评估卡的 s.gradeDist 同源；定式/强制/死水/终局后手数在明细里显示「略」且不进分布。
      // 逐手明细行对 !counted 手已渲染为「略 + 不计分」，两处口径一致。
      const shownDist = { excellent: 0, great: 0, good: 0, imprecise: 0, mistake: 0, blunder: 0 };
      a.moves.filter(m => m.side === side && m.counted).forEach(m => { if (shownDist[m.key] !== undefined) shownDist[m.key]++; });
      const shownSum = GRADE_KEYS.reduce((n, k) => n + shownDist[k], 0);
      rows.push({ span: true, cells: ['六档分布（有效手同源）：' + GRADE_KEYS.map(k => gradeLabel(k) + ' ' + shownDist[k]).join(' · ') + ' · 合计 ' + shownSum + ' = 有效手 ' + s.nCore] });
      // v17：分阶段评分与综合评分同时列出，PDF 与页面评估卡同一数据源。
      rows.push({ section: true, span: true, cells: ['分阶段评估（开局前 15 手 / 中盘 16 手起 / 尾盘 胜负已定或死水起）'] });
      PHASE_KEYS.forEach(ph => {
        const ps = s.phases && s.phases[ph];
        const pe = estimatePhaseRating(ps);
        const val = !pe ? ('—（' + (ps ? ps.nEval : 0) + ' 手）')
          : pe.provisional ? ('R ' + pe.lo + '–' + pe.hi + '（' + ps.nEval + ' 手，区间）')
          : ('≈ ' + pe.R + ' ±' + Math.max(pe.R - pe.lo, pe.hi - pe.R) + '（' + ps.nEval + ' 手）');
        rows.push({ cells: [PHASE_META[ph].name, val,
          'ASL_w ' + (ps ? ps.ASLw.toFixed(3) : '—'), '一选 ' + (ps ? Math.round(ps.keyRate * 100) + '%' : '—')] });
      });
      return rows;
    };

    // B8 修复：m.wAfterBest / m.wAfterPlayed 是落子方视角，页面逐手列表用 insightDisplayWin 的黑方视角，
    // 同一手会出现「页面 95% / PDF 9%」。这里统一翻成黑方视角（非杀棋局面等价于 row.blackWin，
    // 杀棋局面 effWin 已饱和到 0/1，取反后与页面钉死的 100%/0% 一致），PDF 与页面逐字同源。
    const blackView = (v, side) => (v === null || v === undefined) ? null : (side === 'W' ? 1 - v : v);
    const pct = v => (v === null || v === undefined) ? '—' : Math.round(v * 100) + '%';
    const tableRows = a.moves.map(m => {
      const g = m.key ? INSIGHT_GRADES[m.key] : null;
      const counted = m.counted;
      const noScore = !counted && (m.deadWater || m.flat || m.forced || m.trivialWin || m.terminal || m.postTerminal || m.shortMate || m.lateDraw || m.inBook);
      const color = m.side === 'B' ? '●' : '○';
      let reason = '';
      if (m.note) reason += m.note;
      if (m.rank > 1 && m.rank < 99) reason += (reason ? ' · ' : '') + '第 ' + m.rank + ' 选';
      if (!counted) reason += (reason ? ' · ' : '') + '不计统计' + (m.countReason ? '（' + m.countReason + '）' : '');
      if (m.bestLine && m.bestLine.length) reason += (reason ? ' · ' : '') + '一选 ' + m.bestLine.slice(0, 5).join('→');
      const beforeB = blackView(m.wAfterBest, m.side), afterB = blackView(m.wAfterPlayed, m.side);
      return {
        muted: !counted,
        phase: m.phase || 'main', side: m.side, ply: m.moveNo, point: String(m.point),
        gradeKey: m.key || 'good', gradeLabel: noScore ? '略' : (g ? g.label : '—'), noScore: noScore,
        loss: (m.L === null || m.L === undefined) ? null : m.L,
        before: (beforeB === null || beforeB === undefined) ? null : beforeB,
        after: (afterB === null || afterB === undefined) ? null : afterB,
        note: reason || (m.bestLine && m.bestLine.length ? '推荐 ' + m.bestLine.slice(0, 5).join('→') : '—'),
        cells: [
          String(m.moveNo), color, String(m.point),
          noScore ? '略' : (g ? g.label : '—'),
          m.L === null || m.L === undefined ? '—' : m.L.toFixed(3),
          pct(beforeB),
          pct(afterB),
          reason || (m.bestLine && m.bestLine.length ? '推荐 ' + m.bestLine.slice(0, 5).join('→') : '')
        ],
        color: [null, null, null, g ? g.color : null, null, null, null, null]
      };
    });

    const makeBrief = (side) => {
      const s2 = side === 'B' ? a.B : a.W;
      const est2 = estimateGameRating(s2);
      const phases = {};
      PHASE_KEYS.forEach(ph => {
        const ps = s2.phases && s2.phases[ph];
        const pe = estimatePhaseRating(ps);
        phases[ph] = {
          n: ps ? ps.nEval : 0, aslw: ps && typeof ps.ASLw === 'number' ? ps.ASLw : null,
          keyHit: ps ? (ps.keyHit || 0) : 0, keyTotal: ps ? (ps.keyTotal || 0) : 0,
          keyRate: ps && typeof ps.keyRate === 'number' ? ps.keyRate : null,
          R: pe && pe.R !== null && pe.R !== undefined ? pe.R : null,
          provisional: pe ? !!pe.provisional : true, lo: pe ? pe.lo : null, hi: pe ? pe.hi : null
        };
      });
      return {
        n: s2.nCore, goodRate: s2.goodRate, aslw: s2.ASLw, keyRate: s2.keyRate,
        keyHit: s2.keyHit, keyTotal: s2.keyTotal, missDefense: s2.missDefense, missedWin: s2.missedWin,
        est: est2 ? { R: est2.R, provisional: !!est2.provisional, lo: est2.lo, hi: est2.hi,
          band: est2.band ? est2.band.name : '', style: est2.style || '' } : null,
        phases: phases
      };
    };
    const brief = { B: makeBrief('B'), W: makeBrief('W') };

    const note = '评级口径 v20 · 主候选同源修正：一选与实战胜率优先取「落子前同一轮 YXNBEST 多候选」，实战手在候选内时直接取该候选胜率，避免下一局面独立搜索翻转胜率（旧版会把引擎推荐手自己判成 100% 损失）；跌出候选才回退到落子后独立评估。时间档每手用满设定预算再取最深结果，纯节点档仍以节点算完为准；已删除「判出胜负后自动切 150ms/30K 节点」的降档，后盘同样按完整预算搜索；节点/速度改读引擎全局 TOTALNODES/TOTALTIME/SPEED，不再误取单个候选子树的局部节点。连珠开局前 5 手定式直接摆出且不计分，第 5 手后局面仍会评估，使第 6 手起正常计入开局评分。v20 取消「多解一选」剔除：均势局面命中引擎一选同样计分并保留在统计分母中，不再把 49%→49%、零损失的一选手标成「略」。评级以实际胜率损失为主：损失 0–3 个百分点进优秀（唯一解且接近零损失为极佳），4–8 个百分点为良好，不再因候选排名第 2–5 把零损失着法压成良好，也不让 12% 级别的实际损失借排名兜底成良好；「良好 / 本手」单列不计入好手率。挡冲4唯一防守点、成五点、局末死水全部完全不计分——从好手率、一选命中率、ASL 的所有分母中剔除，既不加分也不减分，不再因为「被迫下对 / 胜负已定的填子」而拉高或拉低评分。盘末死水从终局往前倒推，只有延续到收官的连续 5 手以上惰性才剔除、不设手数上限（20 手死水全剔）。L = 一选胜率 − 实战胜率并扣除 4% 搜索噪声地板；六档先按禁手 / 漏防 / 错杀 / 送胜事件短路。v18 沿用三阶段：开局前 15 手、中盘第 16 手起至尾盘、尾盘自一方必胜或死水必和起至结束；分别评分后等权综合（20% / 50% / 30%）。Rapfi 吊打人类，世界顶尖一选命中率也仅 40%–55%，好手率不会接近 100%。单局等级分 = 3200 − 3200 × ASL_w^0.55 - 100；一选命中率闸门：≥60% 不封顶，50% 封顶 3000，40% 封顶 2900，30% 封顶 2700，20% 封顶 2450，12% 封顶 2200，其余封顶 1950；漏防每手 -40、错杀每手 -20、合计最多 -150；最终下限 1000、上限 3200。单阶段 ≥3 手给区间、≥5 手给点估计；综合 ≥3 手给区间、≥12 手给点估计。尾盘执行手重新纳入评估，只有规则终局（五连/禁手）之后的手数不计分；尾盘死水段无判断力信息仍不计分。v19 新增：出现 M5 / -M5 及更短手数的必胜/必败手数完全不计分；整局超过 60 手且最终和棋时，第 60 手之后胜率始终贴近 50%（±6%）的均势手数完全不计分。≥3000 评为 AI / 半神；锚定 RenjuNet WHR 公开分段，为单局近似，非官方标准。';

    const gradeLabels = {};
    GRADE_KEYS.forEach(k => { gradeLabels[k] = INSIGHT_GRADES[k].label; });
    pdfBuildReport({ ruleName, dateStr, code, boardImg, curveImg, a, gradeLabels, terminal: insightTerminal, gameMeta: insightGameMeta, sides: [sideRows('B', '黑方'), sideRows('W', '白方')], tableRows, note, brief })
      .then(blob => {
        pdfDownloadBlob(blob, '棋局复盘报告_' + stamp + '.pdf');
        toast('PDF 已生成并开始下载');
      })
      .catch(err => { toast('PDF 生成失败：' + (err && err.message ? err.message : err)); });
  }

  // 个人深度分析库：导出整库的集成深度分析报告。
  async function exportDeepLibraryPDF(lib, family, result) {
    if (!lib) { toast('请先建立深度分析库'); return; }
    const now = new Date();
    const pad = v => String(v).padStart(2, '0');
    const dateStr = now.getFullYear() + '-' + pad(now.getMonth() + 1) + '-' + pad(now.getDate()) + ' ' + pad(now.getHours()) + ':' + pad(now.getMinutes());
    const stamp = now.getFullYear() + pad(now.getMonth() + 1) + pad(now.getDate()) + '_' + pad(now.getHours()) + pad(now.getMinutes());
    toast('正在生成深度分析库 PDF…');
    const note = '个人深度分析库由用户自行建立、命名并手动导入已分析棋局；同一库内按棋谱代码去重，不同库互不混用。' +
      '集成分析把库内全部可评级逐手按 v15 判据重新合并统计：开局/中盘/残局固定 20%/50%/30% 等权，' +
      '好手率只统计「极佳+优秀」，强制手/成五/局末死水全部从分母剔除；区间由手数与局间波动共同决定，' +
      '离群局（ASL_w 偏离中位数超过 2.5 倍 MAD）自动剔除；同一侧至少 ' + DEEP_MIN_GAMES + ' 局才输出结论，取较弱一侧作为保守结论。' +
      'R = 3200 − 3200 × ASL_w^0.55 - 100，锚定 RenjuNet WHR 分段，为引擎近似评估，非官方标准。样本仅存本机浏览器并按登录用户隔离。';
    try {
      const blob = await pdfBuildReport({
        library: { name: lib.name, games: lib.games || [], createdAt: lib.createdAt },
        result: result || deepScoreLibrary(family, lib), famName: deepFamilyName(family),
        dateStr: dateStr, note: note
      });
      const safeName = String(lib.name).replace(/[\\/:*?"<>|]/g, '_').slice(0, 24);
      pdfDownloadBlob(blob, '深度分析库_' + safeName + '_' + stamp + '.pdf');
      toast('深度分析库 PDF 已生成并开始下载');
    } catch (err) {
      toast('PDF 生成失败：' + (err && err.message ? err.message : err));
    }
  }

  // 胜率轨迹：固定「黑方视角」，画黑、白两条互补曲线，不再随轮到方逐手翻转。
  // 黑方线在上=黑优，白方线在上=白优；两条线始终互补相加为 100%，一眼可读。
  function insightDrawCurve() {
    const canvas = $('#insight-curve'); if (!canvas) return;
    // 视图隐藏时 clientWidth=0，若此时绘制会按 320px 画完再被拉伸压扁；
    // 隐藏时只做标记，等 showView 后重绘，保证曲线始终按真实宽度绘制。
    if (!canvas.clientWidth || !canvas.offsetParent) { insightCurveDirty = true; return; }
    insightCurveDirty = false;
    const dpr = window.devicePixelRatio || 1;
    const w = canvas.clientWidth, h = canvas.clientHeight || 220;
    canvas.width = w * dpr; canvas.height = h * dpr;
    const ctx = canvas.getContext('2d'); ctx.scale(dpr, dpr);
    ctx.clearRect(0, 0, w, h);
    // 绘图区四边留足内边距：纵轴百分比、图例、端点、转折点标注全部落在卡片内，
    // 不让曲线的两端或标注顶到/越出卡片边框（用户反馈「两端限制在板块以内」）。
    const pad = { l: 40, r: 18, t: 18, b: 24 };
    const cw = Math.max(1, w - pad.l - pad.r), ch = Math.max(1, h - pad.t - pad.b);
    const clampX = x => Math.max(pad.l, Math.min(pad.l + cw, x));
    const clampY = y => Math.max(pad.t, Math.min(pad.t + ch, y));
    // 深色手机主题用亮色曲线/图例；桌面浅色主题保持原墨色。
    const darkUI = document.documentElement.classList.contains('is-mobile');
    const C = darkUI
      ? { grid: '#2c3a42', label: '#8fa0aa', black: '#e8eef1', white: '#e3b26a',
          fill: 'rgba(232,238,241,.16)', outline: '#0f1418', empty: '#7f9099' }
      : { grid: '#e4dfd4', label: '#8c8b84', black: '#22272e', white: '#b7b2a8',
          fill: 'rgba(34,39,46,.16)', outline: '#fff', empty: '#b9b5ab' };
    // 固定黑方视角，展示引擎绝对胜率（杀棋钉死 100%/0%）；评级同样用原始引擎胜率。
    // v19：终局、终局后、定式占位、未分析行都不参与曲线；过去只过滤胜率为空，
    // 主线程认定的 postTerminal 仍被画进去，禁手后的非法引擎值污染走势。
    // v319：曲线与明细/转折点/表格同源（analyzeInsight 的 wAfterPlayed 换黑方视角）。
    // 旧曲线画的是下一局面独立搜索的 row.blackWin，与评级用的同轮候选值有 5–15pp 级偏差，
    // 导致 PDF 里曲线尖刺、转折手与表格对不上；未生成分析对象时再回退旧行值。
    const _anPlot = analyzeInsight();
    const plotRows = insightRows
      .map((r, i) => {
        const m = _anPlot && _anPlot.moves && _anPlot.moves[i];
        let bw = null;
        if (m) {
          if (!m.evalMissing && !m.opening && !m.terminal && !m.postTerminal &&
              typeof m.wAfterPlayed === 'number' && isFinite(m.wAfterPlayed)) {
            bw = (m.side === 'W') ? 1 - m.wAfterPlayed : m.wAfterPlayed;
          }
        } else if (r) {
          bw = insightDisplayWin(r);
        }
        return { ply: i + 1, row: r, blackWin: bw };
      })
      .filter(r => r.blackWin !== null && r.row && !r.row.opening && !r.row.terminal && !r.row.postTerminal);
    if (!plotRows.length) {
      ctx.strokeStyle = C.grid; ctx.lineWidth = 1; ctx.setLineDash([4, 4]);
      ctx.beginPath(); ctx.moveTo(pad.l, pad.t + ch / 2); ctx.lineTo(pad.l + cw, pad.t + ch / 2); ctx.stroke(); ctx.setLineDash([]);
      ctx.fillStyle = C.empty;
      ctx.fillText(insightSkipOpening ? '前 5 手为开局，暂不生成曲线' : '分析后生成曲线',
        Math.max(pad.l, pad.l + cw / 2 - 58), pad.t + ch / 2 + 22);
      return;
    }
    // 自适应纵轴：把全部数据的范围（并强制包含 50% 均势线）映射到画布全高。
    // 固定 0–100 会让「黑方全程 96%–100% 必胜」这种曲线挤成贴顶直线、中段全空；
    // 按数据范围放大后曲线饱满可读，左右角标注真实上下界，绝不篡改绝对胜率数值。
    // 关键：白线 = 1 - blackWin，与黑线严格镜像。纵轴必须同时容纳黑线和白线的值，
    // 否则当黑方单侧占优（如 50%→94%）时纵轴只取 [0.5,0.94]，白线 [0.06,0.5]
    // 全部越出下界被 clamp 压平到图底，看起来「黑白曲线不对称」。
    // 取 lo=min(黑, 1-黑)、hi=max(黑, 1-黑) 后 vLo+vHi 恒为 1，50% 线正好居中，两条线严格镜像。
    const wins = plotRows.map(r => r.blackWin);
    let lo = Math.min.apply(null, wins.map(w => Math.min(w, 1 - w)));
    let hi = Math.max.apply(null, wins.map(w => Math.max(w, 1 - w)));
    lo = Math.min(lo, 0.5); hi = Math.max(hi, 0.5);
    const spanRaw = hi - lo;
    // 上下各留 6% 余量，避免曲线贴边；最小跨度 0.2 防止噪声被过度放大。
    const padV = Math.max(0.03, Math.min(0.06, spanRaw * 0.12));
    let vLo = Math.max(0, lo - padV), vHi = Math.min(1, hi + padV);
    if (vHi - vLo < 0.2) { const mid = (vLo + vHi) / 2; vLo = Math.max(0, mid - 0.1); vHi = Math.min(1, mid + 0.1); }
    const span = vHi - vLo || 1;
    const Y = w => pad.t + (vHi - w) / span * ch;

    // 50% 基准线（位置随自适应刻度移动）
    if (0.5 >= vLo && 0.5 <= vHi) {
      const y50 = Y(0.5);
      ctx.strokeStyle = C.grid; ctx.lineWidth = 1; ctx.setLineDash([4, 4]);
      ctx.beginPath(); ctx.moveTo(pad.l, y50); ctx.lineTo(pad.l + cw, y50); ctx.stroke();
      ctx.setLineDash([]);
      ctx.fillStyle = C.label; ctx.font = '9px system-ui';
      ctx.fillText('50%', 4, Math.max(pad.t + 9, y50 - 3));
    }
    // 纵轴真实上下界标注，提示当前为放大刻度
    ctx.fillStyle = C.label; ctx.font = '9px system-ui';
    ctx.fillText(Math.round(vHi * 100) + '%', 4, pad.t + 8);
    ctx.fillText(Math.round(vLo * 100) + '%', 4, pad.t + ch - 2);

    const X = i => clampX(pad.l + (plotRows.length === 1 ? cw / 2 : i / (plotRows.length - 1) * cw));
    const blackPts = plotRows.map((r, i) => ({ x: X(i), y: clampY(Y(r.blackWin)), ply: r.ply, w: r.blackWin }));
    const whitePts = plotRows.map((r, i) => ({ x: X(i), y: clampY(Y(1 - r.blackWin)), ply: r.ply, w: 1 - r.blackWin }));

    // 黑方线到 50% 基准线之间的淡色填充（黑优区域）
    const yMid = Y(0.5);
    const grad = ctx.createLinearGradient(0, pad.t, 0, pad.t + ch);
    grad.addColorStop(0, C.fill); grad.addColorStop(.5, 'rgba(140,139,132,.03)'); grad.addColorStop(1, 'rgba(255,255,255,0)');
    ctx.beginPath(); ctx.moveTo(blackPts[0].x, yMid);
    blackPts.forEach(p => ctx.lineTo(p.x, p.y)); ctx.lineTo(blackPts[blackPts.length - 1].x, yMid); ctx.closePath();
    ctx.fillStyle = grad; ctx.fill();

    // 白方线（浅色带描边，两种主题下都能看清）
    ctx.beginPath(); whitePts.forEach((p, i) => i ? ctx.lineTo(p.x, p.y) : ctx.moveTo(p.x, p.y));
    ctx.strokeStyle = C.white; ctx.lineWidth = 3; ctx.stroke();
    ctx.strokeStyle = C.outline; ctx.lineWidth = 1; ctx.stroke();
    // 黑方线
    ctx.beginPath(); blackPts.forEach((p, i) => i ? ctx.lineTo(p.x, p.y) : ctx.moveTo(p.x, p.y));
    ctx.strokeStyle = C.black; ctx.lineWidth = 2; ctx.stroke();

    // 转折点标注：黑方胜率相邻变化最大的 3 手，帮用户一眼定位关键手。
    const turns = insightTurnPointSet(analyzeInsight());
    turns.forEach(ply => {
      const p = blackPts.find(q => q.ply === ply);
      if (!p) return;
      const tx = Math.max(pad.l, Math.min(p.x + 6, pad.l + cw - 28));
      const ty = Math.max(pad.t + 10, Math.min(p.y - 6, pad.t + ch - 2));
      ctx.beginPath(); ctx.arc(p.x, p.y, 4.5, 0, Math.PI * 2);
      ctx.fillStyle = C.white; ctx.fill();
      ctx.strokeStyle = C.black; ctx.lineWidth = 1.5; ctx.stroke();
      ctx.font = '10px system-ui'; ctx.fillStyle = C.black;
      ctx.fillText('转' + ply, tx, ty);
    });

    // 当前位置游标：两条线各画一个点
    let cursor = -1;
    if (insightPos > 0) {
      cursor = blackPts.findIndex(p => p.ply === insightPos);
      if (cursor < 0) for (let i = blackPts.length - 1; i >= 0; i--) if (blackPts[i].ply <= insightPos) { cursor = i; break; }
    }
    if (cursor >= 0) {
      [[blackPts[cursor], C.black], [whitePts[cursor], C.white]].forEach(([p, color]) => {
        ctx.beginPath();
        ctx.arc(clampX(p.x), clampY(p.y), 4, 0, Math.PI * 2);
        ctx.fillStyle = color; ctx.fill();
        ctx.strokeStyle = C.outline; ctx.lineWidth = 1.5; ctx.stroke();
      });
    }
  }

  function insightLoadCurrent() {
    if (!game) { toast('当前没有对局'); return; }
    if (!game.moves || !game.moves.length) { toast('当前对局尚未落子'); return; }
    // v19：载入新对局即回到录入态，停掉正在跑的分析并清掉上一盘结果，
    // 避免结果页仍显示旧棋谱的胜率/评级让人误以为是本局。
    if (insightPoolActive) insightPoolTerminate();
    if (insightWorker) insightWorker.postMessage({ cmd: 'halt' });
    insightToken++;
    insightBusy = false; insightPaused = false; insightPausedAt = 0; insightRows = [];
    insightAnalysis = null; insightTerminal = null;
    syncInsightControls();
    $('#insight-work').classList.add('hidden');
    $('#insight-entry').classList.remove('hidden');
    setInsightInput(game.moves.map(m => G.coord(m.x, m.y)).join(''), null);
    fillInsightRules();
    if (INSIGHT_RULE_ID[game.rule] !== undefined) $('#insight-rule').value = game.rule;
    updateInsightRuleHint();
    toast('已载入当前对局棋谱与规则（共 ' + game.moves.length + ' 手），点开始洞察分析本局');
    $('#insight-input').focus();
  }

  /* ================= 学习中心 · v330 学习闭环 =================
     * 每日一题 → 错题本 → AI 教练复盘 → 专项训练 → 棋力曲线，全部在本设备完成：
     *  - qj_learn_history_v1：每局复盘完成后的双方等级分估计（id 由规则/协议/棋谱哈希生成，幂等覆盖，最多 40 局）
     *  - qj_learn_coach_v1  ：最近一局的 AI 教练复盘（失误清单 + 错误归类 + 推荐专项训练）
     *  - qj_learn_view_v1    ：棋力曲线视角（auto / B / W）
     * 数据来源完全复用既有模块：pzLoadProgress / pzDailyPick / pzBookLoad（解题进度与错题本）、
     * analyzeInsight / estimateGameRating / insightRows（洞察逐手评估与评级），不引入第二套口径。
     */
    const LEARN_HISTORY_KEY = 'qj_learn_history_v1';
    const LEARN_COACH_KEY = 'qj_learn_coach_v1';
    const LEARN_VIEW_KEY = 'qj_learn_view_v1';
    const LEARN_HISTORY_MAX = 40;
    const LEARN_COACH_MAX = 6;
    const LEARN_RULE_NAMES = {
      freestyle: '无禁手', oneswap: '一手交换', swap2: 'Swap2', rif: 'RIF',
      yamaguchi: '山口', sosof8: 'SosoF8', taraguchi10: '塔十', forbidden: '有禁手'
    };
    // 失误分类：与 gradeMove / analyzeInsight 的 allowWin / missedWin / key / reason 对齐
    const LEARN_ERR_ORDER = ['miss_defense', 'missed_win', 'gave_win', 'blunder', 'mistake', 'imprecise'];
    const LEARN_ERR_META = {
      miss_defense: { label: '漏防对方杀点', short: '漏防', color: '#c0392b', tip: '落子前先把对手的冲四、活三与做杀点全部算一遍；对方只差一个成五点时必须先挡，再去想自己的进攻。' },
      missed_win: { label: '错失己方必胜', short: '错杀', color: '#d97b2b', tip: '自己出现连续冲四或双杀时不要“见好就收”，先把 VCF / VCT 算到底，确认没有更快的杀法再落子。' },
      gave_win: { label: '亲手交出必胜', short: '送胜', color: '#c0392b', tip: '胜势下先补掉对方的反击四与唯一胜点，再谈扩大优势；优势越大越要给对手留最少的反扑线。' },
      blunder: { label: '胜率大跌（败着）', short: '败着', color: '#c0392b', tip: '对攻局面先算清对方的连续威胁（活三 + 冲四组合）再决定攻守，别用一手慢棋把先手交出去。' },
      mistake: { label: '优势受损（失误）', short: '失误', color: '#d97b2b', tip: '每手落子前问一句：这一手既保住先手、又补强自己了吗？有没有既防又攻的要点？' },
      imprecise: { label: '缓手（不精确）', short: '缓手', color: '#c99a2e', tip: '不急着冲四，把子力落在双方必争的要点上，保持先手和棋形厚度。' }
    };
    // 失误类型 → 专项训练主题（第一项为主训练，其余为辅助）
    const LEARN_ERR_TOPICS = {
      miss_defense: ['vct', 'san'],
      missed_win: ['vcf', 'san'],
      gave_win: ['vct', 'defense'],
      blunder: ['vct', 'defense'],
      mistake: ['point', 'vct'],
      imprecise: ['point', 'san']
    };
    // 专项训练主题：直接复用现有 48 套题库，picks 按「从易到难、未刷完优先」挑题集
    const LEARN_TOPICS = [
      {
        key: 'san', name: '三手胜 · 基础杀棋', icon: '三',
        desc: '从一手詰、三手詰练起，建立“落子先看杀点”的本能',
        picks: ['renju-01', 'renju-02', 'renju-15', 'renju-17', 'renju-08'],
        match: function (s) { return s.category === 'basics' || s.category === 'san'; }
      },
      {
        key: 'vcf', name: 'VCF 连续冲四', icon: '四',
        desc: '每手带四、算清守方唯一防点，一口气冲成五',
        picks: ['vcf-batch-1001', 'renju-20', 'renju-21', 'vcf-batch-2002', 'vcf-material'],
        match: function (s) { return s.category === 'vcf'; }
      },
      {
        key: 'vct', name: 'VCT 连续活三做杀', icon: '攻',
        desc: '四三、活三连攻与做杀，练中盘连续进攻与防杀',
        picks: ['renju-22', 'renju-14', 'renju-18', 'renju-29'],
        match: function (s) { return s.category === 'vct'; }
      },
      {
        key: 'point', name: '要点 · 选点与双杀', icon: '点',
        desc: '找出局面的关键要点与双杀点，练大局观与第一感',
        picks: ['renju-35', 'renju-36', 'renju-44', 'renju-43'],
        match: function (s) { return s.category === 'point'; }
      },
      {
        key: 'defense', name: '防守与残局', icon: '盾',
        desc: '实战残局与综合题，练一子双防和先后手转换',
        picks: ['renju-34', 'renju-11', 'renju-30', 'renju-32'],
        match: function (s) { return s.category === 'other'; }
      }
    ];
    const LEARN_MODE_LABELS = {
      vcf: 'VCF 冲四', answer: 'VCF 冲四', san: '三手胜', vct: 'VCT 连续攻击',
      point: '选点 / 双杀', engine: '实战演算', free: '残局'
    };
    let learnLastCaptureSig = '';
    let learnSaving = false;
  
    function learnRuleName(key) {
      if (LEARN_RULE_NAMES[key]) return LEARN_RULE_NAMES[key];
      try { if (typeof G !== 'undefined' && G.RULE_MAP && G.RULE_MAP[key] && G.RULE_MAP[key].name) return G.RULE_MAP[key].name; } catch (e) {}
      return String(key || '无禁手');
    }
    function learnFamilyName(key) {
      const f = ratingFamilyOf(key);
      try { if (typeof deepFamilyName === 'function') return deepFamilyName(f); } catch (e) {}
      return f === 'renju' ? '连珠（有禁手）' : (f === 'swap' ? '交换规则' : '无禁手');
    }
    function learnHash(str) {
      let h = 2166136261;
      str = String(str || '');
      for (let i = 0; i < str.length; i++) { h ^= str.charCodeAt(i); h = Math.imul(h, 16777619); }
      return (h >>> 0).toString(36);
    }
    function learnPad2(n) { return String(n).length < 2 ? '0' + n : String(n); }
    function learnDateShort(ts) { const d = new Date(ts || Date.now()); return (d.getMonth() + 1) + '/' + d.getDate(); }
    function learnDateTime(ts) {
      const d = new Date(ts || Date.now());
      return (d.getMonth() + 1) + '月' + d.getDate() + '日 ' + learnPad2(d.getHours()) + ':' + learnPad2(d.getMinutes());
    }
    function learnModeLabel(mode) { return LEARN_MODE_LABELS[mode] || (mode ? String(mode).toUpperCase() : '综合'); }
    function learnPct(v) { return Math.round(Math.max(0, Math.min(1, Number(v) || 0)) * 100); }
  
    /* ---------------- 存储 ---------------- */
    function learnLoadHistory() {
      try {
        const o = JSON.parse(localStorage.getItem(LEARN_HISTORY_KEY) || 'null');
        if (o && Array.isArray(o.games)) return { v: 1, games: o.games.filter(g => g && g.id && g.ts) };
      } catch (e) {}
      return { v: 1, games: [] };
    }
    function learnSaveHistory(h) {
      try { localStorage.setItem(LEARN_HISTORY_KEY, JSON.stringify(h)); return true; }
      catch (e) {
        // 配额不足时只保留最近 10 局再试一次，避免静默丢失
        try { h.games = h.games.slice(-10); localStorage.setItem(LEARN_HISTORY_KEY, JSON.stringify(h)); return true; } catch (e2) {}
        return false;
      }
    }
    function learnLoadCoach() {
      try {
        const o = JSON.parse(localStorage.getItem(LEARN_COACH_KEY) || 'null');
        if (o && o.v && Array.isArray(o.mistakes)) return o;
      } catch (e) {}
      return null;
    }
    function learnSaveCoach(rep) {
      try { localStorage.setItem(LEARN_COACH_KEY, JSON.stringify(rep)); return true; } catch (e) { return false; }
    }
    function learnViewMode() {
      try { const v = localStorage.getItem(LEARN_VIEW_KEY); if (v === 'B' || v === 'W') return v; } catch (e) {}
      return 'auto';
    }
    function learnSetView(v) {
      if (v !== 'B' && v !== 'W') v = 'auto';
      try { localStorage.setItem(LEARN_VIEW_KEY, v); } catch (e) {}
      learnRender();
    }
  
    /* ---------------- 洞察 → 学习记录（幂等） ---------------- */
    function learnSidePack(s) {
      if (!s) return null;
      const nEval = Number(s.nEval) || 0;
      if (!nEval) return null;
      const est = estimateGameRating(s);
      if (!est) {
        // 有效评估手数不足（单方 < COMBINED_MIN_HANDS）：等级区间暂不出，但仍保留好手率/漏防等统计，
        // 这样短局或自定义预算的分析也能进教练复盘，只是不进棋力曲线。
        return {
          R: null, lo: null, hi: null, mid: null, p: true, low: true,
          band: '', asl: +Number(s.ASLw || 0).toFixed(4), key: +Number(s.keyRate || 0).toFixed(3),
          missD: Number(s.missDefense) || 0, missW: Number(s.missedWin) || 0, n: nEval
        };
      }
      const mid = est.provisional ? Math.round((est.lo + est.hi) / 2) : est.R;
      return {
        R: est.provisional ? null : est.R, lo: est.lo, hi: est.hi, mid: mid, p: !!est.provisional,
        band: est.band ? est.band.name : '', asl: +Number(s.ASLw || 0).toFixed(4), key: +Number(s.keyRate || 0).toFixed(3),
        missD: Number(s.missDefense) || 0, missW: Number(s.missedWin) || 0, n: nEval
      };
    }
    function learnPickMySide(a, estB, estW) {
      // 1) 登录名与对局元数据中的棋手名一致时，直接认作本人执子
      const me = (typeof authUser !== 'undefined' && authUser && authUser.name) ? String(authUser.name).toLowerCase() : '';
      const meta = insightGameMeta;
      if (me && meta) {
        const nm = [meta.black, meta.white, meta.blackCn, meta.whiteCn].map(x => String(x || '').toLowerCase());
        if ((nm[0] && nm[0] === me) || (nm[2] && nm[2] === me)) return 'B';
        if ((nm[1] && nm[1] === me) || (nm[3] && nm[3] === me)) return 'W';
      }
      // 2) 没有身份线索：复盘者通常是较弱的一方，取估计分较低的一侧（缺样本时取另一方）
      const midOf = est => est ? (est.provisional ? (est.lo + est.hi) / 2 : est.R) : null;
      const b = midOf(estB), w = midOf(estW);
      if (b !== null && w !== null) return w < b - 5 ? 'W' : (b < w - 5 ? 'B' : ((a.W.nEval > a.B.nEval + 2) ? 'W' : 'B'));
      if (b !== null) return 'B';
      if (w !== null) return 'W';
      return (a.W.nEval > a.B.nEval) ? 'W' : 'B';
    }
    // 找本手之前局面的引擎推荐点：优先同轮 MultiPV 里排除实战手后的最高胜率候选，退而用主变首手
    function learnBestAlt(ply, m) {
      const out = { best: '', sameBest: false, altLine: [], altWin: null };
      const rowStar = ply > 1 ? insightRows[ply - 2] : null;
      if (!rowStar) { out.sameBest = true; return out; }
      const cands = Array.isArray(rowStar.cands)
        ? rowStar.cands.filter(c => c && isFinite(c.win) && typeof c.x === 'number' && typeof c.y === 'number') : [];
      if (cands.length) {
        const sorted = cands.slice().sort((p, q) => Number(q.win) - Number(p.win));
        const top = sorted[0];
        if (top.x === m.x && top.y === m.y) out.sameBest = true;
        else {
          out.best = G.coord(top.x, top.y);
          out.altWin = Number(top.win);
          // 主变若以推荐点开头则保留，否则尝试把该候选的后续变化接上（cands 若带 pv）
          if (Array.isArray(top.pv) && top.pv.length) {
            out.altLine = top.pv.slice(0, 10).map(p => p && typeof p.x === 'number' ? G.coord(p.x, p.y) : null).filter(Boolean);
          }
        }
      }
      const pv = Array.isArray(rowStar.pv) ? rowStar.pv : [];
      if (!out.altLine.length && pv.length) {
        out.altLine = pv.slice(0, 12).map(p => p && typeof p.x === 'number' ? G.coord(p.x, p.y) : null).filter(Boolean);
      }
      if (!out.best && !out.sameBest && pv.length && !(pv[0].x === m.x && pv[0].y === m.y)) {
        out.best = G.coord(pv[0].x, pv[0].y);
      }
      if (!out.best && (out.sameBest || (pv.length && pv[0].x === m.x && pv[0].y === m.y))) out.sameBest = true;
      return out;
    }
    function learnErrCategory(m) {
      if (!m || m.evalMissing || m.terminal || m.postTerminal || m.forbidden || m.inBook || m.forced || m.trivialWin || m.shortMate) return null;
      const key = m.key;
      if (key !== 'imprecise' && key !== 'mistake' && key !== 'blunder') return null;
      const Le = (m.Le !== undefined && m.Le !== null) ? m.Le : (typeof effectiveLoss === 'function' ? effectiveLoss(m.L) : m.L);
      if (Le === null || Le === undefined || !(Le > 0.01)) return null;
      if (m.allowWin) return 'miss_defense';
      if (m.missedWin) return 'missed_win';
      if (key === 'blunder') return m.reason === 'gave_win' ? 'gave_win' : 'blunder';
      if (key === 'mistake') return 'mistake';
      return 'imprecise';
    }
    const LEARN_PHASE_NAMES = { opening: '开局', main: '中盘', endgame: '尾盘' };
    function learnBuildCoach(a, histEntry, mvCode) {
      const meta = insightGameMeta;
      const moves = a.moves || [];
      const all = [];
      const counts = {};
      moves.forEach((m, idx) => {
        const cat = learnErrCategory(m);
        if (!cat) return;
        counts[cat] = (counts[cat] || 0) + 1;
        const Le = (m.Le !== undefined && m.Le !== null) ? m.Le : (typeof effectiveLoss === 'function' ? effectiveLoss(m.L) : (m.L || 0)) || 0;
        const alt = learnBestAlt(m.moveNo, m);
        all.push({
          ply: m.moveNo, side: m.side, played: m.point, x: m.x, y: m.y,
          best: alt.best, sameBest: alt.sameBest, altLine: alt.altLine, loss: +Number(Le || 0).toFixed(3),
          key: m.key, cat: cat, note: m.note || '', phase: LEARN_PHASE_NAMES[m.phase] || '中盘',
          wBefore: m.wBefore, wAfter: m.wAfterPlayed, gradeIdx: idx
        });
      });
      all.sort((p, q) => (q.loss - p.loss) || (p.ply - q.ply));
      const mistakes = all.slice(0, LEARN_COACH_MAX);
      const totalErrors = all.length;
      const sideStats = (s) => ({ keyHit: Number(s.keyHit) || 0, keyTotal: Number(s.keyTotal) || 0, goodRate: Number(s.goodRate) || 0, missD: Number(s.missDefense) || 0, missW: Number(s.missedWin) || 0, blunder: Number((s.gradeDist && s.gradeDist.blunder) || 0), nEval: Number(s.nEval) || 0 });
      const sb = sideStats(a.B), sw = sideStats(a.W);
      // 推荐专项训练：按各失误类型出现次数加权，主训练 1.0 / 辅助 0.35
      const score = {};
      LEARN_ERR_ORDER.forEach(cat => {
        const n = counts[cat] || 0;
        if (!n) return;
        const tp = LEARN_ERR_TOPICS[cat] || [];
        tp.forEach((k, i) => { score[k] = (score[k] || 0) + n * (i === 0 ? 1 : 0.35); });
      });
      let recTopics = Object.keys(score).sort((x, y) => score[y] - score[x]).slice(0, 3);
      const recWhy = {};
      recTopics.forEach(k => {
        // 找对该主题贡献最大的失误类型，生成理由
        let bestCat = '', bestN = 0;
        LEARN_ERR_ORDER.forEach(cat => {
          const n = counts[cat] || 0; const tp = LEARN_ERR_TOPICS[cat] || [];
          const idx = tp.indexOf(k);
          if (!n || idx < 0) return;
          const w = n * (idx === 0 ? 1 : 0.35);
          if (w > bestN) { bestN = w; bestCat = cat; }
        });
        if (bestCat) recWhy[k] = '本局' + LEARN_ERR_META[bestCat].label + ' ' + counts[bestCat] + ' 次 → 专项补强';
      });
      const totalKey = sb.keyHit + sw.keyHit, totalKeyAll = sb.keyTotal + sw.keyTotal;
      const keyRate = totalKeyAll ? totalKey / totalKeyAll : 0;
      if (!recTopics.length) {
        recTopics = keyRate < 0.5 ? ['point', 'san'] : ['vct', 'vcf'];
        recWhy[recTopics[0]] = '本局没有达到失误门槛的着法，用中等难度题保持手感与一选命中';
        if (recTopics[1]) recWhy[recTopics[1]] = '进阶挑战：连续杀棋的计算深度';
      }
      // 教练总结 + 亮点
      const errParts = LEARN_ERR_ORDER.filter(c => counts[c]).map(c => LEARN_ERR_META[c].short + ' ' + counts[c] + ' 次');
      const ratingText = (p) => !p ? '' : (p.mid == null ? '有效手不足暂不出等级' : (p.p ? ('区间 ' + p.lo + '–' + p.hi) : ('≈ ' + p.R)));
      const ruleName = learnRuleName(insightRuleKey);
      const summary = totalErrors
        ? '本局（' + ruleName + '）共 ' + moves.length + ' 手、有效评估 ' + a.nValid + ' 手，找出 ' + totalErrors + ' 处可改进着法：' + errParts.join('、') + '。黑方 ' + ratingText(histEntry.B) + '，白方 ' + ratingText(histEntry.W) + '。建议先完成右侧的专项训练，再回棋局洞察把每手思考调到 10 秒以上重算一遍对照。'
        : '本局（' + ruleName + '）共 ' + moves.length + ' 手、有效评估 ' + a.nValid + ' 手，没有达到失误门槛的着法。黑方 ' + ratingText(histEntry.B) + '，白方 ' + ratingText(histEntry.W) + '。想再进一步，可以提高对手难度或试试更深的复盘时间。';
      const praise = [];
      if (totalKeyAll) praise.push('一选命中 ' + totalKey + '/' + totalKeyAll + '（' + learnPct(keyRate) + '%' + (keyRate >= 0.55 ? '，与引擎高度一致' : (keyRate >= 0.4 ? '，已达高手区间' : '，还有提升空间')) + '）');
      if (!sb.missD && !sw.missD && !sb.missW && !sw.missW) praise.push('全场没有漏防对方杀点，也没有放走自己的必胜。');
      if (!sb.blunder && !sw.blunder) praise.push('没有出现败着级别的失误。');
      if (sb.keyTotal + sw.keyTotal >= 6) {
        const gr = (sb.goodRate * sb.nEval + sw.goodRate * sw.nEval) / Math.max(1, sb.nEval + sw.nEval);
        if (gr >= 0.55) praise.push('好手率（极佳 + 优秀）约 ' + learnPct(gr) + '%，关键手把握不错。');
      }
      return {
        v: 1, ts: histEntry.ts, id: histEntry.id, code: mvCode,
        ruleKey: insightRuleKey, ruleName: ruleName, familyName: learnFamilyName(insightRuleKey),
        black: histEntry.black, white: histEntry.white, result: histEntry.result,
        plies: moves.length, nValid: a.nValid, terminalPly: a.terminalPly || null,
        B: histEntry.B, W: histEntry.W, mySide: histEntry.mySide,
        totalErrors: totalErrors, counts: counts, mistakes: mistakes,
        recTopics: recTopics, recWhy: recWhy, summary: summary, praise: praise
      };
    }
    function learnCaptureInsight(a) {
      if (learnSaving) return;
      if (!a || !Array.isArray(a.moves) || a.moves.length < 4) return;
      if (!insightMoves || !insightMoves.length) return;
      if (insightRows.length < insightMoves.length) return; // 分析尚未覆盖全部手数（进行中/已暂停）
      const nEval = (Number(a.B && a.B.nEval) || 0) + (Number(a.W && a.W.nEval) || 0);
      if (nEval < 3) return;
      const mvCode = insightMoves.map(m => pzCoord(m.x, m.y)).join('');
      const ruleKey = insightRuleKey;
      const sig = [ruleKey, RATING_PROTOCOL_VERSION, mvCode, nEval, a.nValid, a.B && a.B.keyHit, a.W && a.W.keyHit,
        a.B && a.B.keyRate, a.W && a.W.keyRate, a.B && a.B.missDefense, a.W && a.W.missedWin].join('|');
      if (sig === learnLastCaptureSig) return;
      learnSaving = true;
      try {
        const estB = estimateGameRating(a.B), estW = estimateGameRating(a.W);
        const packB = learnSidePack(a.B), packW = learnSidePack(a.W);
        if (!packB && !packW) return;
        const meta = insightGameMeta;
        const id = 'l' + learnHash([ruleKey, RATING_PROTOCOL_VERSION, mvCode].join('|'));
        const hist = learnLoadHistory();
        const old = hist.games.find(g => g.id === id) || null;
        const sameStats = !!(old && old.B && old.W && packB && packW && old.B.mid === packB.mid && old.W.mid === packW.mid && old.B.p === packB.p && old.W.p === packW.p && old.nValid === a.nValid);
        const entry = {
          id: id, ts: sameStats ? old.ts : Date.now(),
          ruleKey: ruleKey, ruleName: learnRuleName(ruleKey), familyName: learnFamilyName(ruleKey),
          plies: a.moves.length, nValid: a.nValid, terminalPly: a.terminalPly || null,
          black: meta ? (meta.blackCn || meta.black || '黑方') : '黑方',
          white: meta ? (meta.whiteCn || meta.white || '白方') : '白方',
          result: meta && meta.result ? String(meta.result) : '',
          B: packB, W: packW,
          mySide: learnPickMySide(a, estB, estW),
          mvCode: mvCode.length > 400 ? mvCode.slice(0, 400) : mvCode
        };
        hist.games = hist.games.filter(g => g.id !== id);
        hist.games.push(entry);
        while (hist.games.length > LEARN_HISTORY_MAX) hist.games.shift();
        hist.games.sort((p, q) => (p.ts || 0) - (q.ts || 0));
        learnSaveHistory(hist);
        const rep = learnBuildCoach(a, entry, mvCode);
        learnSaveCoach(rep);
        learnLastCaptureSig = sig;
      } catch (e) {
        try { window.__learnCaptureErr = String((e && e.stack) || e); } catch (e2) {}
        try { console.warn('[learn] capture failed:', e); } catch (e3) {}
      } finally {
        learnSaving = false;
      }
    }
  
    /* ---------------- 从学习中心跳到解题页（经 puzzleEnter 消费意图） ---------------- */
    function learnGoPuzzle(intent) {
      if (!intent) return;
      const head = String(location.hash || '').replace(/^#\/?/, '').split('/')[0];
      const runNow = function () {
        if (intent.type === 'daily') { pzQuickDaily(); return true; }
        if (intent.type === 'continue') { pzQuickContinue(); return true; }
        if (intent.type === 'random') { pzQuickRandom(); return true; }
        if (intent.type === 'book') { if (pzBookCount(intent.kind || 'wrong') <= 0) { toast(intent.kind === 'fav' ? '还没有收藏的题目' : '错题本还是空的'); return false; } pzStartBook(intent.kind || 'wrong'); return true; }
        if (intent.type === 'set' && intent.id && pzFindSet(intent.id)) { pzStartSet(intent.id, { scroll: true }); return true; }
        return false;
      };
      if (head === 'puzzle') { runNow(); return; }
      try { window.__qjPuzzleIntent = intent; } catch (e) {}
      location.hash = '#/puzzle';
    }
    // 由 puzzleEnter 调用：在自动续练 lastSetId 之前执行学习中心的跳转意图
    function learnRunPuzzleIntent(intent) {
      if (!intent || !intent.type) return false;
      try {
        if (intent.type === 'daily') { pzQuickDaily(); return true; }
        if (intent.type === 'continue') { pzQuickContinue(); return true; }
        if (intent.type === 'random') { pzQuickRandom(); return true; }
        if (intent.type === 'book') {
          const kind = intent.kind === 'fav' ? 'fav' : 'wrong';
          if (pzBookCount(kind) <= 0) { toast(kind === 'fav' ? '还没有收藏的题目' : '错题本还是空的，答错或看解答的题会自动收录'); return false; }
          pzStartBook(kind); return true;
        }
        if (intent.type === 'set' && intent.id) {
          if (!pzFindSet(intent.id)) return false;
          pzStartSet(intent.id, { scroll: true }); return true;
        }
      } catch (e) {}
      return false;
    }
    function learnTopicByKey(key) { return LEARN_TOPICS.find(t => t.key === key) || null; }
    function learnTopicSet(topic) {
      if (!topic) return null;
      const m = pzManifest();
      for (let i = 0; i < topic.picks.length; i++) {
        const s = pzFindSet(topic.picks[i]);
        if (s && pzSetSolvedCount(s.id, s.count) < s.count) return s;
      }
      const first = pzFindSet(topic.picks[0]);
      if (first) return first;
      return m ? (m.sets.find(s => topic.match(s)) || null) : null;
    }
    function learnGoTopic(key) {
      const topic = learnTopicByKey(key);
      const set = topic ? learnTopicSet(topic) : null;
      if (!set) { toast('题库尚未就绪，请稍后再试'); return; }
      learnGoPuzzle({ type: 'set', id: set.id });
    }
  
    /* ---------------- 棋力曲线 ---------------- */
    function learnCurvePoints(games, viewMode) {
      const pts = [];
      (games || []).forEach(g => {
        const side = (viewMode === 'B' || viewMode === 'W') ? viewMode : (g.mySide === 'W' ? 'W' : 'B');
        const pack = side === 'W' ? g.W : g.B;
        if (!pack || typeof pack.mid !== 'number' || !isFinite(pack.mid)) return;
        pts.push({ ts: g.ts || Date.now(), y: pack.mid, p: !!pack.p, side: side, g: g, pack: pack });
      });
      pts.sort((p, q) => (p.ts - q.ts));
      return pts;
    }
    function learnChartSVG(pts) {
      // 手机端按 ≈1:1 的像素密度出图，避免 720 宽 viewBox 缩到 360 后刻度字只有 5px
      let mob = false;
      try { mob = document.documentElement.classList.contains('is-mobile') || (window.innerWidth || 1200) <= 760; } catch (e) {}
      const W = mob ? 340 : 720, H = mob ? 210 : 240, L = mob ? 40 : 46, R = mob ? 10 : 16, T = mob ? 16 : 20, B = mob ? 24 : 30;
      const n = pts.length;
      let ymin = Math.min.apply(null, pts.map(p => p.y)), ymax = Math.max.apply(null, pts.map(p => p.y));
      const pad = Math.max(60, Math.round((ymax - ymin) * 0.25));
      ymin = Math.max(1000, ymin - pad); ymax = Math.min(3200, ymax + pad);
      if (ymax - ymin < 100) { const mid = (ymin + ymax) / 2; ymin = Math.max(1000, Math.round(mid - 60)); ymax = Math.min(3200, ymin + 120); }
      const X = i => n === 1 ? (L + (W - L - R) / 2) : L + (W - L - R) * (i / (n - 1));
      const Y = v => T + (H - T - B) * (1 - (v - ymin) / (ymax - ymin));
      const r1 = v => Math.round(v);
      let grid = '';
      for (let k = 0; k <= 3; k++) {
        const v = r1(ymin + (ymax - ymin) * k / 3);
        const yy = Y(v).toFixed(1);
        grid += '<line x1="' + L + '" y1="' + yy + '" x2="' + (W - R) + '" y2="' + yy + '" class="lc-grid"/>' +
          '<text x="' + (L - 7) + '" y="' + (Number(yy) + 3.5).toFixed(1) + '" text-anchor="end" class="lc-tick">' + v + '</text>';
      }
      const co = pts.map((p, i) => [X(i), Y(p.y)]);
      let line = '';
      co.forEach((c, i) => { line += (i ? 'L' : 'M') + c[0].toFixed(1) + ' ' + c[1].toFixed(1) + ' '; });
      const base = (H - B).toFixed(1);
      const area = n > 1 ? (line + 'L' + co[n - 1][0].toFixed(1) + ' ' + base + ' L' + co[0][0].toFixed(1) + ' ' + base + ' Z') : '';
      let dots = '';
      co.forEach((c, i) => {
        dots += '<circle cx="' + c[0].toFixed(1) + '" cy="' + c[1].toFixed(1) + '" r="' + (pts[i].p ? 4.5 : 5.2) + '" class="lc-dot' + (pts[i].p ? ' prov' : '') + '"/>';
      });
      let lab = '';
      const lc = co[n - 1], last = pts[n - 1];
      const nearRight = lc[0] > W - R - 60;
      const anchor = n === 1 ? 'middle' : (nearRight ? 'end' : 'start');
      const tx = anchor === 'end' ? lc[0] - 8 : (anchor === 'middle' ? lc[0] : lc[0] + 8);
      let ty = Math.max(T + 9, lc[1] - 10);
      if (n > 1 && Math.abs(lc[0] - co[n - 2][0]) < 54 && Math.abs(lc[1] - co[n - 2][1]) < 14) ty = Math.max(T + 9, Math.min(lc[1] - 12, co[n - 2][1] - 12));
      lab += '<text x="' + tx.toFixed(1) + '" y="' + ty.toFixed(1) + '" text-anchor="' + anchor + '" class="lc-val">' + Math.round(last.y) + '</text>';
      const fmt = ts => { const d = new Date(ts); return (d.getMonth() + 1) + '/' + d.getDate(); };
      const idxs = n === 1 ? [0] : (n <= 4 ? [0, n - 1] : [0, Math.floor((n - 1) / 2), n - 1]);
      const usedX = {};
      idxs.forEach(i => {
        const c = co[i]; const an = (n === 1 || i === n - 1) ? (n === 1 ? 'middle' : 'end') : (i === 0 ? 'start' : 'middle');
        const key = Math.round(c[0] / 30);
        if (usedX[key]) return; usedX[key] = 1;
        lab += '<text x="' + c[0].toFixed(1) + '" y="' + (H - 8) + '" text-anchor="' + an + '" class="lc-tick">' + fmt(pts[i].ts) + '</text>';
      });
      return '<svg class="learn-chart-svg" viewBox="0 0 ' + W + ' ' + H + '" role="img" aria-label="棋力曲线：共 ' + n + ' 局复盘记录，最新估计 ' + Math.round(last.y) + '">' +
        '<defs><linearGradient id="lcGrad" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="#c98a42" stop-opacity=".26"/><stop offset="1" stop-color="#c98a42" stop-opacity="0"/></linearGradient></defs>' +
        grid + (area ? '<path d="' + area + '" fill="url(#lcGrad)"/>' : '') +
        (n > 1 ? '<path d="' + line.trim() + '" class="lc-line"/>' : '') + dots + lab + '</svg>';
    }
  
    /* ---------------- 页面渲染 ---------------- */
    function learnFmtPack(pack) {
      if (!pack) return '—';
      if (pack.p && (pack.lo == null || pack.hi == null)) return '样本不足（' + (pack.n || 0) + ' 手）';
      if (pack.p) return 'R ' + pack.lo + '–' + pack.hi;
      return '≈ ' + pack.R + ' ±' + Math.max(pack.R - pack.lo, pack.hi - pack.R);
    }
    function learnCardHTML(id, step, title, sub, side, body) {
      return '<section class="learn-card" id="learn-card-' + id + '">' +
        '<div class="learn-card-head"><span class="learn-step">' + step + '</span>' +
        '<div class="learn-card-ttl"><h2>' + title + '</h2>' + (sub ? '<p>' + sub + '</p>' : '') + '</div>' +
        (side ? '<div class="learn-card-side">' + side + '</div>' : '') + '</div>' +
        '<div class="learn-card-body">' + body + '</div></section>';
    }
    function learnRenderDaily() {
      const p = pzLoadProgress();
      const d = pzDailyPick();
      const set = pzFindSet(d.setId);
      const done = !!(p.daily && p.daily[d.date] && p.daily[d.date].done);
      const today = pzTodayKey();
      const now = new Date();
      const weekNames = ['日', '一', '二', '三', '四', '五', '六'];
      const week = [];
      let done7 = 0;
      for (let off = -6; off <= 0; off++) {
        const key = pzDateOffset(today, off);
        const ok = !!(p.daily && p.daily[key] && p.daily[key].done);
        if (ok) done7++;
        const parts = key.split('-').map(Number);
        const wd = new Date(parts[0], parts[1] - 1, parts[2]).getDay();
        week.push('<div class="learn-week-day' + (ok ? ' done' : '') + (off === 0 ? ' today' : '') + '" title="' + key + (ok ? ' 已完成' : ' 未完成') + '">' +
          '<div class="learn-week-dot">✓</div><span>' + (off === 0 ? '今天' : '周' + weekNames[wd]) + '</span></div>');
      }
      const total = PUZZLE_MANIFEST ? (PUZZLE_MANIFEST.total || 0) : 0;
      const title = set ? (esc(set.name) + ' · 第 ' + (d.idx + 1) + ' 题') : '今日题目准备中';
      const pill = done ? '<span class="learn-pill ok">今日已解 ✓</span>' : '<span class="learn-pill todo">今日待完成</span>';
      const body =
        '<div class="learn-daily-top">' +
          '<div class="learn-daily-date"><b>' + now.getDate() + '</b><span>' + (now.getMonth() + 1) + '月 · 周' + weekNames[now.getDay()] + '</span></div>' +
          '<div class="learn-daily-info">' + pill + '<h3>' + title + '</h3>' +
            '<p>每日一题按日期从入门 / VCF / 三手胜题集中固定抽取，同一天所有人是同一套题；完成自动记入连胜与打卡。</p></div>' +
        '</div>' +
        '<div class="learn-daily-stats">' +
          '<div class="learn-stat"><b>' + (p.streak || 0) + '</b><span>连续打卡（天）</span></div>' +
          '<div class="learn-stat"><b>' + (p.total || 0) + '</b><span>累计解出</span></div>' +
          '<div class="learn-stat"><b>' + done7 + '</b><span>近 7 天打卡</span></div>' +
          '<div class="learn-stat"><b>' + total.toLocaleString() + '</b><span>题库总题量</span></div>' +
        '</div>' +
        '<div class="learn-week">' + week.join('') + '</div>' +
        '<div class="learn-actions">' +
          '<button type="button" class="btn btn-primary" data-learn-act="daily">' + (done ? '再做一次今日一题' : '开始今日一题') + '</button>' +
          '<button type="button" class="ghost-btn" data-learn-act="continue">继续上次题集</button>' +
          '<button type="button" class="ghost-btn" data-learn-act="random">随机来一题</button>' +
        '</div>';
      return learnCardHTML('daily', '1', '每日一题', '一分钟热身：每天一题，保持手感与连胜打卡。', pill, body);
    }
    function learnRenderBook() {
      const book = pzBookLoad('wrong');
      const recs = Object.keys(book).map(k => book[k]).filter(Boolean).sort((a, b) => (b.ts || 0) - (a.ts || 0));
      const favN = pzBookCount('fav');
      const counts = {};
      recs.forEach(r => { const l = learnModeLabel(r.mode); counts[l] = (counts[l] || 0) + 1; });
      const chips = Object.keys(counts).sort((a, b) => counts[b] - counts[a]).slice(0, 4)
        .map(t => '<span class="learn-chip"><b>' + esc(t) + '</b> ' + counts[t] + '</span>').join('');
      const recent = recs.slice(0, 3).map(r =>
        '<li><i>' + esc(learnModeLabel(r.mode)) + '</i><span>' + esc(r.setName || '未知题集') + (Number(r.n) > 1 ? ' · 错 ' + r.n + ' 次' : '') + '</span><em>' + learnDateShort(r.ts) + '</em></li>').join('');
      const body =
        '<div class="learn-book-top"><b>' + recs.length + '</b><span>道错题待消化 · 收藏 ' + favN + ' 道</span></div>' +
        (recs.length
          ? (chips ? '<div class="learn-book-chips">' + chips + '</div>' : '') + (recent ? '<ul class="learn-book-recent">' + recent + '</ul>' : '')
          : '<div class="learn-empty" style="margin-top:12px">错题本还是空的。做题答错、或点「看答案」的题会自动收录到错题本，重练答对后自动移出。</div>') +
        '<div class="learn-actions">' +
          '<button type="button" class="btn btn-primary" data-learn-act="book-wrong"' + (recs.length ? '' : ' disabled') + '>重练错题本（' + recs.length + '）</button>' +
          '<button type="button" class="ghost-btn" data-learn-act="book-fav"' + (favN ? '' : ' disabled') + '>重练收藏（' + favN + '）</button>' +
        '</div>';
      return learnCardHTML('book', '2', '错题本', '做错的题自动收录，答对一次就销账——只练你真正不会的。', null, body);
    }
    function learnRenderCoach() {
      const rep = learnLoadCoach();
      let body;
      if (!rep || !rep.v) {
        body = '<div class="learn-empty"><p><b>还没有教练复盘。</b>到「棋局洞察」粘贴棋谱或载入当前对局，分析完成后会自动生成本局的失误清单、错误归类与专项训练建议。</p>' +
          '<p>建议每手思考 ≥ 10 秒（档位选「复盘·最强」），评估越准，教练给的训练建议越靠谱。</p>' +
          '<button type="button" class="btn btn-primary" data-learn-act="go-insight">去棋局洞察开始分析</button></div>';
        return learnCardHTML('coach', '3', 'AI 教练复盘', '把上一局复盘拆成“哪一手错了、为什么错、该练什么”。', null, body);
      }
      const metaTags = [
        '<span class="learn-meta-tag">最近复盘 <b>' + learnDateTime(rep.ts) + '</b></span>',
        '<span class="learn-meta-tag">规则 <b>' + esc(rep.ruleName) + '</b></span>',
        '<span class="learn-meta-tag">共 <b>' + rep.plies + '</b> 手 · 有效评估 <b>' + rep.nValid + '</b></span>',
        '<span class="learn-meta-tag">' + esc(rep.black) + ' vs ' + esc(rep.white) + (rep.result ? ' · <b>' + esc(rep.result) + '</b>' : '') + '</span>',
        '<span class="learn-meta-tag">黑方 <b>' + learnFmtPack(rep.B) + '</b></span>',
        '<span class="learn-meta-tag">白方 <b>' + learnFmtPack(rep.W) + '</b></span>'
      ].join('');
      let list;
      if (rep.mistakes && rep.mistakes.length) {
        list = rep.mistakes.map(mk => {
          const em = LEARN_ERR_META[mk.cat] || LEARN_ERR_META.imprecise;
          const sideTxt = mk.side === 'B' ? '执黑' : '执白';
          const wr = (typeof mk.wBefore === 'number' && typeof mk.wAfter === 'number')
            ? ('落子方胜率 ' + learnPct(mk.wBefore) + '% → ' + learnPct(mk.wAfter) + '%') : '';
          const bestTxt = mk.best ? ('引擎推荐 <b>' + esc(mk.best) + '</b>') : ('引擎首选即实战手');
          const pvTxt = (mk.altLine && mk.altLine.length)
            ? '<span class="lm-pv">参考主变 ' + esc(mk.altLine.slice(0, 7).join(' → ')) + (mk.altLine.length > 7 ? ' …' : '') + '</span>' : '';
          return '<div class="learn-mistake" style="--mc:' + em.color + '">' +
            '<div class="lm-head"><span class="lm-ply">第 ' + mk.ply + ' 手 · ' + sideTxt + ' · ' + esc(mk.phase) + '</span>' +
            '<span class="lm-badge">' + em.label + '</span>' +
            '<span class="lm-loss">' + (wr ? wr + ' · ' : '') + '损失 ' + learnPct(mk.loss) + '%</span></div>' +
            '<div class="lm-line">实战 <b>' + esc(mk.played) + '</b> → ' + bestTxt + pvTxt + '</div>' +
            '<div class="lm-tip"><b>教练提示</b> ' + esc(em.tip) + (mk.note && mk.note !== em.label ? '（引擎判语：' + esc(mk.note) + '）' : '') + '</div>' +
            '</div>';
        }).join('');
        if (rep.totalErrors > rep.mistakes.length) {
          list += '<div class="learn-more-note">按损失从大到小列出前 ' + rep.mistakes.length + ' 手，共 ' + rep.totalErrors + ' 处可改进着法；完整逐手明细见棋局洞察与 PDF 报告。</div>';
        }
      } else {
        list = '<div class="learn-empty">本局没有达到失误门槛的着法：没有漏防、没有错杀、也没有缓手。<br>想继续提高，可尝试更高难度的对手，或把复盘思考时间加到 30 秒以上看是否能挖出更细的差距。</div>';
      }
      const recHtml = (rep.recTopics || []).map(k => {
        const topic = learnTopicByKey(k); if (!topic) return '';
        const set = learnTopicSet(topic);
        const solved = set ? pzSetSolvedCount(set.id, set.count) : 0;
        const why = (rep.recWhy && rep.recWhy[k]) || topic.desc;
        return '<button type="button" class="learn-rec-item" data-learn-act="topic" data-topic="' + k + '">' +
          '<b>' + topic.name + (set ? ' · ' + esc(set.name) : '') + '</b>' +
          '<span>' + esc(why) + '</span>' +
          '<em>' + (set ? ('已解 ' + solved + '/' + set.count + ' · ') : '') + '去训练 →</em></button>';
      }).join('');
      const praise = (rep.praise && rep.praise.length)
        ? '<ul>' + rep.praise.map(x => '<li>' + esc(x) + '</li>').join('') + '</ul>' : '';
      body =
        '<div class="learn-coach-meta">' + metaTags + '</div>' +
        '<div class="learn-coach-cols">' +
          '<div class="learn-mistakes">' + list + '</div>' +
          '<div class="learn-coach-side">' +
            '<div class="learn-coach-box"><h3>教练总结</h3><p>' + esc(rep.summary) + '</p>' + praise + '</div>' +
            '<div class="learn-coach-box"><h3>推荐专项训练</h3>' + (recHtml ? '<div class="learn-rec">' + recHtml + '</div>' : '<p>题库尚未就绪。</p>') + '</div>' +
            '<a class="text-link" href="#/insight">去棋局洞察重算本局 / 导出 PDF 报告 →</a>' +
          '</div>' +
        '</div>';
      return learnCardHTML('coach', '3', 'AI 教练复盘', '把上一局复盘拆成“哪一手错了、为什么错、该练什么”。', null, body);
    }
    function learnRenderTrain() {
      const rep = learnLoadCoach();
      const rec = (rep && rep.v && Array.isArray(rep.recTopics)) ? rep.recTopics : [];
      const ordered = [];
      rec.forEach(k => { const t = learnTopicByKey(k); if (t && ordered.indexOf(t) < 0) ordered.push(t); });
      LEARN_TOPICS.forEach(t => { if (ordered.indexOf(t) < 0) ordered.push(t); });
      const cards = ordered.map(topic => {
        const set = learnTopicSet(topic);
        const recIdx = rec.indexOf(topic.key);
        const solved = set ? pzSetSolvedCount(set.id, set.count) : 0;
        const pct = set && set.count ? Math.round(solved / set.count * 100) : 0;
        const badge = recIdx === 0 ? '<span class="learn-topic-badge">教练推荐</span>' : (recIdx > 0 ? '<span class="learn-topic-badge soft">辅助训练</span>' : '');
        return '<div class="learn-topic' + (recIdx === 0 ? ' rec' : '') + '">' +
          '<div class="learn-topic-top"><span class="learn-topic-ico">' + topic.icon + '</span><b>' + topic.name + '</b>' + badge + '</div>' +
          '<p>' + esc(topic.desc) + '</p>' +
          '<div class="learn-topic-set" title="' + (set ? esc(set.name) : '') + '">' + (set ? esc(set.name) : '题集未找到') + '</div>' +
          '<div class="learn-topic-bar"><i style="width:' + pct + '%"></i></div>' +
          '<div class="learn-topic-foot"><span>' + (set ? ('已解 ' + solved + ' / ' + set.count + ' 题 · ' + pct + '%') : '—') + '</span>' +
          '<button type="button" class="learn-topic-go" data-learn-act="topic" data-topic="' + topic.key + '">开始训练 →</button></div>' +
          '</div>';
      }).join('');
      const body = '<div class="learn-topics">' + cards + '</div>' +
        '<p class="learn-train-note">专项训练直接使用现有题库（共 ' + ((PUZZLE_MANIFEST && PUZZLE_MANIFEST.setCount) || 48) + ' 套 · ' + ((PUZZLE_MANIFEST && PUZZLE_MANIFEST.total) || 0).toLocaleString() + ' 题）；教练会根据上一局的失误类型把最该练的主题排在前面。</p>';
      return learnCardHTML('train', '4', '专项训练', '按上一局的失误类型，直接从题库里配好要练的题集。', null, body);
    }
    function learnRenderCurve() {
      const hist = learnLoadHistory();
      const vm = learnViewMode();
      const pts = learnCurvePoints(hist.games, vm);
      const toggle = '<div class="learn-view-toggle" role="group" aria-label="棋力曲线视角">' +
        [['auto', '自动'], ['B', '黑方'], ['W', '白方']].map(o =>
          '<button type="button" class="' + (vm === o[0] ? 'on' : '') + '" data-learn-act="view" data-view="' + o[0] + '" aria-pressed="' + (vm === o[0] ? 'true' : 'false') + '">' + o[1] + '</button>').join('') + '</div>';
      let body;
      if (!pts.length) {
        const lowOnly = (hist.games || []).length > 0;
        const emptyMsg = lowOnly
          ? '<p><b>已记录 ' + hist.games.length + ' 局复盘，但还没法画曲线。</b>这些对局里执子一方的有效评估手数不足 ' + COMBINED_MIN_HANDS + ' 手（短局、终局手不计，或用自定义预算复盘时容易这样），等级区间暂不可靠，所以不画点。</p>' +
            '<p>教练复盘已经保存；用「复盘·最强」档位复盘完整对局，下一条曲线点就会出现。</p>'
          : '<p><b>还没有可以画曲线的复盘。</b>到「棋局洞察」完成一局分析（综合有效手 ≥ ' + COMBINED_MIN_HANDS + ' 手会给区间，≥ ' + COMBINED_FULL_HANDS + ' 手给点估计），这里就会自动记录双方等级分估计，并按时间画成棋力曲线。</p>' +
            '<p>同一局重复分析只会更新同一行，不会重复记分；支持按「自动 / 黑方 / 白方」切换视角。</p>';
        body = '<div class="learn-empty">' + emptyMsg +
          '<button type="button" class="btn btn-primary" data-learn-act="go-insight">去复盘第一局</button></div>';
        return learnCardHTML('curve', '5', '棋力曲线', '每次复盘自动留痕：看自己的估计分、好手率与失误是不是在变好。', toggle, body);
      }
      const ys = pts.map(p => p.y);
      const latest = ys[ys.length - 1], best = Math.max.apply(null, ys);
      const avg = Math.round(ys.reduce((a, b) => a + b, 0) / ys.length);
      const delta = ys.length > 1 ? Math.round(latest - ys[0]) : null;
      const deltaTxt = delta === null ? '' : '<span class="learn-delta ' + (delta >= 0 ? 'up' : 'down') + '">较首局 ' + (delta >= 0 ? '+' : '') + delta + '</span>';
      const stats = '<div class="learn-curve-stats">' +
        '<div class="learn-stat"><b>' + latest + '</b><span>最新估计</span></div>' +
        '<div class="learn-stat"><b>' + best + '</b><span>最高</span></div>' +
        '<div class="learn-stat"><b>' + avg + '</b><span>平均</span></div>' +
        '</div>';
      const recent = pts.slice(-5).reverse().map(pt => {
        const g = pt.g;
        return '<li title="' + esc(g.ruleName + ' · ' + (pt.side === 'B' ? '执黑' : '执白') + ' · ' + (pt.pack.band || '')) + '">' +
          '<i>' + learnDateShort(pt.ts) + '</i><span>' + esc(g.ruleName) + ' · ' + (pt.side === 'B' ? '执黑' : '执白') + '</span>' +
          '<b>' + (pt.p ? (pt.pack.lo + '–' + pt.pack.hi) : ('≈' + pt.pack.R)) + '</b></li>';
      }).join('');
      body =
        '<div class="learn-curve-cols">' +
          '<div class="learn-chart-wrap">' + learnChartSVG(pts) +
            '<div class="learn-chart-legend"><span>共 ' + pts.length + ' 局复盘记录</span>' + deltaTxt +
            '<span class="lc-key"><i class="dot"></i>点估计 <i class="dot prov"></i>样本不足（取区间中值）</span></div>' +
          '</div>' +
          '<div class="learn-curve-side">' + stats +
            '<div class="learn-coach-box"><h3>最近复盘</h3><ul class="learn-curve-list">' + recent + '</ul></div>' +
            '<p class="learn-curve-note">' + (vm === 'auto' ? '自动视角：已登录且对局棋手名匹配时取本人执子，否则取每局估计分较低的一方。' : '当前固定按' + (vm === 'B' ? '黑方' : '白方') + '视角统计。') + '曲线只在本设备保存，换设备/清缓存后会重新开始。</p>' +
          '</div>' +
        '</div>';
      return learnCardHTML('curve', '5', '棋力曲线', '每次复盘自动留痕：看自己的估计分、好手率与失误是不是在变好。', toggle, body);
    }
    function learnRender() {
      const root = $('#learn-root');
      if (!root) return;
      try {
        root.innerHTML = '<div id="learn-grid">' + learnRenderDaily() + learnRenderBook() + learnRenderCoach() + learnRenderTrain() + learnRenderCurve() + '</div>';
      } catch (e) {
        root.innerHTML = '<div class="learn-empty" style="margin:22px 0">学习中心加载出错了：' + esc((e && e.message) || String(e)) + '</div>';
      }
    }
    function learnEnter() { learnRender(); }
    function learnScrollCard(target) {
      const el = document.getElementById('learn-card-' + target);
      if (el && el.scrollIntoView) { try { el.scrollIntoView({ behavior: 'smooth', block: 'start' }); } catch (e) { el.scrollIntoView(); } }
    }
    // 事件委托：整页只绑一次，重渲染后无需重复绑定
    (function learnBind() {
      const root = $('#view-learn');
      if (!root) return;
      root.addEventListener('click', function (ev) {
        const t = ev.target;
        const el = (t && t.closest) ? t.closest('[data-learn-act]') : null;
        if (!el || !root.contains(el) || el.disabled) return;
        const act = el.getAttribute('data-learn-act');
        if (act === 'daily') learnGoPuzzle({ type: 'daily' });
        else if (act === 'continue') learnGoPuzzle({ type: 'continue' });
        else if (act === 'random') learnGoPuzzle({ type: 'random' });
        else if (act === 'book-wrong') learnGoPuzzle({ type: 'book', kind: 'wrong' });
        else if (act === 'book-fav') learnGoPuzzle({ type: 'book', kind: 'fav' });
        else if (act === 'topic') { ev.preventDefault(); learnGoTopic(el.getAttribute('data-topic')); }
        else if (act === 'view') { ev.preventDefault(); learnSetView(el.getAttribute('data-view')); }
        else if (act === 'go-insight') { location.hash = '#/insight'; }
      });
      const coachBtn = $('#insight-go-coach');
      if (coachBtn) coachBtn.addEventListener('click', function () {
        // 把当前已完成的洞察分析（如果有）先捕获进学习记录，再跳到学习中心
        try {
          const a = analyzeInsight();
          if (a && !insightBusy) learnCaptureInsight(a);
        } catch (e) {}
        if (String(location.hash || '').indexOf('#/learn') === 0) { learnRender(); learnScrollCard('coach'); }
        else location.hash = '#/learn';
      });
    })();

  /* ---------------- 事件绑定 ---------------- */
  function bind() {
    window.addEventListener('hashchange', route);
    window.addEventListener('resize', () => requestAnimationFrame(redraw));
    puzzleBindBoard();
    // 切到后台/回到前台都立刻报到一次，减少后台节流造成的误判离线
    document.addEventListener('visibilitychange', () => {
      heartbeat(true);
      if (!document.hidden) { pollRoom(); if (room) startPolling(); }
    });
    window.addEventListener('pagehide', () => {
      heartbeat(true);
      // bfcache 冻结/恢复不会触发 hashchange：离开时先把洞察转成暂停态，
      // 回来时由 pageshow 自动续算，避免「worker 已死、insightBusy 还 true」的假进行。
      if (!$('#view-insight').classList.contains('hidden') && typeof insightSuspendOnLeave === 'function') {
        insightSuspendOnLeave();
      }
    });
    window.addEventListener('pageshow', e => {
      if (e && e.persisted && !$('#view-insight').classList.contains('hidden') &&
          typeof autoResumeInsightOnEnter === 'function') {
        try { autoResumeInsightOnEnter(); } catch (err) {}
      }
    });
    // 战绩分类标签
    $$('.records-tab').forEach(b => b.onclick = () => { recordsTab = b.dataset.tab; loadRecords(); });
    // 本地对局直接切换规则（切换即按新规则重开一局）
    const ruleSel = $('#local-rule-select');
    ruleSel.innerHTML = ['free', 'renju'].map(g =>
      '<optgroup label="' + (g === 'free' ? '自由规则' : '连珠规则') + '">' +
      G.RULES.filter(r => r.group === g).map(r => '<option value="' + r.key + '">' + r.name + '</option>').join('') +
      '</optgroup>').join('');
    ruleSel.onchange = () => {
      const rule = ruleSel.value;
      if (!G.RULE_MAP[rule] || mode !== 'local' || !game) return;
      playTap(); startLocal(rule); toast('已切换到：' + G.RULE_MAP[rule].name);
    };
    $('#room-join-form').onsubmit = e => {
      e.preventDefault();
      const code = $('#room-code-input').value.trim();
      if (!code) { toast('请输入房间号'); return; }
      location.hash = '#/room/' + encodeURIComponent(code.toUpperCase());
    };
    $('#auth-btn').onclick = openLogin;
    $('#records-auth-btn').onclick = () => { if (authUser) signOut(); else openLogin(); };
    $('#header-copy').onclick = () => copyText(appUrl());
    $('#room-copy').onclick = () => copyText(appUrl('#/room/' + room.code), '邀请链接已复制，发给好友即可加入');
    // 棋盘四项设置（手数/坐标/皮肤/音效）统一走 data-board-pref 委托，
    // 对局/拆棋/解题/洞察/复盘弹窗任一处按钮都能改全局状态，状态在所有按钮间同步。
    mountBoardPrefBars();
    syncBoardPrefs();
    document.addEventListener('click', e => {
      const el = e.target.closest('[data-board-pref]');
      if (!el) return;
      const pref = el.getAttribute('data-board-pref');
      if (pref === 'theme') { openThemePicker(); return; }
      if (pref === 'numbers') {
        showNumbers = !showNumbers;
        try { localStorage.setItem('qj_numbers', showNumbers ? '1' : '0'); } catch (err) {}
      } else if (pref === 'coords') {
        showCoords = !showCoords;
        try { localStorage.setItem('qj_coords', showCoords ? '1' : '0'); } catch (err) {}
      } else if (pref === 'sound') {
        soundOn = !soundOn;
        try { localStorage.setItem('qj_sound', soundOn ? '1' : '0'); } catch (err) {}
        if (soundOn) playTap();
      } else return;
      syncBoardPrefs();
      redraw();
      toast((pref === 'numbers' ? '手数' : pref === 'coords' ? '坐标' : '音效') + (pref === 'sound' ? (soundOn ? '已开启' : '已关闭') : (pref === 'numbers' ? showNumbers : showCoords) ? '已开启' : '已关闭'));
    });
    // 人机对弈面板
    const aiRuleSel = $('#ai-rule');
    if (aiRuleSel) {
      aiRuleSel.innerHTML = G.RULES.map(r => '<option value="' + r.key + '">' + r.name + '</option>').join('');
      aiRuleSel.value = localStorage.getItem('qj_ai_rule') || 'freestyle';
    }
    $$('#ai-levels button').forEach(b => b.onclick = () => {
      aiLevel = Number(b.dataset.level) || 2300;
      localStorage.setItem('qj_ai_level', String(aiLevel));
      renderAIPanel(); playTap();
      toast('难度已设为「' + AI_LEVELS[aiLevel].label + ' ' + AI_LEVELS[aiLevel].rating + '」，下一手生效');
    });
    $$('#ai-styles button').forEach(b => b.onclick = () => {
      aiStyle = AI_STYLES[b.dataset.style] ? b.dataset.style : 'balanced';
      localStorage.setItem('qj_ai_style', aiStyle);
      renderAIPanel(); playTap();
      toast('风格已设为「' + AI_STYLES[aiStyle].label + '」，下一手生效');
    });
    const aiColorSel = $('#ai-color');
    if (aiColorSel) aiColorSel.onchange = () => {
      aiHumanColor = Number(aiColorSel.value) === W ? W : B;
      localStorage.setItem('qj_ai_color', String(aiHumanColor));
      renderAIPanel(); playTap(); toast('执色已更新，点击「开始对弈」生效');
    };
    const aiTimeInput = $('#ai-time');
    if (aiTimeInput) aiTimeInput.onchange = () => {
      const mins = Number(aiTimeInput.value);
      if (!Number.isFinite(mins) || mins < AI_TIME_MIN || mins > AI_TIME_MAX) {
        toast('局时需在 ' + AI_TIME_MIN + '–' + AI_TIME_MAX + ' 分钟之间');
        aiTimeInput.value = String(aiGameMinutes);
        return;
      }
      aiGameMinutes = mins;
      localStorage.setItem('qj_ai_minutes', String(aiGameMinutes));
      if (mode === 'ai' && game) { aiClock = aiGameMinutes * 60 * 1000; aiBudgetLast = 0; }
      renderAIPanel(); playTap(); toast('AI 局时已设为 ' + aiGameMinutes + ' 分钟' + (mode === 'ai' ? '，用时已重置' : '，下一局生效'));
    };
    const aiStart = $('#ai-start');
    if (aiStart) aiStart.onclick = () => {
      aiAbort();
      const rule = (aiRuleSel && G.RULE_MAP[aiRuleSel.value]) ? aiRuleSel.value : 'freestyle';
      const target = '#/ai/' + rule;
      if (location.hash === target) startAI(rule); else location.hash = target;
    };
    $('#btn-theme').onclick = openThemePicker;
    const homeTheme = $('#btn-home-theme');
    if (homeTheme) homeTheme.onclick = openThemePicker;
    const heroBoard = document.querySelector('.hero-board');
    if (heroBoard) { heroBoard.style.cursor = 'pointer'; heroBoard.title = '点击更换棋盘皮肤'; heroBoard.onclick = openThemePicker; }

    // 棋盘交互
    const canvas = $('#board-canvas');
    function locate(e) {
      const rect = canvas.getBoundingClientRect(), S = Math.min(rect.width, rect.height), pad = S * .055, cell = (S - pad * 2) / (N - 1);
      const cx = (e.clientX - rect.left), cy = (e.clientY - rect.top);
      const x = Math.round((cx - pad) / cell), y = Math.round((cy - pad) / cell);
      return inBoard(x, y) && Math.abs(cx - (pad + x * cell)) < cell * .62 && Math.abs(cy - (pad + y * cell)) < cell * .62 ? { x, y } : null;
    }
    function inBoard(x, y) { return x >= 0 && y >= 0 && x < N && y < N; }
    canvas.addEventListener('mousemove', e => { const p = locate(e); if ((p && hover && p.x === hover.x && p.y === hover.y) || (!p && !hover)) return; hover = p; redraw(); });
    canvas.addEventListener('mouseleave', () => { hover = null; redraw(); });
    canvas.addEventListener('click', e => { const p = locate(e); if (p) handleBoardClick(p.x, p.y); });
    // 键盘落子：方向键移动选点、回车/空格落子，直接复用鼠标的 hover 渲染。
    canvas.tabIndex = 0;
    canvas.setAttribute('role', 'application');
    canvas.setAttribute('aria-label', '五子棋棋盘：方向键移动选点，回车或空格落子');
    canvas.addEventListener('keydown', e => {
      const d = { ArrowLeft: [-1, 0], ArrowRight: [1, 0], ArrowUp: [0, -1], ArrowDown: [0, 1] }[e.key];
      if (d) {
        e.preventDefault();
        const cur = hover || { x: (N - 1) / 2 | 0, y: (N - 1) / 2 | 0 };
        hover = { x: Math.max(0, Math.min(N - 1, cur.x + d[0])), y: Math.max(0, Math.min(N - 1, cur.y + d[1])) };
        redraw();
      } else if (e.key === 'Enter' || e.key === ' ') {
        e.preventDefault();
        if (hover) handleBoardClick(hover.x, hover.y);
      }
    });
    canvas.addEventListener('blur', () => { if (hover) { hover = null; redraw(); } });

    $('#btn-undo').onclick = () => doUndo(false);
    $('#btn-local-timer').onclick = openLocalTimer;
    $('#btn-draw').onclick = () => doDraw(false);
    $('#btn-resign').onclick = () => openModal('确认认输', '认输后本局立即结束，确定继续吗？', [
      { label: '再想想' }, { label: '确认认输', primary: true, onClick: resign }
    ]);
    $('#btn-restart').onclick = () => openModal('重新开始', '当前棋局将被清空，确定重新开局吗？', [
      { label: '取消' }, { label: '重新开局', primary: true, onClick: restart }
    ]);
    $('#btn-exit').onclick = () => { location.hash = mode === 'room' ? '#/room/' + room.code : '#/home'; };
    $('#overlay-again').onclick = restart;
    $('#overlay-change').onclick = () => {
      if (!room) return;
      location.hash = '#/room/' + room.code;
      setTimeout(() => toast('在这里修改规则/计时，再点「开始下一局」'), 250);
    };
    $('#overlay-review').onclick = () => $('#board-overlay').classList.add('hidden');
    $('#modal').onclick = e => { if (e.target === $('#modal')) closeModal(); };
    document.addEventListener('keydown', e => {
      if (e.key === 'Escape') closeModal();
      // 输入框里的 Ctrl+Z 是文本撤销，不能被对局悔棋抢走。
      const tag = String((e.target && e.target.tagName) || '').toLowerCase();
      if (tag === 'input' || tag === 'textarea' || tag === 'select' || (e.target && e.target.isContentEditable)) return;
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'z') { e.preventDefault(); doUndo(false); }
    });

    // 房间事件
    renderRoomOptions();
    $$('.seat-btn').forEach(b => b.onclick = () => {
      if (!room) return;
      const s = Number(b.dataset.seat);
      const current = mySeatInRoom();
      if (current === s) {
        const oldName = room.members[s] ? room.members[s].name : '';
        promptName('修改昵称', '更新你在房间中的显示名称', oldName, async name => {
          const ok = await saveRoom(draft => { if (draft.members[s]) draft.members[s].name = name; });
          localStorage.setItem('qj_name', name); renderRoom(); playTap();
          if (!ok) toast('改名失败，请重试');
        });
        return;
      }
      if (room.members[s] && room.members[s].id !== clientId) { toast('该座位已有玩家'); return; }
      const applyJoin = async name => {
        const ok = await saveRoom(draft => {
          if (current !== null) draft.members[current] = null;
          draft.members[s] = { id: clientId, name, lastSeen: Date.now() };
        });
        localStorage.setItem('qj_name', name);
        renderRoom(); playTap();
        if (!ok) toast('加入失败，请重试');
      };
      const saved = localStorage.getItem('qj_name');
      if (saved) applyJoin(saved);
      else promptName('加入房间', '请输入你的昵称（1–8 个字符）', '', applyJoin);
    });
    $('#room-leave').onclick = async () => {
      const s = mySeatInRoom();
      if (s === null) return;
      let handedOver = false;
      const isTeam = room.roomMode === 'team';
      const ok = await saveRoom(draft => {
        draft.members[s] = null;
        const playing = draft.game && draft.game.status === 'playing';
        // 非对局中房主离开时，把房主身份顺位交给仍在座位上的玩家。
        // 联棋优先交给同队队友（座位 2），保持黑/白队座位映射不变。
        if (!playing && s === 0) {
          for (const t of (isTeam ? [2, 1, 3] : [1])) {
            if (draft.members[t]) {
              draft.members[0] = draft.members[t]; draft.members[t] = null; handedOver = true; break;
            }
          }
        }
      });
      renderRoom();
      if (ok) toast(handedOver ? '已离开，房主已转交给对方' : '已离开座位');
      else toast('离开失败，请重试');
    };
    $('#room-timer-switch').onclick = async () => {
      if (mySeat !== 0) { toast('仅房主可修改本局配置'); return; }
      const next = !(room.config || DEFAULT_CONFIG).timerEnabled;
      $('#room-timer-switch').classList.toggle('on', next);
      $('#room-timer-switch').setAttribute('aria-checked', String(next));
      $('#timer-options').classList.toggle('hidden', !next);
      playTap();
      const ok = await saveRoom(draft => { draft.config.timerEnabled = next; });
      if (!ok) toast('计时设置失败，请重试');
      renderRoom();
    };
    $$('#time-mode-row button').forEach(b => b.onclick = () => setTimeMode(b.dataset.mode));
    $$('#game-time-quick button').forEach(b => b.onclick = () => setGameMinutes(Number(b.dataset.min)));
    $$('#move-time-quick button').forEach(b => b.onclick = () => setMoveMinutes(Number(b.dataset.min)));
    $$('#increment-time-quick button').forEach(b => b.onclick = () => setIncrementSec(Number(b.dataset.sec)));
    $('#game-minutes').onchange = () => setGameMinutes($('#game-minutes').value);
    $('#move-minutes').onchange = () => setMoveMinutes($('#move-minutes').value);
    $('#increment-sec').onchange = () => setIncrementSec($('#increment-sec').value);
    $('#room-start').onclick = () => startRoomGame(false);
    $('#room-shuffle').onclick = () => startRoomGame(true);
    $('#room-continue').onclick = () => {
      if (!room.game) return;
      window.history.replaceState(null, '', location.pathname + location.search + '#/game/room/' + room.code);
      enterGameView();
    };

    /* 棋局洞察：对局页入口已移除，统一从顶部导航进入；仍可用「载入当前对局」 */
    $('#insight-load-current').onclick = insightLoadCurrent;
    // 文本框为唯一真源：粘贴/键入时实时同步摆棋棋盘，避免出现「文本框有棋谱、棋盘 0 手」的假不一致。
    const insightInput = $('#insight-input');
    if (insightInput) insightInput.addEventListener('input', syncSetupFromInput);
    // 「开始洞察 / 填入示例」改由 document 级事件委托处理（见下方 delegateInsightButtons），
    // 避免 bind() 中途抛错导致按钮彻底失效、点下去毫无反应。
    $('#insight-first').onclick = () => { insightPos = 0; insightRender({ scrollList: true }); };
    $('#insight-prev').onclick = () => { insightPos = Math.max(0, insightPos - 1); insightRender({ scrollList: true }); };
    $('#insight-next').onclick = () => { insightPos = Math.min(insightMoves.length, insightPos + 1); insightRender({ scrollList: true }); };
    $('#insight-last').onclick = () => { insightPos = insightMoves.length; insightRender({ scrollList: true }); };
    $('#insight-only-mistakes').onclick = e => {
      insightOnlyMistakes = !insightOnlyMistakes;
      e.currentTarget.setAttribute('aria-pressed', insightOnlyMistakes ? 'true' : 'false');
      e.currentTarget.textContent = insightOnlyMistakes ? '显示全部' : '只看失误';
      insightRender();
    };
    $('#insight-stop').onclick = insightTogglePause;
    $('#insight-export-pdf').onclick = exportInsightPDF;
    $('#insight-reedit').onclick = () => {
      if (insightPoolActive) insightPoolTerminate();
      if (insightWorker) insightWorker.postMessage({ cmd: 'halt' });
      insightToken++;
      insightBusy = false; insightPaused = false; insightPausedAt = 0;
      syncInsightControls();
      const synced = syncSetupFromInput();
      $('#insight-work').classList.add('hidden');
      $('#insight-entry').classList.remove('hidden');
      $('#insight-status').textContent = synced
        ? '已回到录入：文本框与摆棋棋盘已同步为当前 ' + setupMoves.length + ' 手。'
        : '已回到录入：请先修正文本框中的棋谱。';
    };
  }

  // 复盘高频快捷键：←/→ 切手、F 下一个失误、1–6 跳评级档；输入框内不拦截。
  document.addEventListener('keydown', e => {
    if (!$('#view-insight') || $('#view-insight').classList.contains('hidden')) return;
    const tag = String((e.target && e.target.tagName) || '').toLowerCase();
    if (tag === 'input' || tag === 'textarea' || tag === 'select' || (e.target && e.target.isContentEditable)) return;
    // v19：不拦截浏览器组合键（Ctrl+F 查找、Ctrl+R 刷新、Meta/Alt 快捷键等）。
    if (e.ctrlKey || e.metaKey || e.altKey) return;
    if (e.key === 'ArrowLeft') { insightPos = Math.max(0, insightPos - 1); insightRender({ scrollList: true }); }
    else if (e.key === 'ArrowRight') { insightPos = Math.min(insightMoves.length, insightPos + 1); insightRender({ scrollList: true }); }
    else if (e.key === 'f' || e.key === 'F') { insightJumpNextMistake(); }
    else if (/^[1-6]$/.test(e.key)) { insightJumpGrade(Number(e.key)); }
    else return;
    e.preventDefault();
  });

  // 补一个白方玩家卡片：与黑方卡并列放在棋盘上方（桌面/手机一致），改布局后仍按 id 更新，不影响逻辑。
  function ensureWhiteCard() {
    if ($('#player-white')) return;
    const top = $('#player-top');
    const white = document.createElement('aside');
    white.className = 'player-card'; white.id = 'player-white';
    white.innerHTML = '<div class="player-avatar white"><span>●</span></div><div class="player-main"><div class="player-name">白方 <span class="turn-pill">思考中</span><span class="player-nick"></span></div><div class="player-sub">后手 · WHITE</div></div><div class="player-clock"><span class="clock-time">--:--</span><span class="clock-move"></span><span class="clock-ring"><svg viewBox="0 0 40 40"><circle cx="20" cy="20" r="17"/><circle class="progress" cx="20" cy="20" r="17"/></svg></span></div>';
    const bar = $('#players-bar') || top.parentNode;
    bar.appendChild(white);
  }

  ensureWhiteCard(); bind(); renderHome();
  try { qjEnhanceSelects(document); } catch (e) {}
  setTimeout(() => { try { qjEnhanceSelects(document); } catch (e) {} }, 60);

  // 录入页版本印记：任何截图都能直接看出跑的是哪一版前端。
  (function stampBuild() {
    const el = $('#ie-build');
    if (el) el.textContent = '界面 ' + QJ_BUILD;
  })();

  // 关键按钮用 document 级捕获委托：绑定失效、按钮被包裹层改结构都不会让点击失灵；
  // 真实鼠标点击与键盘回车（button 默认行为）都会走到这里。
  document.addEventListener('click', function (e) {
    const t = e.target;
    const hit = (t && t.closest) ? t.closest('#insight-start, #insight-demo') : null;
    if (!hit) return;
    e.preventDefault();
    e.stopPropagation();
    if (hit.id === 'insight-start') insightStart();
    else setInsightInput('H8H9J9I8J8I7H7J10I9J7K8I10', '示例棋谱');
  }, true);
  // 注册 Service Worker（提供 COOP/COEP 多线程隔离 + 静态缓存）。
  // 尽早注册（不等 window load），sw.js 只有 ~14KB，优先下载可让国内慢速下尽早拿到多线程隔离。
  if ('serviceWorker' in navigator) {
    navigator.serviceWorker.register('./sw.js?v=10', { updateViaCache: 'none' }).then(function (reg) {
      try { reg.update(); } catch (e) {}
      reg.addEventListener('updatefound', function () { try { reg.update(); } catch (e) {} });

      // 首次加载时页面在 SW 接管前已返回（无 COOP/COEP），等 SW 接管后自动刷新一次拿到隔离头。
      // 防死循环：1 分钟内最多 2 次；刷新前落盘拆棋局面/规则，若正在分析则刷新后自动续算。
      function isoReload() {
        var coiNow = typeof crossOriginIsolated !== 'undefined' ? !!crossOriginIsolated : false;
        if (coiNow) {
          try {
            sessionStorage.removeItem('qj_iso_reload_attempts_v10');
            sessionStorage.removeItem('qj_iso_reload_givenup');
          } catch (e) {}
          return;
        }
        if (/[?&]nomulti=1/.test(location.search || '')) return;
        if (!navigator.serviceWorker.controller) return;
        var KEY = 'qj_iso_reload_attempts_v10';
        var arr = [];
        try { arr = JSON.parse(sessionStorage.getItem(KEY) || '[]') || []; } catch (e) { arr = []; }
        var now = Date.now();
        arr = arr.filter(function (t) { return now - Number(t) < 60000; });
        if (arr.length >= 2) {
          try { sessionStorage.setItem('qj_iso_reload_givenup', '1'); } catch (e) {}
          try { if (window.__qjResumeWarm) window.__qjResumeWarm(); } catch (e) {}
          return;
        }
        arr.push(now);
        try {
          sessionStorage.setItem(KEY, JSON.stringify(arr));
          sessionStorage.removeItem('qj_sw_iso_reload');
          if (typeof anSaveAnalysisState === 'function') anSaveAnalysisState();
          if (typeof anRunning !== 'undefined' && anRunning) sessionStorage.setItem('qj_iso_resume_an', '1');
        } catch (e) {}
        // 等 SW clients.claim() 完全稳定再重载，避免在 claim 竞态窗口内发出不带隔离头的请求
        setTimeout(function () {
          var still = typeof crossOriginIsolated === 'undefined' || !crossOriginIsolated;
          if (still) location.reload();
        }, 1500);
      }
      if (navigator.serviceWorker.controller) setTimeout(isoReload, 300);
      else {
        navigator.serviceWorker.addEventListener('controllerchange', function () { setTimeout(isoReload, 300); }, { once: true });
        reg.ready.then(function () { setTimeout(isoReload, 600); });
      }
    }).catch(function () {
      window.__qjSwFailed = true;
      try { if (window.__qjResumeWarm) window.__qjResumeWarm(); } catch (e) {}
    });
  }
  // 在线状态心跳与本地时效刷新（资源点治理：心跳 5s→8s，本地 UI 刷新保持 5s 不消耗云调用）
  setInterval(heartbeat, 8000);
  setInterval(refreshPresenceUI, 5000);
  restoreAuth().then(initialRoute);
  // 之前成功加载过引擎的桌面回访用户：首页空闲时后台预热（不弹遮罩、不打扰操作），
  // 点进拆棋/洞察/解题直接可用；确认本机还有权重缓存才启动，不会在首页偷偷重下 38MB。
  // v285：应用脚本一就绪立刻在空闲时预热引擎（旧实现固定等 350ms），
  // 回访桌面端用户点进拆棋页时多数已预热完成，不再干等引擎启动。
  try {
    if (localStorage.getItem('qj_engine_ready_once') === '1' &&
        !document.documentElement.classList.contains('is-mobile')) {
      anWarmTries = 0;
      anScheduleWarmEngine(0);
    }
  } catch (e) {}

  // 自检入口（诊断用）：
  //   ?autotest=1 → 复现「连珠 RIF + 49 手全谱」（曾触发 b is not defined 的场景）
  //   ?autotest=2 → 无禁手 + 10 手短谱
  // 结果与任何报错都写进标题栏，便于无人值守核对。
  if (/[?&]autotest=[12]/.test(location.search)) {
    const RIF_CODE = 'H8H7G9I7I8J8J7H6K9H9G5G8F7I6J5I5I4H3H5J3G6E8G7J10I10G3I3H4F2K7G6H12I11I12H10J12E7F8D7C7K12H13K10G12F12E10F9F11K11I14';
    const useRif = /[?&]autotest=1/.test(location.search);
    setTimeout(function () {
      try {
        const ruleEl = $('#insight-rule');
        if (ruleEl && useRif) {
          const want = 'rif';
          const has = Array.prototype.some.call(ruleEl.options, o => o.value === want);
          if (has) { ruleEl.value = want; ruleEl.dispatchEvent(new Event('change', { bubbles: true })); }
        }
        const inp = $('#insight-input');
        if (inp) {
          inp.value = useRif ? RIF_CODE : 'H8H9J9I8J8I7H7J10I9J7K8I10';
          inp.dispatchEvent(new Event('input', { bubbles: true }));
        }
        // 自检必须真跑引擎：清掉本机洞察缓存，否则命中缓存会直接「秒开」跳过分析，
        // 并行探针停在 0、rows 无引擎数据，被误判成「多线程失效」。自检就是要测真实链路。
        try { localStorage.removeItem(INSIGHT_CACHE_KEY); } catch (e) {}
        const btn = $('#insight-start');
        if (btn) btn.click();
        const report = function () {
          const st = $('#insight-status');
          const pg = $('#insight-progress-text');
          // 抽第一手已算出的引擎结果，确认「只摆子不分析」时数据到底有没有写进 row。
          let dataProbe = '';
          try {
            const r = insightRows.find(x => x && !x.opening && (x.blackWin !== null || x.eval || (x.pv && x.pv.length)));
            if (r) dataProbe = ' · 首算手 bw=' + r.blackWin + ' eval=' + (r.eval || '-') + ' pv=' + ((r.pv || []).length);
            else if (insightRows.length) dataProbe = ' · 已录' + insightRows.length + '手但无引擎数据';
            // ★ v26 诊断：分别统计 row 里有胜率的手数、逐手列表 DOM 真正渲染出的百分比数、详情卡是否有 L 值。
            // 用来区分「数据没算出来」和「算出来了但界面没渲染出来」——用户截图正是后者。
            const withWin = insightRows.filter(x => x && !x.opening && x.blackWin !== null && x.blackWin !== undefined).length;
            const list = document.getElementById('insight-move-list');
            const domPct = list ? (list.textContent.match(/\d+%/g) || []).length : -1;
            const detailTxt = (document.getElementById('insight-move-detail') || {}).textContent || '';
            const hasL = /\d\.\d{3}/.test(detailTxt);
            dataProbe += ' · rows有胜率=' + withWin + ' / 列表百分比DOM=' + domPct +
              ' · 详情L值=' + (hasL ? '有' : '无') +
              ' · insightAnalysis=' + (insightAnalysis ? (insightAnalysis.moves || []).length : 'null') +
              ' · busy=' + insightBusy;
            try {
              const pc = insightParallelCaps();
              dataProbe += ' · 并行能力=' + pc.cores + '/' + pc.shards +
                ' 上次并行=' + (window.__qjParallelLast || 0);
            } catch (e) {}
          } catch (e) { dataProbe += ' · probeErr=' + (e && e.message); }
          if (!/^⚠/.test(document.title)) {
            document.title = 'AUTOTEST·' + (pg ? ('进度 ' + pg.textContent + ' · ') : '') +
              (st ? st.textContent.slice(0, 48) : '无状态') + dataProbe;
          }
        };
        setTimeout(report, 800);
        // 多 Worker 分片常在 20s 后才收齐，旧固定打点会让标题停在「并行洞察中」误判卡死。
        // 自检标题持续刷新到 busy 结束（或最多 3 分钟），便于无人值守核对最终结果。
        var autoTicks = 0;
        var autoTimer = setInterval(function () {
          report();
          autoTicks++;
          if ((!insightBusy && autoTicks > 2) || autoTicks >= 120) clearInterval(autoTimer);
        }, 1500);
      } catch (e) { qjReportError('自检脚本执行失败', e); }
    }, 1200);
  }

  // 解题引擎链路自检（诊断用）：?puzdiag=1
  // 自动摆一道有 4 连黑的题、玩家落一手，然后把 boot / 引擎应手 / 错误横幅写进标题栏，
  // 用来区分「玩家点击没生效」「引擎没启动」「引擎没回包」三种故障。
  if (/[?&]puzdiag=1/.test(location.search)) {
    setTimeout(function () {
      const title = s => { try { document.title = 'PUZDIAG ' + s; } catch (e) {} };
      try {
        puzzleInit();
        puzzleSet = { id: 'puzdiag', name: '引擎链路诊断' };
        puzzleSource = [{ b: [[10,7],[11,7],[12,7],[13,7]], w: [[10,8],[11,8]], s: 'b' }];
        puzzleItems = puzzleSource.slice();
        puzzleIdx = 0; puzzleBookMode = null;
        puzzleLoadCurrent();
        const before = puzzleState.moves.length;
        puzzleBoardClick(2, 2);
        let ticks = 0;
        const timer = setInterval(function () {
          ticks++;
          const bannerEl = $('#qj-banner');
          const banner = bannerEl && !bannerEl.hidden ? String(bannerEl.textContent || '') : '';
          const st = $('#puzzle-status');
          const status = st ? String(st.textContent || '').slice(0, 40) : '';
          const moves = puzzleState ? puzzleState.moves.length : -1;
          title('t=' + ticks + ' boot=' + (!!insightBooted) + ' fail=' + (!!insightBootFailed) +
            ' moves=' + before + '>' + moves + ' busy=' + (!!puzzleBusy) +
            ' status=' + status + ' banner=' + banner.slice(0, 40) +
            ' log=' + puzzleDiagLog.slice(-3).join('|'));
          if (moves >= before + 2 || insightBootFailed || banner || ticks >= 240) clearInterval(timer);
        }, 500);
      } catch (e) { title('ERR ' + (e && e.message || e)); }
    }, 1200);
  }
})();
