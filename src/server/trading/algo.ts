import { randomUUID } from "node:crypto";
import { futuresRequest } from "./exchange";
import type { CredentialsRecord } from "./types";
import { HttpError } from "./types";

/**
 * Binance USDⓈ-M conditional orders (STOP_MARKET, TAKE_PROFIT_MARKET, ...) live in the
 * Algo Order service:
 *   POST   /fapi/v1/algoOrder        place   -> algoId / clientAlgoId
 *   GET    /fapi/v1/algoOrder        query   by algoId or clientAlgoId
 *   GET    /fapi/v1/openAlgoOrders   list the open (algoStatus NEW) orders
 *   DELETE /fapi/v1/algoOrder        cancel  by algoId or clientAlgoId
 *   DELETE /fapi/v1/algoOpenOrders   cancel every open algo order of a symbol
 * An algoId is NOT an orderId. It must never be sent to /fapi/v1/order. Only the
 * `actualOrderId` of a triggered algo order is a regular orderId.
 */

export interface AlgoOrder {
  algoId: string;
  clientAlgoId: string;
  algoType: string;
  orderType: string;
  symbol: string;
  side: string;
  positionSide: string;
  algoStatus: string;
  actualOrderId: string | null;
  actualPrice: number | null;
  quantity: number | null;
  triggerPrice: number | null;
  activatePrice: number | null;
  callbackRate: number | null;
  workingType: string;
  closePosition: boolean;
  reduceOnly: boolean;
  createTime: number | null;
  updateTime: number | null;
  triggerTime: number | null;
}

export type AlgoPlacement = Record<string, string | number | boolean>;

const CLIENT_ID = /^[.A-Z:/a-z0-9_-]{1,36}$/;
export const OUR_CLIENT_PREFIX = "smc";

export function newClientAlgoId(): string {
  const id = `${OUR_CLIENT_PREFIX}_${randomUUID().replaceAll("-", "").slice(0, 30)}`;
  if (!CLIENT_ID.test(id)) throw new Error("Generated an invalid clientAlgoId.");
  return id;
}

export function isOurClientId(value: string | null | undefined): boolean {
  return typeof value === "string" && value.startsWith(`${OUR_CLIENT_PREFIX}_`);
}

/** Returns the id as a digit string, or null for anything empty/invalid. */
export function validId(value: unknown): string | null {
  if (typeof value === "number") {
    return Number.isSafeInteger(value) && value > 0 ? String(value) : null;
  }
  if (typeof value === "string" && /^[1-9]\d{0,18}$/.test(value.trim())) return value.trim();
  return null;
}

const truthy = (value: unknown) => value === true || value === "true";
const numberOrNull = (value: unknown): number | null => {
  if (value === undefined || value === null || value === "") return null;
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : null;
};

export function normalizeAlgo(raw: Record<string, unknown>, fallbackClientId = ""): AlgoOrder {
  const algoId = validId(raw.algoId);
  if (!algoId) throw new HttpError(502, "Binance did not return a valid Algo Order ID.");
  const clientAlgoId = typeof raw.clientAlgoId === "string" && raw.clientAlgoId
    ? raw.clientAlgoId
    : fallbackClientId;
  return {
    algoId,
    clientAlgoId,
    algoType: String(raw.algoType ?? "CONDITIONAL"),
    orderType: String(raw.orderType ?? raw.type ?? ""),
    symbol: String(raw.symbol ?? ""),
    side: String(raw.side ?? ""),
    positionSide: String(raw.positionSide ?? "BOTH"),
    algoStatus: String(raw.algoStatus ?? "").toUpperCase(),
    actualOrderId: validId(raw.actualOrderId),
    actualPrice: numberOrNull(raw.actualPrice),
    quantity: numberOrNull(raw.quantity),
    triggerPrice: numberOrNull(raw.triggerPrice),
    activatePrice: numberOrNull(raw.activatePrice),
    callbackRate: numberOrNull(raw.callbackRate),
    workingType: String(raw.workingType ?? ""),
    closePosition: truthy(raw.closePosition),
    reduceOnly: truthy(raw.reduceOnly),
    createTime: numberOrNull(raw.createTime),
    updateTime: numberOrNull(raw.updateTime),
    triggerTime: numberOrNull(raw.triggerTime),
  };
}

