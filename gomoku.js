/* 五子棋规则引擎：棋盘、八种规则、禁手判定、胜负判定 */
(function (global) {
  'use strict';
  // 禁手判定委托给独立移植模块（Wenzhe Lu《ForbiddenPointFinder》完整 JS 移植）。
  // 浏览器：renju-forbidden.js 先于本文件加载，挂在 window.QJ_FORBIDDEN；
  // Node 测试：动态 require。对外契约（forbiddenMove(b,x,y)，落点已放黑子）不变。
  const FF = (typeof global.QJ_FORBIDDEN !== 'undefined' && global.QJ_FORBIDDEN)
    ? global.QJ_FORBIDDEN
    : (typeof require === 'function' ? require('./renju-forbidden.js') : null);
  if (!FF) throw new Error('禁手判定模块 renju-forbidden.js 未加载');
  const N = 15, E = 0, B = 1, W = 2;
  const DIRS = [[1, 0], [0, 1], [1, 1], [1, -1]];
  // 主流畅棋谱坐标 A1–O15：15 列含 I（与复盘棋谱解析器保持一致）
  const LETTERS = 'ABCDEFGHIJKLMNO';

  const RULES = [
    { key: 'freestyle', name: '无禁手', group: 'free', icon: '●', tag: '经典', short: '最经典的自由规则，先连成五子者获胜，长连也算胜。',
      detail: ['双方轮流落子，黑方先手。', '任意一方在横、竖、斜方向先形成连续五个（或以上）棋子即获胜。', '无禁手限制，适合休闲对局。'] },
    { key: 'forbidden', name: '简单有禁手', group: 'free', icon: '禁', tag: '禁手', short: '无开局限制，黑方从第一手起受三三、四四、长连禁手约束，黑方恰好五连才算胜。',
      detail: ['双方轮流落子，黑方先手，没有天元、交换、打点等开局限制。', '黑方不得落出三三、四四、长连；触犯禁手则该手无效，必须另选落点。', '黑方必须恰好五连获胜；白方五连或长连均获胜。', '禁手与五连同时出现时，以五连为准，不算禁手。'] },
    { key: 'oneswap', name: '一手交换', group: 'free', icon: '⇄', tag: '娱乐', short: '黑 1 落子后，后手可选择执黑或执白，平衡先手优势。',
      detail: ['先手落下黑 1（应走边二线平衡点，如 F2 / G2 / H2；下天元或四线以上强点会被后手交换走黑棋）。', '后手选择执黑或执白：若选择执黑，则由先手落下白 2；若选择执白，则由后手落下白 2。', '之后双方轮流落子，长连算胜。'] },
    { key: 'swap2', name: 'Swap2 长连不胜', group: 'free', icon: '2', tag: '国际', short: '先手摆黑 1 白 2 黑 3，后手三选一；恰好五连才算胜。',
      detail: ['先手摆放黑 1、白 2、黑 3。', '后手三选一：①执白并落白 4；②执黑，由对方落白 4；③落白 4 黑 5，由先手选择执黑或执白。', '此后双方轮流落子。无论黑白，长连不算胜，必须恰好五连。'] },
    { key: 'rif', name: 'RIF 规则', group: 'renju', icon: 'R', tag: '经典规则', short: '前三手定位，后手交换，白 4 后黑方 2 打，黑方有禁手。',
      detail: ['先手落黑 1（天元）、白 2（天元 3×3 内）、黑 3（天元 5×5 内）。', '后手决定是否交换；随后由执白方在任意空点落白 4。', '执黑方给出 2 个第 5 手候选点：不得对称等价、不得是黑方禁手；白方选择其一。', '白方紧接着落第 6 手，此后黑方受三三、四四、长连禁手限制。'] },
    { key: 'yamaguchi', name: '山口规则', group: 'renju', icon: '山', tag: '成人组', short: '先手摆前三手后指定 N 打，后手交换，白 4 后黑方 N 打。',
      detail: ['先手摆出黑 1（天元）、白 2（3×3 内）、黑 3（5×5 内）三手。', '随后由先手指定第 5 手 N 打（N≥1；规则本身不设上限，本站为便于操作限 1–30）。', '后手决定是否交换；随后由执白方在任意空点落白 4。', '执黑方给出 N 个第 5 手候选点：不得对称等价、不得是黑方禁手。', '白方选择其一并落第 6 手，此后黑方有禁手。'] },
    { key: 'sosof8', name: '索索夫 8 规则', group: 'renju', icon: '8', tag: '国际赛事', short: '两次交换，白 4 时指定 N 打（1–8），黑方有禁手。',
      detail: ['先手落黑 1（天元）、白 2（3×3 内）、黑 3（5×5 内）。', '后手决定是否交换；随后白方落白 4，并指定第 5 手 N 打（1≤N≤8）。', '黑方再决定是否交换。', '执黑方给出 N 个不等价、非禁手的候选点，白方选择其一并落第 6 手。'] },
    { key: 'taraguchi10', name: '塔拉山口 10', group: 'renju', icon: '10', tag: '国际赛事', short: '逐手交换，白 4 后黑方选山口 10 打或塔拉规则。',
      detail: ['黑 1 落天元 → 后手可交换 → 白 2 落 3×3 内 → 黑方可交换 → 黑 3 落 5×5 内 → 白方可交换 → 白 4 落 7×7 内。', '黑方二选一：①山口 10：给出 10 个不等价、非禁手的候选点，白方选其一下黑 5，此后不再交换；②塔拉：黑方可交换，再落黑 5（9×9 内），白方可交换，随后白方落第 6 手。', '此后轮流落子，黑方有禁手。'] }
  ];
  const RULE_MAP = Object.fromEntries(RULES.map(r => [r.key, r]));

  const at = (b, x, y) => (x < 0 || y < 0 || x >= N || y >= N ? -1 : b[y * N + x]);
  const put = (b, x, y, v) => { b[y * N + x] = v; };
  const inBoard = (x, y) => x >= 0 && y >= 0 && x < N && y < N;
  const other = c => c === B ? W : B;
  const clone = s => JSON.parse(JSON.stringify(s));
  const coord = (x, y) => LETTERS[x] + (N - y);

  function buildFlow(rule) {
    if (rule === 'freestyle') return [];
    if (rule === 'oneswap') return [
      { t: 'move', color: B, label: '黑 1 · 任意落子' },
      { t: 'chooseColor', byRole: 'second', label: '后手选择执黑 / 执白' },
      { t: 'move', color: W, label: '白 2' }
    ];
    if (rule === 'swap2') return [
      { t: 'move', color: B, actorByRole: 'first', label: '黑 1' }, { t: 'move', color: W, actorByRole: 'first', label: '白 2' }, { t: 'move', color: B, actorByRole: 'first', label: '黑 3' },
      { t: 'chooseOption', byRole: 'second', options: ['takeBlack', 'takeWhite', 'placeTwo'], label: '后手选择继续方式' }
    ];
    if (rule === 'rif') return [
      { t: 'move', color: B, actorByRole: 'first', area: 'center', label: '黑 1 · 天元' },
      { t: 'move', color: W, actorByRole: 'first', area: 1, label: '白 2 · 天元 3×3 内' },
      { t: 'move', color: B, actorByRole: 'first', area: 2, label: '黑 3 · 天元 5×5 内' },
      { t: 'swap', byRole: 'second', label: '后手是否交换' },
      { t: 'move', color: W, label: '白 4 · 任意落子' },
      { t: 'candidates', byColor: B, count: 2, label: '黑方给出第 5 手 2 个候选（不可对称）' },
      { t: 'pick', byColor: W, label: '白方选择黑 5 落点，随后落第 6 手' }
    ];
    if (rule === 'yamaguchi') return [
      { t: 'move', color: B, actorByRole: 'first', area: 'center', label: '黑 1 · 天元' },
      { t: 'move', color: W, actorByRole: 'first', area: 1, label: '白 2 · 天元 3×3 内' },
      { t: 'move', color: B, actorByRole: 'first', area: 2, label: '黑 3 · 天元 5×5 内' },
      { t: 'number', byRole: 'first', min: 1, max: 30, label: '先手指定第 5 手 N 打' },
      { t: 'swap', byRole: 'second', label: '后手是否交换' },
      { t: 'move', color: W, label: '白 4 · 任意落子' },
      { t: 'candidates', byColor: B, count: 'n', label: '黑方给出第 5 手候选（不可对称）' },
      { t: 'pick', byColor: W, label: '白方选择黑 5 落点，随后落第 6 手' }
    ];
    if (rule === 'sosof8') return [
      { t: 'move', color: B, actorByRole: 'first', area: 'center', label: '黑 1 · 天元' },
      { t: 'move', color: W, actorByRole: 'first', area: 1, label: '白 2 · 天元 3×3 内' },
      { t: 'move', color: B, actorByRole: 'first', area: 2, label: '黑 3 · 天元 5×5 内' },
      { t: 'swap', byRole: 'second', label: '后手是否交换' },
      { t: 'move', color: W, label: '白 4 · 任意落子' },
      { t: 'number', byColor: W, min: 1, max: 8, label: '白方指定第 5 手 N 打' },
      { t: 'swap', byColor: B, label: '黑方是否交换' },
      { t: 'candidates', byColor: B, count: 'n', label: '黑方给出第 5 手候选（不可对称）' },
      { t: 'pick', byColor: W, label: '白方选择黑 5 落点，随后落第 6 手' }
    ];
    if (rule === 'taraguchi10') return [
      { t: 'move', color: B, area: 'center', label: '黑 1 · 天元' },
      { t: 'swap', byRole: 'second', label: '后手是否交换' },
      { t: 'move', color: W, area: 1, label: '白 2 · 天元 3×3 内' },
      { t: 'swap', byColor: B, label: '黑方是否交换' },
      { t: 'move', color: B, area: 2, label: '黑 3 · 天元 5×5 内' },
      { t: 'swap', byColor: W, label: '白方是否交换' },
      { t: 'move', color: W, area: 3, label: '白 4 · 天元 7×7 内' },
      { t: 'branch', byColor: B, options: ['yamaguchi', 'tarala'], label: '黑方选择后续规则' }
    ];
    return [];
  }

  function createState(rule, options) {
    options = options || {};
    // 计时制式：cumulative 包干制（局时累计 + 步时每步刷新）；increment 加秒制（基础局时 + 每步加秒）
    const timeMode = options.timeMode === 'increment' ? 'increment' : 'cumulative';
    const gameSeconds = options.gameSeconds > 0 ? options.gameSeconds : 600;
    const moveSeconds = options.moveSeconds > 0 ? options.moveSeconds : 0; // 0 = 无限步时
    const incrementSec = options.incrementSec > 0 ? options.incrementSec : 5;
    // 2v2 联棋：4 个座位按 0(黑) → 1(白) → 2(黑) → 3(白) 循环落子，
    // 同队两人交替；计时/禁手仍按颜色（队伍共享）计算。
    const seatCount = options.seatCount === 4 ? 4 : 2;
    const seatColor = seatCount === 4 ? { 0: B, 1: W, 2: B, 3: W } : { 0: B, 1: W };
    const s = {
      rule: rule, board: new Array(N * N).fill(E), moves: [],
      turn: B, flow: buildFlow(rule), flowIndex: 0,
      seatCount: seatCount,
      firstSeat: options.firstSeat || 0, secondSeat: options.secondSeat === undefined ? 1 : options.secondSeat,
      seatColor: seatColor,
      n: 0, candidates: [], winner: 0, winLine: [], status: 'playing',
      timerEnabled: !!options.timerEnabled,
      timeMode: timeMode,
      incrementSec: incrementSec,
      timerSeconds: options.timerSeconds || moveSeconds || 30,
      gameSeconds: gameSeconds,
      moveSeconds: moveSeconds,
      clocks: { 1: gameSeconds, 2: gameSeconds },
      moveClocks: (timeMode === 'cumulative' && moveSeconds > 0) ? { 1: moveSeconds, 2: moveSeconds } : null,
      lastMove: null, forbidden: false
    };
    return s;
  }

  function seatByColor(s, color) {
    // 2 人模式：每种颜色只有一个座位（交换后仍按当前执色定位）。
    // 2v2 模式：同色有两个座位，按该颜色已落子数交替出场，保证队友不连下两手。
    const seats = [];
    for (let k = 0; k < (s.seatCount || 2); k++) if (s.seatColor[k] === color) seats.push(k);
    if (!seats.length) return 0;
    if (seats.length === 1) return seats[0];
    let played = 0;
    for (const m of s.moves) if (m.color === color) played++;
    return seats[played % seats.length];
  }
  function colorBySeat(s, seat) { return s.seatColor[seat]; }
  // 联棋换色：整队一起换（黑队两位同时变白，白队两位同时变黑）。
  function swapTeamColors(s) {
    for (let k = 0; k < (s.seatCount || 2); k++) s.seatColor[k] = other(s.seatColor[k]);
  }
  function setTeamColor(s, seat, color) {
    const current = s.seatColor[seat];
    for (let k = 0; k < (s.seatCount || 2); k++) {
      s.seatColor[k] = s.seatColor[k] === current ? color : other(color);
    }
  }
  // 当前应操作的一方（座位号），开局流程中按步骤指定的角色/颜色决定
  function currentActor(s) {
    const step = currentStep(s);
    if (!step) return seatByColor(s, s.turn);
    if (step.t === 'move') return step.actorByRole ? (step.actorByRole === 'first' ? s.firstSeat : s.secondSeat) : seatByColor(s, step.color);
    return stepChooser(s, step);
  }
  // 一步操作结束后的时钟处理：
  // 包干制——重置下一位行棋方的步时（步时无限时 moveClocks 为 null，直接跳过）；
  // 加秒制——给刚刚完成操作的一方回加固定秒数（无步时概念）。
  function afterMoveClock(s, actedColor) {
    if (!s.timerEnabled) return;
    if (s.timeMode === 'increment') {
      if (actedColor && s.clocks[actedColor] != null) {
        s.clocks[actedColor] = (s.clocks[actedColor] || 0) + (s.incrementSec || 5);
      }
      return;
    }
    if (!s.moveClocks) return; // 无限步时
    const c = colorBySeat(s, currentActor(s));
    s.moveClocks[c] = s.moveSeconds || s.timerSeconds || 30;
  }
  function currentStep(s) { return s.flow[s.flowIndex] || null; }
  function stepChooser(s, step) {
    if (step.byRole) return step.byRole === 'first' ? s.firstSeat : s.secondSeat;
    if (step.byColor) return seatByColor(s, step.byColor);
    return null;
  }
  function areaOK(x, y, area) {
    const cx = 7, cy = 7;
    if (!area) return true;
    if (area === 'center') return x === cx && y === cy;
    return Math.abs(x - cx) <= area && Math.abs(y - cy) <= area;
  }
  function areaName(area) {
    if (!area) return '任意位置';
    if (area === 'center') return '天元';
    return '天元 ' + (area * 2 + 1) + '×' + (area * 2 + 1) + ' 内';
  }

  function countRun(b, x, y, dx, dy, c) {
    let n = 1;
    for (let k = 1; k < N; k++) { if (at(b, x + dx * k, y + dy * k) !== c) break; n++; }
    for (let k = 1; k < N; k++) { if (at(b, x - dx * k, y - dy * k) !== c) break; n++; }
    return n;
  }
  function fiveThrough(b, x, y, c) {
    for (const [dx, dy] of DIRS) {
      for (let k = -4; k <= 0; k++) {
        let ok = true;
        for (let i = 0; i < 5; i++) if (at(b, x + dx * (k + i), y + dy * (k + i)) !== c) { ok = false; break; }
        if (ok) return true;
      }
    }
    return false;
  }
  // 返回落子后可能成五的空点（四）
  function winningPoints(b, x, y, c, dirs) {
    const res = [];
    for (const [dx, dy] of (dirs || DIRS)) {
      for (let k = -4; k <= 4; k++) {
        if (!k) continue;
        const qx = x + dx * k, qy = y + dy * k;
        if (at(b, qx, qy) !== E) continue;
        put(b, qx, qy, c);
        // 黑方补成六连是长连禁手，不算成五点（RIF 的 FIVE 必须是正好五连）。
        const win = c === B
          ? DIRS.some(([ux, uy]) => countRun(b, qx, qy, ux, uy, c) === 5)
          : fiveThrough(b, qx, qy, c);
        put(b, qx, qy, E);
        if (win) res.push(qx + ',' + qy);
      }
    }
    return [...new Set(res)];
  }
  // 统计该子落定后形成的「四」有几条。
  // RIF 定义：FOUR 是一条可补成五的四子 row；STRAIGHT FOUR（活四）虽有两个成五点，
  // 仍只是一条四；DOUBLE-FOUR 要求「多条」四同时在此点相交。
  // 因此不能按成五点个数数四，否则会把单一活四误判为四四禁手。
  function fourRowCount(b, x, y, c) {
    const rows = new Set();
    for (const [dx, dy] of DIRS) {
      for (let k = -4; k <= 0; k++) {
        const stones = [];
        let gap = null, bad = false;
        for (let i = 0; i < 5; i++) {
          const qx = x + dx * (k + i), qy = y + dy * (k + i);
          const v = at(b, qx, qy);
          if (v === c) stones.push(qx + ',' + qy);
          else if (v === E && !gap) gap = { x: qx, y: qy };
          else { bad = true; break; }
        }
        if (bad || !gap || stones.length !== 4) continue;
        if (!stones.includes(x + ',' + y)) continue;
        // 成五点必须补成正好五连；补后变六连不算（黑方长连禁手）。
        put(b, gap.x, gap.y, c);
        let exact = false;
        for (const [ux, uy] of DIRS) {
          if (countRun(b, gap.x, gap.y, ux, uy, c) === 5) { exact = true; break; }
        }
        put(b, gap.x, gap.y, E);
        if (!exact) continue;
        // 同一个活四的两个端点会命中两个窗口，按四子集合去重为一条。
        rows.add(dx + ',' + dy + ':' + stones.sort().join('|'));
      }
    }
    return rows.size;
  }
  // 黑棋禁手：长连、四四、三三。调用时 (x,y) 已放置黑子，返回禁手名或 null。
  // 实现完整移植自 Wenzhe Lu《ForbiddenPointFinder》（见 renju-forbidden.js）：
  // 五连优先；真假活三靠 IsOpenThree→IsDoubleThree 递归判定（带 seen 防环）。
  // 本站契约是「落点已放黑子」，适配层会先清空落点再交给原版语义判定。
  function forbiddenMove(b, x, y) {
    return FF.forbiddenMove(b, x, y);
  }

  function winResult(b, x, y, rule) {
    const c = at(b, x, y);
    const exactOnly = rule === 'swap2' || rule === 'standard' || (rule !== 'freestyle' && rule !== 'oneswap' && c === B);
    for (const [dx, dy] of DIRS) {
      const len = countRun(b, x, y, dx, dy, c);
      if (len < 5) continue;
      if (exactOnly && len !== 5) continue;
      // 从落点向两侧走到头：不能只取 ±4 的窗口，
      // 否则长连且落点靠近连子端点时会漏掉最外侧的子，胜利线画不全。
      const line = [{ x: x, y: y }];
      for (let k = 1; at(b, x + dx * k, y + dy * k) === c; k++) line.push({ x: x + dx * k, y: y + dy * k });
      for (let k = 1; at(b, x - dx * k, y - dy * k) === c; k++) line.unshift({ x: x - dx * k, y: y - dy * k });
      return { color: c, line };
    }
    return null;
  }

  function playMove(state, x, y, actor) {
    if (state.status !== 'playing') return { ok: false, reason: '对局已结束' };
    if (!inBoard(x, y)) return { ok: false, reason: '落点超出棋盘' };
    if (at(state.board, x, y) !== E) return { ok: false, reason: '此处已有棋子' };
    const s = clone(state), step = currentStep(s);
    let color, isPicking = false;
    if (step && step.t === 'move') {
      color = step.color;
      const expected = step.actorByRole ? (step.actorByRole === 'first' ? s.firstSeat : s.secondSeat) : seatByColor(s, color);
      if (actor !== expected) return { ok: false, reason: '尚未轮到你落子' };
      if (!areaOK(x, y, step.area)) return { ok: false, reason: '请落在' + areaName(step.area) };
    } else if (step && step.t === 'pick') {
      color = B; isPicking = true;
      if (actor !== seatByColor(s, W)) return { ok: false, reason: '请由白方选择候选点' };
      if (!s.candidates.some(p => p.x === x && p.y === y)) return { ok: false, reason: '只能选择候选点' };
    } else if (!step) {
      color = s.turn;
      if (actor !== seatByColor(s, color)) return { ok: false, reason: '尚未轮到你落子' };
    } else {
      return { ok: false, reason: '请先完成当前步骤' };
    }

    put(s.board, x, y, color);
    const renjuOpening = s.rule === 'rif' || s.rule === 'yamaguchi' || s.rule === 'sosof8' || s.rule === 'taraguchi10';
    // 简单有禁手没有开局定式，从第一手起即检查黑方禁手；连珠规则仍只在开局流程结束后检查。
    const forbiddenRule = renjuOpening || s.rule === 'forbidden';
    const openingDone = !renjuOpening || (s.flowIndex >= s.flow.length && !currentStep(s));
    if (color === B && openingDone && forbiddenRule) {
      const forbid = forbiddenMove(s.board, x, y);
      if (forbid) return { ok: false, reason: '黑方' + forbid + '，请另选落点' };
    }

    s.lastMove = { x, y, color };
    s.moves.push({ x, y, color, n: s.moves.length + 1, pick: isPicking });
    s.turn = other(color);
    if (step) s.flowIndex++;

    const wr = winResult(s.board, x, y, s.rule);
    if (wr) { s.status = 'finished'; s.winner = wr.color; s.winLine = wr.line; }
    else if (s.moves.length >= N * N) { s.status = 'finished'; s.winner = 3; }
    // 打点步骤落的是黑子，但耗时的是选点的白方，加秒必须记给白方。
    afterMoveClock(s, isPicking ? W : color);
    return { ok: true, state: s, color, win: wr };
  }

  // 该点若由黑方落子是否触发禁手；返回禁手名称或 null
  function blackPointIssue(b, x, y) {
    put(b, x, y, B);
    const bad = forbiddenMove(b, x, y);
    put(b, x, y, E);
    return bad;
  }
  // 把局面按棋盘八种对称变换规范化，用于判断候选点是否等价
  function canonicalBoard(b, x, y) {
    const bb = b.slice(); put(bb, x, y, B);
    const transforms = [
      (a, c) => [a, c], (a, c) => [c, N - 1 - a], (a, c) => [N - 1 - a, N - 1 - c], (a, c) => [N - 1 - c, a],
      (a, c) => [N - 1 - a, c], (a, c) => [a, N - 1 - c], (a, c) => [c, a], (a, c) => [N - 1 - c, N - 1 - a]
    ];
    let best = '';
    for (const f of transforms) {
      let str = '';
      for (let yy = 0; yy < N; yy++) for (let xx = 0; xx < N; xx++) {
        const [tx, ty] = f(xx, yy), v = at(bb, tx, ty);
        str += v === B ? '1' : v === W ? '2' : '.';
      }
      if (!best || str < best) best = str;
    }
    return best;
  }

  function decide(state, actor, payload) {
    const step = currentStep(state);
    if (!step || !['swap', 'chooseColor', 'chooseOption', 'number', 'candidates', 'branch'].includes(step.t)) return { ok: false, reason: '当前无需决策' };
    if (actor !== stepChooser(state, step)) return { ok: false, reason: '尚未轮到你操作' };
    const s = clone(state);
    const actedColor = colorBySeat(s, actor); // 决策方在切换前的执色，用于加秒

    if (step.t === 'swap') {
      if (![true, false].includes(payload.swap)) return { ok: false, reason: '请选择是否交换' };
      if (payload.swap) swapTeamColors(s);
    } else if (step.t === 'chooseColor') {
      if (![B, W].includes(payload.color)) return { ok: false, reason: '请选择执黑或执白' };
      setTeamColor(s, actor, payload.color);
    } else if (step.t === 'chooseOption') {
      const op = payload.option;
      if (!step.options.includes(op)) return { ok: false, reason: '无效选项' };
      let tail = [];
      if (op === 'takeBlack') { setTeamColor(s, actor, B); tail = [{ t: 'move', color: W, label: '白 4' }]; }
      else if (op === 'takeWhite') { setTeamColor(s, actor, W); tail = [{ t: 'move', color: W, label: '白 4' }]; }
      else { setTeamColor(s, actor, W); tail = [{ t: 'move', color: W, actorByRole: 'second', label: '白 4' }, { t: 'move', color: B, actorByRole: 'second', label: '黑 5' }, { t: 'chooseColor', byRole: 'first', label: '先手选择执黑 / 执白' }]; }
      s.flow = s.flow.slice(0, s.flowIndex + 1).concat(tail);
    } else if (step.t === 'number') {
      const v = Number(payload.value);
      if (!Number.isInteger(v) || v < step.min || v > step.max) return { ok: false, reason: '请输入 ' + step.min + '–' + step.max + ' 的整数' };
      s.n = v;
    } else if (step.t === 'candidates') {
      const count = step.count === 'n' ? s.n : step.count;
      const pts = payload.points || [];
      if (!Array.isArray(pts) || pts.length !== count) return { ok: false, reason: '请给出 ' + count + ' 个候选点' };
      if (new Set(pts.map(p => p && p.x + ',' + p.y)).size !== pts.length) return { ok: false, reason: '候选点不能重复' };
      const sigs = new Set();
      for (const p of pts) {
        if (!p || !inBoard(p.x, p.y) || at(s.board, p.x, p.y) !== E) return { ok: false, reason: '候选点必须在空位上' };
        const bad = blackPointIssue(s.board, p.x, p.y);
        if (bad) return { ok: false, reason: coord(p.x, p.y) + ' 是黑方' + bad + '，不能作为第 5 手候选' };
        const sig = canonicalBoard(s.board, p.x, p.y);
        if (sigs.has(sig)) return { ok: false, reason: '候选点之间不能对称等价，请换一个' };
        sigs.add(sig);
      }
      s.candidates = pts.map(p => ({ x: p.x, y: p.y }));
    } else if (step.t === 'branch') {
      const op = payload.option;
      if (!step.options.includes(op)) return { ok: false, reason: '无效选项' };
      let tail;
      if (op === 'yamaguchi') tail = [{ t: 'candidates', byColor: B, count: 10, label: '黑方给出第 5 手 10 个候选（不可对称）' }, { t: 'pick', byColor: W, label: '白方选择黑 5 落点，随后落第 6 手' }];
      else tail = [{ t: 'swap', byColor: B, label: '黑方是否交换' }, { t: 'move', color: B, area: 4, label: '黑 5 · 天元 9×9 内' }, { t: 'swap', byColor: W, label: '白方是否交换' }];
      s.flow = s.flow.slice(0, s.flowIndex + 1).concat(tail);
    }
    s.flowIndex++;
    afterMoveClock(s, actedColor);
    return { ok: true, state: s };
  }

  global.Gomoku = {
    N, E, B, W, RULES, RULE_MAP, createState, clone, coord, other,
    playMove, decide, currentStep, stepChooser, seatByColor, colorBySeat, currentActor, areaName,
    countRun, forbiddenMove, winResult
  };
})(window);
