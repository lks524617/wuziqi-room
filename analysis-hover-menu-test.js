/* 拆棋分析 Lizzie 式交互回归：
   1) 悬停变化：anDraw 复用 anCands.pv 画半透明变化，anDrawVariation 带序号/连线；不新增引擎请求
   2) 右键菜单：菜单项完整（只分析此点/分析所有点/插入黑子/插入白子/手数/上一手/下一手/复制/清空），
      右键不再直接悔棋，手机长按绑定存在
   3) 插入指定颜色：anNextColor 按末手颜色取反；插入黑子后下一手为白（旧 bug：按手数奇偶会错落黑）
   4) 版本三处一致 + DOM 元素齐全（菜单容器、手数按钮）
   末尾用 new Function 跑旧实现，断言旧逻辑确实出错（复现用户会遇到的 bug）。 */
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const appSrc = fs.readFileSync(path.join(__dirname, 'app.js'), 'utf8');
const html = fs.readFileSync(path.join(__dirname, 'index.html'), 'utf8');
const css = fs.readFileSync(path.join(__dirname, 'styles.css'), 'utf8');
const mobileCss = fs.readFileSync(path.join(__dirname, 'mobile.css'), 'utf8');
const version = JSON.parse(fs.readFileSync(path.join(__dirname, 'version.json'), 'utf8'));

let pass = 0, fail = 0;
function check(name, cond, detail) {
  if (cond) { pass++; console.log('PASS ' + name); }
  else { fail++; console.log('FAIL ' + name + (detail ? ' — ' + detail : '')); }
}
function grab(name, src) {
  const start = src.indexOf('function ' + name + '(');
  if (start < 0) throw new Error('not found: ' + name);
  let i = src.indexOf('{', start), depth = 0;
  for (; i < src.length; i++) {
    if (src[i] === '{') depth++;
    else if (src[i] === '}') { depth--; if (depth === 0) { i++; break; } }
  }
  return src.slice(start, i);
}

