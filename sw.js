/* 棋间五子棋 · Service Worker：首屏资源缓存 + COOP/COEP 兜底
 *
 * 两个职责：
 *  1) 首屏静态资源（HTML/CSS/核心 JS）缓存优先；GitHub Pages 原域在国内常 20s+
 *     超时或 503，预缓存/回源失败时自动改用 jsDelivr 镜像；旧缓存不立即清空，
 *     避免新版本某个资源预缓存失败后把上一份可用缓存也删掉。
 *  2) 同源响应补写 COOP/COEP/CORP，让 SharedArrayBuffer / Rapfi 多线程 WASM
 *     在无法自定义响应头的静态托管上仍可用。
 *
 * 大文件（renju-library.json 65MB、puzzles-data.js 1.9MB、engine/*.data）不预缓存，
 * 由各自逻辑按需下载并存 IndexedDB，避免撑爆 Cache Storage 配额。
 */
'use strict';

var SW_VERSION = 'wzq-cache-20261222-1415a';
var CACHE = 'wzq-static-' + SW_VERSION;
var MIRROR_BASE = 'https://cdn.jsdelivr.net/gh/lks524617/wuziqi-room@main/';

// 首屏核心资源：这些走缓存优先，命中即秒开。URL 带 ?v= 版本号，升级后自动失效。
// 注意：insight-worker.js 不在这里缓存——它由主线程多源竞速 + 版本号校验，
// 若被 SW 按旧缓存命中会陷入「版本不符→重建→仍命中旧缓存」的死循环。
var PRECACHE = [
  './',
  './index.html',
  './styles.css?v=95',
  './mobile.css?v=62',
  './peerjs.min.js?v=1',
  './peer-cloud.js?v=1',
  './renju-forbidden.js?v=1',
  './gomoku.js?v=31',
  './openings-data.js?v=2',
  './ai-opening.js?v=7',
  './engine-profiles.js?v=5',
  './lizzie-assets.js?v=4',
  './sabaki-assets.js?v=1',
  './renju-search.js?v=3',
  './renju-lib-loader.js?v=1',
  './renju-main-fallback.js?v=3',
  './app.js?v=295',
  './library-worker.js?v=1',
  './engine/rapfi-single-044-simd128.js',
  './engine/rapfi-multi-044-simd128.js'
];

function isBigOrDynamic(url) {
  var p = url.pathname;
  if (p.indexOf('/engine/') >= 0) return true;
  if (/renju-library\.json/.test(p)) return true;
  if (/puzzles-data\.js/.test(p)) return true;
  if (/version\.json/.test(p)) return true;
  if (/\.data$/.test(p) || /\.wasm$/.test(p)) return true;
  return false;
}

function isCacheable(url) {
  if (url.origin !== self.location.origin) return false;
  if (/\/insight-worker\.js$/.test(url.pathname)) return false;
  if (isBigOrDynamic(url)) return false;
  return /\.(js|css|html)(\?|$)/.test(url.pathname) || url.pathname === '/' ||
    url.pathname.indexOf('/index.html') >= 0;
}

// 静态资源缓存键：保留 ?v= 版本号，忽略分享码；保留 cb 作为主动绕过缓存的 cache-buster。
function staticCacheKey(url) {
  var q = new URLSearchParams(url.search);
  q.delete('sharecode');
  var qs = q.toString();
  return new Request(url.origin + url.pathname + (qs ? '?' + qs : ''));
}

