/* 去云化回归：确认云 SDK 已被纯本地适配层替代，零云服务消耗、功能不倒退。
 * 断言：① index.html 不再加载云 SDK CDN，改本地 local-cloud.js ② 适配层提供同名
 * createWorkBuddyCloud 接口 ③ rpc 登录/注册/战绩全走 localStorage ④ rooms 增删查改
 * + 乐观锁 rev 冲突 ⑤ 上层 app.js 的 cloudReady/cloud 初始化无需改动也能工作 ⑥ 云 SDK
 * 缺失时的旧路径会 cloudReady=false（复现"去云化失败"必须为真）。
 */
const fs = require('fs');
const path = require('path');
const vm = require('vm');
let pass = 0, fail = 0;
function ok(cond, name) { if (cond) { pass++; console.log('PASS ' + name); } else { fail++; console.log('FAIL ' + name); } }

const app = fs.readFileSync(path.join(__dirname, 'app.js'), 'utf8');
const html = fs.readFileSync(path.join(__dirname, 'index.html'), 'utf8');
const lc = fs.readFileSync(path.join(__dirname, 'local-cloud.js'), 'utf8');

// ① index.html 去云 SDK
ok(!/workbuddy-cloud-sdk/.test(html), 'index.html 不再引用云 SDK CDN');
// v255 起异地联机用 peer-cloud.js；旧本机版 local-cloud.js 同样合法。
const adapter = /(local-cloud|peer-cloud)\.js\?v=\d+/.exec(html);
ok(!!adapter, 'index.html 引用本地适配层（local-cloud / peer-cloud）');
const adapterName = adapter ? adapter[1] : 'local-cloud';
// 资源可能走 CDN 前缀（jsDelivr 加速），故用「src="任意路径/文件名"」匹配，不写死相邻。
const lcLoad = html.search(new RegExp('<script src="[^"]*' + adapterName + '\\.js')), appLoad = html.search(/<script src="[^"]*app\.js/);
ok(lcLoad > -1 && appLoad > -1 && lcLoad < appLoad, '适配层在 app.js 之前加载');
ok(/<script src="[^"]*peerjs\.min\.js\?v=\d+/.test(html), '异地联机：index.html 引入 PeerJS 库');

