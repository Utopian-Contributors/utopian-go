/**
 * Offline: a page over the app that says the connection failed, with Retry,
 * and a grey logo for as long as what is on screen is not live.
 *
 * Every document loads this, deferred and after its own bundle, so none of the
 * pages' first-flight budgets carries it. The service worker (client/sw) does
 * the keeping; this is what the person sees of it:
 *
 *  - A page the worker served from its cache arrives marked with
 *    <meta name="ug-offline" content="<when it was fetched>" data-etag>.
 *  - A live page whose API calls start failing, or hanging, is told by the
 *    worker, which answers them from the cache and posts { ug: "offline",
 *    url, etag }; and { ug: "online", changed } if the network answers after
 *    all, with whether that answer holds anything the copy did not.
 *  - And the browser's own offline event, for the case it does know about.
 *
 * Any of them puts the panel up. Its x takes it down and leaves the last
 * synced state to read underneath, for the rest of that outage: closed once,
 * it stays closed on every page until the connection is back. The logo stays
 * grey meanwhile, so that state is never mistaken for live. Retry asks the
 * network directly (no-store, which the worker lets through) and reloads once
 * it answers.
 *
 * When the connection comes back by itself, the page reloads only if what
 * is on screen is actually out of date. Every copy shown has a tag, the hash
 * of the state it holds (src/state.ts); the server is asked about each by its
 * tag alone, and answers 304 and nothing more when the state is the same. One
 * 200 is a difference, and the page reloads to show the live state.
 *
 * It also makes moving between pages fluid: a tap on a link shows at once
 * (the loading bar, the link pressed), a page that opened from the worker's
 * copy has its live parts brought up to date when the network answers, and
 * the pages a page leads to are handed to the worker to keep ahead of the
 * first tap on them. See "Leaving the page" below.
 *
 * It also seeds the cache. A first visit runs before the worker is in charge,
 * and the first after an update under the old one, so nothing it fetched
 * went through the worker now in charge; that worker is handed the list, and
 * the next visit can open offline.
 */

import { createElement } from "skeu-icons";
import Close from "skeu-icons/icons/x";
import { start } from "../js/progress.js";

const CSS = `
body.ug-off .lg-mark{fill:var(--f)}
body.ug-off .lg::after{filter:grayscale(1)}
.ugo{position:fixed;inset:0;display:grid;place-items:center;box-sizing:border-box;width:100%;height:100%;
 max-width:none;max-height:none;margin:0;padding:72px 24px;border:0;border-radius:0;
 background:var(--bg);color:var(--t);text-align:center;font-family:var(--ff);animation:ugo-in .2s ease-out}
.ugo::backdrop{background:transparent}
@keyframes ugo-in{from{opacity:0}}
.ugo p{max-width:360px;margin:0 0 28px;color:var(--f);font-size:18px;line-height:1.5}
.ugo-r{min-width:180px;padding:15px 36px;border:0;border-radius:999px;background:var(--buy);
 color:var(--buy-ink);font:600 17px/1 var(--ff);cursor:pointer}
.ugo-r:disabled{opacity:.7;cursor:progress}
.ugo-r:focus-visible,.ugo-x:focus-visible{outline:2px solid var(--buy);outline-offset:3px}
.ugo small{display:block;margin-top:18px;color:var(--f);font-size:13px}
.ugo-x{position:absolute;top:max(12px,env(safe-area-inset-top));right:12px;display:grid;place-items:center;
 width:44px;height:44px;border:0;border-radius:50%;background:none;color:var(--f);cursor:pointer}
.ugo-x:hover{background:rgba(127,127,127,.14)}
@media (prefers-reduced-motion:reduce){.ugo{animation:none}}
`;

/** Set by the panel's x, for the tab: the outage it was closed for is not over until the network answers. */
const SHUT = "ug.off.x";

function shut(on) {
  try {
    if (on) sessionStorage.setItem(SHUT, "1");
    else sessionStorage.removeItem(SHUT);
  } catch {
    // No storage: the panel comes back on the next page, which is all this costs.
  }
}

