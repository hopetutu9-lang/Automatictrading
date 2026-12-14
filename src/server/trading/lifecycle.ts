import { all, first, run } from "./database";
import { syncAccount, readSettings, writeSettings } from "./account";
import { futuresRequest, getSavedCredentials } from "./exchange";
import {
  cancelAlgoOrder,
  classifyFailure,
  isFiringAlgo,
  listOpenAlgoOrders,
  queryAlgoOrder,
  validId,
  isActiveAlgo,
  type AlgoOrder,
} from "./algo";
import { formatPrice, formatStep, getSymbolRules, type SymbolRules } from "./filters";
import {
  averageFillPrice,
  awaitFill,
  getOrder,
  getUserTrades,
  isHedgeMode,
  newClientOrderId,
  placeOrder,
  type ExchangeOrder,
} from "./orders";
import { notify } from "./notifications";
import {
  createManagedPosition,
  getManagedById,
  getOpenManaged,
  listManaged,
  positionKey,
  updateManagedPosition,
  withPositionKey,
  type ManagedPosition,
} from "./position-store";
import {
  applyBreakEven,
  applyTrailing,
  cancelStaleOurs,
  ensureProtection,
  exitSide,
  fetchLivePosition,
  forgetTrailingState,
  formatNumber,
  protectionContext,
  replaceProtective,
  stopAtOrBeyondEntry,
  type LivePosition,
  type ProtectionOutcome,
} from "./protection";
import type { CredentialsRecord } from "./types";
import { HttpError } from "./types";

const sleep = (milliseconds: number) => new Promise((resolve) => setTimeout(resolve, milliseconds));
const errorText = (error: unknown) =>
  error instanceof HttpError ? error.message : error instanceof Error ? error.message : "Unknown error";

export function log(level: "info" | "warning" | "error" | "trade", message: string): void {
  const clean = message
    .replace(/(?:api[_ -]?key|secret|signature|token)[=: ]+[^\s,;]+/gi, "[redacted]")
    .slice(0, 300);
  run("INSERT INTO logs(level,message,created_at) VALUES (?,?,?)", [level, clean, new Date().toISOString()]);
}

export type CloseReason =
  | "TAKE_PROFIT"
  | "STOP_LOSS"
  | "BREAK_EVEN_STOP"
  | "TRAILING_STOP"
  | "MANUAL_CLOSE"
  | "EMERGENCY_CLOSE"
  | "EXCHANGE_CLOSED";

const REASON_TEXT: Record<CloseReason, string> = {
  TAKE_PROFIT: "Take Profit filled",
  STOP_LOSS: "Stop Loss filled",
  BREAK_EVEN_STOP: "Break Even stop filled",
  TRAILING_STOP: "Trailing stop filled",
  MANUAL_CLOSE: "Closed manually",
  EMERGENCY_CLOSE: "Emergency close",
  EXCHANGE_CLOSED: "Closed on Binance (cause not confirmed: manual action on Binance, liquidation or ADL)",
};

// ---- Market close -------------------------------------------------------------------

/**
 * Closes the position at market, tolerating the reduce-only conflicts seen on Binance:
 * the live quantity is re-read before every attempt, the size is clamped to the MARKET
 * lot limits, an already-closed position counts as success, and our quantity-based
 * protective orders are removed if they block a reduce-only order (-2022/-4118).
 */
export async function marketClose(
  credentials: CredentialsRecord,
  symbol: string,
  direction: "LONG" | "SHORT",
): Promise<{ orderIds: string[]; lastOrder: ExchangeOrder | null }> {
  const rules = await getSymbolRules(credentials.environment, symbol);
  let hedge = await isHedgeMode(credentials);
  const orderIds: string[] = [];
  let lastOrder: ExchangeOrder | null = null;
  let cleaned = false;
  let sideRetry = false;
  for (let attempt = 0; attempt < 6; attempt += 1) {
    const live = await fetchLivePosition(credentials, symbol, direction, hedge);
    if (!live) return { orderIds, lastOrder };
    const quantity = Number(formatStep(Math.min(live.quantity, rules.marketMaxQty), rules.marketStepSize));
    if (!(quantity >= rules.marketMinQty && quantity > 0)) {
      throw new HttpError(502, `The remaining ${symbol} quantity ${live.quantity} is below Binance's close step; exposure is not confirmed closed.`);
    }
    try {
      const order = await placeOrder(credentials, {
        symbol,
        side: direction === "LONG" ? "SELL" : "BUY",
        type: "MARKET",
        quantity: formatStep(quantity, rules.marketStepSize),
        ...(hedge ? { positionSide: direction } : { reduceOnly: true }),
        newOrderRespType: "RESULT",
        newClientOrderId: newClientOrderId("close"),
      });
      const filled = await awaitFill(credentials, symbol, order);
      lastOrder = filled;
      const id = validId(filled.orderId);
      if (id) orderIds.push(id);
      if (!(Number(filled.executedQty ?? 0) > 0)) {
        throw new HttpError(502, `Binance has not confirmed an executed close for ${symbol} ${direction}.`);
      }
    } catch (error) {
      const failure = classifyFailure(error);
      if (failure === "NO_POSITION" || failure === "REDUCE_ONLY") {
        const still = await fetchLivePosition(credentials, symbol, direction, hedge);
        if (!still) return { orderIds, lastOrder };
        if (!cleaned) {
          cleaned = true;
          // Quantity-based protective orders count as open reduce-only orders: drop ours, retry.
          await cancelStaleOurs(credentials, { symbol, direction }, hedge, []).catch(() => 0);
        }
        await sleep(300);
        continue;
      }
      if (failure === "POSITION_SIDE" && !sideRetry) {
        sideRetry = true;
        hedge = await isHedgeMode(credentials, true);
        continue;
      }
      if (failure === "TRANSIENT" || failure === "RATE_LIMIT") {
        await sleep(500 * (attempt + 1));
        continue;
      }
      throw error;
    }
  }
  const remaining = await fetchLivePosition(credentials, symbol, direction, hedge);
  if (remaining) {
    throw new HttpError(502, `Binance still reports ${remaining.quantity} ${symbol} ${direction} exposure after close attempts; it is not marked closed.`);
  }
  return { orderIds, lastOrder };
}

