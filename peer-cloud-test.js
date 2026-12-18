/*
 * peer-cloud-test.js —— 异地联机 P2P 适配层测试
 *
 * 用内存版 mock PeerJS 模拟「信令服务器 + WebRTC DataChannel」，
 * 让两个隔离的页面上下文（各自 localStorage/sessionStorage）真实互连，
 * 验证：房间建连、角色分配、落子同步、乐观锁冲突、rpc 与本机降级。
 */
'use strict';
const fs = require('fs');
const vm = require('vm');
const assert = require('assert');
const path = require('path');

const SRC = fs.readFileSync(path.join(__dirname, 'peer-cloud.js'), 'utf8');
let passed = 0;
function ok(cond, msg) { assert.ok(cond, msg); passed++; }

/* ---------- 内存版 PeerJS：模拟信令 + DataChannel ---------- */
function makePeerWorld() {
  const peers = Object.create(null);
  function bus() { return peers; }

  function Emitter() { this._h = Object.create(null); }
  Emitter.prototype.on = function (ev, fn) { (this._h[ev] = this._h[ev] || []).push(fn); return this; };
  Emitter.prototype.emit = function (ev, arg) {
    (this._h[ev] || []).slice().forEach(fn => { try { fn(arg); } catch (e) {} });
  };

  function Conn(localId, remoteId) {
    Emitter.call(this);
    this.localId = localId; this.remoteId = remoteId; this.peer = null;
  }
  Conn.prototype = Object.create(Emitter.prototype);
  Conn.prototype.constructor = Conn;
  Conn.prototype.send = function (msg) {
    const self = this;
    Promise.resolve().then(() => { if (self.peer) self.peer.emit('data', msg); });
  };
  Conn.prototype.close = function () { const self = this; Promise.resolve().then(() => self.emit('close')); };

  function Peer(id) {
    Emitter.call(this);
    this.id = id;
    const self = this;
    if (peers[id]) {
      Promise.resolve().then(() => self.emit('error', { type: 'peer-unavailable', message: 'ID is taken' }));
    } else {
      peers[id] = this;
      Promise.resolve().then(() => self.emit('open', id));
    }
  }
  Peer.prototype = Object.create(Emitter.prototype);
  Peer.prototype.constructor = Peer;
  Peer.prototype.connect = function (targetId) {
    const self = this;
    const conn = new Conn(self.id, targetId);
    Promise.resolve().then(() => {
      const target = peers[targetId];
      if (!target) { conn.emit('error', { type: 'peer-unavailable' }); return; }
      const remote = new Conn(targetId, self.id);
      conn.peer = remote; remote.peer = conn;
      conn.emit('open');
      target.emit('connection', remote);
    });
    return conn;
  };
  Peer.prototype.destroy = function () { if (peers[this.id] === this) delete peers[this.id]; };

  Peer.__bus = bus;
  return Peer;
}

function makeStorage(seed) {
  const m = Object.assign({}, seed || {});
  return {
    getItem(k) { return Object.prototype.hasOwnProperty.call(m, k) ? m[k] : null; },
    setItem(k, v) { m[k] = String(v); },
    removeItem(k) { delete m[k]; },
    _dump() { return Object.assign({}, m); }
  };
}

function newPage(Peer, clientId, seedSession) {
  const sandbox = {
    localStorage: makeStorage(),
    sessionStorage: makeStorage(Object.assign({ qj_client_id: clientId }, seedSession || {})),
    Peer: Peer,
    setTimeout: setTimeout, clearTimeout: clearTimeout,
    console: console
  };
  sandbox.window = sandbox;
  vm.createContext(sandbox);
  vm.runInContext(SRC, sandbox);
  const cloud = sandbox.WorkBuddyCloud.createWorkBuddyCloud({});
  return { sandbox, cloud, db: cloud.database };
}

const sleep = ms => new Promise(r => setTimeout(r, ms));

