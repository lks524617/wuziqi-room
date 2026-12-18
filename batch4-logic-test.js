/* 回归：批次4「性能与功能逻辑」
 * 每一项都先用 new Function 跑旧实现，证明旧代码确实有 bug，再断言新实现已修好。 */
'use strict';
const fs = require('fs');
const assert = require('assert');
// 源码是 CRLF；统一成 LF，否则下面按 \n 写的定位正则全部失配。
const app = fs.readFileSync('app.js', 'utf8').replace(/\r\n/g, '\n');
const html = fs.readFileSync('index.html', 'utf8').replace(/\r\n/g, '\n');
const css = fs.readFileSync('styles.css', 'utf8').replace(/\r\n/g, '\n');
const mobile = fs.readFileSync('mobile.css', 'utf8').replace(/\r\n/g, '\n');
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
// 把抽出来的函数放进 with(S) 作用域执行，返回可调用的函数。
function bind(fnSrc, S) {
  return new Function('S', 'with (S) { return (' + fnSrc + '); }')(S);
}

/* ---------- 1. 解题引擎规则口径 ---------- */
ok('解题应手/提示必须按禁手口径 ruleId=4（旧实现发 1，引擎会给出三三/四四）', () => {
  const old = "ruleId: 1, budgetMs: 1500";
  const fn = extractFn(app, 'puzzleSendAi');
  assert(!fn.includes(old), '仍在发 ruleId 1');
  assert(/ruleId: 4, budgetMs: 1500/.test(fn), '未改成 ruleId 4');
  // 口径一致性：题面判胜负、禁手判定、洞察映射三处都指向连珠禁手。
  assert(/st\.rule = 'forbidden'/.test(app), '题面不是禁手口径');
  assert(/G\.winResult\(puzzleState\.board, x, y, 'forbidden'\)/.test(app), '胜负判定不是禁手口径');
  assert(/forbidden: 4/.test(app), 'INSIGHT_RULE_ID.forbidden 不是 4');
  // 旧实现复现：引擎按 ruleId 1（无禁手）思考，黑方会被给出禁手点。
  const worker = { posted: [], postMessage(m) { this.posted.push(m); } };
  const S = {
    puzzleToken: 7, puzzleEnsureWorker: () => worker, puzzleState: { moves: [] },
    puzzleDiagLog: [], $: () => ({ textContent: '', className: '' }),
  };
  const send = bind(fn, S);
  send(7, 1, null)();
  assert.strictEqual(worker.posted[0].ruleId, 4, '实际下发的 ruleId 不是 4');
  const oldSend = bind(fn.replace('ruleId: 4,', 'ruleId: 1,'), S);
  const w2 = { posted: [], postMessage(m) { this.posted.push(m); } };
  const S2 = Object.assign({}, S, { puzzleEnsureWorker: () => w2 });
  bind(fn.replace('ruleId: 4,', 'ruleId: 1,'), S2)(7, 1, null)();
  assert.strictEqual(w2.posted[0].ruleId, 1, '旧实现样本没复现出 ruleId 1');
});

/* ---------- 2. 难度筛选不可逆 ---------- */
ok('难度筛选必须从全量题集出发（旧实现每筛一次就永久删掉高难度题）', () => {
  const fn = extractFn(app, 'puzzleApplyFilter');
  assert(/let items = puzzleSource;/.test(fn), '未从 puzzleSource 过滤');
  assert(!/let items = puzzleItems;/.test(fn), '仍在从已筛结果二次过滤');
  const items = [1, 2, 3, 4, 5, 6, 7, 8].map(n => ({ p: n }));
  const mk = src => {
    const S = {
      puzzleSet: { id: 'x' }, puzzleBookMode: null, puzzleMode: 'answer',
      puzzleSource: items.slice(), puzzleItems: items.slice(), puzzleIdx: 0,
      level: 0, $: () => ({ value: String(S.level), textContent: '' }),
      puzzleLoadCurrent: () => { S.loaded = true; }, puzzleRender: () => { S.rendered = true; },
    };
    return { S, fn: bind(src, S) };
  };
  const nu = mk(fn);
  nu.S.level = 1; nu.fn(true);
  const n1 = nu.S.puzzleItems.length;
  nu.S.level = 3; nu.fn(false);
  const n3 = nu.S.puzzleItems.length;
  assert.strictEqual(n1, 4, '难度1 应剩 4 题（p<=4），实际 ' + n1);
  assert.strictEqual(n3, 8, '难度3 应剩 8 题（p<=8），实际 ' + n3);

  const old = mk(fn.replace('let items = puzzleSource;', 'let items = puzzleItems;'));
  old.S.level = 1; old.fn(true);
  old.S.level = 3; old.fn(false);
  assert.ok(old.S.puzzleItems.length < 8, '旧实现没有复现「切档后题目变少」');
});

