/* 棋谱库局面检索 · 纯逻辑
 * 主线程（<script>）与检索 Worker（importScripts）共用；Node 测试可直接 require。
 *
 * 匹配口径（用户要求）：只有「同一手数」下的局面完全相同才算命中。
 * 局面 = 黑子集合 + 白子集合。颜色随手数交替，所以「第 N 手局面相同」等价于：
 * 对局前 N 手恰好是用户这 N 个坐标，且每个坐标的颜色与用户摆的一致。
 * 同色内部的先后顺序不影响局面（黑先走 A 再走 B 与先 B 后 A 可到达同一局面），
 * 因此这里按「坐标 → 颜色」比对，而不是按字符串前缀比对。
 */
(function (root) {
  'use strict';

  var N = 15;
  var B = 1, W = 2;

  // 棋谱库坐标写法：h8 / i10（列 a–o，行 1–15）
  function coord(x, y) { return String.fromCharCode(97 + x) + (N - y); }
  // 归一化 token：固定两个字符（列字母 + 行序号字母），行 10–15 不会撑成 3 字符
  function normKey(x, y) { return String.fromCharCode(97 + x) + String.fromCharCode(96 + (N - y)); }

  // "h8h9h6i10..." → 每手固定 2 字符，便于 O(1) 切片比对
  function normalizeCode(code) {
    var s = String(code || '').toLowerCase();
    var out = '', i = 0, n = s.length;
    while (i < n) {
      var f = s.charCodeAt(i);
      if (f < 97 || f > 111) { i++; continue; }      // 跳过分隔符/非法字符
      var q = i + 1, rank = 0, digits = 0;
      while (q < n) {
        var d = s.charCodeAt(q) - 48;
        if (d < 0 || d > 9) break;
        rank = rank * 10 + d; q++; digits++;
      }
      if (digits && rank >= 1 && rank <= N) {
        out += String.fromCharCode(f) + String.fromCharCode(96 + rank);
      }
      i = q;
    }
    return out;
  }

  // 棋谱代码 → 落子序列（黑先，逐手交替），供「载入拆棋」使用
  function decode(code) {
    var s = String(code || '').toLowerCase();
    var moves = [], i = 0, n = s.length, k = 0;
    while (i < n) {
      var f = s.charCodeAt(i);
      if (f < 97 || f > 111) { i++; continue; }
      var q = i + 1, rank = 0, digits = 0;
      while (q < n) {
        var d = s.charCodeAt(q) - 48;
        if (d < 0 || d > 9) break;
        rank = rank * 10 + d; q++; digits++;
      }
      if (digits && rank >= 1 && rank <= N) {
        moves.push({ x: f - 97, y: N - rank, color: k % 2 === 0 ? B : W, n: k + 1 });
        k++;
      }
      i = q;
    }
    return moves;
  }

  function resultKind(result) {
    var r = String(result || '').toUpperCase();
    if (r === 'WB' || r === 'W') return 'b';   // 第 1 位是黑方：W=黑胜
    if (r === 'BW' || r === 'B') return 'w';
    if (r === 'D' || r === 'DRAW') return 'd';
    return '';
  }

  function resultHit(result, want) {
    if (!want) return true;
    return resultKind(result) === want;
  }

  /* 检索：返回 { ply, total, indices, counts }。
   * games 为棋谱库数组；norms 为预先算好的归一化代码（缺省则现算，仅供测试/小数据）。
   * opts: { rule, result: 'b'|'w'|'d', minRating, mode }
   *   mode='set'（默认，兼容旧口径）：只看前 ply 手落点集合，同色内部先后不影响；
   *   mode='seq'：前 ply 手必须与用户摆的落子先后逐一相同。seq 恒为 set 的子集，
   *   且随手数增加单调递减，不会出现「摆得越深结果反而越多」的反转。 */
  function search(games, norms, moves, opts) {
    opts = opts || {};
    moves = moves || [];
    var ply = moves.length;
    var res = { ply: ply, total: 0, indices: [], counts: { b: 0, w: 0, d: 0 } };
    if (!ply || !games || !games.length) return res;

    var mode = opts.mode === 'seq' ? 'seq' : 'set';
    // 用户局面：坐标 → 颜色（按实际棋子颜色，不假设一定黑先）；
    // seq 口径另外保留第 k 手的 (坐标,颜色) 序列。
    var want = Object.create(null);
    var seq = new Array(ply);
    for (var i = 0; i < ply; i++) {
      var m = moves[i] || {};
      var isWhite = (m.color === W || m.color === 'w' || m.color === 'W' || m.color === 'white');
      var key = normKey(Number(m.x) || 0, Number(m.y) || 0);
      want[key] = isWhite ? 'w' : 'b';
      seq[i] = { key: key, color: isWhite ? 'w' : 'b' };
    }

    var need = ply * 2;
    var rule = opts.rule || '';
    var wantResult = opts.result || '';
    var minRating = Number(opts.minRating) || 0;

    for (var gi = 0; gi < games.length; gi++) {
      var g = games[gi];
      var code = norms ? norms[gi] : normalizeCode(g.code);
      // 对局总手数不足 ply：不可能在那一手出现该局面
      if (!code || code.length < need) continue;
      if (rule && g.rule !== rule) continue;
      if (wantResult && resultKind(g.result) !== wantResult) continue;
      if (minRating) {
        var top = Math.max(g.blackRating || 0, g.whiteRating || 0);
        if (top < minRating) continue;
      }
      var ok = true;
      if (mode === 'seq') {
        // 逐手顺序：第 k 手坐标与颜色都要与用户摆的第 k 手一致。
        // 这样若对局命中了深局面，其前若干手必然命中浅局面，结果随局面加深单调减少。
        for (var s = 0; s < ply; s++) {
          if (code.substr(s * 2, 2) !== seq[s].key) { ok = false; break; }
          if (seq[s].color !== (s % 2 === 0 ? 'b' : 'w')) { ok = false; break; }
        }
      } else {
        for (var k = 0; k < ply; k++) {
          var c = want[code.substr(k * 2, 2)];
          if (c === undefined) { ok = false; break; }           // 该手不在用户局面里
          if (c !== (k % 2 === 0 ? 'b' : 'w')) { ok = false; break; } // 颜色不符
        }
      }
      if (!ok) continue;

      res.indices.push(gi);
      res.total++;
      var kind = resultKind(g.result);
      if (kind === 'b') res.counts.b++;
      else if (kind === 'w') res.counts.w++;
      else if (kind === 'd') res.counts.d++;
    }
    return res;
  }

  // 排序：date=最新优先；rating=双方最高等级分优先（同分再看日期）
  function sortIndices(indices, games, sort) {
    var byRating = sort === 'rating';
    return indices.slice().sort(function (a, b) {
      var ga = games[a], gb = games[b];
      if (byRating) {
        var ra = Math.max(ga.blackRating || 0, ga.whiteRating || 0);
        var rb = Math.max(gb.blackRating || 0, gb.whiteRating || 0);
        if (rb !== ra) return rb - ra;
      }
      var da = String(ga.date || ''), db = String(gb.date || '');
      if (da !== db) return da < db ? 1 : -1;
      return 0;
    });
  }

  // 只回传展示/载入需要的字段，避免把 16 万局整对象 structured clone 到主线程
  function trim(g) {
    return {
      id: g.id,
      black: g.black, white: g.white,
      blackCn: g.blackCn || '', whiteCn: g.whiteCn || '',
      blackId: g.blackId || '', whiteId: g.whiteId || '',
      result: g.result, rule: g.rule || '',
      date: g.date || '',
      tournamentId: g.tournamentId || '',
      tournamentName: g.tournamentName || '',
      blackRating: g.blackRating || 0, whiteRating: g.whiteRating || 0,
      code: g.code || '',
      url: g.url || ''
    };
  }

  var api = {
    N: N, B: B, W: W,
    coord: coord, normKey: normKey,
    normalizeCode: normalizeCode, decode: decode,
    resultKind: resultKind, resultHit: resultHit,
    search: search, sortIndices: sortIndices, trim: trim
  };
  root.RenjuSearch = api;
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
})(typeof self !== 'undefined' ? self : this);
