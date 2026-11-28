#!/usr/bin/env node
/**
 * Client build pipeline: readable source → minified public/
 *
 *   1. Bundle + minify JS with esbuild
 *   2. Minify CSS with lightningcss (esbuild fallback)
 *   3. Inline the CSS and the wordmark into the HTML, minify with html-minifier
 *   4. Copy static images
 *   5. Precompress everything the server serves compressed
 *   6. Report the budget against a TCP initial window
 *
 * Budget strategy (see brand.md):
 *   Only a document has to fit the *initial* window. Everything else is
 *   requested after the HTML has been parsed — and therefore after it has been
 *   ACKed — so it rides either a second connection with its own fresh window
 *   (HTTP/1.1) or one that slow start has already grown past ten segments
 *   (HTTP/2). Summing a document with its subresources measures a flight that
 *   never happens; each gets its own budget instead.
 *
 *   There are seven documents. The search shell is one; the wallet page is a
 *   second, with its own stylesheet and its own bundle, because it shares
 *   almost nothing with search and serving it app.css to use a tenth of it
 *   would cost more than the whole page weighs. Social is a third, for the
 *   same reason, and its document is capped at 14KB gzip. The login page is
 *   the fourth, and the smallest. Games, the list of games, is the fifth,
 *   Pinball the sixth, Snake the seventh, Fruit Slots the eighth,
 *   Shotgun the ninth, and Rally the tenth. The page a missing address gets is the last: no
 *   script, and one small sheet.
 */
import * as esbuild from "esbuild";
import { minify as minifyHtml } from "html-minifier-terser";
import { renderPdf } from "./legal-pdf.mjs";
import { createHash } from "crypto";
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
  watch as fsWatch,
} from "fs";
import { brotliCompressSync, constants, gzipSync } from "zlib";
import path from "path";
import { fileURLToPath } from "url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const root = path.join(__dirname, "..");
const clientDir = path.join(root, "client");
const outDir = path.join(root, "public");

/**
 * One TCP initial congestion window: 10 segments × 1460 B MSS (RFC 6928).
 * This much leaves the server before it has to wait for an ACK.
 */
const INIT_WINDOW = 14_600;

/**
 * The public origin, for the URLs a document has to spell out whole: its
 * canonical link and the cards a shared link unfurls into. Written into the
 * source as %SITE% and filled in here, at build time, because these pages
 * are files the server hands over as they are. The default is
 * src/config.ts DEFAULT_SITE_URL's, and SITE_URL overrides both the same
 * way: a staging build that sets it points its tags at itself.
 */
const SITE = (process.env.SITE_URL || "https://utopiango.com").replace(/\/+$/, "");

/**
 * The part of that window that is not ours to spend.
 *
 * HEADER_RESERVE — HTTP/1.1 response headers go on the wire uncompressed:
 * Date, ETag, Content-Type, Content-Encoding, Content-Length, Cache-Control,
 * Vary, Connection, Keep-Alive. ~300 B on this server's responses, rounded up.
 * HTTP/2 squeezes these with HPACK; budget the worse case.
 *
 * TICKER_RESERVE — the shell measured here still has an empty watchlist.
 * renderHomeTicker fills it per request with the three chosen tiles, and
 * renderFundPrices hangs the quote tokens' USD prices off the same tag for the
 * buy dialog to convert with. Each tile names its mint four times, and base58
 * compresses badly against the rest of the document: ~510 B gzipped,
 * measured. Reserved with slack so a build that passes here also passes on
 * the wire.
 */
const HEADER_RESERVE = 350;
const TICKER_RESERVE = 700;

/**
 * NEWS_RESERVE — the home page's four news cards (src/lib/news.ts), rendered
 * in per request on the home variant only: four topics, two headlines each,
 * clipped to 100 characters and linked by a short /news/go/<id> rather than
 * the publisher's URL. ~850 B gzipped measured; eight headlines at full
 * length, some in non-Latin scripts, would come to about 1,200.
 * Results pages carry an ad instead, never both, so the document reserves
 * the larger of the two.
 */
const NEWS_RESERVE = 1200;

/**
 * AD_RESERVE — a results page can carry one ad, rendered in per request by
 * src/social/ads.ts: about 300 B of markup around up to 224 characters of copy
 * and a 200-character link. Under 600 B once compressed, at the limits.
 */
const AD_RESERVE = 600;

/**
 * What any one first-flight response may weigh.
 *
 * Derived rather than picked. A document goes out on a cold connection and gets
 * the whole ten segments; a bundle discovered while parsing that document goes
 * out on a connection whose window has already grown past ten (HTTP/2, after
 * the document was ACKed) or on a second connection with a fresh ten
 * (HTTP/1.1). Both land in one flight under the same ceiling, so both are
 * measured against the same number.
 *
 * app.js used to carry a hardcoded 8,192 here, inherited from an older model
 * that summed every asset into a single flight and therefore had to ration the
 * window between them. That model is gone — see the strategy note at the top —
 * but the number outlived it and had become a ceiling with no physics behind
 * it. This bounds what a page costs to deliver.
 */
const FLIGHT = INIT_WINDOW - HEADER_RESERVE;

/**
 * The pages, each with the document that must paint off the first flight and
 * the bundles that ride the second one. Budgets are gzip bytes.
 */
const PAGES = [
  {
    name: "Search",
    doc: {
      file: "index.html",
      // Less what the server injects per request; see TICKER_RESERVE, AD_RESERVE and NEWS_RESERVE.
      gzip: FLIGHT - TICKER_RESERVE - Math.max(AD_RESERVE, NEWS_RESERVE),
    },
    parallel: [{ file: "app.js", gzip: FLIGHT }],
  },
  {
    name: "Wallet",
    doc: { file: "wallet.html", gzip: FLIGHT },
    parallel: [{ file: "wallet.js", gzip: FLIGHT }],
  },
  {
    name: "Social",
    // Same results layout as search, so the document inlines that stylesheet.
    doc: { file: "social.html", gzip: Math.min(FLIGHT, 14 * 1024) },
    parallel: [{ file: "social.js", gzip: FLIGHT }],
  },
  {
    name: "Games",
    // The list of games: a document, and a script that only keeps it offline.
    doc: { file: "games.html", gzip: FLIGHT },
    parallel: [{ file: "games.js", gzip: FLIGHT }],
  },
  {
    name: "Pinball",
    // Only the document is held to the window. The game's bundle is the game
    // — its table, its physics and its renderer — and someone who opened it
    // came to play, so it is left to be as large as playing well takes.
    doc: { file: "pinball.html", gzip: FLIGHT },
    parallel: [],
  },
  {
    name: "Snake",
    doc: { file: "snake.html", gzip: FLIGHT },
    parallel: [{ file: "snake.js", gzip: FLIGHT }],
  },
  {
    name: "Fruit Slots",
    doc: { file: "slots.html", gzip: FLIGHT },
    parallel: [{ file: "slots.js", gzip: FLIGHT }],
  },
  {
    name: "Shotgun",
    // As Pinball: the document is held to the window, the game's bundle (the
    // wheel, the waves and every gun and turret in them) is left to be the game.
    doc: { file: "shotgun.html", gzip: FLIGHT },
    parallel: [],
  },
  {
    name: "Rally",
    // As Pinball: the document is held to the window, the game's bundle (the
    // course, the car, and the renderer that draws them) is left to be the game.
    doc: { file: "rally.html", gzip: FLIGHT },
    parallel: [],
  },
  {
    name: "Cow Trader",
    // A document like the Games list's, and its bundle: the vault, the
    // deposit form and Mark's calls, drawn from the API (client/apps).
    doc: { file: "cow.html", gzip: FLIGHT },
    parallel: [{ file: "cow.js", gzip: FLIGHT }],
  },
  {
    name: "Packages",
    doc: { file: "packages.html", gzip: FLIGHT },
    parallel: [{ file: "packages.js", gzip: FLIGHT }],
  },
  {
    name: "Not found",
    // The page an address nothing lives at gets (src/server.ts), with a 404.
    doc: { file: "404.html", gzip: FLIGHT },
    parallel: [],
  },
  {
    name: "Login",
    // The server renders a destination and two ?next= into it (src/pages.ts
    // renderAuth): a few dozen bytes, against a page that weighs a third of this.
    doc: { file: "auth.html", gzip: FLIGHT },
    parallel: [{ file: "auth.js", gzip: FLIGHT }],
  },
];

