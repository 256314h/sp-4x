/* ============================================================
 * app.js —— 训练台交互层
 * 数据源优先级：Android 原生桥(Native) > OKX 直连 > 本地合成
 * ============================================================ */
(function () {
  'use strict';

  var E = window.Engine;
  var SYMS = E.SYMBOLS;
  var $ = function (s) { return document.querySelector(s); };
  var NATIVE = typeof window.Native !== 'undefined';
  var WEBAPP = (function () { try { return location.protocol === 'http:' || location.protocol === 'https:'; } catch (e) { return false; } })();

  var U = {
    sym: 'BTCUSDT', tf: '15m', lev: 10, mode: 'isolated', type: 'market', pct: 0.25,
    tab: 'pos', klines: {}, src: 'synthetic', lastPx: 0, prevPx: 0, pending: null,
    cursor: null, dirty: true, chartW: 0, chartH: 0, perturb: {}
  };

  U.server = 'http://192.168.0.100:8790';
  try {
    if (location.protocol === 'http:' || location.protocol === 'https:') {
      U.server = location.origin;                       // 网页版：同源，直接用本机后台的行情代理
    } else {
      U.server = (localStorage.getItem('sim.server') || U.server).replace(/\/+$/, '');
    }
  } catch (e) {}

  var TFS = [['1m', '1分'], ['5m', '5分'], ['15m', '15分'], ['30m', '30分'], ['60m', '60分'], ['120m', '120分'], ['1D', '日'], ['1W', '周'], ['1M', '月']];

  function fmt(n, d) {
    if (n === null || n === undefined || isNaN(n)) return '--';
    d = d === undefined ? 2 : d;
    return Number(n).toLocaleString('en-US', { minimumFractionDigits: d, maximumFractionDigits: d });
  }
  function fmtPx(p) {
    if (!p) return '--';
    if (p >= 1000) return fmt(p, 1);
    if (p >= 10) return fmt(p, 2);
    if (p >= 1) return fmt(p, 4);
    return fmt(p, 5);
  }
  function toast(msg) {
    var t = $('#toast'); t.textContent = msg; t.classList.add('show');
    clearTimeout(t._h); t._h = setTimeout(function () { t.classList.remove('show'); }, 1700);
  }
  function buzz(ms) { try { NATIVE && Native.vibrate && Native.vibrate(ms || 12); } catch (e) {} }

  /* ===================== 行情 ===================== */
  var Market = {
    prices: {}, chg: {},
    live: function (sym) { return (this.prices[sym] || 0) > 0; },
    init: function () {
      var self = this;
      if (U.server) {
        this.fetchBackend();
        setInterval(function () { self.fetchBackend(); }, 1000);
      }
      if (NATIVE) { this.pull(); setInterval(this.pull.bind(this), 1000); return; }
      this.tryFetch();
      setInterval(this.tryFetch.bind(this), 5000);
    },

    // 走电脑后台代理（电脑有代理，能拉 OKX；手机只要连上局域网就行）
    fetchBackend: function () {
      var self = this;
      if (R && (R.on || R.loading)) return;   // 回放中/加载中：实时价会覆盖回放价
      if (!U.server || this._bgBusy) return;
      this._bgBusy = true;
      fetch(U.server + '/api/market/prices', { cache: 'no-store' })
        .then(function (r) { return r.json(); })
        .then(function (d) {
          if (!d || !d.ok || !d.prices) throw new Error('bad');
          Object.keys(d.prices).forEach(function (k) {
            if (d.prices[k] > 0) self.prices[k] = d.prices[k];
          });
          Object.keys(d.chg || {}).forEach(function (k) {
            if (typeof d.chg[k] === 'number') self.chg[k] = d.chg[k];
          });
          if (!R.on) U.src = 'backend';
          U.stale = !!d.stale;
          self._bgFail = 0;
        })
        .catch(function () {
          self._bgFail = (self._bgFail || 0) + 1;
          if (self._bgFail > 3 && U.src === 'backend') U.src = NATIVE ? 'okx' : 'synthetic';
        })
        .then(function () { self._bgBusy = false; });
    },
    // Android：从原生桥读内存缓存（Java 每秒拉 OKX）
    pull: function () {
      if (R && (R.on || R.loading)) return;
      try {
        var raw = Native.tickJson && Native.tickJson();
        if (raw) {
          var p = JSON.parse(raw);
          if (p && p.__ok && !R.on) U.src = 'okx';
          if (p && p.__chg) { Market.chg = p.__chg; delete p.__chg; }
          delete p.__ok;
          Object.keys(p).forEach(function (k) { if (typeof p[k] === 'number') Market.prices[k] = p[k]; });
        }
      } catch (e) {}
    },
    // 浏览器：直连 OKX（file:// 下会被 CORS 拦，失败即合成）
    tryFetch: function () {
      var self = this;
      var insts = Object.keys(SYMS).map(function (k) { return SYMS[k].inst; });
      fetch('https://www.okx.com/api/v5/market/tickers?instType=SWAP', { cache: 'no-store' })
        .then(function (r) { return r.json(); })
        .then(function (d) {
          if (!d || d.code !== '0') throw new Error('bad');
          var map = {}, chg = {};
          d.data.forEach(function (row) {
            map[row.instId] = +row.last;
            var o = +row.open24h;
            if (o > 0) chg[row.instId] = (+row.last / o - 1) * 100;
          });
          Object.keys(SYMS).forEach(function (k) {
            if (map[SYMS[k].inst]) {
              self.prices[k] = map[SYMS[k].inst];
              if (chg[SYMS[k].inst] !== undefined) self.chg[k] = chg[SYMS[k].inst];
              U.src = 'okx';
            }
          });
        })
        .catch(function () { if (U.src !== 'okx') U.src = 'synthetic'; });
    },
    price: function (sym) {
      var p = this.prices[sym];
      if (p > 0) return p;
      return E.px(sym);
    },
    // 合成行情：懒生成的随机游走（离线也能练，且不跳变）
    synth: function (sym, n) {
      var base = this.price(sym) || SYMS[sym].px;
      var arr = [];
      var t = Math.floor(Date.now() / 1000);
      var stepSec = { '1m': 60, '5m': 300, '15m': 900, '1H': 3600, '4H': 14400, '1D': 86400 }[U.tf] || 900;
      t = t - (t % stepSec);
      var seed = 0; for (var i = 0; i < sym.length; i++) seed = (seed * 31 + sym.charCodeAt(i)) % 99991;
      var rnd = function () { seed = (seed * 1103515245 + 12345) % 2147483648; return seed / 2147483648; };
      var p = base;
      for (var j = n - 1; j >= 0; j--) {
        var o = p, c = o * (1 + (rnd() - 0.5) * 0.008);
        var hi = Math.max(o, c) * (1 + rnd() * 0.003);
        var lo = Math.min(o, c) * (1 - rnd() * 0.003);
        arr.push([(t - j * stepSec) * 1000, o, hi, lo, c, rnd() * 900 + 40]);
        p = c;
      }
      return arr;
    }
  };

  function klines(sym, tf, cb) {
    var key = sym + '|' + tf;
    if (U.klines[key] && U.klines[key].length > 30) { cb(U.klines[key]); return; }
    var done = function (arr) { if (arr && arr.length) { U.klines[key] = arr; cb(arr); } };

    if (U.server) {
      fetch(U.server + '/api/market/klines?symbol=' + sym + '&bar=' + tf, { cache: 'no-store' })
        .then(function (r) { return r.json(); })
        .then(function (d) {
          if (d && d.klines && d.klines.length) {
            U.src = 'backend';
            done(d.klines);
            return;
          }
          throw new Error('empty');
        })
        .catch(function () { klinesFallback(); });
      return;
    }

    function klinesFallback() {
    if (NATIVE && Native.klinesJson) {
      try {
        var raw = Native.klinesJson(sym, tf);
        if (raw) {
          var arr = JSON.parse(raw);
          if (arr && arr.length) { done(arr); Native.requestKlines && Native.requestKlines(sym, tf); return; }
        }
      } catch (e) {}
      try { Native.requestKlines && Native.requestKlines(sym, tf); } catch (e) {}
      done(Market.synth(sym, 220));
      return;
    }
    var inst = SYMS[sym].inst;
    fetch('https://www.okx.com/api/v5/market/candles?instId=' + inst + '&bar=' + tf + '&limit=200', { cache: 'no-store' })
      .then(function (r) { return r.json(); })
      .then(function (d) {
        if (!d || d.code !== '0') throw new Error('bad');
        var arr = d.data.map(function (r) {
          return [+r[0], +r[1], +r[2], +r[3], +r[4], +r[5]];
        }).reverse();
        U.src = 'okx';
        done(arr);
      })
      .catch(function () { U.src = 'synthetic'; done(Market.synth(sym, 220)); });
    }
  }

  // 原生桥刷新完成回调
  window.__onKlines = function (sym, tf, json) {
    try {
      var arr = typeof json === 'string' ? JSON.parse(json) : json;
      if (arr && arr.length) { U.klines[sym + '|' + tf] = arr; if (sym === U.sym && tf === U.tf) { U.dirty = true; draw(); } }
    } catch (e) {}
  };

  /* ===================== 历史回放（随机 30 日区间 · 多周期联动） ===================== */
  var PACK = (typeof window !== 'undefined' && window.REPLAY_PACK) || null;
  var SEGS = (typeof window !== 'undefined' && window.SEGMENTS) || null;

  function pad3(n) { n = '' + n; while (n.length < 3) n = '0' + n; return n; }

  // 按需加载单段数据（200 段拆文件，避免一次解析几十 MB）
  function loadSegmentFile(id, cb) {
    var sc = document.createElement('script');
    sc.src = 'segments/s' + pad3(id) + '.js';
    var done = false;
    sc.onload = function () {
      if (done) return; done = true;
      var pl = window.SEG_PAYLOAD || null;
      window.SEG_PAYLOAD = null;
      try { sc.parentNode && sc.parentNode.removeChild(sc); } catch (e) {}
      cb(pl);
    };
    sc.onerror = function () {
      if (done) return; done = true;
      try { sc.parentNode && sc.parentNode.removeChild(sc); } catch (e) {}
      cb(null);
    };
    document.head.appendChild(sc);
  }

  var BAR_SEC = { '1m': 60, '5m': 300, '15m': 900, '1H': 3600, '4H': 14400, '1D': 86400 };

  var R = {
    on: false, sym: '', bar: '', start: 0, end: 0, cursor: 0,
    data: [], idx: 0, speed: 1, playing: false, timer: null, acc: 0, loading: false,
    packIdx: 0, seg: null, packMode: false, _cache: {},

    active: function () { return this.on && this.sym === U.sym; },
    sec: function (bar) { return (BAR_SEC[bar || this.bar] || 900) * 1000; },

    // 随机抽一段：默认 30 天，落在近 3 年内（避开最近 1 天，免得不完整）
    open: function (segId) {
      if (this.loading) return;

      // 200 段模式：随机抽一段，按需加载单个文件
      if (SEGS && SEGS.length) {
        var self0 = this;
        var meta = segId
          ? (SEGS.filter(function (m) { return m.id === segId; })[0] || SEGS[0])
          : SEGS[Math.floor(Math.random() * SEGS.length)];
        if (this._cache[meta.id]) { this.packMode = true; this.applySegment(this._cache[meta.id]); return; }
        U.src = 'replay-loading';
        this.loading = true;
        loadSegmentFile(meta.id, function (pl) {
          self0.loading = false;
          if (!pl) { U.src = 'backend'; toast('数据加载失败，换一段试试'); return; }
          self0._cache[meta.id] = pl;
          self0.packMode = true;
          self0.applySegment(pl);
        });
        return;
      }

      // 旧单包模式（兼容）
      if (PACK && PACK.segments && PACK.segments.length) {
        var seg = PACK.segments[this.packIdx % PACK.segments.length];
        this.packIdx++;
        this.packMode = true;
        this.applySegment(seg);
        return;
      }
      this.packMode = false;
      var now = Date.now();
      var end = now - 86400000 - Math.floor(Math.random() * 3 * 365 * 86400000);
      this.sym = U.sym;
      this.start = end - 30 * 86400000;
      this.end = end;
      this.cursor = this.start;
      this.on = false;
      this.playing = true; this.speed = 1; this.acc = 0;
      U.src = 'replay-loading';
      this.loadBar(U.tf, true);
    },

    applySegment: function (seg) {
      this.seg = seg;
      this.sym = seg.symbol;
      U.sym = seg.symbol;
      renderSyms();
      this.start = seg.start;
      this.end = seg.end;
      this.cursor = seg.start;
      this.on = false;
      this.playing = true; this.speed = 1; this.acc = 0;
      this.applyBar(U.tf, true);
      var d0 = new Date(seg.start), d1 = new Date(seg.end);
      var tot = (SEGS && SEGS.length) ? ('/' + SEGS.length) : '';
      toast('离线段 #' + seg.id + tot + ' · ' + seg.symbol.replace('USDT', '') + ' ' +
            (d0.getMonth() + 1) + '/' + d0.getDate() + ' → ' +
            (d1.getMonth() + 1) + '/' + d1.getDate());
    },

    // 离线包模式：直接从内存取该周期数据
    applyBar: function (bar, reset) {
      if (!R.packMode) { R.loadBar(bar, reset); return; }
      var d = dataForBar(R.seg, bar);
      if (d.length < 5) {
        if (bar === '1M') { try { toast('这段只有 30 天，月K不足，已切到日线'); } catch (e) {} bar = '1D'; d = dataForBar(R.seg, '1D'); }
        else if (bar === '1W') { try { toast('月K/周K需要更长行情，已切到日线'); } catch (e) {} bar = '1D'; d = dataForBar(R.seg, '1D'); }
        else { bar = '15m'; d = dataForBar(R.seg, '15m'); }
      }
      if (d.length < 20) { toast('这段没有数据'); return; }
      R.bar = bar;
      R.data = d;
      if (R.seg && R.seg.symbol) { R.sym = R.seg.symbol; U.sym = R.seg.symbol; }
      var idx = 0;
      if (reset) {
        for (var i2 = 0; i2 < d.length; i2++) { if (d[i2][0] >= R.start) { idx = i2; break; } }
        if (idx < 1) idx = Math.min(60, d.length - 2);
      } else {
        idx = 0;
        var bestDist = Infinity;
        for (var j2 = 0; j2 < d.length; j2++) {
          var dist = Math.abs(d[j2][0] - R.cursor);
          if (dist < bestDist) { bestDist = dist; idx = j2; }
        }
      }
      R.idx = Math.max(1, Math.min(idx, d.length - 1));
      R.on = true;
      U.src = 'replay';
      U.klines[R.sym + '|' + bar] = d;
      Engine.setClock(d[R.idx - 1][0] / 1000);
      Market.prices[R.sym] = d[R.idx - 1][4];
      R.syncCtx();
      R.render();
      if (typeof R.start === 'function') R.start();
      try { R.render(); draw(); } catch (e) {}
    try { syncActions(); renderStat(); } catch (e) {}
    refresh(true);
    },

  syncCtx: function () {
      try {
        Engine.setCtx({
          segId: this.seg ? this.seg.id : 0,
          tf: this.bar,
          data: this.data,
          idx: Math.max(0, this.idx - 1)
        });
      } catch (e) {}
    },

    // 载入指定周期的数据窗口：[start,end]；细周期（1m/5m）按 cursor 附近截取
    loadBar: function (bar, reset) {
      var self = this, sym = this.sym, ms = this.sec(bar), CH = 600;
      var lo, hi;
      if (reset) {
        lo = this.start - 200 * ms;                       // 起点往前铺 200 根做背景
      } else {
        lo = Math.max(this.start - 200 * ms, this.cursor - 400 * ms);
      }
      hi = Math.min(this.end, lo + CH * ms);
      this.loading = true;
      fetch(U.server + '/api/replay/window?symbol=' + sym + '&bar=' + bar +
            '&start=' + Math.round(lo) + '&end=' + Math.round(hi), { cache: 'no-store' })
        .then(function (r) { return r.json(); })
        .then(function (d) {
          self.loading = false;
          if (!d || !d.klines || d.klines.length < 20) {
            if (self.on) U.src = 'replay'; else U.src = 'backend';
            toast('这段没有足够数据');
            return;
          }
          self.bar = bar;
          self.data = d.klines;
          var idx = 0;
          if (reset || !self.on) {
            for (var j = 0; j < self.data.length; j++) {
              if (self.data[j][0] >= self.start) { idx = j; break; }
            }
            if (idx < 1) idx = Math.min(60, self.data.length - 2);
            self.cursor = self.data[idx][0];
          } else {
            idx = self.data.length - 1;
            for (var i = 0; i < self.data.length; i++) {
              if (self.data[i][0] > self.cursor) { idx = i; break; }
            }
          }
          self.idx = Math.max(1, Math.min(idx, self.data.length - 1));
          self.on = true;
          U.src = 'replay';
          U.klines[sym + '|' + bar] = self.data;
          Engine.setClock(self.data[self.idx - 1][0] / 1000);
          Market.prices[sym] = self.data[self.idx - 1][4];
          self.render(); self.start(); refresh(true);
          if (reset) {
            var d0 = new Date(self.data[0][0]), d1 = new Date(self.end);
            toast('随机段 ' + (d0.getMonth() + 1) + '/' + d0.getDate() + ' → ' +
                  (d1.getMonth() + 1) + '/' + d1.getDate() + '（30 天）');
          }
        })
        .catch(function () { self.loading = false; U.src = 'backend'; toast('历史数据拉取失败（后台没开？）'); });
    },

    // 切周期：保持时间点不变，换该周期的数据
    switchBar: function (bar) {
      if (!this.on || this.bar === bar || this.loading) return;
      this.cursor = this.data[this.idx - 1] ? this.data[this.idx - 1][0] : this.cursor;
      if (this.packMode) { this.applyBar(bar, false); return; }
      U.src = 'replay-loading';
      this.loadBar(bar, false);
    },

    appendMore: function () {
      if (this.loading) return;
      var self = this, ms = this.sec(this.bar);
      var lo = this.data.length ? this.data[this.data.length - 1][0] : this.cursor;
      var hi = Math.min(this.end, lo + 600 * ms);
      if (hi <= lo) return;
      this.loading = true;
      fetch(U.server + '/api/replay/window?symbol=' + this.sym + '&bar=' + this.bar +
            '&start=' + Math.round(lo) + '&end=' + Math.round(hi), { cache: 'no-store' })
        .then(function (r) { return r.json(); })
        .then(function (d) {
          self.loading = false;
          if (!d || !d.klines || !d.klines.length) { self.playing = false; self.render(); return; }
          var last = self.data.length ? self.data[self.data.length - 1][0] : 0;
          d.klines.forEach(function (k) { if (k[0] > last) self.data.push(k); });
          U.klines[self.sym + '|' + self.bar] = self.data;
          if (self._resume) { self._resume = false; self.playing = true; }
          self.render();
        })
        .catch(function () { self.loading = false; });
    },

    start: function () {
      var self = this;
      this.stop();
      this.timer = setInterval(function () {
        if (!self.playing || self.loading) return;
        if (typeof Gym !== 'undefined' && Gym.on) return;   // 闯关是手动逐根
        self.acc += self.speed * 0.1;
        var n = 0;
        while (self.acc >= 1 && n < 60) { self.advance(); self.acc -= 1; n++; }
      }, 100);
    },
    stop: function () { if (this.timer) { clearInterval(this.timer); this.timer = null; } },

    advance: function () {
      if (this.idx >= this.data.length - 1) {
        if (this.loading) return;
        var lastTs = this.data[this.data.length - 1][0];
        if (!this.packMode && lastTs < this.end - this.sec(this.bar) * 2) {
          this._resume = true;
          this.appendMore();
          return;
        }
        this.playing = false; this.render();
        toast('30 天区间走完了 · 点「换一段」再来');
        return;
      }
      var k = this.data[this.idx];
      this.cursor = k[0];
      Engine.setClock(k[0] / 1000);
      Market.prices[U.sym] = k[4];
      var pp = {}; pp[U.sym] = k[4];
      Engine.tick(pp);
      this.idx++;
      this.syncCtx();
      this.render();
      if (typeof Gym !== 'undefined' && Gym.on) {
        if (this.idx >= Gym.endIdx - 1) { Gym.finish(); }
        else { Gym.syncHud(); }
      }
      renderPrice();
    try { syncActions(); } catch (e) {}
    try { renderStat(); } catch (e) {}
    try { renderTfRow(); } catch (e) {}
      renderSegInfo();
      U.dirty = true; draw();
    },

    exit: function () {
      var hadPos = E.snapshot().positions.length > 0;
      this.on = false; this.stop(); this.playing = false;
      Engine.setClock(null);
      try { Engine.setCtx(null); } catch (e) {}
      U.src = 'backend';
      this.render(); refresh(true);
      if (hadPos) toast('已退出回放，持仓按实时价继续');
    },

    render: function () {
      var barEl = $('#rbar'), src = $('#src');
      if (!this.on) {
        barEl.classList.add('hidden');
        src.classList.remove('replay');
        return;
      }
      barEl.classList.remove('hidden');
      src.classList.add('replay');
      src.textContent = '回放 · ' + (this.bar || U.tf);
      $('#rpPlay').textContent = this.playing ? '\u23f8' : '\u25b6';
      $('#rpSpeed').textContent = this.speed + 'x';
      var t = (this.data[this.idx - 1] || [0])[0] || this.cursor;
      var d = new Date(t);
      $('#rpPos').textContent = (d.getMonth() + 1) + '/' + d.getDate() + ' ' +
        ('0' + d.getHours()).slice(-2) + ':' + ('0' + d.getMinutes()).slice(-2) +
        ' · ' + this.idx + '/' + this.data.length;
      var total = Math.max(1, this.end - this.start);
      var done = Math.max(0, Math.min(1, (t - this.start) / total));
      $('#rpProg').style.width = (done * 100).toFixed(1) + '%';
      $('#rbar').title = '进度 ' + (done * 100).toFixed(0) + '%';
    }
  };

  /* ===================== 图表 ===================== */
  var cv = $('#chart'), ctx = cv.getContext('2d');
  function fit() {
    var dpr = window.devicePixelRatio || 1;
    var w = cv.clientWidth || cv.parentElement.clientWidth;
    var h = cv.clientHeight || cv.parentElement.clientHeight;
    if (!w || !h) return;
    cv.width = Math.round(w * dpr); cv.height = Math.round(h * dpr);
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    U.chartW = w; U.chartH = h; U.dirty = true;
  }

  // 把 base 每 k 根合成一根（用于 30分/120分/周/月）
  function kdjCalc(data, n, m1, m2) {
    n = n || 9; m1 = m1 || 3; m2 = m2 || 3;
    var K = [], D = [], J = [], k = 50, d = 50;
    for (var i = 0; i < data.length; i++) {
      var st = Math.max(0, i - n + 1), hh = -Infinity, ll = Infinity;
      for (var j = st; j <= i; j++) { hh = Math.max(hh, data[j][2]); ll = Math.min(ll, data[j][3]); }
      var rsv = (hh === ll) ? 50 : (data[i][4] - ll) / (hh - ll) * 100;
      k = ((m1 - 1) * k + rsv) / m1;
      d = ((m2 - 1) * d + k) / m2;
      K.push(k); D.push(d); J.push(3 * k - 2 * d);
    }
    return { K: K, D: D, J: J };
  }

  function synthBars(base, k) {
    if (!base || !base.length) return [];
    var out = [];
    for (var i = 0; i + k <= base.length; i += k) {
      var hi = -Infinity, lo = Infinity, vol = 0;
      for (var j = i; j < i + k; j++) {
        hi = Math.max(hi, base[j][2]);
        lo = Math.min(lo, base[j][3]);
        vol += base[j][5];
      }
      out.push([base[i][0], base[i][1], hi, lo, base[i + k - 1][4], vol]);
    }
    return out;
  }

  function dataForBar(seg, bar) {
    if (!seg || !seg.bars) return [];
    var d = seg.bars[bar];
    if (d && d.length) return d;
    if (bar === '30m' && seg.bars['15m']) return synthBars(seg.bars['15m'], 2);
    if (bar === '120m' && seg.bars['1H']) return synthBars(seg.bars['1H'], 2);
    if (bar === '60m' && seg.bars['1H']) return seg.bars['1H'];
    if (bar === '1W' && seg.bars['1D']) return synthBars(seg.bars['1D'], 5);
    if (bar === '1M' && seg.bars['1D']) return synthBars(seg.bars['1D'], 30);
    return [];
  }

  function draw() {
    // 强制用当前段的当前周期数据（防选段后还画上一段）
    try {
      if (R.seg && R.seg.bars && R.seg.bars[R.bar] && R.seg.bars[R.bar] !== R.data) {
        R.data = R.seg.bars[R.bar];
        R.sym = R.seg.symbol;
        U.sym = R.seg.symbol;
      }
    } catch (e) {}
    if (!U.dirty) return;
    U.dirty = false;
    var W = U.chartW || cv.clientWidth, H = U.chartH || cv.clientHeight;
    if (!W || !H) return;
    ctx.clearRect(0, 0, W, H);
    var data = R.active() ? R.data.slice(0, Math.max(2, R.idx)) : (U.klines[U.sym + '|' + U.tf] || []);
    if (!data.length) { ctx.fillStyle = '#5a6676'; ctx.font = '12px sans-serif'; ctx.fillText('加载行情…', 12, H / 2); return; }

    var padR = 56, padL = 8, padT = 8, padB = 16;
    var volH = Math.max(16, H * 0.11);
    var kdjH = Math.max(54, H * 0.24);
    var w = W - padL - padR, h = H - padT - padB - volH - kdjH - 14;
    var show = data.slice(-Math.min(data.length, Math.max(30, Math.floor(w / 4.2))));
    var lo = Infinity, hi = -Infinity, vmax = 0;
    show.forEach(function (k) { lo = Math.min(lo, k[3]); hi = Math.max(hi, k[2]); vmax = Math.max(vmax, k[5]); });

    var snap = E.snapshot();
    var pos = snap.positions.filter(function (p) { return p.symbol === U.sym; })[0];
    var extra = [Market.price(U.sym)];
    if (pos) extra.push(pos.entry);   // 强平线不参与 Y 轴范围（否则 K 线被压扁）
    snap.orders.filter(function (o) { return o.symbol === U.sym; }).forEach(function (o) { extra.push(o.price); });
    extra.forEach(function (v) { if (v > 0 && isFinite(v)) { lo = Math.min(lo, v); hi = Math.max(hi, v); } });

    var pad = (hi - lo) * 0.07 || 1; lo -= pad; hi += pad;
    var yOf = function (v) { return padT + h - (v - lo) / (hi - lo) * h; };
    var bw = w / show.length, cw = Math.max(1, bw * 0.66);

    // 网格
    ctx.strokeStyle = 'rgba(255,255,255,.075)'; ctx.lineWidth = 1;
    ctx.font = '10px -apple-system,sans-serif'; ctx.fillStyle = '#7f8b9c';
    for (var i = 0; i <= 4; i++) {
      var v = lo + (hi - lo) * i / 4, yy = yOf(v);
      ctx.beginPath(); ctx.moveTo(padL, yy); ctx.lineTo(padL + w, yy); ctx.stroke();
      ctx.fillText(fmtPx(v), padL + w + 6, yy + 3);
    }

    // MA
    var ma = function (n) {
      var out = [], sum = 0;
      for (var i = 0; i < data.length; i++) {
        sum += data[i][4];
        if (i >= n) sum -= data[i - n][4];
        out.push(i >= n - 1 ? sum / n : null);
      }
      return out;
    };
    var s0 = data.length - show.length;
    var drawMA = function (arr, color, lw) {
      ctx.strokeStyle = color; ctx.lineWidth = lw || 1; ctx.beginPath();
      var started = false;
      for (var i = 0; i < show.length; i++) {
        var val = arr[s0 + i]; if (val == null) continue;
        var x = padL + bw * i + bw / 2, yy = yOf(val);
        if (!started) { ctx.moveTo(x, yy); started = true; } else ctx.lineTo(x, yy);
      }
      ctx.stroke();
    };
    drawMA(ma(5), 'rgba(240,185,11,.9)', 1.4);
    drawMA(ma(15), 'rgba(59,130,246,.75)', 1.2);
    drawMA(ma(30), 'rgba(168,85,247,.7)', 1.2);

    // ---- KDJ 副图 ----
    var kd = kdjCalc(data, 9, 3, 3);
    var ky = padT + h + 8 + volH + 6;
    ctx.fillStyle = 'rgba(255,255,255,.025)';
    ctx.fillRect(padL, ky, w, kdjH);
    [20, 50, 80].forEach(function (v) {
      var yy = ky + kdjH - v / 100 * kdjH;
      ctx.strokeStyle = 'rgba(255,255,255,.08)'; ctx.lineWidth = 1;
      ctx.beginPath(); ctx.moveTo(padL, yy); ctx.lineTo(padL + w, yy); ctx.stroke();
    });
    var kdjY = function (v) { return ky + kdjH - Math.max(0, Math.min(100, v)) / 100 * kdjH; };
    var drawKLine = function (arr, color) {
      ctx.strokeStyle = color; ctx.lineWidth = 1.2; ctx.beginPath();
      var started = false;
      for (var i = 0; i < show.length; i++) {
        var val = arr[s0 + i]; if (val == null) continue;
        var x = padL + bw * i + bw / 2, yy = kdjY(val);
        if (!started) { ctx.moveTo(x, yy); started = true; } else ctx.lineTo(x, yy);
      }
      ctx.stroke();
    };
    drawKLine(kd.K, 'rgba(240,185,11,.95)');
    drawKLine(kd.D, 'rgba(59,130,246,.9)');
    drawKLine(kd.J, 'rgba(168,85,247,.9)');
    ctx.font = '9px sans-serif'; ctx.fillStyle = '#7f8b9c';
    ctx.fillText('KDJ(9,3,3)', padL + 2, ky + 10);
    var lk = kd.K[kd.K.length - 1] || 0, ld = kd.D[kd.D.length - 1] || 0, lj = kd.J[kd.J.length - 1] || 0;
    ctx.fillStyle = 'rgba(240,185,11,.95)'; ctx.fillText('K ' + lk.toFixed(1), padL + w - 118, ky + 10);
    ctx.fillStyle = 'rgba(59,130,246,.9)';   ctx.fillText('D ' + ld.toFixed(1), padL + w - 76, ky + 10);
    ctx.fillStyle = 'rgba(168,85,247,.9)';   ctx.fillText('J ' + lj.toFixed(1), padL + w - 34, ky + 10);

    // K 线
    show.forEach(function (k, i) {
      var o = k[1], hi2 = k[2], lo2 = k[3], c = k[4];
      var x = padL + bw * i + bw / 2;
      var up = c >= o;
      ctx.strokeStyle = up ? '#0ecb81' : '#f6465d';
      ctx.fillStyle = up ? 'rgba(14,203,129,.9)' : 'rgba(246,70,93,.9)';
      ctx.beginPath(); ctx.moveTo(x, yOf(hi2)); ctx.lineTo(x, yOf(lo2)); ctx.stroke();
      var y1 = yOf(o), y2 = yOf(c);
      ctx.fillRect(x - cw / 2, Math.min(y1, y2), cw, Math.max(1.2, Math.abs(y2 - y1)));
    });

    // 成交量
    var volTop = padT + h + 6;
    ctx.fillStyle = 'rgba(255,255,255,.05)';
    ctx.fillRect(padL, volTop, w, volH);
    show.forEach(function (k, i) {
      var vh = vmax ? (k[5] / vmax) * (volH - 2) : 0;
      var x = padL + bw * i + bw / 2;
      ctx.fillStyle = k[4] >= k[1] ? 'rgba(14,203,129,.4)' : 'rgba(246,70,93,.4)';
      ctx.fillRect(x - cw / 2, volTop + volH - vh, cw, vh);
    });

    // 现价线
    var lastP = Market.price(U.sym), py = yOf(lastP);
    ctx.strokeStyle = 'rgba(255,255,255,.22)'; ctx.setLineDash([3, 3]);
    ctx.beginPath(); ctx.moveTo(padL, py); ctx.lineTo(padL + w, py); ctx.stroke(); ctx.setLineDash([]);
    ctx.fillStyle = (Market.chg[U.sym] !== undefined ? Market.chg[U.sym] : (lastP - (show[0][1] || lastP))) >= 0 ? '#0ecb81' : '#f6465d';
    ctx.fillRect(padL + w + 2, py - 7, padR - 4, 14);
    ctx.fillStyle = '#04070a'; ctx.font = 'bold 10px -apple-system,sans-serif';
    ctx.fillText(fmtPx(lastP), padL + w + 6, py + 3.5);

    // 持仓 / 强平 / 挂单
    var line = function (v, color, label, dash) {
      if (!v || !isFinite(v)) return;
      var yy = yOf(v); if (yy < padT - 1 || yy > padT + h + 1) return;
      ctx.strokeStyle = color; ctx.lineWidth = 1; ctx.setLineDash(dash || [6, 4]);
      ctx.beginPath(); ctx.moveTo(padL, yy); ctx.lineTo(padL + w, yy); ctx.stroke(); ctx.setLineDash([]);
      ctx.fillStyle = color; ctx.font = '10px -apple-system,sans-serif';
      var tw = ctx.measureText(label).width;
      ctx.fillText(label, padL + w - tw - 3, yy - 3);
    };
    if (pos) {
      line(pos.entry, pos.side > 0 ? 'rgba(14,203,129,.9)' : 'rgba(246,70,93,.9)',
        (pos.side > 0 ? '多' : '空') + ' ' + pos.leverage.toFixed(0) + 'x  ' + fmtPx(pos.entry));
      line(pos.liq, 'rgba(255,159,67,.9)', '强平 ' + fmtPx(pos.liq), [2, 3]);
    }
    snap.orders.filter(function (o) { return o.symbol === U.sym; })
      .forEach(function (o) { line(o.price, 'rgba(240,185,11,.85)', '限价 ' + fmtPx(o.price)); });

    // 闯关下单标记（▲ 多 / ▼ 空）
    if (typeof Gym !== 'undefined' && Gym.on) {
      var fx = (E.state().fills) || [];
      var secMs = (R.sec ? R.sec(R.bar) : 900) * 1000;
      fx.forEach(function (f) {
        for (var i3 = 0; i3 < show.length; i3++) {
          if (Math.abs(show[i3][0] - f.ts * 1000) < secMs) {
            var x3 = padL + bw * i3 + bw / 2;
            ctx.fillStyle = f.side > 0 ? '#0ecb81' : '#f6465d';
            ctx.beginPath();
            if (f.side > 0) {
              ctx.moveTo(x3, yOf(show[i3][3]) + 4);
              ctx.lineTo(x3 - 4, yOf(show[i3][3]) + 11);
              ctx.lineTo(x3 + 4, yOf(show[i3][3]) + 11);
            } else {
              ctx.moveTo(x3, yOf(show[i3][2]) - 4);
              ctx.lineTo(x3 - 4, yOf(show[i3][2]) - 11);
              ctx.lineTo(x3 + 4, yOf(show[i3][2]) - 11);
            }
            ctx.closePath(); ctx.fill();
            break;
          }
        }
      });
    }

    // 十字光标
    if (U.cursor != null) {
      var cx = padL + U.cursor * bw + bw / 2;
      var idx = Math.max(0, Math.min(show.length - 1, Math.floor(U.cursor)));
      var k = show[idx];
      ctx.strokeStyle = 'rgba(255,255,255,.25)'; ctx.setLineDash([2, 3]);
      ctx.beginPath(); ctx.moveTo(cx, padT); ctx.lineTo(cx, padT + h + volH + 6); ctx.stroke(); ctx.setLineDash([]);
      var label = new Date(k[0]);
      var pad2 = function (n) { return n < 10 ? '0' + n : '' + n; };
      $('#tip').innerHTML = '<b>' + (label.getMonth() + 1) + '/' + label.getDate() + ' ' + pad2(label.getHours()) + ':' + pad2(label.getMinutes()) + '</b>' +
        '　开' + fmtPx(k[1]) + ' 高' + fmtPx(k[2]) + ' 低' + fmtPx(k[3]) + ' 收' + fmtPx(k[4]);
    } else {
      $('#tip').innerHTML = '<b>' + SYMS[U.sym].name + '/USDT</b> 永续 · MA5 · MA15 · MA30';
    }
  }

  /* ===================== 顶栏 ===================== */
  function renderSyms() {
    var box = $('#syms'); box.innerHTML = '';
    Object.keys(SYMS).forEach(function (k) {
      var s = SYMS[k];
      var p = Market.price(k);
      var d = document.createElement('div');
      d.className = 'sym' + (k === U.sym ? ' on' : '');
      d.innerHTML = '<b>' + s.name + '</b><i class="mono">' + fmtPx(p) + '</i>';
      d.onclick = function () {
        if (R.on) R.exit();
        U.sym = k; U.cursor = null;
        U.lev = Math.min(U.lev, s.maxlev);
        $('#lev').max = s.maxlev; $('#lev').value = U.lev; $('#levV').textContent = U.lev + 'x';
        syncLevChips();
        renderSyms(); renderPrice(); loadK(); refresh(true);
        buzz(8);
      };
      box.appendChild(d);
    });
  }

  function renderPrice() {
    var p = Market.price(U.sym);
    var el = $('#px');
    if (U.lastPx && p !== U.lastPx) {
      el.classList.remove('flash-up', 'flash-down');
      void el.offsetWidth;
      el.classList.add(p > U.lastPx ? 'flash-up' : 'flash-down');
    }
    U.prevPx = U.lastPx; U.lastPx = p;
    el.textContent = fmtPx(p);

    // 24h 涨跌：优先 OKX open24h；浏览器/离线时用 K 线近似
    var chg = Market.chg[U.sym];
    if (R.active() && R.data.length) {
      var sec = R.sec(R.bar) * 1000;
      var back = Math.max(1, Math.round(86400000 / sec));
      var bi = Math.max(0, R.idx - 1 - back);
      var base = (R.data[bi] || R.data[0])[4] || 1;
      chg = (Market.price(U.sym) / base - 1) * 100;
    } else if (chg === undefined || chg === null) {
      var kl = U.klines[U.sym + '|' + U.tf] || [];
      chg = kl.length > 20 ? (kl[kl.length - 1][4] / kl[Math.max(0, kl.length - 21)][4] - 1) * 100 : 0;
    }
    var c = $('#chg');
    c.textContent = (chg >= 0 ? '+' : '') + chg.toFixed(2) + '%';
    c.style.color = chg >= 0 ? 'var(--up)' : 'var(--down)';
    c.style.background = chg >= 0 ? 'rgba(14,203,129,.12)' : 'rgba(246,70,93,.12)';

    var snap = E.snapshot();
    $('#equity').textContent = fmt(snap.equity);
    $('#eqsub').textContent = '可用 ' + fmt(snap.free) + ' · 浮盈 ' + (snap.upl >= 0 ? '+' : '') + fmt(snap.upl);
    var src = $('#src');
    if (R.on) {
      src.textContent = (R.packMode ? '离线回放 · ' : '回放 · ') + (R.bar || U.tf);
      src.className = 'pill replay';
    } else if (U.src === 'replay-loading') {
      src.textContent = '加载中…';
      src.className = 'pill';
    } else {
      src.textContent = U.src === 'backend' ? (U.stale ? '行情·缓存' : '行情·电脑')
                      : U.src === 'okx' ? 'OKX 实时'
                      : (Market.live(U.sym) ? '行情' : '离线');
      src.className = 'pill' + ((U.src === 'backend' || U.src === 'okx') ? ' on' : '');
    }
  }

  /* ===================== 下单 ===================== */
  function syncLevChips() {
    Array.prototype.forEach.call($('#levChips').children, function (c) {
      c.classList.toggle('on', +c.dataset.l === U.lev);
    });
  }
  function calcQty() {
    var p = Market.price(U.sym);
    var snap = E.snapshot();
    if (!p) return 0;
    return +((Math.max(snap.free, 0) * U.pct * U.lev) / p).toFixed(6);
  }
  function updateNom() {
    var q = parseFloat($('#qty').value) || 0;
    var p = Market.price(U.sym);
    var notional = q * p, margin = notional / Math.max(U.lev, 1);
    var snap = E.snapshot();
    $('#nom').innerHTML = notional
      ? '名义 ' + fmt(notional, 1) + '<br>保证金 ' + fmt(margin, 2)
      : '可用 ' + fmt(snap.free, 2) + ' USDT';
  }
  function buildOrder(side) {
    if (!Market.live(U.sym)) { toast('行情未就绪，等 1-2 秒再点'); return null; }
    var q = parseFloat($('#qty').value) || calcQty();
    if (!(q > 0)) {
        // [MOD] 不让用户填：自动用 25% 保证金（暴仓后 available 为负时用权益）
        var _sp0 = E.snapshot();
        var _px0 = Market.price(U.sym);
        var _avail = Math.max(0, _sp0.available);
        if (_avail <= 0) _avail = Math.max(0, _sp0.equity);
        if (_px0 > 0 && _avail > 0) {
          q = r2(_avail * 0.25 * U.lev / _px0);
          var _qi0 = $('#qty'); if (_qi0) _qi0.value = String(q);
        }
        if (!(q > 0)) { toast('账户没有可用资金'); return null; }
      }
    var body = { symbol: U.sym, side: side, qty: q, leverage: U.lev, mode: U.mode, type: U.type };
    if (Gym.on) {
      if (Gym.usedThisBar) { toast('这一根已经操作过，点「下一根」'); return null; }
      var px0 = Market.price(U.sym);
      var st = side > 0 ? px0 * (1 - 0.9 / Math.max(U.lev, 1)) : px0 * (1 + 0.9 / Math.max(U.lev, 1));
      body.stop = Math.round(st * 1e6) / 1e6;   // 闯关强制止损（自动放在 0.9/杠杆 处）
      Gym.usedThisBar = true;
    }
    if (U.type === 'limit') {
      body.price = parseFloat($('#limPx').value) || Market.price(U.sym);
    }
    return body;
  }

  function execOrder(body) {
    var r = E.open(body);
    if (r.ok) {
      buzz(16);
      toast(r.pending ? '已挂单' : (r.mode === 'close_only' ? '已平仓' : (body.side > 0 ? '开多成功' : '开空成功')));
      $('#qty').value = '';
      hideConfirm();
      try { R.render(); draw(); } catch (e) {}
    try { syncActions(); renderStat(); } catch (e) {}
    refresh(true);
    } else {
      buzz([8, 40, 8]);
      toast(r.error || '下单失败');
      hideConfirm();
    }
  }

  function showConfirm(text) {
    $('#cbarText').textContent = text;
    $('#cbar').classList.remove('hidden');
  }
  function hideConfirm() {
    U.pending = null;
    $('#cbar').classList.add('hidden');
  }

  // 下单：保证金 > 权益 50% 时，用页面内的确认条二次确认（不用 WebView 原生 confirm，样式丑且不知情）
  function clampLevByRank() {
    if (!Gym.on) return;
    var maxL = Gym.rankInfo().maxLev;
    if (U.lev > maxL) {
      U.lev = maxL;
      $('#lev').value = maxL; $('#levV').textContent = maxL + 'x';
      syncLevChips();
      toast('当前段位 ' + Gym.store.rank + ' 最高 ' + maxL + 'x');
    }
  }

  function doOrder(side) {
    window.__lastResult = null;
    // 极简模式：固定 市价 / 逐仓 / 10x / 25% 仓位，不让用户选
    if (document.body.classList && document.body.classList.contains('simple')) {
      U.mode = 'isolated'; U.type = 'market'; U.lev = 10;
      var _sp = E.snapshot();
      var _px = Market.price(U.sym);
      if (_px > 0) {
        var _q = _sp.available * 0.25 * 10 / _px;
        var _qi = $('#qty'); if (_qi) _qi.value = String(Math.round(_q * 1e6) / 1e6);
      }
    }
    clampLevByRank();
    var body = buildOrder(side);
    if (!body) return;
    var snap0 = E.snapshot();
    var marginNeed = body.qty * Market.price(U.sym) / Math.max(body.leverage, 1);
    if (marginNeed > snap0.equity * 0.5) {
      U.pending = body;
      showConfirm('保证金 ' + fmt(marginNeed) + ' 占权益 ' + Math.round(marginNeed / Math.max(snap0.equity, 1) * 100) +
        '%，确认' + (side > 0 ? '做多' : '做空') + ' ' + body.qty + ' 个');
      buzz(10);
      return;
    }
    execOrder(body);
  }

  /* ===================== 面板 ===================== */
  var lastSig = { pos: '', ord: '', fil: '', rev: '' };

  function posSig(snap) {
    return snap.positions.map(function (x) {
      return x.id + ':' + x.qty + ':' + x.entry + ':' + x.side + ':' + x.mode + ':' + x.leverage;
    }).join('|');
  }

  function updatePosNums(snap) {
    snap.positions.forEach(function (x) {
      var card = document.querySelector('.card[data-pid="' + x.id + '"]');
      if (!card) return;
      var q = function (k) { return card.querySelector('[data-k="' + k + '"]'); };
      var u = q('upl'), r = q('roe'), m = q('mark'), l = q('liq'), d = q('dist'), pr = q('prog');
      if (u) { u.textContent = (x.upl >= 0 ? '+' : '') + fmt(x.upl); u.className = 'pnl ' + (x.upl >= 0 ? 'up' : 'down'); }
      if (r) { r.textContent = '(' + (x.roe >= 0 ? '+' : '') + x.roe.toFixed(1) + '%)'; }
      if (m) { m.textContent = fmtPx(x.entry) + ' / ' + fmtPx(x.mark); }
      if (l) { l.textContent = fmtPx(x.liq); }
      if (d) { d.textContent = (isFinite(x.dist) ? Math.max(0, x.dist) : 0).toFixed(2) + '%'; }
      if (pr) { pr.style.width = Math.max(0, Math.min(100, 100 - (isFinite(x.dist) ? x.dist : 0))) + '%'; }
    });
  }

  function afterRender() {
    try { bindCardActs(); } catch (e) {}
  }

  function renderPanel(force) {
    var p = $('#panel');
    if (Gym.showResult && Gym.resultHtml) {
      p.innerHTML = Gym.resultHtml;
      try { document.body.classList.add('gymdone'); } catch (e) {}
      return;
    }
    try {
      if (document.body.classList.contains('gymdone') && !Gym.showResult) {
        document.body.classList.remove('gymdone');
      }
    } catch (e0) {}
    // 下单确认条显示中：不要刷掉面板，否则二次确认失效
    try {
      var cb = $('#cbar');
      if (cb && !cb.classList.contains('hidden') && force !== true) return;
    } catch (e1) {}
    var snap = E.snapshot();

    var _cp = $('#cPos'), _co = $('#cOrd');
    if (_cp) { _cp.textContent = snap.positions.length; _cp.className = snap.positions.length ? '' : 'zero'; }
    if (_co) { _co.textContent = snap.orders.length; _co.className = snap.orders.length ? '' : 'zero'; }

    if (U.tab === 'pos') {
      var sig = posSig(snap);
      if (!force && sig === lastSig.pos) { updatePosNums(snap); return; }
      lastSig.pos = sig;
      if (!snap.positions.length) { p.innerHTML = '<div class="empty">暂无持仓<br>选择杠杆后点「买入 / 做空」开始</div>'; return; }
      p.innerHTML = snap.positions.map(function (x) {
        var cls = x.side > 0 ? 'long' : 'short';
        var dist = isFinite(x.dist) ? Math.max(0, Math.min(100, x.dist)) : 0;
        return '<div class="card ' + cls + '" data-pid="' + x.id + '">' +
          '<div class="card-h"><b>' + SYMS[x.symbol].name + ' 永续</b>' +
          '<span class="tag ' + (x.side > 0 ? 'up' : 'down') + '">' + (x.side > 0 ? '多' : '空') + ' ' + x.leverage.toFixed(0) + 'x</span>' +
          '<span class="tag">' + (x.mode === 'cross' ? '全仓' : '逐仓') + '</span>' +
          '<span class="pnl ' + (x.upl >= 0 ? 'up' : 'down') + '" data-k="upl">' + (x.upl >= 0 ? '+' : '') + fmt(x.upl) + '</span>' +
          '<span class="dim" style="font-size:10px;margin-left:4px" data-k="roe">(' + (x.roe >= 0 ? '+' : '') + x.roe.toFixed(1) + '%)</span>' +
          '</div>' +
          '<div class="kv"><span>数量</span><b class="mono">' + Math.abs(x.qty) + '</b></div>' +
          '<div class="kv"><span>开仓 / 标记</span><b class="mono" data-k="mark">' + fmtPx(x.entry) + ' / ' + fmtPx(x.mark) + '</b></div>' +
          '<div class="kv"><span>保证金</span><b class="mono">' + fmt(x.margin) + '</b></div>' +
          '<div class="prog"><i data-k="prog" style="width:' + (100 - dist) + '%"></i></div>' +
          '<div class="kv"><span>距强平</span><b class="mono" style="color:#ff9f43"><span data-k="dist">' + dist.toFixed(2) + '%</span> · <span data-k="liq">' + fmtPx(x.liq) + '</span></b></div>' +
          '<div class="card-acts">' +
          '<button class="warn" data-act="close">平仓</button>' +
          '<button class="gold" data-act="flip">反手</button>' +
          '<button data-act="half">平一半</button>' +
          '</div></div>';
      }).join('');
      afterRender();
      return;
    }

    if (U.tab === 'ord') {
      var osig = snap.orders.map(function (o) { return o.id; }).join(',');
      if (!force && osig === lastSig.ord) return;
      lastSig.ord = osig;
      if (!snap.orders.length) { p.innerHTML = '<div class="empty">暂无挂单</div>'; return; }
      p.innerHTML = snap.orders.map(function (o) {
        return '<div class="card"><div class="card-h"><b>' + SYMS[o.symbol].name + '</b>' +
          '<span class="tag ' + (o.side > 0 ? 'up' : 'down') + '">' + (o.side > 0 ? '买' : '卖') + ' ' + o.qty + '</span>' +
          '<span class="tag">' + o.leverage.toFixed(0) + 'x</span>' +
          '<span class="pnl mono">' + fmtPx(o.price) + '</span></div>' +
          '<div class="card-acts"><button class="warn" data-cancel="' + o.id + '">撤销</button></div></div>';
      }).join('');
      Array.prototype.forEach.call(p.querySelectorAll('[data-cancel]'), function (b) {
        b.onclick = function () { E.cancel(+b.dataset.cancel); refresh(true); toast('已撤单'); };
      });
      return;
    }

    if (U.tab === 'fil') {
      var fsig = snap.fills.length ? snap.fills[0].ts : 0;
      if (!force && fsig === lastSig.fil) return;
      lastSig.fil = fsig;
      if (!snap.fills.length) { p.innerHTML = '<div class="empty">暂无成交</div>'; return; }
      p.innerHTML = snap.fills.slice(0, 40).map(function (f) {
        var d = new Date(f.ts * 1000);
        var kind = f.kind === 'liq' ? '强平' : f.kind === 'flip' ? '反手' : f.kind === 'manual' ? '平仓' : '开仓';
        return '<div class="row"><span class="l">' + (d.getMonth() + 1) + '/' + d.getDate() + ' ' +
          ('0' + d.getHours()).slice(-2) + ':' + ('0' + d.getMinutes()).slice(-2) + '  ' + kind + '</span>' +
          '<span class="r ' + (f.pnl > 0 ? 'up' : f.pnl < 0 ? 'down' : '') + '">' +
          (f.pnl ? ((f.pnl > 0 ? '+' : '') + fmt(f.pnl)) : (f.side > 0 ? '买' : '卖')) + ' ' + f.qty + ' @ ' + fmtPx(f.price) + '</span></div>';
      }).join('');
      return;
    }

    // 复盘
    var rsig = snap.rounds.length + ':' + snap.notes.length;
    if (!force && rsig === lastSig.rev) return;
    lastSig.rev = rsig;
    var r = E.review();
    p.innerHTML =
      '<div class="grid">' +
      cell(r.trades + ' 笔', '平仓次数', '') +
      cell(r.winRate + '%', '胜率', r.winRate >= 50 ? 'up' : 'down') +
      cell(r.pf, '盈亏比', r.pf >= 1.5 ? 'up' : '') +
      cell((r.net >= 0 ? '+' : '') + fmt(r.net), '净盈亏', r.net >= 0 ? 'up' : 'down') +
      cell(fmt(r.fees), '手续费', '') +
      cell(r.mdd + '%', '最大回撤', r.mdd > 20 ? 'down' : '') +
      cell(r.avgLev + 'x', '平均杠杆', r.avgLev > 40 ? 'down' : '') +
      cell(r.avgHoldMin + '分', '平均持仓', '') +
      cell(r.liq + ' 次', '爆仓', r.liq ? 'down' : '') +
      '</div>' +
      '<div class="card"><div class="card-h"><b>行为画像</b><span class="tag">自动</span></div>' +
      '<div class="kv"><span>最长连亏</span><b>' + r.maxConsecLoss + ' 笔</b></div>' +
      '<div class="kv"><span>多单占比</span><b>' + r.longRatio + '%</b></div>' +
      '<div class="kv"><span>反手占比</span><b>' + r.flipRatio + '%</b></div>' +
      '<div class="kv"><span>最佳 / 最差</span><b>' + fmt(r.best) + ' / ' + fmt(r.worst) + '</b></div>' +
      '<div class="kv"><span>期望 / 笔</span><b>' + (r.expectancy >= 0 ? '+' : '') + fmt(r.expectancy) + '</b></div></div>' +
      '<div class="card"><div class="card-h"><b>诊断</b></div><ul class="diag">' +
      r.diagnosis.map(function (d) { return '<li>' + d + '</li>'; }).join('') + '</ul></div>' +
      (r.notes.length ? '<div class="card"><div class="card-h"><b>交易逻辑备注</b></div>' +
        r.notes.map(function (n) {
          var d = new Date(n.ts * 1000);
          return '<div class="note">' + escapeHtml(n.text) + '<i>' + (d.getMonth() + 1) + '/' + d.getDate() + ' ' + ('0' + d.getHours()).slice(-2) + ':' + ('0' + d.getMinutes()).slice(-2) + '</i></div>';
        }).join('') + '</div>' : '');

    function cell(v, label, cls) {
      return '<div class="cell"><b class="' + (cls || '') + '">' + v + '</b><span>' + label + '</span></div>';
    }
  }

  function escapeHtml(s) {
    return String(s).replace(/[&<>"]/g, function (c) { return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]; });
  }

  function bindCardActs() {
    Array.prototype.forEach.call(document.querySelectorAll('[data-act]'), function (b) {
      b.onclick = function () {
        var act = b.dataset.act;
        if (act === 'close') { var r = E.close({ symbol: U.sym }); toast(r.ok ? '已平仓 ' + (r.pnl >= 0 ? '+' : '') + fmt(r.pnl) : (r.error || '失败')); }
        if (act === 'half') { var p = E.state().positions.filter(function (x) { return x.symbol === U.sym; })[0];
          if (p) { var r2 = E.close({ symbol: U.sym }, p.qty / 2); toast(r2.ok ? '已平一半' : '失败'); } }
        if (act === 'flip') {
          var p2 = E.state().positions.filter(function (x) { return x.symbol === U.sym; })[0];
          if (!p2) return;
          var r3 = E.open({ symbol: U.sym, side: -p2.side, qty: p2.qty, leverage: p2.leverage, mode: p2.mode, type: 'market', flip: true });
          toast(r3.ok ? '已反手' : (r3.error || '失败'));
        }
        buzz(14); refresh(true);
      };
    });
  }

  /* ===================== 后台同步（编号 / 流水归集） ===================== */
  var DEFAULT_SERVER = 'http://192.168.0.100:8790';

  var Sync = {
    uid: '', code: '', server: '', status: 'idle', lastPush: 0, busy: false,

    init: function () {
      try {
        this.uid = localStorage.getItem('sim.uid') || '';
        if (!this.uid) {
          this.uid = 'u' + Date.now().toString(36) + Math.random().toString(36).slice(2, 10);
          localStorage.setItem('sim.uid', this.uid);
        }
        this.server = localStorage.getItem('sim.server') || DEFAULT_SERVER;
        this.code = localStorage.getItem('sim.code') || '';
      } catch (e) { this.server = DEFAULT_SERVER; }
      renderCode();
      this.join();
      var self = this;
      setInterval(function () { self.push(); }, 30000);
      setTimeout(function () { self.push(); }, 4000);
    },

    api: function (path, body) {
      var url = String(this.server || '').replace(/\/+$/, '') + path;
      return fetch(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body || {})
      }).then(function (r) { return r.json(); });
    },

    setServer: function (url) {
      this.server = String(url || '').replace(/\/+$/, '');
      try { localStorage.setItem('sim.server', this.server); } catch (e) {}
      this.status = 'idle';
      renderCode();
      this.join();
    },

    model: function () {
      try { if (NATIVE && Native.device) return Native.device(); } catch (e) {}
      return (navigator.userAgent || 'web').slice(0, 48);
    },

    join: function () {
      var self = this;
      if (!this.server) return;
      this.api('/api/join', { uid: this.uid, model: this.model(), ver: '1.0.3' })
        .then(function (d) {
          if (d && d.code) {
            self.code = d.code;
            try { localStorage.setItem('sim.code', d.code); } catch (e) {}
            self.status = 'ok';
            renderCode();
            if (d.is_new) toast('已登记编号 #' + d.code);
          }
        })
        .catch(function () { self.status = 'offline'; renderCode(); });
    },

    collect: function () {
      var st = E.state(), snap = E.snapshot(), evs = [];
      (st.events || []).slice(-80).forEach(function (e) {
        evs.push({ id: e.id || (e.ts + '_' + e.kind), ts: e.ts, kind: e.kind, payload: { detail: e.detail } });
      });
      (st.rounds || []).slice(-30).forEach(function (r) {
        evs.push({
          id: 'r' + r.closedAt, ts: r.closedAt, kind: 'round',
          payload: { symbol: r.symbol, side: r.side, qty: r.qty, pnl: r.pnl, hold: r.holdSec,
                     lev: r.leverage, kind: r.kind, entry: r.entry, exit: r.exitPrice }
        });
      });
      (st.notes || []).slice(-10).forEach(function (n) {
        evs.push({ id: 'n' + n.ts, ts: n.ts, kind: 'note', payload: { text: n.text } });
      });
      return {
        uid: this.uid, code: this.code, model: this.model(), ver: '1.0.3',
        events: evs,
        stats: {
          balance: snap.balance, equity: snap.equity,
          trades: (st.rounds || []).length, pnl: snap.equity - snap.initial
        },
        snapshot: {
          positions: snap.positions.slice(0, 10).map(function (p) {
            return { symbol: p.symbol, side: p.side, qty: p.qty, leverage: p.leverage, upl: p.upl };
          }),
          source: U.src
        }
      };
    },

    push: function () {
      if (this.busy || !this.server) return;
      this.busy = true;
      var self = this;
      var body = this.collect();

      function readQ() {
        try { return JSON.parse(localStorage.getItem('sim.pending') || '[]'); } catch (e) { return []; }
      }
      function writeQ(a) {
        try { localStorage.setItem('sim.pending', JSON.stringify(a.slice(-60))); } catch (e) {}
      }
      function flush(n) {
        var q = readQ();
        if (!q.length || n <= 0) return Promise.resolve();
        var head = q.shift();
        return self.api('/api/sync', head).then(function () {
          writeQ(q);
          return flush(n - 1);
        });
      }

      flush(5)
        .then(function () { return self.api('/api/sync', body); })
        .then(function (d) {
          self.status = 'ok';
          self.lastPush = Date.now();
          if (d && d.code) {
            self.code = d.code;
            try { localStorage.setItem('sim.code', d.code); } catch (e) {}
          }
          renderCode();
        })
        .catch(function () {
          // 离线：入队，下次联网自动补传
          var q = readQ();
          q.push(body);
          writeQ(q);
          self.status = 'offline';
          renderCode();
        })
        .then(function () { self.busy = false; });
    }
  };

  function buildTextReport() {
    var st = E.state();
    var rounds = (st.rounds || []).slice();
    var seg = R.seg || {};
    var d = new Date(seg.start || Date.now());
    var sym = (seg.symbol || R.sym || '').replace('USDT', '');
    var tfN = { '1m': '1分钟', '5m': '5分钟', '15m': '15分钟', '1H': '1小时', '4H': '4小时', '1D': '日' }[R.bar] || R.bar;
    var L = [];
    L.push('=== 练习记录 · ' + sym + ' · ' + d.getFullYear() + '/' + (d.getMonth() + 1) + '/' + d.getDate() + ' 起 30 天 · ' + tfN + ' ===');
    if (!rounds.length) { L.push('（这一段还没有完成任何一笔）'); return L.join('\n'); }
    var win = 0, sum = 0;
    rounds.forEach(function (r, i) {
      var ci = r.ctxIn || {}, co = r.ctxOut || {};
      var t1 = new Date((r.openedAt || 0) * 1000), t2 = new Date((r.closedAt || 0) * 1000);
      function hm(t) { return ('0' + (t.getMonth() + 1)).slice(-2) + '/' + ('0' + t.getDate()).slice(-2) + ' ' + ('0' + t.getHours()).slice(-2) + ':' + ('0' + t.getMinutes()).slice(-2); }
      var side = r.side > 0 ? '做多' : '做空';
      sum += (r.pnl || 0); if ((r.pnl || 0) > 0) win++;
      L.push('');
      L.push((i + 1) + '. ' + hm(t1) + ' ' + side + ' ' + (r.leverage || '?') + 'x @' + fmtPx(r.entry || 0));
      var enterBits = [];
      if (ci.pct != null) enterBits.push('区间 ' + Math.round(ci.pct) + '%');
      if (ci.dHi != null) enterBits.push('距高 ' + ci.dHi.toFixed(1) + '%');
      if (ci.ma20 != null) enterBits.push('MA20 ' + (ci.ma20 > 0 ? '+' : '') + ci.ma20.toFixed(2) + '%');
      enterBits.push(ci.vol ? '放量' : '缩量');
      if (ci.pin) enterBits.push('插针');
      L.push('   进场：' + enterBits.join(' ｜ '));
      if (co.pct != null) L.push('   出场：' + hm(t2) + ' @' + fmtPx(r.exit || 0) + ' ｜ 区间 ' + Math.round(co.pct) + '%');
      L.push('   结果：' + ((r.pnl || 0) >= 0 ? '+' : '') + (r.pnl || 0).toFixed(2) + ' U' + (r.holdSec ? ' ｜ 持 ' + Math.round(r.holdSec / 60) + ' 分' : ''));
    });
    L.push('');
    L.push('--- 合计 ' + rounds.length + ' 笔 · ' + win + ' 胜 ' + (rounds.length - win) + ' 负 · 净 ' + (sum >= 0 ? '+' : '') + sum.toFixed(2) + ' U ---');
    return L.join('\n');
  }

  function copyText(txt) {
    try {
      if (typeof NATIVE !== 'undefined' && NATIVE && Native.copyText) { Native.copyText(txt); return true; }
    } catch (e) {}
    try {
      var ta = document.createElement('textarea');
      ta.value = txt; ta.style.position = 'fixed'; ta.style.left = '-9999px';
      document.body.appendChild(ta); ta.select();
      var ok = document.execCommand('copy');
      document.body.removeChild(ta);
      if (ok) return true;
    } catch (e2) {}
    return false;
  }

  function exportName() {
    var seg = R.seg ? ('s' + R.seg.id) : 'real';
    var d = new Date(R.seg ? R.seg.start : Date.now());
    var md = ('0' + (d.getMonth() + 1)).slice(-2) + ('0' + d.getDate()).slice(-2);
    var code = Sync.code || 'anon';
    return 'sim_' + seg + '_' + md + '_' + code + '.json';
  }

  function renderGymList() {
    var body = $('#glistBody');
    if (!body || !SEGS || !SEGS.length) return;
    var bySym = {};
    SEGS.forEach(function (m) { (bySym[m.symbol] = bySym[m.symbol] || []).push(m); });
    var picks = [];
    Object.keys(bySym).forEach(function (k) { picks = picks.concat(bySym[k].slice(0, 2)); });
    body.innerHTML = picks.map(function (m) {
      var d = new Date(m.start);
      return '<div class="gcard" data-seg="' + m.id + '"><b>' + m.symbol.replace('USDT', '') + '</b>' +
        '<span class="m">' + d.getFullYear() + '/' + (d.getMonth() + 1) + '/' + d.getDate() + ' 起 · 30天</span>' +
        '<span class="t">15分钟 · 点我开始</span></div>';
    }).join('');
    Array.prototype.forEach.call(body.querySelectorAll('.gcard'), function (c) {
      c.onclick = function () {
        $('#gymList').classList.add('hidden');
        try { R.open(+c.dataset.seg); } catch (e) {}
      };
    });
  }

  function updateNextBar() {
    var el = $('#nextBar');
    if (!el) return;
    if (!R.on || !R.data) { el.textContent = '下一根 ▶'; return; }
    var left = Math.max(0, R.data.length - R.idx);
    el.textContent = '下一根 ▶（剩 ' + left + ' 根）';
  }

  function renderTfRow() {
    var el = $('#tfRow');
    if (!el) return;
    var cur = R.bar || U.tf;
    el.innerHTML = TFS.map(function (t) {
      return '<span data-tf="' + t[0] + '" class="' + (t[0] === cur ? 'on' : '') + '">' + t[1] + '</span>';
    }).join('');
    Array.prototype.forEach.call(el.querySelectorAll('span'), function (sp) {
      sp.onclick = function () {
        var tf = sp.dataset.tf;
        if (R.on) { R.switchBar(tf); } else { U.tf = tf; }
        renderTfRow(); renderSegInfo();
      };
    });
  }

  function renderSegInfo() {
    var el = $('#segInfo');
    if (!el) return;
    var sym = (R.sym || (R.seg && R.seg.symbol) || U.sym || '').replace('USDT', '') || '--';
    var seg = R.seg || {};
    var t0 = seg.start || (R.data && R.data.length ? R.data[0][0] : Date.now());
    var d = new Date(t0);
    var tfName = { '1m': '1分钟', '5m': '5分钟', '15m': '15分钟', '1H': '1小时', '4H': '4小时', '1D': '日' }[R.bar] || R.bar;
    el.textContent = '你在练：' + sym + ' 永续 · 从 ' + d.getFullYear() + '年' + (d.getMonth() + 1) + '月' + d.getDate() + '日 起的 30 天 · ' + tfName + 'K线';
  }


  function renderCode() {
    var el = $('#codePill');
    if (!el) return;
    if (Sync.code) {
      el.textContent = '#' + Sync.code;
      el.className = 'pill code on';
      el.title = Sync.status === 'offline' ? '编号 #' + Sync.code + '（后台离线，稍后自动补传）' : '编号 #' + Sync.code;
    } else if (Sync.status === 'offline') {
      el.textContent = '未连后台';
      el.className = 'pill code';
    } else {
      el.textContent = '#----';
      el.className = 'pill code';
    }
  }


  /* ===================== 闯关模式（按《大操盘手》训练馆范式重设计） ===================== */
  var RANK = [
    { id: 'T1', maxLev: 5,   tfs: ['1H', '1D'],                       need: 0,  avg: 0 },
    { id: 'T2', maxLev: 10,  tfs: ['1H', '1D', '4H'],                need: 20, avg: 55 },
    { id: 'T3', maxLev: 20,  tfs: ['1H', '1D', '4H', '15m'],         need: 40, avg: 65 },
    { id: 'T4', maxLev: 50,  tfs: ['1H', '1D', '4H', '15m', '5m'],   need: 60, avg: 75 },
    { id: 'T5', maxLev: 125, tfs: ['1m', '5m', '15m', '1H', '4H', '1D'], need: 80, avg: 85 }
  ];

  var Gym = {
    on: false, len: 50, startIdx: 0, endIdx: 0, startEq: 0, res: null,
    store: { rank: 'T1', streak: 0, sessions: [], best: {} },

    load: function () {
      // [no-server: clear code] 纯前端（没有后台地址）时不显示任何编号
      try {
        if (!this.server) { this.code = ''; localStorage.removeItem('sim.code'); }
      } catch (e) {}
      try {
        var raw = localStorage.getItem('sim.gym');
        if (raw) { var o = JSON.parse(raw); if (o && o.sessions) this.store = o; }
      } catch (e) {}
      if (!this.store.sessions || !this.store.sessions.push) this.store.sessions = [];
      if (!this.store.best || typeof this.store.best !== 'object') this.store.best = {};
      if (!this.store.rank) this.store.rank = 'T1';
      if (typeof this.store.streak !== 'number') this.store.streak = 0;
    },
    save: function () { try { localStorage.setItem('sim.gym', JSON.stringify(this.store)); } catch (e) {} },
    rankInfo: function () {
      for (var i = 0; i < RANK.length; i++) if (RANK[i].id === this.store.rank) return RANK[i];
      return RANK[0];
    },
    avgScore: function () {
      var ss = this.store.sessions.slice(-60);
      if (!ss.length) return 0;
      var sum = 0;
      ss.forEach(function (x) { sum += x.score || 0; });
      return Math.round(sum / ss.length);
    },
    // 一局：从当前回放位置起 50 根
    start: function () {
      if (!R.on || !R.data || R.data.length < 20) { toast('先点顶栏进回放，再开闯关'); return; }
      this.len = 50;
      this.startIdx = Math.max(0, Math.min(R.idx - 1, R.data.length - this.len));
      this.endIdx = Math.min(this.startIdx + this.len, R.data.length);
      var kb = R.data[Math.max(0, R.idx - 1)];
      if (kb) {
        Market.prices[R.sym] = kb[4];
        Engine.setClock(kb[0] / 1000);
        var kp = {}; kp[R.sym] = kb[4];
        Engine.tick(kp);
      }
      this.startEq = E.snapshot().equity;
      this.r0 = (E.state().rounds || []).length;
      this.f0 = (E.state().fills || []).length;
      this.on = true; this.res = null;
      R.playing = true; R.speed = 0.5; R.acc = 0; R.start(); R.render();
      this.usedThisBar = false;
      try { var q0 = $('#qty'); if (q0) q0.value = ''; } catch (e) {}
      try { document.body.classList.add('gymon'); } catch (e) {}
      showGymBar(true);

      toast('闯关开始：50 根 · 点「下一根」逐根推进');
      this.syncHud();
    },
    remaining: function () { return Math.max(0, this.endIdx - (R.idx)); },
    syncHud: function () {
      var el = $('#gymHud');
      if (!el) return;
      el.classList.toggle('hidden', !this.on);
      if (!this.on) return;
      var left = $('#gymLeft');
      if (left) left.textContent = this.remaining();
      var pnl = E.snapshot().equity - this.startEq;
      var p = $('#gymPnl');
      if (p) {
        p.textContent = (pnl >= 0 ? '+' : '') + fmt(pnl);
        p.className = pnl >= 0 ? 'up' : 'down';
      }
      var row = $('#gymRow');
      if (row) row.classList.toggle('hidden', !this.on);
      document.body.classList.toggle('gymon', !!this.on);
      var b2 = $('#gymNext2');
      if (b2) b2.textContent = this.remaining() > 0 ? ('下一根 ▶（剩 ' + this.remaining() + ' 根）') : '走完了 ▶';
    },

    next: function () {
      if (!this.on) return;
      if (R.idx >= this.endIdx - 1) { this.finish(); return; }
      this.usedThisBar = false;
      R.advance();
      if (R.idx >= this.endIdx - 1) { this.finish(); return; }
      this.syncHud();
      refresh(false);
    },

    // 评分（Claude 给的公式）
    calcScore: function () {
      var bars = (R.data || []).slice(this.startIdx, this.endIdx);
      if (!bars.length) bars = (R.data || []).slice(-50);
      if (!bars.length) return { score: 0, grade: 'D', labels: ['无数据'], rounds: [], pnl: 0, entryQ: 0, exitQ: 0, maxLev: 0, blow: false, bars: [] };
      var hi = -1e18, lo = 1e18;
      bars.forEach(function (k) { if (k[2] > hi) hi = k[2]; if (k[3] < lo) lo = k[3]; });
      var span = Math.max(hi - lo, 1e-9);
      var st = E.state();
      var rs = (st.rounds || []).slice(this.r0 || 0);
      var pos = (st.positions || []).slice();
      var pnl = 0, blow = false, maxLev = 0, ddMax = 0, labels = [];
      var entryQ = 0.5, exitQ = 0.5, n = 0;

      pnl = Math.round((E.snapshot().equity - this.startEq) * 100) / 100;
      rs.forEach(function (r) {
        if (r.kind === 'liq') blow = true;
        if ((r.leverage || 0) > maxLev) maxLev = r.leverage || 0;
        var ci = r.ctxIn || {}, co = r.ctxOut || {};
        if (ci.pct != null) {
          var e = r.side > 0 ? (100 - ci.pct) / 100 : ci.pct / 100;  // 多单越低位越好
          entryQ += e; n++;
        }
        if (co.pct != null) {
          var x = r.side > 0 ? co.pct / 100 : (100 - co.pct) / 100;  // 多单越高位越好
          exitQ += x;
        }
        // 标签
        if (ci.pct != null && ((r.side > 0 && ci.pct > 75) || (r.side < 0 && ci.pct < 25))) pushLabel(labels, '追高追空');
        if ((r.holdSec || 0) > 6 * 3600 && (r.pnl || 0) < 0 && r.kind !== 'liq') pushLabel(labels, '扛单');
        if ((r.pnl || 0) > 0 && co.dHi != null && co.dHi < -5) pushLabel(labels, '过早止盈');
        if ((r.leverage || 0) > 20) pushLabel(labels, '过度杠杆');
        if (ci.ma20 != null && isFinite(ci.ma20) && ((r.side > 0 && ci.ma20 < 0) || (r.side < 0 && ci.ma20 > 0))) pushLabel(labels, '逆势开仓');
        if (r.kind === 'stop') pushLabel(labels, '止损离场');
        if (r.kind === 'liq') pushLabel(labels, '爆仓');
      });
      if (n > 0) entryQ = entryQ / n;
      var m = rs.length || 1;
      exitQ = (exitQ + 0.5) / 2;
      var direction = blow ? 0 : (pnl > 0 ? 50 : (rs.length ? 20 : 0));
      var risk = Math.min(30, Math.max(0, (maxLev - 15)) * 2 + (ddMax * 1.2));
      var score = Math.max(0, Math.min(100, Math.round(direction + entryQ * 20 + exitQ * 20 - risk)));
      if (!rs.length) score = 0;
      var grade = score >= 90 ? 'S' : score >= 75 ? 'A' : score >= 60 ? 'B' : score >= 45 ? 'C' : 'D';
      // 最优单笔（在这 50 根里，做多/做空各自能拿到的最大百分比）
      var ideal = { side: 1, entryIdx: 0, exitIdx: 0, pnl: 0 };
      for (var a1 = 0; a1 < bars.length - 2; a1++) {
        for (var b1 = a1 + 1; b1 < bars.length; b1++) {
          var lp = (bars[b1][4] / bars[a1][4] - 1) * 100;
          var sp = (bars[a1][4] / bars[b1][4] - 1) * 100;
          if (lp > ideal.pnl) { ideal = { side: 1, entryIdx: a1, exitIdx: b1, pnl: lp }; }
          if (sp > ideal.pnl) { ideal = { side: -1, entryIdx: a1, exitIdx: b1, pnl: sp }; }
        }
      }
      return {
        score: score, grade: grade, labels: labels, rounds: rs, pnl: Math.round(pnl * 100) / 100,
        entryQ: Math.round(entryQ * 100), exitQ: Math.round(exitQ * 100), maxLev: maxLev, blow: blow,
        bars: bars, ideal: ideal
      };
    },
    finish: function () {
      if (!this.on) return;
      this.on = false;
      try { var q9 = $('#qty'); if (q9) q9.blur(); if (document.activeElement && document.activeElement.blur) document.activeElement.blur(); } catch (e) {}
      var r;
      try { r = this.calcScore(); }
      catch (e) { r = { score: 0, grade: 'D', labels: ['评分出错'], rounds: [], pnl: 0, entryQ: 0, exitQ: 0, maxLev: 0, blow: false, bars: [] }; }
      try {
        this.res = r;
        // 段位与连胜
        this.store.sessions.push({ ts: Date.now(), score: r.score, grade: r.grade, pnl: r.pnl, seg: this.seg ? this.seg.id : 0 });
        if (this.store.sessions.length > 500) this.store.sessions = this.store.sessions.slice(-400);
        if (r.score >= 60) this.store.streak = (this.store.streak || 0) + 1;
        else this.store.streak = 0;
        var bestKey = R.bar || '15m';
        if (!this.store.best) this.store.best = {};
        if (!this.store.best[bestKey] || r.score > this.store.best[bestKey]) this.store.best[bestKey] = r.score;
        var avg = this.avgScore(), cnt = this.store.sessions.length;
        var oldRank = this.store.rank;
        for (var i = RANK.length - 1; i >= 0; i--) {
          if (cnt >= RANK[i].need && avg >= RANK[i].avg) { this.store.rank = RANK[i].id; break; }
        }
        this.rankUp = (this.store.rank !== oldRank) ? this.store.rank : '';
        this.rankUpNote = this.rankUp ? ('杠杆 ' + this.rankInfo().maxLev + 'x · 周期 ' + this.rankInfo().tfs.join('/')) : '';
        if (this.rankUp) setTimeout(function () { toast('升段 ' + Gym.rankUp + '！' + Gym.rankUpNote); }, 600);
        this.save();
      } catch (e2) { try { toast('结算保存失败: ' + e2); } catch (e3) {} }
      showGymResult(r, this.store);
      try { setTimeout(function () { Sync.push(); }, 800); } catch (e6) {}
      showGymBar(false);
      var b2e = $('#gymRow'); if (b2e) b2e.classList.add('hidden');
      try { document.body.classList.remove('gymon'); } catch (e4) {}
      R.playing = false; R.render();
    },
    exportShot: function (r) {
      try {
        var url = cv.toDataURL('image/png');
        var b64 = url.split(',')[1];
        var name = 'sim_gym_' + (this.seg ? this.seg.id : 0) + '_' + Date.now() + '.png';
        if (NATIVE && Native.saveImage) { toast(Native.saveImage(b64, name)); }
        else {
          var a = document.createElement('a');
          a.href = url; a.download = name;
          document.body.appendChild(a); a.click(); a.remove();
          toast('已保存图片');
        }
      } catch (e) { toast('导出失败: ' + e); }
    },

    exit: function () {
      this.on = false; this.res = null;
      this.showResult = false; this.resultHtml = '';
      try { document.body.classList.remove('gymdone'); } catch (e) {}
      showGymBar(false);
      R.playing = true; R.render();
    }
  };

  function pushLabel(arr, t) { if (arr.indexOf(t) < 0) arr.push(t); }

  function showGymBar(on) {
    var el = $('#gymBar');
    if (!el) return;
    el.classList.toggle('hidden', !on);
  }

  function showGymResult(r, store) {
    var page = $('#resultPage');
    if (!page) return;
    var labels = (r.labels || []).length
      ? r.labels.map(function (t) { return '<span class="tag down">' + t + '</span>'; }).join('')
      : '<span class="tag">干净</span>';
    var idealLine = (r.ideal && r.ideal.pnl > 0)
      ? ('<div class="kv"><span>这一段最优</span><b class="mono up">' +
         (r.ideal.side > 0 ? '做多' : '做空') + ' 第 ' + (r.ideal.entryIdx + 1) + '→' +
         (r.ideal.exitIdx + 1) + ' 根 · ' + r.ideal.pnl.toFixed(1) + '%</b></div>')
      : '';
    var meLine = '<div class="kv"><span>你这一局</span><b class="mono ' + (r.pnl >= 0 ? 'up' : 'down') + '">' +
      (r.pnl >= 0 ? '+' : '') + r.pnl + ' U · ' +
      (r.pnl / Math.max(Gym.startEq || 1, 1) * 100).toFixed(2) + '%</b></div>';
    function cell(v, label, cls) {
      return '<div class="c"><span>' + label + '</span><b class="' + (cls || '') + '">' + v + '</b></div>';
    }
    page.innerHTML =
      '<div class="rh"><b>本局结算</b>' +
      '<span class="tag" style="color:var(--gold);border-color:rgba(240,185,11,.5)">' + (store.rank || 'T1') + '</span>' +
      '<span class="tag">连胜 ' + (store.streak || 0) + '</span>' +
      '<span class="x" id="rClose">✕</span></div>' +
      '<div class="rscore"><div class="n">' + r.score + '</div><div class="g">' + r.grade + ' 级</div></div>' +
      '<div class="rgrid">' +
      cell((r.pnl >= 0 ? '+' : '') + r.pnl, '本局盈亏 (U)', r.pnl >= 0 ? 'up' : 'down') +
      cell(r.entryQ, '进场质量', r.entryQ >= 60 ? 'up' : '') +
      cell(r.exitQ, '出场质量', r.exitQ >= 60 ? 'up' : '') +
      cell(r.maxLev + 'x', '最大杠杆', r.maxLev > 20 ? 'down' : '') +
      '</div>' +
      '<div class="card"><div class="card-h"><b>你的操作 vs 最优</b><span class="tag">' + r.rounds.length + ' 笔平仓</span></div>' +
      '<canvas id="gcmp" style="width:100%;height:104px;display:block"></canvas>' +
      idealLine + meLine + '</div>' +
      '<div class="card"><div class="card-h"><b>标签</b></div><div class="row" style="flex-wrap:wrap;gap:6px">' + labels + '</div></div>' +
      '<div class="bfoot"><button class="pri" id="rAgain">再来一局</button><button id="rShot">导出本局图</button></div>';
    page.classList.remove('hidden');
    page.style.zIndex = '9999';
    page.style.overflow = 'auto';
    page.style.webkitOverflowScrolling = 'touch';
    page.style.pointerEvents = 'auto';
    if (!page._touchGuard) {
      page._touchGuard = true;
      page.addEventListener('touchstart', function (e) { e.stopPropagation(); }, { passive: false });
    }
    try { p_scrollReset(); } catch (e) {}
    $('#rClose').onclick = function () { hideResult(); Gym.exit(); };
    $('#rAgain').onclick = function () {
      hideResult(); Gym.exit(); R.open();
      setTimeout(function () { Gym.start(); }, 1500);
    };
    $('#rShot').onclick = function () { Gym.exportShot(r); };
    setTimeout(function () { drawCompare(r); }, 30);
    try { document.body.classList.add('gymdone'); } catch (e) {}
  }

  function p_scrollReset() { var pg = $('#resultPage'); if (pg) pg.scrollTop = 0; }

  window.__hideResult = function () { try { hideResult(); } catch (e) {} };
  function hideResult() {
    var pg = $('#resultPage');
    if (pg) { pg.classList.add('hidden'); pg.innerHTML = ''; }
    Gym.showResult = false; Gym.resultHtml = '';
    try { document.body.classList.remove('gymdone'); } catch (e) {}
  }

  // 你的持仓曲线 vs 这一段的最优曲线
  function drawCompare(r) {
    var c = document.getElementById('gcmp');
    if (!c || !r || !r.bars || !r.bars.length) return;
    var dpr = window.devicePixelRatio || 1;
    var w = c.clientWidth || 320, h = c.clientHeight || 96;
    c.width = w * dpr; c.height = h * dpr;
    var g = c.getContext('2d');
    g.setTransform(dpr, 0, 0, dpr, 0, 0);
    g.clearRect(0, 0, w, h);
    var bars = r.bars, n = bars.length;
    var p0 = bars[0][4];
    var ideal = r.ideal || { entryIdx: 0, exitIdx: n - 1, side: 1, pnl: 0 };
    // 你的：从本局第一笔开仓到最后平仓（没有则平线）
    var mine = [], hasTrade = r.rounds && r.rounds.length;
    for (var i = 0; i < n; i++) {
      if (hasTrade && i >= (r.entryIdx || 0) && i <= (r.exitIdx || n - 1)) {
        mine.push(r.side > 0 ? (bars[i][4] / p0 - 1) * 100 : (p0 / bars[i][4] - 1) * 100);
      } else mine.push(0);
    }
    // 理想：在 ideal.entryIdx 进，exitIdx 出
    var idl = [];
    for (var j = 0; j < n; j++) {
      if (j >= ideal.entryIdx && j <= ideal.exitIdx) {
        idl.push(ideal.side > 0 ? (bars[j][4] / bars[ideal.entryIdx][4] - 1) * 100
                                : (bars[ideal.entryIdx][4] / bars[j][4] - 1) * 100);
      } else idl.push(0);
    }
    var all = mine.concat(idl), mx = Math.max.apply(null, all), mn = Math.min.apply(null, all);
    var span = Math.max(0.5, mx - mn);
    var X = function (k) { return 4 + k / Math.max(1, n - 1) * (w - 8); };
    var Y = function (v) { return h - 6 - (v - mn) / span * (h - 12); };
    // 零线
    g.strokeStyle = 'rgba(255,255,255,.12)'; g.beginPath();
    g.moveTo(0, Y(0)); g.lineTo(w, Y(0)); g.stroke();
    function line(arr, color) {
      g.strokeStyle = color; g.lineWidth = 1.6; g.beginPath();
      arr.forEach(function (v, k) { k ? g.lineTo(X(k), Y(v)) : g.moveTo(X(k), Y(v)); });
      g.stroke();
    }
    line(idl, 'rgba(240,185,11,.75)');
    line(mine, 'rgba(14,203,129,.95)');
    g.font = '9px sans-serif';
    g.fillStyle = 'rgba(240,185,11,.8)'; g.fillText('最优', 6, 10);
    g.fillStyle = 'rgba(14,203,129,.9)'; g.fillText('你', 30, 10);
  }

  /* ===================== 弹层 ===================== */
  function openSheet(html) { $('#sheet').innerHTML = html; $('#modal').classList.add('show'); }
  function closeSheet() { $('#modal').classList.remove('show'); }

  function noteSheet() {
    openSheet('<h3>记录这一笔的逻辑</h3>' +
      '<textarea id="nta" placeholder="例：4H 上升趋势，15m 回踩 MA20 做多，止损放前低下方 1% 风险"></textarea>' +
      '<div class="btns"><button id="nCancel">取消</button><button class="pri" id="nSave">保存</button></div>');
    $('#nCancel').onclick = closeSheet;
    $('#nSave').onclick = function () {
      var v = $('#nta').value.trim();
      if (v) { E.note(v); toast('已记录'); }
      closeSheet();
      if (U.tab === 'rev') renderPanel();
    };
    setTimeout(function () { var t = $('#nta'); t && t.focus(); }, 60);
  }

  function moreSheet() {
    var ago = Sync.lastPush ? Math.round((Date.now() - Sync.lastPush) / 1000) + ' 秒前' : '尚未同步';
    openSheet('<h3>更多</h3>' +
      '<div class="card" style="margin:0 0 10px">' +
      '<div class="kv"><span>我的编号</span><b class="mono" style="color:var(--gold);font-size:15px">' +
        (Sync.code ? '#' + Sync.code : '未分配') + '</b></div>' +
      '<div class="kv"><span>后台</span><b class="mono" style="font-size:11px">' +
        String(Sync.server).replace(/^https?:\/\//, '') + '</b></div>' +
      '<div class="kv"><span>同步</span><b>' +
        (Sync.status === 'offline' ? '<span class="down">后台不可达（离线可用）</span>' : ago) + '</b></div>' +
      '<div class="kv"><span>行情源</span><b>' + (U.src === 'okx' ? 'OKX 永续实时' : '本地合成（离线）') + '</b></div>' +
      '<div class="kv"><span>账户</span><b class="mono">' + fmt(E.snapshot().equity) + ' USDT</b></div>' +
      '<div class="kv"><span>规则</span><b>taker 0.05% / maker 0.02% / MMR 0.5%</b></div>' +
      '<div class="kv"><span>版本</span><b class="mono">v4.1.2 · 200段</b></div>' +
      '</div>' +
      '<div class="btns" style="flex-direction:column">' +
      '<button class="pri" id="mSync">立即同步到后台</button>' +
      '<button id="mExport">导出交易流水 JSON</button>' +
      '<button id="mServer">改后台地址</button>' +
      '<button id="mReset">重置账户（10,000 USDT）</button>' +
      '<button id="mClose">关闭</button></div>');
    $('#mClose').onclick = closeSheet;
    $('#mSync').onclick = function () { Sync.push(); toast('正在同步…'); setTimeout(closeSheet, 400); };
    $('#mServer').onclick = function () {
      var v = prompt('后台地址（电脑的 IP:端口）', Sync.server || DEFAULT_SERVER);
      if (v) { Sync.setServer(v.trim()); toast('已切换后台，正在重新登记'); setTimeout(closeSheet, 400); }
    };
    $('#mReset').onclick = function () {
      if (confirm('确定重置？所有持仓、成交、复盘记录会清空')) {
        E.reset(10000); closeSheet(); refresh(true); toast('已重置');
      }
    };
    $('#mExport').onclick = function () {
      var json = JSON.stringify(E.exportAll(), null, 1);
      var nm = exportName();
      if (NATIVE && Native.exportJson) {
        toast(Native.exportJson(nm, json) || '已导出');
      } else {
        var blob = new Blob([json], { type: 'application/json' });
        var a = document.createElement('a');
        a.href = URL.createObjectURL(blob);
        a.download = nm;
        a.click();
        toast('已导出');
      }
      closeSheet();
    };
    document.addEventListener('click', function (ev) {
      var el = ev.target;
      while (el && el !== document) { if (el.id === 'mCopy') break; el = el.parentNode; }
      if (!el || el === document) return;
      (function () {
      var json = JSON.stringify(E.exportAll(), null, 1);
      // 1) 原生桥（自己的 WebView 壳里有）
      if (typeof NATIVE !== 'undefined' && NATIVE && Native.copyText) {
        try { Native.copyText(json); toast('已复制，去微信粘贴'); return; } catch (e) {}
      }
      // 2) WebView 里的 execCommand（Titanium 壳走这条）
      try {
        var ta = document.createElement('textarea');
        ta.value = json;
        ta.style.position = 'fixed'; ta.style.left = '-9999px'; ta.style.top = '0';
        document.body.appendChild(ta);
        ta.focus(); ta.select();
        var ok = document.execCommand('copy');
        document.body.removeChild(ta);
        if (ok) { toast('已复制，去微信粘贴'); return; }
      } catch (e2) {}
      // 3) 兜底：下载 JSON
      try {
        var blob = new Blob([json], { type: 'application/json' });
        var a = document.createElement('a');
        a.href = URL.createObjectURL(blob);
        a.download = exportName();
        document.body.appendChild(a); a.click(); a.remove();
        toast('已导出 JSON 文件');
      } catch (e3) { toast('导出失败'); }
      })();
    }, true);
  }

  /* ===================== 主循环 ===================== */
  function renderStat() {
    var el = $('#statBar');
    if (!el) return;
    var snap = E.snapshot();
    if (snap.positions && snap.positions.length) {
      var p = snap.positions[0];
      var upl = (p.upl || 0);
      var pct = (upl / Math.max(p.margin || 1, 1) * 100);
      el.className = 'statbar';
      el.innerHTML = '开仓 <b>' + fmtPx(p.entry) + '</b> · 浮盈 <b class="' + (upl >= 0 ? 'up' : 'down') + '">' +
        (upl >= 0 ? '+' : '') + fmt(upl) + ' (' + (upl >= 0 ? '+' : '') + pct.toFixed(2) + '%)</b> · 强平 <b>' + fmtPx(p.liq || 0) + '</b>';
      return;
    }
    if (window.__lastResult) {
      var r = window.__lastResult;
      el.className = 'statbar res ' + (r.pnl >= 0 ? 'up' : 'down');
      el.textContent = '这单 ' + (r.pnl >= 0 ? '+' : '') + fmt(r.pnl) + ' U' + (r.pnl >= 0 ? ' ✓' : ' ✗');
      return;
    }
    el.className = 'statbar';
    el.textContent = '空仓 · 点「做多」或「做空」开始';
  }

  function syncActions() {
    var st = E.state();
    var has = st.positions && st.positions.length > 0;
    var b = $('#buy'), sl = $('#sell'), cp = $('#closePos');
    if (b) b.style.display = has ? 'none' : '';
    if (sl) sl.style.display = has ? 'none' : '';
    if (cp) cp.style.display = has ? 'block' : 'none';
  }

  function refresh(force) {
    var replay = R.active();
    if (NATIVE && !replay) Market.pull();
    var prices = {};
    Object.keys(SYMS).forEach(function (k) { prices[k] = Market.price(k); });
    if (!replay) E.tick(prices);
    renderPrice();
    renderPanel(force);
    if (force) renderSyms();
    var cur = Market.price(U.sym);
    if (force || cur !== U.drawPx) { U.drawPx = cur; U.dirty = true; }
    draw();
  }

  function loadK() {
    klines(U.sym, U.tf, function () { U.dirty = true; draw(); renderPrice(); });
  }

  /* ===================== 绑定 ===================== */
  function bind() {
    $('#tf').innerHTML = TFS.map(function (t) {
      return '<span data-tf="' + t[0] + '" class="' + (t[0] === U.tf ? 'on' : '') + '">' + t[1] + '</span>';
    }).join('');
    $('#tf').onclick = function (e) {
      var s = e.target.closest('span'); if (!s) return;
      var tf = s.dataset.tf;
      Array.prototype.forEach.call($('#tf').children, function (c) { c.classList.toggle('on', c === s); });
      U.tf = tf;
      if (R.on) { R.switchBar(tf); return; }   // 回放中：保持时间点，换该周期 K 线
      loadK();
    };

    $('#mIso').onclick = function () { U.mode = 'isolated'; $('#mIso').classList.add('on'); $('#mCross').classList.remove('on'); };
    $('#mCross').onclick = function () { U.mode = 'cross'; $('#mCross').classList.add('on'); $('#mIso').classList.remove('on'); };
    $('#tMkt').onclick = function () { U.type = 'market'; $('#tMkt').classList.add('on'); $('#tMkt').classList.add('gold'); $('#tLmt').classList.remove('on', 'gold'); $('#limPx').classList.add('hidden'); };
    $('#tLmt').onclick = function () {
      U.type = 'limit'; $('#tLmt').classList.add('on'); $('#tLmt').classList.add('gold');
      $('#tMkt').classList.remove('on', 'gold');
      var lp = $('#limPx'); lp.classList.remove('hidden'); lp.value = fmtPx(Market.price(U.sym)).replace(/,/g, '');
    };

    $('#lev').addEventListener('input', function (e) {
      U.lev = +e.target.value; $('#levV').textContent = U.lev + 'x'; syncLevChips(); updateNom();
    });
    $('#levChips').onclick = function (e) {
      var s = e.target.closest('span'); if (!s) return;
      U.lev = Math.min(+s.dataset.l, SYMS[U.sym].maxlev);
      $('#lev').value = U.lev; $('#levV').textContent = U.lev + 'x'; syncLevChips(); updateNom(); buzz(6);
    };
    $('#pcts').onclick = function (e) {
      var s = e.target.closest('span'); if (!s) return;
      U.pct = +s.dataset.p;
      Array.prototype.forEach.call($('#pcts').children, function (c) { c.classList.toggle('on', c === s); });
      var q = calcQty(); if (q > 0) $('#qty').value = q;
      updateNom();
    };
    $('#qty').addEventListener('input', updateNom);
    // 按钮按压涟漪（跟随手指位置）
    ['#buy', '#sell'].forEach(function (sel) {
      var el = $(sel);
      el.addEventListener('touchstart', function (e) {
        var r = el.getBoundingClientRect();
        el.style.setProperty('--rx', ((e.touches[0].clientX - r.left) / r.width * 100) + '%');
        el.style.setProperty('--ry', ((e.touches[0].clientY - r.top) / r.height * 100) + '%');
      }, { passive: true });
    });
    $('#buy').onclick = function () { doOrder(1); };
    $('#sell').onclick = function () { doOrder(-1); };
    $('#cbarOk').onclick = function () { if (U.pending) execOrder(U.pending); };
    $('#cbarNo').onclick = hideConfirm;

    $('#tabs').dataset.tab = U.tab;
    $('#tabs').onclick = function (e) {
      var t = e.target;
      for (var k = 0; k < 5 && t && t !== this; k++) {
        if (t.dataset && t.dataset.t) break;
        t = t.parentNode;
      }
      if (!t || t === this || !t.dataset || !t.dataset.t) return;
      if (t.dataset.t === 'gym') {          // 底部「闯关」入口
        if (typeof Gym !== 'undefined') { Gym.on ? Gym.finish() : Gym.start(); }
        return;
      }
      U.tab = t.dataset.t;
      $('#tabs').dataset.tab = U.tab;
      Array.prototype.forEach.call($('#tabs').children, function (c) { c.classList.toggle('on', c === t); });
      renderPanel(true);
    };

    // 行情源按钮 = 进入/退出回放
    $('#src').onclick = function () { if (R.on) R.exit(); else R.open(false); };
    $('#rpPlay').onclick = function () {
      if (Gym.on) { Gym.next(); return; }   // 闯关时播放键 = 下一根
      R.playing = !R.playing; R.render();
    };
    $('#rpSpeed').onclick = function () {
      var seq = [0.5, 1, 3, 10, 30];
      var i = seq.indexOf(R.speed);
      R.speed = seq[(i + 1) % seq.length];
      R.render();
      toast('回放速度 ' + R.speed + ' 根/秒');
    };
    $('#rpNew').onclick = function () { R.open(true); };
    $('#rpExit').onclick = function () {
      if (typeof Gym !== 'undefined' && Gym.on) { Gym.finish(); return; }
      R.exit();
    };

    var _bg = $('#btnGym'); if (_bg) _bg.onclick = function () { if (Gym.on) Gym.finish(); else Gym.start(); };
    var gs = $('#gymSettle');
    if (gs) gs.onclick = function (ev) { if (ev) ev.stopPropagation(); if (Gym.on) Gym.finish(); };
    ['#gymNext', '#gymNext2'].forEach(function (sel) {
      var b = document.querySelector(sel);
      if (b) b.onclick = function (ev) { if (ev) ev.stopPropagation(); Gym.next(); };
    });
    function settleNow(ev) {
      if (ev) { ev.stopPropagation(); ev.preventDefault(); }
      if (!Gym.on) { toast('当前不在闯关模式'); return; }
      Gym.finish();   // 全屏结算页
    }
    var gs2 = $('#gymSettle2');
    if (gs2) gs2.onclick = settleNow;
    var gs1 = $('#gymSettle');
    if (gs1) gs1.onclick = settleNow;
    $('#btnNote').onclick = noteSheet;
    $('#btnMore').onclick = moreSheet;
    $('#codePill').onclick = moreSheet;
    $('#modal').onclick = function (e) { if (e.target.id === 'modal') closeSheet(); };

    // 图表十字光标
    var onMove = function (clientX) {
      var r = cv.getBoundingClientRect();
      var data = U.klines[U.sym + '|' + U.tf] || [];
      if (!data.length) return;
      var show = Math.min(data.length, Math.max(30, Math.floor((U.chartW - 64) / 4.2)));
      var bw = (U.chartW - 64) / show;
      U.cursor = Math.max(0, Math.min(show - 1, (clientX - r.left - 8) / bw));
      U.dirty = true; draw();
    };
    cv.addEventListener('touchstart', function (e) { onMove(e.touches[0].clientX); }, { passive: true });
    cv.addEventListener('touchmove', function (e) { onMove(e.touches[0].clientX); }, { passive: true });
    cv.addEventListener('touchend', function () {
      setTimeout(function () { U.cursor = null; U.dirty = true; draw(); }, 1500);
    });
    cv.addEventListener('mousemove', function (e) { onMove(e.clientX); });
    cv.addEventListener('mouseleave', function () { U.cursor = null; U.dirty = true; draw(); });

    window.addEventListener('resize', function () { fit(); draw(); });
    try { renderTfRow(); } catch (e) {}
  }

  /* ===================== 启动 ===================== */
  function boot() {
    // 状态栏高度（Android 沉浸式）
    if (NATIVE && Native.statusBar) {
      try {
        var sb = Native.statusBar();
        if (sb > 0) document.documentElement.style.setProperty('--sb', sb + 'px');
        setTimeout(function () {           // 首帧后校正一次（窗口 insets 有时要等一帧）
          try { var sb2 = Native.statusBar(); if (sb2 > 0) document.documentElement.style.setProperty('--sb', sb2 + 'px'); } catch (e2) {}
        }, 600);
      } catch (e) {}
    }
    fit();
    bind();
    if (Sync && Sync.server) U.server = String(Sync.server).replace(/\/+$/, '');
    Market.init();
    try { renderGymList(); } catch (e) {}
    // [nextBarDelegate] 委托，避免节点重建后失效
    document.addEventListener('click', function (ev) {
      var t = ev.target;
      while (t && t !== document) { if (t.id === 'nextBar') break; t = t.parentNode; }
      if (!t || t === document) return;
      if (!R.on || !R.data) return;
      R.advance();
      try { updateNextBar(); refresh(false); } catch (e) {}
    }, true);
    var _cp = $('#closePos');
    if (_cp) _cp.onclick = function () {
      var st = E.state();
      if (!st.positions.length) { toast('没有持仓'); return; }
      var before = E.snapshot().equity;
      var sym0 = st.positions[0].symbol;
      E.close({ symbol: sym0 });
      var pnl = Math.round((E.snapshot().equity - before) * 100) / 100;
      window.__lastResult = { pnl: pnl, ts: Date.now() };
      // 平仓即生成记录并复制到剪贴板（直接微信粘贴发给他）
      try {
        var _txt = buildTextReport();
        if (copyText(_txt)) toast('这一单已记下，已复制到剪贴板，发给他就行');
      } catch (e9) {}
      var rb = $('#resultBar');
      if (rb) {
        rb.textContent = (pnl >= 0 ? '这单 +' : '这单 ') + fmt(pnl) + ' U' + (pnl >= 0 ? ' ✓' : ' ✗');
        rb.className = 'resultbar show ' + (pnl >= 0 ? 'up' : 'down');
        setTimeout(function () { rb.className = 'resultbar'; }, 3000);
      }
      try { R.render(); draw(); } catch (e) {}
    try { syncActions(); renderStat(); } catch (e) {}
    refresh(true);
    };
    var _ns = $('#btnNewSeg');
    if (_ns) _ns.onclick = function () { R.open(); };
    var _nb = $('#nextBar');
    if (_nb) _nb.onclick = function () {
      if (!R.on) return;
      R.advance();
      updateNextBar();
      refresh(false);
    };
    setInterval(function () { try { renderSegInfo(); } catch (e) {} }, 2000);
    // [autoEnterReplay] 打开就随机进一段历史行情（壳里无需再点「行情」）
    setTimeout(function () {
      try { if (!R.on && !R.loading) R.open(); } catch (e) {}
    }, 900);
    // [autoStartGym] 每秒重试，直到回放就绪就自动开局
    window.autoStartGym = true;
    var _tryGym = setInterval(function () {
      try {
        if (!window.autoStartGym) { clearInterval(_tryGym); return; }
        if (R.on && R.data && R.data.length > 20 && !Gym.on && !Gym.showResult) {
          clearInterval(_tryGym);
          Gym.start();
          toast('自动开局：2 秒一根，点「退出」回自由模式');
        }
      } catch (e) {}
    }, 1000);
    Gym.load();
    Sync.init();
    renderSyms();
    loadK();
    updateNom();
    try { R.render(); draw(); } catch (e) {}
    try { syncActions(); renderStat(); } catch (e) {}
    refresh(true);
    setInterval(function () { refresh(false); }, 1000);
    setInterval(function () { renderSyms(); }, 5000);
    setInterval(function () { if (U.tab === 'rev') renderPanel(true); }, 20000);
    // 首次进入提示
    setTimeout(function () {
      var st = E.state();
      if (!st.rounds.length && !st.orders.length) toast('选好杠杆，点「买入 / 做空」开始第一笔');
    }, 1200);
  }

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', boot);
  else boot();
})();
