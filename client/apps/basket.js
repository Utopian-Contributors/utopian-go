/**
 * One Packages basket: what it holds, how it would have done, and buying it
 * for yourself or as a gift. Drawn in the wallet page's drawer and in the
 * Packages page's sheet alike.
 */
import { dirOf, lineChart } from "../js/chart.js";
import { el } from "../js/dom.js";
import { dollars, percent } from "../js/num.js";
import { loginPath } from "../js/acct.js";
import { coinIcon } from "../js/coin.js";
import { ago, noteLine, reason, signed, tip, withPasskey, post } from "./kit.js";

const DAY = 86_400_000;
const date = (/** @type {number} */ t) => new Date(t).toLocaleDateString("en-US", { month: "short", day: "numeric", year: "numeric" });

/** Shares in whole percents adding to 100, as equal as they go: 7 assets give 15, 15, 14, 14, 14, 14, 14. */
function equalShares(/** @type {number} */ n) {
  const base = Math.floor(100 / n);
  return Array.from({ length: n }, (_, i) => base + (i < 100 - base * n ? 1 : 0));
}

/**
 * @param {any} b a basket as /api/social/apps/baskets/<id> gives it
 * @param {{ signedIn: boolean, feeBps: number, holdings?: any[], onChange?: () => void, minShare?: number, maxShare?: number }} ctx
 */
export function basketView(b, ctx) {
  const root = el("div", { class: "ap-bk" });
  const min = ctx.minShare ?? 5;
  const max = ctx.maxShare ?? 70;
  const equal = equalShares(b.assets.length);
  // The day's suggested split (src/apps/tune.ts), or equal shares before there is one.
  const suggested = Array.isArray(b.defaults) && b.defaults.length === b.assets.length ? [...b.defaults] : [...equal];
  let shares = [...suggested];
  const valid = () => shares.reduce((a, x) => a + x, 0) === 100 && shares.every((x) => Number.isInteger(x) && x >= min && x <= max);
  const isEqual = () => shares.every((x, i) => x === equal[i]);
  const isSuggested = () => shares.every((x, i) => x === suggested[i]);

  // Each asset with its logo and its share, which the buyer can change.
  const total = el("span", { class: "ap-sh-t" });
  const toSuggested = el("button", { class: "ap-link", type: "button", text: "Suggested" });
  const reset = el("button", { class: "ap-link", type: "button", text: "Equal" });

  /** Set asset `i` to `want` percent, within min–max. The others stay as they are: the total shows until it is 100. */
  function setShare(/** @type {number} */ i, /** @type {number} */ want) {
    shares[i] = Math.max(min, Math.min(max, Math.round(want)));
    paintInputs();
    changed();
  }

  const inputs = b.assets.map((a, i) => {
    const input = /** @type {HTMLInputElement} */ (
      el("input", { class: "ap-sh-in", type: "number", inputmode: "numeric", min: String(min), max: String(max), step: "1", value: String(shares[i]), "aria-label": `${a.name}'s share, percent` })
    );
    // The total follows each keystroke; the limits apply once the field is left.
    input.addEventListener("input", () => {
      const v = Number(input.value);
      if (Number.isFinite(v) && input.value !== "") {
        shares[i] = Math.round(v);
        changed();
      }
    });
    input.addEventListener("change", () => {
      const v = Number(input.value);
      if (Number.isFinite(v)) setShare(i, v);
      else paintInputs();
    });
    return input;
  });
  const paintInputs = () => inputs.forEach((input, k) => (input.value = String(shares[k])));
  const stepper = (/** @type {number} */ i, /** @type {number} */ by, /** @type {string} */ label) =>
    el("button", {
      class: "ap-sh-b",
      type: "button",
      text: by > 0 ? "+" : "−",
      "aria-label": `${label} ${by > 0 ? "more" : "less"}`,
      onclick: () => setShare(i, shares[i] + by),
    });
  const list = el(
    "ul",
    { class: "ap-assets" },
    ...b.assets.map((a, i) =>
      el(
        "li",
        {},
        coinIcon({ mint: a.mint, icon: true }, 28, "ap-tk", "ap-tk-coin"),
        el("span", { class: "ap-tk-n" }, el("strong", { text: a.symbol }), el("span", { text: a.name })),
        el("span", { class: "ap-sh" }, stepper(i, -1, a.name), el("label", { class: "ap-sh-f" }, inputs[i], el("span", { text: "%" })), stepper(i, 1, a.name)),
      ),
    ),
  );
  const shareBox = el("section", { class: "ap-card" }, el("div", { class: "ap-head" }, el("h3", { text: "What it holds" }), el("span", { class: "ap-sh-foot" }, total, toSuggested, reset)), list);

  // The backtest, re-run in the shares chosen, a moment after the last change.
  let test = backtestView(b.test);
  let timer = 0;
  let asked = 0;
  async function retest() {
    const run = ++asked;
    try {
      const res = await fetch(`/api/social/apps/baskets/${encodeURIComponent(b.id)}${isEqual() ? "" : `?w=${shares.join(",")}`}`, { headers: { Accept: "application/json" } });
      const data = await res.json();
      if (run !== asked || !res.ok) return;
      const next = backtestView(data.test);
      test.replaceWith(next);
      test = next;
    } catch {
      // The backtest shown stays.
    }
  }
  function changed() {
    const sum = shares.reduce((a, x) => a + (Number.isFinite(x) ? x : 0), 0);
    total.textContent = valid() ? "100%" : sum !== 100 ? `${sum}% of 100%` : `Each ${min}–${max}%`;
    total.classList.toggle("bad", !valid());
    reset.hidden = isEqual();
    toSuggested.hidden = isSuggested() || suggested.every((x, i) => x === equal[i]);
    clearTimeout(timer);
    if (valid()) timer = setTimeout(retest, 350);
  }
  toSuggested.addEventListener("click", () => {
    shares = [...suggested];
    paintInputs();
    changed();
  });
  reset.addEventListener("click", () => {
    shares = [...equal];
    paintInputs();
    changed();
  });
  changed();

  root.append(shareBox, test);
  for (const h of ctx.holdings?.filter((x) => x.basket === b.id) ?? []) root.append(holdingView(h, ctx));
  root.append(el("div", { class: "ap-duo-wrap" }, buyView(b, ctx, () => (valid() ? (isEqual() ? null : [...shares]) : undefined))));
  return root;
}