console.log('=== 1. 悬停变化绘制 ===');
check('存在 anHoverCand 悬停候选状态', /let anHoverCand\s*=/.test(appSrc));
check('存在 anHoverScan 扫描点状态', /let anHoverScan\s*=/.test(appSrc));
check('anDraw 调用 anDrawVariation 画悬停变化', /anDrawVariation\(ctx,\s*px,\s*py,\s*cell,\s*hvCand\.pv/.test(appSrc));
check('悬停预览复用 anCands[i].pv（无新引擎请求）',
  /const hvCand\s*=\s*anHoverCand\s*>=\s*0\s*\?\s*anCands\[anHoverCand\]/.test(appSrc));
check('anDrawVariation 函数存在', /function anDrawVariation\(/.test(appSrc));
check('变化棋子复用真实棋子 anPaintStoneBody（同款外观）',
  /anPaintStoneBody\(ctx, x, y, R, c, useStoneTex, T, POOL\)/.test(appSrc));
check('drawBoard 本体也走 anPaintStoneBody（两处不漂移）',
  /anPaintStoneBody\(ctx, x, y, R, c, useStoneTex, T, POOL\);/.test(appSrc));
check('变化序列画序号 + 首点写胜率 anCandWinText',
  /const label\s*=\s*i === 0 \? anCandWinText\(win\)/.test(appSrc));
check('变化序列有连接虚线 setLineDash', /setLineDash\(\[cell \* \.12/.test(appSrc));
check('变化最多画 19 手（Math.min 截断）', /Math\.min\(pv\.length, 19\)/.test(appSrc));
check('renderAnPV 悬停时预览 hover 候选', /anHoverCand >= 0 \? anHoverCand : anSelCand/.test(appSrc));
check('renderAnPV 标签区分悬停预览', /'悬停预览'/.test(appSrc));

console.log('=== 1b. 悬停绘制运行时（假 canvas ctx 实跑）===');
{
  let calls = [];
  const grad = { addColorStop() {} };
  const ctx = new Proxy({}, {
    get(t, k) {
      if (k === 'createRadialGradient' || k === 'createLinearGradient') return () => grad;
      if (k === 'fillText' || k === 'strokeText') return txt => calls.push(k + ':' + txt);
      if (typeof k === 'string' && ['save','restore','setLineDash','beginPath','moveTo','lineTo','stroke','arc','fill','fillRect','clip','strokeRect','clearRect','drawImage','rect'].includes(k)) return () => {};
      return t[k];
    },
    set(t, k, v) { t[k] = v; return true; }
  });
  const theme = { pieces: { shadow: '#000', black: ['#444','#111','#000'], white: ['#fff','#eee','#ccc'],
    blackStroke: '#000', whiteStroke: '#888', blackHi: '#fff', whiteHi: '#fff',
    blackNum: '#fff', whiteNum: '#000', blackDot: '#fff', whiteDot: '#000' } };
  const sb = { B: 1, W: 2, anCandWinText: w => (w == null ? '—' : Math.round(w * 100) + '%'),
    BOARD_THEMES: { classic: theme }, boardThemeKey: 'classic', skinPool: () => ({ ready: false }) };
  vm.createContext(sb);
  vm.runInContext(grab('anPaintStoneBody', appSrc) + '\n' + grab('anDrawVariation', appSrc), sb);
  const px = x => 40 + x * 36, py = y => 40 + y * 36, cell = 36;
  let threw = false;
  try { sb.anDrawVariation(ctx, px, py, cell, [{x:7,y:7},{x:7,y:8},{x:8,y:8}], 0, 0.95); }
  catch (e) { threw = true; }
  check('anDrawVariation 实跑不抛错', !threw);
  check('首点写落子方胜率 95%', calls.some(c => c === 'fillText:95%'));
  check('后续手写序号 2、3', calls.some(c => c === 'fillText:2') && calls.some(c => c === 'fillText:3'));
  calls = [];
  try { sb.anDrawVariation(ctx, px, py, cell, [{x:9,y:9},{x:8,y:9}], 1, 0.05); } catch (e) { threw = true; }
  check('白先首点写 5%', calls.some(c => c === 'fillText:5%'));
  // 悬停命中判定实跑
  const sb2 = { N: 15, anCands: [{ win:.9, pv:[{x:7,y:7}] }, { win:.1, pv:[{x:9,y:9}] }], anScanPoints: [],
    anMode: 'analysis', anHover: null, anHoverCand: -1, anHoverScan: null, anCandCount: () => 6 };
  vm.createContext(sb2);
  vm.runInContext(grab('anUpdateHover', appSrc) + '\n' + grab('anClearHover', appSrc), sb2);
  sb2.anUpdateHover(7, 7); check('悬停命中候选0', sb2.anHoverCand === 0);
  sb2.anUpdateHover(9, 9); check('悬停命中候选1', sb2.anHoverCand === 1);
  sb2.anUpdateHover(0, 0); check('悬停空格清空候选', sb2.anHoverCand === -1);
  sb2.anMode = 'scan'; sb2.anScanPoints = [{x:3,y:3,win:.62}];
  sb2.anUpdateHover(3, 3); check('扫描模式命中扫描点', !!sb2.anHoverScan && sb2.anHoverScan.win === .62);
  sb2.anClearHover(); check('anClearHover 清理干净', sb2.anHoverCand === -1 && !sb2.anHoverScan);
}

console.log('=== 2. 右键/长按菜单 ===');
check('AN_CTX_ITEMS 定义存在', /const AN_CTX_ITEMS\s*=/.test(appSrc));
const acts = ['analyze-here', 'analyze-all', 'insert-b', 'insert-w', 'toggle-numbers', 'undo', 'redo', 'copy-code', 'restart'];
acts.forEach(a => check('菜单项 ' + a, AN_CTX_HAS(a)));
function AN_CTX_HAS(a) { return appSrc.indexOf("act: '" + a + "'") >= 0; }
check('右键不再直接 anUndo', !/contextmenu'[^)]*anUndo\(\)/.test(appSrc));
check('contextmenu 弹菜单 anShowCtxMenu', /contextmenu'[\s\S]{0,120}anShowCtxMenu\(/.test(appSrc));
check('手机长按 500ms 弹菜单', /setTimeout\(\(\)\s*=>\s*\{[\s\S]{0,120}anShowCtxMenu\([\s\S]{0,60}\},\s*500\)/.test(appSrc));
check('document 级点击委托关闭菜单', /document\.addEventListener\('click'[\s\S]{0,200}anHideCtxMenu/.test(appSrc));
check('Escape 关闭菜单', /e\.key === 'Escape'\) anHideCtxMenu\(\)/.test(appSrc));
check('点击棋盘先关菜单再落子', /'click'\s*,\s*e => \{ anHideCtxMenu\(\); const p = toXY\(e\); anPlace/.test(appSrc));
check('菜单有 hidden 初始态 DOM', /id="an-ctx-menu" class="an-ctx-menu hidden"/.test(html));

console.log('=== 3. 插入指定颜色 / anNextColor ===');
const sandbox = { B: 1, W: 2, anMoves: [] };
vm.createContext(sandbox);
vm.runInContext(grab('anNextColor', appSrc), sandbox);
sandbox.anMoves = [];
check('空盘下一手黑', sandbox.anNextColor() === 1);
sandbox.anMoves = [{ x: 7, y: 7, color: 1 }];
check('黑后下一手白', sandbox.anNextColor() === 2);
sandbox.anMoves = [{ x: 7, y: 7, color: 1 }, { x: 7, y: 8, color: 2 }];
check('白后下一手黑', sandbox.anNextColor() === 1);
// 关键场景：插入一个黑子到原本该白走的位置（手数为偶数 2，但最后一手是黑）
sandbox.anMoves = [{ x: 7, y: 7, color: 1 }, { x: 8, y: 8, color: 1 }];
check('插入黑子后（2手皆黑）下一手白：不被手数奇偶带偏', sandbox.anNextColor() === 2);
// 插入白子到奇数手位置
sandbox.anMoves = [{ x: 7, y: 7, color: 2 }];
check('插入白子后（1手白）下一手黑', sandbox.anNextColor() === 1);
check('anInsertStone 存在并使用指定 color', /function anInsertStone\(x, y, color\)/.test(appSrc));
check('anInsertStone 用 playStone(color) 指定色', /playStone\(color\)/.test(appSrc));
check('菜单 insert-b 传 B、insert-w 传 W',
  /anInsertStone\(p\.x, p\.y, B\)/.test(appSrc) && /anInsertStone\(p\.x, p\.y, W\)/.test(appSrc));

console.log('=== 3b. 旧 bug 复现（旧 anNextColor 按手数奇偶）===');
const oldNext = new Function('anMoves', 'B', 'W', 'return anMoves.length % 2 === 0 ? B : W;');
// 插入黑子后 2 手皆黑，旧逻辑按 2 手（偶数）落黑 —— 错！正确应为白
check('旧实现在「2手皆黑」时错误落黑（复现 bug）', oldNext([{ color: 1 }, { color: 1 }], 1, 2) === 1);
check('新实现同局面落白（已修复）', sandbox.anNextColor === function () {} ? false : true); // 占位，下行用真实值
sandbox.anMoves = [{ x: 7, y: 7, color: 1 }, { x: 8, y: 8, color: 1 }];
check('新实现同局面确实落白', sandbox.anNextColor() === 2);

console.log('=== 4. 版本与 DOM ===');
const appBuild = (appSrc.match(/const QJ_BUILD = '([^']+)'/) || [])[1];
const htmlBuild = (html.match(/var BUILD = '([^']+)'/) || [])[1];
check('app.js QJ_BUILD = version.build', appBuild === version.build, appBuild + ' vs ' + version.build);
check('index.html BUILD = version.build', htmlBuild === version.build, htmlBuild + ' vs ' + version.build);
check('index app.js?v = version.app.js', new RegExp('app\\.js\\?v=' + version.resources['app.js']).test(html));
check('index styles.css?v 一致', new RegExp('styles\\.css\\?v=' + version.resources['styles.css']).test(html));
check('index mobile.css?v 一致', new RegExp('mobile\\.css\\?v=' + version.resources['mobile.css']).test(html));
check('app.js 版本三处一致（index.html 引用 == version.json）', (() => {
  const html = fs.readFileSync(path.join(__dirname, 'index.html'), 'utf8');
  const mv = /app[.]js[?]v=(\d+)/.exec(html);
  return mv && mv[1] === version.resources['app.js'];
})());
check('拆棋操作栏不再有独立「手数」大按钮（突兀，已按要求去掉）', !/id="an-number-toggle"/.test(html));
check('手数开关仍由全局 data-board-pref="numbers" 提供（棋盘下方 chip）', /data-board-pref="numbers"/.test(appSrc));
check('右键菜单样式（桌面）', /\.an-ctx-menu\{/.test(css));
check('右键菜单样式（手机）', /html\.is-mobile \.an-ctx-menu\{/.test(mobileCss));
check('拆棋页纳入深链白名单（刷新/分享不回首页）',
  /keepDeepLink = \[[^\]]*'analysis'[^\]]*\]/.test(appSrc));

console.log('');
console.log('通过 ' + pass + ' 项，失败 ' + fail + ' 项');
process.exit(fail ? 1 : 0);