// ---- Settlement (confirmed PnL, fees, funding) ----------------------------------------

async function settle(
  credentials: CredentialsRecord,
  symbol: string,
  orderIds: string[],
): Promise<{ gross: number | null; fees: number | null }> {
  let gross = 0;
  let fees = 0;
  for (const id of orderIds) {
    try {
      const trades = await getUserTrades(credentials, symbol, id);
      if (!trades.length) return { gross: null, fees: null };
      for (const trade of trades) {
        gross += trade.realizedPnl;
        if (!["USDT", "BUSD", "USDC", ""].includes(trade.commissionAsset)) return { gross: null, fees: null };
        fees += trade.commission;
      }
    } catch {
      return { gross: null, fees: null };
    }
  }
  return { gross, fees };
}

const fundingCache = new Map<string, { at: number; value: number | null }>();

export async function fundingFees(
  credentials: CredentialsRecord,
  symbol: string,
  sinceIso: string,
  cacheMs = 60_000,
): Promise<number | null> {
  const key = `${symbol}:${sinceIso}`;
  const cached = fundingCache.get(key);
  if (cached && Date.now() - cached.at < cacheMs) return cached.value;
  let value: number | null = null;
  try {
    const rows = await futuresRequest<Array<{ income: string }>>(credentials, "GET", "/fapi/v1/income", {
      symbol,
      incomeType: "FUNDING_FEE",
      startTime: new Date(sinceIso).getTime(),
      limit: 1000,
    });
    value = Array.isArray(rows) ? rows.reduce((sum, row) => sum + Number(row.income ?? 0), 0) : null;
  } catch {
    value = null;
  }
  fundingCache.set(key, { at: Date.now(), value });
  return value;
}

// ---- Close detection & finalisation -------------------------------------------------------

async function firedOrder(
  credentials: CredentialsRecord,
  symbol: string,
  algoId: string | null,
): Promise<{ algo: AlgoOrder; order: ExchangeOrder } | null> {
  if (!algoId) return null;
  const algo = await queryAlgoOrder(credentials, { algoId }).catch(() => null);
  if (!algo || !algo.actualOrderId) return null;
  if (!(isFiringAlgo(algo) || algo.algoStatus === "FINISHED")) return null;
  const order = await getOrder(credentials, symbol, { orderId: algo.actualOrderId }).catch(() => null);
  return order && Number(order.executedQty ?? 0) > 0 ? { algo, order } : null;
}

