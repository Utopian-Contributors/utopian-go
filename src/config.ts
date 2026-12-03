import path from "path";

export const PORT = Number(process.env.PORT) || 3000;

/** Canonical public origin. The fallback when the env var is unset. */
const DEFAULT_SITE_URL = "https://utopiango.com";

/**
 * Public origin. Only used to absolutise the social card URL: crawlers are
 * inconsistent about resolving a relative `og:image` against the page, and X
 * in particular just shows no card at all.
 *
 * Defaulted rather than left empty. It was empty, and the deploy never set it
 * — so production shipped `content="/og.png"` and every link posted to X went
 * out bare. Nothing here is per-deploy secret: there is one canonical origin,
 * so it belongs in the code, and the env var stays for staging hosts that need
 * to point the tag at themselves. A dev build naming the production card is
 * harmless — no crawler ever reads a page served off localhost.
 */
export const SITE_URL = (process.env.SITE_URL || DEFAULT_SITE_URL).replace(/\/+$/, "");
export const BRAVE_API_KEY = process.env.BRAVE_API_KEY || "";

/**
 * How long a search may wait on Brave.
 *
 * Every other outbound call in this app is bounded; this one was not, and an
 * unbounded fetch on the request path is how a slow upstream turns into a
 * queue of held-open sockets rather than into an error page. Well past Brave's
 * normal latency, so a timeout means something is actually wrong — and api.ts
 * already renders that as a 502 with the token card still attached.
 */
export const BRAVE_TIMEOUT_MS = 8_000;
export const BRAVE_ENDPOINT = "https://api.search.brave.com/res/v1/web/search";
export const BRAVE_IMAGES_ENDPOINT =
  "https://api.search.brave.com/res/v1/images/search";

/**
 * Web results per request, and the last page Brave will serve.
 *
 * Upstream caps `count` at 20 and `offset` at 9, so at this page size the feed
 * can reach 100 results before there is nothing left to ask for. Ten rather
 * than twenty because it is the step the scroll pays for: a continuation page
 * carries results and nothing else (see normalize in lib/brave.ts), which puts
 * one at a few hundred bytes on the wire instead of a second full response.
 *
 * The images endpoint takes no offset at all, which is why the feed is a
 * web-tab feature rather than a whole-SERP one.
 */
export const BRAVE_PAGE_SIZE = 10;
export const BRAVE_MAX_OFFSET = 9;

// —— Solana token index ——

/**
 * Helius RPC URL (DAS-enabled). Used for live per-token price refresh via
 * `getAsset` + `showFungible`. Empty = index prices only, no live refresh.
 */
export const HELIUS_RPC_URL = process.env.HELIUS_RPC_URL || "";

/**
 * Jupiter Tokens V2. `lite-api` is the keyless free tier; `api.jup.ag` would
 * need an x-api-key header. Supplies the hourly identity + ranking index.
 */
export const JUP_TOKENS_ENDPOINT = "https://lite-api.jup.ag/tokens/v2";

/** Full index rebuild cadence. */
export const TOKEN_INDEX_INTERVAL_MS = 3_600_000;

/**
 * Per-mint price freshness. Helius caches prices ~10min upstream, so anything
 * below that is a soft floor — this only bounds how often we ask.
 */
export const TOKEN_PRICE_TTL_MS = 60_000;

/** Jupiter Price v3 on the keyless tier: up to 50 mints a call, priced at a named block. */
export const JUP_PRICE_ENDPOINT = "https://lite-api.jup.ag/price/v3";

/** How often the wallet page's watched prices are asked for (lib/tokens/live.ts): 12 calls a minute. */
export const LIVE_PRICE_MS = 5_000;

/** Mints in one Price v3 call; its own ceiling. */
export const LIVE_PRICE_BATCH = 50;

/** Live price fetches are best-effort; never let one hang a search. */
export const TOKEN_PRICE_TIMEOUT_MS = 4_000;

/** Index fetches are larger; give them more room but still bound them. */
export const TOKEN_INDEX_TIMEOUT_MS = 20_000;

/**
 * Everything the server keeps on disk: this cache, and the photos in
 * data/social. On Railway it is the one volume a service may mount.
 */
const CACHE_DIR = path.join(process.cwd(), "data", "cache");

/** Disk snapshot so a restart doesn't cold-start the index. */
export const TOKEN_INDEX_FILE = path.join(CACHE_DIR, "tokens.json");

// —— Wallet page ——

/** Rows in one page of the wallet page's lists; scrolling to the end asks for the next. */
export const TOKEN_TOP_COUNT = 30;

/**
 * The share of traded tokens, busiest first, that counts as Trending.
 * Stablecoins are left out before the cut: they top the ranking and move nowhere.
 */
