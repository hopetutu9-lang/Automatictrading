import { futuresRequest } from "./exchange";
import {
  cancelAlgoOrder,
  classifyFailure,
  isActiveAlgo,
  isOurClientId,
  listOpenAlgoOrders,
  placeAlgoOrder,
  type AlgoOrder,
  type AlgoPlacement,
} from "./algo";
import { formatPrice, formatStep, getSymbolRules, type SymbolRules } from "./filters";
import { isHedgeMode } from "./orders";
import { notify } from "./notifications";
import {
  getManagedById,
  updateManagedPosition,
  type ManagedPosition,
  type ProtectiveMode,
} from "./position-store";
import type { CredentialsRecord } from "./types";
import { HttpError } from "./types";

const sleep = (milliseconds: number) => new Promise((resolve) => setTimeout(resolve, milliseconds));
export const exitSide = (m: Pick<ManagedPosition, "direction">) => (m.direction === "LONG" ? "SELL" : "BUY");
const errorText = (error: unknown) =>
  error instanceof HttpError ? error.message : error instanceof Error ? error.message : "Unknown error";
const fmt = (value: number | null | undefined, digits = 6) =>
  value === null || value === undefined || !Number.isFinite(value) ? "N/A" : String(Number(value.toFixed(digits)));

export interface LivePosition {
  quantity: number;
  markPrice: number;
  entryPrice: number;
}

/** Reads one position straight from Binance (source of truth). null = no open position. */
export async function fetchLivePosition(
  credentials: CredentialsRecord,
  symbol: string,
  direction: "LONG" | "SHORT",
  hedge: boolean,
): Promise<LivePosition | null> {
  const rows = await futuresRequest<Array<Record<string, string>>>(credentials, "GET", "/fapi/v2/positionRisk", {
    symbol,
  });
  for (const row of Array.isArray(rows) ? rows : []) {
    const amount = Number(row.positionAmt);
    if (!Number.isFinite(amount) || amount === 0) continue;
    const side = row.positionSide;
    const rowDirection = hedge && (side === "LONG" || side === "SHORT")
      ? side
      : amount > 0 ? "LONG" : "SHORT";
    if (rowDirection !== direction) continue;
    return { quantity: Math.abs(amount), markPrice: Number(row.markPrice), entryPrice: Number(row.entryPrice) };
  }
  return null;
}

function belongs(order: AlgoOrder, m: Pick<ManagedPosition, "direction">, hedge: boolean): boolean {
  return order.side === exitSide(m) && (!hedge || order.positionSide === m.direction || order.positionSide === "BOTH");
}

const isOnExchange = (order: AlgoOrder, m: Pick<ManagedPosition, "symbol">) => order.symbol === m.symbol;

function modeOf(order: AlgoOrder): ProtectiveMode {
  return order.closePosition ? "CLOSE_POSITION" : "QUANTITY";
}

export interface ProtectionContext {
  credentials: CredentialsRecord;
  rules: SymbolRules;
  hedge: boolean;
}

export async function protectionContext(
  credentials: CredentialsRecord,
  symbol: string,
  environment = credentials.environment,
): Promise<ProtectionContext> {
  const [rules, hedge] = await Promise.all([
    getSymbolRules(environment, symbol),
    isHedgeMode(credentials),
  ]);
  return { credentials, rules, hedge };
}

function triggerParams(
  m: ManagedPosition,
  kind: "SL" | "TP",
  price: number,
  context: ProtectionContext,
  mode: ProtectiveMode,
  quantity: number,
  rounding: "nearest" | "down" | "up",
): AlgoPlacement {
  const base: AlgoPlacement = {
    symbol: m.symbol,
    side: exitSide(m),
    type: kind === "SL" ? "STOP_MARKET" : "TAKE_PROFIT_MARKET",
    triggerPrice: formatPrice(price, context.rules.tickSize, rounding),
    workingType: "MARK_PRICE",
    ...(context.hedge ? { positionSide: m.direction } : {}),
  };
  return mode === "CLOSE_POSITION"
    ? { ...base, closePosition: true }
    : {
        ...base,
        quantity: formatStep(quantity, context.rules.stepSize),
        ...(context.hedge ? {} : { reduceOnly: true }),
      };
}