export async function finalizeClosedPosition(
  credentials: CredentialsRecord,
  managedId: number,
  hint?: { reason: CloseReason; exitOrderIds?: string[] },
): Promise<ManagedPosition | null> {
  const m = getManagedById(managedId);
  if (!m || m.status !== "open") return m; // idempotent: never process a closed position twice
  const hedge = await isHedgeMode(credentials).catch(() => m.positionMode === "HEDGE");
  const rules = await getSymbolRules(credentials.environment, m.symbol).catch(() => null);
  const tick = rules ? Number(rules.tickSize) : 0;

  let reason: CloseReason = hint?.reason ?? "EXCHANGE_CLOSED";
  const exitOrderIds = new Set<string>([...m.exitOrderIds, ...(hint?.exitOrderIds ?? [])]);
  let exitPrice: number | null = null;
  let exitQuantity: number | null = null;
  const confirmedExitOrders: ExchangeOrder[] = [];

  if (!hint) {
    const tp = await firedOrder(credentials, m.symbol, m.tpAlgoId);
    const sl = tp ? null : await firedOrder(credentials, m.symbol, m.slAlgoId);
    if (tp) {
      reason = "TAKE_PROFIT";
      confirmedExitOrders.push(tp.order);
    } else if (sl) {
      const atEntry = stopAtOrBeyondEntry(m, m.entryPrice) && Math.abs(m.stopLoss - m.entryPrice) <= Math.max(tick, 1e-12) * 2;
      reason = m.trailingStatus === "ACTIVE" && m.trailingStop !== null && stopAtOrBeyondEntry(m, m.entryPrice)
        ? "TRAILING_STOP"
        : atEntry ? "BREAK_EVEN_STOP" : "STOP_LOSS";
      confirmedExitOrders.push(sl.order);
    } else if (m.closeIntent && m.closeIntent in REASON_TEXT) {
      reason = m.closeIntent as CloseReason;
    }
  }
  for (const order of confirmedExitOrders) {
    const id = validId(order.orderId);
    if (id) exitOrderIds.add(id);
  }
  // Exit price = quantity-weighted average of the confirmed exit fills we know about.
  const known: ExchangeOrder[] = [...confirmedExitOrders];
  for (const id of exitOrderIds) {
    if (known.some((order) => String(order.orderId) === id)) continue;
    const order = await getOrder(credentials, m.symbol, { orderId: id }).catch(() => null);
    if (order) known.push(order);
  }
  let notional = 0;
  let quantity = 0;
  for (const order of known) {
    const price = averageFillPrice(order);
    const filled = Number(order.executedQty ?? 0);
    if (price !== null && filled > 0) {
      notional += price * filled;
      quantity += filled;
    }
  }
  if (quantity > 0) {
    exitPrice = notional / quantity;
    exitQuantity = quantity;
  }

  // Clean up everything that belonged to the position: protective orders and any unfilled
  // remainder of the entry order.
  await cancelStaleOurs(credentials, m, hedge, []).catch(() => 0);
  for (const id of [m.slAlgoId, m.tpAlgoId]) {
    if (id) await cancelAlgoOrder(credentials, { algoId: id }).catch(() => false);
  }
  const entryId = validId(m.entryOrderId);
  if (entryId) {
    const entry = await getOrder(credentials, m.symbol, { orderId: entryId }).catch(() => null);
    if (entry && ["NEW", "PARTIALLY_FILLED"].includes(String(entry.status))) {
      await futuresRequest(credentials, "DELETE", "/fapi/v1/order", { symbol: m.symbol, orderId: entryId }).catch(() => undefined);
    }
  }

  const settlementIds = [...(entryId ? [entryId] : []), ...exitOrderIds];
  const settled = settlementIds.length ? await settle(credentials, m.symbol, settlementIds) : { gross: null, fees: null };
  const funding = await fundingFees(credentials, m.symbol, m.openedAt, 0);
  const net = settled.gross !== null && settled.fees !== null ? settled.gross - settled.fees + (funding ?? 0) : null;
  const closedAt = new Date().toISOString();
  const estimate = net === null && exitPrice !== null
    ? (m.direction === "LONG" ? exitPrice - m.entryPrice : m.entryPrice - exitPrice) * (exitQuantity ?? m.quantity)
    : null;

  updateManagedPosition(m.id, {
    status: "closed",
    closedAt,
    closeReason: reason,
    exitPrice,
    exitOrderIds: [...exitOrderIds],
    realizedPnl: net,
    commission: settled.fees,
    fundingFee: funding,
    slStatus: reason === "STOP_LOSS" || reason === "BREAK_EVEN_STOP" || reason === "TRAILING_STOP" ? "FILLED" : m.slStatus,
    tpStatus: reason === "TAKE_PROFIT" ? "FILLED" : m.tpStatus,
    protectionState: "PENDING",
  });
  if (m.tradeId) {
    run(
      "UPDATE trade_history SET status = 'closed', exit = ?, pnl = ?, closed_at = ?, close_reason = ?, fees = ? WHERE id = ?",
      [exitPrice, net ?? estimate ?? 0, closedAt, reason, settled.fees, m.tradeId],
    );
  } else {
    run(
      "UPDATE trade_history SET status = 'closed', exit = ?, pnl = ?, closed_at = ?, close_reason = ?, fees = ? WHERE symbol = ? AND direction = ? AND status = 'open'",
      [exitPrice, net ?? estimate ?? 0, closedAt, reason, settled.fees, m.symbol, m.direction],
    );
  }
  run("UPDATE signals SET status = 'closed' WHERE symbol = ? AND direction = ? AND status = 'open'", [m.symbol, m.direction]);
  forgetTrailingState(m.id);

  const money = (value: number | null) => (value === null ? "N/A (not confirmed by Binance)" : `${value >= 0 ? "+" : ""}${value.toFixed(4)} USDT`);
  const detail = `${m.direction} ${m.symbol} · entry ${formatNumber(m.entryPrice)} · exit ${formatNumber(exitPrice)} · qty ${formatNumber(exitQuantity ?? m.quantity)} · ${REASON_TEXT[reason]} · realized PnL ${money(net)} · ${closedAt}`;
  if (reason === "TAKE_PROFIT" || reason === "STOP_LOSS" || reason === "BREAK_EVEN_STOP" || reason === "TRAILING_STOP") {
    const isTp = reason === "TAKE_PROFIT";
    notify({
      type: isTp ? "TP_FILLED" : "SL_FILLED",
      level: isTp ? "success" : "warning",
      title: `${REASON_TEXT[reason]} · ${m.symbol}`,
      message: `Binance confirmed the fill (algoId ${isTp ? m.tpAlgoId : m.slAlgoId}). ${detail}`,
      symbol: m.symbol,
      direction: m.direction,
      entry: m.entryPrice,
      exit: exitPrice,
      quantity: exitQuantity ?? m.quantity,
      reason,
      pnl: net,
      dedupeKey: `${isTp ? "tp" : "sl"}_filled:${m.id}`,
    });
  }
  notify({
    type: "POSITION_CLOSED",
    level: net !== null && net < 0 ? "warning" : "info",
    title: `Position closed · ${m.symbol} ${m.direction}`,
    message: detail,
    symbol: m.symbol,
    direction: m.direction,
    entry: m.entryPrice,
    exit: exitPrice,
    quantity: exitQuantity ?? m.quantity,
    reason,
    pnl: net,
    dedupeKey: `closed:${m.id}`,
  });
  log("trade", `Closed ${m.direction} ${m.symbol}: ${REASON_TEXT[reason]}.`);
  return getManagedById(m.id);
}

