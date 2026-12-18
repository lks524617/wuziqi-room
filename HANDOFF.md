# 棋间 · 项目交接说明（给接手的 AI / 开发者）

> 本文是给豆包、Qoder 或其他接手者看的。**动手前先完整读一遍本文 + README.md + `.workbuddy/memory/` 下的日志**，尤其是「铁律」和「已知坑」两节。这个项目已经反复踩过同一类坑，不要凭直觉重做。

- 项目根目录：`C:\Users\Administrator\WorkBuddy\2026-12-02-13-35-57`
- 线上地址（分享链接，**永不变**）：`https://wzq-room.app.workbuddy.host/?sharecode=WAQAL272EI`
- 应用标识：`.wbapp_yrNFgrHmGChd6vxc1D7qYU.genie`
- 静态资源托管带分享码校验：**任何资源请求不带 `sharecode` 会拿到 HTML 外壳或 403**。

---

## 0. 权限边界（先讲清楚）

| 能力 | 谁能做 | 说明 |
| --- | --- | --- |
| 改源码 | 任何以同一 Windows 用户运行的程序 | 目录就是普通本机文件夹，无额外开关 |
| 本地跑 / 跑测试 | 任何程序 | `npm start`，`node xxx-test.js` |
| 发布上线 | **仅 WorkBuddy 会话内的发布工具** | 绑定当前账号，无法转交给豆包 / Qoder |

**接手者改完代码后，把改动留在本地，交回 WorkBuddy 会话发布。**不要自己找上传方式，之前没有可用的独立发布凭据。

发布调用方式（仅 WorkBuddy 会话可用）：

```
workbuddy_sites_deploy
  action=deploy
  directory=C:/Users/Administrator/WorkBuddy/2026-12-02-13-35-57
  language=static
  appName=五子棋约棋
  domainPrefix=wzq-room
  userAskedToPublish=true
```

用户长期授权：**有改动直接发布上线，不要再询问确认**。

---

## 1. 当前基准版本（最后已知良好状态）

| 项 | 值 |
| --- | --- |
| 构建号（三处必须相同） | `20261211-1930` |
| `index.html` 中 `BUILD` | `20261211-1930` |
| `app.js` 中 `QJ_BUILD` / `MIG_VER` | `20261211-1930` |
| `version.json` 中 `build` | `20261211-1930` |
| `version.json` 资源版本 | `app.js:177`、`puzzles-data.js:1`、`insight-worker.js:41`、`styles.css:74`、`mobile.css:42`、`lizzie-assets.js:3` |
| 脚本引用 | `index.html` 里 `<script src="app.js?v=177">`；worker 在 `app.js` 里 `insight-worker.js?v=41` |

**每改一个资源，必须同时升三处构建号 + 对应资源的 `?v=` + `version.json` 里的版本号。** 只升 `?v=` 不够：用户标签页可能长期不重载，页面靠 `version.json` 轮询（120 秒）触发自动刷新。

---

## 2. 铁律（违反必出线上事故）

1. **构建号三处一致**：`index.html` 的 `var BUILD`、`app.js` 的 `const QJ_BUILD` 和 `MIG_VER`、`version.json` 的 `build`。改任一资源就升版本。`build-sync-test.js` 会查。
2. **自动刷新闸门不能回退**：`index.html` 的构建号自检必须是 `curV === wantV && lastBuild === mark` 才跳过；URL 不带正确 `_v=<build>` 时**必刷**。旧实现只看 sessionStorage 标记，导致「打开一次对、再打开又变旧」。
3. **用户主题选择要尊重**：`setBoardTheme()` 写 `qj_theme_user_picked='1'`。新构建号迁移只在用户**没主动选过**皮肤时把主题纠正回 `lizzie`。默认主题是 Lizzie 官方 default 原图，不许再自己生成木纹。
4. **Lizzie 贴图是「直接抄」的定稿**：`lizzie-assets.js` 来自用户提供的 Lizzie 官方 zip 里 `theme/board.png` + `black.png` + `white.png`，board 转 JPEG、棋子保 PNG，编成 data URI（约 129KB）。曾经自作主张用 `gen_wood.py` 生成波浪木纹，被用户明确否掉。**不要优化、不要调色、不要重生成。**
5. **任何改变棋盘状态的分支都必须紧跟一次重绘**：落子、应手、载入题面、撤销……都要紧接 `puzzleRender()` / `redraw()`，不要指望后续异步回包顺带刷新。
6. **发给 worker 的棋谱每手必须带 `color`**：`insight-worker.js` 的 `aiBoardFromMoves` 对没 color 的手一律当黑棋，会算出完全错误的应手。
7. **复用 worker 必须主动 ensure**：解题页不能直接等 `insightBooted`，那玩意只有进洞察页才会置位。要在当前入口调 `puzzleEnsureWorker()`。
8. **同一状态只留一个数据源**：手数、正解坐标、胜率等在多处展示时必须走统一刷新函数，不要各处自己写。
9. **胜率一律是引擎绝对胜率（黑方视角）**，不要改回相对 50% 基线。评级只按真实棋手归档（存储键 `qj_rating_v16`），强制手/成五/死水/多解一选/规则终局后手数不进六档统计。
10. **不要删 `.workbuddy/`**：那里面是项目数据和记忆，不是临时缓存。

