/* 棋手等级按真实棋手建档回归：不同棋手不混算、同一棋手执黑执白合并、无名不计入 */
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const src = fs.readFileSync(path.join(__dirname, 'app.js'), 'utf8');
const html = fs.readFileSync(path.join(__dirname, 'index.html'), 'utf8');

let pass = 0, fail = 0;
function check(name, ok) {
  if (ok) { pass++; console.log('PASS ' + name); }
  else { fail++; console.log('FAIL ' + name); }
}

// 抽取按棋手累计的核心代码块
const start = src.indexOf('  /* ---------------- 棋手等级累计（按真实棋手分开，仅评级模式写入） ----------------');
const end = src.indexOf('  /* ---------------- 深度评分：多局逐手合并（判据沿用 v15） ----------------');
if (start < 0 || end < 0 || end <= start) {
  console.error('FAIL 无法抽取按棋手评级代码块');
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
    localStorage, console, Date, Math, Number, JSON, String, Object, Array, isFinite,
    authUser: { name: 'tester' },
    RATING_SCORE_OFFSET: -100,
    insightRuleKey: 'freestyle',
    insightGameMeta: null,
    RATING_LEVELS: [
      { key: 'A', minR: 2700 }, { key: 'B', minR: 2400 }, { key: 'C', minR: 0 }
    ],
    levelFromR: R => (R >= 2700 ? 'A' : R >= 2400 ? 'B' : 'C'),
    levelFromKey: k => (k >= 0.5 ? 'A' : k >= 0.3 ? 'B' : 'C'),
    worseLevel: (a, b) => (a === 'C' || b === 'C' ? 'C' : a === 'B' || b === 'B' ? 'B' : 'A'),
    $: id => (ctx.__inputs[id] || null)   // 默认无输入框
  };
  ctx.__inputs = {};
  vm.createContext(ctx);
  vm.runInContext(block, ctx);
  return { ctx, data };
}

function side(nEval) {
  return { nEval: nEval, nCore: nEval, ASLw: 0.02, keyRate: 0.55, goodRate: 0.8,
    blunderPer100: 0, missDefense: 0, tacticRate: 0.5, P90: 1.2, adRatio: 1 };
}

console.log('=== 1. 不同棋手分别建档，互不混算 ===');
const c1 = makeContext({});
c1.ctx.insightGameMeta = { black: 'Alpha', white: 'Beta' };
c1.ctx.commitRatingResult({ B: side(20), W: side(20) }, { ratingMode: true, threads: 1, hashMb: 256 });
let store = JSON.parse(c1.data.qj_rating_v16);
let players = Object.keys(store.tester.freestyle.players);
check('两位棋手各建一条档案', players.length === 2 && players.includes('alpha') && players.includes('beta'));
check('黑方样本记到 Alpha 名下', store.tester.freestyle.players.alpha.games[0].side === 'B');
check('白方样本记到 Beta 名下', store.tester.freestyle.players.beta.games[0].side === 'W');
check('旧账号桶 games.B/W 不再存在', store.tester.freestyle.games === undefined);

console.log('\n=== 2. 同一棋手执黑执白合并 ===');
c1.ctx.insightGameMeta = { black: 'Gamma', white: 'Alpha' };
c1.ctx.commitRatingResult({ B: side(20), W: side(20) }, { ratingMode: true, threads: 1, hashMb: 256 });
store = JSON.parse(c1.data.qj_rating_v16);
check('Alpha 新增一条白方样本', store.tester.freestyle.players.alpha.games.length === 2 &&
  store.tester.freestyle.players.alpha.games[1].side === 'W');
const alphaStat = c1.ctx.ratingPlayerStats(store.tester.freestyle.players.alpha);
check('Alpha 执黑执白合并统计', alphaStat.games === 2 && alphaStat.blackGames === 1 && alphaStat.whiteGames === 1);
check('Gamma 独立建档', store.tester.freestyle.players.gamma && store.tester.freestyle.players.gamma.games.length === 1);

console.log('\n=== 3. 未填姓名的对局不计入 ===');
const c2 = makeContext({});
c2.ctx.insightGameMeta = null;
const r = c2.ctx.commitRatingResult({ B: side(20), W: side(20) }, { ratingMode: true, threads: 1, hashMb: 256 });
check('无名对局返回 no-name', r.reason === 'no-name' && r.attributed === 0);
check('无名对局不产生任何存储', !c2.data.qj_rating_v16);

console.log('\n=== 4. 罗马字中文名映射与输入框覆盖 ===');
const c3 = makeContext({});
c3.ctx.insightGameMeta = { black: 'Nakamura', blackCn: '中村', white: 'Tanaka' };
c3.ctx.commitRatingResult({ B: side(20), W: side(20) }, { ratingMode: true, threads: 1, hashMb: 256 });
store = JSON.parse(c3.data.qj_rating_v16);
check('按罗马字名小写归档', !!store.tester.freestyle.players.nakamura);
check('中文名作为显示名保存', store.tester.freestyle.players.nakamura.cn === '中村');

console.log('\n=== 5. 有效手不足不累计 ===');
const c4 = makeContext({});
c4.ctx.insightGameMeta = { black: 'A', white: 'B' };
const r4 = c4.ctx.commitRatingResult({ B: side(2), W: side(20) }, { ratingMode: true, threads: 1, hashMb: 256 });
check('与单局门槛一致：仅归档有效手 ≥3 的一侧', r4.attributed === 1);
store = JSON.parse(c4.data.qj_rating_v16);
check('未达标棋手未建档', !store.tester.freestyle.players.a && !!store.tester.freestyle.players.b);

console.log('\n=== 6. UI 提供姓名输入与棋手切换 ===');
check('评级卡有黑/白方输入框', src.includes('id="rating-black-name"') && src.includes('id="rating-white-name"'));
check('渲染棋手标签列表', /class="rp-tab/.test(src) && /data-player=/.test(src));
check('标题声明按棋手分别建档', html.includes('按棋手分别建档'));
check('输入框绑定后填充', /bindRatingNameInputs\(family\)/.test(src));

console.log('\n========================================');
console.log('结果：' + pass + ' PASS / ' + fail + ' FAIL');
process.exit(fail ? 1 : 0);
