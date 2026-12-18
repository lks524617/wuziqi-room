/* 个人深度分析库功能回归：在隔离 VM 中直接跑 app.js 的库管理/导入/迁移代码 */
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const src = fs.readFileSync(path.join(__dirname, 'app.js'), 'utf8');

let pass = 0, fail = 0;
function check(name, cond) {
  if (cond) { pass++; console.log('PASS ' + name); }
  else { fail++; console.log('FAIL ' + name); }
}

const start = src.indexOf("  const DEEP_STORE_KEY = 'qj_deep_v1';");
const end = src.indexOf('  function renderRating() {');
if (start < 0 || end < 0 || end <= start) {
  console.error('FAIL 无法从 app.js 抽取深度分析库代码块');
  process.exit(1);
}
const block = src.slice(start, end);

function makeContext(seed) {
  const data = Object.assign({}, seed || {});
  const localStorage = {
    getItem: k => (Object.prototype.hasOwnProperty.call(data, k) ? data[k] : null),
    setItem: (k, v) => { data[k] = String(v); },
    removeItem: k => { delete data[k]; }
  };
  const ctx = {
    localStorage, console,
    ratingOwner: () => 'tester',
    ratingFamilyOf: r => (r === 'rif' ? 'renju' : 'freestyle'),
    G: { coord: (x, y) => String.fromCharCode(65 + x) + (y + 1), RULE_MAP: { rif: { name: 'RIF' }, freestyle: { name: '无禁手' } } },
    insightMoves: [], insightRuleKey: 'freestyle', insightGameMeta: null,
    GRADE_KEYS: ['excellent', 'great', 'good', 'imprecise', 'mistake', 'blunder'],
    effectiveLoss: L => (L === null || L === undefined ? null : Math.max(0, L - 0.04)),
    computeSideStats: list => ({ nEval: list.length, ASLw: 0.03, keyRate: 0.5 }),
    estimateGameRating: () => ({ R: 2400, band: { name: '测试段' } }),
    worseLevel: (a, b) => a, levelFromR: () => 'A', levelFromKey: () => 'A'
  };
  vm.createContext(ctx);
  vm.runInContext(block, ctx);
  return { ctx, data };
}

console.log('=== 1. 旧自动样本迁移 ===');
const oldHand = [1, 20, 100, 2, 1, 0];
const oldStore = { tester: { renju: { games: [{ fp: 'old|1|A1', date: '2026-01-01', rule: 'rif', B: Array(10).fill(oldHand), W: [], nb: 10, nw: 0 }] } } };
const migrated = makeContext({ qj_deep_v1: JSON.stringify(oldStore) });
const lib0 = migrated.ctx.ensureDeepLibraries();
check('首次进入自动建立默认个人库', lib0 && lib0.name === '我的深度分析库');
check('旧样本迁入默认库并保留规则族', lib0.games.length === 1 && lib0.games[0].family === 'renju');
check('迁移后写入新的库存储键', !!migrated.data.qj_deep_libs_v1);

console.log('\n=== 2. 新建 / 改名 / 切换 / 删除 / 清空 ===');
const fresh = makeContext({});
fresh.ctx.ensureDeepLibraries();
const emptyName = fresh.ctx.createDeepLibrary('   ');
check('空库名被拒绝', emptyName.ok === false);
const dup = fresh.ctx.createDeepLibrary('我的深度分析库');
check('同名库被拒绝', dup.ok === false);
const created = fresh.ctx.createDeepLibrary('职业比赛研究');
check('可新建并命名个人库', created.ok === true && created.lib.name === '职业比赛研究');
check('新建后自动切换到该库', fresh.ctx.activeDeepLibrary().id === created.lib.id);
const renamed = fresh.ctx.renameDeepLibrary(created.lib.id, '大赛复盘库');
check('分析库可重命名', renamed.ok === true && fresh.ctx.activeDeepLibrary().name === '大赛复盘库');
const other = fresh.ctx.createDeepLibrary('交换研究');
check('可建立第二个库', other.ok === true);
check('可切换到指定库', fresh.ctx.setActiveDeepLibrary(created.lib.id).ok === true);
check('切换后读回正确库', fresh.ctx.activeDeepLibrary().id === created.lib.id);
const deleted = fresh.ctx.deleteDeepLibrary(created.lib.id);
check('可删除分析库', deleted.ok === true && deleted.name === '大赛复盘库');
const afterDelete = fresh.ctx.activeDeepLibrary();
check('删除后自动切到剩余库', afterDelete.id !== created.lib.id);
check('可继续删除其他库', fresh.ctx.deleteDeepLibrary(afterDelete.id).ok === true);
const lastLib = fresh.ctx.activeDeepLibrary();
check('删除后切到最后一个库', lastLib.id === other.lib.id);
check('最后一个库禁止删除', fresh.ctx.deleteDeepLibrary(lastLib.id).ok === false);
check('清空当前库', fresh.ctx.clearDeepLibrary(lastLib.id).ok === true && fresh.ctx.activeDeepLibrary().games.length === 0);