/**
 * The legal documents: readable HTML under client/legal/, published as the
 * PDFs the footer links to. Source name → built file and /Title.
 */
const LEGAL = [
  { src: "terms.html", out: "terms.pdf", title: "Utopian Contributors LLC — Terms of Service" },
  { src: "privacy.html", out: "privacy.pdf", title: "Utopian Contributors LLC — Privacy Policy" },
];

/**
 * What a document may weigh.
 *
 * Not a first-load budget — nobody fetches these until they click the footer,
 * by which point the connection's window has long since grown past ten
 * segments. It is a ceiling on drift: the base-14 fonts are what keep these
 * near 5 KB, and anything that quietly starts embedding a face would land here
 * an order of magnitude heavier.
 */
const LEGAL_MAX = 14_336;

/** Copied from client/ as they are: images, and the web app manifest. */
const STATIC_EXT = new Set([".png", ".svg", ".ico", ".webp", ".jpg", ".jpeg", ".webmanifest"]);

/**
 * Extensions the server looks for a precompressed sibling of. Kept in sync
 * with PRECOMPRESSED_EXT in src/server.ts.
 */
const PRECOMPRESS_EXT = new Set([".js", ".css", ".svg"]);

/**
 * Documents precompressed by name rather than by extension.
 *
 * index.html is deliberately absent: it is never served as a file. The server
 * holds it in memory, renders the price strip and the body class into it per
 * request, and compresses the result itself — a .br sibling of the unrendered
 * shell would be a copy with no prices and no referral accounts sitting in
 * public/ waiting for something to serve it by mistake. The wallet page has no
 * per-request content at all, so for it the file *is* the response.
 */
const PRECOMPRESS_HTML = ["wallet.html", "social.html", "auth.html", "games.html", "pinball.html", "snake.html", "slots.html", "shotgun.html", "rally.html", "cow.html", "packages.html"];

const watch = process.argv.includes("--watch");

mkdirSync(outDir, { recursive: true });

/**
 * A stylesheet a bundle injects itself (see injectStyles in js/ui.js),
 * imported as a minified string.
 *
 * It lives in a .css file rather than a template literal because esbuild
 * minifies code, not the text inside strings: a sheet written inline ships
 * every comment and indent it was written with.
 */
const cssText = {
  name: "css-text",
  setup(build) {
    build.onLoad({ filter: /\.css$/ }, async (args) => ({
      contents: await minifyCss(readFileSync(args.path, "utf8")),
      loader: "text",
    }));
  },
};

const jsOpts = {
  entryPoints: [path.join(clientDir, "js", "main.js")],
  outfile: path.join(outDir, "app.js"),
  bundle: true,
  minify: true,
  minifyWhitespace: true,
  minifyIdentifiers: true,
  minifySyntax: true,
  treeShaking: true,
  target: ["es2020"],
  format: "iife",
  legalComments: "none",
  plugins: [cssText],
  logLevel: watch ? "error" : "info",
};

/** The buy panel, built as its own bundle so app.js never carries it. */
const swapOpts = {
  ...jsOpts,
  entryPoints: [path.join(clientDir, "swap", "main.js")],
  outfile: path.join(outDir, "swap.js"),
};

/**
 * The wallet picker. Its own bundle rather than part of app.js because most
 * visitors never press Login, and rather than part of swap.js because the
 * wallet page needs it without needing a quote engine.
 */
const connectOpts = {
  ...jsOpts,
  entryPoints: [path.join(clientDir, "connect", "main.js")],
  outfile: path.join(outDir, "connect.js"),
};

/**
 * The QR encoder. Its own bundle rather than part of swap.js because the code
 * only exists for the crossing a page cannot make by itself — a desktop screen
 * to a phone's camera — and everyone trading on the device they are already
 * holding never draws one. See client/qr/main.js.
 */
const qrOpts = {
  ...jsOpts,
  entryPoints: [path.join(clientDir, "qr", "main.js")],
  outfile: path.join(outDir, "qr.js"),
};

/**
 * The home watchlist's menu (client/js/watch.js). Its own bundle so app.js
 * stays inside its window: only someone changing the three assets fetches it.
 */
const watchOpts = {
  ...jsOpts,
  entryPoints: [path.join(clientDir, "watch", "main.js")],
  outfile: path.join(outDir, "watch.js"),
};

/** The wallet page's recovery-phrase dialog. */
const keysOpts = {
  ...jsOpts,
  entryPoints: [path.join(clientDir, "keys", "main.js")],
  outfile: path.join(outDir, "keys.js"),
};

/**
 * The Log in dialog, for every page: fetched the first time someone presses
 * Log in.
 */
const loginOpts = {
  ...jsOpts,
  entryPoints: [path.join(clientDir, "login", "main.js")],
  outfile: path.join(outDir, "login.js"),
};

/**
 * The offline panel and the grey logo, on every page; see client/offline. Its
 * own <script defer> after the page's bundle rather than part of it, so no
 * page's first flight carries it.
 */
const offlineOpts = {
  ...jsOpts,
  entryPoints: [path.join(clientDir, "offline", "main.js")],
  outfile: path.join(outDir, "offline.js"),
};

/** The install panel, fetched on phones only; see client/js/pwa.js. */
const installOpts = {
  ...jsOpts,
  entryPoints: [path.join(clientDir, "install", "main.js")],
  outfile: path.join(outDir, "install.js"),
};

/**
 * The service worker. At a fixed URL with no ?v=, unlike every other bundle:
 * the browser finds a new version by fetching this same address and comparing
 * bytes, and a worker's URL also sets how much of the site it controls.
 */
const swOpts = {
  ...jsOpts,
  entryPoints: [path.join(clientDir, "sw", "main.js")],
  outfile: path.join(outDir, "sw.js"),
};

/**
 * The wallet page's Movers and New rows, below the fold: their paging is
 * fetched as the page starts rather than carried in wallet.js's first flight.
 */
const rowsOpts = {
  ...jsOpts,
  entryPoints: [path.join(clientDir, "rows", "main.js")],
  outfile: path.join(outDir, "rows.js"),
};

/** The wallet page's own bundle. Shares helpers with app.js, not bytes. */
const walletOpts = {
  ...jsOpts,
  entryPoints: [path.join(clientDir, "wallet", "main.js")],
  outfile: path.join(outDir, "wallet.js"),
};

/**
 * A profile's Pay dialog, fetched by social.js on the first press. It draws
 * with the trade form's sheet (swap/form.css), bundled across, and asks qr.js
 * for its code like the trade dialog does.
 */
