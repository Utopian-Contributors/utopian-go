import { sql } from "../social/db";
import { type Basket, BASKETS, MAX_SHARE, MIN_SHARE, pricesOf, simulate } from "./baskets";
import { appSchema } from "./schema";

/**
 * Each package's suggested split, searched for once a day.
 *
 * Every split in whole steps of STEP percent (each LOW to HIGH, adding to
 * 100) is run over the package's hourly prices with the same
 * rebalancing as the real thing. Choosing the split that simply did best
 * over the month would choose whatever went up most — chasing last month's
 * winner — so it is chosen on the first two thirds and checked on the last
 * third, which it never saw: it becomes the default only if it beat equal
 * shares there too. Otherwise the default stays equal.
 *
 * Scored on return for the risk taken (the Sharpe ratio of the hourly
 * values), not on return alone, so a split is not rewarded for piling into
 * the one asset that ran.
 */

const STEP = 5;
/**
 * A suggested split stays diversified: each asset 10–40%, though a buyer may
 * set 5–70% themselves. Left to roam, the search put 70% into one asset in
 * three packages out of four, on ten held-back days: too little to trust a
 * bet that concentrated, and not what a balanced package is for.
 */
const LOW = 10;
const HIGH = 40;
/** How much better than equal shares, in held-back Sharpe, a split must do to become the default. */
const MARGIN = 0.1;
/** Split the month: the search sees TRAIN of it, the check the rest. */
const TRAIN = 2 / 3;
const DAY = 86_400_000;

export interface Tuned {
  basket: string;
  /** Whole percents, one per asset; equal when the search found nothing better out of sample. */
  weights: number[];
  equal: boolean;
  /** Sharpe on the held-back third: the chosen split's, and equal shares'. */
  test: number;
  equalTest: number;
  at: number;
}

const tuned = new Map<string, Tuned>();

/** Every split of 100 into n whole-STEP parts within MIN_SHARE–MAX_SHARE. */
function* splits(n: number, left = 100): Generator<number[]> {
  const lo = Math.max(MIN_SHARE, LOW);
  const hi = Math.min(MAX_SHARE, HIGH);
  if (n === 1) {
    if (left >= lo && left <= hi) yield [left];
    return;
  }
  for (let x = lo; x <= Math.min(hi, left - lo * (n - 1)); x += STEP) {
    for (const rest of splits(n - 1, left - x)) yield [x, ...rest];
  }
}

/** Return for the risk: mean hourly return over its spread, scaled by the hours. */
function sharpe(values: number[]): number {
  const r: number[] = [];
  for (let i = 1; i < values.length; i++) r.push(values[i] / values[i - 1] - 1);
  if (r.length < 2) return 0;
  const mean = r.reduce((a, x) => a + x, 0) / r.length;
  const sd = Math.sqrt(r.reduce((a, x) => a + (x - mean) ** 2, 0) / (r.length - 1));
  return sd > 0 ? (mean / sd) * Math.sqrt(r.length) : 0;
}

/** Whole percents as equal as they go, the larger ones first (7 assets: 15, 15, 14, 14, 14, 14, 14). */
export function equalPercents(n: number): number[] {
  const base = Math.floor(100 / n);
  return Array.from({ length: n }, (_, i) => base + (i < 100 - base * n ? 1 : 0));
}

async function tuneOne(b: Basket): Promise<Tuned | null> {
  const { closes } = await pricesOf(b);
  if (closes.length < 72) return null;
  const cut = Math.floor(closes.length * TRAIN);
  const train = closes.slice(0, cut);
  const test = closes.slice(cut - 1);
  const run = (c: number[][], pcts: number[]) => sharpe(simulate(c, undefined, undefined, pcts.map((x) => x / 100)).values);

  let best: number[] | null = null;
  let bestScore = -Infinity;
  const started = Date.now();
  for (const pcts of splits(b.assets.length)) {
    const score = run(train, pcts);
    if (score > bestScore) {
      bestScore = score;
      best = pcts;
    }
    // A package of many assets has tens of thousands of splits; never let one hold the server long.
    if (Date.now() - started > 20_000) break;
    // Hand the event loop back now and then: requests are served meanwhile.
    if (Math.random() < 0.002) await new Promise((r) => setImmediate(r));
  }
  const eq = equalPercents(b.assets.length);
  const equalTest = run(test, eq);
  const bestTest = best ? run(test, best) : -Infinity;
  const keep = best != null && bestTest > equalTest + MARGIN;
  return { basket: b.id, weights: keep ? best! : eq, equal: !keep, test: keep ? bestTest : equalTest, equalTest, at: Date.now() };
}

/** Search every package, keep the result in memory and in Postgres. */
export async function tuneAll(): Promise<void> {
  await appSchema();
  for (const b of BASKETS) {
    try {
      const t = await tuneOne(b);
      if (!t) continue;
      tuned.set(b.id, t);
      await sql(
        `INSERT INTO pkg_defaults (basket, weights, equal, test, equal_test, at) VALUES ($1,$2,$3,$4,$5,$6)
         ON CONFLICT (basket) DO UPDATE SET weights = $2, equal = $3, test = $4, equal_test = $5, at = $6`,
        [t.basket, JSON.stringify(t.weights), t.equal, t.test, t.equalTest, t.at],
      );
      console.log(`[packages] ${b.id} default ${t.weights.join("/")}${t.equal ? " (equal: nothing better held up)" : ""}, held-back Sharpe ${t.test.toFixed(2)} vs equal ${t.equalTest.toFixed(2)}`);
    } catch (err) {
      console.warn(`[packages] tuning ${b.id}:`, (err as Error)?.message ?? err);
    }
  }
}

/** The suggested split for a package, in whole percents: the day's search, or equal before there is one. */
export async function defaultsOf(b: Basket): Promise<number[]> {
  let t = tuned.get(b.id);
  if (!t) {
    await appSchema();
    const [row] = await sql<{ weights: number[]; equal: boolean; test: number; equal_test: number; at: number }>(
      "SELECT weights, equal, test, equal_test, at FROM pkg_defaults WHERE basket = $1",
      [b.id],
    ).catch(() => []);
    if (row && Array.isArray(row.weights) && row.weights.length === b.assets.length) {
      t = { basket: b.id, weights: row.weights, equal: row.equal, test: row.test, equalTest: row.equal_test, at: Number(row.at) };
      tuned.set(b.id, t);
    }
  }
  return t?.weights ?? equalPercents(b.assets.length);
}

/** Once at start (a minute in, when prices are warm), then every day. */
export function startTuning(): void {
  setTimeout(() => void tuneAll(), 60_000).unref();
  setInterval(() => void tuneAll(), DAY).unref();
}
