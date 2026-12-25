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

var SW_VERSION = 'wzq-cache-20261225-2335';
var CACHE = 'wzq-static-' + SW_VERSION;
// 固定不可变 commit 镜像：jsDelivr @branch 有 12h 缓存且忽略 ?v=，会把旧 worker/app 写进新缓存键。
// 固定 40 位 commit sha 内容永不变，再叠加正文版本标记二次校验，彻底杜绝新旧混装。
var MIRROR_BASE = 'https://cdn.jsdelivr.net/gh/lks524617/wuziqi-room@f71d32ca26340b478e50a60b081bc22b628b3974/';
var EXPECT_WORKER_TAG = 'QJ_WORKER_VERSION = 95';
var EXPECT_APP_TAG = "QJ_BUILD = '20261225-2310'";

// 首屏核心资源：这些走缓存优先，命中即秒开。URL 带 ?v= 版本号，升级后自动失效。
// insight-worker.js 按带 ?v=95 的完整查询串缓存（每次 Worker 版本升级 URL 随之变化），
// 由专用分支返回并补齐 Cross-Origin-Resource-Policy 头，确保 COEP 隔离下真实 Worker URL 可加载。
var PRECACHE = [
  './',
  './index.html',
  './styles.css?v=100',
  './mobile.css?v=65',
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
  './app.js?v=308',
  './library-worker.js?v=1',
  './insight-worker.js?v=95',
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

// 正文版本标记校验：只对 insight-worker.js 与 app.js 读取全文核验，其它静态文件直接透传流式响应
function verifyBodyResponse(u, r) {
  if (!r || !r.ok) return Promise.resolve(null);
  var p = '';
  try { p = new URL(u, self.registration.scope).pathname; } catch (e) { p = String(u); }
  if (!/\/(insight-worker\.js|app\.js)$/.test(p)) return Promise.resolve(r);
  var isWorker = /\/insight-worker\.js$/.test(p);
  return r.text().then(function (txt) {
    if (txt.indexOf(isWorker ? EXPECT_WORKER_TAG : EXPECT_APP_TAG) < 0) return null;
    var h = new Headers(r.headers);
    h.set('Content-Type', 'application/javascript; charset=utf-8');
    h.delete('Content-Length');
    h.delete('Content-Encoding');
    return new Response(txt, { status: 200, headers: h });
  }).catch(function () { return null; });
}
// 固定 commit 镜像与原域并发竞速：谁先完整下载且版本标记正确用谁，慢源/旧源自动作废。
function fetchWithMirror(url, ms) {
  var wait = ms || 7000;
  var list = [];
  try {
    var mu = mirrorUrl(url);
    list = mu && mu !== String(url) ? [mu, String(url)] : [String(url)];
  } catch (e) { list = [String(url)]; }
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
        return verifyBodyResponse(u, r);
      }).then(function (r) {
        if (done || settled) return;
        if (!r || !r.ok) { done = true; clearTimeout(timer); failOne(); return; }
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
var CORE_PRECACHE = ['./', './index.html', './styles.css?v=100', './mobile.css?v=65', './app.js?v=308'];

// 安装必须毫秒级完成：绝不阻塞等待国内慢速 GitHub Pages 网络预缓存，
// 立即 skipWaiting，让 sw.js 一旦下载完立刻进入 activate 接管当前页面（拿到 COOP/COEP）。
self.addEventListener('install', function (e) {
  e.waitUntil(self.skipWaiting());
});

// 后台预热缓存（不阻塞 activate 完成）
function warmPrecacheAsync() {
  return caches.open(CACHE).then(function (c) {
    CORE_PRECACHE.forEach(function (u) { precacheOne(c, u, 8000); });
    PRECACHE.filter(function (u) { return CORE_PRECACHE.indexOf(u) < 0; }).forEach(function (u) {
      precacheOne(c, u, 9000);
    });
  }).catch(function () {});
}

self.addEventListener('activate', function (e) {
  // 第一优先级：先 clients.claim() 接管已打开的页面（本地操作，~几毫秒完成），
  // 让页面下次刷新（或立即重载）就能收到带 COOP/COEP 的 HTML 响应。
  e.waitUntil(
    self.clients.claim().then(function () {
      warmPrecacheAsync();
      return caches.keys().then(function (keys) {
        var oldKeys = keys.filter(function (k) { return k.indexOf('wzq-static-') === 0 && k !== CACHE; });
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
        if (!poisoned) return;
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
  function one(u) {
    return fetchTimeout(u, wait, { cache: 'no-store' }).then(function (r) {
      if (!r || !r.ok) throw new Error('HTTP ' + (r && r.status));
      return r;
    });
  }
  // 必须先取原域，失败才回退 jsDelivr 镜像：过去两端并发竞速，@main 镜像常缓存旧 HTML
  // 并先返回，导致强刷后页面仍是旧版本（顶部没有新规则条）。
  return one(urls[0]).catch(function () { return one(urls[1]); }).then(function (r) {
    return cacheIndexResponse(r).then(function () { return r; }).catch(function () { return r; });
  });
}

function fetchWorkerFresh(c, ikey) {
  return fetchWithMirror(ikey.url, 8000).then(function (r) {
    if (r && r.ok) {
      var wrapped = withIsolation(r, false);
      try { c.put(ikey, wrapped.clone()).catch(function () {}); } catch (e) {}
      return wrapped;
    }
    return Response.error();
  }).catch(function () { return Response.error(); });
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
      try { forceFresh = url.searchParams.has('_v') || url.searchParams.has('_uf') || url.searchParams.has('v'); } catch (x) {}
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

  // 业务主 Worker（insight-worker.js）：
  // 必须经 SW respondWith 并补 CORP/COEP 头——Chrome 在 COEP require-corp 隔离页面下创建同源 Worker，
  // 同样要求 Worker 脚本响应带 Cross-Origin-Resource-Policy（GitHub Pages 原生不发该头）。
  if (/\/insight-worker\.js$/.test(url.pathname)) {
    var ikey = staticCacheKey(url);
    e.respondWith(caches.open(CACHE).then(function (c) {
      return c.match(ikey).then(function (hit) {
        if (hit) {
          return hit.clone().text().then(function (txt) {
            if (txt.indexOf(EXPECT_WORKER_TAG) >= 0) return withIsolation(hit, false);
            return fetchWorkerFresh(c, ikey);
          });
        }
        return fetchWorkerFresh(c, ikey);
      });
    }));
    return;
  }

  // 引擎目录：
  //  - JS 内核/线程脚本（~50KB）缓存优先 + 镜像兜底，pthread 子线程 importScripts / new Worker 直接加载；
  //    所有命中与网络响应统一补 Cross-Origin-Resource-Policy 头，杜绝 COEP 拦截 pthread / 主 Worker；
  //  - .wasm 补隔离头流式返回（worker 内从 IndexedDB 已校验缓存喂给引擎，通常不请求网络 wasm）；
  //  - .data 由 Worker 自行分片下载存 IndexedDB，不干预。
  if (url.pathname.indexOf('/engine/') >= 0) {
    if (/\.js$/.test(url.pathname)) {
      var ekey = staticCacheKey(url);
      e.respondWith(caches.match(ekey).then(function (hit) {
        if (hit) return withIsolation(hit, false);
        return fetchWithMirror(ekey.url, 4500).then(function (r) {
          if (r && r.ok) {
            var copy = withIsolation(r.clone(), false);
            caches.open(CACHE).then(function (c) { c.put(ekey, copy); }).catch(function () {});
          }
          return withIsolation(r, false);
        }).catch(function () { return Response.error(); });
      }));
      return;
    }
    if (/\.wasm$/.test(url.pathname)) {
      e.respondWith(fetch(req).then(function (r) { return withIsolation(r, false); }).catch(function () { return Response.error(); }));
      return;
    }
    return;
  }

  // 首屏静态资源：缓存优先；资源 URL 都带 ?v= 版本号，命中缓存后无需每次打开都
  // 回源并发下载一遍（旧实现即使命中也在后台同时发十几个网络请求，白占带宽拖慢启动）。
  if (isCacheable(url)) {
    var cacheKey = staticCacheKey(url);
    var isMainApp = /\/app\.js$/.test(url.pathname);
    e.respondWith(caches.open(CACHE).then(function (c) {
      return c.match(cacheKey).then(function (hit) {
        if (hit) {
          if (!isMainApp) return withIsolation(hit, false);
          return hit.clone().text().then(function (txt) {
            return txt.indexOf(EXPECT_APP_TAG) >= 0 ? withIsolation(hit, false) : null;
          });
        }
        return null;
      }).then(function (curHit) {
        if (curHit) return curHit;
        if (!isMainApp) {
          return caches.match(cacheKey).then(function (oldHit) {
            return oldHit ? withIsolation(oldHit, false) : null;
          });
        }
        return null;
      }).then(function (anyHit) {
        if (anyHit) return anyHit;
        return fetchWithMirror(url.href, 6500).then(function (r) {
          if (r && r.ok) {
            var copy = r.clone();
            caches.open(CACHE).then(function (c2) { c2.put(cacheKey, copy); }).catch(function () {});
            return withIsolation(r, false);
          }
          return Response.error();
        }).catch(function () { return Response.error(); });
      });
    }));
  }
});
