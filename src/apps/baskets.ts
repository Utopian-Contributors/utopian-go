import { fetchCandles } from "../lib/tokens/ticks";

/**
 * Packages: a few assets in equal parts, kept that way.
 *
 * Stocks are Backpack Securities tokens where Backpack has the stock (Apple
 * and the rest by Backpack's mint, not xStocks'), crypto is the deepest
 * Solana mint of each. Every mint was checked against Jupiter on 2026-11-27
 * with a real $1,000 round trip: USDC in and back out loses at most $25
 * (Entertainment's DraftKings) and mostly under $5; Majors' coins at most
 * $10 (BNB). Thinner ones (Broadcom, TSMC, TKO, AVAX, LINK: 1–2% each way)
 * were left out. Every buy still checks the
 * live price impact before it spends anything (balancer.ts MAX_IMPACT).
 */

export interface Asset {
  symbol: string;
  name: string;
  mint: string;
}

export interface Basket {
  id: string;
  name: string;
  blurb: string;
  /** Equal weights; the rebalancer keeps each within DRIFT of 1/n. */
  assets: Asset[];
  /** A dollar ceiling per purchase while its markets are thin. */
  maxBuy: number;
}

export const BASKETS: Basket[] = [
  {
    id: "ai",
    name: "AI",
    blurb: "The platforms building AI: NVIDIA, Microsoft, Alphabet and Meta, 25% each.",
    assets: [
      { symbol: "NVDA", name: "NVIDIA", mint: "NVDAVuiB7hwd3m5Wa1JuHNovPaPG6BH1QNztbKFxNjv" },
      { symbol: "MSFT", name: "Microsoft", mint: "MSFThX899B1DddH5jkyMpdArWXzP85VXLYDrbGGcRJM" },
      { symbol: "GOOGL", name: "Alphabet", mint: "GooGLMvZtJZXHdNZy95RUrAMCCKxV6ghK3qE5ddBgVm5" },
      { symbol: "META", name: "Meta", mint: "METAaH6MMZZgy2CTEJq3QdNi7AFVTV3NxHFBfFgLEDd" },
    ],
    maxBuy: 5_000,
  },
  {
    id: "hardware",
    name: "Hardware",
    blurb: "The chips and the devices: NVIDIA, Apple, AMD and Micron, 25% each.",
    assets: [
      { symbol: "NVDA", name: "NVIDIA", mint: "NVDAVuiB7hwd3m5Wa1JuHNovPaPG6BH1QNztbKFxNjv" },
      { symbol: "AAPL", name: "Apple", mint: "AAPLEDt8RpzPgXyhvFzkMBofvFSQw9gpeMCoUdPdLnB8" },
      { symbol: "AMD", name: "AMD", mint: "AMD8XwJXgQ9WV45Wyj9yFLejxzf2J6VM1PJY8bJEjeES" },
      { symbol: "MU", name: "Micron", mint: "MUxEsUKSMACyw5fZf68wxf5FLnZVhtU9CwH8uNNGay1" },
    ],
    maxBuy: 2_500,
  },
  {
    id: "majors",
    name: "Majors",
    blurb: "The biggest coins: Bitcoin, Ether, XRP, BNB, Solana, Hyperliquid and Zcash.",
    assets: [
      { symbol: "cbBTC", name: "Bitcoin", mint: "cbbtcf3aa214zXHbiAZQwf4122FBYbraNdFqgw4iMij" },
      { symbol: "ETH", name: "Ether", mint: "7vfCXTUXx5WJV5JADk17DUJ4ksgau7utNKj4b963voxs" },
      { symbol: "XRP", name: "XRP", mint: "6UpQcMAb5xMzxc7ZfPaVMgx3KqsvKZdT5U718BzD5We2" },
      { symbol: "BNB", name: "BNB", mint: "9gP2kCy3wA1ctvYWQk75guqXuHfrEomqydHLtcTCqiLa" },
      { symbol: "SOL", name: "Solana", mint: "So11111111111111111111111111111111111111112" },
      { symbol: "HYPE", name: "Hyperliquid", mint: "98sMhvDwXj1RQi5c5Mndm3vPe9cBqPrbLaufMXFNMh5g" },
      { symbol: "ZEC", name: "Zcash", mint: "A7bdiYdS5GjqGFtxf17ppRHtDKPkkRqbKtR27dxvQXaS" },
    ],
    maxBuy: 5_000,
  },
  {
    id: "entertainment",
    name: "Entertainment",
    blurb: "Games, shows and bets: Take-Two, Netflix, Roblox and DraftKings, 25% each.",
    assets: [
      { symbol: "TTWO", name: "Take-Two", mint: "TTWofwAge91oFhZs7kpQdyrVRkmevgM88xijGvQFbKo" },
      { symbol: "NFLX", name: "Netflix", mint: "NFLX7qV57zuVxCoHy3s1jiGZyALraLNwttbxdvmYJLJ" },
      { symbol: "RBLX", name: "Roblox", mint: "RBLXDGRD64AtRamHMFVcjqne3Ar7NLWtFtYNtsrf1cE" },
      { symbol: "DKNG", name: "DraftKings", mint: "DKNGQFNGQmoBdXSRGKJ8tTu7uPDasw5JDcfMmWniNfow" },
    ],
    maxBuy: 1_500,
  },
];

