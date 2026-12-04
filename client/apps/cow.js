/**
 * Cow Trader: the vault's value and PnL (or, before a deposit, what copying
 * the calls would have made), depositing and withdrawing, the open positions,
 * and the latest calls. Drawn on the Cow Trader page and in the wallet's drawer.
 */
import { dirOf, lineChart } from "../js/chart.js";
import { el } from "../js/dom.js";
import { dollars, fiat, percent } from "../js/num.js";
import { loginPath } from "../js/acct.js";
import { ago, get, noteLine, post, reason, signed, tip, withPasskey } from "./kit.js";

const HOW = {
  tp3: "Last target",
  stopped: "Stopped",
  stopped_after_tp: "Stopped after TP1",
  breakeven: "Back at entry",
  timed: "Closed early",
};

/**
 * @param {any} record /api/social/apps/cow/record
 * @param {any | null} mine /api/social/apps/cow, or null signed out
 * @param {{ onChange?: () => void, side?: { before: HTMLElement[], after: HTMLElement[] } }} ctx
 *   `side`, on the page: cards for the right-hand column, before and after
 *   the person's trades. With it, everything under the top card is laid out
 *   in two columns (apps-page.css .ap-cols); without it (the wallet's
 *   drawer), one.
 */
export function cowView(record, mine, ctx) {
  const root = el("div", { class: "ap-cow" });
  const live = mine && mine.state !== "none";
  /** What redraws each figure that rests on a mark, once the marks have moved. */
  const ticks = /** @type {(() => void)[]} */ ([]);
  // The positions open, as rows the marks reprice: the vault's own once there is a deposit; the paper record's before.
  const rows = live ? mine.open.map(vaultRow) : (record.paper.open ?? []);
  root.append(live ? vaultView(mine, ctx, ticks) : paperView(record.paper, ticks));
  const money = mine ? moneyView(mine, ctx) : signInView();
  const acct = mine ? accountView(mine, ctx) : null;
  follow(root, rows, (marks) => {
    if (!(live ? repriceVault(mine, rows, marks) : reprice(record.paper, marks))) return;
    for (const t of ticks) t();
  });
  // Without access the server sends neither the open positions nor the calls
  // (src/apps/routes.ts /apps/cow/record): stand-ins, blurred, under a login or
  // an unlock. A vault's own positions are never locked.
  const locked = !live && record.locked;
  const open = live && !rows.length ? null : positionsView(locked ? SAMPLE_OPEN : rows, live ? "Open now" : "Open positions", locked ? [] : ticks);
  const calls = callsView(locked ? SAMPLE_CALLS : record.recent);
  const trades = locked ? lockedView(record, ctx, [open, calls]) : null;
  const history = live && mine.positions.length ? historyView(mine.positions) : null;
  const social = record.profile ? socialView(record) : null;
  if (!ctx.side) {
    root.append(...(trades ? [money, acct, trades, social] : [money, acct, open, calls, history, social]).filter(Boolean));
    return root;
  }
  const left = trades ? [money, acct, trades, social] : [money, acct, open, calls, social];
  const right = [...ctx.side.before, history, ...ctx.side.after];
  root.append(columns(left, right));
  return root;
}

/** Two columns of cards, each a stack; one column on a phone (apps-page.css). */
export function columns(/** @type {(HTMLElement | null)[]} */ left, /** @type {(HTMLElement | null)[]} */ right) {
  const stack = (/** @type {(HTMLElement | null)[]} */ cards) => el("div", { class: "ap-stack" }, ...cards.filter(Boolean));
  return el("div", { class: "ap-cols" }, stack(left), stack(right));
}

/**
 * Your cow vault: its trading PnL, which deposits and withdrawals never move,
 * and its value over time from Phoenix (cow/engine.ts myCow), drawn as the
 * paper record's line is, with a green + at each deposit and a red − at each
 * withdrawal. An empty vault has stopped and says so.
 */
