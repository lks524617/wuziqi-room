/* 棋间 · 五子棋 —— 界面与交互 */
(function () {
  'use strict';
  const G = window.Gomoku, N = G.N, B = G.B, W = G.W;
  const $ = s => document.querySelector(s);
  const $$ = s => Array.from(document.querySelectorAll(s));

  // 云服务公共配置（来自 WorkBuddy 云服务环境）
  const publicConfig = {
    resourceId: 'wbcs_F5l8mSIJ332MP7lQvgPIuc',
    endpoint: 'https://wzq-room.app.workbuddy.host',
    oauthRelayBaseUrl: 'https://www.workbuddy.cn/v2/as/genie-baas/oauth',
    publishableKey: 'wbpk_yrNFgrHmGChd6vxc1D7qYU_5BIWATHookuddnD0C3CRZWp7c0DUzIAa'
  };
  const SDK = window.WorkBuddyCloud;
  const cloud = SDK ? SDK.createWorkBuddyCloud(publicConfig) : null;
  const cloudReady = !!cloud;

  const urlUid = new URLSearchParams(location.search).get('uid');
  // 用「标签页」维度生成身份：同一浏览器开两个窗口可以分别坐黑/白，
  // 不再因为共用 localStorage 身份导致第二个窗口被当成房主。
  let clientId = urlUid || sessionStorage.getItem('qj_client_id');
  if (!clientId) { clientId = Math.random().toString(36).slice(2, 12); sessionStorage.setItem('qj_client_id', clientId); }
  let mode = 'local', game = null, history = [], room = null, mySeat = null, roomRev = 0;
  let pollHandle = null, lastPlayedKey = '';
  let authUser = null, lastRecordKey = '', recordPendingKey = '', recordRetries = {};
  let recordsTab = 'online', localRecords = [], localRecordKey = '', renderedRecords = [], replayState = null;
  let renjuLib = null, renjuLibFiltered = [], renjuLibLimit = 40;
  let pendingCandidates = [], hover = null, timerHandle = null, toastTimer = null;
  let soundOn = localStorage.getItem('qj_sound') !== '0';
  let showNumbers = localStorage.getItem('qj_numbers') === '1';
  let showCoords = localStorage.getItem('qj_coords') !== '0';

  /* ---------------- 音效 ---------------- */
  let audioCtx = null;
  function ensureAudio() {
    if (!audioCtx) audioCtx = new (window.AudioContext || window.webkitAudioContext)();
    if (audioCtx.state === 'suspended') audioCtx.resume();
    return audioCtx;
  }
  function playStone(color) {
    if (!soundOn) return;
    try {
      const ctx = ensureAudio(), t = ctx.currentTime;
      // 清脆的“嗒”：极短高频噪声，去掉低闷成分
      const len = Math.floor(ctx.sampleRate * 0.028);
      const buf = ctx.createBuffer(1, len, ctx.sampleRate), data = buf.getChannelData(0);
      for (let i = 0; i < len; i++) data[i] = (Math.random() * 2 - 1) * Math.pow(1 - i / len, 5);
      const src = ctx.createBufferSource(); src.buffer = buf;
      const hp = ctx.createBiquadFilter(); hp.type = 'highpass'; hp.frequency.value = color === B ? 1800 : 2200; hp.Q.value = 0.7;
      const peak = ctx.createBiquadFilter(); peak.type = 'peaking'; peak.frequency.value = color === B ? 3200 : 3800; peak.Q.value = 1.4; peak.gain.value = 8;
      const ng = ctx.createGain(); ng.gain.setValueAtTime(0.42, t); ng.gain.exponentialRampToValueAtTime(0.001, t + 0.03);
      src.connect(hp).connect(peak).connect(ng).connect(ctx.destination); src.start(t);
      // 短促的木质高频共振，模拟棋子落在木盘上的脆响
      const base = color === B ? 1650 : 1950;
      [1, 1.62].forEach((m, i) => {
        const o = ctx.createOscillator(), g = ctx.createGain();
        o.type = 'sine'; o.frequency.setValueAtTime(base * m, t);
        o.frequency.exponentialRampToValueAtTime(base * m * 0.82, t + 0.018);
        g.gain.setValueAtTime(i ? 0.07 : 0.12, t);
        g.gain.exponentialRampToValueAtTime(0.001, t + (i ? 0.022 : 0.03));
        o.connect(g).connect(ctx.destination); o.start(t); o.stop(t + 0.04);
      });
      const body = ctx.createOscillator(), bg = ctx.createGain();
      body.type = 'triangle'; body.frequency.setValueAtTime(color === B ? 880 : 1040, t);
      body.frequency.exponentialRampToValueAtTime(color === B ? 620 : 740, t + 0.014);
      bg.gain.setValueAtTime(0.05, t); bg.gain.exponentialRampToValueAtTime(0.001, t + 0.018);
      body.connect(bg).connect(ctx.destination); body.start(t); body.stop(t + 0.02);
    } catch (e) { /* 音频不可用时静默降级 */ }
  }
  function playChime() {
    if (!soundOn) return;
    try {
      const ctx = ensureAudio(), t = ctx.currentTime;
      [523.25, 659.25, 783.99].forEach((f, i) => {
        const o = ctx.createOscillator(), g = ctx.createGain();
        o.type = 'sine'; o.frequency.value = f;
        g.gain.setValueAtTime(0, t + i * 0.1); g.gain.linearRampToValueAtTime(0.12, t + i * 0.1 + 0.015);
        g.gain.exponentialRampToValueAtTime(0.001, t + i * 0.1 + 0.5);
        o.connect(g).connect(ctx.destination); o.start(t + i * 0.1); o.stop(t + i * 0.1 + 0.55);
      });
    } catch (e) { }
  }
  function playTap() {
    if (!soundOn) return;
    try {
      const ctx = ensureAudio(), t = ctx.currentTime, o = ctx.createOscillator(), g = ctx.createGain();
      o.type = 'sine'; o.frequency.value = 720; g.gain.setValueAtTime(0.05, t); g.gain.exponentialRampToValueAtTime(0.001, t + 0.035);
      o.connect(g).connect(ctx.destination); o.start(t); o.stop(t + 0.04);
    } catch (e) { }
  }

  /* ---------------- 通用 UI ---------------- */
  function toast(msg) {
    const el = $('#toast'); el.textContent = msg; el.classList.add('show');
    clearTimeout(toastTimer); toastTimer = setTimeout(() => el.classList.remove('show'), 2100);
  }
  function openModal(title, desc, buttons) {
    const card = $('#modal-card');
    card.innerHTML = '<h3>' + title + '</h3><p>' + desc + '</p><div class="modal-actions"></div>';
    const box = card.querySelector('.modal-actions');
    buttons.forEach(b => {
      const el = document.createElement('button');
      el.className = 'btn ' + (b.primary ? 'btn-primary' : 'btn-secondary');
      el.textContent = b.label;
      el.onclick = () => { closeModal(); if (b.onClick) b.onClick(); };
      box.appendChild(el);
    });
    $('#modal').classList.remove('hidden');
  }
  function closeModal() { $('#modal').classList.add('hidden'); }
  function promptName(title, desc, initial, onConfirm) {
    openModal(title, desc, [
      { label: '取消' },
      { label: '确定', primary: true, onClick: () => { } }
    ]);
    const card = $('#modal-card');
    const input = document.createElement('input');
    input.type = 'text'; input.maxLength = 8; input.value = initial || '';
    input.placeholder = '例如：小林';
    input.style.cssText = 'width:100%;padding:10px 12px;border:1px solid #e4dfd4;border-radius:9px;margin-bottom:14px;outline:none';
    card.insertBefore(input, card.querySelector('.modal-actions'));
    const confirm = card.querySelector('.modal-actions .btn-primary');
    confirm.onclick = () => {
      const name = input.value.trim() || ('玩家' + (mySeat === 1 ? '2' : '1'));
      const ok = onConfirm(name);
      if (ok !== false) closeModal();
    };
    setTimeout(() => { input.focus(); input.select(); }, 30);
  }
  function copyText(text, msg) {
    const done = () => toast(msg || '已复制到剪贴板');
    if (navigator.clipboard && window.isSecureContext) navigator.clipboard.writeText(text).then(done).catch(() => fallback());
    else fallback();
    function fallback() {
      const i = document.createElement('textarea'); i.value = text; document.body.appendChild(i); i.select();
      try { document.execCommand('copy'); done(); } catch (e) { toast('复制失败，请手动复制'); }
      document.body.removeChild(i);
    }
  }
  function appUrl(hash) {
    const u = new URL(location.href);
    u.searchParams.delete('uid'); u.searchParams.delete('r');
    u.hash = hash || location.hash;
    return u.href;
  }
  function esc(s) { return String(s == null ? '' : s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c])); }
  function fmtTime(sec) {
    sec = Math.max(0, Math.ceil(sec));
    return String(Math.floor(sec / 60)).padStart(2, '0') + ':' + String(sec % 60).padStart(2, '0');
  }
  // 玩家卡时钟下方的副标题：加秒制显示加秒量；包干制显示步时（无限时为 ∞）
  function clockSubText(game, color) {
    if (!game || !game.timerEnabled) return '';
    if (game.timeMode === 'increment') return '+' + (game.incrementSec || 5) + '秒/步';
    return game.moveClocks ? '步时 ' + fmtTime(game.moveClocks[color]) : '步时 ∞';
  }

  /* ---------------- 棋盘绘制 ---------------- */
  function drawBoard(canvas, state, opt) {
    opt = opt || {};
    const rect = canvas.getBoundingClientRect();
    if (!rect.width || !rect.height || !isFinite(rect.width) || !isFinite(rect.height)) return;
    // 防御：异常布局下 rect 可能极大，限制画布物理尺寸避免超大位图
    const cssW = Math.min(rect.width, 1400), cssH = Math.min(rect.height, 1400);
    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    canvas.width = Math.round(cssW * dpr); canvas.height = Math.round(cssH * dpr);
    const ctx = canvas.getContext('2d');
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    const S = Math.min(cssW, cssH), pad = S * 0.055, cell = (S - pad * 2) / (N - 1);
    const px = x => pad + x * cell, py = y => pad + y * cell;
    // 允许调用方覆盖悬停点与候选点（复盘摆棋盘复用棋盘绘制）。
    // pick 步骤的候选点直接画在棋盘上，用户点击棋盘即可选择，不再只依赖坐标按钮。
    const hov = Object.prototype.hasOwnProperty.call(opt, 'hover') ? opt.hover : hover;
    const stepNow = state.status === 'playing' ? G.currentStep(state) : null;
    const pickMode = !Object.prototype.hasOwnProperty.call(opt, 'candidates') && !!(stepNow && stepNow.t === 'pick');
    const cands = Object.prototype.hasOwnProperty.call(opt, 'candidates')
      ? opt.candidates : (pickMode ? (state.candidates || []) : pendingCandidates);

    // 木质底纹
    const wood = ctx.createLinearGradient(0, 0, S, S);
    wood.addColorStop(0, '#efc98f'); wood.addColorStop(.45, '#e3b273'); wood.addColorStop(1, '#d29a55');
    ctx.fillStyle = wood; ctx.fillRect(0, 0, S, S);
    ctx.save(); ctx.globalAlpha = .13; ctx.strokeStyle = '#8b5a21'; ctx.lineWidth = Math.max(.5, S * .0012);
    for (let i = 0; i < 34; i++) {
      const y = (i / 34) * S + Math.sin(i * 2.1) * 2;
      ctx.beginPath(); ctx.moveTo(0, y);
      for (let x = 0; x <= S; x += 16) ctx.lineTo(x, y + Math.sin(x * .018 + i * 1.7) * (2 + (i % 4)));
      ctx.stroke();
    }
    ctx.restore();
    const vig = ctx.createRadialGradient(S / 2, S / 2, S * .2, S / 2, S / 2, S * .78);
    vig.addColorStop(0, 'rgba(255,255,255,0)'); vig.addColorStop(1, 'rgba(94,54,13,.16)');
    ctx.fillStyle = vig; ctx.fillRect(0, 0, S, S);

    // 网格与星位
    ctx.strokeStyle = 'rgba(63,42,20,.78)'; ctx.lineWidth = Math.max(.8, S * .0016);
    ctx.beginPath();
    for (let i = 0; i < N; i++) {
      ctx.moveTo(px(0), py(i)); ctx.lineTo(px(N - 1), py(i));
      ctx.moveTo(px(i), py(0)); ctx.lineTo(px(i), py(N - 1));
    }
    ctx.stroke();
    // 最外圈边线略粗，贴近实体棋盘观感
    ctx.strokeStyle = 'rgba(54,35,15,.86)'; ctx.lineWidth = Math.max(1.2, S * .0025);
    ctx.strokeRect(px(0), py(0), px(N - 1) - px(0), py(N - 1) - py(0));
    if (showCoords && !opt.hero) {
      ctx.fillStyle = 'rgba(69,45,20,.7)'; ctx.font = Math.max(8, S * .018) + 'px system-ui';
      ctx.textAlign = 'center'; ctx.textBaseline = 'middle';
      for (let i = 0; i < N; i++) {
        ctx.fillText(String(G.coord(i, 0)).charAt(0), px(i), pad * .5);
        ctx.fillText(String(N - i), pad * .45, py(i));
      }
    }
    ctx.fillStyle = 'rgba(54,35,15,.88)';
    [[3, 3], [3, 11], [11, 3], [11, 11], [7, 7]].forEach(([x, y]) => {
      ctx.beginPath(); ctx.arc(px(x), py(y), Math.max(2.2, S * .0055), 0, Math.PI * 2); ctx.fill();
    });

    // 最后一手提示框
    if (state.lastMove && !opt.hero) {
      const { x, y } = state.lastMove, r = cell * .26;
      ctx.strokeStyle = 'rgba(180,105,35,.85)'; ctx.lineWidth = Math.max(1.2, S * .0022);
      ctx.strokeRect(px(x) - r, py(y) - r, r * 2, r * 2);
    }

    // 悬停十字线与虚影
    if (hov && !opt.hero && state.status === 'playing') {
      ctx.save(); ctx.strokeStyle = 'rgba(120,78,32,.18)'; ctx.lineWidth = 1;
      ctx.beginPath(); ctx.moveTo(px(0), py(hov.y)); ctx.lineTo(px(N - 1), py(hov.y));
      ctx.moveTo(px(hov.x), py(0)); ctx.lineTo(px(hov.x), py(N - 1)); ctx.stroke(); ctx.restore();
    }

    // 棋子
    const R = cell * .455;
    for (const m of state.moves) {
      const x = px(m.x), y = py(m.y), c = m.color;
      ctx.save();
      ctx.shadowColor = 'rgba(40,22,5,.42)'; ctx.shadowBlur = R * .38; ctx.shadowOffsetY = R * .18;
      ctx.beginPath(); ctx.arc(x, y, R, 0, Math.PI * 2);
      const g = ctx.createRadialGradient(x - R * .36, y - R * .42, R * .06, x, y, R * 1.08);
      if (c === B) { g.addColorStop(0, '#6d7278'); g.addColorStop(.35, '#34383d'); g.addColorStop(1, '#0b0e11'); }
      else { g.addColorStop(0, '#ffffff'); g.addColorStop(.55, '#f2f2f2'); g.addColorStop(1, '#cfcfcf'); }
      ctx.fillStyle = g; ctx.fill();
      ctx.shadowColor = 'transparent';
      ctx.strokeStyle = c === B ? 'rgba(0,0,0,.5)' : 'rgba(120,120,120,.45)'; ctx.lineWidth = .7; ctx.stroke();
      ctx.beginPath(); ctx.ellipse(x - R * .3, y - R * .38, R * .35, R * .2, -.5, 0, Math.PI * 2);
      ctx.fillStyle = c === B ? 'rgba(255,255,255,.13)' : 'rgba(255,255,255,.62)'; ctx.fill();
      if ((opt.numbers || showNumbers) && !opt.hero) {
        ctx.fillStyle = c === B ? 'rgba(255,255,255,.88)' : 'rgba(50,50,50,.82)';
        ctx.font = '600 ' + Math.max(8, R * .72) + 'px system-ui'; ctx.textAlign = 'center'; ctx.textBaseline = 'middle';
        ctx.fillText(String(m.n), x, y + R * .04);
      }
      if (!opt.hero && state.lastMove && state.lastMove.x === m.x && state.lastMove.y === m.y) {
        ctx.beginPath(); ctx.arc(x, y, R * .19, 0, Math.PI * 2);
        ctx.fillStyle = c === B ? '#f2e4cb' : '#9c5c22'; ctx.fill();
        ctx.lineWidth = 1; ctx.strokeStyle = c === B ? 'rgba(0,0,0,.4)' : 'rgba(255,255,255,.7)'; ctx.stroke();
      }
      ctx.restore();
    }

    // 胜利连线
    if (state.winLine && state.winLine.length) {
      ctx.save(); ctx.strokeStyle = 'rgba(201,138,66,.92)'; ctx.lineWidth = Math.max(2, cell * .075);
      ctx.lineCap = 'round'; ctx.shadowColor = 'rgba(201,138,66,.8)'; ctx.shadowBlur = 10;
      ctx.beginPath();
      state.winLine.forEach((p, i) => i ? ctx.lineTo(px(p.x), py(p.y)) : ctx.moveTo(px(p.x), py(p.y)));
      ctx.stroke(); ctx.restore();
    }

    // 候选点标记：pick 步骤画成空心编号圈，避免被误认为已落子
    if (cands.length && !opt.hero) {
      cands.forEach((p, i) => {
        const x = px(p.x), y = py(p.y);
        ctx.beginPath(); ctx.arc(x, y, R * .6, 0, Math.PI * 2);
        if (pickMode) {
          ctx.fillStyle = 'rgba(255,248,232,.86)';
          ctx.fill();
          ctx.strokeStyle = '#b87333'; ctx.lineWidth = Math.max(1.4, R * .12); ctx.stroke();
          ctx.beginPath(); ctx.arc(x, y, R * .84, 0, Math.PI * 2);
          ctx.strokeStyle = 'rgba(184,115,51,.45)'; ctx.lineWidth = 1; ctx.stroke();
        } else {
          ctx.fillStyle = 'rgba(201,138,66,.35)'; ctx.fill();
        }
        ctx.fillStyle = pickMode ? '#8a4b12' : '#7a4a16';
        ctx.font = '700 ' + Math.max(9, R * .62) + 'px system-ui';
        ctx.textAlign = 'center'; ctx.textBaseline = 'middle'; ctx.fillText(String(i + 1), x, y);
      });
    }

    // 虚影
    if (hov && !opt.hero && state.status === 'playing') {
      const step = G.currentStep(state);
      const isPick = step && step.t === 'pick';
      const allowed = isPick ? state.candidates.some(p => p.x === hov.x && p.y === hov.y) : true;
      if (allowed && at(state.board, hov.x, hov.y) === G.E) {
        let c = step && step.t === 'move' ? step.color : state.turn;
        ctx.save(); ctx.globalAlpha = .42;
        ctx.beginPath(); ctx.arc(px(hov.x), py(hov.y), R, 0, Math.PI * 2);
        ctx.fillStyle = c === B ? '#171a1e' : '#ffffff'; ctx.fill();
        ctx.restore();
      }
    }
  }
  const at = (b, x, y) => b[y * N + x];

  function redraw() {
    if (!$('#view-game').classList.contains('hidden') && game) drawBoard($('#board-canvas'), game);
    if (!$('#view-home').classList.contains('hidden')) drawHero();
    if (!$('#view-insight').classList.contains('hidden')) {
      const entry = $('#insight-entry');
      if (entry && !entry.classList.contains('hidden')) setupRender();
      else if (insightMoves.length) insightRender();
    }
  }

  function drawHero() {
    const canvas = $('#hero-canvas'); if (!canvas) return;
    const fake = G.createState('freestyle');
    [[7, 7, B], [7, 8, W], [8, 7, B], [6, 8, W], [9, 6, B], [5, 9, W], [8, 9, B], [6, 6, W], [10, 5, B], [7, 9, W], [9, 8, B]]
      .forEach((p, i) => { const s = { x: p[0], y: p[1], color: p[2], n: i + 1 }; fake.moves.push(s); fake.lastMove = s; });
    drawBoard(canvas, fake, { hero: true });
  }

  /* ---------------- 首页 / 规则页 ---------------- */
  function renderHome() {
    $('#rule-grid').innerHTML = G.RULES.map(r =>
      '<button class="rule-card" data-rule="' + r.key + '"><div class="rc-top"><span class="rc-icon">' + r.icon + '</span><span class="rc-tag">' + r.tag + '</span></div><h3>' + r.name + '</h3><p>' + r.short + '</p></button>').join('');
    $$('.rule-card').forEach(el => el.onclick = () => {
      const rule = el.dataset.rule;
      showView('game'); startLocal(rule);
      window.history.replaceState(null, '', location.pathname + location.search + '#/local/' + rule);
    });
    $('#rules-detail').innerHTML = G.RULES.map(r =>
      '<div class="rule-detail-card"><h3>' + r.name + '<span class="detail-tag">' + (r.group === 'renju' ? '有禁手' : '无禁手') + '</span></h3><ol>' + r.detail.map(d => '<li>' + d + '</li>').join('') + '</ol></div>').join('');
    drawHero();
  }

  /* ---------------- 路由 ---------------- */
  // 直接打开站点（或刷新带 #/insight 的旧地址）一律先落到首页，
  // 只有带明确分享目标的链接（房间 / 对局 / 本地开局等）才直达对应页面。
  function initialRoute() {
    const h = String(location.hash || '').replace(/^#\/?/, '').split('/')[0];
    if (!h || h === 'home' || h === 'insight') {
      if (h === 'insight') history.replaceState(null, '', location.pathname + location.search + '#/home');
      showView('home'); renderHome(); return;
    }
    route();
  }
  function route() {
    const h = location.hash.replace(/^#\/?/, '') || 'home';
    const parts = h.split('/');
    closeModal();
    // 离开洞察页就停掉后台分析，避免隐藏页面还在跑引擎。
    if (insightWorker && parts[0] !== 'insight') { insightWorker.postMessage({ cmd: 'halt' }); insightToken++; }
    // 离开房间/对局页就停掉轮询，避免无关页面持续请求云端。
    if (parts[0] !== 'room' && !(parts[0] === 'game' && parts[1] === 'room')) {
      if (pollHandle) { clearInterval(pollHandle); pollHandle = null; }
    }
    if (parts[0] === 'game' && parts[1] === 'room' && parts[2]) { openRoomGame(parts[2].toUpperCase()); return; }
    if (parts[0] === 'local') {
      const rule = parts[1] && G.RULE_MAP[parts[1]] ? parts[1] : (sessionStorage.getItem('qj_last_rule') || 'freestyle');
      showView('game'); startLocal(rule); return;
    }
    if (parts[0] === 'rules') { showView('rules'); renderHome(); return; }
    if (parts[0] === 'records') { showView('records'); loadRecords(); return; }
    if (parts[0] === 'library') { showView('library'); initLibrary(); return; }
    if (parts[0] === 'insight') { showView('insight'); fillInsightRules(); fillInsightPerformance(); insightEnter(); return; }
    if (parts[0] === 'room') {
      let code = parts[1];
      if (!code) { code = Math.random().toString(36).slice(2, 6).toUpperCase(); location.replace('#/room/' + code); return; }
      showView('room'); enterRoom(code); return;
    }
    showView('home'); renderHome();
  }
  function showView(name) {
    ['home', 'rules', 'room', 'records', 'game', 'insight', 'library'].forEach(v => $('#view-' + v).classList.toggle('hidden', v !== name));
    $$('#site-nav a').forEach(a => a.classList.toggle('active', a.dataset.nav === name || (name === 'rules' && a.dataset.nav === 'rules')));
    window.scrollTo({ top: 0, behavior: 'instant' });
    requestAnimationFrame(redraw);
  }

  /* ---------------- 本地对局 ---------------- */
  function startLocal(rule) {
    mode = 'local'; room = null; mySeat = null;
    sessionStorage.setItem('qj_last_rule', rule);
    game = G.createState(rule, { timerEnabled: false });
    game.startedAt = Date.now();
    history = []; pendingCandidates = []; hover = null; lastRecordKey = ''; localRecordKey = '';
    $('#game-subtitle').textContent = '本地对战';
    $('#game-back').href = '#/home';
    $('#board-overlay').classList.add('hidden');
    updateGameUI(); startTimer();
  }

  /* ---------------- 云端房间 ---------------- */
  const DEFAULT_CONFIG = {
    rule: 'freestyle', timerEnabled: false,
    timeMode: 'cumulative',       // cumulative 包干制 | increment 加秒制
    gameMinutes: 10,              // 局时 / 基础时间
    moveMinutes: 2,               // 包干制步时；0 = 无限步时
    incrementSec: 5,              // 加秒制每步加秒（秒）
    timerSeconds: 120
  };
  function timeOptions(cfg) {
    const gm = Number(cfg.gameMinutes) > 0 ? Number(cfg.gameMinutes) : 10;
    const mode = cfg.timeMode === 'increment' ? 'increment' : 'cumulative';
    let mm;
    if (cfg.moveMinutes === 0 || cfg.moveMinutes === '0') mm = 0;              // 无限步时
    else if (Number(cfg.moveMinutes) > 0) mm = Number(cfg.moveMinutes);
    else mm = Number(cfg.timerSeconds) > 0 ? Number(cfg.timerSeconds) / 60 : 2;
    const inc = Number(cfg.incrementSec) > 0 ? Number(cfg.incrementSec) : 5;
    return {
      timeMode: mode,
      gameSeconds: gm * 60,
      moveSeconds: mode === 'increment' ? 0 : mm * 60,  // 加秒制无步时限制
      incrementSec: inc
    };
  }
  // 由配置生成引擎所需的计时参数
  function gameTimeOpts(cfg) {
    const t = timeOptions(cfg);
    return {
      timeMode: t.timeMode, gameSeconds: t.gameSeconds,
      moveSeconds: t.moveSeconds, incrementSec: t.incrementSec,
      timerSeconds: t.moveSeconds || 30
    };
  }
  function newRoomState(code) {
    const name = localStorage.getItem('qj_name') || ('玩家' + Math.floor(Math.random() * 90 + 10));
    return {
      code,
      members: { 0: { id: clientId, name, lastSeen: Date.now() }, 1: null },
      config: Object.assign({}, DEFAULT_CONFIG),
      game: null,
      history: [],
      pendingUndo: null
    };
  }
  function parseRoomRow(row) {
    if (!row) return null;
    const s = typeof row.state === 'string' ? JSON.parse(row.state) : row.state;
    return { state: s, rev: Number(row.rev) };
  }
  function cloudFail(e) {
    const msg = e && (e.message || e.code);
    if (msg) console.warn('[cloud]', msg);
    toast('云端同步异常，请检查网络后重试');
  }

  /* ---------------- 登录（名字 + 密码） ---------------- */
  function updateAuthUI() {
    const btn = $('#auth-btn'), rbtn = $('#records-auth-btn');
    if (btn) {
      btn.textContent = authUser ? (authUser.name.slice(0, 8) + ' · 退出') : '登录';
      btn.classList.toggle('signed-in', !!authUser);
    }
    if (rbtn) rbtn.textContent = authUser ? '退出登录' : '登录';
  }
  function loginError(msg) { const el = $('#login-error'); if (el) el.textContent = msg || ''; }
  function passwordHash(name, password) {
    if (!window.crypto || !crypto.subtle) return Promise.reject(new Error('当前浏览器不支持安全登录，请更新浏览器'));
    const key = crypto.subtle.importKey('raw', new TextEncoder().encode(password), 'PBKDF2', false, ['deriveBits']);
    return key.then(k => crypto.subtle.deriveBits({
      name: 'PBKDF2', salt: new TextEncoder().encode('qijian|' + name.toLowerCase()), iterations: 120000, hash: 'SHA-256'
    }, k, 256)).then(bits => Array.from(new Uint8Array(bits)).map(b => b.toString(16).padStart(2, '0')).join(''));
  }
  function newToken() {
    const a = new Uint8Array(24); crypto.getRandomValues(a);
    return Array.from(a).map(b => b.toString(16).padStart(2, '0')).join('');
  }
  function persistAuth(u) { authUser = u; localStorage.setItem('qj_auth', JSON.stringify(u)); updateAuthUI(); }
  async function restoreAuth() {
    try {
      const saved = JSON.parse(localStorage.getItem('qj_auth') || 'null');
      if (saved && saved.token) {
        const { data, error } = await cloud.database.rpc('wzq_me', { p_token: saved.token });
        if (!error && data && data.ok) authUser = { name: data.name, token: saved.token };
        else localStorage.removeItem('qj_auth');
      }
    } catch (e) { /* 暂时离线时保留本地身份，下次进入再校验 */ }
    updateAuthUI();
  }
  async function submitNameLogin() {
    const name = ($('#login-name').value || '').trim();
    const pass = $('#login-pass').value || '';
    if (!/^[\u4e00-\u9fa5A-Za-z0-9_-]{1,16}$/.test(name)) { loginError('名字需为 1–16 位中文、字母、数字、下划线或短横线'); return; }
    if (pass.length < 6) { loginError('密码至少 6 位'); return; }
    loginError('');
    const btn = $('#login-submit'); btn.disabled = true; btn.textContent = '登录中…';
    try {
      const hash = await passwordHash(name, pass);
      const { data, error } = await cloud.database.rpc('wzq_login', { p_name: name, p_hash: hash });
      if (error) throw error;
      if (data && data.ok) {
        persistAuth({ name: data.name, token: data.token });
      } else if (data && data.exists) {
        loginError('名字或密码不正确'); return;
      } else {
        const reg = await cloud.database.rpc('wzq_register', { p_name: name, p_hash: hash, p_token: newToken() });
        if (reg.error) throw reg.error;
        if (!reg.data || !reg.data.ok) { loginError((reg.data && reg.data.error) || '注册失败，请重试'); return; }
        persistAuth({ name: reg.data.name, token: reg.data.token });
      }
      closeModal(); toast(authUser.name + '，登录成功'); loadRecords();
    } catch (e) {
      loginError((e && e.message) || '登录失败，请检查网络后重试');
    } finally {
      if (btn) { btn.disabled = false; btn.textContent = '登录 / 注册'; }
    }
  }
  function openLogin() {
    if (authUser) {
      openModal('已登录', '当前账号：' + esc(authUser.name), [
        { label: '关闭' }, { label: '退出登录', primary: true, onClick: signOut }
      ]);
      return;
    }
    $('#modal-card').innerHTML = '<h3>登录棋间</h3><p>输入一个未被使用的名字和密码即可注册；已注册的名字用密码登录。登录后自动保存战绩；不登录也能正常下棋，只是不留记录。</p>' +
      '<div class="login-panel">' +
      '<div class="login-row"><input class="login-field" id="login-name" placeholder="你的名字（1–16 字）" maxlength="16" autocomplete="username"></div>' +
      '<div class="login-row"><input class="login-field" id="login-pass" type="password" placeholder="密码（至少 6 位）" autocomplete="current-password"></div>' +
      '<div class="login-error" id="login-error"></div>' +
      '<button class="btn btn-primary login-primary" id="login-submit">登录 / 注册</button>' +
      '<div class="login-hint">同名不可重复注册；密码经浏览器加密后传输。</div></div>';
    $('#modal').classList.remove('hidden');
    $('#login-submit').onclick = submitNameLogin;
    $('#login-pass').onkeydown = e => { if (e.key === 'Enter') submitNameLogin(); };
    setTimeout(() => { const el = $('#login-name'); if (el) el.focus(); }, 30);
  }
  function signOut() {
    authUser = null; localStorage.removeItem('qj_auth'); updateAuthUI(); closeModal(); toast('已退出登录');
    if (!$('#view-records').classList.contains('hidden')) loadRecords();
  }

  /* ---------------- 战绩 ---------------- */
  const LOCAL_RECORDS_KEY = 'qj_local_records';
  function recordResultLabel(r) { return r === 'win' ? '胜' : r === 'lose' ? '负' : '和'; }
  function loadLocalRecords() {
    try { localRecords = JSON.parse(localStorage.getItem(LOCAL_RECORDS_KEY) || '[]'); }
    catch { localRecords = []; }
  }
  function saveLocalRecord() {
    // 本地对战也记战绩，但只存本设备，不上传、不计入联机战绩。
    if (!game || game.status !== 'finished') return;
    const key = [game.startedAt || '', game.rule, game.moves.length, game.winner, game.endReason || ''].join('|');
    if (key === localRecordKey) return;
    localRecordKey = key;
    const result = game.winner === 3 ? 'draw' : (game.winner === B ? 'win' : 'lose');
    localRecords.unshift({
      result: result, rule: game.rule, my_color: B, moves: game.moves.length,
      code: game.moves.map(m => G.coord(m.x, m.y)).join(''),
      created_at: new Date().toISOString(), opponent: '本地白方',
      end_reason: game.endReason || '', local: true
    });
    if (localRecords.length > 300) localRecords.length = 300;
    try { localStorage.setItem(LOCAL_RECORDS_KEY, JSON.stringify(localRecords)); } catch {}
  }
  /* ---- 战绩复盘：棋盘 + 逐手坐标 + 一键导入洞察 ---- */
  function recordCode(r) {
    if (!r) return '';
    if (typeof r.code === 'string' && r.code) return r.code;
    if (typeof r.moves_code === 'string' && r.moves_code) return r.moves_code;
    if (typeof r.movesCode === 'string' && r.movesCode) return r.movesCode;
    const d = r.detail;
    if (d && typeof d === 'object') {
      if (typeof d.movesCode === 'string' && d.movesCode) return d.movesCode;
      if (typeof d.moves_code === 'string' && d.moves_code) return d.moves_code;
    }
    return '';
  }
  function recordTimeText(r) {
    const t = new Date(r && r.created_at);
    return isNaN(t.getTime()) ? '' : t.toLocaleString('zh-CN', { month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit' });
  }
  function closeRecordReplay() {
    const modal = $('#replay-modal');
    if (modal) modal.classList.add('hidden');
    replayState = null;
  }
  function replayRender() {
    const st = replayState, modal = $('#replay-modal'), canvas = $('#replay-board');
    if (!st || !canvas || !modal || modal.classList.contains('hidden')) return;
    const total = st.moves.length;
    st.pos = Math.max(0, Math.min(total, Number(st.pos) || 0));
    const s = G.createState(st.rule);
    for (let i = 0; i < st.pos; i++) {
      const mv = st.moves[i], stone = { x: mv.x, y: mv.y, color: i % 2 === 0 ? B : W, n: i + 1 };
      s.moves.push(stone); s.board[mv.y * N + mv.x] = stone.color; s.lastMove = stone;
    }
    if (st.pos === total && st.detail && Array.isArray(st.detail.winLine)) s.winLine = st.detail.winLine;
    drawBoard(canvas, s, { insight: true, hover: null, candidates: [], numbers: true });
    const posEl = $('#replay-pos');
    if (posEl) posEl.textContent = st.pos + ' / ' + total;
    const list = $('#replay-move-list');
    if (list) {
      list.innerHTML = st.moves.map((mv, i) => '<div class="replay-move' + (i + 1 === st.pos ? ' active' : '') + '" data-replay-ply="' + (i + 1) + '">' +
        '<span class="rm-n">' + (i + 1) + '.</span>' +
        '<span class="rm-stone ' + (i % 2 === 0 ? 'b' : 'w') + '"></span>' +
        '<span class="rm-coord">' + G.coord(mv.x, mv.y) + '</span></div>').join('');
      const active = list.querySelector('.replay-move.active');
      if (active) active.scrollIntoView({ block: 'nearest' });
    }
  }
  function bindRecordReplay() {
    const modal = $('#replay-modal');
    if (!modal || modal.dataset.bound) return;
    modal.dataset.bound = '1';
    $('#replay-close').onclick = closeRecordReplay;
    modal.onclick = e => { if (e.target === modal) closeRecordReplay(); };
    $('#replay-first').onclick = () => { if (replayState) { replayState.pos = 0; replayRender(); } };
    $('#replay-prev').onclick = () => { if (replayState) { replayState.pos--; replayRender(); } };
    $('#replay-next').onclick = () => { if (replayState) { replayState.pos++; replayRender(); } };
    $('#replay-last').onclick = () => { if (replayState) { replayState.pos = replayState.moves.length; replayRender(); } };
    const list = $('#replay-move-list');
    if (list) list.addEventListener('click', e => {
      const row = e.target.closest('[data-replay-ply]');
      if (!row || !replayState) return;
      replayState.pos = Number(row.dataset.replayPly);
      replayRender();
    });
    $('#replay-import').onclick = () => {
      const st = replayState;
      if (!st) return;
      const code = st.code, rule = st.rule, count = st.moves.length;
      const libGame = st.detail && st.detail.libGame;
      closeRecordReplay();
      location.hash = '#/insight';
      setTimeout(() => {
        showView('insight'); fillInsightRules(); fillInsightPerformance(); insightEnter();
        const input = $('#insight-input'); if (input) input.value = code;
        const ruleSel = $('#insight-rule');
        if (ruleSel) { ruleSel.value = rule; updateInsightRuleHint(); }
        setInsightGameMeta(libGame ? Object.assign({}, libGame, { code }) : null);
        insightStart();
        toast('已导入 ' + count + ' 手棋谱，开始洞察');
      }, 0);
    };
  }
  function openRecordReplay(r) {
    const code = recordCode(r);
    if (!code) { toast('这局没有保存棋谱代码，只有更新后完成的对局才能复盘'); return; }
    const parsed = parseInsightMoves(code);
    if (parsed.error) { toast(parsed.error); return; }
    bindRecordReplay();
    const rule = G.RULE_MAP[r.rule] ? r.rule : 'freestyle';
    replayState = { code, moves: parsed.moves, rule, pos: parsed.moves.length, detail: r.detail || {} };
    const ruleName = G.RULE_MAP[rule] ? G.RULE_MAP[rule].name : rule;
    const meta = $('#replay-meta');
    const tip = $('#replay-tip');
    const libGame = r.detail && r.detail.libGame;
    if (libGame) {
      // 棋谱库导入：完整对局信息固定在复盘上方，不随棋盘导航消失。
      setReplayInfo(libGame, parsed.moves.length);
      setReplayPlayers('');
      if (meta) { meta.textContent = ''; meta.classList.add('hidden'); }
      if (tip) tip.textContent = 'RenjuNet 职业对局 · 点击任一手跳转，或一键导入棋局洞察';
    } else {
      setReplayInfo(null);
      if (meta) { meta.classList.remove('hidden'); meta.textContent = ruleName + ' · ' + recordResultLabel(r.result) + ' · ' + (r.moves || parsed.moves.length) + ' 手 · ' + recordTimeText(r) + (r.local ? ' · 本地对局' : ' · 联机对局'); }
      if (tip) tip.textContent = '点击任一手可直接跳转 · 棋盘显示落子顺序';
      if (r && (r.opponent || r.my_color !== undefined)) {
        const myIsBlack = r.my_color === B;
        setReplayPlayers('<span class="rp-side"><i class="rp-stone ' + (myIsBlack ? 'b' : 'w') + '"></i><b>' + (myIsBlack ? '黑 · 我' : '白 · 我') + '</b></span>' +
          '<span class="rp-vs">对</span>' +
          '<span class="rp-side"><i class="rp-stone ' + (myIsBlack ? 'w' : 'b') + '"></i><b>' + (myIsBlack ? '白' : '黑') + '</b>' + esc(r.opponent || '对手') + '</span>');
      } else {
        setReplayPlayers('');
      }
    }
    $('#replay-modal').classList.remove('hidden');
    requestAnimationFrame(replayRender);
  }
  function renderRecords(rows) {
    const sum = $('#records-summary'), list = $('#records-list');
    const isLocal = recordsTab === 'local';
    $$('.records-tab').forEach(b => b.classList.toggle('active', b.dataset.tab === recordsTab));
    if (isLocal) loadLocalRecords();
    const data = isLocal ? localRecords : (rows || []);
    renderedRecords = data;

    if (!isLocal && !authUser) {
      sum.innerHTML = '';
      list.innerHTML = '<div class="record-empty">联机记录需要登录后查看。<br><br>' +
        '本地对局记录无需登录，点上方「本地记录」查看。<br><br><button class="btn btn-primary" id="records-empty-login">登录</button></div>';
      $('#records-empty-login').onclick = openLogin;
      return;
    }
    const wins = data.filter(r => r.result === 'win').length;
    const losses = data.filter(r => r.result === 'lose').length;
    const draws = data.filter(r => r.result === 'draw').length;
    // 只统计场次，不计算胜率
    sum.innerHTML = [
      ['总对局', data.length], ['胜', wins], ['负', losses], ['和', draws]
    ].map(([label, value]) => '<div class="record-stat"><b>' + value + '</b><span>' + label + '</span></div>').join('');
    if (!data.length) {
      list.innerHTML = '<div class="record-empty">' + (isLocal
        ? '还没有本地对局记录。完成一局本地对战后，这里会自动保存在本设备（无需登录）。'
        : '还没有联机对局记录。登录后完成一局联机对战，这里会自动保存。') + '</div>';
      return;
    }
    list.innerHTML = data.map((r, i) => {
      const time = recordTimeText(r);
      const rule = G.RULE_MAP[r.rule] ? G.RULE_MAP[r.rule].name : r.rule;
      const color = r.my_color === B ? '执黑' : '执白';
      const reason = r.end_reason ? ' · ' + esc(r.end_reason) : '';
      const hasCode = !!recordCode(r);
      return '<div class="record-row">' +
        '<div class="record-result ' + esc(r.result) + '">' + recordResultLabel(r.result) + '</div>' +
        '<div><b>' + esc(rule) + '</b><div class="record-sub">' + esc(color) + ' · ' + esc(r.moves) + ' 手</div></div>' +
        (isLocal
          ? '<div>本地对战<div class="record-sub">同机双人' + reason + '</div></div>'
          : '<div>对手：' + esc(r.opponent || '—') + '<div class="record-sub">' + esc(r.room_code ? '房间 ' + r.room_code : '—') + '</div></div>') +
        '<div>' + esc(time) + '</div>' +
        '<div class="record-sub">' + (isLocal ? '仅存本设备' : (r.result === 'win' ? '胜局入账' : r.result === 'lose' ? '再接再厉' : '握手言和')) + '</div>' +
        '<button class="record-view" data-replay-index="' + i + '"' + (hasCode ? '' : ' disabled') + '>' + (hasCode ? '查看棋谱' : '无棋谱') + '</button>' +
        '</div>';
    }).join('');
    if (!list.dataset.replayBound) {
      list.dataset.replayBound = '1';
      list.addEventListener('click', e => {
        const btn = e.target.closest('[data-replay-index]');
        if (!btn || btn.disabled) return;
        const r = renderedRecords[Number(btn.dataset.replayIndex)];
        if (r) openRecordReplay(r);
      });
    }
  }
  /* ---------------- 职业棋谱库（RenjuNet 公开对局） ---------------- */
  // 棋手罗马字名 → 中文名（中文搜索/展示用； RenjuNet 原始名以罗马字存储）
  const LIB_T2S = {"樹": "树", "術": "术", "國": "国", "學": "学", "實": "实", "體": "体", "戰": "战", "勝": "胜", "將": "将", "軍": "军", "榮": "荣", "譽": "誉", "豐": "丰", "田": "田", "邊": "边", "澤": "泽", "瀨": "濑", "長": "长", "門": "门", "馬": "马", "鳥": "鸟", "魚": "鱼", "龍": "龙", "鳳": "凤", "龜": "龟", "鶴": "鹤", "靜": "静", "動": "动", "業": "业", "產": "产", "發": "发", "達": "达", "聲": "声", "稱": "称", "號": "号", "統": "统", "經": "经", "濟": "济", "資": "资", "訊": "讯", "無": "无", "與": "与", "這": "这", "個": "个", "們": "们", "來": "来", "時": "时", "對": "对", "開": "开", "關": "关", "問": "问", "題": "题", "現": "现", "際": "际", "會": "会", "員": "员", "館": "馆", "倉": "仓", "偉": "伟", "傑": "杰", "優": "优", "德": "德", "徹": "彻", "憲": "宪", "懿": "懿", "幫": "帮", "廣": "广", "東": "东", "楊": "杨", "樂": "乐", "權": "权", "橫": "横", "橋": "桥", "樺": "桦", "歡": "欢", "歲": "岁", "歷": "历", "親": "亲", "規": "规", "覺": "觉", "覽": "览", "觸": "触", "訂": "订", "計": "计", "訪": "访", "設": "设", "許": "许", "診": "诊", "註": "注", "詞": "词", "試": "试", "詩": "诗", "語": "语", "誠": "诚", "誤": "误", "說": "说", "読": "读", "調": "调", "談": "谈", "請": "请", "諸": "诸", "諾": "诺", "謀": "谋", "謂": "谓", "講": "讲", "謝": "谢", "證": "证", "識": "识", "譯": "译", "議": "议", "護": "护", "讀": "读", "變": "变", "讓": "让", "豊": "丰", "穎": "颖", "稔": "稔", "穩": "稳", "積": "积", "税": "税", "稲": "稻", "紋": "纹", "純": "纯", "紘": "纮", "絵": "绘", "維": "维", "綱": "纲", "綿": "绵", "紅": "红", "紀": "纪", "紹": "绍", "繼": "继", "繆": "缪", "羅": "罗", "義": "义", "羿": "羿", "翰": "翰", "翼": "翼", "耀": "耀", "聖": "圣", "聰": "聪", "肇": "肇", "肖": "肖", "育": "育", "胤": "胤", "騰": "腾", "舘": "馆", "舜": "舜", "航": "航", "艷": "艳", "藝": "艺", "蘇": "苏", "薔": "蔷", "蓮": "莲", "蕭": "萧", "薰": "薰", "藤": "藤", "虞": "虞", "衛": "卫", "衣": "衣", "袁": "袁", "裕": "裕", "褚": "褚", "觀": "观", "角": "角", "解": "解", "言": "言", "詠": "咏", "詣": "诣", "詹": "詹", "谷": "谷", "豈": "岂", "象": "象", "豪": "豪", "豹": "豹", "貴": "贵", "賜": "赐", "賢": "贤", "貝": "贝", "賀": "贺", "貽": "贻", "賺": "赚", "趙": "赵", "超": "超", "越": "越", "跡": "迹", "軒": "轩", "輔": "辅", "輝": "辉", "輪": "轮", "軼": "轶", "辛": "辛", "辰": "辰", "辺": "边", "辻": "辻", "邁": "迈", "迎": "迎", "進": "进", "遠": "远", "迪": "迪", "造": "造", "連": "连", "逸": "逸", "道": "道", "鄧": "邓", "邢": "邢", "那": "那", "邱": "邱", "邵": "邵", "鄒": "邹", "郁": "郁", "郎": "郎", "鄭": "郑", "郝": "郝", "部": "部", "郭": "郭", "都": "都", "釉": "釉", "重": "重", "野": "野", "金": "金", "釘": "钉", "鈞": "钧", "鈴": "铃", "鑒": "鉴", "鍾": "钟", "鎮": "镇", "鑫": "鑫", "欽": "钦", "鈺": "钰", "錢": "钱", "鐵": "铁", "銘": "铭", "銀": "银", "鋒": "锋", "銳": "锐", "錦": "锦", "镒": "镒", "鏑": "镝", "間": "间", "閔": "闵", "閆": "闫", "聞": "闻", "阪": "阪", "陽": "阳", "阿": "阿", "陸": "陆", "陳": "陈", "陶": "陶", "隆": "隆", "隋": "隋", "雋": "隽", "雄": "雄", "雅": "雅", "雨雪": "雨雪", "雯": "雯", "雷": "雷", "震": "震", "霍": "霍", "霏": "霏", "霖": "霖", "霜": "霜", "霞": "霞", "霨": "霨", "霰": "霰", "露": "露", "青": "青", "靖": "靖", "非": "非", "靳": "靳", "韋": "韦", "韓": "韩", "韜": "韬", "頌": "颂", "頔": "颉", "顕": "显", "項": "项", "順": "顺", "顧": "顾", "頗": "颇", "頤": "颐", "颯": "飒", "飛": "飞", "飯": "饭", "饒": "饶", "馗": "馗", "香": "香", "馨": "馨", "馮": "冯", "驥": "骥", "驰": "驰", "駿": "骏", "騫": "骞", "骥": "骥", "高": "高", "魁": "魁", "魏": "魏", "鴻": "鸿", "鷲": "鹫", "鳴": "鸣", "鵬": "鹏", "麟": "麟", "麻": "麻", "黃": "黄", "黎": "黎", "黒": "黑", "黠": "黠", "鼎": "鼎", "齋": "斋", "齊": "齐", "龔": "龚", "亀": "龟", "戸": "户", "沢": "泽", "舗": "铺", "伝": "传", "頼": "赖", "対": "对", "抜": "拔", "圧": "压", "島": "岛", "岡": "冈", "嵐": "岚", "嶋": "岛", "嶽": "岳", "広": "广", "彌": "弥", "获取当前": "获取当前", "並": "并", "丈": "丈", "亚": "亚", "亨": "亨", "亭": "亭", "亮": "亮", "仇": "仇", "介": "介", "仕": "仕", "佶": "佶", "佺": "佺", "侃": "侃", "侯": "侯", "保": "保", "俞": "俞", "信": "信", "俣": "俣", "修": "修", "倩": "倩", "倪": "倪", "健": "健", "偲": "偲", "傅": "傅", "允": "允", "兆": "兆", "先": "先", "光": "光", "克": "克", "全": "全", "兰": "兰", "兴": "兴", "兵": "兵", "其": "其", "典": "典", "内": "内", "再": "再", "军": "军", "冠": "冠", "冬": "冬", "冯": "冯", "冰": "冰", "冲": "冲", "凌": "凌", "凡": "凡", "凤": "凤", "凯": "凯", "刚": "刚", "初": "初", "利": "利", "则": "则", "前": "前", "剑": "剑", "副": "副", "创": "创", "力": "力", "加": "加", "劲": "劲", "劼": "劼", "勇": "勇", "勤": "勤", "勋": "勋", "勳": "勋", "包": "包", "北": "北", "千": "千", "升": "升", "华": "华", "卓": "卓", "协": "协", "博": "博", "卢": "卢", "卫": "卫", "印": "印", "卿": "卿", "厉": "厉", "厚": "厚", "原": "原", "又": "又", "友": "友", "双": "双", "发": "发", "叶": "叶", "司": "司", "吉": "吉", "名": "名", "向": "向", "吕": "吕", "君": "君", "听": "听", "启": "启", "吴": "吴", "吾": "吾", "呈": "呈", "周": "周", "和": "和", "品": "品", "哉": "哉", "响": "响", "哲": "哲", "唐": "唐", "善": "善", "喆": "喆", "喜": "喜", "喻": "喻", "嗣": "嗣", "嘉": "嘉", "国": "国", "园": "园", "土": "土", "圣": "圣", "地": "地", "坂": "坂", "均": "均", "坤": "坤", "埜": "野", "基": "基", "堃": "堃", "堵": "堵", "塚": "冢", "増": "增", "墨": "墨", "士": "士", "夏": "夏", "夕": "夕", "多": "多", "天": "天", "太": "太", "夫": "夫", "奇": "奇", "奈": "奈", "奕": "奕", "奚": "奚", "奥": "奥", "好": "好", "如": "如", "妍": "妍", "妘": "妘", "姚": "姚", "姜": "姜", "姣": "姣", "姿": "姿", "威": "威", "娄": "娄", "娇": "娇", "娜": "娜", "娟": "娟", "婉": "婉", "婕": "婕", "婧": "婧", "婵": "婵", "婷": "婷", "媚": "媚", "媛": "媛", "嫻": "娴", "孔": "孔", "孙": "孙", "孝": "孝", "学": "学", "宁": "宁", "宇": "宇", "安": "安", "宋": "宋", "宏": "宏", "宗": "宗", "定": "定", "宜": "宜", "宝": "宝", "实": "实", "宣": "宣", "宫": "宫", "家": "家", "宸": "宸", "宽": "宽", "寅": "寅", "富": "富", "寛": "宽", "寵": "宠", "寿": "寿", "将": "将", "小": "小", "少": "少", "尚": "尚", "尹": "尹", "尾": "尾", "居": "居", "展": "展", "山": "山", "岑": "岑", "岩": "岩", "岳": "岳", "岸": "岸", "峥": "峥", "峰": "峰", "崇": "崇", "崎": "崎", "崔": "崔", "嵩": "嵩", "巍": "巍", "川": "川", "工": "工", "巧": "巧", "巩": "巩", "巳": "巳", "市": "市", "帅": "帅", "帆": "帆", "师": "师", "希": "希", "平": "平", "幸": "幸", "庄": "庄", "庞": "庞", "庭": "庭", "康": "康", "廖": "廖", "延": "延", "建": "建", "弈": "弈", "弋": "弋", "弘": "弘", "弛": "弛", "张": "张", "弢": "弢", "彤": "彤", "彦": "彦", "彧": "彧", "彩": "彩", "彪": "彪", "彬": "彬", "彭": "彭", "彰": "彰", "影": "影", "征": "征", "徐": "徐", "心": "心", "志": "志", "忠": "忠", "怀": "怀", "思": "思", "怡": "怡", "恂": "恂", "恒": "恒", "恩": "恩", "恺": "恺", "悌": "悌", "悟": "悟", "悠": "悠", "悦": "悦", "惟": "惟", "惠": "惠", "慈": "慈", "慎": "慎", "慧": "慧", "戈": "戈", "成": "成", "戴": "戴", "房": "房", "所": "所", "手": "手", "才": "才", "扬": "扬", "承": "承", "拓": "拓", "择": "择", "振": "振", "挺": "挺", "捷": "捷", "掛": "挂", "政": "政", "敏": "敏", "敬": "敬", "文": "文", "斌": "斌", "斎": "斋", "斗": "斗", "斯": "斯", "新": "新", "方": "方", "施": "施", "日": "日", "旦": "旦", "早": "早", "旭": "旭", "时": "时", "旻": "旻", "昀": "昀", "昂": "昂", "昊": "昊", "昌": "昌", "明": "明", "易": "易", "昕": "昕", "星": "星", "映": "映", "春": "春", "昭": "昭", "昱": "昱", "显": "显", "晃": "晃", "晓": "晓", "晖": "晖", "晗": "晗", "晙": "晙", "晟": "晟", "晨": "晨", "景": "景", "晴": "晴", "智": "智", "畅": "畅", "曦": "曦", "书": "书", "曹": "曹", "曾": "曾", "月": "月", "有": "有", "朋": "朋", "朔": "朔", "朗": "朗", "望": "望", "木": "木", "末": "末", "本": "本", "朱": "朱", "权": "权", "杉": "杉", "李": "李", "村": "村", "杜": "杜", "来": "来", "杨": "杨", "杰": "杰", "松": "松", "林": "林", "枝": "枝", "柏": "柏", "柚": "柚", "查": "查", "柯": "柯", "柱": "柱", "柳": "柳", "柴": "柴", "栋": "栋", "栗": "栗", "校": "校", "栢": "柏", "根": "根", "桐": "桐", "桜": "樱", "桢": "桢", "梁": "梁", "梅": "梅", "梓": "梓", "梦": "梦", "棋": "棋", "森": "森", "楚": "楚", "楠": "楠", "楽": "乐", "榕": "榕", "榛": "榛", "樊": "樊", "樋": "樋", "次": "次", "欣": "欣", "钦": "钦", "歆": "歆", "正": "正", "武": "武", "段": "段", "殷": "殷", "殿": "殿", "毅": "毅", "毓": "毓", "比": "比", "毛": "毛", "民": "民", "水": "水", "永": "永", "汇": "汇", "汉": "汉", "江": "江", "池": "池", "汤": "汤", "汪": "汪", "汰": "汰", "沁": "沁", "沈": "沈", "河": "河", "治": "治", "沼": "沼", "泉": "泉", "泓": "泓", "法": "法", "波": "波", "泰": "泰", "泳": "泳", "泽": "泽", "洁": "洁", "洋": "洋", "津": "津", "洪": "洪", "洲": "洲", "洵": "洵", "浦": "浦", "浩": "浩", "海": "海", "涛": "涛", "润": "润", "涵": "涵", "淋": "淋", "淑": "淑", "淩": "凌", "深": "深", "淳": "淳", "添": "添", "淼": "淼", "清": "清", "渊": "渊", "渡": "渡", "游": "游", "湯": "汤", "源": "源", "溦": "溦", "温": "温", "溱": "溱", "满": "满", "潇": "潇", "潍": "潍", "潘": "潘", "潞": "潞", "潮": "潮", "澄": "澄", "澎": "澎", "滨": "滨", "瀚": "瀚", "炎": "炎", "炜": "炜", "炯": "炯", "炳": "炳", "烨": "烨", "焕": "焕", "焦": "焦", "然": "然", "煜": "煜", "照": "照", "熙": "熙", "熠": "熠", "燁": "烨", "燈": "灯", "燕": "燕", "燚": "燚", "爱": "爱", "爽": "爽", "片": "片", "牧": "牧", "献": "献", "玄": "玄", "玉": "玉", "王": "王", "玮": "玮", "玲": "玲", "珂": "珂", "珅": "珅", "珍": "珍", "珵": "珵", "琇": "琇", "琛": "琛", "琦": "琦", "琪": "琪", "琴": "琴", "琼": "琼", "瑀": "瑀", "瑛": "瑛", "瑜": "瑜", "瑞": "瑞", "瑶": "瑶", "瑾": "瑾", "璇": "璇", "璐": "璐", "璜": "璜", "瓒": "瓒", "生": "生", "申": "申", "男": "男", "甸": "甸", "町": "町", "畑": "畑", "白": "白", "皇": "皇", "皓": "皓", "盈": "盈", "益": "益", "盛": "盛", "直": "直", "相": "相", "真": "真", "睦": "睦", "睿": "睿", "矢": "矢", "知": "知", "石": "石", "砂": "砂", "硕": "硕", "碧": "碧", "磊": "磊", "磨": "磨", "磯": "矶", "礼": "礼", "祁": "祁", "祐": "祐", "祖": "祖", "祝": "祝", "神": "神", "祥": "祥", "祺": "祺", "祿": "禄", "福": "福", "禹": "禹", "禾": "禾", "秀": "秀", "秋": "秋", "科": "科", "程": "程", "穆": "穆", "立": "立", "竞": "竞", "章": "章", "竣": "竣", "竹": "竹", "筱": "筱", "管": "管", "简": "简", "粟": "粟", "纪": "纪", "美": "美", "群": "群", "羽": "羽", "翀": "翀", "翊": "翊", "翟": "翟", "耕": "耕", "耿": "耿", "聂": "聂", "胡": "胡", "至": "至", "致": "致", "舒": "舒", "良": "良", "艳": "艳", "艺": "艺", "艾": "艾", "芝": "芝", "芦": "芦", "芬": "芬", "芳": "芳", "芹": "芹", "苏": "苏", "苗": "苗", "若": "若", "英": "英", "茂": "茂", "范": "范", "荆": "荆", "草": "草", "荒": "荒", "荟": "荟", "荷": "荷", "莎": "莎", "莹": "莹", "菁": "菁", "菅": "菅", "菊": "菊", "萌": "萌", "萍": "萍", "萱": "萱", "葛": "葛", "董": "董", "蒋": "蒋", "蒙": "蒙", "蓁": "蓁", "蓉": "蓉", "蔚": "蔚", "蔡": "蔡", "蔵": "藏", "蕊": "蕊", "薛": "薛", "行": "行", "西": "西", "赵": "赵", "轩": "轩", "邓": "邓", "邹": "邹", "闵": "闵", "闫": "闫", "闻": "闻", "阳": "阳", "陆": "陆", "陈": "陈", "雨": "雨", "雪": "雪", "韦": "韦", "韩": "韩", "顶": "顶", "顺": "顺", "顾": "顾", "颖": "颖", "飞": "飞", "饭": "饭", "马": "马", "骏": "骏", "骞": "骞", "鸿": "鸿", "鸣": "鸣", "鹏": "鹏", "黄": "黄", "黑": "黑", "斋": "斋", "齐": "齐", "龙": "龙", "龚": "龚", "龟": "龟", "户": "户", "铺": "铺", "传": "传", "赖": "赖", "对": "对", "拔": "拔", "压": "压", "岛": "岛", "冈": "冈", "岚": "岚", "弥": "弥", "并": "并", "叹": "叹", "坚": "坚", "头": "头", "审": "审", "宪": "宪", "强": "强", "挂": "挂", "乐": "乐", "荣": "荣", "横": "横", "桥": "桥", "歌": "歌", "禄": "禄", "纹": "纹", "纯": "纯", "维": "维", "纲": "纲", "绵": "绵", "红": "红", "绍": "绍", "经": "经", "继": "继", "罗": "罗", "义": "义", "聪": "聪", "腾": "腾", "莲": "莲", "萧": "萧", "观": "观", "咏": "咏", "诣": "诣", "誉": "誉", "谢": "谢", "议": "议", "岂": "岂", "贵": "贵", "赐": "赐", "贤": "贤", "贺": "贺", "辅": "辅", "辉": "辉", "轮": "轮", "轶": "轶", "边": "边", "迈": "迈", "进": "进", "远": "远", "连": "连", "郑": "郑", "钉": "钉", "钧": "钧", "铃": "铃", "鉴": "鉴", "钟": "钟", "镇": "镇", "钰": "钰", "钱": "钱", "铁": "铁", "铭": "铭", "银": "银", "锋": "锋", "锐": "锐", "锦": "锦", "镝": "镝", "间": "间", "隽": "隽", "韬": "韬", "颂": "颂", "项": "项", "颇": "颇", "颐": "颐", "饶": "饶", "鹤": "鹤", "場": "场", "帯": "带", "帰": "归", "気": "气", "経": "经", "約": "约", "級": "级", "続": "续", "総": "总", "練": "练", "線": "线", "細": "细", "研": "研", "県": "县", "覚": "觉", "視": "视", "証": "证", "評": "评", "変": "变", "鉄": "铁", "関": "关", "隣": "邻", "頭": "头", "顔": "颜", "願": "愿", "類": "类", "験": "验", "髙": "高", "鬥": "斗", "鬼": "鬼"};
  // 繁体/日文汉字 -> 简体，供中文搜索归一化
  const LIB_CN_ALIAS = {
    "A Avots": "阿沃茨",
    "Aivo Oll": "奥尔",
    "Albert Poghosyan": "波戈相",
    "Aldis Reims": "雷姆斯",
    "Aleksandra Bova": "博娃",
    "Aleksandra Zvereva": "兹韦列娃",
    "Alexander Klimashin": "克利马申",
    "Alexander Lisyutin": "利修京",
    "Alexander Mikhailov": "米哈伊洛夫",
    "Alexander Nadtochy": "纳兹托奇",
    "Alexander Nosovsky": "诺索夫斯基",
    "Alexander Pinsky": "平斯基",
    "Alexander Talkovsky": "塔尔科夫斯基",
    "Alexey Ivanov": "伊万诺夫",
    "Anastasiya Sokolova": "索科洛娃",
    "Ando Meritee": "梅里提",
    "Andrey Antonov": "安东诺夫",
    "Andry Purk": "普尔克",
    "Angelina Kozenkova": "科津科娃",
    "Anna Bragina": "布拉金娜",
    "Anna Fokicheva": "福基切娃",
    "Ants Soosõrv": "索瑟夫",
    "Arina Evgrafova": "叶夫格拉福娃",
    "Armen Khurshudjan": "胡尔舒贾恩",
    "Arnis Veidemanis": "韦德马尼斯",
    "Arsen Bakanyan": "巴卡尼扬",
    "Arseniy Sankovsky": "桑科夫斯基",
    "Artem Antsiferov": "安齐费罗夫",
    "Artem Izhmiakov": "伊日米亚科夫",
    "Artem Perfilev": "佩尔菲列夫",
    "Artem Sedunov": "谢杜诺夫",
    "Artem Zolotarev": "佐洛塔廖夫",
    "Artis Gaujens": "高延斯",
    "Artur Gorshenkov": "戈尔申科夫",
    "Bjorn Eriksson": "埃里克松",
    "Cai Ziyang": "蔡子阳",
    "Cao Dong": "曹冬",
    "Cha Seung-hyun": "车胜铉",
    "Chang Yi-Feng": "张逸峰",
    "Chang Yung-Chuan": "张永川",
    "Chen Chao": "陈超",
    "Chen Haoyuan": "陈浩源",
    "Chen Ko-Han": "陈科翰",
    "Chou Huang Yu-Chien": "周皇宇谦",
    "Cui Zhanming": "崔战明",
    "Dai Xiaohan": "戴小涵",
    "Danila Ananyev": "阿纳尼耶夫",
    "Danila Gromov": "格罗莫夫",
    "Darina Nikitina": "尼基京娜",
    "Darina Pleshkova": "普列什科娃",
    "Denis Fedotov": "费多托夫",
    "Denis Kachaev": "卡恰耶夫",
    "Dmitry Epifanov": "叶皮法诺夫",
    "Dmitry Ilyin": "伊林",
    "Dmitry Krasnonosov": "克拉斯诺诺索夫",
    "Dmitry Slepukhin": "斯列普欣",
    "Eduard Voskanyan": "沃斯坎扬",
    "Egor Pavlovskiy": "巴甫洛夫斯基",
    "Ekaterina Repnitsina": "列普尼齐娜",
    "Ekaterina Rumyantseva": "鲁缅采娃",
    "Erko Olumets": "奥卢梅茨",
    "Ester Eggert": "埃格特",
    "Eva Gasanova": "加萨诺娃",
    "Evgeniy Bobkov": "博布科夫",
    "Fukada Ren": "深田莲",
    "Gakumazawa Hideaki": "学泽秀明",
    "Gennady Beloutov": "别洛乌托夫",
    "Georg-Romet Topkin": "托普金",
    "Gleb Kalandarov": "卡拉达罗夫",
    "Gleb Malkov": "马尔科夫",
    "Hasegawa Kazuto": "长谷川一人",
    "Hayakawa Yoshimi": "早川芳美",
    "He Shujun": "何书俊",
    "Heo Jeong-bin": "许正彬",
    "Hou I-Cheng": "侯宜成",
    "Huang Daxing": "黄大兴",
    "Huang Jianguang": "黄建光",
    "Huang Jin-xian": "黄金贤",
    "Iaroslav Rogozinskii": "罗戈津斯基",
    "Igor Sinyov": "西尼奥夫",
    "Iio Yoshihiro": "饭尾义弘",
    "Ilya Gavryshkiv": "加夫里什基夫",
    "Ingvar Sundling": "松德林",
    "Inna Shulgina": "舒尔金娜",
    "Inoue Fumiya": "井上文也",
    "Irene Karlsson": "卡尔松",
    "Ishitani Shin-ichi": "石谷真一",
    "Isobe Taizan": "矶部泰山",
    "Ivan Ivanov": "伊万诺夫",
    "Jan Palmgren": "帕尔姆格伦",
    "Jiao Zhengrui": "焦正瑞",
    "Joachim Gaulitz": "高利茨",
    "Johann Lents": "伦茨",
    "Kamiya Shunsuke": "神谷俊介",
    "Kang Sang-min": "姜相敏",
    "Kang Tingrui": "康廷瑞",
    "Kang Zheming": "康哲明",
    "Kato Daisuke": "加藤大辅",
    "Kawaai Hitoshi": "河合仁",
    "Kawada Miki": "川田美树",
    "Kawamoto Shoma": "川本翔马",
    "Kawamura Norihiko": "川村范彦",
    "Kawano Takahisa": "川野贵久",
    "Kim Byoung-Jun": "金炳俊",
    "Kim Doh-hyoung": "金道亨",
    "Kim Ji-woo": "金智宇",
    "Kim Ra-on": "金罗温",
    "Konstantin Borodin": "博罗金",
    "Konstantin Chingin": "钦金",
    "Konstantin Kazantsev": "卡赞采夫",
    "Konstantin Nikonov": "尼科诺夫",
    "Konstantin Zolotarev": "佐洛塔廖夫",
    "Koyama Jun": "小山纯",
    "Kuga Akio": "久贺昭夫",
    "Kuno Kolk": "科尔克",
    "Lan Zhiren": "蓝志仁",
    "Lee Ho June": "李浩俊",
    "Lee Hyeon": "李铉",
    "Lee Hyeon-woo": "李铉宇",
    "Lee Young-hoon": "李英勋",
    "Li Jiajun": "李佳俊",
    "Li Kun-Ning": "李坤宁",
    "Li Xiaoqing": "李小青",
    "Liang Zhong": "梁中",
    "Liao Junhao": "廖俊豪",
    "Lilia Ivanova": "伊万诺娃",
    "Lin Chiao-Ying": "林巧英",
    "Lin Huang-Yu": "林晃宇",
    "Lin Liu-Min": "林柳敏",
    "Lin Sheng-Min": "林圣敏",
    "Lin Shu-Hsuan": "林书轩",
    "Liu Qin": "刘勤",
    "Lu Hai": "陆海",
    "Lu Yi": "陆毅",
    "Ma Zixuan": "马子轩",
    "Maksim Averin": "阿韦林",
    "Maksim Startsev": "斯塔尔采夫",
    "Mano Yoshihisa": "真野义久",
    "Margarita Ananyeva": "阿纳尼耶娃",
    "Martin Carlsson": "卡尔松",
    "Martin Hõbemägi": "海贝马吉",
    "Maruyama Yasushi": "丸山安",
    "Matvei Letovaltsev": "列托瓦利采夫",
    "Maxim Karasyov": "卡拉肖夫",
    "Maxim Lutsev": "卢采夫",
    "Mei Fan": "梅凡",
    "Meng Jiehuan": "孟洁欢",
    "Michael Unterweger": "翁特韦格",
    "Mihkel Veer": "韦尔",
    "Mikhail Kazarin": "卡扎林",
    "Mikhail Kozhin": "科任",
    "Mikhail Kuleshov": "库列绍夫",
    "Mikhail Sidorov": "西多罗夫",
    "Milana Kazantseva": "卡赞采娃",
    "Miyamoto Syunju": "宫本俊寿",
    "Morishita Hiroyoshi": "森下义吉",
    "Nakamura Shigeru": "中村茂",
    "Nakayama Tomoharu": "中山智晴",
    "Nara Hideki": "奈良秀树",
    "Nataliya Zvezdina": "兹韦兹金娜",
    "Natalya Nikonova": "尼科诺娃",
    "Ni Zhongxing": "倪中星",
    "Nikita Chesnokov": "切斯诺科夫",
    "Nikita Strashnenkov": "斯特拉什年科夫",
    "Nikolai Burtsev": "布尔采夫",
    "Nikolay Alexandrov": "亚历山德罗夫",
    "Nikolay Mikhailov": "米哈伊洛夫",
    "Nishimura Toshio": "西村敏雄",
    "Nishiyama Atsushi": "西山敦",
    "Nishizono Norio": "西园典生",
    "Nonna Salnikova": "萨尔尼科娃",
    "Okabe Hiroshi": "冈部弘",
    "Oleg Bezkrovny": "别兹克罗夫内",
    "Oleg Erin": "叶林",
    "Oleg Fedorkin": "费多尔金",
    "Oleg Kalnitsky": "卡尔尼茨基",
    "Olga Samsonova": "萨姆索诺娃",
    "Ondřej Nykl": "尼克尔",
    "Ono Takayuki": "小野隆之",
    "Oosumi Yuuki": "大隅悠希",
    "Pan Wei": "潘伟",
    "Pavel Makarov": "马卡罗夫",
    "Pavel Noskov": "诺斯科夫",
    "Pavel Salnikov": "萨尔尼科夫",
    "Pavel Varakin": "瓦拉金",
    "Peng Weigang": "彭卫刚",
    "Petter Gardström": "加德斯特罗姆",
    "Polina Kovaleva": "科瓦列娃",
    "Qi Guan": "祁观",
    "Robert Bakanyan": "巴卡尼扬",
    "Sagara Takashi": "相良高",
    "Sato Ryuya": "佐藤龙也",
    "Seo Tae-woong": "徐泰雄",
    "Sergey Artemiev": "阿尔捷米耶夫",
    "Sergey Artemyev": "阿尔捷米耶夫",
    "Sergey Filippov": "菲利波夫",
    "Sergey Kalashnik": "卡拉什尼克",
    "Sergey Smirnov": "斯米尔诺夫",
    "Shimura Hiroki": "志村博树",
    "Stefan Karlsson": "卡尔松",
    "Stepan Peskov": "佩斯科夫",
    "Stepan Potapov": "波塔波夫",
    "Suzuki Yuta": "铃木悠太",
    "Tachi Masaya": "馆正也",
    "Tai Han-Yu": "戴涵宇",
    "Taisiia Goncharova": "贡恰罗娃",
    "Takahashi Hisashi": "高桥久",
    "Takazawa Nagayoshi": "高泽长吉",
    "Tamara Merzlaya": "梅尔兹拉亚",
    "Tang Kai Lam": "邓启林",
    "Tanno Yoshitaka": "丹野义隆",
    "Tauri Purk": "普尔克",
    "Timo Ilu": "伊卢",
    "Tong Chen": "童晨",
    "Tord Andersson": "安德松",
    "Tristan Krabi": "克拉比",
    "Tunnet Taimla": "泰姆拉",
    "V. Zavorotkin": "扎沃罗特金",
    "Valeria Ovcharenko": "奥夫恰连科",
    "Valeria Vereshagina": "韦列夏金娜",
    "Victor Zarubin": "扎鲁宾",
    "Victoria Al": "阿尔",
    "Viktor Balabhai": "巴拉巴伊",
    "Viktor Golosov": "戈洛索夫",
    "Villem Mesila": "梅西拉",
    "Vjacheslav Brover": "布罗韦尔",
    "Vladimir Filinov": "菲利诺夫",
    "Vladimir Sushkov": "苏什科夫",
    "Vsevolod Zubov": "祖博夫",
    "Wai Chan Keong": "韦陈强",
    "Wan Junhong": "万俊宏",
    "Wang Jiaxin": "王佳欣",
    "Wang Junkai": "王俊凯",
    "Wang Qingqing": "王青青",
    "Wu Di": "吴迪",
    "Xia Jianjin": "夏建金",
    "Xiao Yikang": "肖一康",
    "Xu Jiaqi": "徐佳琪",
    "Xu Yepeng": "徐业鹏",
    "Yamaguchi Yusui": "山口悠水",
    "Yamamoto Yasuhiro": "山本泰弘",
    "Yelena Lebedeva": "列别杰娃",
    "Yoda Takesi": "依田武",
    "Yu Ning": "于宁",
    "Yulia Savrasova": "萨夫拉索娃",
    "Yuriy Tarannikov": "塔兰尼科夫",
    "Yury Malikov": "马利科夫",
    "Zhang Jinyu": "张金宇",
    "Zhang Shuo": "张硕",
    "Zhang Xiaojian": "张晓建",
    "Zhang Xinyi": "张欣怡",
    "Zhao Yun": "赵云",
    "Zhong Yuyang": "钟宇阳",
    "Zhou Nan": "周南",
    "Zhu Jianfeng": "朱建锋",
    "Zhuang Yixiang": "庄逸翔",
  };
  function libRuleName(key) { return G.RULE_MAP[key] ? G.RULE_MAP[key].name : (key || '未知'); }
  function libResultText(g) {
    // RenjuNet result 为两位：第 1 位=黑方格(W=Win/B=Loss)，第 2 位=白方格
    const r = String(g.result || '').toUpperCase();
    if (r === 'WB' || r === 'W') return '黑胜';
    if (r === 'BW' || r === 'B') return '白胜';
    if (r === 'D' || r === 'DRAW') return '和棋';
    return '结果未知';
  }
  function libRating(g) {
    const parts = [];
    if (g.blackRating) parts.push('黑 ' + g.blackRating);
    if (g.whiteRating) parts.push('白 ' + g.whiteRating);
    return parts.join(' · ');
  }
  function libMoveCount(code) { return (String(code || '').match(/[a-o]\d{1,2}/gi) || []).length; }
  function libCnName(name, g) {
    // 优先用 RenjuNet 官方 native_name（仅当它是中文），否则回退到手工别名表
    let native = '';
    if (g) {
      if (g.black === name) native = g.blackCn || '';
      if (g.white === name) native = g.whiteCn || '';
    }
    if (/[\u4e00-\u9fff]/.test(native)) return native;
    return LIB_CN_ALIAS[name] || '';
  }
  function libCnNameHtml(name, g) { const cn = libCnName(name, g); return cn ? '<span class="lib-cn">' + esc(cn) + '</span>' : ''; }
  function libSideHtml(name, color, g) {
    const cn = libCnName(name, g);
    return '<span class="lib-side"><i class="lib-stone ' + color + '"></i><span class="lib-color">' + (color === 'b' ? '黑' : '白') + '</span><b>' + esc(name || '—') + '</b>' + (cn ? '<span class="lib-cn">' + esc(cn) + '</span>' : '') + '</span>';
  }
  function setReplayPlayers(html) {
    const el = $('#replay-players');
    if (!el) return;
    if (html) { el.innerHTML = html; el.classList.remove('hidden'); }
    else { el.innerHTML = ''; el.classList.add('hidden'); }
  }
  // 复盘上方的完整对局信息卡：双方姓名、当时等级分、规则、结果、日期、手数、赛事。
  function setReplayInfo(g, moveCount) {
    const el = $('#replay-info');
    if (!el) return;
    if (!g) { el.innerHTML = ''; el.classList.add('hidden'); return; }
    const cell = (label, value) => '<div class="ri-cell"><span class="ri-label">' + label + '</span><span class="ri-val">' + esc(value || '—') + '</span></div>';
    const player = (name, side, rating) => {
      const cn = libCnName(name, g);
      return '<span class="ri-player"><i class="rp-stone ' + side + '"></i><b>' + esc(name || '—') + '</b>' +
        (cn ? '<span class="rp-cn">' + esc(cn) + '</span>' : '') +
        (rating ? '<span class="ri-rating">等级分 ' + esc(rating) + '</span>' : '') + '</span>';
    };
    el.innerHTML =
      '<div class="ri-sides">' + player(g.black, 'b', g.blackRating) + '<span class="ri-vs">对</span>' + player(g.white, 'w', g.whiteRating) + '</div>' +
      cell('对局规则', libRuleName(g.rule)) +
      cell('对局结果', libResultText(g)) +
      cell('对局日期', g.date) +
      cell('总手数', (moveCount || 0) + ' 手') +
      cell('赛事', g.tournamentName || (g.tournamentId ? '#' + g.tournamentId : ''));
    el.classList.remove('hidden');
  }
  function libSideRatingHtml(g, side) {
    if (!g) return '';
    const v = side === 'b' ? g.blackRating : g.whiteRating;
    return v ? '<span class="rp-rating">R ' + esc(v) + '</span>' : '';
  }
  function replayPlayersHtml(blackName, whiteName, g) {
    const bc = libCnName(blackName, g), wc = libCnName(whiteName, g);
    return '<span class="rp-side"><i class="rp-stone b"></i><b>黑</b>' + esc(blackName || '—') + (bc ? '<span class="rp-cn">' + esc(bc) + '</span>' : '') + libSideRatingHtml(g, 'b') + '</span>' +
      '<span class="rp-vs">对</span>' +
      '<span class="rp-side"><i class="rp-stone w"></i><b>白</b>' + esc(whiteName || '—') + (wc ? '<span class="rp-cn">' + esc(wc) + '</span>' : '') + libSideRatingHtml(g, 'w') + '</span>';
  }
  function libS2T(s) { return String(s || '').replace(/[\u4e00-\u9fff]/g, ch => LIB_T2S[ch] || ch); }
  function libNameHit(name, q, g) {
    const k = String(name || '');
    if (k.toLowerCase().includes(q)) return true;
    // 同时匹配官方中文名（归一化简繁）与手工别名表（覆盖旧译名/音译）
    const native = g ? ((g.black === name ? g.blackCn : '') || (g.white === name ? g.whiteCn : '')) : '';
    if (/[\u4e00-\u9fff]/.test(native) && libS2T(native).toLowerCase().includes(q)) return true;
    let cn = LIB_CN_ALIAS[k] || '';
    // RenjuNet XML 的姓名顺序是「名 姓」，旧库/别名表是「姓 名」，反转后再查一次
    if (!cn) { const p = k.split(/\s+/); if (p.length === 2) cn = LIB_CN_ALIAS[p[1] + ' ' + p[0]] || ''; }
    return libS2T(cn).toLowerCase().includes(q);
  }
  async function initLibrary() {
    const src = $('#lib-source');
    if (renjuLib) { fillLibraryFilters(); applyLibraryFilter(); return; }
    if (src) src.textContent = '正在加载棋谱库…';
    try {
      const res = await fetch('renju-library.json');
      if (!res.ok) throw new Error('HTTP ' + res.status);
      renjuLib = await res.json();
      if (src) src.textContent = 'RenjuNet 公开棋谱 · ' + renjuLib.games.length.toLocaleString() + ' 局 · 更新于 ' + String(renjuLib.fetchedAt || '').slice(0, 10);
      fillLibraryFilters(); bindLibraryEvents(); applyLibraryFilter();
    } catch (e) {
      if (src) src.textContent = '棋谱库加载失败';
      const list = $('#lib-list');
      if (list) list.innerHTML = '<div class="record-empty">棋谱库暂时无法加载：' + esc(e.message || '') + '</div>';
    }
  }
  function fillLibraryFilters() {
    const ruleSel = $('#lib-rule');
    if (ruleSel && !ruleSel.dataset.filled) {
      const rules = {};
      renjuLib.games.forEach(g => { if (g.rule) rules[g.rule] = 1; });
      ruleSel.insertAdjacentHTML('beforeend', Object.keys(rules).sort().map(k => '<option value="' + k + '">' + esc(libRuleName(k)) + '</option>').join(''));
      ruleSel.dataset.filled = '1';
    }
    const yearSel = $('#lib-year');
    if (yearSel && !yearSel.dataset.filled) {
      const years = {};
      renjuLib.games.forEach(g => { if (g.date) years[g.date.slice(0, 4)] = 1; });
      yearSel.insertAdjacentHTML('beforeend', Object.keys(years).sort().reverse().map(y => '<option value="' + y + '">' + y + '</option>').join(''));
      yearSel.dataset.filled = '1';
    }
  }
  function bindLibraryEvents() {
    const wrap = $('.lib-filters');
    if (wrap && !wrap.dataset.bound) {
      wrap.dataset.bound = '1';
      $('#lib-search').onclick = applyLibraryFilter;
      $('#lib-reset').onclick = () => {
        ['lib-q', 'lib-tournament'].forEach(id => { const el = $('#' + id); if (el) el.value = ''; });
        ['lib-rule', 'lib-rating', 'lib-year'].forEach(id => { const el = $('#' + id); if (el) el.value = ''; });
        applyLibraryFilter();
      };
      ['lib-q', 'lib-tournament'].forEach(id => {
        const el = $('#' + id);
        if (el) el.addEventListener('keydown', e => { if (e.key === 'Enter') applyLibraryFilter(); });
      });
    }
    const more = $('#lib-more');
    if (more && !more.dataset.bound) {
      more.dataset.bound = '1';
      more.onclick = () => { renjuLibLimit += 40; renderLibrary(); };
    }
    const list = $('#lib-list');
    if (list && !list.dataset.bound) {
      list.dataset.bound = '1';
      list.addEventListener('click', e => {
        const btn = e.target.closest('[data-lib-id]');
        if (btn) openLibraryGame(btn.dataset.libId);
      });
    }
  }
  function applyLibraryFilter() {
    if (!renjuLib) return;
    const q = libS2T(($('#lib-q').value || '').trim()).toLowerCase();
    const rule = $('#lib-rule').value;
    const rating = parseInt($('#lib-rating').value, 10) || 0;
    const year = $('#lib-year').value;
    const tour = ($('#lib-tournament').value || '').trim().toLowerCase();
    renjuLibFiltered = renjuLib.games.filter(g => {
      if (q && !(libNameHit(g.black, q, g) || libNameHit(g.white, q, g))) return false;
      if (rule && g.rule !== rule) return false;
      if (rating && (g.blackRating || 0) < rating && (g.whiteRating || 0) < rating) return false;
      if (year && !(g.date || '').startsWith(year)) return false;
      if (tour && !String(g.tournamentId || '').includes(tour) && !(g.url || '').toLowerCase().includes(tour)) return false;
      return true;
    });
    renjuLibLimit = 40;
    renderLibrary();
  }
  function renderLibrary() {
    const stat = $('#lib-stat'), list = $('#lib-list'), moreWrap = $('#lib-more-wrap');
    if (!renjuLib) return;
    if (stat) stat.textContent = '找到 ' + renjuLibFiltered.length + ' 局' + (renjuLibFiltered.length > renjuLibLimit ? '（显示前 ' + Math.min(renjuLibLimit, renjuLibFiltered.length) + ' 局）' : '');
    const shown = renjuLibFiltered.slice(0, renjuLibLimit);
    if (!shown.length) {
      if (list) list.innerHTML = '<div class="record-empty">没有符合条件的棋谱，换个筛选试试</div>';
      if (moreWrap) moreWrap.classList.add('hidden');
      return;
    }
    if (list) list.innerHTML = shown.map(g => {
      const rate = libRating(g);
      return '<div class="lib-row">' +
        '<div class="lib-vs">' + libSideHtml(g.black, 'b', g) + '<span class="lib-x">vs</span>' + libSideHtml(g.white, 'w', g) + '</div>' +
        '<div class="lib-meta">' + esc(libRuleName(g.rule)) + ' · ' + esc(libResultText(g)) + ' · ' + libMoveCount(g.code) + ' 手' + (g.opening ? ' · 开局 ' + esc(String(g.opening).toUpperCase()) : '') + '</div>' +
        '<div class="lib-sub">' + (rate ? esc(rate) + ' · ' : '') + (g.date ? esc(g.date) : '') + (g.tournamentName ? ' · ' + esc(g.tournamentName) : (g.tournamentId ? ' · 赛事 #' + esc(g.tournamentId) : '')) + '</div>' +
        '<button class="lib-view" data-lib-id="' + esc(g.id) + '">复盘分析</button>' +
        '</div>';
    }).join('');
    if (moreWrap) moreWrap.classList.toggle('hidden', renjuLibFiltered.length <= renjuLibLimit);
  }
  function openLibraryGame(id) {
    if (!renjuLib) return;
    const g = renjuLib.games.find(x => x.id === id);
    if (!g) return;
    const code = String(g.code || '').toUpperCase();
    const parsed = parseInsightMoves(code);
    if (parsed.error || !parsed.moves) { toast('棋谱解析失败：' + (parsed.error || '空棋谱')); return; }
    const fake = {
      detail: { movesCode: code, winLine: [], libGame: g },
      rule: G.RULE_MAP[g.rule] ? g.rule : 'rif',
      result: 'draw', moves: parsed.moves.length, opponent: g.white || ''
    };
    openRecordReplay(fake);
  }

  async function loadRecords() {
    if ($('#view-records').classList.contains('hidden')) return;
    if (recordsTab === 'local') { renderRecords(); return; }
    renderRecords();
    if (!authUser) return;
    const { data, error } = await cloud.database.rpc('wzq_list_records', { p_token: authUser.token });
    if (error) { toast('战绩加载失败'); if (error.message) console.warn('[records]', error.message); return; }
    if (data && !data.ok) { authUser = null; localStorage.removeItem('qj_auth'); updateAuthUI(); renderRecords(); toast('登录已失效，请重新登录'); return; }
    if (recordsTab === 'online') renderRecords((data && data.records) || []);
  }
  async function saveMatchRecord() {
    // 联机战绩存云端；本地战绩在 saveLocalRecord 中仅存本设备。
    if (mode !== 'room') return;
    if (!authUser || !game || game.status !== 'finished') return;
    let myColor, opponent;
    if (mode === 'room') {
      if (mySeat === null) return;
      myColor = G.colorBySeat(game, mySeat);
      const otherSeat = G.seatByColor(game, G.other(myColor));
      opponent = room.members[otherSeat] ? room.members[otherSeat].name : '对手';
    } else { myColor = B; opponent = '本地白方'; }
    const key = [room ? room.code : 'local', game.startedAt || '', game.rule, game.moves.length, game.winner, myColor].join('|');
    if (key === lastRecordKey) return;
    if (key === recordPendingKey) return; // 同一局正在保存，避免并发重复写入
    recordPendingKey = key;
    const result = game.winner === 3 ? 'draw' : (game.winner === myColor ? 'win' : 'lose');
    try {
      const { data, error } = await cloud.database.rpc('wzq_add_record', {
        p_token: authUser.token,
        p_rule: game.rule,
        p_opponent: opponent,
        p_my_color: myColor,
        p_result: result,
        p_moves: game.moves.length,
        p_room_code: room ? room.code : null,
        p_detail: {
          winner: game.winner, winLine: game.winLine || [],
          movesCode: game.moves.map(m => G.coord(m.x, m.y)).join('')
        }
      });
      if (error) {
        const n = recordRetries[key] || 0;
        if (n < 2) {
          recordRetries[key] = n + 1;
          toast('战绩保存失败，正在重试…');
          setTimeout(() => { recordPendingKey = ''; saveMatchRecord(); }, 2500 * (n + 1));
        } else {
          lastRecordKey = key; // 放弃自动重试，避免反复提示；不阻断对局体验
          toast('战绩保存失败，请稍后在战绩页刷新重试');
        }
        if (error.message) console.warn('[records]', error.message);
        return;
      }
      if (data && !data.ok) { toast('登录已失效，请重新登录'); return; }
      lastRecordKey = key;
      delete recordRetries[key];
      toast('本局战绩已保存');
    } finally {
      // 失败时清掉在途标记，下一次 updateGameUI/轮询会自然重试。
      if (recordPendingKey === key) recordPendingKey = '';
    }
  }
  async function cloudFetch(code) {
    const { data, error } = await cloud.database.from('rooms').select('state, rev').eq('code', code).maybeSingle();
    if (error) throw error;
    return parseRoomRow(data);
  }
  async function cloudEnsure(code) {
    let got = await cloudFetch(code);
    if (got) return got;
    const state = newRoomState(code);
    const { data, error } = await cloud.database.from('rooms').insert({ code, rev: 1, state }).select('state, rev');
    if (error) {
      if (error.code === '23505') {
        got = await cloudFetch(code);
        if (got) return got;
      }
      throw error;
    }
    return { state, rev: 1 };
  }
  // 乐观锁写入：先取最新版本，在本地副本上执行修改，再按 rev 条件更新
  async function cloudSave(mutator) {
    if (!room || !cloudReady) return false;
    for (let i = 0; i < 6; i++) {
      let fresh;
      try { fresh = await cloudFetch(room.code); } catch (e) { cloudFail(e); return false; }
      if (!fresh) {
        try { await cloudEnsure(room.code); } catch (e) { cloudFail(e); return false; }
        continue;
      }
      const next = JSON.parse(JSON.stringify(fresh.state));
      // 任何写操作都顺带刷新自己的在线时间，避免额外写请求。
      const ownSeat = mySeatInRoom();
      if (ownSeat !== null && next.members[ownSeat]) next.members[ownSeat].lastSeen = Date.now();
      if (mutator(next) === false) { room = next; roomRev = fresh.rev; return false; }
      const rev = fresh.rev + 1;
      const { data, error } = await cloud.database.from('rooms')
        .update({ state: next, rev, updated_at: new Date().toISOString() })
        .eq('code', room.code).eq('rev', fresh.rev).select('rev');
      if (!error && data && data.length) {
        room = next; roomRev = rev; mySeat = mySeatInRoom(); return true;
      }
    }
    toast('同步冲突，请稍后重试'); return false;
  }
  function saveRoom(mutator) { return cloudSave(mutator || (() => true)); }
  function moveKey(s) { return s && s.lastMove ? s.moves.length + ':' + s.lastMove.x + ',' + s.lastMove.y : ''; }
  function startPolling() {
    if (pollHandle) clearInterval(pollHandle);
    pollHandle = setInterval(pollRoom, 1200);
  }
  async function pollRoom() {
    if (!room || !cloudReady || document.hidden) return;
    try {
      const got = await cloudFetch(room.code);
      if (!got || got.rev === roomRev) return;
      const beforeMoves = room.game ? room.game.moves.length : 0;
      const beforeMembers = JSON.stringify(room.members);
      room = got.state; roomRev = got.rev; history = room.history || [];
      const membersChanged = JSON.stringify(room.members) !== beforeMembers;
      if (mode === 'room' && !$('#view-game').classList.contains('hidden')) {
        if (room.game) {
          const changed = JSON.stringify(game) !== JSON.stringify(room.game);
          // 本地计时比云端同步更实时：用当前行棋方的本地读数覆盖云端快照，避免时钟回跳
          let keepColor = null, keepClock = null, keepMove = null;
          if (game && game.timerEnabled && game.status === 'playing') {
            keepColor = G.colorBySeat(game, actorOf(game));
            keepClock = game.clocks[keepColor];
            keepMove = game.moveClocks ? game.moveClocks[keepColor] : null;
          }
          game = room.game;
          if (keepColor !== null && game.timerEnabled) {
            game.clocks[keepColor] = keepClock;
            if (keepMove !== null && game.moveClocks) game.moveClocks[keepColor] = keepMove;
          }
          if (changed) {
            const k = moveKey(game);
            if (game.moves.length > beforeMoves && k !== lastPlayedKey) playStone(game.lastMove && game.lastMove.color);
            lastPlayedKey = k;
            $('#board-overlay').classList.add('hidden');
          }
          if (changed) updateGameUI();
          else if (membersChanged) renderPresenceOnly();
        }
      }
      if (!$('#view-room').classList.contains('hidden')) renderRoom();
    } catch (e) { /* 轮询失败静默，下次重试 */ }
  }
  async function enterRoom(code) {
    code = code.toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 8) || code;
    if (!cloudReady) { toast('云服务未就绪，暂无法联机'); return; }
    let got;
    try { got = await cloudEnsure(code); } catch (e) { cloudFail(e); return; }
    room = got.state; roomRev = got.rev; history = room.history || [];
    mySeat = mySeatInRoom();
    mode = 'room'; game = null;
    $('#board-overlay').classList.add('hidden');
    renderRoom(); startPolling();
  }
  function mySeatInRoom() {
    if (!room) return null;
    for (const s of [0, 1]) if (room.members[s] && room.members[s].id === clientId) return s;
    return null;
  }

  /* 在线状态：每个客户端顺带写 lastSeen，超过 15 秒未更新视为离线 */
  const PRESENCE_TTL = 45000;
  function memberOnline(m) {
    if (!m) return false;
    if (!m.lastSeen) return true; // 兼容旧房间，没有心跳字段时先按在线显示
    return Date.now() - m.lastSeen < PRESENCE_TTL;
  }
  function presenceLabel(m) {
    if (!m) return '空位';
    return memberOnline(m) ? '在线' : '离线';
  }
  function heartbeat(force) {
    if (!room || !cloudReady) return;
    if ($('#view-room').classList.contains('hidden') && $('#view-game').classList.contains('hidden')) return;
    const s = mySeatInRoom();
    if (s === null) return;
    const last = room.members[s] && room.members[s].lastSeen || 0;
    if (!force && Date.now() - last < 5000) return;
    saveRoom(() => true).catch(() => {});
  }
  function refreshPresenceUI() {
    if (!room) return;
    if (!$('#view-room').classList.contains('hidden')) renderRoom();
    else if (!$('#view-game').classList.contains('hidden') && game) renderPresenceOnly();
  }
  function renderRoom() {
    if (!room) return;
    mySeat = mySeatInRoom();
    const active = !!(room.game && room.game.status === 'playing');
    const finished = !!(room.game && room.game.status === 'finished');
    $('#room-code-display').textContent = room.code;
    $('#room-member-count').textContent = [0, 1].filter(s => memberOnline(room.members[s])).length;
    [0, 1].forEach(s => {
      const card = $('#seat-' + s), m = room.members[s];
      const online = memberOnline(m);
      card.classList.toggle('occupied', !!m); card.classList.toggle('mine', mySeat === s);
      card.classList.toggle('offline', !!m && !online);
      card.querySelector('.seat-avatar').textContent = m ? (m.name || '玩').slice(0, 1) : String(s + 1);
      card.querySelector('.seat-info b').textContent = m ? m.name : '玩家 ' + (s + 1);
      card.querySelector('.seat-info span').textContent = m
        ? (s === 0 ? '房主 · 先手' : '已入座') + (mySeat === s ? '（我）' : '') + ' · ' + (online ? '在线' : '离线')
        : '等待加入';
      const btn = card.querySelector('.seat-btn');
      btn.textContent = mySeat === s ? '改名' : (m ? '座位已满' : '加入');
      btn.disabled = !!m && mySeat !== s;
    });
    if (mySeat === null) $('#room-status').textContent = '选择座位加入游戏，也可仅观战';
    else if (active) $('#room-status').textContent = '对局进行中 · ' + (mySeat === 0 ? '你是房主' : '你已入座');
    else if (finished) $('#room-status').textContent = '上一局已结束 · 可改规则后开下一局';
    else $('#room-status').textContent = '已入座，等待双方准备';
    $('#my-identity').textContent = mySeat === null ? '当前身份：观战者' : '当前身份：' + room.members[mySeat].name + ' · ' + (mySeat === 0 ? '房主 / 先手' : '后手');
    const both = !!(room.members[0] && room.members[1]);
    const canStart = both && mySeat === 0 && !active;
    $('#room-start').disabled = !canStart;
    $('#room-start').textContent = finished ? '开始下一局' : '开始游戏';
    $('#room-shuffle').disabled = !canStart;
    $('#room-shuffle').textContent = finished ? '打乱再开' : '打乱座位并开始';
    $('#room-continue').hidden = !room.game;
    $('#room-continue').textContent = finished ? '查看上一局' : '观战 / 继续对局';
    $('#room-leave').hidden = mySeat === null;

    // 对局进行时锁定配置，避免中途换规则导致双方理解不一致；结束后解锁下一局配置。
    const cfgLocked = active || mySeat !== 0;
    $$('.rule-opt').forEach(b => { b.disabled = cfgLocked; b.classList.toggle('active', b.dataset.rule === (room.config || DEFAULT_CONFIG).rule); });
    const tsw = $('#room-timer-switch'); tsw.disabled = cfgLocked;
    $$('#time-mode-row button').forEach(b => b.disabled = cfgLocked);
    $$('#game-time-quick button').forEach(b => b.disabled = cfgLocked);
    $$('#move-time-quick button').forEach(b => b.disabled = cfgLocked);
    $$('#increment-time-quick button').forEach(b => b.disabled = cfgLocked);
    ['#game-minutes', '#move-minutes', '#increment-sec'].forEach(id => { $(id).disabled = cfgLocked; });
    $('#room-config-role').textContent = mySeat === 0 ? '房主可修改' : '仅房主可修改';
    $('#room-config-hint').textContent = active
      ? '对局进行中，规则与计时已锁定；本局结束后可修改并开下一局。'
      : (finished ? '上一局已结束：在此修改规则/计时，再点「开始下一局」。' : '房主可修改本局规则与计时；双方入座后开始。');

    const cfg = room.config || DEFAULT_CONFIG;
    tsw.classList.toggle('on', !!cfg.timerEnabled); tsw.setAttribute('aria-checked', String(!!cfg.timerEnabled));
    $('#timer-options').classList.toggle('hidden', !cfg.timerEnabled);
    const mode = cfg.timeMode === 'increment' ? 'increment' : 'cumulative';
    $$('#time-mode-row button').forEach(b => b.classList.toggle('active', b.dataset.mode === mode));
    $('#cumulative-options').classList.toggle('hidden', mode !== 'cumulative');
    $('#increment-options').classList.toggle('hidden', mode !== 'increment');
    const gm = Number(cfg.gameMinutes) > 0 ? Number(cfg.gameMinutes) : 10;
    let mm;
    if (cfg.moveMinutes === 0 || cfg.moveMinutes === '0') mm = 0;
    else if (Number(cfg.moveMinutes) > 0) mm = Number(cfg.moveMinutes);
    else mm = Number(cfg.timerSeconds) > 0 ? Number(cfg.timerSeconds) / 60 : 2;
    const inc = Number(cfg.incrementSec) > 0 ? Number(cfg.incrementSec) : 5;
    if (document.activeElement !== $('#game-minutes')) $('#game-minutes').value = gm;
    if (document.activeElement !== $('#move-minutes')) $('#move-minutes').value = mm;
    if (document.activeElement !== $('#increment-sec')) $('#increment-sec').value = inc;
    $$('#game-time-quick button').forEach(b => b.classList.toggle('active', Number(b.dataset.min) === gm));
    $$('#move-time-quick button').forEach(b => b.classList.toggle('active', Number(b.dataset.min) === mm));
    $$('#increment-time-quick button').forEach(b => b.classList.toggle('active', Number(b.dataset.sec) === inc));
    $('#time-hint').textContent = mode === 'increment'
      ? '加秒制：每方基础时间独立倒计时，每走一步系统自动把加秒补回该方时钟；无步时限制，基础时间用完即判负。'
      : '包干制：轮到谁走谁计时，局时累计、步时每步刷新，任一用完即判负；步时可选「无限」只计局时。';
    $('#game-time-label').textContent = mode === 'increment' ? '每方基础时间' : '每方总时间';
    $$('.rule-opt').forEach(b => b.classList.toggle('active', b.dataset.rule === cfg.rule));
  }
  function renderRoomOptions() {
    const html = g => G.RULES.filter(r => r.group === g).map(r => '<button class="rule-opt" data-rule="' + r.key + '">' + r.name + '</button>').join('');
    $('#room-rules-free').innerHTML = html('free'); $('#room-rules-renju').innerHTML = html('renju');
    $$('.rule-opt').forEach(b => b.onclick = async () => {
      if (!room || mySeat !== 0) { toast('仅房主可修改本局配置'); return; }
      if (room.game && room.game.status === 'playing') { toast('对局进行中，规则已锁定；结束后可修改'); renderRoom(); return; }
      const rule = b.dataset.rule;
      if ((room.config || DEFAULT_CONFIG).rule === rule) return;
      $$('.rule-opt').forEach(x => x.classList.toggle('active', x.dataset.rule === rule));
      playTap();
      const ok = await saveRoom(draft => { draft.config.rule = rule; });
      if (!ok) toast('规则修改失败，请重试');
      renderRoom();
    });
  }
  // 对局页使用独立 hash（#/game/room/CODE），这样左上角和底部返回键
  // 指向的 #/room/CODE 与当前地址不同，hashchange 才会真正触发。
  async function openRoomGame(code) {
    code = code.toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 8) || code;
    if (!cloudReady) { toast('云服务未就绪，暂无法联机'); location.replace('#/room/' + code); return; }
    if (!room || room.code !== code) {
      try {
        const got = await cloudEnsure(code);
        room = got.state; roomRev = got.rev; history = room.history || [];
        mySeat = mySeatInRoom();
      } catch (e) { cloudFail(e); return; }
    }
    // 从首页/其他页返回对局时轮询可能已被停掉，这里无条件恢复。
    startPolling();
    if (!room.game) { toast('本房间还没有开始对局'); location.replace('#/room/' + code); return; }
    enterGameView();
  }
  function enterGameView() {
    mode = 'room'; game = room.game; history = room.history || []; pendingCandidates = [];
    lastPlayedKey = moveKey(game);
    $('#game-subtitle').textContent = '房间 ' + room.code;
    $('#game-back').href = '#/room/' + room.code;
    $('#board-overlay').classList.add('hidden');
    showView('game'); updateGameUI(); startTimer();
  }
  async function startRoomGame(shuffle) {
    if (!room || mySeat !== 0) return;
    const cfg = room.config;
    const nextGame = G.createState(cfg.rule, Object.assign({ firstSeat: 0, secondSeat: 1, timerEnabled: cfg.timerEnabled }, gameTimeOpts(cfg)));
    nextGame.startedAt = Date.now();
    const ok = await saveRoom(draft => {
      if (shuffle && Math.random() < .5) { const m = draft.members[0]; draft.members[0] = draft.members[1]; draft.members[1] = m; }
      draft.game = nextGame; draft.history = []; draft.pendingUndo = null;
    });
    if (!ok) return;
    history = []; lastRecordKey = '';
    window.history.replaceState(null, '', location.pathname + location.search + '#/game/room/' + room.code);
    enterGameView();
    toast('对局开始，黑方先行');
  }

  /* ---------------- 对局控制 ---------------- */
  function actorOf(s) {
    const step = G.currentStep(s);
    if (!step) return G.seatByColor(s, s.turn);
    if (step.t === 'move') return step.actorByRole ? (step.actorByRole === 'first' ? s.firstSeat : s.secondSeat) : G.seatByColor(s, step.color);
    return G.stepChooser(s, step);
  }
  function myActor() { return mode === 'local' ? actorOf(game) : mySeat; }
  function canAct() { return game && game.status === 'playing' && (mode === 'local' || mySeat === actorOf(game)); }
  function colorName(c) { return c === B ? '黑方' : '白方'; }
  function memberName(seat) {
    if (mode === 'local') return colorName(seat === 0 ? B : W);
    return room && room.members[seat] ? room.members[seat].name : (seat === 0 ? '玩家 1' : '玩家 2');
  }

  function statusText(s) {
    if (s.status === 'finished') {
      if (s.winner === 3) return '和棋 · 棋盘已满';
      if (s.endReason) return colorName(s.winner) + '胜 · ' + colorName(G.other(s.winner)) + s.endReason;
      return colorName(s.winner) + '胜 · 五子连珠';
    }
    const step = G.currentStep(s);
    if (step) {
      const chooser = mode === 'local' ? actorOf(s) : G.stepChooser(s, step);
      const who = step.t === 'move' ? colorName(step.color) : (chooser === null ? '' : memberName(chooser));
      return (who ? who + '：' : '') + step.label;
    }
    const seat = G.seatByColor(s, s.turn);
    return colorName(s.turn) + '落子 · ' + memberName(seat);
  }

  function updateGameUI() {
    if (!game) return;
    const r = G.RULE_MAP[game.rule];
    $('#game-rule-badge').textContent = r.name;
    const sel = $('#local-rule-select');
    sel.classList.toggle('hidden', mode !== 'local');
    if (mode === 'local' && sel.value !== game.rule) sel.value = game.rule;
    const actorSeat = actorOf(game), actorColor = G.colorBySeat(game, actorSeat);
    let st = statusText(game);
    if (mode === 'room' && game.status === 'playing' && !memberOnline(room && room.members[actorSeat])) st += ' · 对方离线，等待重连';
    $('#board-status').textContent = st;
    const spectator = mode === 'room' && mySeat === null;
    ['#btn-undo', '#btn-resign', '#btn-restart'].forEach(id => { const el = $(id); if (el) el.disabled = spectator; });
    [B, W].forEach(c => {
      const card = $(c === B ? '#player-top' : '#player-white');
      if (!card) return;
      const seat = G.seatByColor(game, c);
      const member = mode === 'room' && room ? room.members[seat] : null;
      const online = mode !== 'room' || memberOnline(member);
      card.classList.toggle('active', game.status === 'playing' && actorColor === c);
      card.classList.toggle('offline', !online);
      card.querySelector('.player-name').innerHTML = (c === B ? '黑方' : '白方') + ' <span class="turn-pill">' + (mode === 'room' ? memberName(seat) : '思考中') + '</span>';
      card.querySelector('.player-sub').textContent = (c === B ? '先手' : '后手') + ' · ' + (mode === 'room' ? (seat === 0 ? '玩家 1' : '玩家 2') + ' · ' + presenceLabel(member) : (c === B ? 'BLACK' : 'WHITE'));
      const total = game.gameSeconds || 600, left = game.clocks[c] || 0;
      card.querySelector('.clock-time').textContent = game.timerEnabled ? fmtTime(left) : '--:--';
      const mvEl = card.querySelector('.clock-move');
      if (mvEl) mvEl.textContent = clockSubText(game, c);
      card.querySelector('.progress').style.strokeDashoffset = String(106.8 * (1 - Math.max(0, Math.min(1, left / total))));
    });
    renderAction(); renderMoves(); redraw();
    if (game.status === 'finished') showResult();
  }

  // 仅刷新在线标记，不重建操作区，避免每隔几秒把用户正在输入的内容冲掉。
  function renderPresenceOnly() {
    if (!game) return;
    const actorSeat = actorOf(game);
    let st = statusText(game);
    if (mode === 'room' && game.status === 'playing' && !memberOnline(room && room.members[actorSeat])) st += ' · 对方离线，等待重连';
    $('#board-status').textContent = st;
    [B, W].forEach(c => {
      const card = $(c === B ? '#player-top' : '#player-white');
      if (!card) return;
      const seat = G.seatByColor(game, c);
      const member = mode === 'room' && room ? room.members[seat] : null;
      const online = mode !== 'room' || memberOnline(member);
      card.classList.toggle('offline', !online);
      card.querySelector('.player-sub').textContent = (c === B ? '先手' : '后手') + ' · ' +
        (mode === 'room' ? (seat === 0 ? '玩家 1' : '玩家 2') + ' · ' + presenceLabel(member) : (c === B ? 'BLACK' : 'WHITE'));
    });
  }

  function renderAction() {
    const box = $('#action-body'), title = $('#action-title'), desc = $('#action-desc');
    box.innerHTML = ''; title.textContent = '准备落子'; desc.textContent = '当前轮到 ' + colorName(game.turn);
    if (game.status === 'finished') { title.textContent = '对局结束'; desc.textContent = statusText(game); return; }
    if (mode === 'room' && room.pendingUndo) {
      if (room.pendingUndo.by === mySeat) {
        title.textContent = '悔棋请求'; desc.textContent = '已向对方发送悔棋请求，等待回应…';
        // 对方可能已离线，必须允许请求方撤回，否则操作区永久卡死。
        box.innerHTML = '<button class="btn btn-secondary" id="undo-cancel">撤回请求</button>';
        $('#undo-cancel').onclick = async () => {
          const ok = await saveRoom(draft => { if (draft.pendingUndo && draft.pendingUndo.by === mySeat) draft.pendingUndo = null; });
          if (ok) { toast('已撤回悔棋请求'); playTap(); }
          else toast('撤回失败，请重试');
          updateGameUI();
        };
        return;
      } else if (mySeat !== null) {
        title.textContent = '对方请求悔棋'; desc.textContent = '是否撤回上一手棋？';
        box.innerHTML = '<button class="btn btn-primary" id="undo-agree">同意悔棋</button><button class="btn btn-secondary" id="undo-deny">拒绝</button>';
        $('#undo-agree').onclick = () => { doUndo(true); playTap(); };
        $('#undo-deny').onclick = async () => {
          const ok = await saveRoom(draft => { draft.pendingUndo = null; });
          toast(ok ? '已拒绝悔棋' : '操作失败，请重试');
          updateGameUI();
        };
        return;
      } else {
        // 观战者无权同意或拒绝，只展示状态，避免替对局玩家做决定。
        title.textContent = '悔棋请求中'; desc.textContent = '对方正在请求悔棋，等待对局玩家回应…';
        return;
      }
    }
    const step = G.currentStep(game);
    if (!step) {
      title.textContent = '轮到 ' + colorName(game.turn);
      desc.textContent = mode === 'local' ? '双方共用同一棋盘，请在棋盘上落子。'
        : (canAct() ? '请在棋盘上落子。' : (memberOnline(room && room.members[actorSeat]) ? '等待对方落子…' : '对方当前离线，可稍等或返回房间。'));
      return;
    }
    title.textContent = step.label;
    desc.textContent = mode === 'local' ? '按规则完成当前步骤'
      : (canAct() ? '由你完成当前步骤' : (memberOnline(room && room.members[actorSeat]) ? '等待对方操作…' : '对方当前离线，可稍等或返回房间。'));
    const actorSeat = actorOf(game);
    if (mode === 'room' && mySeat !== actorSeat) { desc.textContent = '等待 ' + (actorSeat !== null ? memberName(actorSeat) : '对方') + ' 操作…'; return; }

    if (step.t === 'swap') {
      box.innerHTML = '<button class="btn btn-secondary" id="act-no">不交换，继续对局</button><button class="btn btn-primary" id="act-yes">交换黑白</button>';
      $('#act-no').onclick = () => applyDecision({ swap: false }); $('#act-yes').onclick = () => applyDecision({ swap: true });
    } else if (step.t === 'chooseColor') {
      box.innerHTML = '<button class="btn btn-secondary" id="act-white">执白</button><button class="btn btn-primary" id="act-black">执黑</button>';
      $('#act-black').onclick = () => applyDecision({ color: B }); $('#act-white').onclick = () => applyDecision({ color: W });
    } else if (step.t === 'chooseOption') {
      const labels = { takeBlack: '执黑（对方落白 4）', takeWhite: '执白（我落白 4）', placeTwo: '摆白 4 黑 5，由先手选色' };
      box.innerHTML = step.options.map((o, i) => '<button class="btn ' + (i === 1 ? 'btn-primary' : 'btn-secondary') + '" data-opt="' + o + '">' + labels[o] + '</button>').join('');
      $$('#action-body [data-opt]').forEach(b => b.onclick = () => applyDecision({ option: b.dataset.opt }));
    } else if (step.t === 'number') {
      const count = step.count === 'n' ? game.n : step.count;
      box.innerHTML = '<input type="number" id="act-number" min="' + step.min + '" max="' + step.max + '" placeholder="输入 ' + step.min + '–' + step.max + '"><button class="btn btn-primary" id="act-number-ok">确定' + (count ? '' : '') + '</button>';
      $('#act-number-ok').onclick = () => applyDecision({ value: $('#act-number').value });
    } else if (step.t === 'candidates') {
      const count = step.count === 'n' ? game.n : step.count;
      box.innerHTML = '<p style="font-size:11px;color:#8c8b84;margin:0 0 6px">在棋盘上依次点击 ' + count + ' 个候选点（不可对称等价、不可为禁手）</p>' +
        '<div class="opt-row">' + pendingCandidates.map((p, i) => '<button class="active">' + (i + 1) + '. ' + G.coord(p.x, p.y) + '</button>').join('') + '</div>' +
        '<button class="btn btn-primary" id="act-cands" ' + (pendingCandidates.length === count ? '' : 'disabled') + '>确认候选点</button>' +
        '<button class="btn btn-secondary" id="act-clear">清空重选</button>';
      $('#act-cands').onclick = () => applyDecision({ points: pendingCandidates.slice() });
      $('#act-clear').onclick = () => { pendingCandidates = []; updateGameUI(); };
    } else if (step.t === 'pick') {
      box.innerHTML = '<p style="font-size:12px;line-height:1.6;margin:0">棋盘上带编号的空心圈是可选点（共 ' + game.candidates.length + ' 个），直接点击对应位置即可选定。</p>';
    } else if (step.t === 'branch') {
      box.innerHTML = '<button class="btn btn-secondary" id="act-yama">山口 10（10 打）</button><button class="btn btn-primary" id="act-tara">塔拉（继续交换）</button>';
      $('#act-yama').onclick = () => applyDecision({ option: 'yamaguchi' }); $('#act-tara').onclick = () => applyDecision({ option: 'tarala' });
    } else if (step.t === 'move') {
      desc.textContent += ' · 落点限制：' + G.areaName(step.area);
    }
  }

  function renderMoves() {
    $('#move-count').textContent = game.moves.length + ' 手';
    const list = $('#move-list');
    if (!game.moves.length) { list.innerHTML = '<div class="move-empty">落子后显示棋谱</div>'; }
    else list.innerHTML = game.moves.map(m => '<div class="move-item"><span class="mn">' + m.n + '.</span><span class="mstone ' + (m.color === B ? 'b' : 'w') + '"></span><span class="mcoord">' + G.coord(m.x, m.y) + '</span></div>').join('');
    list.scrollTop = list.scrollHeight;
    const forbidden = ['forbidden', 'rif', 'yamaguchi', 'sosof8', 'taraguchi10'].includes(game.rule);
    $('#forbidden-hint').textContent = forbidden ? '黑方禁手：三三 / 四四 / 长连' : '';
  }

  function showResult() {
    if (mode === 'local') saveLocalRecord(); else saveMatchRecord();
    const overlay = $('#board-overlay');
    if (!overlay.classList.contains('hidden')) return;
    const win = game.winner === 3 ? '和棋' : colorName(game.winner) + '胜';
    $('#overlay-title').textContent = win;
    $('#overlay-desc').textContent = game.winner === 3 ? '棋盘已满，握手言和'
      : (game.endReason ? colorName(G.other(game.winner)) + game.endReason + '，' + colorName(game.winner) + '获胜 · 共 ' + game.moves.length + ' 手'
        : '五子连珠，胜局已定 · 共 ' + game.moves.length + ' 手');
    const host = mode !== 'room' || mySeat === 0;
    const spectator = mode === 'room' && mySeat === null;
    $('#overlay-again').textContent = mode === 'room' ? '沿用规则再来' : '再来一局';
    $('#overlay-again').disabled = !host;
    $('#overlay-change').classList.toggle('hidden', mode !== 'room');
    $('#overlay-change').disabled = !host;
    // 非房主/观战者不能重开，明确告诉他们在等谁，而不是面对一堆灰按钮。
    $('#overlay-desc').textContent += spectator
      ? ' · 你正在观战，等待房主开下一局'
      : (mode === 'room' && !host ? ' · 等待房主开下一局' : '');
    overlay.querySelector('.overlay-mark').textContent = game.winner === 3 ? '½' : (game.winner === B ? '●' : '○');
    overlay.classList.remove('hidden');
    overlay.querySelector('.overlay-mark').style.color = game.winner === W ? '#9a9a9a' : '#1e2226';
    playChime();
  }

  function pushHistory() { history.push(G.clone(game)); if (history.length > 300) history.shift(); }
  function applyState(s, sound) {
    game = s; pendingCandidates = [];
    if (mode === 'room') {
      lastPlayedKey = moveKey(s);
      saveRoom(draft => { draft.game = s; draft.history = history; });
    }
    updateGameUI();
    if (sound) playStone(s.lastMove && s.lastMove.color);
  }
  function handleBoardClick(x, y) {
    if (!game || game.status === 'finished') return;
    if (!canAct()) { toast(mode === 'room' ? '等待对方操作' : '当前步骤不可落子'); return; }
    const step = G.currentStep(game);
    if (step && step.t === 'candidates') {
      const count = step.count === 'n' ? game.n : step.count;
      if (pendingCandidates.some(p => p.x === x && p.y === y)) return;
      if (pendingCandidates.length >= count) { toast('已选满 ' + count + ' 个候选点'); return; }
      if (at(game.board, x, y) !== G.E) { toast('候选点必须是空位'); return; }
      pendingCandidates.push({ x, y }); playTap(); updateGameUI(); return;
    }
    const res = G.playMove(game, x, y, myActor());
    if (!res.ok) { toast(res.reason); return; }
    pushHistory(); applyState(res.state, true);
  }
  function applyDecision(payload) {
    const res = G.decide(game, myActor(), payload);
    if (!res.ok) { toast(res.reason); return; }
    pushHistory(); applyState(res.state, false); playTap();
  }
  async function doUndo(agreed) {
    if (!history.length) { toast('没有可悔的棋'); return; }
    if (mode === 'room') {
      if (mySeat === null) { toast('观战者不能悔棋'); return; }
      if (!agreed) {
        const ok = await saveRoom(draft => { draft.pendingUndo = { by: mySeat }; });
        toast(ok ? '已发送悔棋请求' : '发送失败，请重试');
        if (ok) updateGameUI();
        return;
      }
      // 同意方必须是收到请求的一方，且请求确实存在，避免观战者或 stale 状态替人同意。
      if (!room.pendingUndo || room.pendingUndo.by === null || room.pendingUndo.by === mySeat) {
        toast('没有待你处理的悔棋请求'); updateGameUI(); return;
      }
    }
    game = history.pop(); pendingCandidates = [];
    if (mode === 'room') {
      lastPlayedKey = moveKey(game);
      saveRoom(draft => { draft.game = game; draft.history = history; draft.pendingUndo = null; });
    }
    $('#board-overlay').classList.add('hidden');
    updateGameUI(); toast('已悔棋');
  }
  function resign() {
    if (!game || game.status !== 'playing') return;
    if (mode === 'room' && mySeat === null) { toast('观战者不能认输'); return; }
    const seat = myActor();
    const c = G.colorBySeat(game, seat);
    game = G.clone(game); game.status = 'finished'; game.winner = G.other(c); game.winLine = []; game.endReason = '认输';
    if (mode === 'room') saveRoom(draft => { draft.game = game; draft.pendingUndo = null; });
    updateGameUI(); toast(colorName(c) + '认输');
  }
  function restart() {
    if (!game) return;
    if (mode === 'room') {
      if (mySeat !== 0) { toast('仅房主可以重开，请等待房主操作'); return; }
      if (!room.members[0] || !room.members[1]) { toast('需要双方都在座位上才能重开'); return; }
    }
    const cfg = mode === 'room' ? room.config : { rule: game.rule, timerEnabled: false };
    game = G.createState(cfg.rule, Object.assign({ firstSeat: 0, secondSeat: 1, timerEnabled: cfg.timerEnabled }, gameTimeOpts(cfg)));
    game.startedAt = Date.now();
    history = []; pendingCandidates = []; lastRecordKey = '';
    if (mode === 'room') {
      lastPlayedKey = '';
      saveRoom(draft => { draft.game = game; draft.history = []; draft.pendingUndo = null; });
    }
    $('#board-overlay').classList.add('hidden'); updateGameUI(); startTimer(); toast('新局开始');
  }
  function startTimer() {
    if (timerHandle) clearInterval(timerHandle);
    let lastSync = 0;
    timerHandle = setInterval(() => {
      if (!game || game.status !== 'playing' || !game.timerEnabled) return;
      // 离开对局页或切到后台就不要继续扣时间，避免回到房间时时钟已被偷走。
      if ($('#view-game').classList.contains('hidden') || !$('#modal').classList.contains('hidden') || document.hidden) return;
      const actor = actorOf(game);
      const c = G.colorBySeat(game, actor);
      game.clocks[c] = Math.max(0, game.clocks[c] - .25);
      if (game.moveClocks) game.moveClocks[c] = Math.max(0, game.moveClocks[c] - .25);
      const card = $(c === B ? '#player-top' : '#player-white');
      if (card) {
        card.querySelector('.clock-time').textContent = fmtTime(game.clocks[c]);
        const mvEl = card.querySelector('.clock-move');
        if (mvEl) mvEl.textContent = clockSubText(game, c);
        const ratio = Math.max(0, Math.min(1, game.clocks[c] / (game.gameSeconds || 600)));
        card.querySelector('.progress').style.strokeDashoffset = String(106.8 * (1 - ratio));
      }
      // 每 2 秒把时钟同步到云端：只有当前行棋方写，避免双方同时写同一份时钟互相覆盖。
      // 行棋方离线时由另一方接管写入，保证计时不会因离线而停摆。
      if (mode === 'room' && Date.now() - lastSync >= 2000) {
        const actorOnline = memberOnline(room && room.members[actor]);
        const iAmActor = mySeat === actor;
        const takeOver = !actorOnline && mySeat !== null;
        if (iAmActor || takeOver) {
          lastSync = Date.now();
          const clocks = JSON.parse(JSON.stringify(game.clocks));
          const moveClocks = game.moveClocks ? JSON.parse(JSON.stringify(game.moveClocks)) : null;
          saveRoom(draft => {
            if (!draft.game) return false;
            draft.game.clocks = clocks;
            draft.game.moveClocks = moveClocks;
          });
        }
      }
      if (game.clocks[c] <= 0 || (game.moveClocks && game.moveClocks[c] <= 0)) {
        const reason = game.clocks[c] <= 0 ? '局时' : '步时';
        game = G.clone(game); game.status = 'finished'; game.winner = G.other(c); game.winLine = []; game.endReason = reason + '超时';
        if (mode === 'room') saveRoom(draft => { draft.game = game; draft.pendingUndo = null; });
        showResult(); toast(colorName(c) + game.endReason);
      }
    }, 250);
  }

  async function saveTimePatch(patch, failMsg) {
    if (!room || mySeat !== 0) { toast('仅房主可修改本局配置'); renderRoom(); return; }
    if (room.game && room.game.status === 'playing') { toast('对局进行中，计时已锁定；结束后可修改'); renderRoom(); return; }
    playTap();
    const ok = await saveRoom(draft => { Object.assign(draft.config, patch); });
    if (!ok) toast(failMsg || '时间设置失败，请重试');
    renderRoom();
  }
  function setTimeMode(mode) {
    if (mode !== 'cumulative' && mode !== 'increment') return;
    if ((room.config || DEFAULT_CONFIG).timeMode === mode) { renderRoom(); return; }
    $$('#time-mode-row button').forEach(b => b.classList.toggle('active', b.dataset.mode === mode));
    $('#cumulative-options').classList.toggle('hidden', mode !== 'cumulative');
    $('#increment-options').classList.toggle('hidden', mode !== 'increment');
    saveTimePatch({ timeMode: mode }, '计时方式修改失败');
  }
  function setGameMinutes(v) {
    const g = Number(v);
    if (!Number.isFinite(g) || g < 1 || g > 180) { toast('局时需在 1–180 分钟之间'); renderRoom(); return; }
    saveTimePatch({ gameMinutes: Math.round(g * 10) / 10 });
  }
  function setMoveMinutes(v) {
    const m = Number(v);
    if (!Number.isFinite(m) || (m !== 0 && (m < 0.1 || m > 30))) { toast('步时需在 0.1–30 分钟之间，或填 0 表示无限'); renderRoom(); return; }
    const val = Math.round(m * 10) / 10;
    saveTimePatch({ moveMinutes: val, timerSeconds: val * 60 });
  }
  function setIncrementSec(v) {
    const s = Number(v);
    if (!Number.isFinite(s) || s < 1 || s > 120) { toast('加秒需在 1–120 秒之间'); renderRoom(); return; }
    saveTimePatch({ incrementSec: Math.round(s) }, '加秒设置失败');
  }

  /* ---------------- 棋局洞察（Rapfi 引擎复盘） ---------------- */
  let insightWorker = null, insightBooted = false, insightToken = 0;
  let insightMoves = [], insightRows = [], insightPos = 0, insightBusy = false;
  let insightGameMeta = null; // 棋谱库导入时携带的对局元数据，展示在洞察页并写入导出的 PDF
  let insightRuleKey = 'freestyle', insightSkipOpening = false, insightCaps = null;
  let insightOptions = null, insightAnalysis = null;
  // 复盘摆棋：独立的一组落子（黑先白后），与棋谱输入框互不影响，可一键导入
  let setupMoves = [], setupHover = null, setupBound = false;

  // 强度档位：标准较快；上限强度使用 Rapfi 满强度 + 全盘候选 + 不限节点数
  const INSIGHT_PROFILES = {
    standard: { caution: 3, label: '标准分析' },
    max: { caution: 5, label: '上限强度' },
    // 评级协议 v7：沿用用户选择的线程/哈希（默认用满 CPU），仅固定每手节点上限，结果可累计等级。
    rating: { caution: 5, label: '评级模式 v12', nodesCap: 20000000 }
  };

  // 本站规则 → Rapfi 规则编号（0 自由 / 1 标准长连不胜 / 4 连珠黑禁手 / 5 自由一手交换）
  const INSIGHT_RULE_ID = {
    freestyle: 0, oneswap: 5, swap2: 1, forbidden: 4,
    rif: 4, yamaguchi: 4, sosof8: 4, taraguchi10: 4
  };
  // 动态说明：只有连珠类规则存在正式开局定式，前 5 手才不计胜率；自由类规则无此阶段。
  const OPENING_FREE_HINT = '该规则没有开局阶段，全部手数都计入胜率评估。';
  const OPENING_RENJU_HINT = '连珠规则有正式开局定式，前 5 手会直接摆到棋盘上，不计入胜率曲线与逐手评分；分析从第 6 手开始。';
  const OPENING_SWAP2_HINT = '三手交换属于开局摆子，但并非连珠禁手规则，全部手数都计入胜率评估。';
  function insightOpeningHint(key) {
    if (key === 'swap2') return OPENING_SWAP2_HINT;
    if (key === 'forbidden') return '黑方有禁手但无开局定式，全部手数都计入胜率评估。';
    return isRenjuInsightRule(key) ? OPENING_RENJU_HINT : OPENING_FREE_HINT;
  }
  function updateInsightRuleHint() {
    const sel = $('#insight-rule'), hint = $('#insight-rule-hint');
    if (!sel || !hint) return;
    hint.textContent = insightOpeningHint(sel.value);
    hint.classList.toggle('renju', isRenjuInsightRule(sel.value));
  }
  function fillInsightRules() {
    const sel = $('#insight-rule'); if (!sel || sel.options.length) return;
    sel.innerHTML = G.RULES.map(r => '<option value="' + r.key + '">' + r.name + '</option>').join('');
    if (game && INSIGHT_RULE_ID[game.rule] !== undefined) sel.value = game.rule;
    if (!sel.dataset.bound) {
      sel.dataset.bound = '1';
      sel.addEventListener('change', updateInsightRuleHint);
    }
    updateInsightRuleHint();
  }
  function isRenjuInsightRule(key) {
    const rule = G.RULE_MAP[key];
    return !!(rule && rule.group === 'renju');
  }
  function detectInsightCaps() {
    const cores = Math.max(1, Number(navigator.hardwareConcurrency) || 4);
    // 站点以 Node HTTP 服务部署并注入 COOP/COEP，crossOriginIsolated=true、
    // SharedArrayBuffer 可用，Rapfi pthread 多线程版可真正并行。线程上限按逻辑核心数。
    const isolated = (typeof crossOriginIsolated !== 'undefined' && crossOriginIsolated)
      && (typeof SharedArrayBuffer !== 'undefined');
    const threadCap = isolated ? Math.max(1, Math.min(16, cores)) : 1;
    const memGB = navigator.deviceMemory
      ? Number(navigator.deviceMemory)
      : (performance.memory ? performance.memory.jsHeapSizeLimit / 1073741824 : 4);
    // wasm 线性内存上限 2GB，预留给权重/栈/堆，哈希表最高给 1536MB。
    // 按设备内存分级：4GB→1024MB，6GB+→1536MB；最低 256MB。
    const hashCap = Math.max(256, Math.min(1536, Math.floor((Number(memGB) || 4) * 256)));
    return { cores, threadCap, hashCap };
  }
  function fillInsightPerformance() {
    insightCaps = detectInsightCaps();
    const threadsEl = $('#insight-threads'), hashEl = $('#insight-hash'), profileEl = $('#insight-profile');
    if (!threadsEl || !hashEl || !profileEl) return;
    let threads = Number(localStorage.getItem('qj_insight_threads')) || insightCaps.threadCap;
    const defaultHash = Math.min(1024, insightCaps.hashCap);
    let hash = Number(localStorage.getItem('qj_insight_hash')) || defaultHash;
    let profile = localStorage.getItem('qj_insight_profile') || 'max';
    threads = Math.max(1, Math.min(insightCaps.threadCap, Math.round(threads)));
    hash = Math.max(128, Math.min(insightCaps.hashCap, Math.round(hash)));
    if (!INSIGHT_PROFILES[profile]) profile = 'max';
    threadsEl.max = String(insightCaps.threadCap);
    threadsEl.value = String(threads);
    hashEl.min = '128';
    hashEl.max = String(insightCaps.hashCap);
    hashEl.step = '128';
    hashEl.value = String(hash);
    profileEl.value = profile;
    const cap = $('#insight-cap-info');
    if (cap) cap.textContent = '设备 ' + insightCaps.cores + ' 逻辑线程 · 线程上限 ' + insightCaps.threadCap + ' · 哈希表上限 ' + insightCaps.hashCap + ' MB';
    const note = $('#insight-perf-note');
    if (note) note.textContent = (insightCaps.threadCap > 1
      ? '已启用 Rapfi 多线程版：线程数可在 1–' + insightCaps.threadCap + ' 间调节，默认用满 ' + insightCaps.threadCap + ' 线程。哈希表默认 ' + defaultHash + ' MB，可在 128–' + insightCaps.hashCap + ' MB 间调节。线程越多棋力越强，但占用 CPU 也越高。'
      : '当前浏览器未启用跨源隔离（crossOriginIsolated=false），SharedArrayBuffer 不可用，引擎只能用 1 线程。哈希表默认 ' + defaultHash + ' MB。请在支持 COOP/COEP 的环境下访问以启用多线程。')
      + ' 评级模式 v12 沿用当前线程与哈希表设置（默认用满 CPU），仅固定每手 2000 万节点上限，只在该模式下累计棋手等级；其它档位视为自定义复盘，不计入评级。';
    const bindOnce = (el, key, parse) => {
      if (!el || el.dataset.bound) return;
      el.dataset.bound = '1';
      el.addEventListener('change', () => {
        const v = parse(el.value);
        localStorage.setItem(key, String(v));
        el.value = String(v);
      });
    };
    bindOnce(threadsEl, 'qj_insight_threads', v => Math.max(1, Math.min(insightCaps.threadCap, Math.round(Number(v) || 1))));
    bindOnce(hashEl, 'qj_insight_hash', v => Math.max(128, Math.min(insightCaps.hashCap, Math.round(Number(v) || defaultHash))));
    bindOnce(profileEl, 'qj_insight_profile', v => INSIGHT_PROFILES[v] ? v : 'max');
    const syncProfileUI = () => {
      const p = INSIGHT_PROFILES[profileEl.value] || INSIGHT_PROFILES.max;
      const fixed = !!(p.threads && p.hashMb);
      threadsEl.disabled = fixed; hashEl.disabled = fixed;
      if (fixed) { threadsEl.value = String(p.threads); hashEl.value = String(p.hashMb); }
      else { threadsEl.value = String(threads); hashEl.value = String(hash); }
    };
    if (!profileEl.dataset.sync) {
      profileEl.dataset.sync = '1';
      profileEl.addEventListener('change', syncProfileUI);
      syncProfileUI();
    }
  }
  function readInsightOptions() {
    const caps = insightCaps || detectInsightCaps();
    const profileKey = ($('#insight-profile') && $('#insight-profile').value) || 'max';
    const profile = INSIGHT_PROFILES[profileKey] || INSIGHT_PROFILES.max;
    let threads = Number(($('#insight-threads') && $('#insight-threads').value) || 1);
    const defaultHash = Math.min(1024, caps.hashCap);
    let hashMb = Number(($('#insight-hash') && $('#insight-hash').value) || defaultHash);
    threads = Math.max(1, Math.min(caps.threadCap, Math.round(threads) || 1));
    hashMb = Math.max(128, Math.min(caps.hashCap, Math.round(hashMb) || defaultHash));
    const ratingMode = profileKey === 'rating';
    return {
      profileKey, caution: profile.caution,
      threads: threads,
      hashMb: hashMb,
      nodesCap: ratingMode ? profile.nodesCap : 0,
      strength: 100, ratingMode, protocolVersion: 4
    };
  }

  function insightEnsureWorker() {
    if (insightWorker) return insightWorker;
    try {
      insightWorker = new Worker('insight-worker.js?v=21');
    } catch (e) {
      $('#insight-status').textContent = '当前浏览器无法启动分析线程，请更换浏览器重试。';
      return null;
    }
    insightWorker.onmessage = e => {
      const m = e.data || {};
      const assetName = m.name === 'wasm' ? '多线程引擎' : 'NNUE 权重';
      if (m.evt === 'asset-start') {
        $('#insight-status').textContent = '正在下载 ' + assetName + '（' + (m.name === 'wasm' ? '约 1.3MB' : '约 38MB') + '），首次使用会自动保存到本机…';
      } else if (m.evt === 'asset-download') {
        const mb = a => (a / 1048576).toFixed(1);
        const pct = m.total ? Math.round(m.loaded * 100 / m.total) : 0;
        const resume = m.resumed ? '（断点续传 ' + m.resumed + ' 块）' : '';
        $('#insight-status').textContent = '正在下载并保存 ' + assetName + '：' + mb(m.loaded) + ' / ' + mb(m.total || m.loaded) + ' MB（' + pct + '%）' + resume + '…';
      } else if (m.evt === 'asset-verify') {
        $('#insight-status').textContent = '正在校验 ' + assetName + ' 完整性（SHA-256）…';
      } else if (m.evt === 'asset-retry') {
        $('#insight-status').textContent = assetName + ' 副本异常，正在重新下载…';
      } else if (m.evt === 'asset-cached') {
        $('#insight-status').textContent = '已从本机读取缓存（' + assetName + '），正在启动引擎…';
      } else if (m.evt === 'asset-saved') {
        $('#insight-status').textContent = assetName + ' 已保存到本机，正在启动引擎…';
      } else if (m.evt === 'booted') {
        insightBooted = true;
        $('#insight-status').textContent = '引擎 v21 已就绪，可以开始洞察。';
      } else if (m.evt === 'bootfail') {
        $('#insight-status').textContent = '引擎加载失败：' + (m.message || '未知原因');
      } else if (m.evt === 'scan-progress' && m.token === insightToken) {
        insightRows[m.row.ply - 1] = m.row;
        insightSetProgress(m.done, m.total);
        // 每分析完一手，棋盘自动前进到该手并播放落子声
        if (m.done > insightPos) {
          insightPos = m.done;
          playStone(m.done % 2 === 1 ? B : W);
        }
        insightRender();
      } else if (m.evt === 'scan-done' && m.token === insightToken) {
        insightRows = m.rows || [];
        insightBusy = false;
        insightSetProgress(insightRows.length, insightRows.length);
        const rn = (G.RULES.find(r => r.key === insightRuleKey) || {}).name || '无禁手';
        const skipped = insightSkipOpening ? ' · 连珠前 5 手已直接摆出且不计胜率' : '';
        insightAnalysis = analyzeInsight();
        const usedOptions = insightOptions || readInsightOptions();
        const requestedHash = usedOptions.hashMb;
        let hashNote = '';
        if (m.hashAllocMb) {
          const actual = m.hashAllocMb;
          hashNote = actual < requestedHash
            ? ' · 哈希表实配 ' + actual + ' MB（请求 ' + requestedHash + ' MB，设备内存不足已回退）'
            : ' · 哈希表 ' + actual + ' MB';
        }
        const evalCore = insightAnalysis ? ((insightAnalysis.B.nEval || 0) + (insightAnalysis.W.nEval || 0)) : 0;
        const forcedSkipped = insightAnalysis ? ((insightAnalysis.B.forcedCount || 0) + (insightAnalysis.W.forcedCount || 0)) : 0;
        const ratingNote = usedOptions.ratingMode
          ? (evalCore >= 8 ? ' · 评级样本已累计' : ' · 可评级手不足 8 手，仅出单局点评')
          : ' · 自定义复盘不计评级';
        $('#insight-status').textContent = '洞察完成 · 引擎 v21 · ' + rn + ' · 共分析 ' + insightRows.length + ' 手' + skipped +
          (forcedSkipped ? ' · ' + forcedSkipped + ' 手强制/成五手不计好手' : '') + hashNote + ratingNote + '。';
        if (usedOptions.ratingMode) commitRatingResult(insightAnalysis, usedOptions);
        insightRender();
      } else if (m.evt === 'scanfail' && m.token === insightToken) {
        insightBusy = false;
        $('#insight-status').textContent = '洞察失败：' + (m.message || '未知原因');
      }
    };
    insightWorker.onerror = () => { $('#insight-status').textContent = '分析线程发生错误，请重新录入。'; };
    insightWorker.postMessage({ cmd: 'boot' });
    return insightWorker;
  }

  function parseInsightMoves(text) {
    const LETTERS = 'ABCDEFGHIJKLMNO';
    // 主流棋谱写法是连续无空格的 A1–O15（如 H8H9J9I8），同时兼容空格/逗号/换行分隔
    let cleaned = '';
    for (let line of (text || '').split(/\r?\n/)) {
      const hash = line.indexOf('#');
      if (hash >= 0) line = line.slice(0, hash);
      line = line.replace(/\d{1,3}\s*[.)、]\s*/g, ''); // 允许 "1. H8 2. H9" 这类手数前缀
      const s = line.replace(/[\s,;，、\[\]（）()·-]+/g, '');
      if (!s) continue;
      if (!/^[A-Oa-o0-9]+$/.test(s)) return { error: '无法识别「' + line.trim() + '」，请使用 A1–O15 坐标' };
      cleaned += s;
    }
    if (!cleaned) return null;
    const moves = [];
    const re = /([A-Oa-o])(\d{1,2})/g;
    let m, last = 0;
    while ((m = re.exec(cleaned)) !== null) {
      if (m.index !== last) return { error: '无法识别「' + cleaned.slice(last, m.index) + '」，请使用 A1–O15 坐标' };
      last = re.lastIndex;
      const row = parseInt(m[2], 10);
      if (row < 1 || row > N) return { error: '坐标「' + m[0] + '」超出棋盘范围' };
      moves.push({ x: LETTERS.indexOf(m[1].toUpperCase()), y: N - row });
    }
    if (last !== cleaned.length) return { error: '无法识别「' + cleaned.slice(last) + '」，请使用 A1–O15 坐标' };
    if (moves.length < 1) return { error: '请至少输入一手棋' };
    // 重复落点检查
    const seen = new Set();
    for (const mv of moves) {
      const k = mv.x + ',' + mv.y;
      if (seen.has(k)) return { error: '存在重复落点 ' + G.coord(mv.x, mv.y) };
      seen.add(k);
    }
    return { moves };
  }

  /* ---- 复盘摆棋盘 ---- */
  function setupState() {
    const s = G.createState('freestyle');
    setupMoves.forEach((mv, i) => {
      const st = { x: mv.x, y: mv.y, color: (i % 2 === 0) ? B : W, n: i + 1 };
      s.moves.push(st);
      s.board[mv.y * N + mv.x] = st.color;
      s.lastMove = st;
    });
    return s;
  }
  function setupRender() {
    const canvas = $('#setup-board');
    if (!canvas) return;
    drawBoard(canvas, setupState(), { insight: true, hover: setupHover, candidates: [] });
    const code = setupMoves.map(m => G.coord(m.x, m.y)).join('');
    const el = $('#setup-moves');
    if (el) el.textContent = code || '棋谱代码会显示在这里';
    const st = $('#setup-status');
    if (st) st.textContent = '已摆 ' + setupMoves.length + ' 手 · ' + (setupMoves.length % 2 === 0 ? '黑方落子' : '白方落子');
  }
  function setupPlay(x, y) {
    if (setupMoves.some(m => m.x === x && m.y === y)) return;
    setupMoves.push({ x, y });
    playStone((setupMoves.length - 1) % 2 === 0 ? B : W);
    setupRender();
  }
  function setupUndo() {
    if (!setupMoves.length) return;
    setupMoves.pop(); setupRender();
  }
  function setupClear() {
    if (!setupMoves.length) return;
    setupMoves = []; setupHover = null; setupRender();
  }
  function setupImport() {
    if (!setupMoves.length) { toast('请先在棋盘上摆几手棋'); return; }
    const code = setupMoves.map(m => G.coord(m.x, m.y)).join('');
    $('#insight-input').value = code;
    toast('已导入 ' + setupMoves.length + ' 手棋谱');
    insightStart();
  }
  function setupBind() {
    if (setupBound) return;
    const canvas = $('#setup-board');
    if (!canvas) return;
    setupBound = true;
    function locate(e) {
      const rect = canvas.getBoundingClientRect();
      const S = Math.min(rect.width, rect.height), pad = S * 0.055, cell = (S - pad * 2) / (N - 1);
      const cx = (e.clientX - rect.left) * (rect.width / S);
      const cy = (e.clientY - rect.top) * (rect.height / S);
      const x = Math.round((cx - pad) / cell), y = Math.round((cy - pad) / cell);
      return x >= 0 && y >= 0 && x < N && y < N
        && Math.abs(cx - (pad + x * cell)) < cell * .62 && Math.abs(cy - (pad + y * cell)) < cell * .62 ? { x, y } : null;
    }
    canvas.addEventListener('mousemove', e => {
      const p = locate(e);
      if ((p && setupHover && p.x === setupHover.x && p.y === setupHover.y) || (!p && !setupHover)) return;
      setupHover = p; setupRender();
    });
    canvas.addEventListener('mouseleave', () => { setupHover = null; setupRender(); });
    canvas.addEventListener('click', e => { const p = locate(e); if (p) setupPlay(p.x, p.y); });
    const undo = $('#setup-undo'), clear = $('#setup-clear'), imp = $('#setup-import');
    if (undo) undo.onclick = setupUndo;
    if (clear) clear.onclick = setupClear;
    if (imp) imp.onclick = setupImport;
  }

  // 棋谱库对局元数据：从复盘「一键导入棋局洞察」时带过来，供洞察页展示与 PDF 导出。
  function setInsightGameMeta(g) {
    if (g) {
      insightGameMeta = {
        black: g.black || '', white: g.white || '',
        blackCn: libCnName(g.black, g), whiteCn: libCnName(g.white, g),
        blackRating: g.blackRating || 0, whiteRating: g.whiteRating || 0,
        rule: libRuleName(g.rule), result: libResultText(g),
        date: g.date || '', tournamentName: g.tournamentName || '',
        code: String(g.code || '').toUpperCase()
      };
    } else insightGameMeta = null;
    renderInsightGameMeta();
  }
  function renderInsightGameMeta() {
    const el = $('#insight-game-meta');
    if (!el) return;
    const m = insightGameMeta;
    if (!m) { el.innerHTML = ''; el.classList.add('hidden'); return; }
    const side = (name, cn, rating, color) => '<span class="igm-side"><i class="rp-stone ' + color + '"></i><b>' + esc(name || '—') + '</b>' +
      (cn && cn !== name ? '<span class="igm-cn">' + esc(cn) + '</span>' : '') +
      (rating ? '<span class="igm-rating">等级分 ' + esc(rating) + '</span>' : '') + '</span>';
    el.innerHTML = '<span class="igm-label">对局信息</span>' +
      side(m.black, m.blackCn, m.blackRating, 'b') + '<span class="igm-vs">对</span>' + side(m.white, m.whiteCn, m.whiteRating, 'w') +
      '<span class="igm-sep"></span><span class="igm-field">' + esc(m.rule) + '</span>' +
      '<span class="igm-field igm-result">' + esc(m.result) + '</span>' +
      (m.date ? '<span class="igm-field">' + esc(m.date) + '</span>' : '') +
      (m.tournamentName ? '<span class="igm-field">' + esc(m.tournamentName) + '</span>' : '');
    el.classList.remove('hidden');
  }

  function insightEnter() {
    setupBind();
    setupRender();
    if (!insightWorker) {
      $('#insight-status').textContent = '引擎首次使用需下载约 38MB 权重与 1.3MB 多线程引擎并保存到本机，支持断点续传与 SHA-256 校验，请稍候。';
      insightEnsureWorker();
    }
  }

  function insightStart() {
    // 用户手动改成别的棋谱时，清掉棋谱库元数据，避免 PDF 带上不相干的对局信息。
    if (insightGameMeta && insightGameMeta.code !== String($('#insight-input').value || '').trim().toUpperCase()) setInsightGameMeta(null);
    const parsed = parseInsightMoves($('#insight-input').value);
    if (!parsed) { toast('请先输入棋谱'); return; }
    if (parsed.error) { toast(parsed.error); return; }
    insightMoves = parsed.moves;
    const ruleKey = $('#insight-rule').value;
    insightRuleKey = ruleKey;
    insightSkipOpening = isRenjuInsightRule(ruleKey);
    const engineRule = INSIGHT_RULE_ID[ruleKey] === undefined ? 0 : INSIGHT_RULE_ID[ruleKey];
    const engineOptions = readInsightOptions();
    insightOptions = engineOptions;
    insightAnalysis = null;
    insightRows = []; insightPos = 0; insightBusy = true;
    // 连珠规则前 5 手属于定式，不送引擎分析：开局直接摆到棋盘上，进度从第 6 手开始。
    const openingPlaced = insightSkipOpening ? Math.min(5, insightMoves.length) : 0;
    for (let i = 1; i <= openingPlaced; i++) {
      insightRows[i - 1] = {
        ply: i, color: (i % 2 === 1) ? 1 : 2, side: (i % 2 === 0) ? 1 : 2,
        opening: true, counted: false, blackWin: null, sideWin: null,
        eval: '', score: null, mate: null, depth: 0, nodes: 0, pv: [], best: null,
        protocolVersion: 4, diag: { board: '连珠定式前 5 手', raw: [] }
      };
    }
    insightPos = openingPlaced;
    insightToken++;
    $('#insight-entry').classList.add('hidden');
    $('#insight-work').classList.remove('hidden');
    $('#insight-list-count').textContent = insightMoves.length + ' 手';
    insightSetProgress(0, insightMoves.length);
    const skipHint = insightSkipOpening ? ' · 连珠前 ' + openingPlaced + ' 手已直接摆出，不计胜率' : '';
    $('#insight-status').textContent = insightBooted ? ('正在逐手洞察…' + skipHint) : ('引擎加载中，就绪后自动开始…' + skipHint);
    insightRender();
    const worker = insightEnsureWorker();
    if (!worker) return;
    const startScan = () => {
      if (!insightBooted) { setTimeout(startScan, 200); return; }
      $('#insight-status').textContent = '正在逐手洞察…' + skipHint;
      let sec = Number($('#insight-budget').value);
      if (!Number.isFinite(sec) || sec < 0.1) sec = 5;
      sec = Math.min(600, Math.max(0.1, sec));
      worker.postMessage({
        cmd: 'scan', token: insightToken, moves: insightMoves, ruleId: engineRule,
        budgetMs: Math.round(sec * 1000), skipOpening: insightSkipOpening, options: engineOptions
      });
    };
    startScan();
  }

  function insightSetProgress(done, total) {
    $('#insight-progress-text').textContent = '分析进度 ' + done + ' / ' + total;
    $('#insight-progress-bar').style.width = (total ? (done / total * 100) : 0) + '%';
  }

  function insightFakeState(pos) {
    const s = G.createState('freestyle');
    for (let i = 0; i < Math.min(pos, insightMoves.length); i++) {
      const mv = insightMoves[i], color = (i % 2 === 0) ? B : W;
      const st = { x: mv.x, y: mv.y, color, n: i + 1 };
      s.moves.push(st); s.lastMove = st;
    }
    return s;
  }

  // 洞察统一口径：每个局面都按「轮到谁下」显示胜率。
  // 走完奇数手（黑刚落子）轮到白方，走完偶数手（白刚落子）轮到黑方。
  // row.blackWin 已由 worker 换算为固定黑方视角（引擎原始 WINRATE 是行棋方视角），
  // 曲线/评估卡/逐手列表统一用它；sideWin 为当前行棋方视角（备用）。
  function insightPerspective(row, pos) {
    const sideBlack = (pos % 2 === 0);
    const sideName = sideBlack ? '黑方' : '白方';
    const otherName = sideBlack ? '白方' : '黑方';
    const blackWin = (row && typeof row.blackWin === 'number' && isFinite(row.blackWin))
      ? row.blackWin : null;
    const sideWin = blackWin === null ? null : (sideBlack ? blackWin : 1 - blackWin);
    return { sideBlack: sideBlack, sideName: sideName, otherName: otherName, blackWin: blackWin, sideWin: sideWin };
  }

  /* ---------------- 棋力分级 v12 ----------------
     历史缺陷修复：
     (1) 只用「均势手」统计 → 前中盘建立优势的关键手被剔除，后盘低区分度均势手堆积刷分；
         现改为「开局/中盘/残局分桶等权」：段内按手数平均、段间固定 20%/50%/30% 权重。
     (2) gradeMove 只看 L，不看 rank → 相邻行独立搜索的固有噪声(~4%)把引擎一选判成「疑」；
         v5 把好手与「本手」分开：好手率只算极佳+优秀，本手单列；并对 L 扣除 NOISE_FLOOR。
     (3) v6 修复「冲四唯一应手刷好手率」：对手冲四时唯一防守点、自己有成五点时，
         都只是被迫/无难度着法，不再算极佳/优秀与一选命中，也不进入 ASL 样本。
     (4) v7 修复「和棋残局满屏 50% 刷好手率」：局面长期均势且任何着法都不改变胜负时，
         走对引擎一选证明不了水平。连续惰性手判定为死水段。
     (5) v8 修正 v7 用力过猛：死水手不再降为「本手」计入好手率分母（那会把好手率稀释成虚低），
         而是整段标记不计统计，与定式期/终局化后手数同样从所有指标中剔除。
     (6) v9 曾限定死水判定只在固定局末 8 手，v10 改从前向后连续惰性触发——两者都误伤中盘：
         中盘平衡相持同样满足局部惰性，导致安度等相持型棋手被低估成强业余。
         v11 改为「从终局倒推」：只有延续到收官的连续惰性段才算死水，中盘相持后有实质手，
         倒推被截断而完整保留；不设手数上限，20 手死水全剔。
     (7) v12 修复「挡冲4/局末死水评为良反而降分」：此前这些手判为「良」留在分母里，
         一选命中率被稀释触发闸门压分，且 forcedRatio 额外扣分——同一局面被罚两次。
         现改为 forced/trivialWin/死水全部 counted=false 完全不计分（既不加也不减），
         summarizeSide 从所有分母剔除，移除 forcedRatio 折扣；局面均势门槛放宽到 ±22%
         让 60%/40% 的局末填子也能识别为死水。 */
  const RATING_PROTOCOL_VERSION = 12;
  // 死水段识别阈值。单手胜率变化低于噪声、局面没有明显胜负偏向且无任何即时胜负手段，
  // 说明「下哪里都一样」，这手不携带可证明水平的信息。
  // v12：局面均势门槛从 ±10% 放宽到 ±22%——局末大量填子胜率停在 60%/40% 这类
  // 「小优但打不穿」的区间，此前因超出 ±10% 被漏判成「良」留在分母里拉低评分。
  // 中盘相持不受影响：死水段从终局倒推，只剔延续到收官的连续惰性段。
  const INERT_L_MAX = 0.06;
  const INERT_BALANCE_MAX = 0.22;
  const DEAD_RUN_MIN = 5;
  // 相邻两行是独立搜索（各自 BOARD + 限时），同一局面的胜率评估有固有噪声。
  // 低于该值的 L 视为搜索抖动，不应当作棋手失误（否则引擎一选也会被判「疑」）。
  const RATING_NOISE_FLOOR = 0.04;
  // 开局/中盘/残局固定权重：后盘手再多也只占 30%，无法靠「下满棋盘」刷分。
  const PHASE_WEIGHT = { opening: 0.20, main: 0.50, endgame: 0.30 };
  function effectiveLoss(L) { return L === null || L === undefined ? null : Math.max(0, Number(L) - RATING_NOISE_FLOOR); }
  const GRADE_KEYS = ['excellent', 'great', 'good', 'imprecise', 'mistake', 'blunder'];
  const INSIGHT_GRADES = {
    excellent: { label: '极佳', short: '极', color: '#1a7f5a' },
    great:     { label: '优秀', short: '优', color: '#4f9a70' },
    good:      { label: '良好', short: '良', color: '#3a7fb5' },
    imprecise: { label: '不精确', short: '疑', color: '#c99a2e' },
    mistake:   { label: '失误', short: '误', color: '#d97b2b' },
    blunder:   { label: '败着', short: '败', color: '#c0392b' }
  };
  const RATING_LEVELS = [
    { key: 'S', name: '半神 / AI 级', minR: 2350, minKey: 0.85, ai: 'Rapfi 满算力' },
    { key: 'A', name: '职业级', minR: 2100, minKey: 0.65, ai: 'depth 16–20' },
    { key: 'B', name: '强业余', minR: 1850, minKey: 0.45, ai: 'depth 12–16' },
    { key: 'C', name: '业余中级', minR: 1600, minKey: 0.28, ai: 'depth 8–12' },
    { key: 'D', name: '业余初级', minR: 1350, minKey: 0, ai: 'depth 4–8' },
    { key: 'E', name: '入门', minR: 0, minKey: 0, ai: 'depth 2–4' }
  ];

  // RenjuNet WHR 分段锚点（2026-12）：最高活跃人类约 2881（Ling Shijie），
  // 2866 神谷俊介、2800 朱建锋/苏什科夫、2600 黄健光/费多托夫、2405 邓园羲、
  // 2220 张丛、2104 熊羡柔。因此 3000 以上不对应公开人类等级，归为 AI / 半神。
  // 画像来自这些分段棋手的公开对局统计（胜负、开局偏好）与本引擎逐手指标的映射，
  // 不是 RenjuNet 官方好手率标准，也不是对具体棋手的实力断言。
  const WHR_BANDS = [
    { min: 3000, name: 'AI / 半神', desc: '每手都逼近引擎首选，胜率损失几乎为零；RenjuNet 公开人类榜最高约 2881，故 3000+ 视为 AI 级。' },
    { min: 2800, name: '世界顶尖', desc: '关键局面多为唯一解，几乎不漏防；错误集中在极细微次序与用时压力，ASL_w 通常低于 0.02。' },
    { min: 2600, name: '顶尖职业', desc: 'VCF/VCT 判断可靠，攻守转换稳定；复杂多解局面仍会降速，但很少让出主动权。' },
    { min: 2400, name: '职业 / 强段位', desc: '能稳定识别对方杀点，中盘衔接成熟；偶有 8%–20% 的单手胜率波动，唯一解命中率约 45%–65%。' },
    { min: 2200, name: '强业余 / 准职业', desc: '常规威胁基本不漏防，但多步杀与唯一解命中不足；优势局面容易走出“够用但不够强”的棋。' },
    { min: 2000, name: '高阶业余', desc: '局面感较好，能处理简单冲四活三；面对连续杀和交换类局面时判断不稳定。' },
    { min: 0, name: '进阶中', desc: '常有漏防、错杀或顺序错误，胜率曲线波动大；需要先补基本形与防守计算。' }
  ];
  function whrBand(r) {
    return WHR_BANDS.find(b => r >= b.min) || WHR_BANDS[WHR_BANDS.length - 1];
  }
  // 单局等级分估计：ASL_w 主驱动 + 唯一解闸门 + 严重事件惩罚。
  // 3200 − 3200·ASL_w^0.55：ASL_w 0.02≈2860，0.05≈2570，0.10≈2300，0.20≈1875。
  function estimateGameRating(s) {
    // v6/v7：全是被迫手/成五手/死水手的棋局不给出水平估计，避免没有信息却刷出等级分。
    if (!s || !s.nCore || !s.nEval) return null;
    const asl = Math.max(0, Math.min(1, Number(s.ASLw) || 0));
    let R = Math.round(3200 - 3200 * Math.pow(asl, 0.55));
    const key = Math.max(0, Math.min(1, Number(s.keyRate) || 0));
    // key_rate 是“稳而不强”的闸门：低命中率无法靠不犯错刷到高等级分。
    // keyRate 现为「一选命中率」：Rapfi 吊打人类，世界顶尖也仅 40%–55%。
    // 闸门只拦「几乎从不与引擎一致」的低命中者，不再把正常顶尖卡成低分。
    const cap = key >= 0.60 ? null : key >= 0.50 ? 3000 : key >= 0.40 ? 2900 : key >= 0.30 ? 2700 : key >= 0.20 ? 2450 : key >= 0.12 ? 2200 : 1950;
    if (cap !== null) R = Math.min(R, cap);
    // v12：被迫手/成五手/局末死水手都已 counted=false 完全不计分——既不加分也不减分。
    // 因此移除旧的 forcedRatio 折扣：否则这些手既被剔除出分母、又额外扣等级分，
    // 等于同一局面被罚两次，正是「挡对冲4反而降分」的元凶。
    R -= Math.min(150, (Number(s.missDefense) || 0) * 40 + (Number(s.missedWin) || 0) * 20);
    R = Math.max(1000, Math.min(3200, Math.round(R)));
    const gap = Math.max(60, Math.min(300, Math.round(400 / Math.sqrt(Math.max(1, s.nEval)))));
    const band = whrBand(R);
    let style = '均衡';
    if ((Number(s.missDefense) || 0) > 0 || (Number(s.adRatio) || 0) < 0.5) style = '偏攻轻守';
    else if (key >= 0.65) style = '关键手精准';
    else if ((Number(s.adRatio) || 0) > 2) style = '偏守反击';
    else if (asl > 0.15) style = '失误偏多';
    return { R: R, lo: Math.max(1000, R - gap), hi: Math.min(3200, R + gap), band: band, style: style, asl: asl, key: key, nEval: s.nEval };
  }

  // 把某分析行转成落子方视角的 E=(S 原始分, W 胜率, M 杀棋步数)。
  function qualEval(row, isBlackSide) {
    if (!row || typeof row.blackWin !== 'number' || !isFinite(row.blackWin)) return null;
    const W = isBlackSide ? row.blackWin : 1 - row.blackWin;
    const S = (typeof row.score === 'number' && isFinite(row.score)) ? (isBlackSide ? row.score : -row.score) : null;
    const M = (typeof row.mate === 'number' && isFinite(row.mate)) ? (isBlackSide ? row.mate : -row.mate) : null;
    return { W: Math.max(0, Math.min(1, W)), S: S, M: M };
  }
  function qualVerdict(e) {
    if (!e) return { V: 'UNKNOWN', D: null };
    if (e.M !== null && e.M !== 0) return { V: e.M > 0 ? 'WIN' : 'LOSS', D: Math.abs(e.M) };
    if (e.W >= 0.995) return { V: 'WIN', D: Math.max(1, Math.round((1 - e.W) * 100)) };
    if (e.W <= 0.005) return { V: 'LOSS', D: Math.max(1, Math.round(e.W * 100)) };
    return { V: 'UNKNOWN', D: null };
  }
  // 胜率换算：杀棋按 1/0 饱和，避免饱和区被压成 50% 后丢失区分度。
  function effWin(e) {
    if (!e) return 0.5;
    if (e.M > 0) return 1;
    if (e.M < 0) return 0;
    return Math.max(0, Math.min(1, e.W));
  }
  // 即时胜点：n_safe / VCF 的子搜索在浏览器里太贵，这里只做一层的「下一手成五」检测，
  // 用于事件层（漏防 / 错杀）与唯一解降级判定，界面会标注为近似。
  function insightWinPoints(board, color) {
    const pts = [];
    for (let y = 0; y < N; y++) for (let x = 0; x < N; x++) {
      if (board[y * N + x] !== G.E) continue;
      let near = false;
      for (let dy = -2; dy <= 2 && !near; dy++) for (let dx = -2; dx <= 2; dx++) {
        const nx = x + dx, ny = y + dy;
        if (nx < 0 || ny < 0 || nx >= N || ny >= N || (!dx && !dy)) continue;
        if (board[ny * N + nx] !== G.E) { near = true; break; }
      }
      if (!near) continue;
      board[y * N + x] = color;
      const wr = G.winResult(board, x, y, insightRuleKey);
      board[y * N + x] = G.E;
      if (wr && wr.color === color) pts.push({ x: x, y: y });
    }
    return pts;
  }
  function hasPoint(list, mv) { return !!list && list.some(p => p.x === mv.x && p.y === mv.y); }
  function percentile(values, p) {
    if (!values.length) return 0;
    const arr = values.slice().sort((a, b) => a - b);
    const idx = Math.max(0, Math.min(arr.length - 1, Math.ceil(p * arr.length) - 1));
    return arr[idx];
  }
  function levelFromR(R) {
    for (const lv of RATING_LEVELS) if (R >= lv.minR) return lv.key;
    return 'E';
  }
  function levelFromKey(k) {
    if (k >= 0.85) return 'S';
    if (k >= 0.65) return 'A';
    if (k >= 0.45) return 'B';
    if (k >= 0.28) return 'C';
    return 'D';
  }
  function worseLevel(a, b) {
    return RATING_LEVELS.findIndex(l => l.key === a) >= RATING_LEVELS.findIndex(l => l.key === b) ? a : b;
  }

  // v7 分级：把「好手」与「本手」分开，并剔除强制手与死水手的好手 credit。
  //  - 好手(极佳/优秀)：命中引擎首选且胜率几乎无损失；Rapfi 吊打人类，
  //    所以只有真正走出引擎级的一选，才算好手，不能凡是不出错就算好手。
  //  - 本手(良好)：等价/略有偏差，是不出错的常规着法，不计入好手率。
  //  - rank 只保证「引擎一选不会因跨行噪声被误判成疑」，不直接等于好手。
  function gradeMove(m) {
    if (m.forbidden) return { key: 'blunder', reason: 'forbidden', note: '黑方' + m.forbidden + '，规则违规' };
    if (m.allowWin) return { key: 'blunder', reason: 'miss_defense', note: '漏防对方必胜' };
    if (m.missedWin) return { key: 'blunder', reason: 'missed_win', note: '错失己方必胜' };
    if (m.finalizedAfter && !m.finalizedBefore) return { key: 'blunder', reason: 'gave_win', note: '亲手交出必胜' };
    // v6/v7：无难度着法只记本手，不给好手 credit。哪怕引擎也只推荐这一点，
    // 它证明的是局面被迫/局面无区分度，不是棋手水平。
    if (m.trivialWin) return { key: 'good', reason: 'trivial_win', note: '成五取胜·完全不计分' };
    if (m.forced) return { key: 'good', reason: 'forced_defense', note: '唯一防守点·完全不计分' };
    // 局末死水：谁下都一样，完全不计分（既不加分也不减分）。
    if (m.deadWater) return { key: 'good', reason: 'dead_water', note: '局末死水·完全不计分' };
    const Le = m.Le === undefined || m.Le === null ? effectiveLoss(m.L) : m.Le;
    if (Le === null) return { key: 'good', reason: 'noeval', note: '引擎无评估' };
    const r = Number(m.rank) || 99;
    if (r === 1) {
      // 引擎一选：损失极小才配「好手」；损失偏大说明跨行评估冲突，降为本手，绝不再无条件 great。
      if (m.unique && Le <= 0.02) return { key: 'excellent', reason: 'only_move', note: '唯一解命中' };
      if (Le <= 0.08) return { key: 'great', reason: 'best', note: '引擎一选' };
      if (Le <= 0.20) return { key: 'good', reason: 'best_noisy', note: '引擎一选·胜率抖动' };
      return { key: 'imprecise', reason: 'noisy_eval', note: '引擎一选但评估冲突' };
    }
    if (r >= 2 && r <= 5 && Le <= 0.10) return { key: 'good', reason: 'top_pick', note: '引擎候选内' };
    // 非引擎候选：只有胜率几乎无损才算等价本手；否则按损失逐档降级。
    if (Le <= 0.12) return { key: 'good', reason: 'equivalent', note: '等价本手' };
    if (Le <= 0.20) return { key: 'imprecise', reason: 'inaccurate', note: '让出主动权' };
    if (Le <= 0.45) return { key: 'mistake', reason: 'mistake', note: '优势受损' };
    return { key: 'blunder', reason: 'blunder', note: '胜率大跌' };
  }

  // v10：单手惰性判定——只看局面本身，不按「第几手」一刀切。
  // v12：局面胜负偏向不超过 ±22%、着法几乎不改变胜负、双方都无即时成五/杀棋即为惰性。
  // 单手惰性不直接降级：需先出现连续惰性段确认局面真正进入死水。
  function isInertMove(L, wAfterPlayed, ctx) {
    return L !== null && L !== undefined && L <= INERT_L_MAX &&
      Math.abs(wAfterPlayed - 0.5) <= INERT_BALANCE_MAX &&
      ctx.myWins.length === 0 && ctx.oppWins.length === 0 && ctx.oppWinsAfter.length === 0 &&
      !ctx.wr && ctx.vStar === 'UNKNOWN' && ctx.vPlay === 'UNKNOWN';
  }

  // v11：盘末死水段——从终局往前倒推，只有「一直延续到收官」的连续惰性段才算死水。
  // 关键：中盘平衡相持同样满足局部惰性（均势 + L 小 + 无即时成五点），单看局面
  // 无法与盘末死水区分；但相持段后面还会有攻防/胜率变化/成五等实质手，倒推会被
  // 这些实质手截断，因此中盘相持手全部保留计分（安度等相持型棋手不再被低估）。
  // 只有真正从某手起一路惰性到终局的盘末填子才剔除，不设手数上限：20 手死水全剔。
  function markDeadWaterSegments(moves) {
    let end = moves.length;
    while (end > 0) {
      const m = moves[end - 1];
      if (m.counted && m.inert && !m.forced && !m.trivialWin) end--;
      else break;
    }
    if (moves.length - end < DEAD_RUN_MIN) return;
    for (let i = end; i < moves.length; i++) {
      const m = moves[i];
      m.deadWater = true;
      m.counted = false;
      m.countReason = '均势死水';
      Object.assign(m, gradeMove(m));
    }
  }

  function summarizeSide(list) {
    // v12 核心：只有「有判断力含量」的手才参与评分。挡冲4(forced)、成五(trivialWin)、
    // 定式、局末死水这类手既不加分也不减分——必须从所有分母中剔除。
    // 此前它们判为「良」留在分母里，把一选命中率/好手率稀释成虚低；这是本轮修正的根因。
    const scored = list.filter(m => m.counted !== false && !m.forced && !m.trivialWin);
    // 分阶段等权：段内按手数平均、段间固定 20%/50%/30% 权重。
    const buckets = { opening: [], main: [], endgame: [] };
    scored.forEach(m => {
      if (m.L === null || m.L === undefined) return;
      const ph = m.phase === 'opening' || m.phase === 'endgame' ? m.phase : 'main';
      buckets[ph].push(m);
    });
    const present = ['opening', 'main', 'endgame'].filter(ph => buckets[ph].length);
    const wTotal = present.reduce((a, ph) => a + PHASE_WEIGHT[ph], 0) || 1;
    let ASL = 0, ASLw = 0, goodRate = 0, solidRate = 0;
    const dist = { excellent: 0, great: 0, good: 0, imprecise: 0, mistake: 0, blunder: 0 };
    const allLe = [];
    present.forEach(ph => {
      const arr = buckets[ph], w = PHASE_WEIGHT[ph] / wTotal;
      let sL = 0, sW = 0, sC = 0, good = 0, solid = 0;
      arr.forEach(m => {
        const Le = m.Le === undefined || m.Le === null ? effectiveLoss(m.L) : m.Le;
        const c = m.complexity || 1;
        allLe.push(Le);
        sL += Le; sW += Le * c; sC += c;
        // 好手率只算「极佳+优秀」；「本手」单列，不刷好手率。
        if (m.key === 'excellent' || m.key === 'great') good++;
        if (m.key === 'good') solid++;
        if (dist[m.key] !== undefined) dist[m.key]++;
      });
      ASL += (sL / arr.length) * w;
      ASLw += (sC ? sW / sC : 0) * w;
      goodRate += (good / arr.length) * w;
      solidRate += (solid / arr.length) * w;
    });
    const blunders = scored.filter(m => m.key === 'blunder').length;
    const missDefense = scored.filter(m => m.allowWin).length;
    const missedWin = scored.filter(m => m.missedWin).length;
    // 一选命中率分母只含有判断力的手：强制手/成五手/死水手全部不计分。
    const rankTotal = scored.length;
    const rankHit = scored.filter(m => m.rank === 1).length;
    const tacticTotal = scored.filter(m => m.tactical).length;
    const tacticHit = scored.filter(m => m.tactical && m.rank === 1).length;
    const attackErr = scored.filter(m => m.missedWin).reduce((a, m) => a + (m.Le || 0), 0);
    const defenseErr = scored.filter(m => m.allowWin).reduce((a, m) => a + (m.Le || 0), 0);
    return {
      n: scored.length, nCore: scored.length, nEval: scored.length,
      goodRate: goodRate, solidRate: solidRate, ASL: ASL, ASLw: ASLw,
      P90: percentile(allLe, 0.9),
      blunderPer100: scored.length ? blunders / scored.length * 100 : 0,
      missDefense: missDefense, missedWin: missedWin,
      keyRate: rankTotal ? rankHit / rankTotal : 0, keyHit: rankHit, keyTotal: rankTotal,
      tacticRate: tacticTotal ? tacticHit / tacticTotal : 0, tacticHit: tacticHit, tacticTotal: tacticTotal,
      adRatio: attackErr / Math.max(defenseErr, 0.01),
      gradeDist: dist
    };
  }

  function analyzeInsight() {
    if (insightAnalysis && insightAnalysis.token === insightToken && insightAnalysis.rowsRef === insightRows
        && insightAnalysis.rowsLen === insightRows.length) return insightAnalysis;
    if (!insightMoves.length) return null;
    const board = new Array(N * N).fill(G.E);
    const renjuOpening = isRenjuInsightRule(insightRuleKey);
    const forbidRule = renjuOpening || insightRuleKey === 'forbidden';
    const moves = [];
    for (let i = 1; i <= insightMoves.length; i++) {
      const mv = insightMoves[i - 1], isBlack = (i % 2 === 1), color = isBlack ? B : W;
      const before = board.slice();
      const myWins = insightWinPoints(before, color);
      const oppWins = insightWinPoints(before, isBlack ? W : B);
      const rowStar = i > 1 ? insightRows[i - 2] : null;
      const rowPlay = insightRows[i - 1];
      const play = qualEval(rowPlay, isBlack);
      // 首手用 50% 均势参照；连珠前 5 手仍生成字段，但计入定式期剔除。
      const star = rowStar ? qualEval(rowStar, isBlack) : { W: 0.5, S: 0, M: null };
      const evalMissing = !play || !star;
      const vStar = qualVerdict(star).V, vPlay = qualVerdict(play).V;
      const wBefore = effWin(star), wAfterBest = effWin(star), wAfterPlayed = effWin(play);
      const L = evalMissing ? null : Math.max(0, Math.min(1, wAfterBest - wAfterPlayed));
      const pv = (rowStar && rowStar.pv) || [];
      const best = rowStar && rowStar.best;
      // PV 是双方交替的最佳变化线：偶数位(0,2,4…)是落子方的后续推测，奇数位是对手应手。
      // rank=1：引擎对本局面的首选（PV[0] 或 best）；rank=2：落在己方后续主线上（强手）；
      // rank=99：跌出主线。只比较同方位，不会把对手应手误判成我方候选。
      const samePoint = p => p && p.x === mv.x && p.y === mv.y;
      const isTop = !!(samePoint(best) || (pv.length && samePoint(pv[0])));
      let pvSide = -1;
      for (let k = 2; k < pv.length; k += 2) if (samePoint(pv[k])) { pvSide = k; break; }
      const rank = isTop ? 1 : (pvSide >= 0 ? 2 : 99);

      const idx = mv.y * N + mv.x;
      board[idx] = color;
      const wr = G.winResult(board, mv.x, mv.y, insightRuleKey);
      const forbidden = isBlack && forbidRule && (!renjuOpening || i > 5)
        ? (G.forbiddenMove(board, mv.x, mv.y) || null) : null;
      const oppWinsAfter = insightWinPoints(board, isBlack ? W : B);
      // v6：识别「没有难度」的着法。
      // forced：对手冲四/成活四，自己只有这一点能防，防住后对方不再有即时胜点。
      // trivialWin：自己已有下一手成五点，直接成五只是执行，不是判断力。
      // unavoidable：对方双四等多胜点，挡掉一个仍挡不住，不应判成玩家失误。
      const blocksOpp = oppWins.length > 0 && hasPoint(oppWins, mv);
      const forced = !!blocksOpp && oppWinsAfter.length === 0;
      const unavoidable = oppWins.length > 1 && blocksOpp && oppWinsAfter.length > 0;
      const trivialWin = myWins.length > 0 && hasPoint(myWins, mv);
      const phase = i <= 8 ? 'opening' : (i >= insightMoves.length - 8 ? 'endgame' : 'main');
      // v11：惰性判定只看局面本身；是否剔除由「延续到终局」的死水段倒推决定。
      const isInert = isInertMove(L, wAfterPlayed, { myWins, oppWins, oppWinsAfter, wr, vStar, vPlay });
      const inBook = !!(insightSkipOpening && i <= 5);
      const finalizedBefore = vStar !== 'UNKNOWN';
      const finalizedAfter = !!(wr || vPlay !== 'UNKNOWN' || oppWinsAfter.length);
      const missedWin = !!((vStar === 'WIN' && vPlay !== 'WIN') || (myWins.length && !hasPoint(myWins, mv)));
      const allowWin = !!((vPlay === 'LOSS' && vStar !== 'LOSS' && !unavoidable) || (oppWins.length && !hasPoint(oppWins, mv)));
      // 唯一解只给「有选择余地」的局面：强制防守与直接成五都不算唯一解。
      const unique = !!(!forced && !trivialWin && ((rank === 1 && L !== null && L <= 0.02) || (myWins.length === 1 && hasPoint(myWins, mv))));
      const Le = effectiveLoss(L);
      const m = {
        moveNo: i, side: isBlack ? 'B' : 'W', point: G.coord(mv.x, mv.y), x: mv.x, y: mv.y,
        ruleFamily: ratingFamilyOf(insightRuleKey),
        phase: phase,
        inBook: inBook, forbidden: forbidden, evalMissing: evalMissing,
        wBefore: wBefore, wAfterBest: wAfterBest, wAfterPlayed: wAfterPlayed, L: L, Le: Le,
        rank: rank, nCand: 0, nSafe: null, unique: unique, complexity: null,
        forced: forced, trivialWin: trivialWin, unavoidable: unavoidable,
        inert: isInert, deadWater: false,
        tactical: !!(myWins.length || oppWins.length || vStar !== 'UNKNOWN' || vPlay !== 'UNKNOWN'),
        balance: Math.abs(wBefore - 0.5) < 0.08 ? 'even' : (wBefore >= 0.58 ? 'win' : 'lose'),
        missedWin: missedWin, allowWin: allowWin,
        finalizedBefore: finalizedBefore, finalizedAfter: finalizedAfter,
        irreversible: !!(finalizedAfter || oppWinsAfter.length),
        protocolVersion: RATING_PROTOCOL_VERSION,
        // v12：挡冲4(forced)、成五(trivialWin) 与定式/死水一样完全不计分。
        // 它们没有判断力含量，既不能证明水平，留在分母里又拉低一选命中率与好手率。
        counted: !inBook && !forbidden && !finalizedBefore && !evalMissing && !forced && !trivialWin,
        countReason: forced ? '唯一防守点' : (trivialWin ? '成五手' : null),
        bestLine: pv.map(p => G.coord(p.x, p.y)),
        vStar: vStar, vPlay: vPlay,
        before: wBefore, after: wAfterPlayed
      };
      Object.assign(m, gradeMove(m));
      moves.push(m);
    }
    // v7：死水段标记。单手「谁下都一样」不能证明水平，必须连续出现才说明局面冻结。
    markDeadWaterSegments(moves);
    // 终局化截断：第一个 finalized_after 计入，之后全部置灰剔除。
    let truncatedAt = null;
    for (let i = 0; i < moves.length; i++) if (moves[i].finalizedAfter) { truncatedAt = i + 1; break; }
    if (truncatedAt !== null) {
      moves.forEach((m, i) => {
        if (i + 1 > truncatedAt) { m.counted = false; m.countReason = '终局化后手数'; }
      });
    }
    const valid = moves.filter(m => m.counted);
    const result = {
      token: insightToken, rowsRef: insightRows, rowsLen: insightRows.length, moves: moves, truncatedAt: truncatedAt,
      nValid: valid.length, nCore: valid.length,
      deadCount: moves.filter(m => m.deadWater).length,
      forcedCount: moves.filter(m => m.forced || m.trivialWin).length,
      B: summarizeSide(valid.filter(m => m.side === 'B')),
      W: summarizeSide(valid.filter(m => m.side === 'W'))
    };
    insightAnalysis = result;
    return result;
  }

  function insightGradeOf(i) {
    const a = analyzeInsight();
    if (!a || i < 1 || i > a.moves.length) return null;
    const m = a.moves[i - 1];
    return m && !m.evalMissing && m.key ? m : null;
  }

  function insightRenderGrades() {
    const box = $('#insight-grade-summary');
    if (!box) return;
    const a = analyzeInsight();
    if (!a) { box.textContent = '分析完成后显示本局指标'; return; }
    const renderSide = (side, name) => {
      const s = side === 'B' ? a.B : a.W;
      if (!s.n) return '<div class="grade-row"><span class="g-side ' + (side === 'B' ? 'b' : 'w') + '">' + name + '</span><div class="grade-bar"><i style="width:0%"></i></div><span class="g-level">—</span></div><div class="grade-detail">暂无有效手数</div>';
      const dist = GRADE_KEYS.map(k => '<span style="color:' + INSIGHT_GRADES[k].color + '">' + INSIGHT_GRADES[k].label + ' ' + s.gradeDist[k] + '</span>').join('');
      const stats = '<span>ASL ' + s.ASL.toFixed(3) + '</span><span>ASL_w ' + s.ASLw.toFixed(3) + '</span>' +
        '<span>P90 ' + s.P90.toFixed(2) + '</span><span>败着/百手 ' + s.blunderPer100.toFixed(1) + '</span>' +
        '<span>漏防 ' + s.missDefense + '</span><span>错杀 ' + s.missedWin + '</span>' +
        '<span>唯一解 ' + s.keyHit + '/' + s.keyTotal + '（' + Math.round(s.keyRate * 100) + '%）</span>' +
        '<span>强制/成五 ' + (a.forcedCount || 0) + ' 手（不计分）</span>' +
        '<span>局末死水 ' + (a.deadCount || 0) + ' 手（不计分）</span>' +
        '<span>战术 ' + Math.round(s.tacticRate * 100) + '%</span><span>攻守比 ' + s.adRatio.toFixed(2) + '</span>';
      return '<div class="grade-row"><span class="g-side ' + (side === 'B' ? 'b' : 'w') + '">' + name + '</span>' +
        '<div class="grade-bar"><i style="width:' + Math.round(s.goodRate * 100) + '%"></i></div>' +
        '<span class="g-level">' + Math.round(s.goodRate * 100) + '% · ' + s.nCore + ' 有效手</span></div>' +
        '<div class="grade-detail">' + dist + '</div><div class="grade-detail">' + stats + '</div>';
    };
    const estB = estimateGameRating(a.B), estW = estimateGameRating(a.W);
    const renderEst = (side, name, est, s) => {
      if (!est) return '<div class="est-row"><span class="g-side ' + (side === 'B' ? 'b' : 'w') + '">' + name + '</span><span class="est-score">—</span><span class="est-level">暂无有效手数</span></div>';
      const ai = est.R >= 3000;
      const gap = Math.max(est.R - est.lo, est.hi - est.R);
      return '<div class="est-row"><span class="g-side ' + (side === 'B' ? 'b' : 'w') + '">' + name + '</span>' +
        '<b class="est-score' + (ai ? ' ai' : '') + '">≈ ' + est.R + ' ±' + gap + '</b>' +
        '<span class="est-level">' + (ai ? 'AI / 半神' : est.band.name) + '</span></div>' +
        '<div class="est-style">画像：' + est.band.desc + '<br>风格：' + est.style +
        ' · ASL_w ' + est.asl.toFixed(3) + ' · 一选 ' + Math.round(est.key * 100) + '% · ' + s.nCore + ' 有效手</div>';
    };
    const bandList = WHR_BANDS.filter(b => b.min >= 2000);
    const bands = bandList.map((b, i) => {
      const range = b.min >= 3000 ? '3000+' : (bandList[i + 1] ? bandList[i + 1].min + '–' + (b.min - 1) : b.min + '+');
      return '<div class="band-item"><b>' + range + '</b><span>' + b.name + '：' + b.desc + '</span></div>';
    }).join('');
    box.innerHTML = renderSide('B', '黑方') + renderSide('W', '白方') +
      '<div class="est-head">双方等级分估计 <span>单局近似 · RenjuNet WHR 分段锚点</span></div>' +
      renderEst('B', '黑方', estB, a.B) + renderEst('W', '白方', estW, a.W) +
      '<details class="band-detail"><summary>查看 2000–3000 分段画像与锚点</summary>' +
      '<div class="band-grid">' + bands + '</div>' +
      '<div class="band-note">锚点：人类最高活跃等级分约 2881（Ling Shijie），2866 神谷俊介，2800 朱建锋/苏什科夫，2600 黄健光/费多托夫，2405 邓园羲，2220 张丛，2104 熊羡柔。RenjuNet 公开数据没有逐手质量标签，画像由等级分锚点结合本引擎指标映射得出，非官方标准。</div>' +
      '</details>' +
      '<div class="grade-note">有效手 ' + a.nValid +
      (a.truncatedAt ? ' · 第 ' + a.truncatedAt + ' 手后终局化截断' : '') +
      '。分级 v12：好手率只统计「极佳+优秀」（引擎一选且胜率损失极小）；「良好/本手」是不出错的常规着法，单列不刷好手率。挡冲4唯一防守点、成五点、局末死水全部完全不计分——从好手率、一选命中率、ASL 的所有分母中剔除，既不加分也不减分，不再因为「被迫下对」而降分；盘末死水从终局往前倒推，只有延续到收官的连续 ' + DEAD_RUN_MIN + ' 手以上惰性才剔除，不设手数上限（20 手死水全剔）；中盘平衡相持后面还有实质手，倒推被截断而完整保留计分——相持本身需要功底。L = 一选胜率 − 实战胜率并扣除 ' + (RATING_NOISE_FLOOR*100).toFixed(0) + '% 搜索噪声地板；六档先按禁手/漏防/错杀/送胜短路。Rapfi 吊打人类，世界顶尖一选命中率也仅 40%–55%，好手率不会接近 100%。统计按开局/中盘/残局分桶等权（20%/50%/30%）。单局等级分 = 3200 − 3200 × ASL_w^0.55，经一选命中率闸门与漏防/错杀惩罚；≥3000 评为 AI / 半神。</div>';
  }

  /* ---------------- 棋手等级累计（协议 12，仅评级模式写入） ---------------- */
  const RATING_STORE_KEY = 'qj_rating_v12';

  function ratingFamilyOf(key) {
    if (key === 'rif' || key === 'yamaguchi' || key === 'sosof8' || key === 'taraguchi10' || key === 'forbidden') return 'renju';
    if (key === 'oneswap' || key === 'swap2') return 'swap';
    return 'freestyle';
  }
  function ratingOwner() { return authUser ? authUser.name : 'guest'; }
  function loadRatingStore() {
    try { return JSON.parse(localStorage.getItem(RATING_STORE_KEY) || '{}') || {}; } catch (e) { return {}; }
  }
  function saveRatingStore(store) {
    try { localStorage.setItem(RATING_STORE_KEY, JSON.stringify(store)); } catch (e) {}
  }
  function ratingBucket(store, owner, family) {
    store[owner] = store[owner] || {};
    store[owner][family] = store[owner][family] || { games: { B: [], W: [] }, levels: { B: null, W: null } };
    return store[owner][family];
  }
  function ratingR(aslW) {
    const x = Math.max(0, Math.min(1, Number(aslW) || 0));
    return Math.round(3200 - 3200 * Math.pow(x, 0.55));
  }
  function ratingSide(bucket, side) {
    const raw = bucket.games[side] || [];
    const now = Date.now();
    let sw = 0, sk = 0, sg = 0, sb = 0, sm = 0, st = 0, sp = 0, sa = 0, wsum = 0, ncore = 0;
    raw.forEach(g => {
      const day = new Date((g.date || '') + 'T00:00:00').getTime();
      const days = isFinite(day) ? Math.max(0, (now - day) / 86400000) : 0;
      const core = Math.max(0, Number(g.nEval !== undefined ? g.nEval : g.nCore) || 0);
      const weight = core * Math.pow(0.98, days / 7);
      sw += (Number(g.aslW) || 0) * weight;
      sk += (Number(g.keyRate) || 0) * weight;
      sg += (Number(g.goodRate) || 0) * weight;
      sb += (Number(g.blunderPer100) || 0) * weight;
      sm += (Number(g.missDefense) || 0) * weight;
      st += (Number(g.tacticRate) || 0) * weight;
      sp += (Number(g.P90) || 0) * weight;
      sa += (g.adRatio === undefined ? 0 : Math.min(10, Number(g.adRatio) || 0)) * weight;
      wsum += weight; ncore += core;
    });
    const aslW = wsum ? sw / wsum : 0, keyRate = wsum ? sk / wsum : 0, goodRate = wsum ? sg / wsum : 0;
    const R = ratingR(aslW), rLevel = levelFromR(R), keyLevel = levelFromKey(keyRate);
    const confidence = (ncore >= 200 && raw.length >= 8) ? 'full' : (ncore >= 80 ? 'provisional' : 'evaluating');
    return {
      side: side, R: R, aslW: aslW, keyRate: keyRate, goodRate: goodRate,
      blunderPer100: wsum ? sb / wsum : 0, missDefense: wsum ? sm / wsum : 0,
      tacticRate: wsum ? st / wsum : 0, P90: wsum ? sp / wsum : 0, adRatio: wsum ? sa / wsum : 0,
      nCore: ncore, games: raw.length, rLevel: rLevel, keyLevel: keyLevel,
      level: worseLevel(rLevel, keyLevel), confidence: confidence,
      progress: { games: raw.length, nCore: ncore, needGames: 8, needCore: 200 }
    };
  }
  // 滞回：新档要连续两次评估落在同一档，且 R 越过阈值 30 分以上，才正式改级。
  function updateRatingLevels(bucket) {
    ['B', 'W'].forEach(side => {
      const s = ratingSide(bucket, side);
      const st = bucket.levels[side] || { level: s.level, pending: null, count: 0 };
      if (st.level === s.level) { st.pending = null; st.count = 0; }
      else {
        const lv = RATING_LEVELS.find(l => l.key === s.level) || RATING_LEVELS[RATING_LEVELS.length - 1];
        const crossed = Math.abs(s.R - lv.minR) > 30;
        if (st.pending === s.level && crossed) st.count = (st.count || 0) + 1;
        else { st.pending = s.level; st.count = 1; }
        if (st.count >= 2) { st.level = s.level; st.pending = null; st.count = 0; }
      }
      bucket.levels[side] = st;
    });
  }
  function commitRatingResult(a, options) {
    if (!a || !options || !options.ratingMode || a.nCore < 8) return;
    const family = ratingFamilyOf(insightRuleKey);
    const store = loadRatingStore(), bucket = ratingBucket(store, ratingOwner(), family);
    const today = new Date().toISOString().slice(0, 10);
    ['B', 'W'].forEach(side => {
      const s = side === 'B' ? a.B : a.W;
      if (!s.nEval) return; // 全是被迫手，没有可评级样本
      const arr = bucket.games[side];
      arr.push({ date: today, nCore: s.nCore, nEval: s.nEval, aslW: s.ASLw, keyRate: s.keyRate, goodRate: s.goodRate,
        blunderPer100: s.blunderPer100, missDefense: s.missDefense, tacticRate: s.tacticRate,
        P90: s.P90, adRatio: s.adRatio, R: ratingR(s.ASLw),
        compute: options.threads + 'T/' + options.hashMb + 'MB' });
      if (arr.length > 240) arr.splice(0, arr.length - 240);
    });
    updateRatingLevels(bucket);
    saveRatingStore(store);
  }
  function renderRating() {
    const box = $('#rating-summary'); if (!box) return;
    const sel = $('#rating-family');
    if (sel && !sel.dataset.bound) {
      sel.dataset.bound = '1';
      sel.addEventListener('change', () => { sel.dataset.touched = '1'; renderRating(); });
    }
    const defaultFamily = ratingFamilyOf(insightRuleKey);
    if (sel && !sel.dataset.touched) sel.value = defaultFamily;
    const family = sel ? sel.value : defaultFamily;
    const src = $('#rating-source');
    if (src) src.textContent = insightOptions && insightOptions.ratingMode
      ? '评级模式 · ' + insightOptions.threads + ' 线程/' + insightOptions.hashMb + 'MB/20M 节点'
      : '自定义复盘不计入';
    const bucket = (loadRatingStore()[ratingOwner()] || {})[family];
    if (!bucket || (!bucket.games.B.length && !bucket.games.W.length)) {
      box.innerHTML = '<div class="rating-empty">暂无「' + (family === 'renju' ? '连珠族' : family === 'swap' ? '交换类' : '无禁手族') +
        '」评级样本。选择「评级模式 v12」分析棋谱，单局有效手 ≥ 8 手即自动累计；每侧需 ≥ 100 有效手才出等级。</div>';
      return;
    }
    const B = ratingSide(bucket, 'B'), W = ratingSide(bucket, 'W');
    const qualified = [B, W].filter(s => s.nCore >= 100);
    const stable = side => (bucket.levels[side] && bucket.levels[side].level) || ratingSide(bucket, side).level;
    let finalLevel = qualified.length ? qualified.map(s => stable(s.side)).reduce((a, b) => worseLevel(a, b)) : null;
    const lv = RATING_LEVELS.find(l => l.key === finalLevel);
    const totalCore = B.nCore + W.nCore, totalGames = Math.max(B.games, W.games);
    const confidence = (totalCore >= 200 && totalGames >= 8) ? 'full' : (totalCore >= 80 ? 'provisional' : 'evaluating');
    const sideText = s => s.nCore >= 100
      ? (s.side === 'B' ? '黑' : '白') + ' R' + s.R + ' · ASL_w ' + s.aslW.toFixed(3) + ' · 唯一解 ' + Math.round(s.keyRate * 100) + '% · ' + s.nCore + ' 手'
      : (s.side === 'B' ? '黑' : '白') + ' 数据不足（' + s.nCore + '/100 手）';
    const gateText = qualified.length
      ? '闸门：R→' + qualified.map(s => s.rLevel).join('/') + ' · 唯一解→' + qualified.map(s => s.keyLevel).join('/') + ' · 取低者 ' + finalLevel
      : '闸门：两侧均需 ≥100 有效手才开闸';
    const head = finalLevel
      ? '<div class="rating-main"><span class="rating-level ' + (confidence === 'provisional' ? 'provisional' : '') + '">' + finalLevel + '</span>' +
        '<span class="rating-meta">' + lv.name + ' · ≈ ' + lv.ai + '<br>R ' + qualified.map(s => s.R).reduce((a, b) => Math.min(a, b)) +
        ' · ' + totalCore + ' 有效手 / ' + totalGames + ' 局' + (qualified.length === 1 ? '（仅执' + (qualified[0].side === 'B' ? '黑' : '白') + '）' : '') +
        (confidence === 'evaluating' ? ' · 评估中 ' + Math.min(99, Math.round(100 * totalCore / 200)) + '%' : '') + '</span></div>'
      : '<div class="rating-empty">等级评估中：' + totalCore + '/200 有效手，' + totalGames + '/8 局。</div>';
    box.innerHTML = head +
      '<div class="rating-side"><b>' + sideText(B) + '</b><b>' + sideText(W) + '</b></div>' +
      '<div class="rating-gate">' + gateText + '</div>' +
      '<div class="rating-dims"><span>稳定：好手 ' + Math.round((B.goodRate + W.goodRate) / 2 * 100) + '% · P90 ' + ((B.P90 + W.P90) / 2).toFixed(2) + '</span>' +
      '<span>下限：败着/百手 ' + ((B.blunderPer100 || 0) + (W.blunderPer100 || 0)).toFixed(1) + ' · 漏防 ' + ((B.missDefense || 0) + (W.missDefense || 0)) + '</span>' +
      '<span>上限：key ' + Math.round((B.keyRate + W.keyRate) / 2 * 100) + '% · 战术 ' + Math.round((B.tacticRate || 0) * 100) + '%</span></div>' +
      '<div class="rating-note">R = 3200 − 3200 × ASL_w^0.55（锚定 RenjuNet WHR 分段），分阶段等权统计并按周 0.98 衰减；等级取 R 与一选命中率两闸门的低者，变更需连续两次同档且越阈 30 分。分级口径 v12（好手稀缺化：仅极佳+优秀计入好手率；挡冲4、成五、局末死水全部完全不计分、从所有分母剔除，既不加分也不减分；盘末死水从终局倒推、延续到收官的惰性段才不计分、中盘相持保留；固定黑方视角胜率；分阶段等权，噪声地板 4%）；样本会记录当时的线程/哈希，不同算力设置之间仅作近似比较。</div>';
  }

  function insightRender(opts) {
    const scrollList = !!(opts && opts.scrollList);
    const pos = insightPos, total = insightMoves.length;
    const fake = insightFakeState(pos);
    drawBoard($('#insight-board'), fake, { insight: true });
    $('#insight-pos').textContent = pos + ' / ' + total;

    // 当前局面评估：走完 pos 手后，轮到的一方就是当前视角。
    const row = pos > 0 ? insightRows[pos - 1] : null;
    const view = insightPerspective(row, pos);
    // 整页统一固定黑方视角：大数字、进度条、曲线、逐手列表都不再随轮到方翻转。
    const blackWin = view.blackWin;
    const pct = blackWin === null ? 0 : Math.round(blackWin * 100);
    const opening = !!(row && row.opening);
    const missing = !opening && blackWin === null;
    // 评估缺失时显示占位符，绝不能把 null 伪装成 50% 均势。
    $('#insight-eval-big').textContent = opening ? '—' : (missing ? '…' : pct + '%');
    $('#insight-eval-big').style.color = (opening || missing) ? 'var(--muted)' : (pct > 55 ? '#22272e' : (pct < 45 ? '#9a958a' : 'var(--ink)'));
    $('#insight-eval-side').textContent = opening ? '开局不计分' : ('黑方胜率 · 轮到' + view.sideName);
    $('#insight-eval-sub').textContent = opening ? '连珠前 5 手不统计胜率'
      : (missing ? '等待评估' : '黑方 ' + pct + '% · 白方 ' + (100 - pct) + '%');
    $('#insight-eval-fill').style.left = (opening || missing) ? '50%' : (Math.min(50, pct) + '%');
    $('#insight-eval-fill').style.width = (opening || missing) ? '0%' : (Math.abs(pct - 50) + '%');
    $('#insight-eval-fill').style.background = pct >= 50 ? '#22272e' : '#b7b2a8';
    $('#insight-legend-left').textContent = '白方优势';
    $('#insight-legend-right').textContent = '黑方优势';
    $('#insight-eval-depth').textContent = row ? ('深度 ' + row.depth) : '深度 —';
    // 同时显示 Rapfi 原始 EVAL，便于直接核对胜率换算是否一致。
    const evalText = row && row.eval ? ('EVAL ' + row.eval + ' · ') : '';
    $('#insight-eval-nodes').textContent = row ? (evalText + '节点 ' + (row.nodes ? (row.nodes / 1000).toFixed(1) + 'K' : '—')) : '节点 —';
    // 诊断：显示引擎实际收到的局面与原始输出，便于核对 50% 是否来自引擎本身。
    const diagEl = $('#insight-diag');
    if (diagEl && row && row.diag) {
      diagEl.style.display = 'block';
      diagEl.textContent = 'BOARD ' + row.diag.board + '\n' + row.diag.raw.join('\n');
    }

    // PV 主变化
    const pvBox = $('#insight-pv');
    if (row && row.pv && row.pv.length) {
      pvBox.innerHTML = '<b>推荐变化</b>　' + row.pv.map(p => G.coord(p.x, p.y)).join(' → ');
    } else if (row && row.best) {
      pvBox.innerHTML = '<b>推荐着法</b>　' + G.coord(row.best.x, row.best.y);
    } else {
      pvBox.textContent = '分析进行中，稍后显示引擎推荐变化。';
    }

    // 逐手列表
    const list = $('#insight-move-list');
    if (!insightMoves.length) { list.innerHTML = '<div class="move-empty">暂无棋谱</div>'; }
    else {
      list.innerHTML = insightMoves.map((mv, i) => {
        const ply = i + 1, r = insightRows[i];
        const view = insightPerspective(r, ply);
        const opening = !!(r && r.opening);
        // 逐手胜率固定黑方视角，与曲线/评估卡一致，不再随轮到方翻转。
        const w = view.blackWin === null ? null : Math.round(view.blackWin * 100);
        const short = view.sideBlack ? '黑' : '白';
        const cls = opening ? 'mid opening' : (w === null ? 'mid' : (w >= 55 ? 'good' : (w <= 45 ? 'bad' : 'mid')));
        const label = opening ? '开局' : (w === null ? '…' : w + '%');
        const grade = insightGradeOf(ply);
        const analysis = analyzeInsight();
        const meta = analysis && analysis.moves[i];
        const deadWater = !!(meta && meta.deadWater);
        // v12：挡冲4/成五/局末死水都是无难度手，完全不计分，逐手一览统一显示「略」。
        const noScore = !!(meta && !meta.counted && (meta.deadWater || meta.forced || meta.trivialWin));
        const gradeLabel = noScore ? '略' : (grade ? INSIGHT_GRADES[grade.key].short : '—');
        const gradeTitle = noScore
          ? ('不计分 · ' + (meta.countReason || '无难度手') + '（既不加分也不减分，不影响好手率与等级）')
          : (grade
            ? (INSIGHT_GRADES[grade.key].label + ' · L=' + grade.L.toFixed(3) +
               ' · 一选 ' + Math.round(grade.wAfterBest * 100) + '% → 实战 ' + Math.round(grade.wAfterPlayed * 100) + '%' +
               (grade.rank > 1 && grade.rank < 99 ? ' · 第 ' + grade.rank + ' 选' : '') +
               (grade.note ? ' · ' + grade.note : '') +
               (meta && !meta.counted ? '（不计统计：' + (meta.countReason || (meta.inBook ? '定式期' : (meta.forbidden ? '禁手' : '已分胜负'))) + '）' : ''))
            : (meta && meta.evalMissing ? '等待评估，不计棋力' : '定式期/等待评估，不计棋力'));
        const title = opening ? '连珠开局，前 5 手不计胜率'
          : (w === null ? '等待评估' : ('第 ' + ply + ' 手后 · 黑方胜率 ' + w + '% · 轮到' + short + '方'));
        const truncated = meta && (meta.countReason === '终局化后手数' || deadWater);
        return '<div class="im-row' + (ply === pos ? ' active' : '') + (truncated ? ' truncated' : '') + '" data-ply="' + ply + '">' +
          '<span class="im-no">' + ply + '.</span><span class="im-stone ' + (i % 2 === 0 ? 'b' : 'w') + '"></span>' +
          '<span class="im-coord">' + G.coord(mv.x, mv.y) + '</span>' +
          '<span class="im-turn ' + (view.sideBlack ? 'b' : 'w') + '" title="' + title + '">轮' + short + '</span>' +
          '<span class="im-grade ' + (grade ? grade.key : '') + '" title="' + gradeTitle + '">' + gradeLabel + '</span>' +
          '<span class="im-win ' + cls + '" title="' + title + '">' + label + '</span></div>';
      }).join('');
      $$('.im-row').forEach(el => el.onclick = () => { insightPos = Number(el.dataset.ply); insightRender({ scrollList: true }); });
      // 仅在用户主动点击列表项/导航按钮时才滚动，且只滚动列表容器内部，
      // 不用 scrollIntoView——后者会连带滚动整个页面，把观看棋盘的用户视角拽到下方。
      if (scrollList) {
        const active = list.querySelector('.im-row.active');
        if (active) {
          const top = active.offsetTop - list.offsetTop;
          const bottom = top + active.offsetHeight;
          if (top < list.scrollTop) list.scrollTop = Math.max(0, top - 4);
          else if (bottom > list.scrollTop + list.clientHeight) list.scrollTop = bottom - list.clientHeight + 4;
        }
      }
    }
    insightRenderGrades();
    renderRating();
    insightDrawCurve();
  }

  /* ---------------- 复盘报告导出（直接生成 PDF 文件） ----------------
     浏览器本地绘制 A4 报告并封装成标准 PDF（图像页 + DCTDecode），
     不打开打印窗口、不依赖第三方库；中文由系统字体在 canvas 上渲染。 */
  const PDF_FONT = '"PingFang SC","Microsoft YaHei","Hiragino Sans GB",system-ui,sans-serif';

  function pdfWrap(ctx, text, maxW) {
    const paras = String(text == null ? '' : text).split('\n');
    const out = [];
    paras.forEach(p => {
      if (!p) { out.push(''); return; }
      const tokens = p.match(/[\u3400-\u9FFF]|[A-Za-z0-9_@.\-+/:%]+|\s+|[^\s]/g) || [p];
      let line = '';
      tokens.forEach(tk => {
        if (line && ctx.measureText(line + tk).width > maxW) {
          out.push(line.replace(/\s+$/, ''));
          line = /^\s+$/.test(tk) ? '' : tk;
        } else {
          line += tk;
        }
      });
      out.push(line.replace(/\s+$/, ''));
    });
    return out.length ? out : [''];
  }

  function pdfBase64Bytes(b64) {
    const bin = atob(b64);
    const arr = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) arr[i] = bin.charCodeAt(i);
    return arr;
  }

  // 把每页 JPEG 包成标准 PDF：Catalog / Pages / Page / Image XObject / Content。
  function pdfBuildDocument(pages, pageW, pageH) {
    const enc = new TextEncoder();
    const chunks = [];
    let length = 0;
    const text = s => { const b = enc.encode(s); chunks.push(b); length += b.length; };
    const bytes = b => { chunks.push(b); length += b.length; };
    const n = pages.length;
    const total = 2 + 3 * n;
    const off = new Array(total + 1).fill(0);
    text('%PDF-1.4\n');
    off[1] = length;
    text('1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n');
    off[2] = length;
    text('2 0 obj\n<< /Type /Pages /Kids [' + pages.map((_, i) => (3 + n + i) + ' 0 R').join(' ') + '] /Count ' + n + ' >>\nendobj\n');
    pages.forEach((p, i) => {
      off[3 + i] = length;
      text((3 + i) + ' 0 obj\n<< /Type /XObject /Subtype /Image /Width ' + p.w + ' /Height ' + p.h + ' /ColorSpace /DeviceRGB /BitsPerComponent 8 /Filter /DCTDecode /Length ' + p.bytes.length + ' >>\nstream\n');
      bytes(p.bytes);
      text('\nendstream\nendobj\n');
    });
    pages.forEach((_, i) => {
      const id = 3 + n + i;
      off[id] = length;
      text(id + ' 0 obj\n<< /Type /Page /Parent 2 0 R /MediaBox [0 0 ' + pageW.toFixed(2) + ' ' + pageH.toFixed(2) + '] /Resources << /XObject << /Im1 ' + (3 + i) + ' 0 R >> >> /Contents ' + (3 + 2 * n + i) + ' 0 R >>\nendobj\n');
    });
    pages.forEach((_, i) => {
      const id = 3 + 2 * n + i;
      const stream = 'q\n' + pageW.toFixed(2) + ' 0 0 ' + pageH.toFixed(2) + ' 0 0 cm\n/Im1 Do\nQ\n';
      const b = enc.encode(stream);
      off[id] = length;
      text(id + ' 0 obj\n<< /Length ' + b.length + ' >>\nstream\n');
      bytes(b);
      text('\nendstream\nendobj\n');
    });
    const startxref = length;
    text('xref\n0 ' + (total + 1) + '\n0000000000 65535 f \n');
    for (let i = 1; i <= total; i++) text(String(off[i]).padStart(10, '0') + ' 00000 n \n');
    text('trailer\n<< /Size ' + (total + 1) + ' /Root 1 0 R >>\nstartxref\n' + startxref + '\n%%EOF\n');
    return new Blob(chunks, { type: 'application/pdf' });
  }

  function pdfDownloadBlob(blob, filename) {
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url; a.download = filename;
    document.body.appendChild(a); a.click(); a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 60000);
  }

  async function pdfBuildReport(d) {
    const loadImg = src => new Promise(resolve => {
      if (!src) return resolve(null);
      const img = new Image();
      img.onload = () => resolve(img);
      img.onerror = () => resolve(null);
      img.src = src;
    });
    const [board, curve] = await Promise.all([loadImg(d.boardImg), loadImg(d.curveImg)]);
    const SCALE = 2, PW = 794, PH = 1123, M = 38, CW = PW - 2 * M;
    const pages = [];
    let cv = null, ctx = null, y = M;
    const newPage = () => {
      cv = document.createElement('canvas');
      cv.width = PW * SCALE; cv.height = PH * SCALE;
      ctx = cv.getContext('2d');
      ctx.scale(SCALE, SCALE);
      ctx.fillStyle = '#ffffff'; ctx.fillRect(0, 0, PW, PH);
      pages.push(cv); y = M;
    };
    const room = h => { if (y + h > PH - M) newPage(); };
    const para = (s, x, w, opt) => {
      const o = opt || {};
      const size = o.size || 12, lh = o.lh || size * 1.6;
      ctx.font = (o.bold ? '600 ' : '') + size + 'px ' + PDF_FONT;
      pdfWrap(ctx, s, w).forEach(ln => {
        room(lh);
        ctx.font = (o.bold ? '600 ' : '') + size + 'px ' + PDF_FONT;
        ctx.fillStyle = o.color || '#24292f';
        ctx.textBaseline = 'top';
        ctx.fillText(ln, x, y);
        y += lh;
      });
    };
    const section = title => {
      room(48);
      ctx.fillStyle = '#c08a3e'; ctx.fillRect(M, y, CW, 2);
      ctx.font = '600 15px ' + PDF_FONT;
      ctx.fillStyle = '#7a5a1e'; ctx.textBaseline = 'top';
      ctx.fillText(title, M, y + 9);
      y += 42;
    };
    const table = (headers, rows, widths, center) => {
      const headH = 24, lh = 15, fs = 11;
      const drawHead = () => {
        room(headH);
        ctx.fillStyle = '#f6f1e6'; ctx.fillRect(M, y, CW, headH);
        let x = M;
        headers.forEach((h, i) => {
          ctx.font = '600 11px ' + PDF_FONT;
          ctx.fillStyle = '#5c4a28'; ctx.textBaseline = 'middle';
          ctx.fillText(h, x + 6, y + headH / 2);
          x += widths[i];
        });
        ctx.strokeStyle = '#e3ded3'; ctx.lineWidth = 1;
        ctx.strokeRect(M, y, CW, headH);
        y += headH;
      };
      drawHead();
      rows.forEach(r => {
        ctx.font = fs + 'px ' + PDF_FONT;
        const isSpan = !!r.span;
        const cells = isSpan ? [r.cells[0]] : r.cells;
        const ws = isSpan ? [CW] : widths;
        const wrapped = cells.map((c, i) => pdfWrap(ctx, c, ws[i] - 12));
        const h = Math.max(20, Math.max.apply(null, wrapped.map(a => a.length)) * lh + 8);
        if (y + h > PH - M) { newPage(); drawHead(); }
        if (r.section) { ctx.fillStyle = '#fbf6ea'; ctx.fillRect(M, y, CW, h); }
        ctx.strokeStyle = '#e3ded3'; ctx.lineWidth = 1;
        ctx.strokeRect(M, y, CW, h);
        let x = M;
        wrapped.forEach((lines, i) => {
          lines.forEach((ln, li) => {
            ctx.font = (r.section ? '600 ' : '') + fs + 'px ' + PDF_FONT;
            ctx.fillStyle = r.section ? '#7a5a1e' : ((r.color && r.color[i]) || '#24292f');
            ctx.textBaseline = 'top';
            let tx = x + 6;
            if (!isSpan && center && center[i]) tx = x + (ws[i] - ctx.measureText(ln).width) / 2;
            ctx.fillText(ln, tx, y + 4 + li * lh);
          });
          x += ws[i];
        });
        y += h;
      });
      y += 8;
    };
    const fitImage = (img, x, yy, w, h) => {
      ctx.fillStyle = '#f7f7f7'; ctx.fillRect(x, yy, w, h);
      if (!img) {
        ctx.font = '12px ' + PDF_FONT; ctx.fillStyle = '#999'; ctx.textAlign = 'center';
        ctx.fillText('图像不可用', x + w / 2, yy + h / 2);
        ctx.textAlign = 'left';
        return;
      }
      const s = Math.min(w / img.width, h / img.height);
      const iw = img.width * s, ih = img.height * s;
      ctx.drawImage(img, x + (w - iw) / 2, yy + (h - ih) / 2, iw, ih);
      ctx.strokeStyle = '#e6e2d8'; ctx.strokeRect(x, yy, w, h);
    };

    newPage();
    ctx.fillStyle = '#c08a3e'; ctx.fillRect(M, y, CW, 3);
    y += 16;
    ctx.font = '600 22px ' + PDF_FONT; ctx.fillStyle = '#24292f'; ctx.textBaseline = 'top';
    ctx.fillText('棋局复盘分析报告', M, y); y += 32;
    ctx.font = '11px ' + PDF_FONT; ctx.fillStyle = '#6b7280';
    ctx.fillText('棋间 GOMOKU · 生成于 ' + d.dateStr + ' · 引擎 Rapfi' + (d.gameMeta ? ' · RenjuNet 对局' : ''), M, y); y += 26;

    // 棋谱库导入时，把双方姓名、对局等级分、规则、结果、日期、赛事写进报告。
    if (d.gameMeta) {
      const m = d.gameMeta;
      room(92);
      ctx.fillStyle = '#faf7f1'; ctx.fillRect(M, y, CW, 80);
      ctx.strokeStyle = '#e6ddcc'; ctx.lineWidth = 1; ctx.strokeRect(M, y, CW, 80);
      const halfW = (CW - 30) / 2;
      const sideBox = (x, label, name, cn, rating, color) => {
        ctx.fillStyle = color === 'b' ? '#24292f' : '#e8e8e8';
        ctx.beginPath(); ctx.arc(x + 8, y + 17, 6, 0, Math.PI * 2); ctx.fill();
        ctx.font = '600 12px ' + PDF_FONT; ctx.fillStyle = '#7a5a1e'; ctx.textBaseline = 'top';
        ctx.fillText(label, x + 20, y + 9);
        ctx.font = '600 13px ' + PDF_FONT; ctx.fillStyle = '#24292f';
        ctx.fillText(pdfWrap(ctx, (name || '—') + (cn && cn !== name ? '（' + cn + '）' : ''), halfW - 32)[0] || '', x + 20, y + 27);
        ctx.font = '11px ' + PDF_FONT; ctx.fillStyle = '#6b7280';
        ctx.fillText(rating ? '对局等级分 ' + rating : '等级分 —', x + 20, y + 48);
      };
      sideBox(M + 12, '黑方', m.black, m.blackCn, m.blackRating, 'b');
      sideBox(M + 18 + halfW, '白方', m.white, m.whiteCn, m.whiteRating, 'w');
      ctx.font = '11px ' + PDF_FONT; ctx.fillStyle = '#444'; ctx.textBaseline = 'top';
      const line = '规则：' + m.rule + '　结果：' + m.result + (m.date ? '　日期：' + m.date : '') + (m.tournamentName ? '　赛事：' + m.tournamentName : '');
      ctx.fillText(pdfWrap(ctx, line, CW - 24)[0] || '', M + 12, y + 64);
      y += 92;
    }

    ctx.fillStyle = '#faf7f1'; ctx.fillRect(M, y, CW, 82);
    ctx.strokeStyle = '#e6ddcc'; ctx.strokeRect(M, y, CW, 82);
    const infos = [
      ['对局规则', d.ruleName],
      ['总手数', d.a.moves.length + ' 手'],
      ['有效手', d.a.nValid + ' 手 · 计入统计 ' + d.a.nCore + ' 手'],
      ['终局化截断', d.a.truncatedAt ? ('第 ' + d.a.truncatedAt + ' 手') : '无']
    ];
    infos.forEach((it, i) => {
      const col = i % 2, row = Math.floor(i / 2);
      const x = M + 14 + col * (CW / 2), yy = y + 10 + row * 26;
      ctx.font = '11px ' + PDF_FONT; ctx.fillStyle = '#7a5a1e';
      ctx.fillText(it[0] + '：', x, yy);
      const labelW = ctx.measureText(it[0] + '：').width;
      ctx.fillStyle = '#24292f'; ctx.font = '600 11px ' + PDF_FONT;
      ctx.fillText(it[1], x + labelW, yy);
    });
    ctx.font = '10px ' + PDF_FONT; ctx.fillStyle = '#444';
    ctx.fillText('棋谱代码：' + (d.code.length > 150 ? d.code.slice(0, 150) + '…' : d.code), M + 14, y + 64);
    y += 94;

    fitImage(board, M, y, 210, 210);
    ctx.font = '600 14px ' + PDF_FONT; ctx.fillStyle = '#7a5a1e';
    ctx.fillText('胜率轨迹', M + 226, y);
    fitImage(curve, M + 226, y + 24, CW - 226, 152);
    ctx.font = '10px ' + PDF_FONT; ctx.fillStyle = '#8a8172';
    ctx.fillText('胜率固定「黑方视角」：黑线与白线互补相加为 100%，不随轮到方翻转。', M + 226, y + 182);
    y += 220;

    section('双方棋力评估');
    table(
      ['指标', '', '', ''],
      d.sides.reduce((acc, rows) => acc.concat(rows), []),
      [CW * 0.27, CW * 0.25, CW * 0.24, CW * 0.24],
      [false, false, false, false]
    );

    section('逐手明细');
    const widths = [42, 32, 58, 56, 50, 54, 54, CW - 346];
    table(
      ['手', '方', '坐标', '评级', 'L', '一选', '实战', '备注 / 推荐变化'],
      d.tableRows,
      widths,
      [true, true, true, true, true, true, true, false]
    );

    section('评级口径说明');
    para(d.note, M, CW, { size: 10, color: '#8a8172', lh: 15 });

    pages.forEach((page, idx) => {
      const c = page.getContext('2d');
      c.setTransform(SCALE, 0, 0, SCALE, 0, 0);
      c.font = '10px ' + PDF_FONT; c.fillStyle = '#9aa0a6'; c.textBaseline = 'bottom';
      c.fillText('棋间 GOMOKU · 复盘分析报告 · 第 ' + (idx + 1) + ' / ' + pages.length + ' 页', M, PH - 12);
    });

    const jpegs = pages.map(page => {
      const url = page.toDataURL('image/jpeg', 0.92);
      return { w: page.width, h: page.height, bytes: pdfBase64Bytes(url.split(',')[1]) };
    });
    return pdfBuildDocument(jpegs, 595.28, 841.89);
  }

  function exportInsightPDF() {
    const a = analyzeInsight();
    if (!a || !insightMoves.length) { toast('请先完成分析，再导出报告'); return; }
    const ruleName = G.RULE_MAP[insightRuleKey] ? G.RULE_MAP[insightRuleKey].name : insightRuleKey;
    const code = insightMoves.map(mv => G.coord(mv.x, mv.y)).join('');
    const now = new Date();
    const pad = v => String(v).padStart(2, '0');
    const dateStr = now.getFullYear() + '-' + pad(now.getMonth() + 1) + '-' + pad(now.getDate()) + ' ' + pad(now.getHours()) + ':' + pad(now.getMinutes());
    const stamp = now.getFullYear() + pad(now.getMonth() + 1) + pad(now.getDate()) + '_' + pad(now.getHours()) + pad(now.getMinutes());
    toast('正在生成 PDF…');

    // 终局棋盘 PNG：离屏 canvas 固定 560px，复用 drawBoard 保证样式一致
    let boardImg = '';
    try {
      const c = document.createElement('canvas');
      c.style.width = '560px'; c.style.height = '560px';
      const fake = insightFakeState(insightMoves.length);
      c.style.position = 'fixed'; c.style.left = '-10000px'; c.style.top = '0';
      document.body.appendChild(c);
      drawBoard(c, fake, { insight: true, numbers: true });
      boardImg = c.toDataURL('image/png');
      document.body.removeChild(c);
    } catch (e) { boardImg = ''; }

    // 胜率曲线 PNG：直接取当前分析页已绘制的 canvas
    let curveImg = '';
    try {
      const cv = $('#insight-curve');
      if (cv && cv.width && cv.height) curveImg = cv.toDataURL('image/png');
    } catch (e) { curveImg = ''; }

    const gradeLabel = k => INSIGHT_GRADES[k] ? INSIGHT_GRADES[k].label : '—';
    const sideRows = (side, name) => {
      const s = side === 'B' ? a.B : a.W;
      const est = estimateGameRating(s);
      if (!s.n) return [{ section: true, span: true, cells: [name + '：暂无有效手数'] }];
      const rows = [];
      rows.push({ section: true, span: true, cells: [name + (est ? '　估计等级分 ≈ ' + est.R + ' ±' + Math.max(est.R - est.lo, est.hi - est.R) + '（' + (est.R >= 3000 ? 'AI / 半神' : est.band.name) + '）' : '　等级分数据不足')] });
      rows.push({ cells: [
        '好手率 ' + Math.round(s.goodRate * 100) + '%',
        '有效手 ' + s.nCore + ' 手（可评级 ' + s.nEval + '）',
        'ASL ' + s.ASL.toFixed(3),
        'ASL_w ' + s.ASLw.toFixed(3)
      ] });
      rows.push({ cells: [
        'P90 ' + s.P90.toFixed(2),
        '败着/百手 ' + s.blunderPer100.toFixed(1),
        '漏防 ' + s.missDefense,
        '错杀 ' + s.missedWin
      ] });
      rows.push({ cells: [
        '唯一解 ' + s.keyHit + '/' + s.keyTotal + '（' + Math.round(s.keyRate * 100) + '%）',
        '强制/成五 ' + (a.forcedCount || 0) + ' 手（不计分）',
        '局末死水 ' + (a.deadCount || 0) + ' 手（不计分）',
        '战术 ' + Math.round(s.tacticRate * 100) + '%'
      ] });
      if (est) rows.push({ span: true, cells: ['画像：' + est.band.desc + ' · 风格：' + est.style + '（单局近似，锚定 RenjuNet WHR 分段）'] });
      rows.push({ span: true, cells: ['六档分布：' + GRADE_KEYS.map(k => gradeLabel(k) + ' ' + s.gradeDist[k]).join(' · ')] });
      return rows;
    };

    const tableRows = a.moves.map(m => {
      const g = m.key ? INSIGHT_GRADES[m.key] : null;
      const counted = m.counted;
      const noScore = !counted && (m.deadWater || m.forced || m.trivialWin);
      const color = m.side === 'B' ? '●' : '○';
      let reason = '';
      if (m.note) reason += m.note;
      if (m.rank > 1 && m.rank < 99) reason += (reason ? ' · ' : '') + '第 ' + m.rank + ' 选';
      if (!counted) reason += (reason ? ' · ' : '') + '不计统计' + (m.countReason ? '（' + m.countReason + '）' : '');
      return {
        muted: !counted,
        cells: [
          String(m.moveNo), color, String(m.point),
          noScore ? '略' : (g ? g.label : '—'),
          m.L === null || m.L === undefined ? '—' : m.L.toFixed(3),
          m.wAfterBest === null || m.wAfterBest === undefined ? '—' : Math.round(m.wAfterBest * 100) + '%',
          m.wAfterPlayed === null || m.wAfterPlayed === undefined ? '—' : Math.round(m.wAfterPlayed * 100) + '%',
          reason || (m.bestLine && m.bestLine.length ? '推荐 ' + m.bestLine.slice(0, 5).join('→') : '')
        ],
        color: [null, null, null, g ? g.color : null, null, null, null, null]
      };
    });

    const note = '评级口径 v12：好手率只统计「极佳 + 优秀」（引擎一选且胜率损失极小）；「良好 / 本手」是不出错的常规着法，单列不计入好手率。挡冲4唯一防守点、成五点与局末死水全部完全不计分——从好手率、一选命中率、ASL 的所有分母中剔除，既不加分也不减分，不再因为「被迫下对 / 胜负已定的填子」而拉低评分；盘末死水从终局往前倒推，只有延续到收官的连续 5 手以上惰性才剔除、不设手数上限（20 手死水全剔），局面均势门槛放宽到 ±22% 让 60%/40% 的填子也能识别；中盘平衡相持后面还有实质手，倒推被截断而完整保留计分——相持本身体现功底。L = 一选胜率 − 实战胜率并扣除 4% 搜索噪声地板；六档先按禁手 / 漏防 / 错杀 / 送胜事件短路。所有有效手按开局 / 中盘 / 残局分桶等权（20% / 50% / 30%）统计。Rapfi 吊打人类，世界顶尖一选命中率也仅 40%–55%，好手率不会接近 100%。单局等级分 = 3200 − 3200 × ASL_w^0.55，经一选命中率闸门与漏防/错杀惩罚，≥3000 评为 AI / 半神；锚定 RenjuNet WHR 公开分段，为单局近似，非官方标准。';

    pdfBuildReport({ ruleName, dateStr, code, boardImg, curveImg, a, gameMeta: insightGameMeta, sides: [sideRows('B', '黑方'), sideRows('W', '白方')], tableRows, note })
      .then(blob => {
        pdfDownloadBlob(blob, '棋局复盘报告_' + stamp + '.pdf');
        toast('PDF 已生成并开始下载');
      })
      .catch(err => { toast('PDF 生成失败：' + (err && err.message ? err.message : err)); });
  }

  // 胜率轨迹：固定「黑方视角」，画黑、白两条互补曲线，不再随轮到方逐手翻转。
  // 黑方线在上=黑优，白方线在上=白优；两条线始终互补相加为 100%，一眼可读。
  function insightDrawCurve() {
    const canvas = $('#insight-curve'); if (!canvas) return;
    const dpr = window.devicePixelRatio || 1;
    const w = canvas.clientWidth || 320, h = canvas.clientHeight || 150;
    canvas.width = w * dpr; canvas.height = h * dpr;
    const ctx = canvas.getContext('2d'); ctx.scale(dpr, dpr);
    ctx.clearRect(0, 0, w, h);
    const pad = { l: 6, r: 6, t: 8, b: 20 };
    const cw = w - pad.l - pad.r, ch = h - pad.t - pad.b;
    // 50% 基准线
    ctx.strokeStyle = '#e4dfd4'; ctx.lineWidth = 1; ctx.setLineDash([4, 4]);
    ctx.beginPath(); ctx.moveTo(pad.l, pad.t + ch / 2); ctx.lineTo(pad.l + cw, pad.t + ch / 2); ctx.stroke();
    ctx.setLineDash([]);
    ctx.fillStyle = '#8c8b84'; ctx.font = '10px system-ui';
    ctx.fillText('50%', pad.l + 2, pad.t + ch / 2 - 4);

    // 固定黑方视角：blackWin 直接来自引擎，不再按轮到方换算。
    const plotRows = insightRows
      .map((r, i) => ({ ply: i + 1, blackWin: r && typeof r.blackWin === 'number' && isFinite(r.blackWin) ? r.blackWin : null }))
      .filter(r => r.blackWin !== null);
    if (!plotRows.length) {
      ctx.fillStyle = '#b9b5ab';
      ctx.fillText(insightSkipOpening ? '前 5 手为开局，暂不生成曲线' : '分析后生成曲线', pad.l + cw / 2 - 58, pad.t + ch / 2 + 22);
      return;
    }
    const X = i => pad.l + (plotRows.length === 1 ? cw / 2 : i / (plotRows.length - 1) * cw);
    const blackPts = plotRows.map((r, i) => ({ x: X(i), y: pad.t + (1 - r.blackWin) * ch, ply: r.ply, w: r.blackWin }));
    const whitePts = plotRows.map((r, i) => ({ x: X(i), y: pad.t + r.blackWin * ch, ply: r.ply, w: 1 - r.blackWin }));

    // 黑方线上方的淡色填充（黑优区域）
    const grad = ctx.createLinearGradient(0, pad.t, 0, pad.t + ch);
    grad.addColorStop(0, 'rgba(34,39,46,.16)'); grad.addColorStop(.5, 'rgba(140,139,132,.03)'); grad.addColorStop(1, 'rgba(255,255,255,0)');
    ctx.beginPath(); ctx.moveTo(blackPts[0].x, pad.t + ch / 2);
    blackPts.forEach(p => ctx.lineTo(p.x, p.y)); ctx.lineTo(blackPts[blackPts.length - 1].x, pad.t + ch / 2); ctx.closePath();
    ctx.fillStyle = grad; ctx.fill();

    // 白方线（浅色带描边，浅色背景上也能看清）
    ctx.beginPath(); whitePts.forEach((p, i) => i ? ctx.lineTo(p.x, p.y) : ctx.moveTo(p.x, p.y));
    ctx.strokeStyle = '#b7b2a8'; ctx.lineWidth = 3; ctx.stroke();
    ctx.strokeStyle = '#fff'; ctx.lineWidth = 1; ctx.stroke();
    // 黑方线（深色实线）
    ctx.beginPath(); blackPts.forEach((p, i) => i ? ctx.lineTo(p.x, p.y) : ctx.moveTo(p.x, p.y));
    ctx.strokeStyle = '#22272e'; ctx.lineWidth = 2; ctx.stroke();

    // 图例（固定黑白，不再随轮到方变化）
    ctx.font = '10px system-ui';
    ctx.fillStyle = '#22272e'; ctx.fillText('● 黑方', pad.l + cw - 84, pad.t + 11);
    ctx.fillStyle = '#9a958a'; ctx.fillText('● 白方', pad.l + cw - 42, pad.t + 11);

    // 当前位置游标：两条线各画一个点
    let cursor = -1;
    if (insightPos > 0) {
      cursor = blackPts.findIndex(p => p.ply === insightPos);
      if (cursor < 0) for (let i = blackPts.length - 1; i >= 0; i--) if (blackPts[i].ply <= insightPos) { cursor = i; break; }
    }
    if (cursor >= 0) {
      [[blackPts[cursor], '#22272e'], [whitePts[cursor], '#b7b2a8']].forEach(([p, color]) => {
        ctx.beginPath(); ctx.arc(p.x, p.y, 4, 0, Math.PI * 2); ctx.fillStyle = color; ctx.fill();
        ctx.strokeStyle = '#fff'; ctx.lineWidth = 1.5; ctx.stroke();
      });
    }
  }

  function insightLoadCurrent() {
    if (!game) { toast('当前没有对局'); return; }
    if (!game.moves || !game.moves.length) { toast('当前对局尚未落子'); return; }
    $('#insight-input').value = game.moves.map(m => G.coord(m.x, m.y)).join('');
    fillInsightRules();
    if (INSIGHT_RULE_ID[game.rule] !== undefined) $('#insight-rule').value = game.rule;
    updateInsightRuleHint();
    toast('已载入当前对局棋谱与规则，共 ' + game.moves.length + ' 手');
    $('#insight-input').focus();
  }

  /* ---------------- 事件绑定 ---------------- */
  function bind() {
    window.addEventListener('hashchange', route);
    window.addEventListener('resize', () => requestAnimationFrame(redraw));
    // 切到后台/回到前台都立刻报到一次，减少后台节流造成的误判离线
    document.addEventListener('visibilitychange', () => { heartbeat(true); if (!document.hidden) pollRoom(); });
    window.addEventListener('pagehide', () => heartbeat(true));
    // 战绩分类标签
    $$('.records-tab').forEach(b => b.onclick = () => { recordsTab = b.dataset.tab; loadRecords(); });
    // 本地对局直接切换规则（切换即按新规则重开一局）
    const ruleSel = $('#local-rule-select');
    ruleSel.innerHTML = ['free', 'renju'].map(g =>
      '<optgroup label="' + (g === 'free' ? '自由规则' : '连珠规则') + '">' +
      G.RULES.filter(r => r.group === g).map(r => '<option value="' + r.key + '">' + r.name + '</option>').join('') +
      '</optgroup>').join('');
    ruleSel.onchange = () => {
      const rule = ruleSel.value;
      if (!G.RULE_MAP[rule] || mode !== 'local' || !game) return;
      playTap(); startLocal(rule); toast('已切换到：' + G.RULE_MAP[rule].name);
    };
    $('#room-join-form').onsubmit = e => {
      e.preventDefault();
      const code = $('#room-code-input').value.trim();
      if (!code) { toast('请输入房间号'); return; }
      location.hash = '#/room/' + encodeURIComponent(code.toUpperCase());
    };
    $('#auth-btn').onclick = openLogin;
    $('#records-auth-btn').onclick = () => { if (authUser) signOut(); else openLogin(); };
    $('#header-copy').onclick = () => copyText(appUrl());
    $('#room-copy').onclick = () => copyText(appUrl('#/room/' + room.code), '邀请链接已复制，发给好友即可加入');
    $('#sound-toggle').classList.toggle('sound-off', !soundOn);
    $('#sound-toggle').onclick = () => {
      soundOn = !soundOn; localStorage.setItem('qj_sound', soundOn ? '1' : '0');
      $('#sound-toggle').classList.toggle('sound-off', !soundOn); $('#btn-sound').classList.toggle('active', soundOn);
      if (soundOn) playTap(); toast(soundOn ? '落子音效已开启' : '落子音效已关闭');
    };
    $('#btn-sound').classList.toggle('active', soundOn);
    $('#btn-sound').onclick = () => $('#sound-toggle').click();
    $('#btn-numbers').classList.toggle('active', showNumbers);
    $('#btn-numbers').onclick = () => {
      showNumbers = !showNumbers; localStorage.setItem('qj_numbers', showNumbers ? '1' : '0');
      $('#btn-numbers').classList.toggle('active', showNumbers); redraw();
    };
    $('#btn-coords').classList.toggle('active', showCoords);
    $('#btn-coords').onclick = () => {
      showCoords = !showCoords; localStorage.setItem('qj_coords', showCoords ? '1' : '0');
      $('#btn-coords').classList.toggle('active', showCoords); redraw();
    };

    // 棋盘交互
    const canvas = $('#board-canvas');
    function locate(e) {
      const rect = canvas.getBoundingClientRect(), S = Math.min(rect.width, rect.height), pad = S * .055, cell = (S - pad * 2) / (N - 1);
      const cx = (e.clientX - rect.left), cy = (e.clientY - rect.top);
      const x = Math.round((cx - pad) / cell), y = Math.round((cy - pad) / cell);
      return inBoard(x, y) && Math.abs(cx - (pad + x * cell)) < cell * .62 && Math.abs(cy - (pad + y * cell)) < cell * .62 ? { x, y } : null;
    }
    function inBoard(x, y) { return x >= 0 && y >= 0 && x < N && y < N; }
    canvas.addEventListener('mousemove', e => { const p = locate(e); if ((p && hover && p.x === hover.x && p.y === hover.y) || (!p && !hover)) return; hover = p; redraw(); });
    canvas.addEventListener('mouseleave', () => { hover = null; redraw(); });
    canvas.addEventListener('click', e => { const p = locate(e); if (p) handleBoardClick(p.x, p.y); });

    $('#btn-undo').onclick = () => doUndo(false);
    $('#btn-resign').onclick = () => openModal('确认认输', '认输后本局立即结束，确定继续吗？', [
      { label: '再想想' }, { label: '确认认输', primary: true, onClick: resign }
    ]);
    $('#btn-restart').onclick = () => openModal('重新开始', '当前棋局将被清空，确定重新开局吗？', [
      { label: '取消' }, { label: '重新开局', primary: true, onClick: restart }
    ]);
    $('#btn-exit').onclick = () => { location.hash = mode === 'room' ? '#/room/' + room.code : '#/home'; };
    $('#overlay-again').onclick = restart;
    $('#overlay-change').onclick = () => {
      if (!room) return;
      location.hash = '#/room/' + room.code;
      setTimeout(() => toast('在这里修改规则/计时，再点「开始下一局」'), 250);
    };
    $('#overlay-review').onclick = () => $('#board-overlay').classList.add('hidden');
    $('#modal').onclick = e => { if (e.target === $('#modal')) closeModal(); };
    document.addEventListener('keydown', e => {
      if (e.key === 'Escape') closeModal();
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'z') { e.preventDefault(); doUndo(false); }
    });

    // 房间事件
    renderRoomOptions();
    $$('.seat-btn').forEach(b => b.onclick = () => {
      if (!room) return;
      const s = Number(b.dataset.seat);
      const current = mySeatInRoom();
      if (current === s) {
        const oldName = room.members[s] ? room.members[s].name : '';
        promptName('修改昵称', '更新你在房间中的显示名称', oldName, async name => {
          const ok = await saveRoom(draft => { if (draft.members[s]) draft.members[s].name = name; });
          localStorage.setItem('qj_name', name); renderRoom(); playTap();
          if (!ok) toast('改名失败，请重试');
        });
        return;
      }
      if (room.members[s] && room.members[s].id !== clientId) { toast('该座位已有玩家'); return; }
      const applyJoin = async name => {
        const ok = await saveRoom(draft => {
          if (current !== null) draft.members[current] = null;
          draft.members[s] = { id: clientId, name, lastSeen: Date.now() };
        });
        localStorage.setItem('qj_name', name);
        renderRoom(); playTap();
        if (!ok) toast('加入失败，请重试');
      };
      const saved = localStorage.getItem('qj_name');
      if (saved) applyJoin(saved);
      else promptName('加入房间', '请输入你的昵称（1–8 个字符）', '', applyJoin);
    });
    $('#room-leave').onclick = async () => {
      const s = mySeatInRoom();
      if (s === null) return;
      let handedOver = false;
      const ok = await saveRoom(draft => {
        draft.members[s] = null;
        const playing = draft.game && draft.game.status === 'playing';
        // 非对局中房主离开时，把房主身份顺位交给仍在座位上的玩家，
        // 否则房间会永远卡在「只有房主能开下一局」的状态。
        if (!playing && s === 0 && draft.members[1]) {
          draft.members[0] = draft.members[1]; draft.members[1] = null; handedOver = true;
        }
      });
      renderRoom();
      if (ok) toast(handedOver ? '已离开，房主已转交给对方' : '已离开座位');
      else toast('离开失败，请重试');
    };
    $('#room-timer-switch').onclick = async () => {
      if (mySeat !== 0) { toast('仅房主可修改本局配置'); return; }
      const next = !(room.config || DEFAULT_CONFIG).timerEnabled;
      $('#room-timer-switch').classList.toggle('on', next);
      $('#room-timer-switch').setAttribute('aria-checked', String(next));
      $('#timer-options').classList.toggle('hidden', !next);
      playTap();
      const ok = await saveRoom(draft => { draft.config.timerEnabled = next; });
      if (!ok) toast('计时设置失败，请重试');
      renderRoom();
    };
    $$('#time-mode-row button').forEach(b => b.onclick = () => setTimeMode(b.dataset.mode));
    $$('#game-time-quick button').forEach(b => b.onclick = () => setGameMinutes(Number(b.dataset.min)));
    $$('#move-time-quick button').forEach(b => b.onclick = () => setMoveMinutes(Number(b.dataset.min)));
    $$('#increment-time-quick button').forEach(b => b.onclick = () => setIncrementSec(Number(b.dataset.sec)));
    $('#game-minutes').onchange = () => setGameMinutes($('#game-minutes').value);
    $('#move-minutes').onchange = () => setMoveMinutes($('#move-minutes').value);
    $('#increment-sec').onchange = () => setIncrementSec($('#increment-sec').value);
    $('#room-start').onclick = () => startRoomGame(false);
    $('#room-shuffle').onclick = () => startRoomGame(true);
    $('#room-continue').onclick = () => {
      if (!room.game) return;
      window.history.replaceState(null, '', location.pathname + location.search + '#/game/room/' + room.code);
      enterGameView();
    };

    /* 棋局洞察：对局页入口已移除，统一从顶部导航进入；仍可用「载入当前对局」 */
    $('#insight-load-current').onclick = insightLoadCurrent;
    $('#insight-demo').onclick = () => { $('#insight-input').value = 'H8H9J9I8J8I7H7J10I9J7K8I10'; toast('已填入示例棋谱'); };
    $('#insight-start').onclick = insightStart;
    $('#insight-first').onclick = () => { insightPos = 0; insightRender({ scrollList: true }); };
    $('#insight-prev').onclick = () => { insightPos = Math.max(0, insightPos - 1); insightRender({ scrollList: true }); };
    $('#insight-next').onclick = () => { insightPos = Math.min(insightMoves.length, insightPos + 1); insightRender({ scrollList: true }); };
    $('#insight-last').onclick = () => { insightPos = insightMoves.length; insightRender({ scrollList: true }); };
    $('#insight-export-pdf').onclick = exportInsightPDF;
    $('#insight-reedit').onclick = () => {
      if (insightWorker) insightWorker.postMessage({ cmd: 'halt' });
      insightToken++;
      $('#insight-work').classList.add('hidden');
      $('#insight-entry').classList.remove('hidden');
    };
  }

  // 补一个白方玩家卡片（HTML 中位于侧栏后动态插入，保证布局对称）
  function ensureWhiteCard() {
    const top = $('#player-top');
    const white = document.createElement('aside');
    white.className = 'player-card'; white.id = 'player-white';
    white.innerHTML = '<div class="player-avatar white"><span>●</span></div><div class="player-main"><div class="player-name">白方 <span class="turn-pill">思考中</span></div><div class="player-sub">后手 · WHITE</div></div><div class="player-clock"><span class="clock-time">--:--</span><span class="clock-move"></span><span class="clock-ring"><svg viewBox="0 0 40 40"><circle cx="20" cy="20" r="17"/><circle class="progress" cx="20" cy="20" r="17"/></svg></span></div>';
    const side = $('.side-column');
    side.insertBefore(white, side.firstChild);
  }

  ensureWhiteCard(); bind(); renderHome();
  // 注册 Service Worker：即使将来部署到不能自定义响应头的静态托管，
  // 也能在浏览器端补写 COOP/COEP/CORP，保住 Rapfi 多线程所需的隔离环境。
  // 当前 server.js 已注入这些头，因此这里失败也不影响现有功能。
  if ('serviceWorker' in navigator) {
    navigator.serviceWorker.register('sw.js?v=1').catch(function () {});
  }
  // 在线状态心跳与本地时效刷新（不依赖云端轮询，离线状态也能及时翻转）
  setInterval(heartbeat, 5000);
  setInterval(refreshPresenceUI, 5000);
  restoreAuth().then(initialRoute);
})();
