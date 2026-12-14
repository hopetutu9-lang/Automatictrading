import { all, first, getDatabase, persistDatabase, run } from "./database";
import { config } from "./env";
import { futuresRequest, getSavedCredentials, marketTickers } from "./exchange";
import type { BotSettings, EnvironmentName } from "./types";

interface RawBalance {
  asset: string;
  walletBalance: string;
  availableBalance: string;
}

interface RawAccountPosition {
  symbol: string;
  positionSide?: string;
  isolated?: boolean;
  initialMargin?: string;
  positionInitialMargin?: string;
  maintMargin?: string;
}

interface RawAccount {
  assets: RawBalance[];
  positions?: RawAccountPosition[];
  totalWalletBalance: string;
  availableBalance: string;
  totalUnrealizedProfit: string;
}

interface RawPosition {
  symbol: string;
  positionAmt: string;
  entryPrice: string;
  markPrice: string;
  unRealizedProfit: string;
  leverage: string;
  isolated?: boolean;
  marginType?: string;
  breakEvenPrice?: string;
  positionSide?: string;
  notional?: string;
  initialMargin?: string;
  positionInitialMargin?: string;
  maintMargin?: string;
  liquidationPrice?: string;
}

export function readSettings(): BotSettings {
  const row = first<{ settings_json: string }>(
    "SELECT settings_json FROM bot_settings WHERE id = 1",
  );
  if (!row) throw new Error("Bot settings have not been initialized.");
  const saved = JSON.parse(row.settings_json) as Record<string, unknown>;
  delete saved.fvgFilter;
  delete saved.minConfidence;
  delete saved.minRiskReward;
  delete saved.trailingActivation; // legacy TP1/TP2 trigger; replaced by trailingActivationR
  return {
    environment: config.defaultEnvironment,
    botStatus: "stopped",
    autoTrading: false,
    liveTradingEnabled: false,
    directionTimeframe: "4h",
    confirmationTimeframe: "1h",
    setupTimeframe: "15m",
    riskPerTradePct: 0.5,
    dailyLossLimitPct: 3,
    maxPositions: 3,
    leverage: 3,
    marginMode: "ISOLATED",
    takeProfitRR: 2,
    breakEvenEnabled: true,
    breakEvenTriggerR: 1,
    trailingStopEnabled: false,
    trailingActivationR: 1.5,
    trailingStopDistancePct: 0.5,
    symbols: ["BTCUSDT", "ETHUSDT"],
    structureFilter: true,
    orderBlockFilter: true,
    liquiditySweepFilter: true,
    updatedAt: new Date().toISOString(),
    ...saved,
  } as BotSettings;
}

export function writeSettings(settings: BotSettings): BotSettings {
  const updatedAt = new Date().toISOString();
  const next = { ...settings, updatedAt };
  run(
    "UPDATE bot_settings SET settings_json = ?, updated_at = ? WHERE id = 1",
    [JSON.stringify(next), updatedAt],
  );
  return next;
}

export function connectionStatus(): {
  connected: boolean;
  environment: EnvironmentName;
  message: string;
  validatedAt: string | null;
} {
  const row = first<{
    environment: EnvironmentName;
    validated_at: string;
  }>(
    "SELECT environment, validated_at FROM encrypted_api_credentials WHERE id = 1",
  );
  const settings = readSettings();
  return row
    ? {
        connected: true,
        environment: row.environment,
        message: `Connected to Binance ${row.environment === "testnet" ? "Futures Testnet" : "USDT-M Futures"}.`,
        validatedAt: row.validated_at,
      }
    : {
        connected: false,
        environment: settings.environment,
        message: "Binance API is not connected.",
        validatedAt: null,
      };
}

