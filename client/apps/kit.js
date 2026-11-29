/**
 * What Cow Trader's and Packages' screens share, wherever they are drawn:
 * their own pages (client/cow, client/packages) and the wallet page's drawer
 * (client/apps/wallet.js). The API, the passkey step every money route
 * takes, alerts, and the list of what the apps have done.
 */
import { el } from "../js/dom.js";
import { assertion, why } from "../js/passkey.js";
import { dollars } from "../js/num.js";
import { ALERT_APPS, alertsOn, setAlerts, supportText } from "../js/alerts.js";

export const API = "/api/social/apps";

/** @param {string} path */
export async function get(path) {
  const res = await fetch(API + path, { headers: { Accept: "application/json" } });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw Object.assign(new Error(data.error || "Could not load this."), { status: res.status });
  return data;
}

/** @param {string} path @param {object} [body] */
export async function post(path, body) {
  const res = await fetch(API + path, {
    method: "POST",
    headers: { "Content-Type": "application/json", Accept: "application/json" },
    body: JSON.stringify(body || {}),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw Object.assign(new Error(data.error || "Something went wrong."), data, { status: res.status });
  return data;
}

/**
 * A money route: try it once, and when the server asks for the passkey
 * (403 stepUp), sign its challenge and send it again with the assertion.
 * Asking first lets the server refuse a bad amount before any prompt.
 * @param {"cow" | "packages"} app
 * @param {string} path
 * @param {object} body
 */
export async function withPasskey(app, path, body) {
  try {
    return await post(path, body);
  } catch (err) {
    if (!(/** @type {any} */ (err).stepUp) || /** @type {any} */ (err).passkey === false) throw err;
  }
  const proof = await assertion(await post(`/${app}/options`));
  return post(path, { ...body, ...proof });
}

/** What a failure says, in the words a person can act on. */
export const reason = (/** @type {any} */ err) => (err?.name === "NotAllowedError" ? "Passkey was cancelled." : why(err));

export const signed = (/** @type {number} */ n) => `${n >= 0 ? "+" : "−"}${dollars(Math.abs(n))}`;

/**
 * A small "?" that shows `text` on hover, focus or tap; `below` opens it
 * downward, for the top of a card. The bubble starts at the "?"; as it opens
 * it moves left as far as it must to end 16px short of the screen's edge.
 */
export function tip(/** @type {string} */ text, below = false) {
  const b = el("button", { class: `ap-tip${below ? " ap-tip-down" : ""}`, type: "button", "aria-label": text, "data-tip": text, text: "?" });
  const fit = () => {
    const { left } = b.getBoundingClientRect();
    const room = document.documentElement.clientWidth - 16;
    const over = left + Math.min(262, room - 16) - room;
    b.style.setProperty("--tip-x", `${-Math.max(0, Math.min(over, left - 16))}px`);
  };
  b.addEventListener("pointerenter", fit);
  b.addEventListener("focus", fit);
  // A tap opens and closes it: iOS Safari never focuses a tapped button, so :focus alone left it shut on phones.
  b.addEventListener("click", (e) => {
    e.stopPropagation();
    fit();
    const on = b.classList.toggle("on");
    if (!on) return;
    const shut = (/** @type {Event} */ ev) => {
      if (ev.target === b) return;
      b.classList.remove("on");
      removeEventListener("pointerdown", shut, true);
      removeEventListener("scroll", shut, true);
    };
    addEventListener("pointerdown", shut, true);
    addEventListener("scroll", shut, true);
  });
  return b;
}

/** A line saying how something went, red or quiet. */
export function noteLine() {
  const node = el("p", { class: "ap-note", role: "status", "aria-live": "polite" });
  return {
    node,
    /** @param {string} text @param {boolean} [bad] */
    say(text, bad = false) {
      node.textContent = text;
      node.classList.toggle("bad", bad);
    },
  };
}

/** "2h ago", "3d ago". */
export function ago(/** @type {number} */ at) {
  const m = Math.max(0, (Date.now() - at) / 60_000);
  if (m < 1) return "just now";
  if (m < 60) return `${Math.floor(m)}m ago`;
  if (m < 48 * 60) return `${Math.floor(m / 60)}h ago`;
  return `${Math.floor(m / 1440)}d ago`;
}

/* —— Alerts —— */

/**
 * The Alerts card for one app: "Turn on alerts" for this device, and the
 * notification saying they are on (js/alerts.js). On an iPhone this only
 * works from the app added to the Home Screen, so there it says how. The
 * home page's Notifications sheet (client/prefs) has every app's together.
 * @param {import("../js/alerts.js").AlertApp} app
 */
export function alertsControl(app) {
  const status = el("span", { class: "ap-al-s" });
  const button = el("button", { class: "ap-btn ap-al-b", type: "button", text: "Turn on alerts" });
  const box = el(
    "section",
    { class: "ap-card" },
    el("h3", { text: "Alerts" }),
    el("div", { class: "ap-al" }, status, button),
  );
  const what = ALERT_APPS[app].what;

  /** @param {boolean} on */
  function show(on) {
    button.hidden = false;
    button.textContent = on ? "Turn off" : "Turn on alerts";
    button.classList.toggle("ap-quiet", on);
    status.textContent = on ? `On for this device: a notification ${what}.` : `Get a notification on this device ${what}.`;
  }

  async function paint() {
    const why = supportText();
    if (why) {
      button.hidden = true;
      status.textContent = why;
      return;
    }
    show((await alertsOn()).includes(app));
  }

  button.addEventListener("click", async () => {
    const turnOn = button.textContent !== "Turn off";
    button.disabled = true;
    // At once, as a tap should answer; put back if the server says no.
    show(turnOn);
    try {
      show((await setAlerts(app, turnOn)).includes(app));
    } catch (err) {
      show(!turnOn);
      status.textContent = supportText() || reason(err);
    } finally {
      button.disabled = false;
    }
  });

  void paint().catch(() => {});
  return box;
}

/** What the app has done for this person, newest first. */
const EMPTY = {
  cow: ["No trades yet", "When Cow Trader opens or closes a position for you, it shows up here, with what it made or lost."],
  packages: ["No activity yet", "When a package of yours is bought, rebalanced, sold or claimed as a gift, it shows up here."],
};

/**
 * What the app has done for this person, newest first; before anything has
 * happened, a quiet empty state saying what will appear.
 * @param {{title: string, body: string, at: number, url: string}[]} events
 * @param {"cow" | "packages"} app
 */
export function eventList(events, app) {
  if (!events.length) {
    const [title, line] = EMPTY[app];
    return el(
      "div",
      { class: "ap-empty" },
      el("img", { src: "/ic-clock.svg", alt: "", width: 40, height: 40 }),
      el("strong", { text: title }),
      el("span", { text: line }),
    );
  }
  return el(
    "ul",
    { class: "ap-ev" },
    ...events.map((e) => el("li", {}, el("strong", { text: e.title }), el("span", { text: e.body }), el("time", { text: ago(e.at) }))),
  );
}