---

## 3. 目录与职责

| 文件 | 作用 |
| --- | --- |
| `index.html` | 单页入口、hash 路由视图容器、构建号自检脚本（自动刷新） |
| `app.js` | 全部 UI 与业务：对局、联机、洞察、评级、PDF、解题、主题；`QJ_BUILD` 在这里 |
| `gomoku.js` | 规则引擎：落子合法性、禁手、成五判定、坐标工具 `G` |
| `insight-worker.js` | Rapfi WASM + 分析流水线 Worker；Blob 引导启动；解题专用快速路径 |
| `engine/` | Rapfi WASM 与权重（大文件，HTTP Range 断点续传） |
| `lizzie-assets.js` | Lizzie 原图 data URI（`window.QJ_LIZZIE`） |
| `puzzles-data.js` | `window.QJ_PUZZLES`：6011 道静态题 + 8 个网站题集元信息，约 1.87MB；由 `build-puzzles.js` 生成 |
| `renju-library.json` | RenjuNet 职业棋谱库（约 65MB） |
| `styles.css` / `mobile.css` | **桌面端 / 手机端布局各自独立维护**，改样式两边都要看 |
| `sw.js` | Service Worker：只补 COOP/COEP 头，不缓存带 `?v=` 的业务文件 |
| `server.js` | 本地静态服务；注入 COOP/COEP 以启用 `SharedArrayBuffer` 多线程 |
| `version.json` | 构建号 + 各资源版本号，前端轮询它决定自动刷新 |
| `*-test.js` | 38 个回归测试（Node 直接跑） |
| `app.js.bak-*`、`_*.js`、`_*.png` | 备份与调研脚本/截图，不要当源码改 |

本地启动：

```bash
npm start          # http://localhost:3000/
```

---

## 4. 主要子系统与现状

### 4.1 路由与视图
hash 路由：`#/home`、`#/ai`、`#/insight`、`#/puzzle`、`#/local`。新增视图要同时改：`showView` 列表、`bind()` 里的事件绑定、导航三处（桌面 `site-nav`、手机 `mobile-nav`、`m-mode-switch`）、`redraw()`。

按钮绑定除 `.onclick` 外，还要有 `document` 级捕获委托（`closest('#id')`）——之前反复出现「点了没反应」。

### 4.2 棋盘主题
主题键 `lizzie`（默认）、`classic`、`maple` 等 6 套程序化皮肤。`drawBoard()` 里 `T.texture === true && LZ_IMG.ready` 走贴图分支，叠加手数/最后一手/胜利线。

诊断参数：
- `?theme=<key>` 强制主题
- `?diag=1` 把 `build / theme / lzReady / assets / qjl` 写进 `document.title`

### 4.3 解题页（当前是「引擎对弈」模式）
用户明确否掉了「点一步判一步是否最佳手」，要求引擎当对手：

- 玩家执题面待走方；引擎执另一方自动应手。
- 玩家先连五 = 解出（自动从错题本移出）；引擎先连五或棋盘满 = 失败（自动收进错题本）。
- 提示仍是引擎给玩家的当前一选（`purpose:'puzzle-hint'`）。
- 预设答案 `l` 只保留为题库数据，不再逐手判题。
- 错题 / 收藏：`qj_puzzle_wrong_v1` / `qj_puzzle_fav_v1`，稳定 ID = 题集 ID + FNV-1a(题面 JSON)。
- token 号段从 `900000` 起，与对局 AI token 隔离；`puzzleOnWorkerMessage()` 做分流。

Worker 侧：`puzzleReply()` 是解题专用短路径——固定 1.2 秒搜索、2.2 秒看门狗，不跑 probe / multiPV；超时或没坐标时用 `aiCandidates` 棋形兜底，**保证每手必回**。诊断参数 `?puzdiag=1` 会把 boot / 请求 / 回包 / 错误横幅写进标题栏。