function isShut() {
  try {
    return sessionStorage.getItem(SHUT) === "1";
  } catch {
    return false;
  }
}

const meta = document.querySelector('meta[name="ug-offline"]');
/** This page is the worker's copy, not the network's, so it stays grey until a reload. */
const stale = Boolean(meta);
const since = Number(meta?.content) || 0;

/** @type {HTMLElement | null} */
let panel = null;
/** Every copy on screen, address to tag: what to ask the server about once the network is back. */
const copies = new Map();
if (stale && meta.dataset.etag) copies.set(location.href, meta.dataset.etag);
/** The worker already saw an answer that differs from a copy on screen. */
let changed = false;

function ago(at) {
  const min = Math.round((Date.now() - at) / 60000);
  if (min < 1) return "just now";
  if (min < 60) return `${min} min ago`;
  const h = Math.round(min / 60);
  if (h < 24) return `${h} h ago`;
  return new Date(at).toLocaleDateString();
}

/** Whether the network answers, asked past the worker so its cache cannot answer instead. */
async function reachable() {
  const stop = new AbortController();
  const timer = setTimeout(() => stop.abort(), 8000);
  try {
    const res = await fetch("/manifest.webmanifest", { method: "HEAD", cache: "no-store", signal: stop.signal });
    return res.ok;
  } catch {
    return false;
  } finally {
    clearTimeout(timer);
  }
}

/** Once, the first time anything here is drawn: the panel or the grey logo. */
function styles() {
  if (document.getElementById("ugo-css")) return;
  const style = document.createElement("style");
  style.id = "ugo-css";
  style.textContent = CSS;
  document.head.append(style);
}

function close() {
  panel?.close();
  panel?.remove();
  panel = null;
}

function dismiss() {
  shut(true);
  close();
}

function open() {
  if (panel || isShut()) return;
  // A modal <dialog>, for the top layer: the login dialog and every other
  // sheet on the site are modal dialogs too, and a plain element under one of
  // them would have its x and Retry out of reach.
  panel = document.createElement("dialog");
  panel.className = "ugo";
  panel.setAttribute("role", "alertdialog");
  panel.setAttribute("aria-labelledby", "ugo-t");
  // Escape closes it the way the x does.
  panel.addEventListener("cancel", (e) => {
    e.preventDefault();
    dismiss();
  });

  const x = document.createElement("button");
  x.type = "button";
  x.className = "ugo-x";
  x.setAttribute("aria-label", "Close, and show what was last synced");
  // The app's marks drawn into the page, not its client/ic-*.svg files: this
  // shows when the network is gone, and a file never fetched would not come.
  x.append(createElement(Close, { size: 16 }));
  x.addEventListener("click", dismiss);

  const text = document.createElement("p");
  text.id = "ugo-t";
  text.textContent =
    "UtopianGo is an Ultra-efficient App to Access the Internet, but we couldn’t make a Connection happen";

  const retry = document.createElement("button");
  retry.type = "button";
  retry.className = "ugo-r";
  retry.textContent = "Retry";
  retry.addEventListener("click", async () => {
    retry.disabled = true;
    retry.textContent = "Connecting…";
    if (await reachable()) return location.reload();
    retry.textContent = "Still offline";
    setTimeout(() => {
      retry.textContent = "Retry";
      retry.disabled = false;
    }, 1500);
  });

  const box = document.createElement("div");
  box.append(text, retry);
  if (since) {
    const note = document.createElement("small");
    note.textContent = `Last synced ${ago(since)}`;
    box.append(note);
  }
  panel.append(x, box);
  document.body.append(panel);
  panel.showModal();
  retry.focus({ preventScroll: true });
}

/**
 * While offline, ask now and then whether the network is back. A phone that
 * lost its Wi-Fi often hangs rather than fails, and recovers without any
 * "online" event; a page left open would otherwise stay grey until tapped.
 */