export async function syncAccount(): Promise<{
  connected: boolean;
  environment: EnvironmentName;
  walletBalance: number | null;
  availableMargin: number | null;
  unrealizedPnl: number | null;
  balances: Array<{ asset: string; walletBalance: number; availableBalance: number }>;
  positions: Array<{
    symbol: string;
    direction: "LONG" | "SHORT";
    quantity: number;
    entryPrice: number;
    markPrice: number;
    unrealizedPnl: number;
    leverage: number;
    marginMode: string;
    notional: number | null;
    initialMargin: number | null;
    maintenanceMargin: number | null;
    liquidationPrice: number | null;
    positionSide: string;
    breakEvenPrice: number | null;
    origin: "manual" | "automatic" | "unknown";
    initialQuantity: number | null;
    openedAt: string | null;
    entryOrderId: string | null;
  }>;
  updatedAt: string | null;
}> {
  const connection = connectionStatus();
  const empty = {
    connected: false,
    environment: connection.environment,
    walletBalance: null,
    availableMargin: null,
    unrealizedPnl: null,
    balances: [],
    positions: [],
    updatedAt: null,
  };
  const credentials = getSavedCredentials();
  if (!credentials) {
    storePositions([]);
    return empty;
  }

  const [account, exchangePositions] = await Promise.all([
    futuresRequest<RawAccount>(credentials, "GET", "/fapi/v2/account"),
    futuresRequest<RawPosition[]>(credentials, "GET", "/fapi/v2/positionRisk"),
  ]);
  const positions = exchangePositions
    .filter((position) => Number(position.positionAmt) !== 0)
    .map((position) => {
      const signedAmount = Number(position.positionAmt);
      const direction = position.positionSide === "LONG" || position.positionSide === "SHORT"
        ? position.positionSide
        : signedAmount > 0 ? "LONG" as const : "SHORT" as const;
      const detail = (account.positions ?? []).find((item) =>
        item.symbol === position.symbol &&
        (item.positionSide ?? "BOTH") === (position.positionSide ?? "BOTH"),
      );
      const positive = (value: unknown): number | null => {
        const parsed = Number(value);
        return value !== undefined && value !== null && value !== "" && Number.isFinite(parsed) && parsed > 0
          ? parsed
          : null;
      };
      // positionRisk reports the margin type as "isolated"/"cross"; the account endpoint
      // reports an `isolated` boolean. Either is exchange data; otherwise UNKNOWN.
      const marginMode = typeof position.marginType === "string"
        ? position.marginType.toLowerCase() === "isolated" ? "ISOLATED" : "CROSSED"
        : typeof position.isolated === "boolean"
          ? position.isolated ? "ISOLATED" : "CROSSED"
          : typeof detail?.isolated === "boolean"
            ? detail.isolated ? "ISOLATED" : "CROSSED"
            : "UNKNOWN";
      const managed = first<{
        origin: string;
        initial_quantity: number;
        opened_at: string;
        entry_order_id: string | null;
      }>(
        "SELECT origin,initial_quantity,opened_at,entry_order_id FROM managed_positions WHERE symbol = ? AND direction = ? AND status = 'open' ORDER BY id DESC LIMIT 1",
        [position.symbol, direction],
      );
      return {
        symbol: position.symbol,
        direction,
        quantity: Math.abs(signedAmount),
        entryPrice: Number(position.entryPrice),
        markPrice: Number(position.markPrice),
        unrealizedPnl: Number(position.unRealizedProfit),
        leverage: Number(position.leverage ?? 0) || 0,
        marginMode,
        notional: Number.isFinite(Number(position.notional)) && Number(position.notional) !== 0
          ? Math.abs(Number(position.notional))
          : null,
        initialMargin: positive(detail?.positionInitialMargin) ?? positive(detail?.initialMargin) ??
          positive(position.positionInitialMargin) ?? positive(position.initialMargin),
        maintenanceMargin: positive(detail?.maintMargin) ?? positive(position.maintMargin),
        liquidationPrice: positive(position.liquidationPrice),
        positionSide: position.positionSide ?? "BOTH",
        breakEvenPrice: positive(position.breakEvenPrice),
        origin: (managed?.origin === "manual" || managed?.origin === "automatic" ? managed.origin : "unknown") as "manual" | "automatic" | "unknown",
        initialQuantity: managed ? Number(managed.initial_quantity) : null,
        openedAt: managed?.opened_at ?? null,
        entryOrderId: managed?.entry_order_id ?? null,
      };
    });
  storePositions(positions);
  return {
    connected: true,
    environment: credentials.environment,
    walletBalance: Number(account.totalWalletBalance),
    availableMargin: Number(account.availableBalance),
    unrealizedPnl: Number(account.totalUnrealizedProfit),
    balances: account.assets
      .filter((item) => Number(item.walletBalance) !== 0 || item.asset === "USDT")
      .map((item) => ({
        asset: item.asset,
        walletBalance: Number(item.walletBalance),
        availableBalance: Number(item.availableBalance),
      })),
    positions,
    updatedAt: new Date().toISOString(),
  };
}

