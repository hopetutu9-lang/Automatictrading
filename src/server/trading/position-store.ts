import { AsyncLocalStorage } from "node:async_hooks";
import { all, first, getDatabase, insertId, run } from "./database";

export type Direction = "LONG" | "SHORT";
export type ManagedStatus = "pending_entry" | "open" | "closed" | "cancelled";
export type StepStatus = "OFF" | "PENDING" | "ACTIVE" | "FAILED";
export type ProtectionState = "PENDING" | "PROTECTED" | "PARTIAL" | "UNPROTECTED" | "FAILED" | "UNKNOWN";
export type ProtectiveMode = "CLOSE_POSITION" | "QUANTITY";

export interface ManagedPosition {
  id: number;
  symbol: string;
  direction: Direction;
  positionMode: "ONE_WAY" | "HEDGE";
  origin: "manual" | "automatic" | "unknown";
  status: ManagedStatus;
  tradeId: number | null;
  entryOrderId: string | null;
  entryClientOrderId: string | null;
  entryPrice: number;
  initialQuantity: number;
  quantity: number;
  leverage: number;
  initialStopLoss: number;
  stopLoss: number;
  takeProfit: number | null;
  slAlgoId: string | null;
  slClientAlgoId: string | null;
  slMode: ProtectiveMode | null;
  slStatus: string | null;
  tpAlgoId: string | null;
  tpClientAlgoId: string | null;
  tpMode: ProtectiveMode | null;
  tpStatus: string | null;
  protectionState: ProtectionState;
  protectionError: string | null;
  protectionCheckedAt: string | null;
  protectionFailCount: number;
  breakEvenEnabled: boolean;
  breakEvenTriggerR: number;
  breakEvenStatus: StepStatus;
  breakEvenAt: string | null;
  trailingEnabled: boolean;
  trailingActivationR: number;
  trailingActivationPrice: number | null;
  trailingDistancePct: number;
  trailingStatus: StepStatus;
  trailingExtreme: number | null;
  trailingStop: number | null;
  trailingUpdatedAt: string | null;
  trailingUpdates: number;
  closeIntent: string | null;
  exitOrderIds: string[];
  exitPrice: number | null;
  closeReason: string | null;
  realizedPnl: number | null;
  commission: number | null;
  fundingFee: number | null;
  entryCommission: number | null;
  openedAt: string;
  closedAt: string | null;
  updatedAt: string;
}

type Patch = Partial<Omit<ManagedPosition, "id">>;

const COLUMNS: Record<keyof Omit<ManagedPosition, "id">, string> = {
  symbol: "symbol", direction: "direction", positionMode: "position_mode", origin: "origin",
  status: "status", tradeId: "trade_id", entryOrderId: "entry_order_id",
  entryClientOrderId: "entry_client_order_id", entryPrice: "entry_price",
  initialQuantity: "initial_quantity", quantity: "quantity", leverage: "leverage",
  initialStopLoss: "initial_stop_loss", stopLoss: "stop_loss", takeProfit: "take_profit",
  slAlgoId: "sl_algo_id", slClientAlgoId: "sl_client_algo_id", slMode: "sl_mode", slStatus: "sl_status",
  tpAlgoId: "tp_algo_id", tpClientAlgoId: "tp_client_algo_id", tpMode: "tp_mode", tpStatus: "tp_status",
  protectionState: "protection_state", protectionError: "protection_error",
  protectionCheckedAt: "protection_checked_at", protectionFailCount: "protection_fail_count",
  breakEvenEnabled: "break_even_enabled", breakEvenTriggerR: "break_even_trigger_r",
  breakEvenStatus: "break_even_status", breakEvenAt: "break_even_at",
  trailingEnabled: "trailing_enabled", trailingActivationR: "trailing_activation_r",
  trailingActivationPrice: "trailing_activation_price", trailingDistancePct: "trailing_distance_pct",
  trailingStatus: "trailing_status", trailingExtreme: "trailing_extreme", trailingStop: "trailing_stop",
  trailingUpdatedAt: "trailing_updated_at", trailingUpdates: "trailing_updates",
  closeIntent: "close_intent", exitOrderIds: "exit_order_ids_json", exitPrice: "exit_price",
  closeReason: "close_reason", realizedPnl: "realized_pnl", commission: "commission",
  fundingFee: "funding_fee", entryCommission: "entry_commission", openedAt: "opened_at",
  closedAt: "closed_at", updatedAt: "updated_at",
};

