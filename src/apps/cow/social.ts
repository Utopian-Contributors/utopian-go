import { randomBytes } from "crypto";
import { readFileSync } from "fs";
import path from "path";
import sharp from "sharp";
import { TERMS_VERSION, shopAdmins } from "../../config";
import { newPassword, sealForServer, sealPhrase } from "../../social/auth";
import { AUTOMATED, createBotPost, ensureServerChatKey, getUser, insertUser, markAutomated, sql } from "../../social/db";
import { mnemonicFromEntropy, solanaAddress } from "../../social/keys";
import { writeAvatar } from "../../social/store";
import { paperMarked } from "./engine";
import { type Outcome } from "./signals";

/**
 * Cow Trader's own Social profile: each closed trade goes up as a post of
 * what it earned and the portfolio's value, never the trade itself (that is
 * the paid part), from an account nobody signs up for.
 *
 * The account is an ordinary one (wallet, sealed phrase, picture), made on
 * the first boot with a random password nobody holds. An admin (SHOP_ADMINS)
 * manages it by signing in to it from the Cow Trader page
 * (/apps/cow/profile/manage): it joins their account picker, where they edit
 * its profile, post as it, answer its Messenger inbox, and switch back. The
 * inbox is the support chat: its key is the server's (db.ts
 * ensureServerChatKey), and each message to it alerts every admin.
 *
 * Each signal is posted once (cow_posts), whichever server reads it first.
 */
export const COW_PROFILE = process.env.COW_PROFILE || "cowtrader";

const BIO = "How Cow Trader is doing: its portfolio, and what each trade earned. Copy it at https://utopiango.com/cow";
/** Bios it had before, put right on boot unless an admin wrote another. */
const OLD_BIOS = [
  "Every trade Cow Trader makes, as it makes it. Copy them at utopiango.com/cow",
  "Every trade Cow Trader makes, as it makes it. Copy them at https://utopiango.com/cow",
];

/** A call older than this when the engine reads it is not posted (nor taken): a backfill of the channel must not flood the timeline. */
const POST_FRESH_MS = 10 * 60_000;

let made: Promise<void> | null = null;

/** The profile, made if it is missing. */
export function ensureProfile(): Promise<void> {
  made ??= make().catch((err) => {
    made = null;
    throw err;
  });
  return made;
}

async function make(): Promise<void> {
  await sql(`CREATE TABLE IF NOT EXISTS cow_posts (signal_id bigint PRIMARY KEY, post_id text, at bigint NOT NULL)`);
  if (await getUser(COW_PROFILE)) {
    await markAutomated(COW_PROFILE);
    await ensureServerChatKey(COW_PROFILE, sealForServer);
    await sql("UPDATE users SET bio = $2 WHERE name = $1 AND bio = ANY($3)", [COW_PROFILE, BIO, OLD_BIOS]);
    return;
  }
  const phrase = mnemonicFromEntropy(randomBytes(16));
  const secret = randomBytes(24).toString("base64url");
  const [pass, box] = await Promise.all([newPassword(secret), sealPhrase(phrase, secret)]);
  const now = Date.now();
  const inserted = await insertUser({
    name: COW_PROFILE,
    uid: randomBytes(16).toString("base64url"),
    passSalt: pass.salt,
    passHash: pass.hash,
    phraseSalt: box.salt,
    phraseIv: box.iv,
    phraseTag: box.tag,
    phraseCt: box.ct,
    address: solanaAddress(phrase),
    bio: BIO,
    loc: AUTOMATED,
    avatarRev: 1,
    lastPost: 0,
    passkey: null,
    created: now,
    epoch: 0,
    keyBox: sealForServer(phrase),
    terms: { version: TERMS_VERSION, at: now },
  });
  if (!inserted) return;
  await markAutomated(COW_PROFILE);
  await ensureServerChatKey(COW_PROFILE, sealForServer);
  writeAvatar(COW_PROFILE, ...(await cowPicture()));
  console.log(`[cow] made the @${COW_PROFILE} profile`);
}

