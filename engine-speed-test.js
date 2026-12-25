/* 拆棋分析引擎速度对齐回归测试
 * 背景：用户反馈「拆棋分析的拉菲计算速度不如引擎完全相同的 Meter-Gomoku/calc」。
 * 引擎同为 Rapfi 0.44.1 网页调试构建（v291 起统一），差异在默认配置：
 *   1) 默认线程：我方 min(cores,4) vs 对方满核心（最多8）→ 默认少一半线程
 *   2) 默认哈希：我方 128MB vs 对方 256MB → 置换表命中率低、深搜慢
 *   3) 我方缺 INFO MAX_DEPTH 99，对方有 → 深度上限缺失
 * 修复：默认线程改满核心、默认哈希 256MB（含旧512迁移目标）、补 MAX_DEPTH 99。
 * 本测试固化这些配置，且验证 index.html 版本校验链与三处构建号一致。
 */
'use strict';
const fs = require('fs');
const path = require('path');

let pass = 0, fail = 0;
function check(name, cond, extra) {
  if (cond) { pass++; console.log('PASS ' + name); }
  else { fail++; console.log('FAIL ' + name + (extra ? ' :: ' + extra : '')); }
}

const app = fs.readFileSync(path.join(__dirname, 'app.js'), 'utf8');
const worker = fs.readFileSync(path.join(__dirname, 'insight-worker.js'), 'utf8');
const ver = JSON.parse(fs.readFileSync(path.join(__dirname, 'version.json'), 'utf8'));
const sw = fs.readFileSync(path.join(__dirname, 'sw.js'), 'utf8');
const html = fs.readFileSync(path.join(__dirname, 'index.html'), 'utf8');

console.log('=== 默认线程满核心 / 旧 1 线程迁移 ===');
check('拆棋 UI 默认线程=满核心', /let wantT = Number\.isFinite\(saved\) && saved >= 1 \? saved : caps\.threadCap;/.test(app));
check('拆棋旧 1 线程一次性迁移', /saved === 1 && caps\.isolated && caps\.threadCap > 1/.test(app) && /qj_analysis_threads_v299_migrated/.test(app));
check('boot 默认线程=满核心', /let desiredT = caps\.threadCap;/.test(app) && /desiredT = engineProfile\('review'\)\.threads;/.test(app));
check('不再出现默认 min(caps.threadCap,4)', !/Math\.min\(caps\.threadCap,\s*4\)/.test(app));

console.log('\n=== 档位专属线程/哈希，旧全局键不再污染 ===');
check('syncValues 不再读取全局旧线程/哈希', !/const legacyT = Number\(localStorage\.getItem\('qj_insight_threads'\)\);[\s\S]{0,300}const legacyH/.test(app.slice(app.indexOf('const syncValues = () => {'), app.indexOf('const syncValues = () => {') + 2000)));
check('线程设置只写档位专属键', /localStorage\.setItem\('qj_insight_threads_' \+ currentProfileKey\(\), String\(v\)\);/.test(app) && !/localStorage\.setItem\('qj_insight_threads', String\(v\)\);/.test(app));
check('哈希设置只写档位专属键', !/localStorage\.setItem\('qj_insight_hash', String\(v\)\);/.test(app));

console.log('\n=== 默认哈希 256MB（含迁移）===');
check('AN_HASH_DEFAULT=256', /const AN_HASH_DEFAULT = 256;/.test(app));
check('旧512迁移目标=256', /localStorage\.setItem\('qj_analysis_hash', '256'\)/.test(app));
check('旧512迁移 qj_insight_hash_max=256', /setItem\('qj_insight_hash_max', '256'\)/.test(app));

console.log('\n=== MAX_DEPTH 99（独立 worker + 内嵌副本）===');
check('独立 worker 下发 MAX_DEPTH 99', /cmd\('INFO MAX_DEPTH 99'\)/.test(worker));
check('app.js 内嵌 worker 下发 MAX_DEPTH 99', app.includes('INFO MAX_DEPTH 99'));

console.log('\n=== 版本链一致 ===');
check('version.json build=20261225-1245', ver.build === '20261225-1245');
check('version.json app.js=301', ver.resources['app.js'] === '301');
check('app.js QJ_BUILD=20261225-1245', /QJ_BUILD = '20261225-1245'/.test(app));
check('index.html BUILD=20261225-1245', /var BUILD = '20261225-1245'/.test(html));
check('index.html wantBuild=20261225-1245', /QJ_BUILD = '20261225-1245'/.test(html));
check('index.html app.js?v=301', /app\.js\?v=301/.test(html));
check('index.html QJ_APP_VERSION=301', /QJ_APP_VERSION = '301'/.test(html));
check('sw.js SW_VERSION 含新构建号', /SW_VERSION = 'wzq-cache-20261225-1245/.test(sw));
check('sw.js PRECACHE app.js?v=301', /app\.js\?v=301/.test(sw));

console.log('\n=== 464 引擎接入与内嵌一致 ===');
check('worker 使用 464 single/multi 内核', worker.includes('rapfi-single-464-simd128.js') && worker.includes('rapfi-multi-464-simd128.js'));
check('worker 使用 rapfi-464.data 与新 SHA256', worker.includes('rapfi-464.data') && worker.includes('dfa9f49a9dfdad94aea0f913089a21a85acbf36c63981704c16e6457ae6c72fe'));
check('worker QJ_WORKER_VERSION=91', /QJ_WORKER_VERSION = 91/.test(worker));
check('worker 传 arguments: []', /arguments: \[\]/.test(worker));
check('app.js 内嵌 worker v91', app.includes('window.__QJ_WORKER_EMBED_VERSION__ = 91'));
check('app.js 内嵌 464 引擎键且无 044 键', app.includes('"rapfi-single-464-simd128.js":') && app.includes('"rapfi-multi-464-simd128.js":') && !app.includes('"rapfi-single-044-simd128.js":'));

console.log('\n通过 ' + pass + ' 项，失败 ' + fail + ' 项');
process.exit(fail ? 1 : 0);
