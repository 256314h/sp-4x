/* ============================================================
 * engine.js —— 合约撮合引擎（纯前端，localStorage 持久化）
 * 规则与 server.py 一致：逐仓/全仓、1-125x、taker 0.05%/maker 0.02%、
 * MMR 0.5%、强平罚金 0.1%、资金费 0.01%/8h
 * ============================================================ */
(function (root) {
  'use strict';

  var CFG = {
    taker: 0.0005, maker: 0.0002, mmr: 0.005, liqFee: 0.001,
    funding: 0.0001, fundingEvery: 8 * 3600, snapEvery: 10
  };

  var SYMBOLS = {
    BTCUSDT: { name: 'BTC', inst: 'BTC-USDT-SWAP', px: 46000, tick: 0.1, maxlev: 125, ct: 0.01 },
    ETHUSDT: { name: 'ETH', inst: 'ETH-USDT-SWAP', px: 1450, tick: 0.01, maxlev: 125, ct: 0.01 },
    SOLUSDT: { name: 'SOL', inst: 'SOL-USDT-SWAP', px: 62, tick: 0.01, maxlev: 75, ct: 0.1 },
    DOGEUSDT: { name: 'DOGE', inst: 'DOGE-USDT-SWAP', px: 0.049, tick: 0.00001, maxlev: 50, ct: 1 },
    BNBUSDT: { name: 'BNB', inst: 'BNB-USDT-SWAP', px: 460, tick: 0.01, maxlev: 50, ct: 0.01 },
    XRPUSDT: { name: 'XRP', inst: 'XRP-USDT-SWAP', px: 0.78, tick: 0.0001, maxlev: 50, ct: 1 }
  };

  var KEY = 'trade.sim.v1';
  var S = null; // state
  var _clock = null; // 回放模式下的虚拟时间（秒）；null = 用真实时间
  var CTX = null;    // 回放上下文 {segId, tf, data, idx}，由 app.js 在每根 K 线前进时喂进来

  function setCtx(c) { CTX = c; }

  function round2(n) { return Math.round(n * 100) / 100; }

  // 把「下单那一刻」的行情环境压成一个 ~200 字节的快照
  function ctxSnap(price) {
    if (!CTX || !CTX.data || !CTX.data.length) return null;
    var d = CTX.data, i = Math.max(0, Math.min(CTX.idx, d.length - 1));
    var from = Math.max(0, i - 29), hi = -1e18, lo = 1e18, vsum = 0, n = 0;
    for (var j = from; j <= i; j++) {
      if (d[j][2] > hi) hi = d[j][2];
      if (d[j][3] < lo) lo = d[j][3];
      vsum += d[j][5]; n++;
    }
    function ma(k) {
      var s = 0, c = 0;
      for (var j = Math.max(0, i - k + 1); j <= i; j++) { s += d[j][4]; c++; }
      return c ? s / c : price;
    }
    var cur = d[i];
    var body = Math.abs(cur[4] - cur[1]);
    var uw = cur[2] - Math.max(cur[1], cur[4]);
    var dw = Math.min(cur[1], cur[4]) - cur[3];
    var wave = Math.max(hi - lo, 1e-9);
    var pin = (Math.max(uw, dw) > body * 2 && Math.max(uw, dw) > wave * 0.4) ? 1 : 0;
    var vol = (n > 1 && cur[5] > (vsum / n) * 1.5) ? 1 : 0;
    var c5 = [];
    for (var k = Math.max(0, i - 4); k <= i; k++) c5.push(round2(d[k][4]));
    return {
      seg: CTX.segId, tf: CTX.tf, bar: d[i][0], idx: i,
      pct: Math.round((price - lo) / wave * 100),
      dHi: round2((price / hi - 1) * 100),
      dLo: round2((1 - price / lo) * 100),
      ma20: round2((price / ma(20) - 1) * 100),
      ma60: round2((price / ma(60) - 1) * 100),
      vol: vol, pin: pin, c5: c5
    };
  }

  function now() { return _clock != null ? _clock : Date.now() / 1000; }
  function r2(n) { return Math.round(n * 1e8) / 1e8; }
  function fee(notional, taker) { return Math.abs(notional) * (taker ? CFG.taker : CFG.maker); }

  function fresh(balance) {
    return {
      v: 1,
      account: { balance: balance || 10000, initial: balance || 10000, created: now() },
      prices: {}, priceTs: {},
      positions: [], orders: [], fills: [], rounds: [], notes: [], events: [],
      equity: [], kv: { fundingTs: now() },
      seq: 1
    };
  }

  function load() {
    try {
      var raw = localStorage.getItem(KEY);
      if (raw) { S = JSON.parse(raw); if (!S || !S.account) S = fresh(); }
      else S = fresh();
    } catch (e) { S = fresh(); }
    // 自愈：补齐缺失字段
    ['positions', 'orders', 'fills', 'rounds', 'notes', 'events', 'equity'].forEach(function (k) { if (!S[k]) S[k] = []; });
    if (!S.kv) S.kv = { fundingTs: now() };
    if (!S.prices) S.prices = {};
    if (!S.priceTs) S.priceTs = {};
    if (!S.seq) S.seq = 1;
    return S;
  }

  var saveTimer = null, lastSave = 0;
  function persist() {
    try { localStorage.setItem(KEY, JSON.stringify(S)); lastSave = Date.now(); }
    catch (e) {
      // 配额超限：裁掉历史曲线/事件后重试（不要因为写盘失败把状态弄丢）
      try {
        S.equity = S.equity.slice(-2000);
        S.events = S.events.slice(-200);
        S.fills = S.fills.slice(-400);
        S.rounds = S.rounds.slice(-500);
        localStorage.setItem(KEY, JSON.stringify(S));
        lastSave = Date.now();
      } catch (e2) {}
    }
  }
  function save(now_) {
    if (now_) { persist(); return; }
    if (saveTimer) return;
    var wait = Math.max(0, 2000 - (Date.now() - lastSave));
    saveTimer = setTimeout(function () { saveTimer = null; persist(); }, wait);
  }

  function id() { return S.seq++; }

  function px(sym) { return S.prices[sym] || (SYMBOLS[sym] && SYMBOLS[sym].px) || 0; }

  function upl(p) { return (px(p.symbol) - p.entry) * p.qty * p.side; }

  function liqOf(p, equity) {
    var q = Math.abs(p.qty);
    if (q <= 0) return 0;
    if (p.mode === 'isolated') {
      // 多：entry - (margin - entry*qty*MMR)/qty ；空反之。buf<0 表示已穿维持保证金
      var buf = p.margin - q * p.entry * CFG.mmr;
      var lp = p.entry - p.side * buf / q;
      return Math.max(p.side > 0 ? Math.min(lp, p.entry) : Math.max(lp, p.entry), 0);
    }
    var raw = p.entry - p.side * Math.max(equity - q * p.entry * CFG.mmr, 0) / q;
    return Math.max(raw, 0);
  }

  function usedMargin() { return S.positions.reduce(function (a, p) { return a + p.margin; }, 0); }
  function unrealized() { return S.positions.reduce(function (a, p) { return a + upl(p); }, 0); }

  function snapshot() {
    var eq = S.account.balance + unrealized();
    var used = usedMargin();
    return {
      balance: r2(S.account.balance), equity: r2(eq), initial: S.account.initial,
      pnlPct: r2((eq / S.account.initial - 1) * 100),
      used: r2(used), free: r2(eq - used), upl: r2(unrealized()),
      positions: S.positions.map(function (p) {
        var u = upl(p);
        return {
          id: p.id, symbol: p.symbol, side: p.side, qty: p.qty, entry: p.entry,
          leverage: r2(p.leverage), mode: p.mode, margin: r2(p.margin),
          mark: px(p.symbol), upl: r2(u),
          roe: p.margin ? r2(u / p.margin * 100) : 0,
          liq: r2(liqOf(p, eq)), openedAt: p.openedAt,
          dist: p.side > 0 ? r2((px(p.symbol) / liqOf(p, eq) - 1) * 100) : r2((1 - px(p.symbol) / liqOf(p, eq)) * 100)
        };
      }),
      orders: S.orders.filter(function (o) { return o.status === 'open'; }),
      fills: S.fills.slice(-60).reverse(),
      rounds: S.rounds.slice(-40).reverse(),
      notes: S.notes.slice(-20).reverse(),
      online: !!S.online,
      prices: S.prices,
      symbols: Object.keys(SYMBOLS).map(function (k) {
        return { sym: k, name: SYMBOLS[k].name, maxlev: SYMBOLS[k].maxlev };
      })
    };
  }

  function ev(kind, detail) {
    S.events.push({ id: id(), ts: now(), kind: kind, detail: detail });
    if (S.events.length > 800) S.events.splice(0, 200);
  }

  function fill(o) {
    o.id = o.id || id();
    S.fills.push(o);
    if (S.fills.length > 1200) S.fills.splice(0, 400);
  }

  /* ---------------- 开仓 / 加仓 / 反手 ---------------- */
  function open(o) {
    var sym = o.symbol, side = o.side > 0 ? 1 : -1, qty = +o.qty, lev = Math.min(+o.leverage || 10, (SYMBOLS[sym] || {}).maxlev || 125);
    var mode = o.mode === 'cross' ? 'cross' : 'isolated';
    var type = o.type === 'limit' ? 'limit' : 'market';
    var mark = px(sym);
    if (!(qty > 0)) return { ok: false, error: '数量必须大于 0' };
    if (!mark) return { ok: false, error: '行情未就绪' };

    var cur = S.positions.filter(function (p) { return p.symbol === sym; })[0] || null;

    if (cur && cur.side !== side) {
      if (o.flip) {
        var needFlip = qty * mark / lev;
        // 平旧仓会结算浮盈亏+手续费，用「平仓后权益」判断，否则极端浮亏时会平了仓却开不回来
        var closePnl = (mark - cur.entry) * cur.qty * cur.side;
        var closeFee = Math.abs(cur.qty * mark) * CFG.taker;
        var eqAfterClose = S.account.balance + closePnl - closeFee + (unrealized() - upl(cur));
        if (needFlip > eqAfterClose + 1e-8) return { ok: false, error: '反手失败：平仓后保证金不足，仓位未动' };
        close({ symbol: sym }, cur.qty, 'flip');
        cur = null;
      } else {
        var cut = Math.min(qty, cur.qty);
        close({ symbol: sym }, cut, 'flip');
        qty = r2(qty - cut);
        if (qty <= 0) { save(true); return { ok: true, mode: 'close_only' }; }
        cur = S.positions.filter(function (p) { return p.symbol === sym; })[0] || null;
      }
    }

    var notional = qty * mark;
    var need = notional / lev;
    var eq = S.account.balance + unrealized();
    if (need > eq + 1e-8) return { ok: false, error: '保证金不足：需要 ' + need.toFixed(2) + '，可用 ' + eq.toFixed(2) };

    if (type === 'limit') {
      var lp = +o.price || mark;
      var ord = { id: id(), ts: now(), symbol: sym, type: 'limit', side: side, qty: qty, price: lp, leverage: lev, mode: mode, status: 'open' };
      S.orders.push(ord);
      ev('order', sym + ' ' + (side > 0 ? '买' : '卖') + ' ' + qty + ' @ ' + lp + ' 挂单');
      save(true);
      return { ok: true, pending: true, id: ord.id };
    }

    var f = fee(notional, true);
    var ord2 = { id: id(), ts: now(), symbol: sym, type: 'market', side: side, qty: qty, price: mark, leverage: lev, mode: mode, status: 'filled', fillPrice: mark, fee: f };
    S.orders.push(ord2);

    if (cur && cur.side === side) {
      var nq = r2(cur.qty + qty);
      var entry = (cur.entry * cur.qty + mark * qty) / nq;
      cur.qty = nq; cur.entry = r2(entry);
      // 加仓不改杠杆：保证金按「新均价 × 新数量 / 本次杠杆」重算，避免杠杆飘到 10.5x
      cur.margin = r2(nq * cur.entry / lev);
      cur.leverage = lev;
      cur.fees = r2((cur.fees || 0) + f);
      ev('add', sym + ' 加仓 ' + qty + ' → 均价 ' + cur.entry.toFixed(4) + ' 杠杆 ' + cur.leverage.toFixed(1) + 'x');
    } else {
      var pos = {
        id: id(), symbol: sym, side: side, qty: qty, entry: mark, leverage: lev, mode: mode,
        margin: r2(qty * mark / lev), openedAt: now(), fees: f, ctx: ctxSnap(mark),
        stop: (+o.stop > 0 ? +o.stop : null)
      };
      S.positions.push(pos);
      ev('open', sym + ' ' + (side > 0 ? '多' : '空') + ' ' + qty + ' @ ' + mark.toFixed(4) + ' ' + lev + 'x ' + mode);
    }
    S.account.balance = r2(S.account.balance - f);
    fill({ id: id(), ts: now(), symbol: sym, side: side, qty: qty, price: mark, fee: f, kind: 'open', pnl: 0, ctx: ctxSnap(mark) });
    save(true);
    return { ok: true };
  }

  /* ---------------- 平仓 ---------------- */
  function close(a, qtyOpt, kind) {
    var sym = a.symbol;
    var p = S.positions.filter(function (x) { return x.symbol === sym; })[0];
    if (!p) return { ok: false, error: '该标的无持仓' };
    var q = Math.min(qtyOpt || p.qty, p.qty);
    var mark = kind === 'liq' ? (a.price || px(sym)) : px(sym);
    var pnl = (mark - p.entry) * q * p.side;
    var f = fee(q * mark, true) + (kind === 'liq' ? q * mark * CFG.liqFee : 0);
    var part = q / p.qty;
    var marginPart = p.margin * part;

    S.account.balance = r2(S.account.balance + pnl - f);
    S.rounds.push({
      symbol: sym, side: p.side, qty: q, entry: p.entry, exitPrice: mark, leverage: p.leverage,
      openedAt: p.openedAt, closedAt: now(), pnl: r2(pnl), fees: r2(f),
      holdSec: Math.max(1, Math.round(now() - p.openedAt)), kind: kind || 'manual',
      ctxIn: p.ctx || null, ctxOut: ctxSnap(mark)
    });
    if (S.rounds.length > 600) S.rounds.splice(0, 200);
    fill({ id: id(), ts: now(), symbol: sym, side: -p.side, qty: q, price: mark, fee: f, pnl: r2(pnl - f), kind: kind || 'manual' });

    if (q >= p.qty - 1e-9) {
      S.positions = S.positions.filter(function (x) { return x !== p; });
    } else {
      p.qty = r2(p.qty - q);
      if (p.mode === 'isolated') p.margin = r2(Math.max(p.margin - marginPart, 0));
      p.leverage = Math.min(SYMBOLS[sym].maxlev, Math.max(1, r2(p.qty * p.entry / Math.max(p.margin, 1e-9))));
    }
    ev(kind || 'manual', sym + ' ' + (p.side > 0 ? '平多' : '平空') + ' ' + q + ' @ ' + mark.toFixed(4) + ' pnl=' + pnl.toFixed(2));
    save(true);
    return { ok: true, pnl: r2(pnl - f) };
  }

  function cancel(oid) {
    var o = S.orders.filter(function (x) { return x.id === oid; })[0];
    if (!o) return { ok: false };
    o.status = 'canceled';
    save(true);
    return { ok: true };
  }

  /* ---------------- 每 tick：限价成交 + 强平 + 快照 + 资金费 ---------------- */
  function tick(prices) {
    var t = now();
    if (prices) {
      Object.keys(prices).forEach(function (k) {
        if (prices[k] > 0) { S.prices[k] = prices[k]; S.priceTs[k] = t; }
      });
    }
    // 限价单成交
    S.orders.filter(function (o) { return o.status === 'open'; }).forEach(function (o) {
      var m = px(o.symbol);
      var hit = (o.side > 0 && m <= o.price) || (o.side < 0 && m >= o.price);
      if (!hit) return;
      o.status = 'filled'; o.filledAt = t; o.fillPrice = o.price;
      o.fee = fee(o.qty * o.price, false);
      var cur = S.positions.filter(function (p) { return p.symbol === o.symbol; })[0];
      if (cur && cur.side !== o.side) {
        var origQty = cur.qty;
        close({ symbol: o.symbol }, Math.min(o.qty, origQty), 'flip');
        var rest = r2(o.qty - Math.min(o.qty, origQty));
        if (rest > 1e-9) {
          S.positions.push({ id: id(), symbol: o.symbol, side: o.side, qty: rest, entry: o.price, leverage: o.leverage, mode: o.mode, margin: r2(rest * o.price / o.leverage), openedAt: t, fees: o.fee });
        }
      } else if (cur) {
        var nq = r2(cur.qty + o.qty);
        cur.entry = r2((cur.entry * cur.qty + o.price * o.qty) / nq);
        cur.qty = nq;
        cur.margin = r2(nq * cur.entry / o.leverage);
        cur.leverage = o.leverage;
      } else {
        S.positions.push({ id: id(), symbol: o.symbol, side: o.side, qty: o.qty, entry: o.price, leverage: o.leverage, mode: o.mode, margin: r2(o.qty * o.price / o.leverage), openedAt: t, fees: o.fee });
      }
      S.account.balance = r2(S.account.balance - o.fee);
      fill({ id: id(), ts: t, symbol: o.symbol, side: o.side, qty: o.qty, price: o.price, fee: o.fee, kind: 'open', pnl: 0, ctx: ctxSnap(o.price) });
      ev('fill', o.symbol + ' 限价成交 ' + o.qty + ' @ ' + o.price);
    });

    // 止损（闯关模式每笔必须带）
    S.positions.slice().forEach(function (p) {
      if (!p.stop) return;
      var m2 = px(p.symbol);
      if (!m2) return;
      var hit = (p.side > 0 && m2 <= p.stop) || (p.side < 0 && m2 >= p.stop);
      if (hit) {
        close({ symbol: p.symbol, price: p.stop }, p.qty, 'stop');
        ev('stop', p.symbol + ' 触发止损 ' + p.stop.toFixed(4));
      }
    });

    // 强平
    var eq = S.account.balance + unrealized();
    S.positions.slice().forEach(function (p) {
      var lq = liqOf(p, eq);
      var m = px(p.symbol);
      if (lq && ((p.side > 0 && m <= lq) || (p.side < 0 && m >= lq))) {
        close({ symbol: p.symbol, price: lq }, p.qty, 'liq');
        ev('liq', '爆仓 ' + p.symbol + ' 强平价 ' + lq.toFixed(4) + ' 标记价 ' + m.toFixed(4));
        eq = S.account.balance + unrealized();
      }
    });

    // 权益快照
    var last = S.equity[S.equity.length - 1];
    if (!last || t - last.ts >= CFG.snapEvery) {
      S.equity.push({ ts: t, equity: r2(S.account.balance + unrealized()), balance: r2(S.account.balance), upl: r2(unrealized()), used: r2(usedMargin()) });
      if (S.equity.length > 9000) S.equity.splice(0, 3000);
    }
    // 资金费（回放模式跳过：虚拟时间会大跳）
    if (_clock == null && t - (S.kv.fundingTs || t) >= CFG.fundingEvery) {
      var total = 0;
      S.positions.forEach(function (p) { total += Math.abs(p.qty) * px(p.symbol) * CFG.funding; });
      if (total > 0) { S.account.balance = r2(S.account.balance - total); ev('funding', '资金费 ' + total.toFixed(2)); }
      S.kv.fundingTs = t;
    }
    save();
  }

  /* ---------------- 复盘 ---------------- */
  function review() {
    var rs = S.rounds.slice();
    var n = rs.length;
    var wins = rs.filter(function (r) { return r.pnl > 0; });
    var losses = rs.filter(function (r) { return r.pnl <= 0; });
    var gw = wins.reduce(function (a, r) { return a + r.pnl; }, 0);
    var gl = -losses.reduce(function (a, r) { return a + r.pnl; }, 0);
    var fees = rs.reduce(function (a, r) { return a + (r.fees || 0); }, 0);
    var holds = rs.filter(function (r) { return r.holdSec > 0; }).map(function (r) { return r.holdSec; });
    var levs = rs.map(function (r) { return r.leverage; });
    var peak = 0, mdd = 0;
    S.equity.forEach(function (e) {
      if (e.equity > peak) peak = e.equity;
      if (peak > 0) mdd = Math.max(mdd, (peak - e.equity) / peak);
    });
    var consec = 0, maxConsec = 0;
    rs.forEach(function (r) { if (r.pnl <= 0) { consec++; maxConsec = Math.max(maxConsec, consec); } else consec = 0; });

    var rep = {
      trades: n, wins: wins.length, losses: losses.length,
      winRate: n ? r2(wins.length / n * 100) : 0,
      pf: gl > 0 ? r2(gw / gl) : (gw > 0 ? 99 : 0),
      avgWin: wins.length ? r2(gw / wins.length) : 0,
      avgLoss: losses.length ? r2(-gl / losses.length) : 0,
      expectancy: n ? r2(rs.reduce(function (a, r) { return a + r.pnl; }, 0) / n) : 0,
      net: r2(rs.reduce(function (a, r) { return a + r.pnl; }, 0)),
      fees: r2(fees), mdd: r2(mdd * 100),
      avgHoldMin: holds.length ? r2(holds.reduce(function (a, b) { return a + b; }, 0) / holds.length / 60) : 0,
      maxHoldMin: holds.length ? r2(Math.max.apply(null, holds) / 60) : 0,
      avgLev: levs.length ? r2(levs.reduce(function (a, b) { return a + b; }, 0) / levs.length) : 0,
      maxLev: levs.length ? Math.max.apply(null, levs) : 0,
      longRatio: n ? r2(rs.filter(function (r) { return r.side > 0; }).length / n * 100) : 0,
      liq: rs.filter(function (r) { return r.kind === 'liq'; }).length,
      flipRatio: n ? r2(rs.filter(function (r) { return r.kind === 'flip'; }).length / n * 100) : 0,
      best: rs.length ? r2(Math.max.apply(null, rs.map(function (r) { return r.pnl; }))) : 0,
      worst: rs.length ? r2(Math.min.apply(null, rs.map(function (r) { return r.pnl; }))) : 0,
      maxConsecLoss: maxConsec,
      rounds: rs.slice(-40).reverse(),
      notes: S.notes.slice(-20).reverse(),
      diagnosis: []
    };
    var d = rep.diagnosis;
    if (n < 5) d.push('样本不足（' + n + ' 笔平仓）：先练够 20 笔再看结构。');
    else {
      if (rep.winRate >= 55 && rep.pf < 1.2) d.push('胜率不低但盈亏比只有 ' + rep.pf + '：赢小亏大，检查是否拿不住盈利单、止损给太宽。');
      if (rep.winRate < 40 && rep.pf > 1.5) d.push('低胜率高盈亏比（' + rep.winRate + '% / PF ' + rep.pf + '）：趋势型打法，关键是别在震荡里连续试错。');
      if (rep.avgLev > 40) d.push('平均杠杆 ' + rep.avgLev + 'x 偏高：2% 反向波动就接近强平线。');
      if (rep.avgHoldMin < 5) d.push('平均持仓 ' + rep.avgHoldMin + ' 分钟：接近情绪化高频，注意被 1 分钟噪音吓出。');
      if (rep.flipRatio > 25) d.push('反手占比 ' + rep.flipRatio + '%：频繁反手通常是扛单后的情绪动作，不是信号。');
      if (rep.liq > 0) d.push('发生 ' + rep.liq + ' 次爆仓：杠杆与止损位置不匹配。');
      if (rep.maxConsecLoss >= 4) d.push('最长连亏 ' + rep.maxConsecLoss + ' 笔：缺少冷却机制（连亏 3 笔应降杠杆/停手）。');
      if (rep.fees > Math.abs(rep.net) * 0.5 && rep.fees > 0) d.push('手续费 ' + rep.fees + ' 已接近/超过净盈亏的一半：频率太高或仓位相对本金过大。');
      if (rep.mdd > 30) d.push('最大回撤 ' + rep.mdd + '%：单次风险敞口需要压到账户的 1-2%。');
    }
    return rep;
  }

  function note(text) {
    S.notes.push({ ts: now(), text: String(text).slice(0, 500) });
    if (S.notes.length > 200) S.notes.splice(0, 50);
    save(true);
  }

  function reset(balance) {
    S = fresh(balance || 10000);
    save(true);
  }

  function exportAll() {
    return {
      exportedAt: new Date().toISOString(),
      account: S.account, positions: S.positions, orders: S.orders, fills: S.fills,
      rounds: S.rounds, equity: S.equity, notes: S.notes, events: S.events,
      review: review()
    };
  }

  load();

  root.Engine = {
    CFG: CFG, SYMBOLS: SYMBOLS,
    state: function () { return S; },
    snapshot: snapshot, tick: tick, open: open, close: close, cancel: cancel,
    review: review, note: note, reset: reset, exportAll: exportAll,
    px: px, save: save,
    setStop: function (sym, v) {
      var p = S.positions.filter(function (x) { return x.symbol === sym; })[0];
      if (p) { p.stop = (+v > 0 ? +v : null); save(true); }
    },
    setClock: function (t) { _clock = t; },
    setCtx: setCtx,
    isReplay: function () { return _clock != null; }
  };
})(window);
