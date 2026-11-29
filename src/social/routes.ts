import { createPublicKey, randomBytes, randomInt } from "crypto";
import { readFileSync } from "fs";
import express, { NextFunction, Request, Response, Router } from "express";
import { TREASURY_WALLET, SITE_URL, TERMS_VERSION, UTCC_MINT, shopAdmins } from "../config";
import { rateLimit } from "../lib/rateLimit";
import { railAssets, tokenByMint } from "../lib/tokens/store";
import { isCheck, unchanged } from "../state";
import { FRESH_MS, ORDER_OPEN_MS, adsPayable, openSince, orderAmounts, orderCodes, payUrl } from "./adPay";
import { matchesAd, reloadAds, socialAdFor } from "./ads";
import { audioKind } from "./audio";
import { calloutsIn } from "./callouts";
import {
  HELD_MAX,
  type Held,
  checkPassword,
  clearSession,
  forgetHeld,
  readHeld,
  switchSession,
  newPassword,
  openForServer,
  openPhrase,
  sealForServer,
  sealPhrase,
  setSession,
  stale,
} from "./auth";
import { drawAvatar } from "./avatar";
import {
  type AdCreative,
  type AdOrder,
  type AdPlan,
  type FeedFilter,
  type Memo,
  type Photos,
  type User,
  addChatKey,
  addReply,
  addFriend,
  authorOf,
  adTopic,
  adsBy,
  bumpAvatar,
  bumpPasskeyCount,
  automatedAddress,
  automatedPeople,
  busiestPosters,
  chatKey,
  chatKeys,
  chatList,
  chatHasAudio,
  chatPhotoCount,
  countUnseen,
  createPost,
  endSessions,
  ensureSchema,
  findPeople,
  friendList,
  friendNames,
  type Game,
  gameBest,
  gameScore,
  gameTop,
  getAd,
  getUser,
  insertUser,
  bumpBadge,
  bankShotgun,
  buyRally,
  buyShotgunBadge,
  finishRally,
  rallyBank,
  rallyBest,
  rallyTop,
  buyStatus,
  finishBoardGame,
  givePrize,
  itemsOf,
  shotgunBank,
  spinShotgun,
  takeShotgunKit,
  grantPack,
  heldPrizes,
  openSlotGame,
  slotGamesOn,
  spinSlotGame,
  startSlotGame,
  unlockPrize,
  type SlotGame,
  openShopOrder,
  ownedPacks,
  shopOrderOf,
  wear,
  markSeen,
  namesOf,
  notesFor,
  openPost,
  orderOf,
  postPayment,
  postsBy,
  receiptCount,
  receiptsOf,
  recoverAccount,
  removeFriend,
  repost,
  reseal,
  saveAd,
  searchUsers,
  setAdTopic,
  sendMessage,
  setKeyBox,
  setPasskey,
  thread,
  timeline,
  toggleSave,
  updateProfile,
  userByPasskey
} from "./db";
import { currentUser, guardJson, loadAccount, requireAuth, requireUser } from "./guard";
import { jpegSize } from "./jpeg";
import { generateMnemonic, normalizeMnemonic, solanaAddress } from "./keys";
import {
  AD_CTA,
  AD_DEVICES,
  AD_KEYWORD,
  AD_KEYWORDS,
  AD_MAX_BID,
  AD_MAX_BUDGET,
  AD_MIN_BID,
  AD_MIN_BUDGET,
  AD_TITLE,
  AD_BODY,
  AUDIO_BYTES,
  BANNER_SMALL_W,
  BANNER_W,
  CHAT_AUDIO_BYTES,
  CHAT_CT_BYTES,
  CHAT_MEMO_BYTES,
  CHAT_PHOTO_BYTES,
  MAX_AUDIO_MS,
  MAX_BIO,
  MAX_LOC,
  MAX_PHOTOS,
  MAX_POST,
  PHOTO_BYTES,
  PHOTO_EDGE,
  PHOTO_SMALL_BYTES,
  PHOTO_SMALL_EDGE,
  POST_EVERY_MS,
  SOCIAL_BYTES,
  SocialError,
  TINY_BYTES,
  TINY_W,
  WAVE_BARS,
  adKeyword,
  adText,
  adUrl,
  postText,
  postWait,
  shortText,
  username,
  waitText,
} from "./limits";
import { solanaPubkey } from "./pay";
import { mintInfo, sendFor, SOL_MINT } from "./send";
import { BADGE_BYTES, PACKS, STATUSES, type BoardGame, badgeFor, badgesForRank, isBadgePng, isPack, isShotgunBadge, isStatus, markOf, statusFor } from "./shop";
import { endRally, endSession, endShotgun, setMult, startSession, syncSession, unstarted } from "./play";
import { MAX_CREDITS as RALLY_MAX, isCourse, isLaps, priceOf } from "./rally";
import { BADGE_PRICE, SEGMENTS, applyPrize } from "./shotgun";
import { drawStops, newSeed } from "./slotDraw";
import { BETS, DAY_MS, GAMES_A_DAY, START, STATUS_PRICE, dayOf, isBet, isOver, lineOf, payout, settle } from "./slots";
import { avatarFile, badgeFile, bannerFile, chatAudioFile, chatPhotoFile, postAudioFile, postPhotoFile, writeAvatar, writeBadge } from "./store";
import { MAX_SLIPPAGE_BPS, swapFor } from "./swap";
import { verifyAssertion, verifyRegistration } from "./webauthn";
import { mountApps } from "../apps/routes";
import { notify, pushTo } from "../apps/push";


/**
 * Username and password, or a passkey on its own, or the recovery phrase.
 *
 * A passkey added from the profile is a discoverable credential. Login can
 * start from it, with no password. Password login still asks for that
 * passkey afterwards when one is enrolled, so the second factor stays.
 * The phrase alone recovers the account: it is the wallet, so whoever holds
 * it already owns what matters.
 *
 * Every account has a passkey. Sign-up, a password login and recovery each
 * answer an account without one with the challenge to add it (`passkeySetup`),
 * and until it is added the session may do nothing else (requireAuth in
 * guard.ts). Everything the account's key does then takes that passkey, every
 * time, and never the password: a trade, a send, the phrase, and a passkey in
 * place of the old one. A session cookie and the password together reach no
 * key: a stolen cookie, or a password a phishing page asked for, moves nothing.
 */

interface Challenge {
  kind: "login" | "add" | "renew" | "phrase" | "chat" | "send" | "swap" | "replace" | "cow" | "basket";
  name: string;
  exp: number;
}

const challenges = new Map<string, Challenge>();
const CHALLENGE_MAX = 10_000;
let swept = 0;

/**
 * Anonymous callers can ask for a login challenge, so the map is swept of
 * expired entries once a minute and refuses new ones past a ceiling rather
 * than growing with request rate.
 */
function issue(kind: Challenge["kind"], name: string): Buffer {
  const now = Date.now();
  if (now - swept > 60_000) {
    swept = now;
    for (const [key, value] of challenges) {
      if (value.exp < now) challenges.delete(key);
    }
  }
  if (challenges.size >= CHALLENGE_MAX) throw new SocialError(503, "Try again in a minute.");
  const raw = randomBytes(32);
  challenges.set(raw.toString("base64url"), { kind, name, exp: now + 5 * 60 * 1000 });
  return raw;
}

function take(raw: Buffer, kind: Challenge["kind"], name: string): boolean {
  const key = raw.toString("base64url");
  const found = challenges.get(key);
  challenges.delete(key);
  return !!found && found.kind === kind && found.name === name && found.exp >= Date.now();
}

/**
 * In production the site's own origin, not the request's Host header: a
 * passkey is bound to one rpId, and the deployment answering under a second
 * hostname must not accept assertions made for it. Dev has no fixed host.
 */
const PINNED = process.env.NODE_ENV === "production" ? SITE_URL : null;

function requestOrigin(req: Request): string {
  return `${req.protocol}://${req.get("host")}`;
}

function originOf(req: Request): string {
  return PINNED ?? requestOrigin(req);
}

function rpIdOf(req: Request): string {
  return new URL(originOf(req)).hostname;
}

function assertSameOrigin(req: Request): void {
  const origin = req.get("origin");
  if (!origin || origin !== requestOrigin(req)) {
    throw new SocialError(403, "Cross-origin request refused.");
  }
}

function b64(input: unknown): Buffer | null {
  if (typeof input !== "string" || input.length < 1 || input.length > 16_000) return null;
  try {
    const buf = Buffer.from(input, "base64url");
    return buf.length ? buf : null;
  } catch {
    return null;
  }
}

export interface PublicMe {
  name: string;
  address: string;
  bio: string;
  loc: string;
  avatarRev: number;
  /** The passkey's credential id, for Edit profile to show; false with none. Never the key itself (guard.ts). */
  passkey: { id: string } | false;
  /**
   * When the account may post again, as a time (0: now). The page counts down
   * to it on its own clock. A time, not a duration, so it reads the same on
   * every request: a copy the offline app keeps (src/state.ts) stays right.
   */
  nextPost: number;
  /** The same as a duration from this response. Kept for a page still running the composer from before nextPost; not state. */
  wait: number;
  unseen: number;
  unread: number;
}

async function publicMe(user: User | null): Promise<PublicMe | null> {
  if (!user) return null;
  return {
    name: user.name,
    address: user.address,
    bio: user.bio,
    loc: user.loc,
    avatarRev: user.avatarRev,
    passkey: user.passkey ? { id: user.passkey.id } : false,
    nextPost: user.lastPost ? user.lastPost + POST_EVERY_MS : 0,
    wait: postWait(user.lastPost, Date.now()),
    ...(await countUnseen(user.name)),
  };
}

/**
 * `me` as a write left it, read back from the database. The account on
 * res.locals was loaded before the write, and Social keeps the `me` it was
 * last sent: a write that answers without one leaves the page drawing what
 * it sent from the state before it.
 */
async function savedMe(name: string): Promise<PublicMe | null> {
  return publicMe(await getUser(name));
}

function passwordOk(input: unknown): string | null {
  if (typeof input !== "string" || input.length < 8 || input.length > 128) return null;
  return input;
}

/**
 * Wrong passwords per account, from every address together.
 *
 * The per-IP limiter stops one client; this stops many clients sharing one
 * target: three wrong guesses a minute, and ten in any fifteen. It can hold
 * the owner up for a while too, which is why recovery and passkeys do not go
 * through it: the phrase always works.
 */
const MISS_PER_MINUTE = 3;
const MISS_PER_WINDOW = 10;
const MISS_WINDOW_MS = 15 * 60 * 1000;
const misses = new Map<string, number[]>();

function refuseGuessing(name: string): void {
  const now = Date.now();
  const list = (misses.get(name) ?? []).filter((t) => now - t < MISS_WINDOW_MS);
  const minute = list.filter((t) => now - t < 60_000);
  let until = 0;
  if (minute.length >= MISS_PER_MINUTE) until = minute[minute.length - MISS_PER_MINUTE] + 60_000;
  if (list.length >= MISS_PER_WINDOW) until = Math.max(until, list[list.length - MISS_PER_WINDOW] + MISS_WINDOW_MS);
  if (until > now) {
    throw new SocialError(429, "Too many wrong passwords. Try again later.", { wait: until - now });
  }
}

function noteMiss(name: string): void {
  const now = Date.now();
  const list = (misses.get(name) ?? []).filter((t) => now - t < MISS_WINDOW_MS);
  list.push(now);
  misses.set(name, list.slice(-MISS_PER_WINDOW));
  if (misses.size > CHALLENGE_MAX) {
    for (const [key, value] of misses) {
      if (!value.some((t) => now - t < MISS_WINDOW_MS)) misses.delete(key);
    }
  }
}

/**
 * The password against this account, throttled per account.
 *
 * A right password on an account sealed at an older cost is re-sealed at the
 * current one, since this is the only moment the server holds the password.
 * Login does not hide whether a name exists: profiles are public at /u/:name.
 */
async function passwordMatches(user: User, password: string): Promise<boolean> {
  refuseGuessing(user.name);
  if (!(await checkPassword(password, user.passSalt, user.passHash))) {
    noteMiss(user.name);
    return false;
  }
  misses.delete(user.name);
  const restale = stale(user.passSalt) || stale(user.phraseSalt);
  if (restale || !user.keyBox) {
    const phrase = await openPhrase(
      { salt: user.phraseSalt, iv: user.phraseIv, tag: user.phraseTag, ct: user.phraseCt },
      password,
    );
    if (restale) await reseal(user.name, await newPassword(password), await sealPhrase(phrase, password));
    if (!user.keyBox) await setKeyBox(user.name, sealForServer(phrase));
  }
  return true;
}

/**
 * The challenge an account without a passkey adds one with, issued as its
 * password has just been checked (sign-up, login, recovery), so the dialog
 * that follows asks for nothing again. Null once it has one.
 */
function passkeySetup(user: Pick<User, "name" | "uid" | "passkey">): { challenge: string; uid: string } | null {
  return user.passkey ? null : { challenge: issue("add", user.name).toString("base64url"), uid: user.uid };
}

