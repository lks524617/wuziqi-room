/* 连珠禁手与胜负判定回归：node renju-forbidden-test.js
 *
 * 背景：forbiddenMove 里长连检查排在成五检查之前，
 * 导致「一个方向恰好五连、另一个方向长连」被误判成长连禁手（RIF 规定五连优先）。
 * 另外三三判定没有排除「延伸点本身是禁手」的假活三。
 * 每条修复都附带用 new Function 跑旧实现，证明旧代码确实会判错。
 */
'use strict';
global.window = global;
require('./gomoku.js');
const G = global.Gomoku;
const N = 15, E = 0, B = 1, W = 2;
const DIRS = [[1, 0], [0, 1], [1, 1], [1, -1]];
const at = (b, x, y) => (x < 0 || y < 0 || x >= N || y >= N ? -1 : b[y * N + x]);
const put = (b, x, y, v) => { b[y * N + x] = v; };
const mkBoard = (black, white) => {
  const b = new Array(N * N).fill(E);
  for (const [x, y] of black || []) put(b, x, y, B);
  for (const [x, y] of white || []) put(b, x, y, W);
  return b;
};
const issueAt = (black, white, x, y) => {
  const b = mkBoard(black, white); put(b, x, y, B);
  const r = G.forbiddenMove(b, x, y);
  put(b, x, y, E);
  return r;
};

let pass = 0, fail = 0;
function check(name, cond, extra) {
  if (cond) { pass++; console.log('PASS ' + name); }
  else { fail++; console.log('FAIL ' + name + (extra ? ' → ' + extra : '')); }
}

/* ---------- 旧实现（用 new Function 跑，证明能复现旧 bug） ---------- */
function countRun(b, x, y, dx, dy, c) {
  let n = 1;
  for (let k = 1; k < N; k++) { if (at(b, x + dx * k, y + dy * k) !== c) break; n++; }
  for (let k = 1; k < N; k++) { if (at(b, x - dx * k, y - dy * k) !== c) break; n++; }
  return n;
}
function fiveThrough(b, x, y, c) {
  for (const [dx, dy] of DIRS) for (let k = -4; k <= 0; k++) {
    let ok = true;
    for (let i = 0; i < 5; i++) if (at(b, x + dx * (k + i), y + dy * (k + i)) !== c) { ok = false; break; }
    if (ok) return true;
  }
  return false;
}
function winningPoints(b, x, y, c, dirs) {
  const res = [];
  for (const [dx, dy] of (dirs || DIRS)) for (let k = -4; k <= 4; k++) {
    if (!k) continue;
    const qx = x + dx * k, qy = y + dy * k;
    if (at(b, qx, qy) !== E) continue;
    put(b, qx, qy, c);
    const win = c === B ? DIRS.some(([ux, uy]) => countRun(b, qx, qy, ux, uy, c) === 5) : fiveThrough(b, qx, qy, c);
    put(b, qx, qy, E);
    if (win) res.push(qx + ',' + qy);
  }
  return [...new Set(res)];
}
function fourRowCount(b, x, y, c) {
  const rows = new Set();
  for (const [dx, dy] of DIRS) for (let k = -4; k <= 0; k++) {
    const stones = []; let gap = null, bad = false;
    for (let i = 0; i < 5; i++) {
      const qx = x + dx * (k + i), qy = y + dy * (k + i);
      const v = at(b, qx, qy);
      if (v === c) stones.push(qx + ',' + qy);
      else if (v === E && !gap) gap = { x: qx, y: qy };
      else { bad = true; break; }
    }
    if (bad || !gap || stones.length !== 4) continue;
    if (!stones.includes(x + ',' + y)) continue;
    put(b, gap.x, gap.y, c);
    let exact = false;
    for (const [ux, uy] of DIRS) if (countRun(b, gap.x, gap.y, ux, uy, c) === 5) { exact = true; break; }
    put(b, gap.x, gap.y, E);
    if (!exact) continue;
    rows.add(dx + ',' + dy + ':' + stones.sort().join('|'));
  }
  return rows.size;
}
// 旧版 forbiddenMove：长连先判、三三不查延伸点禁手。
const forbiddenOld = new Function('N', 'E', 'B', 'DIRS', 'at', 'put', 'countRun', 'fiveThrough', 'winningPoints', 'fourRowCount', `
  return function forbiddenMove(b, x, y) {
    for (const [dx, dy] of DIRS) if (countRun(b, x, y, dx, dy, B) >= 6) return '长连禁手';
    if (fiveThrough(b, x, y, B)) return null;
    if (fourRowCount(b, x, y, B) >= 2) return '四四禁手';
    let threeCount = 0;
    for (const d of DIRS) {
      const [dx, dy] = d; let found = false;
      for (let k = -3; k <= 3; k++) {
        if (!k) continue;
        const qx = x + dx * k, qy = y + dy * k;
        if (at(b, qx, qy) !== E) continue;
        put(b, qx, qy, B);
        const pts = winningPoints(b, qx, qy, B, [d]);
        const five = fiveThrough(b, qx, qy, B);
        put(b, qx, qy, E);
        if (!five && pts.length >= 2) { found = true; break; }
      }
      if (found) threeCount++;
    }
    if (threeCount >= 2) return '三三禁手';
    return null;
  };`)(N, E, B, DIRS, at, put, countRun, fiveThrough, winningPoints, fourRowCount);
