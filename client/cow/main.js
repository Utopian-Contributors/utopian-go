/**
 * Cow Trader's page: Mark's record and what copying it would have made, for
 * anyone; for someone signed in, their vault, deposits and withdrawals, and
 * alerts. Everything is drawn by client/apps/cow.js, shared with the wallet.
 */
import { el } from "../js/dom.js";
import { $, startPage } from "../apps/page.js";
import { alertsControl, eventList, get } from "../apps/kit.js";
import { cowView } from "../apps/cow.js";

const me = startPage();
const box = $("ap-main");
// The FAQ is the document's (cow.html), so it reads without the script; drawn
// into the right-hand column from here on, the same nodes each time.
const faqBox = $("ap-faq");
const faq = el("div", { class: "ap-stack" }, ...faqBox.children);
faqBox.remove();

async function paint() {
  try {
    const [record, who] = await Promise.all([get("/cow/record"), me]);
    const [mine, { events }] = who
      ? await Promise.all([get("/cow").catch(() => null), get("/events?app=cow").catch(() => ({ events: [] }))])
      : [null, { events: [] }];
    const before = who ? [alertsControl("cow"), el("section", { class: "ap-card" }, el("h3", { text: "What it did" }), eventList(events, "cow"))] : [];
    box.replaceChildren(cowView(record, mine, { onChange: paint, side: { before, after: [faq] } }));
    box.removeAttribute("aria-busy");
  } catch (err) {
    box.removeAttribute("aria-busy");
    box.replaceChildren(el("p", { class: "ap-err", text: /** @type {Error} */ (err).message }));
  }
}

void paint();
// Marks tick in place (client/apps/cow.js follow); what they cannot tell, a new call, a stop
// hit, a deposit landing, is read again each minute while the page is open and seen.
setInterval(() => document.visibilityState === "visible" && paint(), 60_000);
