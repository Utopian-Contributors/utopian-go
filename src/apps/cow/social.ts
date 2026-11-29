import { randomBytes } from "crypto";
import { readFileSync } from "fs";
import path from "path";
import sharp from "sharp";
import { TERMS_VERSION, shopAdmins } from "../../config";
import { newPassword, sealForServer, sealPhrase } from "../../social/auth";
import { resolveTickers, tickersIn } from "../../social/callouts";
import { AUTOMATED, createBotPost, getUser, insertUser, markAutomated, sql } from "../../social/db";
import { mnemonicFromEntropy, solanaAddress } from "../../social/keys";
import { writeAvatar } from "../../social/store";
import { type Call, type Outcome } from "./signals";

/**
 * Cow Trader's own Social profile: every call it takes and every close goes
 * up as a post, from an account nobody signs up for.
 *
 * The account is an ordinary one (wallet, sealed phrase, picture), made on
 * the first boot with a random password nobody holds. An admin (SHOP_ADMINS)
 * manages it by signing in to it from the Cow Trader page
 * (/apps/cow/profile/manage): it joins their account picker, where they edit
 * its profile, post or delete as it, and switch back.
 *
 * Each signal is posted once (cow_posts), whichever server reads it first.
 */
export const COW_PROFILE = process.env.COW_PROFILE || "cowtrader";

const BIO = "Every trade Cow Trader makes, as it makes it. Copy them at https://utopiango.com/cow";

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
    // The first bio named the page without https://, which a bio does not link: put the linked one in, unless an admin wrote another.
    await sql("UPDATE users SET bio = $2 WHERE name = $1 AND bio = $3", [COW_PROFILE, BIO, BIO.replace("https://", "")]);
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

const price = (n: number) => String(Number(n.toPrecision(5)));
const signed = (n: number) => `${n >= 0 ? "+" : "−"}${Math.abs(n).toFixed(1)}%`;
const HOW: Record<string, string> = {
  tp3: "Last target hit.",
  stopped: "Stopped out.",
  stopped_after_tp: "Stopped out after the first target.",
  breakeven: "Back at entry.",
  timed: "Closed early.",
};

/** What the post says: a call taken, or one closed. Null for a target reached, which is not a trade. */
export function postText(call: Call, outcome: Outcome | null): string | null {
  const side = call.side === "short" ? "short" : "long";
  if (!outcome) return `Opened a ${side} on $${call.symbol} at ${price(call.entry)}, ${call.leverage}x.`;
  if (outcome.kind !== "closed") return null;
  const exit = outcome.exit ?? null;
  const pct = outcome.pct ?? (exit ? (exit / call.entry - 1) * (call.side === "short" ? -1 : 1) * call.leverage * 100 : null);
  const at = exit ? ` at ${price(exit)}` : "";
  const result = pct != null ? `: ${signed(pct)} on margin` : "";
  return `Closed the $${call.symbol} ${side}${at}${result}. ${HOW[outcome.how] ?? ""}`.trim();
}

/**
 * Post signal `id` as the profile, once. `fresh` false posts it whatever its
 * age (./posts.ts); the engine passes true.
 */
export async function postSignal(id: number, fresh = true): Promise<string | null> {
  await ensureProfile();
  const [s] = await sql<{ at: number; kind: string; call_id: number | null; body: any }>(
    "SELECT at, kind, call_id, body FROM cow_signals WHERE id = $1",
    [id],
  );
  if (!s) return null;
  let call: Call;
  let outcome: Outcome | null = null;
  if (s.kind === "call") {
    // A call is posted when it is taken: read late, the engine does not take it either (engine.ts FRESH_MS).
    if (fresh && Date.now() - Number(s.at) > POST_FRESH_MS) return null;
    call = s.body as Call;
  } else {
    const [c] = await sql<{ body: Call }>("SELECT body FROM cow_signals WHERE id = $1 AND kind = 'call'", [s.call_id]);
    if (!c) return null;
    // A close is posted only under an open that was.
    if (fresh && !(await sql("SELECT 1 FROM cow_posts WHERE signal_id = $1", [s.call_id])).length) return null;
    call = c.body;
    outcome = s.body.outcome as Outcome;
  }
  const text = postText(call, outcome);
  if (!text) return null;
  // Claimed before posting: two servers reading the same signal post it once.
  const claim = await sql("INSERT INTO cow_posts (signal_id, at) VALUES ($1, $2) ON CONFLICT DO NOTHING RETURNING signal_id", [id, Date.now()]);
  if (!claim.length) return null;
  // The coin's card, priced at the trade's own price rather than now.
  // A ticker the index holds at a price far from the trade's is another coin of that name: no card.
  const at = Number(s.at);
  const paid = (outcome?.kind === "closed" ? outcome.exit : null) ?? call.entry;
  const coins = resolveTickers(tickersIn(text))
    .calls.filter((c) => Math.abs(c.price / paid - 1) < 0.25)
    .map((c) => ({ ...c, price: paid }));
  try {
    const post = await createBotPost(COW_PROFILE, text, at, coins);
    await sql("UPDATE cow_posts SET post_id = $2 WHERE signal_id = $1", [id, post.id]);
    return post.id;
  } catch (err) {
    await sql("DELETE FROM cow_posts WHERE signal_id = $1", [id]);
    throw err;
  }
}
