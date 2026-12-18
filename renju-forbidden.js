/* 连珠禁手判定 —— Wenzhe Lu《ForbiddenPointFinder》完整 JS 移植
 * 原版：ForbiddenPointFinder.cpp / .h（RENJU 模式，15 路棋盘）
 * 逐函数移植 IsFive / IsOverline / IsFour / IsOpenFour / IsOpenThree /
 * IsDoubleFour / IsDoubleThree / isForbidden，语义与原版一致。
 *
 * 唯一适配：原版针对「空点」探测（内部临时落子再恢复），而本站契约
 * forbiddenMove(b,x,y) 调用时 (x,y) 已落黑子 —— 适配层先把落点清空，
 * 再交给移植逻辑判定，返回禁手名或 null。
 *
 * 额外加固：真假活三递归加 seen 防环（原版无防环）。合法局面下不会触发，
 * 仅在病态多重构型上避免无限递归，不改变正确局面的判定结果。
 */
(function (global) {
  'use strict';

  const N = 15;
  const EMPTY = 0, BLACK = 1, WHITE = 2, WALL = 3;
  const DIRS = [[1, 0], [0, 1], [1, 1], [1, -1]]; // 对应原版 nDir 1..4

  // 内部棋盘：带一圈边界墙的 (N+2)x(N+2) 一维数组，逻辑 (x,y) → (y+1)*SZ+(x+1)
  const SZ = N + 2;
  const idx = (x, y) => (y + 1) * SZ + (x + 1);

  // 单例棋盘，避免每次调用重新分配；JS 单线程 + 本模块内无并发递归调用，安全。
  const cb = new Array(SZ * SZ).fill(EMPTY);
  function initWalls() {
    for (let i = -1; i <= N; i++) {
      cb[idx(i, -1)] = WALL; cb[idx(i, N)] = WALL;
      cb[idx(-1, i)] = WALL; cb[idx(N, i)] = WALL;
    }
  }
  initWalls();

  const cell = (x, y) => cb[idx(x, y)];
  function setStone(x, y, c) { cb[idx(x, y)] = c; }
  function loadFromBoard(b) {
    for (let y = 0; y < N; y++) {
      for (let x = 0; x < N; x++) cb[idx(x, y)] = b[y * N + x] || EMPTY;
    }
  }
  const inRange = (x, y) => x >= 0 && x < N && y >= 0 && y < N;

  // 单方向含落点的连续同色长度（原版各 IsFive 的方向扫描等价写法）
  function dirCount(x, y, dx, dy, color) {
    let n = 1;
    for (let k = 1; cell(x + dx * k, y + dy * k) === color; k++) n++;
    for (let k = 1; cell(x - dx * k, y - dy * k) === color; k++) n++;
    return n;
  }

  // 原版 IsFive(x,y,nColor)：四方向，黑恰好 5、白 >=5。要求空点，临时落子。
  function isFive(x, y, nColor) {
    if (cell(x, y) !== EMPTY) return false;
    setStone(x, y, nColor);
    let ok = false;
    for (let d = 0; d < 4; d++) {
      const [dx, dy] = DIRS[d];
      const n = dirCount(x, y, dx, dy, nColor);
      if (nColor === BLACK ? n === 5 : n >= 5) { ok = true; break; }
    }
    setStone(x, y, EMPTY);
    return ok;
  }

  // 原版 IsFive(x,y,nColor,nDir)：单方向恰好 5。要求空点，临时落子。
  function isFiveDir(x, y, nColor, nDir) {
    if (cell(x, y) !== EMPTY) return false;
    let c;
    if (nColor === BLACK) c = BLACK;
    else if (nColor === WHITE) c = WHITE;
    else return false;
    setStone(x, y, c);
    const [dx, dy] = DIRS[nDir - 1];
    const n = dirCount(x, y, dx, dy, c);
    setStone(x, y, EMPTY);
    return n === 5;
  }

  // 原版 IsOverline(x,y)：黑长连。任一方向恰好 5 立即否（五优先）；否则有 >=6 即长连。
  function isOverline(x, y) {
    if (cell(x, y) !== EMPTY) return false;
    setStone(x, y, BLACK);
    let over = false;
    for (let d = 0; d < 4; d++) {
      const [dx, dy] = DIRS[d];
      const n = dirCount(x, y, dx, dy, BLACK);
      if (n === 5) { setStone(x, y, EMPTY); return false; }
      if (n >= 6) over = true;
    }
    setStone(x, y, EMPTY);
    return over;
  }

  // 原版 IsFour(x,y,nColor,nDir)：某方向两端有空点能补成五（冲四/活四之一）。
  function isFour(x, y, nColor, nDir) {
    if (cell(x, y) !== EMPTY) return false;
    if (isFive(x, y, nColor)) return false;
    if (nColor === BLACK && isOverline(x, y)) return false;
    const [dx, dy] = DIRS[nDir - 1], c = nColor;
    setStone(x, y, c);
    for (const s of [-1, 1]) {
      let px = x + s * dx, py = y + s * dy;
      while (inRange(px, py)) {
        const v = cell(px, py);
        if (v === c) { px += s * dx; py += s * dy; continue; }
        if (v === EMPTY && isFiveDir(px, py, BLACK, nDir)) {
          setStone(x, y, EMPTY);
          return true;
        }
        break;
      }
    }
    setStone(x, y, EMPTY);
    return false;
  }

  // 原版 IsOpenFour(x,y,nColor,nDir)：活四。两端都能成五；返回 0/1/2。
  // 1 = 连四（nLine==4），2 = 跳四。
  function isOpenFour(x, y, nColor, nDir) {
    if (cell(x, y) !== EMPTY) return 0;
    if (isFive(x, y, nColor)) return 0;
    if (nColor === BLACK && isOverline(x, y)) return 0;
    const [dx, dy] = DIRS[nDir - 1], c = nColor;
    setStone(x, y, c);
    let nLine = 1;
    // 负方向：原版 while(i>=0)，允许走到边界墙（cell 返回 WALL → 否）
    {
      let px = x - dx, py = y - dy;
      for (;;) {
        const v = cell(px, py);
        if (v === c) { nLine++; px -= dx; py -= dy; continue; }
        if (v === EMPTY && !isFiveDir(px, py, BLACK, nDir)) {
          setStone(x, y, EMPTY); return 0;
        }
        if (v !== EMPTY) { setStone(x, y, EMPTY); return 0; }
        break;
      }
    }
    // 正方向：原版 while(i<16)，逻辑 px<N
    {
      let px = x + dx, py = y + dy;
      while (inRange(px, py)) {
        const v = cell(px, py);
        if (v === c) { nLine++; px += dx; py += dy; continue; }
        if (v === EMPTY && isFiveDir(px, py, BLACK, nDir)) {
          setStone(x, y, EMPTY);
          return nLine === 4 ? 1 : 2;
        }
        break;
      }
    }
    setStone(x, y, EMPTY);
    return 0;
  }

  // 原版 IsDoubleFour(x,y)：四方向累计四，活四(2)记两条、冲四记一条，>=2 判四四。
  function isDoubleFour(x, y) {
    if (cell(x, y) !== EMPTY) return false;
    if (isFive(x, y, BLACK)) return false;
    let nFour = 0;
    for (let d = 1; d <= 4; d++) {
      const of = isOpenFour(x, y, BLACK, d);
      if (of === 2) nFour += 2;
      else if (isFour(x, y, BLACK, d)) nFour++;
    }
    return nFour >= 2;
  }

  function isDoubleThree(x, y, seen) {
    if (cell(x, y) !== EMPTY) return false;
    if (isFive(x, y, BLACK)) return false;
    let nThree = 0;
    for (let d = 1; d <= 4; d++) {
      if (isOpenThree(x, y, BLACK, d, seen)) nThree++;
    }
    return nThree >= 2;
  }

  // 原版 IsOpenThree(x,y,nColor,nDir)：活三 = 延伸点能成活四(==1)，
  // 且该延伸点本身不构成四四/三三（真假活三核心）。递归链用 seen 防环。
  function isOpenThree(x, y, nColor, nDir, seen) {
    seen = seen || new Set();
    if (isFive(x, y, nColor)) return false;
    if (nColor === BLACK && isOverline(x, y)) return false;
    const [dx, dy] = DIRS[nDir - 1], c = nColor;
    setStone(x, y, c);
    for (const s of [-1, 1]) {
      let px = x + s * dx, py = y + s * dy;
      while (inRange(px, py)) {
        const v = cell(px, py);
        if (v === c) { px += s * dx; py += s * dy; continue; }
        if (v === EMPTY) {
          const key = px + ',' + py;
          if (!seen.has(key)) {
            seen.add(key);
            const ok = isOpenFour(px, py, nColor, nDir) === 1 &&
              !isDoubleFour(px, py) && !isDoubleThree(px, py, seen);
            seen.delete(key);
            if (ok) { setStone(x, y, EMPTY); return true; }
          }
        }
        break;
      }
    }
    setStone(x, y, EMPTY);
    return false;
  }

  // 原版 isForbiddenNoNearbyCheck：三三 || 四四 || 长连
  function isForbiddenNoNearbyCheck(x, y, seen) {
    return isDoubleThree(x, y, seen) || isDoubleFour(x, y) || isOverline(x, y);
  }

  // 原版 nearbyBlack 剪枝：周围（≤2 距离）黑子不足 2 个必无禁手。
  function nearbyBlackCount(x, y) {
    let n = 0;
    for (let dy = -2; dy <= 2; dy++) {
      for (let dx = -2; dx <= 2; dx++) {
        if (!dx && !dy) continue;
        if (cell(x + dx, y + dy) === BLACK) n++;
      }
    }
    return n;
  }

  // 原版 isForbidden(x,y)：bool 判定（针对空点）
  function isForbidden(x, y) {
    if (cell(x, y) !== EMPTY) return false;
    if (nearbyBlackCount(x, y) < 2) return false;
    return isForbiddenNoNearbyCheck(x, y, new Set());
  }

  /* ---- 站点适配层 ----
   * b 为一维 15x15 棋盘；(x,y) 调用时已落黑子。
   * 返回 '长连禁手' / '四四禁手' / '三三禁手' / null。
   * 顺序：五连优先 → 长连 → 四四 → 三三，与原版 bool 判定语义一致
   * （成五/长连时三三、四四判定内部自动失效）。
   */
  function forbiddenMove(b, x, y) {
    loadFromBoard(b);
    // 原版各判定要求目标点为空、内部临时落子；本站已落子，先清空。
    setStone(x, y, EMPTY);
    if (isFive(x, y, BLACK)) return null; // 五优先
    if (nearbyBlackCount(x, y) < 2) return null; // 剪枝
    if (isOverline(x, y)) return '长连禁手';
    if (isDoubleFour(x, y)) return '四四禁手';
    if (isDoubleThree(x, y, new Set())) return '三三禁手';
    return null;
  }

  const API = {
    N, EMPTY, BLACK, WHITE, WALL,
    isFive, isFiveDir, isOverline, isFour, isOpenFour,
    isDoubleFour, isDoubleThree, isOpenThree,
    isForbidden, isForbiddenNoNearbyCheck, nearbyBlackCount,
    forbiddenMove,
    // 以下为测试保真验证用（驱动原版函数、读取内部棋盘），产品逻辑不依赖。
    loadFromBoard, setStone, cell
  };
  if (typeof module !== 'undefined' && module.exports) module.exports = API;
  global.QJ_FORBIDDEN = API;
})(typeof window !== 'undefined' ? window : globalThis);