export function basketById(id: unknown): Basket | null {
  return BASKETS.find((b) => b.id === id) ?? null;
}

/**
 * How far an asset may stray before the package is rebalanced, as a share
 * of its own weight: 5%. At 25% each, anything under 23.75% or over 26.25%
 * sets it off; at a seventh (14.3%), under 13.6% or over 15%. Relative, so a
 * package of seven is held as tightly as one of four, and a share chosen
 * larger or smaller (weightsFrom) is held to its own band.
 *
 * Tuned on 2026-11-27 over Solana's hourly prices (about 40 days) for the
 * packages as they stand, at 0.2% a trade. Summed over the four, the edge
 * over holding was +1.6 points at 5%, +1.5 at 2–3%, +1.4 at 15% (the band
 * before) and +0.4 at 10%; 5% came out ahead of holding in every package,
 * and trades many times a month where 15% traded once to five times.
 * Rebalancing earns in markets that swing; in one that trends it sells the
 * winner early, and no band changes that.
 */
export const DRIFT = 0.05;

/**
 * The shares a buyer chose, as fractions adding to 1, one per asset in the
 * package's order: whole percents, each from MIN_SHARE to MAX_SHARE, adding
 * to 100. Null when none was given (equal parts); a SocialError-worthy
 * message when what was given does not hold.
 */
export const MIN_SHARE = 5;
export const MAX_SHARE = 70;

export function weightsFrom(b: Basket, input: unknown): { weights: number[] | null; error?: string } {
  if (input == null || input === "") return { weights: null };
  const raw = Array.isArray(input) ? input : String(input).split(",");
  const pcts = raw.map((x) => Number(x));
  if (pcts.length !== b.assets.length || pcts.some((x) => !Number.isInteger(x))) return { weights: null, error: "Give each asset a whole percent." };
  if (pcts.some((x) => x < MIN_SHARE || x > MAX_SHARE)) return { weights: null, error: `Each asset takes ${MIN_SHARE}% to ${MAX_SHARE}%.` };
  if (pcts.reduce((a, x) => a + x, 0) !== 100) return { weights: null, error: "The shares have to add up to 100%." };
  return { weights: pcts.map((x) => x / 100) };
}

/** The shares a package keeps: chosen, or equal. */
export function targetsOf(b: Basket, weights: number[] | null | undefined): number[] {
  return weights && weights.length === b.assets.length ? weights : b.assets.map(() => 1 / b.assets.length);
}

/** Whether `weight` has strayed from `target` past DRIFT. */
export function strayed(weight: number, target: number, drift = DRIFT): boolean {
  return Math.abs(weight - target) > target * drift;
}

/**
 * What a rebalancing trade costs in the backtest: Jupiter's spread and impact
 * on the package's assets, 0.05–0.25% a side in the round trips measured.
 */
const TRADE_COST = 0.002;

/** Hourly prices: the rebalancer checks every package hourly (balancer.ts CHECK_MS), so the backtest does too. */
const BAR_MS = 3_600_000;

export interface Backtest {
  /** Daily value of $1,000, rebalanced as Packages does it. */
  values: number[];
  /** The same $1,000 split once and never touched. */
  held: number[];
  from: number;
  step: number;
  /** Total return, both ways, in percent. */
  ret: number;
  heldRet: number;
  /** Deepest fall from a high, in percent (negative). */
  drawdown: number;
  rebalances: number;
  /** Days in the test: it starts when the youngest asset began trading on Solana. */
  days: number;
}

/**
 * A day's close that leaps and falls straight back (or the other way) is a
 * stray trade in a thin pool, not a price: a stock does not go up 60% and
 * back in two days. Dropped, so the backtest is not rebalancing into noise.
 */
export function despike(closes: { time: number; close: number }[]): { time: number; close: number }[] {
  return closes.filter((c, i) => {
    const prev = closes[i - 1]?.close;
    const next = closes[i + 1]?.close;
    if (prev == null || next == null) return true;
    const up = c.close / prev;
    const back = next / c.close;
    return !((up > 1.4 && back < 1 / 1.4) || (up < 1 / 1.4 && back > 1.4));
  });
}

