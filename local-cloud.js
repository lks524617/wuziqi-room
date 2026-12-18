/*
 * local-cloud.js —— 棋间「去云化」本地数据适配层
 *
 * 目的：完全替代 WorkBuddy 云 SDK（window.WorkBuddyCloud），提供同名同签名的
 *       createWorkBuddyCloud() / cloud.database.rpc() / cloud.database.from() 接口，
 *       让 app.js 上层逻辑（登录注册、战绩、房间联机）一行不改即可运行。
 * 数据：全部落在同源 localStorage；同一台设备多个窗口共享同一份数据，
 *       app.js 现有的轮询会读到彼此的最新状态，因此本机多窗口对战照常工作。
 * 零网络请求、零云服务消耗：额度归零也完整可用。
 *
 * 注意：本文件只处理数据表；引擎/WASM 权重仍走站点静态资源（不耗云服务）。
 */
(function (global) {
  'use strict';

  var K_ACCOUNTS = 'qj_cloud_accounts_v1';   // [{name, hash, token}]
  var K_RECORDS  = 'qj_cloud_records_v1';    // [{token, rec:{...}}]
  var K_ROOMS    = 'qj_cloud_rooms_v1';      // { [code]: {code, rev, state, updated_at} }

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

  /* ---------- 战绩/账号 rpc ---------- */
  function rpc(name, p) {
    return Promise.resolve().then(function () {
      p = p || {};
      if (name === 'wzq_me') {
        var accs = readJSON(K_ACCOUNTS, []);
        var a = null;
        for (var i = 0; i < accs.length; i++) if (accs[i].token === p.p_token) { a = accs[i]; break; }
        return { data: a ? { ok: true, name: a.name } : { ok: false }, error: null };
      }
      if (name === 'wzq_login') {
        var accs = readJSON(K_ACCOUNTS, []);
        var a = null;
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

  /* ---------- rooms 表：链式查询构造器 ---------- */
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
    return Promise.resolve().then(function () {
      var store = readJSON(K_ROOMS, {});
      if (self._op === 'insert') {
        var code = self._row.code;
        if (store[code]) return { data: null, error: { code: '23505', message: 'duplicate key' } };
        var row = {
          code: code, rev: self._row.rev, state: self._row.state,
          updated_at: str(self._row.updated_at) || nowISO()
        };
        store[code] = row; writeJSON(K_ROOMS, store);
        return { data: [{ state: row.state, rev: row.rev }], error: null };
      }
      if (self._op === 'update') {
        var c = eqValue(self._filters, 'code');
        if (!c.has || !store[c.val]) return { data: [], error: null };
        var revCond = eqValue(self._filters, 'rev');
        var row = store[c.val];
        if (revCond.has && str(row.rev) !== str(revCond.val)) return { data: [], error: null };
        var patch = self._patch || {};
        Object.keys(patch).forEach(function (k) { row[k] = patch[k]; });
        store[c.val] = row; writeJSON(K_ROOMS, store);
        return { data: [{ rev: row.rev }], error: null };
      }
      if (self._op === 'delete') {
        var removed = 0;
        Object.keys(store).forEach(function (code) {
          if (matchFilters(store[code], self._filters)) { delete store[code]; removed++; }
        });
        if (removed) writeJSON(K_ROOMS, store);
        return { data: [], error: null };
      }
      // select
      var codeSel = eqValue(self._filters, 'code');
      var picked;
      if (codeSel.has) picked = store[codeSel.val] ? [store[codeSel.val]] : [];
      else picked = Object.keys(store).map(function (k) { return store[k]; });
      return { data: self._single ? (picked[0] || null) : picked, error: null };
    });
  };

  function from(table) { return new Query(table); }

  /* ---------- 对外暴露：与云 SDK 同名接口 ---------- */
  function createWorkBuddyCloud(/* publicConfig */) {
    return { database: { rpc: rpc, from: from } };
  }

  global.WorkBuddyCloud = { createWorkBuddyCloud: createWorkBuddyCloud };

  // 供测试/调试使用：读取本地各数据集合
  global.__QJ_LOCAL_CLOUD__ = {
    accounts: function () { return readJSON(K_ACCOUNTS, []); },
    records: function () { return readJSON(K_RECORDS, []); },
    rooms: function () { return readJSON(K_ROOMS, {}); },
    keys: { accounts: K_ACCOUNTS, records: K_RECORDS, rooms: K_ROOMS }
  };
})(typeof window !== 'undefined' ? window : globalThis);
