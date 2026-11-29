import { type KeyBox, pepperHash, wrapPhraseCt } from "./auth";
import { generateKeyPairSync, randomBytes } from "crypto";
import { readFileSync } from "fs";
import path from "path";
import { Pool, type PoolClient, types } from "pg";
import { type AdDevices, CHAT_PAGE, MAX_CHAT_KEEP, MAX_NOTES_KEEP, MAX_REPLIES, SocialError, postWait } from "./limits";
import type { AudioKind } from "./audio";
import type { Callout } from "./callouts";
import type { Pack } from "./shop";
import { type Kit, MAX_CREDITS as SHOTGUN_MAX, emptyKit, spinPrice } from "./shotgun";
import { jpegSize } from "./jpeg";
import {
  postPhotoFile,
  removeBanner,
  removeChatAudio,
  removeChatPhotos,
  removePostAudio,
  removePostPhotos,
  writeBanner,
  writeChatAudio,
  writeChatPhotos,
  writePostAudio,
  writePostPhotos,
} from "./store";

// int8 comes back as a string. Post times fit in a JS number.
types.setTypeParser(20, (value) => Number(value));

/**
 * Postgres, through SQL. SCHEMA below is the only description of the tables.
 * DATABASE_URL is the connection, read from .env when the process was not
 * given it.
 */
