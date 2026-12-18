/* 洞察 worker 消息去重回归（v31 根因）：
   真实 Worker 里 self.onmessage 与 addEventListener('message') 是同一目标上的
   两个监听器，同一条消息会各触发一次（同一个 MessageEvent 实例）。不去重时
   每条 scan 会被执行两遍，两轮并发搜索共用一个引擎——第二轮拿不到 WINRATE，
   产出的空壳行会把刚算出的胜率覆盖掉，用户看到「胜率出来一秒就消失」。

   本测试在 vm 沙箱里复现「同一事件对象投递给两个监听器」与「同一 token 重复投递」，
   断言这两种情况都只处理一次。 */
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const src = fs.readFileSync(path.join(__dirname, 'insight-worker.js'), 'utf8');

let pass = 0, fail = 0;
function check(name, cond, detail) {
  if (cond) { pass++; console.log('PASS ' + name); }
  else { fail++; console.log('FAIL ' + name + (detail ? ' — ' + detail : '')); }
}

(async () => {
  const msgs = [];
  const listeners = [];
  const selfObj = {
    name: '',
    location: { href: 'https://example.test/' },
    navigator: { hardwareConcurrency: 1 },
    crossOriginIsolated: false,
    postMessage: m => msgs.push(m),
    addEventListener: (type, fn) => { if (type === 'message') listeners.push(fn); },
    importScripts: () => {},
    __QJ_ENGINE_BASE__: 'https://example.test/engine/',
    __QJ_SHARECODE__: ''
  };
  const sandbox = {
    self: selfObj,
    setInterval, clearInterval, setTimeout, clearTimeout,
    Date, Math, JSON, Promise, Error, console,
    URL, URLSearchParams, Int8Array, Uint8Array, SharedArrayBuffer,
    isFinite, parseFloat, parseInt, RegExp, WeakSet
  };
  vm.createContext(sandbox);
  vm.runInContext(src, sandbox);

  check('业务命令注册了 addEventListener 监听', listeners.length === 1, 'listeners=' + listeners.length);
  check('同时保留 self.onmessage 入口（测试/旧环境调用）', typeof selfObj.onmessage === 'function');

  // 未 boot 时 scan 会立刻回一条 scanfail，用它观察「处理了几次」。
  function dispatchBoth(event) {
    // 真实 Worker 事件分发：同一个 MessageEvent 依次交给两个监听器
    listeners.forEach(fn => fn(event));
    selfObj.onmessage(event);
  }
  function scanfails(token) {
    return msgs.filter(m => m.evt === 'scanfail' && m.token === token).length;
  }

  console.log('\n=== 同一事件对象被两个监听器各投递一次 ===');
  msgs.length = 0;
  dispatchBoth({ data: { cmd: 'scan', token: 101, moves: [], startPly: 1 } });
  await new Promise(r => setTimeout(r, 0));
  check('同一 MessageEvent 只处理一次', scanfails(101) === 1, 'scanfail=' + scanfails(101));

  console.log('\n=== 同一 token 被重复投递（两个不同事件对象） ===');
  msgs.length = 0;
  selfObj.onmessage({ data: { cmd: 'scan', token: 102, moves: [], startPly: 1 } });
  selfObj.onmessage({ data: { cmd: 'scan', token: 102, moves: [], startPly: 1 } });
  await new Promise(r => setTimeout(r, 0));
  check('同一轮扫描不会并发执行两遍', scanfails(102) === 1, 'scanfail=' + scanfails(102));

  console.log('\n=== 断点续算：新 token 必须能正常开跑 ===');
  msgs.length = 0;
  selfObj.onmessage({ data: { cmd: 'scan', token: 103, moves: [], startPly: 1 } });
  await new Promise(r => setTimeout(r, 0));
  check('新 token 未被去重键误拦', scanfails(103) === 1, 'scanfail=' + scanfails(103));

  console.log('\n=== halt 后立即用同 token 重跑 ===');
  msgs.length = 0;
  selfObj.onmessage({ data: { cmd: 'halt' } });
  await new Promise(r => setTimeout(r, 0));
  selfObj.onmessage({ data: { cmd: 'scan', token: 103, moves: [], startPly: 1 } });
  await new Promise(r => setTimeout(r, 0));
  check('halt 清空了去重键，允许同 token 重跑', scanfails(103) === 1, 'scanfail=' + scanfails(103));

  console.log('\n通过 ' + pass + ' 项，失败 ' + fail + ' 项');
  process.exit(fail ? 1 : 0);
})();
