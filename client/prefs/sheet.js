/**
 * Settings and Notifications: the sheets the home page's two buttons open
 * (client/index.html #hm-ic), drawn as iOS's Settings lays itself out; and
 * Edit profile's Passkey and Recovery phrase (client/edit), which open the
 * same sheet straight on that step. The home page fetches it as a bundle of
 * its own on the first tap (prefs/main.js, js/main.js).
 *
 * Everything happens in the sheet: an option opens its step in place, with
 * Back to where it came from, and nothing goes to another page. Settings is
 * the account in one place: Notifications, the passkey and the recovery
 * phrase, the wallet's address, the accounts on this device, and logging
 * out. Notifications is each app's alerts for this device, as switches
 * (js/alertswitch.js).
 */
import { loginPath, logOut, openAccounts } from "../js/acct.js";
import { ALERT_APPS, alertSupport, alertsOn, supportText } from "../js/alerts.js";
import { alertSwitch } from "../js/alertswitch.js";
import { busy } from "../js/busy.js";
import { el } from "../js/dom.js";
import { backButton } from "../js/ios-sheet.js";
import { account } from "../js/me.js";
import { assertion, register, why } from "../js/passkey.js";
import { dismissible } from "../js/sheet.js";
import { injectStyles } from "../js/ui.js";
import CSS from "./prefs.css";

/** @typedef {"settings" | "notifications" | "passkey" | "phrase"} View */

const TITLES = { settings: "Settings", notifications: "Notifications", passkey: "Passkey", phrase: "Recovery Phrase" };

/** The tiles' colours: each app's own, as on the home page; iOS's for the rest. */
const TILE = {
  cow: ["#5cc98a", "#1c7346"],
  packages: ["#8f7cf6", "#3b2a9c"],
  social: ["#5fb0ff", "#1c58b8"],
  wallet: ["#b9824e", "#5c3418"],
  bell: ["#ff6961", "#e0242c"],
  passkey: ["#4cd964", "#1f9e3e"],
  phrase: ["#ffb340", "#e07800"],
  device: ["#7d7aff", "#4b46d6"],
  legal: ["#aeaeb2", "#727277"],
};

