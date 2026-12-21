/* 棋谱库局面检索 Worker
 * 主线程只管点按钮；这里负责：载入 renju-library.json（优先读共享 gzip 缓存，
 * 没有缓存时三线路并发竞速下载）→ 建立归一化索引 → 按「同一手数局面完全相同」检索
 * → 只回传展示用的精简字段。
 * 放到 Worker 里的原因：68MB 的 JSON.parse 与 16 万局的扫描会把主线程卡住好几秒，
 * 拆棋页的棋盘/引擎交互不能被打断。
 */
'use strict';

importScripts('renju-search.js?v=3', 'renju-lib-loader.js?v=1');

var RS = self.RenjuSearch || {};
var LL = self.RenjuLibraryLoader || {};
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

function ensureLibrary() {
  if (games) return Promise.resolve(games);
  if (loading) return loading;
  loading = (async function () {
    loadError = '';
    if (typeof LL.loadJson !== 'function') throw new Error('棋谱库加载器未载入');
    post({ evt: 'progress', phase: 'cache', done: 0, total: 0 });
    var out = await LL.loadJson(sharecode(), function (phase, done, total) {
      post({ evt: 'progress', phase: phase, done: done || 0, total: total || 0 });
    });
    var json = out.json || {};
    var list = (json && json.games) || [];
    if (!list.length) throw new Error('棋谱库数据格式异常');
    post({ evt: 'progress', phase: 'index', done: 0, total: list.length });
    var table = new Array(list.length);
    for (var i = 0; i < list.length; i++) {
      table[i] = RS.normalizeCode(list[i].code);
      if (i % 20000 === 0 && i) post({ evt: 'progress', phase: 'index', done: i, total: list.length });
    }
    games = list;
    norms = table;
    loadedAt = Date.now();
    post({ evt: 'ready', total: list.length, source: json.source || '', fetchedAt: json.fetchedAt || '', fromCache: !!out.fromCache });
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
