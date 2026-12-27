/* 手机端洞察「逐手一览」可收放 + 评估/轨迹上移 回归测试 */
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const html = fs.readFileSync(path.join(__dirname, 'index.html'), 'utf8');
const css = fs.readFileSync(path.join(__dirname, 'mobile.css'), 'utf8');

let pass = 0, fail = 0;
function ok(cond, name) {
  if (cond) { pass++; } else { fail++; console.log('FAIL:', name); }
}

// 1. 结构断言
ok(/class="ins-card list-card is-collapsed" id="insight-list-card"/.test(html), '逐手一览默认折叠');
ok(/id="insight-list-toggle"/.test(html) && /aria-expanded="false"/.test(html), '标题切换按钮存在且初始收起');
ok(/id="insight-list-more"/.test(html), '底部展开按钮存在');
ok(/mobile\.css\?v=66/.test(html), 'mobile.css 版本号已升级');

// 2. 手机端顺序断言：评估/轨迹在逐手一览之前
const orderOf = (sel) => {
  const m = css.match(new RegExp('html\\.is-mobile ' + sel.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + '\\{order:(\\d+)'));
  return m ? Number(m[1]) : -1;
};
ok(orderOf('.insight-board-col') === 1, '棋盘排第 1');
ok(orderOf('.eval-card') === 2, '局面评估排第 2');
ok(orderOf('.curve-card') === 3, '胜率轨迹排第 3');
ok(orderOf('.list-card') === 4, '逐手一览排第 4');
ok(orderOf('.eval-card') < orderOf('.list-card'), '局面评估位于逐手一览之前');
ok(orderOf('.curve-card') < orderOf('.list-card'), '胜率轨迹位于逐手一览之前');
ok(/html\.is-mobile \.insight-col\{display:contents\}/.test(css), '两列在手机竖屏打散重排');
ok(/list-card\.is-collapsed \.insight-move-list \.im-row:not\(:nth-last-child\(-n\+6\)\)\{display:none\}/.test(css), '折叠态只显示末尾 6 手');
ok(/max-width:900px\) and \(orientation:landscape\) and \(max-height:520px\)/.test(css), '横屏保留两列布局');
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
ok(!/QJ_BUILD = '20261227-1215/.test(fs.readFileSync(path.join(__dirname, 'app.js'), 'utf8')), '未擅改 app.js 构建号');
ok(/BUILD = '20261227-1150'/.test(html), 'index.html 构建号保持 v321');

console.log('通过 ' + pass + ' 项，失败 ' + fail + ' 项');
process.exit(fail ? 1 : 0);