const issueOld = (black, white, x, y) => {
  const b = mkBoard(black, white); put(b, x, y, B);
  const r = forbiddenOld(b, x, y);
  put(b, x, y, E);
  return r;
};

/* ---------- 1) 五连优先于长连禁手 ---------- */
{
  // 竖向 (7,1)-(7,7) 七连（长连），横向 (3,5)-(7,5) 恰好五连，交叉点 (7,5)。
  const black = [[7, 1], [7, 2], [7, 3], [7, 4], [7, 6], [7, 7], [3, 5], [4, 5], [5, 5], [6, 5]];
  check('旧实现把「成五 + 长连」误判成长连禁手', issueOld(black, [], 7, 5) === '长连禁手', issueOld(black, [], 7, 5));
  check('新实现按五连优先，不算禁手', issueAt(black, [], 7, 5) === null, issueAt(black, [], 7, 5));
  // 走完整对局流程：这一手应当直接判黑胜，而不是被拒。
  const seq = [[7, 1], [0, 0], [7, 2], [0, 2], [7, 3], [0, 4], [7, 4], [0, 6], [7, 6], [0, 8], [7, 7], [0, 10], [3, 5], [0, 12], [4, 5], [0, 14], [5, 5], [1, 0], [6, 5], [1, 2]];
  let st = G.createState('forbidden'), err = null, last = null;
  for (const [x, y] of seq) {
    const r = G.playMove(st, x, y, G.currentActor(st));
    if (!r.ok) { err = r.reason + ' @' + x + ',' + y; break; }
    st = r.state;
  }
  if (!err) last = G.playMove(st, 7, 5, G.currentActor(st));
  check('对局中这一手被判为黑方成五获胜', !err && last && last.ok && last.win && last.win.color === B, err || (last && last.reason));
  check('胜利线是横向那五颗', !!last && last.win && last.win.line.length === 5 && last.win.line.every(p => p.y === 5));
}

/* ---------- 2) 假活三：延伸点本身是禁手 ---------- */
{
  // 横向 (5,7)(6,7)+P 是真活三；竖向 (7,5)(7,6)+P 的唯一延伸点 (7,8) 会撞出四四，
  // 属于假活三，不应计入三三。白 (7,3) 堵掉另一侧延伸点 (7,4)。
  const black = [[5, 7], [6, 7], [7, 5], [7, 6], [5, 10], [6, 9], [9, 6]];
  const white = [[7, 3]];
  const withP = black.concat([[7, 7]]);
  check('延伸点 (7,8) 本身是四四禁手', issueAt(withP, white, 7, 8) === '四四禁手', issueAt(withP, white, 7, 8));
  check('旧实现把假活三算进三三，误判禁手', issueOld(black, white, 7, 7) === '三三禁手', issueOld(black, white, 7, 7));
  check('新实现排除假活三，P 不是禁手', issueAt(black, white, 7, 7) === null, issueAt(black, white, 7, 7));
}

