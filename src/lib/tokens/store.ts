import { mkdirSync, readFileSync, writeFileSync } from "fs";
import path from "path";
import {
  TOKEN_INDEX_FILE,
  TOKEN_INDEX_INTERVAL_MS,
  TOKEN_PINNED_MINTS,
  TOKEN_PRICE_TTL_MS,
  TOKEN_TRENDING_SHARE,
} from "../../config";
import {
  RailAssets,
  TokenKind,
  TokenList,
  TokenPage,
  TokenQuote,
  TokenRecord,
  TopToken,
} from "../../types";
import { fetchPrice } from "./helius";
import { hasIcon, restoreIcons, syncIcons } from "./icons";
import { fetchTokenRecords } from "./jupiter";
import { MAX_CANDIDATES, TokenIndex, matchTokens } from "./match";
import {
  refreshTicks,
  restoreTicks,
  ticksFresh,
  ticksUpdatedAt,
} from "./ticks";

/**
 * The token index: built hourly from Jupiter, refreshed per-mint from Helius on
 * demand, and queried synchronously so a search never waits on it.
 */

let records: TokenRecord[] = [];
let index: TokenIndex = {
  bySymbol: new Map(),
  byName: new Map(),
  byMint: new Map(),
};
let updatedAt = 0;
/** Verified records by 24h volume, highest first. Volume only changes on a rebuild. */
let ranked: TokenRecord[] = [];
/** What the home watchlist offers: everything ranked but stablecoins, whose tile would read $1.00 forever. */
let watchable: TokenRecord[] = [];
/** The wallet page's lists, each already in ranked order, so any page of one is a slice. */
let lists = new Map<TokenList, TokenRecord[]>();
/**
 * The tokens with a price page of their own (src/seo.ts), busiest first:
 * every verified one, and those named by hand (TOKEN_PINNED_MINTS). Wider
 * than `ranked`, which wants a day's volume as well: a quiet token still has
 * a price worth looking up.
 */
let paged: TokenRecord[] = [];
/**
 * The wallet page's two short lists under the portfolio. Movers: everything
 * indexed but stablecoins, busiest first, unverified ones too (the index
 * only takes those with a real market, TOKEN_MIN_LIQUIDITY_USD). New: the
 * same, youngest market first.
 */
let movers: TokenRecord[] = [];
let fresh: TokenRecord[] = [];

/** In-flight price refreshes, keyed by mint, so N searches cause one fetch. */
const inFlight = new Map<string, Promise<void>>();

function buildIndex(list: TokenRecord[]): TokenIndex {
  const bySymbol = new Map<string, TokenRecord[]>();
  const byName = new Map<string, TokenRecord[]>();
  const byMint = new Map<string, TokenRecord>();

  /** Push once — a record whose alias equals its own symbol must not double up. */
  const add = (map: Map<string, TokenRecord[]>, key: string, rec: TokenRecord) => {
    const bucket = map.get(key);
    if (!bucket) map.set(key, [rec]);
    else if (!bucket.includes(rec)) bucket.push(rec);
  };

  for (const rec of list) {
    byMint.set(rec.mint, rec);
    add(bySymbol, rec.symbol.toUpperCase(), rec);
    add(byName, rec.name.toLowerCase(), rec);
    // Aliases go into both maps; an equity's ticker alias competes with real
    // symbols, which is exactly what lets the ambiguity guard adjudicate it.
    for (const alias of rec.aliases ?? []) {
      add(bySymbol, alias.toUpperCase(), rec);
      add(byName, alias.toLowerCase(), rec);
    }
  }

  return { bySymbol, byName, byMint };
}

function adopt(list: TokenRecord[]): void {
  records = list;
  index = buildIndex(list);
  ranked = list.filter((r) => r.verified && (r.volume24h ?? 0) > 0).sort(byVolume);
  lists = buildLists(ranked, list.filter((r) => TOKEN_PINNED_MINTS.has(r.mint)));
  watchable = ranked.filter((r) => !isStable(r));
  paged = list.filter((r) => r.verified || TOKEN_PINNED_MINTS.has(r.mint)).sort(byVolume);
  const traded = list.filter((r) => !isStable(r));
  movers = traded.filter((r) => (r.volume24h ?? 0) > 0).sort(byVolume);
  fresh = traded.filter((r) => r.bornAt != null).sort((a, b) => b.bornAt! - a.bornAt! || byVolume(a, b));
  updatedAt = Date.now();
}

