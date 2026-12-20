/* 棋间五子棋 · 职业棋谱库加载 Worker
 *
 * 职责：
 *  1) 先读本地 Cache Storage 缓存（gzip 压缩存，约 9.5MB），命中后直接解压解析；
 *  2) 没有缓存时流式下载 68MB 的 renju-library.json，边下边推进度；
 *  3) 本站 GitHub Pages 优先，1.2 秒没拿到首块数据就并发启用 GitHub Raw 备用线路，
 *     中途卡顿 / 速度过慢也会自动切换，避免国内访问 Pages 大文件卡死；
 *  4) JSON.parse 放在 Worker 里做，主线程不卡顿；解析成功后把原始数据压缩写回缓存，
 *     下次打开棋谱库无需再联网下载。
 */
'use strict';

var LIB_REV = '2026-12-05';
var RAW_TOTAL = 67876684; // renju-library.json 未压缩字节数，用于估算进度
var CACHE_NAME = 'wzq-library-v1';
var CACHE_KEY = (function () {
  try { return new URL('renju-library.json?librev=' + encodeURIComponent(LIB_REV), self.location.href).href; }
  catch (e) { return 'renju-library.json?librev=' + encodeURIComponent(LIB_REV); }
})();
var RAW_BASE = 'https://raw.githubusercontent.com/lks524617/wuziqi-room/main/renju-library.json';
var PROXY_BASE = 'https://gh-proxy.com/' + RAW_BASE;

var loading = null;
var loaded = null;
var lastPostAt = 0;

function post(msg) {
  try { self.postMessage(msg); } catch (e) {}
}

function postStatus(phase, text, extra) {
  var m = { evt: 'status', phase: phase, text: text };
  if (extra) for (var k in extra) m[k] = extra[k];
  post(m);
}

function sharecodeFromSelf() {
  try {
    var u = new URL(self.location.href);
    return u.searchParams.get('sharecode') || '';
  } catch (e) {
    var m = /[?&]sharecode=([^&]+)/.exec(self.location.search || '');
    return m ? decodeURIComponent(m[1]) : '';
  }
}

function buildSources(shareCode) {
  var sc = shareCode || sharecodeFromSelf();
  var same = 'renju-library.json' + (sc ? '?sharecode=' + encodeURIComponent(sc) : '');
  try { same = new URL(same, self.location.href).href; } catch (e) {}
  return [
    { id: 'site', label: '本站', url: same },
    { id: 'raw', label: '备用线路', url: RAW_BASE },
    { id: 'proxy', label: '备用镜像', url: PROXY_BASE }
  ];
}