export class NoPositionError extends Error {
  constructor(symbol: string) {
    super(`Binance shows no open ${symbol} position to protect.`);
    this.name = "NoPositionError";
  }
}
export class PriceCrossedError extends Error {
  constructor(public readonly kind: "SL" | "TP", message: string) {
    super(message);
    this.name = "PriceCrossedError";
  }
}

/** Checks the trigger sits on the correct side of the live mark price by at least one tick. */
export function assertTriggerSide(
  m: Pick<ManagedPosition, "direction" | "symbol">,
  kind: "SL" | "TP",
  price: number,
  mark: number,
  tick: number,
): void {
  const below = (m.direction === "LONG") === (kind === "SL"); // trigger must be below the mark
  const valid = below ? price <= mark - tick : price >= mark + tick;
  if (!valid) {
    throw new PriceCrossedError(
      kind,
      `${kind === "SL" ? "Stop Loss" : "Take Profit"} ${price} is already on the wrong side of the ${m.symbol} mark price ${mark}.`,
    );
  }
}

/**
 * Places one protective order and verifies it on Binance. Tries a close-position order first
 * (protects the whole position, adapts to partial fills) and falls back to an explicit
 * reduce-only quantity order when Binance refuses a second close-position order (-4130) or
 * rejects close-position protection (-4509 while the position is confirmed to exist).
 */
async function placeProtective(
  m: ManagedPosition,
  kind: "SL" | "TP",
  price: number,
  context: ProtectionContext,
  rounding: "nearest" | "down" | "up" = "nearest",
): Promise<{ order: AlgoOrder; mode: ProtectiveMode }> {
  const modes: ProtectiveMode[] = ["CLOSE_POSITION", "QUANTITY"];
  let lastError: unknown;
  for (const mode of modes) {
    let positionRetry = false;
    let sideRetry = false;
    let stopCleanupDone = false;
    for (let attempt = 0; attempt < 4; attempt += 1) {
      const live = await fetchLivePosition(context.credentials, m.symbol, m.direction, context.hedge);
      if (!live) throw new NoPositionError(m.symbol);
      assertTriggerSide(m, kind, Number(formatPrice(price, context.rules.tickSize, rounding)), live.markPrice, Number(context.rules.tickSize));
      try {
        const placed = await placeAlgoOrder(
          context.credentials,
          triggerParams(m, kind, price, context, mode, live.quantity, rounding),
        );
        return { order: placed.order, mode };
      } catch (error) {
        lastError = error;
        const failure = classifyFailure(error);
        if (failure === "WOULD_TRIGGER") {
          throw new PriceCrossedError(kind, errorText(error));
        }
        if (failure === "NO_POSITION") {
          // Position verified above, so this is a visibility race or a close-position
          // restriction: retry once, then fall through to the quantity strategy.
          if (!positionRetry) {
            positionRetry = true;
            await sleep(500);
            continue;
          }
          break;
        }
        if (failure === "DUPLICATE_CLOSE" || failure === "REDUCE_ONLY") break; // next mode
        if (failure === "POSITION_SIDE" && !sideRetry) {
          sideRetry = true;
          context.hedge = await isHedgeMode(context.credentials, true);
          continue;
        }
        if (failure === "MAX_ORDERS" && !stopCleanupDone) {
          stopCleanupDone = true;
          await cancelStaleOurs(context.credentials, m, context.hedge);
          continue;
        }
        if (failure === "TRANSIENT" || failure === "RATE_LIMIT") {
          await sleep(400 * (attempt + 1));
          continue;
        }
        break; // unknown rejection: try the other mode once, then fail
      }
    }
  }
  throw lastError instanceof Error ? lastError : new HttpError(502, `Could not place the ${kind} for ${m.symbol}.`);
}

