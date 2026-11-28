import { JUP_PRICE_ENDPOINT, LIVE_PRICE_BATCH, LIVE_PRICE_MS, TOKEN_PRICE_TIMEOUT_MS } from "../../config";
import { JupiterBusy, jupFetch } from "../jupiterGate";
import { lookupMints, notePrice } from "./store";

/**
 * Prices as they move, for the pages open on them.
 *
 * The index is rebuilt hourly and Helius caches its prices for about ten
 * minutes, so a price that is "live" from either can be most of an hour
 * old. Jupiter's price API answers up to fifty mints a call, priced at the
 * block it names, which is what a page that ticks needs.
 *
 * Demand-driven: only mints a page is watching right now are asked about,
 * and nothing at all is asked while nobody is watching. One call per tick
 * whatever the number of watchers, round-robin through the mints wanted
 * when there are more than one call holds, so the cost to the shared
 * lite-api budget is fixed (12 a minute at 5 s) rather than per viewer. It
 * asks as `detail`, so it gives way to trades before they could ever wait.
 */

export interface LiveQuote {
  price: number;
  change24h?: number;
}

type Listener = (changed: Map<string, LiveQuote>) => void;

interface Watcher {
  mints: ReadonlySet<string>;
  listen: Listener;
  /** Ends the page's stream, at shutdown; the page reopens it against the next server. */
  end: () => void;
}

const watchers = new Set<Watcher>();
/** The last price seen for each mint, so a listener hears only what moved. */
const last = new Map<string, LiveQuote>();
let timer: NodeJS.Timeout | null = null;
let cursor = 0;
let ticking = false;

function wanted(): string[] {
  const all = new Set<string>();
  for (const w of watchers) for (const m of w.mints) all.add(m);
  return [...all];
}

interface JupPrice {
  usdPrice?: unknown;
  priceChange24h?: unknown;
}

async function tick(): Promise<void> {
  if (ticking) return;
  const mints = wanted();
  if (!mints.length) return;
  ticking = true;
  try {
    if (cursor >= mints.length) cursor = 0;
    const batch = mints.slice(cursor, cursor + LIVE_PRICE_BATCH);
    cursor += batch.length;
    const res = await jupFetch(
      `${JUP_PRICE_ENDPOINT}?ids=${batch.join(",")}`,
      { headers: { Accept: "application/json" } },
      "detail",
      { timeoutMs: TOKEN_PRICE_TIMEOUT_MS },
    );
    if (!res.ok) throw new Error(`Jupiter responded ${res.status}`);
    const body = (await res.json()) as Record<string, JupPrice | null>;
    const changed = new Map<string, LiveQuote>();
    const recs = lookupMints(batch);
    for (const mint of batch) {
      const q = body?.[mint];
      const price = Number(q?.usdPrice);
      // A mint Jupiter will not price keeps the price it had: no answer is not zero.
      if (!q || !Number.isFinite(price) || price <= 0) continue;
      const change = Number(q.priceChange24h);
      const now: LiveQuote = { price, ...(Number.isFinite(change) ? { change24h: change } : {}) };
      // Into the index too, so the next holdings read and quote agree with what ticked.
      notePrice(mint, price);
      const rec = recs.get(mint);
      if (rec && now.change24h != null) rec.change24h = now.change24h;
      const was = last.get(mint);
      if (was && was.price === now.price && was.change24h === now.change24h) continue;
      last.set(mint, now);
      changed.set(mint, now);
    }
    if (changed.size) tell(changed);
  } catch (err) {
    // A busy budget or a failed call: the prices on show stand until the next tick.
    if (!(err instanceof JupiterBusy)) console.warn("[live] price tick failed:", err instanceof Error ? err.message : err);
  } finally {
    ticking = false;
  }
}

function tell(changed: Map<string, LiveQuote>): void {
  for (const w of watchers) {
    let mine: Map<string, LiveQuote> | null = null;
    for (const m of w.mints) {
      const q = changed.get(m);
      if (!q) continue;
      (mine ??= new Map()).set(m, q);
    }
    if (mine) w.listen(mine);
  }
}

/** The prices known now for `mints`: the last tick's, or the index's until one has run. */
export function livePrices(mints: Iterable<string>): Map<string, LiveQuote> {
  const list = [...mints];
  const recs = lookupMints(list);
  const out = new Map<string, LiveQuote>();
  for (const m of list) {
    const hit = last.get(m);
    const rec = recs.get(m);
    if (hit) out.set(m, hit);
    else if (rec && Number.isFinite(rec.price) && rec.price > 0) {
      out.set(m, { price: rec.price, ...(rec.change24h != null ? { change24h: rec.change24h } : {}) });
    }
  }
  return out;
}

/**
 * Hear every move of these mints until the returned function is called.
 * The first watcher starts the clock, and the last one to go stops it.
 */
export function watchPrices(mints: ReadonlySet<string>, listen: Listener, end: () => void): () => void {
  const w: Watcher = { mints, listen, end };
  watchers.add(w);
  if (!timer) {
    timer = setInterval(() => void tick(), LIVE_PRICE_MS);
    timer.unref();
    void tick();
  }
  return () => {
    watchers.delete(w);
    if (watchers.size || !timer) return;
    clearInterval(timer);
    timer = null;
    // Nobody watching: what was last seen is soon not worth comparing against.
    last.clear();
  };
}

/**
 * Every stream ended, for a shutdown: an open one is a request in flight,
 * and would hold server.close() open until the forced exit.
 */
export function endLiveStreams(): void {
  for (const w of [...watchers]) w.end();
}

/** How many pages are watching, for the cap in the route. */
export function watcherCount(): number {
  return watchers.size;
}
