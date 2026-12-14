import { publicFuturesRequest } from "./exchange";
import type { EnvironmentName } from "./types";
import { HttpError } from "./types";

interface RawFilter {
  filterType: string;
  stepSize?: string;
  minQty?: string;
  maxQty?: string;
  tickSize?: string;
  minPrice?: string;
  maxPrice?: string;
  minNotional?: string;
  notional?: string;
}

interface RawSymbol {
  symbol: string;
  status?: string;
  contractType?: string;
  quoteAsset?: string;
  filters: RawFilter[];
}

export interface SymbolRules {
  symbol: string;
  stepSize: string;
  minQty: number;
  maxQty: number;
  marketStepSize: string;
  marketMinQty: number;
  marketMaxQty: number;
  tickSize: string;
  minPrice: number;
  maxPrice: number;
  minNotional: number;
}

const cache = new Map<EnvironmentName, { at: number; symbols: Map<string, RawSymbol> }>();
const TTL_MS = 10 * 60 * 1000;

export function decimalPlaces(value: string): number {
  const normalized = value.replace(/0+$/, "");
  return normalized.includes(".") ? normalized.length - normalized.indexOf(".") - 1 : 0;
}

/** Rounds a quantity DOWN to the symbol's step size and returns a correctly-scaled string. */
export function formatStep(value: number, step: string): string {
  const precision = decimalPlaces(step);
  const increment = Number(step);
  if (!Number.isFinite(value) || !Number.isFinite(increment) || increment <= 0) {
    throw new HttpError(400, "Binance returned an invalid quantity or price increment.");
  }
  const floored = Math.floor(value / increment + 1e-10) * increment;
  const factor = 10 ** precision;
  const normalized = Math.floor(floored * factor + 1e-8) / factor;
  return normalized.toFixed(precision);
}

/**
 * Rounds a price to the tick size. `nearest` is for entries/targets; `down`/`up` let the
 * caller round a stop in the conservative direction (never past the intended level).
 */
export function formatPrice(
  value: number,
  tick: string,
  mode: "nearest" | "down" | "up" = "nearest",
): string {
  const precision = decimalPlaces(tick);
  const increment = Number(tick);
  if (!Number.isFinite(value) || !Number.isFinite(increment) || increment <= 0) {
    throw new HttpError(400, "Binance returned an invalid price increment.");
  }
  const ratio = value / increment;
  const steps = mode === "down"
    ? Math.floor(ratio + 1e-9)
    : mode === "up"
      ? Math.ceil(ratio - 1e-9)
      : Math.round(ratio);
  const factor = 10 ** precision;
  return (Math.round(steps * increment * factor) / factor).toFixed(precision);
}

async function loadSymbols(environment: EnvironmentName, force: boolean) {
  const cached = cache.get(environment);
  if (!force && cached && Date.now() - cached.at < TTL_MS) return cached.symbols;
  const info = await publicFuturesRequest<{ symbols: RawSymbol[] }>(
    environment,
    "/fapi/v1/exchangeInfo",
  );
  const symbols = new Map(info.symbols.map((entry) => [entry.symbol, entry]));
  cache.set(environment, { at: Date.now(), symbols });
  return symbols;
}

export function clearSymbolRulesCache(): void {
  cache.clear();
}

/** Reads tick/step/notional rules from exchangeInfo (cached for ten minutes). */
export async function getSymbolRules(
  environment: EnvironmentName,
  symbol: string,
  force = false,
): Promise<SymbolRules> {
  let symbols = await loadSymbols(environment, force);
  if (!symbols.has(symbol) && !force) symbols = await loadSymbols(environment, true);
  const entry = symbols.get(symbol);
  if (!entry) throw new HttpError(400, `Binance does not list ${symbol} for USDT-M futures.`);
  if (
    entry.status !== "TRADING" ||
    entry.contractType !== "PERPETUAL" ||
    entry.quoteAsset !== "USDT"
  ) {
    throw new HttpError(400, `${symbol} is not an active USDT perpetual contract.`);
  }
  const lot = entry.filters.find((filter) => filter.filterType === "LOT_SIZE");
  const marketLot = entry.filters.find((filter) => filter.filterType === "MARKET_LOT_SIZE");
  const price = entry.filters.find((filter) => filter.filterType === "PRICE_FILTER");
  const notional = entry.filters.find(
    (filter) => filter.filterType === "MIN_NOTIONAL" || filter.filterType === "NOTIONAL",
  );
  if (!lot?.stepSize || !price?.tickSize) {
    throw new HttpError(502, `Binance did not return quantity and price precision for ${symbol}.`);
  }
  const hasMarketLot = Number(marketLot?.stepSize) > 0;
  return {
    symbol,
    stepSize: lot.stepSize,
    minQty: Number(lot.minQty ?? 0),
    maxQty: Number(lot.maxQty ?? Number.POSITIVE_INFINITY),
    marketStepSize: hasMarketLot ? marketLot!.stepSize! : lot.stepSize,
    marketMinQty: hasMarketLot ? Number(marketLot!.minQty ?? 0) : Number(lot.minQty ?? 0),
    marketMaxQty: hasMarketLot
      ? Number(marketLot!.maxQty ?? Number.POSITIVE_INFINITY)
      : Number(lot.maxQty ?? Number.POSITIVE_INFINITY),
    tickSize: price.tickSize,
    minPrice: Number(price.minPrice ?? 0),
    maxPrice: Number(price.maxPrice ?? Number.POSITIVE_INFINITY),
    minNotional: Number(notional?.minNotional ?? notional?.notional ?? 5),
  };
}

/** Backwards-compatible view used by the order-entry code. */
export async function exchangeFilters(
  environment: EnvironmentName,
  symbol: string,
  marketOrder = false,
) {
  const rules = await getSymbolRules(environment, symbol);
  return {
    stepSize: marketOrder ? rules.marketStepSize : rules.stepSize,
    minQty: marketOrder ? rules.marketMinQty : rules.minQty,
    maxQty: marketOrder ? rules.marketMaxQty : rules.maxQty,
    tickSize: rules.tickSize,
    minPrice: rules.minPrice,
    maxPrice: rules.maxPrice,
    minNotional: rules.minNotional,
  };
}

export function assertPriceInRange(rules: SymbolRules, price: number, label: string): void {
  if (!Number.isFinite(price) || price <= 0 || price < rules.minPrice || price > rules.maxPrice) {
    throw new HttpError(400, `${label} ${price} is outside Binance's PRICE_FILTER range for ${rules.symbol}.`);
  }
}
