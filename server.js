/* 棋间五子棋 · HTTP 服务
 * 用 Node HTTP 服务托管静态资源，并为所有响应注入 COOP/COEP 响应头，
 * 使页面 crossOriginIsolated=true、SharedArrayBuffer 可用，
 * 从而解锁 Rapfi 多线程 WASM（pthread）版本。
 * 同时支持 HTTP Range（bytes），供 Rapfi 引擎/权重分块断点续传使用。
 */
const http = require('http');
const fs = require('fs');
const path = require('path');

const ROOT = __dirname;
const PORT = Number(process.env.PORT) || 3000;

const TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.wasm': 'application/wasm',
  '.data': 'application/octet-stream',
  '.toml': 'text/plain; charset=utf-8',
  '.png': 'image/png',
  '.pdf': 'application/pdf',
  '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon',
  '.txt': 'text/plain; charset=utf-8'
};

// 静态托管测试/调试文件不对外暴露
const BLOCKED = new Set(['server.js', 'package.json', 'sw-cap-test.js', 'cap-test.html']);

http.createServer((req, res) => {
  // 关键：COOP + COEP 使 crossOriginIsolated=true，解锁 SharedArrayBuffer -> Rapfi 多线程
  res.setHeader('Cross-Origin-Opener-Policy', 'same-origin');
  res.setHeader('Cross-Origin-Embedder-Policy', 'require-corp');
  res.setHeader('Cross-Origin-Resource-Policy', 'cross-origin');

  let urlPath;
  try { urlPath = decodeURIComponent(req.url.split('?')[0]); }
  catch (e) { urlPath = '/'; }
  if (urlPath === '/' || urlPath === '') urlPath = '/index.html';

  const base = path.basename(urlPath);
  if (BLOCKED.has(base)) { res.statusCode = 404; res.end('not found'); return; }

  const file = path.join(ROOT, urlPath.replace(/^\/+/, ''));
  if (!file.startsWith(ROOT)) { res.statusCode = 403; res.end('forbidden'); return; }

  fs.stat(file, (statErr, stat) => {
    if (statErr || !stat.isFile()) { res.statusCode = 404; res.end('not found'); return; }
    const total = stat.size;
    const ext = path.extname(file).toLowerCase();

    res.setHeader('Content-Type', TYPES[ext] || 'application/octet-stream');
    // 大体积棋谱库按需 gzip：JSON 重复字段名/文本压缩率高，27MB -> 约 6MB，
    // 浏览器 fetch 会自动解压，无需前端改动。
    const canGzip = ext === '.json' && total > 512 * 1024 &&
      String(req.headers['accept-encoding'] || '').includes('gzip') && !req.headers.range;
    if (canGzip) res.setHeader('Content-Encoding', 'gzip');
    // 洞察引擎与前端脚本迭代频繁，禁止任何中间层/浏览器复用旧文件。
    res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate, proxy-revalidate');
    res.setHeader('Pragma', 'no-cache');
    res.setHeader('Expires', '0');
    res.setHeader('Accept-Ranges', 'bytes');

    // HTTP Range：bytes=start-end / bytes=start- / bytes=-suffix
    let start = 0, end = total - 1, partial = false;
    const range = req.headers.range;
    if (range) {
      const m = /^bytes=(\d*)-(\d*)$/.exec(String(range).trim());
      if (m) {
        if (m[1] === '' && m[2] !== '') {
          const suffix = parseInt(m[2], 10);
          if (suffix > 0) { start = Math.max(0, total - suffix); end = total - 1; partial = true; }
        } else if (m[1] !== '') {
          start = parseInt(m[1], 10);
          end = m[2] ? parseInt(m[2], 10) : total - 1;
          if (start >= total) {
            res.statusCode = 416;
            res.setHeader('Content-Range', 'bytes */' + total);
            res.end();
            return;
          }
          if (!isFinite(end) || end >= total) end = total - 1;
          if (end >= start) partial = true;
        }
      }
    }

    if (partial) {
      res.statusCode = 206;
      res.setHeader('Content-Range', 'bytes ' + start + '-' + end + '/' + total);
      res.setHeader('Content-Length', end - start + 1);
    } else if (canGzip) {
      // gzip 流式压缩，不设 Content-Length（chunked）
    } else if (total > 0) {
      res.setHeader('Content-Length', total);
    }

    if (req.method === 'HEAD') { res.end(); return; }
    if (total === 0) { res.end(); return; }
    if (canGzip) {
      const zlib = require('zlib');
      fs.createReadStream(file)
        .pipe(zlib.createGzip({ level: 6 }))
        .on('error', () => { try { res.destroy(); } catch (e) {} })
        .pipe(res);
    } else {
      fs.createReadStream(file, { start: start, end: end })
        .on('error', () => { try { res.destroy(); } catch (e) {} })
        .pipe(res);
    }
  });
}).listen(PORT, '0.0.0.0', () => console.log('wzq server listening on ' + PORT));
