/* 回归：洞察「只落子不分析」的两条隐蔽根因。
 *  1) 托管平台按 sharecode 校验静态资源；worker / 引擎资源请求不带分享码时拿到 HTML 外壳，
 *     worker 直接报「脚本加载失败（无错误详情）」，分析永远停在 0/N。
 *  2) 引擎在 STOP / 时间截止时只输出 INFO PV DONE + BESTLINE，没有独立坐标行；
 *     旧 waitForMove 只认 parseLine()，于是 best=null、L 值全空、逐手一览全是「…」。
 * 本测试验证修复，并用旧实现复现两个 bug。 */
'use strict';
const fs = require('fs');
const assert = require('assert');
const app = fs.readFileSync('app.js', 'utf8');
const worker = fs.readFileSync('insight-worker.js', 'utf8');
let pass = 0, fail = 0;
function ok(name, fn) {
  try { fn(); pass++; console.log('PASS ' + name); }
  catch (e) { fail++; console.error('FAIL ' + name + ' :: ' + e.message); }
}

function extractFn(src, name) {
  const at = src.indexOf('function ' + name + '(');
  if (at < 0) throw new Error('缺函数 ' + name);
  let i = src.indexOf(')', at) + 1, depth = 0, started = false;
  for (; i < src.length; i++) {
    if (src[i] === '{') { depth++; started = true; }
    else if (src[i] === '}') { depth--; if (started && depth === 0) { i++; break; } }
  }
  return src.slice(at, i);
}

ok('worker 创建时透传 sharecode（不再拿到 HTML 外壳）', () => {
  assert(/new URLSearchParams\(location\.search\)\.get\('sharecode'\)/.test(app), 'app.js 未读取 sharecode');
  const at = app.indexOf("var scriptUrl = new URL('insight-worker.js");
  assert(at >= 0, '未找到 worker 脚本 URL 构造');
  const body = app.slice(at, at + 420);
  assert(/shareCode \? '&sharecode='/.test(body), 'worker 脚本 URL 未拼 sharecode');
  assert(app.includes('self.__QJ_SHARECODE__ = '), 'Blob worker 未注入 sharecode');
});