/** Cancels our own protective algo orders on this position that are not the tracked ones. */
export async function cancelStaleOurs(
  credentials: CredentialsRecord,
  m: Pick<ManagedPosition, "symbol" | "direction"> & Partial<Pick<ManagedPosition, "slAlgoId" | "tpAlgoId">>,
  hedge: boolean,
  keep: Array<string | null | undefined> = [m.slAlgoId, m.tpAlgoId],
): Promise<number> {
  const open = await listOpenAlgoOrders(credentials, m.symbol);
  let cancelled = 0;
  for (const order of open) {
    if (!isOnExchange(order, m) || !belongs(order, m, hedge)) continue;
    if (!isOurClientId(order.clientAlgoId)) continue;
    if (!["STOP_MARKET", "TAKE_PROFIT_MARKET"].includes(order.orderType)) continue;
    if (keep.includes(order.algoId)) continue;
    if (await cancelAlgoOrder(credentials, { algoId: order.algoId }).catch(() => false)) cancelled += 1;
  }
  return cancelled;
}

export interface ProtectionOutcome {
  status: "PROTECTED" | "PARTIAL" | "UNPROTECTED" | "NO_POSITION" | "SL_CROSSED" | "TP_CROSSED";
  slActive: boolean;
  tpActive: boolean;
  slError?: string;
  tpError?: string;
  position?: ManagedPosition;
}

function announcePlaced(m: ManagedPosition, kind: "SL" | "TP", order: AlgoOrder, price: number, mode: ProtectiveMode) {
  notify({
    type: kind === "SL" ? "SL_PLACED" : "TP_PLACED",
    level: "success",
    title: `${kind === "SL" ? "Stop Loss" : "Take Profit"} placed · ${m.symbol} ${m.direction}`,
    message: `${kind === "SL" ? "Stop Loss" : "Take Profit"} at ${fmt(price)} confirmed active on Binance (algoId ${order.algoId}, ${mode === "CLOSE_POSITION" ? "close-position" : "reduce-only quantity"}).`,
    symbol: m.symbol,
    direction: m.direction,
    entry: m.entryPrice,
    quantity: m.quantity,
    dedupeKey: `${kind.toLowerCase()}_placed:${order.algoId}`,
  });
}

/**
 * Makes sure BOTH one Stop Loss and one Take Profit are active on Binance for the position.
 * Adopts matching existing orders instead of creating duplicates, places what is missing,
 * removes stale duplicates of ours, and only reports PROTECTED after reading both back from
 * Binance's open algo orders.
 */
