import { all, run, insertId } from "./database";
import { syncAccount, readSettings, writeSettings } from "./account";
import { config } from "./env";
import { futuresRequest, getSavedCredentials, publicFuturesRequest } from "./exchange";
import { listOpenAlgoOrders } from "./algo";
import { exchangeFilters, formatPrice, formatStep } from "./filters";
import {
  closeExchangePosition,
  closePositionPartially,
  handleProtectionOutcome,
  insertTradeRow,
  log,
  maintainTradeProtection,
} from "./lifecycle";
import { notify } from "./notifications";
import {
  averageFillPrice,
  awaitFill,
  isHedgeMode,
  newClientOrderId,
  placeOrder,
  type ExchangeOrder,
} from "./orders";
import {
  createManagedPosition,
  getManagedById,
  getOpenManaged,
  positionKey,
  updateManagedPosition,
  withPositionKey,
  type Direction,
  type ManagedPosition,
} from "./position-store";
import {
  applyBreakEven,
  applyTrailing,
  ensureProtection,
  fetchLivePosition,
  formatNumber,
  replaceProtective,
  type ProtectionOutcome,
} from "./protection";
import type { BotSettings, SignalRecord } from "./types";
import { HttpError } from "./types";

export { formatStep, closeExchangePosition, closePositionPartially, maintainTradeProtection };

const sleep = (milliseconds: number) => new Promise((resolve) => setTimeout(resolve, milliseconds));

function publicError(error: unknown): string {
  return error instanceof HttpError
    ? error.message
    : "Exchange operation failed. Review Binance status and the server logs.";
}

function tradingGate(settings: BotSettings): void {
  if (settings.botStatus !== "running") {
    throw new HttpError(409, "Bot is not running. Start the bot before placing an automatic entry.");
  }
  if (!settings.autoTrading) {
    throw new HttpError(409, "Automatic trading is disabled.");
  }
  if (
    settings.environment === "real" &&
    (!config.enableLiveTrading || !settings.liveTradingEnabled)
  ) {
    throw new HttpError(403, "Real trading is locked. Enable the deployment gate and confirm live trading as admin.");
  }
}

async function checkRiskGuards(
  settings: BotSettings,
  symbol: string,
): Promise<{ walletBalance: number; availableMargin: number }> {
  const account = await syncAccount();
  if (!account.connected || account.walletBalance === null || account.availableMargin === null) {
    throw new HttpError(409, "Binance account is not connected.");
  }
  if (account.environment !== settings.environment) {
    throw new HttpError(409, "Saved Binance credentials do not match the selected environment.");
  }
  if (account.positions.length >= settings.maxPositions) {
    throw new HttpError(409, "Maximum open position limit reached.");
  }
  if (account.positions.some((position) => position.symbol === symbol)) {
    throw new HttpError(409, `An open position already exists for ${symbol}.`);
  }
  const day = new Date().toISOString().slice(0, 10);
  const daily = all<{ pnl: number }>(
    "SELECT pnl FROM trade_history WHERE status = 'closed' AND substr(closed_at,1,10) = ?",
    [day],
  ).reduce((sum, trade) => sum + Number(trade.pnl), 0);
  if (daily <= -(account.walletBalance * settings.dailyLossLimitPct) / 100) {
    const next = { ...settings, botStatus: "paused" as const, autoTrading: false };
    writeSettings(next);
    log("warning", "Daily loss limit reached. Automatic entries were paused.");
    throw new HttpError(409, "Daily loss limit reached. Automatic entries are paused.");
  }
  if (account.availableMargin <= 0) {
    throw new HttpError(409, "Binance reports no available margin.");
  }
  return {
    walletBalance: account.walletBalance,
    availableMargin: account.availableMargin,
  };
}

// ---- Shared helpers -------------------------------------------------------------------

function managementDefaults(settings: BotSettings) {
  return {
    breakEvenEnabled: settings.breakEvenEnabled,
    breakEvenTriggerR: settings.breakEvenTriggerR,
    breakEvenStatus: settings.breakEvenEnabled ? ("PENDING" as const) : ("OFF" as const),
    trailingEnabled: settings.trailingStopEnabled,
    trailingActivationR: settings.trailingActivationR,
    trailingDistancePct: settings.trailingStopDistancePct,
    trailingStatus: settings.trailingStopEnabled ? ("PENDING" as const) : ("OFF" as const),
  };
}

