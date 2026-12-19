/* 棋谱库搜索（同手数局面）回归测试
 * 重点覆盖：①同一手数下局面完全相同才算命中；②行号 10–15 的三字符坐标不能错位；
 * ③同色内重排仍算同一局面；④颜色不符不算；⑤筛选/排序/计数；⑥拆棋页接线。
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

/* ---------- 一、坐标解析 ---------- */
check('归一化把 i10 这类三位手数压成定长 token', RS.normalizeCode('h8h9i10').length === 6);
check('归一化 token 与 normKey 一致（i10 → x8,y5）', RS.normalizeCode('i10') === RS.normKey(8, 5));
check('归一化忽略分隔符', RS.normalizeCode('h8 h9, i10') === RS.normalizeCode('h8h9i10'));
const mv = RS.decode('h8h9i10');
check('decode 行号 10 的行列正确', mv.length === 3 && mv[2].x === 8 && mv[2].y === 5);
check('decode 黑白交替（黑先）', mv[0].color === RS.B && mv[1].color === RS.W && mv[2].color === RS.B);

/* ---------- 二、同一手数局面匹配 ---------- */
const games = [
  { id: 'A', code: 'h8h9h7h6', rule: 'rif', result: 'WB', date: '2010-01-01', blackRating: 2600, whiteRating: 2500, black: 'A黑', white: 'A白' },
  // 与 A 的第 4 手局面完全相同，只是黑、白各自内部先后顺序不同（B 先 h7 后 h8）
  { id: 'B', code: 'h7h6h8h9', rule: 'rif', result: 'BW', date: '2011-01-01', blackRating: 2400, whiteRating: 2300, black: 'B黑', white: 'B白' },
  // 同样的四个点，但黑白颜色互换 → 不是同一局面
  { id: 'C', code: 'h9h8h6h7', rule: 'rif', result: 'D', date: '2012-01-01', blackRating: 2200, whiteRating: 2200, black: 'C黑', white: 'C白' },
  // 这个局面出现在第 5–8 手，第 4 手时并不是它 → 不能命中（"任意手数出现即可"的旧口径会误报）
  { id: 'D', code: 'a1a2b1b2h8h9h7h6', rule: 'rif', result: 'WB', date: '2013-01-01', blackRating: 2100, whiteRating: 2100, black: 'D黑', white: 'D白' },
  // 对局只有 3 手，不可能在第 4 手出现该局面
  { id: 'E', code: 'h8h9h7', rule: 'freestyle', result: 'WB', date: '2014-01-01', blackRating: 2800, whiteRating: 2700, black: 'E黑', white: 'E白' }
];
const query = RS.decode('h8h9h7h6'); // 用户的第 4 手局面（黑先）
const res = RS.search(games, null, query, {});
const ids = res.indices.map(i => games[i].id).sort();

check('检索出手数 = 摆的子数', res.ply === 4);
check('同手数同局面命中（A、B）', ids.join(',') === 'A,B', ids.join(','));
check('同色内重排仍算同一局面', ids.indexOf('B') >= 0);
check('黑白颜色互换不算命中', ids.indexOf('C') < 0);
check('局面只出现在其他手数不算命中', ids.indexOf('D') < 0);
check('对局手数不足不算命中', ids.indexOf('E') < 0);
check('总数与索引一致', res.total === res.indices.length && res.total === 2);

/* 旧口径复现：只要对局里出现过这些点就算命中 → 会把 D 误报进来 */
const oldD = new Function('code', `
  var pairs = code.match(/[a-o]\\d{1,2}/g) || [];
  var set = {}; pairs.forEach(function(k){ set[k] = 1; });
  return set['h8'] && set['h9'] && set['h7'] && set['h6'];
`);
check('旧口径（任意手数出现）会把 D 误报', Boolean(oldD(games[3].code)) && ids.indexOf('D') < 0);

/* 同一局面在更晚手数出现：对局多摆一子后不再与第 4 手局面相同 */
const res5 = RS.search(games, null, RS.decode('h8h9h7h6i9'), {});
check('多摆一子后原对局不再命中（手数必须相同）', res5.indices.length === 0);

/* ---------- 三、双位行号不错位（真实库的坑） ---------- */
const longGames = [
  { id: 'L1', code: 'h8h9h6i10i6i9g9g8j11i7', rule: 'rif', result: 'WB', date: '2006-04-29', blackRating: 2500, whiteRating: 2400 },
  { id: 'L2', code: 'h8h9h6i9i6i10g9g8j10i7', rule: 'rif', result: 'BW', date: '2007-04-29', blackRating: 2500, whiteRating: 2400 }
];
const longQuery = RS.decode('h8h9h6i10i6i9g9g8j11i7');
const longRes = RS.search(longGames, null, longQuery, {});
check('行号 10–15 混排时能命中自身（10 手）', longRes.indices.length === 1 && longGames[longRes.indices[0]].id === 'L1',
  longRes.indices.map(i => longGames[i].id).join(','));
const old2char = (code, ply) => {
  const out = [];
  for (let i = 0; i < ply * 2; i += 2) out.push(code.substr(i, 2));
  return out.join(',');
};
check('旧实现按每手 2 字符切片会在 i10 处错位（复现 bug）',
  old2char(longGames[0].code, 10).indexOf('i1') >= 0 && RS.normalizeCode(longGames[0].code).length === 20);

