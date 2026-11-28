import { dirOf } from "../js/chart.js";
import { dollars, percent, tokenPrice } from "../js/num.js";

/**
 * Prices as they move (POST /api/prices/live, src/routes/api.ts): one stream
 * for every mint the page shows, reopened whenever that set changes, shut
 * while the tab is hidden and reopened, with what moved meanwhile, when it
 * is back. Server-sent events read with fetch, since EventSource cannot POST.
 *
 * `portfolio()` is the holdings on show, or null, whose mints go first; the
 * rest are read off the page (the server takes 60), and any change under
 * `boxes` reads them again. Each tick reprices the portfolio in place, its
 * profits through `entry`, then calls `redraw` for its line; and every list
 * row, card and the drawer. In rows.js rather than wallet.js, whose first
 * flight it did not fit.
 */

const MAX = 60;
/** Reconnect waits after a dropped stream, longest last and then held. */
const BACKOFF = [1_000, 3_000, 10_000, 30_000];

export function ticker(portfolio, entry, redraw, boxes) {
  let key = "";
  let ctl = null;
  let fails = 0;
  let retry = 0;
  let queued = 0;

  /** The holdings, then the drawer's token, the cards, and the list's rows from the top. */
  function want() {
    const on = (sel) => [...document.querySelectorAll(sel)].map((n) => /** @type {HTMLElement} */ (n).dataset.mint ?? "");
    return [...new Set([...(portfolio()?.items ?? []).map((h) => h.mint), ...on(".tp-c[data-mint]"), ...on(".wl-rc[data-mint]"), ...on(".wl-tr[data-mint]")])]
      .filter(Boolean)
      .slice(0, MAX);
  }

  function close() {
    clearTimeout(retry);
    ctl?.abort();
    ctl = null;
    key = "";
  }

  async function open(list) {
    const mine = new AbortController();
    ctl = mine;
    key = list.join(",");
    try {
      const res = await fetch("/api/prices/live", {
        method: "POST",
        headers: { "Content-Type": "application/json", Accept: "text/event-stream" },
        body: JSON.stringify({ mints: list }),
        signal: mine.signal,
        cache: "no-store",
      });
      if (!res.ok || !res.body) throw new Error(`live ${res.status}`);
      const reader = res.body.pipeThrough(new TextDecoderStream()).getReader();
      let buf = "";
      for (;;) {
        const { value, done } = await reader.read();
        if (done) break;
        fails = 0;
        buf += value;
        let cut;
        while ((cut = buf.indexOf("\n\n")) >= 0) {
          const chunk = buf.slice(0, cut);
          buf = buf.slice(cut + 2);
          const data = /^data: (.*)$/m.exec(chunk)?.[1];
          if (!data) continue;
          const out = new Map();
          for (const [m, [price, change24h]] of Object.entries(JSON.parse(data))) {
            out.set(m, change24h == null ? { price } : { price, change24h });
          }
          if (!out.size) continue;
          reprice(out);
          if (holdings(portfolio(), out, entry)) redraw();
        }
      }
      throw new Error("live ended");
    } catch {
      if (mine.signal.aborted || ctl !== mine) return;
      // Dropped (a deploy, the network): back in a moment, slower each time.
      ctl = null;
      key = "";
      retry = setTimeout(sync, BACKOFF[Math.min(fails++, BACKOFF.length - 1)]);
    }
  }

  /** Bring the stream in line with what is on show; cheap when nothing changed. */
  function sync() {
    clearTimeout(retry);
    if (document.hidden) return close();
    const list = want();
    if (!list.length) return close();
    if (list.join(",") === key && ctl) return;
    ctl?.abort();
    void open(list);
  }

  /** Coalesces a burst of changes (a list painted row by row) into one reopen. */
  function soon() {
    if (queued) return;
    queued = requestAnimationFrame(() => {
      queued = 0;
      sync();
    });
  }

  document.addEventListener("visibilitychange", sync);
  addEventListener("online", sync);
  const showing = new MutationObserver(soon);
  for (const box of boxes) showing.observe(box, { childList: true, subtree: true });
  sync();
}

