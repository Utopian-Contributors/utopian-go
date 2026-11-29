/**
 * Cow Trader: the vault's value and PnL (or, before a deposit, what copying
 * the calls would have made), depositing and withdrawing, the open positions,
 * and the latest calls. Drawn on the Cow Trader page and in the wallet's drawer.
 */
import { dirOf, lineChart } from "../js/chart.js";
import { el } from "../js/dom.js";
import { dollars, fiat, percent } from "../js/num.js";
import { loginPath } from "../js/acct.js";
import { ago, noteLine, post, reason, signed, tip, withPasskey } from "./kit.js";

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
    root.append(...(trades ? [money, trades, social] : [money, open, calls, history, social]).filter(Boolean));
    return root;
  }
  const left = trades ? [money, trades, social] : [money, open, calls, social];
  const right = [...ctx.side.before, history, ...ctx.side.after];
  root.append(columns(left, right));
  return root;
}

/** Two columns of cards, each a stack; one column on a phone (apps-page.css). */
export function columns(/** @type {(HTMLElement | null)[]} */ left, /** @type {(HTMLElement | null)[]} */ right) {
  const stack = (/** @type {(HTMLElement | null)[]} */ cards) => el("div", { class: "ap-stack" }, ...cards.filter(Boolean));
  return el("div", { class: "ap-cols" }, stack(left), stack(right));
}

function vaultView(/** @type {any} */ m, /** @type {{ onChange?: () => void }} */ ctx, /** @type {(() => void)[]} */ ticks) {
  const state = { on: "On", paused: "Paused", off: "Off" }[m.state] ?? m.state;
  const toggle = el("button", { class: "ap-btn ap-quiet", type: "button", text: m.state === "on" ? "Pause" : "Turn on" });
  const note = noteLine();
  toggle.addEventListener("click", async () => {
    toggle.disabled = true;
    try {
      if (m.state === "on") await post("/cow/state", { on: false });
      else await withPasskey("cow", "/cow/state", { on: true });
      ctx.onChange?.();
    } catch (err) {
      note.say(reason(err), true);
      toggle.disabled = false;
    }
  });
  const fig = el("strong", { class: "ap-fig" });
  const pnl = el("span", {});
  const exp = el("strong", {});
  // The equity, its PnL and the exposure, as read and again at each moved mark.
  const paint = () => {
    fig.textContent = dollars(m.equity);
    pnl.className = `wl-d ${dirOf(m.pnl)}`;
    pnl.textContent = `${signed(m.pnl)} (${percent(m.pnlPct, true)})`;
    exp.textContent = m.exposure ? `${fiat(m.exposure)} · ${(m.equity > 0 ? m.exposure / m.equity : 0).toFixed(1)}×` : "None";
  };
  paint();
  ticks.push(paint);
  return el(
    "section",
    { class: "ap-card" },
    el("div", { class: "ap-head" }, el("h3", { text: "Your cow vault" }), el("span", { class: `ap-pill ap-${m.state}`, text: state })),
    el(
      "div",
      { class: "ap-top" },
      el("div", { class: "ap-figs" }, fig, pnl),
      el(
        "div",
        { class: "ap-kpis" },
        el("div", {}, el("span", { text: "Exposure" }), exp),
        el("div", {}, el("span", { text: "Open" }), el("strong", { text: String(m.open?.length ?? 0) })),
        el("div", {}, el("span", { text: "Put in" }), el("strong", { text: fiat(m.deposited - m.withdrawn) })),
      ),
    ),
    el("p", { class: "ap-dim", text: `${dollars(m.deposited - m.withdrawn)} in, after withdrawals. ${m.state === "paused" ? "Paused after a hard day: open positions keep their stops; no new calls until you turn it back on." : ""}` }),
    toggle,
    note.node,
  );
}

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
  const exp = el("strong", {});
  const paintExp = () => {
    const ex = p.exposure ?? { notional: 0, multiple: 0 };
    exp.textContent = ex.notional ? `${fiat(ex.notional)} · ${ex.multiple.toFixed(1)}×` : "None";
  };
  paintExp();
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
    // The value on the left; on the right the stats, and under them the window.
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
        el(
          "div",
          { class: "ap-kpis" },
          el("div", {}, el("span", { text: "Exposure" }), exp),
          el("div", {}, el("span", { text: "Open" }), el("strong", { text: String(p.openCount ?? p.open?.length ?? 0) })),
          el("div", {}, el("span", { text: "Since" }), el("strong", { text: since })),
        ),
        tabs,
      ),
    ),
  );
  if (p.series.length < 2) {
    ticks.push(() => {
      fig.textContent = signed(p.value - p.start);
      paintExp();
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
    paintExp();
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

function moneyView(/** @type {any} */ m, /** @type {{ onChange?: () => void }} */ ctx) {
  const amount = el("input", { class: "ap-in", type: "number", inputmode: "decimal", min: "20", step: "1", value: "100", "aria-label": "Amount in USD" });
  const dep = el("button", { class: "ap-btn", type: "button", text: "Deposit" });
  const wd = el("button", { class: "ap-btn ap-quiet", type: "button", text: "Withdraw" });
  const all = el("button", { class: "ap-btn ap-quiet", type: "button", text: "Withdraw all" });
  const note = noteLine();
  const run = async (/** @type {HTMLButtonElement} */ b, /** @type {string} */ path, /** @type {object} */ body, /** @type {string} */ done) => {
    for (const x of [dep, wd, all]) /** @type {HTMLButtonElement} */ (x).disabled = true;
    note.say("Confirm with your passkey…");
    try {
      await withPasskey("cow", path, body);
      note.say(done);
      ctx.onChange?.();
    } catch (err) {
      note.say(reason(err), true);
    } finally {
      for (const x of [dep, wd, all]) /** @type {HTMLButtonElement} */ (x).disabled = false;
    }
  };
  dep.addEventListener("click", () => run(dep, "/cow/deposit", { amount: Number(amount.value) }, "Deposited. Cow Trader takes the next call."));
  wd.addEventListener("click", () => run(wd, "/cow/withdraw", { amount: Number(amount.value) }, "Withdrawn to your wallet."));
  all.addEventListener("click", () => {
    if (!confirm("Close every open position at market and withdraw everything?")) return;
    run(all, "/cow/withdraw", { amount: "all" }, "Closed and withdrawn to your wallet.");
  });
  const has = m.state !== "none";
  return el(
    "section",
    { class: "ap-card" },
    el("h3", { text: has ? "Deposit or withdraw" : "Deposit" }),
    el("div", { class: "ap-row" }, el("span", { class: "ap-cur", text: "$" }), amount),
    el("p", { class: "ap-fine", text: `Your wallet has ${dollars(m.usdc)} USDC. ${has ? `${dollars(m.withdrawable)} can be withdrawn now; the rest is holding open positions.` : "Each call takes a fifth of the vault at the call's leverage (5x so far), with its stop and last target on chain."}` }),
    el("div", { class: "ap-acts" }, dep, ...(has ? [wd, all] : [])),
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
  const net = m.deposited - m.withdrawn;
  m.pnl = m.equity - net;
  m.pnlPct = net > 0 ? (m.pnl / net) * 100 : 0;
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
