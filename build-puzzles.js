/* 生成 puzzles-data.js：从 katagomo 本地题库 + renju.pages.dev 网站题库抽取解题数据。
 * 统一格式（全局 window.QJ_PUZZLES）：
 *   { v:1, sets:[{id,name,source,mode,level,count,items:[...]}], webSets:[...] }
 * 静态题（mode:'answer'）：item = [黑子坐标串, 白子坐标串, '先方B/W', '解答坐标串']
 *   坐标串每手 2 字符：列 A-O + 行 1-15（行号用 1-9,a-e 表示 10-14、f=15？见下）。
 *   为简单可靠，用 [col,row] 数字对数组：b=[[c,r],...], w=[[c,r],...], s='b'/'w', l=[[c,r],...]
 * 网站题（mode:'engine'）：只有 stones，落子后交给引擎判断是否最佳。
 */
const fs = require('fs');
const path = require('path');
const https = require('https');

const KATA = 'C:/Users/Administrator/Desktop/桌面版半步五子棋（仅katagomo）-1.2.2.2/dist/puzzles/';
const OUT = path.join(__dirname, 'puzzles-data.js');

// 坐标 "H8" → [col,row]，col 0-14(A-O)，row 0-14(题面 1-15)
function coord(s) {
  const m = /^([A-Oa-o])(\d{1,2})$/.exec(String(s).trim());
  if (!m) return null;
  const c = m[1].toUpperCase().charCodeAt(0) - 65;
  const r = 15 - Number(m[2]); // 题面第1行在顶部 → row 0
  return (r >= 0 && r < 15 && c >= 0 && c < 15) ? [c, r] : null;
}
function stones(s) {
  const out = [];
  const ms = String(s || '').match(/[A-Oa-o]\d{1,2}/g) || [];
  for (const m of ms) { const p = coord(m); if (p) out.push(p); }
  return out;
}
function answer(s) {
  const out = [];
  const ms = String(s || '').match(/[A-Oa-o]\d{1,2}/g) || [];
  for (const m of ms) { const p = coord(m); if (p) out.push(p); }
  return out;
}

// ---- 1) vcf-batch：带正解，静态判定 ----
const BATCH = [
  { file: 'vcf-batch-1001.json', name: 'VCF 基础训练', level: 2 },
  { file: 'vcf-batch-2002.json', name: 'VCF 进阶训练', level: 3 },
  { file: 'vcf-batch-3003.json', name: 'VCF 强化训练', level: 4 }
];
const sets = [];
let answerTotal = 0, skipped = 0;
for (const spec of BATCH) {
  const j = JSON.parse(fs.readFileSync(KATA + spec.file, 'utf8'));
  const items = [];
  for (const p of j.puzzles) {
    const b = stones(p.blackStones), w = stones(p.whiteStones);
    const m = /正解[：:](.+)$/m.exec(String(p.comment || ''));
    if (!m) { skipped++; continue; }
    const l = answer(m[1]);
    if (!b.length || !w.length || !l.length) { skipped++; continue; }
    // 正解序列必须黑先白后交替（首手=先方），长度至少 1
    const side = p.side === 'white' ? 'w' : 'b';
    items.push({ b, w, s: side, l });
  }
  sets.push({ id: spec.file.replace('.json', ''), name: spec.name, source: 'katagomo', mode: 'answer', level: spec.level, count: items.length, items });
  answerTotal += items.length;
}

// ---- 2) vcf-material：结构化，带解答序列 l（作为补充的中长题）----
{
  const j = JSON.parse(fs.readFileSync(KATA + 'vcf-material.json', 'utf8'));
  const items = [];
  for (const it of j.items) {
    if (!Array.isArray(it.b) || !Array.isArray(it.w) || !Array.isArray(it.l) || !it.l.length) { skipped++; continue; }
    const b = it.b.map(([c, r]) => [c, r]), w = it.w.map(([c, r]) => [c, r]);
    // l 元素 [c,r,player] player: 1=黑 2=白
    const l = it.l.map(([c, r, pl]) => [c, r, pl === 1 ? 'b' : 'w']);
    const side = it.a === 'white' ? 'w' : 'b';
    if (!l.some(x => x[2] === side)) { skipped++; continue; }
    items.push({ b, w, s: side, l, p: l.filter(x => x[2] === side).length });
  }
  sets.push({ id: 'vcf-material', name: 'VCF 实战精粹', source: 'katagomo', mode: 'answer', level: 4, count: items.length, items });
  answerTotal += items.length;
}