const nullable = (value: unknown): number | null =>
  value === null || value === undefined ? null : Number(value);
const text = (value: unknown): string | null =>
  value === null || value === undefined ? null : String(value);

function mapRow(row: Record<string, unknown>): ManagedPosition {
  let exitOrderIds: string[] = [];
  try {
    const parsed = JSON.parse(String(row.exit_order_ids_json ?? "[]")) as unknown;
    if (Array.isArray(parsed)) exitOrderIds = parsed.map(String);
  } catch {
    exitOrderIds = [];
  }
  return {
    id: Number(row.id),
    symbol: String(row.symbol),
    direction: String(row.direction) as Direction,
    positionMode: row.position_mode === "HEDGE" ? "HEDGE" : "ONE_WAY",
    origin: row.origin === "manual" || row.origin === "automatic" ? row.origin : "unknown",
    status: String(row.status) as ManagedStatus,
    tradeId: nullable(row.trade_id),
    entryOrderId: text(row.entry_order_id),
    entryClientOrderId: text(row.entry_client_order_id),
    entryPrice: Number(row.entry_price),
    initialQuantity: Number(row.initial_quantity),
    quantity: Number(row.quantity),
    leverage: Number(row.leverage),
    initialStopLoss: Number(row.initial_stop_loss),
    stopLoss: Number(row.stop_loss),
    takeProfit: nullable(row.take_profit),
    slAlgoId: text(row.sl_algo_id),
    slClientAlgoId: text(row.sl_client_algo_id),
    slMode: (text(row.sl_mode) as ProtectiveMode | null),
    slStatus: text(row.sl_status),
    tpAlgoId: text(row.tp_algo_id),
    tpClientAlgoId: text(row.tp_client_algo_id),
    tpMode: (text(row.tp_mode) as ProtectiveMode | null),
    tpStatus: text(row.tp_status),
    protectionState: String(row.protection_state ?? "PENDING") as ProtectionState,
    protectionError: text(row.protection_error),
    protectionCheckedAt: text(row.protection_checked_at),
    protectionFailCount: Number(row.protection_fail_count ?? 0),
    breakEvenEnabled: Boolean(row.break_even_enabled),
    breakEvenTriggerR: Number(row.break_even_trigger_r),
    breakEvenStatus: String(row.break_even_status ?? "PENDING") as StepStatus,
    breakEvenAt: text(row.break_even_at),
    trailingEnabled: Boolean(row.trailing_enabled),
    trailingActivationR: Number(row.trailing_activation_r),
    trailingActivationPrice: nullable(row.trailing_activation_price),
    trailingDistancePct: Number(row.trailing_distance_pct),
    trailingStatus: String(row.trailing_status ?? "OFF") as StepStatus,
    trailingExtreme: nullable(row.trailing_extreme),
    trailingStop: nullable(row.trailing_stop),
    trailingUpdatedAt: text(row.trailing_updated_at),
    trailingUpdates: Number(row.trailing_updates ?? 0),
    closeIntent: text(row.close_intent),
    exitOrderIds,
    exitPrice: nullable(row.exit_price),
    closeReason: text(row.close_reason),
    realizedPnl: nullable(row.realized_pnl),
    commission: nullable(row.commission),
    fundingFee: nullable(row.funding_fee),
    entryCommission: nullable(row.entry_commission),
    openedAt: String(row.opened_at),
    closedAt: text(row.closed_at),
    updatedAt: String(row.updated_at),
  };
}

