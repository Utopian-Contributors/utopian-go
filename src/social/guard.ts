import { NextFunction, Request, Response } from "express";
import { shopAdmins } from "../config";
import { readHeld, readSession } from "./auth";
import { getUser, User } from "./db";
import { SocialError } from "./limits";

/**
 * Fields that must never ride out in a JSON body.
 *
 * A handler that accidentally sends the whole account row hits this on the
 * way out. `phrase` is the one exception, and only when that request has
 * already checked the password and opted in. A passkey login may return the
 * challenge and the credential id; the public key and the counter stay here.
 */
const SECRET = new Set([
  "passHash",
  "passSalt",
  "pass_hash",
  "pass_salt",
  "phrase",
  "phraseSalt",
  "phraseIv",
  "phraseTag",
  "phraseCt",
  "phrase_salt",
  "phrase_iv",
  "phrase_tag",
  "phrase_ct",
  "keyBox",
  "key_iv",
  "key_tag",
  "key_ct",
  "cose",
  "passkeyCose",
  "passkey_cose",
  "passkey_id",
  "passkeyId",
  "passkeyCount",
  "passkey_count",
  "password",
  "seed",
  "mnemonic",
]);

export function scrub(value: unknown, revealPhrase = false): unknown {
  return walk(value, revealPhrase, 0);
}

function walk(value: unknown, revealPhrase: boolean, depth: number): unknown {
  if (value == null || typeof value !== "object") return value;
  if (Array.isArray(value)) return value.map((item) => walk(item, false, depth + 1));
  const out: Record<string, unknown> = {};
  for (const [key, item] of Object.entries(value as Record<string, unknown>)) {
    if (key === "passkey") {
      if (typeof item === "boolean") out.passkey = item;
      else if (item && typeof item === "object") {
        const src = item as Record<string, unknown>;
        const safe: Record<string, unknown> = {};
        if (typeof src.challenge === "string") safe.challenge = src.challenge;
        if (typeof src.id === "string") safe.id = src.id;
        out.passkey = safe;
      }
      continue;
    }
    if (SECRET.has(key)) {
      if (key === "phrase" && revealPhrase && depth === 0 && typeof item === "string") out.phrase = item;
      continue;
    }
    out[key] = walk(item, false, depth + 1);
  }
  return out;
}

/**
 * The account a request's session cookie still speaks for, or null. Every API
 * request goes by this (loadAccount), and so do the pages only an account may
 * open (src/server.ts).
 */
export async function sessionAccount(req: Request): Promise<User | null> {
  const session = readSession(req);
  const user = session ? await getUser(session.name) : null;
  // A cookie from before the last recovery or logout names a real account but
  // no longer speaks for it.
  if (!user || user.epoch !== session?.epoch) return null;
  // An automated account has no password or passkey of its own: it speaks
  // only while an admin is signed in beside it in this browser.
  if (user.automated && !(await adminBeside(req))) return null;
  return user;
}

/**
 * An admin (SHOP_ADMINS) held in this browser beside the active account
 * (auth.ts readHeld), whose session still speaks for them and whose account
 * has its passkey: the identity an automated account is run under
 * (src/apps/routes.ts /apps/cow/profile/manage).
 */
export async function adminBeside(req: Request): Promise<boolean> {
  const admins = shopAdmins();
  for (const h of readHeld(req)) {
    if (!admins.has(h.name)) continue;
    const admin = await getUser(h.name);
    if (admin && admin.epoch === h.epoch && admin.passkey) return true;
  }
  return false;
}

/** Runs first. Later handlers read the account; they do not trust the client. */
export async function loadAccount(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    res.locals.account = await sessionAccount(req);
    next();
  } catch (err) {
    next(err);
  }
}

/**
 * What a signed-in account with no passkey may do: add one. Every account has
 * a passkey; one made before that was required, or one whose passkey went
 * with a recovery, is held here until it has one again.
 */
const PASSKEY_SETUP = new Set(["/passkey/options", "/passkey"]);

/**
 * Private routes. A missing session is 401 before the handler runs. A session
 * on an account without a passkey is 403 with `passkeySetup`, everywhere but
 * the two routes that add one; `passkey: false` is how the send and trade
 * dialogs already read "add one first".
 */
export function requireAuth(req: Request, res: Response, next: NextFunction): void {
  const account = res.locals.account as User | null;
  if (!account) {
    res.status(401).json({ error: "Log in first." });
    return;
  }
  // An automated account is authenticated by the admin beside it (sessionAccount), never a passkey of its own.
  if (!account.passkey && !account.automated && !PASSKEY_SETUP.has(req.path)) {
    res.status(403).json({ error: "Add a passkey to use this account.", stepUp: true, passkey: false, passkeySetup: true });
    return;
  }
  next();
}

/** Last step of every social response. Strips the fields in SECRET. */
export function guardJson(_req: Request, res: Response, next: NextFunction): void {
  const send = res.json.bind(res);
  res.json = ((body?: unknown) => send(scrub(body, res.locals.revealPhrase === true))) as Response["json"];
  next();
}

export function currentUser(res: Response): User | null {
  return (res.locals.account as User | null | undefined) ?? null;
}

export function requireUser(res: Response): User {
  const user = currentUser(res);
  if (!user) throw new SocialError(401, "Log in first.");
  return user;
}
