/* gomoku.js 2v2 联棋回归测试：node gomoku-team-test.js */
global.window = global;
require('./gomoku.js');
const G = global.Gomoku;
let pass = 0, fail = 0;
function check(name, cond) {
  if (cond) { pass++; console.log('PASS ' + name); }
  else { fail++; console.log('FAIL ' + name); }
}
function playSeq(state, points) {
  const actors = [];
  for (let i = 0; i < points.length; i++) {
    const actor = G.currentActor(state);
    actors.push(actor);
    const r = G.playMove(state, points[i][0], points[i][1], actor);
    if (!r.ok) return { actors, error: r.reason + ' @' + i };
    state = r.state;
  }
  return { actors, state };
}
const pts = [[7,7],[8,7],[9,7],[10,7],[5,5],[6,6],[4,4],[3,3]];

// 1. 四人轮转：0→1→2→3 循环，同队两人不连下
(() => {
  const s = G.createState('freestyle', { seatCount: 4 });
  const r = playSeq(s, pts);
  check('2v2 轮转顺序 0,1,2,3 循环', !r.error && r.actors.join(',') === '0,1,2,3,0,1,2,3');
  check('2v2 座位 0/2 执黑、1/3 执白', !r.error && G.colorBySeat(r.state,0)===1 && G.colorBySeat(r.state,1)===2 && G.colorBySeat(r.state,2)===1 && G.colorBySeat(r.state,3)===2);
})();

// 2. 非当前座位落子被拒
(() => {
  const s = G.createState('freestyle', { seatCount: 4 });
  const r = G.playMove(s, 7, 7, 1);
  check('非轮到座位落子被拒', !r.ok && /尚未轮到/.test(r.reason));
  const r2 = G.playMove(s, 7, 7, 2);
  check('队友也不能替下（座位 2 被拒）', !r2.ok && /尚未轮到/.test(r2.reason));
})();

// 3. 旧 1v1 行为不变
(() => {
  const s = G.createState('freestyle', {});
  const r = playSeq(s, pts.slice(0, 4));
  check('1v1 轮转仍为 0,1,0,1', !r.error && r.actors.join(',') === '0,1,0,1');
  check('1v1 未引入 seatCount=4', s.seatCount === 2);
})();

// 4. 有禁手：黑队任一队员落黑子都受禁手约束
(() => {
  const s = G.createState('forbidden', { seatCount: 4 });
  // 构造黑方双活四：横向 (8,7)(9,7)(10,7) + 纵向 (7,8)(7,9)(7,10)，落 (7,7) 成四四
  const b = new Array(225).fill(0);
  const put = (x,y) => { b[y*15+x] = 1; };
  [[8,7],[9,7],[10,7],[7,8],[7,9],[7,10],[7,7]].forEach(p => put(p[0],p[1]));
  const bad = G.forbiddenMove(b, 7, 7);
  check('黑方四四禁手仍能被识别（联棋共享禁手规则）', !!bad);
})();

// 5. 换色按整队执行（swap2：后手选执黑，则白队两人同时变黑）
(() => {
  let s = G.createState('swap2', { seatCount: 4 });
  for (const [x,y] of [[7,7],[8,7],[9,7]]) {
    const r = G.playMove(s, x, y, G.currentActor(s));
    if (!r.ok) return;
    s = r.state;
  }
  const second = G.currentActor(s); // 应为 seat1（白队首）
  const d = G.decide(s, second, { option: 'takeBlack' });
  check('swap2 后手可执行决策', d.ok);
  if (d.ok) {
    check('整队换色：seat1/seat3 同时执黑', G.colorBySeat(d.state,1)===1 && G.colorBySeat(d.state,3)===1);
    check('整队换色：seat0/seat2 同时执白', G.colorBySeat(d.state,0)===2 && G.colorBySeat(d.state,2)===2);
  }
})();

// 6. 计时按颜色（队伍共享）：黑队两人共用一个黑钟
(() => {
  const s = G.createState('freestyle', { seatCount: 4, timerEnabled: true, timeMode: 'increment', incrementSec: 5 });
  let r = playSeq(s, pts.slice(0, 4));
  check('加秒制下黑队时钟被两个队员共享', !r.error && r.state.clocks[1] > s.gameSeconds && r.state.clocks[2] > s.gameSeconds);
})();

// 7. 胜负判定：黑队两人合作连五即黑队胜
(() => {
  let s = G.createState('freestyle', { seatCount: 4 });
  const seq = [[7,7],[0,7],[8,7],[0,8],[9,7],[0,9],[10,7],[0,10],[11,7]];
  let r;
  for (const [x,y] of seq) {
    const actor = G.currentActor(s);
    r = G.playMove(s, x, y, actor);
    if (!r.ok) break;
    s = r.state;
  }
  check('黑队合作连五判黑胜', !r.error && s.status === 'finished' && s.winner === 1);
})();

console.log('\n结果: ' + pass + ' PASS / ' + fail + ' FAIL');
process.exit(fail ? 1 : 0);