/** Single Take Profit from the configured reward:risk ratio (the existing dynamic R/R). */
function takeProfitFromRatio(direction: Direction, entry: number, stop: number, ratio: number, tick: string): number {
  const risk = Math.abs(entry - stop);
  const raw = direction === "LONG" ? entry + risk * ratio : entry - risk * ratio;
  return Number(formatPrice(raw, tick, direction === "LONG" ? "down" : "up"));
}

async function configureLeverageAndMargin(
  credentials: NonNullable<ReturnType<typeof getSavedCredentials>>,
  symbol: string,
  leverage: number,
  marginMode: "ISOLATED" | "CROSSED",
): Promise<void> {
  await futuresRequest(credentials, "POST", "/fapi/v1/leverage", { symbol, leverage });
  try {
    await futuresRequest(credentials, "POST", "/fapi/v1/marginType", { symbol, marginType: marginMode });
  } catch (error) {
    if (!(error instanceof HttpError) || !/no need to change margin type/i.test(error.message)) throw error;
  }
}

/**
 * Places and verifies the single SL + single TP right after a confirmed entry. Retries a few
 * times (each attempt re-reads Binance), then applies the failure procedure: notify, keep
 * retrying from the position manager, and emergency-close when no Stop Loss can be
 * established. Never throws for a protection problem; the position record stays tracked.
 */
export async function protectNewPosition(
  credentials: NonNullable<ReturnType<typeof getSavedCredentials>>,
  managedId: number,
): Promise<ProtectionOutcome | null> {
  let outcome: ProtectionOutcome | null = null;
  for (let attempt = 0; attempt < 3; attempt += 1) {
    try {
      outcome = await ensureProtection(credentials, managedId, { justOpened: attempt === 0 });
    } catch (error) {
      log("error", `Protection attempt ${attempt + 1} for position ${managedId} failed: ${publicError(error)}`);
      outcome = null;
    }
    if (outcome && ["PROTECTED", "NO_POSITION", "SL_CROSSED", "TP_CROSSED"].includes(outcome.status)) break;
    if (outcome && outcome.slActive && outcome.status === "PARTIAL" && attempt >= 1) break;
    await sleep(700 * (attempt + 1));
  }
  const m = getManagedById(managedId);
  if (m && m.status === "open") {
    if (outcome) {
      await handleProtectionOutcome(credentials, m, outcome).catch((error) =>
        log("error", `Protection follow-up for ${m.symbol} failed: ${publicError(error)}`));
    } else {
      // Could not even talk to Binance reliably: never leave the position silently unprotected.
      notify({
        type: "PROTECTION_FAILED", level: "error",
        title: `Protection unverified · ${m.symbol} ${m.direction}`,
        message: "Binance could not confirm the Stop Loss and Take Profit after repeated attempts. The position manager keeps retrying; if no Stop Loss can be established the position is closed at market.",
        symbol: m.symbol, direction: m.direction, entry: m.entryPrice, quantity: m.quantity,
        dedupeKey: `unverified:${m.id}:${Math.floor(Date.now() / 600_000)}`,
      });
    }
  }
  return outcome;
}

function announceOpened(m: ManagedPosition, origin: string): void {
  notify({
    type: "POSITION_OPENED",
    level: "success",
    title: `${m.direction} opened · ${m.symbol}`,
    message: `${origin} ${m.direction} ${m.symbol} confirmed by Binance: entry ${formatNumber(m.entryPrice)} · quantity ${formatNumber(m.quantity)} · planned SL ${formatNumber(m.stopLoss)} · planned TP ${m.takeProfit === null ? "N/A" : formatNumber(m.takeProfit)} · ${new Date().toISOString()}`,
    symbol: m.symbol,
    direction: m.direction,
    entry: m.entryPrice,
    quantity: m.quantity,
    dedupeKey: `opened:${m.id}`,
  });
}

// ---- Automatic entry --------------------------------------------------------------------

