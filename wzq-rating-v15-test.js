// v15 评级整体标定回归：最终等级分整体下调 100 分（-100），判据不变。
const fs = require('fs');
const src = fs.readFileSync(require('path').join(__dirname, 'app.js'), 'utf8');
let pass = 0, fail = 0;
function check(name, ok) {
  if (ok) { pass++; console.log('PASS ' + name); }
  else { fail++; console.log('FAIL ' + name); }
}
const offsetMatch = src.match(/RATING_SCORE_OFFSET\s*=\s*(-?\d+)/);
const offset = offsetMatch ? Number(offsetMatch[1]) : NaN;
check('整体偏移常量为 -100', offset === -100);

function clamp(x, lo, hi) { return Math.max(lo, Math.min(hi, x)); }
function baseR(asl) {
  const x = clamp(Number(asl) || 0, 0, 1);
  return Math.round(3200 - 3200 * Math.pow(x, 0.55));
}
function finalR(asl) {
  // 与 app.js 中 estimateGameRating / ratingR 的最终偏移一致（未计闸门与惩罚）。
  return clamp(baseR(asl) + offset, 1000, 3200);
}
[0.01, 0.02, 0.05, 0.10, 0.20, 0.50].forEach(a => {
  check('ASL_w=' + a + ' 最终分相对基础公式 -100', finalR(a) === Math.max(1000, Math.min(3200, baseR(a) - 100)));
});
check('ASL_w=0 由 3200 下调到 3100', finalR(0) === 3100);
check('ASL_w=1 不低于 1000 下限', finalR(1) === 1000);
check('协议版本升级到 v18（三阶段口径）', /RATING_PROTOCOL_VERSION\s*=\s*18/.test(src));
check('评级按棋手建档（存储键 qj_rating_v16）', /RATING_STORE_KEY\s*=\s*'qj_rating_v16'/.test(src) && /players:\s*\{\}/.test(src));
check('旧账号混算样本不再迁移', !/RATING_STORE_KEY_LEGACY/.test(src));
check('单局评级应用了整体偏移', /R \+ RATING_SCORE_OFFSET/.test(src));
check('累计等级应用了整体偏移', /Math\.pow\(x, 0\.55\) \+ RATING_SCORE_OFFSET/.test(src));

console.log('\n结果: ' + pass + ' PASS, ' + fail + ' FAIL');
process.exit(fail ? 1 : 0);
