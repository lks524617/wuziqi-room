/* 复盘报告 PDF 排版回归：在隔离 VM 中用可度量的假 canvas 真实执行报告生成器，
   逐次检查文字是否画到页面边界或单元格裁剪区之外。 */
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const src = fs.readFileSync(path.join(__dirname, 'app.js'), 'utf8');

let pass = 0, fail = 0;
function check(name, cond, detail) {
  if (cond) { pass++; console.log('PASS ' + name); }
  else { fail++; console.log('FAIL ' + name + (detail ? ' — ' + detail : '')); }
}

const start = src.indexOf('  const PDF_FONT = ');
const end = src.indexOf('  function exportInsightPDF()');
if (start < 0 || end < 0 || end <= start) {
  console.error('FAIL 无法从 app.js 抽取 PDF 报告代码块');
  process.exit(1);
}
const block = src.slice(start, end);

const PAGE_W = 794, PAGE_H = 1123, MARGIN = 38;
const violations = [];
const draws = [];

class FakeCtx {
  constructor(canvas) {
    this.canvas = canvas;
    this.font = '12px sans-serif';
    this.fillStyle = '#000';
    this.strokeStyle = '#000';
    this.lineWidth = 1;
    this.textBaseline = 'alphabetic';
    this.textAlign = 'left';
    this._clip = { left: 0, top: 0, right: PAGE_W, bottom: PAGE_H };
    this._stack = [];
    this._path = null;
  }
  save() { this._stack.push(Object.assign({}, this._clip)); }
  restore() { if (this._stack.length) this._clip = this._stack.pop(); }
  beginPath() { this._path = null; }
  rect(x, y, w, h) { this._path = { left: x, top: y, right: x + w, bottom: y + h }; }
  clip() {
    if (!this._path) return;
    this._clip = {
      left: Math.max(this._clip.left, this._path.left),
      top: Math.max(this._clip.top, this._path.top),
      right: Math.min(this._clip.right, this._path.right),
      bottom: Math.min(this._clip.bottom, this._path.bottom)
    };
  }
  scale() {}
  setTransform() {}
  fillRect() {}
  strokeRect() {}
  arc() {}
  fill() {}
  stroke() {}
  drawImage() {}
  clearRect() {}
  measureText(s) {
    const m = /([\d.]+)px/.exec(this.font);
    const size = m ? parseFloat(m[1]) : 12;
    let w = 0;
    for (const ch of String(s == null ? '' : s)) {
      if (/[\u2E80-\u9FFF\u3000-\u303F\uFF00-\uFFEF]/.test(ch)) w += size;
      else if (/\s/.test(ch)) w += size * 0.3;
      else w += size * 0.56;
    }
    return { width: w };
  }
  fillText(s, x, y) {
    const width = this.measureText(s).width;
    const m = /([\d.]+)px/.exec(this.font);
    const size = m ? parseFloat(m[1]) : 12;
    let left = x;
    if (this.textAlign === 'center') left = x - width / 2;
    else if (this.textAlign === 'right') left = x - width;
    let top = y;
    if (this.textBaseline === 'middle') top = y - size / 2;
    else if (this.textBaseline === 'bottom' || this.textBaseline === 'alphabetic') top = y - size;
    const box = { left, top, right: left + width, bottom: top + size * 1.15, text: String(s) };
    draws.push(box);
    const page = { left: MARGIN, top: 0, right: PAGE_W - MARGIN, bottom: PAGE_H };
    const bound = {
      left: Math.max(page.left, this._clip.left),
      top: Math.max(page.top, this._clip.top),
      right: Math.min(page.right, this._clip.right),
      bottom: Math.min(page.bottom, this._clip.bottom)
    };
    if (box.left < bound.left - 0.6 || box.right > bound.right + 0.6 ||
        box.top < bound.top - 0.6 || box.bottom > bound.bottom + 0.6) {
      violations.push({ text: box.text.slice(0, 60), box, bound });
    }
  }
}
class FakeCanvas {
  constructor() { this.width = 300; this.height = 150; this._ctx = new FakeCtx(this); }
  getContext() { return this._ctx; }
  toDataURL() { return 'data:image/jpeg;base64,/9j/4AAQSkZJRgABAQEAYABgAAD/2wBDAAgGBgcGBQgHBwcJCQgKDBQNDAsLDBkSEw8UHRofHh0aHBwgJC4nICIsIxwcKDcpLDAxNDQ0Hyc5PTgyPDIzNP/AABEIAAEAAQMBIgACEQEDEQH/xAAfAAABBQEBAQEBAQAAAAAAAAABAgMEBQYHCAkKC//EALUQAAIBAwMCBAMFBQQEAAABfQECAwAEEQUSITFBBhNRYQcicRQygZGhCCNCscEVUtHwJDNicoIJChYXGBkaJSYnKCkqNDU2Nzg5OkNERUZHSElKU1RVVldYWVpjZGVmZ2hpanN0dXZ3eHl6g4SFhoeIiYqSk5SVlpeYmZqio6Slpqeoqaqys7S1tre4ubrCw8TFxsfIycrS09TV1tfY2drh4uPk5ebn6Onq8fLz9PX29/j5+v/aAAwDAQACEQMRAD8A/9k='; }
}
class FakeImage {
  constructor() { this.width = 1200; this.height = 800; }
  set src(v) { if (this.onload) setTimeout(() => this.onload(), 0); }
}