export const TOKEN_TRENDING_SHARE = 0.05;

/** Thumbnails are a cache: kept across deploys, rebuilt by the next sync if lost. */
export const TOKEN_ICON_DIR = path.join(CACHE_DIR, "icons");

/**
 * The icons of the sites a token links to (its website, Telegram, Discord),
 * read from each site and kept by host name, drawn behind the wallet panel's
 * link tiles (src/lib/tokens/favicons.ts).
 */
export const FAVICON_DIR = path.join(CACHE_DIR, "favicons");

/** Edge of a stored site icon: drawn large in a tile, so larger than a token's. */
export const FAVICON_EDGE = 160;

/** How much of a page is read for the icons its head names. */
export const FAVICON_PAGE_BYTES = 256 * 1024;

/** Drawn at 24–32 CSS px, so 64 covers a 2x screen. */
export const TOKEN_ICON_EDGE = 64;

/**
 * The large copy at /icon/big/<mint>, for the logos drawn big: a home asset
 * tile's (96 CSS px) and the watchlist menu's (72). 256 covers a 96 on a
 * 2–3x screen; scaling the 64 up to it was what made them look pixelated.
 */
export const TOKEN_ICON_BIG_EDGE = 256;

/**
 * Meme-coin logos are often full-size PNGs or GIFs of 2–5 MB. At 1 MB about a
 * hundred of the index's logos never made a thumbnail.
 */
export const TOKEN_ICON_MAX_BYTES = 8 * 1_048_576;

/** An SVG is markup, so a big one is a lot of drawing rather than a lot of pixels. */
export const TOKEN_ICON_MAX_SVG_BYTES = 1_048_576;

/**
 * Logos come as big as 5742×5746. Decoding streams through the resize, so
 * that one costs ~130 ms and ~30 MB; a JPEG shrinks on load and costs less.
 */
export const TOKEN_ICON_MAX_PIXELS = 6144 * 6144;

export const TOKEN_ICON_TIMEOUT_MS = 8_000;

/** A logo rarely changes. */
export const TOKEN_ICON_TTL_MS = 7 * 86_400_000;

/** A failed logo is tried again on the next hourly sync. */
export const TOKEN_ICON_RETRY_MS = 50 * 60_000;

// —— 24h ticks ——

/**
 * Jupiter's chart data API — the candle series behind the line on a token
 * card. Separate host from the token index, keyless the same way.
 */
export const JUP_CHART_ENDPOINT = "https://datapi.jup.ag/v2/charts";

/**
 * 24 hourly candles is exactly a day, and about as many points as a line a
 * few hundred pixels wide can show apart. Finer would cost bytes on every
 * search response to draw detail nobody can see.
 */
export const TOKEN_TICKS_INTERVAL = "1_HOUR";
export const TOKEN_TICKS_COUNT = 24;

/**
 * Below half a day there is no day to draw. A brand-new mint has only a few
 * hours on the clock (onClock in lib/tokens/ticks.ts), and its card goes out
 * without a line rather than with one implying a history the token doesn't
 * have. A tokenized equity over a closed weekend is not short: its last close
 * holds across the whole day, flat, which is what its day was.
 */
export const TOKEN_TICKS_MIN_POINTS = 12;

/**
 * How stale a set of ticks has to be before an index rebuild refetches it.
 * Just under the index interval, so the hourly rebuild always refreshes but a
 * process restart — which also rebuilds the index — reuses the snapshot
 * instead of re-fetching a thousand series.
 */
export const TOKEN_TICKS_TTL_MS = 3_300_000;

/**
 * Series fetches per second, paced evenly rather than fired in a burst.
 *
 * The endpoint sits behind a burst limiter: a few hundred requests as fast as
 * the connection allows earns a 429 for the rest of the minute, which is how
 * a refresh ends up covering fifty tokens instead of every token. Measured
 * clean at 8/s sustained, so 6 leaves room and still walks the whole index in
 * about four minutes — a rounding error against an hourly job.
 */
export const TOKEN_TICKS_RPS = 6;

/**
 * Workers pulling from the queue. Only has to be deep enough that the pacing
 * above stays the constraint rather than round-trip latency.
 */
export const TOKEN_TICKS_CONCURRENCY = 6;

/** Attempts at a throttled series before giving up on it this hour. */
export const TOKEN_TICKS_RETRIES = 3;

/** One slow series must not stall the refresh behind it. */
export const TOKEN_TICKS_TIMEOUT_MS = 8_000;

// —— Swap referral ——