// ---- Closing (manual / emergency) ------------------------------------------------------

export async function closeOnePosition(
  credentials: CredentialsRecord,
  symbol: string,
  direction: "LONG" | "SHORT",
  reason: CloseReason,
): Promise<{ orderId: number | null }> {
  return withPositionKey(positionKey(symbol, direction), async () => {
    const m = getOpenManaged(symbol, direction);
    if (m) updateManagedPosition(m.id, { closeIntent: reason });
    const closed = await marketClose(credentials, symbol, direction);
    const live = await fetchLivePosition(credentials, symbol, direction, await isHedgeMode(credentials));
    if (live) {
      throw new HttpError(502, `Binance still reports ${live.quantity} ${symbol} ${direction} exposure after the close; it is not marked closed.`);
    }
    if (m) {
      await finalizeClosedPosition(credentials, m.id, { reason, exitOrderIds: closed.orderIds });
    } else {
      const hedge = await isHedgeMode(credentials);
      await cancelStaleOurs(credentials, { symbol, direction }, hedge, []).catch(() => 0);
      run(
        "UPDATE trade_history SET status = 'closed', closed_at = ?, close_reason = ? WHERE symbol = ? AND direction = ? AND status = 'open'",
        [new Date().toISOString(), reason, symbol, direction],
      );
    }
    const lastId = closed.orderIds.at(-1);
    return { orderId: lastId ? Number(lastId) : null };
  });
}

export async function closeExchangePosition(
  symbol: string,
  direction?: "LONG" | "SHORT",
  reason: CloseReason = "MANUAL_CLOSE",
): Promise<{ success: boolean; message: string; orderId: number | null }> {
  const credentials = getSavedCredentials();
  if (!credentials) throw new HttpError(409, "Binance API is not connected.");
  const account = await syncAccount();
  const targets = account.positions.filter((item) => item.symbol === symbol && (!direction || item.direction === direction));
  if (!targets.length) {
    // Exchange has nothing open: settle any record that is still marked open.
    for (const m of listManaged(["open"]).filter((item) => item.symbol === symbol && (!direction || item.direction === direction))) {
      await finalizeClosedPosition(credentials, m.id).catch(() => null);
    }
    return { success: true, message: `Binance confirms ${symbol} has no open position to close.`, orderId: null };
  }
  let orderId: number | null = null;
  const failures: string[] = [];
  for (const target of targets) {
    try {
      const result = await closeOnePosition(credentials, symbol, target.direction, reason);
      orderId = result.orderId ?? orderId;
    } catch (error) {
      failures.push(`${target.direction}: ${errorText(error)}`);
      log("error", `Close ${symbol} ${target.direction} failed: ${errorText(error)}`);
    }
  }
  await syncAccount().catch(() => null);
  if (failures.length) throw new HttpError(502, `Could not confirm the close of ${symbol}. ${failures.join(" | ")}`);
  return { success: true, message: `Binance confirms ${symbol} ${direction ?? "position"} exposure is closed.`, orderId };
}

