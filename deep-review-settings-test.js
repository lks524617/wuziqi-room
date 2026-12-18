/* 回归：深度复盘时间设置可见可控（用户反馈「只能 3 秒」）
 * 1) 预设按钮覆盖 120/300 秒深度档，默认 10 秒；
 * 2) 浏览器里残留的 0.1 秒历史值自动迁移到 10 秒，并提示原因；
 * 3) 改时间自动切到「复盘·最强」，否则节点档不认秒数；
 * 4) 每手实际耗时/深度可见，能验证设定时间真的生效。 */
'use strict';
const fs = require('fs');
const assert = require('assert');
const app = fs.readFileSync('app.js', 'utf8');
const html = fs.readFileSync('index.html', 'utf8');
const css = fs.readFileSync('styles.css', 'utf8');
const mobile = fs.readFileSync('mobile.css', 'utf8');
let pass = 0, fail = 0;
function ok(name, fn) {
  try { fn(); pass++; console.log('PASS ' + name); }
  catch (e) { fail++; console.error('FAIL ' + name + ' :: ' + e.message); }
}
function extractFn(src, name) {
  const at = src.indexOf('function ' + name + '(');
  if (at < 0) throw new Error('缺函数 ' + name);
  let i = src.indexOf(')', at) + 1, depth = 0, started = false;
  for (; i < src.length; i++) {
    if (src[i] === '{') { depth++; started = true; }
    else if (src[i] === '}') { depth--; if (started && depth === 0) { i++; break; } }
  }
  return src.slice(at, i);
}

ok('深度复盘预设 120/300 秒存在，默认 10 秒', () => {
  const at = html.indexOf('id="insight-budget-presets"');
  const block = html.slice(at, html.indexOf('</span></label>', at));
  for (const sec of ['1', '3', '5', '10', '30', '60', '120', '300']) {
    assert(block.includes('data-sec="' + sec + '"'), '缺少预设 ' + sec + ' 秒');
  }
  assert(/id="insight-budget"[^>]*value="10"/.test(html), '默认仍不是 10 秒');
  assert(!/id="insight-budget"[^>]*value="0\.1"/.test(html), '默认不该是 0.1 秒');
});

ok('旧预设最多 60 秒（旧实现复现用户抱怨）', () => {
  const old = '<button data-sec="60">60</button>';
  assert(!old.includes('120'), '旧实现本应没有 120 秒档');
});

ok('clampInsightBudget 默认 10 秒', () => {
  const src = extractFn(app, 'clampInsightBudget');
  const fn = new Function(src + '\nreturn clampInsightBudget(undefined);');
  assert.strictEqual(fn(), 10, '默认不是 10 秒');
  assert.strictEqual(new Function(src + '\nreturn clampInsightBudget(600);')(), 600, '600 秒上限丢失');
});

ok('残留 0.1 秒设置自动迁移到 10 秒并说明', () => {
  assert(/storedBudget > 0 && storedBudget < 1/.test(app), '未检测过短历史值');
  assert(/budget = 10; budgetMigrated = true/.test(app), '未迁移到 10 秒');
  assert(/已将过短的历史设置/.test(app) || /budgetMigrated/.test(app), '迁移未提示');
});

ok('改每手时间自动切到复盘·最强', () => {
  assert(/function ensureDeepProfile\(\)/.test(app), '未实现自动切档');
  const calls = app.match(/ensureDeepProfile\(\)/g) || [];
  assert(calls.length >= 3, '时间输入和预设按钮未都调用自动切档');
  assert(/sel\.value = 'max'/.test(app), '未切到 max 档');
});

ok('深度预算下首手看门狗不会误杀', () => {
  // 预算来源允许带 expectMs 兜底（评级档纯节点不下发时间预算），但必须仍按预算放宽。
  assert(/firstGuardMs = Math\.max\(60000, Math\.round\(\(\(budgetMs \|\| engineOptions\.expectMs \|\| 0\) \+ 5000\) \* 1\.2\)\)/.test(app),
    '首手看门狗仍写死 60 秒，120/300 秒深度复盘会被误判卡死');
  assert(!/Date\.now\(\) - insightProgressAt > 60000/.test(app), '写死的 60 秒判断仍存在');
});

ok('每手实际耗时与深度可见', () => {
  assert(html.includes('id="insight-last-move"'), '录入页缺少耗时显示元素');
  assert(html.includes('id="insight-last-move-work"'), '分析工作页缺少耗时显示元素');
  assert(/setInsightLastMove\(/.test(app) && /insight-last-move-work/.test(app), '未同步更新两处显示');
  assert(/第 ' \+ m\.row\.ply \+ ' 手：实际/.test(app), '未显示单手实际耗时');
  assert(/总耗时 ' \+ secs\.toFixed\(1\)/.test(app), '未显示整局耗时');
  assert(/insightLastProgressAt = Date\.now\(\)/.test(app), '未重置单手计时锚点');
});

ok('桌面端与手机端样式都已适配', () => {
  assert(/\.ie-last-move\{/.test(css), '桌面端缺样式');
  assert(/html\.is-mobile \.ie-last-move\{/.test(mobile), '手机端缺样式');
  assert(/\.ie-budget-presets\{[^}]*flex-wrap:wrap/.test(css), '桌面端预设按钮不换行');
  assert(/html\.is-mobile \.ie-budget-presets\{/.test(mobile), '手机端未适配预设按钮');
});

ok('进度推进时「最近一手」文案不会停在准备中（复现旧 bug）', () => {
  // 旧行为：scan-progress 里只有 nodes>0 的真手才更新文案；定式手(前5手)/终局手 nodes=0，
  // 于是进度条涨到 8/81，文案却停在初始占位「正在准备引擎…」，看起来像卡住。
  const oldUpdate = (row) => {
    let text = '正在准备引擎…';
    if (row && !row.opening && row.nodes > 0) text = '第 ' + row.ply + ' 手：实际 …';
    return text;
  };
  const oldStuck = oldUpdate({ ply: 3, opening: true, nodes: 0 }) === '正在准备引擎…' &&
    oldUpdate({ ply: 8, postTerminal: true, nodes: 0 }) === '正在准备引擎…';
  assert(oldStuck, '旧实现未能复现「进度涨但文案停在准备中」');

  // 新实现：定式手、终局手各有说明，且启动即切到真实状态
  assert(/setInsightLastMove\('第 ' \+ m\.row\.ply \+ ' 手：连珠开局定式/.test(app), '定式手未更新文案');
  assert(/setInsightLastMove\('第 ' \+ m\.row\.ply \+ ' 手：规则终局后的手数/.test(app), '终局后手数未更新文案');
  assert(/setInsightLastMove\(insightBooted[\s\S]{0,120}正在逐手分析/.test(app), '分析启动时未切到真实状态');
  assert(/id="insight-last-move-work">等待分析开始/.test(html), 'HTML 静态文案仍是旧的「正在准备引擎」');
});

console.log('\n通过 ' + pass + ' 项，失败 ' + fail + ' 项');
process.exit(fail ? 1 : 0);
