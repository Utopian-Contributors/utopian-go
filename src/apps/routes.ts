import type { Request, RequestHandler, Response, Router } from "express";
import { requireAuth, requireUser } from "../social/guard";
import { SocialError } from "../social/limits";
import { ALERT_APPS, alertApp, appsOn, deviceCount, subscribe, unsubscribe, validSubscription, vapidKeys } from "./push";

/**
 * Alerts, under /api/social/apps: which apps this device takes pushes from.
 * Reading and changing them is a signed-in session.
 */

interface Helpers {
  wrap: (fn: (req: Request, res: Response) => Promise<void>) => RequestHandler;
  readJson: RequestHandler;
  assertSameOrigin: (req: Request) => void;
  readLimit: RequestHandler;
  writeLimit: RequestHandler;
}

export function mountApps(r: Router, h: Helpers): void {
  const { wrap, readJson, assertSameOrigin, readLimit, writeLimit } = h;

  /* —— Alerts —— */

  // ?endpoint= is this browser's subscription: which apps it has on.
  r.get(
    "/apps/push",
    requireAuth,
    readLimit,
    wrap(async (req, res) => {
      const me = requireUser(res);
      const endpoint = typeof req.query.endpoint === "string" ? req.query.endpoint.slice(0, 1000) : "";
      res.json({
        key: vapidKeys().publicKey,
        devices: await deviceCount(me.name),
        apps: endpoint ? await appsOn(me.name, endpoint) : [],
      });
    }),
  );
  // `app` is the one turned on.
  r.post(
    "/apps/push",
    requireAuth,
    writeLimit,
    readJson,
    wrap(async (req, res) => {
      assertSameOrigin(req);
      const me = requireUser(res);
      const sub = validSubscription(req.body?.subscription);
      if (!sub) throw new SocialError(400, "That is not a push subscription we can use.");
      const app = alertApp(req.body?.app);
      if (!app) throw new SocialError(400, `Alerts are for ${ALERT_APPS.join(", ")}.`);
      res.json({ ok: true, apps: await subscribe(me.name, sub, [app]) });
    }),
  );
  // With `app`, that one off; without, every one, and the device forgotten.
  r.post(
    "/apps/push/off",
    requireAuth,
    writeLimit,
    readJson,
    wrap(async (req, res) => {
      assertSameOrigin(req);
      const me = requireUser(res);
      const app = req.body?.app === undefined ? null : alertApp(req.body.app);
      if (req.body?.app !== undefined && !app) throw new SocialError(400, `Alerts are for ${ALERT_APPS.join(", ")}.`);
      const apps = typeof req.body?.endpoint === "string" ? await unsubscribe(me.name, req.body.endpoint, app) : [];
      res.json({ ok: true, apps });
    }),
  );
}