function wrap(fn: (req: Request, res: Response) => Promise<void>) {
  return (req: Request, res: Response, next: NextFunction) => {
    Promise.resolve(fn(req, res)).catch((err: unknown) => {
      if (err instanceof SocialError) {
        if (err.status === 429 && typeof err.extra.wait === "number") {
          res.setHeader("Retry-After", String(Math.ceil(err.extra.wait / 1000)));
        }
        res.status(err.status).json({ error: err.message, ...err.extra });
        return;
      }
      next(err);
    });
  };
}

const jsonBody = express.json({ limit: "32kb" });

function readJson(req: Request, res: Response, next: NextFunction) {
  jsonBody(req, res, (err?: unknown) => {
    if (err) {
      res.status(400).json({ error: "Malformed request." });
      return;
    }
    next();
  });
}

/**
 * One bucket per kind of request, so paying someone cannot spend the
 * allowance that logging in needs, and neither can reach the phrase's.
 */
/**
 * Anything that checks a password, per address: three guesses a minute,
 * shared across login, the phrase and adding a passkey.
 */
const passwordLimit = rateLimit({ perMinute: 3, burst: 3 });
/** Two scrypt derivations and a new wallet each. */
const registerLimit = rateLimit({ perMinute: 3, burst: 3 });
/** Passkey ceremonies: a challenge, then an assertion. */
const loginLimit = rateLimit({ perMinute: 30, burst: 20 });
const recoverLimit = rateLimit({ perMinute: 3, burst: 3 });
const secretLimit = rateLimit({ perMinute: 10, burst: 5 });
const payLimit = rateLimit({ perMinute: 30, burst: 10 });
const writeLimit = rateLimit({ perMinute: 60, burst: 20 });
/** Page loads: every social page asks for itself and for who is signed in. */
const readLimit = rateLimit({ perMinute: 240, burst: 60 });
const searchLimit = rateLimit({ perMinute: 180, burst: 40 });
/** Slot spins: a reel takes a second or more to stop, so this is well past a person pressing as fast as the page lets them. */
const spinLimit = rateLimit({ perMinute: 90, burst: 30 });
/** Game syncs: one every two seconds a game, with room for a household on one address. */
const syncLimit = rateLimit({ perMinute: 240, burst: 40 });

export const socialRouter = Router();

socialRouter.use((_req, res, next) => {
  res.setHeader("Cache-Control", "no-store");
  next();
});
socialRouter.use(guardJson);
socialRouter.use((_req, res, next) => {
  ensureSchema().then(
    () => next(),
    (err: unknown) => {
      console.error("[social] database:", err);
      res.status(503).json({ error: "Social is unavailable right now." });
    },
  );
});
socialRouter.use(loadAccount);

socialRouter.post(
  "/register",
  registerLimit,
  readJson,
  wrap(async (req, res) => {
    assertSameOrigin(req);
    const name = username(req.body?.username);
    if (!name) throw new SocialError(400, "Usernames are 3–16 letters, numbers, or _.");
    const password = passwordOk(req.body?.password);
    if (!password) throw new SocialError(400, "Use at least 8 characters.");
    if (req.body?.terms !== true) throw new SocialError(400, "Agree to the Terms of Service to create an account.");
    const phrase = generateMnemonic();
    const address = solanaAddress(phrase);
    const pass = await newPassword(password);
    const box = await sealPhrase(phrase, password);
    // Drawn here, written once the name is ours, and never drawn again. A
    // failure costs the picture, not the account.
    const pic = await drawAvatar(name).catch((err: unknown) => {
      console.error("[social] avatar:", err);
      return null;
    });
    const user: User = {
      name,
      uid: randomBytes(16).toString("base64url"),
      passSalt: pass.salt,
      passHash: pass.hash,
      phraseSalt: box.salt,
      phraseIv: box.iv,
      phraseTag: box.tag,
      phraseCt: box.ct,
      address,
      bio: "",
      loc: "",
      avatarRev: pic ? 1 : 0,
      lastPost: 0,
      passkey: null,
      created: Date.now(),
      epoch: 0,
      keyBox: sealForServer(phrase),
      terms: { version: TERMS_VERSION, at: Date.now() },
    };
    const inserted = await insertUser(user);
    if (!inserted) throw new SocialError(409, "That username is taken.");
    // Only once the name is ours: before, it could overwrite a taken name's photo.
    if (pic) writeAvatar(name, pic.full, pic.tiny);
    setSession(req, res, name, 0);
    // The phrase stays out of this response; it is behind the passkey this adds.
    res.json({ name, address, passkeySetup: passkeySetup(user) });
  }),
);

socialRouter.post(
  "/login",
  passwordLimit,
  readJson,
  wrap(async (req, res) => {
    assertSameOrigin(req);
    const name = username(req.body?.username);
    const password = typeof req.body?.password === "string" ? req.body.password : "";
    const user = name ? await getUser(name) : null;
    if (!user || !(await passwordMatches(user, password))) {
      throw new SocialError(401, "Wrong username or password.");
    }
    if (user.passkey) {
      const challenge = issue("login", user.name);
      res.json({ passkey: { challenge: challenge.toString("base64url"), id: user.passkey.id } });
      return;
    }
    // Signed in, but held to adding a passkey before anything else (guard.ts).
    setSession(req, res, user.name, user.epoch);
    res.json({ name: user.name, passkeySetup: passkeySetup(user) });
  }),
);

/**
 * The phrase and a new password. The phrase names the account by its
 * address, so no username is needed and none is checked.
 */
socialRouter.post(
  "/recover",
  recoverLimit,
  readJson,
  wrap(async (req, res) => {
    assertSameOrigin(req);
    const phrase = normalizeMnemonic(req.body?.phrase);
    if (!phrase) throw new SocialError(400, "That isn't a valid 12-word recovery phrase.");
    const password = passwordOk(req.body?.password);
    if (!password) throw new SocialError(400, "Use at least 8 characters.");
    const [pass, box] = await Promise.all([newPassword(password), sealPhrase(phrase, password)]);
    const user = await recoverAccount(solanaAddress(phrase), pass, box, sealForServer(phrase));
    if (!user) throw new SocialError(401, "No account uses that phrase.");
    misses.delete(user.name);
    setSession(req, res, user.name, user.epoch);
    // Recovery took the passkey, so the next thing is a new one.
    res.json({ name: user.name, passkeySetup: passkeySetup(user) });
  }),
);

/** The account whose passkey id is this credential, if one was enrolled. */
function findPasskey(id: string): Promise<User | null> {
  if (!id) return Promise.resolve(null);
  return userByPasskey(id);
}

socialRouter.post(
  "/passkey/login",
  loginLimit,
  readJson,
  wrap(async (req, res) => {
    assertSameOrigin(req);
    // Empty name: this challenge is not tied to a typed username. The
    // assertion's credential id picks the account.
    const challenge = issue("login", "");
    res.json({ challenge: challenge.toString("base64url") });
  }),
);

socialRouter.post(
  "/login/passkey",
  loginLimit,
  readJson,
  wrap(async (req, res) => {
    assertSameOrigin(req);
    const name = username(req.body?.username);
    const submittedId = typeof req.body?.id === "string" ? req.body.id : "";
    const named = name ? await getUser(name) : null;
    // A username means the password step already ran. No username means the
    // passkey itself is the login, and the credential id is the account.
    const user = named?.passkey ? named : await findPasskey(submittedId);
    if (!user?.passkey) throw new SocialError(401, "Passkey was not accepted.");
    if (submittedId && user.passkey.id !== submittedId) {
      throw new SocialError(401, "Passkey was not accepted.");
    }
    const clientData = b64(req.body?.clientData);
    const authData = b64(req.body?.authenticatorData);
    const signature = b64(req.body?.signature);
    const challenge = b64(req.body?.challenge);
    if (!clientData || !authData || !signature || !challenge) {
      throw new SocialError(400, "Passkey was not completed.");
    }
    if (!take(challenge, "login", named?.passkey ? user.name : "")) {
      throw new SocialError(401, "Passkey challenge expired. Try again.");
    }
    let count: number;
    try {
      count = verifyAssertion({
        clientData,
        authData,
        signature,
        cose: Buffer.from(user.passkey.cose, "base64url"),
        challenge,
        origin: originOf(req),
        rpId: rpIdOf(req),
        prevCount: user.passkey.count,
      });
    } catch {
      throw new SocialError(401, "Passkey was not accepted.");
    }
    await bumpPasskeyCount(user.name, count);
    setSession(req, res, user.name, user.epoch);
    res.json({ name: user.name });
  }),
);

/** Who is signed in, for pages outside Social. */
socialRouter.get(
  "/me",
  readLimit,
  wrap(async (_req, res) => {
    res.json({ me: await publicMe(currentUser(res)) });
  }),
);

socialRouter.post(
  "/logout",
  writeLimit,
  readJson,
  wrap(async (req, res) => {
    assertSameOrigin(req);
    // The cookie is signed, not stored, so clearing it here only forgets it in
    // this browser. Moving the epoch is what makes a copied one stop working,
    // on every device this account is signed in on.
    const me = currentUser(res);
    if (me) await endSessions(me.name);
    // Another account held here carries on in its place, as an iOS app does
    // when you log out of one of several accounts.
    const { live, stale } = await liveHeld(req);
    const next = live[0] ?? null;
    clearSession(req, res, next?.held ?? null, stale);
    res.json({ ok: true, name: next?.user.name ?? null });
  }),
);

/**
 * The held accounts (auth.ts readHeld) that still speak for their account,
 * in order, and the names of those that no longer do: logged out or recovered
 * since, or gone.
 */
async function liveHeld(req: Request): Promise<{ live: { held: Held; user: User }[]; stale: string[] }> {
  const list = readHeld(req);
  const users = await Promise.all(list.map((h) => getUser(h.name)));
  const live: { held: Held; user: User }[] = [];
  const stale: string[] = [];
  list.forEach((held, i) => {
    const user = users[i];
    if (user && user.epoch === held.epoch) live.push({ held, user });
    else stale.push(held.name);
  });
  return { live, stale };
}

/**
 * The accounts this browser is signed in to: the active one first, then the
 * ones held beside it. Only names and pictures, which are public anyway.
 */
socialRouter.get(
  "/accounts",
  readLimit,
  wrap(async (req, res) => {
    const me = currentUser(res);
    const { live, stale } = await liveHeld(req);
    if (stale.length) forgetHeld(req, res, stale);
    res.set("Cache-Control", "no-store");
    res.json({
      accounts: [
        ...(me ? [{ name: me.name, avatarRev: me.avatarRev, active: true }] : []),
        ...live.map(({ user }) => ({ name: user.name, avatarRev: user.avatarRev, active: false })),
      ],
      max: HELD_MAX + 1,
    });
  }),
);

/** Switch to an account this browser already holds. No password: it is signed in already. */
socialRouter.post(
  "/switch",
  writeLimit,
  readJson,
  wrap(async (req, res) => {
    assertSameOrigin(req);
    const name = username(req.body?.name);
    const held = name ? readHeld(req).find((h) => h.name === name) : undefined;
    const user = held ? await getUser(held.name) : null;
    if (!held || !user || user.epoch !== held.epoch) {
      if (held) forgetHeld(req, res, [held.name]);
      throw new SocialError(401, "That account was logged out. Log in to it again.");
    }
    switchSession(req, res, held);
    res.json({ name: user.name });
  }),
);

/** Stop holding an account in this browser. It stays signed in wherever else it is. */
socialRouter.post(
  "/accounts/forget",
  writeLimit,
  readJson,
  wrap(async (req, res) => {
    assertSameOrigin(req);
    const name = username(req.body?.name);
    if (name) forgetHeld(req, res, [name]);
    res.json({ ok: true });
  }),
);

const PAGE_ID = /^[A-Za-z0-9_-]{1,32}$/;

/** Keyset cursor. Absent on the first page. Half a cursor is a bad request. */
function timelineCursor(req: Request): { at: number; id: string } | null {
  const before = req.query.before;
  const id = req.query.id;
  if ((before == null || before === "") && (id == null || id === "")) return null;
  const at = typeof before === "string" ? Number(before) : NaN;
  if (!Number.isSafeInteger(at) || at < 0 || typeof id !== "string" || !PAGE_ID.test(id)) {
    throw new SocialError(400, "Bad page.");
  }
  return { at, id };
}

/**
 * `friends=1`, `saved=1`, `images=0`, `audio=0`. Each one absent is the
 * default, so a page from before the filters asks for the whole feed.
 */
function feedFilter(req: Request): FeedFilter {
  const q = req.query;
  return { friends: q.friends === "1", saved: q.saved === "1", images: q.images !== "0", audio: q.audio !== "0" };
}

/**
 * The first page of a timeline carries an ad picked from what its reader last
 * posted about (src/social/ads.ts), charged as it is put in. Saved has none.
 */
socialRouter.get(
  "/timeline",
  readLimit,
  wrap(async (req, res) => {
    const me = currentUser(res);
    const cursor = timelineCursor(req);
    const filter = feedFilter(req);
    const [{ posts, next }, topic] = await Promise.all([
      timeline(me?.name ?? null, cursor, filter),
      !cursor && me && !filter.saved ? adTopic(me.name) : "",
    ]);
    // Decided before the ad is picked, so a client that already holds this
    // timeline costs no impression; a check from the offline app never gets
    // one (src/state.ts).
    const state = { me: await publicMe(me), posts, next };
    if (unchanged(req, res, state)) return;
    const ad = me && topic && !isCheck(req) ? socialAdFor(req, topic, me.name) : null;
    res.json({ ...state, ad });
  }),
);

