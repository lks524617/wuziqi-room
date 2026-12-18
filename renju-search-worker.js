/* 棋谱库局面检索 Worker
 * 主线程只管点按钮；这里负责：载入 renju-library.json（68MB，带进度）→ 建立归一化索引 →
 * 按「同一手数局面完全相同」检索 → 只回传展示用的精简字段。
 * 放到 Worker 里的原因：68MB 的 JSON.parse 与 16 万局的扫描会把主线程卡住好几秒，
 * 拆棋页的棋盘/引擎交互不能被打断。
 */
'use strict';

importScripts('renju-search.js' + (self.location && self.location.search ? self.location.search : ''));

var RS = self.RenjuSearch || {};
var games = null;
var norms = null;
var loading = null;
var loadError = '';
var loadedAt = 0;

function post(msg) {
  try { self.postMessage(msg); } catch (e) {}
}

function sharecode() {
  try {
    var u = new URL(self.location.href);
    return u.searchParams.get('sharecode') || '';
  } catch (e) {
    var m = /[?&]sharecode=([^&]+)/.exec(self.location.search || '');
    return m ? decodeURIComponent(m[1]) : '';
  }
}

function libraryUrl() {
  var sc = sharecode();
  // 不带构建号参数：68MB 的棋谱库应当在浏览器缓存里复用，不能每次发版都重下
  return 'renju-library.json' + (sc ? '?sharecode=' + encodeURIComponent(sc) : '');
}

// 流式读取，按已下载字节数推进度；环境不支持 ReadableStream 时退回 res.text()
async function fetchText(url, onProgress) {
  var res = await fetch(url, { credentials: 'same-origin' });
  if (!res.ok) throw new Error('HTTP ' + res.status);
  var total = Number(res.headers.get('content-length')) || 0;
  if (!res.body || !res.body.getReader) return await res.text();
  var reader = res.body.getReader();
  var chunks = [], received = 0, lastPush = 0;
  while (true) {
    var step = await reader.read();
    if (step.done) break;
    chunks.push(step.value);
    received += step.value.length;
    var now = Date.now();
    if (now - lastPush > 200) { lastPush = now; onProgress(received, total); }
  }
  onProgress(received, total || received);
  var all = new Uint8Array(received), off = 0;
  for (var i = 0; i < chunks.length; i++) { all.set(chunks[i], off); off += chunks[i].length; }
  return new TextDecoder('utf-8').decode(all);
}

function ensureLibrary() {
  if (games) return Promise.resolve(games);
  if (loading) return loading;
  loading = (async function () {
    loadError = '';
    post({ evt: 'progress', phase: 'load', done: 0, total: 0 });
    var text = await fetchText(libraryUrl(), function (done, total) {
      post({ evt: 'progress', phase: 'load', done: done, total: total });
    });
    post({ evt: 'progress', phase: 'parse', done: 0, total: 0 });
    var json = JSON.parse(text);
    var list = (json && json.games) || [];
    post({ evt: 'progress', phase: 'index', done: 0, total: list.length });
    var table = new Array(list.length);
    for (var i = 0; i < list.length; i++) {
      table[i] = RS.normalizeCode(list[i].code);
      if (i % 20000 === 0 && i) post({ evt: 'progress', phase: 'index', done: i, total: list.length });
    }
    games = list;
    norms = table;
    loadedAt = Date.now();
    post({ evt: 'ready', total: list.length, source: json.source || '', fetchedAt: json.fetchedAt || '' });
    return games;
  })();
  loading.then(function () { loading = null; }, function () { loading = null; });
  return loading;
}

async function handleSearch(m) {
  var token = m.token;
  var t0 = Date.now();
  try {
    await ensureLibrary();
    var res = RS.search(games, norms, m.moves || [], {
      rule: m.rule || '',
      result: m.result || '',
      minRating: Number(m.minRating) || 0,
      mode: m.mode || 'set'
    });
    var sorted = RS.sortIndices(res.indices, games, m.sort || 'date');
    var maxRows = Math.max(1, Math.min(3000, Number(m.maxRows) || 2000));
    var rows = sorted.slice(0, maxRows).map(function (i) { return RS.trim(games[i]); });
    post({
      evt: 'done', token: token, ply: res.ply, total: res.total, counts: res.counts,
      rows: rows, capped: Math.max(0, res.total - rows.length),
      elapsed: Date.now() - t0, libTotal: games.length, scanned: games.length
    });
  } catch (e) {
    loadError = String((e && e.message) || e);
    post({ evt: 'error', token: token, message: loadError });
  }
}

self.addEventListener('message', function (e) {
  var m = (e && e.data) || {};
  if (m.cmd === 'search') { handleSearch(m); return; }
  if (m.cmd === 'preload') {
    ensureLibrary().catch(function (err) {
      post({ evt: 'error', token: 0, message: String((err && err.message) || err) });
    });
    return;
  }
  if (m.cmd === 'ping') {
    post({ evt: 'pong', loaded: !!games, libTotal: games ? games.length : 0, loadedAt: loadedAt });
  }
});
