/*
 * peer-cloud.js —— 棋间「异地联机」PeerJS 数据适配层
 *
 * 与 WorkBuddyCloud 完全同签名：createWorkBuddyCloud() / database.rpc() /
 * database.from()，让 app.js 上层逻辑（登录、战绩、房间联机）无需改动。
 *
 * 数据分两块：
 *   1) 账号 / 战绩：仍落同源 localStorage（每台设备各自保存，零网络、零费用）。
 *   2) 房间联机：走 PeerJS DataChannel（WebRTC P2P），不依赖任何云数据库。
 *      - 创房者是房间权威节点（host），peer id = wzq-<房间码>，持有 state + rev，
 *        串行化所有写入（等价原来云端的乐观锁）。
 *      - 加入者是 guest，peer id = wzq-<房间码>-<clientId>，连到 host 后用
 *        get / set 消息读写权威副本。
 *      - 双方都在线才能对弈；host 关页面则房间失效——这是 P2P 的固有约束。
 *
 * 依赖：peerjs.min.js（先于本文件加载）。若 PeerJS 未加载，房间功能降级为
 *       本机 localStorage 双窗口模式，账号/战绩不受影响。
 */
(function (global) {
  'use strict';

  var K_ACCOUNTS = 'qj_cloud_accounts_v1';
  var K_RECORDS  = 'qj_cloud_records_v1';
  var K_CREATED  = 'qj_p2p_created_code';   // app.js 创房时写入，用于秒开 host
  var CONNECT_TIMEOUT = 5000;               // guest 连 host 超时
  var ASK_TIMEOUT = 4000;                   // get/set 请求超时

  /* ---------------- 通用工具 ---------------- */
  function readJSON(key, def) {
    try { var s = global.localStorage.getItem(key); return s ? JSON.parse(s) : def; }
    catch (e) { return def; }
  }
  function writeJSON(key, val) {
    try { global.localStorage.setItem(key, JSON.stringify(val)); return true; }
    catch (e) { return false; }
  }
  function nowISO() { return new Date().toISOString(); }
  function str(v) { return v == null ? '' : String(v); }
  function hasPeer() { return typeof global.Peer === 'function'; }

  var clientId = null;
  try { clientId = global.sessionStorage.getItem('qj_client_id'); } catch (e) {}
  if (!clientId) {
    clientId = Math.random().toString(36).slice(2, 12);
    try { global.sessionStorage.setItem('qj_client_id', clientId); } catch (e) {}
  }

  /* ---------------- 账号 / 战绩 rpc（沿用本机实现） ---------------- */
  function rpc(name, p) {
    return Promise.resolve().then(function () {
      p = p || {};
      if (name === 'wzq_me') {
        var accs = readJSON(K_ACCOUNTS, []);
        for (var i = 0; i < accs.length; i++) if (accs[i].token === p.p_token) {
          return { data: { ok: true, name: accs[i].name }, error: null };
        }
        return { data: { ok: false }, error: null };
      }
      if (name === 'wzq_login') {
        var accs = readJSON(K_ACCOUNTS, []), a = null;
        for (var i = 0; i < accs.length; i++) if (accs[i].name === p.p_name) { a = accs[i]; break; }
        if (!a) return { data: { ok: false }, error: null };
        if (a.hash !== p.p_hash) return { data: { exists: true }, error: null };
        return { data: { ok: true, name: a.name, token: a.token }, error: null };
      }
      if (name === 'wzq_register') {
        var accs = readJSON(K_ACCOUNTS, []);
        for (var i = 0; i < accs.length; i++) if (accs[i].name === p.p_name) {
          return { data: { error: '名字已被使用' }, error: null };
        }
        accs.push({ name: p.p_name, hash: p.p_hash, token: p.p_token });
        writeJSON(K_ACCOUNTS, accs);
        return { data: { ok: true, name: p.p_name, token: p.p_token }, error: null };
      }
      if (name === 'wzq_list_records') {
        var all = readJSON(K_RECORDS, []), out = [];
        for (var i = 0; i < all.length; i++) if (all[i].token === p.p_token) out.push(all[i].rec);
        return { data: { ok: true, records: out }, error: null };
      }
      if (name === 'wzq_add_record') {
        var all = readJSON(K_RECORDS, []);
        var rec = {
          rule: p.p_rule, opponent: p.p_opponent, my_color: p.p_my_color,
          result: p.p_result, moves: p.p_moves, room_code: p.p_room_code,
          detail: p.p_detail, created_at: nowISO()
        };
        all.unshift({ token: p.p_token, rec: rec });
        if (all.length > 1000) all.length = 1000;
        writeJSON(K_RECORDS, all);
        return { data: { ok: true }, error: null };
      }
      return { data: null, error: { message: 'unknown rpc ' + name } };
    });
  }

  /* ---------------- P2P 房间上下文 ---------------- */
  // 单个标签同一时刻只在一个房间；切换房间时销毁旧 peer 重建。
  var C = {
    code: null, role: null, peer: null, hostConn: null,
    guests: {},        // host 侧：code 不可变，key = conn 序号
    auth: null,        // host 侧权威 {state, rev}
    cache: null,       // guest 侧本地副本 {state, rev}
    creating: null     // 防止并发重复建连
  };
  var seq = 0;
  var pending = {};    // rid -> {resolve, timer}

  function peerId(code, role) {
    return role === 'host' ? 'wzq-' + code : 'wzq-' + code + '-' + clientId;
  }
  function iceConfig() {
    return {
      config: {
        iceServers: [
          { urls: 'stun:stun.l.google.com:19302' },
          { urls: 'stun:stun1.l.google.com:19302' },
          { urls: 'stun:global.stun.twds.com.tw:3478' }
        ]
      },
      debug: 0
    };
  }
  function closeCurrentPeer() {
    try { if (C.peer) C.peer.destroy(); } catch (e) {}
    C.peer = null; C.hostConn = null; C.guests = {};
    C.role = null; C.code = null; C.auth = null; C.cache = null;
    Object.keys(pending).forEach(function (rid) {
      try { clearTimeout(pending[rid].timer); pending[rid].resolve(null); } catch (e) {}
      delete pending[rid];
    });
  }
  function answer(rid, value) {
    var p = pending[rid];
    if (!p) return;
    try { clearTimeout(p.timer); } catch (e) {}
    delete pending[rid];
    p.resolve(value);
  }
  function ask(conn, msg, timeout) {
    if (!conn) return Promise.resolve(null);
    return new Promise(function (resolve) {
      var rid = 'r' + (++seq);
      var timer = setTimeout(function () { answer(rid, null); }, timeout || ASK_TIMEOUT);
      pending[rid] = { resolve: resolve, timer: timer };
      try { conn.send(Object.assign({}, msg, { rid: rid })); }
      catch (e) { answer(rid, null); }
    });
  }
  function broadcast(msg) {
    Object.keys(C.guests).forEach(function (k) {
      try { C.guests[k].send(msg); } catch (e) {}
    });
  }
  function onData(msg, conn) {
    if (!msg || !msg.t) return;
    if (C.role === 'host' && C.auth) {
      if (msg.t === 'get') {
        try { conn.send({ t: 'state', state: C.auth.state, rev: C.auth.rev, rid: msg.rid }); } catch (e) {}
        return;
      }
      if (msg.t === 'set') {
        // msg.expectRev = app.js update().eq('rev', 旧rev) 的期望值（乐观锁基线）；
        // msg.rev = patch 里的新 rev。必须用「期望旧值」比对权威副本，不能用新值。
        var expect = (typeof msg.expectRev === 'number') ? msg.expectRev : Number(msg.rev) - 1;
        var ok = expect === Number(C.auth.rev);
        if (ok) {
          C.auth.state = msg.state; C.auth.rev = msg.rev;
          broadcast({ t: 'push', state: C.auth.state, rev: C.auth.rev });
        }
        try { conn.send({ t: 'ack', ok: ok, rev: C.auth.rev, rid: msg.rid }); } catch (e) {}
        return;
      }
    }
    if (C.role === 'guest') {
      if (msg.t === 'state' && msg.rid) { answer(msg.rid, { state: msg.state, rev: msg.rev }); return; }
      if (msg.t === 'ack' && msg.rid) { answer(msg.rid, { ok: msg.ok, rev: msg.rev }); return; }
      if (msg.t === 'push') { C.cache = { state: msg.state, rev: msg.rev }; return; }
    }
  }
  function wirePeer(peer) {
    peer.on('connection', function (conn) {
      if (C.role !== 'host') { try { conn.close(); } catch (e) {} return; }
      var key = 'g' + (++seq);
      C.guests[key] = conn;
      conn.on('data', function (msg) { onData(msg, conn); });
      conn.on('close', function () { delete C.guests[key]; });
      conn.on('error', function () { delete C.guests[key]; });
    });
    peer.on('error', function (err) { /* 交给上层超时处理，避免未捕获 */ });
  }
  function openPeer(peer) {
    return new Promise(function (resolve, reject) {
      var done = false;
      peer.on('open', function (id) { if (!done) { done = true; resolve(id); } });
      peer.on('error', function (err) {
        if (!done) { done = true; reject(err); }
      });
    });
  }

  // 成为 host：注册 wzq-<code>，以 row.state 初始化权威副本
  function becomeHost(code, state, rev) {
    return new Promise(function (resolve, reject) {
      closeCurrentPeer();
      var peer = new global.Peer(peerId(code, 'host'), iceConfig());
      C.code = code; C.role = 'host'; C.peer = peer;
      wirePeer(peer);
      var settled = false;
      peer.on('open', function () {
        if (settled) return;
        settled = true;
        C.auth = { state: state, rev: rev };
        try { global.sessionStorage.setItem(K_CREATED, code); } catch (e) {}
        resolve(true);
      });
      peer.on('error', function (err) {
        if (!settled) { settled = true; reject(err); }
      });
    });
  }

  // 尝试以 guest 身份连接 host；连不上返回 false
  function tryGuest(code) {
    return new Promise(function (resolve) {
      closeCurrentPeer();
      var peer;
      try { peer = new global.Peer(peerId(code, 'guest'), iceConfig()); }
      catch (e) { resolve(false); return; }
      C.code = code; C.role = 'guest'; C.peer = peer;
      wirePeer(peer);
      var settled = false;
      function finish(ok) { if (settled) return; settled = true; resolve(ok); }
      peer.on('open', function () {
        var conn = peer.connect('wzq-' + code, { reliable: true });
        C.hostConn = conn;
        var cSettled = false;
        conn.on('open', function () {
          if (cSettled) return;
          cSettled = true;
          conn.on('data', function (msg) { onData(msg, conn); });
          finish(true);
        });
        conn.on('error', function () { if (!cSettled) { cSettled = true; finish(false); } });
        setTimeout(function () { if (!cSettled) { cSettled = true; finish(false); } }, CONNECT_TIMEOUT);
      });
      peer.on('error', function () { finish(false); });
      setTimeout(function () { finish(false); }, CONNECT_TIMEOUT + 1500);
    });
  }

  // 确保进入某房间：优先复用，否则按角色建连
  function ensureRoom(code, state, rev) {
    if (C.creating) return C.creating;
    if (C.code === code && C.role && (C.role === 'host' ? C.auth : C.hostConn)) {
      return Promise.resolve(C.role);
    }
    C.creating = (function () {
      var created = false;
      try { created = global.sessionStorage.getItem(K_CREATED) === code; } catch (e) {}
      if (created) {
        // 创房者秒开：直接注册 host id；若 id 被占用（另一 host 在线）则降为 guest
        return becomeHost(code, state, rev).catch(function () {
          return tryGuest(code).then(function (ok) {
            if (!ok) throw new Error('房间已存在但无法连接');
            return 'guest';
          });
        });
      }
      // 加入者：先连 host；连不上再自建 host
      return tryGuest(code).then(function (ok) {
        if (ok) return 'guest';
        return becomeHost(code, state, rev);
      });
    })().then(function (role) { C.creating = null; return role; }, function (e) {
      C.creating = null; throw e;
    });
    return C.creating;
  }

  // 本机双窗口降级（PeerJS 未加载时）：与旧 local-cloud 相同的 localStorage 语义
  var K_ROOMS_LOCAL = 'qj_cloud_rooms_v1';
  function localRooms() { return readJSON(K_ROOMS_LOCAL, {}); }

  /* ---------------- 链式查询构造器（与原接口一致） ---------------- */
  function Query(table) {
    this._table = table;
    this._op = 'select';
    this._filters = [];
    this._single = false;
    this._row = null;
    this._patch = null;
  }
  Query.prototype.select = function () { return this; };
  Query.prototype.eq = function (col, val) { this._filters.push({ col: col, val: val, op: 'eq' }); return this; };
  Query.prototype.lt = function (col, val) { this._filters.push({ col: col, val: val, op: 'lt' }); return this; };
  Query.prototype.insert = function (row) { this._op = 'insert'; this._row = row; return this; };
  Query.prototype.update = function (patch) { this._op = 'update'; this._patch = patch; return this; };
  Query.prototype.delete = function () { this._op = 'delete'; return this; };
  Query.prototype.maybeSingle = function () { this._single = true; return this._run(); };
  Query.prototype.then = function (a, b) { return this._run().then(a, b); };
  Query.prototype.catch = function (a) { return this._run().catch(a); };
  function eqValue(filters, col) {
    for (var i = 0; i < filters.length; i++) {
      if (filters[i].op === 'eq' && filters[i].col === col) return { has: true, val: filters[i].val };
    }
    return { has: false, val: null };
  }
  function matchFilters(row, filters) {
    for (var i = 0; i < filters.length; i++) {
      var f = filters[i], rv = row[f.col];
      if (f.op === 'lt') { if (!(str(rv) < str(f.val))) return false; }
      else { if (str(rv) !== str(f.val)) return false; }
    }
    return true;
  }

  Query.prototype._run = function () {
    var self = this;
    if (!hasPeer()) return localRun(self);   // 无 PeerJS → 本机双窗口降级
    var c = eqValue(self._filters, 'code');
    // insert 时房间码在 _row.code（app.js 的 cloudEnsure 不带 eq('code') 过滤器），
    // select/update/delete 时才在过滤器里。两者都要取到，否则 peer id 变成空码。
    var code = c.has ? str(c.val) : (self._op === 'insert' && self._row ? str(self._row.code) : '');

    if (self._op === 'delete') {
      // P2P 没有中央存储可清理；顺手清本机残留
      var store = localRooms(), removed = 0;
      Object.keys(store).forEach(function (k) {
        if (matchFilters(store[k], self._filters)) { delete store[k]; removed++; }
      });
      if (removed) writeJSON(K_ROOMS_LOCAL, store);
      return Promise.resolve({ data: [], error: null });
    }

    if (self._op === 'insert') {
      var row = self._row || {};
      return ensureRoom(code, row.state, row.rev || 1).then(function () {
        if (C.role === 'host') {
          var snapshot = C.auth;
          return { data: [{ state: snapshot ? snapshot.state : row.state, rev: snapshot ? snapshot.rev : (row.rev || 1) }], error: null };
        }
        // guest：连上 host 后主动拉一次权威副本填入本地缓存，
        // 保证后续 get / push 与轮询都基于同一份状态（app.js 的 cloudEnsure
        // 虽忽略本返回值，但 pollRoom 会经 select 从缓存/rev 对齐到 host）。
        return ask(C.hostConn, { t: 'get' }).then(function (g) {
          if (g) C.cache = { state: g.state, rev: g.rev };
          var snap = C.cache || { state: row.state, rev: row.rev || 1 };
          return { data: [{ state: snap.state, rev: snap.rev }], error: null };
        });
      }, function (e) {
        return { data: null, error: { code: 'P2P_FAIL', message: String(e && e.message || e) } };
      });
    }

    if (self._op === 'update') {
      var revCond = eqValue(self._filters, 'rev');
      var patch = self._patch || {};
      if (C.role === 'host' && C.auth && C.code === code) {
        var okHost = !revCond.has || Number(revCond.val) === Number(C.auth.rev);
        if (okHost) { C.auth.state = patch.state; C.auth.rev = patch.rev; broadcast({ t: 'push', state: patch.state, rev: patch.rev }); }
        return Promise.resolve({ data: okHost ? [{ rev: patch.rev }] : [], error: null });
      }
      if (C.role === 'guest' && C.hostConn && C.code === code) {
        // 把乐观锁基线一并发送：revCond.val 就是 app.js .eq('rev', 旧rev) 的值
        var baseline = revCond.has ? Number(revCond.val) : (Number(patch.rev) - 1);
        return ask(C.hostConn, { t: 'set', state: patch.state, rev: patch.rev, expectRev: baseline }).then(function (res) {
          if (res && res.ok) { C.cache = { state: patch.state, rev: patch.rev }; return { data: [{ rev: patch.rev }], error: null }; }
          if (res && typeof res.rev === 'number') {
            // 冲突：拉回权威副本，让 app.js 的完整重试路径对齐
            return ask(C.hostConn, { t: 'get' }).then(function (g) {
              if (g) C.cache = { state: g.state, rev: g.rev };
              return { data: [], error: null };
            });
          }
          return { data: [], error: null };
        });
      }
      return Promise.resolve({ data: [], error: null });
    }

    // select
    if (!code) return localRun(self);
    if (C.role === 'host' && C.auth && C.code === code) {
      return Promise.resolve({ data: self._single ? { state: C.auth.state, rev: C.auth.rev } : [{ state: C.auth.state, rev: C.auth.rev }], error: null });
    }
    if (C.role === 'guest' && C.hostConn && C.code === code) {
      return ask(C.hostConn, { t: 'get' }).then(function (g) {
        if (g) {
          C.cache = { state: g.state, rev: g.rev };
          return { data: self._single ? { state: g.state, rev: g.rev } : [{ state: g.state, rev: g.rev }], error: null };
        }
        var fb = C.cache;
        return { data: fb ? (self._single ? { state: fb.state, rev: fb.rev } : [{ state: fb.state, rev: fb.rev }]) : null, error: null };
      });
    }
    // 尚未进入房间：读本机残留（通常为空 → 触发 insert 建/连）
    var store = localRooms(), picked = store[code] ? [{ state: store[code].state, rev: store[code].rev }] : [];
    return Promise.resolve({ data: self._single ? (picked[0] || null) : picked, error: null });
  };

  function localRun(self) {
    return Promise.resolve().then(function () {
      var store = localRooms();
      var c = eqValue(self._filters, 'code');
      if (self._op === 'insert') {
        var code = self._row.code;
        if (store[code]) return { data: null, error: { code: '23505', message: 'duplicate key' } };
        var row = { code: code, rev: self._row.rev, state: self._row.state, updated_at: str(self._row.updated_at) || nowISO() };
        store[code] = row; writeJSON(K_ROOMS_LOCAL, store);
        return { data: [{ state: row.state, rev: row.rev }], error: null };
      }
      if (self._op === 'update') {
        var cv = eqValue(self._filters, 'code');
        if (!cv.has || !store[cv.val]) return { data: [], error: null };
        var rv = eqValue(self._filters, 'rev'), row = store[cv.val];
        if (rv.has && str(row.rev) !== str(rv.val)) return { data: [], error: null };
        var patch = self._patch || {};
        Object.keys(patch).forEach(function (k) { row[k] = patch[k]; });
        store[cv.val] = row; writeJSON(K_ROOMS_LOCAL, store);
        return { data: [{ rev: row.rev }], error: null };
      }
      if (self._op === 'delete') {
        var removed = 0;
        Object.keys(store).forEach(function (k) {
          if (matchFilters(store[k], self._filters)) { delete store[k]; removed++; }
        });
        if (removed) writeJSON(K_ROOMS_LOCAL, store);
        return { data: [], error: null };
      }
      var picked = c.has ? (store[c.val] ? [store[c.val]] : []) : Object.keys(store).map(function (k) { return store[k]; });
      // 本机降级路径统一返回 {state, rev}，与 P2P 路径形态一致
      picked = picked.map(function (r) { return { state: r.state, rev: r.rev }; });
      return { data: self._single ? (picked[0] || null) : picked, error: null };
    });
  }

  function from(table) { return new Query(table); }
  function onLeave() {
    // 只释放连接，不清 K_CREATED：创房者回到房间刷新时仍要能秒开 host。
    closeCurrentPeer();
  }
  function createWorkBuddyCloud(/* publicConfig */) {
    return { database: { rpc: rpc, from: from, onLeave: onLeave } };
  }
  global.WorkBuddyCloud = { createWorkBuddyCloud: createWorkBuddyCloud };

  // 测试/调试接口
  global.__QJ_PEER_CLOUD__ = {
    state: function () {
      return {
        role: C.role, code: C.code,
        peerId: C.peer && C.peer.id,
        authRev: C.auth && C.auth.rev,
        cacheRev: C.cache && C.cache.rev,
        guests: Object.keys(C.guests).length,
        hasPeerConn: !!C.hostConn
      };
    },
    reset: closeCurrentPeer,
    rpc: rpc,
    from: from
  };
})(typeof window !== 'undefined' ? window : globalThis);