function u8Concat(chunks, total) {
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

async function readCachedBytes() {
  if (typeof caches === 'undefined') return null;
  var cache = null;
  try {
    cache = await caches.open(CACHE_NAME);
    var hit = await cache.match(CACHE_KEY);
    if (!hit) return null;
    var enc = (hit.headers.get('x-wzq-encoding') || '').toLowerCase();
    var buf = await hit.arrayBuffer();
    if (!buf || buf.byteLength < 1024) throw new Error('empty cache');
    var bytes = new Uint8Array(buf);
    if (enc === 'gzip') bytes = await gunzipBytes(bytes);
    if (bytes.byteLength < 1000000) throw new Error('cache too small');
    return bytes;
  } catch (e) {
    try { if (cache) await cache.delete(CACHE_KEY); } catch (x) {}
    return null;
  }
}

async function writeCache(bytes) {
  var ok = false;
  if (typeof caches !== 'undefined') {
    try {
      var payload = bytes, enc = '';
      try {
        var gz = await gzipBytes(bytes);
        if (gz && gz.byteLength > 1024) { payload = gz; enc = 'gzip'; }
      } catch (e) {}
      var cache = await caches.open(CACHE_NAME);
      await cache.put(new Request(CACHE_KEY), new Response(payload, {
        status: 200,
        headers: {
          'Content-Type': 'application/json; charset=utf-8',
          'X-WZQ-Encoding': enc,
          'X-WZQ-Saved': String(Date.now())
        }
      }));
      ok = true;
    } catch (e) {}
  }
  post({ evt: 'cached', ok: ok });
}

function parseBytes(bytes) {
  var text = new TextDecoder('utf-8').decode(bytes);
  var json = JSON.parse(text);
  if (!json || !Array.isArray(json.games) || !json.games.length) throw new Error('棋谱库数据格式异常');
  return json;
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

// 打开一条线路并读到第一块数据；首块就校验内容，避免把 HTML 错误页当数据。
async function openSource(src, ctl) {
  var res = await fetch(src.url, { signal: ctl.signal, credentials: 'omit', cache: 'default' });
  if (!res.ok) throw new Error('HTTP ' + res.status);
  var headerLen = Number(res.headers.get('content-length')) || 0;
  var total = headerLen > 20000000 ? headerLen : RAW_TOTAL;
  if (!res.body || !res.body.getReader) {
    var buf = new Uint8Array(await res.arrayBuffer());
    if (!buf.byteLength) throw new Error('空响应');
    var tip = new TextDecoder('utf-8').decode(buf.slice(0, 64)).replace(/^\uFEFF/, '').trim();
    if (!/^\{/.test(tip)) throw new Error('返回内容异常');
    return { res: res, reader: null, first: buf, total: buf.byteLength };
  }
  var reader = res.body.getReader();
  var first = await readWithTimeout(reader, 9000, ctl);
  if (!first || first.done || !first.value || !first.value.length) throw new Error('空响应');
  var head = new TextDecoder('utf-8').decode(first.value.slice(0, 64)).replace(/^\uFEFF/, '').trim();
  if (head && !/^\{/.test(head)) throw new Error('返回内容异常');
  return { res: res, reader: reader, first: first.value, total: total };
}

function reportProgress(received, total, src, force) {
  var now = Date.now();
  if (!force && now - lastPostAt < 120) return;
  lastPostAt = now;
  var pct = Math.max(0, Math.min(99, Math.floor(received / Math.max(total, 1) * 100)));
  post({ evt: 'progress', phase: 'network', done: received, total: total, pct: pct,
    source: src.id, sourceLabel: src.label });
}

// 在剩余线路里竞速首块：先启动第一条，1.2 秒还没拿到数据就并发启动下一条，
// 哪条先送来合法 JSON 开头就选哪条，其余立刻中止，避免重复下载整份大文件。
function raceFirstChunk(sources) {
  return new Promise(function (resolve, reject) {
    var done = false, started = 0, pending = 0, lastErr = null;
    var pendingCtrl = [];
    function cleanupLosers(winCtl) {
      for (var i = 0; i < pendingCtrl.length; i++) {
        var c = pendingCtrl[i];
        if (c !== winCtl) { try { c.abort(); } catch (e) {} }
      }
    }
    function launch() {
      if (done || started >= sources.length) return;
      var src = sources[started++];
      var ctl = (typeof AbortController !== 'undefined') ? new AbortController() : null;
      if (ctl) pendingCtrl.push(ctl);
      pending++;
      var ok = false;
      var hardTimer = setTimeout(function () {
        if (ok || done) return;
        try { ctl && ctl.abort(); } catch (e) {}
      }, 10000);
      openSource(src, ctl).then(function (stream) {
        ok = true; clearTimeout(hardTimer); pending--;
        if (done) { try { ctl && ctl.abort(); } catch (e) {} return; }
        done = true;
        cleanupLosers(ctl);
        resolve({ src: src, ctl: ctl, stream: stream });
      }, function (err) {
        ok = true; clearTimeout(hardTimer); pending--;
        lastErr = err;
        if (done) return;
        if (pending === 0) {
          if (started < sources.length) launch();
          else { done = true; reject(lastErr || new Error('全部线路不可用')); }
        }
      });
      if (started < sources.length) {
        var delay = started === 1 ? 1200 : 1600;
        setTimeout(function () { if (!done) launch(); }, delay);
      }
    }
    launch();
  });
}

async function readStreamBody(winner, src, canSwitchAway, onSlowSwitch) {
  var st = winner.stream;
  var chunks = [st.first];
  var received = st.first.length;
  var total = st.total || RAW_TOTAL;
  reportProgress(received, total, src, true);
  var reader = st.reader;
  if (!reader) return u8Concat(chunks, received);
  var t0 = Date.now();
  while (true) {
    var step = await readWithTimeout(reader, 12000, winner.ctl);
    if (step.done) break;
    if (!step.value || !step.value.length) continue;
    chunks.push(step.value);
    received += step.value.length;
    reportProgress(received, total, src, false);
    if (canSwitchAway && received < 3000000 && Date.now() - t0 > 5500) {
      try { reader.cancel(); } catch (e) {}
      try { winner.ctl && winner.ctl.abort(); } catch (e) {}
      if (onSlowSwitch) onSlowSwitch();
      throw new Error('线路过慢');
    }
  }
  reportProgress(received, total, src, true);
  return u8Concat(chunks, received);
}

async function downloadOnce(allSources, shareCode) {
  var failed = {};
  var lastErr = null;
  while (true) {
    var remaining = allSources.filter(function (s) { return !failed[s.id]; });
    if (!remaining.length) throw lastErr || new Error('棋谱库线路均不可用');
    var winner = null;
    try {
      winner = await raceFirstChunk(remaining);
    } catch (e) {
      lastErr = e;
      throw e;
    }
    var src = winner.src;
    var canSwitchAway = remaining.length > 1;
    postStatus('network', canSwitchAway ? '正在从' + src.label + '加载棋谱库…' : '正在加载棋谱库…',
      { source: src.id, sourceLabel: src.label });
    try {
      var bytes = await readStreamBody(winner, src, canSwitchAway, function () {
        postStatus('switch', '当前线路较慢，正在切换备用线路…');
      });
      return { bytes: bytes, source: src };
    } catch (e) {
      lastErr = e;
      failed[src.id] = 1;
      try { winner.ctl && winner.ctl.abort(); } catch (x) {}
      if (!allSources.some(function (s) { return !failed[s.id]; })) throw lastErr;
      postStatus('switch', '线路中断，正在切换备用线路…', { source: src.id });
    }
  }
}

async function downloadWithRetry(shareCode) {
  var sources = buildSources(shareCode);
  var lastErr = null;
  for (var round = 0; round < 2; round++) {
    try {
      return await downloadOnce(sources, shareCode);
    } catch (e) {
      lastErr = e;
      if (round === 0) {
        postStatus('retry', '加载不顺畅，正在重试…');
        await new Promise(function (r) { setTimeout(r, 700); });
      }
    }
  }
  throw lastErr || new Error('下载失败');
}

async function loadLibrary(shareCode) {
  postStatus('cache', '正在读取本地缓存…');
  var cached = await readCachedBytes();
  if (cached) {
    try {
      postStatus('parse', '正在解析本地缓存…');
      var libCached = parseBytes(cached);
      return { lib: libCached, fromCache: true, source: 'cache' };
    } catch (e) {
      try { var c = await caches.open(CACHE_NAME); await c.delete(CACHE_KEY); } catch (x) {}
    }
  }

  var res = await downloadWithRetry(shareCode);
  postStatus('parse', '下载完成，正在解析棋谱库…');
  var lib = parseBytes(res.bytes);
  // 解析成功后再落盘缓存，避免把半截/损坏数据缓存起来。
  writeCache(res.bytes);
  return { lib: lib, fromCache: false, source: res.source.id };
}

self.addEventListener('message', function (e) {
  var m = (e && e.data) || {};
  if (m.cmd === 'load') {
    if (loaded) { post({ evt: 'ready', lib: loaded, fromCache: true, source: 'memory' }); return; }
    if (loading) return;
    loading = loadLibrary(m.shareCode || '').then(function (out) {
      loaded = out.lib;
      loading = null;
      post({ evt: 'ready', lib: out.lib, fromCache: !!out.fromCache, source: out.source || '' });
      // 网络加载时保留 worker 直到 writeCache 写完缓存，主线程收到 cached 事件后再终止；
      // 先把解析结果引用释放掉，避免主线程已拿到数据还占两份内存。
      if (!out.fromCache) { loaded = null; out.lib = null; }
    }, function (err) {
      loading = null;
      post({ evt: 'error', message: String((err && err.message) || err || '未知错误') });
    });
    return;
  }
  if (m.cmd === 'ping') {
    post({ evt: 'pong', loaded: !!loaded, total: loaded && loaded.games ? loaded.games.length : 0 });
  }
});