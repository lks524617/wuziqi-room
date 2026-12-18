const fs = require('fs');
const path = require('path');
const src = fs.readFileSync(path.join(__dirname, 'app.js'), 'utf8');
let pass = 0, fail = 0;
function check(name, ok) {
  if (ok) { pass++; console.log('PASS ' + name); }
  else { fail++; console.log('FAIL ' + name); }
}

// 旧实现复现：#/insight 被 initialRoute 归一化成 #/home，刷新后胜率全丢。
const oldInitialRoute = `
  var replaced = '';
  var window = { history: { replaceState: function (a, b, u) { replaced = u; } } };
  var location = { hash: '#/insight', search: '?sharecode=X', pathname: '/' };
  var head = String(location.hash || '').replace(/^#\\/?/, '').split('/').filter(Boolean)[0] || '';
  var keepDeepLink = ['room', 'game', 'local', 'ai', 'daily'].includes(head);
  if (!keepDeepLink && head && head !== 'home') {
    window.history.replaceState(null, '', location.pathname + location.search + '#/home');
  }
  return replaced;
`;
const oldResult = new Function(oldInitialRoute)();
check('旧实现复现：刷新后 #/insight 被踢回 #/home', /#\/home$/.test(oldResult));

check('新实现保留 #/insight 深链（会话内刷新恢复）', /keepDeepLink = \[[^\]]*'insight'[^\]]*\]/.test(src));
check('会话首次落地标记 qj_landed 存在', /sessionStorage\.getItem\('qj_landed'\)/.test(src) && /sessionStorage\.setItem\('qj_landed', '1'\)/.test(src));
check('首次打开强制回首页（清残留 hash）', /if \(!landed && !shareDeepLink\)[\s\S]{0,240}showView\('home'\); renderHome\(\); return;/.test(src));
check('明确分享链接 room/game/local/ai 仍直达', /const shareDeepLink = \['room', 'game', 'local', 'ai'\]/.test(src));
check('入口新增最近结果回填函数', /function insightRestoreLastResult\(\)/.test(src));
check('回填后走正常缓存秒开路径', /insightRestoreLastResult\(\);[\s\S]*?if \(autoResume\) autoResumeInsightOnEnter\(\)/.test(src));
check('回填时按缓存键恢复规则与设置', /parts\[2\]\)[\s\S]{0,200}parts\[5\]\)/.test(src));
const ver = JSON.parse(fs.readFileSync(path.join(__dirname, 'version.json'), 'utf8'));
check('构建号三处一致：app.js', new RegExp("const QJ_BUILD = '" + ver.build + "'").test(src));
const html = fs.readFileSync(path.join(__dirname, 'index.html'), 'utf8');
check('构建号三处一致：index.html', new RegExp("var BUILD = '" + ver.build + "'").test(html) &&
  new RegExp('app\\.js\\?v=' + ver.resources['app.js']).test(html));
check('构建号三处一致：version.json', /^\d{8}-\d{4}$/.test(ver.build) && !!ver.resources['app.js']);

console.log('\n通过 ' + pass + ' 项，失败 ' + fail + ' 项');
process.exit(fail ? 1 : 0);
