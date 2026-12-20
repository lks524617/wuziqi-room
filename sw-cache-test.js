/* SW 首屏缓存回归测试
 * 背景：GitHub Pages 原域在国内常 20s+ 超时，jsDelivr 也会抖动，
 * 导致棋盘空白、标签狂转。根治方案是 SW 预缓存 + 缓存优先。
 * 本测试固化：预缓存清单完整、缓存优先策略、大文件不缓存、COOP/COEP 保留、
 * 版本化 URL 自动失效、旧缓存清理。
 */
'use strict';
const fs = require('fs');
const path = require('path');

let pass = 0, fail = 0;
function check(name, cond, extra) {
  if (cond) { pass++; console.log('PASS ' + name); }
  else { fail++; console.log('FAIL ' + name + (extra ? ' :: ' + extra : '')); }
}

const sw = fs.readFileSync(path.join(__dirname, 'sw.js'), 'utf8');
const html = fs.readFileSync(path.join(__dirname, 'index.html'), 'utf8');
const app = fs.readFileSync(path.join(__dirname, 'app.js'), 'utf8');
const ver = JSON.parse(fs.readFileSync(path.join(__dirname, 'version.json'), 'utf8'));

console.log('=== 预缓存清单 ===');
const pre = (sw.match(/var PRECACHE = \[([\s\S]*?)\];/) || [])[1] || '';
const coreFiles = ['index.html', 'styles.css', 'mobile.css', 'gomoku.js', 'app.js',
  'peerjs.min.js', 'peer-cloud.js', 'renju-search.js', 'renju-main-fallback.js'];
coreFiles.forEach(f => {
  check('预缓存含 ' + f, pre.includes(f));
});

console.log('\n=== 缓存优先策略 ===');
check('install 时用 caches.open + add 预缓存', /caches\.open\(CACHE\)[\s\S]*?PRECACHE\.map/.test(sw));
check('预缓存单项失败不阻断安装', /c\.add\(u\)\.catch/.test(sw));
check('fetch 用 caches.match 命中优先', /caches\.match\(req\)/.test(sw));
check('命中后返回 hit（缓存优先而非网络优先）', /return hit \|\| network/.test(sw));
check('后台 stale-while-revalidate 更新缓存', /caches\.open\(CACHE\)[\s\S]*?c\.put\(req, copy\)/.test(sw));
check('导航仍 network-first 保证拿最新 HTML', /req\.mode === 'navigate'[\s\S]*?fetch\(req, \{ cache: 'no-store' \}\)/.test(sw));
check('网络失败回缓存首页', /caches\.match\('\.\/index\.html'\)/.test(sw));

console.log('\n=== 大文件不缓存 ===');
check('engine 目录不缓存', /p\.indexOf\('\/engine\/'\)/.test(sw) && /isBigOrDynamic/.test(sw));
check('65MB 棋谱库不缓存', /renju-library\\?\.json/.test(sw));
check('1.9MB 题库不缓存', /puzzles-data\\?\.js/.test(sw));
check('version.json 不缓存（版本检测需实时）', /version\\?\.json/.test(sw));

console.log('\n=== 版本化 URL 自动失效 + 旧缓存清理 ===');
check('缓存名带构建号（升级自动换缓存）', /SW_VERSION = 'wzq-cache-/.test(sw) && sw.includes(ver.build));
check('activate 清理旧 wzq-static 缓存', /wzq-static-[\s\S]*?caches\.delete\(k\)/.test(sw));
check('skipWaiting 让新 SW 立即接管', /self\.skipWaiting\(\)/.test(sw));
check('clients.claim 立即控制页面', /self\.clients\.claim\(\)/.test(sw));
check('app.js 注册 sw.js 且版本号已升级（触发新 SW 安装）', /sw\.js\?v=[2-9]\d*/.test(app) && !/sw\.js\?v=1/.test(app));

console.log('\n=== COOP/COEP 保留 ===');
check('保留 Cross-Origin-Resource-Policy', /Cross-Origin-Resource-Policy/.test(sw));
check('保留 Cross-Origin-Embedder-Policy', /Cross-Origin-Embedder-Policy/.test(sw));
check('engine worker 子脚本补 CORP', /req\.destination === 'worker'[\s\S]*?withIsolation/.test(sw));

console.log('\n=== 资源 URL 同源（不依赖抖动 CDN）===');
check('首屏 CSS 走同源', /href="styles\.css\?v=/.test(html));
check('app.js 走同源', /<script src="app\.js\?v=/.test(html));
check('不残留 jsDelivr 首屏引用', !/cdn\.jsdelivr\.net[^\n]*\.(js|css)\?v=/.test(html));

console.log('\n=== 三处构建号一致 ===');
check('index.html 构建号', html.includes("var BUILD = '" + ver.build + "'"));
check('app.js 构建号', app.includes("const QJ_BUILD = '" + ver.build + "'"));
check('app.js 版本与 version.json 一致', html.includes('app.js?v=' + ver.resources['app.js']));

console.log('\n通过 ' + pass + ' 项，失败 ' + fail + ' 项');
process.exit(fail ? 1 : 0);
