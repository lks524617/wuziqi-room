/* 拆棋分析板块四处 UX 修复回归：
 * ①候选圈不再重叠压子（半径收小 + 同点去重）
 * ②开局极端胜率：不藏数字，三重醒目标注「先手趋势·非实战胜率」
 * ③数字闪动：显示层 200ms 节流，首帧/结束帧立即渲染
 * ④信息层级：次要卡片折叠、核心卡强调
 */
'use strict';
const fs = require('fs');
const path = require('path');
const app = fs.readFileSync(path.join(__dirname, 'app.js'), 'utf8');
const html = fs.readFileSync(path.join(__dirname, 'index.html'), 'utf8');
const styles = fs.readFileSync(path.join(__dirname, 'styles.css'), 'utf8');
const mobile = fs.readFileSync(path.join(__dirname, 'mobile.css'), 'utf8');

let pass = 0, fail = 0;
function check(name, ok, extra) {
  if (ok) { pass++; console.log('PASS ' + name); }
  else { fail++; console.log('FAIL ' + name + (extra ? ' — ' + extra : '')); }
}

console.log('=== ① 候选圈不重叠压子 ===');
{
  // 圈半径从 cell*.455 收到 cell*.36 以下，相邻圈不再相压
  check('候选圈半径收小到 cell*0.36（原 0.455）', /const rad = cell \* \(compact \? 0\.33 : 0\.36\)/.test(app));
  check('候选圈同点去重（drawnPts）', /const drawnPts = new Set\(\)/.test(app) && /drawnPts\.has\(ptKey\)/.test(app));
  check('候选圈跳过已落子点', /placed\.has\(ptKey\)/.test(app));
}

console.log('\n=== ② 开局极端胜率：不藏数字 + 三重标注 ===');
{
  check('大数字仍照常显示（未改成 — 或隐藏）',
    /big.*textContent = \(vWin === null \? '—' : pct \+ '%'\)/.test(app));
  check('开局标志 = anIsOpening 且已有胜率', /const opening = anIsOpening\(\) && vWin !== null/.test(app));
  check('标题栏标注「先手趋势·落子方视角」', /先手趋势 · ' \+ anMoverLabel\(\)/.test(app) || /先手趋势 · /.test(app));
  check('大数字挂 is-opening class（角标钩子）', /big\.classList\.toggle\('is-opening', opening\)/.test(app));
  check('副标题强调非真实胜负概率', /非真实胜负概率/.test(app));
  check('大数字「趋势」角标 CSS 存在', /content:'趋势'/.test(styles));
  check('is-opening 脉动标注 CSS 存在', /qjOpeningPulse/.test(styles));
  check('手机端 is-opening 配色存在', /an-wr-head b\.is-opening\{color:var\(--m-gold\)\}/.test(mobile));
}

console.log('\n=== ③ 数字闪动：显示节流 ===');
{
  check('节流间隔常量 AN_PAINT_MS=200', /const AN_PAINT_MS = 200/.test(app));
  check('节流函数 anThrottledRender 存在', /function anThrottledRender\(\)/.test(app));
  check('首帧强制立即显示', /const force = !anFirstFrameShown/.test(app));
  check('结束帧立即渲染（不延迟胜率）', /if \(isDone\) \{ anFirstFrameShown = false; anRender\(\); renderAnPV\(\); \}/.test(app));
  check('中间帧走节流', /else anThrottledRender\(\)/.test(app));
  check('新一轮分析重置节流标志', /anFirstFrameShown = false; \/\/ 新一轮/.test(app));
}

console.log('\n=== ④ 信息层级：次要折叠 + 核心强调 ===');
{
  check('棋谱库搜索改为可折叠 details', /<details class="an-card an-search-card an-fold">/.test(html));
  check('引擎设置改为可折叠 details', /<details class="an-card an-settings-card an-fold">/.test(html));
  check('折叠卡片用 summary 标题', /<summary class="an-card-title">棋谱库搜索/.test(html));
  check('核心三卡加左侧强调条 CSS', /an-wr-card,#view-analysis \.an-route-card,#view-analysis \.an-pv-card/.test(styles));
  check('折叠箭头 CSS 存在', /details\.an-fold>summary::after/.test(styles));
  check('手机端折叠兼容 CSS 存在', /is-mobile #view-analysis details\.an-fold>summary/.test(mobile));
  // 关键：原有 id 全部保留，接线不破
  ['an-search-go', 'an-search-list', 'an-search-rule', 'an-search-result', 'an-search-sort', 'an-search-rating', 'an-count', 'an-rule']
    .forEach(id => check('id 保留 ' + id, new RegExp('id="' + id + '"').test(html)));
}

console.log('\n结果: ' + pass + ' 通过 / ' + fail + ' 失败');
process.exit(fail ? 1 : 0);
