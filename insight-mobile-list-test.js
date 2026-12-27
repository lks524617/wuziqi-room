/* 手机端洞察：棋盘满宽 + 评估/轨迹位于棋盘下最上面 + 逐手一览可收放 回归测试 */
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const html = fs.readFileSync(path.join(__dirname, 'index.html'), 'utf8');
const css = fs.readFileSync(path.join(__dirname, 'mobile.css'), 'utf8');

let pass = 0, fail = 0;
function ok(cond, name) {
  if (cond) { pass++; } else { fail++; console.log('FAIL:', name); }
}

// 1. DOM 顺序：棋盘 → 局面评估 → 胜率轨迹 → 逐手一览（直接由 HTML 决定，不靠 CSS order）
const boardAt = html.indexOf('<section class="insight-board-col">');
const evalAt = html.indexOf('<div class="ins-card eval-card">');
const curveAt = html.indexOf('<div class="ins-card curve-card">');
const listAt = html.indexOf('id="insight-list-card"');
const deepAt = html.indexOf('<div class="ins-card deep-card">');
ok(boardAt > 0 && evalAt > boardAt, '局面评估紧跟棋盘之后');
ok(evalAt > 0 && curveAt > evalAt, '胜率轨迹紧跟局面评估之后');
ok(curveAt > 0 && listAt > curveAt, '逐手一览在胜率轨迹之后');
ok(listAt > 0 && deepAt > listAt, '深度分析库在逐手一览之后');
ok(!/html\.is-mobile \.insight-col[^}]*display:contents/.test(css), '已彻底移除会把棋盘压窄的 display:contents');

// 2. 棋盘满宽与折叠结构
ok(/class="ins-card list-card is-collapsed" id="insight-list-card"/.test(html), '逐手一览默认折叠');
ok(/id="insight-list-toggle"/.test(html) && /aria-expanded="false"/.test(html), '标题切换按钮存在且初始收起');
ok(/id="insight-list-more"/.test(html), '底部展开按钮存在');
ok(/mobile\.css\?v=67/.test(html), 'mobile.css 版本号已升级');
ok(/html\.is-mobile \.insight-board-frame\{[\s\S]*?width:100%;max-width:none/.test(css), '手机端棋盘满宽且无 max-width 限制');
ok(/html\.is-mobile \.list-card\.is-collapsed \.insight-move-list \.im-row:not\(:nth-last-child\(-n\+6\)\)\{display:none\}/.test(css), '折叠态只显示末尾 6 手');
ok(/html:not\(\.is-mobile\) \.ins-list-toggle/.test(css), '桌面端标题按钮还原普通文字');

// 3. 抠出内联折叠脚本，在 vm 里用 mock DOM 实跑
const m = html.match(/<script>\s*\/\* 手机端洞察「逐手一览」可收放[\s\S]*?<\/script>/);
ok(!!m, '折叠脚本存在');
if (m) {
  const code = m[0].replace(/^<script>/, '').replace(/<\/script>\s*$/, '');
  function makeEl(id) {
    const classes = new Set(id === 'insight-list-card' ? ['ins-card', 'list-card', 'is-collapsed'] : []);
    return {
      id,
      textContent: '',
      style: {},
      attrs: {},
      listeners: {},
      classList: {
        toggle(c, on) { if (on) classes.add(c); else classes.delete(c); },
        contains(c) { return classes.has(c); }
      },
      setAttribute(k, v) { this.attrs[k] = v; },
      getAttribute(k) { return this.attrs[k]; },
      addEventListener(ev, fn) { this.listeners[ev] = fn; },
      click() { this.listeners.click && this.listeners.click(); }
    };
  }
  const els = {
    'insight-list-card': makeEl('insight-list-card'),
    'insight-list-toggle': makeEl('insight-list-toggle'),
    'insight-list-more': makeEl('insight-list-more'),
    'insight-move-list': makeEl('insight-move-list')
  };
  let rowCount = 20;
  let observerCb = null;
  els['insight-move-list'].querySelectorAll = () => new Array(rowCount).fill({});
  function MO(cb) { observerCb = cb; this.observe = () => {}; }
  const sandbox = {
    document: { getElementById: (id) => els[id] || null },
    MutationObserver: MO,
    window: { MutationObserver: MO }
  };
  vm.runInNewContext(code, sandbox);
  const card = els['insight-list-card'], toggle = els['insight-list-toggle'], more = els['insight-list-more'];
  ok(card.classList.contains('is-collapsed'), '初始折叠');
  ok(toggle.getAttribute('aria-expanded') === 'false', '初始 aria-expanded=false');
  ok(/展开全部 20 手/.test(more.textContent) && /最新 6 手/.test(more.textContent), '折叠提示含总手数与最新 6 手');
  ok(more.style.display === '', '有 20 手时显示展开按钮');
  toggle.click();
  ok(!card.classList.contains('is-collapsed'), '点击标题展开');
  ok(toggle.getAttribute('aria-expanded') === 'true', '展开后 aria-expanded=true');
  ok(more.style.display === 'none', '展开后隐藏底部展开按钮');
  more.click();
  ok(card.classList.contains('is-collapsed'), '点击底部按钮可收起');
  rowCount = 3;
  observerCb && observerCb();
  ok(more.style.display === 'none', '手数 ≤6 时不显示展开按钮');
  ok(/展开全部 3 手/.test(more.textContent), 'MutationObserver 同步手数');
}

// 4. 不触碰产品版本链（避免与豆包人机对弈改动冲突）
ok(/BUILD = '20261227-1230'/.test(html), 'index.html 构建号保持 v322');

console.log('通过 ' + pass + ' 项，失败 ' + fail + ' 项');
process.exit(fail ? 1 : 0);
