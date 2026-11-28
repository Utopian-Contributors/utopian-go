/**
 * Packages' page: every package as a card, each opening in a sheet with its
 * backtest and its Buy (client/apps/basket.js, shared with the wallet); the
 * packages the person holds; and a gift link's landing, /packages/claim#code.
 */
import { el } from "../js/dom.js";
import { sheetDialog } from "../js/sheet.js";
import { loginPath } from "../js/acct.js";
import { $, startPage } from "../apps/page.js";
import { alertsControl, eventList, get, post, reason } from "../apps/kit.js";
import { basketCard, basketView, holdingView } from "../apps/basket.js";
import { columns } from "../apps/cow.js";

const me = startPage();
const box = $("ap-main");
// The FAQ is the document's (packages.html); drawn into the right-hand column from here on.
const faqBox = $("ap-faq");
const faq = el("div", { class: "ap-stack" }, ...faqBox.children);
faqBox.remove();

/** @type {any[]} */
let packages = [];
let feeBps = 20;
/** @type {any[]} */
let holdings = [];
let signedIn = false;

async function paint() {
  try {
    const [list, who] = await Promise.all([get("/baskets?tests=1"), me]);
    packages = list.packages;
    feeBps = list.feeBps;
    signedIn = !!who;
    holdings = signedIn ? (await get("/packages").catch(() => ({ holdings: [] }))).holdings : [];
    const grid = el("div", { class: "ap-grid" }, ...packages.map((b) => basketCard(b, () => open(b.id), holdings.find((h) => h.basket === b.id && !h.pendingGift))));
    // Under the packages, two columns of cards: yours and what they did; alerts and the FAQ.
    // Both start on a card, so their tops line up.
    const left = [];
    const right = [];
    left.push(...holdings.map((h) => holdingView({ ...h }, { onChange: paint })));
    if (signedIn) {
      const { events } = await get("/events?app=packages").catch(() => ({ events: [] }));
      left.push(el("section", { class: "ap-card" }, el("h3", { text: "What it did" }), eventList(events, "packages")));
      right.push(alertsControl("packages"));
    }
    right.push(faq);
    box.replaceChildren(grid, left.length ? columns(left, right) : faq);
    box.removeAttribute("aria-busy");
    const id = location.hash.slice(1);
    if (location.pathname === "/packages" && packages.some((b) => b.id === id)) open(id);
  } catch (err) {
    box.removeAttribute("aria-busy");
    box.replaceChildren(el("p", { class: "ap-err", text: /** @type {Error} */ (err).message }));
  }
}

/** A package in an iOS sheet: what it holds, its backtest, and Buy. */
function open(/** @type {string} */ id) {
  const b = packages.find((x) => x.id === id);
  if (!b) return;
  const dialog = /** @type {HTMLDialogElement} */ (el("dialog", { class: "ap-sheet" }, el("h2", { text: b.name })));
  document.body.append(dialog);
  const parts = sheetDialog(dialog);
  parts.body.append(basketView(b, { signedIn, feeBps, holdings, onChange: paint }));
  dialog.addEventListener("close", () => {
    dialog.remove();
    if (location.hash) history.replaceState(null, "", location.pathname);
  });
  dialog.showModal();
  if (location.hash !== `#${id}`) history.replaceState(null, "", `/packages#${id}`);
}

/** /packages/claim#<code>: claim the gift once signed in, then show the packages. */
async function claim() {
  const code = location.hash.slice(1);
  history.replaceState(null, "", "/packages");
  if (!(await me)) {
    // Through the login page and back here with the code, which never reaches the server's logs.
    sessionStorage.setItem("ap.claim", code);
    box.replaceChildren(
      el("section", { class: "ap-card" }, el("h3", { text: "Someone sent you a package" }), el("p", { class: "ap-dim", text: "Log in, or make an account, to claim it. It is yours once you do." }), el("a", { class: "ap-btn", href: loginPath("/packages"), text: "Log in to claim" })),
    );
    box.removeAttribute("aria-busy");
    return false;
  }
  try {
    const { holding } = await post("/packages/claim", { code });
    box.before(el("section", { class: "ap-card" }, el("h3", { text: `A ${holding.name} package is yours` }), el("p", { class: "ap-dim", text: "It keeps itself balanced from here. Find it under Yours, and in your wallet." })));
  } catch (err) {
    box.before(el("p", { class: "ap-err", text: reason(err) }));
  }
  return true;
}

(async () => {
  if (location.pathname === "/packages/claim" && location.hash.length > 10) {
    if (!(await claim())) return;
  } else {
    const kept = sessionStorage.getItem("ap.claim");
    if (kept && (await me)) {
      sessionStorage.removeItem("ap.claim");
      history.replaceState(null, "", `/packages/claim#${kept}`);
      await claim();
    }
  }
  await paint();
})();
