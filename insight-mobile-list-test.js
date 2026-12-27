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

// 5. SW 注入补丁：即使旧 HTML 缓存或豆包整份覆盖 index.html，也能穿透修正布局
const sw = fs.readFileSync(path.join(__dirname, 'sw.js'), 'utf8');
ok(/SW_VERSION = 'wzq-cache-20261227-1430m'/.test(sw), 'SW 缓存版本已升级，强制替换旧 SW');
ok(/mobile\.css\?v=67/.test(sw), 'SW 预缓存同步 mobile.css?v=67');
ok(!/mobile\.css\?v=65/.test(sw), 'SW 中已无旧 mobile.css?v=65');
ok(/02b32ac112a781c8f8a4feef21e14feaae1c7533/.test(sw), 'SW 镜像指向包含新布局的提交');
ok(/function patchedHtmlText/.test(sw) && /MOBILE_INSIGHT_PATCH/.test(sw), 'SW 具备 HTML 动态补丁能力');
ok(/u\.searchParams\.set\('_sw', SW_VERSION\)/.test(sw), 'SW 激活后自动重载已打开页面且防循环');

const swSandbox = {
  self: { addEventListener() {}, registration: { scope: 'https://example.test/' }, skipWaiting() {}, clients: {} },
  caches: {}, Headers: function () {}, Response: function () {},
  URL, Promise, Object, setTimeout, clearTimeout, AbortController, matchMedia: () => ({ matches: true })
};
vm.runInNewContext(sw, swSandbox);
const oldHtml = html
  .replace(/<script>\s*\/\* 手机端洞察「逐手一览」可收放[\s\S]*?<\/script>/, '')
  .replace(/<section class="insight-board-col">[\s\S]*?<\/div>\s*<\/div>\s*<\/section>/, '<section class="insight-board-col"><div class="insight-board-frame"></div></section>')
  .replace(/id="insight-list-card"/g, 'NO_CARD')
  .replace(/id="insight-list-toggle"/g, 'NO_TOGGLE')
  .replace(/id="insight-list-more"/g, 'NO_MORE')
  .replace(/class="ins-list-toggle"/g, 'class="NO_TOGGLE_CLASS"')
  .replace(/is-collapsed/g, 'not-collapsed');
const patched = swSandbox.patchedHtmlText(oldHtml);
ok(/id="qj-mobile-insight-patch"/.test(patched), '旧 HTML 被注入手机端布局补丁');
ok(swSandbox.patchedHtmlText(html) === html, '新 HTML 已带原生补丁时不重复注入');

const patchMatch = patched.match(/<style id="qj-mobile-insight-patch">([\s\S]*?)<\/style>\s*<script>([\s\S]*?)<\/script>/);
ok(!!patchMatch, '补丁含样式与脚本');
if (patchMatch) {
  const script = patchMatch[2];
  const tmp = path.join(require('os').tmpdir(), 'qj_sw_patch_check.js');
  fs.writeFileSync(tmp, script, 'utf8');
  const chk = require('child_process').spawnSync(process.execPath, ['--check', tmp], { encoding: 'utf8' });
  ok(chk.status === 0, 'SW 注入脚本语法正确');

  function fakeEl(tag, cls) {
    const list = cls ? cls.split(/\s+/) : [];
    const el = {
      tag, innerHTML: '', textContent: '', style: {}, attrs: {}, listeners: {}, children: [], parentNode: null,
      classList: { toggle(c, on) { if (on && !list.includes(c)) list.push(c); if (!on) { const i = list.indexOf(c); if (i >= 0) list.splice(i, 1); } }, contains(c) { return list.includes(c); } },
      setAttribute(k, v) { this.attrs[k] = v; }, getAttribute(k) { return this.attrs[k]; },
      addEventListener(ev, fn) { this.listeners[ev] = fn; },
      querySelectorAll(sel) { return sel === '.im-row' ? new Array(12).fill({}) : []; },
      querySelector(sel) { return sel === '.ins-card-title' ? el.title : null; },
      appendChild(child) { child.parentNode = el; el.children.push(child); return child; },
      insertBefore(child, ref) {
        child.parentNode = el;
        const i = ref ? el.children.indexOf(ref) : -1;
        if (i >= 0) el.children.splice(i, 0, child); else el.children.push(child);
        return child;
      }
    };
    return el;
  }
  const layout = fakeEl('div', 'insight-layout');
  const colBoard = fakeEl('div', 'insight-col insight-col-board');
  const boardCol = fakeEl('section', 'insight-board-col');
  const colInfo = fakeEl('div', 'insight-col insight-col-info');
  const side = fakeEl('aside', 'insight-side');
  const evalCard = fakeEl('div', 'ins-card eval-card');
  const curveCard = fakeEl('div', 'ins-card curve-card');
  const listCard = fakeEl('div', 'ins-card list-card');
  const title = fakeEl('div', 'ins-card-title');
  title.innerHTML = '逐手一览 <span>行棋方胜率</span>';
  listCard.title = title;
  const moveList = fakeEl('div', 'insight-move-list');
  colBoard.appendChild(boardCol);
  side.appendChild(evalCard); side.appendChild(curveCard);
  colInfo.appendChild(side);
  layout.appendChild(colBoard); layout.appendChild(colInfo);
  let isMobile = true, mq = true;
  const byId = { 'insight-move-list': moveList };
  const doc = {
    documentElement: { get classList() { return { contains: () => isMobile }; } },
    querySelector(sel) {
      return { '.insight-layout': layout, '.insight-board-col': boardCol, '.insight-side': side,
        '.eval-card': evalCard, '.curve-card': curveCard, '.list-card': listCard }[sel] || null;
    },
    getElementById(id) { return byId[id] || null; },
    createElement(tag) {
      const e = fakeEl(tag);
      let _id = '';
      Object.defineProperty(e, 'id', { get() { return _id; }, set(v) { _id = v; byId[v] = e; } });
      return e;
    }
  };
  let resizeCb = null;
  const pSandbox = {
    document: doc, window: {}, matchMedia: () => ({ matches: mq }),
    addEventListener(ev, fn) { if (ev === 'resize') resizeCb = fn; },
    MutationObserver: function () { this.observe = () => {}; }
  };
  vm.runInNewContext(script, pSandbox);
  ok(colBoard.children[0] === boardCol && colBoard.children[1] === evalCard && colBoard.children[2] === curveCard,
    'SW 补丁在手机端把评估/轨迹搬到棋盘正下方');
  ok(listCard.classList.contains('is-collapsed'), 'SW 补丁默认折叠逐手一览');
  ok(byId['insight-list-toggle'] && /展开全部 12 手/.test(byId['insight-list-more'].textContent), 'SW 补丁生成折叠按钮与手数提示');
  byId['insight-list-toggle'].listeners.click();
  ok(!listCard.classList.contains('is-collapsed'), 'SW 补丁折叠按钮可展开');
  isMobile = false; mq = false;
  resizeCb && resizeCb();
  ok(side.children[0] === evalCard && side.children[1] === curveCard, 'SW 补丁桌面端还原原布局');
  fs.unlinkSync(tmp);
}

console.log('通过 ' + pass + ' 项，失败 ' + fail + ' 项');
process.exit(fail ? 1 : 0);
