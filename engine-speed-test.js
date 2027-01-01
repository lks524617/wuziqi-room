/* 拆棋分析引擎智力/规则/性能对齐回归测试（v310 / app v308 / worker v95）
 * 目标：线上拆棋使用与本地 Meter 同版本 Rapfi 0.44.01 精确评估内核（multi-044 / single-044 + rapfi-044.data），
 *       C4(flipY_X) 坐标精确互逆、32ms 串行命令泵、thinking 空闲门控、8线程/256MB 连续不切片深搜，禁止近似 NNUE。
 * 引擎来源：https://github.com/xiaoxu4452/Meter-Gomoku/tree/main/calc/engine （上游 Rapfi dhbloo，GPLv3）
 */
'use strict';
const fs = require('fs');
const path = require('path');
const vm = require('vm');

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

console.log('=== 线程上限 8（实测最强且与官方 Meter 网页版一致）+ 旧 1 线程迁移 ===');
check('拆棋 UI 读取已保存线程或 caps.threadCap（v315 迁移旧默认 8）', /let wantT = Number\.isFinite\(saved\) && saved >= 1 \? saved : caps\.threadCap;/.test(app));
check('拆棋旧 1 线程一次性迁移', /saved === 1 && caps\.isolated && caps\.threadCap > 1/.test(app) && /qj_analysis_threads_v299_migrated/.test(app));
check('insightEnsureWorker 默认线程=caps.threadCap', /let desiredT = caps\.threadCap;/.test(app));
check('worker 按 UI opts.threads 下发 THREAD_NUM 且 cap 16', /opts\.threads/.test(worker) && /INFO THREAD_NUM /.test(worker));
check('anCaps 与 detectInsightCaps 多线程上限放开到 min(16, cores)', /Math\.min\(16, cores\)/.test(app) && (app.match(/Math\.min\(16, cores\)/g) || []).length >= 2 && !/Math\.min\(8, cores\)/.test(app));
check('不再出现默认 min(caps.threadCap,4)', !/Math\.min\(caps\.threadCap,\s*4\)/.test(app));

console.log('\n=== 档位专属线程/哈希，旧全局键不再污染 ===');
check('syncValues 不再读取全局旧线程/哈希', !/const legacyT = Number\(localStorage\.getItem\('qj_insight_threads'\)\);[\s\S]{0,300}const legacyH/.test(app.slice(app.indexOf('const syncValues = () => {'), app.indexOf('const syncValues = () => {') + 2000)));
check('线程设置只写档位专属键', /localStorage\.setItem\('qj_insight_threads_' \+ currentProfileKey\(\), String\(v\)\);/.test(app) && !/localStorage\.setItem\('qj_insight_threads', String\(v\)\);/.test(app));
check('哈希设置只写档位专属键', !/localStorage\.setItem\('qj_insight_hash', String\(v\)\);/.test(app));

console.log('\n=== 默认哈希 256MB（实测黄金档）+ 未显式设置旧 512 一次性迁移 ===');
check('AN_HASH_DEFAULT=256', /const AN_HASH_DEFAULT = 256;/.test(app));
check('未显式设置旧 512 一次性迁移 256 且尊重后续手选', app.includes('qj_analysis_hash_v310_opt') && app.includes("qj_analysis_hash_explicit") && app.includes("localStorage.setItem('qj_analysis_hash', String(AN_HASH_DEFAULT))"));
check('worker 默认 hashMb=256', /hashMb: clampInt\(raw\.hashMb, 128, 1536, 256\)/.test(worker));

