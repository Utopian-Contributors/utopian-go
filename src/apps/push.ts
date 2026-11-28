import { existsSync, mkdirSync, readFileSync, writeFileSync } from "fs";
import path from "path";
import webpush from "web-push";
import { SITE_URL } from "../config";
import { newId, sql } from "../social/db";
import { socialDir } from "../social/store";
import { appSchema } from "./schema";

/**
 * Alerts: what Cow Trader and Packages have done for someone, kept as a list
 * (app_events), and what happened to them on Social and in their wallet,
 * pushed to every device they turned that app's alerts on for.
 *
 * Web Push, the standard one: the browser hands us an endpoint and two keys,
 * and we post an encrypted message there signed with our VAPID key. Chrome,
 * Firefox and Edge on Android and desktop deliver it with no app open; an
 * iPhone delivers it to a site added to the Home Screen (iOS 16.4 and later),
 * and asks permission only from a tap inside that installed app.
 *
 * VAPID_PUBLIC_KEY and VAPID_PRIVATE_KEY come from the environment. Outside
 * production a pair is made once and kept in the social data dir. Changing
 * the pair orphans every subscription made under the old one.
 */

interface Vapid {
  publicKey: string;
  privateKey: string;
}

let vapid: Vapid | null = null;

export function vapidKeys(): Vapid {
  if (vapid) return vapid;
  const pub = process.env.VAPID_PUBLIC_KEY;
  const priv = process.env.VAPID_PRIVATE_KEY;
  if (pub && priv) vapid = { publicKey: pub, privateKey: priv };
  else if (process.env.NODE_ENV === "production") throw new Error("VAPID_PUBLIC_KEY and VAPID_PRIVATE_KEY are not set");
  else {
    const file = path.join(socialDir(), "vapid.json");
    if (existsSync(file)) vapid = JSON.parse(readFileSync(file, "utf8")) as Vapid;
    else {
      vapid = webpush.generateVAPIDKeys();
      mkdirSync(socialDir(), { recursive: true });
      writeFileSync(file, JSON.stringify(vapid), { mode: 0o600 });
    }
  }
  webpush.setVapidDetails(SITE_URL.startsWith("https://") ? SITE_URL : "mailto:alerts@utopiango.com", vapid.publicKey, vapid.privateKey);
  return vapid;
}

/** Where a browser may send pushes from: the big push services, over https. */
const PUSH_HOSTS = /^https:\/\/([a-z0-9-]+\.)*(googleapis\.com|mozilla\.com|mozaws\.net|windows\.com|notify\.windows\.com|push\.apple\.com)\//i;

export function validSubscription(input: unknown): { endpoint: string; p256dh: string; auth: string } | null {
  const s = input as { endpoint?: unknown; keys?: { p256dh?: unknown; auth?: unknown } } | null;
  const endpoint = typeof s?.endpoint === "string" ? s.endpoint : "";
  const p256dh = typeof s?.keys?.p256dh === "string" ? s.keys.p256dh : "";
  const auth = typeof s?.keys?.auth === "string" ? s.keys.auth : "";
  if (endpoint.length > 1000 || !PUSH_HOSTS.test(endpoint)) return null;
  if (!/^[A-Za-z0-9_-]{80,100}$/.test(p256dh) || !/^[A-Za-z0-9_-]{16,30}$/.test(auth)) return null;
  return { endpoint, p256dh, auth };
}

/** Per person, the most devices kept: a new one past it replaces the oldest. */
const MAX_DEVICES = 10;

/**
 * What a device can say yes to, each on its own: Cow Trader's trades,
 * Packages' rebalances and gifts, Social's replies, re-posts and messages,
 * and the wallet's incoming sends. One browser subscription carries them all;
 * the row's `apps` says which are on.
 */
export const ALERT_APPS = ["cow", "packages", "social", "wallet"] as const;
export type AlertApp = (typeof ALERT_APPS)[number];

export const alertApp = (v: unknown): AlertApp | null =>
  ALERT_APPS.includes(v as AlertApp) ? (v as AlertApp) : null;

/**
 * Turn `apps` on for this device. A device that was someone else's (an
 * account switched on the same browser) starts again with only these.
 * Hands back what is on for it now.
 */
export async function subscribe(
  name: string,
  sub: { endpoint: string; p256dh: string; auth: string },
  apps: readonly AlertApp[],
): Promise<AlertApp[]> {
  await appSchema();
  const [row] = await sql<{ apps: AlertApp[] }>(
    `INSERT INTO push_subs (endpoint, name, p256dh, auth, at, apps) VALUES ($1,$2,$3,$4,$5,$6::text[])
     ON CONFLICT (endpoint) DO UPDATE SET name = $2, p256dh = $3, auth = $4, at = $5,
       apps = CASE WHEN push_subs.name = $2
                   THEN ARRAY(SELECT DISTINCT unnest(push_subs.apps || $6::text[]) ORDER BY 1)
                   ELSE $6::text[] END
     RETURNING apps`,
    [sub.endpoint, name, sub.p256dh, sub.auth, Date.now(), [...apps]],
  );
  await sql(
    `DELETE FROM push_subs WHERE name = $1 AND endpoint NOT IN
       (SELECT endpoint FROM push_subs WHERE name = $1 ORDER BY at DESC LIMIT $2)`,
    [name, MAX_DEVICES],
  );
  return row?.apps ?? [...apps];
}