### 4.4 Worker 启动
托管环境里直接用 `new Worker('insight-worker.js?v=..')` 会偶发「脚本加载失败（无错误详情）」。当前方案：**Blob 引导**——主线程 `fetch` 脚本源码、校验含「棋间 · 棋局洞察引擎线程」、把绝对路径和分享码注入 Worker 全局后执行。失败回 `bootfail` 并给出明确原因。`rebuildInsightWorker()` 要回收 objectURL。

### 4.5 洞察 / 评级 / PDF
- 洞察页：逐手一览在棋盘下方，胜率曲线限高在板块内，黑白曲线严格对称，逐手按行棋方视角显示胜率。复盘时间控制参考 Meter Gomoku。
- 评级 v17 三阶段：开局前 15 手 / 中盘 16 手起 / 尾盘自一方必胜（WIN/LOSS）或死水必和起至终局。阶段评分门槛 3/5，综合 3/12，长期档案 ≥3 手，尾盘执行手计分、规则终局后手数不计分、死水段不计分，权重恒为 20/50/30。
- PDF 报告板块：本局摘要、棋力评估表、棋风画像、全局走势表、关键时刻 Top N、逐手分析表、双方表现与建议、评估方法。棋盘居中放大到 `min(CW,520)`，曲线移到棋盘下方整宽。

---

## 5. 测试

每个测试都用 `node xxx-test.js` 跑，末尾打印「通过 N 项，失败 0 项」。全量跑：

```bash
cd "C:/Users/Administrator/WorkBuddy/2026-12-02-13-35-57"
for f in *test.js; do echo "=== $f ==="; node "$f"; done
```

已知情况：
- `engine-profile-test.js` 的「VCF 1 秒」「12 线程吞吐」受本机负载影响会偶发失败，与业务无关，关掉浏览器标签页重跑。
- 多个旧评级测试（`wzq-rating-v4/v5/v7/v14-test.js`）用正则从 `app.js` 抠函数源码塞进 `eval` 跑。**改 `summarizeSide` / `estimateGameRating` 的签名或依赖时必须同步改正则与注入常量**，否则报 `not found`。
- 新增修复必须配**能复现旧 bug** 的断言（用 `new Function` 跑旧实现验证会抛错）。
- 自检必须覆盖用户真实规则路径：曾经自检只用无禁手规则，绕过了连珠分支的 `b is not defined`，导致「点了没反应」反复三轮。

关键测试：`build-sync-test.js`、`build-reload-test.js`、`board-themes-test.js`、`puzzle-flow-test.js`、`puzzle-book-test.js`、`puzzle-test.js`、`worker-sharecode-test.js`、`ai-duel-test.js`、`insight-quality-test.js`。

---

## 6. 发布后核验

发布后必须做：

1. `curl -sS "https://wzq-room.app.workbuddy.host/?sharecode=WAQAL272EI"` 检查首页 `BUILD` 和 `app.js?v=`。
2. `curl -sS "https://wzq-room.app.workbuddy.host/app.js?v=<新版>&sharecode=WAQAL272EI"` 检查 `QJ_BUILD` 与新代码。
3. 用浏览器带 `_v=<build>` 打开，读标题栏诊断；确认无顶部红条。
4. `present_files` 展示 `.wbapp_yrNFgrHmGChd6vxc1D7qYU.genie`。

页面顶部 `#qj-banner` 是**未捕获异常可视化通道**（`qjReportError` + `window.onerror`）。用户截图报红条时，优先让他截红条上的文字，不要靠猜。

---

## 7. 已知坑速查（按踩坑次数排序）

1. 用户标签页不刷新 → 只有 `?v=` 不够，靠构建号轮询 + `_v` 闸门。
2. Worker 脚本 URL 无详情加载失败 → Blob 引导 + fetch 校验。
3. Worker 收到 `ai` 只发 `ai-progress` 不发 `ai-done` → 解题必须走 `puzzleReply()` 短路径。
4. 落子后棋盘不显示 → 漏了重绘。
5. 棋子显示 `undefined` → 题面棋子没写 `n`，凡是显示手数的棋子 `moves` 里每颗都要有连续 `n`。
6. 棋盘「还是原来的」→ 主题迁移标记失效 + 自动刷新竞态，两个都要查。
7. 用户说「照抄」某个软件的外观 → 直接抄原图/原文件，不要生成、不要优化。
8. 桌面与手机样式分开维护，改一边必查另一边。
9. 评分/胜率口径改动前先确认是否违反绝对胜率和 v17 三阶段约定。
10. 分享链接永远不变；新功能都在同一应用内加视图，不要另建应用。
