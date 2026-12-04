import type { Request, RequestHandler, Response, Router } from "express";
import { type User, getUser } from "../social/db";
import { currentUser, requireAuth, requireUser } from "../social/guard";
import { SocialError } from "../social/limits";
import * as bal from "./balancer";
import { BASKETS, MAX_SHARE, MIN_SHARE, backtest, basketById, weightsFrom } from "./baskets";
import { defaultsOf, equalPercents } from "./tune";
import * as cow from "./cow/engine";
import { listening } from "./cow/telegram";
import { market } from "./cow/phoenix";
import { logoPng } from "./cow/record";
import { knownMarks, markWatchers, watchMarks } from "./cow/marks";
import { botAddress } from "./keys";
import { COW_PROFILE, ensureProfile, isAdmin } from "./cow/social";
import { setSession } from "../social/auth";
import { ALERT_APPS, alertApp, appsOn, deviceCount, eventsFor, subscribe, unsubscribe, validSubscription, vapidKeys } from "./push";

/**
 * Cow Trader, Packages, and alerts, under /api/social/apps.
 *
 * Anything that moves money takes a fresh passkey assertion, the same as a
 * trade or a send: ask /<app>/options for a challenge, sign it, and send the
 * assertion with the request. Reading is a signed-in session; the packages'
 * descriptions and backtests are anyone's.
 */

interface Helpers {
  wrap: (fn: (req: Request, res: Response) => Promise<void>) => RequestHandler;
  readJson: RequestHandler;
  assertSameOrigin: (req: Request) => void;
  issue: (kind: "cow" | "basket", name: string) => Buffer;
  assertPasskey: (req: Request, me: User, kind: "cow" | "basket") => Promise<void>;
  payLimit: RequestHandler;
  readLimit: RequestHandler;
  writeLimit: RequestHandler;
}

/** Markets one page can watch: the vault holds five at most (a fifth of it a call), and the paper record its own. */
const MAX_MARKS = 12;
/** Pages watching at once across the server. */
const MAX_MARK_PAGES = 2_000;