const payOpts = {
  ...jsOpts,
  entryPoints: [path.join(clientDir, "pay", "main.js")],
  outfile: path.join(outDir, "pay.js"),
};

/** Messenger, fetched by social.js on /social/c only. */
const chatOpts = {
  ...jsOpts,
  entryPoints: [path.join(clientDir, "chat", "main.js")],
  outfile: path.join(outDir, "chat.js"),
};

/**
 * The voice memo recorder, fetched by social.js the first time someone
 * presses the composer's microphone. It brings its own few rules, so neither
 * the document nor social.js carries a dialog most visitors never open.
 */
const recOpts = {
  ...jsOpts,
  entryPoints: [path.join(clientDir, "rec", "main.js")],
  outfile: path.join(outDir, "rec.js"),
};

/**
 * The desktop timeline's right column, fetched by social.js only on a screen
 * wide enough to show it. It brings its own rules, as the recorder does, so
 * a phone pays nothing for a column it never draws.
 */
const railOpts = {
  ...jsOpts,
  entryPoints: [path.join(clientDir, "rail", "main.js")],
  outfile: path.join(outDir, "rail.js"),
};

/**
 * Advertise: the campaign list, the editor and its preview, and checkout.
 * Fetched by social.js on /social/ads, on a wide screen only. It injects the
 * search sheet's ad rules (client/ad.css) for the preview, and its own.
 */
const adsOpts = {
  ...jsOpts,
  entryPoints: [path.join(clientDir, "ads", "main.js")],
  outfile: path.join(outDir, "ads.js"),
};

/**
 * The background under a profile photo, fetched by social.js when someone
 * picks one. Its gradient is src/social/backdrop.ts, the same file the server
 * draws a new account's picture with, bundled across rather than copied.
 */
const avatarOpts = {
  ...jsOpts,
  entryPoints: [path.join(clientDir, "avatar", "main.js")],
  outfile: path.join(outDir, "avatar.js"),
};

/**
 * The timeline's composer, fetched by social.js beside the posts for someone
 * signed in; signed out there is none, so nobody else fetches it.
 */
const composeOpts = {
  ...jsOpts,
  entryPoints: [path.join(clientDir, "compose", "main.js")],
  outfile: path.join(outDir, "compose.js"),
};

/**
 * The cards under a post that calls out a ticker ($SOL), fetched by social.js
 * the first time one is on screen. It brings its own rules, as the rail does.
 */
const coinsOpts = {
  ...jsOpts,
  entryPoints: [path.join(clientDir, "coins", "main.js")],
  outfile: path.join(outDir, "coins.js"),
};

/**
 * A search linked from a post, drawn under it as its tabs and first results:
 * fetched by social.js the first time a post or a draft links to one. It
 * brings its own rules, as the ticker cards do.
 */
const serpOpts = {
  ...jsOpts,
  entryPoints: [path.join(clientDir, "serp", "main.js")],
  outfile: path.join(outDir, "serp.js"),
};

/**
 * A post's photos, large, in a carousel: fetched by social.js the first time
 * a photo is tapped. It brings its own rules, as the ticker cards do.
 */
const photosOpts = {
  ...jsOpts,
  entryPoints: [path.join(clientDir, "photos", "main.js")],
  outfile: path.join(outDir, "photos.js"),
};

/** Friends, fetched by social.js on /social/friends only. */
const friendsOpts = {
  ...jsOpts,
  entryPoints: [path.join(clientDir, "friends", "main.js")],
  outfile: path.join(outDir, "friends.js"),
};

/** Notifications, fetched by social.js on /social/notifications only. */
const notesOpts = {
  ...jsOpts,
  entryPoints: [path.join(clientDir, "notes", "main.js")],
  outfile: path.join(outDir, "notes.js"),
};

/** Edit profile and its passkey and phrase dialogs, fetched by social.js on /social/edit only. */
const editOpts = {
  ...jsOpts,
  entryPoints: [path.join(clientDir, "edit", "main.js")],
  outfile: path.join(outDir, "edit.js"),
};

/** The Shop: badges and statuses, checkout, and choosing what to wear. Fetched by social.js on /social/shop only. */
const shopOpts = {
  ...jsOpts,
  entryPoints: [path.join(clientDir, "shop", "main.js")],
  outfile: path.join(outDir, "shop.js"),
};

/** The login page's bundle (client/auth): the page's form, and signing in by it. */
const authOpts = {
  ...jsOpts,
  entryPoints: [path.join(clientDir, "auth", "main.js")],
  outfile: path.join(outDir, "auth.js"),
};

/** The games list's bundle: registers the service worker, and nothing more. */
const gamesOpts = {
  ...jsOpts,
  entryPoints: [path.join(clientDir, "games", "main.js")],
  outfile: path.join(outDir, "games.js"),
};

/** Pinball's bundle: the table, its physics, and the leaderboard. */
const pinballOpts = {
  ...jsOpts,
  entryPoints: [path.join(clientDir, "pinball", "main.js")],
  outfile: path.join(outDir, "pinball.js"),
};

/** Snake's bundle: the rules, the board, and the leaderboard. */
const snakeOpts = {
  ...jsOpts,
  entryPoints: [path.join(clientDir, "snake", "main.js")],
  outfile: path.join(outDir, "snake.js"),
  // The apple's drawing, ic-apple.svg, as text in the bundle: there with the game offline, never a request of its own.
  loader: { ".svg": "text" },
};

/** Fruit Slots' bundle: the reels and the page around them; every spin is the server's. */
const slotsOpts = {
  ...jsOpts,
  entryPoints: [path.join(clientDir, "slots", "main.js")],
  outfile: path.join(outDir, "slots.js"),
};

/** Shotgun's bundle: the wheel, the zombie waves, and the page around them; all of it on the device. */
const shotgunOpts = {
  ...jsOpts,
  entryPoints: [path.join(clientDir, "shotgun", "main.js")],
  outfile: path.join(outDir, "shotgun.js"),
};

/** Rally's bundle: the course, the car, the renderer, and the page around them; all of it on the device. */
const rallyOpts = {
  ...jsOpts,
  entryPoints: [path.join(clientDir, "rally", "main.js")],
  outfile: path.join(outDir, "rally.js"),
};

/**
 * Cow Trader and Packages (client/apps): each page's bundle, and the one the
 * wallet page fetches below the fold for their rows and its drawer
 * (apps.js, published as window.__apps, as rows.js is).
 */
const cowOpts = {
  ...jsOpts,
  entryPoints: [path.join(clientDir, "cow", "main.js")],
  outfile: path.join(outDir, "cow.js"),
};
const packagesOpts = {
  ...jsOpts,
  entryPoints: [path.join(clientDir, "packages", "main.js")],
  outfile: path.join(outDir, "packages.js"),
};
/** Settings and Notifications (client/prefs): the sheets the home page's two buttons open, fetched on the first tap. */
const prefsOpts = {
  ...jsOpts,
  entryPoints: [path.join(clientDir, "prefs", "main.js")],
  outfile: path.join(outDir, "prefs.js"),
};
const appsOpts = {
  ...jsOpts,
  entryPoints: [path.join(clientDir, "apps", "wallet.js")],
  outfile: path.join(outDir, "apps.js"),
};

/** Social's own bundle. It shares nothing with search or the wallet page. */
const socialOpts = {
  ...jsOpts,
  entryPoints: [path.join(clientDir, "social", "main.js")],
  outfile: path.join(outDir, "social.js"),
};