// ---- 3) 网站题库：只有 stones，mode:'engine' ----
const WEB_PICKS = [
  { key: '入门-一手詰', name: '入门-一手詰', file: 'puzzle/json/入门-一手詰_puzzle.json', level: 1 },
  { key: '入门-三手詰', name: '入门-三手詰', file: 'puzzle/json/入门-三手詰_puzzle.json', level: 2 },
  { key: '入门-五手詰', name: '入门-五手詰', file: 'puzzle/json/入门-五手詰_puzzle.json', level: 3 },
  { key: '入门-白先三手詰', name: '入门-白先三手詰', file: 'puzzle/json/入门-白先三手詰_puzzle.json', level: 2 },
  { key: '实战VCF', name: '实战 VCF', file: 'puzzle/json/实战VCF.json', level: 4 },
  { key: '黑先VCF', name: '黑先 VCF', file: 'puzzle/json/黑先VCF_puzzle.json', level: 3 },
  { key: '白先VCF', name: '白先 VCF', file: 'puzzle/json/白先VCF_puzzle.json', level: 3 },
  { key: '三手胜五子棋题解', name: '三手胜题解', file: 'puzzle/json/三手胜五子棋题解_puzzle.json', level: 2 }
];
const get = url => new Promise((res, rej) => {
  https.get(url, r => {
    let d = ''; r.setEncoding('utf8');
    r.on('data', c => d += c);
    r.on('end', () => res({ status: r.statusCode, body: d }));
  }).on('error', rej);
});

(async () => {
  const webSets = [];
  let engineTotal = 0;
  for (const spec of WEB_PICKS) {
    const rel = spec.file;
    if (!rel) { console.log('网站题集缺失', spec.name); continue; }
    const r = await get('https://renju.pages.dev/' + encodeURI(rel));
    if (r.status !== 200) { console.log('网站题集 HTTP', r.status, spec.name); continue; }
    let j;
    try { j = JSON.parse(r.body); } catch (e) { console.log('网站题集解析失败', spec.name); continue; }
    const items = [];
    for (const p of (j.puzzles || [])) {
      if (typeof p.stones !== 'string') continue;
      const ms = String(p.stones).match(/[A-Oa-o]\d{1,2}/g) || [];
      const b = [], w = [];
      // 网站 stones 是裸坐标序列，颜色信息缺失；多数题 side=1(黑先)，
      // 无法区分黑白时跳过（避免生成错误题面）。
      // 若题面带交换色标记则用之，否则残留到 side 与 parity 推断：
      // 网站题格式 stones 只是坐标串联，须看 mode/comment 是否含颜色。这里保守跳过。
      if (!ms.length) continue;
    }
    // 无颜色信息的题无法可靠还原题面，网站题改为「导入题面 URL」由前端解析；
    // 这里只保留元信息，实际 stones 在运行时从网站 JSON 拉取。
    webSets.push({ id: spec.key, name: spec.name, source: 'renju.pages.dev', mode: 'engine', level: spec.level, file: rel, count: (j.puzzles || []).length });
  }

  const out = {
    v: 1,
    builtAt: new Date().toISOString(),
    answerCount: answerTotal,
    engineCount: webSets.reduce((a, s) => a + s.count, 0),
    sets, webSets
  };
  const js = '/* 解题题库：由 build-puzzles.js 从 katagomo + renju.pages.dev 生成，勿手工编辑 */\n' +
    'window.QJ_PUZZLES = ' + JSON.stringify(out) + ';\n';
  fs.writeFileSync(OUT, js);
  console.log('生成', OUT, (js.length / 1024).toFixed(1) + 'KB');
  console.log('静态答案题', answerTotal, '网站引擎题', out.engineCount, '跳过', skipped);
})();