/** The tokens with a price page, busiest first; a new array each rebuild. */
export function pagedTokens(): readonly TokenRecord[] {
  return paged;
}

/** One indexed token by mint, whatever its kind. */
export function tokenByMint(mint: string): TokenRecord | undefined {
  return index.byMint.get(mint);
}

/**
 * Busiest first, and by mint between equals, so the order is total and a page
 * can say exactly where it ended.
 */
function byVolume(a: TokenRecord, b: TokenRecord): number {
  return (b.volume24h ?? 0) - (a.volume24h ?? 0) || (a.mint < b.mint ? -1 : a.mint > b.mint ? 1 : 0);
}

// —— Disk snapshot ——

function loadSnapshot(): boolean {
  try {
    const raw = readFileSync(TOKEN_INDEX_FILE, "utf8");
    const parsed = JSON.parse(raw) as {
      updatedAt?: number;
      records?: TokenRecord[];
      ticksAt?: number;
    };
    if (!Array.isArray(parsed.records) || !parsed.records.length) return false;
    // Snapshots written before checkedAt existed fall back to priceAt.
    for (const rec of parsed.records) {
      if (typeof rec.checkedAt !== "number") rec.checkedAt = rec.priceAt;
    }
    adopt(parsed.records);
    updatedAt = Number(parsed.updatedAt) || 0;
    // Ticks outlive a restart: they came down with the snapshot, and pulling a
    // thousand series again every time the dev server respawns would be rude
    // to an endpoint that costs us nothing.
    restoreTicks(parsed.ticksAt);
    return true;
  } catch {
    // Missing or corrupt snapshot is normal on a fresh box — rebuild instead.
    return false;
  }
}

function saveSnapshot(): void {
  try {
    mkdirSync(path.dirname(TOKEN_INDEX_FILE), { recursive: true });
    writeFileSync(
      TOKEN_INDEX_FILE,
      JSON.stringify({ updatedAt, ticksAt: ticksUpdatedAt(), records }),
      "utf8",
    );
  } catch (err) {
    console.warn("[tokens] snapshot write failed:", err);
  }
}

// —— Refresh ——

/**
 * Fraction of the previous index a rebuild must reach to be believed.
 *
 * fetchTokenRecords succeeds if *any* source answered, which is the right call
 * for resilience and the wrong one for adoption: when the verified list — much
 * the largest — times out and the small ones do not, the rebuild returns a
 * genuine but tiny index. Adopting it drops most of the site's price cards, and
 * saveSnapshot then writes that over the good copy, so a restart cannot recover
 * either. A rebuild this much smaller than what we already hold is treated as a
 * partial fetch rather than as news about the market.
 */
const MIN_REBUILD_RATIO = 0.5;

/**
 * A rebuild, with every pinned mint it missed taken from what is held.
 *
 * A pinned mint is in none of Jupiter's lists, so its own lookup is its only
 * way in, and one 429 there (as on a deploy's first rebuild) used to drop
 * $UTCC from search, Trending and every wallet holding it for the hour. The
 * record held stays instead, at its last price, until a lookup lands again.
 */
export function keepPinned(list: TokenRecord[], held: readonly TokenRecord[]): TokenRecord[] {
  const fresh = new Set(list.map((rec) => rec.mint));
  return [...list, ...held.filter((rec) => TOKEN_PINNED_MINTS.has(rec.mint) && !fresh.has(rec.mint))];
}

