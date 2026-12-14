import { syncAccount } from "./account";
import { getSavedCredentials } from "./exchange";
import { isActiveAlgo, listOpenAlgoOrders, queryAlgoOrder, type AlgoOrder } from "./algo";
import { fundingFees } from "./lifecycle";
import { getOrder, isHedgeMode } from "./orders";
import { getOpenManaged, type ManagedPosition } from "./position-store";

/**
 * The one shared position view used by Home, Manual Trading and Open Positions.
 * Binance is the source of truth: protection is only PROTECTED when BOTH tracked algo orders
 * are read back from Binance's open algo list with status NEW. Anything that cannot be
 * verified is UNKNOWN / null, never an assumed success.
 */

type AccountPosition = Awaited<ReturnType<typeof syncAccount>>["positions"][number];

export type LegStatus = "ACTIVE" | "MISSING" | "TRIGGERING" | "TRIGGERED" | "FILLED" | "CANCELED" | "EXPIRED" | "REJECTED" | "UNKNOWN";

export interface ProtectiveLeg {
  price: number | null;
  status: LegStatus;
  algoId: string | null;
  clientAlgoId: string | null;
  mode: string | null;
}

export interface PositionSnapshot extends AccountPosition {
  protectionStatus: "PROTECTED" | "PARTIAL" | "UNPROTECTED" | "UNKNOWN";
  protectionError: string | null;
  protectionCheckedAt: string | null;
  stopLoss: ProtectiveLeg;
  takeProfit: ProtectiveLeg;
  breakEvenStatus: "ACTIVE" | "PENDING" | "OFF" | "FAILED" | "UNKNOWN";
  breakEvenTriggerR: number | null;
  breakEvenTriggerPrice: number | null;
  trailing: {
    status: "ACTIVE" | "PENDING" | "OFF" | "FAILED" | "UNKNOWN";
    enabled: boolean;
    activationPrice: number | null;
    activationR: number | null;
    distancePct: number | null;
    currentStop: number | null;
    extreme: number | null;
    updates: number;
  };
  remainingQuantity: number;
  tracked: boolean;
  realizedPnl: number | null;
  fees: number | null;
  fundingFees: number | null;
  closedAt: null;
  // Back-compatible fields used by older UI code.
  stopLossPrice: number | null;
  stopLossStatus: string;
  stopLossOrderId: string | null;
  breakEven: boolean | null;
  trailingStatus: string;
  trailingActivationPrice: number | null;
  trailingCallbackRate: number | null;
}

const round = (value: number) => Number(value.toFixed(8));

function matchOrder(
  open: AlgoOrder[],
  position: AccountPosition,
  hedge: boolean,
  kind: "STOP_MARKET" | "TAKE_PROFIT_MARKET",
  algoId: string | null,
  clientAlgoId: string | null,
  price: number | null,
): AlgoOrder | null {
  const exit = position.direction === "LONG" ? "SELL" : "BUY";
  const mine = open.filter((order) =>
    order.symbol === position.symbol && order.side === exit && order.orderType === kind &&
    (!hedge || order.positionSide === position.direction || order.positionSide === "BOTH"));
  if (algoId) {
    const tracked = mine.find((order) => order.algoId === algoId);
    if (tracked) return tracked;
  }
  if (clientAlgoId) {
    const tracked = mine.find((order) => order.clientAlgoId === clientAlgoId);
    if (tracked) return tracked;
  }
  if (price !== null) {
    const priced = mine.find((order) => order.triggerPrice !== null && Math.abs(order.triggerPrice - price) <= Math.abs(price) * 1e-9 + 1e-12);
    if (priced) return priced;
  }
  return null;
}

async function missingLegStatus(
  credentials: NonNullable<ReturnType<typeof getSavedCredentials>>,
  position: AccountPosition,
  algoId: string | null,
): Promise<LegStatus> {
  if (!algoId) return "MISSING";
  try {
    const algo = await queryAlgoOrder(credentials, { algoId });
    if (algo.algoStatus === "NEW") return "ACTIVE";
    if (algo.algoStatus === "CANCELED") return "CANCELED";
    if (algo.algoStatus === "EXPIRED") return "EXPIRED";
    if (algo.algoStatus === "REJECTED") return "REJECTED";
    if (["TRIGGERING", "TRIGGERED", "FINISHED"].includes(algo.algoStatus)) {
      if (!algo.actualOrderId) return algo.algoStatus === "TRIGGERING" ? "TRIGGERING" : "TRIGGERED";
      const order = await getOrder(credentials, position.symbol, { orderId: algo.actualOrderId });
      const executed = Number(order.executedQty ?? 0);
      // FILLED only when the exchange confirms an executed quantity.
      if (order.status === "FILLED" && executed > 0) return "FILLED";
      return algo.algoStatus === "FINISHED" ? "TRIGGERED" : "TRIGGERING";
    }
    return "UNKNOWN";
  } catch {
    return "UNKNOWN";
  }
}