function vaultView(/** @type {any} */ m, /** @type {{ onChange?: () => void }} */ _ctx, /** @type {(() => void)[]} */ ticks) {
  const state = m.empty ? "Empty" : ({ on: "On", paused: "Paused", off: "Off" }[m.state] ?? m.state);
  const fig = el("strong", { class: "ap-fig ap-pnl" });
  const move = el("span", { class: "wl-d" });
  const when = el("span", { class: "ap-dim" });
  const value = el("strong", {});
  const exp = el("strong", {});
  const since = m.since ? new Date(m.since).toLocaleDateString("en-US", { month: "short", day: "numeric" }) : "";
  const paintKpis = () => {
    value.textContent = fiat(m.equity);
    exp.textContent = m.exposure ? `${fiat(m.exposure)} · ${(m.equity > 0 ? m.exposure / m.equity : 0).toFixed(1)}×` : "None";
  };
  /** The figure: PnL and its percent, in the colour of its direction. */
  const paintFig = (/** @type {number} */ pnl, /** @type {number | null} */ pct, /** @type {string} */ over) => {
    fig.textContent = signed(pnl);
    fig.className = `ap-fig ap-pnl wl-d ${dirOf(pnl)}`;
    move.hidden = pct == null;
    move.textContent = pct == null ? "" : percent(pct, true);
    move.className = `wl-d ${dirOf(pct)}`;
    when.textContent = over;
  };
  const allOver = since ? `since ${since}` : "so far";

  let win = "all";
  const tabs = el("div", { class: "pc-r ap-win", role: "group", "aria-label": "Chart window" });
  const tabButtons = WINDOWS.map(([key, label]) =>
    el("button", {
      type: "button",
      text: label,
      "aria-pressed": String(key === win),
      onclick: () => {
        win = key;
        for (const b of tabButtons) b.setAttribute("aria-pressed", String(b.textContent === label));
        draw();
      },
    }),
  );
  tabs.append(...tabButtons);
  const series = /** @type {{ at: number, value: number }[]} */ (m.series ?? []);
  const flows = /** @type {{ at: number, amount: number }[]} */ (m.flows ?? []);
  const charted = series.length >= 2;

  const box = el(
    "section",
    { class: "ap-card" },
    el("div", { class: "ap-head" }, el("h3", { text: "Your cow vault" }), el("span", { class: `ap-pill ap-${m.empty ? "off" : m.state}`, text: state })),
    el(
      "div",
      { class: "ap-top" },
      el(
        "div",
        { class: "ap-figs" },
        fig,
        el("span", { class: "ap-pnl-sub" }, move, when, tip("What the trading made. Deposits (+) and withdrawals (−) are not PnL.", true)),
      ),
      el(
        "div",
        { class: "ap-side" },
        el(
          "div",
          { class: "ap-kpis" },
          el("div", {}, el("span", { text: "Value" }), value),
          el("div", {}, el("span", { text: "Exposure" }), exp),
          el("div", {}, el("span", { text: "Open" }), el("strong", { text: String(m.open?.length ?? 0) })),
        ),
        charted ? tabs : null,
      ),
    ),
  );
  paintKpis();
  const ledger = el("p", { class: "ap-dim", text: `${dollars(m.deposited)} deposited${m.withdrawn > 0 ? ` · ${dollars(m.withdrawn)} withdrawn` : ""}.` });
  const emptyNote = m.empty ? el("p", { class: "ap-warn", text: "Empty, so Cow Trader has stopped. Deposit to start again, or delete the vault." }) : null;

  if (!charted) {
    const paint = () => {
      paintKpis();
      paintFig(m.pnl, m.deposited > 0 ? m.pnlPct : null, allOver);
    };
    paint();
    ticks.push(paint);
    box.append(...[ledger, emptyNote].filter(Boolean));
    return box;
  }

  const chart = el("div", { class: "pc ap-chart" });
  box.append(...[chart, ledger, emptyNote].filter(Boolean));

  /** Money in less money out up to `at`; at the last point, the server's count, which never lags Phoenix's index. */
  const netTo = (/** @type {number} */ at, last = false) =>
    last ? m.deposited - m.withdrawn : flows.reduce((sum, f) => (f.at <= at ? sum + f.amount : sum), 0);
  const depositsIn = (/** @type {number} */ from, /** @type {number} */ to) => flows.reduce((sum, f) => (f.at > from && f.at <= to && f.amount > 0 ? sum + f.amount : sum), 0);
  /** Each point's trading PnL from the start: its value beyond the money put in by then. */
  const pnlAt = (/** @type {number} */ i) => series[i].value - netTo(series[i].at, i === series.length - 1);

  /** @type {{ from: number, to: number, over: string, pins: Map<number, number> }} */
  let shown = { from: 0, to: 0, over: "", pins: new Map() };
  let scrub = false;
  const lc = lineChart(chart, (i) => {
    scrub = i >= 0;
    paintAt(i < 0 ? shown.to : shown.from + i, i < 0);
  });

  /** The figure at series point k: over the whole vault, PnL from the start; over a window, since it began. */
  function paintAt(/** @type {number} */ k, /** @type {boolean} */ now) {
    const a = shown.from;
    if (win === "all") {
      const put = depositsIn(-Infinity, series[k].at) || m.deposited;
      const pnl = pnlAt(k);
      return paintFig(pnl, put > 0 ? (pnl / put) * 100 : null, now ? shown.over : label(k));
    }
    const pnl = pnlAt(k) - pnlAt(a);
    const base = series[a].value + depositsIn(series[a].at, series[k].at);
    paintFig(pnl, base > 0 ? (pnl / base) * 100 : null, now ? shown.over : label(k));
  }

  /** When point k was, and what went in or out there. */
  function label(/** @type {number} */ k) {
    const amt = shown.pins.get(k - shown.from);
    return amt == null ? moment(series[k].at) : `${moment(series[k].at)} · ${flowText(amt)}`;
  }

  function draw() {
    const [, , span, over] = WINDOWS.find(([key]) => key === win);
    const nowAt = series[series.length - 1].at;
    let from = series.findIndex((x) => x.at >= nowAt - span);
    if (from < 0 || series.length - from < 2) from = series.length - 2;
    const to = series.length - 1;
    // Each deposit and withdrawal on the first point that holds it; before the line starts, on its first.
    const pins = new Map();
    for (const f of flows) {
      if (win !== "all" && f.at <= series[from].at) continue;
      let i = series.findIndex((x, j) => j >= from && x.at >= f.at);
      if (i < 0) i = to;
      pins.set(i - from, (pins.get(i - from) ?? 0) + f.amount);
    }
    shown = { from, to, over: win === "all" ? allOver : over, pins };
    const values = series.slice(from).map((x) => x.value);
    const pnl = win === "all" ? pnlAt(to) : pnlAt(to) - pnlAt(from);
    // The points' spacing, on average: hourly, four-hourly or daily as Phoenix gave them (engine.ts values).
    const step = (series[to].at - series[from].at) / (to - from) || 3_600_000;
    const depths = lc.draw({ v: values, step }, dirOf(pnl));
    // The bubbles, placed as chart.js places its ring, under the scrub's rule and ring.
    const n = values.length - 1;
    chart.querySelector("svg")?.after(
      ...[...pins].map(([i, amt]) => {
        const pin = el("span", { class: `ap-pin ${amt >= 0 ? "ap-pin-in" : "ap-pin-out"}`, text: amt >= 0 ? "+" : "−", title: flowText(amt), "aria-label": flowText(amt) });
        pin.style.left = `calc(var(--pc-side) + ${i / n} * (100% - 2 * var(--pc-side)))`;
        pin.style.top = `calc(var(--pc-pad) + ${depths?.[i] ?? 0.5} * (100% - 2 * var(--pc-pad)))`;
        return pin;
      }),
    );
    paintAt(to, true);
  }
  requestAnimationFrame(draw);
  // A moved mark moves the vault's value, and the line's last point (now) with it.
  ticks.push(() => {
    paintKpis();
    series[series.length - 1] = { at: Date.now(), value: m.equity };
    if (!scrub) draw();
  });
  return box;
}