export async function emergencyClose(
  credentials: CredentialsRecord,
  m: ManagedPosition,
  why: string,
): Promise<boolean> {
  let closed = false;
  let closeError = "";
  try {
    await closeOnePosition(credentials, m.symbol, m.direction, "EMERGENCY_CLOSE");
    closed = true;
  } catch (error) {
    closeError = errorText(error);
  }
  // Configured emergency procedure: halt new automatic entries until an operator reviews.
  try {
    const settings = readSettings();
    writeSettings({ ...settings, botStatus: "emergency", autoTrading: false });
  } catch {
    // settings write failures must not mask the close result
  }
  notify({
    type: "EMERGENCY_CLOSE",
    level: "error",
    title: `Emergency close · ${m.symbol} ${m.direction}`,
    message: closed
      ? `${why} Binance confirmed the position was closed at market. New automatic entries are halted for review.`
      : `${why} The emergency close was NOT confirmed (${closeError}). Review the position on Binance immediately. New automatic entries are halted.`,
    symbol: m.symbol,
    direction: m.direction,
    entry: m.entryPrice,
    quantity: m.quantity,
    reason: "EMERGENCY_CLOSE",
    dedupeKey: `emergency:${m.id}:${closed ? "closed" : "failed"}`,
  });
  log("error", `Emergency ${closed ? "close confirmed" : "close FAILED"} for ${m.symbol}: ${why}`);
  return closed;
}

export async function closePositionPartially(
  symbol: string,
  direction: "LONG" | "SHORT",
  amount: { percentage?: number; quantity?: number },
): Promise<{ success: true; orderId: number; executedQuantity: number; remainingQuantity: number }> {
  const credentials = getSavedCredentials();
  if (!credentials) throw new HttpError(409, "Binance API is not connected.");
  return withPositionKey(positionKey(symbol, direction), async () => {
    const rules = await getSymbolRules(credentials.environment, symbol);
    const hedge = await isHedgeMode(credentials);
    const live = await fetchLivePosition(credentials, symbol, direction, hedge);
    if (!live) throw new HttpError(409, `No ${direction} position exists for ${symbol}.`);
    const quantity = Number(formatStep(amount.quantity ?? (live.quantity * Number(amount.percentage)) / 100, rules.marketStepSize));
    if (
      !Number.isFinite(quantity) ||
      quantity < rules.marketMinQty ||
      quantity > live.quantity - Number(rules.marketStepSize) ||
      quantity * live.markPrice < rules.minNotional
    ) {
      throw new HttpError(400, `Partial-close quantity must meet Binance filters and remain smaller than the live ${symbol} position.`);
    }
    const order = await placeOrder(credentials, {
      symbol,
      side: direction === "LONG" ? "SELL" : "BUY",
      type: "MARKET",
      quantity: formatStep(quantity, rules.marketStepSize),
      ...(hedge ? { positionSide: direction } : { reduceOnly: true }),
      newOrderRespType: "RESULT",
      newClientOrderId: newClientOrderId("partial"),
    });
    const filled = await awaitFill(credentials, symbol, order);
    const executed = Number(filled.executedQty ?? 0);
    const orderId = validId(filled.orderId);
    if (!orderId || executed <= 0) throw new HttpError(502, `Binance did not confirm a partial close for ${symbol} ${direction}.`);
    const after = await fetchLivePosition(credentials, symbol, direction, hedge);
    if (after && after.quantity >= live.quantity - Number(rules.stepSize)) {
      throw new HttpError(502, `Binance accepted partial-close order ${orderId}, but the live remaining quantity did not decrease.`);
    }
    const m = getOpenManaged(symbol, direction);
    if (m) {
      const settled = await settle(credentials, symbol, [orderId]);
      updateManagedPosition(m.id, {
        quantity: after?.quantity ?? 0,
        exitOrderIds: [...m.exitOrderIds, orderId],
        ...(settled.gross !== null ? { realizedPnl: (m.realizedPnl ?? 0) + settled.gross - (settled.fees ?? 0) } : {}),
      });
      notify({
        type: "POSITION_CLOSED",
        level: "info",
        title: `Position partially closed · ${symbol} ${direction}`,
        message: `${direction} ${symbol} · entry ${formatNumber(m.entryPrice)} · exit ${formatNumber(averageFillPrice(filled))} · qty ${executed} of ${live.quantity} · remaining ${after?.quantity ?? 0} · Closed manually · ${new Date().toISOString()}`,
        symbol,
        direction,
        entry: m.entryPrice,
        exit: averageFillPrice(filled),
        quantity: executed,
        reason: "PARTIAL_MANUAL",
        pnl: settled.gross === null ? null : settled.gross - (settled.fees ?? 0),
        dedupeKey: `partial:${orderId}`,
      });
      if (after) {
        // Quantity-based protective orders must follow the new size; close-position ones adapt.
        const refreshed = getManagedById(m.id)!;
        if (refreshed.slMode === "QUANTITY" && refreshed.slAlgoId) await replaceProtective(credentials, m.id, "SL", refreshed.stopLoss).catch(() => undefined);
        if (refreshed.tpMode === "QUANTITY" && refreshed.tpAlgoId && refreshed.takeProfit !== null) await replaceProtective(credentials, m.id, "TP", refreshed.takeProfit).catch(() => undefined);
        const outcome = await ensureProtection(credentials, m.id);
        if (outcome.status !== "PROTECTED" && outcome.status !== "NO_POSITION") {
          throw new HttpError(502, `Partial close was confirmed, but the remaining ${symbol} position is not fully protected on Binance (${outcome.status}).`);
        }
      } else {
        await finalizeClosedPosition(credentials, m.id, { reason: "MANUAL_CLOSE", exitOrderIds: [orderId] });
      }
    }
    return { success: true, orderId: Number(orderId), executedQuantity: executed, remainingQuantity: after?.quantity ?? 0 };
  });
}

