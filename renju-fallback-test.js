/* 棋谱库检索兜底回归：
   1) Worker 构造失败时主线程继续出结果（旧实现直接失败，用户看到 Failed to fetch）
   2) Worker fetch 失败时切到主线程，已加载棋谱库可复用，不重复下载 68MB
   3) 兜底链路保持「同手数局面」口径与规则/结果筛选
   4) 各版本号与资源引用保持一致
*/
const fs = require('fs');
const vm = require('vm');
const path = require('path');
const appSrc = fs.readFileSync(path.join(__dirname, 'app.js'), 'utf8');
const htmlSrc = fs.readFileSync(path.join(__dirname, 'index.html'), 'utf8');
const ver = JSON.parse(fs.readFileSync(path.join(__dirname, 'version.json'), 'utf8'));
const searchSrc = fs.readFileSync(path.join(__dirname, 'renju-search.js'), 'utf8');
const fallbackSrc = fs.readFileSync(path.join(__dirname, 'renju-main-fallback.js'), 'utf8');

let pass = 0, fail = 0;
function check(name, cond, detail) {
  if (cond) { pass++; console.log('PASS ' + name); }
  else { fail++; console.log('FAIL ' + name + (detail ? ' — ' + detail : '')); }
}
function grab(name, src) {
  const start = src.indexOf('function ' + name + '(');
  if (start < 0) throw new Error('not found: ' + name);
  let i = src.indexOf('{', start), depth = 0;
  for (; i < src.length; i++) {
    if (src[i] === '{') depth++;
    else if (src[i] === '}') { depth--; if (depth === 0) { i++; break; } }
  }
  return src.slice(start, i);
}

console.log('=== 主线程兜底链路 ===');
const ensureWorker = grab('rjEnsureWorker', appSrc);
check('Worker 构造失败会切主线程，而不是直接报错', /try \{ rjWorker = new Worker\(url\); \} catch[\s\S]*?rjUseFallback\(/.test(ensureWorker));
check('Worker onerror 会切主线程，而不是留下红字', /onerror[\s\S]*?rjUseFallback\(/.test(ensureWorker));
check('检索请求发送异常同样切主线程', /w\.postMessage[\s\S]*?catch[\s\S]*?rjUseFallback\(/.test(grab('rjSearch', appSrc)));
check('Worker 报 Failed to fetch 时自动兜底', /m\.evt === 'error'[\s\S]*?\/Failed to fetch/.test(grab('rjOnMessage', appSrc)));
check('兜底会保留 token，不串旧结果', /fallbackToken = \+\+rjToken|token: token/.test(appSrc));
check('兜底实现加载棋谱库并回传统计/结果', /renju-library\.json/.test(fallbackSrc) && /RS\.search\(games, norms/.test(fallbackSrc) && /evt: 'done'/.test(fallbackSrc));

console.log('\n=== 兜底行为的真实复现 ===');
{
  const sandbox = {
    location: { search: '?sharecode=WAQAL272EI' },
    URLSearchParams, TextDecoder,
    requestAnimationFrame: fn => setTimeout(fn, 0),
    setTimeout,
    fetch: async () => ({
      ok: true, status: 200,
      headers: { get: () => '0' },
      body: null,
      text: () => Promise.resolve(JSON.stringify({
        games: [
          { id: '1', code: 'h8h9h7', rule: 'rif', result: 'WB', date: '2025-01-01', black: 'A', white: 'B' },
          { id: '2', code: 'h8h9h6', rule: 'rif', result: 'BW', date: '2024-01-01', black: 'C', white: 'D' },
          { id: '3', code: 'h8h9h7h6i9', result: 'D' }
        ]
      }))
    })
  };
  vm.createContext(sandbox);
  vm.runInContext(searchSrc, sandbox);
  vm.runInContext(fallbackSrc, sandbox);
  const moves3 = sandbox.RenjuSearch.decode('h8h9h7');
  let done = null;
  const wait1 = new Promise(resolve => {
    sandbox.__qjRenjuMainFallback({
      token: 7, moves: moves3,
      rule: '', result: '', sort: 'date', maxRows: 10
    }, m => {
      if (m.evt === 'done') done = m;
      if (m.evt === 'done' || m.evt === 'error') resolve();
    });
    setTimeout(resolve, 1000);
  });
  wait1.then(() => {
    check('兜底命中第 3 手局面（3 手库局面）', done && done.token === 7 && done.total === 2 && done.ply === 3,
      done && JSON.stringify({ token: done.token, total: done.total, ply: done.ply }));
    check('兜底结果含展示字段并可载入', !!(done && done.rows && done.rows[0].id === '1' && /[a-o]\d+/.test(done.rows[0].code)));

    // 第二次查询不应重新下载：把 fetch 改成必抛错的假实现，仍能命中缓存。
    sandbox.fetch = function () { throw new Error('second fetch should not happen'); };
    let done2 = null;
    sandbox.__qjRenjuMainFallback({ token: 8, moves: sandbox.RenjuSearch.decode('h8h9'), maxRows: 10 },
      m => { if (m.evt === 'done') done2 = m; });
    setTimeout(() => {
      check('第二次查询复用内存库，不重新下载 68MB', !!(done2 && done2.total === 3),
        done2 && JSON.stringify(done2.counts));
      check('旧实现直接抛错、没有兜底：红字 Failed to fetch', /post\(\{ evt: 'error'[\s\S]*?loadError/.test(fs.readFileSync(path.join(__dirname, 'renju-search-worker.js'), 'utf8')));

      console.log('\n=== 资源版本一致性 ===');
      check('页面加载兜底脚本', /<script src="[^"]*renju-main-fallback\.js\?v=2"><\/script>/.test(htmlSrc));
      check('版本清单登记兜底脚本', ver.resources['renju-main-fallback.js'] === '2');
      check('app.js 构建号已升级', appSrc.includes("const QJ_BUILD = '" + ver.build + "'"));
      check('HTML 构建号与资源版本一致', htmlSrc.includes("var BUILD = '" + ver.build + "'") && htmlSrc.includes('app.js?v=' + ver.resources['app.js']));
      check('搜索模块引用同步升级', /renju-search\.js\?v=3/.test(htmlSrc) && ver.resources['renju-search.js'] === '3');
      console.log('\n通过 ' + pass + ' 项，失败 ' + fail + ' 项');
      process.exit(fail ? 1 : 0);
    }, 20);
  }).catch(function (e) {
    fail++; console.log('FAIL 兜底检索异常 ' + e.message);
    process.exit(1);
  });
}