function encode(key: keyof Omit<ManagedPosition, "id">, value: unknown): string | number | null {
  if (value === undefined || value === null) return null;
  if (key === "exitOrderIds") return JSON.stringify(value);
  if (typeof value === "boolean") return value ? 1 : 0;
  return value as string | number;
}

export type NewManagedPosition = Pick<
  ManagedPosition,
  "symbol" | "direction" | "positionMode" | "origin" | "entryPrice" | "initialQuantity" | "quantity" |
  "leverage" | "initialStopLoss" | "stopLoss" | "takeProfit"
> & Patch;

export function createManagedPosition(input: NewManagedPosition): ManagedPosition {
  const now = new Date().toISOString();
  const values: Patch = {
    status: "open",
    openedAt: now,
    updatedAt: now,
    ...input,
  };
  const keys = Object.keys(values) as Array<keyof Omit<ManagedPosition, "id">>;
  run(
    `INSERT INTO managed_positions (${keys.map((key) => COLUMNS[key]).join(",")}) VALUES (${keys.map(() => "?").join(",")})`,
    keys.map((key) => encode(key, values[key])),
  );
  return getManagedById(insertId())!;
}

export function updateManagedPosition(id: number, patch: Patch): void {
  const keys = (Object.keys(patch) as Array<keyof Omit<ManagedPosition, "id">>)
    .filter((key) => patch[key] !== undefined || key in patch);
  if (!keys.length) return;
  run(
    `UPDATE managed_positions SET ${keys.map((key) => `${COLUMNS[key]} = ?`).join(",")},updated_at = ? WHERE id = ?`,
    [...keys.map((key) => encode(key, patch[key])), new Date().toISOString(), id],
  );
}

export function getManagedById(id: number): ManagedPosition | null {
  const row = first<Record<string, unknown>>("SELECT * FROM managed_positions WHERE id = ?", [id]);
  return row ? mapRow(row) : null;
}

export function getOpenManaged(symbol: string, direction: Direction): ManagedPosition | null {
  const row = first<Record<string, unknown>>(
    "SELECT * FROM managed_positions WHERE symbol = ? AND direction = ? AND status = 'open' ORDER BY id DESC LIMIT 1",
    [symbol, direction],
  );
  return row ? mapRow(row) : null;
}

export function listManaged(statuses: ManagedStatus[]): ManagedPosition[] {
  return all<Record<string, unknown>>(
    `SELECT * FROM managed_positions WHERE status IN (${statuses.map(() => "?").join(",")}) ORDER BY id ASC`,
    statuses,
  ).map(mapRow);
}

export function listRecentClosed(limit = 20): ManagedPosition[] {
  return all<Record<string, unknown>>(
    "SELECT * FROM managed_positions WHERE status = 'closed' ORDER BY id DESC LIMIT ?",
    [limit],
  ).map(mapRow);
}

// ---- Per-position serialisation -------------------------------------------------------


const queues = new WeakMap<object, Map<string, Promise<unknown>>>();

/**
 * Runs `operation` after any earlier operation on the same position finished. BE, trailing,
 * protection repair, closing and manual edits therefore never interleave for one position.
 */
// Keys held by the current async call chain, so nested operations on the same position
// (e.g. protection failure -> emergency close) re-enter instead of deadlocking.
const heldKeys = new AsyncLocalStorage<Set<string>>();

export function withPositionKey<T>(key: string, operation: () => Promise<T>): Promise<T> {
  const held = heldKeys.getStore();
  if (held?.has(key)) return operation();
  const database = getDatabase();
  const map = queues.get(database) ?? new Map<string, Promise<unknown>>();
  queues.set(database, map);
  const previous = map.get(key) ?? Promise.resolve();
  const run = previous.catch(() => undefined).then(() =>
    heldKeys.run(new Set([...(held ?? []), key]), operation));
  const tail = run.catch(() => undefined);
  map.set(key, tail);
  void tail.then(() => {
    if (map.get(key) === tail) map.delete(key);
  });
  return run;
}

export const positionKey = (symbol: string, direction: Direction) => `${symbol}:${direction}`;
