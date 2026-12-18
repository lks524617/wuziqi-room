/* 回归：对局页桌面端布局合理化（用户反馈「界面设计不太合理」）
 * 旧问题：三列布局 216px 玩家卡(下方整列空白) + 棋盘 + 250px 侧栏；
 *         右栏太窄把「分钟」挤成竖排，长说明把设置项压到屏幕外。
 * 新布局：玩家双方卡并排置顶，棋盘占满左栏，设置栏 300px；说明折叠；单位不换行。 */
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

ok('玩家卡有并列容器 players-bar，白卡插入其中', () => {
  assert(/id="players-bar"/.test(html), '页面缺 players-bar 容器');
  assert(html.indexOf('id="player-top"') > html.indexOf('id="players-bar"'), '黑卡不在容器内');
  const fn = extractFn(app, 'ensureWhiteCard');
  assert(/players-bar/.test(fn), 'ensureWhiteCard 未写入 players-bar');
  assert(/appendChild\(white\)/.test(fn), '白卡未追加到容器');
});

ok('旧实现：白卡插进侧栏导致桌面左右不对称（复现）', () => {
  const old = "const side = $('.side-column');\n    side.insertBefore(white, side.firstChild);";
  assert(old.includes('side-column'), '旧实现断言样本错误');
  assert(!/\$\('\.side-column'\)/.test(extractFn(app, 'ensureWhiteCard')), '新代码仍在插侧栏');
});

ok('白卡幂等：重复调用不会插入第二张', () => {
  const fn = extractFn(app, 'ensureWhiteCard');
  assert(/if \(\$\('#player-white'\)\) return;/.test(fn), '缺幂等保护');
});

ok('桌面两列布局：棋盘变宽、设置栏 300px、玩家卡并列置顶', () => {
  assert(/\.game-layout\{display:grid;grid-template-columns:minmax\(0,1fr\) 300px/.test(css), '非两列布局');
  assert(/\.players-bar\{grid-column:1;grid-row:1;display:grid;grid-template-columns:1fr 1fr/.test(css), '玩家卡未并列');
  assert(!/216px minmax\(0,1fr\) 250px/.test(css), '仍是旧三列布局');
});

ok('响应式断点同步更新', () => {
  const at1080 = css.slice(css.indexOf('@media(max-width:1080px)'), css.indexOf('/* ---------- insight / review'));
  assert(/\.players-bar\{grid-column:1\/-1;grid-row:1/.test(at1080), '1080 断点未适配 players-bar');
  const at760 = css.slice(css.indexOf('@media(max-width:760px)'), css.indexOf('/* 登录与战绩'));
  assert(/\.players-bar,\.board-column,\.side-column\{grid-column:1;grid-row:auto\}/.test(at760), '760 断点未适配');
});

ok('手机端用 display:contents 拆掉 players-bar，保留原并列规则', () => {
  assert(/html\.is-mobile \.players-bar\{display:contents\}/.test(mobile), '手机端未拆容器');
  assert(/html\.is-mobile #player-top\{grid-column:1;grid-row:1/.test(mobile), '手机端黑卡规则丢失');
  assert(/html\.is-mobile #player-white\{grid-column:2;grid-row:1/.test(mobile), '手机端白卡规则丢失');
});

ok('AI 说明折叠：details/summary 默认收起，设置项不再被长文下压', () => {
  assert(/<details class="ai-desc-wrap"><summary>/.test(html), '说明未折叠');
  assert(!/<details[^>]*\bopen\b[^>]*class="ai-desc-wrap"/.test(html), '说明默认展开');
  assert(/\.ai-desc-wrap>summary\{cursor:pointer/.test(css), '桌面摘要样式缺失');
  assert(/html\.is-mobile \.ai-desc-wrap\{display:none\}/.test(mobile), '手机端未隐藏折叠说明');
});

ok('时间输入「分钟」不竖排（桌面+手机均 nowrap）', () => {
  assert(/\.ai-time-row \.time-input>span:last-child\{white-space:nowrap/.test(css), '桌面单位未 nowrap');
  assert(/html\.is-mobile \.ai-time-row \.time-input>span:last-child\{white-space:nowrap/.test(mobile), '手机单位未 nowrap');
  assert(!/\.ai-time-row \.time-input input\{width:100%/.test(css), '桌面 input 仍固定 100%');
});

console.log('\n通过 ' + pass + ' 项，失败 ' + fail + ' 项');
process.exit(fail ? 1 : 0);