function storePositions(
  positions: Awaited<ReturnType<typeof syncAccount>>["positions"],
): void {
  const db = getDatabase();
  const updatedAt = new Date().toISOString();
  db.run("BEGIN");
  try {
    db.run("DELETE FROM positions");
    for (const position of positions) {
      db.run(
        `INSERT INTO positions
          (symbol,direction,quantity,entry_price,mark_price,unrealized_pnl,leverage,margin_mode,updated_at)
          VALUES (?,?,?,?,?,?,?,?,?)`,
        [
          position.symbol,
          position.direction,
          position.quantity,
          position.entryPrice,
          position.markPrice,
          position.unrealizedPnl,
          position.leverage,
          position.marginMode,
          updatedAt,
        ],
      );
    }
    db.run("COMMIT");
    persistDatabase();
  } catch (error) {
    db.run("ROLLBACK");
    throw error;
  }
}

export async function dashboardData() {
  const [account, tickers] = await Promise.all([
    syncAccount(),
    marketTickers(readSettings().environment).catch(() => []),
  ]);
  const trades = all<{
    id: number;
    symbol: string;
    direction: "LONG" | "SHORT";
    status: "open" | "closed" | "rejected";
    entry: number;
    exit: number | null;
    quantity: number;
    leverage: number;
    pnl: number;
    created_at: string;
  }>("SELECT * FROM trade_history ORDER BY id DESC LIMIT 6");
  const signals = all<{
    id: number;
    symbol: string;
    direction: "LONG" | "SHORT";
    status: "accepted" | "rejected" | "open" | "closed";
    entry: number;
    stop_loss: number;
    take_profit: number | null;
    timeframe: string;
    confirmations_json: string;
    reasons_json: string;
    created_at: string;
  }>("SELECT * FROM signals ORDER BY id DESC LIMIT 6");
  const closed = all<{ pnl: number }>(
    "SELECT pnl FROM trade_history WHERE status = 'closed'",
  );
  const realizedPnl = closed.reduce((sum, trade) => sum + Number(trade.pnl), 0);
  const today = new Date().toISOString().slice(0, 10);
  const dailyPnl = all<{ pnl: number }>(
    "SELECT pnl FROM trade_history WHERE status = 'closed' AND substr(closed_at,1,10) = ?",
    [today],
  ).reduce((sum, trade) => sum + Number(trade.pnl), 0);
  const wins = closed.filter((trade) => Number(trade.pnl) > 0).length;
  const settings = readSettings();
  return {
    bot: {
      status: settings.botStatus,
      autoTrading: settings.autoTrading,
      environment: settings.environment,
      liveTradingEnabled: settings.liveTradingEnabled,
      entriesHalted: settings.botStatus === "emergency",
    },
    account,
    metrics: {
      realizedPnl,
      unrealizedPnl: account.unrealizedPnl ?? 0,
      dailyPnl,
      winRate: closed.length ? (wins / closed.length) * 100 : 0,
      totalTrades: closed.length,
      connected: account.connected,
    },
    recentSignals: signals.map(mapSignal),
    recentTrades: trades.map(mapTrade),
    marketSummary: tickers.slice(0, 10),
    updatedAt: new Date().toISOString(),
  };
}

export function mapSignal(row: Record<string, unknown>) {
  return {
    id: Number(row.id),
    symbol: String(row.symbol),
    direction: String(row.direction) as "LONG" | "SHORT",
    status: String(row.status) as "accepted" | "rejected" | "open" | "closed",
    entry: Number(row.entry),
    stopLoss: Number(row.stop_loss),
    takeProfit: row.take_profit === null || row.take_profit === undefined ? null : Number(row.take_profit),
    timeframe: String(row.timeframe),
    confirmations: JSON.parse(String(row.confirmations_json)) as string[],
    reasons: JSON.parse(String(row.reasons_json)) as string[],
    createdAt: String(row.created_at),
  };
}

export function mapTrade(row: Record<string, unknown>) {
  return {
    id: Number(row.id),
    symbol: String(row.symbol),
    direction: String(row.direction) as "LONG" | "SHORT",
    status: String(row.status) as "open" | "closed" | "rejected",
    entry: Number(row.entry),
    exit: row.exit === null ? null : Number(row.exit),
    quantity: Number(row.quantity),
    leverage: Number(row.leverage),
    pnl: Number(row.pnl),
    createdAt: String(row.created_at),
    closedAt: row.closed_at ? String(row.closed_at) : null,
    closeReason: row.close_reason ? String(row.close_reason) : null,
    fees: row.fees === null || row.fees === undefined ? null : Number(row.fees),
    origin: row.origin === "manual" || row.origin === "automatic" ? String(row.origin) : "unknown",
  };
}

export function getEnvironmentSetting(): EnvironmentName {
  return readSettings().environment ?? config.defaultEnvironment;
}