export async function ensureProtection(
  credentials: CredentialsRecord,
  managedId: number,
  options: { justOpened?: boolean; context?: ProtectionContext } = {},
): Promise<ProtectionOutcome> {
  let m = getManagedById(managedId);
  if (!m) throw new HttpError(404, "Managed position not found.");
  const context = options.context ?? await protectionContext(credentials, m.symbol);
  const tick = Number(context.rules.tickSize);

  let live: LivePosition | null = null;
  for (let attempt = 0; attempt < (options.justOpened ? 4 : 1); attempt += 1) {
    live = await fetchLivePosition(credentials, m.symbol, m.direction, context.hedge);
    if (live) break;
    await sleep(400);
  }
  if (!live) return { status: "NO_POSITION", slActive: false, tpActive: false };

  const open = await listOpenAlgoOrders(credentials, m.symbol);
  const current = m;
  const mine = open.filter((order) => isOnExchange(order, current) && belongs(order, current, context.hedge));
  const near = (a: number | null, b: number | null) =>
    a !== null && b !== null && Math.abs(a - b) <= tick / 2 + 1e-12;

  const find = (type: string, wanted: number | null, trackedId: string | null) =>
    mine.find((order) => order.algoId === trackedId && order.orderType === type && isActiveAlgo(order)) ??
    mine.find((order) => order.orderType === type && isActiveAlgo(order) && near(order.triggerPrice, wanted));

  let sl = find("STOP_MARKET", m.stopLoss, m.slAlgoId);
  let tp = m.takeProfit === null ? undefined : find("TAKE_PROFIT_MARKET", m.takeProfit, m.tpAlgoId);
  // A tracked order that sits at a different price than the intended one is stale (it will
  // be removed after the replacement is confirmed below).
  if (sl && !near(sl.triggerPrice, m.stopLoss)) sl = undefined;
  if (tp && !near(tp.triggerPrice, m.takeProfit)) tp = undefined;

  const outcome: ProtectionOutcome = { status: "UNPROTECTED", slActive: Boolean(sl), tpActive: Boolean(tp) };
  const link = (kind: "SL" | "TP", order: AlgoOrder, mode: ProtectiveMode) => {
    updateManagedPosition(m!.id, kind === "SL"
      ? { slAlgoId: order.algoId, slClientAlgoId: order.clientAlgoId, slMode: mode, slStatus: "NEW" }
      : { tpAlgoId: order.algoId, tpClientAlgoId: order.clientAlgoId, tpMode: mode, tpStatus: "NEW" });
  };
  if (sl) link("SL", sl, modeOf(sl));
  if (tp) link("TP", tp, modeOf(tp));

  if (!sl) {
    try {
      const placed = await placeProtective(m, "SL", m.stopLoss, context);
      link("SL", placed.order, placed.mode);
      announcePlaced(m, "SL", placed.order, m.stopLoss, placed.mode);
      sl = placed.order;
      outcome.slActive = true;
    } catch (error) {
      if (error instanceof NoPositionError) return { status: "NO_POSITION", slActive: false, tpActive: false };
      if (error instanceof PriceCrossedError) {
        return { status: "SL_CROSSED", slActive: false, tpActive: outcome.tpActive, slError: error.message };
      }
      outcome.slError = errorText(error);
    }
  }
  if (!tp && m.takeProfit !== null) {
    try {
      const placed = await placeProtective(m, "TP", m.takeProfit, context);
      link("TP", placed.order, placed.mode);
      announcePlaced(m, "TP", placed.order, m.takeProfit, placed.mode);
      tp = placed.order;
      outcome.tpActive = true;
    } catch (error) {
      if (error instanceof NoPositionError) return { status: "NO_POSITION", slActive: outcome.slActive, tpActive: false };
      if (error instanceof PriceCrossedError) {
        outcome.status = "TP_CROSSED";
        outcome.tpError = error.message;
      } else {
        outcome.tpError = errorText(error);
      }
    }
  }

  // Remove stale/duplicate protective orders of ours, then confirm the final state from Binance.
  m = getManagedById(m.id)!;
  if (outcome.slActive) {
    await cancelStaleOurs(credentials, m, context.hedge).catch(() => 0);
  }
  const finalOpen = await listOpenAlgoOrders(credentials, m.symbol).catch(() => null);
  if (finalOpen) {
    const stillSl = finalOpen.some((order) => order.algoId === m!.slAlgoId && isActiveAlgo(order));
    const stillTp = finalOpen.some((order) => order.algoId === m!.tpAlgoId && isActiveAlgo(order));
    outcome.slActive = stillSl;
    outcome.tpActive = stillTp;
  } else {
    outcome.slActive = false;
    outcome.tpActive = false;
    outcome.slError ??= "Could not read Binance open algo orders to verify protection.";
  }
  if (outcome.status !== "TP_CROSSED") {
    outcome.status = outcome.slActive && outcome.tpActive
      ? "PROTECTED"
      : outcome.slActive || outcome.tpActive ? "PARTIAL" : "UNPROTECTED";
  }
  updateManagedPosition(m.id, {
    protectionState: outcome.status === "PROTECTED" ? "PROTECTED" : outcome.status === "PARTIAL" ? "PARTIAL" : "UNPROTECTED",
    protectionError: [outcome.slError && `SL: ${outcome.slError}`, outcome.tpError && `TP: ${outcome.tpError}`].filter(Boolean).join(" | ") || null,
    protectionCheckedAt: new Date().toISOString(),
    protectionFailCount: outcome.status === "PROTECTED" ? 0 : m.protectionFailCount + 1,
    quantity: live.quantity,
  });
  outcome.position = getManagedById(m.id)!;
  return outcome;
}