/** How $1,000 would have done, rebalanced and not. */
export function backtestView(/** @type {any} */ t) {
  const box = el("section", { class: "ap-card" });
  if (!t) {
    box.append(el("p", { class: "ap-dim", text: "These assets have no shared trading days on Solana yet, so there is nothing to backtest. It fills in as they trade." }));
    return box;
  }
  const last = t.values.length - 1;
  const fig = el("strong", { class: "ap-fig", text: dollars(t.values[last]) });
  const when = el("span", { class: "ap-dim", text: `$1,000 on ${date(t.from)}, today` });
  const chart = el("div", { class: "pc ap-chart" });
  box.append(el("div", { class: "ap-figs" }, fig, when), chart);
  const lc = lineChart(chart, (i) => {
    const k = i < 0 ? last : i;
    fig.textContent = dollars(t.values[k]);
    when.textContent = i < 0 ? `$1,000 on ${date(t.from)}, today` : date(t.from + k * t.step);
  });
  // Drawn once it is in the page, so it has a width.
  requestAnimationFrame(() => lc.draw({ v: t.values, step: t.step }, dirOf(t.ret)));
  const edge = t.ret - t.heldRet;
  box.append(
    el(
      "dl",
      { class: "ap-stats" },
      el("dt", { text: "Rebalanced" }),
      el("dd", { class: `wl-d ${dirOf(t.ret)}`, text: percent(t.ret, true) }),
      el("dt", { text: "Bought and held" }),
      el("dd", { class: `wl-d ${dirOf(t.heldRet)}`, text: percent(t.heldRet, true) }),
      el("dt", { text: "Made over holding" }),
      el("dd", { class: `wl-d ${dirOf(edge)}`, text: percent(edge, true) }),
      el("dt", { text: "Deepest fall" }),
      el("dd", { text: percent(t.drawdown) }),
      el(
        "dt",
        {},
        "Rebalances ",
        tip("Hourly prices on Solana, checked every hour and rebalanced whenever an asset strays by 5% of its share, at 0.2% a trade. Past returns are no promise of future ones."),
      ),
      el("dd", { text: `${t.rebalances} in ${Math.round(t.days)} days` }),
    ),
  );
  return box;
}