async function refreshIndex(): Promise<void> {
  try {
    const list = keepPinned(await fetchTokenRecords(), records);

    if (records.length && list.length < records.length * MIN_REBUILD_RATIO) {
      console.warn(
        `[tokens] rebuild returned ${list.length} mints against ${records.length} held;` +
          " treating as a partial fetch and keeping the current index",
      );
      return;
    }

    // A rebuild replaces every record object, but last hour's shapes are still
    // last hour's shapes — carry them across so cards keep their line while
    // the refresh below runs, rather than losing it for a few minutes an hour.
    //
    // The range travels with the shape. tickLo/tickHi are what turn the bytes
    // back into prices, so a shape carried without them still draws a card and
    // no longer values a portfolio — decodeTicks refuses it, every holding is
    // held flat, and the wallet page's line disappears. And because the rebuild
    // saves its snapshot on the next line, dropping them here did not cost one
    // hour of chart: it wrote a rangeless index to disk that every later boot
    // loaded and every later rebuild carried forward.
    const prior = new Map(records.filter((r) => r.ticks).map((r) => [r.mint, r]));
    for (const rec of list) {
      const was = prior.get(rec.mint);
      if (!was) continue;
      rec.ticks = was.ticks;
      rec.tickLo = was.tickLo;
      rec.tickHi = was.tickHi;
      rec.tickAt = was.tickAt;
    }

    adopt(list);
    saveSnapshot();
    console.log(`[tokens] indexed ${list.length} mints`);
  } catch (err) {
    // Keep serving the previous index; a stale price beats a broken card.
    console.warn("[tokens] index refresh failed:", err);
    return;
  }

  // Every indexed logo, busiest first, since the wallet page's filter can list any of them.
  void syncIcons([...records].sort((a, b) => (b.volume24h ?? 0) - (a.volume24h ?? 0)));

  // Outside the try on purpose: the line is decoration on top of a working
  // index, and the index is already adopted and saved by the time this runs.
  //
  // Freshness is a claim about the clock, so on its own it cannot see a shape
  // that arrived without its range — carried over from a snapshot written
  // before ranges were kept, say. Those are fresh and undecodable at the same
  // time, and left to the clock alone they are carried forward another hour
  // before anything re-encodes them. Re-encoding is the only way to acquire a
  // range, so a rangeless index is never fresh enough to skip. The same goes
  // for the hour the ticks end on, which came later still.
  const ranged = records.some((r) => r.ticks && r.tickLo != null && r.tickAt != null);
  if (ranged && ticksFresh()) return;
  await refreshTicks(records);
  saveSnapshot();
}

/**
 * Refresh one mint's price in the background. Deliberately not awaited by the
 * request path: the caller already has a usable price, and blocking a search on
 * a third-party RPC is exactly the latency this app exists to avoid.
 */
function refreshPrice(rec: TokenRecord): void {
  if (inFlight.has(rec.mint)) return;

  const task = (async () => {
    try {
      const price = await fetchPrice(rec.mint);
      if (price != null) {
        rec.price = price;
        rec.priceAt = Date.now();
      }
      // No live quote (unverified mint, no Helius URL, or no feed): leave
      // priceAt alone. Only checkedAt moves, so the age we show stays truthful
      // about the price we are actually serving.
    } catch (err) {
      console.warn(`[tokens] price refresh failed for ${rec.symbol}:`, err);
    } finally {
      // Back off for a full TTL either way — a failing mint must not re-ask on
      // every search.
      rec.checkedAt = Date.now();
      inFlight.delete(rec.mint);
    }
  })();

  inFlight.set(rec.mint, task);
}

// —— Public API ——

/**
 * Project the index entry down to what the client is allowed to see.
 *
 * `verified`, `liquidity` and price age stay server-side. Age in particular is
 * withheld deliberately: publishing it would let anyone read our refresh
 * cadence off the API, and suppressing it only in the UI would not have hidden
 * it.
 */
function toQuote(rec: TokenRecord): TokenQuote {
  return {
    mint: rec.mint,
    symbol: rec.symbol,
    name: rec.name,
    price: rec.price,
    ...(rec.change24h != null ? { change24h: rec.change24h } : {}),
    ...(rec.mcap != null ? { mcap: rec.mcap } : {}),
    ...(rec.decimals != null ? { decimals: rec.decimals } : {}),
    ...(rec.ticks ? { ticks: rec.ticks, tickLo: sig(rec.tickLo), tickHi: sig(rec.tickHi), tickAt: rec.tickAt } : {}),
  };
}

/** Six significant figures: far finer than one byte of the range resolves, at a third of the length. */
function sig(v: number | undefined): number | undefined {
  return v == null ? v : Number(v.toPrecision(6));
}

/**
 * Resolve a query to the quotes worth rendering, best first.
 *
 * Synchronous by design — it reads the in-memory index and returns whatever
 * prices are already cached, then kicks off live refreshes for the stale ones.
 * The search response is never delayed; the next search for the same tokens
 * gets the fresher numbers. Every card shown gets refreshed, not just the
 * leader: a stale price on the second card is exactly as wrong as on the first.
 */