const PROBE_EVERY = 15000;
let probing = 0;
function probe() {
  if (probing) return;
  probing = setTimeout(async () => {
    probing = 0;
    if (!document.body.classList.contains("ug-off")) return;
    if (await reachable()) backOnline();
    else probe();
  }, PROBE_EVERY);
}

function goOffline() {
  styles();
  probe();
  document.body.classList.add("ug-off");
  open();
}

/** The state half of an ETag (src/state.ts): no W/, no quotes, no ad. */
const stateOf = (tag) => (tag || "").replace(/^W\//, "").replace(/"/g, "").split(".")[0];

/**
 * Whether any copy on screen is out of date, asked by tag alone: a 304 and no
 * body for each that still holds. X-UG-Check takes the request past the
 * worker, and tells the server it is a check, so it never carries an ad.
 * Unanswered counts as unchanged: the next check, or a tap, settles it.
 */
async function outOfDate() {
  const asks = [...copies].map(async ([url, etag]) => {
    const stop = new AbortController();
    const timer = setTimeout(() => stop.abort(), 8000);
    try {
      const res = await fetch(url, {
        headers: { "X-UG-Check": "1", "If-None-Match": etag },
        credentials: "same-origin",
        signal: stop.signal,
      });
      return res.status === 200 && stateOf(res.headers.get("etag")) !== stateOf(etag);
    } catch {
      return false;
    } finally {
      clearTimeout(timer);
    }
  });
  return (await Promise.all(asks)).some(Boolean);
}

/**
 * The connection is back: the panel goes, and with it the grey, and the next
 * outage gets its panel again. Reload only if something on screen is out of
 * date; a page whose copies all still hold is as good as live.
 */
let settling = null;
function backOnline() {
  settling ||= (async () => {
    try {
      if (!(await reachable())) return;
      shut(false);
      close();
      document.body.classList.remove("ug-off");
      if (changed || (await outOfDate())) return location.reload();
      copies.clear();
      changed = false;
    } finally {
      settling = null;
    }
  })();
  return settling;
}

addEventListener("offline", goOffline);
addEventListener("online", backOnline);
navigator.serviceWorker?.addEventListener("message", (e) => {
  const said = e.data || {};
  if (said.ug === "online") {
    if (said.changed) changed = true;
    return void backOnline();
  }
  if (said.ug !== "offline") return;
  if (said.url && said.etag) copies.set(said.url, said.etag);
  goOffline();
});
if (stale || navigator.onLine === false) goOffline();
// A live page means the network answered, so whatever outage the x closed the panel for is over.
else shut(false);

/** Hand the worker in charge everything this page fetched, for it to keep. */
function seed() {
  navigator.serviceWorker.ready.then((reg) => {
    const urls = performance
      .getEntriesByType("resource")
      .map((entry) => entry.name)
      .filter((name) => name.startsWith(location.origin));
    reg.active?.postMessage({ ugSeed: [location.href, ...urls], page: location.href });
  });
}

// Seed the cache with what this page fetched before the worker in charge
// saw it: on a first visit there is no worker yet, and on the first visit
// after an update the old one served the page and the new one takes it over.
if (navigator.serviceWorker && !stale) {
  if (!navigator.serviceWorker.controller) addEventListener("load", seed);
  navigator.serviceWorker.addEventListener("controllerchange", seed);
}

/*
 * Leaving the page shows at once. A tap on a link to another document used to
 * leave the old page sitting there, untouched, until the next one arrived:
 * on a slow network, an app that seemed to have stopped. Now the loading bar
 * starts and the link reads pressed in the same frame as the tap. Links a
 * page handles itself (Social's posts, the home tiles' zoom) call
 * preventDefault first and are left to it; where the browser reports every
 * navigation (the Navigation API), one started from script gets the bar too.
 */
const GO_CSS = ".ug-go{opacity:.55;transition:opacity .1s}";

/** Undo what leave() did: the page is still here after all. */
let stay = null;

/** @param {Element | null} link */
function leave(link) {
  if (stay) return;
  if (!document.getElementById("ug-go")) document.head.append(Object.assign(document.createElement("style"), { id: "ug-go", textContent: GO_CSS }));
  const finish = start();
  link?.classList.add("ug-go");
  // A link that turned out to download, or answered with nothing to show,
  // leaves the page where it was: the bar does not creep on for good.
  const timer = setTimeout(() => stay?.(), 15000);
  stay = () => {
    clearTimeout(timer);
    finish();
    link?.classList.remove("ug-go");
    stay = null;
  };
}

addEventListener("click", (e) => {
  if (e.defaultPrevented || e.button !== 0 || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return;
  const link = e.target instanceof Element ? e.target.closest("a[href]") : null;
  if (!(link instanceof HTMLAnchorElement) || (link.target && link.target !== "_self") || link.hasAttribute("download")) return;
  const to = new URL(link.href);
  if (!/^https?:$/.test(to.protocol)) return;
  // A jump within this page is no navigation.
  if (to.hash && to.href.split("#")[0] === location.href.split("#")[0]) return;
  leave(link);
});
// @ts-ignore: not in every lib's DOM types yet.
window.navigation?.addEventListener("navigate", (e) => {
  if (!e.destination.sameDocument && !e.downloadRequest) leave(null);
});
// Back to this page from the back-forward cache: as it was before the tap.
addEventListener("pageshow", (e) => e.persisted && stay?.());

/*
 * A page that opened from the worker's copy (client/sw openNow) is handed the
 * network's answer once it comes, when that says anything the copy did not.
 * Scripts load what is live on every page; what the server draws into the
 * document live is brought up to date here, each part by its id: the home
 * tiles (their prices, and SOL's and USDC's on the strip itself) and the
 * news cards. A part the page has already changed since (the watchlist
 * edited, say) is left as it is: the next load has it right.
 */
const LIVE = ["hm-tk", "hm-nw"];
const asLoaded = new Map(LIVE.map((id) => [id, document.getElementById(id)?.innerHTML]));

/** @param {string} html */
function refresh(html) {
  const next = new DOMParser().parseFromString(html, "text/html");
  for (const id of LIVE) {
    const here = document.getElementById(id);
    const there = next.getElementById(id);
    if (!here || !there || here.innerHTML !== asLoaded.get(id) || here.isEqualNode(there)) continue;
    for (const { name } of [...here.attributes]) if (!there.hasAttribute(name)) here.removeAttribute(name);
    for (const { name, value } of there.attributes) here.setAttribute(name, value);
    here.replaceChildren(...[...there.childNodes].map((node) => document.importNode(node, true)));
  }
}

navigator.serviceWorker?.addEventListener("message", (e) => {
  if (e.data?.ug === "fresh" && typeof e.data.html === "string") refresh(e.data.html);
});

/*
 * The pages this one leads to from its header and tab bars, handed to the
 * worker once it has loaded and gone quiet, to keep a copy of each it has
 * none of: the first tap on one opens at once, not only the second. Not on a
 * connection that asked to save data.
 */
function warm() {
  // @ts-ignore: Network Information is Chromium's.
  const net = navigator.connection;
  if (net?.saveData || /2g/.test(net?.effectiveType || "")) return;
  const here = location.pathname + location.search;
  const urls = new Set();
  for (const a of document.querySelectorAll("header a[href], nav a[href]")) {
    const to = new URL(/** @type {HTMLAnchorElement} */ (a).href);
    // Pages only: no file (a PDF, the manifest), and not this one.
    if (to.origin !== location.origin || /\.[a-z0-9]+$/i.test(to.pathname) || to.pathname + to.search === here) continue;
    urls.add(to.pathname + to.search);
  }
  if (!urls.size) return;
  navigator.serviceWorker.ready.then((reg) => reg.active?.postMessage({ ugWarm: [...urls] }));
}

if (navigator.serviceWorker && !stale) {
  addEventListener("load", () => {
    const later = window.requestIdleCallback || ((fn) => setTimeout(fn, 1500));
    later(warm, { timeout: 4000 });
  });
}