export type FailureKind =
  | "NO_POSITION"      // -4509: GTE/close orders need an open position
  | "DUPLICATE_CLOSE"  // -4130: a closePosition order already exists in that direction
  | "WOULD_TRIGGER"    // -2021: trigger price is already on the wrong side of the market
  | "REDUCE_ONLY"      // -2022 / -4118: reduce-only conflicts with position/open reduce orders
  | "POSITION_SIDE"    // -4061: positionSide does not match the account's position mode
  | "MAX_ORDERS"       // -4045: too many open stop orders
  | "NOT_FOUND"        // order/algo order does not exist
  | "RATE_LIMIT"
  | "TRANSIENT"        // timeouts / 5xx / unreachable: outcome unknown
  | "OTHER";

export function classifyFailure(error: unknown): FailureKind {
  if (!(error instanceof HttpError)) return "OTHER";
  switch (error.exchangeCode) {
    case -4509: return "NO_POSITION";
    case -4130: return "DUPLICATE_CLOSE";
    case -2021: return "WOULD_TRIGGER";
    case -2022:
    case -4118: return "REDUCE_ONLY";
    case -4061: return "POSITION_SIDE";
    case -4045: return "MAX_ORDERS";
    case -2013: return "NOT_FOUND";
    case -1001:
    case -1007:
    case -1008: return "TRANSIENT";
    default: break;
  }
  if (error.status === 429) return "RATE_LIMIT";
  if (error.status === 502 || error.status === 503 || error.status === 504 || error.status === 408) {
    return "TRANSIENT";
  }
  if (/does not exist|not found|unknown (algo )?order/i.test(error.message)) return "NOT_FOUND";
  return "OTHER";
}

const sleep = (milliseconds: number) => new Promise((resolve) => setTimeout(resolve, milliseconds));

export async function queryAlgoOrder(
  credentials: CredentialsRecord,
  ref: { algoId?: string; clientAlgoId?: string },
): Promise<AlgoOrder> {
  const algoId = validId(ref.algoId);
  const clientAlgoId = ref.clientAlgoId && CLIENT_ID.test(ref.clientAlgoId) ? ref.clientAlgoId : null;
  if (!algoId && !clientAlgoId) {
    throw new HttpError(500, "An Algo Order lookup needs a valid algoId or clientAlgoId; none was available.");
  }
  const raw = await futuresRequest<Record<string, unknown>>(credentials, "GET", "/fapi/v1/algoOrder", {
    ...(algoId ? { algoId } : { clientAlgoId: clientAlgoId! }),
  });
  return normalizeAlgo(raw, clientAlgoId ?? "");
}

export async function listOpenAlgoOrders(
  credentials: CredentialsRecord,
  symbol?: string,
): Promise<AlgoOrder[]> {
  const raw = await futuresRequest<unknown>(credentials, "GET", "/fapi/v1/openAlgoOrders", {
    algoType: "CONDITIONAL",
    ...(symbol ? { symbol } : {}),
  });
  if (!Array.isArray(raw)) return [];
  const orders: AlgoOrder[] = [];
  for (const item of raw) {
    try {
      orders.push(normalizeAlgo(item as Record<string, unknown>));
    } catch {
      // An entry without a usable algoId cannot be tracked or cancelled; ignore it.
    }
  }
  return orders;
}

/** Cancels one algo order. Returns false when Binance says it no longer exists. */
export async function cancelAlgoOrder(
  credentials: CredentialsRecord,
  ref: { algoId?: string; clientAlgoId?: string },
): Promise<boolean> {
  const algoId = validId(ref.algoId);
  const clientAlgoId = ref.clientAlgoId && CLIENT_ID.test(ref.clientAlgoId) ? ref.clientAlgoId : null;
  if (!algoId && !clientAlgoId) return false;
  try {
    await futuresRequest(credentials, "DELETE", "/fapi/v1/algoOrder", {
      ...(algoId ? { algoId } : { clientAlgoId: clientAlgoId! }),
    });
    return true;
  } catch (error) {
    if (classifyFailure(error) === "NOT_FOUND") return false;
    throw error;
  }
}

export async function cancelAllAlgoOrders(
  credentials: CredentialsRecord,
  symbol: string,
): Promise<void> {
  await futuresRequest(credentials, "DELETE", "/fapi/v1/algoOpenOrders", { symbol });
}

export const isActiveAlgo = (order: Pick<AlgoOrder, "algoStatus">) => order.algoStatus === "NEW";
export const isFiringAlgo = (order: Pick<AlgoOrder, "algoStatus">) =>
  order.algoStatus === "TRIGGERING" || order.algoStatus === "TRIGGERED";