console.log('\n=== 3. 手动导入 / 去重 / 移出 ===');
const imp = makeContext({});
imp.ctx.ensureDeepLibraries();
const target = imp.ctx.createDeepLibrary('我的棋谱');
imp.ctx.insightMoves = Array.from({ length: 20 }, (_, i) => ({ x: i % 15, y: Math.floor(i / 15) }));
imp.ctx.insightRuleKey = 'freestyle';
imp.ctx.insightGameMeta = { black: 'Alpha', white: 'Beta' };
const moves = Array.from({ length: 20 }, (_, i) => ({
  counted: true, side: i % 2 ? 'W' : 'B', L: 0.05, Le: 0.01, phase: 'main',
  key: 'good', rank: 1, complexity: 1, tactical: false, allowWin: false, missedWin: false
}));
const analysis = { moves: moves, nCore: 20 };
const imported = imp.ctx.commitDeepSample(analysis, target.lib);
check('当前棋局可导入指定个人库', imported.ok === true && imported.name === '我的棋谱');
check('导入后库内样本数为 1', imp.ctx.activeDeepLibrary().games.length === 1);
check('样本记录规则族与棋谱代码', imp.ctx.activeDeepLibrary().games[0].family === 'freestyle' &&
  imp.ctx.activeDeepLibrary().games[0].code === imp.ctx.insightMoves.map(m => imp.ctx.G.coord(m.x, m.y)).join(''));
check('样本标签使用对局双方名字', /Alpha/.test(imp.ctx.activeDeepLibrary().games[0].label));
const dupGame = imp.ctx.commitDeepSample(analysis, target.lib);
check('同一库内重复棋谱被拒绝', dupGame.ok === false && /已在本库/.test(dupGame.reason));
const small = imp.ctx.commitDeepSample({ moves: moves.slice(0, 4), nCore: 4 }, target.lib);
check('有效手不足时拒绝入库', small.ok === false);
const fp = imp.ctx.activeDeepLibrary().games[0].fp;
check('可按指纹移出库内样本', imp.ctx.removeDeepSample(target.lib.id, fp).ok === true && imp.ctx.activeDeepLibrary().games.length === 0);
check('移出不存在的样本返回失败', imp.ctx.removeDeepSample(target.lib.id, fp).ok === false);

console.log('\n=== 4. 库内按规则族集成 ===');
const fam = makeContext({});
fam.ctx.ensureDeepLibraries();
const mix = fam.ctx.activeDeepLibrary();
mix.games.push({ fp: 'r1', family: 'renju', date: '2026-01-01', rule: 'rif', B: Array(10).fill(oldHand), W: [], nb: 10, nw: 0 });
mix.games.push({ fp: 'r2', family: 'renju', date: '2026-01-02', rule: 'rif', B: Array(10).fill(oldHand), W: [], nb: 10, nw: 0 });
mix.games.push({ fp: 'f1', family: 'freestyle', date: '2026-01-03', rule: 'freestyle', B: Array(10).fill(oldHand), W: [], nb: 10, nw: 0 });
const renju = fam.ctx.deepScoreLibrary('renju', mix);
const free = fam.ctx.deepScoreLibrary('freestyle', mix);
check('集成只统计当前规则族样本', renju.totalGames === 2 && free.totalGames === 1);
check('两局同族可出集成结论', renju.B.ready === true);
check('单局同族不出集成结论', free.B.ready === false);

console.log('\n========================================');
console.log('结果：' + pass + ' PASS / ' + fail + ' FAIL');
process.exit(fail ? 1 : 0);
