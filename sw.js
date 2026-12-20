/* 棋间五子棋 · Service Worker：首屏资源缓存 + COOP/COEP 兜底
 *
 * 两个职责：
 *  1) 首屏静态资源（HTML/CSS/核心 JS）缓存优先。GitHub Pages 原域在国内常 20s+
 *     超时，jsDelivr 也会抖动（同一文件 2s~30s 不定）；缓存命中后本地秒开，
 *     彻底摆脱网络抖动。资源 URL 带 ?v= 版本号，升级后自动走网络取新版本。
 *  2) 同源响应补写 COOP/COEP/CORP，让 SharedArrayBuffer / Rapfi 多线程 WASM
 *     在无法自定义响应头的静态托管上仍可用。
 *
 * 大文件（renju-library.json 65MB、puzzles-data.js 1.9MB、engine/*）不预缓存，
 * 由各自逻辑按需下载并存 IndexedDB，避免撑爆 Cache Storage 配额。
 */
'use strict';

var SW_VERSION = 'wzq-cache-20261220-1810a';
var CACHE = 'wzq-static-' + SW_VERSION;

// 首屏核心资源：这些走缓存优先，命中即秒开。URL 带 ?v= 版本号，升级后自动失效。
var PRECACHE = [
  './',
  './index.html',
  './styles.css?v=89',
  './mobile.css?v=58',
  './peerjs.min.js?v=1',
  './peer-cloud.js?v=1',
  './renju-forbidden.js?v=1',
  './gomoku.js?v=30',
  './openings-data.js?v=2',
  './ai-opening.js?v=7',
  './engine-profiles.js?v=5',
  './lizzie-assets.js?v=4',
  './sabaki-assets.js?v=1',
  './renju-search.js?v=3',
  './renju-search-worker.js?v=2',
  './renju-main-fallback.js?v=2',
  './app.js?v=275',
  './insight-worker.js?v=76'
];

// 大文件/动态文件不缓存：交给各自逻辑处理
function isBigOrDynamic(url) {
  var p = url.pathname;
  if (p.indexOf('/engine/') >= 0) return true;
  if (/renju-library\.json/.test(p)) return true;
  if (/puzzles-data\.js/.test(p)) return true;
  if (/version\.json/.test(p)) return true;
  if (/\.data$/.test(p) || /\.wasm$/.test(p)) return true;
  return false;
}

// 可缓存的静态资源（缓存优先）
function isCacheable(url) {
  if (url.origin !== self.location.origin) return false;
  if (isBigOrDynamic(url)) return false;
  return /\.(js|css|html)(\?|$)/.test(url.pathname) || url.pathname === '/' ||
    url.pathname.indexOf('/index.html') >= 0;
}

// 静态资源缓存键：保留 ?v= 版本号，但忽略分享码/重试 cache-buster，
// 这样带 ?sharecode=... 的 worker 请求也能命中预缓存，不用每次回源慢站。
function staticCacheKey(url) {
  var q = new URLSearchParams(url.search);
  q.delete('sharecode');
  q.delete('r');
  var qs = q.toString();
  return new Request(url.origin + url.pathname + (qs ? '?' + qs : ''));
}

function withIsolation(res, isNav) {
  if (!res) return res;
  var h = new Headers(res.headers);
  h.set('Cross-Origin-Resource-Policy', 'same-origin');
  h.set('Cross-Origin-Embedder-Policy', 'require-corp');
  if (isNav) h.set('Cross-Origin-Opener-Policy', 'same-origin');
  return new Response(res.body, { status: res.status, statusText: res.statusText, headers: h });
}

function precacheOne(cache, url, ms) {
  return new Promise(function (resolve) {
    var finished = false;
    var ctl = (typeof AbortController !== 'undefined') ? new AbortController() : null;
    var timer = setTimeout(function () {
      if (finished) return; finished = true;
      try { ctl && ctl.abort(); } catch (e) {}
      resolve();
    }, ms || 6000);
    var opts = {};
    if (ctl) opts.signal = ctl.signal;
    fetch(url, opts).then(function (r) {
      if (r && r.ok) return cache.put(url, r);
    }).catch(function () {}).then(function () {
      if (finished) return; finished = true;
      clearTimeout(timer); resolve();
    });
  });
}
self.addEventListener('install', function (e) {
  // 预缓存失败/超时不阻断安装：GitHub Pages 大文件在国内可能卡几分钟，
  // 单个资源最多等 6 秒，保证新 SW 能及时激活补 COOP/COEP 隔离头。
  e.waitUntil(
    caches.open(CACHE).then(function (c) {
      return Promise.all(PRECACHE.map(function (u) {
        return precacheOne(c, u, 6000);
      }));
    }).then(function () { return self.skipWaiting(); })
  );
});

self.addEventListener('activate', function (e) {
  e.waitUntil(
    // 清掉旧版本缓存，避免多份缓存累积占配额。
    caches.keys().then(function (keys) {
      return Promise.all(keys.map(function (k) {
        if (k.indexOf('wzq-static-') === 0 && k !== CACHE) return caches.delete(k);
      }));
    }).then(function () { return self.clients.claim(); })
  );
});

self.addEventListener('fetch', function (e) {
  var req = e.request;
  if (req.method !== 'GET') return;
  var url;
  try { url = new URL(req.url); } catch (err) { return; }

  // 导航请求：network-first（保证拿到最新 HTML），失败回缓存首页；补 COOP/COEP。
  // HTML 顶部有版本自检，拿到新 HTML 后会自动刷新到带 _v 的最新 URL。
  if (req.mode === 'navigate') {
    e.respondWith(fetch(req, { cache: 'no-store' }).then(function (r) {
      var copy = r.clone();
      caches.open(CACHE).then(function (c) { c.put('./index.html', copy); }).catch(function () {});
      return withIsolation(r, true);
    }).catch(function () {
      return caches.match('./index.html').then(function (hit) {
        return hit ? withIsolation(hit, true) : Response.error();
      });
    }));
    return;
  }

  if (url.origin !== self.location.origin) return;

  // 引擎目录：pthread 子线程脚本是 COEP 页面的子资源，必须带 CORP。
  // 其余引擎资产由 Worker 自行下载并存 IndexedDB，不干预。
  if (url.pathname.indexOf('/engine/') >= 0) {
    if (req.destination === 'worker' || req.destination === 'sharedworker') {
      e.respondWith(fetch(req).then(function (r) { return withIsolation(r, false); })
        .catch(function () { return Response.error(); }));
    }
    return;
  }

  // 首屏静态资源：缓存优先 + 后台更新（stale-while-revalidate）。
  // ?v= 版本号变化即为新 URL，自动 miss 缓存走网络，无需手动清缓存。
  if (isCacheable(url)) {
    var cacheKey = staticCacheKey(url);
    e.respondWith(caches.match(cacheKey).then(function (hit) {
      var network = fetch(req).then(function (r) {
        if (r && r.ok) {
          var copy = r.clone();
          caches.open(CACHE).then(function (c) { c.put(cacheKey, copy); }).catch(function () {});
        }
        return r;
      }).catch(function () { return hit || Response.error(); });
      return hit || network;
    }));
  }
});