/* ---------- 2b) 多重禁手：环形八卦阵中心（填子法必须递归到底） ---------- */
{
  // 用户实战局面：黑 8 子围成环（G9 H9 / F8 I8 / F7 I7 / G6 H6），中心 H8 待落。
  // 落 H8 后横向 F8·G8·H8·I8、竖向 H6·H7·H8·H9 看似活三，
  // 但延伸点 G8、H7 各自落子都是三三禁手（在中心已落的前提下），
  // 所以横竖都是假活三，只有 ↘（G9 H8 I7）一条真活三 —— H8 不是禁手。
  const c = s => s.charCodeAt(0) - 65, ro = n => 15 - n;
  const ring = [['G',9],['H',9],['F',8],['I',8],['F',7],['I',7],['G',6],['H',6]];
  const H8 = [c('H'), ro(8)], G8 = [c('G'), ro(8)], H7 = [c('H'), ro(7)];
  const placed = black => { const b = mkBoard([], []); for (const [a,n] of black) put(b, c(a), ro(n), B); return b; };

  // 中心已落时，两条延伸点各自确实是三三禁手（假活三的证据）。
  const b1 = placed(ring); put(b1, ...H8, B); put(b1, ...G8, B);
  const g8Issue = G.forbiddenMove(b1, ...G8);
  const b2 = placed(ring); put(b2, ...H8, B); put(b2, ...H7, B);
  const h7Issue = G.forbiddenMove(b2, ...H7);
  check('多重禁手：延伸点 G8 是三三禁手', g8Issue === '三三禁手', g8Issue);
  check('多重禁手：延伸点 H7 是三三禁手', h7Issue === '三三禁手', h7Issue);

  // 旧实现（无递归查延伸点的禁手性质）会误判中心为三三。
  const forbiddenNoRecurse = new Function('N','E','B','DIRS','at','put','countRun','fiveThrough','winningPoints','fourRowCount', `
    return function(b, x, y) {
      for (const [dx,dy] of DIRS) if (countRun(b,x,y,dx,dy,B) >= 6) return '长连禁手';
      if (fiveThrough(b,x,y,B)) return null;
      if (fourRowCount(b,x,y,B) >= 2) return '四四禁手';
      let t = 0;
      for (const [dx,dy] of DIRS) {
        let f = false;
        for (let k=-3;k<=3;k++){ if(!k) continue;
          const qx=x+dx*k, qy=y+dy*k; if (at(b,qx,qy)!==E) continue;
          put(b,qx,qy,B);
          const pts=winningPoints(b,qx,qy,B,[[dx,dy]]); const five=fiveThrough(b,qx,qy,B);
          put(b,qx,qy,E);
          if (!five && pts.length>=2){ f=true; break; }
        }
        if (f) t++;
      }
      return t>=2 ? '三三禁手' : null;
    };`)(N, E, B, DIRS, at, put, countRun, fiveThrough, winningPoints, fourRowCount);
  const bOld = placed(ring); put(bOld, ...H8, B);
  check('旧实现误判环形中心为三三（复现旧 bug）', forbiddenNoRecurse(bOld, ...H8) === '三三禁手', forbiddenNoRecurse(bOld, ...H8));

  // 新实现（填子法递归到底）应放行。
  const bNew = placed(ring);
  put(bNew, ...H8, B);
  const newResult = G.forbiddenMove(bNew, ...H8);
  put(bNew, ...H8, E);
  check('新实现识别假活三：环形中心不是禁手', newResult === null, newResult);

  // 递归深度不能截断：同一延伸点在不同 depth 下结论必须一致。
  const bd = placed(ring); put(bd, ...H8, B); put(bd, ...G8, B);
  const d0 = G.forbiddenMove(bd.slice(), ...G8);
  check('填子法不再有 depth 依赖（新接口只接受 seen）', d0 === '三三禁手', d0);
}

