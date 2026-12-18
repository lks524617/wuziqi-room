/* 把《漱星阁开局指南 2026/10/25》的版面结构解析成运行时开局库。
 * 输入：workbuddy-pdf -f structure 生成的 JSON（临时文件）
 * 输出：openings-data.js（浏览器直接引入）
 */
'use strict';
const fs = require('fs');
const path = require('path');

const STRUCTURE = process.argv[2] || 'C:/Users/Administrator/AppData/Local/Temp/qj-opening-pdf/structure.json';
const OUTPUT = process.argv[3] || path.join(__dirname, 'openings-data.js');
const data = JSON.parse(fs.readFileSync(STRUCTURE, 'utf8'));
const ORIGIN = 69.69, STEP = 20.01;

function allRuns(sec) {
  const out = [];
  const walk = b => {
    if (!b) return;
    if (Array.isArray(b.runs)) out.push(...b.runs);
    if (Array.isArray(b.columns)) b.columns.forEach(c => (c.blocks || []).forEach(walk));
    if (Array.isArray(b.cells)) b.cells.forEach(c => (c.paragraphs || []).forEach(walk));
  };
  (sec.blocks || []).forEach(walk);
  (sec.body_regions || []).forEach(r => Array.isArray(r.columns) && r.columns.forEach(c => (c.blocks || []).forEach(walk)));
  return out;
}
function grid(box) {
  const cx = box.x + box.width / 2, cy = box.y + box.height / 2;
  const x = Math.round((cx - ORIGIN) / STEP), y = Math.round((cy - ORIGIN) / STEP);
  return (x >= 0 && x < 15 && y >= 0 && y < 15) ? [x, y] : null;
}
function normalizeLabels(text) {
  // "a6 a5" -> ["a6","a5"]; "c 11" -> ["c11"]; "c 9 ?" -> ["c9?"]
  const raw = text.replace(/\s+/g, '');
  const out = [];
  let m;
  const re = /([ac])(\d{1,2})(\?|')?/g;
  while ((m = re.exec(raw))) out.push({ label: m[0], type: m[1], n: Number(m[2]), unsure: !!m[3] || /\?/.test(text) });
  return out;
}
function parseEval(text) {
  const clean = text.replace(/\s+/g, '');
  if (/其余黑败/.test(clean)) return { n: 0, verdict: '其余黑败' };
  const m = clean.match(/^(\d+)(?:-(\d+))?打?(黑胜|黑败|黑近胜|黑小优|偏黑|平衡|偏白|白近胜|白小优|白大优|黑大优|白有望胜|黑有望胜|(\d+)%)?/);
  if (!m) return null;
  let verdict = m[3] || (m[4] ? (Number(m[4]) >= 50 ? '偏黑' : '偏白') : '平衡');
  // 评分文字里偶尔把「打」吞进词组，做一次兜底
  if (!m[3] && !m[4]) return null;
  return { n: Number(m[1]), to: m[2] ? Number(m[2]) : undefined, verdict };
}

const openings = [];
for (const sec of data.sections) {
  const runs = allRuns(sec);
  const groupRun = runs.find(r => Number(r.size_points) === 30 && /[\u4e00-\u9fa5]{2}/.test(r.text));
  const nameRun = runs.find(r => Number(r.size_points) === 24 && /[\u4e00-\u9fa5]{2}/.test(r.text));
  if (!groupRun || !nameRun) continue;
  const group = groupRun.text.trim(), name = nameRun.text.trim();
  const stones = [], aPoints = [], cPoints = [], evals = [];
  for (const r of runs) {
    const t = r.text.trim();
    if (!t) continue;
    const isEval = r.box.x > 390 && Number(r.size_points) === 16;
    if (isEval) {
      const e = parseEval(t);
      if (e) evals.push(e);
      continue;
    }
    if (r.box.x > 390) continue; // 页脚页码等
    const size = Number(r.size_points);
    // 手数只用 16.51 号字：白字/黑字的手数标在棋子上。一个 run 可能含两个
    // 手数（如「2 4」），按 STEP 逐个拆开定位。
    // 关键：15.3 号黑色纯数字是 a 点编号（如瑞险的 a2），绝不能当手数，
    // 否则会把真正的黑 3 挤掉，AI 按污染数据走出错误定式。
    if (size === 16.51 && /^[\d\s]+$/.test(t)) {
      const nums = t.match(/\d+/g) || [];
      const y = Math.round((r.box.y + r.box.height / 2 - ORIGIN) / STEP);
      nums.forEach((s, i) => {
        const x = Math.round((r.box.x + i * STEP + 3.2 - ORIGIN) / STEP);
        if (x >= 0 && x < 15 && y >= 0 && y < 15) stones.push({ n: Number(s), x, y });
      });
      continue;
    }
    // 15.3 号黑色纯数字是 a 打点编号的延续（a1 一般写成绿色 a1，
    // 后面的 a2/a3 只写数字），归到 a 点，不能丢弃也不能当手数。
    if (size === 15.3 && /^[\d\s']+$/.test(t) && r.color === '#0000') {
      const p = grid(r.box);
      if (p) aPoints.push({ x: p[0], y: p[1], n: Number(t.replace(/\D/g, '')) || 0 });
      continue;
    }
    const labels = normalizeLabels(t);
    if (!labels.length) continue;
    const p = grid(r.box);
    if (!p) continue;
    labels.forEach((lb, i) => {
      const x = Math.round((r.box.x + i * STEP + 5 - ORIGIN) / STEP);
      const y = p[1];
      const q = (x >= 0 && x < 15) ? [x, y] : p;
      if (lb.type === 'a') aPoints.push({ x: q[0], y: q[1], n: lb.n });
      else cPoints.push({ x: q[0], y: q[1], n: lb.n, unsure: lb.unsure });
    });
  }
  stones.sort((a, b) => a.n - b.n);
  if (stones.length < 3) continue;
  openings.push({
    id: group + '-' + name,
    group, name, page: sec.index + 1,
    moves: stones.map(s => [s.x, s.y]),
    a: aPoints.map(p => [p.x, p.y]),
    c: cPoints.map(p => [p.x, p.y, p.unsure ? 1 : 0]),
    evals: evals.map(e => [e.n, e.verdict, e.to || 0])
  });
}

const unique = new Map();
for (const o of openings) unique.set(o.id, o);
const list = [...unique.values()];
const out = '/* 漱星阁开局指南 2026/10/25 解析数据 · build-openings.js 自动生成，请勿手改 */\n' +
  'window.OPENING_DATA = ' + JSON.stringify({ version: 1, source: '漱星阁开局指南 2026/10/25', openings: list }) + ';\n';
fs.writeFileSync(OUTPUT, out, 'utf8');
console.log('openings:', list.length, 'bytes:', out.length);
console.log('sample:', JSON.stringify(list[0]));
console.log('with 2打平衡:', list.filter(o => o.evals.some(e => e[0] === 2 && e[1] === '平衡')).length);
console.log('with <=10打平衡:', list.filter(o => o.evals.some(e => e[0] > 0 && e[0] <= 10 && e[1] === '平衡')).length);