/**
 * Swap API V1. Keyless on lite-api; `api.jup.ag` would want an x-api-key.
 *
 * Keyless means shared: this host answers on a per-IP budget, and the hourly
 * token index (lib/tokens/jupiter.ts) spends from the same one. So
 * nothing on the request path may call it per visitor — a proxy in front of
 * this endpoint would put every visitor's traffic on the server's single IP and
 * starve the index, which is what every price card on the site is built from.
 * The browser calls it directly, once a wallet is connected, on its own budget.
 *
 * Two server callers do exist: the wallet page's detail panel, and trades a
 * Social account asks the server to sign. Both go through lib/jupiterGate.ts,
 * which holds every lite-api request from this IP to the budget below.
 */
export const JUP_SWAP_ENDPOINT = "https://lite-api.jup.ag/swap/v1";

/**
 * Our share of lite-api's per-IP limit, for every server-side call together.
 * Jupiter's keyless tier allows about 60 a minute; this stays under it.
 */
export const JUP_LITE_PER_MIN = 50;
export const JUP_LITE_BURST = 20;
/** Tokens only a trade may spend. A trade is two calls, quote and build. */
export const JUP_LITE_TRADE_RESERVE = 8;

/**
 * Referral account from https://referral.jup.ag. Kept for provenance — the swap
 * itself never sends it, since V1 takes the derived token account instead.
 *
 * Both spellings are read because the deployed .env uses the single-r variant.
 */
export const JUP_REFERRAL_ACCOUNT =
  process.env.JUP_REFERAL_ACCOUNT || process.env.JUP_REFERRAL_ACCOUNT || "";

/**
 * Referral *token* accounts that collect our cut — Swap V1's `feeAccount`.
 *
 * Each is a PDA of ["referral_ata", referralAccount, mint] under REFER4Zg…,
 * created once from the referral dashboard. Jupiter charges the fee on
 * whichever side of the trade matches the account it is handed, so we need one
 * per quote token rather than one per tradable token:
 *
 *   buy  SOL → BONK, pass the SOL account  → fee taken on the input  (SOL)
 *   sell BONK → SOL, pass the SOL account  → fee taken on the output (SOL)
 *
 * Both verified by simulation: a 1 SOL buy credits exactly 2,000,000 lamports
 * at 20 bps, and the sell direction credits the same account on the way back.
 * The quote's `platformFee` field reports the amount in the output mint even
 * when the charge lands on the input — trust the simulated balance delta, not
 * that field.
 *
 * Empty disables fees for that side; the swap still works, unattributed.
 */
export const JUP_FEE_ACCOUNT_SOL =
  process.env.JUP_FEE_ACCOUNT_SOL || process.env.JUP_FEE_ACCOUNT || "";
export const JUP_FEE_ACCOUNT_USDC = process.env.JUP_FEE_ACCOUNT_USDC || "";

/**
 * Integrator fee in basis points, charged to the user on each swap.
 *
 * Bounded at 100 (1%) because this is real money taken from someone buying —
 * a fat-fingered env var should cost us revenue, not overcharge a user. Note
 * this is the classic Swap V1 path, which has none of Ultra's 50–255 floor.
 */
export const JUP_FEE_BPS = (() => {
  const raw = process.env.JUP_FEE_BPS;
  // `Number(raw) || 20` reads an explicit "0" as absent, because 0 is falsy —
  // so turning the fee off for a promotion or a compliance request silently
  // kept charging 20 bps, and the boot log agreed with the env var while the
  // swap disagreed with both. Absent and unparseable fall back; a real number,
  // including zero, is honoured.
  if (raw == null || raw.trim() === "") return 20;
  const parsed = Number(raw);
  if (!Number.isFinite(parsed)) return 20;
  return Math.min(100, Math.max(0, parsed));
})();

/**
 * Liquidity floor for everything that isn't a tokenized real-world asset.
 *
 * A price card implies a real market, and a thin memecoin whose name collides
 * with an English word ("Bankcoin", "Bitcoin Pizza") would otherwise hijack
 * ordinary searches. Tokenized equities are exempt: their price comes from an
 * issuer tracking the underlying, not from AMM depth, so a quiet order book
 * doesn't make the quote wrong.
 */
export const TOKEN_MIN_LIQUIDITY_USD = 25_000;

/**
 * The newest transaction version this server reads. An RPC refuses the whole
 * request when any transaction in it is newer than this, so a page of history
 * fails, and the ad payment scan stalls on that payment and everything after
 * it. Version 1 is already a quarter of mainnet's traffic; the parsers read only
 * keys, balances and the parsed instructions, which it shares with 0. When
 * Solana adds another, the RPC's error names the number to put here.
 */
export const TX_VERSION = 1;

/** $UTCC, Utopian Contributor Coin: this project's own token (client/js/utcc.js). */
export const UTCC_MINT = "HGTXnhgyast5fJKhMcE4VgyeEVWhYKEsHxpZtpjhrYqA";

