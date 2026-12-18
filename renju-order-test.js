/* 棋谱库搜索「双口径」回归测试
 * 背景：用户截图出现「11 手局面 22 局 > 6 手局面 5 局」的反转。
 * 根因：旧集合口径（set）只看黑白落点，忽略落子先后；同一盘棋可以用不同顺序
 *       走到同一个 11 手局面，于是命中 11 手却不命中 6 手。
 * 修复：新增逐手顺序口径（seq），第 k 手坐标+颜色都一致；seq 命中必是浅层命中的子集。
 */
'use strict';
const fs = require('fs');
const path = require('path');
const RS = require('./renju-search.js');

let pass = 0, fail = 0;
function check(name, ok, extra) {
  if (ok) { pass++; console.log('PASS ' + name); }
  else { fail++; console.log('FAIL ' + name + (extra ? ' :: ' + extra : '')); }
}

const appSrc = fs.readFileSync(path.join(__dirname, 'app.js'), 'utf8');
const htmlSrc = fs.readFileSync(path.join(__dirname, 'index.html'), 'utf8');
const workerSrc = fs.readFileSync(path.join(__dirname, 'renju-search-worker.js'), 'utf8');
const fallbackSrc = fs.readFileSync(path.join(__dirname, 'renju-main-fallback.js'), 'utf8');
const ver = JSON.parse(fs.readFileSync(path.join(__dirname, 'version.json'), 'utf8'));

/* ---------- 一、模块口径语义 ---------- */
const games = [
  // A：黑 h8 j8 白 h9 j9 —— 按此顺序
  { id: 'A', code: 'h8h9j8j9', rule: 'rif', result: 'WB', date: '2010-01-01' },
  // B：黑 j8 h8 白 j9 h9 —— 同一盘面，但黑白各自内部顺序不同
  { id: 'B', code: 'j8h9h8j9', rule: 'rif', result: 'BW', date: '2011-01-01' },
  // C：颜色互换
  { id: 'C', code: 'h9h8j9j8', rule: 'rif', result: 'D', date: '2012-01-01' }
];
function mk(codes) { return codes.map((s, k) => ({ x: s.charCodeAt(0) - 97, y: 15 - Number(s.slice(1)), color: k % 2 === 0 ? RS.B : RS.W })); }
function mkSets(blacks, whites) {
  const cv = s => ({ x: s.charCodeAt(0) - 65, y: 15 - Number(s.slice(1)) });
  return blacks.map(s => ({ ...cv(s), color: RS.B })).concat(whites.map(s => ({ ...cv(s), color: RS.W })));
}
const q4 = mk(['h8', 'h9', 'j8', 'j9']);
const set4 = RS.search(games, null, q4, { mode: 'set' });
const seq4 = RS.search(games, null, q4, { mode: 'seq' });
check('集合口径命中同盘面不同次序的 A、B', set4.indices.map(i => games[i].id).sort().join(',') === 'A,B');
check('逐手口径只命中落子顺序完全一致的 A', seq4.indices.map(i => games[i].id).join(',') === 'A');
check('两种口径都不认颜色互换的 C', !set4.indices.includes(2) && !seq4.indices.includes(2));
check('不传 mode 时沿用旧集合口径（兼容旧调用）', RS.search(games, null, q4, {}).indices.length === set4.indices.length);

/* ---------- 二、复现旧反转 + 修复后单调 ---------- */
const lib = JSON.parse(fs.readFileSync(path.join(__dirname, 'renju-library.json'), 'utf8')).games;
// ① 用户截图那两个局面（按黑白落点集合传入，set 口径复现旧 bug）
const shot6 = mkSets(['H8', 'J8', 'J7'], ['G8', 'F7', 'G7']);
const shot11 = mkSets(['G9', 'H8', 'J8', 'H7', 'J7', 'E6'], ['H9', 'G8', 'F7', 'I7', 'G7']);
const shotSet6 = RS.search(lib, null, shot6, { mode: 'set' });
const shotSet11 = RS.search(lib, null, shot11, { mode: 'set' });
check('旧集合口径复现截图反转：6手5局、11手22局', shotSet6.total === 5 && shotSet11.total === 22,
  'set6=' + shotSet6.total + ' set11=' + shotSet11.total);