// ---- Reconciliation (also the restart-recovery path) -------------------------------------

export async function handleProtectionOutcome(
  credentials: CredentialsRecord,
  m: ManagedPosition,
  outcome: ProtectionOutcome,
): Promise<void> {
  if (outcome.status === "PROTECTED" || outcome.status === "NO_POSITION") return;
  const hour = new Date().toISOString().slice(0, 13);
  if (outcome.status === "SL_CROSSED") {
    await emergencyClose(credentials, m, `The Stop Loss ${formatNumber(m.stopLoss)} was already crossed when protection was placed (${outcome.slError ?? "price moved through the stop"}).`);
    return;
  }
  if (outcome.status === "TP_CROSSED" && outcome.slActive) {
    // Price already passed the target: realise the profit instead of leaving an unreachable TP.
    log("info", `${m.symbol} price already beyond the Take Profit; closing at market.`);
    try {
      const closed = await closeOnePosition(credentials, m.symbol, m.direction, "TAKE_PROFIT");
      log("trade", `Take Profit reached before placement for ${m.symbol}; closed at market (order ${closed.orderId}).`);
    } catch (error) {
      notify({
        type: "PROTECTION_FAILED", level: "error", title: `Take Profit could not be placed · ${m.symbol} ${m.direction}`,
        message: `Price is beyond the Take Profit and the market close failed: ${errorText(error)}. The Stop Loss is active.`,
        symbol: m.symbol, direction: m.direction, entry: m.entryPrice, quantity: m.quantity,
        dedupeKey: `protfail:${m.id}:tpcross:${hour}`,
      });
    }
    return;
  }
  if (!outcome.slActive) {
    notify({
      type: "PROTECTION_FAILED",
      level: "error",
      title: `Stop Loss NOT active · ${m.symbol} ${m.direction}`,
      message: `Binance does not confirm an active Stop Loss. ${outcome.slError ?? ""} Attempt ${m.protectionFailCount + 1}. If it cannot be established the position is closed at market.`,
      symbol: m.symbol, direction: m.direction, entry: m.entryPrice, quantity: m.quantity,
      dedupeKey: `protfail:${m.id}:sl:${m.protectionFailCount + 1}`,
    });
    // Emergency procedure after repeated failures to establish the stop.
    if (m.protectionFailCount + 1 >= 3) {
      await emergencyClose(credentials, m, `The Stop Loss could not be established after ${m.protectionFailCount + 1} attempts. ${outcome.slError ?? ""}`);
    }
    return;
  }
  notify({
    type: "PROTECTION_FAILED",
    level: "warning",
    title: `Take Profit NOT active · ${m.symbol} ${m.direction}`,
    message: `The Stop Loss is active but Binance does not confirm the Take Profit. ${outcome.tpError ?? ""} The bot keeps retrying.`,
    symbol: m.symbol, direction: m.direction, entry: m.entryPrice, quantity: m.quantity,
    dedupeKey: `protfail:${m.id}:tp:${hour}`,
  });
}

function insertTradeRow(
  symbol: string,
  direction: "LONG" | "SHORT",
  entry: number,
  quantity: number,
  leverage: number,
  entryOrderId: string | null,
  origin: string,
): number {
  run(
    `INSERT INTO trade_history(symbol,direction,status,entry,exit,quantity,leverage,pnl,exchange_order_id,origin,created_at)
     VALUES (?,?, 'open', ?, NULL, ?, ?, 0, ?, ?, ?)`,
    [symbol, direction, entry, quantity, leverage, entryOrderId, origin, new Date().toISOString()],
  );
  return Number(first<{ id: number }>("SELECT last_insert_rowid() AS id")?.id ?? 0);
}

export { insertTradeRow };

