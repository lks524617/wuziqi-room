/* 构建号一致性自检：防止「部署了但用户跑旧缓存代码」再次发生。
 * 三处构建号必须一致，否则新版本检测会失效或产生刷新循环。 */
'use strict';
const fs = require('fs');

const html = fs.readFileSync('index.html', 'utf8');
const app = fs.readFileSync('app.js', 'utf8');
let pass = 0, fail = 0;
function check(name, ok) {
  if (ok) { pass++; console.log('PASS ' + name); }
  else { fail++; console.log('FAIL ' + name); }
}

const htmlBuild = (html.match(/var BUILD = '([^']+)'/) || [])[1] || '';
const appBuild = (app.match(/const QJ_BUILD = '([^']+)'/) || [])[1] || '';
let jsonBuild = '';
try { jsonBuild = (JSON.parse(fs.readFileSync('version.json', 'utf8')) || {}).build || ''; } catch (e) {}

console.log('html=' + htmlBuild + ' app=' + appBuild + ' json=' + jsonBuild);
check('index.html 含构建号', !!htmlBuild);
check('app.js 含构建号', !!appBuild);
check('version.json 含构建号', !!jsonBuild);
check('三处构建号一致', htmlBuild && htmlBuild === appBuild && appBuild === jsonBuild);

check('app.js 暴露 window.QJ_BUILD', /window\.QJ_BUILD = QJ_BUILD/.test(app));
check('状态栏显示界面构建号', /'引擎 v22 已就绪，可以开始洞察。 · 界面 ' \+ QJ_BUILD/.test(app));
check('解析失败时状态栏持久报错', /'棋谱解析失败：' \+ err/.test(app));
check('自检脚本用 no-store 拉取 version.json', /version\.json\?t=' \+ Date\.now\(\)/.test(html) && /cache: 'no-store'/.test(html));
check('version.json 请求透传 sharecode', /'&sharecode=' \+ encodeURIComponent\(sc\)/.test(html));
check('自检校验 HTML/脚本/已执行 QJ_BUILD 三处', /BUILD !== j\.build/.test(html) && /scriptVersion\(\) !== wantScript/.test(html) && /window\.QJ_BUILD !== j\.build/.test(html));
check('自检换 URL 强刷而不是原地 reload', /u\.searchParams\.set\('_v', wantV\)/.test(html) && /location\.replace\(u\.href\)/.test(html));
check('自检按构建号闸门防循环（不再受固定次数限制）', /lastBuild === mark/.test(html) && /sessionStorage\.setItem\(KEY, mark\)/.test(html) && !/attempts >= 2/.test(html));
check('自检在加载后触发并定时轮询', /setTimeout\(check, 1200\)/.test(html) && /setInterval\(check, (120000|20000)\)/.test(html));
check('评级卡标签已是 v18', /棋力评估 <span>v18/.test(html));

console.log('\n通过 ' + pass + ' 项，失败 ' + fail + ' 项');
process.exit(fail ? 1 : 0);
