import { createHash, randomUUID } from "node:crypto";
import { futuresRequest } from "./exchange";
import { classifyFailure, validId } from "./algo";
import type { CredentialsRecord } from "./types";
import { HttpError } from "./types";

export interface ExchangeOrder {
  orderId: number | string;
  clientOrderId?: string;
  status: string;
  executedQty?: string;
  avgPrice?: string;
  cumQuote?: string;
  origQty?: string;
  price?: string;
  updateTime?: number;
  symbol?: string;
  side?: string;
  type?: string;
  stopPrice?: string;
  positionSide?: string;
  closePosition?: boolean | string;
  reduceOnly?: boolean | string;
}

export interface UserTrade {
  id: number;
  orderId: number;
  symbol: string;
  side: string;
  price: number;
  qty: number;
  realizedPnl: number;
  commission: number;
  commissionAsset: string;
  time: number;
}

const sleep = (milliseconds: number) => new Promise((resolve) => setTimeout(resolve, milliseconds));

export function newClientOrderId(prefix: string): string {
  return `${prefix}_${randomUUID().replaceAll("-", "")}`.slice(0, 36);
}

/** A regular exchange orderId must be a positive integer. Never send anything else. */
export function requireOrderId(value: unknown, what: string): string {
  const id = validId(value);
  if (!id) throw new HttpError(502, `Binance did not provide a valid order ID for ${what}.`);
  return id;
}

export async function getOrder(
  credentials: CredentialsRecord,
  symbol: string,
  ref: { orderId?: unknown; clientOrderId?: string },
): Promise<ExchangeOrder> {
  const orderId = validId(ref.orderId);
  if (!orderId && !ref.clientOrderId) {
    // This is the old -1102 "Mandatory parameter 'orderId' ... was empty/null/malformed".
    throw new HttpError(500, `Refusing to query ${symbol}: no valid orderId or clientOrderId is known.`);
  }
  return futuresRequest<ExchangeOrder>(credentials, "GET", "/fapi/v1/order", {
    symbol,
    ...(orderId ? { orderId } : { origClientOrderId: ref.clientOrderId! }),
  });
}

/**
 * Sends an order exactly once. If the outcome is uncertain (timeout / 5xx) the order is
 * looked up by its client id; it is never blindly repeated.
 */
export async function placeOrder(
  credentials: CredentialsRecord,
  values: Record<string, string | number | boolean>,
): Promise<ExchangeOrder> {
  const clientOrderId = String(values.newClientOrderId ?? "");
  try {
    return await futuresRequest<ExchangeOrder>(credentials, "POST", "/fapi/v1/order", values);
  } catch (error) {
    if (classifyFailure(error) !== "TRANSIENT" || !clientOrderId) throw error;
    for (let attempt = 0; attempt < 3; attempt += 1) {
      try {
        return await futuresRequest<ExchangeOrder>(credentials, "GET", "/fapi/v1/order", {
          symbol: String(values.symbol),
          origClientOrderId: clientOrderId,
        });
      } catch (lookup) {
        if (classifyFailure(lookup) === "NOT_FOUND") break;
        await sleep(300 * (attempt + 1));
      }
    }
    throw new HttpError(
      502,
      `Binance order status is uncertain after the request failed; it was not repeated. ${
        error instanceof HttpError ? error.message : ""
      }`.trim(),
    );
  }
}

/** Polls an order until it reports FILLED (or a terminal state). */
export async function awaitFill(
  credentials: CredentialsRecord,
  symbol: string,
  order: ExchangeOrder,
): Promise<ExchangeOrder> {
  let current = order;
  for (let attempt = 0; attempt < 4; attempt += 1) {
    if (["FILLED", "CANCELED", "EXPIRED", "REJECTED"].includes(String(current.status))) return current;
    await sleep(250 * (attempt + 1));
    current = await getOrder(credentials, symbol, { orderId: order.orderId }).catch(() => current);
  }
  return current;
}

export function averageFillPrice(order: ExchangeOrder): number | null {
  const filled = Number(order.executedQty ?? 0);
  const direct = Number(order.avgPrice ?? 0);
  if (filled > 0 && Number.isFinite(direct) && direct > 0) return direct;
  const quote = Number(order.cumQuote ?? 0);
  if (filled > 0 && Number.isFinite(quote) && quote > 0) return quote / filled;
  return null;
}

export async function getUserTrades(
  credentials: CredentialsRecord,
  symbol: string,
  orderId: string,
): Promise<UserTrade[]> {
  const id = requireOrderId(orderId, `${symbol} trades`);
  const rows = await futuresRequest<Array<Record<string, unknown>>>(credentials, "GET", "/fapi/v1/userTrades", {
    symbol,
    orderId: id,
  });
  if (!Array.isArray(rows)) return [];
  return rows.map((row) => ({
    id: Number(row.id),
    orderId: Number(row.orderId),
    symbol: String(row.symbol),
    side: String(row.side),
    price: Number(row.price),
    qty: Number(row.qty),
    realizedPnl: Number(row.realizedPnl ?? 0),
    commission: Number(row.commission ?? 0),
    commissionAsset: String(row.commissionAsset ?? ""),
    time: Number(row.time),
  }));
}

const modeCache = new Map<string, { at: number; dual: boolean }>();

/** Hedge (dual-side) mode flag, cached briefly per API key. */
export async function isHedgeMode(credentials: CredentialsRecord, force = false): Promise<boolean> {
  const key = createHash("sha256").update(credentials.apiKey + credentials.environment).digest("hex").slice(0, 16);
  const cached = modeCache.get(key);
  if (!force && cached && Date.now() - cached.at < 30_000) return cached.dual;
  const mode = await futuresRequest<{ dualSidePosition: boolean | string }>(
    credentials,
    "GET",
    "/fapi/v1/positionSide/dual",
  );
  const dual = mode.dualSidePosition === true || mode.dualSidePosition === "true";
  modeCache.set(key, { at: Date.now(), dual });
  return dual;
}

export function clearPositionModeCache(): void {
  modeCache.clear();
}

export async function getMarkPrice(
  credentials: CredentialsRecord,
  symbol: string,
): Promise<number> {
  const result = await futuresRequest<{ markPrice?: string }>(credentials, "GET", "/fapi/v1/premiumIndex", {
    symbol,
  }).catch(() => null);
  const mark = Number(result?.markPrice);
  if (!Number.isFinite(mark) || mark <= 0) {
    throw new HttpError(502, `Binance did not return a mark price for ${symbol}.`);
  }
  return mark;
}