const appBuild = (app.match(/const QJ_BUILD = '(\d{8}-\d{4})'/) || [])[1] || '';
const htmlBuild = (html.match(/var BUILD = '(\d{8}-\d{4})'/) || [])[1] || '';
const appVer = String(ver.resources['app.js'] || '');
const workerVer = String(ver.resources['insight-worker.js'] || '');
const cssVer = String(ver.resources['styles.css'] || '');
const mobVer = String(ver.resources['mobile.css'] || '');
const workerNum = (worker.match(/QJ_WORKER_VERSION = (\d+)/) || [])[1] || '';
console.log('\n=== 版本链一致（动态交叉核对 build / app / worker / css 版本，不写死单次发版号）===');
check('version.json / app.js / index.html 三处 build 一致且非空', !!appBuild && ver.build === appBuild && htmlBuild === appBuild, ver.build + '/' + appBuild + '/' + htmlBuild);
check('version.json app.js 版本与 index.html ?v= 及 QJ_APP_VERSION 一致', appVer && html.includes('app.js?v=' + appVer) && html.includes("window.QJ_APP_VERSION = '" + appVer + "'"));
check('version.json insight-worker.js 版本与 worker QJ_WORKER_VERSION 一致', !!workerVer && workerVer === workerNum);
check('app.js QJ_BUILD 与 version.json build 一致', app.includes("QJ_BUILD = '" + ver.build + "'"));
check('index.html BUILD 与 version.json build 一致', html.includes("var BUILD = '" + ver.build + "'"));
check('index.html wantBuild 与 version.json build 一致', html.includes("QJ_BUILD = '" + ver.build + "'"));
check('index.html app.js?v= 与 version.json 一致', html.includes('app.js?v=' + appVer));
check('index.html QJ_APP_VERSION 与 version.json 一致', html.includes("QJ_APP_VERSION = '" + appVer + "'"));
check('index.html 提前注册 sw.js?v=10', /serviceWorker\.register\('\.\/sw\.js\?v=10'/.test(html));
check('sw.js SW_VERSION 带当前构建号', sw.includes("SW_VERSION = 'wzq-cache-" + ver.build));
check('sw.js PRECACHE app/worker/styles/mobile ?v= 与 version.json 一致', sw.includes("'./app.js?v=" + appVer + "'") && sw.includes("'./insight-worker.js?v=" + workerVer + "'") && sw.includes("'./styles.css?v=" + cssVer + "'") && sw.includes("'./mobile.css?v=" + mobVer + "'"));
check('app.js 使用当前版本 insight-worker.js?v=', app.includes('insight-worker.js?v=' + workerVer));
check('app.js 注册 sw.js?v=10 并禁用 HTTP 缓存', /serviceWorker\.register\('\.\/sw\.js\?v=10', \{ updateViaCache: 'none' \}\)/.test(app));

console.log('\n=== 044 精确内核接入与内嵌一致（禁止 464 / 禁止近似优化）===');
check('worker 使用 044 single/multi 内核', worker.includes('rapfi-single-044-simd128.js') && worker.includes('rapfi-multi-044-simd128.js'));
check('worker 使用 rapfi-044.data 与正确 SHA256', worker.includes('rapfi-044.data') && worker.includes('f40f4c110b5c678683e0eafbd60047ea73922cfc288409d707e558a6dff8a759'));
check('worker multi wasm SHA 正确', worker.includes('b0be2080d83b144686e01d0e6c4065a8debb1d76f3d158348d1435fdcf83740a'));
check('worker single wasm SHA 正确', worker.includes('1aa6a4e095785a289fdb071a8c8a0abc96476856ae69dddba9575f3a49fef689'));
check('worker 无残留 464 内核引用', !worker.includes('rapfi-single-464-simd128.js') && !worker.includes('rapfi-multi-464-simd128.js') && !worker.includes('rapfi-464.data'));
check('worker QJ_WORKER_VERSION 与 version.json 一致', /QJ_WORKER_VERSION = (\d+)/.test(worker) && workerNum === workerVer);
check('权重分片下载固定不可变 commit（不用 @main/engine）', worker.slice(worker.indexOf('function assetDownloadUrl'), worker.indexOf('function assetUrlCandidates')).indexOf('@main/engine/') < 0 && worker.slice(worker.indexOf('function assetDownloadUrl'), worker.indexOf('function assetUrlCandidates')).indexOf('@f71d32ca26340b478e50a60b081bc22b628b3974/engine/') >= 0);
check('worker 传 arguments: []', /arguments: \[\]/.test(worker));
check('app.js 引用当前版本 worker 脚本', app.includes('insight-worker.js?v=' + workerVer));
const embedSeg = app.slice(app.indexOf('/* QJ_EMBED_BEGIN */'), app.indexOf('/* QJ_EMBED_END */'));
check('app.js 内嵌 044 引擎键且无 464 键', embedSeg.includes('"rapfi-single-044-simd128.js":') && embedSeg.includes('"rapfi-multi-044-simd128.js":') && !embedSeg.includes('464'));
check('worker 保留 Meter-Gomoku / dhbloo 来源标注', worker.includes('https://github.com/xiaoxu4452/Meter-Gomoku/tree/main/calc/engine') && worker.includes('https://github.com/dhbloo/rapfi'));

console.log('\n=== 主 Worker 真实同源 URL 优先（pthread 派生正确）===');
const ensureBody = app.slice(app.indexOf('function insightEnsureWorker()'), app.indexOf('function parseInsightMoves'));
check('insightEnsureWorker 优先 new Worker(scriptUrl)', /insightWorker = new Worker\(scriptUrl\);/.test(ensureBody) && ensureBody.indexOf('insightWorker = new Worker(scriptUrl);') < ensureBody.indexOf('qjEmbeddedWorkerBootSrc(engineBase, shareCode)'));
check('worker importScripts 同源引擎脚本优先', /importScripts\(engineJsHttpUrl\)/.test(worker));
check('mainScriptUrlOrBlob 传同源引擎 JS URL', /mainScriptUrlOrBlob: engineJsHttpUrl/.test(worker));
check('pthread 兜底分支指向 multi-044', worker.includes("./engine/rapfi-multi-044-simd128.js"));
check('跨源隔离可用即选 multi-044（非隔离回退 single-044）', /ENGINE_MULTI = !!multi && !!isolated/.test(worker));

console.log('\n=== 连续深搜 / 不清洗 TT / 完整轮帧解析 ===');
check('worker 不下发 INFO ANALYSIS / DEEP_ANALYSIS / SEARCH_TYPE（代码调用层面）',
  !/cmd\(\s*['"]INFO ANALYSIS/.test(worker) && !/cmd\(\s*['"]INFO DEEP_ANALYSIS/.test(worker) && !/cmd\(\s*['"]INFO SEARCH_TYPE/.test(worker) && !/info\(\s*['"]SEARCH_TYPE/.test(worker));
check('worker MAX_DEPTH 99 / STRENGTH 100 / MAX_NODE 0', /maxDepth, 1, 200, 99/.test(worker) && /cmd\('INFO MAX_DEPTH ' \+ md\)/.test(worker) && /cmd\('INFO STRENGTH ' \+ st\)/.test(worker));
check('SHOW_DETAIL=2 保留（不发 DEEP_ANALYSIS）', worker.includes("cmd('INFO SHOW_DETAIL 2')"));
check('v315 无限分析：TIMEOUT_MATCH 0 + TIMEOUT_TURN 0 + TIME_LEFT 2147483647（不再用 3600000/6000000 限时）', worker.includes("cmd('INFO TIMEOUT_MATCH 0')") && worker.includes("cmd('INFO TIMEOUT_TURN ' + turn)") && worker.includes("cmd('INFO TIME_LEFT 2147483647')") && !worker.includes("cmd('INFO TIMEOUT_TURN 3600000')") && !worker.includes("cmd('INFO TIME_LEFT 6000000')") && !worker.includes('INFO TIMEOUT_MATCH 6000000') && !worker.includes('INFO TIME_LEFT 6000000'));
check('v315 多线程无限分析 turnMs=0（真 Infinite 不切片；单线程兜底仍按 chunkMs 分段）', /var chunked = infinite && !ENGINE_MULTI;/.test(worker) && /var turnMs = infinite \? \(chunked \? chunkMs : 0\) :/.test(worker) && worker.includes('applyTimeControl(infinite ? (chunked ? AN_CHUNK_MS : 0) : budget);'));
check('worker 使用官方 rCommitRound 轮帧提交模型', /function rCommitRound\(/.test(worker) && /function rSortPvs\(/.test(worker) && /INFO PV DONE/.test(worker) && /INFO BESTLINE/.test(worker));
check('start anchor 只把 depth 取当轮最高（不取历史最高 bestDepth）', !/bestDepth/.test(worker));

console.log('\n=== 禁手与首白视角（YXBOARD -1,-1,1）+ START 15 仅一次 ===');
check('首子为白前置 -1,-1,1', worker.includes("parts.push('-1,-1,1')") && /function buildYxboard\(moves\)/.test(worker));
check('AI/候选分析全部走 buildYxboard（无手写裸拼）', (worker.match(/buildYxboard\(moves\)/g) || []).length >= 2);
check('START 15 只在 boot 下发一次', (worker.match(/cmd\('START 15'\)/g) || []).length === 1);

console.log('\n=== 规则/候选范围对齐本地 Meter ===');
check('worker 默认 caution=3（square3_line4）', /Number\(opts\.caution\) === 5 \? 5 : 3/.test(worker));
check('拆棋页有规则 chip', html.includes('id="an-rule-chip"'));
check('拆棋默认候选范围 3', /const caution = cautionEl && Number\(cautionEl\.value\) === 5 \? 5 : 3;/.test(app));
check('从对局/棋谱载入继承规则', app.includes('if (game && game.rule) anSetRule(game.rule)') && app.includes('if (row.rule) anSetRule(row.rule)'));
check('拆棋请求满强度 100', app.includes('strength: 100, deepAnalysis: 1'));

console.log('\n=== 默认连珠规则 + 常驻规则条 + 强刷拿新 HTML ===');
check('拆棋页有常驻规则条', html.includes('id="an-rulebar"') && html.includes('data-an-rule="forbidden"'));
check('拆棋默认规则=有禁手（连珠）并迁移旧默认', /let saved = 'forbidden';/.test(app) && /qj_analysis_rule_v303_renju/.test(app) && app.includes("localStorage.setItem('qj_analysis_rule', 'forbidden')"));
check('规则条点击切换规则并清旧结果', app.includes('btn.dataset.anRule') && app.includes("sel.dispatchEvent(new Event('change'"));
check('SW 强刷原域优先且 ?v= 也走强刷', /forceFresh = url\.searchParams\.has\('_v'\) \|\| url\.searchParams\.has\('_uf'\) \|\| url\.searchParams\.has\('v'\)/.test(sw) && /return one\(urls\[0\]\)\.catch/.test(sw));

console.log('\n=== SW 毫秒级接管 + Worker 脚本 CORP 隔离头 ===');
check('SW install 立即 skipWaiting 不阻塞预缓存', /self\.addEventListener\('install', function \(e\) \{\s*e\.waitUntil\(self\.skipWaiting\(\)\);\s*\}\);/.test(sw));
check('SW activate 先 claim 再后台预热且预热限流并发2', /self\.clients\.claim\(\)\.then\(function \(\) \{\s*warmPrecacheAsync\(\);/.test(sw) && sw.indexOf('active < 2') >= 0);
check('SW fetchWithMirror 完整读入正文+版本核验后才返回内存 Response', sw.indexOf('reader.read()') >= 0 && sw.indexOf('txt.indexOf(tag) < 0') >= 0 && sw.indexOf('new Response(res.buf, { status: 200') >= 0);
check('SW 镜像固定不可变 commit sha（非 @main）', /wuziqi-room@(__PIN322__|[0-9a-f]{40})\//.test(sw));
check('SW app.js 缓存命中校验 EXPECT_APP_TAG', sw.indexOf('EXPECT_APP_TAG') >= 0 && sw.indexOf("txt.indexOf(EXPECT_APP_TAG) >= 0") >= 0);
check('index.html CSS 非阻塞本地加载不卡脚本', html.includes('href="./styles.css?v=' + cssVer + '" media="print" onload=') && html.includes('href="./mobile.css?v=' + mobVer + '" media="print" onload='));
check('index.html <head> 仅预取 dep-bundle 与 app.js（底部独立标签才调用消费）', html.indexOf('window.__QJ_APP_PREFETCH = raceText(') > 0 && html.indexOf('window.__QJ_DEP_PREFETCH = raceText(') > 0 && html.lastIndexOf('<script>\nwindow.__QJ_APP_CONSUME();\n</script>') > html.indexOf('</head>'));
check('index.html 底部消费函数按 1..12 顺序执行依赖后执行 app.js，且无裸 <script src> 依赖', !/<script src="(?!https?:)[^"]+"><\/script>/.test(html) && html.lastIndexOf('window.__QJ_APP_CONSUME();') > html.indexOf('</head>') && html.indexOf('for (var i = 0; i < 12; i++)') > 0 && html.indexOf('window.__QJ_DEPS_READY__ = true;') > html.indexOf('for (var i = 0; i < 12; i++)'));
check('index.html 不再用阻塞原域连接的 app.js preload', !html.includes('<link rel="preload" as="script" href="./app.js'));
check('worker 权重分片竞速含 fastly/cdn/testingcf 且无 gcore 主源', worker.indexOf("partRaceSources") >= 0 && worker.indexOf("fastly.jsdelivr.net") >= 0 && worker.indexOf("testingcf.jsdelivr.net") >= 0 && worker.indexOf("fetchPartRaced") >= 0);
check('app.js 引用当前版本 worker 脚本', app.includes('insight-worker.js?v=' + workerVer));
const swEngSeg = sw.slice(sw.indexOf("if (url.pathname.indexOf('/engine/') >= 0) {"), sw.indexOf("if (url.pathname.indexOf('/engine/') >= 0) {") + 1800);
check('SW engine 目录 js 缓存命中返回 withIsolation(hit, false)', /if \(hit\) return withIsolation\(hit, false\);/.test(swEngSeg) && /return withIsolation\(r, false\);/.test(swEngSeg));

console.log('\n=== 隔离刷新保存局面并自动续算 ===');
check('隔离刷新限频防死循环 + 保存局面', sw.includes('self.clients.claim()') && app.includes('qj_iso_reload_attempts_v10') && app.includes('anSaveAnalysisState()'));
check('booted 后自动续算标记消费', app.includes("sessionStorage.getItem('qj_iso_resume_an') === '1'") && app.includes('anStartAnalyze()'));

console.log('\n=== 前瞻变化图不截断 ===');
check('棋盘悬停变化不限制 19 手', !/Math\.min\(pv\.length,\s*19\)/.test(app) && !/Math\.min\(cand\.pv\.length,\s*19\)/.test(app));
check('PV 面板渲染整条主变化', !/if \(i >= 19\) return ''/.test(app) && /const max = sel\.pv\.length;/.test(app));
check('路线列表不截断 12 手', !/c\.pv\.slice\(0,\s*12\)/.test(app) && /c\.pv\.map\(\(p, k\) =>/.test(app));
check('点击路线钉住整条 PV 步数', /anPinStep = Math\.max\(1, pvLen\)/.test(app));

console.log('\n=== 拆棋深链不被踢回首页 + 刷新恢复局面 ===');
check('拆棋深链不再被入口规范化踢回首页', /const shareDeepLink = keepDeepLink;/.test(app));
check('拆棋局面自动保存并在进入时恢复', app.includes("const AN_STATE_KEY = 'qj_analysis_state_v1'") && /function analysisEnter\(\)[\s\S]{0,320}anRestoreAnalysisState\(\);/.test(app) && /rjSyncPly\(\);\s*\n\s*anSaveAnalysisState\(\);/.test(app));

console.log('\n=== 去 knots 对齐本地 Meter config.toml + 默认 2 点 + 内嵌逐字节一致 ===');
check('worker 含 patchDataConfigNoKnots 且在 Rapfi() 初始化前执行',
  /function patchDataConfigNoKnots\(srcBuf\)/.test(worker) &&
  worker.indexOf('dataBuf = patchDataConfigNoKnots(dataBuf);') > 0 &&
  worker.indexOf('dataBuf = patchDataConfigNoKnots(dataBuf);') < worker.indexOf('  self.Rapfi({\n'));
check('booted 上报 noKnots:true', /engine: '0\.44\.01', noKnots: true/.test(worker));
check('内嵌 __QJ_WORKER_SRC__ 与 insight-worker.js 逐字节完全一致', (() => {
  const marker = 'window.__QJ_WORKER_SRC__ = ';
  const i0 = app.indexOf(marker) + marker.length;
  let i = i0 + 1;
  while (i < app.length) { if (app[i] === '\\') { i += 2; continue; } if (app[i] === '"') break; i++; }
  const parsed = JSON.parse(app.slice(i0, i + 1));
  return parsed === worker;
})());
check('去 knots 补丁真实 .data 测试（ArrayBuffer 类型、总长与后续字节零改动、4 行精确注释化）', (() => {
  const mFn = worker.match(/function patchDataConfigNoKnots\(srcBuf\) \{[\s\S]*?\n\}/);
  if (!mFn) return false;
  const fn = eval('(' + mFn[0] + ')');
  const dataFile = path.join(__dirname, 'engine/rapfi-044.data');
  const rawNode = fs.existsSync(dataFile) ? fs.readFileSync(dataFile)
    : Buffer.concat(['.p1', '.p2', '.p3'].map(sfx => fs.readFileSync(dataFile + sfx)));
  const rawAb = rawNode.buffer.slice(rawNode.byteOffset, rawNode.byteOffset + rawNode.byteLength);
  const out = fn(rawAb);
  if (!(out instanceof ArrayBuffer)) return false;
  if (out.byteLength !== rawAb.byteLength) return false;
  const origU8 = new Uint8Array(rawAb), outU8 = new Uint8Array(out);
  for (let k = 1781; k < outU8.length; k++) { if (outU8[k] !== origU8[k]) return false; }
  const before = Buffer.from(outU8.subarray(0, 1781)).toString('utf8');
  const activeKnots = before.split('\n').filter(l => l.indexOf('value_readout_knots') === 0).length;
  const commentedKnots = before.split('\n').filter(l => l.charAt(0) === '#' && l.indexOf('alue_readout_knots') === 1).length;
  return activeKnots === 0 && commentedKnots === 4 && before.includes('[requirement]');
})());
check('拆棋默认分析点数=2 且旧默认 6 一次性迁移',
  /clampInt\(msg\.count, 1, 20, 2\)/.test(worker) &&
  app.includes('qj_analysis_count_v309_migrated') &&
  /function anCandCount\(\) \{ const el = \$\('#an-count'\); return clampNum\(el \? el\.value : 2, 1, 20, 2\); \}/.test(app) &&
  html.includes('id="an-count" min="1" max="20" step="1" value="2"'));
check('突兀点数快捷键按钮已隐藏（设置内仍可调整）', /id="an-count-btn"[^>]*hidden[^>]*style="display:none"/.test(html));
check('连续深搜 stats.time 实时递增并带 commitAge', /time: \(anSession && anSession\.infinite\) \? elapsed/.test(worker) && /commitAge:/.test(worker));

// ==================== v310 VM 真实执行单测：C4 坐标 + 规则映射 + 串行命令泵 ====================
console.log('\n=== v310 VM 实测：C4 非对角坐标编码/解码 + setRule 映射 + 32ms 串行泵空闲门控 ===');

function createWorkerVm() {
  const sandbox = {
    console, setTimeout, clearTimeout, setInterval, clearInterval,
    TextDecoder, TextEncoder, Uint8Array, Uint32Array, Int32Array, ArrayBuffer, DataView, Math, JSON, Date, Promise,
    navigator: { hardwareConcurrency: 8 },
    indexedDB: null,
    fetch: () => new Promise(() => {}),
    importScripts: () => {},
  };
  sandbox.self = sandbox;
  sandbox.window = sandbox;
  sandbox.globalThis = sandbox;
  sandbox.location = { href: 'http://localhost/insight-worker.js?v=95', origin: 'http://localhost', search: '?v=95' };
  sandbox.addEventListener = () => {};
  sandbox.postMessage = () => {};
  sandbox.crossOriginIsolated = true;
  vm.createContext(sandbox);
  vm.runInContext(worker, sandbox, { filename: 'insight-worker.js' });
  return sandbox;
}

(async function runVmTests() {
  try {
    const sb = createWorkerVm();

    // 1. buildYxboard 非对角 C4 编码
    const yb1 = sb.buildYxboard([{ x: 2, y: 4, color: 1 }]);
    check('C4 输入：C11(x=2,y=4) 编码为 "YXBOARD 4,2,1 DONE"', yb1 === 'YXBOARD 4,2,1 DONE', yb1);
    const yb2 = sb.buildYxboard([{ x: 4, y: 8, color: 2 }, { x: 6, y: 3, color: 1 }]);
    check('C4 首白：E7(x=4,y=8) 前置 PASS 后编码 "-1,-1,1 8,4,2 3,6,1"', yb2 === 'YXBOARD -1,-1,1 8,4,2 3,6,1 DONE', yb2);

    // 2. roundFeed BESTLINE 与裸坐标 C4 解码
    sb.resetRoundParser();
    sb.rPendNumPv = 2;
    const linesPv = [
      'INFO PV 0', 'INFO NUMPV 2', 'INFO DEPTH 22', 'INFO EVAL 14', 'INFO WINRATE 0.53', 'INFO BESTLINE 4,2 10,8 8,4', 'INFO PV DONE',
      'INFO PV 1', 'INFO NUMPV 2', 'INFO DEPTH 22', 'INFO EVAL -900', 'INFO WINRATE 0.01', 'INFO BESTLINE 10,8 4,2', 'INFO PV DONE'
    ];
    for (const l of linesPv) sb.roundFeed(l);
    check('C4 输出：BESTLINE "4,2 10,8 8,4" 解码为 {x:2,y:4}=C11、{x:8,y:10}、{x:4,y:8}',
      sb.rPvs.length === 2 &&
      sb.rPvs[0].pv[0].x === 2 && sb.rPvs[0].pv[0].y === 4 &&
      sb.rPvs[0].pv[1].x === 8 && sb.rPvs[0].pv[1].y === 10 &&
      sb.rPvs[0].pv[2].x === 4 && sb.rPvs[0].pv[2].y === 8,
      JSON.stringify(sb.rPvs.map(p => p.pv)));
    const rBare = sb.roundFeed('4,2');
    check('C4 输出：裸坐标 "4,2" 解码为 {x:2,y:4} 且 isBare=true',
      rBare.isBare === true && rBare.pts.length === 1 && rBare.pts[0].x === 2 && rBare.pts[0].y === 4,
      JSON.stringify(rBare));
    sb.lines = ['4,2'];
    const pl = sb.parseLine();
    check('C4 输出：parseLine("4,2") = {x:2,y:4}', pl && pl.x === 2 && pl.y === 4, JSON.stringify(pl));
    // -1,-1 PASS 不作为有效着法坐标
    check('PASS "-1,-1" 不被当作候选点', sb.parseLine !== undefined && (function () {
      const sb2 = createWorkerVm();
      const rb = sb2.roundFeed('-1,-1');
      return (!rb.pts || rb.pts.length === 0) && !rb.isBare;
    })());

    // 3. setRule 映射 0/1/2/4/5/6（连珠 4，六不胜 1，无禁手 0，交换 5/6）
    const ruleResults = {};
    for (const rid of [0, 1, 2, 4, 5, 6]) {
      const s2 = createWorkerVm();
      s2.engine = { sendCommand: function () {} };
      s2.booted = true;
      s2.currentRule = -1;
      s2.currentDeep = 2;
      s2.setRule(rid);
      ruleResults[rid] = s2.cmdQueue.slice();
      s2.cmdQueue.length = 0;
    }
    check('setRule 映射：0->RULE 0, 1->RULE 1(六不胜), 2/4->RENJU(2/4), 5->RULE 5(一手交换), 6->RULE 6',
      ruleResults[0].includes('INFO RULE 0') &&
      ruleResults[1].includes('INFO RULE 1') &&
      ruleResults[2].includes('INFO RULE 2') &&
      ruleResults[4].includes('INFO RULE 4') &&
      ruleResults[5].includes('INFO RULE 5') &&
      ruleResults[6].includes('INFO RULE 6'),
      JSON.stringify(ruleResults));

    // 4. 串行命令泵：thinking 时绝不下发非 STOP 命令；自动 STOP 收空闲后按 FIFO 顺序、≥间隔下发
    await new Promise((resolve) => {
      const s3 = createWorkerVm();
      const sent = [];
      let mockThinking = true; // 独立模拟真实引擎是否处于 thinking 状态
      s3.booted = true;
      s3.engineBusy = true;
      s3.engine = {
        sendCommand: function (str) {
          const wasThinkingAtEntry = mockThinking; // 在更新前记录引擎真实思考态
          if (/^STOP\b/.test(str)) {
            setTimeout(function () {
              mockThinking = false;
              s3.engineBusy = false;
              s3.pumpSchedule(0);
            }, 22);
          } else if (/^(YXNBEST|YXSEARCHDEFEND|YXBALANCEONE|YXBALANCETWO)\b/.test(str)) {
            mockThinking = true;
          }
          sent.push({ s: str, t: Date.now(), wasThinking: wasThinkingAtEntry });
        }
      };
      // 引擎思考中一口气排入 配置 -> 盘面 -> 搜索，外加第二条规则（模拟用户连改规则）
      s3.cmd('INFO RULE 4');
      s3.cmd('INFO SHOW_DETAIL 2');
      s3.cmd('YXBLOCKRESET');
      s3.cmd('YXBOARD 4,2,1 8,6,2 DONE');
      s3.cmd('YXNBEST 2');
      setTimeout(function () {
        try {
          const nonStop = sent.filter(x => !/^STOP\b/.test(x.s));
          const stops = sent.filter(x => /^STOP\b/.test(x.s));
          const noneSentWhileBusy = sent.every(x => x.wasThinking === false || /^STOP\b/.test(x.s));
          check('泵测试：引擎 thinking 时所有非 STOP 命令均未提前发出（入引擎时思考态均为 false）', noneSentWhileBusy, JSON.stringify(sent.map(x => x.s + '@thinking=' + x.wasThinking)));
          check('泵测试：自动发出 STOP 将引擎收回空闲态', stops.length >= 1);
          const strList = nonStop.map(x => x.s).join(' | ');
          check('泵测试：非 STOP 命令严格 FIFO 顺序且全部送达（RULE->SHOW_DETAIL->YXBLOCKRESET->YXBOARD->YXNBEST）',
            strList === 'INFO RULE 4 | INFO SHOW_DETAIL 2 | YXBLOCKRESET | YXBOARD 4,2,1 8,6,2 DONE | YXNBEST 2', strList);
          let minGap = 9999;
          for (let i = 1; i < sent.length; i++) minGap = Math.min(minGap, sent[i].t - sent[i - 1].t);
          check('泵测试：相邻 sendCommand 间隔 ≥ 25ms（实测设定 32ms 防 std::cin 预读粘连）', minGap >= 25, 'minGap=' + minGap + 'ms');
          check('泵测试：发出 YXNBEST 后 engineBusy 标记为 true', s3.engineBusy === true, 'engineBusy=' + s3.engineBusy);
          resolve();
        } catch (err) {
          console.error(err);
          fail++; console.log('FAIL 泵测试异常: ' + err.message);
          resolve();
        }
      }, 900);
    });
  } catch (err) {
    fail++;
    console.error('VM 测试执行异常:', err);
  }
  console.log('\n=== v314 冷启免回源 wasm 与会话防假停专项 ===');
  check('v314 boot 传入 wasmBinary: wasmCheckBuf 免回源', worker.includes('wasmBinary: wasmCheckBuf,'));
  check('v314 pump 下发搜索命令时设置 anSession.dispatched = true', worker.includes('anSession.dispatched = true;'));
  check('v314 onReceiveStdout 裸坐标带 dispatched && !anEngineDirty 门控', worker.includes('!anSession.chunked && anSession.dispatched === true && !anEngineDirty'));
  check('v314 analyzeStartCore 清理 cmdQueue 残留 STOP/旧 YX 命令', worker.includes('cmdQueue.length = 0;') && worker.includes('dispatched: false'));
  check('v314 sw.js 的 .wasm 改为镜像缓冲竞速', sw.includes('fetchWithMirror(url.href, 6500)') && !sw.includes('e.respondWith(fetch(req).then(function (r) { return withIsolation(r, false); })'));
  check('v314 app.js 内嵌 worker 与 insight-worker.js 逐字节一致', (function(){ const m = app.match(/^window\.__QJ_WORKER_SRC__ = (.*);$/m); return !!(m && JSON.parse(m[1]) === worker); })());
  check('v314 精确内核参数/去knots/来源标注未动', worker.includes('3600000') && worker.includes('patchDataConfigNoKnots') && app.includes('github.com/xiaoxu4452/Meter-Gomoku'));
  console.log('\n=== v315 真无限分析模式 + 线程扩容专项 ===');
  check('worker 版本号与 version.json 同步（v316+）', workerNum === workerVer && workerNum !== '');
  check('v315 worker 工作线程默认上限 min(16, 逻辑核心)', (worker.match(/Math\.min\(16, Math\.max\(1, Number\(navigator\.hardwareConcurrency\) \|\| 8\)\)/g) || []).length === 3 && !/Math\.min\(8, Math\.max\(1, Number\(navigator\.hardwareConcurrency\)/.test(worker));
  check('v315 app 迁移旧默认 8 线程 + 手选标记', app.includes('function anMigrateThreadsV315()') && app.includes('qj_analysis_threads_v315_migrated') && app.includes("localStorage.setItem('qj_analysis_threads_v315_explicit', '1')") && app.includes('anMigrateThreadsV315();'));
  check('v315 精确内核权重/规则/坐标/去knots 均未动', worker.includes('patchDataConfigNoKnots') && worker.includes('rapfi-044.data') && worker.includes('flipY_X') && /maxDepth: 99|md, 1, 200, 99/.test(worker) && app.includes('github.com/xiaoxu4452/Meter-Gomoku'));
  check('v315 warmupEngine 不再单独发 TIMEOUT_TURN 3600000（避免与缓存的 0 不一致）', !worker.includes("cmd('INFO TIMEOUT_TURN 3600000')"));
  check('v315 app.js 内嵌 worker 与 insight-worker.js 逐字节一致', (function(){ const m = app.match(/^window\.__QJ_WORKER_SRC__ = (.*);$/m); return !!(m && JSON.parse(m[1]) === worker); })());
  // VM 实测 applyTimeControl：无限->0 顺序正确；有限->Turn only
  (function(){
    try {
      const s = createWorkerVm(); s.engine = { sendCommand: function(){} }; s.booted = true;
      s.currentTimeoutTurn = -1; s.currentTimeoutMatch = -1; s.currentTimeLeft = -1;
      s.cmdQueue.length = 0; s.applyTimeControl(0);
      const q0 = s.cmdQueue.slice();
      check('VM applyTimeControl(0) 顺序 TIMEOUT_MATCH 0 -> TIMEOUT_TURN 0 -> TIME_LEFT 2147483647（无 3600000/6000000）', JSON.stringify(q0) === JSON.stringify(['INFO TIMEOUT_MATCH 0', 'INFO TIMEOUT_TURN 0', 'INFO TIME_LEFT 2147483647']), JSON.stringify(q0));
      const s2 = createWorkerVm(); s2.engine = { sendCommand: function(){} }; s2.booted = true;
      s2.cmdQueue.length = 0; s2.applyTimeControl(0); s2.cmdQueue.length = 0; s2.applyTimeControl(5000);
      const q1 = s2.cmdQueue.slice();
      check('VM applyTimeControl 0 -> 5000：只补发 TIMEOUT_TURN 5000（Turn-only，不限 match）', JSON.stringify(q1) === JSON.stringify(['INFO TIMEOUT_TURN 5000']), JSON.stringify(q1));
      s2.cmdQueue.length = 0; s2.applyTimeControl(0);
      const q2 = s2.cmdQueue.slice();
      check('VM applyTimeControl 5000 -> 0：发 TIMEOUT_TURN 0 回到真 Infinite', JSON.stringify(q2) === JSON.stringify(['INFO TIMEOUT_TURN 0']), JSON.stringify(q2));
    } catch (e) { fail++; console.log('FAIL v315 VM applyTimeControl 异常: ' + e.message); }
  })();

  console.log('\n=== v316 规则屏障 + 派发自愈专项 ===');
  check('worker 版本号与 version.json 同步（v316+）', workerNum === workerVer && workerNum !== '');
  check('v316 含 setRuleForce（每次分析强制重发 INFO RULE/SHOW_DETAIL）', worker.includes('function setRuleForce(ruleId)') && worker.includes('setRuleForce(ruleId)') && worker.includes("cmd('INFO RULE ' + engineRule)"));
  check('v316 屏障 YXSHOWFORBID + FORBID 拦截 + 自愈/看门狗/迟到裸坐标防护', worker.includes("cmd('YXSHOWFORBID')") && worker.includes('function anOnForbidLine()') && worker.includes('function anRecoverSession(reason)') && worker.includes('function anArmDispatchWatch(token)') && worker.includes("anRecoverSession('stale-bare')") && worker.includes("anRecoverSession('prep-timeout')") && worker.includes("anRecoverSession('dispatch-no-output')"));
  check('v316 purge 正则含 YXSHOWFORBID，且禁止旧版裸塞 YXNBEST（ENGINE_MULTI 走 anIssuePrep）', /YXSHOWFORBID\|BEGIN\|BOARD/.test(worker) && worker.includes('if (ENGINE_MULTI) {') && worker.includes('anIssuePrep(anSession);'));
  check('v316 STOP 去重 + 忙泵/空闲 tick 节流 700ms', worker.includes('now - lastStopSentAt > 700') && worker.includes('Date.now() - lastStopSentAt > 700') && worker.includes('if (/^STOP\\b/.test(t)) {'));
  (function(){
    try {
      const s = createWorkerVm(); s.ENGINE_MULTI = true; s.booted = true; s.engine = { sendCommand: function(){} };
      s.anResetPrepState(); s.cmdQueue.length = 0;
      s.anSession = { token: 7, mode: 'analysis', msgMode: 'analysis', active: true, dispatched: false, infinite: true, chunked: false, startedAt: Date.now(), lastEmit: 0, movetimeMs: 0, board: 'YXBOARD 8,7,1 DONE', n: 2, searchCmd: 'YXNBEST 2', stopping: false, ruleId: 4, opts: { threads: 12, hashMb: 256, caution: 3 }, resetReq: false, attempt: 0, sawOutput: false, dispatchedAt: 0 };
      s.anStartHeartbeat();
      s.anIssuePrep(s.anSession);
      const q0 = s.cmdQueue.slice();
      check('v316 VM：屏障批次含强制 INFO RULE 4 / CAUTION / BLOCKRESET / YXBOARD / 末尾 YXSHOWFORBID，且未掺入 YXNBEST',
        q0.indexOf('INFO RULE 4') >= 0 && q0.indexOf('INFO CAUTION_FACTOR 3') >= 0 && q0.indexOf('YXBLOCKRESET') !== -1 && q0.indexOf('YXBOARD 8,7,1 DONE') !== -1 && q0[q0.length - 1] === 'YXSHOWFORBID' && q0.indexOf('YXNBEST 2') < 0 && q0.indexOf('INFO RULE 4') < q0.indexOf('YXBOARD 8,7,1 DONE'), JSON.stringify(q0));
      // 屏障未发出前收到 FORBID：必须忽略（迟到应答）
      s.anPrepBarrier.sent = false; s.anOnForbidLine();
      check('v316 VM：屏障未进入等待（sent=false）时 FORBID 不会提前派发 YXNBEST', s.anSession.dispatched === false && s.cmdQueue.indexOf('YXNBEST 2') < 0);
      // 发送后收到 FORBID -> 派发 YXNBEST 并挂看门狗
      s.anPrepBarrier.sent = true; s.anOnForbidLine();
      check('v316 VM：收到 FORBID 应答后置 dispatched=true 并追加 YXNBEST，挂上派发看门狗', s.anSession.dispatched === true && s.anSession.sawOutput === false && s.cmdQueue[s.cmdQueue.length - 1] === 'YXNBEST 2' && s.anWatchTimer !== 0, JSON.stringify({ d: s.anSession.dispatched, w: !!s.anWatchTimer, q: s.cmdQueue.slice(-2) }));
      // 陈旧计数：旧会话在途 FORBID 被丢弃，不触发派发
      s.anResetPrepState(); s.cmdQueue.length = 0;
      s.anSession = { token: 8, mode: 'analysis', msgMode: 'analysis', active: true, dispatched: false, infinite: true, chunked: false, startedAt: Date.now(), lastEmit: 0, movetimeMs: 0, board: 'YXBOARD 8,7,1 DONE', n: 2, searchCmd: 'YXNBEST 2', stopping: false, ruleId: 4, opts: { threads: 12, hashMb: 256, caution: 3 }, resetReq: false, attempt: 0, sawOutput: false, dispatchedAt: 0 };
      s.anIssuePrep(s.anSession); s.anPrepBarrier.sent = true; s.anStaleForbid = 1; const staleBefore = s.anStaleForbid; s.anOnForbidLine();
      check('v316 VM：陈旧 FORBID 计数>0 时首条 FORBID 被丢弃（不派发）且计数递减', s.anSession.dispatched === false && s.cmdQueue.indexOf('YXNBEST 2') < 0 && s.anStaleForbid === staleBefore - 1);
      s.anOnForbidLine();
      check('v316 VM：丢弃陈旧应答后，下一条真实 FORBID 正常派发 YXNBEST', s.anSession.dispatched === true && s.cmdQueue[s.cmdQueue.length - 1] === 'YXNBEST 2');
      // 自愈：无输出看门狗触发 -> attempt+1、走 STOP 握手、挂起 replay
      s.anSession.dispatchedAt = Date.now() - 5000; s.anSession.attempt = 0; s.anSession.sawOutput = false;
      const rec = s.anRecoverSession('dispatch-no-output');
      check('v316 VM：自愈挂起 attempt=1/dispatched=false 并置 anEngineDirty/待重放', rec === true && s.anSession.attempt === 1 && s.anSession.dispatched === false && s.anEngineDirty === true && typeof s.anPendingCustom === 'function' && s.cmdQueue.indexOf('STOP') >= 0, JSON.stringify({ a: s.anSession.attempt, d: s.anSession.dispatched, dirty: s.anEngineDirty, q: s.cmdQueue.slice(-2) }));
      s.anResetPrepState(); clearTimeout(s.anIdleTimer); clearTimeout(s.anHeartbeat); clearTimeout(s.anWatchTimer); clearTimeout(s.anPrepTimer);
    } catch (e) { fail++; console.log('FAIL v316 VM 异常: ' + e.message); }
  })();
  console.log('\n=== v317 持续分析粘性（自然算尽后落子自动续算）专项 ===');
  check('v317 app 含粘性持续分析状态 anContinuous / anNaturalStopNote', app.includes('let anContinuous = false;') && app.includes("let anNaturalStopNote = '';"));
  check('v317 落子/悔棋/重做/变换/插子/规则/载入续算判断改用 anContinuous（不再只看 anRunning）',
    (app.match(/const (resume|wasRunning|codeWasRunning) = anContinuous && anMode === 'analysis'/g) || []).length >= 8);
  check('v317 落子续算条件已用 anContinuous（旧 anRunning 判断已移除）', app.includes("const resume = anContinuous && anMode === 'analysis';\n    anCancelAiTimer();\n    anMoves.push({ x, y, color: anNextColor() });"));
  check('v317 anStartAnalyze 进入持续分析并清空自然算尽提示', app.includes("anContinuous = true; anNaturalStopNote = ''; // v317：进入持续分析"));
  check('v317 analyze-done 自然算尽后设置「再落子自动续算」提示并保留 anContinuous', app.includes("本轮已算尽（' + sc + '）· 再落子自动续算") && app.includes("'本轮搜索已结束 · 再落子自动续算'"));
  check('v317 用户主动停止/扫描/平衡点/计算一手/AI接管/清空棋盘会解除 anContinuous', (app.match(/anContinuous = false;/g) || []).length >= 6);
  check('v317 状态栏优先显示自然算尽提示，且分析按钮禁用仍按 anRunning（算尽后可手动重算）', app.includes('anContinuous && anMode === \'analysis\' && anNaturalStopNote') && app.includes('analyzeBtn.disabled = anRunning && anMode === \'analysis\';'));
  check('v317 stop 按钮解除持续分析并清提示', /bind\('an-stop', \(\) => \{\s*anCancelAiTimer\(\);\s*anContinuous = false; anNaturalStopNote = '';/.test(app));
  check('worker 版本号与 version.json 同步', workerNum === workerVer && workerNum !== '');
  console.log('\n=== v318 深度画像（分阶段命中 / 转折点 / 九宫格 / 棋风威胁链 / VCF-VCT）专项 ===');
  check('v318 app 已嵌入衍生分析核心 QJ_INSIGHT_FACTS_BEGIN', app.includes('/* QJ_INSIGHT_FACTS_BEGIN */') && app.includes('QJInsightFactsCore'));
  check('v318 app 含双槽衍生缓存与 VCF 页面扫描', app.includes('_insightFactsCache') && app.includes('insightDerivedFactsCached') && app.includes('qjRunVcfScan'));
  check('v318 app PDF 含 05 阶段与落点 / 06 攻防画像 / 07 杀法机会 且九宫格推进 y', app.includes("secBar('05', '阶段与落点'") && app.includes("secBar('06', '攻防画像'") && app.includes("secBar('07', '杀法机会'") && app.includes('y += 118;'));
  check('v318 app 棋风字段使用 styleLabel / chainText / defense', app.includes('st.styleLabel || st.style') && app.includes('st.chainText || st.summary') && app.includes('st.defense || st.opponentThreats'));
  check('v318 index 含深度画像卡片与 qjx 样式', html.includes('id="insight-extra-card"') && html.includes('id="insight-extra"') && html.includes('.qjx-vcf-card') && html.includes('qj-insight-extra-style'));
  check('v319 worker 删除后盘 150ms/30K fastMode 降档', !/moveOpts\.movetimeMs = Math\.min\(moveOpts\.movetimeMs, 150\)/.test(worker));
  check('v319 worker 全局节点/速度 + 最深 MultiPV + STOP 空闲握手', worker.includes("lastInfo('TOTALNODES')") && worker.includes('bestGroupDepth') && worker.includes('waitEngineIdle'));
  check('v319 app 曲线/转折同源 + 缓存协议升 20', app.includes('RATING_PROTOCOL_VERSION = 20') && app.includes('const _anPlot = analyzeInsight()') && app.includes('loss <= 0.03'));
  finishTests();
})().catch(function (e) { console.error('FATAL in runVmTests:', e); process.exit(1); });
let testsFinished = false;
function finishTests() {
  if (testsFinished) return;
  testsFinished = true;
  console.log('\n汇总：通过 ' + pass + ' 项，失败 ' + fail + ' 项');
  process.exit(fail ? 1 : 0);
}

console.log('\n=== v320 人机五档（2000/2300/2500/2800/3000+）===');
const profilesSrc = fs.readFileSync(path.join(__dirname, 'engine-profiles.js'), 'utf8');
check('v320 五档按钮齐全', ['2000','2300','2500','2800','3000'].every(l => html.includes('data-level="' + l + '"')) && html.includes('≈2000') && html.includes('≈2300'));
check('v320 AI_LEVELS 五档', /2000: \{ label: '入门', rating: '约 2000'/.test(app) && /2300: \{ label: '提高', rating: '约 2300'/.test(app));
check('v320 默认档位 2300', app.includes('let aiLevel = 2300'));
check('v320 engine-profiles 含 ai2000/ai2300 与强度', /ai2000:[\s\S]*?strength: 65/.test(profilesSrc) && /ai2300:[\s\S]*?strength: 78/.test(profilesSrc));
check('v320 低两档预算折算与满血手数', app.includes('AI_BUDGET_SCALE = { 2000: 0.4, 2300: 0.65 }') && app.includes('AI_FULL_POWER_BY_LEVEL = { 2000: 7, 2300: 11'));
check('v320 dep-bundle 含新 engine-profiles 内容', (function(){ const sb={window:{}}; vm.runInNewContext(fs.readFileSync(path.join(__dirname,'dep-bundle.js'),'utf8'), sb); const nm=sb.window.__QJ_DEP_BUNDLE_NAMES__; const ar=sb.window.__QJ_DEP_BUNDLE__; const i=nm.indexOf('engine-profiles.js'); return i>=0 && /ai2000:[\s\S]*?strength: 65/.test(ar[i]) && /ai2300:[\s\S]*?strength: 78/.test(ar[i]); })());
check('version.json styles 版本与 CSS 构建头注释一致', cssVer && fs.readFileSync(path.join(__dirname,'styles.css'),'utf8').includes('QJ_CSS_BUILD=' + ver.build) && mobVer && ver.resources['mobile.css'] === mobVer);
check('index/sw 的 app.js 与 dep-bundle 引用版本一致', html.includes('app.js?v=' + appVer) && html.includes('dep-bundle.js?v=') && sw.includes('dep-bundle.js?v=') && sw.includes('app.js?v=' + appVer));

console.log('\n=== v321 超保守 / 超激进 ===');
const worker321 = fs.readFileSync(path.join(__dirname,'insight-worker.js'),'utf8');
check('v321 五档风格按钮齐全', ['ultra_conservative','defensive','balanced','aggressive','ultra_aggressive'].every(k => html.includes('data-style="' + k + '"')) && html.includes('超保守') && html.includes('超激进'));
check('v321 app AI_STYLES 五档与 fromStart', /ultra_conservative:[\s\S]*?fromStart: true/.test(app) && /ultra_aggressive:[\s\S]*?fromStart: true/.test(app) && app.includes("const styleFromStart = !!AI_STYLES[aiStyle].fromStart"));
check('v329 worker 超保守/超激进配置（6候选 + 10%/8% 预算 + 超保守 styleMin）', /ultra_conservative:\s*\{[^}]*mode: 'ultra_defense', minCandidates: 6, lossBudget: 0\.10, styleMin: 200/.test(worker321) && /ultra_aggressive:\s*\{[^}]*mode: 'ultra_attack',\s*minCandidates: 6, lossBudget: 0\.08/.test(worker321) && !worker321.includes('lossBudget: 0.42'));
check('v329 worker 真实威胁棋形 + 攻防分档自适应预算 + 必杀/必防底线', worker321.includes('function aiThreatScore') && worker321.includes('attackRaw: attRaw') && worker321.includes('var lossBudget = Math.min(baseBudget, Math.max(isAttack ? 0.03 : 0.04, topWin * (isAttack ? 0.18 : 0.25)))') && worker321.includes('var floorWin = Math.max(0.30, topWin * (isAttack ? 0.78 : 0.72))') && worker321.includes('var minStyle = style.styleMin || 200') && worker321.includes('var fiveNow = results.filter') && worker321.includes('threats[tx + \',\' + ty]') && worker321.includes('if (!ultra && opts.slipRate > 0'));
check('v322 worker 多候选搜索下发 minCandidates=6', worker321.includes('style.minCandidates || 0') && worker321.includes('aiSearchMulti(moves, formalBudget, multiN') && worker321.includes('minCandidates: 6'));
check('v321 样式已加五档风格均分', fs.readFileSync(path.join(__dirname,'styles.css'),'utf8').includes('#ai-styles{grid-template-columns:repeat(5'));