/**
 * Drop the selectors that name a class or id this page never writes.
 *
 * `names` is every word in the page's built bundle and markup, which is a
 * superset of the classes and ids it can produce: esbuild keeps string
 * literals intact, so a class assembled in code still appears as its parts.
 * Only top-level compounds are judged. Anything inside :not() or :has() is
 * left alone, so a rule is removed only when it provably cannot match.
 *
 * @param {Set<string>} names
 */
function pruneVisitor(names) {
  const possible = (selector) =>
    selector.every((c) => !((c.type === "class" || c.type === "id") && !names.has(c.name)));
  return {
    Rule: {
      style(rule) {
        const selectors = rule.value.selectors.filter(possible);
        if (!selectors.length) return [];
        // Untouched rules are not handed back: there is nothing to change.
        if (selectors.length === rule.value.selectors.length) return undefined;
        rule.value.selectors = selectors;
        return withoutNulls(rule);
      },
    },
  };
}

/**
 * A rule lightningcss can read back.
 *
 * It hands a rule to the visitor with its absent optionals spelled out as
 * null — every var() comes as `{ name: { ident, from: null }, fallback: null }`
 * — and then refuses those same nulls on the way back in ("expected a
 * sequence, found ()"). One trimmed rule with a var() in it failed the whole
 * transform, and the fallback below cannot prune, so Social shipped every rule
 * of app.css. Absent is what it means by null, so the keys go.
 *
 * @template T
 * @param {T} value
 * @returns {T}
 */
function withoutNulls(value) {
  if (value && typeof value === "object") {
    for (const key in value) {
      if (value[key] === null) delete value[key];
      else withoutNulls(value[key]);
    }
  }
  return value;
}

/**
 * @param {string} source
 * @param {Set<string>} [names] prune to these class and id names
 * @returns {Promise<string>}
 */
async function minifyCss(source, names) {
  const css = fingerprintUrls(source);
  try {
    const { transform } = await import("lightningcss");
    const { code } = transform({
      filename: "app.css",
      code: Buffer.from(css),
      minify: true,
      targets: {
        chrome: 90 << 16,
        firefox: 90 << 16,
        safari: (14 << 16) | (1 << 8),
      },
      visitor: names ? pruneVisitor(names) : undefined,
    });
    return code.toString("utf8");
  } catch (err) {
    // Fallback if lightningcss native binary is unavailable. Said out loud,
    // because the fallback cannot prune and the page would silently grow.
    console.warn(`[css] lightningcss failed, using esbuild: ${err.message}`);
    const result = await esbuild.transform(css, {
      loader: "css",
      minify: true,
      target: ["chrome90", "firefox90", "safari14"],
    });
    return result.code;
  }
}

/** Short content hash for cache-busting query params. */
function contentHash(buf) {
  return createHash("sha256").update(buf).digest("hex").slice(0, 8);
}

/**
 * Every url() in a stylesheet that names a file copyStatic ships, with that
 * file's ?v= content hash.
 *
 * Images are served for a week and Cloudflare holds them as long, on the
 * promise that a deploy changes the query string they are asked for by. A
 * url() with the bare name broke it: a new image under the old name
 * went on being served as the old one for days after it shipped. Anything
 * not in client/ (a route, say) is left as written.
 */
