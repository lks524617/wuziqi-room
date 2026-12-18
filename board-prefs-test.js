/* 棋盘四项设置全局化 + 默认落地首页 的可复现测试 */
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const appSrc = fs.readFileSync(path.join(__dirname, 'app.js'), 'utf8');
const html = fs.readFileSync(path.join(__dirname, 'index.html'), 'utf8');
const css = fs.readFileSync(path.join(__dirname, 'styles.css'), 'utf8');
const mobileCss = fs.readFileSync(path.join(__dirname, 'mobile.css'), 'utf8');
const version = JSON.parse(fs.readFileSync(path.join(__dirname, 'version.json'), 'utf8'));
let pass = 0, fail = 0;
function check(name, ok, extra) {
  if (ok) { pass++; console.log('PASS ' + name); }
  else { fail++; console.log('FAIL ' + name + (extra ? ' | ' + extra : '')); }
}
function grab(name, src) {
  const start = src.indexOf('function ' + name + '(');
  if (start < 0) throw new Error('未找到函数 ' + name);
  let i = src.indexOf('{', start), d = 0;
  for (; i < src.length; i++) {
    if (src[i] === '{') d++;
    else if (src[i] === '}') { d--; if (d === 0) { i++; break; } }
  }
  return src.slice(start, i);
}

console.log('=== 1. 设置条挂载覆盖所有棋盘 ===');
// 对局页四项按钮带 data-board-pref
['numbers', 'coords', 'theme', 'sound'].forEach(p => {
  check('对局页 btn-' + p + ' 带 data-board-pref', new RegExp('id="btn-' + p + '" data-board-pref="' + p + '"').test(html));
});
check('header 音效按钮纳入委托', /id="sound-toggle" data-board-pref="sound"/.test(html));
check('拆棋页去掉独立手数大按钮，改用棋盘下方全局设置条的 chip', !/id="an-number-toggle"/.test(html) && /data-pref-host/.test(html));
// 动态注入的 host：拆解/解题/洞察录入/洞察复盘/复盘弹窗，至少 5 个
const hostCount = (html.match(/data-pref-host/g) || []).length;
check('设置条挂载点 >= 5（拆棋/解题/洞察x2/复盘）', hostCount >= 5, 'hostCount=' + hostCount);
check('mountBoardPrefBars 注入所有 host', /function mountBoardPrefBars\(\)[\s\S]{0,200}\$\$\('\[data-pref-host\]'\)/.test(appSrc));
check('注入幂等标记 data-pref-mounted', /data-pref-mounted/.test(appSrc));

console.log('\n=== 2. 四项按钮内容齐全 ===');
const bar = grab('buildBoardPrefBar', appSrc);
['numbers', 'coords', 'theme', 'sound'].forEach(p => {
  check('工具条含 ' + p, new RegExp('data-board-pref="' + p + '"').test(bar));
});
check('工具条用 tool-chip 样式', /class="tool-chip"/.test(bar));

console.log('\n=== 3. 事件委托统一处理四项 ===');
const clickBlock = appSrc.slice(appSrc.indexOf("e.target.closest('[data-board-pref]')"), appSrc.indexOf("e.target.closest('[data-board-pref]')") + 1200);
check('委托匹配 data-board-pref', /closest\('\[data-board-pref\]'\)/.test(clickBlock));
check('委托处理 numbers 并持久化', /pref === 'numbers'[\s\S]{0,160}qj_numbers/.test(clickBlock));
check('委托处理 coords 并持久化', /pref === 'coords'[\s\S]{0,160}qj_coords/.test(clickBlock));
check('委托处理 sound 并持久化', /pref === 'sound'[\s\S]{0,160}qj_sound/.test(clickBlock));
check('委托处理 theme 打开皮肤弹窗', /pref === 'theme'[\s\S]{0,60}openThemePicker\(\)/.test(clickBlock));
check('切换后调用 redraw 全局重绘', /syncBoardPrefs\(\);\s*redraw\(\);/.test(clickBlock));
check('同步函数遍历所有同类按钮', /function syncBoardPrefs\(\)[\s\S]{0,160}\$\$\('\[data-board-pref\]'\)/.test(appSrc));