export async function executeSignal(signal: SignalRecord): Promise<void> {
  const settings = readSettings();
  tradingGate(settings);
  const credentials = getSavedCredentials();
  if (!credentials) throw new HttpError(409, "Connect Binance API credentials before automatic trading.");
  const account = await checkRiskGuards(settings, signal.symbol);
  const distance = Math.abs(signal.entry - signal.stopLoss);
  if (!Number.isFinite(distance) || distance <= 0 || signal.status !== "accepted") {
    throw new HttpError(400, "Signal is not valid for execution.");
  }

  const filters = await exchangeFilters(credentials.environment, signal.symbol, true);
  const riskAmount = (account.walletBalance * settings.riskPerTradePct) / 100;
  const riskQuantity = riskAmount / distance;
  const maxNotionalQuantity = (account.availableMargin * settings.leverage * 0.9) / signal.entry;
  const quantity = Number(formatStep(Math.min(riskQuantity, maxNotionalQuantity), filters.stepSize));
  if (quantity < filters.minQty || quantity > filters.maxQty || quantity * signal.entry < filters.minNotional) {
    throw new HttpError(409, `Calculated size for ${signal.symbol} is below Binance's minimum quantity or notional.`);
  }

  const side = signal.direction === "LONG" ? "BUY" : "SELL";
  let entryOrder: ExchangeOrder;
  let hedge: boolean;
  try {
    await configureLeverageAndMargin(credentials, signal.symbol, settings.leverage, settings.marginMode);
    hedge = await isHedgeMode(credentials, true);
    const clientId = newClientOrderId("smc");
    entryOrder = await placeOrder(credentials, {
      symbol: signal.symbol,
      side,
      type: "MARKET",
      quantity: formatStep(quantity, filters.stepSize),
      ...(hedge ? { positionSide: signal.direction } : {}),
      newOrderRespType: "RESULT",
      newClientOrderId: clientId,
    });
    entryOrder = await awaitFill(credentials, signal.symbol, entryOrder);
  } catch (error) {
    log("error", `Automatic entry for ${signal.symbol} failed: ${publicError(error)}`);
    throw error;
  }
  const entryId = Number(entryOrder.orderId);
  const filled = Number(entryOrder.executedQty ?? 0);
  if (!Number.isSafeInteger(entryId) || entryId <= 0 || !Number.isFinite(filled) || filled <= 0) {
    log("error", `Binance did not confirm an executed entry for ${signal.symbol} (status ${entryOrder.status}).`);
    throw new HttpError(502, "Binance did not confirm the automatic entry as executed.");
  }
  const fillPrice = averageFillPrice(entryOrder) ?? signal.entry;
  const tick = filters.tickSize;
  const takeProfit = takeProfitFromRatio(signal.direction, fillPrice, signal.stopLoss, settings.takeProfitRR, tick);

  // From here on the position exists on Binance: record it FIRST so it can never be lost.
  const tradeId = insertTradeRow(signal.symbol, signal.direction, fillPrice, filled, settings.leverage, String(entryId), "automatic");
  const managed = createManagedPosition({
    symbol: signal.symbol,
    direction: signal.direction,
    positionMode: hedge ? "HEDGE" : "ONE_WAY",
    origin: "automatic",
    tradeId,
    entryOrderId: String(entryId),
    entryClientOrderId: entryOrder.clientOrderId ?? null,
    entryPrice: fillPrice,
    initialQuantity: filled,
    quantity: filled,
    leverage: settings.leverage,
    initialStopLoss: signal.stopLoss,
    stopLoss: signal.stopLoss,
    takeProfit,
    ...managementDefaults(settings),
  });
  run("UPDATE signals SET status = 'open' WHERE id = ?", [signal.id]);
  announceOpened(managed, "Automatic");
  log("trade", `Opened ${signal.direction} ${signal.symbol} (entry order ${entryId}); verifying protection on Binance.`);

  await withPositionKey(positionKey(signal.symbol, signal.direction), () =>
    protectNewPosition(credentials, managed.id));
}

// ---- Manual entry ---------------------------------------------------------------------