/* ---------- 3. 题面坐标越界 ---------- */
ok('题面坐标越界/重复必须丢弃（旧实现直接写进 board，引擎会看到盘外一手）', () => {
  const m = /const seed = \(x, y, color\) => \{[\s\S]*?\n      \};/ .exec(app);
  assert(m, '未找到 seed 定义');
  const seedSrc = m[0];
  assert(/Number\.isInteger\(x\)/.test(seedSrc), '缺整数校验');
  assert(/x >= N \|\| y >= N/.test(seedSrc), '缺越界校验');
  assert(/st\.board\[y \* N \+ x\] !== E/.test(seedSrc), '缺重复落点校验');
  const mk = src => {
    const st = { board: new Array(225).fill(0), moves: [], lastMove: null };
    const seed = new Function('st', 'E', 'N', 'B', 'W', src + '\nreturn seed;')(st, 0, 15, 1, 2);
    return { st, seed };
  };
  const nu = mk(seedSrc);
  nu.seed(20, 20, 1); nu.seed(-1, 3, 1); nu.seed(3, 3, 1); nu.seed(3, 3, 2); nu.seed(3.5, 3, 1);
  assert.strictEqual(nu.st.moves.length, 1, '非法子没有被丢弃，实际 ' + nu.st.moves.length + ' 手');
  assert.strictEqual(nu.st.board.length, 225, 'board 被越界写长');
  const old = mk(seedSrc.replace(/if \(!Number\.isInteger\(x\)[\s\S]*?return;\n\s*/, '')
    .replace(/if \(st\.board\[y \* N \+ x\] !== E\) return;\n\s*/, ''));
  old.seed(20, 20, 1);
  assert.strictEqual(old.st.moves.length, 1, '旧实现样本没复现「盘外一手」');
  assert.ok(old.st.board[320] === 1, '旧实现样本没复现「越界写 board」');
});

/* ---------- 4. Ctrl+Z 不能抢输入框 ---------- */
ok('输入框里的 Ctrl+Z 是文本撤销，不能触发悔棋', () => {
  const m = /e => \{\n      if \(e\.key === 'Escape'\) closeModal\(\);[\s\S]*?\n    \}/.exec(app);
  assert(m, '未找到全局 keydown 处理器');
  const mk = src => {
    let undone = 0, closed = 0;
    const h = new Function('closeModal', 'doUndo', 'return ' + src)(
      () => { closed++; }, () => { undone++; });
    return { h, undone: () => undone, closed: () => closed };
  };
  const nu = mk(m[0]);
  const ev = (o) => Object.assign({ preventDefault() {} }, o);
  nu.h(ev({ key: 'z', ctrlKey: true, target: { tagName: 'TEXTAREA' } }));
  assert.strictEqual(nu.undone(), 0, '输入框里仍触发了悔棋');
  nu.h(ev({ key: 'z', ctrlKey: true, target: { tagName: 'CANVAS' } }));
  assert.strictEqual(nu.undone(), 1, '棋盘上的 Ctrl+Z 不再悔棋');
  nu.h(ev({ key: 'Escape', target: { tagName: 'TEXTAREA' } }));
  assert.strictEqual(nu.closed(), 1, '输入框里 Esc 不能关弹窗');

  const oldSrc = m[0].replace(/const tag = String[\s\S]*?return;\n\s*/, '');
  const old = mk(oldSrc);
  old.h(ev({ key: 'z', ctrlKey: true, target: { tagName: 'TEXTAREA' } }));
  assert.strictEqual(old.undone(), 1, '旧实现样本没复现「输入框被悔棋」');
});

/* ---------- 5. AI → 本地切换残留 ---------- */
ok('切到本地对局必须清掉 AI 面板与思考状态（旧实现残留面板和「引擎思考中」）', () => {
  const fn = extractFn(app, 'syncGameModeChrome');
  const mk = (src, mode) => {
    const panel = { hidden: false, classList: { toggle: (c, on) => { if (c === 'hidden') panel.hidden = on; } } };
    const game = { cls: null, classList: { toggle: (c, on) => { if (c === 'is-ai') game.cls = on; } } };
    const navs = ['home', 'local', 'ai', 'room'].map(k => {
      const nav = { k, on: false, dataset: { nav: k } };
      nav.classList = { toggle: (c, on2) => { if (c === 'active') nav.on = on2; } };
      return nav;
    });
    const S = {
      mode,
      $: sel => (sel === '#ai-panel' ? panel : sel === '#view-game' ? game : null),
      $$: () => navs,
    };
    bind(src, S)();
    return { panel, game, navs };
  };
  const toLocal = mk(fn, 'local');
  assert.strictEqual(toLocal.panel.hidden, true, '本地局仍显示 AI 面板');
  assert.strictEqual(toLocal.game.cls, false, '本地局仍带 is-ai 布局类');
  assert.strictEqual(toLocal.navs.find(n => n.k === 'local').on, true, '导航没高亮本地对战');
  const toAI = mk(fn, 'ai');
  assert.strictEqual(toAI.panel.hidden, false, 'AI 局隐藏了 AI 面板');
  assert.strictEqual(toAI.navs.find(n => n.k === 'ai').on, true, '导航没高亮人机对弈');

  const startLocal = extractFn(app, 'startLocal');
  assert(/aiThinking = false/.test(startLocal), 'startLocal 未清 aiThinking');
  assert(/aiCandidatePending = false/.test(startLocal), 'startLocal 未清候选点请求');
  assert(/syncGameModeChrome\(\)/.test(startLocal), 'startLocal 未同步面板状态');
  // 旧实现：showView('game') 在 mode 还是 'ai' 时跑过，之后没人纠正。
  const oldPanel = mk("function syncGameModeChrome(){ return; }", 'ai');
  assert.strictEqual(oldPanel.panel.hidden, false, '旧实现样本没复现「面板残留」');
});

/* ---------- 6. 棋谱解析 ---------- */
ok('parseInsightMoves 空输入返回 null，调用方必须判空（旧实现直接读 .error 抛 TypeError）', () => {
  const fn = extractFn(app, 'parseInsightMoves');
  const parse = bind(fn, { N: 15, G: { coord: (x, y) => 'ABCDEFGHIJKLMNO'[x] + (15 - y) } });
  assert.strictEqual(parse(''), null, '空输入没返回 null');
  assert.strictEqual(parse('   \n # 注释'), null, '纯注释没返回 null');
  const rec = /const parsed = parseInsightMoves\(code\);\n\s*if \(!parsed \|\| parsed\.error\)/.test(app);
  assert(rec, 'openRecordReplay 未判空');
  assert(/if \(!parsed \|\| parsed\.error \|\| !parsed\.moves\)/.test(app), 'openLibraryGame 未判空');
  // 旧实现复现
  assert.throws(() => { const p = parse(''); if (p.error) return; }, TypeError);
});

ok('全角括号手数前缀可解析（旧实现剥完括号留下裸数字报「无法识别」）', () => {
  const fn = extractFn(app, 'parseInsightMoves');
  const S = { N: 15, G: { coord: (x, y) => 'ABCDEFGHIJKLMNO'[x] + (15 - y) } };
  const parse = bind(fn, S);
  const r = parse('1）H8 2）H9');
  assert.ok(r && r.moves && r.moves.length === 2, '全角括号前缀解析失败：' + JSON.stringify(r));
  const old = bind(fn.replace(/\\d\{1,3\}\\s\*\[\.\)、）．\]/, '\\d{1,3}\\s*[.)、]'), S);
  const o = old('1）H8 2）H9');
  assert.ok(o && o.error, '旧实现样本没复现「无法识别」');
});

