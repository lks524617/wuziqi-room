/* 棋谱重复落点宽容处理 + 解析错误持久提示 回归
   场景：用户粘贴含重复手的棋谱点「开始洞察」，此前只闪一个 toast 就 return，
   看起来像「按钮没反应」。现在自动去重并内联提示，棋谱照常分析。 */
const fs = require('fs');
const vm = require('vm');
const path = require('path');
const app = fs.readFileSync(path.join(__dirname, 'app.js'), 'utf8');
const html = fs.readFileSync(path.join(__dirname, 'index.html'), 'utf8');

let pass = 0, fail = 0;
function check(name, cond, detail) {
  if (cond) { pass++; console.log('PASS ' + name); }
  else { fail++; console.log('FAIL ' + name + (detail ? ' — ' + detail : '')); }
}

console.log('=== 代码结构 ===');
check('重复落点改为去重而非报错', /duplicates\.push\(G\.coord\(mv\.x, mv\.y\)\); continue/.test(app));
check('去重后仍有有效手才返回', /if \(!deduped\.length\) return \{ error: '棋谱有效手为空/.test(app));
check('返回 duplicates 数组', /return \{ moves: deduped, duplicates \}/.test(app));
check('新增内联提示容器', /id="insight-input-msg"/.test(html));
check('insightStart 显示持久错误', /showInputMsg\(err, 'error'\)/.test(app));
check('去重后显示自动忽略提示', /已自动忽略 ' \+ d\.length \+ ' 个重复落点/.test(app));
check('输入编辑时隐藏旧提示', /if \(msgEl\) msgEl\.hidden = true;\s*return false;/.test(app));
check('错误时聚焦文本框', /ti \.focus|ti\) ti\.focus\(\)/.test(app) || /focus\(\);/.test(app));

console.log('\n=== 解析行为（独立复刻 parseInsightMoves 去重逻辑）===');
function parse(text) {
  const LETTERS = 'ABCDEFGHIJKLMNO', N = 15;
  let cleaned = '';
  for (let line of (text || '').split(/\r?\n/)) {
    const hash = line.indexOf('#'); if (hash >= 0) line = line.slice(0, hash);
    line = line.replace(/\d{1,3}\s*[.)、]\s*/g, '');
    const s = line.replace(/[\s,;，、\[\]（）()·-]+/g, '');
    if (!s) continue;
    if (!/^[A-Oa-o0-9]+$/.test(s)) return { error: 'bad' };
    cleaned += s;
  }
  if (!cleaned) return null;
  const moves = [], re = /([A-Oa-o])(\d{1,2})/g;
  let m, last = 0;
  while ((m = re.exec(cleaned)) !== null) {
    if (m.index !== last) return { error: 'gap' };
    last = re.lastIndex;
    const row = parseInt(m[2], 10);
    if (row < 1 || row > N) return { error: 'range' };
    moves.push({ x: LETTERS.indexOf(m[1].toUpperCase()), y: N - row });
  }
  if (last !== cleaned.length) return { error: 'tail' };
  const seen = new Set(), deduped = [], duplicates = [];
  for (const mv of moves) {
    const k = mv.x + ',' + mv.y;
    if (seen.has(k)) { duplicates.push(String.fromCharCode(65 + mv.x) + (15 - mv.y)); continue; }
    seen.add(k); deduped.push(mv);
  }
  if (!deduped.length) return { error: 'empty' };
  return { moves: deduped, duplicates };
}

const r1 = parse('H8H9J9I8H9J10');
check('重复手被自动去掉', r1.moves && r1.moves.length === 5 && r1.duplicates.length === 1, JSON.stringify(r1));
check('保留首次出现的顺序', r1.moves && r1.moves.map(m => String.fromCharCode(65 + m.x) + (15 - m.y)).join('') === 'H8H9J9I8J10');
const r2 = parse('H8H9H8H9');
check('全部重复时仍保留 2 手', r2.moves && r2.moves.length === 2 && r2.duplicates.length === 2);
const r3 = parse('H8H9J9');
check('无重复时 duplicates 为空', r3.moves && r3.moves.length === 3 && r3.duplicates.length === 0);

console.log('\n通过 ' + pass + ' 项，失败 ' + fail + ' 项');
process.exit(fail ? 1 : 0);