export interface ManualOrderInput {
  symbol: string;
  direction: "LONG" | "SHORT";
  orderType: "MARKET" | "LIMIT";
  sizeMode: "quantity" | "risk";
  quantity?: number;
  riskPercent?: number;
  limitPrice?: number;
  leverage: number;
  marginMode: "ISOLATED" | "CROSSED";
  stopLoss: number;
  /** Optional. When omitted the single Take Profit comes from the configured R/R. */
  takeProfit?: number | null;
}

export async function submitManualOrder(input: ManualOrderInput): Promise<{
  success: boolean;
  submitted: boolean;
  executed: boolean;
  orderId: number;
  status: string;
  executedQuantity: number;
  protectionStatus: string;
  message: string;
}> {
  const settings = readSettings();
  if (settings.environment === "real" &&
      (!config.enableLiveTrading || !settings.liveTradingEnabled)) {
    throw new HttpError(403, "Real trading is locked by the deployment or account safety setting.");
  }
  const credentials = getSavedCredentials();
  if (!credentials) throw new HttpError(409, "Connect your Binance credentials before placing a manual order.");
  if (credentials.environment !== settings.environment) {
    throw new HttpError(409, "The Binance API connection does not match your selected environment.");
  }

  const account = await syncAccount();
  if (!account.connected || account.availableMargin === null || account.walletBalance === null) {
    throw new HttpError(409, "Binance did not return an available balance.");
  }
  if (account.positions.some((position) => position.symbol === input.symbol)) {
    throw new HttpError(409, `A position already exists for ${input.symbol}; reconcile or close it before adding another.`);
  }
  const expectedSide = input.direction === "LONG" ? "BUY" : "SELL";
  const pendingOrders = await futuresRequest<ExchangeOrder[]>(credentials, "GET", "/fapi/v1/openOrders", { symbol: input.symbol });
  if (pendingOrders.some((order) =>
    order.type === "LIMIT" && order.side === expectedSide &&
    (order.status === "NEW" || order.status === "PARTIALLY_FILLED") &&
    order.reduceOnly !== true && order.reduceOnly !== "true",
  )) {
    throw new HttpError(409, `A pending ${input.direction} entry order already exists for ${input.symbol}.`);
  }
  const filters = await exchangeFilters(credentials.environment, input.symbol, input.orderType === "MARKET");
  const ticker = await publicFuturesRequest<{ price: string }>(
    settings.environment,
    `/fapi/v1/ticker/price?symbol=${encodeURIComponent(input.symbol)}`,
  );
  const referencePrice = input.orderType === "LIMIT" ? Number(input.limitPrice) : Number(ticker.price);
  if (!Number.isFinite(referencePrice) || referencePrice <= 0) {
    throw new HttpError(502, `Binance returned an invalid reference price for ${input.symbol}.`);
  }
  if (referencePrice < filters.minPrice || referencePrice > filters.maxPrice) {
    throw new HttpError(400, `Price is outside Binance's PRICE_FILTER range for ${input.symbol}.`);
  }
  const stopLoss = Number(formatPrice(input.stopLoss, filters.tickSize));
  if (stopLoss < filters.minPrice || stopLoss > filters.maxPrice) {
    throw new HttpError(400, `Stop Loss is outside Binance's PRICE_FILTER range for ${input.symbol}.`);
  }
  if ((input.direction === "LONG" && stopLoss >= referencePrice) ||
      (input.direction === "SHORT" && stopLoss <= referencePrice)) {
    throw new HttpError(400, "Stop Loss must be below the entry price for LONG and above it for SHORT.");
  }
  const explicitTarget = input.takeProfit === null || input.takeProfit === undefined
    ? null
    : Number(formatPrice(input.takeProfit, filters.tickSize));
  if (explicitTarget !== null) {
    if (explicitTarget < filters.minPrice || explicitTarget > filters.maxPrice) {
      throw new HttpError(400, `Take Profit is outside Binance's PRICE_FILTER range for ${input.symbol}.`);
    }
    if (input.direction === "LONG" ? explicitTarget <= referencePrice : explicitTarget >= referencePrice) {
      throw new HttpError(400, "Take Profit must be above the entry for LONG and below it for SHORT.");
    }
  }

  const riskDistance = Math.abs(referencePrice - stopLoss);
  const rawQuantity = input.sizeMode === "risk"
    ? (account.walletBalance * Number(input.riskPercent) / 100) / riskDistance
    : Number(input.quantity);
  const quantity = Number(formatStep(rawQuantity, filters.stepSize));
  if (!Number.isFinite(quantity) || quantity < filters.minQty || quantity > filters.maxQty) {
    throw new HttpError(400, `Quantity does not meet Binance's LOT_SIZE / MARKET_LOT_SIZE filters for ${input.symbol}.`);
  }
  const notional = quantity * referencePrice;
  if (notional < filters.minNotional) {
    throw new HttpError(400, `Order notional ${notional.toFixed(4)} USDT is below Binance's ${filters.minNotional} USDT minimum.`);
  }
  if (notional / input.leverage > account.availableMargin * 0.98) {
    throw new HttpError(409, "The order exceeds available margin after the safety reserve.");
  }

  await configureLeverageAndMargin(credentials, input.symbol, input.leverage, input.marginMode);
  const hedge = await isHedgeMode(credentials, true);
  const side = input.direction === "LONG" ? "BUY" : "SELL";
  const clientId = newClientOrderId("smc");
  let order = await placeOrder(credentials, {
    symbol: input.symbol,
    side,
    type: input.orderType,
    quantity: formatStep(quantity, filters.stepSize),
    newClientOrderId: clientId,
    ...(hedge ? { positionSide: input.direction } : {}),
    ...(input.orderType === "LIMIT"
      ? { price: formatPrice(referencePrice, filters.tickSize), timeInForce: "GTC" }
      : { newOrderRespType: "RESULT" }),
  });
  const orderId = Number(order.orderId);
  if (!Number.isSafeInteger(orderId) || orderId <= 0) {
    throw new HttpError(502, "Binance did not confirm the manual order with an order ID.");
  }
  if (input.orderType === "MARKET") order = await awaitFill(credentials, input.symbol, order);
  const filled = Number(order.executedQty ?? 0);
  const intendedTarget = explicitTarget ??
    takeProfitFromRatio(input.direction, referencePrice, stopLoss, settings.takeProfitRR, filters.tickSize);

  if (!(filled > 0)) {
    // Resting LIMIT entry: tracked as pending; protection is placed as soon as it fills.
    createManagedPosition({
      symbol: input.symbol, direction: input.direction, positionMode: hedge ? "HEDGE" : "ONE_WAY",
      origin: "manual", status: "pending_entry", entryOrderId: String(orderId), entryClientOrderId: clientId,
      entryPrice: referencePrice, initialQuantity: quantity, quantity: 0, leverage: input.leverage,
      initialStopLoss: stopLoss, stopLoss, takeProfit: intendedTarget, ...managementDefaults(settings),
    });
    return {
      success: false, submitted: true, executed: false, orderId, status: order.status, executedQuantity: 0,
      protectionStatus: "PENDING",
      message: `Binance accepted LIMIT order ${orderId} (${order.status}); no execution yet. Stop Loss and Take Profit are placed automatically once it fills.`,
    };
  }

  const fillPrice = averageFillPrice(order) ?? referencePrice;
  const targetFromFill = explicitTarget ??
    takeProfitFromRatio(input.direction, fillPrice, stopLoss, settings.takeProfitRR, filters.tickSize);
  const tradeId = insertTradeRow(input.symbol, input.direction, fillPrice, filled, input.leverage, String(orderId), "manual");
  const managed = createManagedPosition({
    symbol: input.symbol, direction: input.direction, positionMode: hedge ? "HEDGE" : "ONE_WAY",
    origin: "manual", tradeId, entryOrderId: String(orderId), entryClientOrderId: clientId,
    entryPrice: fillPrice, initialQuantity: filled, quantity: filled, leverage: input.leverage,
    initialStopLoss: stopLoss, stopLoss, takeProfit: targetFromFill, ...managementDefaults(settings),
  });
  announceOpened(managed, "Manual");
  const outcome = await withPositionKey(positionKey(input.symbol, input.direction), () =>
    protectNewPosition(credentials, managed.id));
  const after = getManagedById(managed.id);
  const closed = !after || after.status !== "open";
  const state = closed ? "CLOSED" : outcome?.status ?? "UNVERIFIED";
  return {
    success: !closed,
    submitted: true,
    executed: true,
    orderId,
    status: order.status,
    executedQuantity: filled,
    protectionStatus: state,
    message: closed
      ? `The position was opened but then closed by the safety procedure because protection could not be confirmed. Check Notifications.`
      : state === "PROTECTED"
        ? `Binance confirmed ${filled} ${input.symbol} contracts executed with one Stop Loss and one Take Profit active.`
        : `Binance confirmed ${filled} ${input.symbol} contracts executed, but protection is ${state}. The bot keeps retrying and has notified you.`,
  };
}