/** A post's words in UTF-8 at their longest: three bytes for each UTF-16 unit. */
const MAX_TEXT_BYTES = MAX_POST * 3;

const postRaw = express.raw({
  type: "application/octet-stream",
  limit: MAX_PHOTOS * (PHOTO_BYTES + PHOTO_SMALL_BYTES) + AUDIO_BYTES + MAX_TEXT_BYTES + 1024,
});

/** A memo as it arrives, before its bytes and numbers are judged. */
type MemoIn = { bytes: Buffer; ms: number; wave: string };

/**
 * Text, then pictures, then a voice memo.
 *
 * Two bytes of text length, the UTF-8, one byte of count, then each picture
 * as the phone JPEG and the desktop JPEG. Each of those is a four-byte length
 * and its bytes, phone first, the same order a profile photo uses.
 *
 * The memo is optional, and the body simply ends without one, which is how
 * a page from before memos existed still posts: a four-byte length, the
 * length in milliseconds as another four, WAVE_BARS characters of shape, then
 * the recording. A post with no pictures and no memo stays JSON.
 */
function readPackedPost(buf: Buffer): { text: string; photos: Photos; memo: MemoIn | null } {
  if (buf.length < 3) throw new SocialError(400, "Malformed request.");
  const textLen = buf.readUInt16BE(0);
  if (textLen > MAX_TEXT_BYTES || 2 + textLen >= buf.length) throw new SocialError(400, "Malformed request.");
  const text = buf.subarray(2, 2 + textLen).toString("utf8");
  let at = 2 + textLen;
  const count = buf[at++];
  if (count > MAX_PHOTOS) throw new SocialError(400, "Four photos at most.");
  const photos: Photos = [];
  for (let i = 0; i < count; i++) {
    if (at + 8 > buf.length) throw new SocialError(400, "Malformed request.");
    const smallLen = buf.readUInt32BE(at);
    const fullLen = buf.readUInt32BE(at + 4);
    at += 8;
    if (smallLen < 1 || smallLen > PHOTO_SMALL_BYTES || fullLen < 1 || fullLen > PHOTO_BYTES) {
      throw new SocialError(400, "Each photo must be 48KB or smaller.");
    }
    if (at + smallLen + fullLen > buf.length) throw new SocialError(400, "Malformed request.");
    photos.push({
      small: buf.subarray(at, at + smallLen),
      full: buf.subarray(at + smallLen, at + smallLen + fullLen),
    });
    at += smallLen + fullLen;
  }
  let memo: MemoIn | null = null;
  if (at < buf.length) {
    if (at + 8 + WAVE_BARS > buf.length) throw new SocialError(400, "Malformed request.");
    const len = buf.readUInt32BE(at);
    const ms = buf.readUInt32BE(at + 4);
    const wave = buf.toString("latin1", at + 8, at + 8 + WAVE_BARS);
    at += 8 + WAVE_BARS;
    if (len < 1 || len > AUDIO_BYTES) throw new SocialError(400, "Voice memo is too large.");
    if (at + len > buf.length) throw new SocialError(400, "Malformed request.");
    memo = { bytes: buf.subarray(at, at + len), ms, wave };
    at += len;
  }
  if (at !== buf.length) throw new SocialError(400, "Malformed request.");
  return { text, photos, memo };
}

/**
 * The length and shape are the browser's word, and only drawn: a timer and
 * a row of bars. The bytes are what is checked, and the ceiling on them is
 * what bounds a memo whatever its length claims.
 */
function checkMemo(memo: MemoIn): Memo {
  const kind = audioKind(memo.bytes);
  if (!kind) throw new SocialError(400, "Voice memo must be WebM or MP4 audio.");
  if (!Number.isInteger(memo.ms) || memo.ms < 500 || memo.ms > MAX_AUDIO_MS + 1000) {
    throw new SocialError(400, `Keep a voice memo to ${MAX_AUDIO_MS / 60_000} minutes.`);
  }
  if (!new RegExp(`^[A-Za-z0-9_-]{${WAVE_BARS}}$`).test(memo.wave)) throw new SocialError(400, "Malformed request.");
  // Up to a second over, for a stop that lands just after the limit; the card says the limit.
  return { bytes: memo.bytes, kind, ms: Math.min(memo.ms, MAX_AUDIO_MS), wave: memo.wave };
}

function checkPostPhoto(bytes: Buffer, max: number, edge: number): void {
  const size = jpegSize(bytes);
  if (!size) throw new SocialError(400, "Photo must be a JPEG.");
  if (bytes.length > max || size.w > edge || size.h > edge) throw new SocialError(400, "Photo is too large.");
}

function readPost(req: Request, res: Response, next: NextFunction) {
  const type = String(req.headers["content-type"] || "");
  if (type.includes("application/octet-stream")) {
    postRaw(req, res, (err?: unknown) => {
      if (err) {
        res.status(413).json({ error: "Photos or voice memo too large." });
        return;
      }
      next();
    });
    return;
  }
  readJson(req, res, next);
}

/** A post's or a reply's words, pictures and memo, as JSON or packed, each one checked. */
function postBody(req: Request): { text: string; photos: Photos; memo: Memo | null } {
  let textIn: unknown = req.body?.text;
  let photos: Photos = [];
  let memo: Memo | null = null;
  if (Buffer.isBuffer(req.body)) {
    const packed = readPackedPost(req.body);
    textIn = packed.text;
    photos = packed.photos;
    memo = packed.memo && checkMemo(packed.memo);
  }
  const text = postText(textIn);
  if (!text.ok) throw new SocialError(400, text.error);
  if (!text.text && photos.length === 0 && !memo) throw new SocialError(400, "Write something.");
  for (const photo of photos) {
    checkPostPhoto(photo.small, PHOTO_SMALL_BYTES, PHOTO_SMALL_EDGE);
    checkPostPhoto(photo.full, PHOTO_BYTES, PHOTO_EDGE);
  }
  return { text: text.text, photos, memo };
}

socialRouter.post(
  "/post",
  requireAuth,
  writeLimit,
  readPost,
  wrap(async (req, res) => {
    assertSameOrigin(req);
    const me = requireUser(res);
    const { text, photos, memo } = postBody(req);
    // Each $TICKER's price is taken now, before the row is written, so the
    // card's "since" starts at the moment the post went up.
    const created = await createPost(me.name, text, Date.now(), photos, memo, calloutsIn(text));
    if ("wait" in created) throw new SocialError(429, waitText(created.wait), { wait: created.wait });
    // A post an ad matches is what this person's timeline ads are picked from next.
    if (matchesAd(text)) await setAdTopic(me.name, text, created.at);
    res.json({ post: created });
  }),
);

/**
 * A reply carries what a post can: words, pictures, a memo, $TICKER cards.
 * The post it answers is `?post=`, since a packed body has no room for it;
 * a JSON one may carry it as `post` instead.
 */
socialRouter.post(
  "/reply",
  requireAuth,
  writeLimit,
  readPost,
  wrap(async (req, res) => {
    assertSameOrigin(req);
    const me = requireUser(res);
    const postId =
      typeof req.query.post === "string" ? req.query.post : typeof req.body?.post === "string" ? req.body.post : "";
    const { text, photos, memo } = postBody(req);
    const reply = await addReply(me.name, me.avatarRev, postId, text, Date.now(), photos, memo, calloutsIn(text));
    res.json({ reply: { ...reply, mark: markOf(me) } });
    void authorOf(postId).then((to) => {
      if (to && to !== me.name) {
        void pushTo(to, "social", {
          title: `${me.name} replied to your post`,
          body: text ? clip(text) : memo ? "A voice memo." : "A photo.",
          url: `/social/p/${reply.id}`,
          tag: `reply-${reply.id}`,
        });
      }
    }, () => {});
  }),
);

socialRouter.post(
  "/plus",
  requireAuth,
  writeLimit,
  readJson,
  wrap(async (req, res) => {
    assertSameOrigin(req);
    const me = requireUser(res);
    const postId = typeof req.body?.post === "string" ? req.body.post : "";
    const saved = await toggleSave(me.name, postId, Date.now());
    res.json({ saved });
  }),
);

socialRouter.post(
  "/repost",
  requireAuth,
  writeLimit,
  readJson,
  wrap(async (req, res) => {
    assertSameOrigin(req);
    const me = requireUser(res);
    const postId = typeof req.body?.post === "string" ? req.body.post : "";
    await repost(me.name, postId, Date.now());
    res.json({ ok: true });
    void authorOf(postId).then((to) => {
      if (to && to !== me.name) {
        void pushTo(to, "social", {
          title: `${me.name} re-posted your post`,
          body: "Their friends see it in their timelines now.",
          url: `/social/p/${postId}`,
          tag: `repost-${postId}`,
        });
      }
    }, () => {});
  }),
);

socialRouter.post(
  "/open",
  writeLimit,
  readJson,
  wrap(async (req, res) => {
    assertSameOrigin(req);
    const postId = typeof req.body?.post === "string" ? req.body.post : "";
    const who = currentUser(res)?.name ?? null;
    const opened = await openPost(postId, who);
    if (!opened) throw new SocialError(404, "That post is gone.");
    res.json({ ...opened, me: await publicMe(currentUser(res)) });
  }),
);

socialRouter.get(
  "/notes",
  requireAuth,
  readLimit,
  wrap(async (req, res) => {
    const me = requireUser(res);
    res.json({ me: await publicMe(me), notes: await notesFor(me.name) });
  }),
);

socialRouter.post(
  "/notes/seen",
  requireAuth,
  writeLimit,
  readJson,
  wrap(async (req, res) => {
    assertSameOrigin(req);
    const me = requireUser(res);
    await markSeen(me.name);
    // The unseen count is read fresh, so the account loaded before the write still serves.
    res.json({ me: await publicMe(me) });
  }),
);

socialRouter.get(
  "/users",
  requireAuth,
  searchLimit,
  wrap(async (req, res) => {
    const me = requireUser(res);
    const raw = typeof req.query.q === "string" ? req.query.q.trim().toLowerCase() : "";
    const users = /^[a-z0-9_]{1,16}$/.test(raw) ? await searchUsers(me.name, raw) : [];
    res.json({ me: await publicMe(me), users });
  }),
);

socialRouter.get(
  "/people",
  searchLimit,
  wrap(async (req, res) => {
    const raw = typeof req.query.q === "string" ? req.query.q.trim().toLowerCase().replace(/^@/, "") : "";
    res.json({ people: /^[a-z0-9_]{3,16}$/.test(raw) ? await findPeople(raw) : [] });
  }),
);

/**
 * A game's leaderboard (Snake, Pinball): reading it, and the live session a
 * game is played under (src/social/play.ts). No route takes a score: a game
 * goes on the board only from a session synced from its start to its end,
 * and its end decides the badges its place unlocks (shop.ts GAME_BADGES).
 */
function gameBoard(game: BoardGame): void {
  /** The leaderboard, and the viewer's own best when signed in. */
  socialRouter.get(
    `/${game}`,
    readLimit,
    wrap(async (_req, res) => {
      const me = currentUser(res);
      res.json({
        top: await gameTop(game),
        best: me ? await gameBest(game, me.name) : 0,
        // The badge they wear, which the game draws itself in (shop.ts SNAKE_SKINS, MUSHROOM_SKINS).
        ...(me ? { badge: me.badge ?? "" } : {}),
      });
    }),
  );

  /** A session for the next game: its id, and Snake's apple seed. Any earlier session of yours ends uncounted. */
  socialRouter.post(
    `/${game}/start`,
    requireAuth,
    syncLimit,
    wrap(async (req, res) => {
      assertSameOrigin(req);
      res.json(startSession(requireUser(res).name, game));
    }),
  );

  /** A sync: the game so far. Answered small, as it comes every couple of seconds. */
  socialRouter.post(
    `/${game}/sync`,
    requireAuth,
    syncLimit,
    readJson,
    wrap(async (req, res) => {
      assertSameOrigin(req);
      res.json(syncSession(requireUser(res).name, game, req.body ?? {}));
    }),
  );

  /** The end of a game: the last sync; on the board if it counts, and what its place unlocked. */
  socialRouter.post(
    `/${game}/end`,
    requireAuth,
    syncLimit,
    readJson,
    wrap(async (req, res) => {
      assertSameOrigin(req);
      const me = requireUser(res);
      const now = Date.now();
      const score = endSession(me.name, game, req.body ?? {}, now);
      const done = await finishBoardGame(game, me.name, score, now, (rank) => badgesForRank(game, rank));
      if (done.unlocked.length) console.log(`[games] ${me.name} placed ${done.rank} at ${game} and unlocked ${done.unlocked.join(", ")}`);
      res.json({ score, ...done, top: await gameTop(game) });
    }),
  );
}

gameBoard("pinball");
gameBoard("snake");

// —— Fruit Slots (src/social/slots.ts) ——
//
// Played on the server: the page asks for a spin and is told where the reels
// stopped. No route takes a score: the board, each account's highest balance,
// is written as a spin reaches it (db.ts spinSlotGame).

