/* 错题本 / 收藏回归：在最小 DOM + localStorage stub 中真实执行 app.js 的错题本代码块，
 * 验证稳定题目 ID、答错自动收录与计数、收藏切换、列表还原原判定模式、做对自动移出。 */
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const src = fs.readFileSync(path.join(__dirname, 'app.js'), 'utf8');

let pass = 0, fail = 0;
function check(name, cond, detail) {
  if (cond) { pass++; console.log('PASS ' + name); }
  else { fail++; console.log('FAIL ' + name + (detail ? ' — ' + detail : '')); }
}

// ---- 抽取错题本/收藏核心代码（状态变量 + 全部函数），到 puzzleInit 之前 ----
const a = src.indexOf('  let puzzleReady = false, puzzleSet = null');
const b = src.indexOf('  function puzzleInit() {');
if (a < 0 || b <= a) { console.error('FAIL 无法抽取错题本代码块'); process.exit(1); }
const block = src.slice(a, b);

// ---- 做对后移出错题本的函数 ----
const c = src.indexOf('  function puzzleClearWrongIfSolved() {');
const d = src.indexOf('  function puzzleWin() {');
if (c < 0 || d <= c) { console.error('FAIL 无法抽取 puzzleClearWrongIfSolved'); process.exit(1); }
const clearBlock = src.slice(c, d);

// ---- stubs ----
const store = {};
const localStorage = {
  getItem: k => (k in store ? store[k] : null),
  setItem: (k, v) => { store[k] = String(v); },
  removeItem: k => { delete store[k]; }
};
function mkEl() {
  return { textContent: '', style: {},
    classList: { toggle() {}, add() {}, remove() {} },
    querySelector() { return mkEl(); }, querySelectorAll() { return []; } };
}
const els = {};
const $ = sel => (els[sel] || (els[sel] = mkEl()));

const ctx = {
  console, Math, Number, Array, Object, String, JSON, Date,
  localStorage, $, toast() {}, puzzleApplyFilter() {}
};
ctx.globalThis = ctx;
vm.createContext(ctx);
vm.runInContext(block, ctx);
vm.runInContext(clearBlock, ctx);

// ---- 1) 旧实现没有这些函数（能复现新增功能前的缺失） ----
let oldThrew = false;
try { new Function('return puzzleBookAdd("wrong")')(); } catch (e) { oldThrew = true; }
check('旧实现无错题本函数（证明测试确实依赖新增代码）', oldThrew);
check('源码含错题本/收藏存储键',
  /PUZZLE_FAV_KEY\s*=\s*'qj_puzzle_fav_v1'/.test(src) &&
  /PUZZLE_WRONG_KEY\s*=\s*'qj_puzzle_wrong_v1'/.test(src));

// ---- 2) 稳定题目 ID ----
const it1 = { b: [[3,7],[4,2]], w: [[3,1],[4,4]], s: 'b', l: [[2,8],[5,6],[4,7],[6,7],[2,6]] };
const it1copy = { b: [[3,7],[4,2]], w: [[3,1],[4,4]], s: 'b', l: [[2,8],[5,6],[4,7],[6,7],[2,6]], x: 'extra' };
const it2 = { b: [[3,7],[4,2]], w: [[3,1],[4,4]], s: 'b', l: [[2,8],[5,6],[4,7],[6,7],[2,7]] };
ctx.__it1 = it1; ctx.__it1copy = it1copy; ctx.__it2 = it2;
const k1 = vm.runInContext("puzzleKeyOf(__it1,{id:'S'})", ctx);
const k1c = vm.runInContext("puzzleKeyOf(__it1copy,{id:'S'})", ctx);
const k2 = vm.runInContext("puzzleKeyOf(__it2,{id:'S'})", ctx);
const kOther = vm.runInContext("puzzleKeyOf(__it1,{id:'T'})", ctx);
check('题面相同（顺序/多余字段不同）得到相同 ID', k1 === k1c, k1 + ' vs ' + k1c);
check('题面不同得到不同 ID', k1 !== k2);
check('不同题集的同题面得到不同 ID', k1 !== kOther);

// ---- 3) 装入当前题，模拟答错自动收录与去重计数 ----
vm.runInContext("puzzleSet={id:'S',name:'测试集'};puzzleMode='answer';puzzleItems=[__it1];puzzleIdx=0;puzzleBookMode=null;", ctx);
const curKey = vm.runInContext('puzzleCurrentKey()', ctx);
check('当前题 ID 与直接计算一致', curKey === k1, curKey + ' vs ' + k1);