// ---- Manual management ------------------------------------------------------------------

function requireManaged(symbol: string, direction: Direction): ManagedPosition {
  const managed = getOpenManaged(symbol, direction);
  if (!managed) {
    throw new HttpError(409, `No tracked ${direction} position exists for ${symbol}. Wait for the next reconcile or refresh.`);
  }
  return managed;
}

function requireCredentials() {
  const credentials = getSavedCredentials();
  if (!credentials) throw new HttpError(409, "Binance API is not connected.");
  return credentials;
}

export async function modifyPositionProtection(
  symbol: string,
  direction: Direction,
  stopLoss: number | null,
  takeProfit: number | null,
): Promise<{ success: boolean; message: string; protectionStatus: string }> {
  if (stopLoss === null && takeProfit === null) throw new HttpError(400, "Provide a Stop Loss and/or a Take Profit.");
  const credentials = requireCredentials();
  return withPositionKey(positionKey(symbol, direction), async () => {
    const managed = requireManaged(symbol, direction);
    const live = await fetchLivePosition(credentials, symbol, direction, managed.positionMode === "HEDGE");
    if (!live) throw new HttpError(409, `Binance shows no open ${direction} position for ${symbol}.`);
    const filters = await exchangeFilters(credentials.environment, symbol);
    const mark = live.markPrice;
    const tick = Number(filters.tickSize);

    if (stopLoss !== null) {
      const next = Number(formatPrice(stopLoss, filters.tickSize));
      if (direction === "LONG" ? next >= mark - tick : next <= mark + tick) {
        throw new HttpError(400, "Stop Loss must remain on the protective side of the current mark price.");
      }
      const loosens = direction === "LONG" ? next < managed.stopLoss : next > managed.stopLoss;
      if (loosens && managed.slStatus === "NEW") {
        throw new HttpError(400, "The requested Stop Loss would increase risk; it may only stay the same or move toward profit.");
      }
    }
    if (takeProfit !== null) {
      const next = Number(formatPrice(takeProfit, filters.tickSize));
      if (direction === "LONG" ? next <= mark + tick : next >= mark - tick) {
        throw new HttpError(400, "Take Profit must be beyond the current mark price in the trade direction.");
      }
    }
    // Stop first, then target; each replacement is read back from Binance before the old order is cancelled.
    if (stopLoss !== null) await replaceProtective(credentials, managed.id, "SL", stopLoss, { rounding: direction === "LONG" ? "down" : "up" });
    if (takeProfit !== null) await replaceProtective(credentials, managed.id, "TP", takeProfit, { rounding: direction === "LONG" ? "down" : "up" });
    const outcome = await ensureProtection(credentials, managed.id);
    return {
      success: outcome.status === "PROTECTED",
      protectionStatus: outcome.status,
      message: outcome.status === "PROTECTED"
        ? `Binance confirmed one Stop Loss and one Take Profit for ${direction} ${symbol}.`
        : `Protection changed but Binance does not confirm both orders yet (${outcome.status}). ${outcome.slError ?? outcome.tpError ?? ""}`.trim(),
    };
  });
}

