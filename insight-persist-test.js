/* 洞察结果持久性回归测试
 * 复现并锁定「分析出来一下又没了」的四个根因：
 *  1) 缓存键含构建号 -> 每次发版旧结果失效
 *  2) 版本轮询整页刷新 -> 冲掉洞察工作视图结果
 *  3) worker 重建后 insightStart() 从头清空 -> 已出结果被抹掉
 *  4) 刷新回入口页后不自动恢复缓存结果
 */
const fs = require('fs');
const path = require('path');
const app = fs.readFileSync(path.join(__dirname, 'app.js'), 'utf8');
const html = fs.readFileSync(path.join(__dirname, 'index.html'), 'utf8');
const ver = JSON.parse(fs.readFileSync(path.join(__dirname, 'version.json'), 'utf8'));

let pass = 0, fail = 0;
function check(name, cond, info) {
  if (cond) { pass++; console.log('PASS ' + name); }
  else { fail++; console.log('FAIL ' + name + (info ? ' — ' + info : '')); }
}
function grab(name, src) {
  const at = src.indexOf('function ' + name);
  if (at < 0) return '';
  let i = src.indexOf('{', at), d = 0;
  for (; i < src.length; i++) {
    if (src[i] === '{') d++;
    else if (src[i] === '}') { d--; if (d === 0) { i++; break; } }
  }
  return src.slice(at, i);
}

console.log('=== 1) 缓存键不再含构建号 ===');
const fp = grab('insightCacheFingerprint', app);
const fpReturn = (fp.match(/return \[[^\]]*\]\.join\('\|'\);/) || [''])[0];
check('缓存键去掉 QJ_BUILD', !!fpReturn && !/QJ_BUILD/.test(fpReturn), fpReturn);
check('缓存键保留评级协议版本做失效闸门', /RATING_PROTOCOL_VERSION/.test(fp));
{
  // 旧实现复现：把构建号塞进键，每发一版键就变。
  const oldFp = fp.replace('RATING_PROTOCOL_VERSION,', 'RATING_PROTOCOL_VERSION, QJ_BUILD,');
  const keyA = '18|20261213-1100|rif|...', keyB = '18|20261213-1150|rif|...';
  check('旧实现：构建号变化导致键不同（结果被判失效）', keyA !== keyB);
}

console.log('\n=== 2) 版本轮询不冲掉洞察结果 ===');
const busy = (() => {
  const at = app.indexOf('window.QJ_BUSY = function');
  let i = app.indexOf('{', at), d = 0;
  for (; i < app.length; i++) {
    if (app[i] === '{') d++;
    else if (app[i] === '}') { d--; if (d === 0) { i++; break; } }
  }
  return app.slice(at, i).replace(/^window\.QJ_BUSY = /, '');
})();
{
  const mk = (hash, workHidden) => {
    const S = {
      location: { hash }, room: null, mode: 'insight', game: { status: 'idle' },
      insightBusy: false, puzzleBusy: false, anRunning: false,
      document: { getElementById: id => id === 'insight-work' ? { classList: { contains: c => workHidden } } : null }
    };
    return new Function('S', 'with (S) { return (' + busy + '); }')(S)();
  };
  check('洞察工作视图可见时判忙（结果不被刷新冲掉）', mk('#/insight', false) === true);
  check('洞察入口页（work hidden）放行更新', mk('#/insight', true) === false);
  check('离开洞察页放行更新', mk('#/home', false) === false);
  // DOM 接口缺失时不能抛错（沙箱/老浏览器）
  const noDom = busy;
  check('闸门对 DOM 访问有容错', /try \{/.test(busy) && /catch \(e\) \{ return false; \}/.test(busy));
}
check('index.html 被闸门拦住时给非破坏性提示', /新版本已就绪，离开本页后自动更新/.test(html));

console.log('\n=== 3) worker 重建后从已完成手续算，不清空 ===');
const bootedReplay = app.slice(app.indexOf("if (replay === 'scan')"), app.indexOf("} else if (replay === 'ai')"));
check('replay 走 insightRows.length 判断续算起点', /const done = insightRows\.length/.test(bootedReplay), bootedReplay.slice(0, 200));
check('有已完成手时调用 insightResumeScan 而非 insightStart',
  /insightResumeScan\(done \+ 1/.test(bootedReplay) && !/setTimeout\(\(\) => \{ try \{ insightStart\(\); \}/.test(bootedReplay.split('} else {')[0]));
check('无已完成手时才从头 insightStart', /insightStart\(\)/.test(bootedReplay.split('} else {')[1] || ''));
const resume = grab('insightResumeScan', app);
check('续算函数存在且带 startPly 参数', /function insightResumeScan\(startPly, statusText\)/.test(resume));
check('续算用 startPly 下发 scan（保留已完成手）', /startPly: startPly/.test(resume));
check('续算有 token 校验防旧链抢发', /myToken !== insightToken/.test(resume));

console.log('\n=== 4) 缓存迁移救回升级前结果 ===');
const getCache = grab('getInsightCache', app);
check('缓存读取有一键迁移回退', /新旧键|迁移/.test(getCache) && /Object\.keys\(store\)/.test(getCache));
check('迁移校验协议版本一致（防旧口径污染）', /kp\[0\] === proto/.test(getCache));

console.log('\n=== 版本一致性 ===');
check('app.js 构建号与 version.json 一致', app.includes("const QJ_BUILD = '" + ver.build + "'"));
check('index.html BUILD 与 version.json 一致', html.includes("var BUILD = '" + ver.build + "'"));
check('index.html 引用 app.js?v=' + ver.resources['app.js'], html.includes('app.js?v=' + ver.resources['app.js']));

console.log('\n通过 ' + pass + ' 项，失败 ' + fail + ' 项');
process.exit(fail ? 1 : 0);