function baseSnapshot(position: AccountPosition, managed: ManagedPosition | null): PositionSnapshot {
  const tp = managed?.takeProfit ?? null;
  const sl = managed?.stopLoss ?? null;
  const risk = managed ? Math.abs(managed.entryPrice - managed.initialStopLoss) : 0;
  const trigger = managed && risk > 0 && managed.breakEvenEnabled
    ? position.direction === "LONG" ? managed.entryPrice + risk * managed.breakEvenTriggerR : managed.entryPrice - risk * managed.breakEvenTriggerR
    : null;
  const activation = managed?.trailingActivationPrice ?? (managed && risk > 0 && managed.trailingEnabled
    ? position.direction === "LONG" ? managed.entryPrice + risk * managed.trailingActivationR : managed.entryPrice - risk * managed.trailingActivationR
    : null);
  return {
    ...position,
    protectionStatus: "UNKNOWN",
    protectionError: managed?.protectionError ?? null,
    protectionCheckedAt: managed?.protectionCheckedAt ?? null,
    stopLoss: { price: sl, status: "UNKNOWN", algoId: managed?.slAlgoId ?? null, clientAlgoId: managed?.slClientAlgoId ?? null, mode: managed?.slMode ?? null },
    takeProfit: { price: tp, status: "UNKNOWN", algoId: managed?.tpAlgoId ?? null, clientAlgoId: managed?.tpClientAlgoId ?? null, mode: managed?.tpMode ?? null },
    breakEvenStatus: managed ? managed.breakEvenStatus : "UNKNOWN",
    breakEvenTriggerR: managed?.breakEvenTriggerR ?? null,
    breakEvenTriggerPrice: trigger === null ? null : round(trigger),
    trailing: {
      status: managed ? managed.trailingStatus : "UNKNOWN",
      enabled: managed?.trailingEnabled ?? false,
      activationPrice: activation === null || activation === undefined ? null : round(activation),
      activationR: managed?.trailingActivationR ?? null,
      distancePct: managed?.trailingDistancePct ?? null,
      currentStop: managed?.trailingStop ?? null,
      extreme: managed?.trailingExtreme ?? null,
      updates: managed?.trailingUpdates ?? 0,
    },
    remainingQuantity: position.quantity,
    tracked: Boolean(managed),
    realizedPnl: managed?.realizedPnl ?? null,
    fees: managed?.entryCommission ?? null,
    fundingFees: managed?.fundingFee ?? null,
    closedAt: null,
    stopLossPrice: null,
    stopLossStatus: "UNKNOWN",
    stopLossOrderId: null,
    breakEven: null,
    trailingStatus: "UNKNOWN",
    trailingActivationPrice: null,
    trailingCallbackRate: null,
  };
}

function finish(snapshot: PositionSnapshot): PositionSnapshot {
  snapshot.stopLossPrice = snapshot.stopLoss.price;
  snapshot.stopLossStatus = snapshot.stopLoss.status;
  snapshot.stopLossOrderId = snapshot.stopLoss.algoId;
  snapshot.breakEven = snapshot.breakEvenStatus === "UNKNOWN" ? null : snapshot.breakEvenStatus === "ACTIVE";
  snapshot.trailingStatus = snapshot.trailing.status;
  snapshot.trailingActivationPrice = snapshot.trailing.activationPrice;
  snapshot.trailingCallbackRate = snapshot.trailing.distancePct;
  return snapshot;
}

export async function listPositionSnapshots(
  positions: AccountPosition[],
): Promise<PositionSnapshot[]> {
  const credentials = getSavedCredentials();
  const snapshots = positions.map((position) =>
    baseSnapshot(position, getOpenManaged(position.symbol, position.direction)));
  if (!credentials || !positions.length) return snapshots.map(finish);

  let open: AlgoOrder[];
  let hedge: boolean;
  try {
    [open, hedge] = await Promise.all([listOpenAlgoOrders(credentials), isHedgeMode(credentials)]);
  } catch {
    // Binance could not be read: everything stays UNKNOWN rather than guessed.
    return snapshots.map(finish);
  }

  return Promise.all(snapshots.map(async (snapshot) => {
    const managed = getOpenManaged(snapshot.symbol, snapshot.direction);
    const stopMatch = matchOrder(open, snapshot, hedge, "STOP_MARKET", managed?.slAlgoId ?? null, managed?.slClientAlgoId ?? null, managed?.stopLoss ?? null);
    const targetMatch = matchOrder(open, snapshot, hedge, "TAKE_PROFIT_MARKET", managed?.tpAlgoId ?? null, managed?.tpClientAlgoId ?? null, managed?.takeProfit ?? null);

    const leg = async (match: AlgoOrder | null, current: ProtectiveLeg, algoId: string | null): Promise<ProtectiveLeg> => {
      if (match) {
        return {
          price: match.triggerPrice ?? current.price,
          status: isActiveAlgo(match) ? "ACTIVE" : (match.algoStatus as LegStatus),
          algoId: match.algoId,
          clientAlgoId: match.clientAlgoId || current.clientAlgoId,
          mode: match.closePosition ? "CLOSE_POSITION" : "QUANTITY",
        };
      }
      return { ...current, status: await missingLegStatus(credentials, snapshot, algoId) };
    };
    snapshot.stopLoss = await leg(stopMatch, snapshot.stopLoss, managed?.slAlgoId ?? null);
    snapshot.takeProfit = await leg(targetMatch, snapshot.takeProfit, managed?.tpAlgoId ?? null);

    const slOn = snapshot.stopLoss.status === "ACTIVE";
    const tpOn = snapshot.takeProfit.status === "ACTIVE";
    const unknown = snapshot.stopLoss.status === "UNKNOWN" || snapshot.takeProfit.status === "UNKNOWN";
    snapshot.protectionStatus = slOn && tpOn ? "PROTECTED"
      : unknown ? "UNKNOWN"
      : slOn || tpOn ? "PARTIAL"
      : "UNPROTECTED";

    if (managed) {
      const funding = await fundingFees(credentials, snapshot.symbol, managed.openedAt).catch(() => null);
      snapshot.fundingFees = funding;
    }
    return finish(snapshot);
  }));
}
