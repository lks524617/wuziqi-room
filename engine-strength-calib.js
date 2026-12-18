/* 临时标定脚本：用真实多线程 NNUE 引擎，模拟「复盘10秒×10线程」对 AI 各 strength 档的逐手评估，
 * 计算 一选命中率 / L 分布 / 有效 ASL，并用 app.js 的 ratingCore 公式估算等级分。
 * 位置取自用户第一份复盘报告（白方=本站2500 AI）第 8–40 手白方落子前的局面。 */
const path = require('path');
const dir = path.join(__dirname, 'engine');
const Rapfi = require('./engine/rapfi-multi-simd128.js');
const sleep = ms => new Promise(r => setTimeout(r, ms));

const GAME = ('H8 H9 J10 I9 I10 G10 G9 J8 H10 I11 I8 H7 K7 J6 L7 K8 L9 L10 M7 N7 I7 J7 J5 I4 M8 M9 J12 H5 G4 E10 E8 F11 E12 D10 F9 D9 C8 E11 F8 G8').split(' ')
  .map(s => ({ x: s.charCodeAt(0) - 65, y: parseInt(s.slice(1), 10) - 1 }));

function ratingCore(asl, key) {
  let R = Math.round(3200 - 3200 * Math.pow(asl, 0.55));
  const cap = key >= 0.60 ? null : key >= 0.50 ? 3000 : key >= 0.40 ? 2900 : key >= 0.30 ? 2700 : key >= 0.20 ? 2450 : key >= 0.12 ? 2200 : 1950;
  if (cap !== null) R = Math.min(R, cap);
  return Math.max(1000, Math.min(3200, R - 100));
}

