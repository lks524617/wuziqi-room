/* 棋谱库检索 · 主线程兜底
 * Worker 可用时在 Worker 里跑；Worker 脚本/网络被拦或 fetch 失败时，
 * 由这里在主线程继续完成，避免用户体验到「Failed to fetch」红条。
 * 查询期间给浏览器几次让帧机会，页面仍能滚动和重绘。
 */
(function (root) {
  'use strict';
  var RS = root.RenjuSearch;
  if (!RS || root.__qjRenjuMainFallback) return;

  var games = null, norms = null, loading = null, loadedAt = 0;

  function yieldFrame() {
    return new Promise(function (resolve) {
      if (typeof requestAnimationFrame === 'function') requestAnimationFrame(resolve);
      else setTimeout(resolve, 0);
    });
  }
  function libraryUrl() {
    var sc = '';
    try { sc = new URLSearchParams(root.location.search).get('sharecode') || ''; } catch (e) {}
    return 'renju-library.json' + (sc ? '?sharecode=' + encodeURIComponent(sc) : '');
  }
  function fetchText(onProgress) {
    return fetch(libraryUrl(), { credentials: 'same-origin' }).then(function (res) {
      if (!res.ok) throw new Error('HTTP ' + res.status);
      if (!res.body || !res.body.getReader) return res.text();
      var reader = res.body.getReader(), chunks = [], received = 0, total = Number(res.headers.get('content-length')) || 0;
      function step() {
        return reader.read().then(function (it) {
          if (it.done) {
            var all = new Uint8Array(received), off = 0;
            for (var i = 0; i < chunks.length; i++) { all.set(chunks[i], off); off += chunks[i].length; }
            return new TextDecoder('utf-8').decode(all);
          }
          chunks.push(it.value); received += it.value.length;
          onProgress('load', received, total);
          return step();
        });
      }
      return step();
    });
  }
  function ensureLibrary(post) {
    if (games) return Promise.resolve(games);
    if (loading) return loading;
    loading = (async function () {
      post({ evt: 'progress', phase: 'load', done: 0, total: 0 });
      var text = await fetchText(function (phase, done, total) { post({ evt: 'progress', phase: phase, done: done, total: total }); });
      post({ evt: 'progress', phase: 'parse', done: 0, total: 0 });
      await yieldFrame();
      var json = JSON.parse(text);
      var list = (json && json.games) || [];
      post({ evt: 'progress', phase: 'index', done: 0, total: list.length });
      var table = new Array(list.length);
      for (var i = 0; i < list.length; i++) {
        table[i] = RS.normalizeCode(list[i].code);
        if (i % 20000 === 0) {
          post({ evt: 'progress', phase: 'index', done: i, total: list.length });
          await yieldFrame();
        }
      }
      games = list; norms = table; loadedAt = Date.now();
      post({ evt: 'ready', total: list.length, source: json.source || '', fetchedAt: json.fetchedAt || '' });
      return games;
    })();
    loading.then(function () { loading = null; }, function () { loading = null; });
    return loading;
  }

  root.__qjRenjuMainFallback = function searchOnMainThread(m, post) {
    var token = m.token, t0 = Date.now();
    if (games) post({ evt: 'ready', total: games.length, source: '', fetchedAt: '' });
    ensureLibrary(post).then(async function () {
      await yieldFrame();
      var res = RS.search(games, norms, m.moves || [], {
        rule: m.rule || '', result: m.result || '', minRating: Number(m.minRating) || 0,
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
    }).catch(function (e) {
      post({ evt: 'error', token: token, message: String((e && e.message) || e) });
    });
  };

  root.__qjRenjuFallbackStatus = function () {
    return { loaded: !!games, libTotal: games ? games.length : 0, loadedAt: loadedAt };
  };
})(typeof window !== 'undefined' ? window : this);