check('旧集合口径复现非子集：命中深局面却不命中浅局面', !shotSet11.indices.every(i => shotSet6.indices.includes(i)));
check('旧集合口径下深局面结果确实更多', shotSet11.total > shotSet6.total);

// ② 真实对局的落子顺序（seq 口径验证单调；同一句话：11 手命中必是 6 手命中的子集）
const c6 = ['h8', 'h9', 'j8', 'g7', 'j7', 'g8'];
const c11 = c6.concat(['g9', 'f7', 'e6', 'i7', 'h7']);
const m6 = mk(c6), m11 = mk(c11);
const seq6r = RS.search(lib, null, m6, { mode: 'seq' });
const seq11r = RS.search(lib, null, m11, { mode: 'seq' });
const set6r = RS.search(lib, null, m6, { mode: 'set' });
const set11r = RS.search(lib, null, m11, { mode: 'set' });
check('新逐手口径结果单调递减', seq11r.total <= seq6r.total,
  'seq6=' + seq6r.total + ' seq11=' + seq11r.total);
check('新逐手口径：深局面命中必是浅局面命中的子集', seq11r.indices.every(i => seq6r.indices.includes(i)));
check('逐手口径结果不超过集合口径（子集关系）', seq6r.total <= set6r.total && seq11r.total <= set11r.total);

/* ---------- 三、接线：UI / 消息 / 兜底 ---------- */
check('UI 有匹配口径切换控件', /id="an-search-mode"/.test(htmlSrc) &&
  /value="seq"[^>]*>逐手顺序/.test(htmlSrc) && /value="set"[^>]*>同盘面任意次序/.test(htmlSrc));
check('UI 默认选中逐手顺序', /<select id="an-search-mode">\s*<option value="seq"/.test(htmlSrc));
check('app.js 读取匹配口径', /function rjModeValue\(\)/.test(appSrc) &&
  /return el && el\.value === 'set' \? 'set' : 'seq'/.test(appSrc));
check('Worker 检索消息带 mode', /mode: rjModeValue\(\)/.test(appSrc));
check('主线程兜底消息带 mode', /sort: rjSortValue\(\), mode: rjModeValue\(\)/.test(appSrc));
check('Worker 透传 mode 给检索模块', /mode: m\.mode \|\| 'set'/.test(workerSrc));
check('兜底脚本透传 mode 给检索模块', /mode: m\.mode \|\| 'set'/.test(fallbackSrc));
check('口径变化标记需重新检索', /'an-search-mode'/.test(appSrc) && /an-search-rule', 'an-search-result', 'an-search-rating', 'an-search-mode/.test(appSrc));
check('统计栏显示当前口径', /逐手顺序/.test(appSrc) && /同盘面任意次序/.test(appSrc));
check('桌面端模式标签跨两列', /\.an-search-mode-label\{grid-column:1 \/ -1\}/.test(fs.readFileSync(path.join(__dirname, 'styles.css'), 'utf8')));
check('手机端模式标签跨两列', /\.an-search-mode-label\{grid-column:1 \/ -1\}/.test(fs.readFileSync(path.join(__dirname, 'mobile.css'), 'utf8')));

/* ---------- 四、版本同步 ---------- */
check('构建号升级到 1200', /const QJ_BUILD = '2026\d{4}-\d{4}'/.test(appSrc) && ver.build === new RegExp("const QJ_BUILD = '([^']+)'").exec(appSrc)[1]);
check('HTML 构建与资源版本同步', new RegExp("var BUILD = '" + ver.build + "'").test(htmlSrc) && new RegExp('app\\.js\\?v=' + ver.resources['app.js']).test(htmlSrc));
check('检索相关资源版本已升级', ver.resources['renju-search.js'] === '3' &&
  ver.resources['renju-search-worker.js'] === '2' && ver.resources['renju-main-fallback.js'] === '2');

console.log('通过 ' + pass + ' 项，失败 ' + fail + ' 项');
process.exit(fail ? 1 : 0);