export function lookupTokens(
  query: string,
  limit: number = MAX_CANDIDATES,
): TokenQuote[] {
  const recs = matchTokens(query, index, limit);
  const now = Date.now();

  for (const rec of recs) {
    if (now - rec.checkedAt > TOKEN_PRICE_TTL_MS) refreshPrice(rec);
  }

  return recs.map(toQuote);
}

/**
 * A live price for an indexed mint, fetched by someone else.
 *
 * Helius prices only verified mints, so an unverified one — $UTCC, any
 * pump.fun coin — otherwise holds the hourly rebuild's price all hour, and a
 * thin coin can move by half in that time. Holdings and the trade dialog both
 * read the index: a buyer who paid the market was shown having lost a third.
 */
export function notePrice(mint: string, price: number): void {
  const rec = index.byMint.get(mint);
  if (!rec || !Number.isFinite(price) || price <= 0) return;
  rec.price = price;
  rec.priceAt = rec.checkedAt = Date.now();
}

/**
 * Prices for mints the caller already knows the identity of.
 *
 * The inverse of lookupTokens: no matching, no ranking, no ambiguity to
 * adjudicate — a wallet's holdings arrive as mint addresses, and the only
 * question is what each one is worth. Mints the index does not carry are
 * absent from the result rather than guessed at, which is what lets the wallet
 * page count them instead of pricing them.
 *
 * Deliberately does not kick off per-mint refreshes the way lookupTokens does.
 * A portfolio can name fifty mints at once, and fifty on-demand price calls per
 * page load is a cost the hourly rebuild already covers.
 */
export function lookupMints(mints: string[]): Map<string, TokenRecord> {
  const out = new Map<string, TokenRecord>();
  for (const mint of mints) {
    const rec = index.byMint.get(mint);
    if (rec) out.set(mint, rec);
  }
  return out;
}

/**
 * What the tickers called out in posts trade at now, for the cards under them.
 *
 * Unlike lookupMints this refreshes the stale ones, as lookupTokens does: the
 * card is a claim about the price now, and a timeline names a handful of
 * mints that every reader shares, so each costs at most one call a minute
 * however many people are scrolling past it. Mints the index has dropped are
 * absent, and their cards with them.
 */
export function quoteMints(mints: string[]): TopToken[] {
  const now = Date.now();
  const out: TopToken[] = [];
  for (const mint of new Set(mints)) {
    const rec = index.byMint.get(mint);
    if (!rec) continue;
    if (now - rec.checkedAt > TOKEN_PRICE_TTL_MS) refreshPrice(rec);
    out.push(toTop(rec));
  }
  return out;
}

function toTop(rec: TokenRecord): TopToken {
  return {
    mint: rec.mint,
    symbol: rec.symbol,
    name: rec.name,
    price: rec.price,
    ...(rec.change24h != null ? { change24h: rec.change24h } : {}),
    ...(rec.decimals != null ? { decimals: rec.decimals } : {}),
    volume: rec.volume24h ?? 0,
    ...(hasIcon(rec.mint) ? { icon: true as const } : {}),
  };
}

/** The most-traded verified tokens, stablecoins and all. */
export function topTokens(limit: number): TopToken[] {
  return ranked.slice(0, limit).map(toTop);
}

/**
 * A stablecoin, or a deposit receipt for one. Jupiter's tags say so as of the
 * last rebuild (`stable`). Until one lands (a fresh box, a snapshot from
 * before the tag was kept, Jupiter not answering), and for any it misses, the
 * record gives itself away: it is named for the dollar, its symbol names
 * another currency, or it sits at a dollar, or a little over one where it
 * pays yield (CASH, USX, JUICED, PRIME), and did not move today. A stock can
 * sit still for a weekend, so it is never judged on stillness.
 */
export function isStable(rec: TokenRecord): boolean {
  if (rec.stable) return true;
  if (/usd/i.test(`${rec.symbol} ${rec.name}`) || /eur|chf|gbp/i.test(rec.symbol)) return true;
  return !rec.equity && rec.price > 0.98 && rec.price < 1.25 && Math.abs(rec.change24h ?? Infinity) < 0.5;
}

