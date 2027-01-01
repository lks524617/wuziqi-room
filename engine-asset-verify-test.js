/* 引擎资产校验加固回归测试（修复「WASM 文件校验失败」）
 * 覆盖：
 *  1) 源码：坏缓存被 validate 拦截、SHA 空哈希不再放行、wasm 下载后双校验、同源兜底
 *  2) 行为：纯 JS SHA-256 与 Node crypto 一致；verifyAssetBuffer 对好/坏 wasm 判定正确；
 *          loadCachedAsset 检出坏 wasm 缓存并删除；ensureAsset 镜像失败后走同源兜底
 *  3) 版本链：app.js / insight-worker.js / 内嵌 worker / index.html / sw.js / version.json 一致
 */
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const crypto = require('crypto');

const app = fs.readFileSync(path.join(__dirname, 'app.js'), 'utf8');
const worker = fs.readFileSync(path.join(__dirname, 'insight-worker.js'), 'utf8').replace(/\r\n/g, '\n');
const html = fs.readFileSync(path.join(__dirname, 'index.html'), 'utf8');
const sw = fs.readFileSync(path.join(__dirname, 'sw.js'), 'utf8');
const ver = JSON.parse(fs.readFileSync(path.join(__dirname, 'version.json'), 'utf8'));
const indexSha = (html.match(/var sha = '([0-9a-f]{40})'/) || [])[1];

let pass = 0, fail = 0;
function ok(cond, name) { if (cond) { pass++; } else { fail++; console.log('FAIL:', name); } }

