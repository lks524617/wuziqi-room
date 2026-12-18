// 构建号自动刷新回归：
// 1) 旧的固定次数上限 attempts>=2 已移除（多轮迭代后卡死）。
// 2) 从旧 URL（如 ?t=1031，无 _v 参数）再次打开时，即使 sessionStorage 标记还在，也必须刷新——
//    修复「上一次打开对，再一次打开又变老竖纹」的反复故障：闸门改为 curV === wantV && lastBuild === mark。
const fs = require('fs');
const path = require('path');
const html = fs.readFileSync(path.join(__dirname, 'index.html'), 'utf8');
let pass = 0, fail = 0;
function check(name, ok) {
  if (ok) { pass++; console.log('PASS ' + name); }
  else { fail++; console.log('FAIL ' + name); }
}

const m = html.match(/构建号自检[\s\S]{0,4000}?\}\)\(\);/);
const block = m ? m[0] : '';
check('找到构建号自检脚本', block.length > 200);
check('已移除固定次数上限 attempts>=2', !/attempts\s*>=\s*2/.test(block) && !/\battempts\b/.test(block));
check('用 build+脚本版本做构建号闸门', /lastBuild === mark/.test(block) && /KEY, mark/.test(block));
check('mark 由 build 与脚本版本组成', /mark = j\.build/.test(block) && /wantScript/.test(block));
check('刷新仍带 _v 构建号参数绕缓存', /searchParams\.set\('_v', wantV\)/.test(block) && /wantV = j\.build/.test(block));
check('关键修复：URL 未带正确 _v 时必刷（即使标记匹配）',
  /curV === wantV && lastBuild === mark/.test(block) && /curV = /.test(block));
check('刷新前先写标记防循环', /setItem\(KEY, mark\)[\s\S]{0,160}location\.replace/.test(block));
check('保留三处一致性校验', /BUILD !== j\.build/.test(block) && /scriptVersion\(\) !== wantScript/.test(block) && /window\.QJ_BUILD !== j\.build/.test(block));

// 旧实现对照：只看 sessionStorage 标记，从旧 URL 打开时标记匹配就直接 return，永远刷不到新版。
const oldGate = "var lastBuild = sessionStorage.getItem(KEY)||''; var mark = j.build+':'+wantScript; if (lastBuild === mark) return;";
check('旧实现确实会因标记残留而卡在旧版（无 _v 判断）',
  /if \(lastBuild === mark\) return/.test(oldGate) && !/curV/.test(oldGate));

console.log('\n结果: ' + pass + ' PASS, ' + fail + ' FAIL');
process.exit(fail ? 1 : 0);