/**
 * What a record is. A snapshot written before kinds were kept carries none
 * until the rebuild that follows every boot lands; until then it answers from
 * what it does carry. A stablecoin by its looks is one whatever its tags say,
 * the same judgement that keeps it out of Trending.
 */
export function kindOf(rec: TokenRecord): TokenKind {
  if (isStable(rec)) return "stables";
  return rec.kind ?? (rec.equity ? "stocks" : "other");
}

/** Every list, in the order the wallet page and the rail offer them. */
export const TOKEN_LISTS: readonly TokenList[] = ["trending", "stocks", "memes", "rwas", "majors", "defi"];

export function isTokenList(key: string): key is TokenList {
  return (TOKEN_LISTS as readonly string[]).includes(key);
}

/**
 * The lists, from a ranking already in order. Built once per rebuild, so a
 * request only ever slices. Trending is the busiest twentieth of everything
 * that is not a stablecoin, whatever its kind; each other list is one kind, all of
 * it, busiest first. `pinned` are mints named by hand, $UTCC: first on
 * Trending whatever their volume, since it is our own coin on our own page,
 * and on their kind's list at their place by volume.
 */
export function buildLists(
  order: readonly TokenRecord[],
  pinned: readonly TokenRecord[] = [],
): Map<TokenList, TokenRecord[]> {
  const out = new Map<TokenList, TokenRecord[]>(TOKEN_LISTS.map((key) => [key, []]));
  const traded = order.filter((rec) => !isStable(rec));
  const busiest = traded.slice(0, Math.ceil(traded.length * TOKEN_TRENDING_SHARE));
  out.set("trending", [...pinned, ...busiest.filter((rec) => !pinned.includes(rec))]);
  const extra = pinned.filter((rec) => !isStable(rec) && !traded.includes(rec));
  for (const rec of extra.length ? [...traded, ...extra].sort(byVolume) : traded) {
    const kind = kindOf(rec);
    // Stablecoins are already out, and the unsorted rest has no list.
    if (isTokenList(kind)) out.get(kind)!.push(rec);
  }
  return out;
}

/** Where a page ended: the last row's volume and mint, which byVolume orders by. */
function cursor(rec: TokenRecord): string {
  return `${rec.volume24h ?? 0}_${rec.mint}`;
}

/**
 * The first row after a cursor, by binary search on the list's own order.
 *
 * A cursor rather than an offset because the lists are rebuilt every hour: an
 * offset taken before a rebuild lands somewhere else after it, and the next
 * page repeats rows or skips them. A cursor names a place in the order, which
 * outlives the rows around it. Unreadable, it is past the end.
 *
 * The first `head` rows stand ahead of the order (Trending's pinned mints), so
 * one of those is found by name and the search covers only the rest.
 */
function resume(list: readonly TokenRecord[], after: string, head: number): number {
  const cut = after.lastIndexOf("_");
  const volume = Number(after.slice(0, cut));
  const mint = after.slice(cut + 1);
  if (cut < 1 || !Number.isFinite(volume) || !mint) return list.length;
  const pinned = list.slice(0, head).findIndex((rec) => rec.mint === mint);
  if (pinned >= 0) return pinned + 1;
  let lo = head;
  let hi = list.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    const rec = list[mid];
    const v = rec.volume24h ?? 0;
    if (v > volume || (v === volume && rec.mint <= mint)) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}

/** One page of a list, from its start or from a cursor; `head` as resume has it. */
export function pageOf(list: readonly TokenRecord[], after: string, limit: number, head = 0): TokenPage {
  const start = after ? resume(list, after, head) : 0;
  const rows = list.slice(start, start + limit);
  const last = rows[rows.length - 1];
  return {
    tokens: rows.map(toTop),
    total: list.length,
    ...(last && start + rows.length < list.length ? { after: cursor(last) } : {}),
  };
}

/** A page of one of the wallet page's lists. */
export function listTokens(key: TokenList, after: string, limit: number): TokenPage {
  const list = lists.get(key) ?? [];
  let head = 0;
  // buildLists puts the pinned mints at the top of Trending, and only there.
  if (key === "trending") while (head < list.length && TOKEN_PINNED_MINTS.has(list[head].mint)) head += 1;
  return pageOf(list, after, limit, head);
}