async function adoptExchangePosition(
  credentials: CredentialsRecord,
  position: Awaited<ReturnType<typeof syncAccount>>["positions"][number],
  rules: SymbolRules,
  hedge: boolean,
): Promise<void> {
  const settings = readSettings();
  const open = await listOpenAlgoOrders(credentials, position.symbol);
  const side = position.direction === "LONG" ? "SELL" : "BUY";
  const mine = open.filter((order) => order.side === side && (!hedge || order.positionSide === position.direction || order.positionSide === "BOTH"));
  const stop = mine.find((order) => order.orderType === "STOP_MARKET" && order.triggerPrice !== null && isActiveAlgo(order));
  const target = mine.find((order) => order.orderType === "TAKE_PROFIT_MARKET" && order.triggerPrice !== null && isActiveAlgo(order));
  const base = {
    symbol: position.symbol,
    direction: position.direction,
    positionMode: hedge ? "HEDGE" as const : "ONE_WAY" as const,
    origin: "unknown" as const,
    entryPrice: position.entryPrice,
    initialQuantity: position.quantity,
    quantity: position.quantity,
    leverage: position.leverage || 1,
  };
  if (!stop || stop.triggerPrice === null) {
    const m = createManagedPosition({ ...base, initialStopLoss: position.entryPrice, stopLoss: position.entryPrice, takeProfit: null, breakEvenEnabled: false, breakEvenStatus: "OFF" });
    await emergencyClose(credentials, m, "An untracked position has no active Stop Loss and no saved Stop Loss level to restore.");
    return;
  }
  const risk = Math.abs(position.entryPrice - stop.triggerPrice);
  const computedTp = position.direction === "LONG" ? position.entryPrice + risk * settings.takeProfitRR : position.entryPrice - risk * settings.takeProfitRR;
  const m = createManagedPosition({
    ...base,
    initialStopLoss: stop.triggerPrice,
    stopLoss: stop.triggerPrice,
    takeProfit: target?.triggerPrice ?? Number(formatPrice(computedTp, rules.tickSize)),
    breakEvenEnabled: settings.breakEvenEnabled,
    breakEvenTriggerR: settings.breakEvenTriggerR,
    breakEvenStatus: settings.breakEvenEnabled ? "PENDING" : "OFF",
    trailingEnabled: settings.trailingStopEnabled,
    trailingActivationR: settings.trailingActivationR,
    trailingDistancePct: settings.trailingStopDistancePct,
    trailingStatus: settings.trailingStopEnabled ? "PENDING" : "OFF",
  });
  const tradeId = first<{ id: number }>(
    "SELECT id FROM trade_history WHERE symbol = ? AND direction = ? AND status = 'open' ORDER BY id DESC LIMIT 1",
    [position.symbol, position.direction],
  )?.id ?? insertTradeRow(position.symbol, position.direction, position.entryPrice, position.quantity, position.leverage || 1, null, "unknown");
  updateManagedPosition(m.id, { tradeId: Number(tradeId) });
  log("warning", `Linked the existing Binance ${position.direction} ${position.symbol} position and its Stop Loss.`);
  const outcome = await ensureProtection(credentials, m.id);
  await handleProtectionOutcome(credentials, getManagedById(m.id)!, outcome);
}

/** Converts a filled LIMIT entry into an open, protected position. */
async function promotePendingEntry(
  credentials: CredentialsRecord,
  m: ManagedPosition,
  position: LivePosition | null,
  hedge: boolean,
): Promise<void> {
  const entryId = validId(m.entryOrderId);
  if (!entryId) {
    updateManagedPosition(m.id, { status: "cancelled" });
    return;
  }
  const order = await getOrder(credentials, m.symbol, { orderId: entryId });
  const executed = Number(order.executedQty ?? 0);
  if (executed > 0 && position) {
    const price = averageFillPrice(order) ?? position.entryPrice;
    const tradeId = insertTradeRow(m.symbol, m.direction, price, executed, m.leverage, entryId, m.origin);
    updateManagedPosition(m.id, {
      status: "open", entryPrice: price, initialQuantity: executed, quantity: position.quantity,
      tradeId, openedAt: new Date().toISOString(), positionMode: hedge ? "HEDGE" : "ONE_WAY",
    });
    notify({
      type: "POSITION_OPENED", level: "success", title: `${m.direction} opened · ${m.symbol}`,
      message: `${m.direction} ${m.symbol} limit entry filled on Binance: entry ${formatNumber(price)} · quantity ${formatNumber(executed)} · SL ${formatNumber(m.stopLoss)} · TP ${formatNumber(m.takeProfit)} · ${new Date().toISOString()}`,
      symbol: m.symbol, direction: m.direction, entry: price, quantity: executed, dedupeKey: `opened:${m.id}`,
    });
    const outcome = await ensureProtection(credentials, m.id, { justOpened: true });
    await handleProtectionOutcome(credentials, getManagedById(m.id)!, outcome);
    return;
  }
  if (["CANCELED", "EXPIRED", "REJECTED"].includes(String(order.status)) && executed === 0) {
    updateManagedPosition(m.id, { status: "cancelled", closedAt: new Date().toISOString(), closeReason: `ENTRY_${order.status}` });
  }
}

