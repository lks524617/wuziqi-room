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
check('version.json build=20261225-1430', ver.build === '20261225-1430');
check('version.json app.js=305', ver.resources['app.js'] === '305');
check('app.js QJ_BUILD=20261225-1430', /QJ_BUILD = '20261225-1430'/.test(app));
check('index.html BUILD=20261225-1430', /var BUILD = '20261225-1430'/.test(html));
check('index.html wantBuild=20261225-1430', /QJ_BUILD = '20261225-1430'/.test(html));
check('index.html app.js?v=305', /app\.js\?v=305/.test(html));
check('index.html QJ_APP_VERSION=305', /QJ_APP_VERSION = '305'/.test(html));
check('sw.js SW_VERSION 含新构建号', /SW_VERSION = 'wzq-cache-20261225-1430/.test(sw));
check('sw.js PRECACHE app.js?v=305', /app\.js\?v=305/.test(sw));

console.log('\n=== 464 引擎接入与内嵌一致 ===');
check('worker 使用 464 single/multi 内核', worker.includes('rapfi-single-464-simd128.js') && worker.includes('rapfi-multi-464-simd128.js'));
check('worker 使用 rapfi-464.data 与新 SHA256', worker.includes('rapfi-464.data') && worker.includes('dfa9f49a9dfdad94aea0f913089a21a85acbf36c63981704c16e6457ae6c72fe'));
check('worker QJ_WORKER_VERSION=92', /QJ_WORKER_VERSION = 92/.test(worker));
check('worker 传 arguments: []', /arguments: \[\]/.test(worker));
check('app.js 内嵌 worker v92', app.includes('window.__QJ_WORKER_EMBED_VERSION__ = 92'));
check('app.js 内嵌 464 引擎键且无 044 键', app.includes('"rapfi-single-464-simd128.js":') && app.includes('"rapfi-multi-464-simd128.js":') && !app.includes('"rapfi-single-044-simd128.js":'));

console.log('\n=== v302 拆棋规则/候选范围对齐本地 Meter ===');
check('worker 默认 caution=3（square3_line4）', /caution: Number\(raw\.caution\) === 5 \? 5 : 3/.test(worker));
check('worker 支持 INFO DEEP_ANALYSIS', /INFO DEEP_ANALYSIS/.test(worker));
check('拆棋页有规则 chip', html.includes('id="an-rule-chip"'));
check('拆棋默认候选范围 3', /const caution = cautionEl && Number\(cautionEl\.value\) === 5 \? 5 : 3;/.test(app));
check('从对局/棋谱载入继承规则', app.includes('if (game && game.rule) anSetRule(game.rule)') && app.includes('if (row.rule) anSetRule(row.rule)'));
check('拆棋启用深度分析', app.includes('strength: 100, deepAnalysis: 1'));

console.log('\n=== v303 默认连珠规则 + 常驻规则条 + 强刷拿新 HTML ===');
check('拆棋页有常驻规则条', html.includes('id="an-rulebar"') && html.includes('data-an-rule="forbidden"'));
check('拆棋默认规则=有禁手（连珠）并迁移旧默认', /let saved = 'forbidden';/.test(app) && /qj_analysis_rule_v303_renju/.test(app) && app.includes("localStorage.setItem('qj_analysis_rule', 'forbidden')"));
check('规则条点击切换规则并清旧结果', app.includes("btn.dataset.anRule") && app.includes("sel.dispatchEvent(new Event('change'"));
check('SW 强刷原域优先且 ?v= 也走强刷', /forceFresh = url\.searchParams\.has\('_v'\) \|\| url\.searchParams\.has\('_uf'\) \|\| url\.searchParams\.has\('v'\)/.test(sw) && /return one\(urls\[0\]\)\.catch/.test(sw));

console.log('\n=== v304 前瞻变化图不截断 ===');
check('棋盘悬停变化不限制 19 手', !/Math\.min\(pv\.length,\s*19\)/.test(app) && !/Math\.min\(cand\.pv\.length,\s*19\)/.test(app));
check('PV 面板渲染整条主变化', !/if \(i >= 19\) return ''/.test(app) && /const max = sel\.pv\.length;/.test(app));
check('路线列表不截断 12 手', !/c\.pv\.slice\(0,\s*12\)/.test(app) && /c\.pv\.map\(\(p, k\) =>/.test(app));
check('点击路线钉住整条 PV 步数', /anPinStep = Math\.max\(1, pvLen\)/.test(app));

console.log('\n=== v305 拆棋深链不被踢回首页 + 刷新恢复局面 ===');
check('拆棋深链不再被入口规范化踢回首页', /const shareDeepLink = keepDeepLink;/.test(app));
check('拆棋局面自动保存并在进入时恢复', app.includes("const AN_STATE_KEY = 'qj_analysis_state_v1'") && /function analysisEnter\(\)[\s\S]{0,320}anRestoreAnalysisState\(\);/.test(app) && /rjSyncPly\(\);\s*\n\s*anSaveAnalysisState\(\);/.test(app));

console.log('\n通过 ' + pass + ' 项，失败 ' + fail + ' 项');
process.exit(fail ? 1 : 0);
