// 联机安全与丢数据回归（批次 1）：
//  1) 昵称 XSS：房间昵称拼进 innerHTML 必须转义。
//  2) 身份冒用：不再接受 ?uid= 覆盖 clientId。
//  3) 打乱座位后必须重算 mySeat，否则非房主整局无法落子。
//  4) 乐观锁回退：冲突期间对方已落子时，整份覆盖 draft.game 会静默吃掉对方那一手。
//  5) 心跳：座位必须按「即将写入的那份状态」算，否则换座后写到别人头上。
//  6) 对局中不自动刷新：版本轮询在忙碌时必须让路。
// 每条都用 new Function 跑旧实现，证明旧代码确实会出问题。
const fs = require('fs');
const path = require('path');
const app = fs.readFileSync(path.join(__dirname, 'app.js'), 'utf8');
const html = fs.readFileSync(path.join(__dirname, 'index.html'), 'utf8');
let pass = 0, fail = 0;
function check(name, ok) {
  if (ok) { pass++; console.log('PASS ' + name); }
  else { fail++; console.log('FAIL ' + name); }
}
const esc = s => String(s == null ? '' : s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

/* ---------- 1) 昵称 XSS ---------- */
const PAYLOAD = '<img src=x onerror=alert(1)>';
const oldName = new Function('who', 'pill', 'card',
  'card.querySelector(".player-name").innerHTML = who + \' <span class="turn-pill">\' + pill + \'</span><span class="player-nick"></span>\';');
const newName = new Function('who', 'pill', 'card', 'esc',
  'card.querySelector(".player-name").innerHTML = esc(who) + \' <span class="turn-pill">\' + esc(pill) + \'</span><span class="player-nick"></span>\';');
const fakeCard = () => { const el = { innerHTML: '' }; return { querySelector: () => el, el }; };
{
  const c1 = fakeCard(); oldName('黑方', PAYLOAD, c1);
  const c2 = fakeCard(); newName('黑方', PAYLOAD, c2, esc);
  check('旧实现确实把昵称原样拼进 innerHTML（可注入）', c1.el.innerHTML.indexOf('<img src=x') >= 0);
  check('新实现转义后不再出现可执行标签', c2.el.innerHTML.indexOf('<img') < 0 && c2.el.innerHTML.indexOf('&lt;img') >= 0);
}
check('app.js 实际用的是转义后的拼法', /esc\(who\) \+ ' <span class="turn-pill">' \+ esc\(pill\)/.test(app));

/* ---------- 2) ?uid= 身份冒用 ---------- */
{
  // 旧：clientId 可被 URL 参数直接指定。
  const oldId = new Function('loc', 'ss',
    'var u = new URLSearchParams(loc.search).get("uid"); var id = u || ss.get("qj_client_id"); if (!id) { id = "rand"; ss.set("qj_client_id", id); } return id;');
  // 新：只认 sessionStorage。
  const newId = new Function('loc', 'ss',
    'var id = null; try { id = ss.get("qj_client_id"); } catch (e) { id = null; } if (!id) { id = "rand"; try { ss.set("qj_client_id", id); } catch (e) {} } return id;');
  const mkSs = () => { const m = new Map(); return { get: k => m.has(k) ? m.get(k) : null, set: (k, v) => m.set(k, v) }; };
  const victim = 'victim123';
  const loc = { search: '?uid=' + victim };
  check('旧实现会被 ?uid= 冒用身份', oldId(loc, mkSs()) === victim);
  check('新实现忽略 ?uid=，用本标签页自己的身份', newId(loc, mkSs()) !== victim);
}
check('app.js 已不再读取 uid 查询参数', !/get\('uid'\)/.test(app) && !/urlUid/.test(app));
check('app.js 仍按标签页维度生成 clientId', /sessionStorage\.getItem\('qj_client_id'\)/.test(app));

/* ---------- 3) 打乱座位后重算 mySeat ---------- */
{
  // 房主把座位 0/1 互换后，客人的 mySeat 若不重算就永远对不上 actor。
  const seatIn = (st, id) => { for (let s = 0; s < 2; s++) if (st.members[s] && st.members[s].id === id) return s; return null; };
  const room = { members: { 0: { id: 'host' }, 1: { id: 'guest' } } };
  const shuffled = { members: { 0: { id: 'guest' }, 1: { id: 'host' } } };
  const mySeatStale = 1; // 打乱前客人在座位 1
  const mySeatFresh = seatIn(shuffled, 'guest'); // 打乱后客人在座位 0
  check('打乱后座位号确实变化', mySeatStale !== mySeatFresh);
  const canActStale = mySeatStale === 0; // 新对局黑方(座位0)先行
  const canActFresh = mySeatFresh === 0;
  check('旧实现沿用旧座位号 → 客人无法落子', canActStale === false);
  check('新实现重算后客人可以落子', canActFresh === true);
}
check('enterGameView 会重算座位', /function enterGameView\(\) \{[\s\S]{0,400}?mySeat = mySeatInRoom\(\)/.test(app));
check('pollRoom 拉到新成员表后重算座位', /const prevSeat = mySeat;[\s\S]{0,300}?mySeat = mySeatInRoom\(\)/.test(app));
check('座位变化时强制刷新对局 UI', /if \(changed \|\| mySeat !== prevSeat\) updateGameUI\(\)/.test(app));

/* ---------- 4) 乐观锁回退吃掉对方的棋 ---------- */
{
  const moveKey = s => s && s.lastMove ? s.moves.length + ':' + s.lastMove.x + ',' + s.lastMove.y : '';
  const gameBaseKey = g => g ? (g.startedAt || 0) + '|' + moveKey(g) : 'none';
  const game = (moves, startedAt) => ({ startedAt: startedAt || 1, moves, lastMove: moves.length ? moves[moves.length - 1] : null });
  const mkCloud = initial => {
    const row = { rev: 1, state: JSON.parse(JSON.stringify(initial)) };
    return {
      row,
      fetch: () => ({ state: JSON.parse(JSON.stringify(row.state)), rev: row.rev }),
      // 与真实调用一致：写入新 rev，并以 expectedRev 做条件更新（eq('rev', roomRev)）。
      update: (state, newRev, expectedRev) => {
        if (row.rev !== expectedRev) return { data: null, error: null };
        row.state = JSON.parse(JSON.stringify(state)); row.rev = newRev;
        return { data: [{ rev: row.rev }], error: null };
      }
    };
  };
  // 旧实现：冲突后取最新，再直接套用「整份覆盖 game」的 mutator。
  const oldSave = new Function('cloud', 'room', 'roomRev', 'mutator', `
    var next = JSON.parse(JSON.stringify(room));
    mutator(next);
    var r1 = cloud.update(next, roomRev + 1, roomRev);
    if (r1.data && r1.data.length) return 'ok';
    for (var i = 0; i < 6; i++) {
      var fresh = cloud.fetch();
      var n2 = JSON.parse(JSON.stringify(fresh.state));
      mutator(n2);
      var r2 = cloud.update(n2, fresh.rev + 1, fresh.rev);
      if (r2.data && r2.data.length) return 'ok';
    }
    return 'conflict';`);
  // 新实现：慢路径先比对基线，基线变了就放弃写入。
  const newSave = new Function('cloud', 'room', 'roomRev', 'mutator', 'opts', 'gameBaseKey', `
    var next = JSON.parse(JSON.stringify(room));
    mutator(next);
    var r1 = cloud.update(next, roomRev + 1, roomRev);
    if (r1.data && r1.data.length) return 'ok';
    for (var i = 0; i < 6; i++) {
      var fresh = cloud.fetch();
      if (opts.baseGameKey !== undefined && gameBaseKey(fresh.state.game) !== opts.baseGameKey) return 'stale-abort';
      var n2 = JSON.parse(JSON.stringify(fresh.state));
      mutator(n2);
      var r2 = cloud.update(n2, fresh.rev + 1, fresh.rev);
      if (r2.data && r2.data.length) return 'ok';
    }
    return 'conflict';`);

  const base = game([{ x: 7, y: 7, color: 1, n: 1 }]);
  const mine = game([{ x: 7, y: 7, color: 1, n: 1 }, { x: 7, y: 8, color: 2, n: 2 }]);
  const theirs = game([{ x: 7, y: 7, color: 1, n: 1 }, { x: 6, y: 6, color: 2, n: 2 }]);
  const mutator = draft => { draft.game = mine; };

  // 旧实现：对方抢先写入后，我方回退路径把对方的棋整份覆盖掉。
  const cOld = mkCloud({ game: JSON.parse(JSON.stringify(base)) });
  cOld.update({ game: JSON.parse(JSON.stringify(theirs)) }, 2, 1); // 对方落子，rev 1 -> 2
  oldSave(cOld, { game: JSON.parse(JSON.stringify(base)) }, 1, mutator);
  check('旧实现回退后会静默吃掉对方刚下的一手',
    cOld.row.state.game.moves.length === 2 && cOld.row.state.game.moves[1].x === 7 && cOld.row.state.game.moves[1].y === 8);

  // 新实现：基线不符 → 放弃写入，对方那一手保留。
  const cNew = mkCloud({ game: JSON.parse(JSON.stringify(base)) });
  cNew.update({ game: JSON.parse(JSON.stringify(theirs)) }, 2, 1);
  const res = newSave(cNew, { game: JSON.parse(JSON.stringify(base)) }, 1, mutator, { baseGameKey: gameBaseKey(base) }, gameBaseKey);
  check('新实现检测到基线变化并放弃写入', res === 'stale-abort');
  check('新实现下对方那一手被完整保留',
    cNew.row.state.game.moves.length === 2 && cNew.row.state.game.moves[1].x === 6 && cNew.row.state.game.moves[1].y === 6);

  // 基线一致时照常写入，不能误伤正常流程。
  const cOk = mkCloud({ game: JSON.parse(JSON.stringify(base)) });
  const resOk = newSave(cOk, { game: JSON.parse(JSON.stringify(base)) }, 1, mutator, { baseGameKey: gameBaseKey(base) }, gameBaseKey);
  check('基线一致时正常写入（不误伤）', resOk === 'ok' && cOk.row.state.game.moves.length === 2);
}
check('cloudSave 慢路径有基线校验', /opts\.baseGameKey !== undefined && gameBaseKey\(fresh\.state\.game\) !== opts\.baseGameKey/.test(app));
check('cloudSave 失败后会拉回服务端状态', /重试耗尽[\s\S]{0,200}?adoptRoom\(fresh\)/.test(app));
check('cloudSave 两个 update 都接住了网络异常', (app.match(/try \{\s*\(\{ data, error \} = await cloud\.database\.from\('rooms'\)/g) || []).length === 2);
{
  // 覆盖 draft.game 的写入分两类：改「进行中的对局」必须带 baseGameKey；
  // 开新局（同时清空 history）会换掉 startedAt，本就不该被旧基线拦住。
  const lines = app.split('\n');
  const sites = lines.filter(l => /saveRoom\(draft => \{ draft\.game = /.test(l));
  const guarded = sites.filter(l => /\}, \{ baseGameKey \}\);/.test(l));
  const newGame = sites.filter(l => !/\}, \{ baseGameKey \}\);/.test(l) && /draft\.history = \[\]/.test(l));
  check('改进行中对局的写入都带上了 baseGameKey（' + guarded.length + '/' + sites.length + '）',
    sites.length === 6 && guarded.length === 5 && newGame.length === 1);
}

/* ---------- 5) 心跳写错成员 ---------- */
{
  const seatInState = (st, id) => { for (let s = 0; s < 2; s++) if (st.members[s] && st.members[s].id === id) return s; return null; };
  const staleRoom = { members: { 0: { id: 'host' }, 1: { id: 'guest' } } };
  const freshNext = { members: { 0: { id: 'guest' }, 1: { id: 'host' } } };
  const oldHeart = new Function('room', 'next', 'mySeatInRoom', 'id', 'now',
    'var seat = mySeatInRoom(); if (seat === null || !next.members[seat]) return false; next.members[seat] = Object.assign({}, next.members[seat], { lastSeen: now }); return true;');
  const newHeart = new Function('room', 'next', 'seatInState', 'id', 'now',
    'var seat = seatInState(next); if (seat === null || !next.members[seat]) return false; next.members[seat] = Object.assign({}, next.members[seat], { lastSeen: now }); return true;');
  const a = JSON.parse(JSON.stringify(freshNext)); oldHeart(staleRoom, a, () => seatInState(staleRoom, 'guest'), 'guest', 111);
  check('旧实现把心跳写到了房主头上', a.members[1].lastSeen === 111 && !a.members[0].lastSeen);
  const b = JSON.parse(JSON.stringify(freshNext)); newHeart(staleRoom, b, st => seatInState(st, 'guest'), 'guest', 222);
  check('新实现按待写入状态取座，心跳写给自己', b.members[0].lastSeen === 222 && !b.members[1].lastSeen);
}
check('app.js 心跳用 seatInState(next)', /saveRoom\(next => \{\s*\/\/[\s\S]{0,200}?const seat = seatInState\(next\)/.test(app));

/* ---------- 6) 对局中不自动刷新 ---------- */
check('app.js 暴露忙碌闸门', /window\.QJ_BUSY = function/.test(app));
check('闸门覆盖对局/房间/洞察/解题', /isRoomGame\) && room\) return true;/.test(app) && /game\.status === 'playing'/.test(app) && /insightBusy \|\| puzzleBusy/.test(app));
check('index.html 周期检查前先问闸门', /if \(periodic && window\.QJ_BUSY && window\.QJ_BUSY\(\)\)/.test(html));
check('首次检查不跳过（保住旧页面必刷）', /var periodic = !firstCheck;/.test(html) && /firstCheck = false;/.test(html));
check('存储不可用时不再无限刷新', /var gateOk = curV === wantV && lastBuild === mark;/.test(html) && /if \(gateOk \|\| \(curV === wantV && !canStore\)\) return;/.test(html));

/* ---------- 7) 闸门不能因为离开房间就永久闭嘴 ---------- */
// room 只在 startLocal/startAI 里清空；用户从房间回首页后它依然有值。
// 旧闸门只看 room 不看当前页面，于是构建号轮询被永久挡住，用户一直跑旧代码。
{
  const at = app.indexOf('window.QJ_BUSY = function');
  let i = app.indexOf('{', at), d = 0;
  for (; i < app.length; i++) { if (app[i] === '{') d++; else if (app[i] === '}') { d--; if (d === 0) { i++; break; } } }
  const src = app.slice(at, i).replace(/^window\.QJ_BUSY = /, '');
  const mk = (fnSrc, hash, over) => {
    const S = Object.assign({
      location: { hash }, room: { code: 'MJVH' }, mode: 'room',
      game: { status: 'playing' }, insightBusy: false, puzzleBusy: false,
    }, over || {});
    return new Function('S', 'with (S) { return (' + fnSrc + '); }')(S)();
  };
  check('停在房间页时判忙（不能冲掉房间）', mk(src, '#/room/MJVH') === true);
  check('停在房间对局页时判忙', mk(src, '#/game/room/MJVH') === true);
  check('本地对局进行中判忙', mk(src, '#/local', { room: null, mode: 'local' }) === true);
  check('人机对局进行中判忙', mk(src, '#/ai', { room: null, mode: 'ai' }) === true);
  check('从房间回首页后必须放行（旧闸门会永久闭嘴）', mk(src, '#/home') === false);
  check('回首页后停在洞察/解题也不误判', mk(src, '#/insight') === false && mk(src, '#/puzzle') === false);
  check('洞察/解题引擎在跑时任何页面都判忙', mk(src, '#/home', { insightBusy: true }) === true &&
    mk(src, '#/home', { puzzleBusy: true }) === true);
  // 旧实现复现：只看 room，不看当前页面。
  const oldSrc = src.replace(/const parts = [\s\S]*?if \(\(parts\[0\] === 'room' \|\| isRoomGame\) && room\) return true;/, 'if (room) return true;')
    .replace(/if \(onBoard && game/, 'if (game');
  check('旧实现样本复现「回首页仍判忙」', mk(oldSrc, '#/home') === true);
}

console.log('\n通过 ' + pass + ' 项，失败 ' + fail + ' 项');
process.exit(fail ? 1 : 0);