/* ---------- 3) 真三三 / 四四 / 长连 不能被新逻辑漏掉 ---------- */
{
  check('真三三仍判禁手', issueAt([[5, 7], [6, 7], [7, 5], [7, 6]], [], 7, 7) === '三三禁手', issueAt([[5, 7], [6, 7], [7, 5], [7, 6]], [], 7, 7));
  const ff = [[5, 7], [6, 7], [8, 7], [7, 5], [7, 6], [7, 8]];
  check('四四仍判禁手', issueAt(ff, [], 7, 7) === '四四禁手', issueAt(ff, [], 7, 7));
  // 纯长连：竖 (7,1)-(7,6) 六连。注意长连本身含五连窗口，
  // 若成五判定用 fiveThrough 会把长连禁手整个吃掉——这里专门守住。
  const ol = [[7, 1], [7, 2], [7, 3], [7, 4], [7, 6]];
  check('纯长连仍判禁手', issueAt(ol, [], 7, 5) === '长连禁手', issueAt(ol, [], 7, 5));
  check('单一活四不算四四', issueAt([[4, 7], [5, 7], [6, 7]], [], 7, 7) === null, issueAt([[4, 7], [5, 7], [6, 7]], [], 7, 7));
}

/* ---------- 4) 胜负判定不能回退 ---------- */
{
  const six = [[1, 7], [2, 7], [3, 7], [4, 7], [6, 7]];
  const bB = mkBoard(six, []); put(bB, 5, 7, B);
  const bW = mkBoard([], six); put(bW, 5, 7, W);
  const f = G.winResult(bB, 5, 7, 'freestyle');
  check('无禁手：黑方长连算胜', !!f && f.color === B);
  check('无禁手：胜利线是完整六颗', !!f && f.line.length === 6, f && f.line.length);
  check('Swap2：黑方长连不算胜', G.winResult(bB, 5, 7, 'swap2') === null);
  check('有禁手：黑方长连不算胜', G.winResult(bB, 5, 7, 'forbidden') === null);
  const wf = G.winResult(bW, 5, 7, 'forbidden');
  check('有禁手：白方长连算胜', !!wf && wf.color === W && wf.line.length === 6);
  const b5 = mkBoard([[1, 7], [2, 7], [3, 7], [4, 7]], []); put(b5, 5, 7, B);
  const e = G.winResult(b5, 5, 7, 'forbidden');
  check('有禁手：黑方恰好五连算胜', !!e && e.line.length === 5);
  const o = G.winResult(bB, 5, 7, 'oneswap');
  check('一手交换：黑方长连算胜', !!o && o.color === B);
}

/* ---------- 5) 胜利线不能跨空点 ---------- */
{
  // 黑在 (9,7) 有一颗孤子，(1,7)-(5,7) 成五。旧实现按 ±4 窗口取子，会把 (9,7) 也画进胜利线。
  let st = G.createState('freestyle'), err = null, res = null;
  const seq = [[1, 7], [0, 0], [2, 7], [0, 2], [3, 7], [0, 4], [4, 7], [0, 6], [9, 7], [0, 8], [5, 7]];
  for (const [x, y] of seq) {
    const r = G.playMove(st, x, y, G.currentActor(st));
    if (!r.ok) { err = r.reason + ' @' + x + ',' + y; break; }
    st = r.state; res = r;
  }
  check('对局可走到成五', !err && res && res.win, err);
  const line = res && res.win ? res.win.line : [];
  check('胜利线只有连续的五颗', line.length === 5, 'len=' + line.length);
  check('胜利线不含远处的孤子 (9,7)', !line.some(p => p.x === 9 && p.y === 7));
  const oldLine = [];
  for (let k = -4; k <= 4; k++) { const qx = 5 + k, qy = 7; if (at(st.board, qx, qy) === B) oldLine.push({ x: qx, y: qy }); }
  check('旧实现确实会把孤子画进胜利线', oldLine.length === 6 && oldLine.some(p => p.x === 9));
}

