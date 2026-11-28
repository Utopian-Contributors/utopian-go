/**
 * Alerts on this device, app by app: Cow Trader, Packages, Social, Wallet.
 *
 * One push subscription per browser carries them all; the server keeps which
 * apps it has on (src/apps/push.ts ALERT_APPS). Turning the first one on asks
 * the browser and subscribes; turning the last one off unsubscribes, so a
 * device with nothing on is not left holding a subscription. Each one turned
 * on shows a notification there and then, saying it is on, so the person sees
 * what an alert from it will look like, and that this device can show one.
 *
 * Shared by the apps' Alerts card (client/apps/kit.js), Social's
 * notifications (client/notes) and the home page's Notifications sheet (client/prefs).
 */

const API = "/api/social/apps";

/** @typedef {"cow" | "packages" | "social" | "wallet"} AlertApp */

/** Each app's name, mark, where its alerts lead, and what they tell of. */
export const ALERT_APPS = /** @type {const} */ ({
  cow: { name: "Cow Trader", mark: "/ic-cow.svg", url: "/cow", what: "when Cow Trader opens or closes a trade for you" },
  packages: { name: "Packages", mark: "/ic-packages.svg", url: "/packages", what: "when a package of yours is bought, rebalanced or claimed" },
  social: { name: "Social", mark: "/ic-social.svg", url: "/social/notifications", what: "when someone replies, re-posts or sends you a message" },
  wallet: { name: "Wallet", mark: "/ic-wallet.svg", url: "/wallet", what: "when someone sends you SOL, $UTCC or another token" },
});

const standalone = () => matchMedia("(display-mode: standalone)").matches || /** @type {any} */ (navigator).standalone === true;
const iOS = () => /iP(hone|ad|od)/.test(navigator.userAgent) || (navigator.platform === "MacIntel" && navigator.maxTouchPoints > 1);

/**
 * Whether this browser can take alerts: "ok"; "install" on an iPhone that
 * has to add the site to its Home Screen first; "blocked" when the site was
 * told no in the browser's settings; "none" where there is no Web Push.
 * @returns {"ok" | "install" | "blocked" | "none"}
 */
export function alertSupport() {
  if (!("serviceWorker" in navigator && "PushManager" in window && "Notification" in window)) {
    return iOS() && !standalone() ? "install" : "none";
  }
  return Notification.permission === "denied" ? "blocked" : "ok";
}

/** What alertSupport() says, in words. Empty when alerts can be turned on. */
export function supportText(/** @type {ReturnType<typeof alertSupport>} */ s = alertSupport()) {
  if (s === "install") return "On iPhone: tap Share, then Add to Home Screen, and open UtopianGO from there to turn on alerts.";
  if (s === "blocked") return "Notifications are turned off for this site in your browser's settings. Turn them on there first.";
  if (s === "none") return "This browser cannot show notifications.";
  return "";
}

async function call(/** @type {string} */ path, /** @type {object} */ body) {
  const res = await fetch(API + path, {
    method: body ? "POST" : "GET",
    headers: body ? { "Content-Type": "application/json", Accept: "application/json" } : { Accept: "application/json" },
    body: body ? JSON.stringify(body) : undefined,
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || "Could not reach the server. Try again.");
  return data;
}

function b64ToBytes(/** @type {string} */ s) {
  const raw = atob(s.replace(/-/g, "+").replace(/_/g, "/") + "===".slice((s.length + 3) % 4));
  return Uint8Array.from(raw, (c) => c.charCodeAt(0));
}

/**
 * The apps this device has alerts on for, for whoever is signed in.
 * @returns {Promise<AlertApp[]>}
 */
export async function alertsOn() {
  if (alertSupport() !== "ok") return [];
  const reg = await navigator.serviceWorker.ready;
  const sub = await reg.pushManager.getSubscription();
  if (!sub) return [];
  const { apps } = await call(`/push?endpoint=${encodeURIComponent(sub.endpoint)}`);
  return apps ?? [];
}

/**
 * Turn one app's alerts on or off for this device. On, it shows the
 * notification saying so. Hands back every app on afterwards.
 * @param {AlertApp} app
 * @param {boolean} on
 * @returns {Promise<AlertApp[]>}
 */
export async function setAlerts(app, on) {
  const reg = await navigator.serviceWorker.ready;
  let sub = await reg.pushManager.getSubscription();
  if (!on) {
    if (!sub) return [];
    const { apps } = await call("/push/off", { endpoint: sub.endpoint, app });
    if (!apps?.length) await sub.unsubscribe().catch(() => {});
    return apps ?? [];
  }
  if ((await Notification.requestPermission()) !== "granted") throw new Error("Notifications were not allowed.");
  if (!sub) {
    const { key } = await call("/push");
    sub = await reg.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: b64ToBytes(key) });
  }
  const { apps } = await call("/push", { subscription: sub.toJSON(), app });
  await announce(reg, app);
  return apps ?? [app];
}

/** The first notification an app's alerts bring: that they are on. */
async function announce(/** @type {ServiceWorkerRegistration} */ reg, /** @type {AlertApp} */ app) {
  const a = ALERT_APPS[app];
  // A device that cannot show one now has said so already; the switch stays on.
  await reg
    .showNotification(`Notifications for ${a.name} are on`, {
      body: `You'll get a notification here ${a.what}.`,
      icon: "/icon-192.png",
      badge: "/icon-192.png",
      tag: `alerts-on-${app}`,
      data: { url: a.url },
    })
    .catch(() => {});
}
