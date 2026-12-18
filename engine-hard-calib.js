/* 临时标定 2：按「唯一解 / 复杂局面」衡量各 strength 档的判断力（而不是只看总一选命中率）。
 * 位置：复盘报告第 1 局 第 6–36 手（黑白双方各自待走的局面），复盘参照 = 10 线程 × 6s × YXNBEST 4。
 * 唯一解定义（同 app.js）：不是强制手、且一选胜率领先第二选 ≥ 3 个百分点。 */
const path = require('path');
const dir = path.join(__dirname, 'engine');
const Rapfi = require('./engine/rapfi-multi-simd128.js');
const sleep = ms => new Promise(r => setTimeout(r, ms));

const GAME = ('H8 H9 J10 I9 I10 G10 G9 J8 H10 I11 I8 H7 K7 J6 L7 K8 L9 L10 M7 N7 I7 J7 J5 I4 M8 M9 J12 H5 G4 E10 E8 F11 E12 D10 F9 D9 C8 E11 F8 G8').split(' ')
  .map(s => ({ x: s.charCodeAt(0) - 65, y: parseInt(s.slice(1), 10) - 1 }));

(async () => {
  const buf = [];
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

  function boardCmd(op, moves) {
    let b = op;
    for (let i = 0; i < moves.length; i++) b += ' ' + moves[i].x + ',' + moves[i].y + ',' + ((i % 2 === 0) ? 1 : 2);
    return b + ' DONE';
  }

  async function search(moves, o) {
    send('INFO HASH_SIZE ' + (o.hashMb * 1024));
    send('INFO THREAD_NUM ' + o.threads);
    send('INFO STRENGTH ' + o.strength);
    send('YXHASHCLEAR');
    const start = buf.length;
    send('INFO MAX_NODE 0');
    send('INFO TIMEOUT_TURN ' + o.ms);
    send('INFO TIME_LEFT 6000000');
    if (o.nbest) { send(boardCmd('YXBOARD', moves)); send('YXNBEST ' + o.nbest); }
    else send(boardCmd('BOARD', moves));
    const t0 = Date.now(); let mv = null;
    while (Date.now() - t0 < o.ms + 2500) {
      await sleep(25);
      const seg = buf.slice(start);
      for (let i = seg.length - 1; i >= 0; i--) {
        const m = /^(\d{1,2}),(\d{1,2})$/.exec(seg[i].trim());
        if (m) { mv = { x: +m[1], y: +m[2] }; break; }
      }
      if (mv) break;
    }
    await sleep(50);
    return { lines: buf.slice(start), mv: mv };
  }

  function parseCands(lines) {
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

  const STRENGTHS = [100, 60, 50, 40, 30];
  const rows = [];
  for (let ply = 6; ply <= 36; ply++) {
    const pos = GAME.slice(0, ply - 1);
    const ref = await search(pos, { threads: 10, hashMb: 512, strength: 100, ms: 6000, nbest: 4 });
    const cands = parseCands(ref.lines).filter(c => c.win !== null && c.best);
    if (!cands.length || !ref.mv) { console.log('ply ' + ply + ' no review'); continue; }
    const top = ref.mv;
    const gap = cands.length > 1 ? cands[0].win - cands[1].win : 1;
    const topWin = cands[0].win;
    const unique = gap >= 0.03;
    const row = { ply, top: String.fromCharCode(65 + top.x) + (top.y + 1), topWin: +topWin.toFixed(3), gap: +gap.toFixed(3), unique, hits: {} };
    for (const S of STRENGTHS) {
      const pick = await search(pos, { threads: 2, hashMb: 128, strength: S, ms: 6000, nbest: 0 });
      row.hits[S] = !!(pick.mv && pick.mv.x === top.x && pick.mv.y === top.y);
    }
    rows.push(row);
    console.log('手' + String(ply).padStart(2) + (ply % 2 === 1 ? '黑' : '白') + ' 一选' + row.top + ' w=' + row.topWin + ' gap=' + row.gap + (unique ? ' [唯一/复杂]' : '') +
      '  ' + STRENGTHS.map(S => 's' + S + ':' + (row.hits[S] ? '√' : '×')).join(' '));
  }

  console.log('\n===== 汇总 =====');
  for (const tag of [true, false]) {
    const set = rows.filter(r => r.unique === tag);
    if (!set.length) continue;
    console.log((tag ? '唯一解/复杂局面' : '多解/普通局面') + ' n=' + set.length + '：');
    for (const S of STRENGTHS) {
      const h = set.filter(r => r.hits[S]).length;
      console.log('  strength ' + String(S).padStart(3) + ' 唯一解命中 ' + h + '/' + set.length + ' = ' + Math.round(h / set.length * 100) + '%');
    }
  }
  process.exit(0);
})().catch(e => { console.error('err', e && e.stack || e); process.exit(1); });