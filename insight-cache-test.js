/* 回归：「只落子不分析」根因——残缺缓存（rows 长度够但全无引擎数据）被当作有效结果，
 * 命中后直接显示全空画面、永不重算。
 * 验证：1) 有效性判定能区分残缺/有效；2) getInsightCache 拒绝残缺；
 *       3) scan-done 不写入残缺；4) 用旧实现复现 bug（会错误接受残缺）。 */
'use strict';
const fs = require('fs');
const assert = require('assert');
const app = fs.readFileSync('app.js', 'utf8');
let pass = 0, fail = 0;
function ok(name, fn) {
  try { fn(); pass++; console.log('PASS ' + name); }
  catch (e) { fail++; console.error('FAIL ' + name + ' :: ' + e.message); }
}

// 抽取真实函数
function extractFn(name) {
  const at = app.indexOf('function ' + name + '(');
  if (at < 0) throw new Error('缺函数 ' + name);
  let i = app.indexOf(')', at) + 1, depth = 0, started = false;
  for (; i < app.length; i++) {
    if (app[i] === '{') { depth++; started = true; }
    else if (app[i] === '}') { depth--; if (started && depth === 0) { i++; break; } }
  }
  return app.slice(at, i);
}

const hasDataSrc = extractFn('insightCacheHasEngineData');
const Ctx = function () {
  this.insightCacheHasEngineData = null;
};

ok('有效性判定函数存在且区分残缺/有效', () => {
  const ctx = { };
  new Function(hasDataSrc + '\nthis.fn = insightCacheHasEngineData;').call(ctx);
  assert.strictEqual(typeof ctx.fn, 'function', '函数未生成');
  // 残缺：rows 长度够但一手引擎数据都没有
  const bad = { rows: [
    { opening: true, blackWin: null, eval: '', pv: [] },
    { blackWin: null, eval: '', pv: [] },
    { blackWin: null, eval: '', best: null }
  ] };
  assert.strictEqual(ctx.fn(bad), false, '残缺缓存应判为无效');
  // 有效：至少一手有 blackWin
  const good = { rows: [ { blackWin: null, eval: '', pv: [] }, { blackWin: 0.63, eval: '-120', pv: [{x:1,y:1}] } ] };
  assert.strictEqual(ctx.fn(good), true, '含引擎数据的缓存应判为有效');
  // 有效：eval 非空也算
  const good2 = { rows: [ { blackWin: null, eval: '+M15', pv: [] } ] };
  assert.strictEqual(ctx.fn(good2), true, '含 EVAL 的缓存应判为有效');
  // 全空 rows
  assert.strictEqual(ctx.fn({ rows: [] }), false, '空 rows 应判无效');
  assert.strictEqual(ctx.fn(null), false, 'null 应判无效');
});

ok('getInsightCache 命中残缺缓存时返回 null（触发重算）', () => {
  const getSrc = extractFn('getInsightCache');
  const ctx = {
    loadInsightCache: () => ({ k: { rows: [
      { opening: true, blackWin: null, eval: '', pv: [] },
      { blackWin: null, eval: '', pv: [] }
    ] } }),
    insightCacheHasEngineData: null
  };
  new Function(hasDataSrc + '\nthis.f = insightCacheHasEngineData;').call(ctx);
  // 注入同源判定到 getInsightCache 作用域
  const loadSrc = extractFn('loadInsightCache');
  const combined = hasDataSrc + '\n' + loadSrc + '\n' + getSrc + '\nthis.get = getInsightCache;';
  const ctx2 = { localStorage: { getItem: () => null } };
  ctx2.loadInsightCache = null;
  // 让 loadInsightCache 读我们的假数据：重新拼一个只含 get + 判定、直接返回假 store 的版本
  const combined2 = hasDataSrc + '\nfunction loadInsightCache(){return __box.v;}\n' + getSrc + '\nthis.get = getInsightCache;';
  const __box = { v: { k: { rows: [ { opening: true, blackWin: null }, { blackWin: null, eval: '', pv: [] } ] } } };
  const holder = {};
  new Function('__box', combined2).call(holder, __box);
  assert.strictEqual(holder.get('k'), null, '残缺缓存应被拒绝');
  // 有效缓存应正常返回
  __box.v = { k: { rows: [ { blackWin: 0.5, eval: '0', pv: [] } ] } };
  assert.ok(holder.get('k'), '有效缓存应命中');
});

ok('scan-done 只缓存含引擎数据的结果', () => {
  const at = app.indexOf('insightCacheHasEngineData({ rows: insightRows })');
  assert(at >= 0, '写入缓存前未做有效性校验');
  const putAt = app.indexOf('putInsightCache(insightActiveCacheKey', at);
  assert(putAt > at && putAt - at < 300, '校验未紧邻写入点');
});

ok('旧实现复现 bug：旧的 getInsightCache 会错误接受残缺缓存', () => {
  const oldGet = function (key) {
    const rec = ({ k: { rows: [ { opening: true, blackWin: null }, { blackWin: null, eval: '', pv: [] } ] } })[key];
    return rec && Array.isArray(rec.rows) && rec.rows.length ? rec : null;
  };
  // 旧逻辑只看 rows.length，会把全空结果当有效 → 复现「只摆子不分析」
  assert.ok(oldGet('k'), '旧实现应当错误接受残缺缓存（证明 bug 可复现）');
  // 新实现拒绝
  const ctx = {};
  new Function(hasDataSrc + '\nthis.f = insightCacheHasEngineData;').call(ctx);
  assert.strictEqual(ctx.f(oldGet('k')), false, '新实现应拒绝旧实现接受的残缺缓存');
});

console.log('\n通过 ' + pass + ' 项，失败 ' + fail + ' 项');
process.exit(fail ? 1 : 0);
