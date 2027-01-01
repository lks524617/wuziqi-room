/* 手机端洞察「逐手一览」现行设计回归测试（v335+：固定滚动窗口 + 仅显示已分析手数 + 贴底跟随/回看保持）
 * 旧 v322「折叠按钮 + 末尾 6 手」方案已被 v335 滚动窗口取代，本测试直接抽取 app.js 现行源码片段在 VM 中执行。 */
'use strict';
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const html = fs.readFileSync(path.join(__dirname, 'index.html'), 'utf8');
const css = fs.readFileSync(path.join(__dirname, 'mobile.css'), 'utf8');
const app = fs.readFileSync(path.join(__dirname, 'app.js'), 'utf8');
const sw = fs.readFileSync(path.join(__dirname, 'sw.js'), 'utf8');
const ver = JSON.parse(fs.readFileSync(path.join(__dirname, 'version.json'), 'utf8'));

let pass = 0, fail = 0;
function ok(cond, name) {
  if (cond) pass++;
  else { fail++; console.log('FAIL:', name); }
}

// 1. 结构与顺序：棋盘列含棋盘+逐手一览，右列含评估/轨迹，报告列含深度分析库
const boardAt = html.indexOf('<section class="insight-board-col">');
const listAt = html.indexOf('<div class="ins-card list-card">');
const infoColAt = html.indexOf('<div class="insight-col insight-col-info">');
const evalAt = html.indexOf('<div class="ins-card eval-card">');
const curveAt = html.indexOf('<div class="ins-card curve-card">');
const reportColAt = html.indexOf('<div class="insight-col insight-col-report">');
const deepAt = html.indexOf('<div class="ins-card deep-card">');
ok(boardAt > 0 && listAt > boardAt, '逐手一览位于棋盘所在的第一列内');
ok(infoColAt > listAt && evalAt > infoColAt && curveAt > evalAt, '局面评估与胜率轨迹位于信息列且在棋盘列之后');
ok(reportColAt > infoColAt && deepAt > reportColAt, '深度分析库位于最后的报告列');
ok(html.includes('id="insight-move-list"') && html.includes('id="insight-list-count"'), '逐手列表容器与计数徽标存在');
ok(!/html\.is-mobile \.insight-col[^}]*display:contents/.test(css), '无会把棋盘压窄的 display:contents');

// 2. 手机端列顺序与现行滚动窗口样式
ok(/html\.is-mobile \.insight-layout\{display:flex;flex-direction:column/.test(css), '手机端洞察三列纵向排列');
ok(/html\.is-mobile \.insight-col-board\{order:1\}/.test(css) &&
   /html\.is-mobile \.insight-col-info\{order:2\}/.test(css) &&
   /html\.is-mobile \.insight-col-report\{order:3\}/.test(css), '手机端列顺序：棋盘列(1) → 信息列(2) → 报告列(3)');
ok(/html\.is-mobile \.list-card \.insight-move-list\{[^}]*max-height:246px;overflow-y:auto/.test(css), '手机端逐手列表为固定高度可滚动窗口');
ok(css.includes('html.is-mobile .list-card .insight-move-list .im-row.im-pending{display:none}'), '手机端 CSS 隐藏未分析到的占位行（.im-pending）');
ok(css.includes('html.is-mobile .insight-move-list{max-height:320px') && /html\.is-mobile \.im-row\{grid-template-columns:/.test(css), '手机端行网格样式存在');

// 3. 版本号自洽（动态读取，不写死单次发版版本）
const cssV = String(ver.resources['mobile.css'] || '');
const build = ver.build;
ok(!!cssV && html.includes('./mobile.css?v=' + cssV) && sw.includes('./mobile.css?v=' + cssV), 'index.html 与 sw.js 的 mobile.css?v= 与 version.json 一致');
ok(html.includes("var BUILD = '" + build + "'") && app.includes("QJ_BUILD = '" + build + "'") && css.startsWith('/* QJ_CSS_BUILD=' + build + ' */'), 'mobile.css 头注释与三处构建号一致');

// 4. 从 app.js 抠出真实 analyzed 判定表达式在 VM 中执行
const mAn = app.match(/const analyzed = \!\!\(r && \([\s\S]*?\)\);/);
ok(!!mAn, 'app.js 含 analyzed（已分析判定）表达式');
if (mAn) {
  const expr = mAn[0].replace(/^const analyzed = /, '').replace(/;$/, '');
  const fn = new Function('r', 'opening', 'return (' + expr + ');');
  ok(fn(null, false) === false && fn({}, false) === false, '无行数据/纯空行判定为未分析（手机端隐藏）');
  ok(fn({ opening: true }, true) === true, '开局摆子判定为已分析');
  ok(fn({ blackWin: 0.52 }, false) === true && fn({ blackWin: 0 }, false) === true, '已有胜率（含 0 胜率）判定为已分析');
  ok(fn({ nodes: 500 }, false) === true, '已有节点数判定为已分析');
  ok(fn({ terminal: true }, false) === true && fn({ postTerminal: true }, false) === true, '终局/终局后状态判定为已分析');
  ok(fn({ eval: 'M12' }, false) === true && fn({ blackWin: null, nodes: 0, eval: '' }, false) === false, '仅有 eval 判定已分析；blackWin/nodes/eval 全空仍为未分析');
  ok(app.includes("(analyzed ? ' im-analyzed' : ' im-pending')"), '渲染按 analyzed 输出 im-analyzed / im-pending 类名');
}

// 5. 从 app.js 抠出 v335 手机端滚动贴底代码块在 VM 中实跑
const mScroll = app.match(/const maxTop = Math\.max\(0, list\.scrollHeight - list\.clientHeight\);\s*if \(listWasEmpty \|\| listNearBottom\)[\s\S]*?else list\.scrollTop = Math\.min\(prevScrollTop, maxTop\);/);
ok(!!mScroll, 'app.js 含 v335 手机端滚动贴底代码块');
if (mScroll) {
  function runScroll(listInit, wasEmpty, nearBottom, prevTop) {
    const list = Object.assign({ scrollHeight: 1000, clientHeight: 246, scrollTop: 0 }, listInit);
    const sb = { list, listWasEmpty: wasEmpty, listNearBottom: nearBottom, prevScrollTop: prevTop };
    vm.runInNewContext(mScroll[0], sb);
    return list.scrollTop;
  }
  // maxTop = 1000 - 246 = 754
  ok(runScroll({ scrollTop: 0 }, true, true, 0) === 754, '首次渲染自动贴到最新一手（maxTop）');
  ok(runScroll({}, false, true, 730) === 754, '用户贴近底部（距底 ≤28px）时新一手完成后自动跟到最新');
  ok(runScroll({}, false, false, 120) === 120, '用户向上滑动回看时保持原位置不拽回底部');
  ok(runScroll({ scrollHeight: 700 }, false, false, 800) === 454, '列表高度收缩时 scrollTop 收敛到新的 maxTop');
}

console.log('通过 ' + pass + ' 项，失败 ' + fail + ' 项');
process.exit(fail ? 1 : 0);