/** A game as the page sees it: its secret only once the game is over, when it can no longer tell anyone anything. */
function slotView(game: SlotGame) {
  const over = game.endedAt != null;
  return {
    id: game.id,
    credits: game.credits,
    spins: game.spins,
    stops: game.stops,
    bet: game.bet,
    win: game.win,
    peak: game.peak,
    over,
    commit: game.commit,
    // Named `secret`, not `seed`: guard.ts scrubs every `seed` from every answer, as a wallet's would be.
    ...(over ? { secret: game.seed } : {}),
  };
}

/** Fresh starts left today, and when the next day starts. */
async function slotDay(name: string, now: number): Promise<{ left: number; resets: number }> {
  const day = dayOf(now);
  return { left: Math.max(0, GAMES_A_DAY - (await slotGamesOn(name, day))), resets: (day + 1) * DAY_MS };
}

/**
 * Signed in: your best, your balance, today's fresh start, and the statuses
 * you have. No board: a balance is luck and a daily top-up, not a score to
 * rank people by.
 */
socialRouter.get(
  "/slots",
  readLimit,
  wrap(async (_req, res) => {
    const me = currentUser(res);
    if (!me) {
      res.json({ best: 0, signed: false });
      return;
    }
    const game = await openSlotGame(me.name);
    res.json({
      best: await gameBest("slots", me.name),
      signed: true,
      name: me.name,
      game: game ? slotView(game) : null,
      ...(await slotDay(me.name, Date.now())),
      statuses: await statusesOf(me.name),
    });
  }),
);

/** The fruit statuses `name` may wear: every one with the pack, else those had one at a time. */
async function statusesOf(name: string): Promise<string[]> {
  if ((await ownedPacks(name)).includes("fruit")) return Object.keys(STATUSES);
  return (await itemsOf(name)).filter((item) => item.startsWith("st:")).map((item) => item.slice(3));
}

/** A fresh start, or the balance still open. Refused once today's fresh start is used. */
socialRouter.post(
  "/slots/new",
  requireAuth,
  spinLimit,
  readJson,
  wrap(async (req, res) => {
    assertSameOrigin(req);
    const me = requireUser(res);
    const now = Date.now();
    const { game } = await startSlotGame({ name: me.name, ...newSeed(), credits: START, day: dayOf(now), perDay: GAMES_A_DAY, at: now });
    res.json({ game: slotView(game), ...(await slotDay(me.name, now)) });
  }),
);

/**
 * One spin: {bet, n}, n being the spins the page has seen played. Where the
 * reels stop comes from the game's secret alone; the bet only scales the pay.
 */
socialRouter.post(
  "/slots/spin",
  requireAuth,
  spinLimit,
  readJson,
  wrap(async (req, res) => {
    assertSameOrigin(req);
    const me = requireUser(res);
    const bet = req.body?.bet;
    const n = req.body?.n;
    if (!isBet(bet)) throw new SocialError(400, "No such bet.");
    if (!Number.isSafeInteger(n) || n < 0) throw new SocialError(400, "Which spin?");
    const game = await spinSlotGame({
      name: me.name,
      n,
      bet,
      at: Date.now(),
      play(open) {
        const stops = drawStops(open.seed, open.spins);
        const times = payout(lineOf(stops));
        const credits = settle(open.credits, bet, times);
        return { stops, win: bet * times, credits, over: isOver(credits) };
      },
    });
    res.json({ game: slotView(game) });
  }),
);

/**
 * Spend STATUS_PRICE credits on a fruit status: {status, for?}. Yours at
 * once, or for someone else, theirs to unlock free in the Shop.
 */
socialRouter.post(
  "/slots/buy",
  requireAuth,
  writeLimit,
  readJson,
  wrap(async (req, res) => {
    assertSameOrigin(req);
    const me = requireUser(res);
    const fruit = req.body?.status;
    if (!isStatus(fruit)) throw new SocialError(400, "No such status.");
    let to: string | null = null;
    if (req.body?.for !== undefined && req.body.for !== "") {
      to = username(typeof req.body.for === "string" ? req.body.for.replace(/^\s*@/, "") : req.body.for);
      if (!to) throw new SocialError(400, "Usernames are 3–16 letters, numbers, or _.");
    }
    const { game, prize } = await buyStatus({ name: me.name, fruit, to, price: STATUS_PRICE, minBet: BETS[0], at: Date.now() });
    console.log(`[slots] ${me.name} spent ${STATUS_PRICE} on ${fruit}${to && to !== me.name ? ` for ${to}` : ""}`);
    res.json({ game: slotView(game), gift: !!prize, statuses: await statusesOf(me.name) });
  }),
);

// —— Shotgun (src/social/shotgun.ts) ——
//
// Signed in, Shotgun's credits are the account's: the wheel is spun here, a
// game is played under a live session (play.ts) whose credits are held to
// what its waves can pay, and the bank buys the game's badges in the Shop.

/** Signed in: the bank. Signed out: only that, so the page keeps credits on the device. */
socialRouter.get(
  "/shotgun",
  readLimit,
  wrap(async (_req, res) => {
    const me = currentUser(res);
    res.json(me ? { signed: true, bank: await shotgunBank(me.name) } : { signed: false });
  }),
);

/** One spin: {n}, the spins the page has seen since the last game. Answers where it stopped, and the bank after. */
socialRouter.post(
  "/shotgun/spin",
  requireAuth,
  spinLimit,
  readJson,
  wrap(async (req, res) => {
    assertSameOrigin(req);
    const me = requireUser(res);
    const n = req.body?.n;
    if (!Number.isSafeInteger(n) || n < 0) throw new SocialError(400, "Which spin?");
    const out = await spinShotgun({
      name: me.name,
      n,
      at: Date.now(),
      draw(bank) {
        const segment = randomInt(SEGMENTS.length);
        return { segment, ...applyPrize(bank, SEGMENTS[segment]) };
      },
    });
    res.json(out);
  }),
);

/** A session for the next game. Its kit is taken from the bank when its first sync arrives. */
socialRouter.post(
  "/shotgun/start",
  requireAuth,
  syncLimit,
  wrap(async (req, res) => {
    assertSameOrigin(req);
    res.json(startSession(requireUser(res).name, "shotgun"));
  }),
);

/** A sync: {id, w, e, p?}. The first spends the bank's kit on the game. */
socialRouter.post(
  "/shotgun/sync",
  requireAuth,
  syncLimit,
  readJson,
  wrap(async (req, res) => {
    assertSameOrigin(req);
    const me = requireUser(res);
    const body = req.body ?? {};
    if (unstarted(me.name, body.id)) setMult(body.id, (await takeShotgunKit(me.name, Date.now())).mult);
    res.json(syncSession(me.name, "shotgun", body));
  }),
);

/** The end of a game: the last sync, and its credits banked at the kit's multiplier. */
socialRouter.post(
  "/shotgun/end",
  requireAuth,
  syncLimit,
  readJson,
  wrap(async (req, res) => {
    assertSameOrigin(req);
    const me = requireUser(res);
    const now = Date.now();
    const body = req.body ?? {};
    if (unstarted(me.name, body.id)) setMult(body.id, (await takeShotgunKit(me.name, now)).mult);
    const { wave, banked } = endShotgun(me.name, body, now);
    res.json({ banked, wave, bank: await bankShotgun(me.name, banked, wave, now) });
  }),
);

/** Spend BADGE_PRICE banked credits on one of Shotgun's badges: {badge}. */
socialRouter.post(
  "/shotgun/buy",
  requireAuth,
  writeLimit,
  readJson,
  wrap(async (req, res) => {
    assertSameOrigin(req);
    const me = requireUser(res);
    const badge = req.body?.badge;
    if (!isShotgunBadge(badge)) throw new SocialError(400, "No such badge.");
    const bank = await buyShotgunBadge({ name: me.name, badge, price: BADGE_PRICE, at: Date.now() });
    console.log(`[shotgun] ${me.name} spent ${BADGE_PRICE} on ${badge}`);
    res.json({ bank, items: await itemsOf(me.name) });
  }),
);

// —— Rally (src/social/rally.ts) ——
//
// Its boards are of race times, fastest first, one a course and a number of
// laps; signed in, its credits are the account's, banked from races played
// under a live session (play.ts) and spent on its cars and badges.

/** The board asked for: ?c=<course>&l=<laps>, the Countryside's one lap when not said. */
function rallyBoardOf(query: Record<string, unknown>): { course: string; laps: number } {
  const course = query.c ?? "country";
  const laps = Number(query.l ?? 1);
  if (!isCourse(course) || !isLaps(laps)) throw new SocialError(400, "There’s no such board.");
  return { course, laps };
}

/** A board, and signed in: the fastest race on it, the bank, and the badge worn. */
socialRouter.get(
  "/rally",
  readLimit,
  wrap(async (req, res) => {
    const me = currentUser(res);
    const board = rallyBoardOf(req.query);
    const top = await rallyTop(board);
    if (!me) {
      res.json({ ...board, top, signed: false });
      return;
    }
    res.json({ ...board, top, signed: true, best: await rallyBest(me.name, board), bank: await rallyBank(me.name), badge: me.badge ?? "" });
  }),
);

/** A session for the next race. Any earlier one of yours ends uncounted. */
socialRouter.post(
  "/rally/start",
  requireAuth,
  syncLimit,
  wrap(async (req, res) => {
    assertSameOrigin(req);
    res.json(startSession(requireUser(res).name, "rally"));
  }),
);

/** A sync: {id, k, c, p?, m?, l?}, the checkpoints passed and the coins collected; on the first, the course and the laps. */
socialRouter.post(
  "/rally/sync",
  requireAuth,
  syncLimit,
  readJson,
  wrap(async (req, res) => {
    assertSameOrigin(req);
    res.json(syncSession(requireUser(res).name, "rally", req.body ?? {}));
  }),
);

/** The end of a race: {id, k, c, t?}. Its credits banked, its time on its board when it finished. */
socialRouter.post(
  "/rally/end",
  requireAuth,
  syncLimit,
  readJson,
  wrap(async (req, res) => {
    assertSameOrigin(req);
    const me = requireUser(res);
    const now = Date.now();
    const { earned, ms, course, laps } = endRally(me.name, req.body ?? {}, now);
    const board = { course, laps };
    const out = await finishRally({ name: me.name, earned, ms, board, max: RALLY_MAX, at: now });
    res.json({ earned, ms, ...board, ...out, top: await rallyTop(board) });
  }),
);

/** Spend banked credits on a car or a badge: {item}, 'car:<id>' or 'bd:rl<n>'. */
socialRouter.post(
  "/rally/buy",
  requireAuth,
  writeLimit,
  readJson,
  wrap(async (req, res) => {
    assertSameOrigin(req);
    const me = requireUser(res);
    const item = req.body?.item;
    const price = priceOf(item);
    if (price === null) throw new SocialError(400, "That isn’t for sale.");
    const bank = await buyRally({ name: me.name, item, price, at: Date.now() });
    console.log(`[rally] ${me.name} spent ${price} on ${item}`);
    res.json({ bank, items: await itemsOf(me.name) });
  }),
);

socialRouter.get(
  "/friends",
  requireAuth,
  readLimit,
  wrap(async (req, res) => {
    const me = requireUser(res);
    const friends = await friendList(me.name);
    res.json({ me: await publicMe(me), friends });
  }),
);

socialRouter.post(
  "/friends",
  requireAuth,
  writeLimit,
  readJson,
  wrap(async (req, res) => {
    assertSameOrigin(req);
    const me = requireUser(res);
    const name = username(req.body?.username);
    if (!name) throw new SocialError(400, "Usernames are 3–16 letters, numbers, or _.");
    if (name === me.name) throw new SocialError(400, "You can't add yourself.");
    await addFriend(me.name, name);
    res.json({ friends: await friendList(me.name) });
  }),
);

/** Friends to add looks back a month, and one ranking serves everyone for a minute. */
const ACTIVE_WINDOW_MS = 30 * 24 * 60 * 60 * 1000;
const BUSIEST_TTL_MS = 60_000;
/** Deep enough to still fill the list once a viewer's friends and self are taken out. */
const BUSIEST_KEPT = 50;
const TO_ADD = 5;
/** Rows under the rail's Trending assets. */
const ASSETS = 5;

let busiest: { at: number; list: Promise<Awaited<ReturnType<typeof busiestPosters>>> } | null = null;

/** The cached ranking. Callers inside the minute share one query, and a failed one is not kept. */
function busiestNow() {
  const now = Date.now();
  if (!busiest || now - busiest.at > BUSIEST_TTL_MS) {
    const list = busiestPosters(now - ACTIVE_WINDOW_MS, BUSIEST_KEPT);
    busiest = { at: now, list };
    list.catch(() => {
      if (busiest?.list === list) busiest = null;
    });
  }
  return busiest.list;
}

let automated: { at: number; list: Promise<Awaited<ReturnType<typeof automatedPeople>>> } | null = null;

/** The automated accounts, kept for a minute like the ranking. */
function automatedNow() {
  const now = Date.now();
  if (!automated || now - automated.at > BUSIEST_TTL_MS) {
    const list = automatedPeople();
    automated = { at: now, list };
    list.catch(() => {
      if (automated?.list === list) automated = null;
    });
  }
  return automated.list;
}

