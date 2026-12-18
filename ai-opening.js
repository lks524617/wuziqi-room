/* 人机对弈开局策略：根据《漱星阁开局指南》的平衡打数选择开局、交换、N 打与候选点 */
(function (global) {
  'use strict';
  const D = global.OPENING_DATA || { openings: [] };
  const N = 15, B = 1, W = 2;
  const TRANSFORMS = [
    (x, y) => [x, y], (x, y) => [y, 14 - x], (x, y) => [14 - x, 14 - y], (x, y) => [14 - y, x],
    (x, y) => [14 - x, y], (x, y) => [x, 14 - y], (x, y) => [y, x], (x, y) => [14 - y, 14 - x]
  ];
  const RENJU = ['rif', 'yamaguchi', 'sosof8', 'taraguchi10'];

  function plyColor(n) { return n % 2 === 1 ? B : W; }
  function keyOf(pts) {
    return pts.map((p, i) => plyColor(i + 1) + ':' + p[0] + ',' + p[1]).sort().join('|');
  }
  // 建索引：开局前 2/3/4 手在 8 种对称下的规范键
  const index = { 2: new Map(), 3: new Map(), 4: new Map() };
  for (const o of D.openings) {
    for (const k of [2, 3, 4]) {
      const pts = o.moves.slice(0, k);
      if (pts.length < k) continue;
      for (let t = 0; t < 8; t++) {
        const mapped = pts.map(p => TRANSFORMS[t](p[0], p[1]));
        const entry = index[k].get(keyOf(mapped)) || [];
        entry.push({ opening: o, t: t });
        index[k].set(keyOf(mapped), entry);
      }
    }
  }
  function boardKey(board, k) {
    const pts = [];
    for (let i = 0; i < k; i++) {
      let found = null;
      for (let y = 0; y < N && !found; y++) for (let x = 0; x < N; x++) {
        if (board[y * N + x] === plyColor(i + 1)) { found = [x, y]; break; }
      }
      // 按棋盘顺序读取的第 k 手（同色多子时按落子顺序无法还原，用匹配候选兜底）
      if (!found) return null;
      pts.push(found);
    }
    return pts;
  }
  function matchBoard(board, k, hint) {
    // 优先按给定落子顺序（game.moves）匹配；hint 形如 [{x,y,color},...]
    if (hint && hint.length >= k) {
      for (let t = 0; t < 8; t++) {
        const mapped = hint.slice(0, k).map(p => TRANSFORMS[t](p.x, p.y));
        const key = keyOf(mapped.map(p => [p[0], p[1]]));
        const hit = index[k].get(key);
        if (hit && hit.length) return { opening: hit[0].opening, t: hit[0].t };
      }
    }
    const pts = boardKey(board, k);
    if (!pts) return null;
    for (let t = 0; t < 8; t++) {
      const key = keyOf(pts.map(p => TRANSFORMS[t](p[0], p[1])));
      const hit = index[k].get(key);
      if (hit && hit.length) return { opening: hit[0].opening, t: hit[0].t };
    }
    return null;
  }
  function mapPoint(p, t) { return TRANSFORMS[t](p[0], p[1]); }

  // 标准 26 开局按前三手形状定名。数据已按指南原页修正，正常应无错分；
  // 这里只做一致性校验，供测试与排障使用，不再改写显示名称。
  function shapeKey(pts) {
    let best = '';
    for (let t = 0; t < 8; t++) {
      const s = pts.map(p => { const q = TRANSFORMS[t](p[0], p[1]); return q[0] + ',' + q[1]; }).join('|');
      if (!best || s < best) best = s;
    }
    return best;
  }
  const groupPatterns = {};
  D.openings.forEach(o => {
    if (!o.group || (o.moves || []).length < 3) return;
    const k = shapeKey(o.moves.slice(0, 3));
    (groupPatterns[o.group] || (groupPatterns[o.group] = {}))[k] = ((groupPatterns[o.group] || {})[k] || 0) + 1;
  });
  const shapeGroups = {};
  Object.keys(groupPatterns).forEach(g => {
    let top = null, n = 0;
    Object.keys(groupPatterns[g]).forEach(k => { if (groupPatterns[g][k] > n) { n = groupPatterns[g][k]; top = k; } });
    if (top && !shapeGroups[top]) shapeGroups[top] = g;
  });
  function canonicalGroup(o) {
    if (!o || !o.group || (o.moves || []).length < 3) return o ? o.group : '';
    return shapeGroups[shapeKey(o.moves.slice(0, 3))] || o.group;
  }
  // 取出当前局面对应的全部变例（含八种对称）。matchBoard 只取第一条，
  // 而同一个前三手往往对应几十个变例，必须按规则的平衡打数挑，否则会走上黑必胜分支。
  function allMatches(board, k, hint) {
    const out = [];
    if (hint && hint.length >= k) {
      for (let t = 0; t < 8; t++) {
        const mapped = hint.slice(0, k).map(p => TRANSFORMS[t](p.x, p.y));
        const key = keyOf(mapped.map(p => [p[0], p[1]]));
        const hit = index[k].get(key);
        if (hit) for (const e of hit) out.push({ opening: e.opening, t: e.t });
      }
    }
    if (!out.length) {
      const pts = boardKey(board, k);
      if (!pts) return out;
      for (let t = 0; t < 8; t++) {
        const key = keyOf(pts.map(p => TRANSFORMS[t](p[0], p[1])));
        const hit = index[k].get(key);
        if (hit) for (const e of hit) out.push({ opening: e.opening, t: e.t });
      }
    }
    return out;
  }
  function ruleTargetDan(rule) {
    if (rule === 'rif') return 2;
    if (rule === 'taraguchi10') return 10;
    if (rule === 'sosof8') return 8;
    return 0;
  }
  function balanceScore(o, rule) {
    const evals = (o.evals || []).filter(e => e[0] > 0);
    const balanced = evals.filter(e => e[1] === '平衡');
    const target = ruleTargetDan(rule);
    let score = 0;
    if (target && balanced.some(e => e[0] === target)) score += 100;
    else if (balanced.length) score += 40 - Math.min(30, Math.abs(balanced[0][0] - target));
    if ((o.a || []).length >= 2) score += 10;
    const at = evals.find(e => e[0] === target);
    if (at && /黑胜|黑近胜|白近胜|白大优|白胜/.test(at[1])) score -= 30;
    return score;
  }
  function matchBoardPreferred(board, k, hint, rule) {
    const list = allMatches(board, k, hint);
    if (!list.length) return null;
    let best = list[0], bs = balanceScore(list[0].opening, rule);
    for (let i = 1; i < list.length; i++) {
      const s = balanceScore(list[i].opening, rule);
      if (s > bs) { best = list[i]; bs = s; }
    }
    return best;
  }
  // 开局流程中的落子步骤：按指南给出的定式手走，绝不让引擎直接算「最强点」。
  // 引擎算出的最强手会开出黑必胜局，对手一次交换就能拿走大优势。
  function guideMovePoint(G, game, step, rule) {
    const board = game.board, moves = game.moves || [];
    const ply = moves.length + 1;
    if (step.area === 'center') return { x: 7, y: 7 };
    const k = Math.min(4, moves.length);
    if (k < 2) return null;
    const hint = moves.map(m => ({ x: m.x, y: m.y, color: m.color }));
    const m = matchBoardPreferred(board, k, hint, rule);
    if (!m) return null;
    const raw = m.opening.moves[ply - 1];
    if (!raw) return null;
    const p = mapPoint(raw, m.t), x = p[0], y = p[1];
    if (x < 0 || y < 0 || x >= N || y >= N) return null;
    if (board[y * N + x] !== G.E) return null;
    if (typeof step.area === 'number' && (Math.abs(x - 7) > step.area || Math.abs(y - 7) > step.area)) return null;
    const tmp = board.slice(); tmp[y * N + x] = B;
    if (G.forbiddenMove(tmp, x, y)) return null;
    return { x, y };
  }
  function balanceInfo(o) {
    const evals = (o.evals || []).filter(e => e[0] > 0);
    const balanced = evals.filter(e => e[1] === '平衡');
    const maxBalanced = balanced.length ? Math.max(...balanced.map(e => e[0])) : 0;
    const minBalanced = balanced.length ? Math.min(...balanced.map(e => e[0])) : 0;
    const blackWin = evals.some(e => /黑胜|黑近胜/.test(e[1]));
    const whiteWin = evals.some(e => /白近胜|白大优|白有望胜/.test(e[1]));
    const earlyBlack = evals.some(e => e[0] <= 5 && /黑胜|偏黑|黑近胜/.test(e[1]));
    const earlyWhite = evals.some(e => e[0] <= 5 && /白近胜|白大优|偏白/.test(e[1]));
    let favor = 0; // 0 均衡，1 黑优，2 白优
    if (!balanced.length) favor = (blackWin && !whiteWin) ? B : (whiteWin ? W : (earlyBlack ? B : (earlyWhite ? W : 0)));
    else if (earlyBlack && !earlyWhite) favor = B;
    else if (earlyWhite && !earlyBlack) favor = W;
    return { balanced: balanced.length > 0, maxBalanced, minBalanced, favor, evals };
  }
  function pointCount(o) { return (o.a || []).length; }
  function pickOpening(rule, seed) {
    if (!RENJU.includes(rule)) return null;
    const all = D.openings;
    let list;
    if (rule === 'rif') {
      // 五手两打：优先「2 打平衡」的开局
      list = all.filter(o => balanceInfo(o).evals.some(e => e[0] === 2 && e[1] === '平衡'));
      if (!list.length) list = all.filter(o => balanceInfo(o).balanced);
    } else if (rule === 'taraguchi10') {
      // 塔十必须按实际 10 打判断，不能只因为 8/9 打平衡就选。
      // 否则 10 打黑胜的开局会让对方交换后直接拿到大优势。
      const at10 = o => (o.evals || []).find(e => e[0] === 10);
      list = all.filter(o => { const e = at10(o); return e && e[1] === '平衡'; });
      if (!list.length) list = all.filter(o => { const e = at10(o); return e && !/黑胜|黑近胜|白近胜|白大优/.test(e[1]); });
      if (!list.length) list = all.filter(o => balanceInfo(o).evals.some(e => e[0] > 0 && e[0] <= 10 && e[1] === '平衡'));
    } else if (rule === 'sosof8') {
      list = all.filter(o => { const b = balanceInfo(o); return b.balanced && b.maxBalanced <= 8; });
    } else {
      list = all.filter(o => balanceInfo(o).balanced);
    }
    if (!list.length) list = all;
    if (!list.length) return null;
    // 同等条件随机，避免每局同开局；有 a 打点的变例优先
    const best = Math.max(...list.map(pointCount));
    let arr = best > 0 ? list.filter(o => pointCount(o) >= Math.min(best, 2)) : list;
    if (!arr.length) arr = list;
    const s = ((seed || Date.now()) >>> 0) % arr.length;
    return arr[s];
  }
  function numberFor(rule, o, min, maxMin, max) {
    const b = o ? balanceInfo(o) : null;
    let n = b && b.balanced ? b.maxBalanced : 2;
    if (rule === 'sosof8') n = Math.min(n, 8);
    if (rule === 'taraguchi10') n = Math.min(n, 10);
    n = Math.max(min || 1, Math.min(n, max || 30));
    return n;
  }
  function swapByOpening(o, myColor, ruleN) {
    if (!o) return false;
    let favor = 0;
    const atN = ruleN ? (o.evals || []).find(e => e[0] === ruleN) : null;
    if (atN && atN[1] !== '平衡') {
      if (/黑胜|偏黑|黑近胜|黑小优/.test(atN[1])) favor = B;
      else if (/白胜|偏白|白近胜|白小优|白大优/.test(atN[1])) favor = W;
    }
    // 规则规定的打数上平衡，或该打数无记录时，退回整体倾向
    if (!favor) favor = balanceInfo(o).favor;
    if (!favor) return false;
    return (favor === B && myColor === W) || (favor === W && myColor === B);
  }
  function openingLabel(o, rule) {
    if (!o) return '';
    const b = balanceInfo(o);
    const tail = b.balanced ? (b.maxBalanced + ' 打平衡') : '不平衡';
    return o.group + '·' + o.name + ' · ' + tail + (rule === 'yamaguchi' ? ' · 山口' + b.maxBalanced + '打' : '');
  }
  function signature(G, board, x, y) {
    const bb = board.slice(); bb[y * N + x] = B;
    let best = '';
    for (const f of TRANSFORMS) {
      let s = '';
      for (let yy = 0; yy < N; yy++) for (let xx = 0; xx < N; xx++) {
        const [tx, ty] = f(xx, yy), v = bb[ty * N + tx];
        s += v === B ? '1' : v === W ? '2' : '.';
      }
      if (!best || s < best) best = s;
    }
    return best;
  }
  // 只返回指南里真实记载的 a 打点。没有记载时宁可返回空数组，
  // 让调用方交给引擎算点；绝不拿天元周围的随机空点冒充定式候选。
  function guidePoints(G, game, matched, count) {
    const board = game.board, pts = [], sigs = new Set();
    const t = matched ? matched.t : 0;
    const prefer = matched && matched.opening ? (matched.opening.a || []).map(p => mapPoint(p, t)) : [];
    for (const [x, y] of prefer) {
      if (pts.length >= count) break;
      if (x < 0 || y < 0 || x >= N || y >= N) continue;
      if (board[y * N + x] !== G.E) continue;
      const tmp = board.slice(); tmp[y * N + x] = B;
      if (G.forbiddenMove(tmp, x, y)) continue;
      const sig = signature(G, board, x, y);
      if (sigs.has(sig)) continue;
      sigs.add(sig); pts.push({ x, y });
    }
    return pts;
  }
  function candidatePoints(G, game, step, matched, count) {
    const pts = guidePoints(G, game, matched, count);
    if (pts.length >= count) return pts;
    // 仅供没有引擎兜底的老路径使用；正式人机对弈会先调用 guidePoints。
    const board = game.board, sigs = new Set(pts.map(p => signature(G, board, p.x, p.y)));
    const add = (x, y) => {
      if (x < 0 || y < 0 || x >= N || y >= N) return false;
      if (board[y * N + x] !== G.E) return false;
      const tmp = board.slice(); tmp[y * N + x] = B;
      if (G.forbiddenMove(tmp, x, y)) return false;
      const sig = signature(G, board, x, y);
      if (sigs.has(sig)) return false;
      sigs.add(sig); pts.push({ x, y }); return true;
    };
    const seeds = [];
    for (let r = 1; r <= 4 && seeds.length < 200; r++) {
      for (let dy = -r; dy <= r; dy++) for (let dx = -r; dx <= r; dx++) {
        if (Math.max(Math.abs(dx), Math.abs(dy)) !== r) continue;
        seeds.push([7 + dx, 7 + dy]);
      }
    }
    for (const [x, y] of seeds) { if (pts.length >= count) break; add(x, y); }
    return pts;
  }
  function threat(G, board, x, y) {
    const DIRS = [[1, 0], [0, 1], [1, 1], [1, -1]];
    let score = 0;
    for (const [dx, dy] of DIRS) {
      let n = 1, open = 0;
      for (const s of [1, -1]) {
        for (let k = 1; k < 6; k++) {
          const px = x + dx * k * s, py = y + dy * k * s;
          if (px < 0 || py < 0 || px >= N || py >= N || board[py * N + px] !== B) break;
          n++;
        }
        const ex = x + dx * 6 * s, ey = y + dy * 6 * s;
        if (ex >= 0 && ey >= 0 && ex < N && ey < N && board[ey * N + ex] === 0) open++;
      }
      if (n >= 4) score += 40; else if (n === 3 && open === 2) score += 12; else if (n === 3) score += 5; else if (n === 2 && open === 2) score += 3;
    }
    return score - Math.abs(x - 7) - Math.abs(y - 7);
  }
  function pickCandidate(G, game, matched) {
    const list = game.candidates || [];
    if (!list.length) return null;
    const strong = matched && matched.opening ? new Set((matched.opening.a || []).map(p => mapPoint(p, matched.t).join(','))) : new Set();
    const weak = list.filter(p => !strong.has(p.x + ',' + p.y));
    const pool = weak.length ? weak : list;
    let best = pool[0], bestScore = Infinity;
    for (const p of pool) {
      const s = threat(G, game.board, p.x, p.y);
      if (s < bestScore) { bestScore = s; best = p; }
    }
    return best;
  }

  global.AIOpening = {
    RENJU, pickOpening, matchBoard, matchBoardPreferred, mapPoint, balanceInfo, numberFor, swapByOpening,
    canonicalGroup, openingLabel, guidePoints, guideMovePoint, candidatePoints, pickCandidate, pointCount, pointSignature: signature
  };
})(window);
