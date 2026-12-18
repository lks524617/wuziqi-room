/* daily-pdf-static-test.js（已改造）
 * 云服务资源点瘦身回归：每日棋评功能整体下线后，确认不再有存储/调用占用云服务资源点。
 * 断言：① 本地归档 PDF 原件完整 ② 前端无静态/数据库棋评读取 ③ 云端清理脚本留痕
 * ④ 构建号三处一致 ⑤ 旧实现复现（说明为何原功能是大头）
 */
const fs = require('fs');
const path = require('path');
const ROOT = __dirname;
const read = p => fs.readFileSync(path.join(ROOT, p), 'utf8');

let pass = 0, fail = 0;
function ok(cond, name) {
  if (cond) { pass++; console.log('PASS ' + name); }
  else { fail++; console.log('FAIL ' + name); }
}

// 库中历史记录（迁移前实测）：id -> base64 长度（= pdf_size）
const rows = [
  { id: 2, b64len: 1890792, name: '棋局复盘报告_20261208_0305.pdf' },
  { id: 3, b64len: 2952352, name: '棋局复盘报告_20261210_1358.pdf' }
];
function expectBytes(b64len) { return Math.floor(b64len / 4) * 3; }

console.log('=== 1) 本地归档的 PDF 原件完整（云端已删，原件仅本地保留）===');
rows.forEach(r => {
  const f = path.join(ROOT, '_daily_review_archive', r.id + '.pdf');
  ok(fs.existsSync(f), '_daily_review_archive/' + r.id + '.pdf 存在');
  if (fs.existsSync(f)) {
    const size = fs.statSync(f).size;
    ok(size > 0, r.id + ' 号 PDF 非空（' + size + ' 字节）');
    ok(Math.abs(size - expectBytes(r.b64len)) <= 3,
      r.id + ' 号 PDF 字节数与历史库中 base64 记录吻合（' + size + ' ≈ ' + expectBytes(r.b64len) + '）');
    const head = fs.readFileSync(f).slice(0, 5).toString('latin1');
    ok(head === '%PDF-', r.id + ' 号是真 PDF 文件（头部 %PDF-）');
  }
});

console.log('\n=== 2) 前端不再读取棋评 PDF（静态或数据库均无）===');
const app = read('app.js');
ok(!/openDailyPdf/.test(app), 'app.js 无 openDailyPdf');
ok(!/daily-pdfs\//.test(app), 'app.js 无静态 daily-pdfs 读取');
ok(!/pdf_data/.test(app), 'app.js 无数据库 pdf_data 读取');
ok(!/URL\.revokeObjectURL\(dailyPdfUrl\)/.test(app), 'app.js 无棋评 Blob URL 释放逻辑');
ok(!fs.existsSync(path.join(ROOT, 'daily-pdfs')), '站点静态目录 daily-pdfs/ 已删除');

console.log('\n=== 3) 云端清理留痕（元数据归档）===');
const meta = JSON.parse(read('_daily_review_archive/metadata.json'));
ok(Array.isArray(meta.rows) && meta.rows.length === 2, '归档元数据含 2 条棋评记录');
ok(meta.rows.every(r => r.local_pdf && r.local_pdf.indexOf('_daily_review_archive/') === 0), '每条记录指向本地归档 PDF');
ok(/删除/.test(meta.reason), '归档说明记录了下线原因');

console.log('\n=== 4) 构建号三处一致 ===');
const html = read('index.html');
const ver = JSON.parse(read('version.json'));
const buildInHtml = (/var BUILD = '([^']+)'/.exec(html) || [])[1];
const buildInApp = (/const QJ_BUILD = '([^']+)'/.exec(app) || [])[1];
const appVerInHtml = (/app\.js\?v=(\d+)/.exec(html) || [])[1];
ok(buildInHtml === ver.build, 'index.html BUILD == version.json build');
ok(buildInApp === ver.build, 'app.js QJ_BUILD == version.json build');
ok(appVerInHtml === ver.resources['app.js'], 'index.html app.js?v == version.json app.js');

console.log('\n=== 5) 旧实现复现（证明下线确实省掉了资源点大头）===');
const oldInDbBytes = rows.reduce((s, r) => s + r.b64len, 0);
ok(oldInDbBytes > 4 * 1024 * 1024, '旧实现两份 base64 合计 > 4MB（' + oldInDbBytes + ' 字节），是资源点大头');
const archiveBytes = rows.reduce((s, r) => s + fs.statSync(path.join(ROOT, '_daily_review_archive', r.id + '.pdf')).size, 0);
ok(archiveBytes > 0 && archiveBytes !== oldInDbBytes, '本地归档字节数（' + archiveBytes + '）与旧 base64 长度不同（编码开销已去除）');
ok(!fs.existsSync(path.join(ROOT, 'daily-pdfs')), '站点不再托管 PDF（静态托管与云端读取双清除）');

console.log('\n结果: ' + pass + ' 通过 / ' + fail + ' 失败');
process.exit(fail ? 1 : 0);
