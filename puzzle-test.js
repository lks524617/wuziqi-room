/* 解题功能回归：题库数据合法性 + 引擎对弈解题契约 + UI 接入 + 网站题还原。 */
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const src = fs.readFileSync(path.join(__dirname, 'app.js'), 'utf8');

let pass = 0, fail = 0;
function check(name, cond, detail) {
  if (cond) { pass++; console.log('PASS ' + name); }
  else { fail++; console.log('FAIL ' + name + (detail ? ' — ' + detail : '')); }
}

// ---- 1) 题库数据 ----
global.window = {};
eval(fs.readFileSync(path.join(__dirname, 'puzzles-data.js'), 'utf8'));
const P = window.QJ_PUZZLES;
check('题库已生成且题量充足', P && P.v === 1 && P.answerCount >= 5000 && P.engineCount > 0,
  P && (P.answerCount + '/' + P.engineCount));
check('静态题集数据完整（保留正解序列作题库快照）', P.sets.length >= 4 && P.sets.every(s =>
  s.mode === 'answer' && s.count > 0 && s.items.length === s.count &&
  s.items.every(it => Array.isArray(it.b) && Array.isArray(it.w) && Array.isArray(it.l) && it.l.length > 0)));
{
  let bad = 0, overlap = 0;
  for (const s of P.sets) for (const it of s.items) {
    for (const pt of [...it.b, ...it.w, ...it.l.map(x => [x[0], x[1]])]) {
      if (pt[0] < 0 || pt[0] > 14 || pt[1] < 0 || pt[1] > 14) bad++;
    }
    const keys = new Set(it.b.map(p => p.join(',')).concat(it.w.map(p => p.join(','))));
    if (keys.size !== it.b.length + it.w.length) overlap++;
  }
  check('全部题目坐标合法且黑白不重叠', bad === 0 && overlap === 0, '非法' + bad + ' 重叠' + overlap);
}
check('网站题集含 8 个题集', P.webSets.length === 8 && P.webSets.every(s => s.mode === 'engine' && s.file));

// ---- 2) 引擎对弈解题契约 ----
check('玩家落子后由引擎执对手方应手',
  /function puzzleBoardClick[\s\S]{0,900}puzzlePlace\(x, y, puzzleMyColor\)[\s\S]{0,400}puzzleEngineRespond\(\)/.test(src));
check('引擎请求区分对手应手与玩家提示',
  /purpose: 'puzzle-opponent'/.test(src) && /purpose: 'puzzle-hint'/.test(src) &&
  /aiColor: aiColor/.test(src));
check('胜负按真实棋盘五连判定，不再逐手比对预设答案',
  /G\.winResult\(puzzleState\.board, x, y, 'forbidden'\)/.test(src) &&
  !/puzzleAnswerMove/.test(src) && !/puzzleOwnerOf/.test(src));
check('失败收错题、获胜移出错题',
  /puzzleFail\([^)]*true\)/.test(src) && /puzzleClearWrongIfSolved\(\)/.test(src));

// 旧实现复现：旧版只有「一步一选」判定，不含引擎对手应手分支。
let oldFailed = false;
try {
  new Function('oldSrc', `
    if (!/function puzzleEngineJudge\\(/.test(oldSrc)) throw new Error('no old judge');
    if (/function puzzleEngineRespond\\(/.test(oldSrc)) throw new Error('old has opponent');
  `)(src);
} catch (e) { oldFailed = true; }
check('旧实现只有一步一选判定（新实现已复现并修掉）', oldFailed);

// ---- 3) UI / 路由接入 ----
const html = fs.readFileSync(path.join(__dirname, 'index.html'), 'utf8');
check('导航含解题入口（桌面/移动/快切）',
  /href="#\/puzzle" data-nav="puzzle"/.test(html) &&
  /href="#\/puzzle" data-mmode="puzzle"/.test(html));
check('解题视图已接入，题库改为按需加载',
  /id="view-puzzle"/.test(html) &&
  /puzzles-data\.js\?v=/.test(src) &&
  !/puzzles-data\.js\?v=/.test(html));
check('路由与 showView 覆盖 puzzle',
  /parts\[0\] === 'puzzle'.*puzzleEnter\(\)/.test(src) &&
  /'insight', 'puzzle', 'library'/.test(src));
check('页面文案已改成引擎对手口径',
  /引擎执另一方当对手实时应手/.test(html) &&
  /引擎执另一方自动应手/.test(html) &&
  !/引擎验证是否为当前最佳手/.test(html));
check('引擎判定复用 worker 的 ai 命令',
  /cmd: 'ai', token: token, moves:/.test(src) &&
  /puzzleOnWorkerMessage/.test(src));

console.log('\n通过 ' + pass + ' 项，失败 ' + fail + ' 项');
process.exit(fail ? 1 : 0);
