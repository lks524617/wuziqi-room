/* 联机轮询降频回归：确认持续扣点的云端调用源已降到低频。
 * 断言：① 后台页 6s ② 等对方落子 800ms ③ 等自己 1200ms ④ 非对局 2000ms
 *       ⑤ 心跳节流 8s 且定时器 8s ⑥ PRESENCE_TTL 45s 留有 5 倍以上余量
 *       ⑦ 复现旧实现：旧频率（350/900/1200/5000）在本测试断言下必然失败
 */
const fs = require('fs');
const path = require('path');
const vm = require('vm');
let pass = 0, fail = 0;
function ok(cond, name) { if (cond) { pass++; console.log('PASS ' + name); } else { fail++; console.log('FAIL ' + name); } }
const app = fs.readFileSync(path.join(__dirname, 'app.js'), 'utf8');

// 抽 pollInterval 函数体到 vm 实跑，逐场景核对返回值
const m = app.match(/function pollInterval\(\) \{[\s\S]*?\n  \}/);
ok(!!m, '能抽到 pollInterval 实现');
function makePoll(src) {
  const ctx = {
    document: { hidden: false },
    mode: 'room',
    game: null,
    $: () => ({ classList: { contains: () => false } }),
    actorOf: () => 1,
    mySeat: 0
  };
  vm.runInNewContext(src + '; this.__poll = pollInterval;', ctx);
  return { ctx, poll: () => ctx.__poll() };
}
if (m) {
  const src = m[0];
  // 后台页
  let h = makePoll(src); h.ctx.document.hidden = true;
  ok(h.poll() === 6000, '后台页轮询 6s（旧值 4s）');
  // 等对方落子：对局中 + 轮到对方
  let o = makePoll(src);
  o.ctx.game = { status: 'playing' }; o.ctx.$ = () => ({ classList: { contains: () => false } }); o.ctx.mySeat = 1; // actor=1, mySeat=1 → 轮到自己
  // 让 actorOf 返回对方座位 0
  o.ctx.actorOf = () => 0; o.ctx.mySeat = 1;
  ok(o.poll() === 800, '对局中等对方落子 800ms（旧值 350ms）');
  // 等自己落子：actor === mySeat
  let s = makePoll(src);
  s.ctx.game = { status: 'playing' }; s.ctx.actorOf = () => 0; s.ctx.mySeat = 0;
  ok(s.poll() === 1200, '等自己落子 1200ms（旧值 900ms）');
  // 非对局房间页
  let i = makePoll(src); i.ctx.game = null;
  ok(i.poll() === 2000, '非对局/房间页 2000ms（旧值 1200ms）');
}

// 心跳节流与定时器
ok(/Date\.now\(\) - last < 8000/.test(app), '心跳节流阈值 8s（旧值 5s）');
ok(/setInterval\(heartbeat, 8000\)/.test(app), '心跳定时器 8s（旧值 5s）');
ok(/setInterval\(refreshPresenceUI, 5000\)/.test(app), '本地在线 UI 刷新保持 5s（不消耗云调用）');

// 安全边界：在线判定 TTL 必须远大于心跳间隔，否则会把活人标离线
const ttlMatch = app.match(/const PRESENCE_TTL = (\d+);/);
ok(!!ttlMatch, '存在 PRESENCE_TTL 在线判定阈值');
if (ttlMatch) {
  const ttl = parseInt(ttlMatch[1], 10);
  ok(ttl === 45000, 'PRESENCE_TTL 仍为 45s（未因降频被误改）');
  ok(ttl >= 8000 * 5, '在线判定阈值 ≥ 心跳间隔 5 倍，降频不会误判离线（45s vs 8s）');
}

// 复现旧 bug：旧实现（350/900/1200/5000）必须被本测试的断言判定为不合格
const OLD_POLL = `function pollInterval() {
  if (document.hidden) return 4000;
  if (mode === 'room' && game && game.status === 'playing' && !$('#view-game').classList.contains('hidden')) {
    const actor = actorOf(game);
    const waitingForOther = mySeat === null || actor !== mySeat;
    return waitingForOther ? 350 : 900;
  }
  return 1200;
}`;
const old = makePoll(OLD_POLL);
let oldFailures = 0;
old.ctx.document.hidden = true; if (old.poll() !== 6000) oldFailures++;
old.ctx.document.hidden = false; old.ctx.game = { status: 'playing' }; old.ctx.actorOf = () => 0; old.ctx.mySeat = 1;
if (old.poll() !== 800) oldFailures++;
old.ctx.actorOf = () => 0; old.ctx.mySeat = 0; if (old.poll() !== 1200) oldFailures++;
old.ctx.game = null; if (old.poll() !== 2000) oldFailures++;
ok(oldFailures === 4, '复现旧实现：旧轮询频率 4 项全不达标（证明测试能抓回归）');

console.log('\n通过 ' + pass + ' 项，失败 ' + fail + ' 项');
process.exit(fail ? 1 : 0);
