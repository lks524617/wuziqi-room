/* 棋局洞察「导出 PDF」回归：PDF 的结构与外观保持原样（整页 canvas 图像），
   但在同一页叠加不可见的真实文字层，使 PDF 里的文字可选中/搜索/复制。 */
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const src = fs.readFileSync(path.join(__dirname, 'app.js'), 'utf8');
const html = fs.readFileSync(path.join(__dirname, 'index.html'), 'utf8');

let pass = 0, fail = 0;
function check(name, cond, detail) {
  if (cond) { pass++; console.log('PASS ' + name); }
  else { fail++; console.log('FAIL ' + name + (detail ? ' — ' + detail : '')); }
}
function grab(name, s) {
  const start = s.indexOf('function ' + name + '(');
  if (start < 0) throw new Error('not found: ' + name);
  let i = s.indexOf('{', start), depth = 0;
  for (; i < s.length; i++) {
    if (s[i] === '{') depth++;
    else if (s[i] === '}') { depth--; if (depth === 0) { i++; break; } }
  }
  return s.slice(start, i);
}

(async () => {
  console.log('=== 导出仍是原来的 PDF ===');
  const exportSrc = grab('exportInsightPDF', src);
  check('导出仍调用同源 PDF 报告生成器', /pdfBuildReport\(\{ ruleName, dateStr, code, boardImg, curveImg, a, gradeLabels, terminal: insightTerminal, gameMeta: insightGameMeta, sides: \[sideRows\('B', '黑方'\), sideRows\('W', '白方'\)\], tableRows, note \}\)/.test(exportSrc));
  check('导出仍下载同名 PDF 文件', /pdfDownloadBlob\(blob, '棋局复盘报告_' \+ stamp \+ '\.pdf'\)/.test(exportSrc));
  check('导出仍提示正在生成 PDF', /toast\('正在生成 PDF…'\)/.test(exportSrc) && /toast\('PDF 已生成并开始下载'\)/.test(exportSrc));
  check('导出不再走剪贴板纯文字分支', !/copyText\(/.test(exportSrc) && !/insightReportText\(/.test(exportSrc));
  check('纯文字导出函数已移除', !/function insightReportText\(/.test(src));
  check('棋盘/曲线仍按原方式离屏渲染', /drawBoard\(c, fake, \{ insight: true, numbers: true \}\)/.test(exportSrc) && /\$\('#insight-curve'\)/.test(exportSrc));
  const deepSrc = grab('exportDeepLibraryPDF', src);
  check('深度分析库 PDF 通道保留', /const blob = await pdfBuildReport\(\{/.test(deepSrc) && /pdfDownloadBlob\(blob, '深度分析库_'/.test(deepSrc));

  console.log('\n=== 界面不变 ===');
  check('导出按钮 id 与文案未改', /id="insight-export-pdf"[^>]*>导出 PDF</.test(html));
  check('按钮仍绑定同一个导出函数', /\$\('#insight-export-pdf'\)\.onclick = exportInsightPDF;/.test(src));
  check('导出函数仍校验先完成分析', /请先完成分析，再导出报告/.test(exportSrc));

  console.log('\n=== PDF 文字层（真实执行生成器） ===');
  const start = src.indexOf('  const PDF_FONT = ');
  const end = src.indexOf('  function exportInsightPDF()');
  if (start < 0 || end <= start) throw new Error('无法抽取 PDF 代码块');
  const block = src.slice(start, end);

  class FakeCtx {
    constructor() {
      this.font = '12px sans-serif'; this.fillStyle = '#000'; this.strokeStyle = '#000';
      this.lineWidth = 1; this.textBaseline = 'alphabetic'; this.textAlign = 'left';
    }
    save() {} restore() {} beginPath() {} rect() {} clip() {}
    scale() {} setTransform() {} fillRect() {} strokeRect() {} arc() {} fill() {} stroke() {} drawImage() {} clearRect() {}
    measureText(s) {
      const m = /([\d.]+)px/.exec(this.font);
      const size = m ? parseFloat(m[1]) : 12;
      let w = 0;
      for (const ch of String(s == null ? '' : s)) w += /[\u2E80-\u9FFF\u3000-\u303F\uFF00-\uFFEF]/.test(ch) ? size : size * 0.56;
      return { width: w };
    }
    fillText() {}
  }
  class FakeCanvas {
    constructor() { this.width = 300; this.height = 150; this._ctx = new FakeCtx(); }
    getContext() { return this._ctx; }
    toDataURL() { return 'data:image/jpeg;base64,/9j/4AAQSkZJRgABAQEAYABgAAD/2wBDAAgGBgcGBQgHBwcJCQgKDBQNDAsLDBkSEw8UHRofHh0aHBwgJC4nICIsIxwcKDcpLDAxNDQ0Hyc5PTgyPDIzNP/AABEIAAEAAQMBIgACEQEDEQH/xAAfAAABBQEBAQEBAQAAAAAAAAABAgMEBQYHCAkKC//EALUQAAIBAwMCBAMFBQQEAAABfQECAwAEEQUSITFBBhNRYQcicRQygZGhCCNCscEVUtHwJDNicoIJChYXGBkaJSYnKCkqNDU2Nzg5OkNERUZHSElKU1RVVldYWVpjZGVmZ2hpanN0dXZ3eHl6g4SFhoeIiYqSk5SVlpeYmZqio6Slpqeoqaqys7S1tre4ubrCw8TFxsfIycrS09TV1tfY2drh4uPk5ebn6Onq8fLz9PX29/j5+v/aAAwDAQACEQMRAD8A/9k='; }
  }
  class FakeImage {
    constructor() { this.width = 1200; this.height = 800; }
    set src(v) { if (this.onload) setTimeout(() => this.onload(), 0); }
  }
  const sandbox = {
    console, document: { createElement: t => (t === 'canvas' ? new FakeCanvas() : {}) },
    Image: FakeImage, TextEncoder, Blob, atob: s => Buffer.from(s, 'base64').toString('binary'),
    Uint8Array, Math, Date, String, Number, Array, Object, JSON, RegExp, Promise, Set,
    setTimeout, clearTimeout, insightTerminalNote: () => '（五连）'
  };
  vm.createContext(sandbox);
  vm.runInContext(block, sandbox);

  const d = {
    ruleName: 'RIF 规则', dateStr: '2026-12-12 23:00', code: 'H8H9H7I8J9',
    a: { moves: [{ side: 'B', point: 'H8', moveNo: 1 }, { side: 'W', point: 'H9', moveNo: 2 }], nValid: 2, nCore: 2 },
    gradeLabels: {},
    sides: [[{ section: true, span: true, cells: ['黑方　估计等级分 ≈ 2700（顶尖职业）'] },
      { cells: ['好手率 60%', '有效手 2 手', 'ASL 0.010', 'ASL_w 0.010'] }],
      [{ section: true, span: true, cells: ['白方　等级分数据不足'] }]],
    tableRows: [{ cells: ['1', '●', 'H8', '良好', '—', '—', '—', '备注'] }],
    note: '评级口径 v17：好手率只统计「极佳 + 优秀」。', boardImg: 'data:image/png;base64,AA==', curveImg: 'data:image/png;base64,AA=='
  };
  const blob = await sandbox.pdfBuildReport(d);
  check('报告仍生成 PDF Blob', !!blob && blob.size > 1000, blob && String(blob.size));
  const pdf = Buffer.from(await blob.arrayBuffer()).toString('latin1');

  check('可见层仍是原来的整页 JPEG 图像', /\/Subtype \/Image/.test(pdf) && /\/Filter \/DCTDecode/.test(pdf) && pdf.includes('/Im1 Do'));
  check('PDF 页结构未改（Catalog/Pages/Page/trailer ID）', /\/Type \/Catalog/.test(pdf) && /\/Type \/Pages/.test(pdf) && /\/Type \/Page /.test(pdf) && /\/ID \[</.test(pdf));
  check('叠加 Type0 中文字体', /\/Subtype \/Type0/.test(pdf) && /\/UniGB-UCS2-H/.test(pdf) && /\/BaseFont \/STSong-Light/.test(pdf));
  check('叠加 ToUnicode 映射', /\/ToUnicode \d+ 0 R/.test(pdf) && /beginbfchar/.test(pdf) && /endbfchar/.test(pdf));
  check('文字不可见渲染，外观不变', /BT\n3 Tr\n\/F1 [\d.]+ Tf/.test(pdf));
  check('标题写入文字层（UTF-16BE 编码）', pdf.includes('<68CB5C40590D76D85206679062A5544A>'));
  check('ToUnicode 含中文码元映射', /<68CB> <68CB>/.test(pdf) && /<5C40> <5C40>/.test(pdf));
  check('每页都有图像绘制与文字层', (pdf.match(/\/Im1 Do/g) || []).length === (pdf.match(/\/Type \/Page /g) || []).length &&
    (pdf.match(/3 Tr/g) || []).length >= (pdf.match(/\/Type \/Page /g) || []).length);
  check('页面大小写回逐字不变（A4 595.28 × 841.89）', pdf.includes('595.28 841.89'));

  console.log('\n通过 ' + pass + ' 项，失败 ' + fail + ' 项');
  process.exit(fail ? 1 : 0);
})().catch(e => { console.error('测试异常：', e); process.exit(1); });