export function databaseUrl(): string {
  if (process.env.DATABASE_URL) return process.env.DATABASE_URL;
  try {
    const file = readFileSync(path.join(process.cwd(), ".env"), "utf8");
    const line = file.split("\n").find((row) => row.startsWith("DATABASE_URL="));
    if (line) {
      const value = line.slice("DATABASE_URL=".length).trim().replace(/^["']|["']$/g, "");
      if (value) {
        process.env.DATABASE_URL = value;
        return value;
      }
    }
  } catch {
    // No .env. The message below is the one that matters.
  }
  throw new Error("DATABASE_URL is not set. Social data lives in Postgres.");
}

let pool: Pool | null = null;

function db(): Pool {
  if (!pool) pool = new Pool({ connectionString: databaseUrl() });
  return pool;
}

/** Tests and shutdown. The next query opens a new pool. */
export async function closePool(): Promise<void> {
  const current = pool;
  pool = null;
  if (current) await current.end();
}

/** Every table and index, made or brought up to date. Safe to run again: each boot does. */
export const SCHEMA = `
CREATE TABLE IF NOT EXISTS users (
  name text PRIMARY KEY,
  uid text NOT NULL UNIQUE,
  pass_salt text NOT NULL,
  pass_hash text NOT NULL,
  phrase_salt text NOT NULL,
  phrase_iv text NOT NULL,
  phrase_tag text NOT NULL,
  phrase_ct text NOT NULL,
  address text NOT NULL,
  bio text NOT NULL DEFAULT '',
  loc text NOT NULL DEFAULT '',
  avatar_rev integer NOT NULL DEFAULT 0,
  last_post bigint NOT NULL DEFAULT 0,
  created bigint NOT NULL,
  passkey_id text,
  passkey_cose text,
  passkey_alg integer,
  passkey_count integer
);
CREATE TABLE IF NOT EXISTS friends (
  owner text NOT NULL REFERENCES users(name) ON DELETE CASCADE,
  friend text NOT NULL REFERENCES users(name) ON DELETE CASCADE,
  PRIMARY KEY (owner, friend)
);
CREATE TABLE IF NOT EXISTS posts (
  id text PRIMARY KEY,
  by_name text NOT NULL REFERENCES users(name),
  text text NOT NULL,
  at bigint NOT NULL,
  views integer NOT NULL DEFAULT 0,
  photos integer NOT NULL DEFAULT 0,
  audio integer NOT NULL DEFAULT 0,
  wave text NOT NULL DEFAULT '',
  coins jsonb NOT NULL DEFAULT '[]',
  sizes jsonb NOT NULL DEFAULT '[]',
  repost text REFERENCES posts(id)
);
DROP INDEX IF EXISTS posts_at;
DROP INDEX IF EXISTS posts_by;
DROP INDEX IF EXISTS posts_by_at;
CREATE INDEX IF NOT EXISTS posts_at_id ON posts (at DESC, id DESC);
-- A profile, and each author's page of the Friends timeline.
CREATE INDEX IF NOT EXISTS posts_by_at_id ON posts (by_name, at DESC, id DESC);
-- One re-post per person per post, which also answers "did I re-post this".
CREATE UNIQUE INDEX IF NOT EXISTS posts_repost ON posts (repost, by_name) WHERE repost IS NOT NULL;
CREATE TABLE IF NOT EXISTS notes (
  id text PRIMARY KEY,
  to_name text NOT NULL REFERENCES users(name) ON DELETE CASCADE,
  from_name text NOT NULL REFERENCES users(name),
  post text NOT NULL,
  at bigint NOT NULL,
  seen boolean NOT NULL DEFAULT false,
  kind text NOT NULL DEFAULT 'comment'
);
CREATE INDEX IF NOT EXISTS notes_to ON notes (to_name, seen);
CREATE INDEX IF NOT EXISTS notes_to_at ON notes (to_name, at DESC);
CREATE TABLE IF NOT EXISTS saves (
  post text NOT NULL REFERENCES posts(id) ON DELETE CASCADE,
  by_name text NOT NULL REFERENCES users(name) ON DELETE CASCADE,
  at bigint NOT NULL,
  post_at bigint NOT NULL,
  PRIMARY KEY (post, by_name)
);
-- Saved was once its own page, in the order things were saved; the timeline's
-- filter reads saves_by_post instead.
DROP INDEX IF EXISTS saves_by_at;
-- Tables from before these columns existed keep their rows and gain them.
ALTER TABLE posts ADD COLUMN IF NOT EXISTS photos integer NOT NULL DEFAULT 0;
-- A voice memo's length in milliseconds (0 when there is none), and its shape.
ALTER TABLE posts ADD COLUMN IF NOT EXISTS audio integer NOT NULL DEFAULT 0;
ALTER TABLE posts ADD COLUMN IF NOT EXISTS wave text NOT NULL DEFAULT '';
-- The tickers a post calls out ($SOL), each a mint and its price when the post went up.
ALTER TABLE posts ADD COLUMN IF NOT EXISTS coins jsonb NOT NULL DEFAULT '[]';
-- Each picture's [width, height] in pixels, so its box has its shape before the
-- file arrives. measurePhotos() fills it in for posts from before it was kept.
ALTER TABLE posts ADD COLUMN IF NOT EXISTS sizes jsonb NOT NULL DEFAULT '[]';
-- A re-post carries its original's photo count and memo length, so a
-- timeline filter reads one row. Re-posts from before that are given theirs.
UPDATE posts r SET photos = o.photos, audio = o.audio FROM posts o
  WHERE r.repost = o.id AND (r.photos <> o.photos OR r.audio <> o.audio);
-- The timeline with images or audio left out, or both.
CREATE INDEX IF NOT EXISTS posts_at_id_no_photos ON posts (at DESC, id DESC) WHERE photos = 0;
CREATE INDEX IF NOT EXISTS posts_at_id_no_audio ON posts (at DESC, id DESC) WHERE audio = 0;
CREATE INDEX IF NOT EXISTS posts_at_id_plain ON posts (at DESC, id DESC) WHERE photos = 0 AND audio = 0;
-- A reply is a post of its own: reply_to is the post it answers, root the post
-- its thread started from. Neither is ever a re-post; a reply to one answers
-- its original. A re-post of a reply has neither, so it is no reply itself.
ALTER TABLE posts ADD COLUMN IF NOT EXISTS reply_to text REFERENCES posts(id) ON DELETE CASCADE;
ALTER TABLE posts ADD COLUMN IF NOT EXISTS root text REFERENCES posts(id) ON DELETE CASCADE;
-- A post's replies, oldest first, and how many it has.
CREATE INDEX IF NOT EXISTS posts_reply_to ON posts (reply_to, at, id) WHERE reply_to IS NOT NULL;
-- Before replies were posts they were comments, in a table of their own. Each
-- becomes a reply to the post it was on, once; the table goes with it.
DO $$ BEGIN
  IF to_regclass('comments') IS NOT NULL THEN
    INSERT INTO posts (id, by_name, text, at, reply_to, root)
      SELECT c.id, c.by_name, c.text, c.at, o.id, COALESCE(o.root, o.id)
      FROM comments c JOIN posts p ON p.id = c.post JOIN posts o ON o.id = COALESCE(p.repost, p.id)
      ON CONFLICT (id) DO NOTHING;
    DROP TABLE comments;
  END IF;
END $$;
-- The saved post's own time, so Saved pages through saves in the timeline's order.
ALTER TABLE saves ADD COLUMN IF NOT EXISTS post_at bigint;
UPDATE saves s SET post_at = p.at FROM posts p WHERE p.id = s.post AND s.post_at IS NULL;
ALTER TABLE saves ALTER COLUMN post_at SET NOT NULL;
CREATE INDEX IF NOT EXISTS saves_by_post ON saves (by_name, post_at DESC, post DESC);
ALTER TABLE users ADD COLUMN IF NOT EXISTS epoch integer NOT NULL DEFAULT 0;
-- The phrase sealed a second time, under WALLET_KEY from the environment, so the server can sign.
ALTER TABLE users ADD COLUMN IF NOT EXISTS key_iv text;
ALTER TABLE users ADD COLUMN IF NOT EXISTS key_tag text;
ALTER TABLE users ADD COLUMN IF NOT EXISTS key_ct text;
-- Proof of acceptance: which Terms of Service the account agreed to at sign-up, and when.
ALTER TABLE users ADD COLUMN IF NOT EXISTS terms_version text;
ALTER TABLE users ADD COLUMN IF NOT EXISTS terms_at bigint;
ALTER TABLE users DROP COLUMN IF EXISTS prf_salt;
ALTER TABLE users DROP COLUMN IF EXISTS prf_iv;
ALTER TABLE users DROP COLUMN IF EXISTS prf_tag;
ALTER TABLE users DROP COLUMN IF EXISTS prf_ct;
-- Recovery finds an account by address, passkey login by credential.
CREATE UNIQUE INDEX IF NOT EXISTS users_address ON users (address);
CREATE UNIQUE INDEX IF NOT EXISTS users_passkey ON users (passkey_id);
-- Messenger. Every column the server holds is public key, ciphertext, or who and when.
-- A key's private half is sealed under the passkey (PRF) that cred names.
CREATE TABLE IF NOT EXISTS chat_keys (
  name text NOT NULL REFERENCES users(name) ON DELETE CASCADE,
  v integer NOT NULL,
  pub text NOT NULL,
  cred text NOT NULL,
  iv text NOT NULL,
  ct text NOT NULL,
  at bigint NOT NULL,
  PRIMARY KEY (name, v)
);
CREATE TABLE IF NOT EXISTS messages (
  id text PRIMARY KEY,
  pair text NOT NULL,
  from_name text NOT NULL REFERENCES users(name) ON DELETE CASCADE,
  to_name text NOT NULL REFERENCES users(name) ON DELETE CASCADE,
  at bigint NOT NULL,
  kf integer NOT NULL,
  kt integer NOT NULL,
  iv text NOT NULL,
  ct text NOT NULL,
  photos integer NOT NULL DEFAULT 0,
  memo text NOT NULL DEFAULT ''
);
-- A voice memo's length and shape, sealed; empty when the message has none.
ALTER TABLE messages ADD COLUMN IF NOT EXISTS memo text NOT NULL DEFAULT '';
-- A $UTCC payment between the two, as the server sent it: {"amount","sig"}, in
-- the clear, since the chain already shows it. Such a row has no sealed part.
ALTER TABLE messages ADD COLUMN IF NOT EXISTS pay text NOT NULL DEFAULT '';
CREATE INDEX IF NOT EXISTS messages_pair ON messages (pair, at DESC, id DESC);
-- One row per person per conversation: the sidebar, newest first.
CREATE TABLE IF NOT EXISTS chats (
  owner text NOT NULL REFERENCES users(name) ON DELETE CASCADE,
  peer text NOT NULL REFERENCES users(name) ON DELETE CASCADE,
  at bigint NOT NULL,
  last text NOT NULL,
  unread integer NOT NULL DEFAULT 0,
  PRIMARY KEY (owner, peer)
);
CREATE INDEX IF NOT EXISTS chats_owner_at ON chats (owner, at DESC, peer DESC);
-- Advertise. An ad is 'pending' until its first payment, then 'active' for good:
-- paid budget is never withdrawn. banner is the banner's revision, 0 without one.
-- memo is the campaign's code, which every payment for it carries.
CREATE TABLE IF NOT EXISTS ads (
  id text PRIMARY KEY,
  owner text NOT NULL REFERENCES users(name) ON DELETE CASCADE,
  memo text NOT NULL,
  status text NOT NULL DEFAULT 'pending',
  cta text NOT NULL,
  title text NOT NULL,
  body text NOT NULL,
  url text NOT NULL,
  devices text NOT NULL DEFAULT 'all',
  bid integer NOT NULL DEFAULT 1,
  banner integer NOT NULL DEFAULT 0,
  created bigint NOT NULL,
  at bigint NOT NULL
);
CREATE INDEX IF NOT EXISTS ads_owner ON ads (owner, created DESC);
ALTER TABLE ads ADD COLUMN IF NOT EXISTS memo text;
UPDATE ads SET memo = 'UG-' || upper(substr(md5(id), 1, 8)) WHERE memo IS NULL;
ALTER TABLE ads ALTER COLUMN memo SET NOT NULL;
CREATE UNIQUE INDEX IF NOT EXISTS ads_memo ON ads (memo);
-- Cents. budget is what was paid for the keyword, spent what its impressions used.
-- shown counts every impression, social the ones in a timeline rather than on search.
CREATE TABLE IF NOT EXISTS ad_keywords (
  ad text NOT NULL REFERENCES ads(id) ON DELETE CASCADE,
  keyword text NOT NULL,
  budget integer NOT NULL DEFAULT 0,
  spent integer NOT NULL DEFAULT 0,
  shown integer NOT NULL DEFAULT 0,
  social integer NOT NULL DEFAULT 0,
  PRIMARY KEY (ad, keyword)
);
ALTER TABLE ad_keywords ADD COLUMN IF NOT EXISTS social integer NOT NULL DEFAULT 0;
-- A person's latest post that an ad matched: what their timeline's ad is picked from.
CREATE TABLE IF NOT EXISTS ad_topics (
  name text PRIMARY KEY REFERENCES users(name) ON DELETE CASCADE,
  text text NOT NULL,
  at bigint NOT NULL
);
-- A checkout, kept whether or not it is paid, as its receipt: the Solana Pay request
-- (pay_to, reference, the ad's memo, and the amounts: usdc in millionths, lamports when
-- SOL had a price), the cents each keyword gains once it is paid (plan), and the
-- transfer that paid it: signature, fund, received, payer, and how it was matched.
CREATE TABLE IF NOT EXISTS ad_orders (
  id text PRIMARY KEY,
  ad text NOT NULL REFERENCES ads(id) ON DELETE CASCADE,
  reference text NOT NULL UNIQUE,
  pay_to text NOT NULL DEFAULT '',
  cents integer NOT NULL,
  usdc bigint,
  lamports bigint,
  plan jsonb NOT NULL,
  at bigint NOT NULL,
  paid_at bigint,
  signature text UNIQUE,
  fund text,
  received bigint,
  payer text,
  matched text
);
ALTER TABLE ad_orders DROP COLUMN IF EXISTS memo;
ALTER TABLE ad_orders ADD COLUMN IF NOT EXISTS lamports bigint;
ALTER TABLE ad_orders ADD COLUMN IF NOT EXISTS pay_to text NOT NULL DEFAULT '';
ALTER TABLE ad_orders ADD COLUMN IF NOT EXISTS usdc bigint;
ALTER TABLE ad_orders ADD COLUMN IF NOT EXISTS fund text;
ALTER TABLE ad_orders ADD COLUMN IF NOT EXISTS received bigint;
ALTER TABLE ad_orders ADD COLUMN IF NOT EXISTS payer text;
ALTER TABLE ad_orders ADD COLUMN IF NOT EXISTS matched text;
CREATE INDEX IF NOT EXISTS ad_orders_open ON ad_orders (at) WHERE paid_at IS NULL;
-- The Shop (src/social/shop.ts). What a person wears after their name: a badge
-- ('' for none, a colour, or 'u' and the revision of their own picture) and a
-- status ('' or a fruit). badge_rev counts their uploads, 0 before the first.
ALTER TABLE users ADD COLUMN IF NOT EXISTS badge text NOT NULL DEFAULT '';
ALTER TABLE users ADD COLUMN IF NOT EXISTS status text NOT NULL DEFAULT '';
ALTER TABLE users ADD COLUMN IF NOT EXISTS badge_rev integer NOT NULL DEFAULT 0;
-- An account an app runs and admins manage (src/apps/cow/social.ts): it wears
-- the 'bot' badge whatever it has on, and its place reads "Automated".
ALTER TABLE users ADD COLUMN IF NOT EXISTS automated boolean NOT NULL DEFAULT false;
-- A checkout for one pack, kept as its receipt as an ad's is: the Solana Pay
-- request, and the transfer that paid it. A paid order is the pack owned.
CREATE TABLE IF NOT EXISTS shop_orders (
  id text PRIMARY KEY,
  name text NOT NULL REFERENCES users(name) ON DELETE CASCADE,
  pack text NOT NULL,
  reference text NOT NULL UNIQUE,
  memo text NOT NULL,
  pay_to text NOT NULL,
  cents integer NOT NULL,
  usdc bigint NOT NULL,
  lamports bigint,
  at bigint NOT NULL,
  paid_at bigint,
  signature text UNIQUE,
  fund text,
  received bigint,
  payer text,
  matched text
);
CREATE INDEX IF NOT EXISTS shop_orders_open ON shop_orders (at) WHERE paid_at IS NULL;
CREATE INDEX IF NOT EXISTS shop_orders_name ON shop_orders (name, at DESC);
-- One paid order per buyer and pack was unique once; a buyer may now pay for a pack again, as a gift.
DROP INDEX IF EXISTS shop_orders_owned;
-- Who the pack is for: the buyer, or the person it is a gift to. An admin's
-- unlock (SHOP_ADMINS) is an order paid at once, for nothing, matched 'admin'.
ALTER TABLE shop_orders ADD COLUMN IF NOT EXISTS for_name text REFERENCES users(name) ON DELETE CASCADE;
UPDATE shop_orders SET for_name = name WHERE for_name IS NULL;
ALTER TABLE shop_orders ALTER COLUMN for_name SET NOT NULL;
CREATE INDEX IF NOT EXISTS shop_orders_for ON shop_orders (for_name, pack) WHERE paid_at IS NOT NULL;
-- Pinball: each account's best game, and when it was played.
CREATE TABLE IF NOT EXISTS pinball (
  name text PRIMARY KEY REFERENCES users(name) ON DELETE CASCADE,
  score integer NOT NULL,
  at bigint NOT NULL
);
CREATE INDEX IF NOT EXISTS pinball_score ON pinball (score DESC, at);
-- Snake: the same.
CREATE TABLE IF NOT EXISTS snake (
  name text PRIMARY KEY REFERENCES users(name) ON DELETE CASCADE,
  score integer NOT NULL,
  at bigint NOT NULL
);
CREATE INDEX IF NOT EXISTS snake_score ON snake (score DESC, at);
-- Fruit Slots (src/social/slots.ts): the board, each account's best game, as pinball's.
-- Written by the server as a game ends, never from a score a page sends.
CREATE TABLE IF NOT EXISTS slots (
  name text PRIMARY KEY REFERENCES users(name) ON DELETE CASCADE,
  score integer NOT NULL,
  at bigint NOT NULL
);
CREATE INDEX IF NOT EXISTS slots_score ON slots (score DESC, at);
-- A game of slots, played on the server. seed is the secret every spin's stops
-- come from (src/social/slotDraw.ts), never sent while the game is open;
-- commit is its SHA-256, sent from the start. spins counts the spins played,
-- and stops, bet and win are the last one's. day is the UTC day it started on.
CREATE TABLE IF NOT EXISTS slot_games (
  id text PRIMARY KEY,
  name text NOT NULL REFERENCES users(name) ON DELETE CASCADE,
  seed text NOT NULL,
  commit text NOT NULL,
  credits integer NOT NULL,
  spins integer NOT NULL DEFAULT 0,
  stops text NOT NULL DEFAULT '',
  bet integer NOT NULL DEFAULT 0,
  win integer NOT NULL DEFAULT 0,
  day integer NOT NULL,
  at bigint NOT NULL,
  ended_at bigint
);
-- One open game per account, whatever arrives at once.
CREATE UNIQUE INDEX IF NOT EXISTS slot_games_open ON slot_games (name) WHERE ended_at IS NULL;
CREATE INDEX IF NOT EXISTS slot_games_day ON slot_games (name, day);
-- A game that reached the top score wins a pack (slots.ts PRIZE), held by its
-- winner until it is unlocked or given; whoever holds it may do either. won_by
-- is a plain name, so a prize given away outlives its winner's account.
-- Unlocking it writes the pack's order (shop_orders, matched 'prize').
CREATE TABLE IF NOT EXISTS slot_prizes (
  id text PRIMARY KEY,
  game text NOT NULL UNIQUE,
  pack text NOT NULL,
  won_by text NOT NULL,
  holder text NOT NULL REFERENCES users(name) ON DELETE CASCADE,
  given_by text,
  won_at bigint NOT NULL,
  given_at bigint,
  unlocked_at bigint
);
CREATE INDEX IF NOT EXISTS slot_prizes_held ON slot_prizes (holder) WHERE unlocked_at IS NULL;
-- Things owned one at a time rather than as a pack (src/social/shop.ts): a
-- fruit status, 'st:<fruit>', bought with Fruit Slots credits or given; a
-- game's badge, 'bd:<id>', won by a place on its board. how says which.
CREATE TABLE IF NOT EXISTS unlocks (
  name text NOT NULL REFERENCES users(name) ON DELETE CASCADE,
  item text NOT NULL,
  how text NOT NULL,
  at bigint NOT NULL,
  PRIMARY KEY (name, item)
);
-- Changes to data that must happen once, by name.
CREATE TABLE IF NOT EXISTS schema_steps (id text PRIMARY KEY, at bigint NOT NULL);
-- The Snake and Pinball boards held whatever scores pages posted. From here
-- only a game synced from start to end counts (src/social/play.ts), so the
-- boards start again, once.
DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM schema_steps WHERE id = 'boards-synced') THEN
    DELETE FROM pinball;
    DELETE FROM snake;
    INSERT INTO schema_steps (id, at) VALUES ('boards-synced', (extract(epoch FROM now()) * 1000)::bigint);
  END IF;
END $$;
-- Fruit Slots keeps one balance until it runs dry; peak is the highest it
-- reached, which is its score on the board.
ALTER TABLE slot_games ADD COLUMN IF NOT EXISTS peak integer NOT NULL DEFAULT 0;
-- A prize is one fruit status ('st:<fruit>'), bought with credits for someone
-- else; the first prizes, with no item, were the whole Fruit statuses pack.
-- A prize bought with credits comes from no single game.
ALTER TABLE slot_prizes ADD COLUMN IF NOT EXISTS item text;
ALTER TABLE slot_prizes ALTER COLUMN game DROP NOT NULL;
-- Shotgun's credits, banked for a signed-in player (src/social/shotgun.ts):
-- the balance, the most one game has earned and the best wave, the spins
-- since the last game (each costs twice the last), and the kit the wheel has
-- won for the next game. Spent on its badges, 'bd:sg<n>' in unlocks.
CREATE TABLE IF NOT EXISTS shotgun_banks (
  name text PRIMARY KEY REFERENCES users(name) ON DELETE CASCADE,
  credits integer NOT NULL DEFAULT 0,
  most integer NOT NULL DEFAULT 0,
  best_wave integer NOT NULL DEFAULT 0,
  spins integer NOT NULL DEFAULT 0,
  gun text,
  ammo integer NOT NULL DEFAULT 0,
  mult real NOT NULL DEFAULT 1,
  at bigint NOT NULL
);
-- Rally (src/social/rally.ts): the board, each account's fastest lap in
-- milliseconds, quickest first; written by the server as a synced race ends.
CREATE TABLE IF NOT EXISTS rally (
  name text PRIMARY KEY REFERENCES users(name) ON DELETE CASCADE,
  ms integer NOT NULL,
  at bigint NOT NULL
);
CREATE INDEX IF NOT EXISTS rally_ms ON rally (ms, at);
-- Rally's boards, one a course and a number of laps (src/social/rally.ts
-- COURSES, LAP_MODES): each account's fastest race on each, quickest first.
-- The first board, before there were courses and laps, was the rally table: its
-- laps are the Countryside's one-lap board, copied here (and nothing writes
-- to it any more).
CREATE TABLE IF NOT EXISTS rally_races (
  name text NOT NULL REFERENCES users(name) ON DELETE CASCADE,
  course text NOT NULL,
  laps integer NOT NULL,
  ms integer NOT NULL,
  at bigint NOT NULL,
  PRIMARY KEY (name, course, laps)
);
CREATE INDEX IF NOT EXISTS rally_races_ms ON rally_races (course, laps, ms, at);
INSERT INTO rally_races (name, course, laps, ms, at) SELECT name, 'country', 1, ms, at FROM rally ON CONFLICT DO NOTHING;
-- Rally's credits, banked from synced races; spent on its cars ('car:<id>'
-- in unlocks) and its badges ('bd:rl<n>'), how 'rally'.
CREATE TABLE IF NOT EXISTS rally_banks (
  name text PRIMARY KEY REFERENCES users(name) ON DELETE CASCADE,
  credits integer NOT NULL DEFAULT 0,
  at bigint NOT NULL
);
`;

/**
 * A query for src/apps, which keeps its own tables (src/apps/schema.ts) in
 * this same database and pool.
 */
export async function sql<T>(text: string, params: unknown[] = []): Promise<T[]> {
  return (await db().query(text, params)).rows as T[];
}

let ready: Promise<void> | null = null;

/**
 * Tables exist before the first social query.
 *
 * Search does not wait on this, so a database that is down costs social and
 * nothing else. A failure is forgotten, so the next request tries again.
 */
export function ensureSchema(): Promise<void> {
  ready ??= db()
    .query(SCHEMA)
    .then(() => sealAtRest())
    .then(() => measurePhotos())
    .catch((err) => {
      ready = null;
      throw err;
    });
  return ready;
}

/**
 * Seal every row written before sealing was done on writing: each password
 * box again under WALLET_KEY (wrapPhraseCt in auth.ts), and each password
 * hash under PASSWORD_PEPPER (pepperHash). Neither needs anyone's password:
 * what is sealed is the value as it stands. A failure is said and not fatal;
 * the rows it missed still open and check, and the next boot tries them again.
 */
async function sealAtRest(): Promise<void> {
  try {
    const rows = await many<{ name: string; pass_hash: string; phrase_ct: string }>(
      "SELECT name, pass_hash, phrase_ct FROM users WHERE phrase_ct NOT LIKE 'wrapped.%' OR pass_hash NOT LIKE 'peppered.%'",
    );
    for (const row of rows) {
      await db().query(
        "UPDATE users SET pass_hash = $2, phrase_ct = $3 WHERE name = $1 AND pass_hash = $4 AND phrase_ct = $5",
        [row.name, pepperHash(row.pass_hash), wrapPhraseCt(row.phrase_ct), row.pass_hash, row.phrase_ct],
      );
    }
    if (rows.length) console.log(`[social] sealed ${rows.length} accounts' password hashes and boxes at rest`);
  } catch (err) {
    console.error("[social] sealing password hashes and boxes at rest:", err);
  }
}

/**
 * Give each post from before sizes were kept its pictures' sizes, read from
 * the files on disk. A file that is gone is kept as null, so the post is not
 * tried again and its card keeps the box it always had. A failure is said and
 * not fatal, like sealAtRest's.
 */
async function measurePhotos(): Promise<void> {
  try {
    const rows = await many<{ id: string; photos: number }>(
      "SELECT id, photos FROM posts WHERE repost IS NULL AND photos > 0 AND sizes = '[]'",
    );
    for (const row of rows) {
      const sizes = Array.from({ length: row.photos }, (_, n) => {
        const file = postPhotoFile(row.id, n);
        return file ? photoSize(readFileSync(file)) : null;
      });
      await db().query("UPDATE posts SET sizes = $2 WHERE id = $1", [row.id, JSON.stringify(sizes)]);
    }
    if (rows.length) console.log(`[social] measured the pictures on ${rows.length} older posts`);
  } catch (err) {
    console.error("[social] measuring older posts' pictures:", err);
  }
}

/** Tests start from an empty social database. Avatars on disk are separate. */
export async function resetSocial(): Promise<void> {
  await db().query("TRUNCATE users CASCADE");
}

type UserRow = {
  name: string;
  uid: string;
  pass_salt: string;
  pass_hash: string;
  phrase_salt: string;
  phrase_iv: string;
  phrase_tag: string;
  phrase_ct: string;
  address: string;
  bio: string;
  loc: string;
  avatar_rev: number;
  last_post: number;
  created: number;
  passkey_id: string | null;
  passkey_cose: string | null;
  passkey_alg: number | null;
  passkey_count: number | null;
  epoch: number;
  key_iv: string | null;
  key_tag: string | null;
  key_ct: string | null;
  terms_version: string | null;
  terms_at: number | null;
  badge: string;
  status: string;
  badge_rev: number;
  automated: boolean;
};

export interface Passkey {
  id: string;
  cose: string;
  alg: number;
  count: number;
}

export interface User {
  name: string;
  uid: string;
  passSalt: string;
  passHash: string;
  phraseSalt: string;
  phraseIv: string;
  phraseTag: string;
  phraseCt: string;
  address: string;
  bio: string;
  loc: string;
  avatarRev: number;
  lastPost: number;
  passkey: Passkey | null;
  created: number;
  /** Session counter. A cookie signed under another value is refused. */
  epoch: number;
  /** The phrase sealed under WALLET_KEY. Absent on accounts made before it, until the next password. */
  keyBox: KeyBox | null;
  /** The Terms of Service version accepted at sign-up, and when. Null only on accounts from before the checkbox. */
  terms: { version: string; at: number } | null;
  /** What they wear after their name (src/social/shop.ts), and how many pictures of their own they have uploaded. Absent only on an account not yet written. */
  badge?: string;
  status?: string;
  badgeRev?: number;
  /** An app's own account (markAutomated): nobody pays it. */
  automated?: boolean;
}

export interface Card {
  id: string;
  by: string;
  text: string;
  at: number;
  views: number;
  /** Replies to this post, or to the original when this card is a re-post. */
  replies: number;
  saved: boolean;
  reposted: boolean;
  repost: string | null;
  /** The post this one answers, when it is a reply. A re-post of a reply carries its original's. */
  replyTo: string | null;
  /** The post the reply's thread started from; null on a post that is no reply. */
  root: string | null;
  /**
   * On a timeline or a profile, what a reply is drawn under: the post it
   * answers, after the thread's first post when that is further up.
   */
  context?: Card[];
  /** Author of the original post, when this card is a re-post. */
  repostBy: string | null;
  originalRev: number;
  avatarRev: number;
  /** What the author wears after their name, and the original's author on a re-post (see MARK). Absent when nothing. */
  mark?: string;
  originalMark?: string;
  /** Pictures on this post, or on the original when this card is a re-post. */
  photos: number;
  /** Milliseconds of voice memo, or 0. Like photos, a re-post carries the original's. */
  audio: number;
  /** The memo's shape, one base64url character per bar; empty without a memo. */
  wave: string;
  /** Tickers the text calls out, with their prices at posting. A re-post shows the original's. */
  coins: Callout[];
  /** Each picture's [width, height], or null where its file could not be measured. A re-post shows the original's. */
  sizes: (PhotoSize | null)[];
}

export interface NoteRow {
  id: string;
  from: string;
  avatarRev: number;
  mark?: string;
  post: string;
  at: number;
  kind: string;
  seen: boolean;
}

const USER_COLS = `name, uid, pass_salt, pass_hash, phrase_salt, phrase_iv, phrase_tag, phrase_ct,
  address, bio, loc, avatar_rev, last_post, created, passkey_id, passkey_cose, passkey_alg, passkey_count, epoch,
  key_iv, key_tag, key_ct, terms_version, terms_at, CASE WHEN automated THEN 'bot' ELSE badge END AS badge, status, badge_rev, automated`;

function userFrom(row: UserRow): User {
  return {
    name: row.name,
    uid: row.uid,
    passSalt: row.pass_salt,
    passHash: row.pass_hash,
    phraseSalt: row.phrase_salt,
    phraseIv: row.phrase_iv,
    phraseTag: row.phrase_tag,
    phraseCt: row.phrase_ct,
    address: row.address,
    bio: row.bio,
    loc: row.loc,
    avatarRev: row.avatar_rev,
    lastPost: Number(row.last_post),
    created: Number(row.created),
    epoch: row.epoch,
    keyBox:
      row.key_iv && row.key_tag && row.key_ct ? { iv: row.key_iv, tag: row.key_tag, ct: row.key_ct } : null,
    terms: row.terms_version && row.terms_at != null ? { version: row.terms_version, at: Number(row.terms_at) } : null,
    badge: row.badge,
    status: row.status,
    badgeRev: row.badge_rev,
    automated: row.automated,
    passkey:
      row.passkey_id && row.passkey_cose && row.passkey_alg != null && row.passkey_count != null
        ? { id: row.passkey_id, cose: row.passkey_cose, alg: row.passkey_alg, count: row.passkey_count }
        : null,
  };
}

async function one<T>(text: string, params: unknown[] = [], client?: PoolClient): Promise<T | null> {
  const res = await (client ?? db()).query(text, params);
  return (res.rows[0] as T) ?? null;
}

async function many<T>(text: string, params: unknown[] = []): Promise<T[]> {
  const res = await db().query(text, params);
  return res.rows as T[];
}

async function tx<T>(fn: (client: PoolClient) => Promise<T>): Promise<T> {
  const client = await db().connect();
  try {
    await client.query("BEGIN");
    const value = await fn(client);
    await client.query("COMMIT");
    return value;
  } catch (err) {
    await client.query("ROLLBACK");
    throw err;
  } finally {
    client.release();
  }
}

export async function getUser(name: string): Promise<User | null> {
  const row = await one<UserRow>(`SELECT ${USER_COLS} FROM users WHERE name = $1`, [name]);
  return row ? userFrom(row) : null;
}

/** The accounts among these wallet addresses: address → username. Profiles publish both already. */
export async function namesOf(addresses: string[]): Promise<Map<string, string>> {
  if (!addresses.length) return new Map();
  const rows = await many<{ name: string; address: string }>(
    "SELECT name, address FROM users WHERE address = ANY($1)",
    [addresses],
  );
  return new Map(rows.map((r) => [r.address, r.name]));
}

export async function userByPasskey(id: string): Promise<User | null> {
  const row = await one<UserRow>(`SELECT ${USER_COLS} FROM users WHERE passkey_id = $1`, [id]);
  return row ? userFrom(row) : null;
}

export async function insertUser(user: User): Promise<boolean> {
  const res = await db().query(
    `INSERT INTO users (
       name, uid, pass_salt, pass_hash, phrase_salt, phrase_iv, phrase_tag, phrase_ct,
       address, bio, loc, avatar_rev, last_post, created, key_iv, key_tag, key_ct,
       terms_version, terms_at
     ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19)
     ON CONFLICT DO NOTHING`,
    [
      user.name, user.uid, user.passSalt, user.passHash, user.phraseSalt, user.phraseIv,
      user.phraseTag, user.phraseCt, user.address, user.bio, user.loc, user.avatarRev,
      user.lastPost, user.created, user.keyBox?.iv ?? null, user.keyBox?.tag ?? null,
      user.keyBox?.ct ?? null, user.terms?.version ?? null, user.terms?.at ?? null,
    ],
  );
  return res.rowCount === 1;
}

/** Unseen notes, and messages not yet opened. One round trip for both badges. */
export async function countUnseen(name: string): Promise<{ unseen: number; unread: number }> {
  const row = await one<{ unseen: number; unread: number }>(
    `SELECT (SELECT count(*) FROM notes WHERE to_name = $1 AND seen = false)::int AS unseen,
            (SELECT COALESCE(sum(unread), 0) FROM chats WHERE owner = $1)::int AS unread`,
    [name],
  );
  return { unseen: row?.unseen ?? 0, unread: row?.unread ?? 0 };
}

type CardRow = {
  id: string;
  by_name: string;
  text: string;
  at: number;
  views: number;
  repost: string | null;
  original_by: string | null;
  original_rev: number | null;
  avatar_rev: number;
  mark: string | null;
  original_mark: string | null;
  replies: number;
  reply_to: string | null;
  root: string | null;
  saved: boolean;
  reposted: boolean;
  photos: number;
  audio: number;
  wave: string;
  coins: Callout[];
  sizes: (PhotoSize | null)[];
};

function cardFrom(row: CardRow): Card {
  return {
    id: row.id,
    by: row.by_name,
    text: row.text,
    at: Number(row.at),
    views: row.views,
    replies: row.replies,
    saved: row.saved,
    reposted: row.reposted,
    repost: row.repost,
    replyTo: row.reply_to,
    root: row.root,
    repostBy: row.original_by,
    originalRev: row.original_rev ?? 0,
    avatarRev: row.avatar_rev,
    mark: row.mark ?? undefined,
    originalMark: row.original_mark ?? undefined,
    photos: row.photos,
    audio: row.audio,
    wave: row.wave,
    coins: row.coins,
    sizes: row.sizes,
  };
}

/**
 * What `u` wears after their name: the badge and the status, a word each with
 * a space between ("blue mango", "blue ", " mango"), or null for neither. Null
 * leaves the field out of the JSON, so most rows cost nothing.
 */
export const MARK = (u: string) => `NULLIF(CASE WHEN ${u}.automated THEN 'bot' ELSE ${u}.badge END || ' ' || ${u}.status, ' ')`;

/** `$1` is the viewer, or null when nobody is logged in. `from` names the posts `p`. */
function card(from: string): string {
  return `
  SELECT p.id, p.by_name, p.text, p.at, p.views, p.repost,
         CASE WHEN p.repost IS NULL THEN p.photos ELSE COALESCE(op.photos, 0) END AS photos,
         CASE WHEN p.repost IS NULL THEN p.audio ELSE COALESCE(op.audio, 0) END AS audio,
         CASE WHEN p.repost IS NULL THEN p.wave ELSE COALESCE(op.wave, '') END AS wave,
         CASE WHEN p.repost IS NULL THEN p.coins ELSE COALESCE(op.coins, '[]') END AS coins,
         CASE WHEN p.repost IS NULL THEN p.sizes ELSE COALESCE(op.sizes, '[]') END AS sizes,
         CASE WHEN p.repost IS NULL THEN p.reply_to ELSE op.reply_to END AS reply_to,
         CASE WHEN p.repost IS NULL THEN p.root ELSE op.root END AS root,
         u.avatar_rev,
         ${MARK("u")} AS mark,
         op.by_name AS original_by,
         ou.avatar_rev AS original_rev,
         ${MARK("ou")} AS original_mark,
         (SELECT count(*)::int FROM posts c WHERE c.reply_to = COALESCE(p.repost, p.id)) AS replies,
         EXISTS (SELECT 1 FROM saves s WHERE s.post = p.id AND s.by_name = $1) AS saved,
         EXISTS (SELECT 1 FROM posts r WHERE r.repost = p.id AND r.by_name = $1) AS reposted
  FROM ${from}
  JOIN users u ON u.name = p.by_name
  LEFT JOIN posts op ON op.id = p.repost
  LEFT JOIN users ou ON ou.name = op.by_name
`;
}

const CARD = card("posts p");

/** One screenful. The next page starts strictly before the last row of this one. */
export const TIMELINE_PAGE = 20;

/**
 * What the timeline shows. Friends narrows it to the people the viewer added,
 * and the viewer; saved, to the viewer's own saves. Images or audio off
 * leaves out every post that carries them.
 */
export interface FeedFilter {
  friends: boolean;
  saved: boolean;
  images: boolean;
  audio: boolean;
}

export const WHOLE_FEED: FeedFilter = { friends: false, saved: false, images: true, audio: true };

/**
 * One page of the timeline, filtered in the query.
 *
 * The page's ids are picked first, each way of filtering walking an index in
 * the timeline's own order, and only those rows are made into cards. So a
 * page costs about a page of index entries however far down it is and
 * however rare what is asked for:
 *   - everyone: posts_at_id, or posts_at_id_no_photos / _no_audio / _plain
 *     when images or audio are off (literal zeros below, so they match);
 *   - friends: each author's newest page on posts_by_at_id, and the newest of
 *     those. At most a page per author, and a friend list holds 200;
 *   - saved: saves_by_post, the viewer's saves in the order of the posts.
 *     Friends, images and audio are checked on the way; a person's saves are
 *     a short list.
 * Signed out, friends and saved mean nobody's, so they are ignored.
 */
export async function timeline(
  who: string | null,
  before?: { at: number; id: string } | null,
  filter: FeedFilter = WHOLE_FEED,
): Promise<{ posts: Card[]; next: { at: number; id: string } | null }> {
  const params: unknown[] = [who];
  if (before) params.push(before.at, before.id);
  params.push(TIMELINE_PAGE + 1);
  const limit = `$${params.length}`;
  const after = (at: string, id: string) => (before ? [`(${at}, ${id}) < ($2::bigint, $3::text)`] : []);
  // A re-post carries its original's counts (see repost), so a row is judged by itself.
  const media = [...(filter.images ? [] : ["q.photos = 0"]), ...(filter.audio ? [] : ["q.audio = 0"])];
  const where = (conds: string[]) => (conds.length ? `WHERE ${conds.join(" AND ")}` : "");
  let pick: string;
  if (filter.saved && who) {
    const friendsOnly = filter.friends
      ? ["(q.by_name = $1 OR EXISTS (SELECT 1 FROM friends f WHERE f.owner = $1 AND f.friend = q.by_name))"]
      : [];
    pick = `SELECT q.id FROM saves s JOIN posts q ON q.id = s.post
      ${where(["s.by_name = $1", ...after("s.post_at", "s.post"), ...media, ...friendsOnly])}
      ORDER BY s.post_at DESC, s.post DESC LIMIT ${limit}`;
  } else if (filter.friends && who) {
    pick = `SELECT n.id FROM (SELECT $1::text AS name UNION SELECT friend FROM friends WHERE owner = $1) a
      CROSS JOIN LATERAL (
        SELECT q.id, q.at FROM posts q
        ${where(["q.by_name = a.name", ...after("q.at", "q.id"), ...media])}
        ORDER BY q.at DESC, q.id DESC LIMIT ${limit}
      ) n
      ORDER BY n.at DESC, n.id DESC LIMIT ${limit}`;
  } else {
    pick = `SELECT q.id FROM posts q
      ${where([...after("q.at", "q.id"), ...media])}
      ORDER BY q.at DESC, q.id DESC LIMIT ${limit}`;
  }
  const rows = await many<CardRow>(
    `${card(`(${pick}) pick JOIN posts p ON p.id = pick.id`)} ORDER BY p.at DESC, p.id DESC`,
    params,
  );
  const more = rows.length > TIMELINE_PAGE;
  const page = more ? rows.slice(0, TIMELINE_PAGE) : rows;
  const last = page[page.length - 1];
  return {
    posts: await withContext(page.map(cardFrom), who, filter),
    next: more && last ? { at: Number(last.at), id: last.id } : null,
  };
}

export async function postsBy(name: string, who: string | null): Promise<Card[]> {
  const rows = await many<CardRow>(`${CARD} WHERE p.by_name = $2 ORDER BY p.at DESC LIMIT 40`, [who, name]);
  return withContext(rows.map(cardFrom), who);
}

/** Cards by id, in the order asked for. One that is gone is left out. */
async function cardsById(ids: string[], who: string | null): Promise<Card[]> {
  if (!ids.length) return [];
  const rows = await many<CardRow>(`${CARD} WHERE p.id = ANY($2)`, [who, ids]);
  const byId = new Map(rows.map((row) => [row.id, cardFrom(row)]));
  return ids.flatMap((id) => byId.get(id) ?? []);
}

/**
 * Gives each reply on a page what it is drawn under (Card.context): the post
 * it answers, and before that the thread's first post when the reply is
 * further down than the first reply. The client draws a broken line between
 * those two when there are posts between them. One query for the whole page.
 * A post above that the timeline's filter leaves out (images or audio off) is
 * left out there too, so the reply stands on its own.
 */
async function withContext(cards: Card[], who: string | null, filter: FeedFilter = WHOLE_FEED): Promise<Card[]> {
  const ids = new Set(cards.flatMap((card) => (card.replyTo ? [card.replyTo, card.root ?? card.replyTo] : [])));
  const found = new Map((await cardsById([...ids], who)).map((card) => [card.id, card]));
  for (const card of cards) {
    if (!card.replyTo) continue;
    const top = card.root && card.root !== card.replyTo ? found.get(card.root) : undefined;
    const parent = found.get(card.replyTo);
    card.context = [top, parent].filter(
      (c): c is Card => !!c && (filter.images || !c.photos) && (filter.audio || !c.audio),
    );
  }
  return cards;
}

/** Every note kept for this person, seen or not, newest first, with the sender's picture. */
export async function notesFor(name: string): Promise<NoteRow[]> {
  const rows = await many<{
    id: string;
    from_name: string;
    avatar_rev: number;
    mark: string | null;
    post: string;
    at: number;
    kind: string;
    seen: boolean;
  }>(
    `SELECT n.id, n.from_name, u.avatar_rev, ${MARK("u")} AS mark, n.post, n.at, n.kind, n.seen
     FROM notes n JOIN users u ON u.name = n.from_name
     WHERE n.to_name = $1
     ORDER BY n.at DESC LIMIT $2`,
    [name, MAX_NOTES_KEEP],
  );
  return rows.map((row) => ({
    id: row.id,
    from: row.from_name,
    avatarRev: row.avatar_rev,
    mark: row.mark ?? undefined,
    post: row.post,
    at: Number(row.at),
    kind: row.kind,
    seen: row.seen,
  }));
}

async function note(client: PoolClient, to: string, from: string, post: string, at: number, kind: string) {
  if (to === from) return;
  await client.query(
    `INSERT INTO notes (id, to_name, from_name, post, at, seen, kind) VALUES ($1,$2,$3,$4,$5,false,$6)`,
    [newId(), to, from, post, at, kind],
  );
  // The cut-off is one index probe, not a scan.
  await client.query(
    `DELETE FROM notes WHERE to_name = $1 AND at < (
       SELECT at FROM notes WHERE to_name = $1 ORDER BY at DESC OFFSET $2 LIMIT 1
     )`,
    [to, MAX_NOTES_KEEP - 1],
  );
}

export function newId(): string {
  return randomBytes(6).toString("base64url");
}

/** A picture's width and height in pixels. */
export type PhotoSize = [w: number, h: number];

function photoSize(jpeg: Buffer): PhotoSize | null {
  const size = jpegSize(jpeg);
  return size && [size.w, size.h];
}

/** A voice memo, checked by the route: its bytes, container, length, and shape. */
export type Memo = { bytes: Buffer; kind: AudioKind; ms: number; wave: string };

/** A post's or a reply's pictures, as the route checked them: each one's desktop and phone JPEG. */
export type Photos = { full: Buffer; small: Buffer }[];

export async function createPost(
  by: string,
  text: string,
  at: number,
  photos: Photos,
  memo: Memo | null = null,
  coins: Callout[] = [],
): Promise<{ wait: number } | Card> {
  return withFiles(photos, memo, (id, sizes) => insertPost(id, by, text, at, sizes, memo, coins));
}

/**
 * A new post's id, its files on disk under it, then its row. Files first, row
 * second: a row never points at pictures or a memo that are not on disk, and
 * the row lock is not held across disk writes. A post that does not happen,
 * refused or told to wait, takes its files with it.
 */
async function withFiles<T extends object>(
  photos: Photos,
  memo: Memo | null,
  insert: (id: string, sizes: (PhotoSize | null)[]) => Promise<T>,
): Promise<T> {
  const id = newId();
  const unwrite = () => {
    removePostPhotos(id, photos.length);
    if (memo) removePostAudio(id);
  };
  writePostPhotos(id, photos);
  let created: T;
  try {
    if (memo) writePostAudio(id, memo);
    // The desktop file's: the phone's is the same picture, smaller.
    created = await insert(id, photos.map((photo) => photoSize(photo.full)));
  } catch (err) {
    unwrite();
    throw err;
  }
  if ("wait" in created) unwrite();
  return created;
}

/** A post from an app's own account (src/apps/cow/social.ts): text only, dated `at`, never told to wait. */
export async function createBotPost(by: string, text: string, at: number, coins: Callout[]): Promise<Card> {
  const made = await insertPost(newId(), by, text, at, [], null, coins, false);
  if ("wait" in made) throw new Error("a bot post was told to wait");
  return made;
}

function insertPost(
  id: string,
  by: string,
  text: string,
  at: number,
  sizes: (PhotoSize | null)[],
  memo: Memo | null,
  coins: Callout[],
  limited = true,
): Promise<{ wait: number } | Card> {
  return tx(async (client) => {
    const row = await one<{ last_post: number; avatar_rev: number; mark: string | null }>(
      `SELECT last_post, avatar_rev, ${MARK("users")} AS mark FROM users WHERE name = $1 FOR UPDATE`,
      [by],
      client,
    );
    if (!row) throw new SocialError(401, "Log in first.");
    const wait = limited ? postWait(Number(row.last_post), at) : 0;
    if (wait > 0) return { wait };
    await client.query(
      "INSERT INTO posts (id, by_name, text, at, views, photos, audio, wave, coins, sizes) VALUES ($1,$2,$3,$4,0,$5,$6,$7,$8,$9)",
      // As JSON text: handed an array, pg would write a Postgres array.
      [id, by, text, at, sizes.length, memo?.ms ?? 0, memo?.wave ?? "", JSON.stringify(coins), JSON.stringify(sizes)],
    );
    await client.query("UPDATE users SET last_post = GREATEST(last_post, $2) WHERE name = $1", [by, at]);
    return {
      id, by, text, at, views: 0, replies: 0, saved: false, reposted: false,
      repost: null, replyTo: null, root: null, repostBy: null, originalRev: 0, avatarRev: row.avatar_rev,
      mark: row.mark ?? undefined, photos: sizes.length, audio: memo?.ms ?? 0, wave: memo?.wave ?? "", coins, sizes,
    };
  });
}

/**
 * A reply: a post of its own under the one it answers, or under the original
 * when that is a re-post, with pictures and a memo as a post has. Unlike a
 * post it does not wait ten minutes; a post takes MAX_REPLIES, and that is
 * the bound. The note opens the reply itself, which its page draws under what
 * it answers. `avatarRev` is the author's, which the caller already has.
 */
export async function addReply(
  by: string,
  avatarRev: number,
  postId: string,
  text: string,
  at: number,
  photos: Photos = [],
  memo: Memo | null = null,
  coins: Callout[] = [],
): Promise<Card> {
  return withFiles(photos, memo, (id, sizes) => insertReply(id, by, avatarRev, postId, text, at, sizes, memo, coins));
}

function insertReply(
  id: string,
  by: string,
  avatarRev: number,
  postId: string,
  text: string,
  at: number,
  sizes: (PhotoSize | null)[],
  memo: Memo | null,
  coins: Callout[],
): Promise<Card> {
  return tx(async (client) => {
    const target = await one<{ repost: string | null }>("SELECT repost FROM posts WHERE id = $1", [postId], client);
    if (!target) throw new SocialError(404, "That post is gone.");
    const replyTo = target.repost ?? postId;
    // Locked, so two replies racing for the last place cannot both have it.
    const parent = await one<{ by_name: string; root: string | null }>(
      "SELECT by_name, root FROM posts WHERE id = $1 FOR UPDATE",
      [replyTo],
      client,
    );
    if (!parent) throw new SocialError(404, "That post is gone.");
    const count = await one<{ n: number }>("SELECT count(*)::int AS n FROM posts WHERE reply_to = $1", [replyTo], client);
    if ((count?.n ?? 0) >= MAX_REPLIES) throw new SocialError(400, "This post has enough replies.");
    const root = parent.root ?? replyTo;
    await client.query(
      `INSERT INTO posts (id, by_name, text, at, views, photos, audio, wave, coins, sizes, reply_to, root)
       VALUES ($1,$2,$3,$4,0,$5,$6,$7,$8,$9,$10,$11)`,
      [
        id, by, text, at, sizes.length, memo?.ms ?? 0, memo?.wave ?? "",
        JSON.stringify(coins), JSON.stringify(sizes), replyTo, root,
      ],
    );
    await note(client, parent.by_name, by, id, at, "reply");
    return {
      id, by, text, at, views: 0, replies: 0, saved: false, reposted: false,
      repost: null, replyTo, root, repostBy: null, originalRev: 0, avatarRev,
      photos: sizes.length, audio: memo?.ms ?? 0, wave: memo?.wave ?? "", coins, sizes,
    };
  });
}

/** Who wrote a post: whom a reply to it or a re-post of it is news to. */
export async function authorOf(postId: string): Promise<string | null> {
  return (await one<{ by_name: string }>("SELECT by_name FROM posts WHERE id = $1", [postId]))?.by_name ?? null;
}

/** Save or unsave. Returns whether the post is saved afterwards. No notification. */
export async function toggleSave(by: string, postId: string, at: number): Promise<boolean> {
  return tx(async (client) => {
    const post = await one<{ at: number }>("SELECT at FROM posts WHERE id = $1", [postId], client);
    if (!post) throw new SocialError(404, "That post is gone.");
    const removed = await client.query("DELETE FROM saves WHERE post = $1 AND by_name = $2", [postId, by]);
    if (removed.rowCount) return false;
    // A second toggle racing this one lands here too; either way it is saved.
    await client.query(
      "INSERT INTO saves (post, by_name, at, post_at) VALUES ($1,$2,$3,$4) ON CONFLICT DO NOTHING",
      [postId, by, at, post.at],
    );
    return true;
  });
}

export async function repost(by: string, postId: string, at: number): Promise<void> {
  await tx(async (client) => {
    const post = await one<{ by_name: string; text: string; repost: string | null; photos: number; audio: number }>(
      "SELECT by_name, text, repost, photos, audio FROM posts WHERE id = $1",
      [postId],
      client,
    );
    if (!post) throw new SocialError(404, "That post is gone.");
    if (post.repost) throw new SocialError(400, "This is already a re-post.");
    // The unique index is the check, so two clicks cannot both get through.
    // The counts are copied so the timeline's filters, and their indexes, read
    // one row. The files stay the original's, under its id.
    const added = await client.query(
      `INSERT INTO posts (id, by_name, text, at, views, repost, photos, audio) VALUES ($1,$2,$3,$4,0,$5,$6,$7)
       ON CONFLICT DO NOTHING`,
      [newId(), by, post.text, at, postId, post.photos, post.audio],
    );
    if (!added.rowCount) throw new SocialError(400, "You already re-posted this.");
    await note(client, post.by_name, by, postId, at, "repost");
  });
}

/** How far up a post's page follows its thread before it skips to the first post. */
const ABOVE = 30;

/**
 * A post's page: the post, the thread above it when it is a reply, and its
 * replies, oldest first. `above` starts at the thread's first post and comes
 * down to the one this answers, the nearest ABOVE of them; past that, the
 * first post is followed straight by the rest, which the page draws as a
 * broken line. A re-post's page has its original's thread and replies.
 */
export async function openPost(
  id: string,
  who: string | null,
): Promise<{ post: Card; above: Card[]; replies: Card[] } | null> {
  const updated = await one<{ id: string }>("UPDATE posts SET views = views + 1 WHERE id = $1 RETURNING id", [id]);
  if (!updated) return null;
  const row = await one<CardRow>(`${CARD} WHERE p.id = $2`, [who, id]);
  if (!row) return null;
  const post = cardFrom(row);
  const [above, replies] = await Promise.all([
    threadAbove(post, who),
    many<CardRow>(`${CARD} WHERE p.reply_to = $2 ORDER BY p.at, p.id LIMIT $3`, [who, post.repost ?? post.id, MAX_REPLIES]),
  ]);
  return { post, above, replies: replies.map(cardFrom) };
}

async function threadAbove(post: Card, who: string | null): Promise<Card[]> {
  if (!post.replyTo) return [];
  const chain = await many<{ id: string }>(
    `WITH RECURSIVE up (id, n) AS (
       SELECT $1::text, 1
       UNION ALL
       SELECT p.reply_to, up.n + 1 FROM up JOIN posts p ON p.id = up.id WHERE p.reply_to IS NOT NULL AND up.n < $2
     )
     SELECT id FROM up ORDER BY n DESC`,
    [post.replyTo, ABOVE],
  );
  const ids = chain.map((row) => row.id);
  if (post.root && ids[0] !== post.root) ids.unshift(post.root);
  return cardsById(ids, who);
}

export async function markSeen(name: string): Promise<void> {
  await db().query("UPDATE notes SET seen = true WHERE to_name = $1 AND seen = false", [name]);
}

export async function friendList(
  name: string,
): Promise<{ name: string; bio: string; loc: string; avatarRev: number; mark?: string }[]> {
  const rows = await many<{ name: string; bio: string; loc: string; avatar_rev: number; mark: string | null }>(
    `SELECT u.name, u.bio, u.loc, u.avatar_rev, ${MARK("u")} AS mark
     FROM friends f JOIN users u ON u.name = f.friend
     WHERE f.owner = $1 ORDER BY u.name`,
    [name],
  );
  return rows.map((row) => ({ name: row.name, bio: row.bio, loc: row.loc, avatarRev: row.avatar_rev, mark: row.mark ?? undefined }));
}

/**
 * Usernames starting with `prefix`.
 *
 * The caller is left out. `friend` is whether they are already on that list.
 * The prefix is a name fragment, so `%` and `_` are matched literally.
 */
export async function searchUsers(
  owner: string,
  prefix: string,
): Promise<{ name: string; loc: string; avatarRev: number; mark?: string; friend: boolean }[]> {
  const pattern = `${prefix.replace(/[\\%_]/g, (ch) => `\\${ch}`)}%`;
  const rows = await many<{ name: string; loc: string; avatar_rev: number; mark: string | null; friend: boolean }>(
    `SELECT u.name, u.loc, u.avatar_rev, ${MARK("u")} AS mark,
            EXISTS (SELECT 1 FROM friends f WHERE f.owner = $2 AND f.friend = u.name) AS friend
     FROM users u
     WHERE u.name LIKE $1 ESCAPE '\\' AND u.name <> $2
     ORDER BY u.name
     LIMIT 8`,
    [pattern, owner],
  );
  return rows.map((row) => ({
    name: row.name,
    loc: row.loc,
    avatarRev: row.avatar_rev,
    mark: row.mark ?? undefined,
    friend: row.friend,
  }));
}

/** The games with a leaderboard. Each name is its table, so this list is all that ever reaches the SQL below. */
export type Game = "pinball" | "snake" | "slots";

export interface GameRow {
  name: string;
  score: number;
}

/** A game's leaderboard: best games first, the earlier of two equal ones ahead. */
export async function gameTop(game: Game, limit = 10): Promise<GameRow[]> {
  return many<GameRow>(`SELECT name, score FROM ${game} ORDER BY score DESC, at LIMIT $1`, [limit]);
}

/** An account's best game; 0 before its first. */
export async function gameBest(game: Game, name: string): Promise<number> {
  return (await one<{ score: number }>(`SELECT score FROM ${game} WHERE name = $1`, [name]))?.score ?? 0;
}

/** A finished game, kept only if it beats the account's best. */
export async function gameScore(game: Game, name: string, score: number): Promise<void> {
  await db().query(
    `INSERT INTO ${game} (name, score, at) VALUES ($1, $2, $3)
     ON CONFLICT (name) DO UPDATE SET score = EXCLUDED.score, at = EXCLUDED.at
     WHERE ${game}.score < EXCLUDED.score`,
    [name, score, Date.now()],
  );
}

export async function findPeople(
  prefix: string,
): Promise<{ name: string; bio: string; loc: string; avatarRev: number }[]> {
  const pattern = `${prefix.replace(/[\\%_]/g, (ch) => `\\${ch}`)}%`;
  const rows = await many<{ name: string; bio: string; loc: string; avatar_rev: number }>(
    `SELECT name, bio, loc, avatar_rev FROM users
     WHERE name LIKE $1 ESCAPE '\\'
     ORDER BY name = $2 DESC, name
     LIMIT 3`,
    [pattern, prefix],
  );
  return rows.map((row) => ({ name: row.name, bio: row.bio, loc: row.loc, avatarRev: row.avatar_rev }));
}

/**
 * Who posted most since `since`, busiest first, then most recent. Re-posts
 * count: they are what a follower would see. A range on posts_at_id, so it
 * reads the window's posts and nothing older.
 */
export async function busiestPosters(
  since: number,
  limit: number,
): Promise<{ name: string; bio: string; avatarRev: number; mark?: string; posts: number }[]> {
  const rows = await many<{ name: string; bio: string; avatar_rev: number; mark: string | null; posts: number }>(
    `SELECT u.name, u.bio, u.avatar_rev, ${MARK("u")} AS mark, n.posts FROM (
       SELECT by_name, count(*)::int AS posts, max(at) AS last FROM posts WHERE at > $1 GROUP BY by_name
     ) n JOIN users u ON u.name = n.by_name
     ORDER BY n.posts DESC, n.last DESC LIMIT $2`,
    [since, limit],
  );
  return rows.map((row) => ({ name: row.name, bio: row.bio, avatarRev: row.avatar_rev, mark: row.mark ?? undefined, posts: row.posts }));
}

/** What an automated account's place always reads. */
export const AUTOMATED = "Automated";

/** Mark `name` as an app's own account: the bot badge, and its place "Automated". */
export async function markAutomated(name: string): Promise<void> {
  await db().query("UPDATE users SET automated = true, loc = $2 WHERE name = $1", [name, AUTOMATED]);
}

/** Whether `address` is an automated account's wallet, which nobody pays. */
export async function automatedAddress(address: string): Promise<boolean> {
  return !!(await one<{ name: string }>("SELECT name FROM users WHERE address = $1 AND automated", [address]));
}

/** The automated accounts, for the top of Friends to add. */
export async function automatedPeople(): Promise<{ name: string; bio: string; avatarRev: number; mark?: string; posts: number; automated: true }[]> {
  const rows = await many<{ name: string; bio: string; avatar_rev: number; mark: string | null }>(
    `SELECT u.name, u.bio, u.avatar_rev, ${MARK("u")} AS mark FROM users u WHERE u.automated ORDER BY u.created`,
  );
  return rows.map((row) => ({ name: row.name, bio: row.bio, avatarRev: row.avatar_rev, mark: row.mark ?? undefined, posts: 0, automated: true }));
}

/** The names someone has added. The friends key leads with the owner, so this is one index range. */
export async function friendNames(owner: string): Promise<string[]> {
  const rows = await many<{ friend: string }>("SELECT friend FROM friends WHERE owner = $1", [owner]);
  return rows.map((row) => row.friend);
}

export async function addFriend(owner: string, friend: string): Promise<void> {
  await tx(async (client) => {
    const exists = await one<{ name: string }>("SELECT name FROM users WHERE name = $1", [friend], client);
    if (!exists) throw new SocialError(404, "No such person.");
    const already = await one<{ owner: string }>(
      "SELECT owner FROM friends WHERE owner = $1 AND friend = $2",
      [owner, friend],
      client,
    );
    if (already) return;
    const count = await one<{ n: number }>("SELECT count(*)::int AS n FROM friends WHERE owner = $1", [owner], client);
    if ((count?.n ?? 0) >= 200) throw new SocialError(400, "Friend list is full.");
    await client.query(
      "INSERT INTO friends (owner, friend) VALUES ($1,$2) ON CONFLICT DO NOTHING",
      [owner, friend],
    );
  });
}

export async function removeFriend(owner: string, friend: string): Promise<void> {
  await db().query("DELETE FROM friends WHERE owner = $1 AND friend = $2", [owner, friend]);
}

export async function updateProfile(name: string, bio: string | null, loc: string | null): Promise<void> {
  await db().query(
    `UPDATE users SET
       bio = COALESCE($2, bio),
       loc = CASE WHEN automated THEN '${AUTOMATED}' ELSE COALESCE($3, loc) END
     WHERE name = $1`,
    [name, bio, loc],
  );
}

export async function setPasskey(
  name: string,
  key: { id: string; cose: string; alg: number; count: number },
): Promise<void> {
  let res;
  try {
    res = await db().query(
      `UPDATE users SET passkey_id = $2, passkey_cose = $3, passkey_alg = $4, passkey_count = $5 WHERE name = $1`,
      [name, key.id, key.cose, key.alg, key.count],
    );
  } catch (err) {
    // users_passkey: that credential already belongs to someone.
    if ((err as { code?: string }).code === "23505") throw new SocialError(409, "That passkey is already in use.");
    throw err;
  }
  if (!res.rowCount) throw new SocialError(401, "Log in first.");
}

export async function setKeyBox(name: string, key: KeyBox): Promise<void> {
  await db().query(`UPDATE users SET key_iv = $2, key_tag = $3, key_ct = $4 WHERE name = $1`, [
    name,
    key.iv,
    key.tag,
    key.ct,
  ]);
}

/** Re-stretch a password and phrase that were sealed at an older cost. */
export async function reseal(
  name: string,
  pass: { salt: string; hash: string },
  box: { salt: string; iv: string; tag: string; ct: string },
): Promise<void> {
  await db().query(
    `UPDATE users SET pass_salt = $2, pass_hash = $3,
       phrase_salt = $4, phrase_iv = $5, phrase_tag = $6, phrase_ct = $7
     WHERE name = $1`,
    [name, pass.salt, pass.hash, box.salt, box.iv, box.tag, box.ct],
  );
}

/**
 * Take an account back with its phrase.
 *
 * New password, the phrase sealed under it, and the passkey removed: whoever
 * recovers may be locking out someone who had the old password and enrolled
 * their own key. Bumping the epoch ends every session signed before now.
 */
export async function recoverAccount(
  address: string,
  pass: { salt: string; hash: string },
  box: { salt: string; iv: string; tag: string; ct: string },
  key: KeyBox,
): Promise<User | null> {
  const row = await one<UserRow>(
    `UPDATE users SET pass_salt = $2, pass_hash = $3,
       phrase_salt = $4, phrase_iv = $5, phrase_tag = $6, phrase_ct = $7,
       passkey_id = NULL, passkey_cose = NULL, passkey_alg = NULL, passkey_count = NULL,
       key_iv = $8, key_tag = $9, key_ct = $10,
       epoch = epoch + 1
     WHERE address = $1
     RETURNING ${USER_COLS}`,
    [address, pass.salt, pass.hash, box.salt, box.iv, box.tag, box.ct, key.iv, key.tag, key.ct],
  );
  return row ? userFrom(row) : null;
}

/** Rejects a counter that did not move forward. A zero counter is stored as-is. */
export async function bumpPasskeyCount(name: string, count: number): Promise<void> {
  const res = await db().query(
    `UPDATE users SET passkey_count = CASE WHEN $2 = 0 THEN passkey_count ELSE $2 END
     WHERE name = $1 AND passkey_id IS NOT NULL
       AND ($2 = 0 OR $2 > COALESCE(passkey_count, 0))`,
    [name, count],
  );
  if (!res.rowCount) throw new SocialError(401, "Passkey was not accepted.");
}

/** Every cookie signed for this account so far stops working. */
export async function endSessions(name: string): Promise<void> {
  await db().query("UPDATE users SET epoch = epoch + 1 WHERE name = $1", [name]);
}

export async function bumpAvatar(name: string): Promise<number> {
  const row = await one<{ avatar_rev: number }>(
    "UPDATE users SET avatar_rev = avatar_rev + 1 WHERE name = $1 RETURNING avatar_rev",
    [name],
  );
  if (!row) throw new SocialError(401, "Log in first.");
  return row.avatar_rev;
}

export interface ChatKey {
  v: number;
  pub: string;
  cred: string;
  iv: string;
  ct: string;
}

export interface Message {
  id: string;
  from: string;
  at: number;
  /** Key versions of sender and recipient: which pair of keys this was sealed between. */
  kf: number;
  kt: number;
  iv: string;
  ct: string;
  photos: number;
  /** A voice memo's length and shape, sealed (IV, then AES-GCM); "" without one. The recording is a file. */
  memo: string;
  /** A $UTCC payment from `from` to the other: base units and its transaction. Nothing is sealed on one. */
  pay?: { amount: string; sig: string };
}

export interface Chat {
  with: string;
  avatarRev: number;
  mark?: string;
  at: number;
  unread: number;
  pub: string | null;
  last: Message;
}

type MessageRow = {
  id: string;
  from_name: string;
  at: number;
  kf: number;
  kt: number;
  iv: string;
  ct: string;
  photos: number;
  memo: string;
  pay: string;
};

const MESSAGE_COLS = "m.id, m.from_name, m.at, m.kf, m.kt, m.iv, m.ct, m.photos, m.memo, m.pay";

function messageFrom(row: MessageRow): Message {
  return {
    id: row.id,
    from: row.from_name,
    at: Number(row.at),
    kf: row.kf,
    kt: row.kt,
    iv: row.iv,
    ct: row.ct,
    photos: row.photos,
    memo: row.memo,
    ...(row.pay ? { pay: JSON.parse(row.pay) as { amount: string; sig: string } } : {}),
  };
}

function pairOf(a: string, b: string): string {
  return a < b ? `${a}:${b}` : `${b}:${a}`;
}

/** The newest key, sealed box included. Only its owner is shown the box. */
export async function chatKey(name: string): Promise<ChatKey | null> {
  return one<ChatKey>(
    "SELECT v, pub, cred, iv, ct FROM chat_keys WHERE name = $1 ORDER BY v DESC LIMIT 1",
    [name],
  );
}

/** Every public key a person has had. Older messages were sealed to older ones. */
export async function chatKeys(name: string): Promise<{ v: number; pub: string }[]> {
  return many<{ v: number; pub: string }>("SELECT v, pub FROM chat_keys WHERE name = $1 ORDER BY v", [name]);
}

/**
 * Messenger for an automated account (src/apps/cow/social.ts): a key the
 * server makes and keeps sealed under its own key, marked cred 'server', so
 * the admins who run the account can read its inbox (routes.ts /ck/server).
 * Its messages are not end to end; the chat says so to whoever writes to it.
 */
export async function ensureServerChatKey(name: string, seal: (text: string) => { iv: string; tag: string; ct: string }): Promise<void> {
  if (await chatKey(name)) return;
  const { publicKey, privateKey } = generateKeyPairSync("ec", { namedCurve: "P-256" });
  const jwk = publicKey.export({ format: "jwk" });
  const pub = Buffer.concat([Buffer.from([4]), Buffer.from(jwk.x!, "base64url"), Buffer.from(jwk.y!, "base64url")]).toString("base64url");
  const pkcs8 = (privateKey.export({ type: "pkcs8", format: "der" }) as Buffer).toString("base64url");
  await addChatKey(name, { pub, cred: "server", iv: "", ct: JSON.stringify(seal(pkcs8)) }, Date.now());
}

export async function addChatKey(
  name: string,
  key: { pub: string; cred: string; iv: string; ct: string },
  at: number,
): Promise<number> {
  return tx(async (client) => {
    // The user row is the lock, so two devices turning Messenger on get two versions, not one.
    const user = await one<{ name: string }>("SELECT name FROM users WHERE name = $1 FOR UPDATE", [name], client);
    if (!user) throw new SocialError(401, "Log in first.");
    const row = await one<{ v: number }>(
      "SELECT COALESCE(max(v), 0) + 1 AS v FROM chat_keys WHERE name = $1",
      [name],
      client,
    );
    const v = row?.v ?? 1;
    await client.query(
      "INSERT INTO chat_keys (name, v, pub, cred, iv, ct, at) VALUES ($1,$2,$3,$4,$5,$6,$7)",
      [name, v, key.pub, key.cred, key.iv, key.ct, at],
    );
    return v;
  });
}

/**
 * Write a message, move both sidebars to it, and drop what is past
 * MAX_CHAT_KEEP in the conversation. Hands back what was dropped, whose files go.
 */
async function putMessage(client: PoolClient, to: string, m: Message): Promise<{ id: string; photos: number; audio: boolean }[]> {
  const pair = pairOf(m.from, to);
  await client.query(
    `INSERT INTO messages (id, pair, from_name, to_name, at, kf, kt, iv, ct, photos, memo, pay)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12)`,
    [m.id, pair, m.from, to, m.at, m.kf, m.kt, m.iv, m.ct, m.photos, m.memo, m.pay ? JSON.stringify(m.pay) : ""],
  );
  await client.query(
    `INSERT INTO chats (owner, peer, at, last, unread) VALUES ($1,$2,$3,$4,0), ($2,$1,$3,$4,1)
     ON CONFLICT (owner, peer) DO UPDATE SET at = EXCLUDED.at, last = EXCLUDED.last,
       unread = chats.unread + EXCLUDED.unread`,
    [m.from, to, m.at, m.id],
  );
  const dropped = await client.query<{ id: string; photos: number; audio: boolean }>(
    `DELETE FROM messages WHERE pair = $1 AND (at, id) < (
       SELECT at, id FROM messages WHERE pair = $1 ORDER BY at DESC, id DESC OFFSET $2 LIMIT 1
     ) RETURNING id, photos, memo <> '' AS audio`,
    [pair, MAX_CHAT_KEEP - 1],
  );
  return dropped.rows;
}

/**
 * A $UTCC payment one account sent another, in their conversation, as the
 * server sent it (routes /send). Needs no Messenger key on either side: it
 * is not sealed, the chain already shows it.
 */
export async function postPayment(from: string, to: string, pay: { amount: string; sig: string }, at: number): Promise<Message> {
  const message: Message = { id: newId(), from, at, kf: 0, kt: 0, iv: "", ct: "", photos: 0, memo: "", pay };
  const dropped = await tx((client) => putMessage(client, to, message));
  for (const gone of dropped) {
    removeChatPhotos(gone.id, gone.photos);
    if (gone.audio) removeChatAudio(gone.id);
  }
  return message;
}

/**
 * One message, and both sidebars.
 *
 * The versions have to be the newest on both sides: a message sealed to a
 * key its recipient has since replaced could never be opened, so it is
 * refused and the sender fetches the new key. Past MAX_CHAT_KEEP in one
 * conversation the oldest go, with their photos and memos.
 *
 * `audio` is the sealed recording, given with `sealed.memo` or not at all.
 */
export async function sendMessage(
  from: string,
  to: string,
  sealed: { kf: number; kt: number; iv: string; ct: string; memo: string },
  photos: Buffer[],
  audio: Buffer | null,
  at: number,
): Promise<Message | { stale: true }> {
  const id = newId();
  const unwrite = () => {
    removeChatPhotos(id, photos.length);
    if (audio) removeChatAudio(id);
  };
  let result: { message: Message; dropped: { id: string; photos: number; audio: boolean }[] } | { stale: true };
  try {
    writeChatPhotos(id, photos);
    if (audio) writeChatAudio(id, audio);
    result = await tx(async (client) => {
      const keys = await client.query<{ name: string; v: number }>(
        "SELECT name, max(v) AS v FROM chat_keys WHERE name = ANY($1) GROUP BY name",
        [[from, to]],
      );
      const current = new Map(keys.rows.map((row) => [row.name, row.v]));
      if (current.get(from) !== sealed.kf || current.get(to) !== sealed.kt) return { stale: true as const };
      const message = { id, from, at, kf: sealed.kf, kt: sealed.kt, iv: sealed.iv, ct: sealed.ct, photos: photos.length, memo: sealed.memo };
      return { message, dropped: await putMessage(client, to, message) };
    });
  } catch (err) {
    unwrite();
    throw err;
  }
  if ("stale" in result) {
    unwrite();
    return result;
  }
  for (const gone of result.dropped) {
    removeChatPhotos(gone.id, gone.photos);
    if (gone.audio) removeChatAudio(gone.id);
  }
  return result.message;
}

/**
 * `chats.at` is always its last message's time, so `m.at` stands for both.
 * `pub` is the other person's key that message was sealed with, which is
 * all the sidebar needs to show a preview.
 */
const CHAT_ROW = `
  SELECT c.peer, c.unread, u.avatar_rev, ${MARK("u")} AS mark, k.pub, ${MESSAGE_COLS}
  FROM chats c
  JOIN users u ON u.name = c.peer
  JOIN messages m ON m.id = c.last
  LEFT JOIN chat_keys k ON k.name = c.peer AND k.v = CASE WHEN m.from_name = c.peer THEN m.kf ELSE m.kt END
`;

type ChatRow = MessageRow & { peer: string; unread: number; avatar_rev: number; mark: string | null; pub: string | null };

function chatFrom(row: ChatRow): Chat {
  return {
    with: row.peer,
    avatarRev: row.avatar_rev,
    mark: row.mark ?? undefined,
    at: Number(row.at),
    unread: row.unread,
    pub: row.pub,
    last: messageFrom(row),
  };
}

/**
 * The sidebar. `before` pages back through it. `after` is the poll: every
 * conversation that moved at or after that time, which the client merges.
 */
export async function chatList(
  owner: string,
  opts: { before?: { at: number; peer: string } | null; after?: number | null },
): Promise<{ chats: Chat[]; next: { at: number; peer: string } | null }> {
  if (opts.after != null) {
    const rows = await many<ChatRow>(
      `${CHAT_ROW} WHERE c.owner = $1 AND c.at >= $2 ORDER BY c.at DESC, c.peer DESC LIMIT 50`,
      [owner, opts.after],
    );
    return { chats: rows.map(chatFrom), next: null };
  }
  const params: unknown[] = [owner];
  let where = "WHERE c.owner = $1";
  if (opts.before) {
    params.push(opts.before.at, opts.before.peer);
    where += " AND (c.at, c.peer) < ($2::bigint, $3::text)";
  }
  params.push(CHAT_PAGE + 1);
  const rows = await many<ChatRow>(
    `${CHAT_ROW} ${where} ORDER BY c.at DESC, c.peer DESC LIMIT $${params.length}`,
    params,
  );
  const more = rows.length > CHAT_PAGE;
  const page = more ? rows.slice(0, CHAT_PAGE) : rows;
  const last = page[page.length - 1];
  return {
    chats: page.map(chatFrom),
    next: more && last ? { at: Number(last.at), peer: last.peer } : null,
  };
}

/**
 * One conversation, oldest first. With no cursor it is the newest page;
 * `before` is the page above it; `after` is the poll. Reading the newest
 * messages marks the conversation read.
 */
export async function thread(
  owner: string,
  peer: string,
  opts: { before?: { at: number; id: string } | null; after?: { at: number; id: string } | null },
): Promise<{ messages: Message[]; next: { at: number; id: string } | null }> {
  const pair = pairOf(owner, peer);
  let rows: MessageRow[];
  let more = false;
  if (opts.after) {
    rows = await many<MessageRow>(
      `SELECT ${MESSAGE_COLS} FROM messages m
       WHERE m.pair = $1 AND (m.at, m.id) > ($2::bigint, $3::text)
       ORDER BY m.at, m.id LIMIT 200`,
      [pair, opts.after.at, opts.after.id],
    );
  } else {
    const params: unknown[] = [pair];
    let where = "WHERE m.pair = $1";
    if (opts.before) {
      params.push(opts.before.at, opts.before.id);
      where += " AND (m.at, m.id) < ($2::bigint, $3::text)";
    }
    params.push(CHAT_PAGE + 1);
    rows = await many<MessageRow>(
      `SELECT ${MESSAGE_COLS} FROM messages m ${where}
       ORDER BY m.at DESC, m.id DESC LIMIT $${params.length}`,
      params,
    );
    more = rows.length > CHAT_PAGE;
    if (more) rows = rows.slice(0, CHAT_PAGE);
    rows.reverse();
  }
  if (!opts.before) {
    await db().query("UPDATE chats SET unread = 0 WHERE owner = $1 AND peer = $2 AND unread > 0", [owner, peer]);
  }
  const first = rows[0];
  return {
    messages: rows.map(messageFrom),
    next: more && first ? { at: Number(first.at), id: first.id } : null,
  };
}

/** How many photos a message has, when `viewer` is one of its two people. */
export async function chatPhotoCount(id: string, viewer: string): Promise<number> {
  const row = await one<{ photos: number }>(
    "SELECT photos FROM messages WHERE id = $1 AND (from_name = $2 OR to_name = $2)",
    [id, viewer],
  );
  return row?.photos ?? 0;
}

/** Whether a message has a voice memo, when `viewer` is one of its two people. */
export async function chatHasAudio(id: string, viewer: string): Promise<boolean> {
  const row = await one<{ id: string }>(
    "SELECT id FROM messages WHERE id = $1 AND (from_name = $2 OR to_name = $2) AND memo <> ''",
    [id, viewer],
  );
  return !!row;
}

export interface AdKeyword {
  keyword: string;
  /** Cents paid for this keyword, and cents its impressions have used. */
  budget: number;
  spent: number;
  /** Impressions, and how many of them were in a timeline. */
  shown: number;
  social: number;
}

export interface Ad {
  id: string;
  owner: string;
  /** The campaign's code: every payment for it carries this memo. */
  memo: string;
  /** The owner's picture and what they wear after their name, for the ad as a post. */
  ownerRev: number;
  ownerMark?: string;
  status: "pending" | "active";
  cta: string;
  title: string;
  body: string;
  url: string;
  devices: AdDevices;
  /** Cents per impression. */
  bid: number;
  /** The banner's revision; 0 without one. */
  banner: number;
  created: number;
  at: number;
  keywords: AdKeyword[];
}

/** What an ad says, where it goes, and where and at what bid it runs. */
export type AdCreative = Pick<Ad, "cta" | "title" | "body" | "url" | "devices" | "bid">;

/** The cents each keyword gains once an order is paid. */
export type AdPlan = { keyword: string; cents: number }[];

export interface AdOrder {
  id: string;
  ad: string;
  /** The ad's title, for a receipt. */
  title: string;
  reference: string;
  /** The ad's memo. */
  memo: string;
  payTo: string;
  /** What the keywords gain, and what to pay for it: USDC in millionths, SOL at checkout's price or null. */
  cents: number;
  usdc: number;
  lamports: number | null;
  at: number;
  paidAt: number | null;
  /** The transfer that paid it, and how it was told apart from every other. */
  signature: string | null;
  fund: "sol" | "usdc" | null;
  received: number | null;
  payer: string | null;
  matched: "memo" | "reference" | "amount" | null;
}

/** How a transfer paid an order. */
export type Payment = Pick<AdOrder, "signature" | "fund" | "received" | "payer" | "matched">;

type AdRow = Omit<Ad, "ownerRev" | "ownerMark"> & { owner_rev: number; owner_mark: string | null };

const AD_SELECT = `
  SELECT a.id, a.owner, a.memo, u.avatar_rev AS owner_rev, ${MARK("u")} AS owner_mark, a.status, a.cta, a.title, a.body, a.url, a.devices, a.bid,
         a.banner, a.created, a.at,
         COALESCE((SELECT json_agg(json_build_object('keyword', k.keyword, 'budget', k.budget,
                     'spent', k.spent, 'shown', k.shown, 'social', k.social) ORDER BY k.keyword)
                   FROM ad_keywords k WHERE k.ad = a.id), '[]') AS keywords
  FROM ads a JOIN users u ON u.name = a.owner`;

function adFrom({ owner_rev, owner_mark, ...row }: AdRow): Ad {
  return { ...row, ownerRev: owner_rev, ownerMark: owner_mark ?? undefined, created: Number(row.created), at: Number(row.at) };
}

type OrderRow = {
  id: string;
  ad: string;
  title: string;
  reference: string;
  memo: string;
  pay_to: string;
  cents: number;
  usdc: number | null;
  lamports: number | null;
  at: number;
  paid_at: number | null;
  signature: string | null;
  fund: "sol" | "usdc" | null;
  received: number | null;
  payer: string | null;
  matched: "memo" | "reference" | "amount" | null;
};

const ORDER_SELECT = `
  SELECT o.id, o.ad, a.title, o.reference, a.memo, o.pay_to, o.cents, o.usdc, o.lamports, o.at, o.paid_at,
         o.signature, o.fund, o.received, o.payer, o.matched
  FROM ad_orders o JOIN ads a ON a.id = o.ad`;

const big = (value: number | null) => (value == null ? null : Number(value));

function orderFrom(row: OrderRow): AdOrder {
  return {
    id: row.id,
    ad: row.ad,
    title: row.title,
    reference: row.reference,
    memo: row.memo,
    payTo: row.pay_to,
    cents: row.cents,
    // Orders from before the exact amount was kept asked for the cents alone.
    usdc: big(row.usdc) ?? row.cents * 10_000,
    lamports: big(row.lamports),
    at: Number(row.at),
    paidAt: big(row.paid_at),
    signature: row.signature,
    fund: row.fund,
    received: big(row.received),
    payer: row.payer,
    matched: row.matched,
  };
}

/** Someone's ads, newest first. Pending ones are left out: nothing was paid for them. */
export async function adsBy(owner: string): Promise<Ad[]> {
  const rows = await many<AdRow>(`${AD_SELECT} WHERE a.owner = $1 AND a.status = 'active' ORDER BY a.created DESC`, [owner]);
  return rows.map(adFrom);
}

export async function getAd(id: string): Promise<Ad | null> {
  const row = await one<AdRow>(`${AD_SELECT} WHERE a.id = $1`, [id]);
  return row ? adFrom(row) : null;
}

/** Every paid ad with budget left on a keyword: what search serves from memory. */
export async function liveAds(): Promise<Ad[]> {
  const rows = await many<AdRow>(
    `${AD_SELECT} WHERE a.status = 'active'
       AND EXISTS (SELECT 1 FROM ad_keywords k WHERE k.ad = a.id AND k.spent < k.budget)`,
  );
  return rows.map(adFrom);
}

/**
 * A new ad, or new words, keywords and banner on one of yours, and the order
 * that pays for what `plan` adds. A keyword with budget left stays, since
 * paid budget is never withdrawn, and a keyword with none needs at least
 * `minimum` in the plan. `banner` is a new one, null for none, or "keep".
 */
export async function saveAd(input: {
  id: string | null;
  owner: string;
  creative: AdCreative;
  keywords: string[];
  plan: AdPlan;
  minimum: number;
  banner: { full: Buffer; small: Buffer } | null | "keep";
  codes: { reference: string; memo: string };
  /** What the order asks for, when the plan adds anything. */
  pay: { to: string; usdc: number; lamports: number | null } | null;
  /** An open order for the same plan made since then is shown again, rather than a second one made. */
  reuse: number;
  at: number;
}): Promise<{ ad: Ad; order: AdOrder | null }> {
  const id = input.id ?? newId();
  const { creative: c, at } = input;
  const cents = input.plan.reduce((sum, item) => sum + item.cents, 0);
  const saved = await tx(async (client) => {
    let rev = 0;
    let had = new Map<string, { budget: number; spent: number }>();
    if (input.id) {
      const row = await one<{ owner: string; banner: number }>(
        "SELECT owner, banner FROM ads WHERE id = $1 FOR UPDATE",
        [id],
        client,
      );
      if (!row || row.owner !== input.owner) throw new SocialError(404, "No such ad.");
      rev = row.banner;
      const kept = await client.query("SELECT keyword, budget, spent FROM ad_keywords WHERE ad = $1", [id]);
      had = new Map(kept.rows.map((k) => [k.keyword, { budget: k.budget, spent: k.spent }]));
    }
    const adding = new Map(input.plan.map((item) => [item.keyword, item.cents]));
    for (const [keyword, money] of had) {
      if (!input.keywords.includes(keyword) && money.budget > money.spent) {
        throw new SocialError(400, `“${keyword}” has budget left, so it stays.`);
      }
    }
    for (const keyword of input.keywords) {
      if (!had.get(keyword)?.budget && (adding.get(keyword) ?? 0) < input.minimum) {
        throw new SocialError(400, `Give “${keyword}” a budget of at least $${input.minimum / 100}.`);
      }
    }
    const banner = input.banner === "keep" ? rev : input.banner ? rev + 1 : 0;
    if (input.id) {
      await client.query(
        `UPDATE ads SET cta = $2, title = $3, body = $4, url = $5, devices = $6, bid = $7, banner = $8, at = $9
         WHERE id = $1`,
        [id, c.cta, c.title, c.body, c.url, c.devices, c.bid, banner, at],
      );
      await client.query("DELETE FROM ad_keywords WHERE ad = $1 AND NOT (keyword = ANY($2::text[]))", [id, input.keywords]);
    } else {
      await client.query(
        `INSERT INTO ads (id, owner, memo, cta, title, body, url, devices, bid, banner, created, at)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$11)`,
        [id, input.owner, input.codes.memo, c.cta, c.title, c.body, c.url, c.devices, c.bid, banner, at],
      );
    }
    await client.query(
      `INSERT INTO ad_keywords (ad, keyword) SELECT $1, unnest($2::text[]) ON CONFLICT DO NOTHING`,
      [id, input.keywords],
    );
    if (!cents || !input.pay) return null;
    const plan = JSON.stringify(input.plan);
    const same = await one<{ id: string }>(
      `SELECT id FROM ad_orders WHERE ad = $1 AND paid_at IS NULL AND at >= $2 AND pay_to = $3 AND plan = $4::jsonb
       ORDER BY at DESC LIMIT 1`,
      [id, input.reuse, input.pay.to, plan],
      client,
    );
    const orderId = same?.id ?? newId();
    if (!same) {
      await client.query(
        `INSERT INTO ad_orders (id, ad, reference, pay_to, cents, usdc, lamports, plan, at)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)`,
        [orderId, id, input.codes.reference, input.pay.to, cents, input.pay.usdc, input.pay.lamports, plan, at],
      );
    }
    const order = await one<OrderRow>(`${ORDER_SELECT} WHERE o.id = $1`, [orderId], client);
    return order && orderFrom(order);
  });
  if (input.banner && input.banner !== "keep") writeBanner(id, input.banner);
  else if (!input.banner) removeBanner(id);
  const ad = await getAd(id);
  if (!ad) throw new SocialError(404, "No such ad.");
  return { ad, order: saved };
}

/**
 * Credit a paid order, once: its keywords gain their cents, the ad runs, and
 * the receipt keeps the transfer. False if the order or the transfer was
 * already used.
 */
export async function payOrder(id: string, paid: Payment, at: number): Promise<boolean> {
  return tx(async (client) => {
    const order = await one<{ ad: string; plan: AdPlan }>(
      `SELECT ad, plan FROM ad_orders WHERE id = $1 AND paid_at IS NULL
         AND NOT EXISTS (SELECT 1 FROM ad_orders u WHERE u.signature = $2)
         AND NOT EXISTS (SELECT 1 FROM shop_orders u WHERE u.signature = $2)
       FOR UPDATE`,
      [id, paid.signature],
      client,
    );
    if (!order) return false;
    await client.query(
      `UPDATE ad_orders SET paid_at = $2, signature = $3, fund = $4, received = $5, payer = $6, matched = $7
       WHERE id = $1`,
      [id, at, paid.signature, paid.fund, paid.received, paid.payer, paid.matched],
    );
    await client.query(
      `INSERT INTO ad_keywords (ad, keyword, budget)
       SELECT $1, p.keyword, p.cents FROM jsonb_to_recordset($2::jsonb) AS p(keyword text, cents integer)
       ON CONFLICT (ad, keyword) DO UPDATE SET budget = ad_keywords.budget + EXCLUDED.budget`,
      [order.ad, JSON.stringify(order.plan)],
    );
    await client.query("UPDATE ads SET status = 'active' WHERE id = $1", [order.ad]);
    return true;
  });
}

/** Orders made since `since` and not yet paid: the ones worth looking for on chain. */
export async function openOrders(since: number): Promise<AdOrder[]> {
  const rows = await many<OrderRow>(`${ORDER_SELECT} WHERE o.paid_at IS NULL AND o.at >= $1 ORDER BY o.at DESC`, [since]);
  return rows.map(orderFrom);
}

/** Every checkout of `owner`'s ads, paid or not, newest first: their receipts. */
export async function receiptsOf(owner: string): Promise<AdOrder[]> {
  const rows = await many<OrderRow>(`${ORDER_SELECT} WHERE a.owner = $1 ORDER BY o.at DESC LIMIT 200`, [owner]);
  return rows.map(orderFrom);
}

export async function receiptCount(owner: string): Promise<number> {
  const row = await one<{ n: number }>(
    "SELECT count(*)::int AS n FROM ad_orders o JOIN ads a ON a.id = o.ad WHERE a.owner = $1",
    [owner],
  );
  return row?.n ?? 0;
}

/** One of `owner`'s orders, for the dialog waiting on it. */
export async function orderOf(id: string, owner: string): Promise<AdOrder | null> {
  const row = await one<OrderRow>(`${ORDER_SELECT} WHERE o.id = $1 AND a.owner = $2`, [id, owner]);
  return row ? orderFrom(row) : null;
}

/** Impressions served, a batch at a time. Spending stops at the budget whatever arrives. */
export async function addImpressions(
  rows: { ad: string; keyword: string; cents: number; shown: number; social: number }[],
): Promise<void> {
  if (!rows.length) return;
  await db().query(
    `UPDATE ad_keywords k
     SET spent = LEAST(k.budget, k.spent + v.cents), shown = k.shown + v.shown, social = k.social + v.social
     FROM unnest($1::text[], $2::text[], $3::int[], $4::int[], $5::int[]) AS v(ad, keyword, cents, shown, social)
     WHERE k.ad = v.ad AND k.keyword = v.keyword`,
    [
      rows.map((r) => r.ad),
      rows.map((r) => r.keyword),
      rows.map((r) => r.cents),
      rows.map((r) => r.shown),
      rows.map((r) => r.social),
    ],
  );
}

/** The post a person's timeline ad is now picked from. */
export async function setAdTopic(name: string, text: string, at: number): Promise<void> {
  await db().query(
    `INSERT INTO ad_topics (name, text, at) VALUES ($1, $2, $3)
     ON CONFLICT (name) DO UPDATE SET text = EXCLUDED.text, at = EXCLUDED.at`,
    [name, text, at],
  );
}

export async function adTopic(name: string): Promise<string> {
  return (await one<{ text: string }>("SELECT text FROM ad_topics WHERE name = $1", [name]))?.text ?? "";
}

/** Ads never paid for, with no order since `before`, and their banners. */
export async function sweepAds(before: number): Promise<void> {
  const rows = await many<{ id: string; banner: number }>(
    `DELETE FROM ads a WHERE a.status = 'pending' AND a.at < $1
       AND NOT EXISTS (SELECT 1 FROM ad_orders o WHERE o.ad = a.id AND o.at >= $1)
     RETURNING a.id, a.banner`,
    [before],
  );
  for (const row of rows) if (row.banner) removeBanner(row.id);
}

/** A checkout for one Shop pack (src/social/shop.ts), as a receipt. */
export interface ShopOrder {
  id: string;
  /** Who checked out, and who the pack is for: the same, or a gift. */
  name: string;
  forName: string;
  pack: Pack;
  reference: string;
  memo: string;
  payTo: string;
  cents: number;
  usdc: number;
  lamports: number | null;
  at: number;
  paidAt: number | null;
}

type ShopOrderRow = Omit<ShopOrder, "payTo" | "paidAt" | "forName"> & { pay_to: string; paid_at: number | null; for_name: string };

const SHOP_ORDER = "SELECT id, name, for_name, pack, reference, memo, pay_to, cents, usdc, lamports, at, paid_at FROM shop_orders";

function shopOrderFrom({ pay_to, paid_at, for_name, ...row }: ShopOrderRow): ShopOrder {
  return {
    ...row,
    forName: for_name,
    usdc: Number(row.usdc),
    lamports: big(row.lamports),
    at: Number(row.at),
    payTo: pay_to,
    paidAt: big(paid_at),
  };
}

/** The packs `name` owns: bought, given, or unlocked by an admin. */
export async function ownedPacks(name: string): Promise<Pack[]> {
  const rows = await many<{ pack: Pack }>("SELECT DISTINCT pack FROM shop_orders WHERE for_name = $1 AND paid_at IS NOT NULL", [name]);
  return rows.map((row) => row.pack);
}

/** Refused when `forName` is no one, or already owns `pack`. Run inside the order's transaction. */
async function canHave(client: PoolClient, forName: string, pack: Pack, gift: boolean): Promise<void> {
  // Locked, so two checkouts for the same person cannot both pass this.
  const user = await one<{ name: string }>("SELECT name FROM users WHERE name = $1 FOR UPDATE", [forName], client);
  if (!user) throw new SocialError(404, "No such person.");
  const owned = await one<{ id: string }>(
    "SELECT id FROM shop_orders WHERE for_name = $1 AND pack = $2 AND paid_at IS NOT NULL LIMIT 1",
    [forName, pack],
    client,
  );
  if (owned) throw new SocialError(409, gift ? `${forName} has this already.` : "You have this already.");
}

/**
 * The order that pays for `pack`, for `forName` (a gift) or the buyer: an open
 * one for the same made since `reuse` is shown again, as an ad's is, so a
 * second press does not ask a second amount.
 */
export async function openShopOrder(input: {
  name: string;
  forName?: string;
  pack: Pack;
  cents: number;
  codes: { reference: string; memo: string };
  pay: { to: string; usdc: number; lamports: number | null };
  reuse: number;
  at: number;
}): Promise<ShopOrder> {
  const forName = input.forName ?? input.name;
  return tx(async (client) => {
    await canHave(client, forName, input.pack, forName !== input.name);
    const same = await one<ShopOrderRow>(
      `${SHOP_ORDER} WHERE name = $1 AND for_name = $2 AND pack = $3 AND paid_at IS NULL AND at >= $4 AND pay_to = $5
       ORDER BY at DESC LIMIT 1`,
      [input.name, forName, input.pack, input.reuse, input.pay.to],
      client,
    );
    if (same) return shopOrderFrom(same);
    const id = newId();
    await client.query(
      `INSERT INTO shop_orders (id, name, for_name, pack, reference, memo, pay_to, cents, usdc, lamports, at)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)`,
      [id, input.name, forName, input.pack, input.codes.reference, input.codes.memo, input.pay.to, input.cents, input.pay.usdc, input.pay.lamports, input.at],
    );
    const row = await one<ShopOrderRow>(`${SHOP_ORDER} WHERE id = $1`, [id], client);
    return shopOrderFrom(row!);
  });
}

/**
 * An admin's unlock: `pack` owned by `forName` at once, kept as an order paid
 * for nothing so ownership has one source and the unlock its receipt.
 */
export async function grantPack(admin: string, forName: string, pack: Pack, reference: string, at: number): Promise<void> {
  await tx(async (client) => {
    await canHave(client, forName, pack, forName !== admin);
    await client.query(
      `INSERT INTO shop_orders (id, name, for_name, pack, reference, memo, pay_to, cents, usdc, at, paid_at, payer, matched)
       VALUES ($1,$2,$3,$4,$5,'',  '',0,0,$6,$6,$2,'admin')`,
      [newId(), admin, forName, pack, reference, at],
    );
  });
}

/** Credit a paid Shop order, once: the pack is owned. False if the order or the transfer was already used. */
export async function payShopOrder(id: string, paid: Payment, at: number): Promise<boolean> {
  const res = await db().query(
    `UPDATE shop_orders SET paid_at = $2, signature = $3, fund = $4, received = $5, payer = $6, matched = $7
     WHERE id = $1 AND paid_at IS NULL
       AND NOT EXISTS (SELECT 1 FROM ad_orders u WHERE u.signature = $3)
       AND NOT EXISTS (SELECT 1 FROM shop_orders u WHERE u.signature = $3)`,
    [id, at, paid.signature, paid.fund, paid.received, paid.payer, paid.matched],
  );
  return res.rowCount === 1;
}

/** Shop orders made since `since` and not yet paid. */
export async function openShopOrders(since: number): Promise<ShopOrder[]> {
  const rows = await many<ShopOrderRow>(`${SHOP_ORDER} WHERE paid_at IS NULL AND at >= $1 ORDER BY at DESC`, [since]);
  return rows.map(shopOrderFrom);
}

/** One of `name`'s Shop orders, for the dialog waiting on it. */
export async function shopOrderOf(id: string, name: string): Promise<ShopOrder | null> {
  const row = await one<ShopOrderRow>(`${SHOP_ORDER} WHERE id = $1 AND name = $2`, [id, name]);
  return row ? shopOrderFrom(row) : null;
}

/** What `name` wears after their name from now on; the caller has checked they own it. */
export async function wear(name: string, badge: string, status: string): Promise<void> {
  await db().query("UPDATE users SET badge = $2, status = $3 WHERE name = $1", [name, badge, status]);
}

/** A new picture of their own: its revision, which a badge already showing the old one moves to. */
export async function bumpBadge(name: string): Promise<number> {
  const row = await one<{ badge_rev: number }>(
    `UPDATE users SET badge_rev = badge_rev + 1,
       badge = CASE WHEN badge LIKE 'u%' THEN 'u' || (badge_rev + 1) ELSE badge END
     WHERE name = $1 RETURNING badge_rev`,
    [name],
  );
  if (!row) throw new SocialError(401, "Log in first.");
  return row.badge_rev;
}

// —— Fruit Slots (src/social/slots.ts) ——

/** A game of slots as stored. `seed` never leaves the server while `endedAt` is null (routes.ts slotView). */
export interface SlotGame {
  id: string;
  seed: string;
  commit: string;
  credits: number;
  spins: number;
  /** Where the reels stopped on the last spin; empty before the first. */
  stops: number[];
  bet: number;
  win: number;
  /** The highest the balance has been: the game's score on the board. */
  peak: number;
  at: number;
  endedAt: number | null;
}

type SlotGameRow = Omit<SlotGame, "stops" | "endedAt"> & { stops: string; ended_at: number | null };

const SLOT_GAME = "SELECT id, seed, commit, credits, spins, stops, bet, win, peak, at, ended_at FROM slot_games";

function slotGameFrom({ stops, ended_at, ...row }: SlotGameRow): SlotGame {
  return { ...row, stops: stops ? stops.split(",").map(Number) : [], at: Number(row.at), endedAt: big(ended_at) };
}

/** `name`'s game in play, or null. */
export async function openSlotGame(name: string): Promise<SlotGame | null> {
  const row = await one<SlotGameRow>(`${SLOT_GAME} WHERE name = $1 AND ended_at IS NULL`, [name]);
  return row ? slotGameFrom(row) : null;
}

/** How many games `name` has started on `day`. */
export async function slotGamesOn(name: string, day: number): Promise<number> {
  return (await one<{ n: number }>("SELECT count(*)::int AS n FROM slot_games WHERE name = $1 AND day = $2", [name, day]))?.n ?? 0;
}

/**
 * A new game for `name`, unless one is still open (that one comes back, as
 * is) or today's games are all played (429). The account's row is locked
 * first, so two presses at once count as one.
 */
export async function startSlotGame(input: {
  name: string;
  seed: string;
  commit: string;
  credits: number;
  day: number;
  perDay: number;
  at: number;
}): Promise<{ game: SlotGame; started: boolean }> {
  return tx(async (client) => {
    if (!(await one("SELECT 1 FROM users WHERE name = $1 FOR UPDATE", [input.name], client))) throw new SocialError(401, "Log in first.");
    const open = await one<SlotGameRow>(`${SLOT_GAME} WHERE name = $1 AND ended_at IS NULL`, [input.name], client);
    if (open) return { game: slotGameFrom(open), started: false };
    const played = await one<{ n: number }>("SELECT count(*)::int AS n FROM slot_games WHERE name = $1 AND day = $2", [input.name, input.day], client);
    if ((played?.n ?? 0) >= input.perDay) {
      throw new SocialError(429, "You’ve had today’s fresh start. Another tomorrow.", { left: 0 });
    }
    const id = newId();
    await client.query(
      `INSERT INTO slot_games (id, name, seed, commit, credits, peak, day, at) VALUES ($1,$2,$3,$4,$5,$5,$6,$7)`,
      [id, input.name, input.seed, input.commit, input.credits, input.day, input.at],
    );
    const row = await one<SlotGameRow>(`${SLOT_GAME} WHERE id = $1`, [id], client);
    return { game: slotGameFrom(row!), started: true };
  });
}

/** A game that ended: its credits on the board if they beat the account's best. Inside the game's transaction. */
async function slotScore(client: PoolClient, name: string, score: number, at: number): Promise<void> {
  if (score <= 0) return;
  await client.query(
    `INSERT INTO slots (name, score, at) VALUES ($1, $2, $3)
     ON CONFLICT (name) DO UPDATE SET score = EXCLUDED.score, at = EXCLUDED.at
     WHERE slots.score < EXCLUDED.score`,
    [name, score, at],
  );
}

/**
 * One spin of `name`'s open game, decided here and nowhere else. `n` is the
 * spin the page means to play (the game's count so far): anything else is a
 * press already answered, or one for a game it has not seen, and is refused
 * (409) rather than played twice. `play` turns the game's secret and the
 * spin's number into the new credits; the game row is locked while it runs,
 * so spins of one game never overlap. A balance higher than it has ever been
 * goes on the board; one too small for another bet ends the game.
 */
export async function spinSlotGame(input: {
  name: string;
  n: number;
  bet: number;
  at: number;
  play: (game: SlotGame) => { stops: number[]; win: number; credits: number; over: boolean };
}): Promise<SlotGame> {
  return tx(async (client) => {
    const row = await one<SlotGameRow>(`${SLOT_GAME} WHERE name = $1 AND ended_at IS NULL FOR UPDATE`, [input.name], client);
    if (!row) throw new SocialError(409, "Start a game first.");
    const game = slotGameFrom(row);
    if (input.n !== game.spins) throw new SocialError(409, "That spin was played already.", { spins: game.spins });
    if (input.bet > game.credits) throw new SocialError(400, "That bet is more than your credits.");
    const out = input.play(game);
    const endedAt = out.over ? input.at : null;
    const peak = Math.max(game.peak, out.credits);
    await client.query(
      `UPDATE slot_games SET credits = $2, spins = spins + 1, stops = $3, bet = $4, win = $5, ended_at = $6, peak = $7 WHERE id = $1`,
      [game.id, out.credits, out.stops.join(","), input.bet, out.win, endedAt, peak],
    );
    if (peak > game.peak) await slotScore(client, input.name, peak, input.at);
    return { ...game, credits: out.credits, spins: game.spins + 1, stops: out.stops, bet: input.bet, win: out.win, peak, endedAt };
  });
}

/** What `name` owns one at a time: 'st:<fruit>' and 'bd:<id>'. */
export async function itemsOf(name: string): Promise<string[]> {
  return (await many<{ item: string }>("SELECT item FROM unlocks WHERE name = $1 ORDER BY item", [name])).map((row) => row.item);
}

/** Whether `name` may wear `fruit` already: the whole pack, or that status. */
async function hasStatus(client: PoolClient, name: string, fruit: string): Promise<boolean> {
  return !!(await one(
    `SELECT 1 FROM unlocks WHERE name = $1 AND item = $2
     UNION ALL SELECT 1 FROM shop_orders WHERE for_name = $1 AND pack = 'fruit' AND paid_at IS NOT NULL LIMIT 1`,
    [name, `st:${fruit}`],
    client,
  ));
}

/**
 * Spend `price` credits of `name`'s open game on one fruit status: theirs at
 * once, or, for `to`, a prize they unlock free in the Shop. Refused when the
 * credits are short, the status is had already, or `to` is no one. A balance
 * left too small to bet ends the game, as a losing spin would.
 */
export async function buyStatus(input: { name: string; fruit: string; to: string | null; price: number; minBet: number; at: number }): Promise<{ game: SlotGame; prize: string | null }> {
  return tx(async (client) => {
    const row = await one<SlotGameRow>(`${SLOT_GAME} WHERE name = $1 AND ended_at IS NULL FOR UPDATE`, [input.name], client);
    if (!row) throw new SocialError(409, "You have no credits to spend. Start a game first.");
    const game = slotGameFrom(row);
    if (game.credits < input.price) throw new SocialError(400, `A status costs ${input.price.toLocaleString("en-US")} credits.`);
    const item = `st:${input.fruit}`;
    let prize: string | null = null;
    if (!input.to || input.to === input.name) {
      if (await hasStatus(client, input.name, input.fruit)) throw new SocialError(409, "You have this status already.");
      await client.query("INSERT INTO unlocks (name, item, how, at) VALUES ($1,$2,'slots',$3)", [input.name, item, input.at]);
    } else {
      if (!(await one("SELECT 1 FROM users WHERE name = $1 FOR UPDATE", [input.to], client))) throw new SocialError(404, "No such person.");
      const waiting = await one("SELECT 1 FROM slot_prizes WHERE holder = $1 AND item = $2 AND unlocked_at IS NULL", [input.to, item], client);
      if (waiting || (await hasStatus(client, input.to, input.fruit))) throw new SocialError(409, `${input.to} has this status already.`);
      prize = newId();
      await client.query(
        `INSERT INTO slot_prizes (id, game, pack, item, won_by, holder, given_by, won_at, given_at) VALUES ($1,NULL,'fruit',$2,$3,$4,$3,$5,$5)`,
        [prize, item, input.name, input.to, input.at],
      );
    }
    const credits = game.credits - input.price;
    const endedAt = credits < input.minBet ? input.at : null;
    await client.query("UPDATE slot_games SET credits = $2, ended_at = $3 WHERE id = $1", [game.id, credits, endedAt]);
    return { game: { ...game, credits, endedAt }, prize };
  });
}

/**
 * A synced Snake or Pinball game that ended (src/social/play.ts): on the
 * board if it is the account's best, then their place on it, and the badges
 * that place unlocks (shop.ts badgesForRank), kept for good. Only a game's
 * end decides this, so a place held from before counts again only when a
 * game of theirs ends.
 */
export async function finishBoardGame(
  game: "snake" | "pinball",
  name: string,
  score: number,
  at: number,
  unlocksFor: (rank: number) => string[],
): Promise<{ best: number; rank: number | null; unlocked: string[] }> {
  return tx(async (client) => {
    if (score > 0) {
      await client.query(
        `INSERT INTO ${game} (name, score, at) VALUES ($1, $2, $3)
         ON CONFLICT (name) DO UPDATE SET score = EXCLUDED.score, at = EXCLUDED.at
         WHERE ${game}.score < EXCLUDED.score`,
        [name, score, at],
      );
    }
    const mine = await one<{ score: number; at: number }>(`SELECT score, at FROM ${game} WHERE name = $1`, [name], client);
    if (!mine) return { best: 0, rank: null, unlocked: [] };
    const ahead = await one<{ n: number }>(
      `SELECT count(*)::int AS n FROM ${game} WHERE score > $1 OR (score = $1 AND at < $2)`,
      [mine.score, mine.at],
      client,
    );
    const rank = (ahead?.n ?? 0) + 1;
    const items = unlocksFor(rank);
    const unlocked: string[] = [];
    if (items.length) {
      const res = await client.query<{ item: string }>(
        `INSERT INTO unlocks (name, item, how, at) SELECT $1, unnest($2::text[]), 'rank', $3
         ON CONFLICT (name, item) DO NOTHING RETURNING item`,
        [name, items, at],
      );
      unlocked.push(...res.rows.map((row) => row.item));
    }
    return { best: mine.score, rank, unlocked };
  });
}

/** A prize someone holds and has not unlocked. */
export interface SlotPrize {
  id: string;
  pack: Pack;
  /** One status, 'st:<fruit>'; null for a prize of the whole pack, as the first ones were. */
  item: string | null;
  wonBy: string;
  /** Who gave it to them last, when it was given; null when they won it. */
  givenBy: string | null;
  at: number;
}

/** The prizes `name` holds: won, or given to them, and not yet unlocked. */
export async function heldPrizes(name: string): Promise<SlotPrize[]> {
  const rows = await many<{ id: string; pack: Pack; item: string | null; won_by: string; given_by: string | null; won_at: number; given_at: number | null }>(
    `SELECT id, pack, item, won_by, given_by, won_at, given_at FROM slot_prizes
     WHERE holder = $1 AND unlocked_at IS NULL ORDER BY won_at`,
    [name],
  );
  return rows.map((row) => ({
    id: row.id,
    pack: row.pack,
    item: row.item,
    wonBy: row.won_by,
    givenBy: row.given_by,
    at: Number(row.given_at ?? row.won_at),
  }));
}

/** The prize `id`, locked, if `name` holds it and it is not unlocked yet; 404 otherwise, whoever's it is. */
async function heldPrize(client: PoolClient, name: string, id: string): Promise<{ pack: Pack; item: string | null; won_by: string }> {
  const prize = await one<{ pack: Pack; item: string | null; won_by: string }>(
    "SELECT pack, item, won_by FROM slot_prizes WHERE id = $1 AND holder = $2 AND unlocked_at IS NULL FOR UPDATE",
    [id, name],
    client,
  );
  if (!prize) throw new SocialError(404, "No such prize.");
  return prize;
}

/**
 * Unlock a prize: its pack is `name`'s for good, as if bought, written as an
 * order paid at once for nothing and matched 'prize', so ownership keeps one
 * source. Refused (409) when they own the pack already; they may give it instead.
 */
export async function unlockPrize(name: string, id: string, reference: string, at: number): Promise<Pack> {
  return tx(async (client) => {
    const prize = await heldPrize(client, name, id);
    if (prize.item) {
      // One status: theirs alone, unless they have it already.
      if (await hasStatus(client, name, prize.item.slice(3))) throw new SocialError(409, "You have this status already. Give it to someone instead.");
      await client.query("UPDATE slot_prizes SET unlocked_at = $2 WHERE id = $1", [id, at]);
      await client.query("INSERT INTO unlocks (name, item, how, at) VALUES ($1,$2,'gift',$3)", [name, prize.item, at]);
      return prize.pack;
    }
    await canHave(client, name, prize.pack, false);
    await client.query("UPDATE slot_prizes SET unlocked_at = $2 WHERE id = $1", [id, at]);
    await client.query(
      `INSERT INTO shop_orders (id, name, for_name, pack, reference, memo, pay_to, cents, usdc, at, paid_at, payer, matched)
       VALUES ($1,$2,$2,$3,$4,'','',0,0,$5,$5,$6,'prize')`,
      [newId(), name, prize.pack, reference, at, prize.won_by],
    );
    return prize.pack;
  });
}

/** Give a prize on: `to` holds it from now, to unlock in the Shop. Refused for oneself, no one, or someone who owns the pack. */
export async function givePrize(name: string, id: string, to: string, at: number): Promise<void> {
  await tx(async (client) => {
    const prize = await heldPrize(client, name, id);
    if (to === name) throw new SocialError(400, "That’s you. Unlock it instead.");
    if (prize.item) {
      if (!(await one("SELECT 1 FROM users WHERE name = $1 FOR UPDATE", [to], client))) throw new SocialError(404, "No such person.");
      if (await hasStatus(client, to, prize.item.slice(3))) throw new SocialError(409, `${to} has this status already.`);
    } else await canHave(client, to, prize.pack, true);
    await client.query("UPDATE slot_prizes SET holder = $2, given_by = $3, given_at = $4 WHERE id = $1", [id, to, name, at]);
  });
}

/**
 * Whether `owner` has added `friend`, asked by a page render off a cookie no
 * route has checked: only a session still current (its epoch) gets an answer.
 */
export async function addedBy(owner: string, epoch: number, friend: string): Promise<boolean> {
  const row = await one<{ yes: boolean }>(
    `SELECT EXISTS (SELECT 1 FROM friends f JOIN users u ON u.name = f.owner
       WHERE f.owner = $1 AND u.epoch = $2 AND f.friend = $3) AS yes`,
    [owner, epoch, friend],
  );
  return !!row?.yes;
}

// —— Shotgun's bank (src/social/shotgun.ts) ——

export interface ShotgunBank {
  credits: number;
  most: number;
  bestWave: number;
  spins: number;
  kit: Kit;
}

interface ShotgunBankRow {
  credits: number;
  most: number;
  best_wave: number;
  spins: number;
  gun: string | null;
  ammo: number;
  mult: number;
}

const SHOTGUN_BANK = "SELECT credits, most, best_wave, spins, gun, ammo, mult FROM shotgun_banks";

function shotgunBankFrom(row: ShotgunBankRow | null): ShotgunBank {
  if (!row) return { credits: 0, most: 0, bestWave: 0, spins: 0, kit: emptyKit() };
  const gun = row.gun === "shotgun" || row.gun === "smg" || row.gun === "rifle" ? row.gun : null;
  // real is a float4: rounded back to the hundredths it was written in.
  return { credits: row.credits, most: row.most, bestWave: row.best_wave, spins: row.spins, kit: { gun, ammo: gun ? row.ammo : 0, mult: Math.round(Number(row.mult) * 100) / 100 } };
}

/** `name`'s bank, locked for the rest of the transaction; made, empty, the first time. */
async function lockShotgunBank(client: PoolClient, name: string, at: number): Promise<ShotgunBank> {
  await client.query("INSERT INTO shotgun_banks (name, at) VALUES ($1, $2) ON CONFLICT (name) DO NOTHING", [name, at]);
  return shotgunBankFrom(await one<ShotgunBankRow>(`${SHOTGUN_BANK} WHERE name = $1 FOR UPDATE`, [name], client));
}

async function writeShotgunBank(client: PoolClient, name: string, bank: ShotgunBank, at: number): Promise<void> {
  await client.query(
    "UPDATE shotgun_banks SET credits = $2, most = $3, best_wave = $4, spins = $5, gun = $6, ammo = $7, mult = $8, at = $9 WHERE name = $1",
    [name, bank.credits, bank.most, bank.bestWave, bank.spins, bank.kit.gun, bank.kit.ammo, bank.kit.mult, at],
  );
}

/** `name`'s Shotgun bank; an empty one when they have never played signed in. */
export async function shotgunBank(name: string): Promise<ShotgunBank> {
  return shotgunBankFrom(await one<ShotgunBankRow>(`${SHOTGUN_BANK} WHERE name = $1`, [name]));
}

/**
 * One spin of the wheel: `n` is the spins the page has seen since the last
 * game, so a spin sent twice is played once (409, with the bank as it is).
 * Its price is taken, then `draw` says where the wheel stopped and what the
 * bank is after.
 */
export async function spinShotgun(input: {
  name: string;
  n: number;
  at: number;
  draw: (bank: ShotgunBank) => { segment: number; credits: number; kit: Kit };
}): Promise<{ segment: number; bank: ShotgunBank }> {
  return tx(async (client) => {
    const bank = await lockShotgunBank(client, input.name, input.at);
    if (bank.spins !== input.n) throw new SocialError(409, "The wheel has moved on. Try again.", { bank });
    const price = spinPrice(bank.spins);
    if (bank.credits < price) throw new SocialError(400, `A spin costs ${price.toLocaleString("en-US")} credits.`, { bank });
    const out = input.draw({ ...bank, credits: bank.credits - price });
    const next = { ...bank, credits: out.credits, spins: bank.spins + 1, kit: out.kit };
    await writeShotgunBank(client, input.name, next, input.at);
    return { segment: out.segment, bank: next };
  });
}

/** A game starts: the kit is spent on it, and the wheel's prices start over. Returns the kit it was. */
export async function takeShotgunKit(name: string, at: number): Promise<Kit> {
  return tx(async (client) => {
    const bank = await lockShotgunBank(client, name, at);
    await writeShotgunBank(client, name, { ...bank, spins: 0, kit: emptyKit() }, at);
    return bank.kit;
  });
}

/** A synced game ended: what it earned banked, and the bests kept. */
export async function bankShotgun(name: string, banked: number, wave: number, at: number): Promise<ShotgunBank> {
  return tx(async (client) => {
    const bank = await lockShotgunBank(client, name, at);
    const next = {
      ...bank,
      credits: Math.min(SHOTGUN_MAX, bank.credits + banked),
      most: Math.min(SHOTGUN_MAX, Math.max(bank.most, banked)),
      bestWave: Math.max(bank.bestWave, wave),
    };
    await writeShotgunBank(client, name, next, at);
    return next;
  });
}

/** Spend `price` banked credits on a Shotgun badge, `bd:<id>`, kept for good. Refused when short, or had already. */
export async function buyShotgunBadge(input: { name: string; badge: string; price: number; at: number }): Promise<ShotgunBank> {
  return tx(async (client) => {
    const bank = await lockShotgunBank(client, input.name, input.at);
    const item = `bd:${input.badge}`;
    if (await one("SELECT 1 FROM unlocks WHERE name = $1 AND item = $2", [input.name, item], client)) throw new SocialError(409, "You have this badge already.");
    if (bank.credits < input.price) throw new SocialError(400, `A Shotgun badge costs ${input.price.toLocaleString("en-US")} credits.`);
    await client.query("INSERT INTO unlocks (name, item, how, at) VALUES ($1,$2,'shotgun',$3)", [input.name, item, input.at]);
    const next = { ...bank, credits: bank.credits - input.price };
    await writeShotgunBank(client, input.name, next, input.at);
    return next;
  });
}

// —— Rally's board and bank (src/social/rally.ts) ——

export interface RallyRow {
  name: string;
  ms: number;
}

export interface RallyBank {
  credits: number;
  /** What the credits have bought: 'car:<id>' and 'bd:rl<n>'. */
  items: string[];
}

/** A board: a course, and the laps raced on it. */
export interface RallyBoard {
  course: string;
  laps: number;
}

/** A board: fastest races first, the earlier of two equal ones ahead. */
export async function rallyTop(board: RallyBoard, limit = 10): Promise<RallyRow[]> {
  return many<RallyRow>("SELECT name, ms FROM rally_races WHERE course = $1 AND laps = $2 ORDER BY ms, at LIMIT $3", [board.course, board.laps, limit]);
}

/** An account's fastest race on a board; 0 before its first. */
export async function rallyBest(name: string, board: RallyBoard): Promise<number> {
  return (await one<{ ms: number }>("SELECT ms FROM rally_races WHERE name = $1 AND course = $2 AND laps = $3", [name, board.course, board.laps]))?.ms ?? 0;
}

async function rallyItems(name: string, client?: PoolClient): Promise<string[]> {
  const sql = "SELECT item FROM unlocks WHERE name = $1 AND how = 'rally' ORDER BY at";
  const rows = client ? (await client.query<{ item: string }>(sql, [name])).rows : await many<{ item: string }>(sql, [name]);
  return rows.map((row) => row.item);
}

/** `name`'s bank: its credits and what they bought; empty before they race signed in. */
export async function rallyBank(name: string): Promise<RallyBank> {
  const row = await one<{ credits: number }>("SELECT credits FROM rally_banks WHERE name = $1", [name]);
  return { credits: row?.credits ?? 0, items: await rallyItems(name) };
}

/** The bank, locked for the rest of the transaction; made, empty, the first time. */
async function lockRallyBank(client: PoolClient, name: string, at: number): Promise<number> {
  await client.query("INSERT INTO rally_banks (name, at) VALUES ($1, $2) ON CONFLICT (name) DO NOTHING", [name, at]);
  return (await one<{ credits: number }>("SELECT credits FROM rally_banks WHERE name = $1 FOR UPDATE", [name], client))?.credits ?? 0;
}

/**
 * A synced race ended: what it earned banked and, when it finished, its time
 * on its board if it is the account's fastest there. Then the bank, the
 * best, and the place on the board.
 */
export async function finishRally(input: {
  name: string;
  earned: number;
  ms: number | null;
  board: RallyBoard;
  max: number;
  at: number;
}): Promise<{ bank: RallyBank; best: number; rank: number | null }> {
  const { course, laps } = input.board;
  return tx(async (client) => {
    const credits = Math.min(input.max, (await lockRallyBank(client, input.name, input.at)) + input.earned);
    await client.query("UPDATE rally_banks SET credits = $2, at = $3 WHERE name = $1", [input.name, credits, input.at]);
    if (input.ms) {
      await client.query(
        `INSERT INTO rally_races (name, course, laps, ms, at) VALUES ($1, $2, $3, $4, $5)
         ON CONFLICT (name, course, laps) DO UPDATE SET ms = EXCLUDED.ms, at = EXCLUDED.at
         WHERE rally_races.ms > EXCLUDED.ms`,
        [input.name, course, laps, input.ms, input.at],
      );
    }
    const mine = await one<{ ms: number; at: number }>("SELECT ms, at FROM rally_races WHERE name = $1 AND course = $2 AND laps = $3", [input.name, course, laps], client);
    let rank: number | null = null;
    if (mine) {
      const ahead = await one<{ n: number }>(
        "SELECT count(*)::int AS n FROM rally_races WHERE course = $1 AND laps = $2 AND (ms < $3 OR (ms = $3 AND at < $4))",
        [course, laps, mine.ms, mine.at],
        client,
      );
      rank = (ahead?.n ?? 0) + 1;
    }
    return { bank: { credits, items: await rallyItems(input.name, client) }, best: mine?.ms ?? 0, rank };
  });
}

/** Spend `price` banked credits on `item` (a car or a badge), kept for good. Refused when short, or had already. */
export async function buyRally(input: { name: string; item: string; price: number; at: number }): Promise<RallyBank> {
  return tx(async (client) => {
    const credits = await lockRallyBank(client, input.name, input.at);
    if (await one("SELECT 1 FROM unlocks WHERE name = $1 AND item = $2", [input.name, input.item], client)) throw new SocialError(409, "You have this already.");
    if (credits < input.price) throw new SocialError(400, `That costs ${input.price.toLocaleString("en-US")} credits.`);
    await client.query("INSERT INTO unlocks (name, item, how, at) VALUES ($1,$2,'rally',$3)", [input.name, input.item, input.at]);
    await client.query("UPDATE rally_banks SET credits = $2, at = $3 WHERE name = $1", [input.name, credits - input.price, input.at]);
    return { credits: credits - input.price, items: await rallyItems(input.name, client) };
  });
}
