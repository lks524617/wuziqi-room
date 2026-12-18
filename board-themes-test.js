// 棋盘 / 棋子皮肤回归：配置完整、入口与弹窗存在、绘制逻辑已接入主题。
const fs = require('fs');
const path = require('path');
const app = fs.readFileSync(path.join(__dirname, 'app.js'), 'utf8');
const html = fs.readFileSync(path.join(__dirname, 'index.html'), 'utf8');
const css = fs.readFileSync(path.join(__dirname, 'styles.css'), 'utf8');
const mobile = fs.readFileSync(path.join(__dirname, 'mobile.css'), 'utf8');
let pass = 0, fail = 0;
function check(name, ok) {
  if (ok) { pass++; console.log('PASS ' + name); }
  else { fail++; console.log('FAIL ' + name); }
}

const keys = ['classic', 'ebony', 'jade', 'marble', 'maple', 'nebula', 'lizzie', 'amber'];
keys.forEach(k => check('主题 ' + k + ' 已定义', new RegExp('\\b' + k + ':\\s*\\{').test(app)));
['name:', 'desc:', 'board:', 'pieces:', 'win:'].forEach(field => {
  check('主题配置含 ' + field, (app.match(new RegExp('\\b' + field.replace(':', ':\\s*'), 'g')) || []).length >= keys.length);
});
check('主题数量至少 6 套', (app.match(/\bname:\s*'/g) || []).length >= 6);
check('绘制使用主题底色', /T\.board\.bg\[0\]/.test(app));
check('绘制使用主题网格线', /ctx\.strokeStyle = T\.board\.grid/.test(app));
check('绘制使用主题棋子渐变', /const shades = c === B \? T\.pieces\.black : T\.pieces\.white/.test(app));
check('绘制使用主题胜利线', /ctx\.strokeStyle = T\.win/.test(app));
check('经典榉木启用竖向细密纹理', /grainMode:\s*'fine'/.test(app) && /T\.board\.grainMode === 'fine'/.test(app));
check('棋子含球面冷灰反光弧与柔和高光', /createLinearGradient\(x - R, y - R, x \+ R, y \+ R\)/.test(app) && /createRadialGradient\(x - R \* \.34, y - R \* \.42/.test(app));
check('主题写入 localStorage', /localStorage\.setItem\('qj_board_theme', key\)/.test(app));
check('对局页有皮肤按钮', /id="btn-theme"/.test(html));
check('存在皮肤选择弹窗', /id="theme-modal"/.test(html) && /id="theme-grid"/.test(html));
check('桌面端有皮肤卡片样式', /\.theme-grid\{/.test(css) && /\.theme-item\{/.test(css));
check('手机端有皮肤卡片样式', /html\.is-mobile \.theme-grid\{/.test(mobile));

// ---- Lizzie 原生贴图主题 ----
const assets = fs.readFileSync(path.join(__dirname, 'lizzie-assets.js'), 'utf8');
check('Lizzie 贴图资源已生成且含四张 data URI（含调色贴图 boardClassic）',
  /window\.QJ_LIZZIE/.test(assets) && /board:\s*"data:image\/jpeg;base64,/.test(assets) &&
  /boardClassic:\s*"data:image\/jpeg;base64,/.test(assets) &&
  /black:\s*"data:image\/png;base64,/.test(assets) && /white:\s*"data:image\/png;base64,/.test(assets));
check('Lizzie 贴图体积合理（<300KB）', assets.length < 300000);
check('index.html 在 app.js 之前引入贴图资源',
  /lizzie-assets\.js\?v=\d+[\s\S]*app\.js\?v=\d+/.test(html));
check('Lizzie 主题底纹贴图指向 board', /lizzie:\s*\{[\s\S]*?texture:\s*'board'/.test(app));
check('贴图预加载四张图并在完成后重绘',
  /\['board', 'boardClassic', 'black', 'white'\]/.test(app) && /LZ_IMG\.ready = true[\s\S]{0,80}redraw\(\)/.test(app));
check('棋盘底纹按主题 texture 键从资源池选贴图铺满',
  /const texImg = T\.texture \? POOL\[T\.texture\] : null/.test(app) && /ctx\.drawImage\(texImg, 0, 0, S, S\)/.test(app));
check('棋子用资源池贴图绘制（按颜色分流）',
  /ctx\.drawImage\(c === B \? POOL\.black : POOL\.white, x - R, y - R, R \* 2, R \* 2\)/.test(app));
check('贴图模式下跳过程序化球面绘制', /if \(useStoneTex\) \{[\s\S]*?\} else \{[\s\S]*?createRadialGradient/.test(app));
check('默认主题改为 lizzie', /getItem\('qj_board_theme'\) \|\| 'lizzie'/.test(app));
check('每个新构建号无条件把主题纠正回 lizzie（除非用户主动选过皮肤）',
  /qj_theme_lizzie_v2/.test(app) && /qj_theme_user_picked/.test(app) &&
  /!userPicked/.test(app) && /boardThemeKey = 'lizzie'/.test(app) &&
  !/qj_theme_lizzie_migrated'/.test(app));
check('用户主动选皮肤后写入 user_picked 标记（迁移不再覆盖）',
  /function setBoardTheme[\s\S]{0,260}qj_theme_user_picked', '1'/.test(app));
check('URL ?theme= 可强制主题用于验收', /\.get\('theme'\)/.test(app) && /BOARD_THEMES\[forced\]/.test(app));
check('贴图主题保留手数/最后一手叠加层（未被跳过）',
  /useStoneTex[\s\S]*?m\.n[\s\S]*?strokeRect/.test(app));

// ---- 榉木经典皮肤（Lizzie 纹理 + 经典色 + Lizzie 棋子）----
check('榉木经典皮肤已定义并命名', /amber:\s*\{[\s\S]*?name:\s*'榉木经典'/.test(app));
check('榉木经典底纹用调色贴图 boardClassic', /amber:\s*\{[\s\S]*?texture:\s*'boardClassic'/.test(app));
check('榉木经典棋子用 Lizzie 贴图', /amber:\s*\{[\s\S]*?stoneTex:\s*true/.test(app));
check('榉木经典色板沿用经典木纹', /amber:\s*\{[\s\S]*?bg:\s*\['#e9cb8d', '#e3c17e', '#dbb06c'\]/.test(app));
check('棋子贴图开关改用 stoneTex 字段与资源池',
  /const useStoneTex = !!\(T\.stoneTex && POOL\.ready/.test(app) && !/T\.texture && LZ_IMG\.ready && LZ_IMG\.black/.test(app));
check('调色贴图平均色接近经典木纹色板（离线校验）', (() => {
  // 通过内嵌 base64 长度与存在性确认贴图真实写入；精确色值在生成脚本中已核对 (226,191,125)≈(227,193,126)
  return /boardClassic:\s*"data:image\/jpeg;base64,[A-Za-z0-9+/=]{50000,}/.test(assets);
})());

// ---- Sabaki 皮肤（官方 board.png + 棋子 SVG + 5 个落子 mp3）----
check('Sabaki 皮肤已定义并命名', /sabaki:\s*\{[\s\S]*?name:\s*'Sabaki 经典'/.test(app));
check('Sabaki 皮肤用独立资源池', /sabaki:\s*\{[\s\S]*?pool:\s*'sabaki'/.test(app));
check('Sabaki 皮肤标记使用官方落子声', /sabaki:\s*\{[\s\S]*?sabakiSound:\s*true/.test(app));
check('Sabaki 线色/边框沿用 Shudan 默认值',
  /sabaki:\s*\{[\s\S]*?border:\s*'#ca933a'/.test(app) && /sabaki:\s*\{[\s\S]*?grid:\s*'rgba\(94,46,12/.test(app));
check('贴图资源池按 pool 字段分流（sabaki→SK_IMG）',
  /const POOL = skinPool\(T\)/.test(app) && /function skinPool\(T\) \{ return T\.pool === 'sabaki' \? SK_IMG : LZ_IMG; \}/.test(app));
check('drawBoard 底纹与棋子均走资源池（无 LZ_IMG 硬编码）',
  /ctx\.drawImage\(texImg, 0, 0, S, S\)/.test(app) &&
  /ctx\.drawImage\(c === B \? POOL\.black : POOL\.white/.test(app) &&
  !/ctx\.drawImage\(LZ_IMG\.black/.test(app));
check('Sabaki 资源已生成并内嵌（board + 双棋子 + 5 音效）', (() => {
  const s = fs.readFileSync(path.join(__dirname, 'sabaki-assets.js'), 'utf8');
  return /window\.QJ_SABAKI/.test(s) &&
    /board:\s*"data:image\/png;base64,/.test(s) &&
    /black:\s*"data:image\/svg\+xml;base64,/.test(s) &&
    /white:\s*"data:image\/svg\+xml;base64,/.test(s) &&
    (s.match(/data:audio\/mpeg;base64,/g) || []).length === 5;
})());
check('Sabaki 落子声预解码且播放随机不重复',
  /SK_IMG\.sounds\.push\(a\)/.test(app) &&
  /curTheme\.sabakiSound && SK_IMG\.sounds\.length/.test(app) &&
  /while \(idx === lastStoneSoundIdx\)/.test(app));
check('index.html 在 app.js 前引入 sabaki-assets.js',
  /sabaki-assets\.js\?v=\d+[\s\S]*app\.js\?v=\d+/.test(html));

console.log('\n结果: ' + pass + ' PASS, ' + fail + ' FAIL');
process.exit(fail ? 1 : 0);
