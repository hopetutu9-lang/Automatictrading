import { createRequire } from "node:module";
import path from "node:path";
import { AsyncLocalStorage } from "node:async_hooks";
import { chmodSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import initSqlJs, { type Database as SqlDatabase, type SqlJsStatic, type SqlValue } from "sql.js";
import { config } from "./env";

const require = createRequire(import.meta.url);
const databaseFile = path.join(config.dataDir, "trading.db");
let database: SqlDatabase;
let sqlModule: SqlJsStatic;
let legacyOwnerId = 1;
const scopedDatabase = new AsyncLocalStorage<SqlDatabase>();
const databaseFiles = new WeakMap<SqlDatabase, string>();
const tenantDatabases = new Map<number, SqlDatabase>();

const schema = `
  PRAGMA foreign_keys = ON;
  CREATE TABLE IF NOT EXISTS users (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    email TEXT NOT NULL UNIQUE COLLATE NOCASE,
    password_hash TEXT NOT NULL,
    role TEXT NOT NULL CHECK(role IN ('admin','operator','viewer')),
    active INTEGER NOT NULL DEFAULT 1,
    token_version INTEGER NOT NULL DEFAULT 0,
    created_at TEXT NOT NULL
  );
  CREATE TABLE IF NOT EXISTS admins (
    user_id INTEGER PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
    created_at TEXT NOT NULL
  );
  CREATE TABLE IF NOT EXISTS permissions (
    role TEXT NOT NULL,
    permission TEXT NOT NULL,
    PRIMARY KEY(role, permission)
  );
  CREATE TABLE IF NOT EXISTS user_permissions (
    user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    permission TEXT NOT NULL,
    PRIMARY KEY(user_id, permission)
  );
  CREATE TABLE IF NOT EXISTS encrypted_api_credentials (
    id INTEGER PRIMARY KEY CHECK(id = 1),
    api_key_ciphertext TEXT NOT NULL,
    api_secret_ciphertext TEXT NOT NULL,
    environment TEXT NOT NULL CHECK(environment IN ('testnet','real')),
    validated_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  );
  CREATE TABLE IF NOT EXISTS bot_settings (
    id INTEGER PRIMARY KEY CHECK(id = 1),
    settings_json TEXT NOT NULL,
    updated_at TEXT NOT NULL
  );
  CREATE TABLE IF NOT EXISTS signals (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    symbol TEXT NOT NULL,
    direction TEXT NOT NULL,
    status TEXT NOT NULL,
    entry REAL NOT NULL,
    stop_loss REAL NOT NULL,
    take_profit REAL,
    timeframe TEXT NOT NULL,
    confirmations_json TEXT NOT NULL,
    reasons_json TEXT NOT NULL,
    created_at TEXT NOT NULL,
    dedupe_key TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS signals_created_at_idx ON signals(created_at DESC);
  CREATE INDEX IF NOT EXISTS signals_dedupe_idx ON signals(dedupe_key, created_at);
  CREATE TABLE IF NOT EXISTS orders (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    symbol TEXT NOT NULL,
    exchange_order_id TEXT,
    side TEXT NOT NULL,
    type TEXT NOT NULL,
    status TEXT NOT NULL,
    quantity REAL NOT NULL,
    price REAL NOT NULL DEFAULT 0,
    payload_json TEXT,
    updated_at TEXT NOT NULL
  );
  CREATE TABLE IF NOT EXISTS managed_positions (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    symbol TEXT NOT NULL,
    direction TEXT NOT NULL CHECK(direction IN ('LONG','SHORT')),
    position_mode TEXT NOT NULL DEFAULT 'ONE_WAY',
    origin TEXT NOT NULL DEFAULT 'unknown',
    status TEXT NOT NULL DEFAULT 'open' CHECK(status IN ('pending_entry','open','closed','cancelled')),
    trade_id INTEGER,
    entry_order_id TEXT,
    entry_client_order_id TEXT,
    entry_price REAL NOT NULL DEFAULT 0,
    initial_quantity REAL NOT NULL DEFAULT 0,
    quantity REAL NOT NULL DEFAULT 0,
    leverage INTEGER NOT NULL DEFAULT 1,
    initial_stop_loss REAL NOT NULL,
    stop_loss REAL NOT NULL,
    take_profit REAL,
    sl_algo_id TEXT,
    sl_client_algo_id TEXT,
    sl_mode TEXT,
    sl_status TEXT,
    tp_algo_id TEXT,
    tp_client_algo_id TEXT,
    tp_mode TEXT,
    tp_status TEXT,
    protection_state TEXT NOT NULL DEFAULT 'PENDING',
    protection_error TEXT,
    protection_checked_at TEXT,
    protection_fail_count INTEGER NOT NULL DEFAULT 0,
    break_even_enabled INTEGER NOT NULL DEFAULT 1,
    break_even_trigger_r REAL NOT NULL DEFAULT 1,
    break_even_status TEXT NOT NULL DEFAULT 'PENDING',
    break_even_at TEXT,
    trailing_enabled INTEGER NOT NULL DEFAULT 0,
    trailing_activation_r REAL NOT NULL DEFAULT 1.5,
    trailing_activation_price REAL,
    trailing_distance_pct REAL NOT NULL DEFAULT 0.5,
    trailing_status TEXT NOT NULL DEFAULT 'OFF',
    trailing_extreme REAL,
    trailing_stop REAL,
    trailing_updated_at TEXT,
    trailing_updates INTEGER NOT NULL DEFAULT 0,
    close_intent TEXT,
    exit_order_ids_json TEXT NOT NULL DEFAULT '[]',
    exit_price REAL,
    close_reason TEXT,
    realized_pnl REAL,
    commission REAL,
    funding_fee REAL,
    entry_commission REAL,
    opened_at TEXT NOT NULL,
    closed_at TEXT,
    updated_at TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS managed_positions_status_idx ON managed_positions(status, symbol, direction);
  CREATE TABLE IF NOT EXISTS notifications (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    type TEXT NOT NULL,
    level TEXT NOT NULL,
    title TEXT NOT NULL,
    message TEXT NOT NULL,
    symbol TEXT,
    direction TEXT,
    entry REAL,
    exit REAL,
    quantity REAL,
    reason TEXT,
    pnl REAL,
    dedupe_key TEXT NOT NULL UNIQUE,
    created_at TEXT NOT NULL,
    read_at TEXT
  );
  CREATE INDEX IF NOT EXISTS notifications_created_idx ON notifications(id DESC);
  CREATE TABLE IF NOT EXISTS positions (
    symbol TEXT NOT NULL,
    direction TEXT NOT NULL,
    quantity REAL NOT NULL,
    entry_price REAL NOT NULL,
    mark_price REAL NOT NULL,
    unrealized_pnl REAL NOT NULL,
    leverage INTEGER NOT NULL,
    margin_mode TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    PRIMARY KEY(symbol,direction)
  );
  CREATE TABLE IF NOT EXISTS trade_history (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    symbol TEXT NOT NULL,
    direction TEXT NOT NULL,
    status TEXT NOT NULL,
    entry REAL NOT NULL,
    exit REAL,
    quantity REAL NOT NULL,
    leverage INTEGER NOT NULL,
    pnl REAL NOT NULL DEFAULT 0,
    exchange_order_id TEXT,
    origin TEXT NOT NULL DEFAULT 'unknown',
    created_at TEXT NOT NULL,
    closed_at TEXT
  );
  CREATE INDEX IF NOT EXISTS trades_created_at_idx ON trade_history(created_at DESC);
  CREATE TABLE IF NOT EXISTS performance (
    day TEXT PRIMARY KEY,
    realized_pnl REAL NOT NULL DEFAULT 0,
    trade_count INTEGER NOT NULL DEFAULT 0,
    wins INTEGER NOT NULL DEFAULT 0,
    updated_at TEXT NOT NULL
  );
  CREATE TABLE IF NOT EXISTS logs (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    level TEXT NOT NULL CHECK(level IN ('info','warning','error','trade')),
    message TEXT NOT NULL,
    created_at TEXT NOT NULL
  );
  PRAGMA user_version = 6;
`;

export async function initializeDatabase(): Promise<void> {
  mkdirSync(config.dataDir, { recursive: true, mode: 0o700 });
  sqlModule = await initSqlJs({
    locateFile: (file) => require.resolve(`sql.js/dist/${file}`),
  });
  const existing = readFileSyncIfPresent(databaseFile);
  database = existing ? new sqlModule.Database(existing) : new sqlModule.Database();
  databaseFiles.set(database, databaseFile);
  database.exec(schema);
  migrateUserProfile(database);
  migratePositions(database);
  migrateSignals(database);
  migrateTradeOrigin(database);
  migrateTradeColumns(database);
  migrateLegacyProtection(database);
  seedPermissions();
  ensureSettings(database);
  persistDatabase();
}

function ensureSettings(db: SqlDatabase): void {
  const settings = db.exec("SELECT id FROM bot_settings WHERE id = 1");
  if (settings.length > 0 && settings[0]?.values.length) return;
  const now = new Date().toISOString();
  const initial = {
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
    updatedAt: now,
  };
  db.run(
    "INSERT INTO bot_settings (id, settings_json, updated_at) VALUES (1, ?, ?)",
    [JSON.stringify(initial), now],
  );
}

function migrateUserProfile(db: SqlDatabase): void {
  const columns = db.exec("PRAGMA table_info(users)");
  const names = new Set(
    (columns[0]?.values ?? []).map((column) => String(column[1])),
  );
  if (!names.has("full_name")) {
    db.run("ALTER TABLE users ADD COLUMN full_name TEXT NOT NULL DEFAULT ''");
  }
  if (!names.has("username")) {
    db.run("ALTER TABLE users ADD COLUMN username TEXT NOT NULL DEFAULT ''");
  }
  db.run(
    "CREATE UNIQUE INDEX IF NOT EXISTS users_username_unique ON users(username COLLATE NOCASE) WHERE username <> ''",
  );
}

function migratePositions(db: SqlDatabase): void {
  const columns = db.exec("PRAGMA table_info(positions)");
  const primaryKeys = (columns[0]?.values ?? [])
    .filter((column) => Number(column[5]) > 0)
    .map((column) => String(column[1]))
    .sort();
  if (primaryKeys.join(",") === "direction,symbol") return;
  db.exec(`
    CREATE TABLE IF NOT EXISTS positions_migration (
      symbol TEXT NOT NULL,
      direction TEXT NOT NULL,
      quantity REAL NOT NULL,
      entry_price REAL NOT NULL,
      mark_price REAL NOT NULL,
      unrealized_pnl REAL NOT NULL,
      leverage INTEGER NOT NULL,
      margin_mode TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      PRIMARY KEY(symbol,direction)
    );
    INSERT OR REPLACE INTO positions_migration
      (symbol,direction,quantity,entry_price,mark_price,unrealized_pnl,leverage,margin_mode,updated_at)
      SELECT symbol,direction,quantity,entry_price,mark_price,unrealized_pnl,leverage,margin_mode,updated_at FROM positions;
    DROP TABLE positions;
    ALTER TABLE positions_migration RENAME TO positions;
  `);
}

function migrateSignals(db: SqlDatabase): void {
  const columns = db.exec("PRAGMA table_info(signals)");
  const names = new Set(
    (columns[0]?.values ?? []).map((column) => String(column[1])),
  );
  // Current schema: one Take Profit stored in take_profit. Anything that still carries the
  // legacy score column or the TP1-TP3 JSON column is rebuilt, keeping the history.
  if (!names.has("confidence") && !names.has("take_profits_json") && names.has("take_profit")) return;
  const legacy = db.exec(
    "SELECT id,symbol,direction,status,entry,stop_loss,take_profits_json,timeframe,confirmations_json,reasons_json,created_at,dedupe_key FROM signals",
  )[0]?.values ?? [];
  db.exec(`
    DROP TABLE IF EXISTS signals_migration;
    CREATE TABLE signals_migration (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      symbol TEXT NOT NULL,
      direction TEXT NOT NULL,
      status TEXT NOT NULL,
      entry REAL NOT NULL,
      stop_loss REAL NOT NULL,
      take_profit REAL,
      timeframe TEXT NOT NULL,
      confirmations_json TEXT NOT NULL,
      reasons_json TEXT NOT NULL,
      created_at TEXT NOT NULL,
      dedupe_key TEXT NOT NULL
    );
  `);
  for (const row of legacy) {
    let takeProfit: number | null = null;
    try {
      const parsed = JSON.parse(String(row[6] ?? "[]")) as unknown;
      const first = Array.isArray(parsed) ? Number(parsed[0]) : NaN;
      takeProfit = Number.isFinite(first) && first > 0 ? first : null;
    } catch {
      takeProfit = null;
    }
    db.run(
      `INSERT INTO signals_migration
        (id,symbol,direction,status,entry,stop_loss,take_profit,timeframe,
         confirmations_json,reasons_json,created_at,dedupe_key) VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`,
      [
        row[0] as SqlValue, row[1] as SqlValue, row[2] as SqlValue, row[3] as SqlValue,
        row[4] as SqlValue, row[5] as SqlValue, takeProfit, row[7] as SqlValue,
        row[8] as SqlValue, row[9] as SqlValue, row[10] as SqlValue, row[11] as SqlValue,
      ],
    );
  }
  db.exec(`
    DROP TABLE signals;
    ALTER TABLE signals_migration RENAME TO signals;
    CREATE INDEX IF NOT EXISTS signals_created_at_idx ON signals(created_at DESC);
    CREATE INDEX IF NOT EXISTS signals_dedupe_idx ON signals(dedupe_key, created_at);
  `);
}

function migrateTradeColumns(db: SqlDatabase): void {
  const names = new Set(
    (db.exec("PRAGMA table_info(trade_history)")[0]?.values ?? []).map((row) => String(row[1])),
  );
  if (!names.has("close_reason")) db.exec("ALTER TABLE trade_history ADD COLUMN close_reason TEXT");
  if (!names.has("fees")) db.exec("ALTER TABLE trade_history ADD COLUMN fees REAL");
}

/**
 * Databases created before the single-TP rewrite stored TP1-TP3 in trade_protection and
 * trade_management. Open rows are carried into managed_positions (the single remaining
 * target becomes the Take Profit) and the legacy tables are removed so no TP1-TP3 data
 * handling remains. The exchange is re-verified by the reconciler on first start.
 */
function migrateLegacyProtection(db: SqlDatabase): void {
  const exists = (name: string) =>
    (db.exec(`SELECT name FROM sqlite_master WHERE type='table' AND name='${name}'`)[0]?.values.length ?? 0) > 0;
  if (!exists("trade_protection")) {
    if (exists("trade_management")) db.exec("DROP TABLE trade_management");
    return;
  }
  try {
    const rows = db.exec(
      `SELECT p.symbol,p.direction,p.entry_order_id,p.entry_price,p.stop_loss,
              p.tp1_price,p.tp2_price,p.tp3_price,p.tp1_done,p.tp2_done,p.tp3_done,
              p.protected_quantity,p.updated_at,
              (SELECT t.leverage FROM trade_history t WHERE t.exchange_order_id = p.entry_order_id LIMIT 1),
              (SELECT t.origin FROM trade_history t WHERE t.exchange_order_id = p.entry_order_id LIMIT 1),
              (SELECT t.id FROM trade_history t WHERE t.exchange_order_id = p.entry_order_id AND t.status = 'open' LIMIT 1)
         FROM trade_protection p`,
    )[0]?.values ?? [];
    for (const row of rows) {
      const tradeId = row[15];
      if (tradeId === null || tradeId === undefined) continue; // closed trade: nothing to manage
      const targets = [row[5], row[6], row[7]];
      const done = [row[8], row[9], row[10]];
      const remaining = targets.find((value, index) => value !== null && !Number(done[index]));
      const stop = Number(row[4]);
      db.run(
        `INSERT INTO managed_positions
          (symbol,direction,status,trade_id,entry_order_id,entry_price,initial_quantity,quantity,
           leverage,initial_stop_loss,stop_loss,take_profit,origin,opened_at,updated_at)
         VALUES (?,?,'open',?,?,?,?,?,?,?,?,?,?,?,?)`,
        [
          row[0] as SqlValue, row[1] as SqlValue, tradeId as SqlValue, row[2] as SqlValue,
          Number(row[3]), Number(row[11]), Number(row[11]), Number(row[13] ?? 1),
          stop, stop, remaining === undefined || remaining === null ? null : Number(remaining),
          String(row[14] ?? "unknown"), String(row[12]), new Date().toISOString(),
        ],
      );
    }
    db.exec("DROP TABLE trade_protection");
    if (exists("trade_management")) db.exec("DROP TABLE trade_management");
  } catch {
    // Keep the legacy tables untouched if anything is unexpected; startup must not fail.
  }
}

function migrateTradeOrigin(db: SqlDatabase): void {
  const columns = db.exec("PRAGMA table_info(trade_history)");
  const names = new Set((columns[0]?.values ?? []).map((row) => String(row[1])));
  if (!names.has("origin")) {
    db.exec("ALTER TABLE trade_history ADD COLUMN origin TEXT NOT NULL DEFAULT 'unknown'");
  }
}

function readFileSyncIfPresent(file: string): Uint8Array | null {
  try {
    return readFileSync(file);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw error;
  }
}

export function setLegacyTenantOwner(userId: number): void {
  legacyOwnerId = userId;
}

export async function withRootDatabase<T>(
  callback: () => T | Promise<T>,
): Promise<T> {
  if (!database) throw new Error("Database has not been initialized.");
  return await scopedDatabase.run(database, callback);
}

async function getTenantDatabase(userId: number): Promise<SqlDatabase> {
  const cached = tenantDatabases.get(userId);
  if (cached) return cached;
  if (!sqlModule) throw new Error("Database has not been initialized.");
  const tenantDir = path.join(config.dataDir, "users", String(userId));
  const tenantFile = path.join(tenantDir, "trading.db");
  mkdirSync(tenantDir, { recursive: true, mode: 0o700 });
  const existing = readFileSyncIfPresent(tenantFile);
  const tenant = existing
    ? new sqlModule.Database(existing)
    : new sqlModule.Database();
  databaseFiles.set(tenant, tenantFile);
  tenant.exec(schema);
  migrateUserProfile(tenant);
  migratePositions(tenant);
  migrateSignals(tenant);
  migrateTradeOrigin(tenant);
  migrateTradeColumns(tenant);
  migrateLegacyProtection(tenant);
  seedPermissionsFor(tenant);
  ensureSettings(tenant);
  tenantDatabases.set(userId, tenant);
  persistDatabaseFor(tenant);
  return tenant;
}

export async function withUserDatabase<T>(
  userId: number,
  callback: () => T | Promise<T>,
): Promise<T> {
  if (!Number.isSafeInteger(userId) || userId < 1) {
    throw new Error("A valid account is required for the trading database.");
  }
  const tenant =
    userId === legacyOwnerId ? database : await getTenantDatabase(userId);
  if (!tenant) throw new Error("Database has not been initialized.");
  return await scopedDatabase.run(tenant, callback);
}

function seedPermissions(): void {
  seedPermissionsFor(database);
}

function seedPermissionsFor(db: SqlDatabase): void {
  for (const [role, permission] of [
    ["admin", "*"],
    ["operator", "read"],
    ["operator", "scan"],
    ["operator", "trade"],
    ["viewer", "read"],
  ]) {
    db.run(
      "INSERT OR IGNORE INTO permissions(role, permission) VALUES (?, ?)",
      [role, permission],
    );
  }
}

export function getDatabase(): SqlDatabase {
  const current = scopedDatabase.getStore() ?? database;
  if (!current) throw new Error("Database has not been initialized.");
  return current;
}

export function all<T extends Record<string, unknown> = Record<string, unknown>>(
  sql: string,
  params: SqlValue[] = [],
): T[] {
  const statement = getDatabase().prepare(sql);
  try {
    statement.bind(params);
    const result: T[] = [];
    while (statement.step()) result.push(statement.getAsObject() as T);
    return result;
  } finally {
    statement.free();
  }
}

export function first<T extends Record<string, unknown> = Record<string, unknown>>(
  sql: string,
  params: SqlValue[] = [],
): T | undefined {
  return all<T>(sql, params)[0];
}

export function run(sql: string, params: SqlValue[] = []): void {
  getDatabase().run(sql, params);
  persistDatabase();
}

export function persistDatabase(): void {
  persistDatabaseFor(getDatabase());
}

function persistDatabaseFor(db: SqlDatabase): void {
  const file = databaseFiles.get(db) ?? databaseFile;
  const target = db.export();
  const temp = `${file}.tmp`;
  writeFileSync(temp, target, { mode: 0o600 });
  renameSync(temp, file);
  chmodSync(file, 0o600);
}

export function insertId(): number {
  const row = first<{ id: number }>("SELECT last_insert_rowid() AS id");
  return Number(row?.id ?? 0);
}

export function closeDatabase(): void {
  if (database) database.close();
  for (const tenant of tenantDatabases.values()) tenant.close();
  tenantDatabases.clear();
}
