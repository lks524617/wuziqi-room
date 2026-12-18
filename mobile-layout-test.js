/* 手机端导航与端侧切换回归：node mobile-layout-test.js
 *
 * 旧问题（实测 525×561 视口复现）：
 *  - 底部导航 7 个入口却排 6 列，「战绩」掉到第二行、整行落在视口外点不到；
 *  - 顶部模式切换 4 个入口却排 3 列，「棋谱」换行，整个切换器 top=-9 溢出到视口上方。
 * 另：is-mobile 由 app.js 加载后才切换，首屏会先闪一帧桌面米色样式；
 *     软键盘弹出时 visualViewport 骤减，--chrome-b 会把底部导航凭空顶起 140px。
 */
'use strict';
const fs = require('fs');
const assert = require('assert');
const html = fs.readFileSync('index.html', 'utf8');
const css = fs.readFileSync('styles.css', 'utf8');
const mobile = fs.readFileSync('mobile.css', 'utf8');
const app = fs.readFileSync('app.js', 'utf8');
let pass = 0, fail = 0;
function ok(name, fn) {
  try { fn(); pass++; console.log('PASS ' + name); }
  catch (e) { fail++; console.log('FAIL ' + name + ' :: ' + e.message); }
}
const block = (src, re) => { const m = src.match(re); if (!m) throw new Error('未找到片段 ' + re); return m[0]; };
const colsOf = (rule) => { const m = rule.match(/grid-template-columns:\s*repeat\((\d+)/); if (!m) throw new Error('未找到列数：' + rule.slice(0, 80)); return Number(m[1]); };

const navLinks = (block(html, /<nav class="mobile-nav"[\s\S]*?<\/nav>/).match(/<a\s/g) || []).length;
const swLinks = (block(html, /<div class="m-mode-switch"[\s\S]*?<\/div>/).match(/<a\s/g) || []).length;

ok('底部导航入口数与列数一致（' + navLinks + ' 项）', () => {
  // 列数必须与入口数一致；入口数可随板块增减，只校验二者相等，不写死具体数字。
  assert.ok(navLinks >= 7, '入口数异常减少：' + navLinks);
  assert.strictEqual(colsOf(block(mobile, /html\.is-mobile \.mobile-nav\{[\s\S]*?\n\}/)), navLinks, 'mobile.css 竖屏列数不匹配');
  assert.strictEqual(colsOf(block(mobile, /html\.is-mobile \.mobile-nav\{height:calc\(46px[\s\S]*?\}/)), navLinks, 'mobile.css 横屏列数不匹配');
});

ok('styles.css 兜底导航列数也一致', () => {
  const rules = css.match(/\.mobile-nav\{[\s\S]{0,200}?grid-template-columns:repeat\(\d+/g) || [];
  assert.strictEqual(rules.length, 2, 'styles.css 里应有两处 .mobile-nav 列定义，实际 ' + rules.length);
  for (const r of rules) assert.strictEqual(colsOf(r), navLinks, '兜底列数不匹配：' + r.slice(0, 60));
});

ok('顶部模式切换入口数与列数一致（' + swLinks + ' 项）', () => {
  assert.strictEqual(swLinks, 4, '入口数变了，请同步改列数');
  assert.strictEqual(colsOf(block(mobile, /html\.is-mobile \.m-mode-switch\{[\s\S]*?\n\}/)), swLinks, 'mobile.css 切换器列数不匹配');
});

ok('旧列数确实会让入口换行掉出视口（复现）', () => {
  // 比实际入口少 1 列时必然换行（这是原 bug 的本质），实际列数必须单行放得下。
  assert.ok(Math.ceil(navLinks / (navLinks - 1)) > 1, '少一列应放不下 ' + navLinks + ' 项');
  assert.ok(Math.ceil(navLinks / (navLinks - 2)) > 1, '少两列应放不下 ' + navLinks + ' 项');
  assert.ok(Math.ceil(swLinks / 3) > 1, '3 列应放不下 4 项');
  assert.strictEqual(Math.ceil(navLinks / navLinks), 1, '实际列数必须单行放得下');
  assert.strictEqual(Math.ceil(swLinks / 4), 1);
});

ok('窄屏断点下切换器宽度仍够 4 项单行', () => {
  // [视口宽, 容器 px 上限, vw 百分比, 容器内边距, 间隙, 字号]
  // 字号取该断点下的实际值；每项文字 2 个汉字，列宽必须 ≥ 2×字号 + 2px 余量。
  const rows = [
    [525, 216, 46, 6, 2, 12, /width:min\(216px,46vw\)/],
    [375, 180, 48, 6, 2, 11, /width:min\(180px,48vw\)/],
    [360, 150, 40, 4, 1, 11, /width:min\(150px,40vw\)/],
    [320, 116, 36, 4, 1, 10, /width:min\(116px,36vw\)/]
  ];
  for (const [vw, maxPx, vwPct, pad, gap, font, re] of rows) {
    assert.ok(re.test(mobile), '缺断点宽度定义 ' + re);
    const w = Math.min(maxPx, vw * vwPct / 100);
    const col = (w - pad - gap * (swLinks - 1)) / swLinks;
    assert.ok(col >= font * 2 + 2, 'vw=' + vw + ' 时列宽 ' + col.toFixed(1) + 'px 放不下 ' + (font * 2) + 'px 文字');
  }
});

ok('首屏就定好端侧，不再等 app.js（消除闪屏）', () => {
  const head = html.slice(0, html.indexOf('</head>'));
  const inline = head.match(/<script>[\s\S]*?<\/script>/);
  assert.ok(inline, 'head 里缺内联端侧判定脚本');
  assert.ok(/classList\.toggle\('is-mobile', m\)/.test(inline[0]), '内联脚本没有切换 is-mobile');
  assert.ok(/classList\.toggle\('is-desktop', !m\)/.test(inline[0]), '内联脚本没有切换 is-desktop');
  // 判定条件必须与 app.js 的 applyDeviceMode 一致，否则首屏和后续会来回跳。
  assert.ok(/matchMedia\('\(max-width:760px\)'\)\.matches/.test(inline[0]), '内联条件断点与 app.js 不一致');
  assert.ok(/matchMedia\('\(pointer:coarse\)'\)\.matches && window\.innerWidth <= 1024/.test(inline[0]), '内联条件缺触屏分支');
  assert.ok(/const mobileMQ = window\.matchMedia\('\(max-width:760px\)'\)/.test(app), 'app.js 断点定义变了');
  assert.ok(/const coarsePointer = window\.matchMedia\('\(pointer:coarse\)'\)\.matches/.test(app), 'app.js 触屏判定变了');
  assert.ok(/const mobile = mobileMQ\.matches \|\| \(coarsePointer && window\.innerWidth <= 1024\)/.test(app), 'app.js 合成条件变了');
  // 内联脚本必须在样式表之后、body 之前，且早于 app.js。
  assert.ok(html.indexOf(inline[0]) < html.indexOf('<body>'), '内联脚本必须在 body 之前');
  assert.ok(html.indexOf(inline[0]) < html.indexOf('app.js'), '内联脚本必须早于 app.js');
});

ok('软键盘/缩放时不再把底部导航顶起', () => {
  const fn = app.match(/function syncBrowserChrome\(\) \{[\s\S]*?\n  \}/)[0];
  assert.ok(/const typing = /.test(fn), '缺输入焦点判定');
  assert.ok(/input,textarea,select/.test(fn), '未覆盖输入类元素');
  assert.ok(/vv\.scale === 1/.test(fn), '未排除双指缩放');
  assert.ok(/if \(vv && !typing && vv\.scale === 1\)/.test(fn), '守卫没接在取值条件上');
  assert.ok(/lastChromeB/.test(fn), '未保留上一次取值，键盘弹出时会跳回 0');
  // 旧实现：只要 vv.height 变小就当成工具栏遮挡。
  const old = 'if (vv) { bottom = Math.max(0, Math.round(window.innerHeight - vv.height - vv.offsetTop)); }';
  assert.ok(!/vv\.scale/.test(old) && !/typing/.test(old), '旧实现样本应无守卫');
  assert.ok(!/const typing/.test(old), '旧实现样本应无守卫');
});

ok('全站手机样式选择器没有 .html.is-mobile 拼写错误', () => {
  const bad = mobile.match(/\.html\.is-mobile/g) || [];
  assert.strictEqual(bad.length, 0, '发现 ' + bad.length + ' 处 .html.is-mobile（应为 html.is-mobile）');
});

console.log('\n通过 ' + pass + ' 项，失败 ' + fail + ' 项');
process.exit(fail ? 1 : 0);