export async function movePositionToBreakEven(
  symbol: string,
  direction: Direction,
): Promise<{ success: true; message: string }> {
  const credentials = requireCredentials();
  return withPositionKey(positionKey(symbol, direction), async () => {
    const managed = requireManaged(symbol, direction);
    const live = await fetchLivePosition(credentials, symbol, direction, managed.positionMode === "HEDGE");
    if (!live) throw new HttpError(409, `Binance shows no open ${direction} position for ${symbol}.`);
    const result = await applyBreakEven(credentials, managed.id, live, { force: true });
    return { success: true as const, message: result.message };
  });
}

export async function activateTrailingNow(
  symbol: string,
  direction: Direction,
): Promise<{ success: true; message: string }> {
  const credentials = requireCredentials();
  return withPositionKey(positionKey(symbol, direction), async () => {
    const managed = requireManaged(symbol, direction);
    const live = await fetchLivePosition(credentials, symbol, direction, managed.positionMode === "HEDGE");
    if (!live) throw new HttpError(409, `Binance shows no open ${direction} position for ${symbol}.`);
    if (!managed.trailingEnabled) {
      updateManagedPosition(managed.id, { trailingEnabled: true, trailingStatus: "PENDING" });
    }
    const result = await applyTrailing(credentials, managed.id, live, { forceActivate: true });
    return { success: true as const, message: result.message };
  });
}