/**
 * Replaces the Stop Loss or Take Profit with a new price. The replacement is placed and
 * confirmed active FIRST; only then is the old order cancelled (and its removal verified).
 */
export async function replaceProtective(
  credentials: CredentialsRecord,
  managedId: number,
  kind: "SL" | "TP",
  price: number,
  options: { rounding?: "nearest" | "down" | "up"; context?: ProtectionContext } = {},
): Promise<ManagedPosition> {
  const m = getManagedById(managedId);
  if (!m) throw new HttpError(404, "Managed position not found.");
  const context = options.context ?? await protectionContext(credentials, m.symbol);
  const placed = await placeProtective(m, kind, price, context, options.rounding ?? "nearest");
  const triggered = placed.order.triggerPrice ?? price;
  const oldId = kind === "SL" ? m.slAlgoId : m.tpAlgoId;
  updateManagedPosition(m.id, kind === "SL"
    ? { stopLoss: triggered, slAlgoId: placed.order.algoId, slClientAlgoId: placed.order.clientAlgoId, slMode: placed.mode, slStatus: "NEW" }
    : { takeProfit: triggered, tpAlgoId: placed.order.algoId, tpClientAlgoId: placed.order.clientAlgoId, tpMode: placed.mode, tpStatus: "NEW" });
  announcePlaced(getManagedById(m.id)!, kind, placed.order, triggered, placed.mode);

  // Cancel the superseded order and verify it is gone.
  if (oldId && oldId !== placed.order.algoId) {
    let gone = false;
    for (let attempt = 0; attempt < 3 && !gone; attempt += 1) {
      await cancelAlgoOrder(credentials, { algoId: oldId }).catch(() => false);
      const open = await listOpenAlgoOrders(credentials, m.symbol).catch(() => null);
      gone = open !== null && !open.some((order) => order.algoId === oldId && isActiveAlgo(order));
      if (!gone) await sleep(300);
    }
    if (!gone) {
      updateManagedPosition(m.id, {
        protectionError: `${kind}: the replacement is active but Binance still lists the old order ${oldId}; it will be cleaned up on the next check.`,
      });
    }
  }
  await cancelStaleOurs(credentials, getManagedById(m.id)!, context.hedge).catch(() => 0);
  return getManagedById(m.id)!;
}

// ---- Break Even and Trailing Stop ----------------------------------------------------

const trailingExtremes = new Map<string, number>();

export interface ManagementSettings {
  breakEvenEnabled: boolean;
  breakEvenTriggerR: number;
  trailingStopEnabled: boolean;
  trailingActivationR: number;
  trailingStopDistancePct: number;
}

/** R = distance between entry and the INITIAL stop; profit is measured in R. */
export function riskDistance(m: Pick<ManagedPosition, "entryPrice" | "initialStopLoss">): number {
  return Math.abs(m.entryPrice - m.initialStopLoss);
}

export function favorableMove(m: Pick<ManagedPosition, "direction">, entry: number, mark: number): number {
  return m.direction === "LONG" ? mark - entry : entry - mark;
}

export const stopAtOrBeyondEntry = (m: Pick<ManagedPosition, "direction" | "stopLoss">, entry: number) =>
  m.direction === "LONG" ? m.stopLoss >= entry : m.stopLoss <= entry;

