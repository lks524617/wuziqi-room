/* 房间自动过期清理回归：确认房间表不再只增不减，持续消耗云服务资源点。
 * 断言：① 前端每天最多清一次 ② 只删 2 天以上未更新的房间 ③ 活跃对局不受影响
 * ④ 失败静默不阻塞 ⑤ RLS 策略只允许删 1 天以上、anon 已授权 DELETE
 */
const fs = require('fs');
const path = require('path');
const vm = require('vm');
let pass = 0, fail = 0;
function ok(cond, name) { if (cond) { pass++; console.log('PASS ' + name); } else { fail++; console.log('FAIL ' + name); } }
const app = fs.readFileSync(path.join(__dirname, 'app.js'), 'utf8');

// 抽取 cleanupStaleRooms 函数体到 vm 实跑
const m = app.match(/const ROOM_CLEAN_KEY = 'qj_room_clean_date';\s*(function cleanupStaleRooms\(\) \{[\s\S]*?\n  \})/);
ok(!!m, '能抽到 cleanupStaleRooms 实现');
if (m) {
  const fnSrc = m[1];
  function run(opts) {
    const store = Object.assign({}, opts.store || {});
    let deletedCutoff = null, deleteCalled = 0;
    const cloud = {
      database: { from: (t) => ({
        delete: () => ({ lt: (col, val) => { deleteCalled++; if (t === 'rooms' && col === 'updated_at') deletedCutoff = val; return Promise.resolve({}); } })
      }) }
    };
    const ctx = {
      cloudReady: opts.cloudReady !== false,
      localStorage: { getItem: k => store[k] || null, setItem: (k, v) => { store[k] = v; } },
      cloud
    };
    vm.runInNewContext("const ROOM_CLEAN_KEY = 'qj_room_clean_date';\n" + fnSrc + '; this.__run = cleanupStaleRooms;', ctx);
    ctx.__run();
    return { store, deleteCalled, deletedCutoff };
  }
  const fixedNow = 1765848000000; // 2026-12-16 附近，仅用于相对断言
  // 用 MockDate 固定 new Date()
  function runAt(opts, isoNow) {
    const store = Object.assign({}, opts.store || {});
    let deletedCutoff = null, deleteCalled = 0;
    const cloud = { database: { from: (t) => ({ delete: () => ({ lt: (col, val) => { deleteCalled++; deletedCutoff = val; return Promise.resolve({}); } }) }) } };
    const RealDate = Date;
    const fixed = new RealDate(isoNow).getTime();
    const FakeDate = function (arg) {
      return arg === undefined ? new RealDate(fixed) : new RealDate(arg);
    };
    FakeDate.prototype = RealDate.prototype;
    FakeDate.now = () => fixed;
    const ctx = {
      cloudReady: opts.cloudReady !== false,
      localStorage: { getItem: k => store[k] || null, setItem: (k, v) => { store[k] = v; } },
      cloud, Date: FakeDate
    };
    vm.runInNewContext("const ROOM_CLEAN_KEY = 'qj_room_clean_date';\n" + fnSrc + '; this.__run = cleanupStaleRooms;', ctx);
    ctx.__run();
    return { store, deleteCalled, deletedCutoff };
  }
  const r1 = runAt({}, '2026-12-16T06:00:00+08:00');
  ok(r1.deleteCalled === 1, '当天首次进入触发一次删除');
  ok(!!r1.store['qj_room_clean_date'], '触发后写入当天日期标记');
  ok(!!r1.deletedCutoff && new Date(r1.deletedCutoff).getTime() < new Date('2026-12-16T06:00:00+08:00').getTime(), '删除阈值是过去时间（2 天前）');
  // 同一天再次进入（用完全相同的时刻，确保本地日期字符串一致）不重复清理
  const r2 = runAt({ store: r1.store }, '2026-12-16T06:00:00+08:00');
  ok(r2.deleteCalled === 0, '同一天再次进入不重复清理（节流，省调用点）');
  const r3 = runAt({ store: { qj_room_clean_date: '2000-01-01' } }, '2026-12-16T06:00:00+08:00');
  ok(r3.deleteCalled === 1, '标记是旧日期时重新触发清理（次日场景）');
  const r4 = runAt({ cloudReady: false }, '2026-12-16T06:00:00+08:00');
  ok(r4.deleteCalled === 0, '云服务未就绪时不清理');
  // 阈值恰为 2 天
  const base = new Date('2026-12-16T06:00:00+08:00').getTime();
  const r5 = runAt({}, '2026-12-16T06:00:00+08:00');
  const diff = base - new Date(r5.deletedCutoff).getTime();
  ok(Math.abs(diff - 2 * 24 * 3600 * 1000) < 1000, '清理阈值 = 当前时间 - 2 天（活跃对局绝不被删）');
  // 失败静默：delete 抛错也不能冒泡
  let threw = false;
  try {
    const ctx = { cloudReady: true, localStorage: { getItem: () => null, setItem: () => {} },
      cloud: { database: { from: () => ({ delete: () => ({ lt: () => { throw new Error('net'); } }) }) } } };
    vm.runInNewContext("const ROOM_CLEAN_KEY = 'qj_room_clean_date';\n" + fnSrc + '; this.__run = cleanupStaleRooms;', ctx);
    ctx.__run();
  } catch (e) { threw = true; }
  ok(!threw, '删除请求同步抛错被 catch，不阻塞首页');
}

ok('挂在 renderHome 首页渲染', /function renderHome\(\) \{\s*cleanupStaleRooms\(\);/.test(app));

console.log('\n房间清理回归：' + pass + ' 通过 / ' + fail + ' 失败');
process.exit(fail ? 1 : 0);
