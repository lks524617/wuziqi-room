# 棋间 · 五子棋约棋

一个功能完整的在线五子棋 / 连珠对弈平台。木质棋盘质感、清脆落子声、离线引擎分析、棋力评估与职业棋谱库，打开浏览器即可对局。

在线演示：https://wzq-room.app.workbuddy.host/?sharecode=WAQAL272EI

## 功能

- **本地对战**：双人同屏对弈，八种规则（无禁手、一手交换、Swap2、RIF、山口、SosoF8、塔十、简单有禁手），包干 / 加秒 / 无限步时等计时方式。
- **好友约棋**：创建房间、分享链接邀请好友，联机对弈、观战与换位。
- **战绩记录**：登录账号后记录对局；游客可对局但不产生记录。
- **棋局洞察**：接入 Rapfi 引擎（WASM / 多线程），逐手胜率分析、自动播放、自定义思考时间与规则。
- **棋力评估**：基于逐手表现评估双方水平与等级分（协议 v12）。
- **棋谱库**：RenjuNet 职业棋谱，支持中英文 / 中文名搜索，一键导入复盘。
- **报告导出**：复盘分析导出为 PDF 电子版。
- **自定义棋盘**：落子音效、最后一手标记、坐标与候选点提示。

## 本地运行

```bash
npm start
```

然后访问 http://localhost:3000/

`server.js` 使用 Node HTTP 托管静态资源，注入 COOP/COEP 响应头以启用 `SharedArrayBuffer`，从而解锁 Rapfi 多线程 WASM；同时支持 HTTP Range 请求，供引擎与权重文件分块断点续传。

## 技术栈

- 原生 JavaScript（无前端框架），Canvas 棋盘渲染，Web Audio 落子音效
- Rapfi 引擎 WASM（单线程 / 多线程 SIMD 版本），Web Worker 分析
- WorkBuddy 云服务（房间同步、账号、战绩）
- Service Worker 缓存与 IndexedDB 大文件缓存
- hash 路由的单页应用结构

## 目录结构

```
index.html            页面入口
app.js                主界面与交互逻辑
styles.css            样式
gomoku.js             规则与棋盘逻辑
insight-worker.js     引擎分析 Worker
sw.js                 Service Worker
server.js             本地 HTTP 服务
engine/               Rapfi WASM 引擎与权重文件
renju-library.json    RenjuNet 棋谱库（约 65MB）
```

## 说明

- `app.js` 中的云服务配置（publishableKey / resourceId / endpoint）为公开配置，来源于 WorkBuddy 云服务环境。
- `renju-library.json` 棋谱数据来源于 RenjuNet，版权归原作者所有；请遵守其授权条款，商用或公开运营前需自行确认授权。
- 引擎与权重文件来自 Rapfi 开源项目。

## 许可

源码供学习与交流使用。第三方资源（棋谱数据、引擎权重）按各自原始许可执行。