/**
 * Moves the stop to the entry price when the configured profit (in R) is reached. Marks Break
 * Even ACTIVE only after the replacement stop is confirmed on Binance. Safe to call repeatedly.
 */
export async function applyBreakEven(
  credentials: CredentialsRecord,
  managedId: number,
  live: LivePosition,
  options: { force?: boolean; context?: ProtectionContext } = {},
): Promise<{ changed: boolean; message: string }> {
  const m = getManagedById(managedId);
  if (!m || m.status !== "open") return { changed: false, message: "Position is not open." };
  if (m.breakEvenStatus === "ACTIVE") return { changed: false, message: "Break Even is already active." };
  const entry = live.entryPrice > 0 ? live.entryPrice : m.entryPrice;
  const context = options.context ?? await protectionContext(credentials, m.symbol);
  const tick = Number(context.rules.tickSize);
  const target = Number(formatPrice(entry, context.rules.tickSize, "nearest"));

  if (stopAtOrBeyondEntry(m, target) && m.slStatus === "NEW") {
    updateManagedPosition(m.id, { breakEvenStatus: "ACTIVE", breakEvenAt: m.breakEvenAt ?? new Date().toISOString() });
    return { changed: false, message: "The Stop Loss is already at or beyond the entry price." };
  }
  const risk = riskDistance(m);
  const reached = favorableMove(m, entry, live.markPrice) >= risk * m.breakEvenTriggerR && risk > 0;
  if (!options.force && !reached) return { changed: false, message: "Break Even trigger not reached." };
  const safe = m.direction === "LONG" ? target <= live.markPrice - tick : target >= live.markPrice + tick;
  if (!safe) {
    throw new HttpError(409, "Break Even would trigger immediately at the current mark price; the existing Stop Loss was left in place.");
  }
  try {
    const updated = await replaceProtective(credentials, m.id, "SL", target, { context });
    const stop = updated.stopLoss;
    updateManagedPosition(m.id, { breakEvenStatus: "ACTIVE", breakEvenAt: new Date().toISOString() });
    notify({
      type: "BREAK_EVEN",
      level: "success",
      title: `Break Even active · ${m.symbol} ${m.direction}`,
      message: `Stop Loss moved to entry ${fmt(stop)} and confirmed on Binance (algoId ${updated.slAlgoId}).`,
      symbol: m.symbol,
      direction: m.direction,
      entry,
      quantity: live.quantity,
      dedupeKey: `break_even:${m.id}`,
    });
    return { changed: true, message: `Binance confirmed the Stop Loss at break even (${fmt(stop)}).` };
  } catch (error) {
    updateManagedPosition(m.id, { breakEvenStatus: "FAILED", protectionError: `Break Even: ${errorText(error)}` });
    throw error;
  }
}

/**
 * Arms the trailing stop when its trigger is reached and then ratchets the confirmed Stop
 * Loss behind the best mark price. The stop never moves backwards and every move is a
 * confirmed replacement.
 */