/**
 * The desktop timeline's right column: the most active people, less the
 * viewer and whoever they already added, then the top of the wallet page's
 * Trending list. Only a wide screen asks (client/rail); phones have no column.
 */
socialRouter.get(
  "/rail",
  readLimit,
  wrap(async (_req, res) => {
    const me = currentUser(res);
    const [bots, ranked, added] = await Promise.all([automatedNow(), busiestNow(), me ? friendNames(me.name) : []]);
    const skip = new Set([me?.name, ...added]);
    // Automated accounts (Cow Trader's) first, then the busiest people.
    const people = [...bots, ...ranked.filter((person) => !bots.some((b) => b.name === person.name))];
    res.json({
      people: people.filter((person) => !skip.has(person.name)).slice(0, TO_ADD),
      assets: railAssets(ASSETS),
    });
  }),
);

socialRouter.delete(
  "/friends/:name",
  requireAuth,
  writeLimit,
  wrap(async (req, res) => {
    assertSameOrigin(req);
    const me = requireUser(res);
    const name = username(req.params.name);
    if (!name) throw new SocialError(400, "No such person.");
    await removeFriend(me.name, name);
    res.json({ friends: await friendList(me.name) });
  }),
);

socialRouter.get(
  "/u/:name",
  readLimit,
  wrap(async (req, res) => {
    const me = currentUser(res);
    const name = username(req.params.name);
    const user = name ? await getUser(name) : null;
    if (!user) {
      res.status(404).json({ error: "No such person.", me: await publicMe(me) });
      return;
    }
    const [posts, added] = await Promise.all([
      postsBy(user.name, me?.name ?? null),
      me ? friendNames(me.name) : ([] as string[]),
    ]);
    res.json({
      me: await publicMe(me),
      user: {
        name: user.name,
        // No address, no Pay: an automated account is not paid (its own admin, signed in as it, still gets Swap).
        address: user.automated && me?.name !== user.name ? "" : user.address,
        bio: user.bio,
        loc: user.loc,
        avatarRev: user.avatarRev,
        mark: markOf(user),
        // Whether the viewer has added them, so the card offers Add only when it would do something.
        friend: added.includes(user.name),
        posts,
      },
    });
  }),
);

socialRouter.post(
  "/profile",
  requireAuth,
  writeLimit,
  readJson,
  wrap(async (req, res) => {
    assertSameOrigin(req);
    const me = requireUser(res);
    // The field is not editable. Refusing it, rather than ignoring it, is what
    // makes a client that sends a new name find out instead of appearing to work.
    if ("username" in (req.body ?? {}) || "name" in (req.body ?? {})) {
      throw new SocialError(400, "Usernames can't be changed.");
    }
    const bio = shortText(req.body?.bio === "" ? " " : req.body?.bio, MAX_BIO);
    const loc = shortText(req.body?.loc === "" ? " " : req.body?.loc, MAX_LOC);
    // Empty is allowed and means clear. `shortText` treats a blank as a miss,
    // so a single space above stands in for "present but empty" and is dropped.
    const nextBio = req.body?.bio === "" ? "" : bio.ok ? bio.text : null;
    const nextLoc = req.body?.loc === "" ? "" : loc.ok ? loc.text : null;
    if (req.body?.bio !== undefined && nextBio === null) {
      throw new SocialError(400, bio.ok ? "Write something." : bio.error);
    }
    if (req.body?.loc !== undefined && nextLoc === null) {
      throw new SocialError(400, loc.ok ? "Write something." : loc.error);
    }
    await updateProfile(me.name, nextBio, nextLoc);
    res.json({ me: await savedMe(me.name) });
  }),
);

/**
 * The phrase by password, as it once was: refused, with the passkey to use
 * instead. Kept so a page from before says why rather than "Not found".
 */
socialRouter.post(
  "/phrase",
  requireAuth,
  readJson,
  wrap(async (req, res) => {
    assertSameOrigin(req);
    const me = requireUser(res);
    throw new SocialError(
      403,
      me.passkey ? "Use your passkey to see your recovery phrase." : "Add a passkey to see your recovery phrase.",
      { stepUp: true, passkey: !!me.passkey },
    );
  }),
);

socialRouter.post(
  "/phrase/passkey/options",
  requireAuth,
  loginLimit,
  readJson,
  wrap(async (req, res) => {
    assertSameOrigin(req);
    const me = requireUser(res);
    if (!me.passkey) throw new SocialError(400, "Add a passkey first.");
    const challenge = issue("phrase", me.name);
    res.json({ challenge: challenge.toString("base64url"), id: me.passkey.id });
  }),
);

/** A passkey reveals the phrase from the server's copy; an account without one yet needs a password login once. */
socialRouter.post(
  "/phrase/passkey",
  requireAuth,
  secretLimit,
  readJson,
  wrap(async (req, res) => {
    assertSameOrigin(req);
    const me = requireUser(res);
    if (!me.passkey) throw new SocialError(400, "Add a passkey first.");
    const clientData = b64(req.body?.clientData);
    const authData = b64(req.body?.authenticatorData);
    const signature = b64(req.body?.signature);
    const challenge = b64(req.body?.challenge);
    if (!clientData || !authData || !signature || !challenge) {
      throw new SocialError(400, "Passkey was not completed.");
    }
    if (!take(challenge, "phrase", me.name)) {
      throw new SocialError(403, "Passkey challenge expired. Try again.");
    }
    let count: number;
    try {
      count = verifyAssertion({
        clientData,
        authData,
        signature,
        cose: Buffer.from(me.passkey.cose, "base64url"),
        challenge,
        origin: originOf(req),
        rpId: rpIdOf(req),
        prevCount: me.passkey.count,
      });
      await bumpPasskeyCount(me.name, count);
    } catch {
      // 403, not 401: the session is fine, and the client reads 401 as logged out.
      throw new SocialError(403, "Passkey was not accepted.");
    }
    if (!me.keyBox) {
      throw new SocialError(409, "Log in with your password once. After that, the passkey is enough.", { setup: true });
    }
    res.locals.revealPhrase = true;
    res.json({ phrase: openForServer(me.keyBox) });
  }),
);

socialRouter.post(
  "/swap/passkey/options",
  requireAuth,
  loginLimit,
  readJson,
  wrap(async (req, res) => {
    assertSameOrigin(req);
    const me = requireUser(res);
    if (!me.passkey) throw new SocialError(400, "Add a passkey first.");
    const challenge = issue("swap", me.name);
    res.json({ challenge: challenge.toString("base64url"), id: me.passkey.id });
  }),
);

/**
 * Swap from the account's own wallet. The server quotes, signs and sends; see
 * swap.ts for what a caller can and cannot choose.
 *
 * Every trade carries a passkey assertion against a /swap/passkey/options
 * challenge, as every send does: a session cookie on its own trades nothing.
 * Without one the answer is 403 with `stepUp`.
 */
socialRouter.post(
  "/swap",
  requireAuth,
  payLimit,
  readJson,
  wrap(async (req, res) => {
    assertSameOrigin(req);
    const me = requireUser(res);
    const input = typeof req.body?.inputMint === "string" ? req.body.inputMint : "";
    const output = typeof req.body?.outputMint === "string" ? req.body.outputMint : "";
    const amount = typeof req.body?.amount === "string" ? req.body.amount : "";
    const slippageBps = Number(req.body?.slippageBps ?? 100);
    // The output the person reviewed. The server re-quotes, and refuses to
    // trade below this less the slippage rather than at whatever it finds.
    const quotedOut = typeof req.body?.quotedOut === "string" ? req.body.quotedOut : "";
    if (!solanaPubkey(input) || !solanaPubkey(output) || input === output) {
      throw new SocialError(400, "Pick two different tokens.");
    }
    if (!/^\d{1,20}$/.test(amount) || BigInt(amount) <= 0n) throw new SocialError(400, "Enter an amount.");
    if (!/^\d{1,30}$/.test(quotedOut) || BigInt(quotedOut) <= 0n) throw new SocialError(400, "Review the trade first.");
    if (!Number.isInteger(slippageBps) || slippageBps < 1 || slippageBps > MAX_SLIPPAGE_BPS) {
      throw new SocialError(400, "Slippage is out of range.");
    }
    if (!me.keyBox) {
      throw new SocialError(409, "Log in with your password once to trade from this account.", { setup: true });
    }
    if (req.body?.challenge == null) {
      throw new SocialError(403, "Confirm this trade with your passkey.", { stepUp: true, passkey: !!me.passkey });
    }
    await assertPasskey(req, me, "swap");
    res.json(await swapFor(me.address, openForServer(me.keyBox), {
        input,
        output,
        amount,
        slippageBps,
        quotedOut: BigInt(quotedOut),
      }),);
  }),
);

socialRouter.post(
  "/send/passkey/options",
  requireAuth,
  loginLimit,
  readJson,
  wrap(async (req, res) => {
    assertSameOrigin(req);
    const me = requireUser(res);
    if (!me.passkey) throw new SocialError(400, "Add a passkey first.");
    const challenge = issue("send", me.name);
    res.json({ challenge: challenge.toString("base64url"), id: me.passkey.id });
  }),
);

/** A line of a post as a push shows it: one line, a phone's width or so. */
function clip(text: string, max = 140): string {
  const line = text.replace(/\s+/g, " ").trim();
  return line.length > max ? `${line.slice(0, max - 1)}…` : line;
}

/** "2.5 SOL", "1,000 $UTCC": an amount in a token's own units, for a push. */
async function sentText(mint: string, amount: bigint): Promise<string> {
  const rec = tokenByMint(mint);
  const symbol = mint === UTCC_MINT ? "$UTCC" : mint === SOL_MINT ? "SOL" : rec?.symbol || "tokens";
  let decimals = mint === SOL_MINT ? 9 : rec?.decimals;
  if (decimals == null) decimals = await mintInfo(solanaPubkey(mint)!).then((i) => i.decimals, () => -1);
  if (decimals < 0) return symbol === "tokens" ? "tokens" : symbol;
  const whole = Number(amount) / 10 ** decimals;
  return `${whole.toLocaleString("en-US", { maximumFractionDigits: Math.min(decimals, 6) })} ${symbol}`;
}

/**
 * Send SOL or an SPL token from the account's own wallet.
 *
 * Every send carries a passkey assertion against a /send/passkey/options
 * challenge, whatever it is worth: a session cookie on its own moves nothing,
 * and neither does a password a phishing page could have asked for. Without
 * one the answer is 403 with `stepUp`, and `passkey` says whether the account
 * has one to confirm with or has to add one first.
 */
socialRouter.post(
  "/send",
  requireAuth,
  payLimit,
  readJson,
  wrap(async (req, res) => {
    assertSameOrigin(req);
    const me = requireUser(res);
    const to = solanaPubkey(typeof req.body?.to === "string" ? req.body.to : "");
    const mint = typeof req.body?.mint === "string" ? req.body.mint : "";
    const amount = typeof req.body?.amount === "string" ? req.body.amount : "";
    if (!to) throw new SocialError(400, "That isn't a Solana address.");
    if (to.equals(solanaPubkey(me.address)!)) throw new SocialError(400, "That is this wallet's own address.");
    if (!solanaPubkey(mint)) throw new SocialError(400, "Pick a token to send.");
    if (!/^\d{1,20}$/.test(amount) || BigInt(amount) <= 0n || BigInt(amount) >= 2n ** 64n) {
      throw new SocialError(400, "Enter an amount.");
    }
    if (!me.keyBox) {
      throw new SocialError(409, "Log in with your password once to send from this account.", { setup: true });
    }
    if (await automatedAddress(req.body.to)) throw new SocialError(400, "That is an automated account: it can't be paid.");
    if (req.body?.challenge == null) {
      throw new SocialError(
        403,
        me.passkey ? "Confirm this send with your passkey." : "Add a passkey to send from this account.",
        { stepUp: true, passkey: !!me.passkey },
      );
    }
    await assertPasskey(req, me, "send");
    const sent = await sendFor(me.address, openForServer(me.keyBox), { to, mint, amount: BigInt(amount) });
    // $UTCC to another account is a payment between people: it goes in their chat.
    // The coins have moved by now, so a chat that cannot be written to only says so.
    // To another account's wallet, any token: their Wallet alerts hear of it.
    const toName = await namesOf([req.body.to]).then((m) => [...m.values()][0], () => undefined);
    if (mint === UTCC_MINT && toName && toName !== me.name) {
      try {
        await postPayment(me.name, toName, { amount, sig: sent.signature }, Date.now());
      } catch (err) {
        console.error("[social] payment message:", err);
      }
    }
    res.json(sent);
    if (toName && toName !== me.name) {
      void sentText(mint, BigInt(amount)).then((what) =>
        pushTo(toName, "wallet", {
          title: `${me.name} sent you ${what}`,
          body: "It is in your wallet now.",
          url: "/wallet",
          tag: `recv-${sent.signature}`,
        }),
      ).catch(() => {});
    }
  }),
);

