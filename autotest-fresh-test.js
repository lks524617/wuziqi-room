/* 自检真跑回归测试
 * 背景：用户反馈「又不能多线程了」。实测多线程本身正常（autotest=1 强制重算时
 * 上次并行=4 / 正在用 4 个引擎线程并行洞察），但 autotest=2 命中本机洞察缓存后
 * 直接秒开、根本没启动引擎，并行探针停在 0、rows 无引擎数据，被误判为多线程失效。
 * 修复：自检入口在点「开始分析」前清掉 INSIGHT_CACHE_KEY，保证每次自检真跑引擎链路。
 * 本测试固化：清缓存动作存在、位于 btn.click() 之前、作用于自检入口、构建号已同步。
 */
'use strict';
const fs = require('fs');
const path = require('path');

let pass = 0, fail = 0;
function check(name, cond, extra) {
  if (cond) { pass++; console.log('PASS ' + name); }
  else { fail++; console.log('FAIL ' + name + (extra ? ' :: ' + extra : '')); }
}

const app = fs.readFileSync(path.join(__dirname, 'app.js'), 'utf8');
const ver = JSON.parse(fs.readFileSync(path.join(__dirname, 'version.json'), 'utf8'));
const html = fs.readFileSync(path.join(__dirname, 'index.html'), 'utf8');

console.log('=== 自检强制真跑 ===');
check('定义洞察缓存键 INSIGHT_CACHE_KEY', /const INSIGHT_CACHE_KEY\s*=\s*'qj_insight_cache_v1'/.test(app));
check('自检入口存在 autotest=[12] 判断', /autotest=\[12\]/.test(app));
// 取 autotest 入口代码块（从 if 到自检报告函数前）
const entry = (app.match(/if \(\/\[\?&\]autotest=\[12\]\/\.test\(location\.search\)\) \{([\s\S]*?)\n  \}/) || [])[1] || '';
check('能定位自检入口代码块', entry.length > 200);
check('自检块内清除洞察缓存', /localStorage\.removeItem\(INSIGHT_CACHE_KEY\)/.test(entry));
check('清缓存用 try/catch 包裹（隐私模式不崩）', /try \{ localStorage\.removeItem\(INSIGHT_CACHE_KEY\); \} catch/.test(entry));
const clearAt = entry.indexOf('removeItem(INSIGHT_CACHE_KEY)');
const clickAt = entry.indexOf('btn.click()');
check('清缓存发生在点开始分析之前', clearAt >= 0 && clickAt >= 0 && clearAt < clickAt,
  'clearAt=' + clearAt + ' clickAt=' + clickAt);
check('清缓存发生在录入棋谱之后', entry.indexOf('dispatchEvent') < clearAt);

console.log('\n=== 并行探针仍在自检标题输出 ===');
check('自检标题含并行能力探针', /并行能力=/.test(app) && /pc\.cores/.test(app) && /pc\.shards/.test(app));
check('自检标题含上次并行探针', /上次并行=/.test(app) && /__qjParallelLast/.test(app));
check('并行池启动会写 __qjParallelLast', /window\.__qjParallelLast = shards/.test(app));

console.log('\n=== 构建号同步 ===');
check('version.json build 升到 1000', ver.build === '20261220-1000');
check('version.json app.js 升到 273', ver.resources['app.js'] === '273');
check('index.html 引用 app.js?v=273', /app\.js\?v=273/.test(html));
check('index.html BUILD=1000', /var BUILD = '20261220-1000'/.test(html));
check('app.js QJ_BUILD=1000', /QJ_BUILD = '20261220-1000'/.test(app));

console.log('\n通过 ' + pass + ' 项，失败 ' + fail + ' 项');
process.exit(fail ? 1 : 0);