const ctx = {
  console, document: { createElement: t => (t === 'canvas' ? new FakeCanvas() : {}) },
  Image: FakeImage, TextEncoder, Blob, atob: s => Buffer.from(s, 'base64').toString('binary'),
  // pdfBuildReport 导出时页间要 await setTimeout 让出主线程，沙箱里必须给上。
  Uint8Array, Math, Date, String, Number, Array, Object, JSON, RegExp, Promise, setTimeout, clearTimeout
};
vm.createContext(ctx);
vm.runInContext(block, ctx);

const longCode = 'H8H9H7I8J9K10L11M12N13O14P15Q16R17S18T19H8H9H7I8J9K10L11M12N13O14P15Q16R17S18T19H8H9H7I8J9K10L11M12N13O14P15Q16R17S18T19';
const a = {
  moves: Array.from({ length: 73 }), nValid: 50, nCore: 50,
  forcedCount: 11, deadCount: 5, flatCount: 0
};
const stats = { n: 28, nCore: 28, nEval: 28, goodRate: 0.78, ASL: 0.016, ASLw: 0.016,
  P90: 0.05, blunderPer100: 0, missDefense: 0, missedWin: 0, keyHit: 17, keyTotal: 28,
  keyRate: 0.61, tacticRate: 0.05, gradeDist: { excellent: 12, great: 0, good: 5, imprecise: 1, mistake: 0, blunder: 0 } };
const sideRows = [
  { section: true, span: true, cells: ['黑方　估计等级分 ≈ 2771 ±76（顶尖职业）'] },
  { cells: ['好手率 78%', '有效手 28 手（可评级 28）', 'ASL 0.016', 'ASL_w 0.016'] },
  { cells: ['P90 0.05', '败着/百手 0.0', '漏防 0', '错杀 0'] },
  { cells: ['唯一解 17/28（61%）', '强制/成五 11 手（不计分）', '局末死水 5 手（不计分）', '多解一选 0 手（不计分） · 战术 5%'] },
  { span: true, cells: ['画像：关键局面多为唯一解，几乎无漏防；错误集中在细微次序与用时压力。'] }
];
const tableRows = [
  { cells: ['1', '●', 'H8', '良好', '—', '—', '—', '引擎无评估 · 不计统计'] },
  { cells: ['2', '○', 'H9', '良好', '—', '—', '—', '引擎无评估 · 不计统计'] },
  { cells: ['3', '●', 'H7', '极佳', '0.000', '66%', '70%', '防-防守点完全不计分 · 不计统计（唯一防守点）' + longCode] },
  { cells: ['4', '○', 'H6', '极其糟糕的超长评级文案用于逼出单元格换行', '0.999', '1%', '99%', '这是备注列：' + longCode] }
];
const note = '评级口径 v15：好手率只统计「极佳 + 优秀」。' + longCode + ' 单局等级分 = 3200 − 3200 × ASL_w^0.55 - 100（v15 整体分数下调，判据不变）。';