/* ---------- 测试主体 ---------- */
(async function run() {
  /* 1. rpc：账号注册 / 登录 / 战绩（本机语义不变） */
  {
    const Peer = makePeerWorld();
    const a = newPage(Peer, 'rpcClient');
    const reg = await a.db.rpc('wzq_register', { p_name: '小明', p_hash: 'h1', p_token: 't1' });
    ok(reg.data && reg.data.ok === true, '注册应成功');
    const dup = await a.db.rpc('wzq_register', { p_name: '小明', p_hash: 'h2', p_token: 't2' });
    ok(dup.data && dup.data.error === '名字已被使用', '重名应被拒绝');
    const loginOk = await a.db.rpc('wzq_login', { p_name: '小明', p_hash: 'h1' });
    ok(loginOk.data && loginOk.data.ok === true && loginOk.data.token === 't1', '正确密码登录成功');
    const loginBad = await a.db.rpc('wzq_login', { p_name: '小明', p_hash: 'wrong' });
    ok(loginBad.data && loginBad.data.exists === true && !loginBad.data.ok, '错误密码返回 exists 而非 ok');
    const me = await a.db.rpc('wzq_me', { p_token: 't1' });
    ok(me.data && me.data.ok && me.data.name === '小明', 'wzq_me 返回当前账号');
    await a.db.rpc('wzq_add_record', { p_token: 't1', p_rule: '连珠', p_result: 'win', p_moves: 'a1b2' });
    const recs = await a.db.rpc('wzq_list_records', { p_token: 't1' });
    ok(recs.data && recs.data.ok && recs.data.records.length === 1, '战绩写入并可列出');
  }

  /* 2. 无 PeerJS 时本机双窗口降级 */
  {
    const a = newPage(undefined, 'localA');   // Peer 未定义 → 降级路径
    const ins = await a.db.from('rooms').insert({ code: 'LOCA', rev: 1, state: { game: null, members: {} } }).select('state, rev');
    ok(ins.data && ins.data[0] && ins.data[0].rev === 1, '本机降级 insert 成功');
    const got = await a.db.from('rooms').select('state, rev').eq('code', 'LOCA').maybeSingle();
    ok(got.data && got.data.rev === 1, '本机降级 select 可读回');
    const dup = await a.db.from('rooms').insert({ code: 'LOCA', rev: 1, state: {} }).select();
    ok(dup.error && dup.error.code === '23505', '本机降级重复房间报 23505');
    const upd = await a.db.from('rooms').update({ rev: 2, state: { game: 'x' } }).eq('code', 'LOCA').eq('rev', 1).select('rev');
    ok(upd.data && upd.data.length === 1, '本机降级 rev 匹配可 update');
    const stale = await a.db.from('rooms').update({ rev: 9 }).eq('code', 'LOCA').eq('rev', 1).select('rev');
    ok(stale.data && stale.data.length === 0, '本机降级 rev 过期返回空（触发重试）');
  }

  /* 3. P2P：创房者成 host，加入者成 guest，双向同步 */
  {
    const Peer = makePeerWorld();
    const seedState = { code: 'P2P1', roomMode: 'single', members: { 0: { id: 'hostClient' }, 1: null }, game: null, history: [] };
    const host = newPage(Peer, 'hostClient');
    const guest = newPage(Peer, 'guestClient');

    // host 创房：tryGuest 连不上 → becomeHost
    const ins = await host.db.from('rooms').insert({ code: 'P2P1', rev: 1, state: seedState }).select('state, rev');
    ok(ins.data && ins.data[0] && ins.data[0].rev === 1, '创房 insert 返回 rev=1');
    ok(host.sandbox.__QJ_PEER_CLOUD__.state().role === 'host', '创房者角色为 host');
    ok(Peer.__bus()['wzq-P2P1'] !== undefined, 'host peer id = wzq-P2P1 已注册');

    // guest 加入：走 cloudEnsure 的真实路径（先 select 空，再 insert 建连）
    const preFetch = await guest.db.from('rooms').select('state, rev').eq('code', 'P2P1').maybeSingle();
    ok(preFetch.data === null, '加入者初次 select 为空（尚未建连）');
    const join = await guest.db.from('rooms').insert({ code: 'P2P1', rev: 1, state: seedState }).select('state, rev');
    ok(join.data && join.data[0] && join.data[0].rev === 1, '加入者 insert 建连成功并拉到权威副本');
    ok(guest.sandbox.__QJ_PEER_CLOUD__.state().role === 'guest', '加入者角色为 guest');
    ok(guest.sandbox.__QJ_PEER_CLOUD__.state().hasPeerConn === true, 'guest 已建立 host DataChannel');
    const fetched = await guest.db.from('rooms').select('state, rev').eq('code', 'P2P1').maybeSingle();
    ok(fetched.data && fetched.data.rev === 1, '建连后 fetch 拿到 host 的 rev=1');

    // guest 落子：set 到 host，host 应用并广播
    const guestState = JSON.parse(JSON.stringify(seedState));
    guestState.members[1] = { id: 'guestClient' };
    guestState.game = { moves: [{ x: 7, y: 7, color: 1 }], startedAt: 111 };
    const gUpd = await guest.db.from('rooms').update({ state: guestState, rev: 2, updated_at: new Date().toISOString() }).eq('code', 'P2P1').eq('rev', 1).select('rev');
    ok(gUpd.data && gUpd.data.length === 1 && gUpd.data[0].rev === 2, 'guest 落子 update 成功');
    await sleep(10);
    const hostAfter = await host.db.from('rooms').select('state, rev').eq('code', 'P2P1').maybeSingle();
    ok(hostAfter.data && hostAfter.data.rev === 2, 'host 权威副本同步到 rev=2');
    ok(hostAfter.data.state.game.moves[0].x === 7, 'host 收到 guest 的落子内容');

    // host 落子：host 直接改权威，guest 轮询 get 拿到
    const hostState = JSON.parse(JSON.stringify(hostAfter.data.state));
    hostState.game.moves.push({ x: 8, y: 8, color: 2 });
    const hUpd = await host.db.from('rooms').update({ state: hostState, rev: 3, updated_at: new Date().toISOString() }).eq('code', 'P2P1').eq('rev', 2).select('rev');
    ok(hUpd.data && hUpd.data.length === 1, 'host 落子 update 成功');
    const guestAfter = await guest.db.from('rooms').select('state, rev').eq('code', 'P2P1').maybeSingle();
    ok(guestAfter.data && guestAfter.data.rev === 3, 'guest 轮询拿到 host 的 rev=3');
    ok(guestAfter.data.state.game.moves.length === 2, 'guest 看到双方各一手的完整棋谱');

    // 乐观锁冲突：guest 用过期的 rev 提交，应失败并对齐
    const staleState = JSON.parse(JSON.stringify(guestAfter.data.state));
    staleState.game.moves.push({ x: 9, y: 9, color: 1 });
    const conflict = await guest.db.from('rooms').update({ state: staleState, rev: 4, updated_at: new Date().toISOString() }).eq('code', 'P2P1').eq('rev', 2).select('rev');
    ok(conflict.data && conflict.data.length === 0, '过期 rev 的写入被 host 拒绝（空 data）');
    const aligned = await guest.db.from('rooms').select('state, rev').eq('code', 'P2P1').maybeSingle();
    ok(aligned.data && aligned.data.rev === 3, 'guest 冲突后对齐到权威 rev=3');

    // 用正确 rev 重试应成功
    const retry = await guest.db.from('rooms').update({ state: staleState, rev: 4, updated_at: new Date().toISOString() }).eq('code', 'P2P1').eq('rev', 3).select('rev');
    ok(retry.data && retry.data.length === 1, '对齐后用正确 rev 重试成功');
  }

  console.log('通过 ' + passed + ' 项，失败 0 项');
})().catch(e => { console.error('失败：', e && e.stack || e); process.exitCode = 1; });
