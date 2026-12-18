/* 每日棋评「已下线」回归：确认功能入口/路由/云调用/样式/云端依赖均已彻底移除，节约云服务资源点 */
const fs = require('fs');
const path = require('path');

let pass = 0, fail = 0;
function check(name, cond) {
  if (cond) { pass++; console.log('PASS ' + name); }
  else { fail++; console.log('FAIL ' + name); }
}
const read = f => fs.readFileSync(path.join(__dirname, f), 'utf8');
const html = read('index.html');
const src = read('app.js');
const css = read('styles.css');
const mcss = read('mobile.css');

check('HTML 无每日棋评页面', !/id="view-daily"/.test(html));
check('桌面导航无每日棋评', !/href="#\/daily"[^>]*data-nav="daily"/.test(html));
check('手机导航无棋评入口', !/data-nav="daily"/.test(html));
check('首页无每日棋评卡片', !/href="#\/daily"/.test(html) && !html.includes('每日棋评'));
check('上传表单已移除', !['daily-date', 'daily-title', 'daily-players', 'daily-event', 'daily-rule', 'daily-summary', 'daily-file']
  .some(id => html.includes('id="' + id + '"')));
check('PDF 阅读弹窗已移除', !/id="pdf-modal"/.test(html) && !/id="pdf-frame"/.test(html));

check('路由不再支持 daily 直达', !/parts\[0\] === 'daily'/.test(src) && !/'daily'/.test(src));
check('视图切换不含 daily', !/'library', 'daily'\]/.test(src));
check('无 wzq_daily_* 云函数调用', !/wzq_daily_(list|get|add|delete|admin)/.test(src));
check('无棋评状态与函数残留', !/dailyReviews|dailyAdminOk|dailyPdfUrl|loadDailyReviews|openDailyPdf|closeDailyPdf|deleteDailyReview/.test(src));
check('弹窗关闭逻辑不再引用棋评', !/pdf-modal|closeDailyPdf/.test(src));

check('桌面样式无棋评布局', !/\.daily-layout\{/.test(css) && !/\.pdf-card\{/.test(css));
check('手机样式无棋评适配', !/html\.is-mobile \.daily-card\{/.test(mcss) && !/html\.is-mobile \.pdf-card\{/.test(mcss));
check('静态 PDF 目录已删除', !fs.existsSync(path.join(__dirname, 'daily-pdfs')));
check('本地归档保留 PDF 原件与元数据',
  fs.existsSync(path.join(__dirname, '_daily_review_archive', '2.pdf')) &&
  fs.existsSync(path.join(__dirname, '_daily_review_archive', '3.pdf')) &&
  fs.existsSync(path.join(__dirname, '_daily_review_archive', 'metadata.json')));

const version = JSON.parse(read('version.json'));
check('资源版本与 version.json 一致',
  html.includes('app.js?v=' + version.resources['app.js']) &&
  html.includes('styles.css?v=' + version.resources['styles.css']) &&
  html.includes('mobile.css?v=' + version.resources['mobile.css']));

console.log('每日棋评下线回归：' + pass + ' 通过 / ' + fail + ' 失败');
process.exit(fail ? 1 : 0);