export async function applyTrailing(
  credentials: CredentialsRecord,
  managedId: number,
  live: LivePosition,
  options: { forceActivate?: boolean; context?: ProtectionContext } = {},
): Promise<{ changed: boolean; message: string }> {
  let m = getManagedById(managedId);
  if (!m || m.status !== "open" || !m.trailingEnabled) return { changed: false, message: "Trailing stop is not enabled." };
  const entry = live.entryPrice > 0 ? live.entryPrice : m.entryPrice;
  const mark = live.markPrice;

  if (m.trailingStatus !== "ACTIVE") {
    const risk = riskDistance(m);
    const reachedByPrice = m.trailingActivationPrice !== null
      ? (m.direction === "LONG" ? mark >= m.trailingActivationPrice : mark <= m.trailingActivationPrice)
      : risk > 0 && favorableMove(m, entry, mark) >= risk * m.trailingActivationR;
    if (!options.forceActivate && !reachedByPrice) return { changed: false, message: "Trailing activation not reached." };
    updateManagedPosition(m.id, { trailingStatus: "ACTIVE", trailingExtreme: mark });
    trailingExtremes.set(String(m.id), mark);
    notify({
      type: "TRAILING_ACTIVATED",
      level: "info",
      title: `Trailing Stop active · ${m.symbol} ${m.direction}`,
      message: `Trailing activated at mark ${fmt(mark)} with a ${fmt(m.trailingDistancePct, 4)}% distance. The Stop Loss will follow price; each move is confirmed on Binance.`,
      symbol: m.symbol,
      direction: m.direction,
      entry,
      quantity: live.quantity,
      dedupeKey: `trailing_on:${m.id}`,
    });
    m = getManagedById(m.id)!;
  }

  const previousExtreme = trailingExtremes.get(String(m.id)) ?? m.trailingExtreme ?? mark;
  const extreme = m.direction === "LONG" ? Math.max(previousExtreme, mark) : Math.min(previousExtreme, mark);
  trailingExtremes.set(String(m.id), extreme);

  const context = options.context ?? await protectionContext(credentials, m.symbol);
  const tick = Number(context.rules.tickSize);
  const distance = extreme * (m.trailingDistancePct / 100);
  const raw = m.direction === "LONG" ? extreme - distance : extreme + distance;
  const rounding = m.direction === "LONG" ? "down" : "up";
  const desired = Number(formatPrice(raw, context.rules.tickSize, rounding));
  const improvement = m.direction === "LONG" ? desired - m.stopLoss : m.stopLoss - desired;
  const minStep = Math.max(tick, distance * 0.1);
  if (improvement < minStep) return { changed: false, message: "Trailing stop already at the best level." };
  const safe = m.direction === "LONG" ? desired <= mark - 2 * tick : desired >= mark + 2 * tick;
  if (!safe) return { changed: false, message: "Trailing level is too close to the mark price." };
  if (m.trailingUpdatedAt && Date.now() - new Date(m.trailingUpdatedAt).getTime() < (process.env.NODE_ENV === "test" ? 0 : 5000)) {
    return { changed: false, message: "Trailing update throttled." };
  }
  try {
    const updated = await replaceProtective(credentials, m.id, "SL", desired, { rounding, context });
    updateManagedPosition(m.id, {
      trailingStop: updated.stopLoss,
      trailingExtreme: extreme,
      trailingUpdatedAt: new Date().toISOString(),
      trailingUpdates: m.trailingUpdates + 1,
      // A trailing stop beyond the entry also satisfies Break Even.
      ...(stopAtOrBeyondEntry(updated, entry) && m.breakEvenStatus !== "ACTIVE"
        ? { breakEvenStatus: "ACTIVE" as const, breakEvenAt: new Date().toISOString() }
        : {}),
    });
    notify({
      type: "TRAILING_UPDATED",
      level: "info",
      title: `Trailing Stop updated · ${m.symbol} ${m.direction}`,
      message: `Stop Loss trailed to ${fmt(updated.stopLoss)} (best mark ${fmt(extreme)}), confirmed on Binance (algoId ${updated.slAlgoId}).`,
      symbol: m.symbol,
      direction: m.direction,
      entry,
      quantity: live.quantity,
      dedupeKey: `trailing_update:${m.id}:${updated.slAlgoId}`,
    });
    return { changed: true, message: `Binance confirmed the trailing Stop Loss at ${fmt(updated.stopLoss)}.` };
  } catch (error) {
    updateManagedPosition(m.id, { protectionError: `Trailing: ${errorText(error)}` });
    throw error;
  }
}

export function forgetTrailingState(managedId: number): void {
  trailingExtremes.delete(String(managedId));
}

export { fmt as formatNumber };
