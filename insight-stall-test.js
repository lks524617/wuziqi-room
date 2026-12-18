/* 回归：洞察分析「进度 0/N 一直不动」必须给出明确错误，不能无限等待。
 * 旧 bug：worker boot 失败/内部异常/首手无响应时，startScan 永久轮询或静默卡住，
 * 用户只看到「分析进度 0/50」却没有任何提示。
 * 本测试验证：
 *  1) bootfail 置失败标志、停止轮询、报错；
 *  2) boot 超过 120s 超时报错；
 *  3) 首手 60s 无进展看门狗；
 *  4) worker 内部异常通过消息回传主线程并显示详情；
 *  5) worker 命令统一 try/catch + Promise.catch，不再静默崩溃。 */
'use strict';
const fs = require('fs');
const assert = require('assert');
const app = fs.readFileSync('app.js', 'utf8');
const worker = fs.readFileSync('insight-worker.js', 'utf8');
let pass = 0, fail = 0;
function ok(name, fn) {
  try { fn(); pass++; console.log('PASS ' + name); }
  catch (e) { fail++; console.error('FAIL ' + name + ' :: ' + e.message); }
}

ok('boot 失败置标志并停止轮询（不再永久 0/N）', () => {
  assert(/let insightWorker = null, insightBooted = false, insightBootFailed = false/.test(app), '缺 insightBootFailed 标志');
  const at = app.indexOf("m.evt === 'bootfail'");
  assert(at >= 0, '缺 bootfail 处理');
  const body = app.slice(at, at + 500);
  assert(/insightBootFailed = true/.test(body), 'bootfail 未置标志');
  assert(/insightBusy = false/.test(body), 'bootfail 未清忙标志');
  const at2 = app.indexOf('const startScan = () =>');
  const scanBody = app.slice(at2, at2 + 500);
  assert(/insightBootFailed/.test(scanBody), 'startScan 未检查 boot 失败标志');
  assert(/超过 2 分钟|120000/.test(app), '缺 boot 超时');
});

ok('首手无进展 60 秒看门狗（引擎卡死会明确报错）', () => {
  assert(/insightProgressAt = Date\.now\(\)/.test(app), '发 scan 时未记录进度时间');
  assert(/firstGuard = setInterval/.test(app), '缺首手看门狗');
  assert(/60 秒未产出结果|60000/.test(app), '缺 60 秒阈值');
  assert(/const failScan = \(text\) =>/.test(app), '缺统一报错函数');
  const at = app.indexOf("m.evt === 'scan-progress'");
  assert(/insightProgressAt = Date\.now\(\)/.test(app.slice(at, at + 120)), 'scan-progress 未刷新进度时间');
});

ok('worker 内部异常回传主线程并显示', () => {
  assert(/function reportFault\(evt, token, err\)/.test(worker), 'worker 缺异常上报');
  assert(/self\.postMessage\(\{ evt: evt, token: token, message:/.test(worker), '异常未 postMessage');
  assert(/catch \(err\) \{ reportFault\('workerfault'/.test(worker), 'onmessage 未统一 try/catch');
  assert(/\.catch\(function \(err\) \{ reportFault\('scanfault'/.test(worker), 'scan 异步异常未捕获');
  assert(/\.catch\(function \(err\) \{ reportFault\('aifault'/.test(worker), 'ai 异步异常未捕获');
  const at = app.indexOf("m.evt === 'workerfault'");
  assert(at >= 0, '主线程未处理 fault 消息');
  assert(/scanfault|内部错误/.test(app.slice(at, at + 500)), 'fault 未显示详情');
});

ok('onerror 显示异常详情而非笼统提示', () => {
  const at = app.indexOf('insightWorker.onerror =');
  assert(at >= 0, '缺 onerror');
  const body = app.slice(at, at + 900);
  assert(/ev\.message/.test(body), 'onerror 未读 message');
  assert(/ev\.error && \(ev\.error\.stack/.test(body), 'onerror 未读 error.stack');
  assert(/脚本加载失败（无错误详情）/.test(body), 'onerror 空详情未兜底文案');
});

ok('worker 顶层全局 error/unhandledrejection 回传（覆盖加载/顶层异常）', () => {
  assert(/self\.addEventListener\('error'/.test(worker), '缺顶层 error 捕获');
  assert(/self\.addEventListener\('unhandledrejection'/.test(worker), '缺 unhandledrejection 捕获');
  const at = worker.indexOf("self.addEventListener('error'");
  const body = worker.slice(at, at + 700);
  assert(/evt: 'workerfault', token: 0/.test(body), '顶层 fault 未以 token 0 回传');
  assert(/ev\.error\.stack/.test(body), '顶层异常未带 stack');
});

ok('worker 加载失败自动重建重试 + booted 后自动重跑（决定性地解决偶发 0/N 卡死）', () => {
  const at = app.indexOf('function rebuildInsightWorker');
  assert(at >= 0, '缺重建函数');
  const body = app.slice(at, at + 1100);
  assert(/insightRebuilding/.test(body), '缺重建去重保护');
  assert(/insightWorkerRetries >= 3/.test(body), '缺重试次数上限');
  assert(!/!\s*insightBusy\s*&&\s*mode\s*!==\s*'ai'/.test(body), '预热阶段加载失败仍被跳过重建（红条无法自愈）');
  assert(/insightPendingReplay = /.test(body), '未记录待重跑任务');
  assert(/insightWorker\.terminate\(\)/.test(body), '未终止旧 worker');
  assert(/insightEnsureWorker\(\)/.test(body), '未重建 worker');
  // onerror 与顶层 fault 都调用重建
  const oe = app.indexOf('insightWorker.onerror =');
  assert(/rebuildInsightWorker\(detail\)/.test(app.slice(oe, oe + 1200)), 'onerror 未触发重建');
  const wf = app.indexOf("m.evt === 'workerfault'");
  assert(/rebuildInsightWorker\(m\.message\)/.test(app.slice(wf, wf + 900)), '顶层 fault 未触发重建');
  assert(/m\.token === 0/.test(app.slice(wf, wf + 200)), '未接受 token 0 的顶层 fault');
  // booted 后自动重跑
  const boot = app.indexOf("m.evt === 'booted'");
  const bootBody = app.slice(boot, boot + 1700);
  assert(/insightPendingReplay/.test(bootBody), 'booted 未检查待重跑');
  assert(/insightStart\(\)/.test(bootBody), 'booted 未重跑洞察');
  assert(/insightResumeScan/.test(bootBody), 'booted 重建后未走断点续算（会从头清空结果）');
  assert(/aiMaybeMove\(\)/.test(bootBody), 'booted 未重跑 AI');
});

ok('重建 worker 带 cache-buster，绕过损坏的缓存响应', () => {
  const at = app.indexOf('function insightEnsureWorker');
  const body = app.slice(at, at + 700);
  assert(/insightWorkerRetries > 0/.test(body), '重建时未判断重试次数');
  assert(/Date\.now\(\)/.test(body), '未用时间戳做 cache-buster');
  assert(/'&r='/.test(body), '缺随机参数');
});

console.log('\n通过 ' + pass + ' 项，失败 ' + fail + ' 项');
process.exit(fail ? 1 : 0);