export function mountApps(r: Router, h: Helpers): void {
  const { wrap, readJson, assertSameOrigin, issue, assertPasskey, payLimit, readLimit, writeLimit } = h;

  /** The step every money route takes first: no assertion yet is a 403 the page answers with the passkey prompt. */
  async function stepUp(req: Request, me: User, kind: "cow" | "basket", what: string) {
    if (req.body?.challenge == null) throw new SocialError(403, `Confirm ${what} with your passkey.`, { stepUp: true, passkey: !!me.passkey });
    await assertPasskey(req, me, kind);
  }

  const options = (kind: "cow" | "basket"): RequestHandler[] => [
    requireAuth,
    payLimit,
    readJson,
    wrap(async (req, res) => {
      assertSameOrigin(req);
      const me = requireUser(res);
      if (!me.passkey) throw new SocialError(400, "Add a passkey first.");
      res.json({ challenge: issue(kind, me.name).toString("base64url"), id: me.passkey.id });
    }),
  ];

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
  // `app` is the one turned on. A client from before there was a choice sends
  // none, and meant the two there were.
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
      const app = req.body?.app === undefined ? null : alertApp(req.body.app);
      if (req.body?.app !== undefined && !app) throw new SocialError(400, `Alerts are for ${ALERT_APPS.join(", ")}.`);
      res.json({ ok: true, apps: await subscribe(me.name, sub, app ? [app] : ["cow", "packages"]) });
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
  r.get(
    "/apps/events",
    requireAuth,
    readLimit,
    wrap(async (req, res) => {
      const me = requireUser(res);
      const app = req.query.app === "cow" || req.query.app === "packages" ? req.query.app : null;
      res.json({ events: await eventsFor(me.name, app) });
    }),
  );

  /* —— Packages —— */

  // Anyone's: what each package holds, and how it would have done.
  r.get(
    "/apps/baskets",
    readLimit,
    wrap(async (req, res) => {
      const withTests = req.query.tests === "1";
      const list = await Promise.all(
        BASKETS.map(async (b) => {
          // The day's suggested split (tune.ts), and the backtest run in it.
          const defaults = await defaultsOf(b);
          const { weights } = weightsFrom(b, defaults);
          const even = defaults.every((x) => x === defaults[0]) || defaults.join() === equalPercents(b.assets.length).join();
          return {
            id: b.id,
            name: b.name,
            blurb: b.blurb,
            maxBuy: b.maxBuy,
            assets: b.assets.map((a) => ({ symbol: a.symbol, name: a.name, mint: a.mint })),
            defaults,
            test: withTests ? await backtest(b, even ? null : weights) : undefined,
          };
        }),
      );
      res.json({ packages: list, feeBps: bal.FEE_BPS, minShare: MIN_SHARE, maxShare: MAX_SHARE });
    }),
  );
  r.get(
    "/apps/baskets/:id",
    readLimit,
    wrap(async (req, res) => {
      const b = basketById(req.params.id);
      if (!b) throw new SocialError(404, "No such package.");
      // ?w=40,20,20,20: the backtest in the shares someone is choosing.
      const { weights, error } = weightsFrom(b, req.query.w);
      if (error) throw new SocialError(400, error);
      res.json({ id: b.id, name: b.name, blurb: b.blurb, maxBuy: b.maxBuy, assets: b.assets, test: await backtest(b, weights), feeBps: bal.FEE_BPS });
    }),
  );
  r.get(
    "/apps/packages",
    requireAuth,
    readLimit,
    wrap(async (_req, res) => {
      const me = requireUser(res);
      const held = await bal.holdingsOf(me.name);
      res.json({ holdings: held.map((x) => bal.publicHolding(x, me.name)), usdc: await bal.usdcOf(me.address).catch(() => 0) });
    }),
  );
  r.post("/apps/packages/options", ...options("basket"));
  r.post(
    "/apps/packages/buy",
    requireAuth,
    payLimit,
    readJson,
    wrap(async (req, res) => {
      assertSameOrigin(req);
      const me = requireUser(res);
      // Checked before the passkey prompt, so a refusal never costs a ceremony.
      const plan = await bal.preflight(me, req.body?.basket, req.body?.amount, { link: req.body?.link }, req.body?.shares);
      await stepUp(req, me, "basket", "this purchase");
      res.json(await bal.buy(me, plan));
    }),
  );
  r.post(
    "/apps/packages/sell",
    requireAuth,
    payLimit,
    readJson,
    wrap(async (req, res) => {
      assertSameOrigin(req);
      const me = requireUser(res);
      await stepUp(req, me, "basket", "selling this basket");
      await bal.sell(me, req.body?.id);
      res.json({ ok: true });
    }),
  );
  r.post(
    "/apps/packages/claim",
    requireAuth,
    writeLimit,
    readJson,
    wrap(async (req, res) => {
      assertSameOrigin(req);
      const me = requireUser(res);
      res.json({ holding: bal.publicHolding(await bal.claim(me, req.body?.code), me.name) });
    }),
  );
  r.post(
    "/apps/packages/revoke",
    requireAuth,
    writeLimit,
    readJson,
    wrap(async (req, res) => {
      assertSameOrigin(req);
      await bal.revoke(requireUser(res), req.body?.id);
      res.json({ ok: true });
    }),
  );

  /* —— Cow Trader —— */

  // Anyone's: what copying Mark's record would have made. Its open positions
  // and latest calls only for an account that has unlocked them (or has a
  // vault); everyone else gets the record without them, and `locked`.
  r.get(
    "/apps/cow/record",
    readLimit,
    wrap(async (_req, res) => {
      const { result, recent } = await cow.paperRecord();
      const me = currentUser(res);
      const base = { listening: listening(), bot: botAddress(), profile: COW_PROFILE, admin: !!me && isAdmin(me.name) };
      if (me && (await cow.hasAccess(me.name))) res.json({ paper: result, recent, ...base });
      else res.json({ ...cow.lockedRecord(result, me ? "pay" : "login"), ...base });
    }),
  );
  // An admin signs in to the @cowtrader profile (cow/social.ts) to edit it or
  // post and delete as it; their own account stays in the picker to switch back.
  r.post(
    "/apps/cow/profile/manage",
    requireAuth,
    writeLimit,
    readJson,
    wrap(async (req, res) => {
      assertSameOrigin(req);
      const me = requireUser(res);
      if (!isAdmin(me.name)) throw new SocialError(403, "Only an admin can manage this profile.");
      await ensureProfile();
      const bot = await getUser(COW_PROFILE);
      if (!bot) throw new SocialError(404, "The profile is not there yet.");
      setSession(req, res, bot.name, bot.epoch);
      // `to`: "inbox" for its Messenger, or a name for that person's chat in it.
      const to = req.body?.to;
      const url = to === "inbox" ? "/social/c" : typeof to === "string" && /^[a-z0-9_]{3,16}$/.test(to) ? `/social/c/${to}` : `/social/u/${bot.name}`;
      res.json({ ok: true, url });
    }),
  );
  // A month: cow.UNLOCK_USD in USDC to the treasury, after a fresh passkey.
  r.post(
    "/apps/cow/unlock",
    requireAuth,
    payLimit,
    readJson,
    wrap(async (req, res) => {
      assertSameOrigin(req);
      const me = requireUser(res);
      await cow.unlockPreflight(me);
      await stepUp(req, me, "cow", "this payment");
      res.json({ signature: await cow.unlock(me) });
    }),
  );
  // Marks as they move, for the open positions on show (cow/marks.ts): server-sent
  // events, `{ SYMBOL: mark }` at each tick that moved one. Anyone's, as the
  // record is; a market symbol says nothing about who is asking.
  r.get(
    "/apps/cow/marks",
    readLimit,
    wrap(async (req, res) => {
      const asked = String(req.query.s ?? "").split(",").filter((s) => /^[A-Za-z0-9]{1,12}$/.test(s));
      if (!asked.length || asked.length > MAX_MARKS) throw new SocialError(400, "Invalid markets.");
      if (markWatchers() >= MAX_MARK_PAGES) throw new SocialError(503, "Busy.");
      // Only real markets are polled, so a made-up symbol cannot put calls to Phoenix on the clock.
      const symbols = new Set((await Promise.all(asked.map(async (s) => ((await market(s).catch(() => null)) ? s : null)))).filter((s): s is string => !!s));
      if (!symbols.size) throw new SocialError(400, "Invalid markets.");
      res.status(200);
      res.setHeader("Content-Type", "text/event-stream; charset=utf-8");
      // no-transform keeps compression() off it, which would hold each event back in its buffer.
      res.setHeader("Cache-Control", "no-cache, no-transform");
      res.setHeader("X-Accel-Buffering", "no");
      res.flushHeaders();
      const send = (marks: Map<string, number>) => res.write(`data: ${JSON.stringify(Object.fromEntries(marks))}\n\n`);
      const now = knownMarks(symbols);
      if (now.size) send(now);
      const stop = watchMarks(symbols, send, () => res.end());
      const ping = setInterval(() => res.write(":\n\n"), 20_000);
      // res, not req: req's close can come as soon as the request has been read.
      res.on("close", () => {
        clearInterval(ping);
        stop();
      });
    }),
  );
  // A market's logo, as a PNG from this origin (record.ts logoPng).
  r.get(
    "/apps/cow/logo/:symbol",
    readLimit,
    wrap(async (req, res) => {
      const symbol = String(req.params.symbol).replace(/\.png$/, "");
      if (!/^[A-Za-z0-9]{1,12}$/.test(symbol)) throw new SocialError(404, "No such market.");
      const m = await market(symbol);
      const png = m ? await logoPng(symbol, m.logo) : null;
      if (!png) throw new SocialError(404, "No logo.");
      res.setHeader("Cache-Control", "public, max-age=86400");
      res.type("png").send(png);
    }),
  );
  r.get(
    "/apps/cow",
    requireAuth,
    readLimit,
    wrap(async (_req, res) => {
      res.json(await cow.myCow(requireUser(res)));
    }),
  );
  r.post("/apps/cow/options", ...options("cow"));
  // Coins in the wallet to swap into USDC before a deposit, a quote, and the swap (after a fresh passkey).
  r.get(
    "/apps/cow/coins",
    requireAuth,
    readLimit,
    wrap(async (_req, res) => {
      res.json(await cow.coins(requireUser(res)));
    }),
  );
  r.get(
    "/apps/cow/swap/quote",
    requireAuth,
    readLimit,
    wrap(async (req, res) => {
      requireUser(res);
      res.json(await cow.swapQuote(req.query.mint, req.query.amount));
    }),
  );
  r.post(
    "/apps/cow/swap",
    requireAuth,
    payLimit,
    readJson,
    wrap(async (req, res) => {
      assertSameOrigin(req);
      const me = requireUser(res);
      await stepUp(req, me, "cow", "this swap");
      res.json(await cow.swapToUsdc(me, req.body?.mint, req.body?.amount, req.body?.quotedOut));
    }),
  );
  r.post(
    "/apps/cow/deposit",
    requireAuth,
    payLimit,
    readJson,
    wrap(async (req, res) => {
      assertSameOrigin(req);
      const me = requireUser(res);
      // A vault sees what it trades, so opening one takes the unlock first.
      if (!(await cow.hasAccess(me.name))) throw new SocialError(402, `Unlock Cow Trader for $${cow.UNLOCK_USD} first.`, { locked: "pay" });
      await stepUp(req, me, "cow", "this deposit");
      res.json({ signature: await cow.deposit(me, req.body?.amount) });
    }),
  );
  r.post(
    "/apps/cow/withdraw",
    requireAuth,
    payLimit,
    readJson,
    wrap(async (req, res) => {
      assertSameOrigin(req);
      const me = requireUser(res);
      await stepUp(req, me, "cow", "this withdrawal");
      res.json(await cow.withdraw(me, req.body?.amount === "all" ? "all" : req.body?.amount));
    }),
  );
  // An empty vault: its bot permission revoked on chain (the wallet signs), then forgotten here.
  r.post(
    "/apps/cow/delete",
    requireAuth,
    payLimit,
    readJson,
    wrap(async (req, res) => {
      assertSameOrigin(req);
      const me = requireUser(res);
      await stepUp(req, me, "cow", "deleting your cow vault");
      res.json(await cow.removeVault(me));
    }),
  );
  r.post(
    "/apps/cow/state",
    requireAuth,
    writeLimit,
    readJson,
    wrap(async (req, res) => {
      assertSameOrigin(req);
      const me = requireUser(res);
      const on = req.body?.on === true;
      // Turning it off never needs a passkey; turning it back on lets the bot trade again, so it does.
      if (on) await stepUp(req, me, "cow", "turning Cow Trader on");
      await cow.setState(me, on);
      res.json({ ok: true });
    }),
  );
}