/** A package someone holds: its value, and selling it; or a gift link still waiting. */
export function holdingView(/** @type {any} */ h, /** @type {{ onChange?: () => void }} */ ctx) {
  const note = noteLine();
  const box = el("section", { class: "ap-card ap-own" });
  if (h.pendingGift) {
    const revoke = el("button", { class: "ap-btn ap-quiet", type: "button", text: "Take it back" });
    revoke.addEventListener("click", async () => {
      revoke.disabled = true;
      try {
        await post("/packages/revoke", { id: h.id });
        ctx.onChange?.();
      } catch (err) {
        note.say(reason(err), true);
        revoke.disabled = false;
      }
    });
    box.append(
      el("h3", { text: "Gift link waiting" }),
      el("p", { class: "ap-dim", text: `${dollars(h.value ?? h.deposited - h.fee)} · unclaimed until ${date(h.pendingGift.until)}. Whoever opens the link first gets it.` }),
      revoke,
      note.node,
    );
    return box;
  }
  const value = h.value ?? h.deposited - h.fee;
  const pnl = value - h.deposited;
  const status = { buying: "Buying its assets…", selling: "Selling…", active: h.rebalanced ? `Rebalanced ${ago(h.rebalanced)}` : "Holding" }[h.status] ?? h.status;
  const sell = el("button", { class: "ap-btn ap-quiet", type: "button", text: "Sell to USDC" });
  sell.disabled = h.status !== "active";
  sell.addEventListener("click", async () => {
    if (!confirm("Sell everything in this package and send the USDC to your wallet?")) return;
    sell.disabled = true;
    note.say("Confirm with your passkey…");
    try {
      await withPasskey("packages", "/packages/sell", { id: h.id });
      note.say("Selling. The USDC lands in your wallet in a minute or two.");
      ctx.onChange?.();
    } catch (err) {
      note.say(reason(err), true);
      sell.disabled = false;
    }
  });
  box.append(
    el("h3", { text: h.giftFrom ? `Yours, from ${h.giftFrom}` : "You hold this" }),
    el("div", { class: "ap-figs" }, el("strong", { class: "ap-fig", text: dollars(value) }), el("span", { class: `wl-d ${dirOf(pnl)}`, text: `${signed(pnl)} on ${dollars(h.deposited)}` })),
    el("p", { class: "ap-dim", text: status + (h.note ? ` · ${h.note}` : "") }),
    sell,
    note.node,
  );
  return box;
}

/**
 * Buy and Gift, two cards side by side where there is room (apps.css
 * .ap-duo, by the space the cards have, so the wallet's narrow drawer
 * stacks them). Signed out, one card asking them to log in.
 */
function buyView(/** @type {any} */ b, /** @type {{ signedIn: boolean, feeBps: number, onChange?: () => void }} */ ctx, /** @type {() => number[] | null | undefined} */ getShares) {
  if (!ctx.signedIn) {
    return el(
      "section",
      { class: "ap-card" },
      el("h3", { text: "Buy or gift" }),
      el("p", { class: "ap-dim", text: "Pay in USDC from your wallet, for yourself or as a gift by link." }),
      el("a", { class: "ap-btn", href: loginPath(), text: "Log in to buy" }),
    );
  }
  return el("div", { class: "ap-duo" }, orderCard(b, ctx, false, getShares), orderCard(b, ctx, true, getShares));
}

/**
 * One way of paying for a package: for yourself (Buy) or as a gift by link
 * (Gift). An amount, then a checkout that says exactly what leaves the
 * wallet and where it goes, then the passkey.
 */
function orderCard(/** @type {any} */ b, /** @type {{ feeBps: number, onChange?: () => void }} */ ctx, /** @type {boolean} */ gift, /** @type {() => number[] | null | undefined} */ getShares) {
  const box = el("section", { class: "ap-card" }, el("h3", { text: gift ? "Gift" : "Buy" }));
  const amount = /** @type {HTMLInputElement} */ (
    el("input", { class: "ap-in", type: "number", inputmode: "decimal", min: "10", max: String(b.maxBuy), step: "1", value: "100", "aria-label": "Amount in USD" })
  );
  const next = el("button", { class: "ap-btn", type: "submit" });
  const note = noteLine();
  const paint = () => {
    next.textContent = `${gift ? "Gift" : "Buy"} ${dollars(Number(amount.value) || 0)}`;
  };
  amount.addEventListener("input", paint);
  paint();
  const form = el("form", { class: "ap-form" }, el("div", { class: "ap-row" }, el("span", { class: "ap-cur", text: "$" }), amount), next, note.node);
  form.addEventListener("submit", (e) => {
    e.preventDefault();
    const n = Number(amount.value);
    if (!(n >= 10)) return note.say("The least a package takes is $10.00.", true);
    if (n > b.maxBuy) return note.say(`${b.name} takes at most ${dollars(b.maxBuy)} at a time.`, true);
    const shares = getShares();
    if (shares === undefined) return note.say("Set the shares to add up to 100% first.", true);
    note.say("");
    box.replaceChildren(box.firstChild, checkout(b, ctx, gift, n, shares, () => box.replaceChildren(box.firstChild, form)));
  });
  box.append(form);
  return box;
}