export interface PositionManagementInput {
  autoBreakEven: boolean;
  trailingEnabled: boolean;
  trailingDistancePct: number;
  trailingActivationPrice?: number | null;
  breakEvenTriggerR?: number;
  trailingActivationR?: number;
}

export async function updatePositionManagement(
  symbol: string,
  direction: Direction,
  input: PositionManagementInput,
): Promise<{ success: true; message: string }> {
  const managed = requireManaged(symbol, direction);
  if (input.trailingActivationPrice != null) {
    const entry = managed.entryPrice;
    const beyond = direction === "LONG" ? input.trailingActivationPrice > entry : input.trailingActivationPrice < entry;
    if (!beyond) throw new HttpError(400, "The trailing activation price must be beyond the entry in the trade direction.");
  }
  updateManagedPosition(managed.id, {
    breakEvenEnabled: input.autoBreakEven,
    breakEvenTriggerR: input.breakEvenTriggerR ?? managed.breakEvenTriggerR,
    breakEvenStatus: managed.breakEvenStatus === "ACTIVE" ? "ACTIVE" : input.autoBreakEven ? "PENDING" : "OFF",
    trailingEnabled: input.trailingEnabled,
    trailingDistancePct: input.trailingDistancePct,
    trailingActivationR: input.trailingActivationR ?? managed.trailingActivationR,
    trailingActivationPrice: input.trailingActivationPrice ?? null,
    trailingStatus: managed.trailingStatus === "ACTIVE" && input.trailingEnabled ? "ACTIVE" : input.trailingEnabled ? "PENDING" : "OFF",
  });
  return { success: true, message: `Management for ${direction} ${symbol} saved. Break Even and Trailing run on confirmed Binance Stop Loss replacements.` };
}

export function getPositionManagement(symbol: string, direction: Direction) {
  const managed = getOpenManaged(symbol, direction);
  const settings = readSettings();
  return {
    autoBreakEven: managed ? managed.breakEvenEnabled : settings.breakEvenEnabled,
    breakEvenTriggerR: managed ? managed.breakEvenTriggerR : settings.breakEvenTriggerR,
    breakEvenStatus: managed?.breakEvenStatus ?? "OFF",
    trailingEnabled: managed ? managed.trailingEnabled : settings.trailingStopEnabled,
    trailingDistancePct: managed ? managed.trailingDistancePct : settings.trailingStopDistancePct,
    trailingActivationR: managed ? managed.trailingActivationR : settings.trailingActivationR,
    trailingActivationPrice: managed?.trailingActivationPrice ?? null,
    trailingStatus: managed?.trailingStatus ?? "OFF",
    tracked: Boolean(managed),
  };
}

// ---- Open orders (regular + algo, with distinct identifiers) ------------------------------

