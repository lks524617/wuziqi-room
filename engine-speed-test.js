/* 拆棋分析引擎速度对齐回归测试
 * 背景：用户反馈「拆棋分析的拉菲计算速度不如引擎完全相同的 Meter-Gomoku/calc」。
 * 引擎同为 Rapfi 0.44.1 网页调试构建（v291 起统一），差异在默认配置：
 *   1) 默认线程：我方 min(cores,4) vs 对方满核心（最多8）→ 默认少一半线程
 *   2) 默认哈希：我方 128MB vs 对方 256MB → 置换表命中率低、深搜慢
 *   3) 我方缺 INFO MAX_DEPTH 64，对方有 → 深度上限缺失
 * 修复：默认线程改满核心、默认哈希 256MB（含旧512迁移目标）、补 MAX_DEPTH 64。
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

console.log('=== 默认线程满核心 ===');
check('拆棋 UI 默认线程=满核心', /saved : caps\.threadCap\)\)/.test(app));
check('boot 默认线程=满核心', /threadsSaved : caps\.threadCap\)\)/.test(app));
check('不再出现默认 min(caps.threadCap,4)', !/Math\.min\(caps\.threadCap,\s*4\)/.test(app));

console.log('\n=== 默认哈希 256MB（含迁移）===');
check('AN_HASH_DEFAULT=256', /const AN_HASH_DEFAULT = 256;/.test(app));
check('旧512迁移目标=256', /localStorage\.setItem\('qj_analysis_hash', '256'\)/.test(app));
check('旧512迁移 qj_insight_hash_max=256', /setItem\('qj_insight_hash_max', '256'\)/.test(app));

console.log('\n=== MAX_DEPTH 64（独立 worker + 内嵌副本）===');
check('独立 worker 下发 MAX_DEPTH 64', /cmd\('INFO MAX_DEPTH 64'\)/.test(worker));
check('app.js 内嵌 worker 下发 MAX_DEPTH 64', app.includes('INFO MAX_DEPTH 64'));

console.log('\n=== 版本链一致 ===');
check('version.json build=2115', ver.build === '20261222-2115');
check('version.json app.js=297', ver.resources['app.js'] === '297');
check('app.js QJ_BUILD=2115', /QJ_BUILD = '20261222-2115'/.test(app));
check('index.html BUILD=2115', /var BUILD = '20261222-2115'/.test(html));
check('index.html wantBuild=2115', /QJ_BUILD = '20261222-2115'/.test(html));
check('index.html app.js?v=297', /app\.js\?v=297/.test(html));
check('index.html QJ_APP_VERSION=297', /QJ_APP_VERSION = '297'/.test(html));
check('sw.js SW_VERSION 含 2115', /SW_VERSION = 'wzq-cache-20261222-2115/.test(sw));
check('sw.js PRECACHE app.js?v=297', /app\.js\?v=297/.test(sw));

console.log('\n通过 ' + pass + ' 项，失败 ' + fail + ' 项');
process.exit(fail ? 1 : 0);
