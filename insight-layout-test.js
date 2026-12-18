/* 回归：洞察工作页布局（用户反馈「空这么大一片」「胜率曲线被压缩不完整」）
 * 旧问题：1105px 触发两栏降级、棋盘 grid-row:1/span 2 跨两行，右栏内容一长左侧就空一大片；
 *         曲线 canvas 在隐藏视图里按 320px 绘制，显示后被 CSS 拉伸压扁。
 * 新布局：两列独立堆叠 —— 左=棋盘/逐手一览/深度库，右=局面分析/评估等级；
 *         曲线固定 CSS 高度 220px，隐藏画布不绘制，视图显示与 resize 时重绘。 */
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
  catch (e) { fail++; console.error('FAIL ' + name + ' :: ' + e.message); }
}
function blockOf(src, startMark, closeTag) {
  const a = src.indexOf(startMark);
  if (a < 0) throw new Error('找不到起始标记 ' + startMark);
  const b = src.indexOf(closeTag, a);
  return src.slice(a, b < 0 ? src.length : b + closeTag.length);
}

ok('工作区是两条独立堆叠的列：棋盘列 + 信息列', () => {
  const layout = blockOf(html, '<div class="insight-layout">', '\n    </div>\n  </section>');
  assert(/class="insight-col insight-col-board"/.test(layout), '缺棋盘列容器');
  assert(/class="insight-col insight-col-info"/.test(layout), '缺信息列容器');
  assert(!/class="insight-board-col"[\s\S]*<\/section>[\s\S]*insight-side/.test(layout.replace(/insight-col-info[\s\S]*/, '')), '棋盘与信息列未分开');
});

ok('逐手一览+深度库紧跟棋盘列，不再有下部空区', () => {
  const boardCol = blockOf(html, '<div class="insight-col insight-col-board">', '</div>\n        <div class="insight-col insight-col-info">');
  assert(boardCol.includes('id="insight-move-list"'), '逐手一览未跟随棋盘');
  assert(boardCol.includes('id="deep-summary"'), '深度库未跟随棋盘');
  assert(!html.includes('insight-lower'), '仍残留 insight-lower 下区（空白来源）');
});

ok('局面分析与评估等级在信息列', () => {
  const layout = blockOf(html, '<div class="insight-layout">', '\n    </div>\n  </section>');
  const info = layout.slice(layout.indexOf('insight-col-info'));
  assert(info.includes('id="insight-pv"'), 'PV 不在信息列');
  assert(info.includes('id="insight-move-detail"'), '本手详情不在信息列');
  assert(info.includes('id="insight-grade-summary"'), '棋力评估不在信息列');
  assert(info.includes('id="rating-summary"'), '棋手等级不在信息列');
});

ok('桌面两列网格已定义且宽度合理', () => {
  const m = css.match(/\.insight-layout\{display:grid;grid-template-columns:([^}]+)\}/);
  assert(m, '缺两列网格定义');
  assert((m[1].match(/minmax\(/g) || []).length === 2, '不是两栏 minmax');
  assert(/\.insight-col\{display:flex;flex-direction:column/.test(css), '列未独立堆叠');
  assert(!/\.insight-board-col\{grid-row:1\/span 2\}/.test(css), '棋盘仍跨两行（空白根因）');
});

ok('胜率曲线固定高度不被压缩', () => {
  assert(/\.curve-card canvas#insight-curve\{width:100%;height:220px;min-height:220px/.test(css), '曲线未固定 220px 高度');
  assert(/html\.is-mobile #insight-curve\{[^}]*height:200px;min-height:200px/.test(mobile), '移动端曲线未固定高度');
});

ok('曲线两端与标注都限制在板块内（不越出卡片边框）', () => {
  assert(/const pad = \{ l: 40, r: 18, t: 18, b: 24 \}/.test(app), '绘图区四边未留内边距');
  assert(/const clampX = x => Math\.max\(pad\.l, Math\.min\(pad\.l \+ cw, x\)\)/.test(app), '横坐标未 clamp');
  assert(/const clampY = y => Math\.max\(pad\.t, Math\.min\(pad\.t \+ ch, y\)\)/.test(app), '纵坐标未 clamp');
  assert(/const X = i => clampX\(/.test(app), 'X 未走 clamp');
  assert(/y: clampY\(Y\(r\.blackWin\)\)/.test(app), '黑方线未走 clamp');
  assert(/y: clampY\(Y\(1 - r\.blackWin\)\)/.test(app), '白方线未走 clamp');
  assert(!/fillText\('● 黑方'/.test(app), 'canvas 内图例仍挤在右端（标题已有图例）');
  assert(/ctx\.fillText\(Math\.round\(vHi \* 100\) \+ '%', 4,/.test(app), '纵轴上界标注未贴左边距内');
});

ok('曲线在隐藏画布上不绘制，显示时重绘', () => {
  assert(/if \(!canvas\.clientWidth \|\| !canvas\.offsetParent\) \{ insightCurveDirty = true; return; \}/.test(app), '缺隐藏画布保护');
  assert(/requestAnimationFrame\(insightDrawCurve\)/.test(app), '缺显示后重绘');
  assert(/insightCurveDirty = false/.test(app), '缺脏标记复位');
});

ok('中等宽度收窄两列、窄屏单列', () => {
  assert(/@media\(max-width:1000px\)\{[\s\S]{0,160}?insight-layout\{grid-template-columns:minmax\(0,1fr\) minmax\(0,1fr\)/.test(css), '缺两列收窄断点');
  assert(/@media\(max-width:760px\)\{[\s\S]{0,200}?insight-layout\{grid-template-columns:1fr\}/.test(css), '缺单栏降级断点');
});

ok('移动端两列改单列且顺序正确', () => {
  assert(/html\.is-mobile \.insight-layout\{display:flex;flex-direction:column/.test(mobile), '移动端未单列');
  assert(/html\.is-mobile \.insight-col-board\{order:1\}/.test(mobile), '棋盘列未排前');
  assert(/html\.is-mobile \.insight-col-info\{order:2\}/.test(mobile), '信息列未排后');
});

ok('旧实现复现：棋盘跨两行 + 曲线 112px（对照用）', () => {
  const oldCss = '.insight-board-col{grid-row:1/span 2}';
  const oldCurve = '#insight-curve{width:100%;height:112px;display:block}';
  assert(oldCss.includes('grid-row:1/span 2') && oldCurve.includes('height:112px'), '旧实现样本错误');
  assert(!css.includes('grid-row:1/span 2') && !css.includes('height:112px'), '旧实现仍存在');
});

console.log('\n通过 ' + pass + ' 项，失败 ' + fail + ' 项');
process.exit(fail ? 1 : 0);