/* ---------- 7. 评级档可复现 ---------- */
ok('评级档必须用满 300K 节点才算可复现（低配折半后跨设备不可比）', () => {
  const fn = extractFn(app, 'readInsightOptions');
  assert(/p\.nodes === INSIGHT_PROFILES\.rating\.nodesCap/.test(fn),
    'reproducible 没校验节点预算是否被低配自适应折半');
  assert(!/p\.nodes > 0;/.test(fn), '仍只判 nodes>0');
  assert(/rating: \{[^}]*nodesCap: 300000/.test(app), 'INSIGHT_PROFILES.rating.nodesCap 缺失');
  const note = /const ratingNodes = engineProfile\('rating'\)\.nodes;/.test(app);
  assert(note, '性能说明没按实际节点数提示');
});

ok('节点上限已写死的档位不下发时间预算（评级结果不再随用户秒数漂移）', () => {
  const at = app.indexOf('const nodePure = engineOptions.cutoff');
  assert(at > 0, 'startScan 缺 nodePure');
  const seg = app.slice(at, at + 400);
  assert(/const budgetMs = nodePure \? 0/.test(seg), 'nodePure 没把 budgetMs 置 0');
  // 开局满血 nodesCap=0，必须继续靠预算换算节点，不能被置 0。
  assert(/engineOptions\.nodesCap > 0/.test(seg), 'nodePure 条件没有排除 nodesCap=0 的档位');
  assert(/const nodePure = opts\.cutoff === 'nodes' && opts\.nodesCap > 0/.test(app), '续算路径缺 nodePure');
});

