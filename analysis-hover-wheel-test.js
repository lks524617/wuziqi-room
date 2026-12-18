/* 拆棋悬停变化「滚轮逐步展开 + 变化棋子与真实落子同款」回归：
   1) 滚轮：anStepHover 向下揭示下一手、向上退回、换候选重置第1手、到头不溢出、空候选无动作
   2) wheel 事件只在命中候选时 preventDefault（不命中时让页面正常滚动），调用 anDraw/renderAnPV
   3) 同款棋子：变化棋子用 anPaintStoneBody（drawBoard 同款），同半径 cell*.455，最后一手带圆点
   4) PV 卡：滚轮展开 N/M 手、未揭示手淡化（is-shown 类）、非悬停时不淡化
   5) 版本三处一致 + 提示文案更新
   末尾用 new Function 跑旧实现，断言旧逻辑确实会画半透明小棋子（复现用户报的「子和已下的不一样」）。 */
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const appSrc = fs.readFileSync(path.join(__dirname, 'app.js'), 'utf8');
const html = fs.readFileSync(path.join(__dirname, 'index.html'), 'utf8');
const css = fs.readFileSync(path.join(__dirname, 'styles.css'), 'utf8');
const mobileCss = fs.readFileSync(path.join(__dirname, 'mobile.css'), 'utf8');
const version = JSON.parse(fs.readFileSync(path.join(__dirname, 'version.json'), 'utf8'));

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

console.log('=== 1. 滚轮逐步展开 anStepHover（运行时）===');
{
  const pv3 = [{x:7,y:7},{x:7,y:8},{x:8,y:8}];
  const sb = { anHoverCand: 0, anHoverStep: 1, anCands: [{ pv: pv3 }] };
  vm.createContext(sb);
  vm.runInContext(grab('anStepHover', appSrc), sb);
  // 向下逐步揭示
  sb.anHoverStep = 1;
  check('初始第1手', sb.anHoverStep === 1);
  check('下滚→2', sb.anStepHover(120) && sb.anHoverStep === 2);
  check('下滚→3', sb.anStepHover(120) && sb.anHoverStep === 3);
  check('末手继续下滚循环回第1手（不再下拉页面）', sb.anStepHover(120) === true && sb.anHoverStep === 1);
  check('上滚从第1手回末手（循环）', sb.anStepHover(-120) === true && sb.anHoverStep === 3);
  check('上滚→2', sb.anStepHover(-120) && sb.anHoverStep === 2);
  check('上滚→1', sb.anStepHover(-120) && sb.anHoverStep === 1);
  check('第1手继续上滚循环回末手', sb.anStepHover(-120) === true && sb.anHoverStep === 3);
  // 未命中候选：step 保持不变
  sb.anHoverCand = -1; sb.anHoverStep = 3;
  check('没命中候选滚轮无动作', sb.anStepHover(120) === false && sb.anHoverStep === 3);
  // 单手 PV（无后续）不响应
  sb.anHoverCand = 0; sb.anHoverStep = 1; sb.anCands = [{ pv: [{x:7,y:7}] }];
  check('PV 只有1手滚轮无动作', sb.anStepHover(120) === false);
  // 长 PV 截断到 19：从第1手下滚一次到第2手
  sb.anCands = [{ pv: Array.from({length:30},(_,i)=>({x:i%15,y:Math.floor(i/15)})) }];
  sb.anHoverStep = 1;
  sb.anStepHover(120); check('长变化揭示到第2手（封顶19不越界）', sb.anHoverStep === 2, 'step=' + sb.anHoverStep);
  sb.anHoverStep = 19;
  check('第19手再下滚循环回第1手', sb.anStepHover(120) === true && sb.anHoverStep === 1);
}

console.log('=== 1b. 换候选重置第1手 anUpdateHover（运行时）===');
{
  const sb = { N: 15, anCands: [{ win:.9, pv:[{x:7,y:7},{x:7,y:8}] }, { win:.1, pv:[{x:9,y:9},{x:8,y:9}] }],
    anScanPoints: [], anMode: 'analysis', anHover: null, anHoverCand: 0, anHoverStep: 4, anHoverScan: null,
    anCandCount: () => 6 };
  vm.createContext(sb);
  vm.runInContext(grab('anUpdateHover', appSrc) + '\n' + grab('anClearHover', appSrc), sb);
  sb.anUpdateHover(7, 7); // 同一候选（首点 7,7），step 不变
  check('悬停同一候选 step 保持', sb.anHoverStep === 4);
  sb.anUpdateHover(9, 9); // 换候选 → 重置
  check('换候选 step 重置为1', sb.anHoverCand === 1 && sb.anHoverStep === 1);
  sb.anClearHover();
  check('离开棋盘 step 重置为1', sb.anHoverStep === 1 && sb.anHoverCand === -1);
}

