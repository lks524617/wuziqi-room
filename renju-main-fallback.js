/* 棋谱库检索 · 主线程兜底
 * Worker 可用时在 Worker 里跑；Worker 脚本/网络被拦或 fetch 失败时，
 * 由这里在主线程继续完成，避免用户体验到「Failed to fetch」红条。
 * 加载棋谱库与 Worker 共用 RenjuLibraryLoader（同一份 gzip 缓存 + 三线路备用源）。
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
  function sharecode() {
    try { return new URLSearchParams(root.location.search).get('sharecode') || ''; }
    catch (e) { return ''; }
  }
  function ensureLibrary(post) {
    if (games) return Promise.resolve(games);
    if (loading) return loading;
    loading = (async function () {
      var LL = root.RenjuLibraryLoader;
      if (!LL || typeof LL.loadJson !== 'function') throw new Error('棋谱库加载器未载入');
      post({ evt: 'progress', phase: 'cache', done: 0, total: 0 });
      var out = await LL.loadJson(sharecode(), function (phase, done, total) {
        post({ evt: 'progress', phase: phase, done: done || 0, total: total || 0 });
      });
      var json = out.json || {};
      var list = (json && json.games) || [];
      if (!list.length) throw new Error('棋谱库数据格式异常');
      post({ evt: 'progress', phase: 'index', done: 0, total: list.length });
      await yieldFrame();
      var table = new Array(list.length);
      for (var i = 0; i < list.length; i++) {
        table[i] = RS.normalizeCode(list[i].code);
        if (i % 20000 === 0) {
          post({ evt: 'progress', phase: 'index', done: i, total: list.length });
          await yieldFrame();
        }
      }
      games = list; norms = table; loadedAt = Date.now();
      post({ evt: 'ready', total: list.length, source: json.source || '', fetchedAt: json.fetchedAt || '', fromCache: !!out.fromCache });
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