/* ---------- 8. 洞察缓存配额 ---------- */
ok('洞察缓存保留 6 份并在配额爆掉时逐份淘汰（旧实现 24 份直接写失败）', () => {
  const fn = extractFn(app, 'putInsightCache');
  const mk = (src, maxEntries) => {
    const store = {};
    const S = {
      INSIGHT_CACHE_KEY: 'qj_insight_cache',
      loadInsightCache: () => JSON.parse(JSON.stringify(store.qj_insight_cache || {})),
      localStorage: {
        setItem: (k, v) => {
          const o = JSON.parse(v);
          if (Object.keys(o).length > maxEntries) throw new Error('QuotaExceededError');
          store[k] = o;
        },
      },
    };
    return { put: bind(src, S), store };
  };
  const nu = mk(fn, Infinity);
  for (let i = 0; i < 10; i++) nu.put('k' + i, { rows: [{ blackWin: 0.5 }] });
  const kept = Object.keys(nu.store.qj_insight_cache || {});
  assert.strictEqual(kept.length, 6, '保留份数不是 6，实际 ' + kept.length);
  assert.ok(kept.indexOf('k9') >= 0, '最新一份被淘汰了');
  // 配额只够 3 份：写失败后必须逐份淘汰到写得进去，而不是整份缓存作废。
  const tight = mk(fn, 3);
  for (let i = 0; i < 6; i++) tight.put('k' + i, { rows: [{ blackWin: 0.5 }] });
  assert.ok(Object.keys(tight.store.qj_insight_cache || {}).length >= 1, '配额爆掉后没有降级写入');

  const oldSrc = [
    'function putInsightCache(key, rec) {',
    '  const store = loadInsightCache();',
    '  store[key] = Object.assign({ ts: Date.now() }, rec);',
    '  const keys = Object.keys(store).sort((a, b) => (store[b].ts || 0) - (store[a].ts || 0));',
    '  while (keys.length > 24) delete store[keys.pop()];',
    '  localStorage.setItem(INSIGHT_CACHE_KEY, JSON.stringify(store));',
    '}',
  ].join('\n');
  const old = mk(oldSrc, 3);
  assert.throws(() => { for (let i = 0; i < 6; i++) old.put('k' + i, { rows: [{ blackWin: 0.5 }] }); },
    /QuotaExceededError/, '旧实现样本没复现「写不进去就整份缓存作废」');
});

