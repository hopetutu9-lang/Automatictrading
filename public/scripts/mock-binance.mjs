// LOCAL MOCK of the Binance USDT-M Futures REST API, used ONLY by scripts/protection-test.mjs.
// This is NOT Binance Testnet. It is an approximation written from the public API docs, so
// passing against it does not prove the real exchange behaves identically. Run
// scripts/testnet-e2e.mjs with your own Binance Testnet keys for the real thing.
import http from "node:http";

export function createMockBinance() {
  const symbols = {
    BTCUSDT: { tick: "0.10", step: "0.001", minQty: "0.001", minNotional: "100", marketMax: "500" },
    TRXUSDT: { tick: "0.00001", step: "1", minQty: "1", minNotional: "5", marketMax: "5000000" },
  };
  let s;
  const reset = () => {
    s = {
      hedge: false,
      prices: { BTCUSDT: 60000, TRXUSDT: 0.25 },
      wallet: 10000,
      positions: new Map(), // `${symbol}|${positionSide}` -> {amt, entry, leverage}
      orders: new Map(),
      algos: new Map(),
      trades: [],
      nextOrder: 1000, nextAlgo: 5000, nextTrade: 1,
      leverage: {}, marginSet: {},
      failures: [], // {match, times, status, code, msg, drop, after}
      log: [],
    };
  };
  reset();

  const dec = (v) => String(v).includes(".") ? String(v).split(".")[1].length : 0;
  const posKey = (sym, ps) => `${sym}|${ps}`;
  const mark = (sym) => s.prices[sym];
  const err = (status, code, msg) => ({ status, body: { code, msg } });
  const posFor = (sym, ps) => s.positions.get(posKey(sym, ps));

  function fill({ symbol, side, qty, positionSide, price }) {
    const ps = s.hedge ? positionSide : "BOTH";
    const key = posKey(symbol, ps);
    const pos = s.positions.get(key) ?? { amt: 0, entry: 0 };
    const signed = side === "BUY" ? qty : -qty;
    let realized = 0;
    const reducing = pos.amt !== 0 && Math.sign(pos.amt) !== Math.sign(signed);
    if (reducing) {
      const closed = Math.min(Math.abs(pos.amt), qty);
      realized = (price - pos.entry) * closed * Math.sign(pos.amt);
      pos.amt += signed;
      if (Math.abs(pos.amt) < 1e-12) pos.amt = 0;
    } else {
      const total = Math.abs(pos.amt) + qty;
      pos.entry = (pos.entry * Math.abs(pos.amt) + price * qty) / total;
      pos.amt += signed;
    }
    s.positions.set(key, pos);
    const commission = price * qty * 0.0004;
    s.wallet += realized - commission;
    return { realized, commission, key, pos };
  }

  function recordOrder(o, fillInfo, price, qty) {
    const id = s.nextOrder++;
    const order = {
      orderId: id, symbol: o.symbol, side: o.side, type: o.type, status: "FILLED",
      origQty: String(qty), executedQty: String(qty), avgPrice: String(price), price: "0",
      cumQuote: String(price * qty), clientOrderId: o.newClientOrderId || `mock_${id}`,
      positionSide: o.positionSide || "BOTH", reduceOnly: o.reduceOnly === "true", updateTime: Date.now(),
    };
    s.orders.set(id, order);
    s.trades.push({
      id: s.nextTrade++, orderId: id, symbol: o.symbol, side: o.side, price: String(price), qty: String(qty),
      realizedPnl: String(fillInfo.realized), commission: String(fillInfo.commission), commissionAsset: "USDT",
      positionSide: o.positionSide || "BOTH", time: Date.now(),
    });
    return order;
  }

  function marketOrder(o) {
    const qty = Number(o.quantity);
    const price = mark(o.symbol);
    const ps = o.positionSide || "BOTH";
    if (s.hedge && !["LONG", "SHORT"].includes(ps)) return err(400, -4061, "Order's position side does not match user's setting.");
    if (!s.hedge && ps !== "BOTH") return err(400, -4061, "Order's position side does not match user's setting.");
    if (s.hedge && o.reduceOnly) return err(400, -1106, "Parameter 'reduceOnly' sent when not required.");
    const pos = posFor(o.symbol, s.hedge ? ps : "BOTH");
    const amt = pos?.amt ?? 0;
    const signed = o.side === "BUY" ? qty : -qty;
    if (o.reduceOnly === "true") {
      if (amt === 0 || Math.sign(amt) === Math.sign(signed)) return err(400, -2022, "ReduceOnly Order is rejected.");
      if (qty > Math.abs(amt) + 1e-12) return err(400, -2022, "ReduceOnly Order is rejected.");
    }
    if (s.hedge) {
      const closing = (ps === "LONG" && o.side === "SELL") || (ps === "SHORT" && o.side === "BUY");
      if (closing && qty > Math.abs(amt) + 1e-12) return err(400, -2022, "ReduceOnly Order is rejected.");
    }
    const info = fill({ symbol: o.symbol, side: o.side, qty, positionSide: ps, price });
    const order = recordOrder(o, info, price, qty);
    afterPositionChange(o.symbol, info.key);
    return { status: 200, body: order };
  }

  function afterPositionChange(symbol, key) {
    const pos = s.positions.get(key);
    if (pos && pos.amt === 0) {
      const ps = key.split("|")[1];
      for (const a of s.algos.values()) {
        if (a.algoStatus === "NEW" && a.symbol === symbol && a.closePosition && (a.positionSide === ps || !s.hedge)) a.algoStatus = "CANCELED";
      }
    }
  }

  function runTriggers(symbol) {
    const px = mark(symbol);
    for (const a of [...s.algos.values()]) {
      if (a.algoStatus !== "NEW" || a.symbol !== symbol) continue;
      const trig = Number(a.triggerPrice);
      const hit = a.orderType === "STOP_MARKET"
        ? (a.side === "SELL" ? px <= trig : px >= trig)
        : (a.side === "SELL" ? px >= trig : px <= trig);
      if (!hit) continue;
      const ps = s.hedge ? a.positionSide : "BOTH";
      const pos = posFor(symbol, ps);
      if (!pos || pos.amt === 0) { a.algoStatus = "EXPIRED"; continue; }
      const qty = a.closePosition ? Math.abs(pos.amt) : Math.min(Number(a.quantity), Math.abs(pos.amt));
      const info = fill({ symbol, side: a.side, qty, positionSide: a.positionSide, price: px });
      const order = recordOrder({ symbol, side: a.side, type: "MARKET", positionSide: a.positionSide }, info, px, qty);
      a.algoStatus = "FINISHED"; a.actualOrderId = String(order.orderId); a.triggerTime = Date.now();
      afterPositionChange(symbol, info.key);
    }
  }

  function algoView(a) {
    return {
      algoId: a.algoId, clientAlgoId: a.clientAlgoId, algoType: "CONDITIONAL", orderType: a.orderType, symbol: a.symbol,
      side: a.side, positionSide: a.positionSide, quantity: a.quantity, triggerPrice: a.triggerPrice, algoStatus: a.algoStatus,
      closePosition: a.closePosition, reduceOnly: a.reduceOnly, workingType: a.workingType ?? "MARK_PRICE", priceProtect: false,
      actualOrderId: a.actualOrderId ?? "", createTime: a.createTime, updateTime: Date.now(), timeInForce: "GTC",
    };
  }

  function placeAlgo(o) {
    if (o.algoType !== "CONDITIONAL") return err(400, -1102, "Mandatory parameter 'algoType' was not sent, was empty/null, or malformed.");
    if (!["STOP_MARKET", "TAKE_PROFIT_MARKET"].includes(o.type)) return err(400, -4120, "Order type not supported for this endpoint.");
    if (!o.triggerPrice) return err(400, -1102, "Mandatory parameter 'triggerPrice' was not sent, was empty/null, or malformed.");
    if (o.clientAlgoId && !/^[\.A-Z\:/a-z0-9_-]{1,36}$/.test(o.clientAlgoId)) return err(400, -4015, "Client tran id length should be less than 36 chars");
    if (o.clientAlgoId) { for (const a of s.algos.values()) if (a.clientAlgoId === o.clientAlgoId) return err(400, -4116, "Duplicate clientAlgoId."); }
    const ps = o.positionSide || "BOTH";
    if (s.hedge && !["LONG", "SHORT"].includes(ps)) return err(400, -4061, "Order's position side does not match user's setting.");
    if (!s.hedge && ps !== "BOTH") return err(400, -4061, "Order's position side does not match user's setting.");
    if (s.hedge && o.reduceOnly) return err(400, -1106, "Parameter 'reduceOnly' sent when not required.");
    const closeP = o.closePosition === "true";
    if (closeP && o.quantity) return err(400, -1106, "Parameter 'quantity' sent when not required.");
    if (!closeP && !o.quantity) return err(400, -1102, "Mandatory parameter 'quantity' was not sent, was empty/null, or malformed.");
    const trig = Number(o.triggerPrice);
    const px = mark(o.symbol);
    const immediate = o.type === "STOP_MARKET"
      ? (o.side === "SELL" ? trig >= px : trig <= px)
      : (o.side === "SELL" ? trig <= px : trig >= px);
    if (immediate) return err(400, -2021, "Order would immediately trigger.");
    const pos = posFor(o.symbol, s.hedge ? ps : "BOTH");
    const amt = pos?.amt ?? 0;
    const exitsRight = s.hedge ? ((ps === "LONG" && o.side === "SELL") || (ps === "SHORT" && o.side === "BUY")) : (Math.sign(amt) === (o.side === "SELL" ? 1 : -1));
    if ((closeP || o.reduceOnly === "true") && (amt === 0 || !exitsRight)) return err(400, -4509, "Time in Force (TIF) GTE can only be used with open positions or open orders.");
    if (closeP) {
      for (const a of s.algos.values()) {
        if (a.algoStatus === "NEW" && a.symbol === o.symbol && a.closePosition && a.side === o.side && a.orderType === o.type && a.positionSide === ps) {
          return err(400, -4130, "An open stop or take profit order with GTE and closePosition in the direction is existing.");
        }
      }
    }
    if (o.quantity && Number(o.quantity) > Math.abs(amt) + 1e-12 && (o.reduceOnly === "true" || s.hedge)) return err(400, -2022, "ReduceOnly Order is rejected.");
    const algoId = String(s.nextAlgo++);
    const a = {
      algoId, clientAlgoId: o.clientAlgoId || `mockalgo${algoId}`, orderType: o.type, symbol: o.symbol, side: o.side,
      positionSide: ps, quantity: o.quantity ?? "0", triggerPrice: o.triggerPrice, algoStatus: "NEW", closePosition: closeP,
      reduceOnly: o.reduceOnly === "true", workingType: o.workingType, createTime: Date.now(),
    };
    s.algos.set(algoId, a);
    return { status: 200, body: algoView(a) };
  }

  function handle(method, path, q) {
    if (path === "/fapi/v1/time") return { status: 200, body: { serverTime: Date.now() } };
    if (path === "/fapi/v1/exchangeInfo") {
      return { status: 200, body: { symbols: Object.entries(symbols).map(([symbol, r]) => ({
        symbol, status: "TRADING", contractType: "PERPETUAL", quoteAsset: "USDT", baseAsset: symbol.replace("USDT", ""),
        pricePrecision: dec(r.tick), quantityPrecision: dec(r.step),
        filters: [
          { filterType: "PRICE_FILTER", tickSize: r.tick, minPrice: r.tick, maxPrice: "1000000" },
          { filterType: "LOT_SIZE", stepSize: r.step, minQty: r.minQty, maxQty: "10000000" },
          { filterType: "MARKET_LOT_SIZE", stepSize: r.step, minQty: r.minQty, maxQty: r.marketMax },
          { filterType: "MIN_NOTIONAL", notional: r.minNotional },
        ] })) } };
    }
    if (path === "/fapi/v1/ticker/price") return { status: 200, body: { symbol: q.symbol, price: String(mark(q.symbol)) } };
    if (path === "/fapi/v1/premiumIndex") return { status: 200, body: { symbol: q.symbol, markPrice: String(mark(q.symbol)), indexPrice: String(mark(q.symbol)) } };
    if (path === "/fapi/v1/positionSide/dual") {
      if (method === "POST") { s.hedge = q.dualSidePosition === "true"; return { status: 200, body: { code: 200, msg: "success" } }; }
      return { status: 200, body: { dualSidePosition: s.hedge } };
    }
    if (path === "/fapi/v1/leverage") { s.leverage[q.symbol] = Number(q.leverage); return { status: 200, body: { symbol: q.symbol, leverage: Number(q.leverage) } }; }
    if (path === "/fapi/v1/marginType") {
      if (s.marginSet[q.symbol] === q.marginType) return err(400, -4046, "No need to change margin type.");
      s.marginSet[q.symbol] = q.marginType; return { status: 200, body: { code: 200, msg: "success" } };
    }
    if (path === "/fapi/v2/account") {
      const open = [...s.positions.entries()].filter(([, p]) => p.amt !== 0);
      let upnl = 0;
      const positions = open.map(([key, p]) => {
        const [symbol, positionSide] = key.split("|");
        const u = (mark(symbol) - p.entry) * p.amt; upnl += u;
        const lev = s.leverage[symbol] ?? 3;
        return { symbol, positionSide, positionAmt: String(p.amt), initialMargin: String(Math.abs(p.amt) * mark(symbol) / lev), maintMargin: String(Math.abs(p.amt) * mark(symbol) * 0.005), unrealizedProfit: String(u), leverage: String(lev) };
      });
      return { status: 200, body: { canTrade: true, totalWalletBalance: String(s.wallet), availableBalance: String(s.wallet * 0.9), totalUnrealizedProfit: String(upnl), assets: [{ asset: "USDT", walletBalance: String(s.wallet), availableBalance: String(s.wallet * 0.9) }], positions } };
    }
    if (path === "/fapi/v2/positionRisk") {
      const rows = [...s.positions.entries()].filter(([, p]) => p.amt !== 0).map(([key, p]) => {
        const [symbol, positionSide] = key.split("|");
        const m = mark(symbol);
        return { symbol, positionSide, positionAmt: String(p.amt), entryPrice: String(p.entry), markPrice: String(m), unRealizedProfit: String((m - p.entry) * p.amt), liquidationPrice: String(p.amt > 0 ? p.entry * 0.7 : p.entry * 1.3), leverage: String(s.leverage[symbol] ?? 3), marginType: (s.marginSet[symbol] ?? "isolated").toLowerCase().replace("crossed", "cross"), notional: String(m * p.amt), updateTime: Date.now() };
      });
      return { status: 200, body: q.symbol ? rows.filter((r) => r.symbol === q.symbol) : rows };
    }
    if (path === "/fapi/v1/order") {
      if (method === "POST") {
        if (!["MARKET", "LIMIT"].includes(q.type)) return err(400, -4120, "Order type not supported for this endpoint. Please use the Algo Order API endpoints instead.");
        if (q.type === "MARKET") return marketOrder(q);
        const id = s.nextOrder++;
        const o = { orderId: id, symbol: q.symbol, side: q.side, type: "LIMIT", status: "NEW", origQty: q.quantity, executedQty: "0", avgPrice: "0", price: q.price, clientOrderId: q.newClientOrderId || `mock_${id}`, positionSide: q.positionSide || "BOTH", reduceOnly: false, updateTime: Date.now() };
        s.orders.set(id, o); return { status: 200, body: o };
      }
      if (method === "GET") {
        const id = q.orderId;
        if (id === undefined && !q.origClientOrderId) return err(400, -1102, "Mandatory parameter 'orderId' was not sent, was empty/null, or malformed.");
        if (id !== undefined && !/^\d+$/.test(id)) return err(400, -1102, "Mandatory parameter 'orderId' was not sent, was empty/null, or malformed.");
        const o = id !== undefined ? s.orders.get(Number(id)) : [...s.orders.values()].find((x) => x.clientOrderId === q.origClientOrderId);
        return o ? { status: 200, body: o } : err(400, -2013, "Order does not exist.");
      }
      if (method === "DELETE") {
        const o = s.orders.get(Number(q.orderId));
        if (!o) return err(400, -2011, "Unknown order sent.");
        if (o.status === "NEW") o.status = "CANCELED"; return { status: 200, body: o };
      }
    }
    if (path === "/fapi/v1/openOrders") return { status: 200, body: [...s.orders.values()].filter((o) => o.status === "NEW" && (!q.symbol || o.symbol === q.symbol)) };
    if (path === "/fapi/v1/algoOrder") {
      if (method === "POST") return placeAlgo(q);
      let a;
      if (q.algoId !== undefined) { if (!/^\d+$/.test(q.algoId)) return err(400, -1102, "Mandatory parameter 'algoId' was not sent, was empty/null, or malformed."); a = s.algos.get(q.algoId); }
      else if (q.clientAlgoId) a = [...s.algos.values()].find((x) => x.clientAlgoId === q.clientAlgoId);
      else return err(400, -1102, "Mandatory parameter 'algoId' was not sent, was empty/null, or malformed.");
      if (!a) return err(400, -2013, "Order does not exist.");
      if (method === "DELETE") { if (a.algoStatus === "NEW") a.algoStatus = "CANCELED"; return { status: 200, body: { algoId: a.algoId, clientAlgoId: a.clientAlgoId, code: "200", msg: "success" } }; }
      return { status: 200, body: algoView(a) };
    }
    if (path === "/fapi/v1/openAlgoOrders") return { status: 200, body: [...s.algos.values()].filter((a) => a.algoStatus === "NEW" && (!q.symbol || a.symbol === q.symbol)).map(algoView) };
    if (path === "/fapi/v1/algoOpenOrders" && method === "DELETE") { for (const a of s.algos.values()) if (a.algoStatus === "NEW" && a.symbol === q.symbol) a.algoStatus = "CANCELED"; return { status: 200, body: { code: 200, msg: "The operation of cancel all open order is done." } }; }
    if (path === "/fapi/v1/userTrades") return { status: 200, body: s.trades.filter((t) => t.symbol === q.symbol && (!q.orderId || String(t.orderId) === q.orderId)) };
    if (path === "/fapi/v1/income") return { status: 200, body: [] };
    if (path === "/fapi/v1/listenKey") return { status: 200, body: { listenKey: "mock-listen-key" } };
    return err(404, -5000, `Mock: unsupported ${method} ${path}`);
  }

  const server = http.createServer((req, res) => {
    const url = new URL(req.url, "http://x");
    const q = Object.fromEntries(url.searchParams);
    let raw = "";
    req.on("data", (c) => { raw += c; });
    req.on("end", () => {
      const path = url.pathname;
      if (path.startsWith("/__mock/")) {
        const body = raw ? JSON.parse(raw) : {};
        let out = { ok: true };
        if (path === "/__mock/reset") reset();
        else if (path === "/__mock/price") { s.prices[body.symbol] = body.price; runTriggers(body.symbol); }
        else if (path === "/__mock/hedge") s.hedge = Boolean(body.hedge);
        else if (path === "/__mock/fail") s.failures.push({ times: 1, ...body });
        else if (path === "/__mock/state") out = { positions: [...s.positions.entries()], algos: [...s.algos.values()], orders: [...s.orders.values()], wallet: s.wallet, log: s.log.slice(-200) };
        res.writeHead(200, { "content-type": "application/json" }); res.end(JSON.stringify(out)); return;
      }
      const label = `${req.method} ${path}`;
      s.log.push(label + (q.type ? ` ${q.type}` : "") + (q.closePosition ? " closePosition" : ""));
      const f = s.failures.find((x) => label.includes(x.match) && x.times > 0 && (!x.skip || (x.skip-- , false)));
      if (f) {
        f.times -= 1;
        if (f.drop) {
          // "accepted-but-unverifiable": optionally process the request, then cut the connection.
          if (f.after) handle(req.method, path, q);
          req.socket.destroy(); return;
        }
        res.writeHead(f.status ?? 400, { "content-type": "application/json" });
        res.end(JSON.stringify({ code: f.code ?? -1000, msg: f.msg ?? "mock injected failure" })); return;
      }
      const out = handle(req.method, path, q);
      res.writeHead(out.status, { "content-type": "application/json" });
      res.end(JSON.stringify(out.body));
    });
  });
  return {
    async start() { await new Promise((r) => server.listen(0, "127.0.0.1", r)); return `http://127.0.0.1:${server.address().port}`; },
    stop() { return new Promise((r) => server.close(r)); },
    get state() { return s; },
    async call(url, path, body = {}) { return (await fetch(url + path, { method: "POST", body: JSON.stringify(body) })).json(); },
  };
}