/**
 * Turn one app off for this device, or every app with none named. A device
 * left with nothing on is forgotten. Hands back what is still on.
 */
export async function unsubscribe(name: string, endpoint: string, app: AlertApp | null = null): Promise<AlertApp[]> {
  await appSchema();
  if (!app) {
    await sql("DELETE FROM push_subs WHERE name = $1 AND endpoint = $2", [name, endpoint]);
    return [];
  }
  const [row] = await sql<{ apps: AlertApp[] }>(
    "UPDATE push_subs SET apps = array_remove(apps, $3) WHERE name = $1 AND endpoint = $2 RETURNING apps",
    [name, endpoint, app],
  );
  if (row && !row.apps.length) await sql("DELETE FROM push_subs WHERE endpoint = $1 AND apps = '{}'", [endpoint]);
  return row?.apps ?? [];
}

/** What this device has on, for this person: nothing if it is not theirs. */
export async function appsOn(name: string, endpoint: string): Promise<AlertApp[]> {
  await appSchema();
  const [row] = await sql<{ apps: AlertApp[] }>("SELECT apps FROM push_subs WHERE name = $1 AND endpoint = $2", [name, endpoint]);
  return row?.apps ?? [];
}

export async function deviceCount(name: string): Promise<number> {
  await appSchema();
  const [row] = await sql<{ n: number }>("SELECT count(*)::int AS n FROM push_subs WHERE name = $1", [name]);
  return row?.n ?? 0;
}

export interface AppEvent {
  id: string;
  app: "cow" | "packages";
  title: string;
  body: string;
  url: string;
  at: number;
}

/** Events kept per person; older ones go as new ones come. */
const KEEP_EVENTS = 200;

/**
 * Tell someone what Cow Trader or Packages did: a row in their list, and a
 * push to each device that has that app on.
 */
export async function notify(name: string, e: Omit<AppEvent, "id" | "at">): Promise<void> {
  await appSchema();
  const event: AppEvent = { id: newId(), at: Date.now(), ...e };
  await sql("INSERT INTO app_events (id, name, app, title, body, url, at) VALUES ($1,$2,$3,$4,$5,$6,$7)", [
    event.id,
    name,
    event.app,
    event.title,
    event.body,
    event.url,
    event.at,
  ]);
  await sql(
    `DELETE FROM app_events WHERE name = $1 AND id NOT IN
       (SELECT id FROM app_events WHERE name = $1 ORDER BY at DESC LIMIT $2)`,
    [name, KEEP_EVENTS],
  );
  await pushTo(name, event.app, { title: event.title, body: event.body, url: event.url, tag: `${event.app}-${event.id}` });
}

/**
 * A push, and nothing kept: to each of someone's devices that has `app` on.
 * Social keeps its own list (notes, chats); this only rings the phone. A
 * push that fails is dropped, never retried; a device the push service says
 * is gone (404, 410) is forgotten. Never throws: what it tells of has
 * already happened.
 *
 * `tag` folds pushes of one kind into one notification, as a run of messages
 * from one person shows as the latest.
 */
export async function pushTo(
  name: string,
  app: AlertApp,
  msg: { title: string; body: string; url: string; tag: string },
): Promise<void> {
  try {
    await appSchema();
    const subs = await sql<{ endpoint: string; p256dh: string; auth: string }>(
      "SELECT endpoint, p256dh, auth FROM push_subs WHERE name = $1 AND $2 = ANY(apps)",
      [name, app],
    );
    if (!subs.length) return;
    vapidKeys();
    const payload = JSON.stringify(msg);
    await Promise.all(
      subs.map((s) =>
        webpush
          .sendNotification({ endpoint: s.endpoint, keys: { p256dh: s.p256dh, auth: s.auth } }, payload, { TTL: 86_400, urgency: "high" })
          .catch(async (err: { statusCode?: number }) => {
            if (err?.statusCode === 404 || err?.statusCode === 410) {
              await sql("DELETE FROM push_subs WHERE endpoint = $1", [s.endpoint]).catch(() => {});
            } else console.warn("[push] send failed:", err?.statusCode ?? err);
          }),
      ),
    );
  } catch (err) {
    console.warn("[push]", err);
  }
}

export async function eventsFor(name: string, app: AppEvent["app"] | null, limit = 30): Promise<AppEvent[]> {
  await appSchema();
  return sql<AppEvent>(
    `SELECT id, app, title, body, url, at FROM app_events WHERE name = $1 AND ($2::text IS NULL OR app = $2)
     ORDER BY at DESC LIMIT $3`,
    [name, app, limit],
  );
}