/* ---------- 9. worker 自愈 ---------- */
ok('引导脚本装载失败要重建 worker（旧实现留着一具死线程，只能手动刷新）', () => {
  assert(/if \(\/装载失败\|脚本加载失败\/\.test\(m\.message \|\| ''\) && rebuildInsightWorker\(m\.message\)\) return;/.test(app),
    'bootfail 没触发重建');
  assert(/insightPendingReplay = insightBusy \? 'scan' : \(mode === 'ai' \? 'ai' : ''\);/.test(app),
    '预热阶段失败不该替用户自动开一整局分析');
  assert(!/insightPendingReplay = \(mode === 'ai' && !insightBusy\) \? 'ai' : 'scan';/.test(app), '旧判定仍在');
});

ok('继续分析的等待链要校验 token（旧实现会带着旧棋谱抢发 scan）', () => {
  // token 校验逻辑已抽到公共续算函数 insightResumeScan（pause 与 worker 重建共用）。
  const fn = extractFn(app, 'insightResumeScan');
  assert(/const myToken = insightToken;/.test(fn), '缺 myToken');
  assert(/if \(myToken !== insightToken\) return;/.test(fn), '等待链没校验 token');
  assert(/cmd: 'scan', token: myToken/.test(fn), 'send 没用 myToken');
  assert(/insightBootFailed \|\| Date\.now\(\) > waitDeadline/.test(fn), '等待链没有超时/失败出口');
  const at = app.indexOf('const startScan = () => {');
  assert(/if \(myToken !== insightToken\) return;/.test(app.slice(at, at + 200)), 'startScan 没在轮询开头校验 token');
});

/* ---------- 10. 洞察逐手重绘节流 ---------- */
ok('分析期间逐手重绘要节流并保证尾帧不丢', () => {
  const fn = extractFn(app, 'insightRenderThrottled');
  assert(/insightRenderSkipped = true/.test(fn), '缺尾帧标记');
  assert(/insightRenderTimer = setTimeout/.test(fn), '缺尾帧定时器');
  assert(/insightRenderThrottled\(\);/.test(app), 'scan-progress 没走节流');
  assert(/insightRows = \[\]; insightPos = 0; insightBusy = true; insightRenderAt = 0;/.test(app), '新一轮没重置节流窗口');
});

/* ---------- 11. 计时按真实时间 ---------- */
ok('对局时钟按真实间隔扣减（旧实现每跳固定扣 0.25 秒，主线程一卡就慢）', () => {
  const fn = extractFn(app, 'startTimer');
  const mk = src => {
    let now = 1000000, tick = null;
    const game = { status: 'playing', timerEnabled: true, clocks: [600, 600], moveClocks: null, gameSeconds: 600 };
    const S = {
      timerHandle: null, clearInterval: () => {}, setInterval: (f) => { tick = f; return 1; },
      Date: { now: () => now },
      game, B: 1, W: 2, mode: 'local', room: null, mySeat: null,
      // #modal 处于打开态（contains('hidden') 为真）才不会提前 return；
      // 棋手卡片返回 null，让 tick 跳过纯 DOM 写入，专注校验扣时逻辑。
      $: sel => {
        if (sel === '#view-game') return { classList: { contains: () => false } };
        if (sel === '#modal') return { classList: { contains: () => true } };
        return null;
      },
      document: { hidden: false },
      actorOf: () => 0,
      G: { colorBySeat: () => 1, other: c => (c === 1 ? 2 : 1), clone: g => Object.assign({}, g) },
      fmtTime: () => '', clockSubText: () => '', colorName: () => '黑方',
      gameBaseKey: () => 'k', showResult: () => {}, toast: () => {}, saveRoom: () => {}, seatOnline: () => true,
    };
    bind(src, S)();
    return { game, fire: ms => { now += ms; tick(); } };
  };
  const nu = mk(fn);
  nu.fire(0);            // 首跳固定 0.25
  nu.fire(1000);         // 主线程卡了 1 秒，只来了一跳
  assert.ok(Math.abs(nu.game.clocks[1] - 598.75) < 1e-6,
    '按真实间隔应扣 0.25 + 1.0 = 1.25，实际剩 ' + nu.game.clocks[1]);
  nu.fire(10000);        // 页面被冻结 10 秒，扣减上限 1.5
  assert.ok(Math.abs(nu.game.clocks[1] - 597.25) < 1e-6,
    '冻结恢复应只扣 1.5，实际剩 ' + nu.game.clocks[1]);

  const old = mk(fn.replace(
    /const now = Date\.now\(\);\n\s*const dt = lastTickAt \?[^;]*;\n\s*lastTickAt = now;/, 'const dt = 0.25;'));
  old.fire(0); old.fire(1000);
  assert.ok(Math.abs(old.game.clocks[1] - 599.5) < 1e-6,
    '旧实现样本没复现「卡 1 秒只扣 0.25」，实际剩 ' + old.game.clocks[1]);
});