// ---------- 1. 源码断言 ----------
ok(/function sha256Js\(/.test(worker), '纯 JS SHA-256 兜底存在');
ok(/\.catch\(function \(\) \{ return sha256Js\(buffer\); \}\)/.test(worker), 'crypto.subtle 失败时回退纯 JS SHA-256');
ok(!/if \(!self\.crypto \|\| !self\.crypto\.subtle\) return Promise\.resolve\(''\)/.test(worker), '不再在无 crypto 时返回空哈希');
ok(/if \(key === 'wasm'\)[\s\S]{0,220}WebAssembly\.validate\(rec\.buffer\)/.test(worker), 'loadCachedAsset 对 wasm 缓存做 WebAssembly.validate');
ok(/dbDelete\('files', meta\.file\)\.catch\(function \(\) \{\}\);[\s\S]{0,40}return null;/.test(worker), '坏 wasm 缓存会被删除并回退重下');
ok(/function verifyAssetBuffer\(key, buffer, meta\)/.test(worker), '统一资产校验函数存在');
ok(/return !!hash && hash === meta\.sha256;/.test(worker), '空哈希一律判失败');
ok(!/if \(hash && hash !== meta\.sha256\)/.test(worker), '不再跳过空哈希校验');
ok(!/sha256: hash \|\| meta\.sha256/.test(worker), '缓存哈希固定写官方值，不再把空哈希写成通过');
ok(/return verifyAssetBuffer\(key, buffer, meta\)/.test(worker), '下载完成后走统一校验');
ok(/downloadAsset\(key, true\)/.test(worker), '镜像两轮失败后强制同源兜底重试');
ok(/function fetchPartRaced\(file, expectBytes, onGot, forceOrigin\)/.test(worker), 'fetchPartRaced 支持 forceOrigin');
ok(/var sources = forceOrigin \? \[\{ u: assetUrl\(file\), d: 0 \}\] : partRaceSources\(file\);/.test(worker), 'forceOrigin 使用同源 ./engine/ 地址');
ok(/var hardMs = forceOrigin \? 180000/.test(worker), '同源兜底放宽硬超时');

// ---------- 2. 行为验证 ----------
function cutFn(src, name) {
  const i = src.indexOf('function ' + name + '(');
  if (i < 0) return '';
  let j = src.indexOf('{', i), depth = 0;
  for (; j < src.length; j++) {
    if (src[j] === '{') depth++;
    else if (src[j] === '}') { depth--; if (depth === 0) { j++; break; } }
  }
  return src.slice(i, j);
}

// 2.1 纯 JS SHA-256 与 Node crypto 一致
const fnShaJs = cutFn(worker, 'sha256Js');
ok(!!fnShaJs, '可提取 sha256Js 源码');
const sb1 = { Uint8Array, DataView, Int32Array, Math };
vm.runInNewContext(fnShaJs + ';this.__sha = sha256Js;', sb1);
function toHex(buf) { return crypto.createHash('sha256').update(buf).digest('hex'); }
for (const [label, buf] of [
  ['空输入', Buffer.alloc(0)],
  ['abc', Buffer.from('abc')],
  ['55字节边界', Buffer.from('a'.repeat(55))],
  ['56字节边界', Buffer.from('a'.repeat(56))],
  ['64字节', Buffer.from('b'.repeat(64))],
  ['wasm 文件', fs.readFileSync(path.join(__dirname, 'engine/rapfi-multi-044-simd128.wasm'))]
]) {
  ok(sb1.__sha(buf) === toHex(buf), '纯 JS SHA-256 与 Node 一致：' + label);
}

// 2.2 verifyAssetBuffer 判定
const goodWasm = fs.readFileSync(path.join(__dirname, 'engine/rapfi-multi-044-simd128.wasm'));
const metaWasm = { sha256: toHex(goodWasm), size: goodWasm.length };
const badWasm = Buffer.from(goodWasm); badWasm[badWasm.length - 1] ^= 0xff;
const sb2 = {
  Uint8Array, DataView, Int32Array, Math, WebAssembly,
  self: {}, // 无 crypto.subtle → 走纯 JS sha256
  Promise, Object, Array, Error
};
vm.runInNewContext(fnShaJs + '\n' + cutFn(worker, 'sha256') + '\n' + cutFn(worker, 'verifyAssetBuffer') + ';this.__verify = verifyAssetBuffer;', sb2);
ok(typeof sb2.__verify === 'function', '可提取 verifyAssetBuffer');
(async function () {
  const goodOk = await sb2.__verify('wasm', goodWasm.buffer.slice(goodWasm.byteOffset, goodWasm.byteOffset + goodWasm.byteLength), metaWasm);
  ok(goodOk === true, '合法 wasm + 正确哈希 校验通过');
  const badOk = await sb2.__verify('wasm', badWasm.buffer.slice(badWasm.byteOffset, badWasm.byteOffset + badWasm.byteLength), metaWasm);
  ok(badOk === false, '篡改 1 字节的 wasm 校验失败');
  const junkOk = await sb2.__verify('wasm', new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8]).buffer, { sha256: toHex(Buffer.from([1, 2, 3, 4, 5, 6, 7, 8])) });
  ok(junkOk === false, '非 wasm 字节即使哈希匹配也不通过（WebAssembly.validate 拦截）');

  // 2.3 loadCachedAsset 检出坏缓存
  let deleted = null;
  const sb3 = {
    Uint8Array, WebAssembly, Promise,
    ASSETS: { wasm: metaWasm }, ASSET_VERSION: 'v-test',
    dbGet: () => Promise.resolve({ version: 'v-test', buffer: new Uint8Array([9, 9, 9]).buffer, sha256: metaWasm.sha256 }),
    dbDelete: (store, key) => { deleted = store + '|' + (key && key.file || key); return Promise.resolve(); }
  };
  const metaForGet = { file: 'rapfi-multi-044-simd128.wasm', size: 3, sha256: metaWasm.sha256 }; // 让大小检查通过，只靠 validate 拦截
  sb3.ASSETS = { wasm: metaForGet };
  vm.runInNewContext(cutFn(worker, 'loadCachedAsset') + ';this.__load = loadCachedAsset;', sb3);
  const loaded = await sb3.__load('wasm');
  ok(loaded === null, '坏 wasm 缓存不会被返回');
  ok(deleted && deleted.indexOf('files|rapfi-multi-044-simd128.wasm') === 0, '坏 wasm 缓存被删除');

  // 2.4 ensureAsset：镜像两次失败 → 同源兜底成功
  const sb4 = {
    Promise, console,
    posted: [],
    loadCachedAsset: () => Promise.resolve(null),
    dbClear: () => Promise.resolve(),
    dbDelete: () => Promise.resolve(),
    ASSETS: { wasm: { file: 'w.bin' } },
    self: { postMessage: (m) => sb4.posted.push(m) },
    downloadAsset: (key, forceOrigin) => {
      sb4.calls.push(!!forceOrigin);
      if (!forceOrigin) return Promise.reject(new Error('mirror verify fail'));
      return Promise.resolve('GOOD');
    },
    calls: []
  };
  vm.runInNewContext(cutFn(worker, 'ensureAsset') + ';this.__ensure = ensureAsset;', sb4);
  const res = await sb4.__ensure('wasm');
  ok(res === 'GOOD', '镜像两次失败后同源兜底成功返回有效资产');
  ok(sb4.calls.length === 3 && sb4.calls[0] === false && sb4.calls[1] === false && sb4.calls[2] === true, '调用顺序：镜像→重试镜像→同源兜底');
  ok(sb4.posted.some(m => m.evt === 'asset-retry' && /原站/.test(m.message || '')), '同源兜底有明确的进度提示');

  // ---------- 3. 版本链一致性 ----------
  const qjBuild = (app.match(/const QJ_BUILD = '([^']+)'/) || [])[1];
  const appVer = String(ver.resources['app.js'] || '');
  const workerVer = String(ver.resources['insight-worker.js'] || '');
  const cssVer = String(ver.resources['styles.css'] || '');
  const mobVer = String(ver.resources['mobile.css'] || '');
  ok(!!qjBuild && /^\d{8}-\d{4}$/.test(qjBuild), 'app.js QJ_BUILD 格式有效');
  ok(html.includes("window.QJ_APP_VERSION = '" + appVer + "'"), 'index.html QJ_APP_VERSION 与 version.json 一致');
  ok(new RegExp("wantBuild = \"QJ_BUILD = '" + qjBuild + "'\"").test(html), 'index.html wantBuild 与 app.js 一致');
  ok(html.includes("var BUILD = '" + qjBuild + "'"), 'index.html BUILD 与 app.js 一致');
  ok(html.includes("localApp = './app.js?v=" + appVer + "'"), 'index.html localApp 指向当前 app.js?v=' + appVer);
  ok(ver.build === qjBuild, 'version.json build 与 app.js 一致');
  ok(!!appVer && html.includes('app.js?v=' + appVer), 'version.json app.js 与 index 引用一致');
  ok(!!workerVer && new RegExp('QJ_WORKER_VERSION = ' + workerVer + '\\b').test(worker), 'version.json insight-worker 与 worker 一致');
  ok(html.includes("QJ_APP_VERSION = '" + appVer + "'"), 'index QJ_APP_VERSION 与 version.json app.js 一致');
  ok(sw.includes("SW_VERSION = 'wzq-cache-" + qjBuild), 'sw.js SW_VERSION 带当前构建号');
  ok(new RegExp('EXPECT_APP_TAG = "QJ_BUILD = \'' + qjBuild + '\'"').test(sw), 'SW EXPECT_APP_TAG 与新构建号一致');
  ok(new RegExp('EXPECT_HTML_TAG = "var BUILD = \'' + qjBuild + '\'"').test(sw), 'SW EXPECT_HTML_TAG 与新构建号一致');
  ok(sw.includes("'./app.js?v=" + appVer + "'") && sw.includes("'./insight-worker.js?v=" + workerVer + "'") && sw.includes("'./styles.css?v=" + cssVer + "'") && sw.includes("'./mobile.css?v=" + mobVer + "'"), 'SW 预缓存 app / worker / css 版本一致');
  ok((app.match(new RegExp('insight-worker\\.js\\?v=' + workerVer, 'g')) || []).length >= 2, 'app.js 外部 worker URL 使用当前版本 ?v=' + workerVer);
  const embM = app.match(/window\.__QJ_WORKER_SRC__\s*=\s*("(?:[^"\\]|\\.)*")/);
  ok(!!embM && JSON.parse(embM[1]).replace(/\r\n/g, '\n') === worker, 'app.js 内嵌 worker 与 insight-worker.js 逐字节一致');
  const swMirror = (sw.match(/MIRROR_BASE = 'https:\/\/cdn\.jsdelivr\.net\/gh\/lks524617\/wuziqi-room@([0-9a-f]{40})\//) || [])[1];
  ok(!!swMirror, 'SW MIRROR_BASE 是 40 位提交');
  ok(indexSha === swMirror, 'index.html sha 与 SW MIRROR_BASE 指向同一提交');

  console.log('通过 ' + pass + ' 项，失败 ' + fail + ' 项');
  process.exit(fail ? 1 : 0);
})().catch(function (e) { console.log('TEST ERROR:', e && e.stack || e); process.exit(1); });

