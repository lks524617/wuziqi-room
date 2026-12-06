/* 棋间五子棋 · Service Worker 兜底
 * 当前托管（server.js）已在所有响应上注入 COOP/COEP，crossOriginIsolated 已成立。
 * 本 SW 是额外的保险层：即使站点将来被托管到无法自定义响应头的静态服务上，
 * 它也能在浏览器端为同源响应补写 COOP/COEP/CORP，让 SharedArrayBuffer 与
 * Rapfi 多线程 WASM 继续可用（pthread 子线程脚本同样需要 CORP 才不会被 COEP 拦下）。
 *
 * 注意：只处理同源 GET 且补头，不改写脚本内容、不缓存带 ?v= 的业务文件，
 * 避免与现有 no-store 版本控制冲突。
 */
'use strict';

var SW_VERSION = 'wzq-isolation-20261204-1';

self.addEventListener('install', function (e) {
  e.waitUntil(self.skipWaiting());
});

self.addEventListener('activate', function (e) {
  e.waitUntil(self.clients.claim());
});

function withIsolation(res, isNav) {
  if (!res) return res;
  var h = new Headers(res.headers);
  h.set('Cross-Origin-Resource-Policy', 'same-origin');
  h.set('Cross-Origin-Embedder-Policy', 'require-corp');
  if (isNav) h.set('Cross-Origin-Opener-Policy', 'same-origin');
  return new Response(res.body, { status: res.status, statusText: res.statusText, headers: h });
}

self.addEventListener('fetch', function (e) {
  var req = e.request;
  if (req.method !== 'GET') return;
  var url;
  try { url = new URL(req.url); } catch (err) { return; }
  if (url.origin !== self.location.origin) return;

  // 导航请求：补 COOP/COEP，网络失败时回退到缓存首页。
  if (req.mode === 'navigate') {
    e.respondWith(fetch(req, { cache: 'no-store' }).then(function (r) {
      return withIsolation(r, true);
    }).catch(function () {
      return caches.match('./index.html').then(function (hit) {
        return hit ? withIsolation(hit, true) : Response.error();
      });
    }));
    return;
  }

  // 引擎目录下的 pthread 子线程脚本是 COEP 页面的子资源，必须带 CORP。
  // 其余引擎资产（wasm/data）由 Worker 自行用 Range 下载并存 IndexedDB，不干预。
  if (url.pathname.indexOf('/engine/') >= 0) {
    if (req.destination === 'worker' || req.destination === 'sharedworker') {
      e.respondWith(fetch(req).then(function (r) { return withIsolation(r, false); })
        .catch(function () { return Response.error(); }));
    }
    return;
  }
});