/** A page of what the home watchlist's menu offers, busiest on Jupiter first. */
export function watchTokens(after: string, limit: number): TokenPage {
  return pageOf(watchable, after, limit);
}

/** Movers or New from `from` up to `to`, the wallet page's lists under the portfolio. */
export function featuredTokens(key: "movers" | "new", from: number, to: number): TopToken[] {
  if (key === "movers") return movers.slice(from, to).map(toTop);
  return fresh.slice(from, to).map((rec) => ({ ...toTop(rec), bornAt: rec.bornAt }));
}

/** How long every list is. */
export function listCounts(): Record<TokenList, number> {
  const out = {} as Record<TokenList, number>;
  for (const key of TOKEN_LISTS) out[key] = lists.get(key)?.length ?? 0;
  return out;
}

/** The top of Trending, for Social's rail. */
export function railAssets(limit: number): RailAssets {
  const list = lists.get("trending") ?? [];
  return { count: list.length, tokens: list.slice(0, limit).map(toTop) };
}

/**
 * The wallet page's filter: every indexed token whose mint, symbol or name
 * matches, closest first, then verified, then by volume.
 */
export function searchTokens(raw: string, limit: number): TopToken[] {
  const q = raw.trim().replace(/^\$/, "").toLowerCase();
  if (!q) return topTokens(limit);
  const hits: { rec: TokenRecord; rank: number }[] = [];
  for (const rec of records) {
    const sym = rec.symbol.toLowerCase();
    const name = rec.name.toLowerCase();
    const rank =
      rec.mint === raw.trim() || sym === q
        ? 0
        : sym.startsWith(q)
          ? 1
          : name.startsWith(q)
            ? 2
            : name.includes(q) || sym.includes(q)
              ? 3
              : -1;
    if (rank >= 0) hits.push({ rec, rank });
  }
  hits.sort(
    (a, b) =>
      a.rank - b.rank ||
      Number(b.rec.verified) - Number(a.rec.verified) ||
      (b.rec.volume24h ?? 0) - (a.rec.volume24h ?? 0) ||
      b.rec.liquidity - a.rec.liquidity,
  );
  return hits.slice(0, limit).map((hit) => toTop(hit.rec));
}

/** Single best quote, for callers that render exactly one cell. */
export function lookupToken(query: string): TokenQuote | null {
  return lookupTokens(query, 1)[0] ?? null;
}

/**
 * Retry schedule for a cold start with nothing to serve.
 *
 * The hourly cadence is right for keeping a working index fresh and badly wrong
 * for acquiring one: a container that boots while Jupiter is briefly unreachable
 * has no snapshot and no records, so every price card and the entire home strip
 * are blank — and the next attempt is an hour away. These back off from seconds
 * to minutes, so a blip costs a moment rather than the rest of the hour, and a
 * genuine outage is not hammered. Only used while the index is *empty*; once
 * anything is held, a stale price beats a retry storm and the hourly job resumes.
 */
const COLD_RETRY_MS = [5_000, 15_000, 60_000, 300_000];

/** Load any snapshot, then refresh now and hourly thereafter. */
/** The index from its last snapshot only, for a one-off script that resolves tickers (src/apps/cow/posts.ts). */
export function loadTokenSnapshot(): boolean {
  return loadSnapshot();
}

export function startTokenIndex(): void {
  restoreIcons();
  if (loadSnapshot()) {
    const age = Math.round((Date.now() - updatedAt) / 60_000);
    console.log(`[tokens] loaded ${records.length} mints from snapshot (${age}m old)`);
  }

  const timer = setInterval(() => void refreshIndex(), TOKEN_INDEX_INTERVAL_MS);
  // Don't hold the process open for the index alone.
  timer.unref();

  void (async () => {
    await refreshIndex();
    for (const delay of COLD_RETRY_MS) {
      if (records.length) return;
      console.warn(
        `[tokens] index still empty; retrying in ${Math.round(delay / 1000)}s` +
          " (no prices are being served until it fills)",
      );
      await new Promise((resolve) => {
        const t = setTimeout(resolve, delay);
        t.unref();
      });
      await refreshIndex();
    }
    if (!records.length) {
      console.error(
        "[tokens] index empty after every cold-start retry; falling back to the" +
          " hourly schedule. Search works; price cards and the home strip do not.",
      );
    }
  })();
}