console.log('=== 2. wheel 事件绑定 ===');
check('canvas 绑定 wheel 事件', /canvas\.addEventListener\('wheel'/.test(appSrc));
check('wheel 用 passive:false 才能 preventDefault', /'wheel'[\s\S]{0,260}\{ passive: false \}/.test(appSrc));
check('未命中候选时放行页面滚动', /addEventListener\('wheel'[\s\S]{0,120}anHoverCand < 0\) return/.test(appSrc));
check('滚轮调 anStepHover', /anStepHover\(e\.deltaY\)/.test(appSrc));
check('滚轮变更后重绘棋盘与卡片', /anStepHover\(e\.deltaY\)[\s\S]{0,160}anDraw\(\); renderAnPV\(\)/.test(appSrc));

console.log('=== 2b. wheel 回调运行时（从源码抽回调体实跑）===');
{
  const m = appSrc.match(/canvas\.addEventListener\((.wheel.),\s*e => \{([\s\S]*?)\n      \}, \{ passive: false \}\)/);
  check('能从源码抽出 wheel 回调体', !!m);
  if (m) {
    const body = m[2];
    let prevented = false, draws = 0, pvR = 0;
    const sb = { anHoverCand: 0, anStepHover: () => true, anDraw: () => draws++, renderAnPV: () => pvR++,
      e: { deltaY: 120, preventDefault: () => { prevented = true; } } };
    vm.createContext(sb);
    const fn = vm.runInContext('(function(e){' + body + '})', sb);
    fn(sb.e);
    check('命中候选：拦截滚动+重绘棋盘+卡片', prevented && draws === 1 && pvR === 1);
    prevented = false; draws = 0; pvR = 0; sb.anHoverCand = -1;
    fn(sb.e);
    check('未命中候选：放行滚动不重绘', !prevented && draws === 0 && pvR === 0);
    // 命中候选时即使 anStepHover 返回 false 也一律拦截（页面绝不下拉）
    prevented = false; draws = 0; pvR = 0; sb.anHoverCand = 0; sb.anStepHover = () => false;
    fn(sb.e);
    check('命中候选一律拦截页面滚动（含边界）', prevented && draws === 0 && pvR === 0);
  }
}

console.log('=== 3. 变化棋子与真实落子同款 ===');
check('存在共用棋子本体渲染 anPaintStoneBody', /function anPaintStoneBody\(/.test(appSrc));
check('drawBoard 调用共用渲染', /anPaintStoneBody\(ctx, x, y, R, c, useStoneTex, T, POOL\)/.test(appSrc));
check('anDrawVariation 调用共用渲染（同款）', grab('anDrawVariation', appSrc).indexOf('anPaintStoneBody(ctx, x, y, R, c, useStoneTex, T, POOL)') >= 0);
check('变化棋子半径与真实落子同为 .455', /const R = cell \* \.455/.test(appSrc));
check('变化只揭示前 shown 手', /const shown = Math\.max\(1, Math\.min\(typeof step/.test(appSrc));
check('最后一手画「刚落子」圆点', /ctx\.arc\(lx, ly, R \* \.19/.test(appSrc));
check('anDraw 把 anHoverStep 传给变化绘制', /anDrawVariation\(ctx, px, py, cell, hvCand\.pv, anMoves\.length, hvCand\.win, anHoverStep\)/.test(appSrc));
check('旧代码半透明小棋子已移除（无 globalAlpha 渐变）', !/globalAlpha\s*=\s*i === 0 \? \.92/.test(appSrc));
check('旧代码 rVar 小棋子已移除', !/rVar\s*=\s*cell \* \.4\b/.test(appSrc));

console.log('=== 3b. 同款棋子运行时（假 ctx 实跑，逐步展开）===');
{
  let fillTexts = [], arcs = [];
  const grad = { addColorStop() {} };
  const ctx = new Proxy({}, {
    get(t, k) {
      if (k === 'createRadialGradient' || k === 'createLinearGradient') return () => grad;
      if (k === 'fillText' || k === 'strokeText') return txt => fillTexts.push(String(txt));
      if (k === 'arc') return (x,y,r) => arcs.push(r);
      if (typeof k === 'string' && ['save','restore','setLineDash','beginPath','moveTo','lineTo','stroke','fill','fillRect','clip','drawImage','rect'].includes(k)) return () => {};
      return t[k];
    },
    set(t, k, v) { t[k] = v; return true; }
  });
  const theme = { pieces: { shadow:'#000', black:['#444','#111','#000'], white:['#fff','#eee','#ccc'],
    blackStroke:'#000', whiteStroke:'#888', blackHi:'#fff', whiteHi:'#fff',
    blackNum:'#fff', whiteNum:'#000', blackDot:'#fff', whiteDot:'#000' } };
  const sb = { B:1, W:2, anCandWinText: w => (w==null?'—':Math.round(w*100)+'%'),
    BOARD_THEMES:{ classic: theme }, boardThemeKey:'classic', skinPool:()=>({ ready:false }) };
  vm.createContext(sb);
  vm.runInContext(grab('anPaintStoneBody', appSrc) + '\n' + grab('anDrawVariation', appSrc), sb);
  const px = x=>40+x*36, py = y=>40+y*36, cell = 36;
  const pv = [{x:7,y:7},{x:7,y:8},{x:8,y:8},{x:8,y:9}];
  // step=1：只揭示首手
  fillTexts = []; arcs = [];
  let threw = false;
  try { sb.anDrawVariation(ctx, px, py, cell, pv, 0, 0.95, 1); } catch(e) { threw = true; console.log('  step1 err', e.message); }
  check('step1 实跑不抛错', !threw);
  check('step1 只写首手胜率 95%', fillTexts.filter(t=>t==='95%').length===1 && !fillTexts.includes('2'));
  check('step1 棋子用同款半径 .455*cell', arcs.some(r=>Math.abs(r-cell*.455)<1e-6), arcs.join(','));
  // step=3：揭示到第三手
  fillTexts = []; arcs = [];
  try { sb.anDrawVariation(ctx, px, py, cell, pv, 0, 0.95, 3); } catch(e) { threw = true; }
  check('step3 实跑不抛错', !threw);
  check('step3 写 95%/2/3 三手', fillTexts.includes('95%') && fillTexts.includes('2') && fillTexts.includes('3') && !fillTexts.includes('4'));
  // 全部棋子同尺寸（无小一号半透明子）：所有 arc 半径都应是 R 或它下面的固定比例
  const R = cell * .455;
  const shapeRs = [R, R*.985, R*.93, R*.19];
  const isShapeR = r => shapeRs.some(sr => Math.abs(r - sr) < 1e-6);
  check('所有绘制半径都来自同款棋子渲染', arcs.every(isShapeR), arcs.join(','));
}

console.log('=== 4. PV 卡片逐步展开提示 ===');
check('PV 卡显示滚轮展开 N/M', /' · 滚轮展开 ' \+ revealN \+ '\/' \+ max \+ ' 手'/.test(appSrc));
check('非悬停时整条都算已显示（不淡化）', /const revealN = hovering \? Math\.min\(anHoverStep, max\) : max/.test(appSrc));
check('未揭示手 is-shown 类', /i < revealN \? ' is-shown' : ''/.test(appSrc));
check('桌面样式淡化未揭示手', /\.an-pv-step:not\(\.is-shown\)\{opacity:\.34/.test(css));
check('手机样式淡化未揭示手', /html\.is-mobile #view-analysis \.an-pv-step:not\(\.is-shown\)/.test(mobileCss));

console.log('=== 5. 版本与文案 ===');
const appBuild = (appSrc.match(/const QJ_BUILD = '([^']+)'/) || [])[1];
const htmlBuild = (html.match(/var BUILD = '([^']+)'/) || [])[1];
check('app.js QJ_BUILD = version.build', appBuild === version.build, appBuild + ' vs ' + version.build);
check('index.html BUILD = version.build', htmlBuild === version.build, htmlBuild + ' vs ' + version.build);
check('index app.js?v = version.app.js', new RegExp('app\\.js\\?v=' + version.resources['app.js']).test(html));
check('index styles.css?v 一致', new RegExp('styles\\.css\\?v=' + version.resources['styles.css']).test(html));
check('index mobile.css?v 一致', new RegExp('mobile\\.css\\?v=' + version.resources['mobile.css']).test(html));
check('app.js 版本三处一致（index.html 引用 == version.json）', (() => {
  const html = fs.readFileSync(path.join(__dirname, 'index.html'), 'utf8');
  const mv = /app[.]js[?]v=(\d+)/.exec(html);
  return mv && mv[1] === version.resources['app.js'];
})());
check('提示文案写明滚轮逐步展开', /滚轮逐步展开/.test(html));

console.log('=== 6. 旧 bug 复现（旧实现画半透明小棋子）===');
{
  // 旧版 anDrawVariation 的画法：小一号半径 + globalAlpha 半透明，和真实棋子不同款
  const oldPaint = new Function('cell','i','ctx','rFull','rVar',
    'var r = i===0?rFull:rVar; ctx.globalAlpha = i===0?.92:Math.max(.32,.72-i*.022); return r;');
  const cell = 36, rFull = cell*.455, rVar = cell*.4;
  const fake = {};
  check('旧实现第2手用更小半径 rVar=14.4（复现「子不一样大」）',
    Math.abs(oldPaint(cell,1,fake,rFull,rVar) - cell*.4) < 1e-6);
  check('旧实现设置半透明 globalAlpha（复现「子半透明」）',
    Math.abs(fake.globalAlpha - Math.max(.32,.72-1*.022)) < 1e-6);
  check('新实现同半径不区分大小（已修复）', /const R = cell \* \.455/.test(appSrc) && !/rVar/.test(appSrc));
}

console.log('');
console.log('通过 ' + pass + ' 项，失败 ' + fail + ' 项');
process.exit(fail ? 1 : 0);
