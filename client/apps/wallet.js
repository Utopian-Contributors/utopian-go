/**
 * Cow Trader and Packages on the wallet page: a row of Apps (the cow vault
 * with its PnL, and each package held) over Movers, a row of Packages (every
 * basket) under New, each opening in the page's drawer.
 *
 * Its own script, after wallet.js (wallet.html), because wallet.js sits at
 * its first-flight guardrail. So it touches none of wallet.js's state: it
 * opens the drawer the way wallet/main.js choose() does — the same body
 * classes, the same step pushed on a phone, which main.js's popstate and
 * Back already undo — and lays its card over the token card instead of
 * replacing it. A pick of any token puts the token card back first, so
 * picking the token that was open still shows it (wallet/panel.js draws only
 * when the token changes).
 */
import { dirOf } from "../js/chart.js";
import { el } from "../js/dom.js";
import { account } from "../js/me.js";
import { dollars, percent } from "../js/num.js";
import CSS from "./apps.css";
import { basketCard, basketView, strategyCard } from "./basket.js";
import { cowView } from "./cow.js";
import { alertsControl, eventList, get, signed } from "./kit.js";

const side = /** @type {HTMLElement} */ (document.getElementById("wl-s"));
const row = /** @type {HTMLElement} */ (document.getElementById("wl-st"));
const phone = matchMedia("(max-width: 900px)");

/** The app's card in the drawer, while one is open. */
let card = /** @type {HTMLElement | null} */ (null);

/** Take the card away and give the drawer back what it had. */
function lift() {
  card?.remove();
  card = null;
  for (const kid of side.children) /** @type {HTMLElement} */ (kid).hidden = false;
}

function open(/** @type {string} */ title, /** @type {string} */ mark, /** @type {HTMLElement} */ body) {
  lift();
  for (const kid of side.children) /** @type {HTMLElement} */ (kid).hidden = true;
  for (const r of document.querySelectorAll(".wl-r.on,.wl-rc.on")) r.classList.remove("on");
  card = el(
    "div",
    { class: "tp-card" },
    el(
      "div",
      { class: "tp-h" },
      el("img", { src: mark, alt: "", width: 32, height: 32 }),
      el("div", { class: "tp-t" }, el("strong", { text: title })),
      el("button", { class: "tp-x", type: "button", title: "Close", "aria-label": "Close", onclick: close }),
    ),
    body,
  );
  side.append(card);
  document.body.classList.add("wl-open");
  if (matchMedia("(min-width: 960px)").matches) return;
  if (phone.matches) {
    if (!document.body.classList.contains("deep")) history.pushState({ wlDeep: true }, "");
    document.body.classList.add("deep");
    window.scrollTo(0, 0);
  } else {
    document.body.classList.add("deep");
    side.scrollIntoView({ behavior: "smooth" });
  }
}

/** The ×: as wallet/main.js shut() does it — back out of the step on a phone, close the drawer elsewhere. */
function close() {
  lift();
  if (phone.matches) {
    if (history.state?.wlDeep) history.back();
    else document.body.classList.remove("deep");
    return;
  }
  document.body.classList.remove("wl-open");
}

// A token picked anywhere on the page: its card back before wallet.js draws it.
document.addEventListener(
  "click",
  (e) => {
    const t = /** @type {Element} */ (e.target);
    if (card && t.closest?.(".wl-r, .wl-rc")) lift();
  },
  true,
);

/** Each card row's fade at its end (wallet/main.js edges) listens for the row's scroll. */
const edges = (/** @type {HTMLElement} */ row) => row.dispatchEvent(new Event("scroll"));

async function mount() {
  if (!document.getElementById("ap-css")) document.head.append(el("style", { id: "ap-css", text: CSS }));
  const signedIn = !!(await account());
  const [list, record, mine, held] = await Promise.all([
    get("/baskets?tests=1"),
    get("/cow/record").catch(() => null),
    signedIn ? get("/cow").catch(() => null) : null,
    signedIn ? get("/packages").catch(() => ({ holdings: [] })) : { holdings: [] },
  ]);
  const holdings = held.holdings;
  const refresh = () => void mount().catch(() => {});

  const openBasket = (/** @type {any} */ b) => {
    const body = el("div", { class: "ap-dr" }, basketView(b, { signedIn, feeBps: list.feeBps, holdings, onChange: refresh }));
    if (signedIn) body.append(alertsControl("packages"));
    open(b.name, `/ic-pk-${b.id}.svg`, body);
  };
  const openCow = async () => {
    const body = el("div", { class: "ap-dr" }, cowView(record ?? { paper: { closed: 0 }, recent: [] }, mine, { onChange: refresh }));
    open("Cow Trader", "/ic-cow.svg", body);
    if (signedIn) {
      body.append(alertsControl("cow"));
      const { events } = await get("/events?app=cow").catch(() => ({ events: [] }));
      body.append(el("section", { class: "ap-card" }, el("h3", { text: "What it did" }), eventList(events, "cow")));
    }
  };

  // Strategies: Cow Trader — its vault's PnL once there is a deposit, its
  // paper record before — then every package, held ones with their value and PnL.
  const enrolled = mine && mine.state !== "none";
  // The past month of the paper record, the same window as every package's card.
  const paperRet = (() => {
    const series = record?.paper?.series;
    if (!record?.paper?.closed || !series?.length) return null;
    const from = Date.now() - 30 * 86_400_000;
    const before = [...series].reverse().find((p) => p.at <= from) ?? series[0];
    return (series[series.length - 1].value / before.value - 1) * 100;
  })();
  const cow = strategyCard(
    "ap-bc-cow",
    "/ic-cow.svg",
    "Cow Trader",
    enrolled ? `Vault ${dollars(mine.equity)}` : "Copy-trading",
    enrolled
      ? el("span", { class: `ap-bc-r wl-d ${dirOf(mine.pnl)}`, text: `${signed(mine.pnl)} PnL` })
      : el("span", { class: `ap-bc-r wl-d ${dirOf(paperRet)}`, text: paperRet == null ? "Paper" : `${percent(paperRet, true)} 30d` }),
    openCow,
  );
  const packages = list.packages.map((b) => basketCard(b, () => openBasket(b), holdings.find((h) => h.basket === b.id && !h.pendingGift)));
  row.replaceChildren(cow, ...packages);
  row.closest("[hidden]")?.removeAttribute("hidden");
  edges(row);

  // The wallet's own alerts, under the rows: someone sent you a token.
  if (signedIn && !document.getElementById("wl-al")) {
    const alerts = alertsControl("wallet");
    alerts.id = "wl-al";
    document.querySelector(".wl-ft")?.after(alerts);
  }

  // /wallet#cow or /wallet#<basket> opens on it, as an alert's link may.
  const want = location.hash.slice(1);
  if (want) history.replaceState(history.state, "", location.pathname + location.search);
  if (want === "cow") void openCow();
  else {
    const b = list.packages.find((x) => x.id === want);
    if (b) openBasket(b);
  }
}

if (side && row) void mount().catch(() => {});