function fingerprintUrls(source) {
  return source.replace(/url\((["']?)\/([\w.-]+)\1\)/g, (match, quote, name) => {
    const file = path.join(clientDir, name);
    if (!existsSync(file)) return match;
    return `url(${quote}/${name}?v=${contentHash(readFileSync(file))}${quote})`;
  });
}

/**
 * Substitute exactly one match, or fail the build.
 *
 * Every caller here is rewriting a tag that first paint depends on. A pattern
 * that quietly stops matching would ship a page that still works but costs the
 * round trip we removed — the kind of regression no test catches.
 */
function replaceOnce(source, pattern, value, what) {
  if (!pattern.test(source)) {
    throw new Error(`build: no ${what} to replace in index.html (${pattern})`);
  }
  return source.replace(pattern, () => value);
}

/** Every document's <script src="/offline.js">, fingerprinted like the page's own bundle. */
function fingerprintOffline(raw) {
  const v = contentHash(readFileSync(path.join(outDir, "offline.js")));
  return replaceOnce(raw, /src="\/offline\.js"/, `src="/offline.js?v=${v}"`, "offline.js src");
}

/**
 * Guard the two places the shell duplicates the client's own rendering.
 *
 * The shell ships the results-page loading chrome so a /?q= URL paints it a
 * round trip before app.js lands. That only buys anything while the shipped
 * markup and the markup the bundle renders are identical — the moment they
 * differ, the hand-off moves the page, which is exactly the shift the shipped
 * markup exists to prevent. Nothing at runtime would notice, so check here.
 */
function verifyLoadingChrome(html) {
  // Read as source, not imported: url.js is browser ESM in a CJS package, and
  // a build step has no business executing client code to look at a list.
  const urlSrc = readFileSync(path.join(clientDir, "js", "url.js"), "utf8");
  const tabs = urlSrc.match(/export const TABS[^=]*=\s*\[([\s\S]*?)\];/);
  if (!tabs) throw new Error("build: no TABS array found in client/js/url.js");

  const shipped = [
    ...html.matchAll(/<button type="button" class="tab[^"]*" disabled>([^<]+)<\/button>/g),
  ].map((m) => m[1]);
  const rendered = [
    ...tabs[1].matchAll(/\[\s*"[^"]*"\s*,\s*"([^"]*)"\s*\]/g),
  ].map((m) => m[1]);
  if (shipped.join("|") !== rendered.join("|")) {
    throw new Error(
      `build: the shell's tab bar ${JSON.stringify(shipped)} no longer matches ` +
        `TABS ${JSON.stringify(rendered)} in client/js/url.js — a results page ` +
        `would shift when render.js rebuilds the nav`,
    );
  }

  // dom.js reads WEB_SKEL out of #sk, so an empty one leaves it with nothing
  // to re-render after an images search.
  if (!/<div class="sk">/.test(html)) {
    throw new Error(
      "build: the shell has no skeleton blocks in #sk — dom.js sources " +
        "WEB_SKEL from there and would render an empty skeleton",
    );
  }
}

/**
 * The wordmark, as markup rather than a request.
 *
 * As an <img> it was a second round trip that the header's first paint waited
 * on; inlined it arrives with the document. Coordinates are rounded to 2 dp on
 * the way in — the source carries 4, which across a 55-unit viewBox drawn at
 * most 188 px wide is 0.017 px of precision at the very worst. The source file
 * keeps its full precision: scripts/og-image.mjs measures ink bounds off it.
 */
/**
 * A path's absolute commands (M L H V C Z) as relative ones, each step taken
 * from the last point as written, so every point lands where it was: only
 * the spelling changes. Steps are shorter numbers than positions, ".5" needs
 * no 0 and a minus needs no space, which takes a few hundred bytes off the
 * wordmark every page inlines. Anything else in a path is left as it is.
 *
 * @param {string} d
 */
function relativePath(d) {
  if (/[^MLHVCZmlhvcz\d.,\s-]/.test(d) || /[a-z]/.test(d.replace(/z/g, ""))) return d;
  const tokens = d.match(/[MLHVCZ]|-?\d*\.?\d+/gi) ?? [];
  const cents = (n) => Math.round(Number(n) * 100);
  const num = (c) => {
    const s = String(c / 100);
    return s.replace(/^(-?)0\./, "$1.");
  };
  const join = (nums) => nums.map(num).reduce((out, n) => (out && !n.startsWith("-") && !(n.startsWith(".") && /\.\d*$/.test(out)) ? `${out} ${n}` : out + n), "");
  let x = 0, y = 0, sx = 0, sy = 0, cmd = "", out = "";
  for (let i = 0; i < tokens.length; ) {
    if (/[A-Z]/i.test(tokens[i])) cmd = tokens[i++];
    const take = (n) => tokens.slice(i, (i += n)).map(cents);
    if (cmd === "Z" || cmd === "z") {
      out += "z";
      x = sx;
      y = sy;
      continue;
    }
    if (cmd === "M") {
      const [ax, ay] = take(2);
      out += `m${join([ax - x, ay - y])}`;
      x = sx = ax;
      y = sy = ay;
      cmd = "L";
    } else if (cmd === "L") {
      const [ax, ay] = take(2);
      out += `l${join([ax - x, ay - y])}`;
      [x, y] = [ax, ay];
    } else if (cmd === "H") {
      const [ax] = take(1);
      out += `h${join([ax - x])}`;
      x = ax;
    } else if (cmd === "V") {
      const [ay] = take(1);
      out += `v${join([ay - y])}`;
      y = ay;
    } else if (cmd === "C") {
      const [x1, y1, x2, y2, ax, ay] = take(6);
      out += `c${join([x1 - x, y1 - y, x2 - x, y2 - y, ax - x, ay - y])}`;
      [x, y] = [ax, ay];
    } else return d;
  }
  return out;
}

function inlineWordmark() {
  const svg = readFileSync(path.join(clientDir, "go-wordmark.svg"), "utf8")
    .replace(/-?\d*\.\d+/g, (n) => String(Number(Number(n).toFixed(2))))
    .replace(/ d="([^"]*)"/g, (_m, d) => ` d="${relativePath(d)}"`)
    .replace(/\s+/g, " ")
    .replace(/>\s+</g, "><")
    // Implied by the HTML parser for inline SVG; only needed in an XML document.
    .replace(/\s*xmlns="[^"]*"/, "")
    .trim();

  // The enclosing <a> already carries the accessible name, so announcing the
  // mark again would just read the same words twice.
  return svg.replace(/^<svg /, '<svg class="lg-mark" aria-hidden="true" ');
}

/**
 * A page's stylesheet, plus the header's and the account control's, then any
 * sheet only some pages need (search: the ad a results page can carry;
 * search and the wallet page: the price chart, chart.css).
 *
 * base.css goes in front of all of them: the surfaces buttons, chips and
 * fields are drawn on and the way they answer a press, so no page can drift
 * from another on either. It is the lowest layer, and each page's own sheet
 * (palette included) comes after it.
 *
 * header.css and acct.css are appended to every page's sheet rather than
 * living in any one of them, because every page wears the same header and a
 * second copy of its rules is a second chance for it to look different
 * depending on where you are standing. It is also what lets the wallet page
 * have the search header without inlining the rest of app.css.
 * Concatenated at build time rather than fetched as a second file: it is a few
 * hundred bytes, and both stylesheets are inlined into their document anyway.
 *
 * @param {string} name page stylesheet under client/
 * @param {string[]} extra
 */
async function buildCss(name, ...extra) {
  return minifyCss(
    ["base.css", name, "header.css", "acct.css", ...extra]
      .map((file) => readFileSync(path.join(clientDir, file), "utf8"))
      .join(""),
  );
}

/**
 * Social's sheet: the search sheet's layout, then its own rules, pruned.
 *
 * Social reuses the results layout — header, tabs, the two columns, the
 * panel, the footer — so it builds on app.css rather than keeping a copy that
 * would drift. Most of app.css is search's own (results, token card, images,
 * lightbox, the home tiles), and inlining it would put about 3KB of gzip on
 * every social load for rules that cannot match. Pruning against what the
 * page actually writes keeps the one source and drops the dead weight. It
 * runs after every bundle the page can load is built, since those bundles are
 * the list of names: not only social.js but each one social.html names to
 * fetch later, which write their own markup into this page and style it with
 * rules from these sheets (the rail's .mini, say). Messenger's rules ride in
 * this document, not in its bundle: a few hundred bytes of gzip, and no second
 * request before it can paint.
 */
/**
 * The bundles social.js fetches, by the data-* attribute on social.html's
 * <body> that carries each one's fingerprinted URL (see js/lazy.js).
 */
const SOCIAL_LAZY = {
  qr: "qr.js",
  py: "pay.js",
  ch: "chat.js",
  rc: "rec.js",
  rl: "rail.js",
  ad: "ads.js",
  av: "avatar.js",
  pw: "install.js",
  lg: "login.js",
  cp: "compose.js",
  cc: "coins.js",
  se: "serp.js",
  pv: "photos.js",
  sw: "swap.js",
  fr: "friends.js",
  nt: "notes.js",
  ed: "edit.js",
  sh: "shop.js",
};
const SOCIAL_BUNDLES = ["social.js", ...Object.values(SOCIAL_LAZY)];

function buildSocialCss() {
  return prunedCss(["base.css", "app.css", "header.css", "acct.css", "social.css"], SOCIAL_BUNDLES, "social.html");
}

/**
 * Stylesheets under client/, pruned to the names a document and its built
 * bundles write (see pruneVisitor).
 *
 * @param {string[]} sheets
 * @param {string[]} bundles built files under public/
 * @param {string} doc the document under client/
 */
async function prunedCss(sheets, bundles, doc) {
  const words = (text) => text.match(/[A-Za-z_][\w-]*/g) ?? [];
  const names = new Set([
    ...bundles.flatMap((file) => words(readFileSync(path.join(outDir, file), "utf8"))),
    ...words(readFileSync(path.join(clientDir, doc), "utf8")),
  ]);
  return minifyCss(sheets.map((name) => readFileSync(path.join(clientDir, name), "utf8")).join(""), names);
}

/**
 * The login page's sheet: base.css and header.css (the wordmark) around its
 * own, pruned to what the page writes. It has no
 * header row and no account control, so the rest of header.css, and acct.css,
 * never match.
 */
function buildAuthCss() {
  return prunedCss(["base.css", "auth.css", "header.css"], ["auth.js"], "auth.html");
}

async function buildHtml(css, jsHash, swapHash, connectHash, qrHash, loginHash, installHash, watchHash, prefsHash) {
  let raw = readFileSync(path.join(clientDir, "index.html"), "utf8");
  verifyLoadingChrome(raw);

  // The stylesheet was the only render-blocking subresource, and the browser
  // could not even discover it until the HTML had been parsed — a guaranteed
  // round trip before first paint whatever the file weighed. Inlined, the
  // shell paints off the first flight with nothing else in hand.
  raw = replaceOnce(
    raw,
    /<link rel="stylesheet" href="\/app\.css"\s*\/?>/,
    `<style>${css}</style>`,
    "stylesheet link",
  );
  raw = replaceOnce(
    raw,
    /<img\b[^>]*class="lg-mark"[^>]*\/>/,
    inlineWordmark(),
    "wordmark img",
  );
  // Fingerprint asset URLs so browsers/CDNs fetch the new build after deploy.
  raw = replaceOnce(
    raw,
    /src="\/app\.js"/,
    `src="/app.js?v=${jsHash}"`,
    "app.js src",
  );
  raw = fingerprintOffline(raw);
  // These are fetched by JS, not by a tag, so their hashes ride in attributes.
  raw = replaceOnce(
    raw,
    /data-sw="\/swap\.js"/,
    `data-sw="/swap.js?v=${swapHash}"`,
    "swap.js attribute",
  );
  raw = replaceOnce(
    raw,
    /data-cn="\/connect\.js"/,
    `data-cn="/connect.js?v=${connectHash}"`,
    "connect.js attribute",
  );
  raw = replaceOnce(
    raw,
    /data-qr="\/qr\.js"/,
    `data-qr="/qr.js?v=${qrHash}"`,
    "qr.js attribute",
  );
  raw = replaceOnce(
    raw,
    /data-lg="\/login\.js"/,
    `data-lg="/login.js?v=${loginHash}"`,
    "login.js attribute",
  );
  raw = replaceOnce(
    raw,
    /data-pw="\/install\.js"/,
    `data-pw="/install.js?v=${installHash}"`,
    "install.js attribute",
  );
  raw = replaceOnce(
    raw,
    /data-wl="\/watch\.js"/,
    `data-wl="/watch.js?v=${watchHash}"`,
    "watch.js attribute",
  );
  raw = replaceOnce(raw, /data-pf="\/prefs\.js"/, `data-pf="/prefs.js?v=${prefsHash}"`, "prefs bundle attribute");

  writeFileSync(path.join(outDir, "index.html"), await minifyDoc(raw));
}

/** One HTML minifier configuration, so the two documents cannot drift. */
function minifyDoc(raw) {
  return minifyHtml(raw.replaceAll("%SITE%", SITE), {
    collapseWhitespace: true,
    removeComments: true,
    removeRedundantAttributes: true,
    removeScriptTypeAttributes: true,
    // Smaller, and it gives the server one spelling of `hidden`/`disabled` to
    // match when it adjusts the shell's initial state per request.
    collapseBooleanAttributes: true,
    removeStyleLinkTypeAttributes: true,
    // lightningcss already minified the inlined CSS against explicit browser
    // targets. Running clean-css over its output would only risk lowering
    // syntax it understands better than clean-css does.
    minifyCSS: false,
    minifyJS: true,
    // Keep quotes — safer for attribute values
    removeAttributeQuotes: false,
    useShortDoctype: true,
  });
}

/**
 * The wallet page, built the same way the shell is and for the same reason:
 * its stylesheet is inlined so the page paints off the first flight, and its
 * two bundle URLs are fingerprinted so a deploy cannot be served stale ones.
 *
 * Unlike the shell it is never rendered per request — it carries no
 * server-side state, because the server does not know whose wallet it is. That
 * is what lets it be a plain precompressed file rather than a template.
 */
async function buildWalletHtml(css, walletHash, connectHash, swapHash, qrHash, keysHash, loginHash, installHash, rowsHash, appsHash) {
  let raw = readFileSync(path.join(clientDir, "wallet.html"), "utf8");

  raw = replaceOnce(
    raw,
    /<link rel="stylesheet" href="\/wallet\.css"\s*\/?>/,
    `<style>${css}</style>`,
    "wallet stylesheet link",
  );
  raw = replaceOnce(
    raw,
    /<img\b[^>]*class="lg-mark"[^>]*\/>/,
    inlineWordmark(),
    "wallet wordmark img",
  );
  raw = replaceOnce(
    raw,
    /src="\/wallet\.js"/,
    `src="/wallet.js?v=${walletHash}"`,
    "wallet.js src",
  );
  raw = fingerprintOffline(raw);
  raw = replaceOnce(
    raw,
    /data-cn="\/connect\.js"/,
    `data-cn="/connect.js?v=${connectHash}"`,
    "wallet connect.js attribute",
  );
  // Positions carry buy and sell controls, so this page opens the same trade
  // dialog the price cards do.
  raw = replaceOnce(
    raw,
    /data-sw="\/swap\.js"/,
    `data-sw="/swap.js?v=${swapHash}"`,
    "wallet swap.js attribute",
  );
  raw = replaceOnce(
    raw,
    /data-qr="\/qr\.js"/,
    `data-qr="/qr.js?v=${qrHash}"`,
    "wallet qr.js attribute",
  );
  raw = replaceOnce(
    raw,
    /data-ks="\/keys\.js"/,
    `data-ks="/keys.js?v=${keysHash}"`,
    "wallet keys.js attribute",
  );
  raw = replaceOnce(
    raw,
    /data-rw="\/rows\.js"/,
    `data-rw="/rows.js?v=${rowsHash}"`,
    "wallet rows.js attribute",
  );
  raw = replaceOnce(raw, /src="\/apps\.js"/, `src="/apps.js?v=${appsHash}"`, "wallet apps.js src");
  raw = replaceOnce(
    raw,
    /data-lg="\/login\.js"/,
    `data-lg="/login.js?v=${loginHash}"`,
    "wallet login.js attribute",
  );
  raw = replaceOnce(
    raw,
    /data-pw="\/install\.js"/,
    `data-pw="/install.js?v=${installHash}"`,
    "wallet install.js attribute",
  );

  writeFileSync(path.join(outDir, "wallet.html"), await minifyDoc(raw));
}

/**
 * Social's document: its pruned sheet inlined (see buildSocialCss), and the
 * wordmark inlined for the same reason it is on the other two documents: the
 * header should not wait on a second request.
 */
async function buildSocialHtml(css, hash) {
  let raw = readFileSync(path.join(clientDir, "social.html"), "utf8");
  raw = replaceOnce(
    raw,
    /<link rel="stylesheet" href="\/social\.css"\s*\/?>/,
    `<style>${css}</style>`,
    "social stylesheet link",
  );
  raw = replaceOnce(
    raw,
    /<img\b[^>]*class="lg-mark"[^>]*\/>/,
    inlineWordmark(),
    "social wordmark img",
  );
  raw = replaceOnce(
    raw,
    /src="\/social\.js"/,
    `src="/social.js?v=${hash("social.js")}"`,
    "social.js src",
  );
  raw = fingerprintOffline(raw);
  for (const [key, file] of Object.entries(SOCIAL_LAZY)) {
    raw = replaceOnce(
      raw,
      new RegExp(`data-${key}="/${file.replace(".", "\\.")}"`),
      `data-${key}="/${file}?v=${hash(file)}"`,
      `social ${file} attribute`,
    );
  }
  writeFileSync(path.join(outDir, "social.html"), await minifyDoc(raw));
}

/**
 * The login page, built as Social's is: its pruned sheet and the wordmark
 * inlined, its bundle fingerprinted. The server renders the mode and the
 * destination into it per URL (src/pages.ts renderAuth).
 */
async function buildAuthHtml(css, hash) {
  let raw = readFileSync(path.join(clientDir, "auth.html"), "utf8");
  raw = replaceOnce(
    raw,
    /<link rel="stylesheet" href="\/auth\.css"\s*\/?>/,
    `<style>${css}</style>`,
    "auth stylesheet link",
  );
  raw = replaceOnce(
    raw,
    /<img\b[^>]*class="lg-mark"[^>]*\/>/,
    inlineWordmark(),
    "auth wordmark img",
  );
  raw = replaceOnce(raw, /src="\/auth\.js"/, `src="/auth.js?v=${hash("auth.js")}"`, "auth.js src");
  raw = fingerprintOffline(raw);
  writeFileSync(path.join(outDir, "auth.html"), await minifyDoc(raw));
}

/**
 * The games list's document: its own sheet inlined, its one script
 * fingerprinted, and the marks its tiles are drawn with too (ic-*.svg and
 * the sheet's url()s), for
 * the reason fingerprintUrls gives: a new drawing under the bare name went on
 * being served as the old one.
 */
async function buildGamesHtml(hash) {
  let raw = readFileSync(path.join(clientDir, "games.html"), "utf8");
  // The account control's pills (acct.css) after the page's own sheet, which sets their colours.
  const sheet = ["games.css", "acct.css"].map((name) => readFileSync(path.join(clientDir, name), "utf8")).join("");
  const css = await minifyCss(fingerprintUrls(sheet));
  raw = replaceOnce(raw, /<link rel="stylesheet" href="\/games\.css"\s*\/?>/, `<style>${css}</style>`, "games stylesheet link");
  raw = replaceOnce(raw, /<img\b[^>]*class="lg-mark"[^>]*\/>/, inlineWordmark(), "games wordmark img");
  raw = replaceOnce(raw, /data-lg="\/login\.js"/, `data-lg="/login.js?v=${hash("login.js")}"`, "games login.js attribute");
  raw = replaceOnce(raw, /src="\/games\.js"/, `src="/games.js?v=${hash("games.js")}"`, "games.js src");
  let marks = 0;
  raw = raw.replace(/(src|srcset)="\/((?:game-[\w-]+\.webp)|(?:ic-[\w-]+\.svg))"/g, (match, attr, name) => {
    marks++;
    return `${attr}="/${name}?v=${contentHash(readFileSync(path.join(clientDir, name)))}"`;
  });
  if (!marks) throw new Error("games.html: no tile marks to fingerprint");
  writeFileSync(path.join(outDir, "games.html"), await minifyDoc(raw));
}

/**
 * Pinball's document: its own sheet inlined. It wears no search header and
 * no account control, so it takes none of their rules.
 */
async function buildPinballHtml(hash) {
  let raw = readFileSync(path.join(clientDir, "pinball.html"), "utf8");
  const css = await minifyCss(readFileSync(path.join(clientDir, "pinball.css"), "utf8"));
  raw = replaceOnce(raw, /<link rel="stylesheet" href="\/pinball\.css"\s*\/?>/, `<style>${css}</style>`, "pinball stylesheet link");
  raw = replaceOnce(raw, /src="\/pinball\.js"/, `src="/pinball.js?v=${hash("pinball.js")}"`, "pinball.js src");
  writeFileSync(path.join(outDir, "pinball.html"), await minifyDoc(raw));
}

/** Fruit Slots' document: like snake's, its own sheet inlined and nothing else. */
async function buildSlotsHtml(hash) {
  let raw = readFileSync(path.join(clientDir, "slots.html"), "utf8");
  const css = await minifyCss(readFileSync(path.join(clientDir, "slots.css"), "utf8"));
  raw = replaceOnce(raw, /<link rel="stylesheet" href="\/slots\.css"\s*\/?>/, `<style>${css}</style>`, "slots stylesheet link");
  raw = replaceOnce(raw, /src="\/slots\.js"/, `src="/slots.js?v=${hash("slots.js")}"`, "slots.js src");
  writeFileSync(path.join(outDir, "slots.html"), await minifyDoc(raw));
}

/**
 * Cow Trader's and Packages' documents: the page sheet, the apps' shared
 * sheet, the chart's and the account pills', all inlined; the wordmark
 * inlined; the script, login.js and the marks fingerprinted.
 */
async function buildAppHtml(key, hash) {
  let raw = readFileSync(path.join(clientDir, `${key}.html`), "utf8");
  const sheet = [path.join("apps", "apps-page.css"), path.join("apps", "apps.css"), "chart.css", "acct.css"]
    .map((name) => readFileSync(path.join(clientDir, name), "utf8"))
    .join("");
  const css = await minifyCss(fingerprintUrls(sheet));
  raw = replaceOnce(raw, /<link rel="stylesheet" href="\/apps-page\.css"\s*\/?>/, `<style>${css}</style>`, `${key} stylesheet link`);
  raw = replaceOnce(raw, /<img\b[^>]*class="lg-mark"[^>]*\/>/, inlineWordmark(), `${key} wordmark img`);
  raw = replaceOnce(raw, /data-lg="\/login\.js"/, `data-lg="/login.js?v=${hash("login.js")}"`, `${key} login.js attribute`);
  raw = replaceOnce(raw, new RegExp(`src="/${key}\\.js"`), `src="/${key}.js?v=${hash(`${key}.js`)}"`, `${key}.js src`);
  raw = raw.replace(/(href|src)="\/(ic-[\w-]+\.svg)"/g, (_m, attr, name) => `${attr}="/${name}?v=${contentHash(readFileSync(path.join(clientDir, name)))}"`);
  writeFileSync(path.join(outDir, `${key}.html`), await minifyDoc(raw));
}

/** Rally's document: like Shotgun's, its own sheet inlined and nothing else. */
async function buildRallyHtml(hash) {
  let raw = readFileSync(path.join(clientDir, "rally.html"), "utf8");
  const css = await minifyCss(readFileSync(path.join(clientDir, "rally.css"), "utf8"));
  raw = replaceOnce(raw, /<link rel="stylesheet" href="\/rally\.css"\s*\/?>/, `<style>${css}</style>`, "rally stylesheet link");
  raw = replaceOnce(raw, /src="\/rally\.js"/, `src="/rally.js?v=${hash("rally.js")}"`, "rally.js src");
  writeFileSync(path.join(outDir, "rally.html"), await minifyDoc(raw));
}

/** Shotgun's document: like snake's, its own sheet inlined and nothing else. */
async function buildShotgunHtml(hash) {
  let raw = readFileSync(path.join(clientDir, "shotgun.html"), "utf8");
  const css = await minifyCss(readFileSync(path.join(clientDir, "shotgun.css"), "utf8"));
  raw = replaceOnce(raw, /<link rel="stylesheet" href="\/shotgun\.css"\s*\/?>/, `<style>${css}</style>`, "shotgun stylesheet link");
  raw = replaceOnce(raw, /src="\/shotgun\.js"/, `src="/shotgun.js?v=${hash("shotgun.js")}"`, "shotgun.js src");
  writeFileSync(path.join(outDir, "shotgun.html"), await minifyDoc(raw));
}

/** Snake's document: like pinball's, its own sheet inlined and nothing else. */
async function buildSnakeHtml(hash) {
  let raw = readFileSync(path.join(clientDir, "snake.html"), "utf8");
  const css = await minifyCss(readFileSync(path.join(clientDir, "snake.css"), "utf8"));
  raw = replaceOnce(raw, /<link rel="stylesheet" href="\/snake\.css"\s*\/?>/, `<style>${css}</style>`, "snake stylesheet link");
  raw = replaceOnce(raw, /src="\/snake\.js"/, `src="/snake.js?v=${hash("snake.js")}"`, "snake.js src");
  writeFileSync(path.join(outDir, "snake.html"), await minifyDoc(raw));
}

/**
 * The page a missing address gets: client/info.css inlined, no script, and
 * the wordmark inline, as the login page wears it, so it costs no second
 * request.
 */
async function buildInfoHtml() {
  const css = await minifyCss(readFileSync(path.join(clientDir, "info.css"), "utf8"));
  let raw = readFileSync(path.join(clientDir, "404.html"), "utf8");
  raw = replaceOnce(raw, /<link rel="stylesheet" href="\/info\.css"\s*\/?>/, `<style>${css}</style>`, "404 stylesheet link");
  raw = replaceOnce(raw, /<img\b[^>]*class="lg-mark"[^>]*\/>/, inlineWordmark(), "404 wordmark img");
  writeFileSync(path.join(outDir, "404.html"), await minifyDoc(raw));
}

/** Typeset the legal documents into public/ as PDFs. */
function buildLegal() {
  for (const doc of LEGAL) {
    const src = path.join(clientDir, "legal", doc.src);
    if (!existsSync(src)) continue;
    writeFileSync(
      path.join(outDir, doc.out),
      renderPdf(readFileSync(src, "utf8"), doc.title),
    );
  }
}

/** Built documents, relative to public/. */
function legalFiles() {
  return LEGAL.map((d) => d.out).filter((f) => existsSync(path.join(outDir, f)));
}

function copyStatic() {
  for (const name of readdirSync(clientDir)) {
    const ext = path.extname(name).toLowerCase();
    if (!STATIC_EXT.has(ext)) continue;
    copyFileSync(path.join(clientDir, name), path.join(outDir, name));
  }
  // Every stylesheet lives inside its document now; drop anything an older
  // build left behind, so nothing can be served a copy the page does not use.
  for (const base of ["app.css", "wallet.css"]) {
    for (const stale of [base, `${base}.br`, `${base}.gz`]) {
      rmSync(path.join(outDir, stale), { force: true });
    }
  }
}

function brotli(buf) {
  return brotliCompressSync(buf, {
    params: {
      [constants.BROTLI_PARAM_QUALITY]: 11,
      [constants.BROTLI_PARAM_SIZE_HINT]: buf.length,
    },
  });
}

function gzip(buf) {
  return gzipSync(buf, { level: 9 });
}

/**
 * Write .br/.gz siblings for everything the server serves compressed.
 *
 * Doing it here rather than per request is what makes the numbers below the
 * numbers that actually go on the wire: compression() negotiates brotli and
 * then hardcodes quality 4, which on this project's CSS came out *worse* than
 * gzip -9. Quality 11 costs nothing at build time and the server just hands
 * the bytes over.
 */
function precompress() {
  for (const name of readdirSync(outDir)) {
    const ext = path.extname(name).toLowerCase();
    if (!PRECOMPRESS_EXT.has(ext) && !PRECOMPRESS_HTML.includes(name)) continue;
    const buf = readFileSync(path.join(outDir, name));
    for (const [suffix, compress] of [[".br", brotli], [".gz", gzip]]) {
      const out = compress(buf);
      const dest = path.join(outDir, name + suffix);
      // A sibling larger than the source would only cost the client bytes.
      if (out.length < buf.length) writeFileSync(dest, out);
      else rmSync(dest, { force: true });
    }
  }
}

/** Prints one line: the guardrail holds, in green, or what is over it, in red. */
function reportSize() {
  const over = [];
  const check = (file, n, max) => {
    if (n > max) over.push(`${file} (${n} B > ${max} B)`);
  };
  for (const { file, gzip: max } of PAGES.flatMap((page) => [page.doc, ...page.parallel])) {
    const p = path.join(outDir, file);
    if (existsSync(p)) check(file, gzip(readFileSync(p)).length, max);
  }
  // Already compressed: a PDF goes on the wire as it is.
  for (const file of legalFiles()) {
    check(file, readFileSync(path.join(outDir, file)).length, LEGAL_MAX);
  }

  const color = (code, line) =>
    process.stdout.isTTY ? `\x1b[${code}m${line}\x1b[0m` : line;
  if (over.length) {
    console.log(color(31, `Over the client guardrail: ${over.join(", ")}`));
    process.exitCode = 1;
    return;
  }
  console.log(color(32, "✓ Every document fits the client guardrail"));
  process.exitCode = 0;
}

async function buildAssets() {
  copyStatic();
  // CSS and JS first: each document inlines a stylesheet and fingerprints the
  // bundles it names.
  const built = await Promise.all([
    esbuild.build(offlineOpts),
    esbuild.build(installOpts),
    esbuild.build(swOpts),
    esbuild.build(jsOpts),
    esbuild.build(keysOpts),
    esbuild.build(loginOpts),
    esbuild.build(swapOpts),
    esbuild.build(connectOpts),
    esbuild.build(qrOpts),
    esbuild.build(watchOpts),
    esbuild.build(walletOpts),
    esbuild.build(rowsOpts),
    esbuild.build(recOpts),
    esbuild.build(railOpts),
    esbuild.build(adsOpts),
    esbuild.build(avatarOpts),
    esbuild.build(payOpts),
    esbuild.build(socialOpts),
    esbuild.build(chatOpts),
    esbuild.build(composeOpts),
    esbuild.build(coinsOpts),
    esbuild.build(serpOpts),
    esbuild.build(photosOpts),
    esbuild.build(friendsOpts),
    esbuild.build(notesOpts),
    esbuild.build(editOpts),
    esbuild.build(shopOpts),
    esbuild.build(authOpts),
    esbuild.build(gamesOpts),
    esbuild.build(pinballOpts),
    esbuild.build(snakeOpts),
    esbuild.build(slotsOpts),
    esbuild.build(shotgunOpts),
    esbuild.build(rallyOpts),
    esbuild.build(cowOpts),
    esbuild.build(packagesOpts),
    esbuild.build(appsOpts),
    esbuild.build(prefsOpts),
    buildCss("app.css", "ad.css", "chart.css"),
    buildCss("wallet.css", "chart.css"),
  ]);
  const [css, walletCss] = built.slice(-2);
  // After every bundle, because each one a page can load is its list of names.
  const [socialCss, authCss] = await Promise.all([buildSocialCss(), buildAuthCss()]);

  const hash = (file) => contentHash(readFileSync(path.join(outDir, file)));
  const connectHash = hash("connect.js");
  const swapHash = hash("swap.js");
  const qrHash = hash("qr.js");
  const loginHash = hash("login.js");
  const installHash = hash("install.js");

  await Promise.all([
    buildHtml(css, hash("app.js"), swapHash, connectHash, qrHash, loginHash, installHash, hash("watch.js"), hash("prefs.js")),
    buildWalletHtml(walletCss, hash("wallet.js"), connectHash, swapHash, qrHash, hash("keys.js"), loginHash, installHash, hash("rows.js"), hash("apps.js")),
    buildSocialHtml(socialCss, hash),
    buildAuthHtml(authCss, hash),
    buildGamesHtml(hash),
    buildPinballHtml(hash),
    buildSnakeHtml(hash),
    buildSlotsHtml(hash),
    buildShotgunHtml(hash),
    buildRallyHtml(hash),
    buildAppHtml("cow", hash),
    buildAppHtml("packages", hash),
    buildInfoHtml(),
  ]);
  buildLegal();
  precompress();
}

async function buildOnce() {
  await buildAssets();
  reportSize();
}

async function rebuildAll() {
  try {
    await buildAssets();
    reportSize();
  } catch (err) {
    console.error(err);
  }
}

if (watch) {
  // Initial build, then watch client/ for changes.
  await buildOnce();

  let timer = null;
  const schedule = () => {
    clearTimeout(timer);
    timer = setTimeout(rebuildAll, 40);
  };

  fsWatch(clientDir, { recursive: true }, (_event, filename) => {
    if (!filename) return;
    // Ignore editor swap/temp files
    if (filename.endsWith("~") || filename.endsWith(".swp")) return;
    console.log(`[watch] ${filename}`);
    schedule();
  });
  // The one source file a bundle takes from the server's side (see avatarOpts).
  fsWatch(path.join(root, "src", "social", "backdrop.ts"), () => {
    console.log("[watch] src/social/backdrop.ts");
    schedule();
  });

  console.log("Watching client/ …");
} else {
  await buildOnce();
}