/** What is paid, line by line, and the passkey to pay it. */
function checkout(/** @type {any} */ b, /** @type {{ feeBps: number, onChange?: () => void }} */ ctx, /** @type {boolean} */ gift, /** @type {number} */ n, /** @type {number[] | null} */ shares, /** @type {() => void} */ back) {
  const fee = Math.round(n * ctx.feeBps) / 10_000;
  const split = (shares ?? equalShares(b.assets.length)).map((x, i) => `${b.assets[i].symbol} ${x}%`).join(" · ");
  const rows = /** @type {[string, string][]} */ ([
    ["Split", split],
    ["Into the package", dollars(n - fee)],
    [`Fee (${(ctx.feeBps / 100).toFixed(2)}%)`, dollars(fee)],
    ["Network fees", "0.02 SOL, kept in the package"],
    ["From your wallet", `${dollars(n)} USDC + 0.02 SOL`],
  ]);
  const pay = el("button", { class: "ap-btn", type: "button", text: "Confirm" });
  const cancel = el("button", { class: "ap-btn ap-quiet", type: "button", text: "Back", onclick: back });
  const note = noteLine();
  const out = el("div", {});
  const view = el(
    "div",
    { class: "ap-form" },
    el("dl", { class: "ap-stats ap-co" }, ...rows.flatMap(([k, v]) => [el("dt", { text: k }), el("dd", { text: v })])),
    el("p", {
      class: "ap-fine",
      text: gift
        ? "You get a link to send. Whoever opens it first while logged in gets the package; unclaimed after 30 days, it comes back to you. The SOL comes back when the package is sold."
        : "The package buys its assets within a minute and keeps them balanced. The SOL comes back when it is sold.",
    }),
    el("div", { class: "ap-acts ap-co-acts" }, pay, cancel),
    note.node,
    out,
  );
  pay.addEventListener("click", async () => {
    pay.disabled = cancel.disabled = true;
    note.say("Confirm with your passkey…");
    try {
      const r = await withPasskey("packages", "/packages/buy", { basket: b.id, amount: n, ...(gift ? { link: true } : {}), ...(shares ? { shares } : {}) });
      pay.remove();
      cancel.textContent = "Done";
      cancel.disabled = false;
      if (r.code) {
        note.say("Bought. Send this link: it is shown only now.");
        out.append(shareLink(`${location.origin}/packages/claim#${r.code}`, b.name));
      } else note.say("Bought. It buys its assets over the next minute; you will get an alert.");
      ctx.onChange?.();
    } catch (err) {
      note.say(reason(err), true);
      pay.disabled = cancel.disabled = false;
    }
  });
  return view;
}

function shareLink(/** @type {string} */ link, /** @type {string} */ name) {
  const input = el("input", { class: "ap-in", readonly: true, value: link, "aria-label": "Gift link" });
  const copy = el("button", { class: "ap-btn ap-quiet", type: "button", text: "Copy" });
  copy.addEventListener("click", async () => {
    try {
      await navigator.clipboard.writeText(link);
      copy.textContent = "Copied";
    } catch {
      /** @type {HTMLInputElement} */ (input).select();
    }
  });
  const kids = [input, copy];
  if (navigator.share) {
    const share = el("button", { class: "ap-btn", type: "button", text: "Share" });
    share.addEventListener("click", () => navigator.share({ title: `A ${name} package for you`, text: `I got you a ${name} package on UtopianGO.`, url: link }).catch(() => {}));
    kids.push(share);
  }
  return el("div", { class: "ap-share" }, ...kids);
}

/**
 * A card for a package in a row: its mark large in the corner, faded into
 * the card as the home page's tiles have theirs (apps.css .ap-bc img), its
 * name, what it holds, and what rebalancing made over holding in its
 * backtest, in percent — or, held, its value and PnL.
 */
export function basketCard(/** @type {any} */ b, /** @type {() => void} */ open, /** @type {any} */ held) {
  const t = b.test;
  let last;
  if (held) {
    const value = held.value ?? held.deposited - held.fee;
    const pnl = value - held.deposited;
    last = el("span", { class: `ap-bc-r wl-d ${dirOf(pnl)}`, text: `${dollars(value)} · ${signed(pnl)}` });
  } else if (t) {
    // What rebalancing made over holding the same $1,000, across the backtest.
    const edge = t.ret - t.heldRet;
    last = el("span", { class: `ap-bc-r wl-d ${dirOf(edge)}`, text: `${percent(edge, true)} vs hold` });
  } else last = el("span", { class: "ap-bc-r", text: "No history yet" });
  return strategyCard(`ap-bc-${b.id}`, `/ic-pk-${b.id}.svg`, b.name, b.assets.map((a) => a.symbol).join(" · "), last, open);
}

/** The card every strategy is drawn as: Cow Trader's and each package's. */
export function strategyCard(
  /** @type {string} */ cls,
  /** @type {string} */ mark,
  /** @type {string} */ name,
  /** @type {string} */ sub,
  /** @type {HTMLElement} */ last,
  /** @type {() => void} */ open,
) {
  return el(
    "button",
    { class: `ap-bc ${cls}`, type: "button", onclick: open },
    el("img", { src: mark, alt: "", width: 32, height: 32, loading: "lazy", decoding: "async" }),
    el("strong", { text: name }),
    el("span", { class: "ap-bc-a", text: sub }),
    last,
  );
}

export { DAY };