export async function listExchangeOrders() {
  const credentials = getSavedCredentials();
  if (!credentials) return [];
  const [regular, algo] = await Promise.all([
    futuresRequest<ExchangeOrder[]>(credentials, "GET", "/fapi/v1/openOrders"),
    listOpenAlgoOrders(credentials),
  ]);
  return [
    ...regular.map((order) => ({
      symbol: order.symbol,
      orderId: String(order.orderId),
      algoId: null as string | null,
      clientAlgoId: null as string | null,
      side: order.side,
      type: order.type,
      status: order.status,
      quantity: Number(order.origQty ?? order.executedQty ?? 0),
      price: Number(order.price ?? order.stopPrice ?? 0),
      updateTime: order.updateTime,
      isAlgoOrder: false,
    })),
    ...algo.map((order) => ({
      symbol: order.symbol,
      orderId: null as string | null,
      algoId: order.algoId,
      clientAlgoId: order.clientAlgoId,
      side: order.side,
      type: order.orderType,
      status: order.algoStatus,
      quantity: order.quantity ?? 0,
      price: order.triggerPrice ?? 0,
      updateTime: order.updateTime,
      isAlgoOrder: true,
    })),
  ];
}

export async function setExchangeLeverage(symbol: string, leverage: number) {
  const credentials = getSavedCredentials();
  if (!credentials) throw new HttpError(409, "Connect Binance API before changing leverage.");
  const result = await futuresRequest<{ leverage: number }>(
    credentials,
    "POST",
    "/fapi/v1/leverage",
    { symbol, leverage },
  );
  return { success: true, message: `${symbol} leverage set to ${result.leverage}x.`, orderId: null };
}

export async function setExchangeMarginMode(
  symbol: string,
  marginMode: "ISOLATED" | "CROSSED",
) {
  const credentials = getSavedCredentials();
  if (!credentials) throw new HttpError(409, "Connect Binance API before changing margin mode.");
  try {
    await futuresRequest(credentials, "POST", "/fapi/v1/marginType", {
      symbol,
      marginType: marginMode,
    });
  } catch (error) {
    if (!(error instanceof HttpError) || !/no need to change margin type/i.test(error.message)) {
      throw error;
    }
  }
  return { success: true, message: `${symbol} margin mode set to ${marginMode}.`, orderId: null };
}

export async function validateCredentials(
  apiKey: string,
  apiSecret: string,
  environment: "testnet" | "real",
): Promise<void> {
  const account = await futuresRequest<{ canTrade: boolean }>(
    { apiKey, apiSecret, environment },
    "GET",
    "/fapi/v2/account",
  );
  if (account.canTrade === false) {
    throw new HttpError(403, "The Binance API key does not have USDT-M futures trading enabled.");
  }
}

export function persistCredentials(
  apiKeyCiphertext: string,
  apiSecretCiphertext: string,
  environment: "testnet" | "real",
): void {
  const now = new Date().toISOString();
  run(
    `INSERT INTO encrypted_api_credentials
      (id,api_key_ciphertext,api_secret_ciphertext,environment,validated_at,updated_at)
      VALUES (1,?,?,?,?,?)
      ON CONFLICT(id) DO UPDATE SET
        api_key_ciphertext=excluded.api_key_ciphertext,
        api_secret_ciphertext=excluded.api_secret_ciphertext,
        environment=excluded.environment,
        validated_at=excluded.validated_at,
        updated_at=excluded.updated_at`,
    [apiKeyCiphertext, apiSecretCiphertext, environment, now, now],
  );
  const settings = readSettings();
  writeSettings({ ...settings, environment });
  log("info", `Binance ${environment} credentials were validated and encrypted.`);
}

export function disconnectCredentials(): void {
  run("DELETE FROM encrypted_api_credentials WHERE id = 1");
  const settings = readSettings();
  writeSettings({ ...settings, autoTrading: false });
  log("warning", "Binance API credentials were disconnected. Automatic trading is disabled.");
}

export function createTradeRecordFromRejected(
  symbol: string,
  direction: "LONG" | "SHORT",
  entry: number,
  quantity: number,
  reason: string,
): void {
  run(
    `INSERT INTO trade_history(symbol,direction,status,entry,exit,quantity,leverage,pnl,created_at)
     VALUES (?,?,'rejected',?,NULL,?,?,0,?)`,
    [symbol, direction, entry, quantity, readSettings().leverage, new Date().toISOString()],
  );
  const id = insertId();
  log("warning", `Rejected trade ${id} (${symbol}): ${reason}`);
}