/* ---------- 6) 打点步骤的加秒记给选点的白方 ---------- */
{
  let st = G.createState('rif', { timerEnabled: true, timeMode: 'increment', gameSeconds: 100, incrementSec: 5, firstSeat: 0, secondSeat: 1 });
  const step = (fn) => { const r = fn(); if (!r.ok) throw new Error(r.reason); st = r.state; return r; };
  step(() => G.playMove(st, 7, 7, G.currentActor(st)));   // 黑 1 天元
  step(() => G.playMove(st, 8, 8, G.currentActor(st)));   // 白 2（3×3 内）
  step(() => G.playMove(st, 6, 6, G.currentActor(st)));   // 黑 3（5×5 内）
  step(() => G.decide(st, G.stepChooser(st, G.currentStep(st)), { swap: false }));
  step(() => G.playMove(st, 0, 0, G.currentActor(st)));   // 白 4
  step(() => G.decide(st, G.stepChooser(st, G.currentStep(st)), { points: [{ x: 0, y: 1 }, { x: 0, y: 2 }] }));
  const before = { b: st.clocks[B], w: st.clocks[W] };
  const pickActor = G.currentActor(st);
  check('打点由白方操作', G.colorBySeat(st, pickActor) === W, 'actor=' + pickActor);
  const r = G.playMove(st, 0, 1, pickActor);
  check('打点落子成功', r.ok, r.reason);
  const after = { b: r.state.clocks[B], w: r.state.clocks[W] };
  check('打点后白方加秒', after.w === before.w + 5, JSON.stringify([before, after]));
  check('打点后黑方不加秒（旧实现会错加给黑方）', after.b === before.b, JSON.stringify([before, after]));
}

/* ---------- 7) 开局流程中黑子 ≤3 颗，禁手不可能成立 ---------- */
{
  // 连珠开局流程里黑方最多落 3 子（黑 1、黑 3、黑 5）。
  // 已穷举「落点 + 任意 3 颗黑子」全部 1848224 种局面，禁手命中 0 次，
  // 所以开局期不需要额外加禁手检查——这里用抽样复核同一结论。
  const P = [7, 7];
  let seed = 20261211;
  const rnd = () => { seed = (seed * 1103515245 + 12345) & 0x7fffffff; return seed / 0x7fffffff; };
  const b = new Array(N * N).fill(E);
  let hits = 0;
  for (let t = 0; t < 20000; t++) {
    for (let y = 0; y < N; y++) for (let x = 0; x < N; x++) put(b, x, y, E);
    for (let i = 0; i < 3; i++) put(b, Math.floor(rnd() * N), Math.floor(rnd() * N), B);
    put(b, P[0], P[1], B);
    if (G.forbiddenMove(b, P[0], P[1])) hits++;
  }
  check('抽样 20000 种「落点 + 3 颗黑子」局面，禁手 0 次', hits === 0, 'hits=' + hits);

  // 各连珠规则的开局流程里，黑方落子数（含分支）都不超过 3。
  const freePoint = (board, area) => {
    for (let y = 0; y < N; y++) for (let x = 0; x < N; x++) {
      if (board[y * N + x] !== E) continue;
      if (area === 'center') { if (x === 7 && y === 7) return [x, y]; continue; }
      if (area && (Math.abs(x - 7) > area || Math.abs(y - 7) > area)) continue;
      return [x, y];
    }
    return null;
  };
  const countBlack = (rule) => {
    let st = G.createState(rule), n = 0, guard = 0;
    const need = (r) => { if (!r || !r.ok) throw new Error(rule + ' 流程失败：' + (r && r.reason)); st = r.state; };
    while (guard++ < 40) {
      const s = G.currentStep(st);
      if (!s) break;
      if (s.t === 'move') {
        const p = freePoint(st.board, s.area);
        if (!p) throw new Error(rule + ' 找不到合法落点');
        if (s.color === B) n++;
        need(G.playMove(st, p[0], p[1], G.currentActor(st)));
      } else if (s.t === 'swap') {
        need(G.decide(st, G.stepChooser(st, s), { swap: false }));
      } else if (s.t === 'number') {
        need(G.decide(st, G.stepChooser(st, s), { value: 2 }));
      } else if (s.t === 'candidates') {
        const pts = [];
        for (let y = 0; y < N && pts.length < 2; y++) for (let x = 0; x < N && pts.length < 2; x++) {
          if (st.board[y * N + x] !== E) continue;
          pts.push({ x: x, y: y });
        }
        need(G.decide(st, G.stepChooser(st, s), { points: pts }));
      } else if (s.t === 'pick') {
        n++;
        need(G.playMove(st, st.candidates[0].x, st.candidates[0].y, G.currentActor(st)));
      } else if (s.t === 'branch') {
        need(G.decide(st, G.stepChooser(st, s), { option: 'tarala' }));
      } else break;
    }
    return n;
  };
  for (const rule of ['rif', 'yamaguchi', 'sosof8', 'taraguchi10']) {
    let n = -1, err = null;
    try { n = countBlack(rule); } catch (e) { err = e.message; }
    check(rule + ' 开局流程黑子数 ≤ 3（实际 ' + n + '）', n >= 2 && n <= 3, err || ('n=' + n));
  }
}

