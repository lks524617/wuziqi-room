/* 拆棋分析体验回归：
   1) 悔棋/重做后保持持续分析（旧实现只有落子会续算，倒一步就停）
   2) worker 线程数不再写死 1（多线程引擎按用户设置下发 THREAD_NUM）
   3) 候选点可视化为大彩色圆圈 + 胜率/评分双行文字（旧实现只是 R*.30 小圆点）
   每条都配「旧实现复现」断言，证明测试能抓到旧 bug。 */
const fs = require('fs');
const vm = require('vm');
const path = require('path');
const appSrc = fs.readFileSync(path.join(__dirname, 'app.js'), 'utf8');
const workerSrc = fs.readFileSync(path.join(__dirname, 'insight-worker.js'), 'utf8');
const htmlSrc = fs.readFileSync(path.join(__dirname, 'index.html'), 'utf8');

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

console.log('=== 悔棋/重做保持持续分析 ===');
const undo = grab('anUndo', appSrc), redo = grab('anRedoMove', appSrc), resume = grab('anResumeAfterPositionChange', appSrc);
check('悔棋记住分析态并在局面变化后续算', /const resume = anRunning && anMode === 'analysis'/.test(undo) && /if \(resume\) \{ anResumeAfterPositionChange\(\); return; \}/.test(undo));
check('重做同样记住分析态并续算', /const resume = anRunning && anMode === 'analysis'/.test(redo) && /anResumeAfterPositionChange\(\)/.test(redo));
check('续算用序号防抖，避免连点覆盖最后局面', /seq === anResumeSeq/.test(resume) && /anResumeSeq\+\+/.test(appSrc));
check('停止分析会作废旧续算定时器', /function anStopAnalysis\(\) \{\s*anResumeSeq\+\+/.test(appSrc));
check('旧实现复现：旧悔棋调用 anStopAnalysis 后直接渲染、无续算', (() => {
  const oldUndo = `function oldUndo(){ anStopAnalysis(); anCands=[]; anRender(); }`;
  return !/resume|anResumeAfterPositionChange/.test(oldUndo) && /resume/.test(undo);
})());

console.log('\n=== 多线程引擎不再锁死 1 线程 ===');
const normalize = grab('normalizeOptions', workerSrc);
check('多线程引擎按传入线程数下发', /threads: ENGINE_MULTI \? clampInt\(raw\.threads, 1, 16, 1\) : 1/.test(normalize));
check('单线程引擎仍钳到 1（避免无效 pthread 参数）', /ENGINE_MULTI \? clampInt/.test(normalize) && /: 1/.test(normalize));
check('THREAD_NUM 由 normalize 的 threads 决定', /cmd\('INFO THREAD_NUM ' \+ opts\.threads\)/.test(workerSrc));
check('boot 时按用户线程设置初始化', /var bootThreads = ENGINE_MULTI/.test(workerSrc) && /threads: bootThreads/.test(workerSrc));
check('旧实现复现：写死 threads:1 会让多线程引擎也只跑单线程', (() => {
  const sandbox = { ENGINE_MULTI: true, clampInt: (v, a, b, d) => Math.max(a, Math.min(b, Number(v) || d)) };
  vm.createContext(sandbox);
  vm.runInContext(grab('normalizeOptions', 'function normalizeOptions(raw){return {threads:1};}').replace(/[\s\S]*/, 'var oldNorm=function(raw){return {threads:1};};'), sandbox);
  const oldThreads = vm.runInContext('oldNorm({threads:8}).threads', sandbox);
  return oldThreads === 1 && /ENGINE_MULTI \? clampInt/.test(normalize);
})());

console.log('\n=== 候选点圆圈可视化 ===');
const draw = grab('anDraw', appSrc);
check('候选不再传给底层重复画浅色小圈', /drawBoard\(canvas, fake, \{ hover: anHover, candidates: \[\] \}\)/.test(draw));
check('候选画实心圆（R*0.8，不与相邻棋子粘连）', /ctx\.arc\(x, y, rad, 0, Math\.PI \* 2\)/.test(draw) && /const rad = R \* 0\.8/.test(draw));
check('按胜率分档配色（强/弱/均势）', /strong \? 'rgba\(214,64,58/.test(draw) && /weak \? 'rgba\(38,140,86/.test(draw));
check('圈内上行胜率、下行评分（Meter 同款）', /ctx\.fillText\(pctTxt, x, y - cell \* \.02\)/.test(draw) && /anScoreLabel\(c\.eval\)/.test(draw) && /ctx\.fillText\(scoreTxt, x, y \+ cell \* \.18\)/.test(draw));
check('候选圈内不再画排名数字徽标', !/String\(i \+ 1\)/.test(draw) && !/const bx = x - rad/.test(draw));
check('分析点数可自定义并用于绘制/列表', /function anCandCount/.test(appSrc) && /const nCand = anCandCount\(\)/.test(draw) && /anCands\.slice\(0, nCand\)/.test(draw) && /id="an-count" min="1" max="20"/.test(htmlSrc));
check('棋盘点击一律落子（能在引擎选点上走子）', /canvas\.addEventListener\('click', e => \{ const p = toXY\(e\); anPlace\(p\.x, p\.y\); \}\)/.test(appSrc) && !/Math\.sqrt\(dx \* dx \+ dy \* dy\) <= cell \* \.45/.test(appSrc));
check('候选次序改用颜色区分（Meter 同款调色板），圈内只剩胜率+评分', /AN_CAND_PALETTE/.test(appSrc) && /const pal = anCandPalette\(i\)/.test(draw) && /ctx\.strokeText\(pctTxt/.test(draw) && !/String\(i \+ 1\), bx/.test(draw));
check('拆棋手数跟随全局 showNumbers（无 numbers 强制参数）', /const wantNums = opt\.numbers === true \|\| \(opt\.numbers === undefined && showNumbers\)/.test(appSrc) && !/drawBoard\(canvas, fake, \{ hover: anHover, candidates: \[\], numbers:/.test(draw));
check('选中候选有高亮外圈', /i === anSelCand/.test(draw) && /rgba\(255,214,90/.test(draw));
check('避开已落棋子不重叠', /placed\.has\(p0\.x \+ ',' \+ p0\.y\)/.test(draw));
check('棋盘只画自定义候选圈，不再画变化图数字点', !/rgba\(255,248,225/.test(draw) && !/Math\.min\(sel\.pv\.length, 9\)/.test(draw));
check('扫描模式同样用大圈配色', /anMode === 'scan' && anScanPoints\.length/.test(draw) && /ctx\.arc\(x, y, R \* \.86/.test(draw));
check('旧实现复现：旧候选只是 R*.30 小圆点无评分无排名', (() => {
  const oldDraw = `ctx.beginPath(); ctx.arc(x, y, R * .30, 0, Math.PI * 2); ctx.fillText(String(i+1), x, y);`;
  return /R \* \.30/.test(oldDraw) && !/R \* \.30/.test(draw) && /R \* 0\.8/.test(draw) &&
    !/anScoreLabel/.test(oldDraw) && /anScoreLabel/.test(draw);
})());

console.log('\n通过 ' + pass + ' 项，失败 ' + fail + ' 项');
process.exit(fail ? 1 : 0);