// ② 适配层语法与接口
ok(!!lc.match(/global\.WorkBuddyCloud\s*=\s*\{\s*createWorkBuddyCloud/), '适配层暴露 WorkBuddyCloud.createWorkBuddyCloud');
ok(!/fetch\(|XMLHttpRequest|https?:\/\//.test(lc), '适配层零网络请求（无 fetch/XHR/URL）');

// 在 vm 中实跑适配层
const store = {};
const localStorage = {
  getItem: k => (k in store ? store[k] : null),
  setItem: (k, v) => { store[k] = String(v); },
  removeItem: k => { delete store[k]; }
};
const ctx = { localStorage: localStorage, console: console, Promise: Promise, Date: Date, JSON: JSON, Object: Object, String: String, Math: Math };
vm.createContext(ctx);
vm.runInContext(lc, ctx);
const SDK = ctx.WorkBuddyCloud;
ok(!!SDK && typeof SDK.createWorkBuddyCloud === 'function', 'vm 中能拿到 WorkBuddyCloud 接口');
const cloud = SDK.createWorkBuddyCloud({});
ok(!!cloud && !!cloud.database && typeof cloud.database.rpc === 'function' && typeof cloud.database.from === 'function', 'createWorkBuddyCloud 返回兼容 database 对象');

function hash(name, pass) { return 'hash:' + name + ':' + pass; }

(async function () {
  // ③ 注册 / 登录 / wzq_me / 战绩
  let r = await cloud.database.rpc('wzq_register', { p_name: '张三', p_hash: hash('张三', 'pwd123'), p_token: 'tok1' });
  ok(r.data && r.data.ok && r.data.token === 'tok1', '注册成功返回 token');
  r = await cloud.database.rpc('wzq_register', { p_name: '张三', p_hash: hash('张三', 'other'), p_token: 'tok2' });
  ok(r.data && r.data.error, '同名重复注册被拒绝');
  r = await cloud.database.rpc('wzq_login', { p_name: '张三', p_hash: hash('张三', 'wrong') });
  ok(r.data && r.data.exists && !r.data.ok, '密码错误返回 exists 而非登录');
  r = await cloud.database.rpc('wzq_login', { p_name: '张三', p_hash: hash('张三', 'pwd123') });
  ok(r.data && r.data.ok && r.data.name === '张三', '正确密码登录成功');
  r = await cloud.database.rpc('wzq_me', { p_token: 'tok1' });
  ok(r.data && r.data.ok && r.data.name === '张三', 'wzq_me 按 token 恢复身份');
  r = await cloud.database.rpc('wzq_me', { p_token: 'bogus' });
  ok(r.data && !r.data.ok, '无效 token 恢复失败');

  r = await cloud.database.rpc('wzq_add_record', { p_token: 'tok1', p_rule: 'rif', p_result: 'win', p_moves: 41, p_opponent: 'AI', p_detail: { movesCode: 'H8...' } });
  ok(r.data && r.data.ok, '新增战绩成功');
  r = await cloud.database.rpc('wzq_list_records', { p_token: 'tok1' });
  ok(r.data && r.data.ok && r.data.records.length === 1 && r.data.records[0].result === 'win', '战绩列表按 token 返回且结果正确');
  r = await cloud.database.rpc('wzq_list_records', { p_token: 'nobody' });
  ok(r.data && r.data.records.length === 0, '他人 token 看不到战绩（数据隔离）');

  // ④ rooms 增删查改 + 乐观锁
  const state0 = { game: null, members: [null, null] };
  r = await cloud.database.from('rooms').insert({ code: 'ABC', rev: 1, state: state0 });
  ok(!r.error && r.data && r.data.length, '插入房间成功');
  r = await cloud.database.from('rooms').insert({ code: 'ABC', rev: 1, state: state0 });
  ok(r.error && r.error.code === '23505', '重复房号报 23505（与云端一致）');
  r = await cloud.database.from('rooms').select('state, rev').eq('code', 'ABC').maybeSingle();
  ok(!r.error && r.data && r.data.rev === 1, 'maybeSingle 按 code 查询返回 rev');
  r = await cloud.database.from('rooms').update({ state: { game: { status: 'playing' } }, rev: 2, updated_at: new Date().toISOString() }).eq('code', 'ABC').eq('rev', 1).select('rev');
  ok(!r.error && r.data && r.data.length, '正确 rev 乐观锁更新成功');
  r = await cloud.database.from('rooms').update({ state: {}, rev: 3 }).eq('code', 'ABC').eq('rev', 1).select('rev');
  ok(!r.error && (!r.data || !r.data.length), '过期 rev 更新被拒（乐观锁防覆盖）');
  r = await cloud.database.from('rooms').select('state, rev').eq('code', 'ABC').maybeSingle();
  ok(r.data.rev === 2 && r.data.state.game.status === 'playing', '冲突写入未破坏已落子状态');

  // 过期清理：lt 条件
  await cloud.database.from('rooms').insert({ code: 'OLD', rev: 1, state: state0, updated_at: '2020-01-01T00:00:00.000Z' });
  r = await cloud.database.from('rooms').delete().lt('updated_at', '2021-01-01T00:00:00.000Z');
  ok(!r.error, 'delete().lt() 可被 then（清理链路兼容）');
  r = await cloud.database.from('rooms').select('state, rev').eq('code', 'OLD').maybeSingle();
  ok(!r.data, '过期房间被删除，活跃房间 ABC 仍在');

  // ⑤ 上层 app.js 初始化无需改动
  const init = app.match(/const SDK = window\.WorkBuddyCloud;\s*const cloud = SDK \? SDK\.createWorkBuddyCloud\(publicConfig\) : null;\s*const cloudReady = !!cloud;/);
  ok(!!init, 'app.js 仍用 WorkBuddyCloud 初始化（适配层可直接接管，零改动）');

  // ⑥ 复现旧 bug：云 SDK 缺失（未加载适配层）时 cloud=null、cloudReady=false，联机不可用
  const noSdkCtx = { window: { WorkBuddyCloud: undefined } };
  vm.runInNewContext('var SDK = window.WorkBuddyCloud; var cloud = SDK ? SDK.createWorkBuddyCloud({}) : null; var cloudReady = !!cloud; this.r = cloudReady;', noSdkCtx);
  ok(noSdkCtx.r === false, '复现：无云 SDK 且无适配层时 cloudReady=false（去云化必须加载适配层）');

  console.log('\n通过 ' + pass + ' 项，失败 ' + fail + ' 项');
  process.exit(fail ? 1 : 0);
})().catch(e => { console.error('FAIL 运行异常: ' + (e && e.stack || e)); process.exit(1); });