socialRouter.post(
  "/passkey/replace/options",
  requireAuth,
  loginLimit,
  readJson,
  wrap(async (req, res) => {
    assertSameOrigin(req);
    const me = requireUser(res);
    if (!me.passkey) throw new SocialError(400, "Add a passkey first.");
    const challenge = issue("replace", me.name);
    res.json({ challenge: challenge.toString("base64url"), id: me.passkey.id });
  }),
);

/**
 * A wrong password while signed in is 403, not 401: the session is fine, and
 * the client reads 401 as "you are logged out".
 *
 * The first passkey asks for the password, unless sign-up, login or recovery
 * just checked it and handed out the challenge (passkeySetup). A passkey signs
 * in without one, so letting a session alone enroll it would turn a stolen
 * cookie into an account that stays stolen. A passkey in place of one already
 * there asks for that one, by an assertion against a /passkey/replace/options
 * challenge, and not the password: otherwise a cookie and a phished password
 * would swap in a key of their own and send with it. The challenge for the new
 * one is then a `renew`, which only this route issues, so no `add` handed out
 * before the account had a passkey can replace it later. A lost passkey is
 * what recovery is for; it clears the passkey, and the password adds a new one.
 */
socialRouter.post(
  "/passkey/options",
  requireAuth,
  passwordLimit,
  readJson,
  wrap(async (req, res) => {
    assertSameOrigin(req);
    const me = requireUser(res);
    if (me.passkey) {
      if (req.body?.challenge == null) {
        throw new SocialError(403, "Confirm with your current passkey to replace it.", { stepUp: true, passkey: true });
      }
      await assertPasskey(req, me, "replace");
    } else {
      const password = typeof req.body?.password === "string" ? req.body.password : "";
      if (!(await passwordMatches(me, password))) throw new SocialError(403, "Wrong password.");
    }
    const challenge = issue(me.passkey ? "renew" : "add", me.name);
    res.json({ challenge: challenge.toString("base64url"), uid: me.uid });
  }),
);

socialRouter.post(
  "/passkey",
  requireAuth,
  writeLimit,
  readJson,
  wrap(async (req, res) => {
    assertSameOrigin(req);
    const me = requireUser(res);
    const id = typeof req.body?.id === "string" ? req.body.id : "";
    const clientData = b64(req.body?.clientData);
    const attestation = b64(req.body?.attestation);
    const challenge = b64(req.body?.challenge);
    if (!id || !clientData || !attestation || !challenge) {
      throw new SocialError(400, "Passkey was not completed.");
    }
    if (!take(challenge, me.passkey ? "renew" : "add", me.name)) {
      throw new SocialError(401, "Passkey challenge expired. Try again.");
    }
    let registered;
    try {
      registered = verifyRegistration({
        clientData,
        attestation,
        id,
        challenge,
        origin: originOf(req),
        rpId: rpIdOf(req),
      });
    } catch {
      throw new SocialError(400, "Passkey was not accepted.");
    }
    await setPasskey(me.name, registered);
    res.json({ me: await savedMe(me.name) });
  }),
);

/**
 * A passkey assertion against a challenge this account was issued. 403, not
 * 401, on failure: the session is fine, and the client reads 401 as logged out.
 */
async function assertPasskey(req: Request, me: User, kind: Challenge["kind"]): Promise<void> {
  if (!me.passkey) throw new SocialError(400, "Add a passkey first.");
  const clientData = b64(req.body?.clientData);
  const authData = b64(req.body?.authenticatorData);
  const signature = b64(req.body?.signature);
  const challenge = b64(req.body?.challenge);
  if (!clientData || !authData || !signature || !challenge) {
    throw new SocialError(400, "Passkey was not completed.");
  }
  if (!take(challenge, kind, me.name)) throw new SocialError(403, "Passkey challenge expired. Try again.");
  try {
    const count = verifyAssertion({
      clientData,
      authData,
      signature,
      cose: Buffer.from(me.passkey.cose, "base64url"),
      challenge,
      origin: originOf(req),
      rpId: rpIdOf(req),
      prevCount: me.passkey.count,
    });
    await bumpPasskeyCount(me.name, count);
  } catch {
    throw new SocialError(403, "Passkey was not accepted.");
  }
}

/**
 * Messenger.
 *
 * End to end: each account has an ECDH P-256 key made in the browser. Its
 * private half is sealed there under a key the passkey derives (WebAuthn PRF)
 * and only that box reaches us. Two people's keys agree on a conversation key
 * that never leaves either device, so every message and photo here is
 * ciphertext. Publishing a key takes a passkey assertion, so a stolen session
 * cannot swap in a key of its own and read what is sent afterwards.
 */

function sealed(input: unknown, min: number, max: number): string | null {
  const raw = b64(input);
  return raw && raw.length >= min && raw.length <= max ? raw.toString("base64url") : null;
}

/** An uncompressed P-256 point that is actually on the curve. */
function chatPub(input: unknown): string | null {
  const raw = b64(input);
  if (!raw || raw.length !== 65 || raw[0] !== 4) return null;
  try {
    createPublicKey({
      key: {
        kty: "EC",
        crv: "P-256",
        x: raw.subarray(1, 33).toString("base64url"),
        y: raw.subarray(33).toString("base64url"),
      },
      format: "jwk",
    });
  } catch {
    return null;
  }
  return raw.toString("base64url");
}

function version(input: unknown): number | null {
  return Number.isSafeInteger(input) && (input as number) > 0 ? (input as number) : null;
}

/** The other person in a conversation: a real account that is not you. */
async function peerOf(me: User, raw: unknown): Promise<User> {
  const name = username(raw);
  if (name === me.name) throw new SocialError(400, "You can't message yourself.");
  const peer = name ? await getUser(name) : null;
  if (!peer) throw new SocialError(404, "No such person.");
  return peer;
}

/** `cred` is the passkey the box must be opened with; the key is null until Messenger is turned on. */
socialRouter.get(
  "/ck",
  requireAuth,
  readLimit,
  wrap(async (_req, res) => {
    const me = requireUser(res);
    const key = await chatKey(me.name);
    // An automated account's key is the server's (db.ts ensureServerChatKey): its box is not sent, /ck/server opens it.
    if (key?.cred === "server") res.json({ cred: null, server: true, key: { v: key.v, pub: key.pub, cred: "server", iv: "", ct: "" } });
    else res.json({ cred: me.passkey?.id ?? null, key });
  }),
);

/**
 * An automated account's Messenger key, opened, for an admin running it: the
 * account is the session, and an admin (SHOP_ADMINS) is signed in beside it
 * in this browser (apps/routes.ts /apps/cow/profile/manage put them there).
 */
socialRouter.get(
  "/ck/server",
  requireAuth,
  secretLimit,
  wrap(async (req, res) => {
    const me = requireUser(res);
    if (!me.automated || !(await adminBeside(req))) throw new SocialError(403, "Only an admin can open this inbox.");
    const key = await chatKey(me.name);
    if (!key || key.cred !== "server") throw new SocialError(404, "No inbox key.");
    res.setHeader("Cache-Control", "no-store");
    res.json({ v: key.v, pkcs8: openForServer(JSON.parse(key.ct)) });
  }),
);

/** Whether an admin, still signed in (their epoch current), is held in this browser beside the active account. */
async function adminBeside(req: Request): Promise<boolean> {
  const admins = shopAdmins();
  return (await liveHeld(req)).live.some(({ user }) => admins.has(user.name));
}

socialRouter.post(
  "/ck/options",
  requireAuth,
  loginLimit,
  readJson,
  wrap(async (req, res) => {
    assertSameOrigin(req);
    const me = requireUser(res);
    if (!me.passkey) throw new SocialError(400, "Add a passkey first.");
    const challenge = issue("chat", me.name);
    res.json({ challenge: challenge.toString("base64url"), id: me.passkey.id });
  }),
);

socialRouter.post(
  "/ck",
  requireAuth,
  secretLimit,
  readJson,
  wrap(async (req, res) => {
    assertSameOrigin(req);
    const me = requireUser(res);
    const pub = chatPub(req.body?.pub);
    const iv = sealed(req.body?.iv, 12, 12);
    const ct = sealed(req.body?.ct, 32, 512); 
    if (!pub || !iv || !ct) throw new SocialError(400, "Malformed key.");
    await assertPasskey(req, me, "chat");
    const v = await addChatKey(me.name, { pub, cred: me.passkey!.id, iv, ct }, Date.now());
    res.json({ v });
  }),
);

function chatCursor(req: Request, key: "before" | "after"): { at: number; id: string } | null {
  const at = req.query[key];
  const id = req.query.id;
  if (at == null || at === "") return null;
  const n = typeof at === "string" ? Number(at) : NaN;
  if (!Number.isSafeInteger(n) || n < 0 || typeof id !== "string" || !PAGE_ID.test(id)) {
    throw new SocialError(400, "Bad page.");
  }
  return { at: n, id };
}

socialRouter.get(
  "/c",
  requireAuth,
  readLimit,
  wrap(async (req, res) => {
    const me = requireUser(res);
    const after = typeof req.query.after === "string" ? Number(req.query.after) : null;
    let before: { at: number; peer: string } | null = null;
    if (typeof req.query.before === "string") {
      const at = Number(req.query.before);
      const peer = username(req.query.peer);
      if (!Number.isSafeInteger(at) || at < 0 || !peer) throw new SocialError(400, "Bad page.");
      before = { at, peer };
    }
    if (after != null && (!Number.isSafeInteger(after) || after < 0)) throw new SocialError(400, "Bad page.");
    const { chats, next } = await chatList(me.name, { before, after });
    res.json({ me: await publicMe(me), chats, next });
  }),
);

/** Newest page with no cursor, which also brings the other person's public keys. */
socialRouter.get(
  "/c/:name",
  requireAuth,
  readLimit,
  wrap(async (req, res) => {
    const me = requireUser(res);
    const peer = await peerOf(me, req.params.name);
    const before = chatCursor(req, "before");
    const after = chatCursor(req, "after");
    const { messages, next } = await thread(me.name, peer.name, { before, after });
    const first = !before && !after;
    res.json({
      me: await publicMe(me),
      // Their address for the composer's Pay, as their profile publishes it.
      peer: first
        ? { name: peer.name, avatarRev: peer.avatarRev, mark: markOf(peer), address: peer.address, keys: await chatKeys(peer.name) }
        : undefined,
      messages,
      next,
    });
  }),
);

const chatRaw = express.raw({
  type: "application/octet-stream",
  limit: 4 * (CHAT_PHOTO_BYTES + 4) + CHAT_AUDIO_BYTES + 4 + 8 * 1024,
});

/**
 * Two bytes of header length, the header as JSON ({kf, kt, iv, ct, memo?}),
 * one byte of photo count, then each sealed photo as a four-byte length and
 * its bytes. The same shape as a post, with the text replaced by its
 * ciphertext. A voice memo is an optional tail, as on a post: a four-byte
 * length and the sealed recording, whose length and shape are the header's
 * `memo`.
 */
function readPackedMessage(buf: Buffer): { head: Record<string, unknown>; photos: Buffer[]; audio: Buffer | null } {
  if (buf.length < 3) throw new SocialError(400, "Malformed request.");
  const headLen = buf.readUInt16BE(0);
  if (headLen > 6 * 1024 || 2 + headLen >= buf.length) throw new SocialError(400, "Malformed request.");
  let head: unknown;
  try {
    head = JSON.parse(buf.subarray(2, 2 + headLen).toString("utf8"));
  } catch {
    throw new SocialError(400, "Malformed request.");
  }
  if (!head || typeof head !== "object") throw new SocialError(400, "Malformed request.");
  let at = 2 + headLen;
  const count = buf[at++];
  if (count > MAX_PHOTOS) throw new SocialError(400, "Four photos at most.");
  const photos: Buffer[] = [];
  for (let i = 0; i < count; i++) {
    if (at + 4 > buf.length) throw new SocialError(400, "Malformed request.");
    const len = buf.readUInt32BE(at);
    at += 4;
    if (len <= 28 || len > CHAT_PHOTO_BYTES) throw new SocialError(400, "Each photo must be 48KB or smaller.");
    if (at + len > buf.length) throw new SocialError(400, "Malformed request.");
    photos.push(buf.subarray(at, at + len));
    at += len;
  }
  let audio: Buffer | null = null;
  if (at < buf.length) {
    if (at + 4 > buf.length) throw new SocialError(400, "Malformed request.");
    const len = buf.readUInt32BE(at);
    at += 4;
    if (len <= 28 || len > CHAT_AUDIO_BYTES) throw new SocialError(400, "Voice memo is too large.");
    if (at + len > buf.length) throw new SocialError(400, "Malformed request.");
    audio = buf.subarray(at, at + len);
    at += len;
  }
  if (at !== buf.length) throw new SocialError(400, "Malformed request.");
  return { head: head as Record<string, unknown>, photos, audio };
}