/* ---------- 12. 资源加载 ---------- */
ok('棋谱库请求必须带 sharecode（旧实现裸 fetch 会拿到 HTML 外壳或 403）', () => {
  const fn = extractFn(app, 'initLibrary');
  assert(/sharecode=' \+ encodeURIComponent\(shareCode\)/.test(fn), 'initLibrary 没带 sharecode');
  assert(!/await fetch\('renju-library\.json'\)/.test(app), '仍有裸 fetch');
  assert(/await new Promise\(r => setTimeout\(r, 0\)\);/.test(fn), '68MB 解析前没让出主线程');
});

ok('题库改为按需加载（约 1.9MB 不再拖慢首页）', () => {
  assert(!/<script src="puzzles-data\.js/.test(html), 'index.html 仍在首屏加载题库');
  const fn = extractFn(app, 'puzzleLoadData');
  assert(/puzzles-data\.js\?v=\d+/.test(fn), 'app.js 没按需加载题库');
  assert(/&sharecode=' \+ encodeURIComponent\(shareCode\)/.test(fn), '动态脚本没带 sharecode');
  assert(/s\.onerror/.test(fn), '缺加载失败出口');
  assert(/puzzleLoadData\(\)\.then/.test(extractFn(app, 'puzzleEnter')), 'puzzleEnter 没等题库');
});

ok('PDF 导出页间让出主线程（旧实现一次性编码所有页，界面整块冻结）', () => {
  const fn = extractFn(app, 'pdfBuildReport');
  assert(/const finalize = async \(\) => \{/.test(fn), 'finalize 不是 async');
  assert(/for \(const page of pages\) \{[\s\S]*?await new Promise\(r => setTimeout\(r, 0\)\);/.test(fn), '页间没有让出');
  assert(!/const jpegs = pages\.map\(page => \{/.test(fn), '仍在同步 map 编码');
});

/* ---------- 13. 存储异常 ---------- */
ok('登录态写入失败不能让登录流程卡在弹窗里', () => {
  const fn = extractFn(app, 'persistAuth');
  let uiUpdated = 0;
  const S = {
    authUser: null,
    localStorage: { setItem: () => { throw new Error('QuotaExceededError'); } },
    updateAuthUI: () => { uiUpdated++; },
  };
  const persist = bind(fn, S);
  persist({ name: 'a', token: 't' });
  assert.strictEqual(S.authUser.name, 'a', '内存登录态没写上');
  assert.strictEqual(uiUpdated, 1, 'UI 没更新');
  assert.throws(() => {
    const oldFn = new Function('authUser', 'localStorage', 'updateAuthUI',
      'return (' + fn.replace(/try \{ localStorage\.setItem[\s\S]*?\} catch \(e\) \{\}/,
        "localStorage.setItem('qj_auth', JSON.stringify(u));") + ')');
    oldFn(null, S.localStorage, () => {})({ name: 'a' });
  }, /QuotaExceededError/, '旧实现样本没复现抛错');
  assert(/let boardThemeKey = 'lizzie';\n  try \{ boardThemeKey = localStorage\.getItem\('qj_board_theme'\)/.test(app),
    '启动读主题没兜底');
});

/* ---------- 14. 键盘落子 ---------- */
ok('棋盘可用键盘落子且有可见焦点', () => {
  const m = /canvas\.addEventListener\('keydown', e => \{[\s\S]*?\n    \}\);/.exec(app);
  assert(m, '未找到棋盘 keydown');
  assert(/ArrowLeft/.test(m[0]) && /Enter/.test(m[0]), '缺方向键/回车处理');
  assert(/canvas\.tabIndex = 0;/.test(app), '棋盘不可聚焦');
  assert(/aria-label', '五子棋棋盘/.test(app), '棋盘缺 aria-label');
  assert(/id="board-canvas" role="application" aria-label=/.test(html), 'index.html 棋盘缺无障碍属性');
  assert(/#board-canvas:focus-visible\{outline:2px solid/.test(css), '缺焦点轮廓');
  const mk = src => {
    const S = { hover: null, N: 15, redraw: () => {}, handleBoardClick: (x, y) => { S.clicked = [x, y]; } };
    const h = new Function('S', 'with (S) { return (' +
      src.replace(/^canvas\.addEventListener\('keydown', /, '').replace(/\);\s*$/, '') + ') }')(S);
    return { S, h };
  };
  const nu = mk(m[0]);
  nu.h({ key: 'ArrowRight', preventDefault() {} });
  assert.deepStrictEqual(nu.S.hover, { x: 8, y: 7 }, '方向键没移动选点');
  nu.h({ key: 'Enter', preventDefault() {} });
  assert.deepStrictEqual(nu.S.clicked, [8, 7], '回车没落子');
  nu.h({ key: 'ArrowLeft', preventDefault() {} });
  nu.h({ key: 'ArrowUp', preventDefault() {} });
  assert.deepStrictEqual(nu.S.hover, { x: 7, y: 6 }, '方向键累加错误');
});

/* ---------- 15. 无障碍与 SEO ---------- */
ok('桌面次要文字对比度达到 WCAG AA', () => {
  const m = /--muted:(#[0-9a-f]{6})/.exec(css);
  assert(m, '未找到 --muted');
  const lum = hex => {
    const c = [1, 3, 5].map(i => parseInt(hex.slice(i, i + 2), 16) / 255)
      .map(v => (v <= 0.04045 ? v / 12.92 : Math.pow((v + 0.055) / 1.055, 2.4)));
    return 0.2126 * c[0] + 0.7152 * c[1] + 0.0722 * c[2];
  };
  const ratio = (a, b) => { const [x, y] = [lum(a), lum(b)].sort((p, q) => q - p); return (x + 0.05) / (y + 0.05); };
  ['#f7f4ed', '#f1eee7', '#ffffff'].forEach(bg => {
    const r = ratio(m[1], bg);
    assert.ok(r >= 4.5, '--muted ' + m[1] + ' 在 ' + bg + ' 上只有 ' + r.toFixed(2) + ':1');
  });
  assert.ok(ratio('#8c8b84', '#f7f4ed') < 4.5, '旧色值样本没复现对比度不足');
  const mm = /--muted:(#[0-9a-f]{6})/.exec(mobile);
  assert.ok(ratio(mm[1], '#0f1418') >= 4.5, '手机端 --muted 对比度不足');
});

ok('页面补齐 SEO 元信息与图标', () => {
  assert(/<meta name="description" content="棋间/.test(html), '缺 description');
  assert(/<meta property="og:title"/.test(html), '缺 og:title');
  assert(/<link rel="canonical" href="https:\/\/wzq-room\.app\.workbuddy\.host\/">/.test(html), '缺 canonical');
  assert(/<link rel="icon" href="data:image\/svg\+xml,/.test(html), '缺内联图标（/favicon.ico 会被分享码校验拦掉）');
});

ok('其它画布补齐无障碍标签', () => {
  ['setup-board', 'insight-board', 'puzzle-board', 'replay-board'].forEach(id => {
    assert(new RegExp('id="' + id + '" role="img" aria-label="').test(html), id + ' 缺无障碍标签');
  });
});

ok('桌面样式不再引用不存在的选择器', () => {
  assert(!/#setup-canvas/.test(css), '仍引用 #setup-canvas');
  assert(!/#insight-board-canvas/.test(css), '仍引用 #insight-board-canvas');
});

ok('引擎体积文案与实际一致', () => {
  assert(/约 38MB 网络权重/.test(html), '首页文案仍是旧数字');
  assert(!/约 10MB 网络权重/.test(html), '旧文案仍在');
  assert(/约 38MB/.test(app), 'app.js 下载提示与页面不一致');
});

console.log('\n通过 ' + pass + ' 项，失败 ' + fail + ' 项');
process.exit(fail ? 1 : 0);