(async () => {
  console.log('=== PDF 排版边界回归 ===');
  check('pdfWrap 可硬切超长 ASCII 串', ctx.pdfWrap({ measureText: s => ({ width: String(s).length * 6 }) }, longCode, 120)
    .every(line => line.length * 6 <= 120.5));

  const d = {
    ruleName: 'RIF 规则', dateStr: '2026-12-08 01:51', code: longCode,
    a, gameMeta: { black: 'Ando Meritee', blackCn: '梅里提', blackRating: 2904,
      white: 'Vladimir Sushkov', whiteCn: '苏什科夫', whiteRating: 2800,
      rule: 'RIF 规则', result: '和棋', date: '2006-04-29', tournamentName: 'Team World Championship 2006' },
    sides: [sideRows, sideRows.map(r => Object.assign({}, r))], tableRows, note
  };
  const blob = await ctx.pdfBuildReport(d);
  check('报告能生成 PDF Blob', !!blob && blob.size > 1000, blob && String(blob.size));
  const auditDir = path.join(__dirname, '_pdf_audit');
  if (!fs.existsSync(auditDir)) fs.mkdirSync(auditDir, { recursive: true });
  fs.writeFileSync(path.join(auditDir, 'fixed-sample.pdf'), Buffer.from(await blob.arrayBuffer()));
  check('无文字画到页外或单元格外', violations.length === 0,
    violations.slice(0, 5).map(v => v.text + '@' + Math.round(v.box.left) + '-' + Math.round(v.box.right)).join(' | '));
  const codeDraws = draws.filter(x => String(x.text).startsWith('棋谱代码：') ||
    (/^[A-Z0-9]+$/.test(String(x.text).trim()) && x.text.length > 40));
  console.log('codeDraws:', codeDraws.map(x => String(x.text).slice(0, 24) + '(' + x.text.length + ')').join(' | '));
  check('长棋谱代码确实折成多行', codeDraws.length >= 2);
  // 棋盘在报告里必须放大到接近整栏宽度（原 210px 把棋子上的手数/胜率缩到看不清）。
  check('报告棋盘尺寸已放大并居中', /const boardSize = Math\.min\(CW, 520\)/.test(src) &&
    /fitImage\(board, M \+ \(CW - boardSize\) \/ 2, y, boardSize, boardSize\)/.test(src) &&
    !/fitImage\(board, M, y, 210, 210\)/.test(src));
  check('曲线移到棋盘下方整宽铺开', /fitImage\(curve, M, y, CW, 300\)/.test(src) &&
    !/fitImage\(curve, M \+ 226, y \+ 24, CW - 226, 152\)/.test(src));
  const sideSrc = src.slice(src.indexOf('const sideRows ='), src.indexOf('const tableRows ='));
  const lastRowBlock = sideSrc.match(/rows\.push\(\{ cells: \[\s*'唯一解[\s\S]*?\]\ }\);/);
  const lastRowCells = lastRowBlock ? (lastRowBlock[0].match(/\n\s*'/g) || []).length : 0;
  check('双方评估表每行固定 4 列', lastRowCells === 4, '实际 ' + lastRowCells);
  check('表格列宽会归一到正文宽度', /safeWidths = raw\.map/.test(src) && /clipCell\(/.test(src));
  check('PDF trailer 含 ID', /\/ID \[</.test(src));

  console.log('\n通过 ' + pass + ' 项，失败 ' + fail + ' 项，绘制文字 ' + draws.length + ' 次');
  process.exit(fail ? 1 : 0);
})().catch(e => { console.error('测试异常：', e); process.exit(1); });