ok('worker 内引擎脚本/权重/子脚本均带 sharecode', () => {
  assert(/function assetUrl\(file\)/.test(worker), '缺 assetUrl');
  assert(/var url = assetUrl\(meta\.file\)/.test(worker), '资产下载未走 assetUrl');
  assert(/importScripts\(assetUrl\(ENGINE_SCRIPT\)\)/.test(worker), '引擎脚本未走 assetUrl');
  assert(/function chooseEngine\(multi\)/.test(worker) && /ENGINE_SCRIPT = ENGINE_MULTI \? 'rapfi-multi-simd128\.js' : 'rapfi-single-simd128\.js'/.test(worker), '未选择对应环境的引擎脚本');
  assert(/locateFile: function \(p\) \{ return assetUrl\(p\); \}/.test(worker), 'wasm/data 定位未走 assetUrl');
  assert(!/importScripts\(dir \+ 'rapfi/.test(worker), '仍存在不带分享码的旧路径');
});

ok('pthread 子线程分支不调用块级作用域外的 assetUrl（回归 assetUrl is not a function）', () => {
  const at = worker.indexOf("if (self.name === 'em-pthread')");
  const end = worker.indexOf('} else {', at);
  const body = worker.slice(at, end);
  assert(!/assetUrl\(/.test(body), '子线程分支仍在调用 else 块内的 assetUrl');
  assert(/new URLSearchParams\(self\.location\.search\)\.get\('sharecode'\)/.test(body), '子线程未透传 sharecode');
  assert(/importScripts\(_eu\.href\)/.test(body), '子线程未内联加载引擎脚本');
  // 旧实现复现：块级函数声明在 if 分支不可见
  const old = "if (t) { fn(); } else { function fn(){} }";
  const runOld = new Function('t', old);
  assert.throws(() => runOld(true), TypeError, '旧结构本应抛 fn is not a function');
});

ok('缓存键含构建号：修bug后旧浅层结果自动失效', () => {
  const at = app.indexOf('function insightCacheFingerprint()');
  const body = app.slice(at, app.indexOf('function loadInsightCache()', at));
  assert(/QJ_BUILD/.test(body), '缓存键未含 QJ_BUILD，旧乱评结果会一直命中');
  const old = "[RATING_PROTOCOL_VERSION, insightRuleKey, budget, profile, threads, hashMb, code].join('|')";
  assert(!old.includes('QJ_BUILD'), '旧实现本应不含构建号');
});

ok('BESTLINE 兜底：无坐标行也能给出一选', () => {
  const src = extractFn(worker, 'completeSearchBest');
  const ctx = {
    currentBlock: () => ({ from: 0, to: 6 }),
    blockInfo: (key) => key === 'BESTLINE' ? '6,8 5,8 5,6' : null,
    lines: ['INFO NODES 100', 'INFO WINRATE 0.7', 'INFO EVAL 42',
            'INFO BESTLINE 6,8 5,8 5,6', 'INFO PV DONE', 'MESSAGE done']
  };
  const fn = new Function('currentBlock', 'blockInfo', 'lines', src + '\nreturn completeSearchBest();');
  const got = fn(ctx.currentBlock, ctx.blockInfo, ctx.lines);
  assert.deepStrictEqual(got, { x: 6, y: 8 }, '未从 BESTLINE 提取首选');
});

ok('旧实现复现 bug：只认独立坐标行时会丢掉一选', () => {
  const lines = ['INFO NODES 100', 'INFO EVAL 42', 'INFO BESTLINE 6,8 5,8', 'INFO PV DONE'];
  const oldParse = l => {
    for (let i = l.length - 1; i >= 0; i--) {
      const m = /^(\d{1,2}),(\d{1,2})$/.exec(l[i].trim());
      if (m) return { x: +m[1], y: +m[2] };
    }
    return null;
  };
  assert.strictEqual(oldParse(lines), null, '旧实现本应拿不到走法');
});

const waitBody = worker.slice(worker.indexOf('function waitForMove('), worker.indexOf('function colorOfPly('));

ok('BESTLINE 只允许超时兜底，不得提前结算（速度失控/乱评回归）', () => {
  assert(/var ready = !!mv && \(!needEval \|\| hasCompleteSearch\(\)\)/.test(waitBody),
    '结算条件未严格要求独立坐标行 + 完整搜索');
  assert(!/ready = true/.test(waitBody), '仍存在提前放行的 synth 分支');
  assert(/expired \? completeSearchBest\(\) : null/.test(waitBody), '超时兜底已丢失');
});

// 可控时钟 + 同步 Promise，验证「浅层 PV DONE 不提前结算、超时才兜底」。
function makeWaitRunner(opts) {
  const timers = { now: 0, seq: 0, jobs: new Map() };
  const clock = { now: () => timers.now };
  function setJob(fn, ms, repeat) {
    const k = ++timers.seq;
    timers.jobs.set(k, { at: timers.now + ms, fn, repeat });
    return k;
  }
  const api = {
    Date: { now: clock.now },
    Promise: function (executor) {
      const self = this; this.done = false;
      executor(v => { self.done = true; self.value = v; });
    },
    setTimeout: (fn, ms) => setJob(fn, ms, 0),
    setInterval: (fn, ms) => setJob(fn, ms, ms),
    clearTimeout: k => timers.jobs.delete(k),
    clearInterval: k => timers.jobs.delete(k),
    cmd: s => { api.cmds.push(s); },
    line: opts.line, complete: opts.complete,
    parseLine: () => api.line || null,
    hasCompleteSearch: () => !!api.complete,
    completeSearchBest: () => ({ x: 6, y: 8 }),
    advance(ms) {
      const target = timers.now + ms;
      for (;;) {
        let pick = null;
        for (const [k, j] of timers.jobs) {
          if (j.at <= target && (!pick || j.at < pick[1].at)) pick = [k, j];
        }
        if (!pick) break;
        const [k, j] = pick;
        timers.now = j.at;
        if (j.repeat) j.at = timers.now + j.repeat; else timers.jobs.delete(k);
        j.fn();
      }
      timers.now = target;
    },
    cmds: []
  };
  const fn = new Function('Date', 'Promise', 'setTimeout', 'setInterval', 'clearTimeout',
    'clearInterval', 'cmd', 'parseLine', 'hasCompleteSearch', 'completeSearchBest',
    'lastWatchdogFired', waitBody + '\nreturn waitForMove(3000, true, 0);');
  return { api, run: () => fn(api.Date, api.Promise, api.setTimeout, api.setInterval,
    api.clearTimeout, api.clearInterval, api.cmd, api.parseLine, api.hasCompleteSearch,
    api.completeSearchBest, false) };
}

ok('浅层 PV DONE + BESTLINE 不再提前放行，完整搜索到达才结算', () => {
  const ctx = makeWaitRunner({ line: null, complete: false });
  const p = ctx.run();
  ctx.api.advance(2900);
  assert.strictEqual(p.done, false, '0.5 秒浅层 BESTLINE 竟提前结算（每秒十多手根因）');
  ctx.api.line = { x: 9, y: 9 };
  ctx.api.complete = true;
  ctx.api.advance(30);
  assert.strictEqual(p.done, true, '完整搜索到达后仍未结算');
  assert.deepStrictEqual(p.value, { x: 9, y: 9 }, '结算未采用独立坐标行');
});

ok('超时且无坐标行时仍从 BESTLINE 兜底一选', () => {
  const ctx = makeWaitRunner({ line: null, complete: false });
  const p = ctx.run();
  ctx.api.advance(3100);
  assert.strictEqual(p.done, true, '超时未结算');
  assert.deepStrictEqual(p.value, { x: 6, y: 8 }, '超时兜底未取 BESTLINE 首点');
  assert(ctx.api.cmds.includes('STOP'), '超时未发 STOP');
});

ok('旧实现复现 bug：看到 BESTLINE 就结算（浅层乱评）', () => {
  const oldBody = waitBody
    .replace('var ready = !!mv && (!needEval || hasCompleteSearch());',
             'var synth = completeSearchBest(); var ready = !!synth;')
    .replace('resolve(mv || (expired ? completeSearchBest() : null));', 'resolve(mv || synth);');
  const timers = { now: 0, seq: 0, jobs: new Map() };
  function setJob(fn, ms, repeat) {
    const k = ++timers.seq; timers.jobs.set(k, { at: timers.now + ms, fn, repeat }); return k;
  }
  const api = {
    Date: { now: () => timers.now },
    Promise: function (executor) { const self = this; this.done = false; executor(v => { self.done = true; self.value = v; }); },
    setTimeout: (fn, ms) => setJob(fn, ms, 0), setInterval: (fn, ms) => setJob(fn, ms, ms),
    clearTimeout: k => timers.jobs.delete(k), clearInterval: k => timers.jobs.delete(k),
    cmd: () => {}, parseLine: () => null, hasCompleteSearch: () => false,
    completeSearchBest: () => ({ x: 6, y: 8 }), jobs: timers.jobs
  };
  const fn = new Function('Date', 'Promise', 'setTimeout', 'setInterval', 'clearTimeout',
    'clearInterval', 'cmd', 'parseLine', 'hasCompleteSearch', 'completeSearchBest',
    'lastWatchdogFired', oldBody + '\nreturn waitForMove(3000, true, 0);');
  const p = fn(api.Date, api.Promise, api.setTimeout, api.setInterval, api.clearTimeout,
    api.clearInterval, api.cmd, api.parseLine, api.hasCompleteSearch, api.completeSearchBest, false);
  api.jobs.forEach(j => { if (j.at <= 1000) j.fn(); });
  assert.strictEqual(p.done, true, '旧实现本应在浅层 BESTLINE 立即结算');
});

console.log('\n通过 ' + pass + ' 项，失败 ' + fail + ' 项');
process.exit(fail ? 1 : 0);