socialRouter.post(
  "/c/:name",
  requireAuth,
  writeLimit,
  (req, res, next) => {
    chatRaw(req, res, (err?: unknown) => {
      if (err) {
        res.status(413).json({ error: "Photos or voice memo too large." });
        return;
      }
      next();
    });
  },
  wrap(async (req, res) => {
    assertSameOrigin(req);
    const me = requireUser(res);
    if (!Buffer.isBuffer(req.body)) throw new SocialError(400, "Malformed request.");
    const { head, photos, audio } = readPackedMessage(req.body);
    const kf = version(head.kf);
    const kt = version(head.kt);
    const iv = sealed(head.iv, 12, 12);
    // A GCM tag alone is sixteen bytes: an empty text, allowed only under a photo or a memo.
    const ct = sealed(head.ct, 16, CHAT_CT_BYTES);
    // The memo's box and its recording come together or not at all.
    const memo = head.memo === undefined ? "" : sealed(head.memo, 29, CHAT_MEMO_BYTES);
    if (!kf || !kt || !iv || !ct || memo === null || !memo !== !audio) throw new SocialError(400, "Malformed request.");
    if (Buffer.from(ct, "base64url").length === 16 && !photos.length && !audio) {
      throw new SocialError(400, "Write something.");
    }
    const peer = await peerOf(me, req.params.name);
    const sent = await sendMessage(me.name, peer.name, { kf, kt, iv, ct, memo }, photos, audio, Date.now());
    if ("stale" in sent) {
      throw new SocialError(409, "A key changed. Try again.", { stale: true });
    }
    res.json({ message: sent });
    // To an automated account, its support inbox: every admin hears of it.
    if (peer.automated && !me.automated) {
      for (const admin of shopAdmins()) {
        if (admin === me.name) continue;
        void notify(admin, {
          app: "cow",
          title: `Support: @${me.name} wrote to @${peer.name}`,
          body: "Open the inbox from the Cow Trader page.",
          url: `/cow?support=${me.name}`,
        }).catch((err: unknown) => console.warn("[social] support alert:", (err as Error)?.message ?? err));
      }
    }
    // Sealed: the push can only say what kind of message it is, never what it says.
    void pushTo(peer.name, "social", {
      title: me.name,
      body: audio ? "Sent you a voice memo." : photos.length ? "Sent you a photo." : "Sent you a message.",
      url: `/social/c/${me.name}`,
      tag: `chat-${me.name}`,
    });
  }),
);

/** A sealed photo, for the two people in its conversation. It never changes, so it is cached. */
socialRouter.get(
  "/cp/:id/:n",
  requireAuth,
  readLimit,
  wrap(async (req, res) => {
    const me = requireUser(res);
    const n = /^[0-3]$/.test(req.params.n) ? Number(req.params.n) : -1;
    const id = PAGE_ID.test(req.params.id) ? req.params.id : "";
    const file = id && n >= 0 && n < (await chatPhotoCount(id, me.name)) ? chatPhotoFile(id, n) : null;
    if (!file) throw new SocialError(404, "Not found.");
    res.setHeader("Cache-Control", "private, max-age=31536000, immutable");
    res.type("application/octet-stream").sendFile(file);
  }),
);

/** A sealed voice memo, the same way. The page fetches it whole and opens it, so no Range is asked for. */
socialRouter.get(
  "/ca/:id",
  requireAuth,
  readLimit,
  wrap(async (req, res) => {
    const me = requireUser(res);
    const id = PAGE_ID.test(req.params.id) ? req.params.id : "";
    const file = id && (await chatHasAudio(id, me.name)) ? chatAudioFile(id) : null;
    if (!file) throw new SocialError(404, "Not found.");
    res.setHeader("Cache-Control", "private, max-age=31536000, immutable");
    res.type("application/octet-stream").sendFile(file);
  }),
);

const avatarRaw = express.raw({
  type: ["image/jpeg", "application/octet-stream"],
  limit: SOCIAL_BYTES + TINY_BYTES + 8,
});

/**
 * Two JPEGs in one body: 4-byte lengths, then the timeline copy, then the
 * profile copy. A lone JPEG is still accepted so an older upload keeps working.
 */
function readAvatarBody(buf: Buffer): { full: Buffer; tiny: Buffer | null } {
  if (buf.length >= 8) {
    const tinyLen = buf.readUInt32BE(0);
    const fullLen = buf.readUInt32BE(4);
    if (tinyLen > 0 && fullLen > 0 && buf.length === 8 + tinyLen + fullLen) {
      return { tiny: buf.subarray(8, 8 + tinyLen), full: buf.subarray(8 + tinyLen) };
    }
  }
  return { full: buf, tiny: null };
}

function checkPhoto(bytes: Buffer, max: number, maxW: number | null, tooBig: string): void {
  if (bytes.length < 1) throw new SocialError(400, "Photo must be a JPEG.");
  if (bytes.length > max) throw new SocialError(413, tooBig);
  const size = jpegSize(bytes);
  if (!size) throw new SocialError(400, "Photo must be a JPEG.");
  // Width may equal height. Wider than tall is the case the rule excludes,
  // and we do not crop: cropping would be a different picture.
  if (size.w > size.h) throw new SocialError(400, "Use a square or portrait photo.");
  if (maxW !== null && size.w > maxW) throw new SocialError(400, "Timeline photo is too wide.");
}

socialRouter.post(
  "/avatar",
  requireAuth,
  writeLimit,
  (req, res, next) => {
    avatarRaw(req, res, (err?: unknown) => {
      if (err) {
        res.status(413).json({ error: "Photo must be 14KB or smaller." });
        return;
      }
      next();
    });
  },
  wrap(async (req, res) => {
    assertSameOrigin(req);
    const me = requireUser(res);
    const bytes = req.body;
    if (!Buffer.isBuffer(bytes) || bytes.length < 1) {
      throw new SocialError(400, "Photo must be a JPEG.");
    }
    const parts = readAvatarBody(bytes);
    checkPhoto(parts.full, SOCIAL_BYTES, null, "Photo must be 14KB or smaller.");
    if (parts.tiny) checkPhoto(parts.tiny, TINY_BYTES, TINY_W, "Timeline photo is too big.");
    const rev = await bumpAvatar(me.name);
    writeAvatar(me.name, parts.full, parts.tiny ?? undefined);
    res.json({ avatarRev: rev, me: await savedMe(me.name) });
  }),
);

/** Whether the photo on file is someone's own, not the one drawn at sign-up. */
async function ownPhoto(name: string): Promise<boolean> {
  const file = avatarFile(name);
  if (!file) return false;
  return !readFileSync(file).equals((await drawAvatar(name)).full);
}

/** For Edit profile, which offers the drawn picture back only over a photo of one's own. */
socialRouter.get(
  "/avatar",
  requireAuth,
  readLimit,
  wrap(async (_req, res) => {
    const me = requireUser(res);
    res.setHeader("Cache-Control", "no-store");
    res.json({ own: await ownPhoto(me.name) });
  }),
);

/** The picture the account started with, drawn again from its name, in place of an upload. */
socialRouter.delete(
  "/avatar",
  requireAuth,
  writeLimit,
  wrap(async (req, res) => {
    assertSameOrigin(req);
    const me = requireUser(res);
    if (await ownPhoto(me.name)) {
      const pic = await drawAvatar(me.name);
      const rev = await bumpAvatar(me.name);
      writeAvatar(me.name, pic.full, pic.tiny);
      res.json({ avatarRev: rev, me: await savedMe(me.name) });
      return;
    }
    res.json({ avatarRev: me.avatarRev, me: await savedMe(me.name) });
  }),
);

export function sendPostPhoto(req: Request, res: Response): void {
  const n = typeof req.params.n === "string" && /^[0-3]$/.test(req.params.n) ? Number(req.params.n) : -1;
  const file = n >= 0 ? postPhotoFile(req.params.id, n, req.query.m === "1") : null;
  if (!file) {
    res.status(404).type("text").send("Not found.");
    return;
  }
  res.setHeader("Cache-Control", "public, max-age=86400");
  res.type("jpeg").sendFile(file);
}

/**
 * A post's voice memo. Never rewritten, so it is cached like a photo; sendFile
 * answers Range requests, which Safari will not play a file without.
 */
export function sendPostAudio(req: Request, res: Response): void {
  const found = postAudioFile(req.params.id);
  if (!found) {
    res.status(404).type("text").send("Not found.");
    return;
  }
  res.setHeader("Cache-Control", "public, max-age=86400");
  res.type(found.type).sendFile(found.file);
}

export function sendAvatar(req: Request, res: Response): void {
  const name = username(req.params.name);
  const file = name ? avatarFile(name, req.path.startsWith("/social/t/")) : null;
  if (!file) {
    res.status(404).type("text").send("Not found.");
    return;
  }
  res.setHeader("Cache-Control", "public, max-age=86400");
  res.type("jpeg").sendFile(file);
}

const adRaw = express.raw({ type: "application/octet-stream", limit: 2 + 8192 + 8 + PHOTO_BYTES + PHOTO_SMALL_BYTES });

/**
 * An ad: two bytes of length and the ad as JSON, then optionally a new
 * banner as a post photo is sent, a four-byte length for the phone copy and
 * for the desktop copy, then the two JPEGs.
 */
function readPackedAd(buf: Buffer): { json: Record<string, unknown>; banner: { full: Buffer; small: Buffer } | null } {
  if (buf.length < 2) throw new SocialError(400, "Malformed request.");
  const len = buf.readUInt16BE(0);
  if (len > 8192 || 2 + len > buf.length) throw new SocialError(400, "Malformed request.");
  let json: unknown;
  try {
    json = JSON.parse(buf.toString("utf8", 2, 2 + len));
  } catch {
    throw new SocialError(400, "Malformed request.");
  }
  if (!json || typeof json !== "object" || Array.isArray(json)) throw new SocialError(400, "Malformed request.");
  let at = 2 + len;
  if (at === buf.length) return { json: json as Record<string, unknown>, banner: null };
  if (at + 8 > buf.length) throw new SocialError(400, "Malformed request.");
  const smallLen = buf.readUInt32BE(at);
  const fullLen = buf.readUInt32BE(at + 4);
  at += 8;
  if (!smallLen || !fullLen || at + smallLen + fullLen !== buf.length) throw new SocialError(400, "Malformed request.");
  return {
    json: json as Record<string, unknown>,
    banner: { small: buf.subarray(at, at + smallLen), full: buf.subarray(at + smallLen) },
  };
}

function checkBanner(bytes: Buffer, max: number, width: number): void {
  const size = jpegSize(bytes);
  if (!size) throw new SocialError(400, "The banner must be a JPEG.");
  if (bytes.length > max || size.w > width || Math.abs(size.w / size.h - 3) > 0.05) {
    throw new SocialError(400, "The banner must be 3:1 and 48KB or smaller.");
  }
}

/** Every field of an ad through its validator; anything else is refused. */
function readAd(json: Record<string, unknown>): {
  creative: AdCreative;
  keywords: string[];
  plan: AdPlan;
  banner: boolean;
} {
  const line = (name: string, label: string, max: number) => {
    const text = adText(json[name], max);
    if (!text.ok) throw new SocialError(400, `${label}: ${text.error}`);
    return text.text;
  };
  const cta = line("cta", "Call to action", AD_CTA);
  const title = line("title", "Title", AD_TITLE);
  const body = line("body", "Description", AD_BODY);
  const url = adUrl(json.url);
  if (!url) throw new SocialError(400, "Link: use a full https:// address.");
  const devices = AD_DEVICES.find((d) => d === json.devices);
  if (!devices) throw new SocialError(400, "Pick where the ad runs.");
  const bid = json.bid;
  if (typeof bid !== "number" || !Number.isInteger(bid) || bid < AD_MIN_BID || bid > AD_MAX_BID) {
    throw new SocialError(400, `Bid ${AD_MIN_BID}¢ to ${AD_MAX_BID}¢ an impression.`);
  }
  const list = Array.isArray(json.keywords) ? json.keywords : [];
  if (!list.length) throw new SocialError(400, "Add a keyword.");
  if (list.length > AD_KEYWORDS) throw new SocialError(400, `Up to ${AD_KEYWORDS} keywords.`);
  const keywords: string[] = [];
  const plan: AdPlan = [];
  for (const item of list) {
    const keyword = adKeyword(item?.keyword);
    if (!keyword) throw new SocialError(400, `Keywords are letters and numbers, up to ${AD_KEYWORD} characters.`);
    if (keywords.includes(keyword)) throw new SocialError(400, `“${keyword}” is in the list twice.`);
    keywords.push(keyword);
    const add = item?.add;
    if (typeof add !== "number" || !Number.isInteger(add) || add < 0 || add % 100 || add > AD_MAX_BUDGET) {
      throw new SocialError(400, "Budgets are whole dollars.");
    }
    if (add) plan.push({ keyword, cents: add });
  }
  return { creative: { cta, title, body, url, devices, bid }, keywords, plan, banner: json.banner === true };
}

/**
 * An order as checkout and its receipt show it: what it asks for, the Solana
 * Pay requests that ask for it while it is open, and the transfer that paid it.
 */
function orderView(order: AdOrder) {
  const open = order.paidAt == null && Date.now() - order.at < ORDER_OPEN_MS;
  return {
    id: order.id,
    ad: order.ad,
    title: order.title,
    memo: order.memo,
    reference: order.reference,
    to: order.payTo,
    cents: order.cents,
    usdc: order.usdc,
    lamports: order.lamports,
    at: order.at,
    status: order.paidAt != null ? "paid" : open ? "open" : "expired",
    urls: open ? { usdc: payUrl(order, "usdc"), sol: order.lamports ? payUrl(order, "sol") : null } : null,
    paidAt: order.paidAt,
    signature: order.signature,
    fund: order.fund,
    received: order.received,
    payer: order.payer,
    matched: order.matched,
  };
}