async function send(/** @type {string} */ path, /** @type {object} */ body) {
  const res = await fetch(path, {
    method: "POST",
    headers: { "Content-Type": "application/json", Accept: "application/json" },
    body: JSON.stringify(body || {}),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw Object.assign(new Error(data.error || "Something went wrong. Try again."), data);
  return data;
}

/** A row's leading tile: the mark, in its own colours, on the row's colour. */
function tile(/** @type {keyof typeof TILE} */ tone, /** @type {string} */ mark) {
  const [hi, lo] = TILE[tone];
  return el(
    "span",
    { class: "pf-ic", style: `--hi:${hi};--lo:${lo}`, "aria-hidden": "true" },
    el("img", { src: mark, alt: "", width: 22, height: 22 }),
  );
}

/**
 * One row: a link (`href`), a button (`onclick`; `go` gives it the chevron of
 * a row that opens a step), or a plain row holding a control (`end`).
 * @param {{ lead?: Node | null, title: string, sub?: string, value?: string | Node | null, href?: string,
 *   onclick?: (e: Event) => void, end?: Node | null, cls?: string, go?: boolean, blank?: boolean }} o
 */
function row({ lead = null, title, sub, value = null, href, onclick, end = null, cls = "", go = false, blank = false }) {
  const kids = [
    lead,
    el("span", { class: "pf-tx" }, el("span", { class: "pf-tt", text: title }), sub ? el("span", { class: "pf-st", text: sub }) : null),
    typeof value === "string" ? el("span", { class: "pf-val", text: value }) : value,
    end,
  ];
  const c = `pf-r${go ? " pf-go" : ""}${cls ? ` ${cls}` : ""}`;
  if (href) return el("a", { class: c, href, ...(blank ? { target: "_blank", rel: "noopener" } : {}) }, ...kids);
  if (onclick) return el("button", { class: c, type: "button", onclick }, ...kids);
  return el("div", { class: c }, ...kids);
}

/**
 * A section: a header, its group, a footer. `say` puts a passing line in the
 * footer, red when `bad`, and the standing one comes back after a while.
 * @param {string | null} head @param {(Node | null)[]} rows @param {string} [foot]
 */
function section(head, rows, foot = "") {
  const ft = el("p", { class: "pf-ft", role: "status", "aria-live": "polite", text: foot });
  ft.hidden = !foot;
  const node = el("section", {}, head ? el("h3", { class: "pf-hd", text: head }) : null, el("div", { class: "pf-gp" }, ...rows), ft);
  let timer = 0;
  /** @param {string} text @param {boolean} [bad] */
  const say = (text, bad = false) => {
    clearTimeout(timer);
    ft.textContent = text || foot;
    ft.hidden = !ft.textContent;
    ft.classList.toggle("pf-bad", bad && !!text);
    if (text && !bad) timer = window.setTimeout(() => say(""), 5000);
  };
  return { node, say };
}

/** "4C3a…9fQe", as an address is shown in a row. */
const short = (/** @type {string} */ s) => (s.length > 12 ? `${s.slice(0, 4)}…${s.slice(-4)}` : s);

/** The account's photo, or its first letter on Contacts' grey. */
function avatar(/** @type {{ name: string, avatarRev: number }} */ me) {
  return me.avatarRev
    ? el("img", { class: "pf-av", src: `/social/t/${me.name}?v=${me.avatarRev}`, alt: "", width: 54, height: 54 })
    : el("span", { class: "pf-av pf-av-i", "aria-hidden": "true", text: me.name.slice(0, 1).toUpperCase() });
}

/** Signed out: one way in, and what it is for. */
const signedOut = (/** @type {string} */ why) =>
  section(null, [row({ lead: tile("device", "/ic-person.svg"), title: "Log In", sub: "Or create an account", href: loginPath(), go: true })], why).node;

/* —— The sheet —— */

/**
 * Open a sheet on `view`. Its steps come and go inside it; each knows the
 * account (`me`) as the server last said, and a step that changes it (a
 * new passkey) changes it here too, and tells `onChange`.
 * @param {View} first
 * @param {{ me?: any, onChange?: () => void }} [o] `me`: the account, where the page already has it
 */
export function open(first, { me: given, onChange } = {}) {
  injectStyles("pf-css", CSS);
  const dialog = /** @type {HTMLDialogElement} */ (el("dialog", { class: "pfs", "aria-labelledby": "pf-t" }, el("h2", { id: "pf-t", text: TITLES[first] })));
  const parts = dismissible(dialog);
  /** @type {View[]} */
  const trail = [];
  /** What the step on screen leaves behind: a phrase on show, a timer. */
  let leave = () => {};
  /** @type {any} */
  let me = null;

  dialog.addEventListener("close", () => {
    leave();
    dialog.remove();
  });

  /** @param {View} view @param {boolean} [back] */
  function show(view, back = false) {
    leave();
    leave = () => {};
    const prev = trail[trail.length - 1];
    parts.setTitle(TITLES[view]);
    parts.setLead(prev ? backButton(() => pop(), TITLES[prev]) : null);
    const v = el("div", { class: `pf-v${back ? " pf-back" : ""}` }, ...draw(view));
    parts.body.replaceChildren(v);
    parts.body.scrollTop = 0;
  }
  /** Forward to a step, Back to where it came from. */
  const go = (/** @type {View} */ view, /** @type {View} */ from) => {
    trail.push(from);
    show(view);
  };
  const pop = () => {
    const to = trail.pop();
    if (to) show(to, true);
  };

  /** @param {View} view */
  function draw(view) {
    if (view === "notifications") return notifications();
    if (view === "passkey") return passkey();
    if (view === "phrase") return phrase();
    return settings();
  }

  /* —— Settings —— */

  function settings() {
    const about = section("About", [
      row({ lead: tile("legal", "/ic-legal.svg"), title: "Terms of Service", href: "/terms.pdf", blank: true }),
      row({ lead: tile("legal", "/ic-legal.svg"), title: "Privacy Policy", href: "/privacy.pdf", blank: true }),
    ]).node;
    if (!me) return [signedOut("Log in to set up your passkey, see your recovery phrase and wallet, and choose your notifications."), about];

    const count = el("span", { class: "pf-val" });
    void alertsOn().then((apps) => (count.textContent = apps.length ? `${apps.length} On` : "Off"), () => {});

    const wallet = section(
      "Wallet",
      [
        row({
          lead: tile("wallet", "/ic-wallet.svg"),
          title: "Address",
          value: el("span", { class: "pf-val pf-mono", text: short(me.address) }),
          onclick: () =>
            navigator.clipboard.writeText(me.address).then(
              () => wallet.say("Copied. Send SOL or any Solana token to it."),
              () => wallet.say(me.address),
            ),
        }),
      ],
      "Your own Solana wallet. Tap the address to copy it.",
    );
    const out = section(null, [
      row({
        title: "Log Out",
        cls: "pf-act pf-red",
        onclick: (e) =>
          busy(/** @type {HTMLElement} */ (e.currentTarget), async () => {
            try {
              // Another account on this device carries on, or nobody does.
              await logOut();
              location.reload();
            } catch (err) {
              out.say(/** @type {Error} */ (err).message, true);
            }
          }),
      }),
    ]);

    return [
      el("div", { class: "pf-gp" }, row({ lead: avatar(me), title: me.name, sub: "Your UtopianGO account", cls: "pf-me" })),
      section(null, [
        row({ lead: tile("bell", "/ic-bell.svg"), title: "Notifications", value: count, go: true, onclick: () => go("notifications", "settings") }),
      ]).node,
      section(
        "Security",
        [
          row({
            lead: tile("passkey", "/ic-passkey.svg"),
            title: "Passkey",
            value: me.passkey ? "On" : null,
            end: me.passkey ? null : el("span", { class: "pf-badge", text: "!", "aria-label": "Not set up" }),
            go: true,
            onclick: () => go("passkey", "settings"),
          }),
          row({ lead: tile("phrase", "/ic-phrase.svg"), title: "Recovery Phrase", go: true, onclick: () => go("phrase", "settings") }),
        ],
        "Your passkey confirms every send, swap and trade. Your recovery phrase brings this account back if you lose it.",
      ).node,
      wallet.node,
      section("This Device", [
        row({
          lead: tile("device", "/ic-device.svg"),
          title: "Accounts",
          sub: "Switch, add, or take one off this device",
          go: true,
          // The account picker is a sheet of its own: this one makes way for it.
          onclick: () => {
            dialog.close();
            void openAccounts();
          },
        }),
      ]).node,
      out.node,
      about,
    ];
  }

  /* —— Notifications —— */

  function notifications() {
    if (!me) return [signedOut("Log in to choose which apps send notifications to this device.")];
    const support = alertSupport();
    const standing =
      supportText(support) ||
      "Each phone and computer is set on its own. Turning an app on sends a notification right away, so you can see this device shows them.";
    /** @type {(text: string, bad?: boolean) => void} */
    let say = () => {};
    /** @type {HTMLInputElement[]} */
    const switches = [];
    const rows = /** @type {(keyof typeof ALERT_APPS)[]} */ (["social", "wallet", "cow", "packages"]).map((app) => {
      const a = ALERT_APPS[app];
      const sw = alertSwitch(app, false, { say: (t, bad) => say(t, bad) });
      sw.dataset.app = app;
      switches.push(sw);
      return row({ lead: tile(app, a.mark), title: a.name, sub: `${a.what.charAt(0).toUpperCase()}${a.what.slice(1)}.`, end: sw });
    });
    const alerts = section("Alerts on This Device", rows, standing);
    say = alerts.say;
    if (support === "ok") {
      // Drawn at once, switched as the server says a moment later.
      void alertsOn().then((on) => switches.forEach((sw) => (sw.checked = on.includes(/** @type {any} */ (sw.dataset.app)))), () => {});
    } else alerts.say(standing, support !== "install");
    return [alerts.node];
  }

  /* —— Passkey —— */

  function passkey() {
    const words = el("p", { class: "pf-note" });
    const button = el("button", { type: "button", class: "pf-r pf-act" });
    const status = section(null, [words], "");
    const act = section(null, [button]);
    const fail = (/** @type {unknown} */ err) => act.say(why(err), true);

    if (!me.passkey) {
      words.textContent =
        "A passkey signs you in and confirms every send, swap and trade. It stays on this device, opened by your face, fingerprint or screen lock. Enter your password to make one.";
      const pw = /** @type {HTMLInputElement} */ (
        el("input", { class: "pf-in", type: "password", placeholder: "Password", autocomplete: "current-password", "aria-label": "Password" })
      );
      button.textContent = "Add Passkey";
      button.addEventListener("click", () =>
        busy(button, async () => {
          if (!pw.value) return act.say("Enter your password.", true);
          const done = await register(me.name, pw.value, send);
          pw.value = "";
          me.passkey = done.me?.passkey || { id: "" };
          onChange?.();
          show("passkey");
        }).catch(fail),
      );
      return [status.node, section(null, [pw]).node, act.node];
    }

    words.textContent =
      "Your passkey signs you in and confirms every send, swap and trade. To put a new one in its place, confirm with this one first, then make the new one on this device.";
    // Two taps: a browser opens one passkey prompt per tap.
    /** @type {object | null} */
    let proof = null;
    button.textContent = "Replace Passkey";
    button.addEventListener("click", () =>
      busy(button, async () => {
        if (!proof) {
          proof = await assertion(await send("/api/social/passkey/replace/options"));
          button.textContent = "Make the New Passkey";
          return act.say("Confirmed. Now make the new one.");
        }
        const done = await register(me.name, "", send, proof);
        proof = null;
        me.passkey = done.me?.passkey || me.passkey;
        onChange?.();
        button.textContent = "Replace Passkey";
        act.say("Your new passkey is in place.");
      }).catch((err) => {
        proof = null;
        button.textContent = "Replace Passkey";
        fail(err);
      }),
    );
    return [status.node, act.node, el("p", { class: "pf-ft", text: "Lost it? Recover the account with its phrase on the login page, then add a new one." })];
  }

  /* —— Recovery phrase —— */

  function phrase() {
    if (!me.passkey) {
      return [
        section(null, [el("p", { class: "pf-note", text: "Your recovery phrase is behind your passkey. Add one first." })]).node,
        section(null, [row({ lead: tile("passkey", "/ic-passkey.svg"), title: "Add Passkey", go: true, onclick: () => go("passkey", "phrase") })]).node,
      ];
    }
    const box = el("div", { class: "pf-gp" });
    const button = el("button", { type: "button", class: "pf-r pf-act", text: "Show with Passkey" });
    const act = section(null, [button], "The words hide again after two minutes, or as soon as you leave this screen.");
    const hide = () => {
      clearTimeout(timer);
      document.removeEventListener("visibilitychange", away);
      box.replaceChildren(note);
      act.node.hidden = false;
    };
    const away = () => document.hidden && hide();
    const note = el("p", { class: "pf-note", text: "Anyone who sees these 12 words can take everything in this wallet. Write them down and keep them offline." });
    let timer = 0;
    box.append(note);
    leave = hide;
    button.addEventListener("click", () =>
      busy(button, async () => {
        const proof = await assertion(await send("/api/social/phrase/passkey/options"));
        const { phrase } = await send("/api/social/phrase/passkey", proof);
        box.replaceChildren(el("ol", { class: "pf-words" }, ...String(phrase).split(/\s+/).map((w) => el("li", { text: w }))));
        act.node.hidden = true;
        timer = window.setTimeout(hide, 120_000);
        document.addEventListener("visibilitychange", away);
      }).catch((err) => act.say(why(err), true)),
    );
    return [box, act.node];
  }

  // The sheet comes up at once, with the rows' shapes; the account fills it.
  parts.body.replaceChildren(el("div", { class: "pf-v" }, el("div", { class: "pf-gp pf-sk" }), el("div", { class: "pf-gp pf-sk" })));
  document.body.append(dialog);
  dialog.showModal();
  (given ? Promise.resolve(given) : account()).then(
    (who) => {
      // A copy: a step changes it as the server answers, the page's own stays the page's.
      me = who && { ...who };
      if (dialog.open) show(first);
    },
    () => show(first),
  );
}
