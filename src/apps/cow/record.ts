import sharp from "sharp";
import { markPrice } from "./phoenix";
import { PHOENIX_TAKER, type PaperCall, phoenixPct } from "./signals";

/**
 * The paper account marked to market: what copying every call would be worth
 * hour by hour, open trades and all, and right now.
 *
 * Each call takes SHARE of the account as it stands (settled, without what
 * open trades are up or down) as margin when it opens, at its leverage, as
 * Mark's own board sizes them. While it is open it is worth its margin's
 * move at the hour's mark price, less Phoenix's fee on the way in; when it
 * closes, the result its reply names (phoenixPct, both fees) settles into the
 * account. The last point is now, at live mark prices, so the line moves
 * with the market between calls.
 */

const HOUR = 3_600_000;
const API = "https://perp-api.phoenix.trade";

interface Candle {
  time: number;
  markClose: number;
}

const candles = new Map<string, { at: number; list: Promise<Candle[]> }>();

/** A market's hourly mark closes from `from` to now, kept ten minutes. */
function hourly(symbol: string, from: number): Promise<Candle[]> {
  const key = `${symbol}:${from}`;
  const held = candles.get(key);
  if (held && Date.now() - held.at < 10 * 60_000) return held.list;
  const list = fetch(`${API}/v1/candles/${encodeURIComponent(symbol)}?timeframe=1h&startTime=${from}&limit=2500`, { signal: AbortSignal.timeout(15_000) })
    .then((r) => (r.ok ? (r.json() as Promise<Candle[]>) : ([] as Candle[])))
    .then((rows) => rows.filter((c) => c.markClose > 0).sort((a, b) => a.time - b.time))
    .catch(() => {
      candles.delete(key);
      return [] as Candle[];
    });
  candles.set(key, { at: Date.now(), list });
  return list;
}

/** The mark at `t`: the last hourly close at or before it, or the trade's own entry before the first. */
function markAt(list: Candle[], t: number, fallback: number): number {
  let lo = 0;
  let hi = list.length - 1;
  let found = -1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (list[mid].time <= t) {
      found = mid;
      lo = mid + 1;
    } else hi = mid - 1;
  }
  return found >= 0 ? list[found].markClose : fallback;
}

const lives = new Map<string, { at: number; price: Promise<number | null> }>();

/** A mark fetched by someone else (marks.ts, the pages' stream): the next read starts from it. */
export function noteMark(symbol: string, price: number): void {
  if (Number.isFinite(price) && price > 0) lives.set(symbol, { at: Date.now(), price: Promise.resolve(price) });
}

/** The live mark, kept fifteen seconds so a page full of viewers asks Phoenix once. */
function live(symbol: string): Promise<number | null> {
  const held = lives.get(symbol);
  if (held && Date.now() - held.at < 15_000) return held.price;
  const price = markPrice(symbol).catch(() => null);
  lives.set(symbol, { at: Date.now(), price });
  return price;
}

export interface Trade extends PaperCall {
  entry: number;
  leverage: number;
  tp: number;
}

export interface OpenTrade {
  id: number;
  symbol: string;
  side: "short" | "long";
  leverage: number;
  at: number;
  entry: number;
  mark: number | null;
  /** Margin it took, and its position's size at today's price, in dollars. */
  margin: number;
  notional: number;
  /** Where it stands now on its margin, after the fee on the way in. */
  pct: number | null;
  usd: number | null;
  tp: number;
}

export interface Marked {
  start: number;
  value: number;
  since: number;
  series: { at: number; value: number }[];
  open: OpenTrade[];
  exposure: { notional: number; margin: number; multiple: number };
  wins: number;
  losses: number;
  even: number;
  closed: number;
  calls: number;
  /** Each counted call with what it made on the account, for the chart's marks. */
  trades: (Trade & { margin: number })[];
}

/** A closed trade lost less than this on margin: the fees were the loss. */
const EVEN_PCT = 0.5;