function mirrorUrl(urlOrPath) {
  try {
    var u = new URL(urlOrPath, self.registration.scope);
    var scope = new URL(self.registration.scope);
    var rel = u.href.indexOf(scope.href) === 0 ? u.href.slice(scope.href.length) : u.pathname.replace(/^\//, '');
    return MIRROR_BASE + rel;
  } catch (e) { return ''; }
}

// HTML 响应强制纠正 Content-Type：jsDelivr 对 .html 返回 text/plain + nosniff，
// 直接透传/缓存会让浏览器把首页显示成一整屏 HTML 源码。
function htmlResponse(res) {
  if (!res) return res;
  var h = new Headers(res.headers);
  h.set('Content-Type', 'text/html; charset=utf-8');
  h.delete('Content-Length');
  h.delete('Content-Encoding');
  return new Response(res.body, { status: res.status, statusText: res.statusText, headers: h });
}

function isHtmlAsset(urlOrPath) {
  try {
    var u = new URL(urlOrPath, self.registration.scope);
    return u.pathname === '/' || /\/$/.test(u.pathname) || /\/index\.html$/.test(u.pathname);
  } catch (e) { return false; }
}

function withIsolation(res, isNav) {
  if (!res) return res;
  var h = new Headers(res.headers);
  h.set('Cross-Origin-Resource-Policy', 'same-origin');
  h.set('Cross-Origin-Embedder-Policy', 'require-corp');
  if (isNav) {
    h.set('Cross-Origin-Opener-Policy', 'same-origin');
    h.set('Content-Type', 'text/html; charset=utf-8');
    h.delete('Content-Length');
    h.delete('Content-Encoding');
  }
  return new Response(res.body, { status: res.status, statusText: res.statusText, headers: h });
}

function fetchTimeout(url, ms, opts) {
  var o = Object.assign({}, opts || {});
  var ctl = (typeof AbortController !== 'undefined') ? new AbortController() : null;
  if (ctl) o.signal = ctl.signal;
  return new Promise(function (resolve, reject) {
    var done = false;
    var timer = setTimeout(function () {
      if (done) return; done = true;
      try { ctl && ctl.abort(); } catch (e) {}
      reject(new Error('timeout'));
    }, ms);
    fetch(url, o).then(function (r) {
      if (done) return; done = true; clearTimeout(timer); resolve(r);
    }).catch(function (e) {
      if (done) return; done = true; clearTimeout(timer); reject(e);
    });
  });
}

// 原域与 jsDelivr 镜像同时竞速：谁先成功用谁，避免原站 503/几十秒无响应把首屏拖死。
function fetchWithMirror(url, ms) {
  var wait = ms || 7000;
  var list = [url];
  var m = mirrorUrl(url);
  if (m && m !== String(url)) list.push(m);
  return new Promise(function (resolve, reject) {
    var pending = list.length, settled = false, ctrls = [];
    function failOne() {
      if (settled) return;
      if (--pending <= 0) { settled = true; reject(new Error('all sources failed')); }
    }
    list.forEach(function (u) {
      var ctl = (typeof AbortController !== 'undefined') ? new AbortController() : null;
      if (ctl) ctrls.push(ctl);
      var done = false;
      var timer = setTimeout(function () {
        if (done || settled) return;
        done = true;
        try { ctl && ctl.abort(); } catch (e) {}
        failOne();
      }, wait);
      fetch(u, { cache: 'no-store', signal: ctl ? ctl.signal : undefined }).then(function (r) {
        if (done || settled) return;
        if (!r || !r.ok) throw new Error('HTTP ' + (r && r.status));
        done = true; clearTimeout(timer); settled = true;
        ctrls.forEach(function (c) { try { if (c !== ctl) c.abort(); } catch (e) {} });
        resolve(r);
      }).catch(function () {
        if (done || settled) return;
        done = true; clearTimeout(timer);
        failOne();
      });
    });
  });
}

function precacheOne(cache, url, ms) {
  return fetchWithMirror(url, ms || 7000).then(function (r) {
    if (!r || !r.ok) return;
    if (isHtmlAsset(url)) return cache.put(url, htmlResponse(r.clone()));
    return cache.put(url, r);
  }).catch(function () {});
}

// 首屏关键资源：安装时只等这几项就激活，其余资源激活后在后台补齐/按需走缓存。
// 旧实现等全部 18 项（最慢 4 秒），导致坏页面刷新后新 SW 迟迟不接管。
var CORE_PRECACHE = ['./', './index.html', './styles.css?v=95', './mobile.css?v=62', './app.js?v=295'];

self.addEventListener('install', function (e) {
  e.waitUntil(
    caches.open(CACHE).then(function (c) {
      return Promise.all(CORE_PRECACHE.map(function (u) {
        return precacheOne(c, u, 2500);
      })).then(function () {
        // 其余资源不阻塞激活，后台慢慢补；单个失败也不影响安装。
        PRECACHE.filter(function (u) { return CORE_PRECACHE.indexOf(u) < 0; }).forEach(function (u) {
          precacheOne(c, u, 5000);
        });
      });
    }).then(function () { return self.skipWaiting(); })
  );
});

self.addEventListener('activate', function (e) {
  e.waitUntil(
    // 保留最近 3 份 wzq-static 缓存（新版 + 上一版兜底），只清更老的。
    caches.keys().then(function (keys) {
      var oldKeys = keys.filter(function (k) { return k.indexOf('wzq-static-') === 0 && k !== CACHE; });
      // 检查旧缓存里首页是否被 jsDelivr 的 text/plain 污染；只有确实被污染才自动刷新窗口。
      var badCheck = Promise.all(oldKeys.map(function (k) {
        return caches.open(k).then(function (c) { return c.match('./index.html'); }).then(function (r) {
          if (!r) return '';
          return (r.headers.get('content-type') || '').toLowerCase();
        }).catch(function () { return ''; });
      })).then(function (types) {
        return types.some(function (t) { return t && t.indexOf('text/html') < 0; });
      });
      var ours = oldKeys.concat([CACHE]).sort().reverse();
      var keep = {};
      keep[CACHE] = true;
      for (var i = 0; i < ours.length && Object.keys(keep).length < 3; i++) keep[ours[i]] = true;
      return badCheck.then(function (poisoned) {
        return Promise.all(keys.map(function (k) {
          if (k.indexOf('wzq-static-') === 0 && !keep[k]) return caches.delete(k);
        })).then(function () { return poisoned; });
      });
    }).then(function (poisoned) {
      return self.clients.claim().then(function () {
        if (!poisoned) return;
        // 老版本 SW 曾把 jsDelivr 的 text/plain HTML 存进缓存，页面停在源码状态。
        // 升级激活后自动把受控窗口刷新一次，立刻走新版 SW 的 HTML 纠偏逻辑恢复界面。
        return self.clients.matchAll({ type: 'window' }).then(function (list) {
          list.forEach(function (c) {
            try {
              if (c.url && c.url.indexOf(self.registration.scope) === 0) c.navigate(c.url).catch(function () {});
            } catch (err) {}
          });
        });
      });
    })
  );
});

function cacheIndexResponse(res) {
  if (!res || !res.ok) return Promise.resolve(false);
  var copy = htmlResponse(res.clone());
  return caches.open(CACHE).then(function (c) {
    return c.put('./index.html', copy);
  }).then(function () { return true; }).catch(function () { return false; });
}

// 取一份最新 HTML 写入当前版本缓存；原域与 jsDelivr 镜像并发竞速，先成功的用。
function fetchFreshIndex(ms) {
  var wait = ms || 6000;
  var urls = [self.registration.scope, MIRROR_BASE + 'index.html'];
  return new Promise(function (resolve, reject) {
    var pending = urls.length, settled = false, lastErr = null;
    urls.forEach(function (u) {
      fetchTimeout(u, wait, { cache: 'no-store' }).then(function (r) {
        if (!r || !r.ok) throw new Error('HTTP ' + (r && r.status));
        if (settled) return;
        settled = true;
        cacheIndexResponse(r).then(function () { resolve(r); }).catch(function () { resolve(r); });
      }).catch(function (e) {
        lastErr = e;
        if (--pending <= 0 && !settled) { settled = true; reject(lastErr || new Error('index failed')); }
      });
    });
  });
}

self.addEventListener('fetch', function (e) {
  var req = e.request;
  if (req.method !== 'GET') return;
  var url;
  try { url = new URL(req.url); } catch (err) { return; }

  // 导航请求：
  //  - 带 _v / _uf（版本自检强刷）时 network-first，保证一次拿到新 HTML；
  //  - 普通打开时缓存里的 HTML 立即参与 300ms 短竞速：网络快就用最新并刷新缓存，
  //    网络慢/超时直接回缓存首页（不再每次打开都白等 6 秒）。
  //  - 无缓存（首次访问）仍走原域 → 镜像兜底。
  if (req.mode === 'navigate') {
    e.respondWith((function () {
      var forceFresh = false;
      try { forceFresh = url.searchParams.has('_v') || url.searchParams.has('_uf'); } catch (x) {}
      function fromCache() {
        return caches.open(CACHE).then(function (c) { return c.match('./index.html'); }).then(function (hit) {
          if (hit) return hit;
          return caches.match('./index.html');
        });
      }
      function fetchFreshTimeout() {
        var ctl = (typeof AbortController !== 'undefined') ? new AbortController() : null;
        var timer = setTimeout(function () { try { ctl && ctl.abort(); } catch (x) {} }, 6000);
        return fetch(req, { cache: 'no-store', signal: ctl ? ctl.signal : undefined }).then(function (r) {
          clearTimeout(timer);
          if (!r || !r.ok) throw new Error('HTTP');
          caches.open(CACHE).then(function (c) { c.put('./index.html', htmlResponse(r.clone())); }).catch(function () {});
          return withIsolation(r, true);
        }).catch(function () {
          clearTimeout(timer);
          return fromCache().then(function (hit) {
            if (hit) return withIsolation(hit, true);
            return fetchTimeout(MIRROR_BASE + 'index.html', 7000, { cache: 'no-store' })
              .then(function (r) {
                if (r && r.ok) cacheIndexResponse(r);
                return withIsolation(r, true);
              })
              .catch(function () { return Response.error(); });
          });
        });
      }
      if (forceFresh) return fetchFreshIndex(6500).then(function (r) {
        return withIsolation(r, true);
      }).catch(function () {
        return fromCache().then(function (hit) { return hit ? withIsolation(hit, true) : Response.error(); });
      });
      return fromCache().then(function (hit) {
        if (!hit) return fetchFreshTimeout();
        return new Promise(function (resolve) {
          var done = false;
          var ctl = (typeof AbortController !== 'undefined') ? new AbortController() : null;
          function settle(res) {
            if (done) return; done = true;
            clearTimeout(timer);
            resolve(res);
          }
          var timer = setTimeout(function () {
            try { ctl && ctl.abort(); } catch (x) {}
            settle(withIsolation(hit, true));
          }, 300);
          fetch(req.url, { cache: 'no-store', signal: ctl ? ctl.signal : undefined }).then(function (r) {
            if (!r || !r.ok) throw new Error('HTTP');
            cacheIndexResponse(r);
            if (!done) settle(withIsolation(r, true));
          }).catch(function () {
            if (!done) settle(withIsolation(hit, true));
          });
        });
      });
    })());
    return;
  }

  if (url.origin !== self.location.origin) return;

  // 引擎目录：
  //  - JS 内核/线程脚本（~50KB）缓存优先 + 镜像兜底，避免 pthread 子线程 importScripts 卡在原域；
  //  - 其余 .data/.wasm 由 Worker 自行下载存 IndexedDB，不干预。
  if (url.pathname.indexOf('/engine/') >= 0) {
    if (/\.js$/.test(url.pathname)) {
      var ekey = staticCacheKey(url);
      e.respondWith(caches.match(ekey).then(function (hit) {
        if (hit) return hit;
        return fetchWithMirror(ekey.url, 3500).then(function (r) {
          if (r && r.ok) {
            var copy = r.clone();
            caches.open(CACHE).then(function (c) { c.put(ekey, copy); }).catch(function () {});
          }
          return r;
        }).catch(function () { return Response.error(); });
      }));
      return;
    }
    if (req.destination === 'worker' || req.destination === 'sharedworker') {
      e.respondWith(fetchTimeout(req.url, 8000, {}).then(function (r) { return withIsolation(r, false); })
        .catch(function () { return Response.error(); }));
    }
    return;
  }

  // 首屏静态资源：缓存优先；资源 URL 都带 ?v= 版本号，命中缓存后无需每次打开都
  // 回源并发下载一遍（旧实现即使命中也在后台同时发十几个网络请求，白占带宽拖慢启动）。
  if (isCacheable(url)) {
    var cacheKey = staticCacheKey(url);
    // 缓存命中也要补 CORP：跨源隔离（COEP require-corp）页面里用 new Worker() 加载
    // 同源脚本时，Chrome 同样要求响应带 Cross-Origin-Resource-Policy；GitHub Pages
    // 原域不返回这个头，若直接 return hit 会让 library-worker / 检索 worker 被
    // ERR_BLOCKED_BY_RESPONSE(coep-frame-resource-needs-coep-header) 拦掉。
    e.respondWith(caches.open(CACHE).then(function (c) { return c.match(cacheKey); }).then(function (hit) {
      if (hit) return withIsolation(hit, false);
      return caches.match(cacheKey).then(function (oldHit) {
        if (oldHit) return withIsolation(oldHit, false);
        return fetchWithMirror(url.href, 5000).then(function (r) {
          if (r && r.ok) {
            var copy = r.clone();
            caches.open(CACHE).then(function (c) { c.put(cacheKey, copy); }).catch(function () {});
            return withIsolation(r, false);
          }
          return r;
        }).catch(function () { return Response.error(); });
      });
    }));
  }
});