/**
 * The portfolio on show (`data`, /api/holdings' answer, or null) repriced in
 * place: each holding's worth, its kind's and the total's, the newest point
 * of each line, which carries today's price (src/lib/holdings.ts), and the
 * range's move along them; then each holding's row, its profit through
 * `entry` (wallet/main.js paintEntry). True when anything moved and the
 * portfolio's line is not being scrubbed: the page's cue to redraw it.
 */
function holdings(data, quotes, entry) {
  let moved = false;
  const bump = (part, diff) => {
    const line = part.series;
    if (!line?.length) return;
    line[line.length - 1] += diff;
    if (line[0] > 0) part.change = (line[line.length - 1] / line[0] - 1) * 100;
  };
  for (const h of data?.items ?? []) {
    const q = quotes.get(h.mint);
    if (!q || !(h.price > 0) || q.price === h.price) continue;
    const usd = (h.usd * q.price) / h.price;
    const diff = usd - h.usd;
    const up = q.price > h.price;
    h.price = q.price;
    h.usd = usd;
    data.total += diff;
    bump(data, diff);
    const slice = data.slices?.find((x) => x.kind === h.kind);
    if (slice) {
      slice.usd += diff;
      bump(slice, diff);
    }
    moved = true;
    const r = document.querySelector(`.wl-own[data-mint="${h.mint}"]`);
    const cell = r?.querySelector(".wl-usd");
    if (!cell) continue;
    cell.textContent = dollars(h.usd);
    const pl = r.querySelector(".wl-d");
    if (pl) entry(pl, h);
    flash(cell, up);
  }
  // Mid-scrub the figures are the line's; the next tick redraws.
  return moved && !document.querySelector("#wl-c .pc-rule:not([hidden])");
}

/** A figure that just moved: green up, red down, fading back (wallet.css .lv-up, .lv-dn). */
function flash(node, up) {
  if (!node) return;
  node.classList.remove("lv-up", "lv-dn");
  // Read layout so the same class put straight back starts its fade over.
  void node.offsetWidth;
  node.classList.add(up ? "lv-up" : "lv-dn");
}

/** Each list row's and card's price and day (wallet/main.js topRow, tokenCard), where it shows one. */
function reprice(quotes) {
  // The drawer: its line's figure and move (js/chart.js priceChart), and its Price USD.
  for (const c of document.querySelectorAll(".tp-c[data-mint]")) {
    const q = quotes.get(/** @type {HTMLElement} */ (c).dataset.mint ?? "");
    const card = c.closest(".tp-card");
    if (!q || !c.tick || !card) continue;
    const was = Number(c.dataset.p);
    if (was && was !== q.price) flash(card.querySelector(".wl-v"), q.price > was);
    c.dataset.p = String(q.price);
    c.tick(q.price, q.change24h);
    const usd = card.querySelector(".tp-cell strong");
    if (usd) usd.textContent = tokenPrice(q.price).text;
  }
  for (const r of document.querySelectorAll(".wl-tr[data-mint], .wl-rc[data-mint]")) {
    const q = quotes.get(/** @type {HTMLElement} */ (r).dataset.mint ?? "");
    if (!q) continue;
    const card = r.classList.contains("wl-rc");
    const fig = /** @type {HTMLElement | null} */ (r.querySelector(card ? ".wl-rc-p" : ".wl-px > span"));
    if (!fig) continue;
    const p = tokenPrice(q.price);
    if (fig.textContent !== p.text) {
      const was = Number(fig.dataset.p);
      if (was) flash(fig, q.price > was);
      fig.textContent = p.text;
      if (!card) fig.title = p.title || "";
    }
    fig.dataset.p = String(q.price);
    const day = r.querySelector(card ? ".wl-d" : ".wl-px > .wl-d");
    if (day && q.change24h != null) {
      day.className = `wl-d ${dirOf(q.change24h)}`;
      day.textContent = percent(q.change24h, true);
    }
  }
}