/** The cow icon on green, at the profile's 480 px and the timeline's 80. */
async function cowPicture(): Promise<[Buffer, Buffer]> {
  const svg = readFileSync(path.join(__dirname, "..", "..", "..", "client", "ic-cow.svg"));
  const at = async (size: number) => {
    const icon = await sharp(svg, { density: 72 * (size * 0.7) / 32 }).resize(Math.round(size * 0.7)).png().toBuffer();
    return sharp({ create: { width: size, height: size, channels: 3, background: "#2f9e6b" } })
      .composite([{ input: icon, gravity: "center" }])
      .jpeg({ quality: 88, mozjpeg: true })
      .toBuffer();
  };
  return Promise.all([at(480), at(80)]);
}

export function isAdmin(name: string): boolean {
  return shopAdmins().has(name);
}

const dollars = (n: number) => `$${Math.abs(n).toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
const signedUsd = (n: number) => `${n >= 0 ? "+" : "−"}${dollars(n)}`;
const signedPct = (n: number) => `${n >= 0 ? "+" : "−"}${Math.abs(n).toFixed(1)}%`;
const day = (t: number) => new Date(t).toLocaleDateString("en-US", { month: "short", day: "numeric", timeZone: "UTC" });

/**
 * What a close's post says: what the trade earned and where the portfolio
 * stands. Never the market, side or prices: those are the paid part of Cow
 * Trader (engine.ts hasAccess).
 */
export function postText(earned: number, value: number, start: number, since: number): string {
  const before = value - earned;
  const share = before > 0 ? ` (${signedPct((earned / before) * 100)} of the portfolio)` : "";
  return `Closed a trade for ${signedUsd(earned)}${share}. The portfolio is at ${dollars(value)}, ${signedPct((value / start - 1) * 100)} since ${day(since)}.`;
}

/** A close read later than this by the engine is not posted: its portfolio figure would be stale. */
const CLOSE_FRESH_MS = 60 * 60_000;

/**
 * Post signal `id` as the profile, once, when it closes a trade: the trade's
 * earnings on the paper record and the portfolio's value then. Opens and
 * targets are not posted. `fresh` false posts it whatever its age
 * (./posts.ts); the engine passes true.
 */
export async function postSignal(id: number, fresh = true): Promise<string | null> {
  await ensureProfile();
  const [s] = await sql<{ at: number; kind: string; call_id: number | null; body: any }>(
    "SELECT at, kind, call_id, body FROM cow_signals WHERE id = $1",
    [id],
  );
  if (!s || s.kind === "call" || (s.body?.outcome as Outcome | undefined)?.kind !== "closed") return null;
  const at = Number(s.at);
  if (fresh && Date.now() - at > CLOSE_FRESH_MS) return null;
  const { result } = await paperMarked();
  const trade = result.trades.find((t) => t.id === s.call_id);
  // A call from before the record starts, or one without a result, has no dollars on it.
  if (!trade || trade.usd == null) return null;
  // The portfolio at the close: now for a fresh one, else the record's first hour after it.
  const value = fresh ? result.value : (result.series.find((p) => p.at >= at)?.value ?? result.value);
  const text = postText(trade.usd, value, result.start, result.since);
  // Claimed before posting: two servers reading the same signal post it once.
  const claim = await sql("INSERT INTO cow_posts (signal_id, at) VALUES ($1, $2) ON CONFLICT DO NOTHING RETURNING signal_id", [id, Date.now()]);
  if (!claim.length) return null;
  try {
    const post = await createBotPost(COW_PROFILE, text, at, []);
    await sql("UPDATE cow_posts SET post_id = $2 WHERE signal_id = $1", [id, post.id]);
    return post.id;
  } catch (err) {
    await sql("DELETE FROM cow_posts WHERE signal_id = $1", [id]);
    throw err;
  }
}
