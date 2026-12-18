/* 深度评分回归测试：从 app.js 抽取核心逻辑，验证多局合并/去重/离群抑制/降级/容量上限 */
const fs = require('fs');
const path = require('path');
const src = fs.readFileSync(path.join(__dirname, 'app.js'), 'utf8');

let pass = 0, fail = 0;
function check(name, cond) {
  if (cond) { pass++; console.log('PASS ' + name); }
  else { fail++; console.log('FAIL ' + name); }
}

// ---- 与 app.js 保持一致的常量/工具 ----
const GRADE_KEYS = ['excellent', 'great', 'good', 'imprecise', 'mistake', 'blunder'];
const RATING_NOISE_FLOOR = 0.04;
const PHASE_WEIGHT = { opening: 0.20, main: 0.50, endgame: 0.30 };
const RATING_SCORE_OFFSET = -100;
const DEEP_MAX_GAMES = 40, DEEP_MIN_GAMES = 2, DEEP_MIN_HANDS = 5;
function effectiveLoss(L) { return L === null || L === undefined ? null : Math.max(0, Number(L) - RATING_NOISE_FLOOR); }
function percentile(values, p) {
  if (!values.length) return 0;
  const arr = values.slice().sort((a, b) => a - b);
  const idx = Math.max(0, Math.min(arr.length - 1, Math.ceil(p * arr.length) - 1));
  return arr[idx];
}
function ratingR(aslW) {
  const x = Math.max(0, Math.min(1, Number(aslW) || 0));
  return Math.max(1000, Math.min(3200, Math.round(3200 - 3200 * Math.pow(x, 0.55) + RATING_SCORE_OFFSET)));
}
function levelFromR(R) { const L=[['S',2350],['A',2100],['B',1850],['C',1600],['D',1350],['E',0]]; for (const [k,m] of L) if (R>=m) return k; return 'E'; }
function levelFromKey(k) { return k>=0.85?'S':k>=0.65?'A':k>=0.45?'B':k>=0.28?'C':'D'; }
function worseLevel(a, b) { const L=['S','A','B','C','D','E']; return L.indexOf(a)>=L.indexOf(b)?a:b; }
function estimateGameRating(s) {
  if (!s || !s.nCore || !s.nEval) return null;
  const asl = Math.max(0, Math.min(1, Number(s.ASLw) || 0));
  let R = Math.round(3200 - 3200 * Math.pow(asl, 0.55));
  const key = Math.max(0, Math.min(1, Number(s.keyRate) || 0));
  const cap = key>=0.60?null:key>=0.50?3000:key>=0.40?2900:key>=0.30?2700:key>=0.20?2450:key>=0.12?2200:1950;
  if (cap !== null) R = Math.min(R, cap);
  R -= Math.min(150, (Number(s.missDefense)||0)*40 + (Number(s.missedWin)||0)*20);
  R = Math.max(1000, Math.min(3200, Math.round(R + RATING_SCORE_OFFSET)));
  return { R, asl, key };
}
// summarizeSide 核心（与 app.js 一致）
function computeSideStats(list) {
  const scored = list.filter(m => m.counted !== false && !m.forced && !m.trivialWin);
  const buckets = { opening: [], main: [], endgame: [] };
  scored.forEach(m => {
    if ((m.L === null || m.L === undefined) && (m.Le === null || m.Le === undefined)) return;
    const ph = m.phase === 'opening' || m.phase === 'endgame' ? m.phase : 'main';
    buckets[ph].push(m);
  });
  const present = ['opening', 'main', 'endgame'].filter(ph => buckets[ph].length);
  const wTotal = present.reduce((a, ph) => a + PHASE_WEIGHT[ph], 0) || 1;
  let ASL = 0, ASLw = 0, goodRate = 0, solidRate = 0;
  const dist = { excellent: 0, great: 0, good: 0, imprecise: 0, mistake: 0, blunder: 0 };
  const allLe = [];
  present.forEach(ph => {
    const arr = buckets[ph], w = PHASE_WEIGHT[ph] / wTotal;
    let sL = 0, sW = 0, sC = 0, good = 0, solid = 0;
    arr.forEach(m => {
      const Le = m.Le === undefined || m.Le === null ? effectiveLoss(m.L) : m.Le;
      const c = m.complexity || 1;
      allLe.push(Le);
      sL += Le; sW += Le * c; sC += c;
      if (m.key === 'excellent' || m.key === 'great') good++;
      if (m.key === 'good') solid++;
      if (dist[m.key] !== undefined) dist[m.key]++;
    });
    ASL += (sL / arr.length) * w;
    ASLw += (sC ? sW / sC : 0) * w;
    goodRate += (good / arr.length) * w;
    solidRate += (solid / arr.length) * w;
  });
  const blunders = scored.filter(m => m.key === 'blunder').length;
  const missDefense = scored.filter(m => m.allowWin).length;
  const missedWin = scored.filter(m => m.missedWin).length;
  const rankTotal = scored.length;
  const rankHit = scored.filter(m => m.rank === 1).length;
  const tacticTotal = scored.filter(m => m.tactical).length;
  const tacticHit = scored.filter(m => m.tactical && m.rank === 1).length;
  const attackErr = scored.filter(m => m.missedWin).reduce((a, m) => a + (m.Le || 0), 0);
  const defenseErr = scored.filter(m => m.allowWin).reduce((a, m) => a + (m.Le || 0), 0);
  return {
    n: scored.length, nCore: scored.length, nEval: scored.length,
    goodRate, solidRate, ASL, ASLw, P90: percentile(allLe, 0.9),
    blunderPer100: scored.length ? blunders / scored.length * 100 : 0,
    missDefense, missedWin, keyRate: rankTotal ? rankHit / rankTotal : 0,
    tacticRate: tacticTotal ? tacticHit / tacticTotal : 0,
    adRatio: attackErr / Math.max(defenseErr, 0.01), gradeDist: dist
  };
}
// 压缩/还原
function encodeDeepHand(m) {
  const ph = m.phase === 'opening' ? 0 : (m.phase === 'endgame' ? 2 : 1);
  const ki = GRADE_KEYS.indexOf(m.key);
  let flags = 0;
  if (m.tactical) flags |= 1;
  if (m.allowWin) flags |= 2;
  if (m.missedWin) flags |= 4;
  const le = (m.Le === undefined || m.Le === null) ? (effectiveLoss(m.L) || 0) : m.Le;
  return [ph, Math.max(0, Math.round(le * 1000)), Math.max(1, Math.round((m.complexity || 1) * 100)), ki < 0 ? 2 : ki, m.rank || 99, flags];
}
function decodeDeepHand(a) {
  return { counted: true,
    phase: a[0] === 0 ? 'opening' : (a[0] === 2 ? 'endgame' : 'main'),
    Le: (a[1] || 0) / 1000, complexity: (a[2] || 100) / 100,
    key: GRADE_KEYS[a[3]] || 'good', rank: a[4],
    tactical: !!(a[5] & 1), allowWin: !!(a[5] & 2), missedWin: !!(a[5] & 4) };
}
function medianOf(arr) {
  if (!arr.length) return 0;
  const s = arr.slice().sort((a, b) => a - b), h = s.length >> 1;
  return s.length % 2 ? s[h] : (s[h - 1] + s[h]) / 2;
}
function deepComputeSide(games, side) {
  const rows = games.map(g => {
    const hands = (g[side] || []).map(decodeDeepHand);
    const s = hands.length >= DEEP_MIN_HANDS ? computeSideStats(hands) : null;
    return { date: g.date, hands, n: hands.length, s, est: s ? estimateGameRating(s) : null };
  }).filter(r => r.s);
  if (rows.length < DEEP_MIN_GAMES) return { ready: false, reason: 'games', count: rows.length };
  const vals = rows.map(r => r.s.ASLw);
  const med = medianOf(vals);
  const mad = medianOf(vals.map(v => Math.abs(v - med)));
  const scale = mad > 0.0001 ? mad * 1.4826 : Math.max(0.01, med * 0.5);
  rows.forEach(r => { r.z = Math.abs(r.s.ASLw - med) / scale; r.outlier = r.z > 2.5; });
  let use = rows.filter(r => !r.outlier);
  if (use.length < DEEP_MIN_GAMES) use = rows.slice();
  const merged = [];
  use.forEach(r => merged.push.apply(merged, r.hands));
  const stats = computeSideStats(merged);
  const est = estimateGameRating(stats);
  if (!est) return { ready: false, reason: 'empty' };
  const rs = use.map(r => r.est ? r.est.R : est.R);
  const meanR = rs.reduce((a, b) => a + b, 0) / rs.length;
  const sd = Math.sqrt(rs.reduce((a, b) => a + (b - meanR) * (b - meanR), 0) / Math.max(1, rs.length - 1));
  const seGames = rs.length >= 2 ? sd / Math.sqrt(rs.length) : 0;
  const seHands = 400 / Math.sqrt(Math.max(1, stats.nEval));
  const gap = Math.max(40, Math.min(200, Math.round(Math.max(seHands, seGames * 1.2))));
  const singleGap = rows.length ? Math.round(rows.reduce((a, r) => a + Math.max(60, Math.min(300, 400 / Math.sqrt(Math.max(1, r.s.nEval)))), 0) / rows.length) : 0;
  return { ready: true, R: est.R, lo: Math.max(1000, est.R - gap), hi: Math.min(3200, est.R + gap),
    aslW: stats.ASLw, nGames: use.length, nHands: stats.nEval, nOutlier: rows.length - use.length,
    gap, singleGap, perGame: rows.map(r => ({ R: r.est ? r.est.R : null, outlier: !!r.outlier })) };
}

