/* 点击可靠性回归：确保「开始洞察」不会因为绑定失效/异常而静默无响应。
 * 覆盖 4 件事：
 *  1) 按钮走 document 级捕获委托（绑定失效也能点）；
 *  2) 全局未捕获异常写到页面顶部红条（可见、可截图反馈）；
 *  3) 录入页印有构建号（截图即可确认跑的是哪一版）；
 *  4) 构建号三处一致。 */
'use strict';
const fs = require('fs');
const html = fs.readFileSync('index.html', 'utf8');
const app = fs.readFileSync('app.js', 'utf8');
let pass = 0, fail = 0;
function check(name, ok) {
  if (ok) { pass++; console.log('PASS ' + name); }
  else { fail++; console.log('FAIL ' + name); }
}

check('开始洞察用 document 捕获委托', /document\.addEventListener\('click', function \(e\) \{[\s\S]{0,400}closest\('#insight-start, #insight-demo'\)/.test(app) && /\}, true\);/.test(app));
check('已移除按钮直接 onclick 绑定（避免重复触发）', !/\$\('#insight-start'\)\.onclick/.test(app) && !/\$\('#insight-demo'\)\.onclick/.test(app));
check('委托里调用 insightStart', /if \(hit\.id === 'insight-start'\) insightStart\(\);/.test(app));
check('insightStart 有 try/catch 兜底', /function insightStart\(\) \{\s*try \{ insightStartCore\(\); \}[\s\S]{0,120}qjReportError\('开始洞察失败'/.test(app));
check('顶部红条容器存在', /<div id="qj-banner" hidden><\/div>/.test(html));
check('红条样式存在', /#qj-banner\{position:fixed/.test(fs.readFileSync('styles.css', 'utf8')));
check('异常写入红条', /function qjReportError[\s\S]{0,600}qjBanner\(text\)/.test(app));
check('全局 error 监听', /window\.addEventListener\('error'/.test(app));
check('全局 unhandledrejection 监听', /window\.addEventListener\('unhandledrejection'/.test(app));
check('录入页构建号元素存在', /id="ie-build"/.test(html));
check('构建号回填', /\$\('#ie-build'\)[\s\S]{0,80}textContent = '界面 ' \+ QJ_BUILD/.test(app));
check('异常信息带构建号', /'（界面 ' \+ QJ_BUILD \+ '）'/.test(app));

const htmlBuild = (html.match(/var BUILD = '([^']+)'/) || [])[1] || '';
const appBuild = (app.match(/const QJ_BUILD = '([^']+)'/) || [])[1] || '';
const jsonBuild = (JSON.parse(fs.readFileSync('version.json', 'utf8')) || {}).build || '';
check('构建号三处一致', !!htmlBuild && htmlBuild === appBuild && appBuild === jsonBuild);

console.log('\n通过 ' + pass + ' 项，失败 ' + fail + ' 项');
process.exit(fail ? 1 : 0);