vm.runInContext("puzzleBookAdd('wrong')", ctx);
vm.runInContext("puzzleBookAdd('wrong')", ctx);
vm.runInContext("puzzleBookAdd('wrong')", ctx);
check('答错三次收录为一条且计数为 3',
  vm.runInContext("puzzleBookCount('wrong')", ctx) === 1 &&
  vm.runInContext("puzzleBookLoad('wrong')['" + k1 + "'].n", ctx) === 3,
  'count=' + vm.runInContext("puzzleBookCount('wrong')", ctx));
check('题面快照与原判定模式已保存',
  vm.runInContext("puzzleBookLoad('wrong')['" + k1 + "'].item.l.length", ctx) === 5 &&
  vm.runInContext("puzzleBookLoad('wrong')['" + k1 + "'].mode", ctx) === 'answer');

// ---- 4) 收藏切换 ----
vm.runInContext('puzzleToggleFav()', ctx);
check('收藏加入成功', vm.runInContext("puzzleBookHas('fav','" + k1 + "')", ctx) === true);
vm.runInContext('puzzleToggleFav()', ctx);
check('再次点击取消收藏', vm.runInContext("puzzleBookHas('fav','" + k1 + "')", ctx) === false);
vm.runInContext('puzzleToggleFav()', ctx);
check('收藏可再次加入', vm.runInContext("puzzleBookCount('fav')", ctx) === 1);

// ---- 5) 从错题本重做：还原原题集元数据与判定模式 ----
vm.runInContext("puzzleStartBook('wrong')", ctx);
check('错题本重做进入列表模式', vm.runInContext('puzzleBookMode', ctx) === 'wrong');
check('列表项保留原题集名与题面',
  /测试集/.test(vm.runInContext('puzzleSet.name', ctx)) === false && // 列表题集名应是「错题本」
  vm.runInContext('puzzleItems.length', ctx) === 1 &&
  vm.runInContext("puzzleItems[0]._originName", ctx) === '测试集' &&
  vm.runInContext("puzzleItems[0]._originMode", ctx) === 'answer',
  'setName=' + vm.runInContext('puzzleSet.name', ctx));
check('列表项还原后 ID 与原始题一致', vm.runInContext('puzzleCurrentKey()', ctx) === k1);

// ---- 6) 做对后从错题本自动移出 ----
vm.runInContext('puzzleClearWrongIfSolved()', ctx);
check('做对后错题本清空', vm.runInContext("puzzleBookCount('wrong')", ctx) === 0);
check('做对不影响收藏', vm.runInContext("puzzleBookCount('fav')", ctx) === 1);

// ---- 7) 手动移出错题本 ----
vm.runInContext("puzzleBookAdd('wrong')", ctx);
const removed = vm.runInContext("puzzleBookRemove('wrong','" + k1 + "')", ctx);
check('手动移出错题本成功', removed === true && vm.runInContext("puzzleBookCount('wrong')", ctx) === 0);
check('重复移除返回 false（幂等）', vm.runInContext("puzzleBookRemove('wrong','" + k1 + "')", ctx) === false);

// ---- 8) 损坏数据不崩 ----
store['qj_puzzle_wrong_v1'] = '{bad json';
check('损坏 JSON 安全降级为空本', vm.runInContext("puzzleBookCount('wrong')", ctx) === 0);

// ---- 9) UI 接入 ----
const html = fs.readFileSync(path.join(__dirname, 'index.html'), 'utf8');
check('解题页含收藏/移出按钮',
  /id="puzzle-fav"/.test(html) && /id="puzzle-unwrong"/.test(html));
check('题集卡片由 JS 生成含错题本/收藏入口',
  /data-book="wrong"/.test(src) && /data-book="fav"/.test(src));
check('答错分支调用错题收录，做对分支调用移出',
  /puzzleBookAdd\('wrong'\)/.test(src) && /puzzleClearWrongIfSolved\(\)/.test(src));
check('桌面与手机独立样式已接入',
  /#puzzle-fav\.on/.test(fs.readFileSync(path.join(__dirname, 'styles.css'), 'utf8')) &&
  /html\.is-mobile #puzzle-fav\.on/.test(fs.readFileSync(path.join(__dirname, 'mobile.css'), 'utf8')));

console.log('\n通过 ' + pass + ' 项，失败 ' + fail + ' 项');
process.exit(fail ? 1 : 0);