/* ---------- 四、筛选 / 排序 / 计数 / 精简字段 ---------- */
const fRes = RS.search(games, null, query, { rule: 'rif', result: 'b', minRating: 2550 });
check('规则 + 结果 + 等级分筛选同时生效', fRes.indices.length === 1 && games[fRes.indices[0]].id === 'A');
const cnt = RS.search(games, null, query, {}).counts;
check('结果计数正确（黑胜1/白胜1/和0）', cnt.b === 1 && cnt.w === 1 && cnt.d === 0);
check('结果编码映射：WB=黑胜、BW=白胜、D=和',
  RS.resultKind('WB') === 'b' && RS.resultKind('BW') === 'w' && RS.resultKind('D') === 'd');
const sortedDate = RS.sortIndices([0, 1], games, 'date').map(i => games[i].id);
check('最新优先排序', sortedDate.join(',') === 'B,A', sortedDate.join(','));
const sortedRating = RS.sortIndices([0, 2], games, 'rating').map(i => games[i].id);
check('等级分优先排序', sortedRating.join(',') === 'A,C', sortedRating.join(','));
const row = RS.trim(games[0]);
check('精简行保留展示与载入字段', row.id === 'A' && row.code && row.rule === 'rif' && row.blackRating === 2600);
check('精简行不含原始大字段依赖', Object.keys(row).length < 20);

/* ---------- 五、空局面 / 空库 ---------- */
check('空局面返回空结果', RS.search(games, null, [], {}).total === 0);
check('空库不抛错', RS.search([], null, query, {}).total === 0);

/* ---------- 六、拆棋页接线 ---------- */
check('分析页有搜索按钮与选项', /id="an-search-go"/.test(htmlSrc) && /id="an-search-list"/.test(htmlSrc) &&
  /id="an-search-rule"/.test(htmlSrc) && /id="an-search-result"/.test(htmlSrc) &&
  /id="an-search-sort"/.test(htmlSrc) && /id="an-search-rating"/.test(htmlSrc));
check('主线程加载共用检索模块', /<script src="[^"]*renju-search\.js\?v=\d+"><\/script>/.test(htmlSrc));
check('检索用独立 Worker 且带 sharecode 与构建号',
  /renju-search-worker\.js\?v=' \+ encodeURIComponent\(QJ_BUILD\)/.test(appSrc) &&
  /sharecode=' \+ encodeURIComponent\(sc\)/.test(appSrc));
check('搜索请求带上当前局面的每一手颜色',
  /cmd: 'search', token: rjToken,[\s\S]{0,160}moves: anMoves\.map\(m => \(\{ x: m\.x, y: m\.y, color: m\.color \}\)\)/.test(appSrc));
check('空棋盘不发起搜索', /if \(!anMoves\.length\) \{ toast\('先在棋盘上摆出局面/.test(appSrc));
check('结果只在 token 匹配时接收', /m\.evt !== 'done' \|\| m\.token !== rjToken/.test(appSrc));
check('筛选变更提示需重新检索', /rjState\.dirty = true; rjRender\(\)/.test(appSrc));
check('载入拆棋只摆到匹配手数、后续进重做栈',
  /anMoves = moves\.slice\(0, ply\)/.test(appSrc) &&
  /anRedo = moves\.slice\(ply\)\.map\(m => \(\{ x: m\.x, y: m\.y, color: m\.color \}\)\)\.reverse\(\)/.test(appSrc));
check('结果行做 HTML 转义（棋手名不可注入）',
  /esc\(bName\)/.test(appSrc) && /esc\(wName\)/.test(appSrc));
check('Worker 载入棋谱库复用 sharecode、不带构建号参数',
  /renju-library\.json' \+ \(sc \? '\?sharecode='/.test(workerSrc));
check('Worker 用共用的同手数匹配函数', /RS\.search\(games, norms/.test(workerSrc));
check('Worker 建立归一化索引', /table\[i\] = RS\.normalizeCode\(list\[i\]\.code\)/.test(workerSrc));

/* ---------- 七、真实棋谱库自检（有数据才跑） ---------- */
const libPath = path.join(__dirname, 'renju-library.json');
if (fs.existsSync(libPath)) {
  const lib = JSON.parse(fs.readFileSync(libPath, 'utf8'));
  const gamesArr = lib.games || [];
  const probe = gamesArr[4];
  const probeMoves = RS.decode(probe.code).slice(0, 10);
  const real = RS.search(gamesArr, null, probeMoves, {});
  const selfHit = real.indices.indexOf(4) >= 0;
  check('真实库：探针局的前 10 手能搜到自己', selfHit, 'total=' + real.total);
  const allSame = real.indices.every(i => {
    const m = RS.decode(gamesArr[i].code);
    if (m.length < 10) return false;
    const key = a => a.slice(0, 10).map(x => x.x + ',' + x.y + ',' + x.color).sort().join('|');
    return key(m) === key(probeMoves);
  });
  check('真实库：命中局的第 10 手局面与查询完全一致', allSame);
  const wrong = real.indices.filter(i => RS.decode(gamesArr[i].code).length < 10);
  check('真实库：命中局手数都不少于 10', wrong.length === 0);

  // 同手数口径：把查询改成 9 手，命中数与 10 手不同（同局面不会跨手数复用）
  const real9 = RS.search(gamesArr, null, probeMoves.slice(0, 9), {});
  check('真实库：9 手检索以 9 手为口径且有结果', real9.ply === 9 && real9.total > 0);
} else {
  console.log('SKIP 真实棋谱库不存在，跳过真实数据自检');
}

console.log('\n通过 ' + pass + ' 项，失败 ' + fail + ' 项');
process.exit(fail ? 1 : 0);