async function manageOne(
  credentials: CredentialsRecord,
  managedId: number,
  position: Awaited<ReturnType<typeof syncAccount>>["positions"][number],
  options: { full: boolean },
): Promise<void> {
  await withPositionKey(positionKey(position.symbol, position.direction), async () => {
    let m = getManagedById(managedId);
    if (!m || m.status !== "open") return;
    const live: LivePosition = { quantity: position.quantity, markPrice: position.markPrice, entryPrice: position.entryPrice };
    const context = await protectionContext(credentials, m.symbol);
    const lastCheck = m.protectionCheckedAt ? Date.now() - new Date(m.protectionCheckedAt).getTime() : Infinity;
    const backoff = Math.min(60_000, 5_000 * 2 ** Math.min(m.protectionFailCount, 4));
    const needsCheck = options.full || m.protectionState !== "PROTECTED" || Math.abs(m.quantity - live.quantity) > Number(context.rules.stepSize) / 2;
    if (needsCheck && (m.protectionState === "PROTECTED" || lastCheck >= backoff)) {
      const outcome = await ensureProtection(credentials, m.id, { context });
      m = getManagedById(m.id)!;
      if (outcome.status === "NO_POSITION") return;
      if (outcome.status !== "PROTECTED") {
        await handleProtectionOutcome(credentials, m, outcome);
        const after = getManagedById(m.id);
        if (!after || after.status !== "open") return;
        m = after;
      }
    }
    // Break Even, then trailing. Failures here never affect other positions.
    if (m.breakEvenEnabled && m.breakEvenStatus !== "ACTIVE" && m.breakEvenStatus !== "OFF" && m.protectionState !== "UNPROTECTED") {
      const failedRecently = m.breakEvenStatus === "FAILED" && m.updatedAt && Date.now() - new Date(m.updatedAt).getTime() < 15_000;
      if (!failedRecently) {
        await applyBreakEven(credentials, m.id, live, { context }).catch((error) => {
          log("warning", `Break Even for ${m!.symbol} ${m!.direction} failed: ${errorText(error)}`);
        });
      }
    }
    m = getManagedById(m.id)!;
    if (m.trailingEnabled && m.status === "open") {
      await applyTrailing(credentials, m.id, live, { context }).catch((error) => {
        log("warning", `Trailing stop for ${m!.symbol} ${m!.direction} failed: ${errorText(error)}`);
      });
    }
  });
}

/**
 * One pass of exchange-driven management. Binance is the source of truth: positions are read
 * from the exchange, every tracked position is verified/repaired, closed positions are
 * settled exactly once, and untracked exchange positions are adopted. A failure on one
 * position never stops the others.
 */
export async function maintainTradeProtection(options: { full?: boolean } = {}): Promise<void> {
  const credentials = getSavedCredentials();
  if (!credentials) return;
  const full = options.full ?? true;
  const account = await syncAccount();
  if (!account.connected) return;
  const hedge = await isHedgeMode(credentials).catch(() => false);

  for (const pending of listManaged(["pending_entry"])) {
    try {
      const position = await fetchLivePosition(credentials, pending.symbol, pending.direction, hedge);
      await withPositionKey(positionKey(pending.symbol, pending.direction), () => promotePendingEntry(credentials, pending, position, hedge));
    } catch (error) {
      log("error", `Pending entry check failed for ${pending.symbol}: ${errorText(error)}`);
    }
  }

  const tracked = listManaged(["open"]);
  for (const m of tracked) {
    const position = account.positions.find((item) => item.symbol === m.symbol && item.direction === m.direction);
    try {
      if (!position) {
        await withPositionKey(positionKey(m.symbol, m.direction), async () => {
          // Re-check on the exchange itself before declaring the position closed.
          const live = await fetchLivePosition(credentials, m.symbol, m.direction, hedge);
          if (!live) await finalizeClosedPosition(credentials, m.id);
        });
      } else {
        await manageOne(credentials, m.id, position, { full });
      }
    } catch (error) {
      log("error", `Position management failed for ${m.symbol} ${m.direction}: ${errorText(error)}`);
    }
  }

  const known = new Set(tracked.map((m) => positionKey(m.symbol, m.direction)));
  for (const position of account.positions) {
    if (known.has(positionKey(position.symbol, position.direction))) continue;
    if (getOpenManaged(position.symbol, position.direction)) continue;
    try {
      const rules = await getSymbolRules(credentials.environment, position.symbol);
      await withPositionKey(positionKey(position.symbol, position.direction), async () => {
        // Re-check inside the lock: a concurrent pass may already have adopted it.
        if (getOpenManaged(position.symbol, position.direction)) return;
        await adoptExchangePosition(credentials, position, rules, hedge);
      });
    } catch (error) {
      log("error", `Could not adopt untracked ${position.symbol} ${position.direction}: ${errorText(error)}`);
    }
  }
}

export function hasManagedPositions(): boolean {
  return listManaged(["open", "pending_entry"]).length > 0;
}

