/* 连珠开局校验的**运行时**回归测试。
 *
 * 背景：此前该函数把 `const b` 写在 `if (moves.length >= 2) {}` 块内，
 * 却在第三个块里引用 `b`，导致「连珠规则 + ≥3 手」时抛 ReferenceError（b is not defined），
 * 点击「开始洞察」直接静默失败。静态正则测试查不出这类作用域 bug，
 * 所以这里把函数源码抽出来，用真实桩对象**执行**，覆盖多手数场景。
 */
'use strict';
const fs = require('fs');
const app = fs.readFileSync('app.js', 'utf8');

let pass = 0, fail = 0;
function check(name, fn) {
  try {
    const r = fn();
    if (r === true) { pass++; console.log('PASS ' + name); }
    else { fail++; console.log('FAIL ' + name + ' → ' + r); }
  } catch (e) {
    fail++; console.log('FAIL ' + name + ' → 抛异常: ' + (e && e.message));
  }
}

function extract(name) {
  const re = new RegExp('function ' + name + '\\s*\\([\\s\\S]*?\\n  \\}');
  const m = app.match(re);
  if (!m) throw new Error('未找到函数 ' + name);
  return m[0];
}

// 桩：只需 coord 与 RULE_MAP
const stubG = {
  coord: (x, y) => 'ABCDEFGHIJKLMNO'[x] + (15 - y),
  RULE_MAP: {
    rif: { key: 'rif', group: 'renju' },
    yamaguchi: { key: 'yamaguchi', group: 'renju' },
    sosof8: { key: 'sosof8', group: 'renju' },
    taraguchi10: { key: 'taraguchi10', group: 'renju' },
    freestyle: { key: 'freestyle', group: 'f' },
    swap: { key: 'swap', group: 'f' }
  }
};
const src = extract('renjuOpeningWarning') + '\n' + extract('isRenjuInsightRule');
const api = new Function('G', src + '\nreturn { renjuOpeningWarning: renjuOpeningWarning, isRenjuInsightRule: isRenjuInsightRule };')(stubG);

function mv(code) {
  const x = 'ABCDEFGHIJKLMNO'.indexOf(code[0].toUpperCase());
  return { x, y: 15 - parseInt(code.slice(1), 10) };
}
function moves(str) { return str.match(/[A-Oa-o]\d{1,2}/g).map(mv); }

// 用户截图里的 49 手 RIF 棋谱（去重后）
const USER_CODE = 'H8H7G9I7I8J8J7H6K9H9G5G8F7I6J5I5I4H3H5J3G6E8G7J10I10G3I3H4F2K7G6H12I11I12H10J12E7F8D7C7K12H13K10G12F12E10F9F11K11I14';

console.log('=== 作用域/回归（必须不抛异常）===');
check('非连珠规则（无禁手）3 手不抛错', () => api.renjuOpeningWarning(moves('H8H9J9'), 'freestyle') === '' || '返回值不符');
check('连珠 1 手不抛错', () => api.renjuOpeningWarning(moves('H8'), 'rif') === '' || '返回值不符');
check('连珠 2 手不抛错', () => api.renjuOpeningWarning(moves('H8H7'), 'rif') === '' || '返回值不符');
check('连珠 3 手合法不抛错（原 b 作用域 bug 触发点）', () => {
  const r = api.renjuOpeningWarning(moves('H8H7G9'), 'rif');
  return r === '' || '返回: ' + r;
});
check('连珠 4 手不抛错', () => {
  const r = api.renjuOpeningWarning(moves('H8H7G9I7'), 'rif');
  return r === '' || '返回: ' + r;
});
check('连珠 49 手全谱不抛错且无警告', () => {
  const r = api.renjuOpeningWarning(moves(USER_CODE), 'rif');
  return r === '' || '返回: ' + r;
});
check('塔十 49 手不抛错', () => {
  const r = api.renjuOpeningWarning(moves(USER_CODE), 'taraguchi10');
  return r === '' || '返回: ' + r;
});

console.log('\n=== 规则判定 ===');
check('黑 1 不在天元要报错', () => /第 1 手 .* 不在允许的开局首点/.test(api.renjuOpeningWarning(moves('A1H7G9'), 'rif')));
check('白 2 超出 3×3 要报错', () => /第 2 手 .* 不在白 2 允许的天元 3×3 邻域/.test(api.renjuOpeningWarning(moves('H8K8G9'), 'rif')));
check('白 2 压天元要报错', () => /落在天元/.test(api.renjuOpeningWarning(moves('H8H8G9'), 'rif')));
check('黑 3 超出 5×5 要报错', () => /第 3 手 .* 不在黑 3 允许的天元 5×5 区域/.test(api.renjuOpeningWarning(moves('H8H7A1'), 'rif')));
check('黑 3 与白 2 重复要报错', () => /第 3 手与白 2 重复落点/.test(api.renjuOpeningWarning(moves('H8H7H7'), 'rif')));
check('无禁手规则不做开局校验', () => api.renjuOpeningWarning(moves('A1A2A3'), 'freestyle') === '');
check('isRenjuInsightRule 分类正确', () => api.isRenjuInsightRule('rif') === true && api.isRenjuInsightRule('freestyle') === false);

console.log('\n通过 ' + pass + ' 项，失败 ' + fail + ' 项');
process.exit(fail ? 1 : 0);