/**
 * Mints indexed by hand, whatever their depth.
 *
 * The floor above is aimed at tokens that would hijack a query they have no
 * claim to. A ticker nobody else uses, on the site the project itself runs,
 * hijacks nothing — so this is a named exemption rather than a lower floor,
 * which would let every thin memecoin through with it.
 *
 * These are also fetched individually: the hourly index is built from
 * Jupiter's verified, lst and top-traded lists, and a mint this small is in
 * none of them. See PINNED in lib/tokens/jupiter.ts, and keepPinned in
 * lib/tokens/store.ts, which keeps one a rebuild missed.
 */
export const TOKEN_PINNED_MINTS = new Set([UTCC_MINT]);

/**
 * Logos the app ships itself, by mint: client/<file>, which the build copies
 * into public/ and the site serves at /<file>. The icon sync's second place to
 * get one, after the URL in the token's metadata: $UTCC's is on IPFS, whose
 * gateways rate-limit or go down.
 */
export const TOKEN_OWN_ICONS = new Map([[UTCC_MINT, path.join(__dirname, "..", "public", "utcc.png")]]);

/**
 * The Terms of Service a new account agrees to, recorded against it at sign-up.
 * Bump it, to the date in client/legal/terms.html, whenever those terms change.
 */
export const TERMS_VERSION = "2026-09-27";

/**
 * UtopianGO's treasury: the wallet advertisers pay, in USDC, by Solana Pay,
 * and where Cow Trader's unlock and Packages' fee go. Unset, an ad can be
 * drafted and previewed but not checked out, and Cow Trader cannot be unlocked.
 */
export const TREASURY_WALLET = process.env.TREASURY_WALLET || "";

/**
 * Usernames, comma-separated, that may unlock Shop packs (src/social/shop.ts)
 * for themselves or anyone without paying. Read per request, so it is the
 * environment as the server was started with it.
 */
export function shopAdmins(): Set<string> {
  return new Set((process.env.SHOP_ADMINS || "").split(",").map((name) => name.trim().toLowerCase()).filter(Boolean));
}

// —— Home news (40 Newsroom) ——

/**
 * The 40 Newsroom key behind the home page's news cards (src/lib/news.ts).
 * Unset, the cards are left out and the home page reads as it did.
 * Indexed by string: a name that starts with a digit is no identifier.
 */
export const NEWS_API_KEY = process.env["40_NEWS_API_KEY"] || "";

export const NEWS_API_BASE = "https://app40.utopiango.com";

/** The cards and their photos, so a restart neither empties the row nor spends articles. */
export const NEWS_FILE = path.join(CACHE_DIR, "news.json");
export const NEWS_IMG_DIR = path.join(CACHE_DIR, "news");

/**
 * How often the cards are refreshed. Articles are a monthly quota of 10,000
 * shared by every key on the account; a refresh spends at most
 * NEWS_CARDS × NEWS_PER_TOPIC (12), only on what came out since the card's
 * newest story and nothing for a quiet topic, so every four hours is at most
 * ~2,200 a month, leaving the rest of the quota to the account's other keys.
 */
export const NEWS_REFRESH_MS = 4 * 60 * 60_000;

/** Cards on the home page: a 2 × 2 grid. */
export const NEWS_CARDS = 4;

/** Articles asked for per topic and refresh: what came out since, newest first. */
export const NEWS_PER_TOPIC = 3;

/** Headlines a card shows: two lines each fit a half-width card twice. */
export const NEWS_SHOWN = 2;

/**
 * Topics the home news menu offers to watch: the busiest on 40 Newsroom, as
 * many as one free /v1/topics call lists.
 */
export const NEWS_TOPICS = 100;

/**
 * Articles a day spent on topics someone chose to watch, over what the four
 * busiest cost: a watched card is brought up to date when a page shows it,
 * at most every NEWS_REFRESH_MS and only when its topic has news, until this
 * runs out for the day, and is then shown as it last stood. ~3,600 a month at
 * most, which with the busiest topics' ~2,200 stays well inside the quota.
 */
export const NEWS_PICK_DAILY = 120;

/** Photos are drawn at about half the 584px column, so 640 wide covers a 2x screen. */
export const NEWS_IMG_WIDTH = 640;

/**
 * Cow Trader's Phoenix builder (Flight): the bot's orders are routed through
 * it, so the builder fee goes to this authority's Phoenix account. Unset, they
 * go straight to Phoenix with no builder fee.
 */
export const PHX_BUILDER_AUTHORITY = process.env.PHX_BUILDER_AUTHORITY || "";

/** The builder fee in basis points, over the fee registered with Flight; unset keeps the registered one. */
export const PHX_FEE_BPS = /^\d+$/.test(process.env.PHX_FEE_BPS || "") ? BigInt(process.env.PHX_FEE_BPS!) : null;