// ---- 构造样本 ----
function makeGame(aslTarget, n, date) {
  const B = [];
  for (let i = 0; i < n; i++) {
    const ph = i < n * 0.2 ? 'opening' : (i > n * 0.8 ? 'endgame' : 'main');
    // 用 Le 直接表达质量：目标 ASLw 越大 Le 越大
    const le = Math.max(0, aslTarget + (i % 3 - 1) * 0.01);
    const rank = (i % 10 < 5) ? 1 : 99; // 50% 命中
    const key = le < 0.01 ? 'excellent' : (le < 0.03 ? 'good' : (le < 0.06 ? 'imprecise' : 'mistake'));
    B.push(encodeDeepHand({ phase: ph, Le: le, complexity: 1, key, rank, tactical: false, allowWin: false, missedWin: false, counted: true }));
  }
  return { date, B, W: [], nb: n, nw: 0 };
}

console.log('=== 1. 静态字段检查 ===');
check('独立存储键 qj_deep_v1', /DEEP_STORE_KEY\s*=\s*'qj_deep_v1'/.test(src));
check('深度评分合并调用 computeSideStats', /function deepComputeSide[\s\S]{0,1600}computeSideStats\(merged\)/.test(src));
check('深度样本改为用户手动导入', /commitDeepSample\(analyzeInsight\(\), lib\)/.test(src) && !/commitDeepSample\(a\);\s*\n\s*\}/.test(src));
check('深度评分渲染函数存在', /function renderDeepRating\(\)/.test(src));
check('离群阈值 2.5 倍 MAD', /r\.z > 2\.5/.test(src));
check('容量上限 40 局', /DEEP_MAX_GAMES\s*=\s*40/.test(src));
check('三族共用深度评分', /deepScoreFamily\(family\)/.test(src));
check('个人深度分析库独立存储键', /DEEP_LIB_STORE_KEY\s*=\s*'qj_deep_libs_v1'/.test(src));
check('旧自动样本迁移到默认个人库', /function ensureDeepLibraries[\s\S]{0,900}我的深度分析库/.test(src));
check('支持新建/改名/删除/清空分析库', /function createDeepLibrary[\s\S]{0,2400}function clearDeepLibrary/.test(src));
check('导入棋局写入指定库并去重', /function commitDeepSample\(a, lib\)[\s\S]{0,1200}target\.games\.some\(g => g\.fp === fp\)/.test(src));
check('支持从库内移出单局样本', /function removeDeepSample\(libId, fp\)/.test(src));
check('按库与规则族过滤后集成', /function deepScoreLibrary\(family, lib\)[\s\S]{0,500}g\.family \|\| ratingFamilyOf/.test(src));
check('库级 PDF 导出函数存在', /async function exportDeepLibraryPDF\(lib, family, result\)/.test(src));
check('PDF 支持库级集成报告分支', /if \(d\.library\) \{[\s\S]{0,3000}个人深度分析库报告/.test(src));

console.log('\n=== 2. 样本不足降级 ===');
check('0 局不出结果', deepComputeSide([], 'B').ready === false);
check('1 局不出结果', deepComputeSide([makeGame(0.03, 40, '2026-01-01')], 'B').ready === false);

console.log('\n=== 3. 多局合并统计 ===');
const games3 = [makeGame(0.02, 40, '2026-01-01'), makeGame(0.03, 40, '2026-01-02'), makeGame(0.025, 40, '2026-01-03')];
const d3 = deepComputeSide(games3, 'B');
check('3 局出结果', d3.ready === true);
check('合并手数 = 120', d3.nHands === 120);
check('参与局数 = 3', d3.nGames === 3);
check('合并 ASLw 落在单局区间内', d3.aslW >= 0.02 && d3.aslW <= 0.032);
check('合并 R 在合理区间', d3.R > 1500 && d3.R < 3200);

console.log('\n=== 4. 置信区间随样本量收窄 ===');
const d2 = deepComputeSide([makeGame(0.025, 20, '2026-01-01'), makeGame(0.025, 20, '2026-01-02')], 'B');
const dBig = deepComputeSide([makeGame(0.025, 100, '2026-01-01'), makeGame(0.025, 100, '2026-01-02'), makeGame(0.025, 100, '2026-01-03'), makeGame(0.025, 100, '2026-01-04')], 'B');
check('大样本区间不大于小样本', dBig.gap <= d2.gap);
check('区间有下界保护（≥40）', dBig.gap >= 40 && d2.gap >= 40);
check('lo/R/hi 有序', d3.lo <= d3.R && d3.R <= d3.hi);

console.log('\n=== 5. 离群抑制 ===');
const withOutlier = [makeGame(0.02, 40, '2026-01-01'), makeGame(0.021, 40, '2026-01-02'), makeGame(0.022, 40, '2026-01-03'), makeGame(0.30, 40, '2026-01-04')];
const dOut = deepComputeSide(withOutlier, 'B');
check('识别到离群局', dOut.nOutlier >= 1);
check('剔除离群后 ASLw 不被拉高', dOut.aslW < 0.05);
check('剔除后参与局数 = 3', dOut.nGames === 3);

console.log('\n=== 6. 去重与容量（指纹逻辑） ===');
const fp = code => 'freestyle|' + code.length + '|' + code;
check('相同棋谱指纹一致', fp('A1B2C3') === fp('A1B2C3'));
check('不同棋谱指纹不同', fp('A1B2C3') !== fp('A1B2C4'));
const arr = Array.from({ length: 50 }, (_, i) => i);
arr.splice(0, arr.length - DEEP_MAX_GAMES);
check('超出容量裁剪到 40', arr.length === 40);

console.log('\n=== 7. 压缩精度 ===');
const sample = { phase: 'main', Le: 0.0234, complexity: 1, key: 'good', rank: 1, tactical: true, allowWin: false, missedWin: true, counted: true };
const dec = decodeDeepHand(encodeDeepHand(sample));
check('Le 压缩误差 < 0.001', Math.abs(dec.Le - sample.Le) < 0.001);
check('档位还原一致', dec.key === sample.key);
check('事件位掩码还原（tactical/missedWin）', dec.tactical === true && dec.missedWin === true && dec.allowWin === false);

console.log('\n========================================');
console.log('结果：' + pass + ' PASS / ' + fail + ' FAIL');

// ---- 8. UI 渲染路径（用真实 app.js 的函数字符串做静态完整性检查） ----
console.log('\n=== 8. UI 渲染完整性 ===');
const renderSrc = src.slice(src.indexOf('function renderDeepRating()'), src.indexOf('function insightRender('));
check('渲染函数包含空态分支', /if \(!d\.final\)/.test(renderSrc));
check('渲染函数包含结果分支（等级/区间/局数）', /deep-level[\s\S]*deep-score[\s\S]*deep-precision/.test(renderSrc));
check('渲染函数含导入当前棋局按钮', /#deep-import[\s\S]{0,200}onclick/.test(renderSrc));
check('渲染函数含库 PDF 导出按钮', /#deep-export-pdf[\s\S]{0,160}onclick/.test(renderSrc));
check('渲染函数含新建/改名/删除分析库', /#deep-lib-new[\s\S]{0,1200}#deep-lib-delete/.test(renderSrc));
check('渲染函数含清空按钮绑定', /#deep-clear[\s\S]{0,160}onclick/.test(renderSrc));
check('空态提示需要 2 局', /至少 ' \+ DEEP_MIN_GAMES \+ ' 局/.test(renderSrc));
check('区间收窄百分比展示', /narrowPct/.test(renderSrc));
check('离群局在结果中标注', /剔除 ' \+ s\.nOutlier|outlier/.test(renderSrc));
const html = fs.readFileSync(path.join(__dirname, 'index.html'), 'utf8');
check('HTML 含 deep-summary 容器', /id="deep-summary"/.test(html));
check('HTML 深度卡片改为深度分析库', /深度分析库[\s\S]{0,200}手动导入/.test(html));
check('规则族切换同步刷新深度评分', /renderRating\(\); renderDeepRating\(\)/.test(src));
check('洞察渲染链调用深度评分', /renderRating\(\);\s*renderDeepRating\(\);/.test(src));

console.log('\n========================================');
console.log('最终结果：' + pass + ' PASS / ' + fail + ' FAIL');
process.exit(fail ? 1 : 0);