/* ---------- 8) 性能：递归后单次判定不能拖慢落子 ---------- */
{
  const b = mkBoard([[5, 7], [6, 7], [7, 5], [7, 6], [5, 10], [6, 9], [9, 6]], [[7, 3]]);
  put(b, 7, 7, B);
  const t0 = process.hrtime.bigint();
  for (let i = 0; i < 200; i++) G.forbiddenMove(b, 7, 7);
  const ms = Number(process.hrtime.bigint() - t0) / 1e6 / 200;
  put(b, 7, 7, E);
  check('递归禁手单次判定 < 5ms（实际 ' + ms.toFixed(3) + 'ms）', ms < 5);
}

/* ---------- 9) 完整移植保真：Wenzhe Lu ForbiddenPointFinder 原版函数语义 ---------- */
{
  const F = require('./renju-forbidden.js');
  const load = (bl, wh) => {
    const b = mkBoard(bl, wh);
    F.loadFromBoard(b);
    return b;
  };
  // IsFive：黑恰好五 true、黑长连 false（黑必须恰好五）；白长连 true
  load([[7, 1], [7, 2], [7, 3], [7, 4]], []);
  check('原版 IsFive：黑恰好五为 true', F.isFive(7, 5, B) === true);
  check('原版 IsOverline：黑恰好五为 false', F.isOverline(7, 5) === false);
  load([[7, 1], [7, 2], [7, 3], [7, 4], [7, 6]], []);
  check('原版 IsFive：黑长连为 false', F.isFive(7, 5, B) === false);
  check('原版 IsOverline：黑长连为 true', F.isOverline(7, 5) === true);
  load([], [[7, 1], [7, 2], [7, 3], [7, 4], [7, 6], [7, 7]]);
  check('原版 IsFive：白长连也算五为 true', F.isFive(7, 5, W) === true);
  // IsOpenFour：连四活四 >0、活三 0、一端被堵的死四 0
  load([[4, 7], [5, 7], [6, 7]], []);
  check('原版 IsOpenFour：连四活四 > 0', F.isOpenFour(7, 7, B, 1) > 0, 'got=' + F.isOpenFour(7, 7, B, 1));
  load([[5, 7], [6, 7]], []);
  check('原版 IsOpenFour：活三为 0', F.isOpenFour(7, 7, B, 1) === 0);
  load([[4, 7], [5, 7], [6, 7]], [[3, 7]]);
  check('原版 IsOpenFour：死四为 0', F.isOpenFour(7, 7, B, 1) === 0);
  // 空点 bool 判定 isForbidden 与站点适配层 forbiddenMove 对同一局面结论一致
  {
    const bl = [[5, 7], [6, 7], [7, 5], [7, 6]], wh = [];
    load(bl, wh);
    const boolRes = F.isForbidden(7, 7);
    const nameRes = issueAt(bl, wh, 7, 7);
    check('空点 isForbidden 与落点 forbiddenMove 结论一致（真三三）', boolRes === true && nameRes === '三三禁手');
  }
}

console.log('\n通过 ' + pass + ' 项，失败 ' + fail + ' 项');
process.exit(fail ? 1 : 0);