(async () => {
  const buf = [];
  let curStart = 0;
  const eng = await Rapfi({
    locateFile: p => path.join(dir, p),
    onReceiveStdout: l => buf.push(String(l)),
    onReceiveStderr: () => {}, print: () => {}, printErr: () => {}
  });
  const send = s => eng.sendCommand(s);
  await sleep(500);
  ['INFO RULE 0', 'INFO SHOW_DETAIL 2', 'INFO SEARCH_TYPE alphabeta', 'INFO PONDERING 0',
   'INFO USEDATABASE 0', 'INFO CAUTION_FACTOR 5', 'START 15'].forEach(send);
  await sleep(300);

  function boardStr(moves, whiteLast) {
    // 交替黑白；whiteLast=true 表示最后一手是白（用于 after 评估）
    let cut = whiteLast ? moves.length : moves.length;
    let b = whiteLast ? 'BOARD' : 'BOARD';
    for (let i = 0; i < cut; i++) b += ' ' + moves[i].x + ',' + moves[i].y + ',' + ((i % 2 === 0) ? 1 : 2);
    return b + ' DONE';
  }

  async function search(moves, o) {
    // o: { threads, hashMb, strength, ms, nbest(0=单PV), yx }
    send('INFO HASH_SIZE ' + (o.hashMb * 1024));
    send('INFO THREAD_NUM ' + o.threads);
    send('INFO STRENGTH ' + o.strength);
    send('YXHASHCLEAR');
    curStart = buf.length;
    send('INFO MAX_NODE 0');
    send('INFO TIMEOUT_TURN ' + o.ms);
    send('INFO TIME_LEFT 6000000');
    if (o.nbest) {
      let b = 'YXBOARD';
      for (let i = 0; i < moves.length; i++) b += ' ' + moves[i].x + ',' + moves[i].y + ',' + ((i % 2 === 0) ? 1 : 2);
      send(b + ' DONE');
      send('YXNBEST ' + o.nbest);
    } else {
      let b = 'BOARD';
      for (let i = 0; i < moves.length; i++) b += ' ' + moves[i].x + ',' + moves[i].y + ',' + ((i % 2 === 0) ? 1 : 2);
      send(b + ' DONE');
    }
    const t0 = Date.now();
    let mv = null;
    while (Date.now() - t0 < o.ms + 2500) {
      await sleep(25);
      const seg = buf.slice(curStart);
      for (let i = seg.length - 1; i >= 0; i--) {
        const m = /^(\d{1,2}),(\d{1,2})$/.exec(seg[i].trim());
        if (m) { mv = { x: +m[1], y: +m[2] }; break; }
      }
      if (mv) break;
    }
    await sleep(60);
    return { lines: buf.slice(curStart), mv: mv, elapsed: Date.now() - t0 };
  }

  function parseCands(lines) {
    // 与 worker parseMultiPV 同口径：按轮次分组，取候选数最多（并列取更晚）的最后一轮
    const groups = []; let group = [], cur = null;
    const closeC = () => { if (cur && cur.win !== null && cur.best) group.push(cur); cur = null; };
    const closeG = () => { closeC(); if (group.length) { groups.push(group); group = []; } };
    for (const l of lines) {
      const h = /^INFO PV (\d+)$/.exec(l);
      if (h) { const idx = +h[1]; if (idx === 0 && group.length) closeG(); cur = { idx, win: null, best: null }; continue; }
      if (l.indexOf('INFO PV DONE') === 0) { closeC(); continue; }
      if (!cur) continue;
      if (l.indexOf('INFO WINRATE ') === 0) { const v = parseFloat(l.slice(13)); if (isFinite(v)) cur.win = Math.max(0, Math.min(1, v)); }
      else if (l.indexOf('INFO BESTLINE ') === 0) { const p = l.slice(13).trim().split(' ')[0].split(','); if (p.length === 2) cur.best = { x: +p[0], y: +p[1] }; }
    }
    closeG();
    if (!groups.length) return [];
    let fin = groups[0];
    for (let g = 1; g < groups.length; g++) if (groups[g].length >= fin.length) fin = groups[g];
    return fin.slice().sort((a, b) => b.win - a.win);
  }

  const plies = [];
  for (let p = 8; p <= 40; p += 2) plies.push(p); // 白方着法（偶数手）
  const STRENGTHS = [100, 70, 50, 40, 30];
  const stats = {};
  STRENGTHS.forEach(S => stats[S] = { hits: 0, n: 0, Ls: [], detail: [] });

  for (const ply of plies) {
    const pos = GAME.slice(0, ply - 1); // 白方待走
    const ref = await search(pos, { threads: 10, hashMb: 512, strength: 100, ms: 8000, nbest: 4 });
    const cands = parseCands(ref.lines).filter(c => c.win !== null && c.best);
    if (!cands.length || !ref.mv) { console.log('ply ' + ply + ' 复盘无结果，跳过'); continue; }
    const bestWin = cands[0].win, bestMv = ref.mv;
    console.log('\n— 第 ' + ply + ' 手（白） 复盘一选 ' + String.fromCharCode(65 + bestMv.x) + (bestMv.y + 1) + ' 胜率(白) ' + bestWin.toFixed(3)
      + ' 候选 ' + cands.map(c => (c.best ? String.fromCharCode(65 + c.best.x) + (c.best.y + 1) + ':' + c.win.toFixed(3) : '?')).join(' '));
    for (const S of STRENGTHS) {
      const pick = await search(pos, { threads: 2, hashMb: 128, strength: S, ms: 6000, nbest: 0 });
      if (!pick.mv) { console.log('  S' + S + ' 无落点'); continue; }
      const pm = pick.mv, cm = pm.x + ',' + pm.y;
      let playedWin = null;
      const c = cands.find(c => c.best.x === pm.x && c.best.y === pm.y);
      if (c) playedWin = c.win;
      else {
        const afterPos = pos.concat([pm]);
        const ev = await search(afterPos, { threads: 10, hashMb: 512, strength: 100, ms: 4000, nbest: 0 });
        const blk = ev.lines;
        // 取最后一个 WINRATE（行棋方=黑）
        let bw = null; for (const l of blk) if (l.indexOf('INFO WINRATE ') === 0) bw = parseFloat(l.slice(13));
        if (bw === null || !isFinite(bw)) { console.log('  S' + S + ' after 无胜率'); continue; }
        playedWin = 1 - Math.max(0, Math.min(1, bw));
      }
      const L = Math.max(0, bestWin - playedWin);
      const hit = (pm.x === bestMv.x && pm.y === bestMv.y) || L <= 0.001;
      const st = stats[S]; st.n++; if (hit) st.hits++; st.Ls.push(L);
      st.detail.push({ ply, mv: String.fromCharCode(65 + pm.x) + (pm.y + 1), hit, L: +L.toFixed(3), ms: pick.elapsed });
      console.log('  strength ' + String(S).padStart(3) + ' → ' + String.fromCharCode(65 + pm.x) + (pm.y + 1) + (hit ? ' [一选]' : ' [偏差]') + ' L=' + L.toFixed(3) + ' (' + pick.elapsed + 'ms)');
    }
  }

  console.log('\n===== 汇总（按 strength）=====');
  for (const S of STRENGTHS) {
    const st = stats[S];
    if (!st.n) continue;
    const hitRate = st.hits / st.n;
    const aslRaw = st.Ls.reduce((a, b) => a + b, 0) / st.n;
    const aslEff = st.Ls.reduce((a, b) => a + Math.max(0, b - 0.04), 0) / st.n;
    const dist = st.Ls.slice().sort((a, b) => a - b);
    console.log('strength ' + String(S).padStart(3) + ': n=' + st.n + ' 一选命中 ' + (hitRate * 100).toFixed(0) + '%  ASL ' + aslRaw.toFixed(3)
      + '  有效ASL(扣0.04) ' + aslEff.toFixed(3) + '  中位L ' + dist[Math.floor(dist.length / 2)].toFixed(3)
      + '  → 估算评级R=' + ratingCore(aslEff, hitRate) + '（仅公式，不含阶段/复杂度/事件修正）');
  }
  process.exit(0);
})().catch(e => { console.error('err', e && e.stack || e); process.exit(1); });