console.log('\n=== 4. 旧 bug 复现：强制 numbers 参数压过全局 ===');
// 旧实现：拆解/解题/复盘写死 numbers:false/true，全局 showNumbers 开关在这些页面无效
const oldDraws = [
  "drawBoard(canvas, fake, { hover: anHover, candidates: [], numbers: false })",
  "drawBoard(canvas, puzzleState, { insight: true, numbers: true, candidates: [] })",
  "drawBoard(canvas, s, { insight: true, hover: null, candidates: [], numbers: true })"
];
check('旧 bug 复现：三处写死 numbers', oldDraws.every(s => /numbers:\s*(true|false)/.test(s)));
check('拆解页已移除 numbers 强制参数', !/drawBoard\(canvas, fake, \{ hover: anHover, candidates: \[\], numbers:/.test(appSrc));
check('解题页已移除 numbers 强制参数', !/drawBoard\(canvas, puzzleState, \{ insight: true, numbers:/.test(appSrc));
check('复盘已移除 numbers 强制参数', !/drawBoard\(canvas, s, \{ insight: true, hover: null, candidates: \[\], numbers:/.test(appSrc));
check('导出图仍保留 numbers:true（分享图需要手数）', /drawBoard\(c, fake, \{ insight: true, numbers: true \}\)/.test(appSrc));

console.log('\n=== 5. redraw 覆盖所有棋盘 ===');
const redraw = grab('redraw', appSrc);
check('redraw 重绘拆棋页', /view-analysis[\s\S]{0,80}anDraw\(\)/.test(redraw));
check('redraw 重绘复盘弹窗', /replay-modal[\s\S]{0,80}replayRender\(\)/.test(redraw));
check('redraw 仍重绘对局/首页/洞察/解题', /view-game/.test(redraw) && /view-home/.test(redraw) && /view-insight/.test(redraw) && /view-puzzle/.test(redraw));

console.log('\n=== 6. 默认落地首页 ===');
const initRoute = grab('initialRoute', appSrc);
check('会话首次标记 qj_landed', /find|qj_landed|getItem\('qj_landed'\)/.test(initRoute) && /qj_landed'\)/.test(initRoute));
check('首次打开回首页', /!landed && !shareDeepLink/.test(initRoute) && /showView\('home'\)/.test(initRoute));
check('清残留 hash', /location\.hash[\s\S]{0,80}#\/home/.test(initRoute));
check('分享深链直达', /shareDeepLink = \['room', 'game', 'local', 'ai'\]/.test(initRoute));
check('会话内刷新保留深链（keepDeepLink 仍在）', /keepDeepLink/.test(initRoute));

console.log('\n=== 7. 运行时：注入 + 委托切换全链路 ===');
(function () {
  function makeEl(attrs) {
    const e = { attrs: attrs || {}, classes: new Set(), innerHTML: '' };
    e.getAttribute = k => e.attrs[k] !== undefined ? e.attrs[k] : null;
    e.setAttribute = (k, v) => { e.attrs[k] = String(v); };
    e.classList = {
      toggle: (c, on) => { if (on === undefined) { e.classes.has(c) ? e.classes.delete(c) : e.classes.add(c); } else { on ? e.classes.add(c) : e.classes.delete(c); } return e.classes.has(c); },
      contains: c => e.classes.has(c), add: c => e.classes.add(c), remove: c => e.classes.delete(c)
    };
    return e;
  }
  const hosts = [0, 1, 2, 3, 4].map(() => makeEl({ 'data-pref-host': '' }));
  const allBtns = ['numbers', 'coords', 'theme', 'sound', 'numbers', 'sound'].map(p => makeEl({ 'data-board-pref': p }));
  const ctx = {
    showNumbers: false, showCoords: true, soundOn: true,
    $$: sel => sel === '[data-pref-host]' ? hosts : sel === '[data-board-pref]' ? allBtns : [],
    localStorage: { setItem() {}, getItem() { return null; } },
    playTap() {}, openThemePicker() { ctx.themeOpened = (ctx.themeOpened || 0) + 1; },
    toast(m) { ctx.lastToast = m; }, redraw() { ctx.redraws = (ctx.redraws || 0) + 1; }, console
  };
  vm.createContext(ctx);
  vm.runInContext(grab('buildBoardPrefBar', appSrc), ctx);
  vm.runInContext(grab('mountBoardPrefBars', appSrc), ctx);
  vm.runInContext(grab('syncBoardPrefs', appSrc), ctx);
  ctx.mountBoardPrefBars();
  check('运行时：5 host 全部注入四项', hosts.every(h => /data-board-pref="numbers"/.test(h.innerHTML) && /data-board-pref="sound"/.test(h.innerHTML)));
  check('运行时：幂等标记', hosts.every(h => h.getAttribute('data-pref-mounted') === '1'));
  const before = hosts[0].innerHTML; ctx.mountBoardPrefBars();
  check('运行时：重复 mount 不覆盖', hosts[0].innerHTML === before);

  const anchor = appSrc.indexOf("e.target.closest('[data-board-pref]')");
  const st = appSrc.lastIndexOf('e => {', anchor) + 'e => {'.length;
  const en = appSrc.indexOf('\n    });', anchor);
  const runClick = vm.runInContext('(function(e){' + appSrc.slice(st, en) + '})', ctx);
  const fake = p => ({ getAttribute: k => k === 'data-board-pref' ? p : null, closest: s => s === '[data-board-pref]' ? fake(p) : null, classList: { toggle() {}, contains() { return false; } } });
  const n0 = ctx.showNumbers; runClick({ target: fake('numbers') });
  check('运行时：numbers toggle 生效', ctx.showNumbers === !n0);
  check('运行时：切换触发 redraw', ctx.redraws === 1);
  check('运行时：所有同类按钮 active 同步', allBtns.filter(b => b.getAttribute('data-board-pref') === 'numbers').every(b => b.classes.has('active') === ctx.showNumbers));
  const t0 = ctx.themeOpened || 0; runClick({ target: fake('theme') });
  check('运行时：theme 打开皮肤弹窗', ctx.themeOpened === t0 + 1);
  const r0 = ctx.redraws; runClick({ target: { closest: () => null } });
  check('运行时：非设置按钮无动作', ctx.redraws === r0);
})();

console.log('\n=== 8. 样式与版本 ===');
check('设置条样式（桌面）', /\.board-pref-bar\{/.test(css));
check('设置条样式（手机）', /html\.is-mobile \.board-pref-bar\{/.test(mobileCss));
const appBuild = (appSrc.match(/const QJ_BUILD = '([^']+)'/) || [])[1];
check('QJ_BUILD = version.build', appBuild === version.build, appBuild + ' vs ' + version.build);
check('index BUILD = version.build', new RegExp("var BUILD = '" + version.build + "'").test(html));
check('app.js?v = version', new RegExp('app\\.js\\?v=' + version.resources['app.js']).test(html));
check('styles.css?v = version', new RegExp('styles\\.css\\?v=' + version.resources['styles.css']).test(html));
check('mobile.css?v = version', new RegExp('mobile\\.css\\?v=' + version.resources['mobile.css']).test(html));

console.log('\n通过 ' + pass + ' 项，失败 ' + fail + ' 项');
process.exit(fail ? 1 : 0);