export async function marked(calls: Trade[], share: number, start = 10_000): Promise<Marked> {
  const list = [...calls].sort((a, b) => a.at - b.at);
  const since = list.length ? Math.floor(list[0].at / HOUR) * HOUR : Date.now();
  const symbols = [...new Set(list.map((c) => c.symbol))];
  const prices = new Map(await Promise.all(symbols.map(async (s) => [s, await hourly(s, since)] as const)));

  // Closed results after both fees, and each call's margin, set at its open from the settled account.
  for (const c of list) if (c.closedAt != null) c.pct = phoenixPct(c);
  type Event = { t: number; kind: "open" | "close"; c: Trade };
  const events: Event[] = [];
  for (const c of list) {
    events.push({ t: c.at, kind: "open", c });
    if (c.closedAt != null && c.pct != null) events.push({ t: c.closedAt, kind: "close", c });
  }
  // A call closed and another opened in the same moment: the close settles first.
  events.sort((a, b) => a.t - b.t || (a.kind === "close" ? -1 : 1));

  const margin = new Map<number, number>();
  const now = Date.now();
  const hours: number[] = [];
  for (let t = since; t <= now; t += HOUR) hours.push(t);

  let settled = start;
  let e = 0;
  const openNow = new Set<Trade>();
  const series: { at: number; value: number }[] = [];
  const worth = (c: Trade, mark: number) => {
    const dir = c.side === "short" ? -1 : 1;
    const m = margin.get(c.id)!;
    return m * (c.leverage * dir * (mark / c.entry - 1) - PHOENIX_TAKER * c.leverage);
  };
  for (const t of hours) {
    while (e < events.length && events[e].t <= t) {
      const ev = events[e++];
      if (ev.kind === "open") {
        margin.set(ev.c.id, settled * share);
        openNow.add(ev.c);
      } else {
        const m = margin.get(ev.c.id) ?? settled * share;
        ev.c.usd = (m * ev.c.pct!) / 100;
        settled += ev.c.usd;
        openNow.delete(ev.c);
      }
    }
    let value = settled;
    for (const c of openNow) value += worth(c, markAt(prices.get(c.symbol) ?? [], t, c.entry));
    series.push({ at: t, value });
  }
  // Events after the last whole hour (a call in the last few minutes).
  while (e < events.length) {
    const ev = events[e++];
    if (ev.kind === "open") {
      margin.set(ev.c.id, settled * share);
      openNow.add(ev.c);
    } else {
      const m = margin.get(ev.c.id) ?? settled * share;
      ev.c.usd = (m * ev.c.pct!) / 100;
      settled += ev.c.usd;
      openNow.delete(ev.c);
    }
  }

  // Now, at live marks.
  const open: OpenTrade[] = [];
  let value = settled;
  let notional = 0;
  let held = 0;
  for (const c of openNow) {
    const mark = (await live(c.symbol)) ?? markAt(prices.get(c.symbol) ?? [], now, c.entry);
    const m = margin.get(c.id)!;
    const usd = worth(c, mark);
    value += usd;
    const size = m * c.leverage * (mark / c.entry);
    notional += size;
    held += m;
    open.push({
      id: c.id,
      symbol: c.symbol,
      side: c.side,
      leverage: c.leverage,
      at: c.at,
      entry: c.entry,
      mark,
      margin: m,
      notional: size,
      pct: (usd / m) * 100,
      usd,
      tp: c.tp,
    });
  }
  series.push({ at: now, value });

  const closed = list.filter((c) => c.closedAt != null && c.pct != null);
  return {
    start,
    value,
    since,
    series,
    open: open.sort((a, b) => b.at - a.at),
    exposure: { notional, margin: held, multiple: value > 0 ? notional / value : 0 },
    wins: closed.filter((c) => c.pct! > 0).length,
    losses: closed.filter((c) => c.pct! <= -EVEN_PCT).length,
    even: closed.filter((c) => c.pct! <= 0 && c.pct! > -EVEN_PCT).length,
    closed: closed.length,
    calls: list.length,
    trades: list.map((c) => ({ ...c, margin: margin.get(c.id) ?? 0 })),
  };
}

/* —— Logos ——
   Phoenix's market logos, fetched by the server once and served from here as
   PNGs: the visitor's browser never asks Phoenix's CDN, and a third party's
   SVG is never served from this origin, where opened directly it could run. */

const logos = new Map<string, Promise<Buffer | null>>();

export function logoPng(symbol: string, uri: string | null): Promise<Buffer | null> {
  const held = logos.get(symbol);
  if (held) return held;
  const png = (async () => {
    if (!uri || !/^https:\/\/phoenixcdn\.trade\//.test(uri)) return null;
    const res = await fetch(uri, { signal: AbortSignal.timeout(10_000) });
    if (!res.ok) return null;
    const raw = Buffer.from(await res.arrayBuffer());
    if (raw.length > 512 * 1024) return null;
    return sharp(raw, { density: 300 }).resize(96, 96, { fit: "contain", background: { r: 0, g: 0, b: 0, alpha: 0 } }).png().toBuffer();
  })().catch(() => {
    logos.delete(symbol);
    return null;
  });
  logos.set(symbol, png);
  return png;
}
