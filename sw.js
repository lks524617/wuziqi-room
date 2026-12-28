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

var SW_VERSION = 'wzq-cache-20261228-1912a';
var CACHE = 'wzq-static-' + SW_VERSION;
// 固定不可变 commit 镜像：jsDelivr @branch 有 12h 缓存且忽略 ?v=，会把旧 worker/app 写进新缓存键。
// 固定 40 位 commit sha 内容永不变，再叠加正文版本标记二次校验，彻底杜绝新旧混装。
var MIRROR_BASE = 'https://cdn.jsdelivr.net/gh/lks524617/wuziqi-room@6c2320f94f4eba2374079da149d68f5791c517ee/';
var EXPECT_WORKER_TAG = 'QJ_WORKER_VERSION = 106';
var EXPECT_APP_TAG = "QJ_BUILD = '20261228-1912'";
var EXPECT_HTML_TAG = "var BUILD = '20261228-1912'";
var EXPECT_CSS_TAG = '/* QJ_CSS_BUILD=20261228-1455 */';

// 首屏核心资源：这些走缓存优先，命中即秒开。URL 带 ?v= 版本号，升级后自动失效。
// insight-worker.js 按带 ?v=95 的完整查询串缓存（每次 Worker 版本升级 URL 随之变化），
// 由专用分支返回并补齐 Cross-Origin-Resource-Policy 头，确保 COEP 隔离下真实 Worker URL 可加载。
var PRECACHE = [
  './',
  './index.html',
  './styles.css?v=111',
  './mobile.css?v=76',
  './dep-bundle.js?v=320',
  './app.js?v=333',
  './library-worker.js?v=1',
  './library-countries.js?v=1',
  './insight-worker.js?v=106',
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

// HTML 响应强制纠正 Content-Type：jsDelivr 对 .html 返回 text/plain + nosniff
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

// 手机端洞察布局热补丁（SW 注入，防旧缓存 HTML 与豆包整份覆盖 index.html 把布局打回原形）：
// 局面评估/胜率轨迹搬到棋盘正下方，棋盘满宽，逐手一览默认折叠只显示最新 6 手。
// 若 HTML 已带 index.html 内的原生补丁（insight-list-toggle），不重复注入。
var MOBILE_INSIGHT_PATCH = `<style id="qj-mobile-insight-patch">
@media(max-width:900px){
html.is-mobile .insight-col-board{display:flex;flex-direction:column;width:100%}
html.is-mobile .insight-board-col{width:100%;max-width:none;padding:10px}
html.is-mobile .insight-board-frame{display:block;width:100%;max-width:none;margin:0 auto;padding:clamp(6px,2vw,12px);aspect-ratio:1}
html.is-mobile .insight-board-frame canvas{width:100%;height:100%}
html.is-mobile .ins-list-toggle{display:inline-flex;align-items:center;gap:6px;background:none;border:0;padding:0;font:inherit;font-size:13px;font-weight:700;color:inherit;cursor:pointer;-webkit-tap-highlight-color:transparent}
html.is-mobile .ins-list-toggle .ilt-caret{display:inline-block;font-size:11px;color:var(--m-gold);transform:rotate(90deg);transition:transform .18s}
html.is-mobile .list-card.is-collapsed .ins-list-toggle .ilt-caret{transform:rotate(0deg)}
html.is-mobile .list-card.is-collapsed .insight-move-list .im-row:not(:nth-last-child(-n+6)){display:none}
html.is-mobile .list-card.is-collapsed .ins-card-title>span{display:none}
html.is-mobile .list-card.is-collapsed .ins-card-title::after{content:"最新 6 手 · 点标题展开";font-size:10px;color:var(--m-muted);font-weight:400}
html.is-mobile .ilt-more{display:block;width:100%;margin-top:8px;padding:9px 10px;border:1px dashed var(--m-line);border-radius:10px;background:var(--m-surface-2);color:var(--m-gold);font-size:11px;font-weight:600;text-align:center;cursor:pointer;-webkit-tap-highlight-color:transparent}
html.is-mobile .list-card:not(.is-collapsed) .ilt-more{display:none}
}
html:not(.is-mobile) .ins-list-toggle{background:none;border:0;padding:0;font:inherit;color:inherit;cursor:default}
html:not(.is-mobile) .ins-list-toggle .ilt-caret,html:not(.is-mobile) .ilt-more{display:none}
</style>
<script>
(function(){
  if(window.__QJ_MOBILE_INSIGHT_PATCHED) return;
  window.__QJ_MOBILE_INSIGHT_PATCHED=1;
  var SHOW=6,layout=document.querySelector('.insight-layout'),boardCol=document.querySelector('.insight-board-col'),
      side=document.querySelector('.insight-side'),evalCard=document.querySelector('.eval-card'),
      curveCard=document.querySelector('.curve-card'),listCard=document.querySelector('.list-card');
  if(!layout||!boardCol||!side||!evalCard||!curveCard||!listCard) return;
  var narrow=null,collapsed=true,btn=null,more=null,list=document.getElementById('insight-move-list');
  function place(){
    var want=document.documentElement.classList.contains('is-mobile')&&matchMedia('(max-width:900px)').matches;
    if(want===narrow) return;
    narrow=want;
    if(want){
      boardCol.parentNode.insertBefore(evalCard,boardCol.nextSibling);
      boardCol.parentNode.insertBefore(curveCard,evalCard.nextSibling);
    }else{
      side.insertBefore(evalCard,side.firstChild);
      side.insertBefore(curveCard,evalCard.nextSibling);
    }
  }
  place();
  addEventListener('resize',place);
  listCard.id='insight-list-card';
  var title=listCard.querySelector('.ins-card-title');
  if(title){
    var old=title.innerHTML;
    btn=document.createElement('button');btn.type='button';btn.className='ins-list-toggle';btn.id='insight-list-toggle';
    btn.setAttribute('aria-expanded','false');btn.setAttribute('aria-controls','insight-move-list');
    btn.innerHTML='<span class="ilt-caret" aria-hidden="true">▸</span>逐手一览';
    title.innerHTML='';title.appendChild(btn);
    var sub=document.createElement('span');sub.innerHTML=old.replace(/^\\s*逐手一览\\s*/,'');title.appendChild(sub);
  }
  more=document.createElement('button');more.type='button';more.className='ilt-more';more.id='insight-list-more';
  listCard.appendChild(more);
  function sync(){
    listCard.classList.toggle('is-collapsed',collapsed);
    var n=list?list.querySelectorAll('.im-row').length:0;
    if(btn) btn.setAttribute('aria-expanded',collapsed?'false':'true');
    more.textContent=collapsed?('展开全部 '+n+' 手 ▾（当前仅显示最新 '+Math.min(SHOW,n)+' 手）'):'收起逐手一览 ▴';
    more.style.display=(!collapsed||n<=SHOW)?'none':'';
  }
  function flip(){collapsed=!collapsed;sync();}
  if(btn) btn.addEventListener('click',flip);
  more.addEventListener('click',flip);
  if(list&&MutationObserver) new MutationObserver(sync).observe(list,{childList:true});
  sync();
})();
<\/script>`;

function patchedHtmlText(txt) {
  if (!txt || txt.indexOf('insight-list-toggle') >= 0 || txt.indexOf('insight-layout') < 0) return txt;
  var at = txt.lastIndexOf('</body>');
  if (at < 0) return txt;
  return txt.slice(0, at) + MOBILE_INSIGHT_PATCH + txt.slice(at);
}

function patchedHtmlResponse(res) {
  if (!res || !res.text) return Promise.resolve(res);
  return res.text().then(function (txt) {
    var h = new Headers(res.headers);
    h.set('Content-Type', 'text/html; charset=utf-8');
    h.delete('Content-Length');
    h.delete('Content-Encoding');
    return new Response(patchedHtmlText(txt), { status: res.status, statusText: res.statusText, headers: h });
  }).catch(function () { return res; });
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
    return res.text().then(function (txt) {
      return new Response(patchedHtmlText(txt), { status: res.status, statusText: res.statusText, headers: h });
    }).catch(function () { return new Response(res.body, { status: res.status, statusText: res.statusText, headers: h }); });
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

// v313 根治「响应头已到、正文流 15KB/s 爬几分钟或永久挂住」：
// 所有镜像候选完整读入内存（带 7s 无字节中止 + 硬超时 + app/worker 正文版本标记核验）后才 resolve，
// 返回全新内存 Response——调用方 cache.put 或 <script>/Worker 拿到的都是立即完整的流，绝不再挂起。
function fetchWithMirror(url, ms) {
  var wait = ms || 9000;
  var list = [];
  try {
    var u = new URL(url, self.registration.scope);
    var relPath = u.pathname.replace(/^\//, '').replace(/^wuziqi-room\//, '') + u.search;
    // 本地验收/开发（localhost/127.0.0.1）：绝不能竞速 jsDelivr 固定旧 commit 镜像，
    // 否则旧 CSS/HTML 会 0ms 抢占本地新文件（曾导致本地测试跑的是旧样式）。
    if (/^(localhost|127\.0\.0\.1|\[::1\])$/.test(self.location.hostname)) {
      return fetch(String(url), { cache: 'no-store' });
    }
    // 若 scope 带子路径，保持 MIRROR_BASE + 相对路径一致
    var scope = new URL(self.registration.scope);
    var rel = u.href.indexOf(scope.href) === 0 ? u.href.slice(scope.href.length) : relPath;
    var mu = MIRROR_BASE + rel;
    var cdnU = mu;
    var fastlyU = mu.replace('//cdn.jsdelivr.net/', '//fastly.jsdelivr.net/');
    var cfU = mu.replace('//cdn.jsdelivr.net/', '//testingcf.jsdelivr.net/');
    // fastly 0ms + cdn 200ms + testingcf 1200ms 竞速；原站（15KB/s）延迟 5s 只在最后兜底加入，绝不抢占前 6 个连接池
    list = [
      { u: fastlyU, d: 0 },
      { u: cdnU, d: 200 },
      { u: cfU, d: 1200 },
      { u: String(url), d: 5000 }
    ];
  } catch (e) { list = [{ u: String(url), d: 0 }]; }

  var isWorkerOrApp = /\/(app|insight-worker)\.js$/.test(new URL(url, self.registration.scope).pathname);
  return new Promise(function (resolve, reject) {
    var settled = false, failCount = 0, ctrls = [], timers = [], launchTimers = [];
    function cleanup() {
      launchTimers.forEach(function (t) { clearTimeout(t); });
      ctrls.forEach(function (c) { try { c.abort(); } catch (e) {} });
    }
    function failOne() {
      if (settled) return;
      if (++failCount >= list.length) { settled = true; cleanup(); reject(new Error('all sources failed')); }
    }
    function tryUrl(item) {
      var t = setTimeout(function () {
        if (settled) return;
        var ctl = (typeof AbortController !== 'undefined') ? new AbortController() : null;
        if (ctl) ctrls.push(ctl);
        var done = false;
        var hard = setTimeout(function () {
          if (done || settled) return;
          done = true;
          try { ctl && ctl.abort(); } catch (e) {}
          failOne();
        }, wait);
        var opts = { cache: 'no-store' };
        if (ctl) opts.signal = ctl.signal;
        fetch(item.u, opts).then(function (r) {
          if (!r || !r.ok) throw new Error('HTTP');
          var ct = r.headers.get('Content-Type') || (/\.css$/.test(item.u.split('?')[0]) ? 'text/css; charset=utf-8' : (/\.html/.test(item.u.split('?')[0]) || /\/$/.test(item.u.split('?')[0]) ? 'text/html; charset=utf-8' : 'application/javascript; charset=utf-8'));
          if (!r.body || !r.body.getReader) return r.arrayBuffer().then(function (b) { return { buf: b, ct: ct }; });
          var reader = r.body.getReader(), chunks = [], got = 0, idle = null;
          function armIdle() {
            clearTimeout(idle);
            idle = setTimeout(function () { try { reader.cancel(); } catch (e) {} }, 7000);
          }
          armIdle();
          function pump() {
            return reader.read().then(function (ev) {
              if (ev.done) {
                clearTimeout(idle);
                var out = new Uint8Array(got), off = 0;
                for (var k = 0; k < chunks.length; k++) { out.set(chunks[k], off); off += chunks[k].byteLength; }
                return { buf: out.buffer, ct: ct };
              }
              chunks.push(ev.value); got += ev.value.byteLength;
              armIdle();
              return pump();
            }).catch(function (err) { clearTimeout(idle); throw err; });
          }
          return pump();
        }).then(function (res) {
          clearTimeout(hard);
          if (done || settled) return;
          done = true;
          var dec = new TextDecoder('utf-8');
          if (isWorkerOrApp) {
            var txt = dec.decode(res.buf);
            var tag = /insight-worker\.js$/.test(new URL(url).pathname) ? EXPECT_WORKER_TAG : EXPECT_APP_TAG;
            if (txt.indexOf(tag) < 0) { failOne(); return; }
          } else if (/\.html($|\?)/.test(url) || url.slice(-1) === '/' || /\.css($|\?)/.test(url)) {
            var ht = dec.decode(res.buf);
            if (/\.css($|\?)/.test(url)) {
              if (ht.indexOf(EXPECT_CSS_TAG) < 0) { failOne(); return; }
            } else if (ht.indexOf('<html') < 0 && ht.indexOf('<!DOCTYPE html') < 0) { failOne(); return; }
            else if (EXPECT_HTML_TAG && ht.indexOf(EXPECT_HTML_TAG) < 0) { failOne(); return; }
          }
          settled = true;
          var hdrs = new Headers();
          hdrs.set('Content-Type', res.ct || (/\.wasm($|\?)/.test(item.u) ? 'application/wasm' : 'application/javascript; charset=utf-8'));
          hdrs.set('Content-Length', String(res.buf.byteLength));
          hdrs.set('Cross-Origin-Resource-Policy', 'same-origin');
          resolve(new Response(res.buf, { status: 200, headers: hdrs }));
          cleanup();
        }).catch(function () {
          clearTimeout(hard);
          if (done) return; done = true;
          failOne();
        });
      }, item.d);
      launchTimers.push(t);
    }
    list.forEach(tryUrl);
  });
}

function precacheOne(cache, url, ms) {
  return fetchWithMirror(url, ms || 9000).then(function (r) {
    if (!r || !r.ok) return;
    if (isHtmlAsset(url)) return cache.put(url, htmlResponse(r.clone()));
    return cache.put(url, r);
  }).catch(function () {});
}

var CORE_PRECACHE = ['./', './index.html', './styles.css?v=111', './mobile.css?v=76', './dep-bundle.js?v=320', './app.js?v=333', './insight-worker.js?v=106', './engine/rapfi-multi-044-simd128.js', './engine/rapfi-single-044-simd128.js'];

// 安装必须毫秒级完成：绝不阻塞等待国内慢速 GitHub Pages 网络预缓存，
// 立即 skipWaiting，让 sw.js 一旦下载完立刻进入 activate 接管当前页面（拿到 COOP/COEP）。
self.addEventListener('install', function (e) {
  e.waitUntil(self.skipWaiting());
});

// 后台预热缓存（不阻塞 activate 完成）
function warmPrecacheAsync() {
  // 限流并发=2：后台预热绝不占满 Chrome 单域 6 连接池，绝不同时挤占首屏 app.js 与权重下载带宽。
  return caches.open(CACHE).then(function (c) {
    var list = CORE_PRECACHE.concat(PRECACHE.filter(function (u) { return CORE_PRECACHE.indexOf(u) < 0; }));
    var i = 0, active = 0;
    function next() {
      if (i >= list.length) return;
      while (active < 2 && i < list.length) {
        var u = list[i++]; active++;
        precacheOne(c, u, 10000).then(function () { active--; next(); }, function () { active--; next(); });
      }
    }
    next();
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
        // 新 SW 接管后自动重载一次已打开页面，让旧缓存 HTML 立刻换成带手机端布局补丁的版本；
        // URL 带 _sw=<SW_VERSION> 标记，避免重复刷新循环。
        return self.clients.matchAll({ type: 'window' }).then(function (list) {
          list.forEach(function (c) {
            try {
              if (!c.url || c.url.indexOf(self.registration.scope) !== 0) return;
              if (!poisoned && c.url.indexOf('_sw=' + SW_VERSION) >= 0) return;
              var u = new URL(c.url);
              u.searchParams.set('_sw', SW_VERSION);
              c.navigate(u.href).catch(function () {});
            } catch (err) {}
          });
        });
      });
    })
  );
});

function cacheIndexResponse(res) {
  if (!res || !res.ok) return Promise.resolve(false);
  return patchedHtmlResponse(res.clone()).then(function (copy) {
    return caches.open(CACHE).then(function (c) {
      return c.put('./index.html', copy);
    });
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
          cacheIndexResponse(r);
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
      e.respondWith(fetchWithMirror(url.href, 6500).then(function (r) {
        if (r && r.ok) {
          var wc = r.clone();
          caches.open(CACHE).then(function (c) { c.put(url.pathname, withIsolation(wc, false)); }).catch(function () {});
        }
        return withIsolation(r, false);
      }).catch(function () { return fetch(req).then(function (r2) { return withIsolation(r2, false); }).catch(function () { return Response.error(); }); }));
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
