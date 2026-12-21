/* 棋间五子棋 · 棋谱库统一加载器（局面检索 Worker / 主线程兜底共用）
 *
 * 加载顺序：
 *  1) 先读 Cache Storage 里的 gzip 棋谱库（wzq-library-v1，与棋谱库页面共用），
 *     命中后只需解压 + 解析，无需重新下载 68MB；
 *  2) 未命中时并发竞速三条线路：本站 GitHub Pages / GitHub Raw / gh-proxy 镜像，
 *     哪条先送回合法 JSON 开头就用哪条，其余立刻中止；
 *  3) 下载中途如果线路卡住或速度过慢，自动切换剩余线路；最后一条线路不再中途切换，
 *     避免把本身较慢但能用的线路也误杀；
 *  4) JSON 解析成功后把原始字节 gzip 压缩写回 wzq-library-v1，下次打开棋谱库页面
 *     或再次局面检索都直接命中缓存。
 */
(function (root) {
  'use strict';
  if (root.RenjuLibraryLoader) return;

  var LIB_REV = '2026-12-05';
  var RAW_TOTAL = 67876684; // renju-library.json 未压缩字节数
  var CACHE_NAME = 'wzq-library-v1';
  var RAW_BASE = 'https://raw.githubusercontent.com/lks524617/wuziqi-room/main/renju-library.json';
  var PROXY_BASE = 'https://gh-proxy.com/' + RAW_BASE;

  function cacheKey() {
    try { return new URL('renju-library.json?librev=' + encodeURIComponent(LIB_REV), root.location.href).href; }
    catch (e) { return 'renju-library.json?librev=' + encodeURIComponent(LIB_REV); }
  }

  function concat(chunks, total) {
    var all = new Uint8Array(total), off = 0;
    for (var i = 0; i < chunks.length; i++) { all.set(chunks[i], off); off += chunks[i].length; }
    return all;
  }

  async function gzipBytes(bytes) {
    if (typeof CompressionStream === 'undefined') return null;
    var stream = new Blob([bytes]).stream().pipeThrough(new CompressionStream('gzip'));
    return new Uint8Array(await new Response(stream).arrayBuffer());
  }

  async function gunzipBytes(bytes) {
    if (typeof DecompressionStream === 'undefined') throw new Error('no DecompressionStream');
    var stream = new Blob([bytes]).stream().pipeThrough(new DecompressionStream('gzip'));
    return new Uint8Array(await new Response(stream).arrayBuffer());
  }

  async function forgetCache() {
    try {
      if (typeof caches === 'undefined') return;
      var c = await caches.open(CACHE_NAME);
      await c.delete(cacheKey());
    } catch (e) {}
  }

  async function readCachedBytes() {
    try {
      if (typeof caches === 'undefined') return null;
      var c = await caches.open(CACHE_NAME);
      var hit = await c.match(cacheKey());
      if (!hit) return null;
      var enc = (hit.headers.get('x-wzq-encoding') || '').toLowerCase();
      var buf = await hit.arrayBuffer();
      if (!buf || buf.byteLength < 1024) throw new Error('缓存为空');
      var bytes = new Uint8Array(buf);
      if (enc === 'gzip') bytes = await gunzipBytes(bytes);
      if (bytes.byteLength < 1000000) throw new Error('缓存不完整');
      return bytes;
    } catch (e) {
      await forgetCache();
      return null;
    }
  }

  async function writeCache(bytes) {
    if (typeof caches === 'undefined') return;
    try {
      var payload = bytes, enc = '';
      try {
        var gz = await gzipBytes(bytes);
        if (gz && gz.byteLength > 1024) { payload = gz; enc = 'gzip'; }
      } catch (e) {}
      var c = await caches.open(CACHE_NAME);
      await c.put(new Request(cacheKey()), new Response(payload, {
        status: 200,
        headers: {
          'Content-Type': 'application/json; charset=utf-8',
          'X-WZQ-Encoding': enc,
          'X-WZQ-Saved': String(Date.now())
        }
      }));
    } catch (e) {}
  }

  function shareFrom(shareCode) {
    if (shareCode) return shareCode;
    try {
      var u = new URL(root.location.href);
      return u.searchParams.get('sharecode') || '';
    } catch (e) { return ''; }
  }

  function buildSources(shareCode) {
    var sc = shareFrom(shareCode);
    var same = 'renju-library.json' + (sc ? '?sharecode=' + encodeURIComponent(sc) : '');
    try { same = new URL(same, root.location.href).href; } catch (e) {}
    return [
      { id: 'site', label: '本站', url: same },
      { id: 'raw', label: '备用线路', url: RAW_BASE },
      { id: 'proxy', label: '备用镜像', url: PROXY_BASE }
    ];
  }

  function readWithTimeout(reader, ms, ctl) {
    return new Promise(function (resolve, reject) {
      var done = false;
      var timer = setTimeout(function () {
        if (done) return; done = true;
        try { ctl && ctl.abort(); } catch (e) {}
        reject(new Error('读取超时'));
      }, ms);
      reader.read().then(function (step) {
        if (done) return; done = true; clearTimeout(timer); resolve(step);
      }, function (err) {
        if (done) return; done = true; clearTimeout(timer); reject(err);
      });
    });
  }

  function looksLikeJson(bytes) {
    if (!bytes || !bytes.length) return false;
    var tip = new TextDecoder('utf-8').decode(bytes.slice(0, 64)).replace(/^\uFEFF/, '').trim();
    return /^\{/.test(tip);
  }

  // 打开一条线路并读到第一块数据；首块就校验内容，避免把 HTML 错误页当数据。
  async function openSource(src, ctl) {
    var res = await fetch(src.url, { signal: ctl.signal, credentials: 'omit', cache: 'default' });
    if (!res.ok) throw new Error('HTTP ' + res.status);
    var headerLen = Number(res.headers.get('content-length')) || 0;
    // 浏览器 fetch 会自动解压，Reader 读到的是解压后的字节；压缩响应的 Content-Length（约 9MB）
    // 不能当真，否则进度会显示「17.5 / 9.0MB」卡在 99%。只有长度接近原始库大小才采用。
    var total = (headerLen > 20000000 && headerLen <= 80000000) ? headerLen : RAW_TOTAL;
    if (!res.body || !res.body.getReader) {
      var buf = new Uint8Array(await res.arrayBuffer());
      if (!buf.byteLength) throw new Error('空响应');
      if (!looksLikeJson(buf)) throw new Error('返回内容异常');
      return { res: res, reader: null, first: buf, total: buf.byteLength };
    }
    var reader = res.body.getReader();
    var first = await readWithTimeout(reader, 8000, ctl);
    if (!first || first.done || !first.value || !first.value.length) throw new Error('空响应');
    if (!looksLikeJson(first.value)) throw new Error('返回内容异常');
    return { res: res, reader: reader, first: first.value, total: total };
  }

  function raceFirstChunk(sources) {
    return new Promise(function (resolve, reject) {
      var settled = false, pending = sources.length, lastErr = null, ctrls = [];
      function failOne(err) {
        if (err) lastErr = err;
        if (settled) return;
        if (--pending <= 0) { settled = true; reject(lastErr || new Error('全部线路不可用')); }
      }
      sources.forEach(function (src) {
        var ctl = (typeof AbortController !== 'undefined') ? new AbortController() : null;
        if (ctl) ctrls.push(ctl);
        var finished = false;
        var timer = setTimeout(function () {
          if (finished || settled) return; finished = true;
          try { ctl && ctl.abort(); } catch (e) {}
          failOne(new Error('连接超时'));
        }, 8000);
        openSource(src, ctl).then(function (stream) {
          if (finished) { try { ctl && ctl.abort(); } catch (e) {} return; }
          finished = true; clearTimeout(timer);
          if (settled) { try { ctl && ctl.abort(); } catch (e) {} return; }
          settled = true;
          ctrls.forEach(function (c) { try { if (c !== ctl) c.abort(); } catch (e) {} });
          resolve({ src: src, ctl: ctl, stream: stream });
        }, function (err) {
          if (finished) return; finished = true; clearTimeout(timer);
          failOne(err);
        });
      });
    });
  }

  function makeProgress(onProgress) {
    var last = 0;
    return function (done, total, force) {
      var now = Date.now();
      if (!force && now - last < 150) return;
      last = now;
      if (typeof onProgress === 'function') onProgress('load', done, total || RAW_TOTAL);
    };
  }

  async function readStreamBody(winner, src, canSwitchAway, onProgress) {
    var st = winner.stream;
    var chunks = [st.first];
    var received = st.first.length;
    var total = st.total || RAW_TOTAL;
    var report = makeProgress(onProgress);
    report(received, total, true);
    var reader = st.reader;
    if (!reader) return concat(chunks, received);
    var startedAt = Date.now();
    var winStart = startedAt, winBytes = received;
    while (true) {
      var step = await readWithTimeout(reader, 8000, winner.ctl);
      if (step.done) break;
      if (!step.value || !step.value.length) continue;
      chunks.push(step.value);
      received += step.value.length;
      report(received, total, false);
      if (canSwitchAway) {
        var now = Date.now();
        // 5 秒内拿不到 300KB（约 60KB/s 以下），或窗口内几乎停住，尽快换线路
        if (now - startedAt > 4500 && received < 300000) {
          var slowErr = new Error('线路过慢'); slowErr.__slow = true; throw slowErr;
        }
        if (now - winStart > 5000) {
          if (received - winBytes < 500000) {
            var slowErr2 = new Error('线路过慢'); slowErr2.__slow = true; throw slowErr2;
          }
          winStart = now; winBytes = received;
        }
      }
    }
    report(received, total, true);
    return concat(chunks, received);
  }

  async function downloadOnce(sources, onProgress) {
    var skipped = {};
    var lastErr = null;
    while (true) {
      var remaining = sources.filter(function (s) { return !skipped[s.id]; });
      if (!remaining.length) throw lastErr || new Error('棋谱库线路均不可用');
      var winner = await raceFirstChunk(remaining);
      var src = winner.src;
      // 还有别的线路可换时才做慢速切换；最后一条线让它跑完。
      var canSwitchAway = remaining.length > 1;
      if (typeof onProgress === 'function') {
        var reportStart = makeProgress(onProgress);
        reportStart(0, RAW_TOTAL, true);
      }
      try {
        var bytes = await readStreamBody(winner, src, canSwitchAway, onProgress);
        return { bytes: bytes, source: src };
      } catch (e) {
        lastErr = e;
        skipped[src.id] = 1;
        try { winner.ctl && winner.ctl.abort(); } catch (x) {}
        if (remaining.length <= 1) throw lastErr;
      }
    }
  }

  async function downloadWithRetry(sources, onProgress) {
    var lastErr = null;
    for (var round = 0; round < 2; round++) {
      try { return await downloadOnce(sources, onProgress); }
      catch (e) {
        lastErr = e;
        if (round === 0) await new Promise(function (r) { setTimeout(r, 600); });
      }
    }
    throw lastErr || new Error('下载失败');
  }

  function parseGameJson(bytes) {
    var text = new TextDecoder('utf-8').decode(bytes);
    var json = JSON.parse(text);
    if (!json || !Array.isArray(json.games) || !json.games.length) throw new Error('棋谱库数据格式异常');
    return json;
  }

  /* 读取整份棋谱库。onProgress(phase, done, total)：
   *  phase='cache'（准备读缓存）、'load'（下载进度，字节）、'parse'（解析 JSON）。 */
  async function loadJson(shareCode, onProgress) {
    var cb = (typeof onProgress === 'function') ? onProgress : function () {};
    cb('cache', 0, 0);
    var cached = await readCachedBytes();
    if (cached) {
      cb('parse', 0, 0);
      try {
        var cj = parseGameJson(cached);
        return { json: cj, fromCache: true, source: 'cache' };
      } catch (e) {
        await forgetCache();
      }
    }
    var res = await downloadWithRetry(buildSources(shareCode), cb);
    cb('parse', 0, 0);
    var json;
    try { json = parseGameJson(res.bytes); }
    catch (e) { throw new Error('棋谱库数据异常：' + ((e && e.message) || e)); }
    // 解析成功后再写缓存，避免把半截 / 损坏数据存进去；写缓存不阻塞本次检索。
    writeCache(res.bytes);
    return { json: json, fromCache: false, source: (res.source && res.source.id) || '' };
  }

  root.RenjuLibraryLoader = {
    CACHE_NAME: CACHE_NAME,
    RAW_TOTAL: RAW_TOTAL,
    cacheKey: cacheKey,
    readCachedBytes: readCachedBytes,
    writeCache: writeCache,
    loadJson: loadJson
  };
})(typeof self !== 'undefined' ? self : this);