/** Your paid ads, newest first, how many checkouts you have made, and whether checkout can take money. */
socialRouter.get(
  "/ads",
  requireAuth,
  readLimit,
  wrap(async (_req, res) => {
    const me = requireUser(res);
    const [ads, receipts] = await Promise.all([adsBy(me.name), receiptCount(me.name)]);
    res.json({ me: await publicMe(me), ads, receipts, payable: adsPayable() });
  }),
);

/** Every checkout of your ads, paid or not, newest first. */
socialRouter.get(
  "/ads/receipts",
  requireAuth,
  readLimit,
  wrap(async (_req, res) => {
    const me = requireUser(res);
    res.json({ me: await publicMe(me), receipts: (await receiptsOf(me.name)).map(orderView) });
  }),
);

/** The checkout dialog asks until the background check has seen the transfer. */
socialRouter.get(
  "/ads/order/:id",
  requireAuth,
  readLimit,
  wrap(async (req, res) => {
    const me = requireUser(res);
    const order = PAGE_ID.test(req.params.id) ? await orderOf(req.params.id, me.name) : null;
    if (!order) throw new SocialError(404, "No such order.");
    res.json({ ad: order.ad, paid: order.paidAt != null, open: order.paidAt == null && Date.now() - order.at < ORDER_OPEN_MS });
  }),
);

socialRouter.get(
  "/ads/:id",
  requireAuth,
  readLimit,
  wrap(async (req, res) => {
    const me = requireUser(res);
    const ad = PAGE_ID.test(req.params.id) ? await getAd(req.params.id) : null;
    if (!ad || ad.owner !== me.name || ad.status !== "active") throw new SocialError(404, "No such ad.");
    res.json({ me: await publicMe(me), ad, payable: adsPayable() });
  }),
);

function readAdBody(req: Request, res: Response, next: NextFunction) {
  adRaw(req, res, (err?: unknown) => {
    if (err) {
      res.status(413).json({ error: "The banner must be 48KB or smaller." });
      return;
    }
    next();
  });
}

/**
 * Save an ad, new (`id` null) or one of yours. What it adds to keywords'
 * budgets comes back as an order to pay; words, banner, bid and devices take
 * effect at once on a running ad.
 */
async function saveFrom(req: Request, res: Response, id: string | null): Promise<void> {
  assertSameOrigin(req);
  const me = requireUser(res);
  if (!Buffer.isBuffer(req.body)) throw new SocialError(400, "Malformed request.");
  const packed = readPackedAd(req.body);
  const input = readAd(packed.json);
  if (packed.banner) {
    checkBanner(packed.banner.small, PHOTO_SMALL_BYTES, BANNER_SMALL_W);
    checkBanner(packed.banner.full, PHOTO_BYTES, BANNER_W);
  }
  if (input.plan.length && !adsPayable()) throw new SocialError(503, "Ads can’t be paid for right now.");
  const cents = input.plan.reduce((sum, item) => sum + item.cents, 0);
  const pay = cents ? { to: TREASURY_WALLET, ...orderAmounts(cents, await openSince(Date.now() - ORDER_OPEN_MS)) } : null;
  const { ad, order } = await saveAd({
    id,
    owner: me.name,
    creative: input.creative,
    keywords: input.keywords,
    plan: input.plan,
    minimum: AD_MIN_BUDGET,
    banner: packed.banner ?? (input.banner && id ? "keep" : null),
    codes: orderCodes(),
    pay,
    reuse: Date.now() - FRESH_MS,
    at: Date.now(),
  });
  if (ad.status === "active") await reloadAds();
  res.json({ ad, order: order && orderView(order) });
}

socialRouter.post(
  "/ads",
  requireAuth,
  writeLimit,
  readAdBody,
  wrap((req, res) => saveFrom(req, res, null)),
);

socialRouter.post(
  "/ads/:id",
  requireAuth,
  writeLimit,
  readAdBody,
  wrap(async (req, res) => {
    if (!PAGE_ID.test(req.params.id)) throw new SocialError(404, "No such ad.");
    await saveFrom(req, res, req.params.id);
  }),
);

// —— the Shop (src/social/shop.ts) ——

/** Every pack and its price, the ones you own, what you wear, and whether checkout can take money. */
socialRouter.get(
  "/shop",
  requireAuth,
  readLimit,
  wrap(async (_req, res) => {
    const me = requireUser(res);
    res.json({
      me: await publicMe(me),
      packs: PACKS,
      owned: await ownedPacks(me.name),
      badge: me.badge ?? "",
      status: me.status ?? "",
      badgeRev: me.badgeRev ?? 0,
      payable: adsPayable(),
      // May unlock packs for nothing (SHOP_ADMINS).
      admin: shopAdmins().has(me.name),
      // Won at Fruit Slots, or given: each unlocks a pack free, or goes on to someone else.
      prizes: await heldPrizes(me.name),
      // Owned one at a time: statuses bought or given ('st:'), badges won by a place on a board or bought with Shotgun credits ('bd:').
      items: await itemsOf(me.name),
      // Shotgun's banked credits, which buy its badges.
      shotgun: (await shotgunBank(me.name)).credits,
      // Rally's, which buy its badges (and its cars, on its own page).
      rally: (await rallyBank(me.name)).credits,
    });
  }),
);

/** A prize's id, from the path: anything else is no prize of anyone's. */
function prizeId(raw: string): string {
  if (!PAGE_ID.test(raw)) throw new SocialError(404, "No such prize.");
  return raw;
}

/** Unlock a prize you hold: its pack is yours, for nothing. */
socialRouter.post(
  "/shop/prize/:id/unlock",
  requireAuth,
  writeLimit,
  wrap(async (req, res) => {
    assertSameOrigin(req);
    const me = requireUser(res);
    const pack = await unlockPrize(me.name, prizeId(req.params.id), orderCodes().reference, Date.now());
    res.json({ ok: true, pack, owned: await ownedPacks(me.name), prizes: await heldPrizes(me.name) });
  }),
);

/** Give a prize you hold ({to}): theirs to unlock in the Shop. */
socialRouter.post(
  "/shop/prize/:id/give",
  requireAuth,
  writeLimit,
  readJson,
  wrap(async (req, res) => {
    assertSameOrigin(req);
    const me = requireUser(res);
    const id = prizeId(req.params.id);
    const to = username(typeof req.body?.to === "string" ? req.body.to.replace(/^\s*@/, "") : req.body?.to);
    if (!to) throw new SocialError(400, "Usernames are 3–16 letters, numbers, or _.");
    await givePrize(me.name, id, to, Date.now());
    console.log(`[slots] ${me.name} gave a prize to ${to}`);
    res.json({ ok: true, to, prizes: await heldPrizes(me.name) });
  }),
);

/** Who a pack is for: `for` names someone else (a gift); left out, or your own name, it is yours. */
function packFor(body: Record<string, unknown> | undefined, me: User): string {
  if (body?.for === undefined || body.for === "") return me.name;
  const name = username(body.for);
  if (!name) throw new SocialError(400, "Usernames are 3–16 letters, numbers, or _.");
  return name;
}

/**
 * A checkout for one pack, for you or as a gift ({pack, for?}): a Solana Pay
 * request, as an ad's is, which the payment loop credits to whoever it is for.
 */
socialRouter.post(
  "/shop/buy",
  requireAuth,
  writeLimit,
  readJson,
  wrap(async (req, res) => {
    assertSameOrigin(req);
    const me = requireUser(res);
    const pack = req.body?.pack;
    if (!isPack(pack)) throw new SocialError(400, "No such pack.");
    const forName = packFor(req.body, me);
    if (!adsPayable()) throw new SocialError(503, "The Shop can’t take payments right now.");
    const { cents } = PACKS[pack];
    const order = await openShopOrder({
      name: me.name,
      forName,
      pack,
      cents,
      codes: orderCodes(),
      pay: { to: TREASURY_WALLET, ...orderAmounts(cents, await openSince(Date.now() - ORDER_OPEN_MS)) },
      reuse: Date.now() - FRESH_MS,
      at: Date.now(),
    });
    const gift = forName === me.name ? "UtopianGO shop" : "UtopianGO gift";
    res.json({
      order: {
        id: order.id,
        for: order.forName,
        memo: order.memo,
        cents: order.cents,
        usdc: order.usdc,
        lamports: order.lamports,
        urls: {
          usdc: payUrl(order, "usdc", gift),
          sol: order.lamports ? payUrl(order, "sol", gift) : null,
        },
      },
    });
  }),
);

/** An admin's unlock, for themselves or anyone ({pack, for?}): owned at once, for nothing. */
socialRouter.post(
  "/shop/grant",
  requireAuth,
  writeLimit,
  readJson,
  wrap(async (req, res) => {
    assertSameOrigin(req);
    const me = requireUser(res);
    if (!shopAdmins().has(me.name)) throw new SocialError(403, "Only a Shop admin can unlock packs.");
    const pack = req.body?.pack;
    if (!isPack(pack)) throw new SocialError(400, "No such pack.");
    const forName = packFor(req.body, me);
    await grantPack(me.name, forName, pack, orderCodes().reference, Date.now());
    console.log(`[shop] ${me.name} unlocked ${pack} for ${forName}`);
    res.json({ ok: true, for: forName, pack });
  }),
);

/** The checkout dialog asks until the payment loop has seen the transfer. */
socialRouter.get(
  "/shop/order/:id",
  requireAuth,
  readLimit,
  wrap(async (req, res) => {
    const me = requireUser(res);
    const order = PAGE_ID.test(req.params.id) ? await shopOrderOf(req.params.id, me.name) : null;
    if (!order) throw new SocialError(404, "No such order.");
    res.json({ paid: order.paidAt != null, open: order.paidAt == null && Date.now() - order.at < ORDER_OPEN_MS });
  }),
);

/**
 * Wear a badge and a status: {badge?, status?}, each "" for none; a field left
 * out keeps what is worn. The badge "u" is your own picture.
 */
socialRouter.post(
  "/shop/wear",
  requireAuth,
  writeLimit,
  readJson,
  wrap(async (req, res) => {
    assertSameOrigin(req);
    const me = requireUser(res);
    const owned = await ownedPacks(me.name);
    const items = await itemsOf(me.name);
    const badge = req.body?.badge === undefined ? (me.badge ?? "") : badgeFor(req.body.badge, owned, me.badgeRev ?? 0, items);
    const status = req.body?.status === undefined ? (me.status ?? "") : statusFor(req.body.status, owned, items);
    if (badge == null || status == null) throw new SocialError(403, "That isn’t yours to wear yet.");
    await wear(me.name, badge, status);
    res.json({ me: await savedMe(me.name), badge, status });
  }),
);

const badgeRaw = express.raw({ type: "image/png", limit: BADGE_BYTES });

/** Your own badge: a 64px square PNG, for those who bought the pack. One worn already shows the new one. */
socialRouter.post(
  "/shop/badge",
  requireAuth,
  writeLimit,
  (req, res, next) => {
    badgeRaw(req, res, (err?: unknown) => {
      if (err) {
        res.status(413).json({ error: "The badge must be 20KB or smaller." });
        return;
      }
      next();
    });
  },
  wrap(async (req, res) => {
    assertSameOrigin(req);
    const me = requireUser(res);
    if (!(await ownedPacks(me.name)).includes("custom")) throw new SocialError(403, "Buy Your own badge first.");
    if (!Buffer.isBuffer(req.body) || !isBadgePng(req.body)) throw new SocialError(400, "The badge must be a 64×64 PNG.");
    const rev = await bumpBadge(me.name);
    writeBadge(me.name, req.body);
    res.json({ badgeRev: rev, me: await savedMe(me.name) });
  }),
);

/** Someone's own badge. Replaced under a new ?v=, so it caches like a photo. */
export function sendBadge(req: Request, res: Response): void {
  const name = username(req.params.name);
  const file = name ? badgeFile(name) : null;
  if (!file) {
    res.status(404).type("text").send("Not found.");
    return;
  }
  res.setHeader("Cache-Control", "public, max-age=86400");
  res.setHeader("X-Content-Type-Options", "nosniff");
  res.type("png").sendFile(file);
}

/** An ad's banner; ?m=1 is the phone copy. Replaced under a new ?v=, so it caches like a photo. */
export function sendBanner(req: Request, res: Response): void {
  const file = bannerFile(req.params.id, req.query.m === "1");
  if (!file) {
    res.status(404).type("text").send("Not found.");
    return;
  }
  res.setHeader("Cache-Control", "public, max-age=86400");
  res.type("jpeg").sendFile(file);
}

/**
 * Cow Trader and Packages (src/apps): under /api/social/apps, behind the same
 * session, origin check and passkey ceremony as every trade above. Mounted
 * last and handed the helpers, so src/apps never imports this file back.
 */
mountApps(socialRouter, {
  wrap,
  readJson,
  assertSameOrigin,
  issue: (kind: "cow" | "basket", name: string) => issue(kind, name),
  assertPasskey: (req: Request, me: User, kind: "cow" | "basket") => assertPasskey(req, me, kind),
  payLimit,
  readLimit,
  writeLimit,
});