export interface PlacedAlgo {
  order: AlgoOrder;
  /** True when the request outcome was uncertain and was resolved by querying Binance. */
  recovered: boolean;
}

/**
 * Places a conditional order and does not return until Binance confirms it is active.
 *  - The clientAlgoId is generated before the first request, so a timeout is resolved by
 *    querying that id; a duplicate is never created.
 *  - The returned algoId/clientAlgoId are validated (never empty).
 *  - The order is read back and must be NEW and match the requested parameters.
 */
export async function placeAlgoOrder(
  credentials: CredentialsRecord,
  values: AlgoPlacement,
): Promise<PlacedAlgo> {
  const clientAlgoId = newClientAlgoId();
  let raw: Record<string, unknown> | null = null;
  let recovered = false;
  let lastError: unknown;
  for (let attempt = 0; attempt < 3 && !raw; attempt += 1) {
    try {
      raw = await futuresRequest<Record<string, unknown>>(credentials, "POST", "/fapi/v1/algoOrder", {
        algoType: "CONDITIONAL",
        ...values,
        clientAlgoId,
      });
    } catch (error) {
      lastError = error;
      if (classifyFailure(error) !== "TRANSIENT") {
        if (attempt === 0) throw error;
        // A resend after an uncertain attempt may be rejected as a duplicate id because the
        // first request actually succeeded; check before reporting a failure.
        const existing = await futuresRequest<Record<string, unknown>>(credentials, "GET", "/fapi/v1/algoOrder", {
          clientAlgoId,
        }).catch(() => null);
        if (!existing) throw error;
        raw = existing;
        recovered = true;
        break;
      }
      // Outcome unknown: ask Binance about our idempotency key before anything else.
      try {
        raw = await futuresRequest<Record<string, unknown>>(credentials, "GET", "/fapi/v1/algoOrder", {
          clientAlgoId,
        });
        recovered = true;
      } catch (lookupError) {
        if (classifyFailure(lookupError) !== "NOT_FOUND" && classifyFailure(lookupError) !== "TRANSIENT") {
          throw lookupError;
        }
        await sleep(300 * (attempt + 1)); // not placed (or unknown): safe to resend same id
      }
    }
  }
  if (!raw) {
    throw new HttpError(
      502,
      `Binance did not confirm the conditional order; its status remains uncertain. ${
        lastError instanceof HttpError ? lastError.message : ""
      }`.trim(),
    );
  }
  let algoId = validId(raw.algoId);
  if (!algoId) {
    // Accepted without a usable id: resolve it through our own clientAlgoId.
    const found = await queryAlgoOrder(credentials, { clientAlgoId }).catch(() => null);
    algoId = found?.algoId ?? null;
  }
  if (!algoId) throw new HttpError(502, "Binance did not return a valid Algo Order ID for the conditional order.");

  let verified: AlgoOrder | null = null;
  for (let attempt = 0; attempt < 3 && !verified; attempt += 1) {
    try {
      verified = await queryAlgoOrder(credentials, { algoId, clientAlgoId });
    } catch {
      await sleep(250 * (attempt + 1));
    }
  }
  if (!verified) {
    // Last resort: the open-order list.
    const open = await listOpenAlgoOrders(credentials, String(values.symbol)).catch(() => []);
    verified = open.find((item) => item.algoId === algoId) ?? null;
  }
  if (!verified) {
    throw new HttpError(502, "Binance accepted an Algo Order request, but its status could not be verified.");
  }
  if (!verified.clientAlgoId) verified.clientAlgoId = clientAlgoId;
  if (!isActiveAlgo(verified)) {
    throw new HttpError(
      502,
      `Binance Algo Order ${verified.algoId} is ${verified.algoStatus || "not active"}; protection was not confirmed.`,
    );
  }
  const wantedType = String(values.type);
  if (verified.orderType && verified.orderType !== wantedType) {
    throw new HttpError(502, `Binance Algo Order ${verified.algoId} has type ${verified.orderType}, expected ${wantedType}.`);
  }
  if (values.triggerPrice !== undefined && verified.triggerPrice !== null) {
    const wanted = Number(values.triggerPrice);
    if (Math.abs(verified.triggerPrice - wanted) > Math.abs(wanted) * 1e-9 + 1e-12) {
      throw new HttpError(
        502,
        `Binance Algo Order ${verified.algoId} trigger ${verified.triggerPrice} differs from the requested ${wanted}.`,
      );
    }
  }
  return { order: verified, recovered };
}
