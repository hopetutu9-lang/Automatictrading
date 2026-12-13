// REAL Binance Futures TESTNET end-to-end check (opens and closes a small testnet position).
// NOT RUN by the author of this change: the build environment could not reach the testnet host.
// Usage:
//   BINANCE_TESTNET_API_KEY=... BINANCE_TESTNET_API_SECRET=... CONFIRM_TESTNET=yes \
//   node --import tsx scripts/testnet-e2e.mjs [SYMBOL] [long|short]
// Keys must be Binance FUTURES TESTNET keys (https://testnet.binancefuture.com), never real keys.
import assert from "node:assert/strict";
import { mkdtemp } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

if (process.env.CONFIRM_TESTNET !== "yes") throw new Error("Set CONFIRM_TESTNET=yes to confirm these are TESTNET keys.");
const apiKey = process.env.BINANCE_TESTNET_API_KEY, apiSecret = process.env.BINANCE_TESTNET_API_SECRET;
if (!apiKey || !apiSecret) throw new Error("Set BINANCE_TESTNET_API_KEY and BINANCE_TESTNET_API_SECRET.");
const symbol = process.argv[2] ?? "BTCUSDT";
const direction = (process.argv[3] ?? "long").toUpperCase();
process.env.ADMIN_PASSWORD ??= "Testnet-E2E-Password-2026!";
process.env.JWT_SECRET ??= "e2e-e2e-e2e-e2e-e2e-e2e-e2e-e2e-1234";
process.env.ENCRYPTION_KEY ??= "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef";
process.env.DEFAULT_ENVIRONMENT = "testnet";
process.env.DATA_DIR = await mkdtemp(path.join(os.tmpdir(), "smc-testnet-e2e-"));

const db = await import("../src/server/trading/database.ts");
const account = await import("../src/server/trading/account.ts");
const creds = await import("../src/server/trading/credentials.ts");
const exec = await import("../src/server/trading/execution.ts");
const life = await import("../src/server/trading/lifecycle.ts");
const exchange = await import("../src/server/trading/exchange.ts");
const algo = await import("../src/server/trading/algo.ts");
const snaps = await import("../src/server/trading/snapshots.ts");
const notes = await import("../src/server/trading/notifications.ts");
await db.initializeDatabase();
await exec.validateCredentials(apiKey, apiSecret, "testnet");
exec.persistCredentials(creds.encryptSecret(apiKey), creds.encryptSecret(apiSecret), "testnet");
account.writeSettings({ ...account.readSettings(), environment: "testnet", botStatus: "running", autoTrading: true,
  riskPerTradePct: 0.1, leverage: 3, takeProfitRR: 2, breakEvenEnabled: true, breakEvenTriggerR: 1,
  trailingStopEnabled: true, trailingActivationR: 1.5, trailingStopDistancePct: 0.5 });
const c = exchange.getSavedCredentials();
const step = (m) => console.log(`\n== ${m}`);
const live = async () => (await algo.listOpenAlgoOrders(c, symbol)).filter((a) => a.algoStatus === "NEW");

step(`opening ${direction} ${symbol} on TESTNET`);
const mark = Number((await exchange.publicFuturesRequest("testnet", `/fapi/v1/ticker/price?symbol=${symbol}`)).price);
const stop = direction === "LONG" ? mark * 0.99 : mark * 1.01;
await exec.executeSignal({ id: 0, symbol, direction, status: "accepted", entry: mark, stopLoss: stop, takeProfit: null, timeframe: "15m", confirmations: [], reasons: [], createdAt: new Date().toISOString() });
let a = await live();
console.log(a.map((o) => `${o.orderType} algoId=${o.algoId} clientAlgoId=${o.clientAlgoId} trigger=${o.triggerPrice} status=${o.algoStatus}`).join("\n"));
assert.equal(a.length, 2, "exactly one SL + one TP must be active on Binance");
assert.deepEqual(a.map((o) => o.orderType).sort(), ["STOP_MARKET", "TAKE_PROFIT_MARKET"]);
let snap = (await snaps.listPositionSnapshots((await account.syncAccount()).positions))[0];
assert.equal(snap.protectionStatus, "PROTECTED");
console.log("PROTECTED confirmed from Binance's open algo list");

step("break even (forced)");
console.log((await exec.movePositionToBreakEven(symbol, direction)).message);
a = await live(); assert.equal(a.length, 2);

step("trailing (forced activation)");
console.log((await exec.activateTrailingNow(symbol, direction)).message);
a = await live(); assert.equal(a.length, 2);

step("management pass + close");
await life.maintainTradeProtection({ full: true });
console.log((await exec.closeExchangePosition(symbol)).message);
assert.equal((await live()).length, 0, "leftover protective orders must be cancelled");
console.log("\nNotifications:\n" + notes.listNotifications(50).map((n) => `${n.type}: ${n.message}`).join("\n"));
console.log("\nTESTNET E2E COMPLETED");