/**
 * Shown whatever its length — a package of young tokens has a short one —
 * with the page saying so under SHORT_DAYS (client/apps/basket.js). Two
 * shared days of hours is the least a line is drawn from.
 */
export const MIN_DAYS = 2;

/** Hourly closes for each asset, aligned on the hours every one of them traded. */
async function aligned(b: Basket, days: number): Promise<{ times: number[]; closes: number[][] }> {
  const series = [];
  for (const a of b.assets) series.push(despike(await fetchCandles(a.mint, "1_HOUR", days * 24 + 1)));
  const bar = (t: number) => Math.floor(t / BAR_MS);
  const maps = series.map((s) => new Map(s.map((c) => [bar(c.time), c.close])));
  const common = [...maps[0].keys()].filter((d) => maps.every((m) => m.has(d))).sort((x, y) => x - y);
  return { times: common.map((d) => d * BAR_MS), closes: common.map((d) => maps.map((m) => m.get(d)!)) };
}

/** Run a package over its history: equal parts, rebalanced back to equal whenever one strays past DRIFT. */
export function simulate(closes: number[][], drift = DRIFT, cost = TRADE_COST, targets?: number[]) {
  const n = closes[0]?.length ?? 0;
  const want = targets && targets.length === n ? targets : Array.from({ length: n }, () => 1 / n);
  let units = closes[0].map((p, i) => (1000 * want[i]) / p);
  const heldUnits = [...units];
  const values: number[] = [];
  const held: number[] = [];
  let rebalances = 0;
  for (const day of closes) {
    let value = day.reduce((sum, p, i) => sum + units[i] * p, 0);
    const off = day.some((p, i) => strayed((units[i] * p) / value, want[i], drift));
    if (off) {
      const traded = day.reduce((sum, p, i) => sum + Math.abs(units[i] * p - value * want[i]), 0) / 2;
      value -= traded * cost;
      units = day.map((p, i) => (value * want[i]) / p);
      rebalances++;
    }
    values.push(value);
    held.push(day.reduce((sum, p, i) => sum + heldUnits[i] * p, 0));
  }
  let peak = -Infinity;
  let drawdown = 0;
  for (const v of values) {
    peak = Math.max(peak, v);
    drawdown = Math.min(drawdown, (v / peak - 1) * 100);
  }
  return { values, held, rebalances, drawdown };
}

const cache = new Map<string, { at: number; test: Promise<Backtest | null> }>();
const TTL = 6 * 3_600_000;

/**
 * The past month, the same window for every package so their figures can be
 * set side by side: 30 days back, or as far as every asset in the package
 * has traded on Solana when that is less.
 */
export const BACKTEST_DAYS = 30;

/** Each package's aligned prices, kept a while: a changed split re-runs the test, not the fetch. */
const prices = new Map<string, { at: number; data: Promise<{ times: number[]; closes: number[][] }> }>();

export function pricesOf(b: Basket) {
  const held = prices.get(b.id);
  if (held && Date.now() - held.at < TTL) return held.data;
  const data = aligned(b, BACKTEST_DAYS).catch((err) => {
    prices.delete(b.id);
    throw err;
  });
  prices.set(b.id, { at: Date.now(), data });
  return data;
}

/** The package's backtest, in equal parts or in the shares given (weightsFrom). */
export function backtest(b: Basket, weights?: number[] | null): Promise<Backtest | null> {
  const key = `${b.id}:${weights ? weights.map((w) => Math.round(w * 100)).join(",") : "eq"}`;
  const held = cache.get(key);
  if (held && Date.now() - held.at < TTL) return held.test;
  const test = (async () => {
    const { times, closes } = await pricesOf(b);
    if (closes.length < MIN_DAYS * 24) return null;
    const r = simulate(closes, DRIFT, TRADE_COST, targetsOf(b, weights));
    return {
      values: r.values.map((v) => Math.round(v * 100) / 100),
      held: r.held.map((v) => Math.round(v * 100) / 100),
      from: times[0],
      step: BAR_MS,
      ret: (r.values[r.values.length - 1] / 1000 - 1) * 100,
      heldRet: (r.held[r.held.length - 1] / 1000 - 1) * 100,
      drawdown: r.drawdown,
      rebalances: r.rebalances,
      days: Math.round((times[times.length - 1] - times[0]) / 86_400_000),
    };
  })().catch((err) => {
    console.warn(`[packages] backtest ${b.id}:`, (err as Error)?.message ?? err);
    cache.delete(key);
    return null;
  });
  // Custom splits are many; keep the cache from growing without end.
  if (cache.size > 500) cache.clear();
  cache.set(key, { at: Date.now(), test });
  return test;
}