/** "Deposited $100.00" or "Withdrew $50.00". */
const flowText = (/** @type {number} */ amt) => (amt >= 0 ? `Deposited ${dollars(amt)}` : `Withdrew ${dollars(-amt)}`);

const moment = (/** @type {number} */ t) => new Date(t).toLocaleString("en-US", { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" });

/** The chart's windows: its key, its button, how far back, and what a change across it is over. */
const WINDOWS = /** @type {[string, string, number, string][]} */ ([
  ["1d", "1D", 86_400_000, "past day"],
  ["1w", "1W", 7 * 86_400_000, "past week"],
  ["1m", "1M", 30 * 86_400_000, "past month"],
  ["all", "All", Infinity, "since Oct 7"],
]);

function paperView(/** @type {any} */ p, /** @type {(() => void)[]} */ ticks) {
  const box = el("section", { class: "ap-card" });
  if (!p.closed) {
    box.append(el("p", { class: "ap-dim", text: "No closed calls recorded yet." }));
    return box;
  }
  // Profit or loss, not the account's value: what a $10,000 deposit made.
  const fig = el("strong", { class: "ap-fig ap-pnl", text: signed(p.value - p.start) });
  const move = el("span", { class: "wl-d" });
  const when = el("span", { class: "ap-dim" });
  const since = new Date(p.since).toLocaleDateString("en-US", { month: "short", day: "numeric" });

  // The window: a row of buttons under the stats, on the right (apps.css .ap-win).
  let win = "all";
  const tabs = el("div", { class: "pc-r ap-win", role: "group", "aria-label": "Chart window" });
  const tabButtons = WINDOWS.map(([key, label]) =>
    el("button", {
      type: "button",
      text: label,
      "aria-pressed": String(key === win),
      onclick: () => {
        win = key;
        for (const b of tabButtons) b.setAttribute("aria-pressed", String(b.textContent === label));
        draw();
      },
    }),
  );
  tabs.append(...tabButtons);

  box.append(
    // The value on the left; the window on the right.
    el(
      "div",
      { class: "ap-top" },
      el(
        "div",
        { class: "ap-figs" },
        fig,
        el(
          "span",
          { class: "ap-pnl-sub" },
          move,
          when,
          tip(`What $${p.start.toLocaleString("en-US")} put in on ${since} would have made or lost by copying every call, after fees. Pick a window to see just that stretch.`, true),
        ),
      ),
      el(
        "div",
        { class: "ap-side" },
        tabs,
      ),
    ),
  );
  if (p.series.length < 2) {
    ticks.push(() => {
      fig.textContent = signed(p.value - p.start);
    });
    return box;
  }

  const chart = el("div", { class: "pc ap-chart" });
  box.append(chart);
  const step = 3_600_000;

  /** @type {{ values: number[], series: any[], over: string }} */
  let shown = { values: [], series: [], over: "" };
  /** While the line is scrubbed the figure is the line's, and a moved mark waits for the next. */
  let scrub = false;
  const lc = lineChart(chart, (i) => {
    scrub = i >= 0;
    const last = shown.values.length - 1;
    const k = i < 0 ? last : i;
    paintFigure(k, i < 0 || k === last);
  });

  /** The figure at point k of the window: the value, its change since the window began, and when. */
  function paintFigure(/** @type {number} */ k, /** @type {boolean} */ now) {
    const v = shown.values[k];
    const r = (v / shown.values[0] - 1) * 100;
    // Over the whole record, against the $10,000 put in; over a window, since the window began.
    const pnl = v - shown.values[0];
    fig.textContent = signed(pnl);
    fig.className = `ap-fig ap-pnl wl-d ${dirOf(pnl)}`;
    move.textContent = percent(r, true);
    move.className = `wl-d ${dirOf(r)}`;
    when.textContent = now ? shown.over : moment(shown.series[k].at);
  }

  /**
   * The account marked to market every hour, open trades and all, and now
   * (cow/record.ts), over the chosen window. The trades are not marked on it.
   */
  function draw() {
    const [, , span, over] = WINDOWS.find(([key]) => key === win);
    const nowAt = p.series[p.series.length - 1].at;
    let series = p.series.filter((/** @type {any} */ x) => x.at >= nowAt - span);
    if (series.length < 2) series = p.series.slice(-2);
    const values = series.map((/** @type {any} */ x) => x.value);
    shown = { values, series, over };
    const last = values.length - 1;
    lc.draw({ v: values, step }, dirOf(values[last] - values[0]));
    paintFigure(last, true);
  }
  // Drawn once it is in the page, so it has a width.
  requestAnimationFrame(draw);
  // The line's last point is now (record.ts), so a moved mark moves it, and the figure with it.
  ticks.push(() => {
    if (!scrub) draw();
  });
  return box;
}

/**
 * What stands under the blur while the trades are locked: shaped like the
 * real rows, made up, since the real ones are never sent.
 */
const SAMPLE_OPEN = [
  { symbol: "BTC", side: "long", leverage: 5, entry: 91_250, mark: 92_480, pct: 6.7, usd: 134, tp: 1 },
  { symbol: "SOL", side: "short", leverage: 5, entry: 142.6, mark: 144.1, pct: -5.3, usd: -106 },
];
const SAMPLE_CALLS = [
  { symbol: "ETH", side: "long", closedAt: 1, how: "tp3", pct: 18.4 },
  { symbol: "HYPE", side: "short", closedAt: 1, how: "stopped", pct: -9.1 },
  { symbol: "BTC", side: "long", tp: 1, pct: 4.2 },
];

/**
 * The open positions and the latest calls, blurred under one call to act:
 * log in, or, signed in, unlock them for the record's price (a month, in USDC,
 * after a passkey; src/apps/cow/engine.ts unlock).
 */
function lockedView(/** @type {any} */ record, /** @type {{ onChange?: () => void }} */ ctx, /** @type {(HTMLElement | null)[]} */ cards) {
  const price = `$${record.price ?? 5}`;
  const note = noteLine();
  /** @type {HTMLElement} */
  let act;
  if (record.locked === "login") act = el("a", { class: "ap-btn", href: loginPath(), text: "Log in to see the trades" });
  else {
    const b = /** @type {HTMLButtonElement} */ (el("button", { class: "ap-btn", type: "button", text: `Unlock for ${price} a month` }));
    b.addEventListener("click", async () => {
      b.disabled = true;
      note.say("Confirm with your passkey…");
      try {
        await withPasskey("cow", "/cow/unlock", {});
        note.say("Unlocked.");
        ctx.onChange?.();
      } catch (err) {
        note.say(reason(err), true);
        b.disabled = false;
      }
    });
    act = b;
  }
  return el(
    "div",
    { class: "ap-gate" },
    el("div", { class: "ap-gate-in", "aria-hidden": "true", inert: true }, ...cards.filter(Boolean)),
    el(
      "div",
      { class: "ap-gate-cta" },
      el("h3", { text: "See every trade" }),
      el("p", {
        class: "ap-dim",
        text:
          record.locked === "login"
            ? "Log in to see the positions open now and the latest calls."
            : `The positions open now and every new call, for ${price} USDC a month from your wallet. It does not renew by itself.`,
      }),
      act,
      note.node,
    ),
  );
}

function signInView() {
  return el(
    "section",
    { class: "ap-card" },
    el("h3", { text: "Trade it for real" }),
    el("p", { class: "ap-dim", text: "Deposit USDC from your wallet. It goes into a Phoenix account owned by your own wallet; the bot can trade it and can never withdraw it." }),
    el("a", { class: "ap-btn", href: loginPath(), text: "Log in to deposit" }),
  );
}

/**
 * Add money: USDC from the wallet into the vault, or, on the other tab, a
 * coin the wallet holds swapped into USDC first (src/apps/cow/engine.ts
 * coins, swapToUsdc), each after a passkey.
 */
function moneyView(/** @type {any} */ m, /** @type {{ onChange?: () => void }} */ ctx) {
  const tabs = el("div", { class: "pc-r ap-win ap-tabs", role: "group", "aria-label": "Add money with" });
  const usdcPane = depositPane(m, ctx);
  const swapPane = el("div", { class: "ap-form", hidden: true });
  let loaded = false;
  const pick = (/** @type {"usdc" | "swap"} */ key) => {
    for (const b of tabs.children) b.setAttribute("aria-pressed", String(/** @type {HTMLElement} */ (b).dataset.k === key));
    usdcPane.hidden = key !== "usdc";
    swapPane.hidden = key !== "swap";
    if (key === "swap" && !loaded) {
      loaded = true;
      void fillSwap(swapPane, ctx);
    }
  };
  tabs.append(
    el("button", { type: "button", text: "USDC", "data-k": "usdc", "aria-pressed": "true", onclick: () => pick("usdc") }),
    el("button", { type: "button", text: "Swap coins", "data-k": "swap", "aria-pressed": "false", onclick: () => pick("swap") }),
  );
  return el("section", { class: "ap-card" }, el("div", { class: "ap-head" }, el("h3", { text: "Add money" }), tabs), usdcPane, swapPane);
}

function depositPane(/** @type {any} */ m, /** @type {{ onChange?: () => void }} */ ctx) {
  const amount = el("input", { class: "ap-in", type: "number", inputmode: "decimal", min: "20", step: "1", value: "100", "aria-label": "Amount in USD" });
  const dep = /** @type {HTMLButtonElement} */ (el("button", { class: "ap-btn", type: "button", text: "Deposit" }));
  const note = noteLine();
  dep.addEventListener("click", async () => {
    dep.disabled = true;
    note.say("Confirm with your passkey…");
    try {
      await withPasskey("cow", "/cow/deposit", { amount: Number(amount.value) });
      note.say("Deposited. Cow Trader takes the next call.");
      ctx.onChange?.();
    } catch (err) {
      note.say(reason(err), true);
    } finally {
      dep.disabled = false;
    }
  });
  const has = m.state !== "none";
  return el(
    "div",
    { class: "ap-form" },
    el("div", { class: "ap-row" }, el("span", { class: "ap-cur", text: "$" }), amount),
    el("p", { class: "ap-fine", text: `Your wallet has ${dollars(m.usdc)} USDC. ${has ? "" : "The first deposit also opens your Phoenix account, which takes about 0.03 SOL. "}Each call takes a fifth of the vault at the call's leverage (5x so far), with its stop and last target on chain.` }),
    el("div", { class: "ap-acts" }, dep),
    note.node,
  );
}

/** A decimal string in a token's base units, without floating point; "" when it is not a number. */
function toUnits(/** @type {string} */ text, /** @type {number} */ decimals) {
  const t = text.trim().replace(",", ".");
  if (!/^\d*\.?\d*$/.test(t) || t === "" || t === ".") return "";
  const [whole, frac = ""] = t.split(".");
  return BigInt((whole || "0") + frac.slice(0, decimals).padEnd(decimals, "0")).toString();
}

/** A coin's logo, served from here (src/server.ts /icon/:mint); its first letter on a disc when there is none. */
function coinLogo(/** @type {{ mint: string, symbol: string }} */ c, size = 32) {
  const img = el("img", { class: "ap-cl", src: `/icon/${encodeURIComponent(c.mint)}`, alt: "", width: size, height: size, decoding: "async" });
  img.addEventListener("error", () => img.replaceWith(el("span", { class: "ap-cl ap-tk-coin", text: c.symbol.slice(0, 1) })), { once: true });
  return img;
}

/**
 * An iOS sheet: a native <dialog>, modal, with its title and a round ×; the
 * backdrop, Escape and × close it, and closing takes it off the page. A
 * bottom sheet on a phone (apps.css .ap-sheet).
 */
function sheet(/** @type {string} */ title) {
  const body = el("div", { class: "ap-sheet-b" });
  const d = /** @type {HTMLDialogElement} */ (
    el(
      "dialog",
      { class: "ap-sheet", "aria-label": title },
      el("div", { class: "ap-sheet-h" }, el("h3", { text: title }), el("button", { class: "ap-sheet-x", type: "button", "aria-label": "Close", onclick: () => d.close() })),
      body,
    )
  );
  d.addEventListener("click", (e) => e.target === d && d.close());
  d.addEventListener("close", () => d.remove());
  return { body, close: () => d.close(), open: () => (document.body.append(d), d.showModal()) };
}

const amountText = (/** @type {number} */ n) => n.toLocaleString("en-US", { maximumFractionDigits: n < 1 ? 4 : 2 });

/**
 * The Swap coins tab: the coin as a pill in the amount field (a tap opens
 * "Pay with", an iOS sheet of the wallet's coins), the amount with Max (SOL
 * keeps solKeep back for fees), and its swap into USDC.
 */
async function fillSwap(/** @type {HTMLElement} */ pane, /** @type {{ onChange?: () => void }} */ ctx) {
  pane.replaceChildren(el("p", { class: "ap-dim", text: "Loading your coins…" }));
  /** @type {{ coins: { mint: string, symbol: string, name: string, decimals: number, amount: number, usd: number }[], feeBps: number, solKeep: number }} */
  let data;
  try {
    data = await get("/cow/coins");
  } catch (err) {
    pane.replaceChildren(el("p", { class: "ap-note bad", text: reason(err) }));
    return;
  }
  const list = data.coins.filter((c) => c.amount > 0);
  if (!list.length) {
    pane.replaceChildren(el("p", { class: "ap-dim", text: "Your wallet holds no coins to swap. Add SOL or USDC to your wallet first." }));
    return;
  }
  let at = 0;
  const coin = () => list[at];
  const pill = el("button", { class: "ap-pill-coin", type: "button", "aria-haspopup": "dialog" });
  const amount = /** @type {HTMLInputElement} */ (el("input", { class: "ap-amt-in", type: "text", inputmode: "decimal", placeholder: "0", autocomplete: "off", "aria-label": "Amount to swap" }));
  const max = el("button", { class: "ap-max", type: "button", text: "Max" });
  const fine = el("p", { class: "ap-fine" });
  const go = /** @type {HTMLButtonElement} */ (el("button", { class: "ap-btn", type: "button", text: "Swap to USDC" }));
  const note = noteLine();
  /** How much of the coin a swap may spend: all of it, but SOL keeps solKeep back. */
  const spendable = (/** @type {typeof list[number]} */ c) => Math.max(0, c.mint === SOL ? c.amount - data.solKeep : c.amount);
  const paint = () => {
    const c = coin();
    pill.replaceChildren(coinLogo(c, 28), el("span", { text: c.symbol }), el("span", { class: "ap-chev", "aria-hidden": "true" }));
    pill.setAttribute("aria-label", `Pay with ${c.symbol}. Change`);
    fine.textContent = `Balance ${c.amount.toLocaleString("en-US", { maximumFractionDigits: 6 })} ${c.symbol} · ${dollars(c.usd)}. ${data.feeBps > 0 ? `Our fee is ${(data.feeBps / 100).toFixed(2)} %, taken in USDC.` : ""}${c.mint === SOL ? ` ${data.solKeep} SOL stays for fees.` : ""}`;
    go.disabled = !(Number(amount.value.replace(",", ".")) > 0);
  };
  pill.addEventListener("click", async () => {
    const d = sheet("Pay with");
    const rows = el("div", { class: "ap-pick", role: "listbox", "aria-label": "Coins" });
    list.forEach((c, i) => {
      const row = el(
        "button",
        { class: "ap-pick-r", type: "button", role: "option", "aria-selected": String(i === at) },
        coinLogo(c, 44),
        el("span", { class: "ap-pick-n" }, el("strong", { text: c.symbol }), el("span", { text: c.name })),
        el("span", { class: "ap-pick-v" }, el("strong", { text: amountText(c.amount) }), el("span", { text: dollars(c.usd) })),
        el("span", { class: "ap-pick-ok", "aria-hidden": "true" }),
      );
      row.addEventListener("click", () => {
        if (at !== i) amount.value = "";
        at = i;
        paint();
        d.close();
      });
      rows.append(row);
    });
    d.body.append(rows);
    d.open();
  });
  amount.addEventListener("input", paint);
  max.addEventListener("click", () => {
    const c = coin();
    const dp = Math.min(c.decimals, 6);
    amount.value = String(Math.floor(spendable(c) * 10 ** dp) / 10 ** dp);
    paint();
  });
  go.addEventListener("click", async () => {
    const c = coin();
    const units = toUnits(amount.value, c.decimals);
    if (!units || units === "0") return note.say("Enter an amount.", true);
    if (Number(amount.value.replace(",", ".")) > spendable(c) + 1e-9) {
      return note.say(c.mint === SOL ? `Keep ${data.solKeep} SOL for fees: swap at most ${spendable(c).toFixed(4)}.` : "That is more than your wallet holds.", true);
    }
    go.disabled = true;
    note.say("Getting a price…");
    try {
      const q = await get(`/cow/swap/quote?mint=${encodeURIComponent(c.mint)}&amount=${units}`);
      note.say(`You get about ${dollars(Number(q.outAmount) / 1e6)} USDC. Confirm with your passkey…`);
      await withPasskey("cow", "/cow/swap", { mint: c.mint, amount: units, quotedOut: q.outAmount });
      note.say("Swapped. The USDC is in your wallet: deposit it on the USDC tab.");
      ctx.onChange?.();
    } catch (err) {
      note.say(reason(err), true);
    } finally {
      go.disabled = false;
    }
  });
  paint();
  pane.replaceChildren(el("label", { class: "ap-amt" }, pill, amount, max), fine, el("div", { class: "ap-acts" }, go), note.node);
}

const SOL = "So11111111111111111111111111111111111111112";

/**
 * Your account: what the Phoenix account holds, what the bot may do there,
 * the rules it trades by, and pausing, withdrawing and stopping.
 */
function accountView(/** @type {any} */ m, /** @type {{ onChange?: () => void }} */ ctx) {
  const has = m.state !== "none";
  const label = m.empty ? "Empty" : ({ on: "Following", paused: "Paused", off: "Off" }[/** @type {string} */ (m.state)] ?? "Not started");
  const note = noteLine();
  /** Run a money route, each button off while it runs. */
  const run = async (/** @type {string} */ path, /** @type {object} */ body, /** @type {string} */ done, passkey = true) => {
    for (const b of acts.querySelectorAll("button")) /** @type {HTMLButtonElement} */ (b).disabled = true;
    if (passkey) note.say("Confirm with your passkey…");
    try {
      if (passkey) await withPasskey("cow", path, body);
      else await post(path, body);
      note.say(done);
      ctx.onChange?.();
    } catch (err) {
      note.say(reason(err), true);
    } finally {
      for (const b of acts.querySelectorAll("button")) /** @type {HTMLButtonElement} */ (b).disabled = false;
    }
  };
  const acts = el("div", { class: "ap-acts" });
  // Withdraw opens a row for the amount under the buttons.
  const amount = /** @type {HTMLInputElement} */ (el("input", { class: "ap-in", type: "number", inputmode: "decimal", min: "1", step: "1", placeholder: "0", "aria-label": "Amount to withdraw in USD" }));
  const wdGo = el("button", { class: "ap-btn", type: "button", text: "Withdraw", onclick: () => run("/cow/withdraw", { amount: Number(amount.value) }, "Withdrawn to your wallet.") });
  const wdRow = el("div", { class: "ap-form", hidden: true }, el("div", { class: "ap-row" }, el("span", { class: "ap-cur", text: "$" }), amount, wdGo), el("p", { class: "ap-fine", text: `${dollars(m.withdrawable)} can be withdrawn now; the rest is holding open positions.` }));
  if (has && m.empty) {
    // Nothing left in it and nothing open: it has stopped, and may go.
    acts.append(
      el("button", {
        class: "ap-btn ap-stop",
        type: "button",
        text: "Delete vault",
        onclick: () => {
          if (!confirm("Delete your cow vault? Its history goes and Cow Trader can no longer trade your Phoenix account.")) return;
          void run("/cow/delete", {}, "Vault deleted.");
        },
      }),
    );
  } else if (has) {
    acts.append(
      m.state === "on"
        ? el("button", { class: "ap-btn ap-tint", type: "button", text: "Pause", onclick: () => run("/cow/state", { on: false }, "Paused: no new calls. Open positions keep their stops.", false) })
        : el("button", { class: "ap-btn ap-tint", type: "button", text: "Turn on", onclick: () => run("/cow/state", { on: true }, "On: Cow Trader takes the next call.") }),
      el("button", { class: "ap-btn ap-quiet", type: "button", text: "Withdraw", onclick: () => ((wdRow.hidden = !wdRow.hidden), wdRow.hidden || amount.focus()) }),
      el("button", {
        class: "ap-btn ap-stop",
        type: "button",
        text: "Stop",
        onclick: () => {
          if (!confirm("Close every open position at market and withdraw everything to your wallet?")) return;
          void run("/cow/withdraw", { amount: "all" }, "Closed and withdrawn to your wallet.");
        },
      }),
    );
  }
  return el(
    "section",
    { class: "ap-card" },
    el("div", { class: "ap-head" }, el("h3", { text: "Your account" }), el("span", { class: `ap-pill ap-${m.empty ? "off" : m.state}`, text: label })),
    el(
      "div",
      { class: "ap-grid" },
      el("div", {}, el("span", { text: "Value on Phoenix" }), el("strong", { text: dollars(m.onPhoenix ?? 0) })),
      el("div", {}, el("span", { text: "Cow Trader's permission" }), el("strong", { class: m.botTrades ? "ap-ok" : "", text: m.botTrades ? "Trade only" : "Not yet" })),
      el("div", {}, el("span", { text: "Leverage · share" }), el("strong", { text: `${m.leverage}× · ${m.sharePct}% a call` })),
      el("div", {}, el("span", { text: "Daily loss limit" }), el("strong", { text: `${m.dayLossPct}%` })),
    ),
    el("p", { class: "ap-safe", text: has ? "Cow Trader's key can place and cancel trades on your account. It cannot withdraw: only your wallet can." : "Your first deposit opens a Phoenix account owned by your wallet and lets Cow Trader's key place and cancel trades on it. It can never withdraw: only your wallet can." }),
    m.state === "paused" ? el("p", { class: "ap-warn", text: `Paused after losing ${m.dayLossPct}% in a day. Open positions keep their stops; no new calls until you turn it back on.` }) : null,
    has ? acts : null,
    wdRow,
    note.node,
  );
}

/** A market's logo, served from here (src/apps/routes.ts /apps/cow/logo); a plain disc when there is none. */
function marketLogo(/** @type {string} */ symbol) {
  const img = el("img", { class: "ap-pos-lg", src: `/api/social/apps/cow/logo/${encodeURIComponent(symbol)}`, alt: "", width: 32, height: 32, loading: "lazy", decoding: "async" });
  img.addEventListener("error", () => img.replaceWith(el("span", { class: "ap-pos-lg ap-tk-coin", text: symbol.slice(0, 1) })), { once: true });
  return img;
}

const px = (/** @type {number | null} */ x) => (x == null ? "—" : x.toPrecision(6).replace(/(\.\d*?)0+$/, "$1").replace(/\.$/, ""));

/**
 * The positions open now: each market's logo, its side and leverage, its
 * entry and the price now, where it stands on its margin, and how far it has
 * got (a target reached moves the stop to entry).
 * @param {{ symbol: string, side: string, leverage: number, entry: number, mark: number | null, pct: number | null, usd: number | null, tp?: number, at?: number }[]} rows
 */
function positionsView(rows, /** @type {string} */ title, /** @type {(() => void)[]} */ ticks) {
  const box = el("section", { class: "ap-card" }, el("h3", { text: title }));
  if (!rows.length) {
    box.append(el("p", { class: "ap-dim", text: "Nothing open right now." }));
    return box;
  }
  box.append(
    el(
      "ul",
      { class: "ap-pos" },
      ...rows.map((r) => {
        const status = r.tp ? `Target ${r.tp} reached · stop at entry` : r.at ? `Open ${ago(r.at).replace(" ago", "")}` : "Open";
        const line = el("span", {});
        const result = el("span", {});
        const pct = el("strong", {});
        const usd = el("span", {});
        result.append(pct, usd);
        let shown = r.mark;
        // Its mark and where it stands, as read and at each moved mark, the move flashed (apps.css .ap-up).
        const paint = () => {
          line.textContent = `${px(r.entry)} → ${px(r.mark)} · ${status}`;
          result.className = r.pct == null ? "ap-dim" : `ap-pos-r wl-d ${dirOf(r.pct)}`;
          pct.textContent = r.pct == null ? "—" : percent(r.pct, true);
          usd.textContent = r.pct == null || r.usd == null ? "" : signed(r.usd);
          if (shown != null && r.mark !== shown) flash(line, r.mark > shown);
          shown = r.mark;
        };
        paint();
        ticks.push(paint);
        return el("li", {}, marketLogo(r.symbol), el("span", { class: "ap-pos-n" }, el("strong", { text: `${r.symbol} ${r.side} ${r.leverage}x` }), line), result);
      }),
    ),
  );
  return box;
}

/** One of the real vault's open positions, from Phoenix, as a row of positionsView's. */
function vaultRow(/** @type {any} */ p) {
  return {
    symbol: p.symbol,
    side: p.size < 0 ? "short" : "long",
    leverage: p.leverage ?? 5,
    entry: p.entry,
    mark: p.mark ?? null,
    pct: p.pct ?? null,
    usd: p.usd ?? null,
    size: p.size,
  };
}

/** A figure that just moved: green up, red down, fading back. */
function flash(/** @type {HTMLElement} */ node, /** @type {boolean} */ up) {
  node.classList.remove("ap-up", "ap-dn");
  // Read layout so the same class put straight back starts its fade over.
  void node.offsetWidth;
  node.classList.add(up ? "ap-up" : "ap-dn");
}

/**
 * The paper account at new marks, as record.ts marks it now: each open
 * trade's worth moves with its mark on its margin at its leverage, the fee
 * already in, and the account and the line's last point with them. True
 * when anything moved.
 */
function reprice(/** @type {any} */ p, /** @type {Map<string, number>} */ marks) {
  let moved = false;
  for (const o of p.open ?? []) {
    const mark = marks.get(o.symbol);
    if (mark == null || o.mark == null || mark === o.mark || !o.entry) continue;
    const diff = (o.margin * o.leverage * (o.side === "short" ? -1 : 1) * (mark - o.mark)) / o.entry;
    o.usd += diff;
    o.pct = (o.usd / o.margin) * 100;
    o.notional = (o.margin * o.leverage * mark) / o.entry;
    o.mark = mark;
    p.value += diff;
    moved = true;
  }
  if (!moved) return false;
  if (p.series?.length) p.series[p.series.length - 1] = { at: Date.now(), value: p.value };
  const notional = p.open.reduce((sum, /** @type {any} */ o) => sum + o.notional, 0);
  p.exposure = { ...p.exposure, notional, multiple: p.value > 0 ? notional / p.value : 0 };
  return true;
}

/**
 * The vault at new marks, as cow/engine.ts myCow reads it: each position's
 * PnL is its move times its size, on the margin a 5x call puts behind it,
 * and Phoenix's equity counts that PnL, so it moves by the same.
 */
function repriceVault(/** @type {any} */ m, /** @type {any[]} */ rows, /** @type {Map<string, number>} */ marks) {
  let moved = false;
  for (const r of rows) {
    const mark = marks.get(r.symbol);
    if (mark == null || mark === r.mark) continue;
    const usd = (mark - r.entry) * r.size;
    const margin = (Math.abs(r.size) * r.entry) / 5;
    m.equity += usd - (r.usd ?? usd);
    r.usd = usd;
    r.pct = margin > 0 ? (usd / margin) * 100 : null;
    r.mark = mark;
    moved = true;
  }
  if (!moved) return false;
  // Trading alone: deposits and withdrawals are money in and out, not PnL.
  m.pnl = m.equity - (m.deposited - m.withdrawn);
  m.pnlPct = m.deposited > 0 ? (m.pnl / m.deposited) * 100 : 0;
  m.exposure = rows.reduce((sum, r) => sum + Math.abs(r.size) * (r.mark ?? r.entry), 0);
  return true;
}

/**
 * Phoenix marks as they move for the markets of `rows`
 * (/api/social/apps/cow/marks, src/apps/cow/marks.ts), handed to `onMarks`
 * as a Map of symbol to mark. Shut while the tab is hidden, and for good once
 * `root` has left the page (the page draws itself anew each minute).
 */
function follow(/** @type {HTMLElement} */ root, /** @type {any[]} */ rows, /** @type {(marks: Map<string, number>) => void} */ onMarks) {
  const symbols = [...new Set(rows.map((r) => r.symbol))];
  if (!symbols.length) return;
  /** @type {EventSource | null} */
  let es = null;
  const shut = () => {
    es?.close();
    es = null;
  };
  const sync = () => {
    if (document.hidden) return shut();
    es ??= new EventSource(`/api/social/apps/cow/marks?s=${symbols.join(",")}`);
    es.onmessage = (e) => {
      if (!root.isConnected) {
        shut();
        document.removeEventListener("visibilitychange", sync);
        return;
      }
      onMarks(new Map(Object.entries(JSON.parse(e.data))));
    };
  };
  document.addEventListener("visibilitychange", sync);
  sync();
}

function callsView(/** @type {any[]} */ recent) {
  const box = el("section", { class: "ap-card" }, el("h3", { text: "Latest calls" }));
  if (!recent.length) {
    box.append(el("p", { class: "ap-dim", text: "Waiting for the next call." }));
    return box;
  }
  box.append(
    el(
      "ul",
      { class: "ap-list" },
      ...recent.map((c) =>
        el(
          "li",
          {},
          el("strong", { text: `${c.symbol} ${c.side}` }),
          el("span", { text: c.closedAt ? `${HOW[c.how] ?? "Closed"}` : c.tp ? `Open, TP${c.tp} reached` : "Open" }),
          c.pct != null ? el("span", { class: `wl-d ${dirOf(c.pct)}`, text: `${percent(c.pct, true)} on margin` }) : el("span", { class: "ap-dim", text: ago(c.at) }),
        ),
      ),
    ),
  );
  return box;
}

/** Where every trade is posted (src/apps/cow/social.ts); an admin can sign in to that profile from here. */
function socialView(/** @type {any} */ record) {
  const name = record.profile;
  const acts = el("div", { class: "ap-acts" }, el("a", { class: "ap-btn ap-quiet", href: `/social/u/${name}`, text: `See @${name}` }));
  const note = noteLine();
  if (record.admin) {
    // An alert's link (src/social/routes.ts) names who wrote to the support inbox.
    const asker = new URLSearchParams(location.search).get("support");
    const manage = (/** @type {string} */ text, /** @type {string | undefined} */ to) => {
      const b = /** @type {HTMLButtonElement} */ (el("button", { class: "ap-btn ap-quiet", type: "button", text }));
      b.addEventListener("click", async () => {
        b.disabled = true;
        note.say(`Signing in as @${name}…`);
        try {
          const { url } = await post("/cow/profile/manage", to ? { to } : {});
          location.assign(url);
        } catch (err) {
          note.say(reason(err), true);
          b.disabled = false;
        }
      });
      return b;
    };
    acts.append(manage("Manage profile"), manage(asker ? `Reply to @${asker}` : "Support inbox", asker || "inbox"));
  }
  return el(
    "section",
    { class: "ap-card" },
    el("h3", { text: "On Social" }),
    el("p", { class: "ap-dim", text: `Its portfolio and what each trade earned, posted as @${name}.` }),
    acts,
    note.node,
  );
}

function historyView(/** @type {any[]} */ rows) {
  return el(
    "section",
    { class: "ap-card" },
    el("h3", { text: "Your trades" }),
    el(
      "ul",
      { class: "ap-list" },
      ...rows.map((p) =>
        el(
          "li",
          {},
          el("strong", { text: `${p.symbol} ${p.side}` }),
          el("span", { text: p.status === "open" ? "Open" : p.status === "closed" ? "Closed" : p.status === "skipped" ? `Skipped: ${p.note}` : `Failed: ${p.note ?? ""}` }),
          p.pnl != null ? el("span", { class: `wl-d ${dirOf(p.pnl)}`, text: signed(p.pnl) }) : el("span", { class: "ap-dim", text: ago(p.opened) }),
        ),
      ),
    ),
  );
}
