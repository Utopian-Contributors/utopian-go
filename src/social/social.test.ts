import assert from "node:assert/strict";
import { createCipheriv, createHash, createPrivateKey, createPublicKey, generateKeyPairSync, randomBytes, scryptSync, sign, verify, webcrypto } from "crypto";
import express from "express";
import { mkdtempSync, readdirSync, rmSync } from "fs";
import { createServer, type Server } from "http";
import { tmpdir } from "os";
import path from "path";
import { Client } from "pg";
import test, { after } from "node:test";
import { HELD_MAX, checkPassword, clearSession, forgetHeld, newPassword, openPhrase, pepperHash, readHeld, readSession, sealPhrase, setSession, stale, switchSession, wrapPhraseCt } from "./auth";
import { TERMS_VERSION, UTCC_MINT } from "../config";
import { audioKind } from "./audio";
import { jpegSize } from "./jpeg";
import {
  base58,
  base58Decode,
  ed25519Public,
  mnemonicFromEntropy,
  mnemonicToSeed,
  normalizeMnemonic,
  slip10ed25519,
  solanaAddress,
  solanaSeed,
} from "./keys";
import { checkSwapInstructions, parseMessage, reviewedFloor, signTransaction, simulationError, slippageFor } from "./swap";
import { ATA_PROGRAM, SOL_MINT, SYSTEM, TOKEN, associatedTokenAccount, compileMessage, onCurve } from "./send";
import { scrub } from "./guard";
import { AUDIO_BYTES, MAX_AUDIO_MS, MAX_POST, SOCIAL_BYTES, TINY_BYTES, adKeyword, adText, adUrl, postText, postWait, username, waitText } from "./limits";
import { sendAvatar, sendBadge, sendPostAudio, sendPostPhoto, socialRouter } from "./routes";
import { badgeFor, isBadgePng, markOf, statusFor } from "./shop";
import { BETS, CHERRIES, FRUITS, MAX_CREDITS, REELS, START, STATUS_PRICE, THREE, WEIGHTS, isBet, isOver, lineOf, payout, settle } from "./slots";
import { GAP_MS, PAUSE_MS, PINBALL_BURST, RALLY_LAG_MS, endRally, endSession, endShotgun, openSessions, resetSessions, setMult, startSession, syncSession } from "./play";
import { CARS, CHECKPOINTS, COURSES, type CourseId, FINISH_BONUS, type Laps, earnedBy, lapTime, priceOf } from "./rally";
import { buildTrack, coinCount, coinsBefore, reachMs as rallyReachMs } from "./rallyTrack";
import { BADGE_PRICE, SEGMENTS, WHEEL_AMMO, applyPrize, emptyKit, maxEarned, reachMs, spinPrice, waveSize } from "./shotgun";
import { type Dir, type SnakeState, BACK, COLS, DIRS, LETTER, ROWS, advance, fresh, lay, seeded, stepMsAt } from "./snakeRules";
import { badgesForRank } from "./shop";
import { commitOf, drawStops, newSeed } from "./slotDraw";
import sharp from "sharp";
import { type AdCreative, type AdOrder, SCHEMA, TIMELINE_PAGE, closePool, createPost, databaseUrl, ensureSchema, getAd, getUser, openShopOrder, payOrder, payShopOrder, postPayment, resetSocial, saveAd } from "./db";
import { MAX_CALLOUTS, calloutsIn, isTicker, resolveTickers } from "./callouts";
import { apiRouter } from "../routes/api";
import { adFor, adMarkup, flushAds, reloadAds } from "./ads";
import { USDC_MINT, decimal, dollars, matchTransfer, orderAmounts, orderCodes, payUrl, transfersIn, type ParsedTx } from "./adPay";
import { drawAvatar } from "./avatar";
import { backdrop, palette } from "./backdrop";
import { tokenKind } from "../lib/tokens/jupiter";
import { buildLists, isStable, keepPinned, pageOf } from "../lib/tokens/store";
import { type RawTx, readTx } from "../lib/history";
import { averageEntries, follows } from "../lib/entries";
import { encodeTicks } from "../lib/tokens/ticks";
import { stateTags } from "../state";
import { authPath, frameSocial, homeNav, nextPath, renderAuth, socialFrame } from "../pages";
import type { Activity, PriceSeries, TokenKind, TokenQuote, TokenRecord } from "../types";
import { WORDLIST } from "./wordlist";
import { appsOn, subscribe, unsubscribe } from "../apps/push";

const dir = mkdtempSync(path.join(tmpdir(), "social-"));
process.env.SOCIAL_DIR = dir;
after(async () => {
  await closePool();
  rmSync(dir, { recursive: true, force: true });
});

/**
 * Accounts, posts, and saves are truncated between runs. That has to happen
 * in a database of its own, or `npm test` would empty the one the app uses.
 */
async function useTestDatabase(): Promise<void> {
  const current = databaseUrl();
  const url = new URL(current);
  const baseName = url.pathname.replace(/^\//, "").replace(/_test$/, "");
  const name = `${baseName}_test`;
  if (!/^[A-Za-z0-9_-]+$/.test(name)) throw new Error(`refusing test database name ${name}`);
  const admin = new URL(current);
  admin.pathname = "/postgres";
  const client = new Client({ connectionString: admin.toString() });
  await client.connect();
  try {
    const found = await client.query("SELECT 1 FROM pg_database WHERE datname = $1", [name]);
    if (found.rowCount === 0) await client.query(`CREATE DATABASE "${name}"`);
  } finally {
    await client.end();
  }
  url.pathname = `/${name}`;
  process.env.DATABASE_URL = url.toString();
}

const ABANDON =
  "abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about";

test("recovery phrase is BIP39 and the Solana account Phantom imports", () => {
  assert.equal(mnemonicFromEntropy(Buffer.alloc(16)), ABANDON);
  assert.equal(
    mnemonicToSeed(ABANDON).toString("hex"),
    "5eb00bbddcf069084889a8ab9155568165f5c453ccb85e70811aaed6f6da5fc19a5ac40b389cd370d086206dec8aa6c43daea6690f20ad3d8d48b2d2ce9e38e4",
  );

  // SLIP-0010 ed25519 test vector 1.
  const seed = Buffer.from("000102030405060708090a0b0c0d0e0f", "hex");
  const master = slip10ed25519(seed, []);
  assert.equal(master.toString("hex"), "2b4be7f19ee27bbf30c667b642d5f4aa69fd169872f8fc3059c08ebae2eb19e7");
  assert.equal(
    ed25519Public(master).toString("hex"),
    "a4b2856bfec510abab89753fac1ac0e1112364e7d250545963f135f2a33188ed",
  );
  const child = slip10ed25519(seed, [0x80000000]);
  assert.equal(child.toString("hex"), "68e0fe46dfb67e368c75379acec591dad19df3cde26e63b93a8e704f1dade7a3");

  // m/44'/501'/0'/0' for that phrase, checked against ed25519-hd-key and web3.js.
  assert.equal(solanaAddress(ABANDON), "HAgk14JpMQLgt6rVgv7cBQFJWFto5Dqxi472uT3DKpqk");
  assert.equal(base58(Buffer.from([0, 0, 1])), "112");
});

/** A browser's cookie jar, as far as the session helpers see it: they read `req` and write `res`. */
function jar() {
  const cookies = new Map<string, string>();
  const req = () => ({ secure: false, headers: { cookie: [...cookies].map(([k, v]) => `${k}=${v}`).join("; ") } }) as unknown as express.Request;
  const res = () =>
    ({
      setHeader(_: string, value: string | string[]) {
        for (const line of [value].flat()) {
          const [pair] = line.split(";");
          const i = pair.indexOf("=");
          const [k, v] = [pair.slice(0, i), pair.slice(i + 1)];
          if (/Max-Age=0(;|$)/.test(line)) cookies.delete(k);
          else cookies.set(k, v);
        }
      },
    }) as unknown as express.Response;
  const as = (fn: (q: express.Request, r: express.Response) => void) => fn(req(), res());
  return { as, active: () => readSession(req())?.name ?? null, held: () => readHeld(req()).map((h) => h.name), cookies };
}

test("signing in to a second account holds the first, and a switch swaps them", () => {
  const b = jar();
  b.as((q, r) => setSession(q, r, "alice", 0));
  assert.equal(b.active(), "alice");
  assert.deepEqual(b.held(), []);
  b.as((q, r) => setSession(q, r, "bob", 3));
  assert.equal(b.active(), "bob");
  assert.deepEqual(b.held(), ["alice"]);
  // Signing in again to an account already held does not list it twice.
  b.as((q, r) => setSession(q, r, "alice", 0));
  assert.equal(b.active(), "alice");
  assert.deepEqual(b.held(), ["bob"]);
  b.as((q, r) => {
    const bob = readHeld(q)[0];
    assert.equal(bob.epoch, 3);
    switchSession(q, r, bob);
  });
  assert.equal(b.active(), "bob");
  assert.deepEqual(b.held(), ["alice"]);
});

test("logging out hands over to a held account, or signs the browser out", () => {
  const b = jar();
  b.as((q, r) => setSession(q, r, "alice", 0));
  b.as((q, r) => setSession(q, r, "bob", 0));
  b.as((q, r) => setSession(q, r, "carol", 0));
  assert.deepEqual(b.held(), ["bob", "alice"]);
  b.as((q, r) => clearSession(q, r, readHeld(q)[0], []));
  assert.equal(b.active(), "bob");
  assert.deepEqual(b.held(), ["alice"]);
  b.as((q, r) => forgetHeld(q, r, ["alice"]));
  assert.deepEqual(b.held(), []);
  b.as((q, r) => clearSession(q, r));
  assert.equal(b.active(), null);
  assert.equal(b.cookies.size, 0);
});

test("held accounts are capped, and a held list that was tampered with is ignored", () => {
  const b = jar();
  for (const name of ["aaa", "bbb", "ccc", "ddd", "eee", "fff", "ggg", "hhh"]) b.as((q, r) => setSession(q, r, name, 0));
  assert.equal(b.held().length, HELD_MAX);
  assert.deepEqual(b.held(), ["ggg", "fff", "eee", "ddd", "ccc"]);
  const raw = decodeURIComponent(b.cookies.get("soa")!);
  const [payload, sig] = raw.split(".");
  const forged = Buffer.from(JSON.stringify([{ u: "mallory", s: 0, e: Date.now() + 60_000 }])).toString("base64url");
  b.cookies.set("soa", encodeURIComponent(`${forged}.${sig}`));
  assert.deepEqual(b.held(), []);
  b.cookies.set("soa", encodeURIComponent(`${payload}.${sig}`));
  assert.equal(b.held().length, HELD_MAX);
});

test("phrase opens only with the password that sealed it", async () => {
  const box = await sealPhrase("abandon about", "correct horse");
  assert.equal(await openPhrase(box, "correct horse"), "abandon about");
  await assert.rejects(() => openPhrase(box, "nope"));
  const pass = await newPassword("correct horse");
  assert.equal(await checkPassword("correct horse", pass.salt, pass.hash), true);
  assert.equal(await checkPassword("nope", pass.salt, pass.hash), false);
  assert.equal(stale(pass.salt), false);
});

test("a hash from before the cost went up still verifies, and reads as stale", async () => {
  // N=2^14 with a bare salt: what every account created before versioning holds.
  const { scryptSync } = await import("crypto");
  const salt = Buffer.alloc(16, 7).toString("base64url");
  const hash = scryptSync("correct horse", Buffer.from(salt, "base64url"), 32, { N: 2 ** 14, r: 8, p: 1 });
  assert.equal(await checkPassword("correct horse", salt, hash.toString("base64url")), true);
  assert.equal(stale(salt), true);
});

test("a password hash is kept under the pepper, and one from before it still checks", async () => {
  const pass = await newPassword("correct horse");
  assert.match(pass.hash, /^peppered\./, "sealed, so a copy of the database has nothing to guess against");
  assert.equal(await checkPassword("correct horse", pass.salt, pass.hash), true);
  assert.equal(await checkPassword("nope", pass.salt, pass.hash), false);
  // As every hash was before the pepper: the scrypt output, bare.
  const salt = `2.${Buffer.alloc(16, 9).toString("base64url")}`;
  const bare = scryptSync("correct horse", Buffer.alloc(16, 9), 32, { N: 2 ** 15, r: 8, p: 1, maxmem: 64 * 1024 * 1024 }).toString("base64url");
  assert.equal(await checkPassword("correct horse", salt, bare), true);
  const sealed = pepperHash(bare);
  assert.match(sealed, /^peppered\./);
  assert.notEqual(sealed.includes(bare), true, "the hash is not in what is stored");
  assert.equal(pepperHash(sealed), sealed, "sealed once, however often asked");
  assert.equal(await checkPassword("correct horse", salt, sealed), true);
  assert.equal(await checkPassword("nope", salt, sealed), false);
  // A stored hash the pepper does not open is a key gone wrong, said out loud, not a wrong password.
  const [iv, tag, ct] = sealed.slice("peppered.".length).split(".");
  const tampered = `peppered.${iv}.${tag}.${ct[0] === "A" ? "B" : "A"}${ct.slice(1)}`;
  await assert.rejects(checkPassword("correct horse", salt, tampered));
});

test("the password box is sealed again under WALLET_KEY, and one sealed before that still opens", async () => {
  const box = await sealPhrase(ABANDON, "password1");
  assert.match(box.ct, /^wrapped\./);
  assert.equal(await openPhrase(box, "password1"), ABANDON);
  await assert.rejects(openPhrase(box, "password2"));
  // Under the password alone, as rows from before were written.
  const salt = randomBytes(16);
  const key = scryptSync("password1", salt, 32, { N: 2 ** 15, r: 8, p: 1, maxmem: 64 * 1024 * 1024 });
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", key, iv);
  const ct = Buffer.concat([cipher.update(ABANDON, "utf8"), cipher.final()]);
  const old = { salt: `2.${salt.toString("base64url")}`, iv: iv.toString("base64url"), tag: cipher.getAuthTag().toString("base64url"), ct: ct.toString("base64url") };
  assert.equal(await openPhrase(old, "password1"), ABANDON);
  const sealed = { ...old, ct: wrapPhraseCt(old.ct) };
  assert.match(sealed.ct, /^wrapped\./);
  assert.equal(wrapPhraseCt(sealed.ct), sealed.ct, "sealed once, however often asked");
  assert.equal(await openPhrase(sealed, "password1"), ABANDON);
});

test("a typed phrase is forgiven its case and spacing, not a wrong word", () => {
  assert.equal(normalizeMnemonic(`  ${ABANDON.toUpperCase().replace(/ /g, "\n ")} `), ABANDON);
  assert.equal(normalizeMnemonic(ABANDON.replace(/about$/, "abandon")), null, "checksum");
  assert.equal(normalizeMnemonic(ABANDON.replace(/about$/, "abouts")), null, "not a word");
  assert.equal(normalizeMnemonic(ABANDON + " about"), null, "13 words");
  assert.equal(normalizeMnemonic(42), null);
});

test("a portrait jpeg is measured and a wide one is wide", () => {
  const portrait = Buffer.from([
    0xff, 0xd8, 0xff, 0xc0, 0x00, 0x0b, 0x08, 0x00, 0x14, 0x00, 0x0a, 0x01, 0x01, 0x11, 0x00, 0xff, 0xd9,
  ]);
  assert.deepEqual(jpegSize(portrait), { w: 10, h: 20 });
  const wide = Buffer.from(portrait);
  wide[7] = 0x00;
  wide[8] = 0x0a;
  wide[9] = 0x00;
  wide[10] = 0x14;
  assert.deepEqual(jpegSize(wide), { w: 20, h: 10 });
  assert.equal(jpegSize(Buffer.from("nope")), null);
});

test("a solana address round-trips and its key signs for it", () => {
  const address = solanaAddress(ABANDON);
  const pub = base58Decode(address);
  assert.ok(pub);
  assert.equal(pub.length, 32);
  assert.equal(base58(pub), address);
  const message = Buffer.from("a message for the wallet to sign");
  const seed = slip10ed25519(mnemonicToSeed(ABANDON), [44, 501, 0, 0].map((i) => i + 0x80000000));
  // The wallet's signature over a message verifies against the address.
  const pkcs8 = Buffer.from("302e020100300506032b657004220420", "hex");
  const priv = createPrivateKey({ key: Buffer.concat([pkcs8, seed]), format: "der", type: "pkcs8" });
  const sig = sign(null, message, priv);
  assert.equal(verify(null, message, createPublicKey(priv), sig), true);
  assert.equal(ed25519Public(seed).equals(pub), true);
  seed.fill(0);
});

test("a response cannot carry a password hash, a sealed phrase, or a passkey key", () => {
  const clean = scrub(
    {
      name: "ada",
      passHash: "h",
      phraseCt: "c",
      passkey: { id: "i", challenge: "ch", cose: "secret", count: 3 },
      nested: { phraseSalt: "s", passkey: true },
    },
    false,
  );
  assert.deepEqual(clean, {
    name: "ada",
    passkey: { id: "i", challenge: "ch" },
    nested: { passkey: true },
  });
  assert.deepEqual(scrub({ phrase: "abandon about" }, false), {});
  assert.deepEqual(scrub({ phrase: "abandon about" }, true), { phrase: "abandon about" });
});

test("the server signs only a transaction whose one signer is the account", () => {
  const seed = solanaSeed(ABANDON);
  const owner = ed25519Public(seed);
  const other = Buffer.alloc(32, 9);
  const message = (payer: Buffer, signers = 1) =>
    Buffer.concat([Buffer.from([0x80, signers, 0, 1, 2]), payer, other, Buffer.alloc(40)]);
  const tx = (m: Buffer, sigs = 1) => Buffer.concat([Buffer.from([sigs]), Buffer.alloc(64 * sigs), m]);
  const m = message(owner);
  const signed = signTransaction(tx(m), owner, seed);
  const publicKey = createPublicKey({
    key: Buffer.concat([Buffer.from("302a300506032b6570032100", "hex"), owner]),
    format: "der",
    type: "spki",
  });
  assert.equal(verify(null, m, publicKey, signed.subarray(1, 65)), true);
  assert.throws(() => signTransaction(tx(message(other)), owner, seed));
  assert.throws(() => signTransaction(tx(message(owner, 2), 2), owner, seed));
  seed.fill(0);
});

test("a token account address is the one the associated token program derives", () => {
  // The largest $UTCC holder on mainnet (itself a program address), and the account holding that balance.
  const owner = base58Decode("ED8PSBD3NvEHiBgaTxkL1QXTjGVDxTYZx2uzdKGdKngq")!;
  const mint = base58Decode("HGTXnhgyast5fJKhMcE4VgyeEVWhYKEsHxpZtpjhrYqA")!;
  const token = base58Decode("TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA")!;
  const account = associatedTokenAccount(owner, mint, token);
  assert.equal(base58(account), "AZtgHrsQtx49euvbeuz2THkqmDWa7pCu395Dn2w3P8ug");
  assert.equal(onCurve(account), false);
  const seed = solanaSeed(ABANDON);
  assert.equal(onCurve(ed25519Public(seed)), true);
  seed.fill(0);
});

test("a swap is signed only when every instruction is one a swap needs", () => {
  const owner = Buffer.alloc(32, 1);
  const other = Buffer.alloc(32, 2);
  const jupiter = base58Decode("JUP6LkbZbjS1jKKwapdHNy74zcZ3tLUZoi5QNyVTaV4")!;
  const budget = base58Decode("ComputeBudget111111111111111111111111111111")!;
  const wsol = base58Decode(SOL_MINT)!;
  const wsolAta = associatedTokenAccount(owner, wsol, TOKEN);
  const u32 = (tag: number, n: number) => {
    const b = Buffer.alloc(5);
    b[0] = tag;
    b.writeUInt32LE(n, 1);
    return b;
  };
  const u64 = (tag: number, n: bigint, width = 9) => {
    const b = Buffer.alloc(width);
    b.writeUInt32LE(tag, 0);
    b.writeBigUInt64LE(n, width - 8);
    return b;
  };
  const price = (microLamports: bigint) => {
    const b = Buffer.alloc(9);
    b[0] = 3;
    b.writeBigUInt64LE(microLamports, 1);
    return b;
  };
  const meta = (key: Buffer, signer = false, writable = true) => ({ key, signer, writable });
  const jupiterSwap = [
    { program: budget, keys: [], data: u32(2, 300_000) },
    { program: budget, keys: [], data: price(10_000n) },
    {
      program: ATA_PROGRAM,
      keys: [meta(owner, true), meta(wsolAta), meta(owner, false, false), meta(wsol, false, false), meta(SYSTEM, false, false), meta(TOKEN, false, false)],
      data: Buffer.from([1]),
    },
    { program: SYSTEM, keys: [meta(owner, true), meta(wsolAta)], data: u64(2, 1_000_000n, 12) },
    { program: TOKEN, keys: [meta(wsolAta)], data: Buffer.from([17]) },
    { program: jupiter, keys: [meta(owner, true), meta(wsolAta), meta(other)], data: Buffer.from([1, 2, 3]) },
    { program: TOKEN, keys: [meta(wsolAta), meta(owner), meta(owner, true)], data: Buffer.from([9]) },
  ];
  const check = (ixs: typeof jupiterSwap) =>
    checkSwapInstructions(parseMessage(compileMessage(owner, ixs, Buffer.alloc(32, 9))), owner);
  check(jupiterSwap);

  const refused = [
    // SOL straight out to someone else.
    { program: SYSTEM, keys: [meta(owner, true), meta(other)], data: u64(2, 1_000_000n, 12) },
    // Tokens straight out: Transfer, then Approve a delegate, then a new owner.
    { program: TOKEN, keys: [meta(wsolAta), meta(other), meta(owner, true)], data: u64(3, 5n) },
    { program: TOKEN, keys: [meta(wsolAta), meta(other), meta(owner, true)], data: u64(4, 5n) },
    { program: TOKEN, keys: [meta(wsolAta), meta(owner, true)], data: Buffer.from([6, 2, 1, ...other]) },
    // Closing the owner's account into someone else's.
    { program: TOKEN, keys: [meta(wsolAta), meta(other), meta(owner, true)], data: Buffer.from([9]) },
    // A program the swap API never emits.
    { program: Buffer.alloc(32, 5), keys: [meta(owner, true)], data: Buffer.from([0]) },
    // A priority fee that would burn the balance.
    { program: budget, keys: [], data: price(10n ** 12n) },
  ];
  for (const bad of refused) assert.throws(() => check([...jupiterSwap, bad]));
});

test("a swap never pays out below what was reviewed, less its slippage", () => {
  assert.equal(reviewedFloor(1_000_000n, 100), 990_000n);
  // Same price: the requested slippage stands.
  assert.equal(slippageFor(1_000_000n, 990_000n, 100), 100);
  // Moved against the person: narrowed so the on-chain minimum is still the floor.
  const s = slippageFor(995_000n, 990_000n, 100);
  assert.ok(s < 100 && s >= 0);
  assert.ok((995_000n * BigInt(10_000 - s)) / 10_000n >= 990_000n);
  // Moved past the floor: refused.
  assert.equal(slippageFor(989_999n, 990_000n, 100), -1);
});

test("history reads each transaction as what it did to the wallet, fee and rent aside", () => {
  const [O, R, S, M, P, X] = ["Owner", "Recipient", "Sender", "Mint", "PoolAuthority", "Unlisted"].map((n) => `${n}1111111111111111111111111111`);
  const RENT = 2_039_280;
  const FEE = 5_000;
  const priced = { [M]: 1, [SOL_MINT]: 100 } as Record<string, number>;
  const lookup = (mints: string[]) =>
    new Map(mints.filter((m) => priced[m]).map((m) => [m, { mint: m, symbol: m === SOL_MINT ? "SOL" : "M", name: m, price: priced[m], liquidity: 1, verified: true } as TokenRecord]));
  const bal = (accountIndex: number, mint: string, owner: string, amount: number) => ({
    accountIndex,
    mint,
    owner,
    uiTokenAmount: { amount: String(amount), decimals: mint === SOL_MINT ? 9 : 6 },
  });
  const tx = (keys: string[], pre: number[], post: number[], tokens: [ReturnType<typeof bal>[], ReturnType<typeof bal>[]], extra = {}) => ({
    blockTime: 1_700_000_000,
    transaction: { signatures: [`sig${keys.join("").length}${pre.join("")}`], message: { accountKeys: keys } },
    meta: { err: null, fee: FEE, preBalances: pre, postBalances: post, preTokenBalances: tokens[0], postTokenBalances: tokens[1], ...extra },
  });
  const read = (t: RawTx) => {
    const hidden = { n: 0 };
    return { a: readTx(O, t, hidden, lookup), hidden: hidden.n };
  };

  // A token sent, opening the recipient's account: the token alone, and to whom.
  const sent = read(
    tx([O, "Ar", R, M, "Ao"], [1e9, 0, 0, 1, RENT], [1e9 - FEE - RENT, RENT, 0, 1, RENT], [
      [bal(4, M, O, 5_000_000)],
      [bal(4, M, O, 3_000_000), bal(1, M, R, 2_000_000)],
    ]),
  ).a;
  assert.equal(sent?.kind, "send");
  assert.deepEqual(sent?.moves.map((m) => [m.mint, m.amount]), [[M, "-2000000"]]);
  assert.equal(sent?.peer, R);

  // SOL for a token, through a wrapped-SOL account opened and closed inside
  // the swap, into a token account it opened: SOL out, the token in.
  const swap = read(
    tx([O, "Ao", "W", "PoolSol", "PoolM"], [1e9, 0, 0, 5e9, RENT], [1e9 - FEE - RENT - 1e8, RENT, 0, 5e9 + 1e8, RENT], [
      [bal(3, SOL_MINT, P, 5e9), bal(4, M, P, 90_000_000)],
      [bal(1, M, O, 42_000_000), bal(3, SOL_MINT, P, 5e9 + 1e8), bal(4, M, P, 48_000_000)],
    ]),
  ).a;
  assert.equal(swap?.kind, "swap");
  assert.deepEqual(swap?.moves.map((m) => [m.mint, m.amount]), [[SOL_MINT, "-100000000"], [M, "42000000"]]);
  assert.equal(swap?.peer, undefined);

  // Paid into an account the wallet already holds, in a transaction that
  // never names the wallet: still its receipt, from the sender.
  const paid = read(
    tx([S, "As", "Ao"], [1e9, RENT, RENT], [1e9 - FEE, RENT, RENT], [
      [bal(1, M, S, 10_000_000), bal(2, M, O, 1_000_000)],
      [bal(1, M, S, 7_000_000), bal(2, M, O, 4_000_000)],
    ]),
  ).a;
  assert.equal(paid?.kind, "receive");
  assert.equal(paid?.peer, S);

  // SOL from someone else, who paid the fee.
  const sol = read(tx([S, O], [5e9, 1e9], [5e9 - 1e8 - FEE, 1e9 + 1e8], [[], []])).a;
  assert.deepEqual(sol?.moves.map((m) => [m.mint, m.amount]), [[SOL_MINT, "100000000"]]);
  assert.equal(sol?.peer, S);

  // $UTCC paid while the index has no record of it: still UTCC, and still shown.
  const utcc = read(
    tx([S, "As", "Ao"], [1e9, RENT, RENT], [1e9 - FEE, RENT, RENT], [
      [bal(1, UTCC_MINT, S, 5e12), bal(2, UTCC_MINT, O, 0)],
      [bal(1, UTCC_MINT, S, 3.5e12), bal(2, UTCC_MINT, O, 1.5e12)],
    ]),
  );
  assert.equal(utcc.a?.kind, "receive");
  assert.deepEqual(utcc.a?.moves.map((m) => [m.symbol, m.amount]), [["UTCC", "1500000000000"]]);

  // Dust sent unasked, and a token nobody lists: left out, and counted.
  const dust = read(tx([S, O], [5e9, 1e9], [5e9 - 1 - FEE, 1e9 + 1], [[], []]));
  assert.equal(dust.a, null);
  assert.equal(dust.hidden, 1);
  const spam = read(
    tx([S, "As", "Ao"], [1e9, RENT, 0], [1e9 - FEE - RENT, RENT, RENT], [
      [bal(1, X, S, 1e12)],
      [bal(1, X, S, 0), bal(2, X, O, 1e12)],
    ]),
  );
  assert.equal(spam.a, null);
  assert.equal(spam.hidden, 1);

  // The wallet's own failure is news; someone else's is not, and is not counted.
  const mine = read(tx([O, R], [1e9, 0], [1e9 - FEE, 0], [[], []], { err: { InstructionError: [0, "Custom"] } }));
  assert.equal(mine.a?.kind, "failed");
  const theirs = read(tx([S, O], [1e9, 0], [1e9 - FEE, 0], [[], []], { err: { InstructionError: [0, "Custom"] } }));
  assert.equal(theirs.a, null);
  assert.equal(theirs.hidden, 0);
});

test("a position enters at what was paid for it, however long ago", async () => {
  const HOUR = 3_600_000;
  const DAY = 24 * HOUR;
  const now = Date.now();
  const tickAt = Math.floor(now / HOUR) * HOUR;
  const [M, N, P, Q, R, U] = ["Mint", "Next", "Plain", "Quick", "Rare", "Usd"].map((n) => `${n}1111111111111111111111111111`);
  const rec = (mint: string, price: number, closes?: number[]) => {
    const day = closes && encodeTicks(closes);
    return {
      mint, symbol: mint, name: mint, price, liquidity: 1, verified: true,
      ...(day ? { ticks: day.ticks, tickLo: day.lo, tickHi: day.hi, tickAt } : {}),
    } as TokenRecord;
  };
  // SOL flat at $100 today; M from $1 to $2 across the day; Q, R and U with no day of their own.
  const sol = rec(SOL_MINT, 100, new Array(24).fill(100));
  const m = rec(M, 2, Array.from({ length: 24 }, (_, i) => 1 + i / 23));
  const n = rec(N, 4, new Array(24).fill(4));
  const p = rec(P, 1, new Array(24).fill(1));
  const q = rec(Q, 0.02);
  const r = rec(R, 5);
  const u = rec(U, 1);
  const recs = new Map([sol, m, n, p, q, r, u].map((x) => [x.mint, x]));
  const lookup = (mints: string[]) => new Map(mints.filter((x) => recs.has(x)).map((x) => [x, recs.get(x)!]));
  // Before today, from the chart API: SOL at $80 until twenty days ago, $90 until a week ago,
  // then $95; M at $2; N at $1 until a week ago, then $3; U at $1. Q is too new for it, R unknown.
  const hourly = (f: (daysAgo: number) => number): PriceSeries[] => [
    { at: tickAt, step: HOUR, v: Array.from({ length: 2000 }, (_, i) => f((now - (tickAt - (1999 - i) * HOUR)) / DAY)) },
  ];
  const pasts: Record<string, PriceSeries[]> = {
    [SOL_MINT]: hourly((d) => (d > 20 ? 80 : d > 7 ? 90 : 95)),
    [M]: hourly(() => 2),
    [N]: hourly((d) => (d > 7 ? 1 : 3)),
    [P]: hourly(() => 1),
    [U]: hourly(() => 1),
  };
  const asked: string[] = [];
  const older = async (mint: string) => {
    asked.push(mint);
    return pasts[mint] ?? [];
  };
  const act = (daysAgo: number, moves: [string, number, number][]): Activity => ({
    signature: `s${daysAgo}`,
    at: now - daysAgo * DAY,
    kind: "swap",
    moves: moves.map(([mint, amount, decimals]) => ({ mint, symbol: "", decimals, amount: String(amount) })),
  });
  const past = [
    // 10 SOL arrive when SOL was $80.
    act(30, [[SOL_MINT, 10e9, 9]]),
    // 10 N for $10, all sold, then 10 more for $30: only the position held now counts.
    act(25, [[U, -10e6, 6], [N, 10e6, 6]]),
    act(15, [[N, -10e6, 6], [U, 12e6, 6]]),
    // 1 SOL ($90) for 50 M ($100): the $90 paid is what they cost.
    act(10, [[SOL_MINT, -1e9, 9], [M, 50e6, 6]]),
    // Half of them for 0.5 SOL, which cost the $50 of M given for it.
    act(5, [[M, -25e6, 6], [SOL_MINT, 0.5e9, 9]]),
    // 0.1 SOL ($9.50) for 1000 Q, which nothing else can price.
    act(2, [[SOL_MINT, -0.1e9, 9], [Q, 1000e6, 6]]),
    act(2, [[U, -30e6, 6], [N, 10e6, 6]]),
    // 5 of the P held from before anything here reaches.
    act(1.5, [[P, -5e6, 6], [U, 5e6, 6]]),
    // 1 SOL for 40 M three hours ago, priced off today's ticks.
    act(3 / 24, [[SOL_MINT, -1e9, 9], [M, 40e6, 6]]),
    // 3 R received an hour ago, with nothing to price them by.
    act(1 / 24, [[R, 3e6, 6]]),
  ];
  const held = [
    { rec: sol, units: 8.4 },
    { rec: m, units: 65 },
    { rec: n, units: 10 },
    { rec: p, units: 7 },
    { rec: q, units: 1000 },
    { rec: r, units: 3 },
  ];
  const near = (a: number | undefined, b: number) => assert.ok(a != null && Math.abs(a / b - 1) < 1e-3, `${a} ≉ ${b}`);
  // Read as far as a walk goes, which stops short of where P began.
  const got = await averageEntries(held, past, { lookup, older, cut: true });
  // 10 at $80, 1 out at the average, 0.5 in for $50; the sales since leave the average where it was.
  near(got.entries[SOL_MINT], 770 / 9.5);
  // 50 for $90, half sold at the average, 40 for $100: $145 for 65.
  near(got.entries[M], 145 / 65);
  // Bought again after it was sold out: the second buy's price alone.
  near(got.entries[N], 3);
  // What was paid, though the chart API has nothing for Q.
  near(got.entries[Q], 0.0095);
  // Nothing here reaches where P began, and nothing knows what R was worth: given up on, not guessed.
  assert.equal(got.entries[P], undefined);
  assert.equal(got.entries[R], undefined);
  assert.deepEqual(got.far.sort(), [P, R].sort());
  assert.ok(got.settled);
  // Only for what today's ticks cannot price, once each.
  assert.equal(asked.length, new Set(asked).size);
  assert.ok(!asked.includes(P));

  // Read to the wallet's first transaction and still short of P: the index is behind, not P given up on.
  const behind = await averageEntries(held, past, { lookup, older });
  assert.ok(!behind.settled);
  assert.deepEqual(behind.far, [R]);

  // A trade since, worked on from the basis alone, comes out as a walk through everything would,
  // and asks the chart API nothing: today is priced off the ticks.
  const trade = act(0.5 / 24, [[SOL_MINT, -1e9, 9], [M, 30e6, 6]]);
  const later = held.map((h) => (h.rec === sol ? { rec: sol, units: 7.4 } : h.rec === m ? { rec: m, units: 95 } : h));
  asked.length = 0;
  const step = await averageEntries(later, [trade], { lookup, older, seed: got.lots, cut: true });
  assert.equal(asked.length, 0);
  const whole = await averageEntries(later, [...past, trade], { lookup, older, cut: true });
  for (const mint of [SOL_MINT, M, N, Q]) near(step.entries[mint], whole.entries[mint]!);
  assert.deepEqual(step.far.sort(), whole.far.sort());

  // The basis adds up with what came since; not with a token's units off, nor without a holding it never knew.
  const basis = { slot: 1, lots: got.lots, far: got.far };
  assert.ok(follows(later, basis, [trade]));
  assert.ok(!follows(later, { ...basis, lots: { ...got.lots, [N]: [12, 36] } }, [trade]));
  assert.ok(!follows(later, { slot: 1, lots: {} }, [trade]));
});

test("posting waits ten minutes", () => {
  const now = 1_000_000;
  assert.equal(postWait(0, now), 0);
  assert.equal(postWait(now, now), 10 * 60 * 1000);
  assert.equal(postWait(now - 10 * 60 * 1000, now), 0);
  assert.match(waitText(10 * 60 * 1000), /10 min/);
  assert.equal(username(" Ada "), "ada");
  assert.equal(username("no"), null);
});

test("a post keeps its line breaks, one empty line between paragraphs at most", () => {
  const words = (input: string) => {
    const out = postText(input);
    return out.ok ? out.text : out.error;
  };
  assert.equal(words("one\r\ntwo\rthree"), "one\ntwo\nthree");
  assert.equal(words("  one  \n\n\n\n  two\t\tthree \n"), "one\n\ntwo three");
  assert.equal(words("a\n \n \nb"), "a\n\nb", "a line of spaces is an empty line");
  assert.equal(words("tab\u0007bell"), "tab bell");
  assert.equal(words("\n\n"), "");
});

function packPost(text: string, photos: [Buffer, Buffer][], memo?: { bytes: Buffer; ms: number; wave: string }): Buffer {
  const encoded = Buffer.from(text);
  const head = Buffer.alloc(2);
  head.writeUInt16BE(encoded.length);
  const parts: Buffer[] = [head, encoded, Buffer.from([photos.length])];
  for (const [small, full] of photos) {
    const len = Buffer.alloc(8);
    len.writeUInt32BE(small.length, 0);
    len.writeUInt32BE(full.length, 4);
    parts.push(len, small, full);
  }
  if (memo) {
    const len = Buffer.alloc(8);
    len.writeUInt32BE(memo.bytes.length, 0);
    len.writeUInt32BE(memo.ms, 4);
    parts.push(len, Buffer.from(memo.wave, "latin1"), memo.bytes);
  }
  return Buffer.concat(parts);
}

/** The EBML header Chrome's MediaRecorder writes, then `n` bytes standing in for the recording. */
function webm(n: number): Buffer {
  return Buffer.concat([
    Buffer.from("1a45dfa39f4286810142f7810142f2810442f381084282847765626d4287810442858102", "hex"),
    Buffer.alloc(n, 7),
  ]);
}

/** An ftyp box, as Safari's MediaRecorder opens an MP4 with. */
function mp4(n: number): Buffer {
  return Buffer.concat([Buffer.from("0000001c667479706d7034320000000069736f6d6d703432", "hex"), Buffer.alloc(n, 7)]);
}

function jpeg(w: number, h: number): Buffer {
  const buf = Buffer.from([
    0xff, 0xd8, 0xff, 0xc0, 0x00, 0x0b, 0x08, 0x00, 0x00, 0x00, 0x00, 0x01, 0x01, 0x11, 0x00, 0xff, 0xd9,
  ]);
  buf.writeUInt16BE(h, 7);
  buf.writeUInt16BE(w, 9);
  return buf;
}

function coseP256(x: Buffer, y: Buffer): Buffer {
  return Buffer.concat([
    Buffer.from([0xa5, 0x01, 0x02, 0x03, 0x26, 0x20, 0x01, 0x21, 0x58, 0x20]),
    x,
    Buffer.from([0x22, 0x58, 0x20]),
    y,
  ]);
}

function authData(rpId: string, flags: number, count: number, credId: Uint8Array | null, cose: Uint8Array | null): Buffer {
  const counter = Buffer.alloc(4);
  counter.writeUInt32BE(count);
  const parts: Uint8Array[] = [createHash("sha256").update(rpId).digest(), Buffer.from([flags]), counter];
  if (credId && cose) {
    const len = Buffer.alloc(2);
    len.writeUInt16BE(credId.length);
    parts.push(Buffer.alloc(16), len, credId, cose);
  }
  return Buffer.concat(parts);
}

type Call = (
  method: string,
  urlPath: string,
  body?: Record<string, unknown>,
) => Promise<{ status: number; json: Record<string, any> | null; text: string }>;

/**
 * The passkey every account adds before it may do anything else, made the way
 * the browser makes one: against `opt`, the challenge sign-up, login or
 * recovery answered with (`passkeySetup`), or /passkey/options's. Its private
 * half comes back, to sign as the account later.
 */
async function addPasskey(call: Call, opt: unknown, origin: string, credId: Buffer = randomBytes(16)) {
  const challenge = (opt as { challenge?: unknown } | null)?.challenge;
  assert.equal(typeof challenge, "string", "a challenge to add the passkey with");
  const { publicKey, privateKey } = generateKeyPairSync("ec", { namedCurve: "P-256" });
  const jwk = publicKey.export({ format: "jwk" }) as { x: string; y: string };
  const cose = coseP256(Buffer.from(jwk.x, "base64url"), Buffer.from(jwk.y, "base64url"));
  const regAuth = authData("127.0.0.1", 0x45, 0, credId, cose);
  const attestation = Buffer.concat([
    Buffer.from([0xa3, 0x63]), Buffer.from("fmt"), Buffer.from([0x64]), Buffer.from("none"),
    Buffer.from([0x67]), Buffer.from("attStmt"), Buffer.from([0xa0]),
    Buffer.from([0x68]), Buffer.from("authData"), Buffer.from([0x58, regAuth.length]), regAuth,
  ]);
  const enrolled = await call("POST", "/api/social/passkey", {
    id: credId.toString("base64url"),
    challenge,
    clientData: Buffer.from(JSON.stringify({ type: "webauthn.create", challenge, origin })).toString("base64url"),
    attestation: attestation.toString("base64url"),
  });
  assert.equal(enrolled.status, 200, enrolled.text);
  return { privateKey, credId };
}

test("accounts, posts, friends, phrase, and a passkey", async () => {
  await useTestDatabase();
  await ensureSchema();
  await resetSocial();
  const app = express();
  app.set("trust proxy", true);
  // As src/server.ts has it: state tags on every GET, ahead of the routes.
  app.use(stateTags);
  app.use("/api/social", socialRouter);
  app.get("/social/a/:name", sendAvatar);
  app.get("/social/t/:name", sendAvatar);
  app.get("/social/i/:id/:n", sendPostPhoto);
  const server: Server = await new Promise((resolve) => {
    const listening = createServer(app);
    listening.listen(0, "127.0.0.1", () => resolve(listening));
  });
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("no port");
  const base = `http://127.0.0.1:${address.port}`;
  let jar = "";
  let client = "10.0.0.1";
  /**
   * Password routes allow three calls a minute per address. Each one here
   * stands for its own visitor, unless `pinned` holds the address still to
   * test that limit itself.
   */
  const PASSWORD_ROUTE = /^\/api\/social\/(login|register|recover|phrase|passkey\/options)$/;
  let visitors = 0;
  let pinned = false;

  async function call(method: string, urlPath: string, body?: Buffer | Record<string, unknown> | string) {
    const from = PASSWORD_ROUTE.test(urlPath) && !pinned ? `10.9.${++visitors >> 8}.${visitors & 255}` : client;
    const headers: Record<string, string> = { Origin: base, Accept: "application/json", "X-Forwarded-For": from };
    if (jar) headers.Cookie = jar;
    let payload: Buffer | string | undefined;
    if (Buffer.isBuffer(body)) {
      headers["Content-Type"] = urlPath.endsWith("/avatar") ? "image/jpeg" : "application/octet-stream";
      payload = body;
    } else if (body !== undefined) {
      headers["Content-Type"] = "application/json";
      payload = typeof body === "string" ? body : JSON.stringify(body);
    }
    const res = await fetch(base + urlPath, { method, headers, body: payload });
    const set = res.headers.getSetCookie?.() ?? [];
    const map = new Map(
      jar
        .split("; ")
        .filter(Boolean)
        .map((part) => {
          const i = part.indexOf("=");
          return [part.slice(0, i), part.slice(i + 1)] as const;
        }),
    );
    for (const cookie of set) {
      const pair = cookie.split(";")[0];
      const i = pair.indexOf("=");
      const name = pair.slice(0, i);
      const value = pair.slice(i + 1);
      if (/Max-Age=0/i.test(cookie)) map.delete(name);
      else map.set(name, value);
    }
    jar = [...map].map(([key, value]) => `${key}=${value}`).join("; ");
    const text = await res.text();
    let json: Record<string, unknown> | null = null;
    try {
      json = text ? (JSON.parse(text) as Record<string, unknown>) : null;
    } catch {
      json = { raw: text };
    }
    return { status: res.status, json, text };
  }

  try {
    const ada = await call("POST", "/api/social/register", {
      username: "Ada",
      password: "password1",
      terms: true,
    });
    assert.equal(ada.status, 200);
    assert.equal(ada.json?.name, "ada");
    assert.equal(typeof ada.json?.address, "string");
    assert.equal(JSON.stringify(ada.json).includes("phrase"), false);
    const adaAddress = String(ada.json?.address);
    // Signed in, and held to adding a passkey before anything else; sign-up
    // answered with the challenge for it, so no password is asked again.
    const rpId = "127.0.0.1";
    const held = await call("POST", "/api/social/post", { text: "first" });
    assert.equal(held.status, 403, held.text);
    assert.equal(held.json?.passkeySetup, true);
    assert.equal(held.json?.passkey, false);
    const { privateKey, credId } = await addPasskey(call, ada.json?.passkeySetup, base, Buffer.from("credential-id-001"));
    assert.deepEqual(((await call("GET", "/api/social/me")).json?.me as { passkey: unknown }).passkey, { id: credId.toString("base64url") });

    // Pinball and Snake: no score is taken as posted any more; a game counts
    // only through a session synced from its start to its end (play.ts, below).
    // From an address of its own, so these writes leave the rest of the test its allowance.
    client = "10.0.7.7";
    assert.deepEqual((await call("GET", "/api/social/pinball")).json, { top: [], best: 0 });
    for (const game of ["pinball", "snake"]) {
      assert.equal((await call("POST", `/api/social/${game}`, { score: 12_340 })).status, 404, `${game} takes no score`);
    }
    const session = await call("POST", "/api/social/pinball/start");
    assert.equal(session.status, 200, session.text);
    assert.equal((await call("POST", "/api/social/pinball/sync", { id: (session.json as { id: string }).id, s: 0 })).status, 200);
    assert.equal((await call("POST", "/api/social/pinball/end", { id: (session.json as { id: string }).id, s: 12_345 })).status, 409, "not a pinball score");
    const synced = ((await call("POST", "/api/social/pinball/start")).json as { id: string }).id;
    await call("POST", "/api/social/pinball/sync", { id: synced, s: 0 });
    const played = await call("POST", "/api/social/pinball/end", { id: synced, s: 12_340 });
    assert.equal(played.status, 200, played.text);
    assert.deepEqual([(played.json as Record<string, unknown>).score, (played.json as Record<string, unknown>).best, (played.json as Record<string, unknown>).rank], [12_340, 12_340, 1]);
    assert.deepEqual((played.json as Record<string, unknown>).unlocked, ["bd:pb1", "bd:pb2", "bd:pb3", "bd:pb4", "bd:pb5"], "first place: every mushroom");
    assert.deepEqual((played.json as Record<string, unknown>).top, [{ name: "ada", score: 12_340 }]);
    assert.equal((await call("POST", "/api/social/pinball/end", { id: synced, s: 99_990 })).status, 409, "a session ends once");
    client = "10.0.0.1";
    /**
     * A password login, and the passkey step every password login takes now.
     * Counter 0 is an authenticator that does not count, which leaves the
     * counted assertions below to start from 1.
     */
    async function logIn(name: string, password: string, key = privateKey) {
      const first = await call("POST", "/api/social/login", { username: name, password });
      if (first.status !== 200 || !first.json?.passkey) return first;
      const ch = String((first.json.passkey as { challenge: string }).challenge);
      const cdata = Buffer.from(JSON.stringify({ type: "webauthn.get", challenge: ch, origin: base }));
      const auth = authData(rpId, 0x05, 0, null, null);
      return call("POST", "/api/social/login/passkey", {
        username: name,
        challenge: ch,
        clientData: cdata.toString("base64url"),
        authenticatorData: auth.toString("base64url"),
        signature: sign("sha256", Buffer.concat([auth, createHash("sha256").update(cdata).digest()]), key).toString("base64url"),
      });
    }
    const adaTerms = (await getUser("ada"))?.terms;
    assert.equal(adaTerms?.version, TERMS_VERSION);
    assert.ok(adaTerms && Date.now() - adaTerms.at < 60_000);
    jar = "";
    const secret = /passHash|pass_hash|phraseCt|phrase_ct|phraseSalt|phrase_salt|"cose"/;
    const pub = await call("GET", "/api/social/u/ada");
    assert.equal(pub.status, 200);
    assert.equal(secret.test(pub.text), false);
    // A new account starts with its own picture, drawn at sign-up in its name's colours.
    const start = await drawAvatar("ada");
    assert.equal((pub.json?.user as { avatarRev: number }).avatarRev, 1);
    assert.ok(Buffer.from(await (await fetch(`${base}/social/a/ada?v=1`)).arrayBuffer()).equals(start.full));
    assert.ok(Buffer.from(await (await fetch(`${base}/social/t/ada?v=1`)).arrayBuffer()).equals(start.tiny));
    assert.deepEqual(jpegSize(start.full), { w: 480, h: 480 });
    assert.deepEqual(jpegSize(start.tiny), { w: 80, h: 80 });
    assert.equal((await call("GET", "/api/social/friends")).status, 401);
    assert.equal((await call("GET", "/api/social/users?q=ada")).status, 401);
    assert.equal((await call("POST", "/api/social/phrase", { password: "password1" })).status, 401);

    const ben = await call("POST", "/api/social/register", {
      username: "ben",
      password: "password2",
      terms: true,
    });
    assert.equal(ben.status, 200);
    const benKey = (await addPasskey(call, ben.json?.passkeySetup, base)).privateKey;
    jar = "";

    const unagreed = await call("POST", "/api/social/register", { username: "dee", password: "password4" });
    assert.equal(unagreed.status, 400);

    const taken = await call("POST", "/api/social/register", {
      username: "ada",
      password: "password1",
      terms: true,
    });
    assert.equal(taken.status, 409);

    const bad = await call("POST", "/api/social/login", { username: "ada", password: "nope" });
    assert.equal(bad.status, 401);

    const login = await logIn("ada", "password1");
    assert.equal(login.status, 200, login.text);
    assert.ok(jar.includes("soc="));

    const timeline = await call("GET", "/api/social/timeline");
    assert.equal((timeline.json?.me as { name: string }).name, "ada");

    const post = await call("POST", "/api/social/post", { text: "hello @Ben" });
    assert.equal(post.status, 200);
    const postId = String((post.json?.post as { id: string }).id);
    assert.equal((post.json?.post as { text: string }).text, "hello @Ben");

    const again = await call("POST", "/api/social/post", { text: "too soon" });
    assert.equal(again.status, 429);
    assert.match(String(again.json?.error), /10 min/);

    // When the account may post again is a time, the same on every answer, so
    // a copy kept and shown again later (src/state.ts) is still right.
    const posted = (post.json?.post as { at: number }).at;
    const first = (await call("GET", "/api/social/me")).json?.me as { nextPost: number };
    assert.equal(first.nextPost, posted + 10 * 60 * 1000);
    await new Promise((resolve) => setTimeout(resolve, 20));
    assert.equal(((await call("GET", "/api/social/me")).json?.me as { nextPost: number }).nextPost, first.nextPost);

    const selfReply = await call("POST", "/api/social/reply", { post: postId, text: "myself" });
    assert.equal(selfReply.status, 200);

    const own = await call("GET", "/api/social/notes");
    assert.equal((own.json?.notes as unknown[]).length, 0, "replying to your own post notifies nobody");

    const beforeLogout = jar;
    await call("POST", "/api/social/logout", {});
    assert.equal(jar.includes("soc="), false);
    // Logging out ends the session everywhere, not only in this browser.
    jar = beforeLogout;
    assert.equal((await call("GET", "/api/social/me")).json?.me, null, "a copied cookie dies with logout");
    jar = "";
    assert.equal((await call("GET", "/api/social/notes")).status, 401);

    // A throwaway account for the guessing limits, so nobody below is held up.
    assert.equal((await call("POST", "/api/social/register", { username: "cat", password: "password3", terms: true })).status, 200);
    jar = "";
    // Three password guesses a minute from one address, whatever the account.
    pinned = true;
    client = "10.0.0.9";
    for (let i = 0; i < 3; i++) {
      assert.equal((await call("POST", "/api/social/login", { username: "cat", password: "wrong" + i })).status, 401);
    }
    assert.equal((await call("POST", "/api/social/login", { username: "cat", password: "password3" })).status, 429);
    pinned = false;
    client = "10.0.0.1";
    // And three wrong a minute per account, from any number of addresses.
    const catLocked = await call("POST", "/api/social/login", { username: "cat", password: "password3" });
    assert.equal(catLocked.status, 429, "cat's three misses above hold the account for a minute");
    assert.match(String(catLocked.json?.error), /Too many wrong passwords/);

    const benIn = await logIn("ben", "password2", benKey);
    assert.equal(benIn.status, 200);

    const pair = (): [Buffer, Buffer] => [jpeg(8, 8), jpeg(8, 8)];
    const tooMany = await call("POST", "/api/social/post", packPost("x", [pair(), pair(), pair(), pair(), pair()]));
    assert.equal(tooMany.status, 400);
    assert.match(String(tooMany.json?.error), /Four photos/);
    const notJpeg = await call("POST", "/api/social/post", packPost("", [[Buffer.from("nope"), jpeg(8, 8)]]));
    assert.equal(notJpeg.status, 400);

    const phone0 = Buffer.concat([jpeg(16, 12), Buffer.from([1])]);
    const desk0 = jpeg(40, 20);
    const pictured = await call(
      "POST",
      "/api/social/post",
      packPost("", [
        [phone0, desk0],
        [jpeg(12, 16), jpeg(20, 30)],
      ]),
    );
    assert.equal(pictured.status, 200);
    const picturedPost = pictured.json?.post as { id: string; text: string; photos: number; sizes: number[][] };
    assert.equal(picturedPost.text, "");
    assert.equal(picturedPost.photos, 2);
    assert.deepEqual(picturedPost.sizes, [[40, 20], [20, 30]], "each picture's size is the desktop file's");
    const shot = await fetch(`${base}/social/i/${picturedPost.id}/0`);
    assert.equal(shot.status, 200);
    assert.equal(shot.headers.get("content-type"), "image/jpeg");
    assert.equal((await shot.arrayBuffer()).byteLength, desk0.length);
    const phoneShot = await fetch(`${base}/social/i/${picturedPost.id}/0?m=1`);
    assert.equal(phoneShot.status, 200);
    assert.equal((await phoneShot.arrayBuffer()).byteLength, phone0.length);
    assert.equal((await fetch(`${base}/social/i/${picturedPost.id}/1`)).status, 200);
    assert.equal((await fetch(`${base}/social/i/${picturedPost.id}/2`)).status, 404);
    const feed = await call("GET", "/api/social/timeline");
    const card = (feed.json?.posts as { by: string; photos: number; text: string; sizes: number[][] }[]).find((row) => row.by === "ben");
    assert.equal(card?.photos, 2);
    assert.deepEqual(card?.sizes, [[40, 20], [20, 30]]);
    assert.equal(card?.text, "");

    // A snapshot's tag (src/state.ts): the offline app asks with it, and an
    // unchanged timeline is a 304 with no body. The no-cache is what a browser
    // adds to a request with a conditional header of its author's.
    const check = (tag: string) =>
      fetch(`${base}/api/social/timeline`, {
        headers: { Cookie: jar, "X-UG-Check": "1", "If-None-Match": tag, "Cache-Control": "no-cache" },
      });
    const snapshot = (await fetch(`${base}/api/social/timeline`, { headers: { Cookie: jar } })).headers.get("etag") ?? "";
    assert.match(snapshot, /^"[\w-]+(\.[\w-]+)?"$/);
    const same = await check(snapshot);
    assert.equal(same.status, 304);
    assert.equal(await same.text(), "");

    const reply = await call("POST", "/api/social/reply", { post: postId, text: "nice @ada" });
    assert.equal(reply.status, 200);
    // The reply count moved, and the reply is on the timeline, so the same snapshot is out of date.
    assert.equal((await check(snapshot)).status, 200);
    const lookup = await call("GET", "/api/social/users?q=ad");
    assert.equal(lookup.status, 200);
    assert.equal(/pass_hash|phrase_ct|passkey_cose/.test(lookup.text), false);
    const people = lookup.json?.users as { name: string; friend: boolean }[];
    assert.equal(people.length, 1);
    assert.equal(people[0].name, "ada");
    assert.equal(people[0].friend, false);
    const wild = await call("GET", "/api/social/users?q=" + encodeURIComponent("a_"));
    assert.equal((wild.json?.users as unknown[]).length, 0);
    const self = await call("GET", "/api/social/users?q=ben");
    assert.equal((self.json?.users as unknown[]).length, 0);
    const blank = await call("GET", "/api/social/users");
    assert.equal((blank.json?.users as unknown[]).length, 0);
    await call("POST", "/api/social/logout", {});
    const found = await call("GET", "/api/social/people?q=" + encodeURIComponent("@Ada"));
    assert.equal(found.status, 200);
    assert.equal(/pass_hash|phrase_ct|passkey_cose|address/.test(found.text), false);
    assert.deepEqual((found.json?.people as { name: string }[]).map((p) => p.name), ["ada"]);
    assert.equal(((await call("GET", "/api/social/people?q=ad")).json?.people as unknown[]).length, 0);
    assert.equal(((await call("GET", "/api/social/people?q=a_%25")).json?.people as unknown[]).length, 0);
    await logIn("ben", "password2", benKey);

    // The profile card offers Add until it has been used.
    const before = await call("GET", "/api/social/u/ada");
    assert.equal((before.json?.user as { friend: boolean }).friend, false);
    const added = await call("POST", "/api/social/friends", { username: "ada" });
    assert.equal(added.status, 200);
    assert.equal((added.json?.friends as { name: string }[])[0].name, "ada");
    const friends = await call("GET", "/api/social/friends");
    assert.equal((friends.json?.friends as { name: string }[])[0].name, "ada");
    const marked = await call("GET", "/api/social/users?q=ada");
    assert.equal((marked.json?.users as { friend: boolean }[])[0].friend, true);
    const after = await call("GET", "/api/social/u/ada");
    assert.equal((after.json?.user as { friend: boolean }).friend, true);
    await call("POST", "/api/social/logout", {});
    const out = await call("GET", "/api/social/u/ada");
    assert.equal((out.json?.user as { friend: boolean }).friend, false);

    const adaIn = await logIn("ada", "password1");
    assert.equal(adaIn.status, 200);
    const noted = await call("GET", "/api/social/notes");
    const notes = noted.json?.notes as { from: string; post: string; avatarRev: number; at: number; seen: boolean }[];
    assert.equal(notes.length, 1);
    assert.equal(notes[0].from, "ben");
    // The note opens the reply, which its page draws under ada's post.
    assert.equal(notes[0].post, (reply.json?.reply as { id: string }).id);
    assert.equal(typeof notes[0].avatarRev, "number");
    assert.equal(typeof notes[0].at, "number");
    assert.equal(notes[0].seen, false);
    assert.equal((noted.json?.me as { unseen: number }).unseen, 1);

    // The phrase is behind the passkey, never the password.
    const phrase = await call("POST", "/api/social/phrase", { password: "password1" });
    assert.equal(phrase.status, 403, phrase.text);
    assert.equal(phrase.json?.passkey, true);
    assert.equal("phrase" in (phrase.json ?? {}), false);
    // What the database keeps of it opens with neither the password nor WALLET_KEY alone,
    // and its password hash is under the pepper.
    assert.match(String((await getUser("ada"))?.phraseCt), /^wrapped\./);
    assert.match(String((await getUser("ada"))?.passHash), /^peppered\./);
    let adaPhrase = "";

    // Every send is confirmed with a passkey, however small; the session alone
    // moves nothing, and neither does the password.
    const tiny = { to: base58(Buffer.alloc(32, 7)), mint: SOL_MINT, amount: "1" };
    const unconfirmed = await call("POST", "/api/social/send", tiny);
    assert.equal(unconfirmed.status, 403, unconfirmed.text);
    assert.equal(unconfirmed.json?.stepUp, true);
    assert.equal(unconfirmed.json?.passkey, true, "ada is asked for hers");
    const byPassword = await call("POST", "/api/social/send", { ...tiny, password: "password1" });
    assert.equal(byPassword.status, 403, byPassword.text);
    assert.equal(byPassword.json?.stepUp, true);
    // A swap states the output it reviewed, or it is not a swap the server will make.
    const unreviewed = await call("POST", "/api/social/swap", {
      inputMint: SOL_MINT,
      outputMint: "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v",
      amount: "1000",
      slippageBps: 100,
    });
    assert.equal(unreviewed.status, 400);

    const frozen = await call("POST", "/api/social/profile", { username: "eve", bio: "nope" });
    assert.equal(frozen.status, 400);
    assert.match(String(frozen.json?.error), /can't be changed/);

    const saved = await call("POST", "/api/social/profile", { bio: "hello there", loc: "Lisbon" });
    assert.equal(saved.status, 200);
    // The answer is the saved state, which Edit profile redraws from.
    const savedMe = saved.json?.me as { bio: string; loc: string };
    assert.equal(savedMe.bio, "hello there");
    assert.equal(savedMe.loc, "Lisbon");
    const profile = await call("GET", "/api/social/u/ada");
    const user = profile.json?.user as { bio: string; loc: string; name: string };
    assert.equal(user.bio, "hello there");
    assert.equal(user.loc, "Lisbon");
    assert.equal(user.name, "ada");

    const wide = await call("POST", "/api/social/avatar", jpeg(20, 10));
    assert.equal(wide.status, 400);
    assert.match(String(wide.json?.error), /portrait/);

    const photo = await call("POST", "/api/social/avatar", jpeg(10, 20));
    assert.equal(photo.status, 200);
    assert.equal((photo.json?.me as { avatarRev: number }).avatarRev, photo.json?.avatarRev);
    const avatar = await fetch(`${base}/social/a/ada?v=${photo.json?.avatarRev}`);
    assert.equal(avatar.status, 200);
    assert.equal(avatar.headers.get("content-type"), "image/jpeg");
    assert.equal((await call("GET", "/api/social/avatar")).json?.own, true);
    const reset = await call("DELETE", "/api/social/avatar");
    assert.equal(reset.status, 200, reset.text);
    assert.ok(Number(reset.json?.avatarRev) > Number(photo.json?.avatarRev));
    assert.equal((await call("GET", "/api/social/avatar")).json?.own, false);

    // An account from before passkeys were required: its password login
    // signs it in, held to adding one, and hands it the challenge for it; a
    // session that missed that challenge adds one with the password. Its own
    // address: the write bucket is twenty calls deep, and ada's above spent it.
    client = "10.0.0.4";
    assert.equal((await call("POST", "/api/social/logout", {})).status, 200);
    assert.equal((await call("POST", "/api/social/register", { username: "fay", password: "password5", terms: true })).status, 200);
    await call("POST", "/api/social/logout", {});
    const fayIn = await call("POST", "/api/social/login", { username: "fay", password: "password5" });
    assert.equal(fayIn.status, 200, fayIn.text);
    assert.equal(fayIn.json?.name, "fay");
    assert.equal(typeof (fayIn.json?.passkeySetup as { challenge: string }).challenge, "string");
    assert.ok(jar.includes("soc="));
    const fayHeld = await call("GET", "/api/social/friends");
    assert.equal(fayHeld.status, 403, fayHeld.text);
    assert.equal(fayHeld.json?.passkeySetup, true);
    assert.equal((await call("POST", "/api/social/swap/passkey/options", {})).status, 403, "and certainly no trading");
    assert.equal(((await call("GET", "/api/social/me")).json?.me as { passkey: unknown }).passkey, false, "who she is still answers");
    assert.equal((await call("POST", "/api/social/passkey/options", {})).status, 403, "needs the password");
    const options = await call("POST", "/api/social/passkey/options", { password: "password5" });
    assert.equal(options.status, 200);
    const challenge = Buffer.from(String(options.json?.challenge), "base64url");
    await addPasskey(call, options.json, base);
    assert.equal((await call("GET", "/api/social/friends")).status, 200, "a passkey on, the account is hers to use");
    // The challenge her login handed out was for an account with no passkey; it replaces nothing now.
    const spent = await call("POST", "/api/social/passkey", {
      id: "x",
      challenge: (fayIn.json?.passkeySetup as { challenge: string }).challenge,
      clientData: "e30",
      attestation: "oA",
    });
    assert.equal(spent.status, 401, spent.text);

    assert.equal((await call("POST", "/api/social/logout", {})).status, 200);
    client = "10.0.0.1";
    const needsKey = await call("POST", "/api/social/login", {
      username: "ada",
      password: "password1",
    });
    assert.equal(needsKey.status, 200);
    assert.ok(needsKey.json?.passkey);
    assert.equal(jar.includes("soc="), false);

    const loginChallenge = String((needsKey.json?.passkey as { challenge: string }).challenge);
    const getClient = Buffer.from(
      JSON.stringify({ type: "webauthn.get", challenge: loginChallenge, origin: base }),
    );
    const getAuth = authData(rpId, 0x05, 1, null, null);
    const signed = Buffer.concat([getAuth, createHash("sha256").update(getClient).digest()]);
    const signature = sign("sha256", signed, privateKey);
    const authed = await call("POST", "/api/social/login/passkey", {
      username: "ada",
      challenge: loginChallenge,
      clientData: getClient.toString("base64url"),
      authenticatorData: getAuth.toString("base64url"),
      signature: signature.toString("base64url"),
    });
    assert.equal(authed.status, 200, authed.text);
    assert.ok(jar.includes("soc="));

    const seen = await call("GET", "/api/social/timeline");
    assert.deepEqual((seen.json?.me as { passkey: unknown }).passkey, { id: credId.toString("base64url") });
    assert.equal(challenge.length, 32);

    await call("POST", "/api/social/logout", {});
    const alone = await call("POST", "/api/social/passkey/login", {});
    assert.equal(alone.status, 200, alone.text);
    const aloneChallenge = String(alone.json?.challenge);
    const aloneClient = Buffer.from(
      JSON.stringify({ type: "webauthn.get", challenge: aloneChallenge, origin: base }),
    );
    const aloneAuth = authData(rpId, 0x05, 2, null, null);
    const aloneSig = sign(
      "sha256",
      Buffer.concat([aloneAuth, createHash("sha256").update(aloneClient).digest()]),
      privateKey,
    );
    const byKey = await call("POST", "/api/social/login/passkey", {
      id: credId.toString("base64url"),
      challenge: aloneChallenge,
      clientData: aloneClient.toString("base64url"),
      authenticatorData: aloneAuth.toString("base64url"),
      signature: aloneSig.toString("base64url"),
    });
    assert.equal(byKey.status, 200, byKey.text);
    assert.equal(byKey.json?.name, "ada");
    assert.ok(jar.includes("soc="));
    assert.equal(((await call("GET", "/api/social/me")).json?.me as { name: string }).name, "ada");

    // Its own address: the secrets bucket is five calls deep, and the phrase tests above spent it.
    client = "10.0.0.2";
    async function unlock(count: number, signer = privateKey) {
      const opt = await call("POST", "/api/social/phrase/passkey/options", {});
      assert.equal(opt.status, 200, opt.text);
      assert.equal(opt.json?.id, credId.toString("base64url"));
      const ch = String(opt.json?.challenge);
      const cdata = Buffer.from(JSON.stringify({ type: "webauthn.get", challenge: ch, origin: base }));
      const auth = authData(rpId, 0x05, count, null, null);
      const sig = sign("sha256", Buffer.concat([auth, createHash("sha256").update(cdata).digest()]), signer);
      return call("POST", "/api/social/phrase/passkey", {
        challenge: ch,
        clientData: cdata.toString("base64url"),
        authenticatorData: auth.toString("base64url"),
        signature: sig.toString("base64url"),
      });
    }
    const byPasskey = await unlock(3);
    assert.equal(byPasskey.status, 200, byPasskey.text);
    adaPhrase = String(byPasskey.json?.phrase);
    const words = adaPhrase.split(" ");
    assert.equal(words.length, 12);
    for (const word of words) assert.ok(WORDLIST.includes(word));
    assert.equal(solanaAddress(adaPhrase), adaAddress);
    assert.equal(/key_ct|keyBox|phrase_ct/.test(byPasskey.text), false);
    const otherKey = generateKeyPairSync("ec", { namedCurve: "P-256" }).privateKey;
    assert.equal((await unlock(4, otherKey)).status, 403);
    assert.equal((await unlock(5)).status, 200);

    const swap = (body: Record<string, unknown>) => call("POST", "/api/social/swap", body);
    const sol = "So11111111111111111111111111111111111111112";
    const usdc = "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v";
    assert.equal((await swap({ inputMint: sol, outputMint: sol, amount: "1" })).status, 400);
    assert.equal((await swap({ inputMint: sol, outputMint: usdc, amount: "0" })).status, 400);
    assert.equal((await swap({ inputMint: sol, outputMint: usdc, amount: "1.5" })).status, 400);
    assert.equal((await swap({ inputMint: sol, outputMint: usdc, amount: "1", slippageBps: 5000 })).status, 400);
    const send = (body: Record<string, unknown>) => call("POST", "/api/social/send", body);
    assert.equal((await send({ to: "nope", mint: sol, amount: "1" })).status, 400);
    assert.equal((await send({ to: adaAddress, mint: sol, amount: "1" })).status, 400);
    assert.equal((await send({ to: usdc, mint: sol, amount: "-1" })).status, 400);
    // With a passkey on the account, a send asks for that passkey and takes no other.
    const asked = await send({ to: usdc, mint: sol, amount: "1" });
    assert.equal(asked.status, 403, asked.text);
    assert.equal(asked.json?.passkey, true);
    const sendOpt = await call("POST", "/api/social/send/passkey/options", {});
    assert.equal(sendOpt.status, 200, sendOpt.text);
    const sendCh = String(sendOpt.json?.challenge);
    const sendData = Buffer.from(JSON.stringify({ type: "webauthn.get", challenge: sendCh, origin: base }));
    const sendAuth = authData(rpId, 0x05, 6, null, null);
    const forged = await send({
      to: usdc,
      mint: sol,
      amount: "1",
      challenge: sendCh,
      clientData: sendData.toString("base64url"),
      authenticatorData: sendAuth.toString("base64url"),
      signature: sign("sha256", Buffer.concat([sendAuth, createHash("sha256").update(sendData).digest()]), otherKey).toString("base64url"),
    });
    assert.equal(forged.status, 403, forged.text);
    assert.match(String(forged.json?.error), /Passkey was not accepted/);

    // Every trade is confirmed with the passkey, as every send is: the
    // session, and the password with it, trade nothing.
    client = "10.0.0.3";
    const trade = { inputMint: sol, outputMint: usdc, amount: "1000", quotedOut: "1", slippageBps: 100 };
    const unconfirmedTrade = await swap(trade);
    assert.equal(unconfirmedTrade.status, 403, unconfirmedTrade.text);
    assert.equal(unconfirmedTrade.json?.stepUp, true);
    assert.equal(unconfirmedTrade.json?.passkey, true);
    assert.equal((await swap({ ...trade, password: "password1" })).status, 403, "nor by password");
    /** An assertion of `kind`, by `signer`, at counter `count`. */
    async function proofFor(path: string, count: number, signer = privateKey) {
      const opt = await call("POST", path, {});
      assert.equal(opt.status, 200, opt.text);
      const ch = String(opt.json?.challenge);
      const cdata = Buffer.from(JSON.stringify({ type: "webauthn.get", challenge: ch, origin: base }));
      const auth = authData(rpId, 0x05, count, null, null);
      return {
        challenge: ch,
        clientData: cdata.toString("base64url"),
        authenticatorData: auth.toString("base64url"),
        signature: sign("sha256", Buffer.concat([auth, createHash("sha256").update(cdata).digest()]), signer).toString("base64url"),
      };
    }
    const forgedTrade = await swap({ ...trade, ...(await proofFor("/api/social/swap/passkey/options", 6, otherKey)) });
    assert.equal(forgedTrade.status, 403, forgedTrade.text);
    assert.match(String(forgedTrade.json?.error), /Passkey was not accepted/);
    // A send's challenge is a send's: it confirms no trade.
    const sendsProof = await proofFor("/api/social/send/passkey/options", 6);
    assert.equal((await swap({ ...trade, ...sendsProof })).status, 403, "the wrong kind of challenge");

    // A passkey in place of this one takes this one, never the password.
    const byPasswordAgain = await call("POST", "/api/social/passkey/options", { password: "password1" });
    assert.equal(byPasswordAgain.status, 403, byPasswordAgain.text);
    assert.equal(byPasswordAgain.json?.stepUp, true);
    const forgedReplace = await call("POST", "/api/social/passkey/options", await proofFor("/api/social/passkey/replace/options", 6, otherKey));
    assert.equal(forgedReplace.status, 403, forgedReplace.text);
    const replacing = await call("POST", "/api/social/passkey/options", await proofFor("/api/social/passkey/replace/options", 6));
    assert.equal(replacing.status, 200, replacing.text);
    assert.equal(typeof replacing.json?.challenge, "string", "the current passkey confirmed it, and no password was asked");

    await call("POST", "/api/social/logout", {});
    assert.equal((await logIn("ben", "password2", benKey)).status, 200);
    const plus = await call("POST", "/api/social/plus", { post: postId });
    assert.equal(plus.status, 200, plus.text);
    assert.equal(plus.json?.saved, true);
    const savedList = await call("GET", "/api/social/timeline?saved=1");
    const savedPosts = savedList.json?.posts as { id: string; saved: boolean }[];
    assert.equal(savedPosts[0].id, postId);
    assert.equal(savedPosts[0].saved, true);
    const plusAgain = await call("POST", "/api/social/plus", { post: postId });
    assert.equal(plusAgain.status, 200, plusAgain.text);
    assert.equal(plusAgain.json?.saved, false);
    const savedGone = await call("GET", "/api/social/timeline?saved=1");
    assert.equal((savedGone.json?.posts as unknown[]).length, 0);
    const repost = await call("POST", "/api/social/repost", { post: postId });
    assert.equal(repost.status, 200, repost.text);
    const copied = ((await call("GET", "/api/social/timeline")).json?.posts as {
      id: string;
      by: string;
      repost: string;
      repostBy: string;
    }[]).find((post) => post.repost === postId);
    assert.equal(copied?.by, "ben");
    assert.equal(copied?.repostBy, "ada");
    const repostAgain = await call("POST", "/api/social/repost", { post: postId });
    assert.equal(repostAgain.status, 400);
    const repostCopy = await call("POST", "/api/social/repost", { post: copied?.id });
    assert.equal(repostCopy.status, 400);
    await call("POST", "/api/social/logout", {});
    const adaBack = await call("POST", "/api/social/login", { username: "ada", password: "password1" });
    const againChallenge = String((adaBack.json?.passkey as { challenge: string }).challenge);
    const againClient = Buffer.from(
      JSON.stringify({ type: "webauthn.get", challenge: againChallenge, origin: base }),
    );
    const againAuth = authData(rpId, 0x05, 7, null, null);
    const againSig = sign(
      "sha256",
      Buffer.concat([againAuth, createHash("sha256").update(againClient).digest()]),
      privateKey,
    );
    assert.equal(
      (
        await call("POST", "/api/social/login/passkey", {
          username: "ada",
          challenge: againChallenge,
          clientData: againClient.toString("base64url"),
          authenticatorData: againAuth.toString("base64url"),
          signature: againSig.toString("base64url"),
        })
      ).status,
      200,
    );
    const noted2 = await call("GET", "/api/social/notes");
    const kinds = (noted2.json?.notes as { kind: string; from: string }[]).map((note) => note.kind).sort();
    assert.deepEqual(kinds, ["reply", "repost"]);
    const noteSeen = await call("POST", "/api/social/notes/seen", {});
    assert.equal(noteSeen.status, 200);
    assert.equal((noteSeen.json?.me as { unseen: number }).unseen, 0);
    // Seen notes stay listed, as Earlier; only the badge's count goes.
    const read = await call("GET", "/api/social/notes");
    assert.deepEqual((read.json?.notes as { seen: boolean }[]).map((note) => note.seen), [true, true]);
    assert.equal((read.json?.me as { unseen: number }).unseen, 0);
    const opened = await call("POST", "/api/social/open", { post: postId });
    assert.equal(opened.status, 200, opened.text);
    assert.equal((opened.json?.me as { name: string }).name, "ada");
    assert.equal((opened.json?.post as { views: number }).views, 1);
    assert.equal((opened.json?.post as { replies: number }).replies, 2);
    const openedReplies = opened.json?.replies as { avatarRev: number; text: string }[];
    assert.deepEqual(openedReplies.map((r) => r.text), ["myself", "nice @ada"], "oldest first");
    assert.equal(typeof openedReplies[0].avatarRev, "number");
    const openedAgain = await call("POST", "/api/social/open", { post: postId });
    assert.equal((openedAgain.json?.post as { views: number }).views, 2);

    const filler = new Client({ connectionString: process.env.DATABASE_URL });
    await filler.connect();
    try {
      for (let i = 0; i < TIMELINE_PAGE; i++) {
        await filler.query("INSERT INTO posts (id, by_name, text, at) VALUES ($1, 'ada', $2, $3)", [
          `old${i}`,
          `old ${i}`,
          1_000_000 + i,
        ]);
      }
    } finally {
      await filler.end();
    }
    const firstPage = await call("GET", "/api/social/timeline");
    const firstPosts = firstPage.json?.posts as { id: string }[];
    assert.equal(firstPosts.length, TIMELINE_PAGE);
    const cursor = firstPage.json?.next as { at: number; id: string };
    assert.equal(typeof cursor.at, "number");
    assert.equal(typeof cursor.id, "string");
    const secondPage = await call(
      "GET",
      `/api/social/timeline?before=${cursor.at}&id=${encodeURIComponent(cursor.id)}`,
    );
    const secondPosts = secondPage.json?.posts as { id: string }[];
    // The three there were, and the two replies, which are on the timeline too.
    assert.equal(secondPosts.length, 5);
    assert.equal(secondPage.json?.next, null);
    const seenIds = new Set(firstPosts.map((post) => post.id));
    for (const post of secondPosts) assert.equal(seenIds.has(post.id), false);
    assert.equal((await call("GET", "/api/social/timeline?before=nope&id=x")).status, 400);

    // Recovery: the phrase alone, a new password, every old session gone.
    const oldJar = jar;
    assert.equal((await call("POST", "/api/social/recover", { phrase: "one two", password: "password9" })).status, 400);
    const stranger = await call("POST", "/api/social/recover", { phrase: ABANDON, password: "password9" });
    assert.equal(stranger.status, 401);
    const back = await call("POST", "/api/social/recover", {
      phrase: `  ${adaPhrase.toUpperCase()} `,
      password: "password9",
    });
    assert.equal(back.status, 200, back.text);
    assert.equal(back.json?.name, "ada");
    assert.equal(((await call("GET", "/api/social/timeline")).json?.me as { name: string }).name, "ada");
    const newJar = jar;
    jar = oldJar;
    assert.equal((await call("GET", "/api/social/timeline")).json?.me, null, "old cookie is revoked");
    jar = newJar;
    await call("POST", "/api/social/logout", {});
    assert.equal((await call("POST", "/api/social/login", { username: "ada", password: "password1" })).status, 401);
    // The passkey went with the old password, so this logs straight in, held
    // to adding a new one, with the challenge for it.
    const fresh = await call("POST", "/api/social/login", { username: "ada", password: "password9" });
    assert.equal(fresh.status, 200, fresh.text);
    assert.equal(fresh.json?.name, "ada");
    assert.equal(typeof (fresh.json?.passkeySetup as { challenge: string }).challenge, "string");
    assert.equal(typeof (back.json?.passkeySetup as { challenge: string }).challenge, "string", "recovery answered with one too");
    // Recovery took the passkey, and the new password does not stand in for it.
    const reread = await call("POST", "/api/social/phrase", { password: "password9" });
    assert.equal(reread.status, 403, reread.text);
    assert.equal(reread.json?.passkey, false);
  } finally {
    await new Promise<void>((resolve, reject) => server.close((err) => (err ? reject(err) : resolve())));
  }
});

/**
 * Messenger, driven the way the browser drives it: WebCrypto for the keys and
 * the sealing, a signed passkey assertion to publish a key. The server is
 * checked for what it must never see and what it must refuse.
 */
test("messenger keeps only ciphertext and refuses stale or foreign keys", async () => {
  await useTestDatabase();
  await ensureSchema();
  await resetSocial();
  const app = express();
  app.set("trust proxy", true);
  app.use("/api/social", socialRouter);
  const server: Server = await new Promise((resolve) => {
    const listening = createServer(app);
    listening.listen(0, "127.0.0.1", () => resolve(listening));
  });
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("no port");
  const base = `http://127.0.0.1:${address.port}`;
  const rpId = "127.0.0.1";
  const subtle = globalThis.crypto.subtle;
  const te = new TextEncoder();
  let ip = 0;

  function person() {
    let jar = "";
    return async function call(method: string, urlPath: string, body?: Buffer | Record<string, unknown>) {
      const headers: Record<string, string> = { Origin: base, Accept: "application/json", "X-Forwarded-For": `10.1.0.${++ip % 250}` };
      if (jar) headers.Cookie = jar;
      let payload: Buffer | string | undefined;
      if (Buffer.isBuffer(body)) {
        headers["Content-Type"] = "application/octet-stream";
        payload = body;
      } else if (body !== undefined) {
        headers["Content-Type"] = "application/json";
        payload = JSON.stringify(body);
      }
      const res = await fetch(base + urlPath, { method, headers, body: payload });
      for (const cookie of res.headers.getSetCookie?.() ?? []) jar = cookie.split(";")[0];
      const raw = Buffer.from(await res.arrayBuffer());
      let json: Record<string, any> | null = null;
      try {
        json = JSON.parse(raw.toString("utf8"));
      } catch {
        json = null;
      }
      return { status: res.status, json, raw, text: raw.toString("utf8") };
    };
  }

  async function join(name: string) {
    const call = person();
    assert.equal((await call("POST", "/api/social/register", { username: name, password: "password1", terms: true })).status, 200);
    return call;
  }

  async function enroll(call: ReturnType<typeof person>, tag: string) {
    const { publicKey, privateKey } = generateKeyPairSync("ec", { namedCurve: "P-256" });
    const jwk = publicKey.export({ format: "jwk" }) as { x: string; y: string };
    const cose = coseP256(Buffer.from(jwk.x, "base64url"), Buffer.from(jwk.y, "base64url"));
    const credId = Buffer.from(`cred-${tag}`);
    const options = await call("POST", "/api/social/passkey/options", { password: "password1" });
    const regAuth = authData(rpId, 0x45, 0, credId, cose);
    const attestation = Buffer.concat([
      Buffer.from([0xa3, 0x63]), Buffer.from("fmt"), Buffer.from([0x64]), Buffer.from("none"),
      Buffer.from([0x67]), Buffer.from("attStmt"), Buffer.from([0xa0]),
      Buffer.from([0x68]), Buffer.from("authData"), Buffer.from([0x58, regAuth.length]), regAuth,
    ]);
    const enrolled = await call("POST", "/api/social/passkey", {
      id: credId.toString("base64url"),
      challenge: String(options.json?.challenge),
      clientData: Buffer.from(JSON.stringify({ type: "webauthn.create", challenge: String(options.json?.challenge), origin: base })).toString("base64url"),
      attestation: attestation.toString("base64url"),
    });
    assert.equal(enrolled.status, 200, enrolled.text);
    let count = 0;
    return async function assertion(signer = privateKey) {
      const opt = await call("POST", "/api/social/ck/options", {});
      assert.equal(opt.status, 200, opt.text);
      assert.equal(opt.json?.id, credId.toString("base64url"));
      const ch = String(opt.json?.challenge);
      const cdata = Buffer.from(JSON.stringify({ type: "webauthn.get", challenge: ch, origin: base }));
      const auth = authData(rpId, 0x05, ++count, null, null);
      const sig = sign("sha256", Buffer.concat([auth, createHash("sha256").update(cdata).digest()]), signer);
      return {
        challenge: ch,
        clientData: cdata.toString("base64url"),
        authenticatorData: auth.toString("base64url"),
        signature: sig.toString("base64url"),
      };
    };
  }

  const ECDH = { name: "ECDH", namedCurve: "P-256" };

  async function hkdf(bytes: ArrayBuffer, info: string) {
    const baseKey = await subtle.importKey("raw", bytes, "HKDF", false, ["deriveKey"]);
    return subtle.deriveKey(
      { name: "HKDF", hash: "SHA-256", salt: new Uint8Array(0), info: te.encode(info) },
      baseKey,
      { name: "AES-GCM", length: 256 },
      false,
      ["encrypt", "decrypt"],
    );
  }

  async function newKey() {
    const pair = await subtle.generateKey(ECDH, true, ["deriveBits"]);
    const pub = Buffer.from(await subtle.exportKey("raw", pair.publicKey)).toString("base64url");
    return { priv: pair.privateKey, pub };
  }

  async function pairKey(me: string, myV: number, priv: webcrypto.CryptoKey, peer: string, theirV: number, pub: string) {
    const theirs = await subtle.importKey("raw", Buffer.from(pub, "base64url"), ECDH, false, []);
    const bits = await subtle.deriveBits({ name: "ECDH", public: theirs }, priv, 256);
    return hkdf(bits, `ug chat ${[`${me}.${myV}`, `${peer}.${theirV}`].sort().join(" ")}`);
  }

  function pack(head: Record<string, unknown>, photos: Buffer[] = [], audio?: Buffer): Buffer {
    const json = Buffer.from(JSON.stringify(head));
    const len = Buffer.alloc(2);
    len.writeUInt16BE(json.length);
    const parts: Buffer[] = [len, json, Buffer.from([photos.length])];
    for (const blob of audio ? [...photos, audio] : photos) {
      const n = Buffer.alloc(4);
      n.writeUInt32BE(blob.length);
      parts.push(n, blob);
    }
    return Buffer.concat(parts);
  }

  async function sealWith(key: webcrypto.CryptoKey, aad: string, bytes: Uint8Array): Promise<Buffer> {
    const iv = globalThis.crypto.getRandomValues(new Uint8Array(12));
    return Buffer.concat([iv, Buffer.from(await subtle.encrypt({ name: "AES-GCM", iv, additionalData: te.encode(aad) }, key, bytes))]);
  }

  try {
    const ada = await join("ada");
    const bob = await join("bob");
    const eve = await join("eve");

    // Messenger, like everything else, waits for the passkey.
    const noKey = await ada("GET", "/api/social/ck");
    assert.equal(noKey.status, 403, noKey.text);
    assert.equal(noKey.json?.passkeySetup, true);
    assert.equal((await ada("POST", "/api/social/ck/options", {})).status, 403, "a passkey comes first");

    const adaProof = await enroll(ada, "ada");
    const bobProof = await enroll(bob, "bob");
    // eve has one too, so what keeps her out below is not being in the conversation.
    await enroll(eve, "eve");
    const adaKey = await newKey();
    const bobKey = await newKey();
    const box = { iv: Buffer.alloc(12, 1).toString("base64url"), ct: Buffer.alloc(64, 2).toString("base64url") };

    const forged = await ada("POST", "/api/social/ck", {
      ...(await adaProof(generateKeyPairSync("ec", { namedCurve: "P-256" }).privateKey)),
      pub: adaKey.pub,
      ...box,
    });
    assert.equal(forged.status, 403, "a session alone cannot publish a key");
    const offCurve = Buffer.alloc(65, 7);
    offCurve[0] = 4;
    const bad = await ada("POST", "/api/social/ck", { ...(await adaProof()), pub: offCurve.toString("base64url"), ...box });
    assert.equal(bad.status, 400);
    const published = await ada("POST", "/api/social/ck", { ...(await adaProof()), pub: adaKey.pub, ...box });
    assert.equal(published.status, 200, published.text);
    assert.equal(published.json?.v, 1);
    const mine = await ada("GET", "/api/social/ck");
    assert.equal(mine.json?.key.v, 1);
    assert.equal(mine.json?.key.ct, box.ct, "the owner gets the sealed box back");
    assert.equal(mine.json?.key.cred, mine.json?.cred);

    const toBob = await ada("GET", "/api/social/c/bob");
    assert.equal(toBob.status, 200);
    assert.deepEqual(toBob.json?.peer.keys, [], "bob has not turned Messenger on");
    const early = await ada("POST", "/api/social/c/bob", pack({ kf: 1, kt: 1, iv: box.iv, ct: box.ct }));
    assert.equal(early.status, 409);
    assert.equal(early.json?.stale, true);

    assert.equal((await bob("POST", "/api/social/ck", { ...(await bobProof()), pub: bobKey.pub, ...box })).status, 200);

    const words = "meet at the fountain at noon";
    const adaPair = await pairKey("ada", 1, adaKey.priv, "bob", 1, bobKey.pub);
    const iv = globalThis.crypto.getRandomValues(new Uint8Array(12));
    const ivText = Buffer.from(iv).toString("base64url");
    const ct = Buffer.from(await subtle.encrypt({ name: "AES-GCM", iv, additionalData: te.encode("ada>bob") }, adaPair, te.encode(words)));
    const jpegBytes = jpeg(10, 20);
    const piv = globalThis.crypto.getRandomValues(new Uint8Array(12));
    const photo = Buffer.concat([
      piv,
      Buffer.from(await subtle.encrypt({ name: "AES-GCM", iv: piv, additionalData: te.encode(`ada>bob ${ivText} 0`) }, adaPair, jpegBytes)),
    ]);
    const sent = await ada("POST", "/api/social/c/bob", pack({ kf: 1, kt: 1, iv: ivText, ct: ct.toString("base64url") }, [photo]));
    assert.equal(sent.status, 200, sent.text);
    const id = String(sent.json?.message.id);
    assert.equal(sent.json?.message.photos, 1);

    const inbox = await bob("GET", "/api/social/c");
    assert.equal(inbox.json?.me.unread, 1);
    assert.equal(inbox.json?.chats[0].with, "ada");
    assert.equal(inbox.json?.chats[0].unread, 1);
    assert.equal(inbox.json?.chats[0].pub, adaKey.pub, "the row carries the key its preview was sealed with");
    assert.equal(inbox.text.includes(words), false);

    const opened = await bob("GET", "/api/social/c/ada");
    const got = opened.json?.messages[0];
    const bobPair = await pairKey("bob", 1, bobKey.priv, "ada", 1, opened.json?.peer.keys[0].pub);
    const plain = await subtle.decrypt(
      { name: "AES-GCM", iv: Buffer.from(got.iv, "base64url"), additionalData: te.encode(`${got.from}>bob`) },
      bobPair,
      Buffer.from(got.ct, "base64url"),
    );
    assert.equal(new TextDecoder().decode(plain), words, "the recipient opens what the sender sealed");
    await assert.rejects(
      subtle.decrypt({ name: "AES-GCM", iv: Buffer.from(got.iv, "base64url"), additionalData: te.encode("bob>ada") }, bobPair, Buffer.from(got.ct, "base64url")),
      "the direction is bound in",
    );
    assert.equal((await bob("GET", "/api/social/me")).json?.me.unread, 0, "opening reads it");

    const sealedPhoto = await bob("GET", `/api/social/cp/${id}/0`);
    assert.equal(sealedPhoto.status, 200);
    assert.deepEqual(sealedPhoto.raw, photo, "photos come back exactly as sealed");
    assert.equal((await eve("GET", `/api/social/cp/${id}/0`)).status, 404, "only the two people");
    assert.equal((await bob("GET", `/api/social/cp/${id}/1`)).status, 404);
    assert.equal((await eve("GET", "/api/social/c")).json?.chats.length, 0);

    const empty = await ada("POST", "/api/social/c/bob", pack({ kf: 1, kt: 1, iv: ivText, ct: Buffer.alloc(16).toString("base64url") }));
    assert.equal(empty.status, 400, "an empty message needs a photo");
    assert.equal((await ada("POST", "/api/social/c/ada", pack({ kf: 1, kt: 1, iv: ivText, ct: ct.toString("base64url") }))).status, 400);

    // Bob's new key makes Ada's copy of it stale, and her next send is refused until she fetches it.
    const bobKey2 = await newKey();
    assert.equal((await bob("POST", "/api/social/ck", { ...(await bobProof()), pub: bobKey2.pub, ...box })).json?.v, 2);
    const stale = await ada("POST", "/api/social/c/bob", pack({ kf: 1, kt: 1, iv: ivText, ct: ct.toString("base64url") }));
    assert.equal(stale.status, 409);
    const keys = (await ada("GET", "/api/social/c/bob")).json?.peer.keys;
    assert.deepEqual(keys.map((k: { v: number }) => k.v), [1, 2], "old keys stay, so old messages stay readable");

    for (let i = 0; i < 34; i++) {
      const res = await ada("POST", "/api/social/c/bob", pack({ kf: 1, kt: 2, iv: ivText, ct: ct.toString("base64url") }));
      assert.equal(res.status, 200, res.text);
    }
    const page = await bob("GET", "/api/social/c/ada");
    assert.equal(page.json?.messages.length, 30);
    assert.ok(page.json?.next);
    assert.ok(page.json?.messages[0].at <= page.json?.messages[29].at, "oldest first");
    const above = await bob(
      "GET",
      `/api/social/c/ada?before=${page.json?.next.at}&id=${encodeURIComponent(page.json?.next.id)}`,
    );
    assert.equal(above.json?.messages.length, 5);
    assert.equal(above.json?.next, null);
    assert.equal(above.json?.peer, undefined);
    const lastSeen = page.json?.messages[29];
    const poll = await bob("GET", `/api/social/c/ada?after=${lastSeen.at}&id=${encodeURIComponent(lastSeen.id)}`);
    assert.equal(poll.json?.messages.length, 0);
    const moved = await bob("GET", `/api/social/c?after=${page.json?.messages[29].at}`);
    assert.equal(moved.json?.chats[0].with, "ada");

    // A voice memo: its length and shape in a sealed box of their own, the recording as a sealed tail.
    const nowPair = await pairKey("ada", 1, adaKey.priv, "bob", 2, bobKey2.pub);
    const shape = JSON.stringify({ ms: 4200, wave: "A".repeat(40) });
    const memo = (await sealWith(nowPair, `ada>bob ${ivText} memo`, te.encode(shape))).toString("base64url");
    const recording = webm(64);
    const audio = await sealWith(nowPair, `ada>bob ${ivText} audio`, recording);
    const blank = Buffer.alloc(16).toString("base64url");
    const spoken = await ada("POST", "/api/social/c/bob", pack({ kf: 1, kt: 2, iv: ivText, ct: blank, memo }, [], audio));
    assert.equal(spoken.status, 200, spoken.text);
    const vid = String(spoken.json?.message.id);
    assert.equal(spoken.json?.message.memo, memo);
    const heard = await bob("GET", "/api/social/c/ada");
    const said = heard.json?.messages.at(-1);
    assert.equal(said.id, vid);
    assert.equal(heard.text.includes("4200"), false, "the length is sealed too");
    const bobNow = await pairKey("bob", 2, bobKey2.priv, "ada", 1, adaKey.pub);
    const memoBox = Buffer.from(said.memo, "base64url");
    const heardShape = await subtle.decrypt(
      { name: "AES-GCM", iv: memoBox.subarray(0, 12), additionalData: te.encode(`ada>bob ${said.iv} memo`) },
      bobNow,
      memoBox.subarray(12),
    );
    assert.equal(new TextDecoder().decode(heardShape), shape, "the recipient opens the memo's shape");
    const fetched = await bob("GET", `/api/social/ca/${vid}`);
    assert.equal(fetched.status, 200);
    assert.deepEqual(fetched.raw, audio, "the recording comes back exactly as sealed");
    assert.equal((await eve("GET", `/api/social/ca/${vid}`)).status, 404, "only the two people");
    assert.equal((await bob("GET", `/api/social/ca/${id}`)).status, 404, "a message without a memo has none");
    const half = await ada("POST", "/api/social/c/bob", pack({ kf: 1, kt: 2, iv: ivText, ct: blank, memo }));
    assert.equal(half.status, 400, "a memo's box without its recording");
    const mute = await ada("POST", "/api/social/c/bob", pack({ kf: 1, kt: 2, iv: ivText, ct: blank }, [], audio));
    assert.equal(mute.status, 400, "a recording without its box");
    const huge = Buffer.alloc(640 * 1024 + 29);
    assert.equal((await ada("POST", "/api/social/c/bob", pack({ kf: 1, kt: 2, iv: ivText, ct: blank, memo }, [], huge))).status, 400);

    // A $UTCC payment rides the conversation in the clear, with no key on either side.
    const paid = await postPayment("ada", "bob", { amount: "1500000000", sig: "5ig" }, Date.now());
    const bobList = await bob("GET", "/api/social/c");
    const row = bobList.json?.chats.find((c: { with: string }) => c.with === "ada");
    assert.equal(row.last.id, paid.id, "it is the chat's newest");
    assert.ok(row.unread > 0, "and unread for whoever was paid");
    const withPay = await bob("GET", "/api/social/c/ada");
    assert.deepEqual(withPay.json?.messages.at(-1).pay, { amount: "1500000000", sig: "5ig" });
    assert.equal(withPay.json?.messages.at(-1).id, paid.id);
    await postPayment("ada", "eve", { amount: "1", sig: "5ig2" }, Date.now());
    const eveList = await eve("GET", "/api/social/c");
    assert.equal(eveList.json?.chats[0].last.pay.amount, "1", "without Messenger turned on");
  } finally {
    await new Promise<void>((resolve, reject) => server.close((err) => (err ? reject(err) : resolve())));
  }
});

test("a voice memo is WebM or MP4, known by its header", () => {
  assert.equal(audioKind(webm(8)), "webm");
  assert.equal(audioKind(mp4(8)), "m4a");
  const matroska = Buffer.from(webm(8).toString("latin1").replace("webm", "mkvx"), "latin1");
  assert.equal(audioKind(matroska), null, "EBML that is not WebM");
  assert.equal(audioKind(Buffer.concat([Buffer.from("OggS"), Buffer.alloc(20)])), null);
  assert.equal(audioKind(jpeg(8, 8)), null);
  assert.equal(audioKind(webm(0).subarray(0, 8)), null, "too short to say");
});

test("a voice memo posts, plays from its own address, and rides a re-post", async () => {
  await useTestDatabase();
  await ensureSchema();
  await resetSocial();
  const app = express();
  app.set("trust proxy", true);
  app.use("/api/social", socialRouter);
  app.get("/social/v/:id", sendPostAudio);
  const server: Server = await new Promise((resolve) => {
    const listening = createServer(app);
    listening.listen(0, "127.0.0.1", () => resolve(listening));
  });
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("no port");
  const base = `http://127.0.0.1:${address.port}`;

  async function join(name: string) {
    let jar = "";
    const call = async (method: string, urlPath: string, body?: Buffer | Record<string, unknown>) => {
      const headers: Record<string, string> = { Origin: base, Accept: "application/json", "X-Forwarded-For": `10.2.0.${++ip % 250}` };
      if (jar) headers.Cookie = jar;
      if (body) headers["Content-Type"] = Buffer.isBuffer(body) ? "application/octet-stream" : "application/json";
      const res = await fetch(base + urlPath, { method, headers, body: Buffer.isBuffer(body) ? body : body && JSON.stringify(body) });
      for (const cookie of res.headers.getSetCookie?.() ?? []) jar = cookie.split(";")[0];
      const text = await res.text();
      let json: Record<string, any> | null = null;
      try {
        json = JSON.parse(text);
      } catch {
        json = null;
      }
      return { status: res.status, json, text };
    };
    const joined = await call("POST", "/api/social/register", { username: name, password: "password1", terms: true });
    assert.equal(joined.status, 200, joined.text);
    await addPasskey(call, joined.json?.passkeySetup, base);
    return call;
  }
  const files = (ext: string) => readdirSync(path.join(dir, "posts")).filter((f) => f.endsWith(ext));

  try {
    const amy = await join("amy");
    const wave = "A".repeat(20) + "_".repeat(20);
    const refused = async (memo: { bytes: Buffer; ms: number; wave: string }, why: RegExp) => {
      const res = await amy("POST", "/api/social/post", packPost("", [], memo));
      assert.equal(res.status, 400, res.text);
      assert.match(String(res.json?.error), why);
    };
    await refused({ bytes: jpeg(8, 8), ms: 2000, wave }, /WebM or MP4/);
    assert.equal(MAX_AUDIO_MS, 180_000, "three minutes");
    await refused({ bytes: webm(64), ms: MAX_AUDIO_MS + 1001, wave }, /3 minutes/);
    await refused({ bytes: webm(64), ms: 100, wave }, /3 minutes/);
    await refused({ bytes: webm(64), ms: 2000, wave: wave.slice(1) }, /Malformed/);
    await refused({ bytes: webm(64), ms: 2000, wave: "!" + wave.slice(1) }, /Malformed/);
    await refused({ bytes: webm(AUDIO_BYTES), ms: 2000, wave }, /too large/);
    const cut = packPost("", [], { bytes: webm(64), ms: 2000, wave });
    assert.equal((await amy("POST", "/api/social/post", cut.subarray(0, cut.length - 1))).status, 400, "shorter than it says");

    // A memo alone is a post. A stop just past the limit is drawn as the limit.
    const recording = webm(900);
    const posted = await amy("POST", "/api/social/post", packPost("", [], { bytes: recording, ms: MAX_AUDIO_MS + 400, wave }));
    assert.equal(posted.status, 200, posted.text);
    const card = posted.json?.post;
    assert.equal(card.text, "");
    assert.equal(card.audio, MAX_AUDIO_MS);
    assert.equal(card.wave, wave);
    assert.equal(card.photos, 0);

    const played = await fetch(`${base}/social/v/${card.id}`);
    assert.equal(played.status, 200);
    assert.equal(played.headers.get("content-type"), "audio/webm");
    assert.equal(played.headers.get("cache-control"), "public, max-age=86400");
    assert.deepEqual(Buffer.from(await played.arrayBuffer()), recording);
    // Safari asks for a range before it will play anything.
    const part = await fetch(`${base}/social/v/${card.id}`, { headers: { Range: "bytes=0-9" } });
    assert.equal(part.status, 206);
    assert.equal(part.headers.get("content-range"), `bytes 0-9/${recording.length}`);
    assert.equal((await part.arrayBuffer()).byteLength, 10);
    assert.equal((await fetch(`${base}/social/v/nope`)).status, 404);
    assert.equal((await fetch(`${base}/social/v/a.b`)).status, 404);

    // Too soon for a second post: the memo that came with it is not kept.
    const again = await amy("POST", "/api/social/post", packPost("", [], { bytes: webm(64), ms: 2000, wave }));
    assert.equal(again.status, 429);
    assert.equal(files(".webm").length, 1);

    // Words, a photo, and a memo from Safari, together.
    const bob = await join("bob");
    const both = await bob("POST", "/api/social/post", packPost("listen", [[jpeg(8, 8), jpeg(16, 16)]], { bytes: mp4(300), ms: 4200, wave }));
    assert.equal(both.status, 200, both.text);
    assert.equal(both.json?.post.photos, 1);
    assert.equal(both.json?.post.audio, 4200);
    assert.equal((await fetch(`${base}/social/v/${both.json?.post.id}`)).headers.get("content-type"), "audio/mp4");
    assert.equal(files(".m4a").length, 1);

    // A re-post carries the original's memo, as it carries its photos.
    assert.equal((await bob("POST", "/api/social/repost", { post: card.id })).status, 200);
    const feed = await bob("GET", "/api/social/timeline");
    const shared = (feed.json?.posts as { repost: string | null; audio: number; wave: string }[]).find((p) => p.repost === card.id);
    assert.equal(shared?.audio, MAX_AUDIO_MS);
    assert.equal(shared?.wave, wave);
    // And its photos' sizes.
    assert.equal((await amy("POST", "/api/social/repost", { post: both.json?.post.id })).status, 200);
    const amyFeed = await amy("GET", "/api/social/timeline");
    const sharedPhoto = (amyFeed.json?.posts as { repost: string | null; sizes: number[][] }[]).find((p) => p.repost === both.json?.post.id);
    assert.deepEqual(sharedPhoto?.sizes, [[16, 16]]);
    const plain = (feed.json?.posts as { text: string; audio: number; wave: string }[]).filter((p) => p.text === "listen");
    assert.equal(plain.length, 1);

    // A reply carries what a post does, at once, with no wait: the post it answers rides in the address.
    const reply = await amy("POST", `/api/social/reply?post=${both.json?.post.id}`, packPost("me too\nreally", [[jpeg(8, 8), jpeg(24, 12)]], { bytes: webm(200), ms: 3000, wave }));
    assert.equal(reply.status, 200, reply.text);
    assert.equal(reply.json?.reply.replyTo, both.json?.post.id);
    assert.equal(reply.json?.reply.text, "me too\nreally");
    assert.equal(reply.json?.reply.photos, 1);
    assert.deepEqual(reply.json?.reply.sizes, [[24, 12]]);
    assert.equal(reply.json?.reply.audio, 3000);
    assert.equal((await fetch(`${base}/social/v/${reply.json?.reply.id}`)).status, 200);
    const opened = await bob("POST", "/api/social/open", { post: both.json?.post.id });
    assert.equal(opened.json?.replies[0].photos, 1, "and its page draws them");
    assert.equal((await amy("POST", "/api/social/reply?post=nope", packPost("", [], { bytes: webm(64), ms: 2000, wave }))).status, 404);
    assert.equal(files(".webm").length, 2, "a reply that went nowhere kept no memo");
  } finally {
    await new Promise<void>((resolve, reject) => server.close((err) => (err ? reject(err) : resolve())));
  }
});

test("the timeline filters in the query, and pages through what is left", async () => {
  await useTestDatabase();
  await ensureSchema();
  await resetSocial();
  const app = express();
  app.set("trust proxy", true);
  app.use("/api/social", socialRouter);
  const server: Server = await new Promise((resolve) => {
    const listening = createServer(app);
    listening.listen(0, "127.0.0.1", () => resolve(listening));
  });
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("no port");
  const base = `http://127.0.0.1:${address.port}`;

  function visitor() {
    let jar = "";
    return async (method: string, urlPath: string, body?: Record<string, unknown>) => {
      const headers: Record<string, string> = { Origin: base, Accept: "application/json", "X-Forwarded-For": `10.3.0.${++ip % 250}` };
      if (jar) headers.Cookie = jar;
      if (body) headers["Content-Type"] = "application/json";
      const res = await fetch(base + urlPath, { method, headers, body: body && JSON.stringify(body) });
      for (const cookie of res.headers.getSetCookie?.() ?? []) jar = cookie.split(";")[0];
      const text = await res.text();
      return { status: res.status, json: JSON.parse(text) as Record<string, any>, text };
    };
  }
  async function join(name: string) {
    const call = visitor();
    const joined = await call("POST", "/api/social/register", { username: name, password: "password1", terms: true });
    assert.equal(joined.status, 200, joined.text);
    await addPasskey(call, joined.json?.passkeySetup, base);
    return call;
  }
  /** Every id the filtered timeline gives, page after page. Only a full page may have a next. */
  async function everything(call: ReturnType<typeof visitor>, query: string): Promise<string[]> {
    const ids: string[] = [];
    let cursor = "";
    for (;;) {
      const page = await call("GET", `/api/social/timeline?${query}${cursor}`);
      assert.equal(page.status, 200, page.text);
      const posts = page.json.posts as { id: string }[];
      ids.push(...posts.map((post) => post.id));
      const next = page.json.next as { at: number; id: string } | null;
      if (!next) return ids;
      assert.equal(posts.length, TIMELINE_PAGE, query);
      cursor = `&before=${next.at}&id=${encodeURIComponent(next.id)}`;
    }
  }

  try {
    const ada = await join("ada");
    const bob = await join("bob");
    const carl = await join("carl");
    // Sixty posts a minute apart, oldest first, by carl, bob and ada in turn.
    // Every fourth has a photo, every fifth a memo. Straight into the table:
    // the route would make each author wait ten minutes between them.
    const rows = new Client({ connectionString: process.env.DATABASE_URL });
    await rows.connect();
    try {
      for (let i = 0; i < 60; i++) {
        await rows.query("INSERT INTO posts (id, by_name, text, at, photos, audio) VALUES ($1,$2,$3,$4,$5,$6)", [
          `f${i}`,
          ["carl", "bob", "ada"][i % 3],
          `post ${i}`,
          1_000_000 + i * 60_000,
          i % 4 === 0 ? 1 : 0,
          i % 5 === 0 ? 3000 : 0,
        ]);
      }
    } finally {
      await rows.end();
    }
    const newest = (keep: (i: number) => boolean) =>
      Array.from({ length: 60 }, (_, i) => 59 - i).filter(keep).map((i) => `f${i}`);
    const byBob = (i: number) => i % 3 === 1;
    const byAda = (i: number) => i % 3 === 2;
    const photo = (i: number) => i % 4 === 0;
    const memo = (i: number) => i % 5 === 0;

    assert.deepEqual(await everything(ada, ""), newest(() => true));
    assert.deepEqual(await everything(ada, "images=1&audio=1"), newest(() => true));
    assert.deepEqual(await everything(ada, "images=0"), newest((i) => !photo(i)));
    assert.deepEqual(await everything(ada, "audio=0"), newest((i) => !memo(i)));
    assert.deepEqual(await everything(ada, "images=0&audio=0"), newest((i) => !photo(i) && !memo(i)));

    // Friends is the people added, and yourself.
    assert.deepEqual(await everything(ada, "friends=1"), newest(byAda));
    assert.equal((await ada("POST", "/api/social/friends", { username: "bob" })).status, 200);
    assert.deepEqual(await everything(ada, "friends=1"), newest((i) => byAda(i) || byBob(i)));
    assert.deepEqual(await everything(ada, "friends=1&images=0"), newest((i) => (byAda(i) || byBob(i)) && !photo(i)));
    assert.deepEqual(await everything(bob, "friends=1"), newest(byBob), "adding is one way");

    // Saved is in the timeline's order, not the order things were saved in,
    // and pages like the rest: bob's twenty and one of carl's.
    for (const i of [0, ...newest(byBob).map((id) => Number(id.slice(1)))]) {
      const saved = await ada("POST", "/api/social/plus", { post: `f${i}` });
      assert.equal(saved.json.saved, true, saved.text);
    }
    const savedByAda = (i: number) => byBob(i) || i === 0;
    assert.deepEqual(await everything(ada, "saved=1"), newest(savedByAda));
    assert.deepEqual(await everything(ada, "saved=1&images=0"), newest((i) => savedByAda(i) && !photo(i)));
    assert.deepEqual(await everything(ada, "saved=1&audio=0"), newest((i) => savedByAda(i) && !memo(i)));
    assert.deepEqual(await everything(ada, "saved=1&friends=1"), newest(byBob));
    assert.deepEqual(await everything(bob, "saved=1"), [], "saves are each person's own");
    // Un-saving takes it off.
    assert.equal((await ada("POST", "/api/social/plus", { post: "f0" })).json.saved, false);
    assert.deepEqual(await everything(ada, "saved=1"), newest(byBob));

    // Signed out, friends and saved are nobody's, so the whole feed shows.
    assert.deepEqual(await everything(visitor(), "friends=1&saved=1"), newest(() => true));

    // A re-post is judged by the original's photo and memo, which it shows.
    assert.equal((await carl("POST", "/api/social/repost", { post: "f44" })).status, 200);
    const [shared] = (await ada("GET", "/api/social/timeline")).json.posts as { id: string; repost: string }[];
    assert.equal(shared.repost, "f44");
    assert.equal((await everything(ada, "audio=0"))[0], shared.id, "f44 has no memo");
    assert.deepEqual(await everything(ada, "images=0"), newest((i) => !photo(i)), "f44 has a photo");

    // The desktop rail's Friends to add is who posted this month, less yourself and
    // whoever you added. The sixty above are dated 1970; carl's re-post is today's.
    const rail = async (call: ReturnType<typeof visitor>) =>
      ((await call("GET", "/api/social/rail")).json.people as { name: string; posts: number }[]).map((p) => `${p.name} ${p.posts}`);
    assert.deepEqual(await rail(ada), ["carl 1"]);
    assert.deepEqual(await rail(visitor()), ["carl 1"]);
    assert.deepEqual(await rail(carl), [], "not yourself");
    assert.equal((await bob("POST", "/api/social/friends", { username: "carl" })).status, 200);
    assert.deepEqual(await rail(bob), [], "not someone already added");
    // The top of Trending and its length; nothing on it in an empty index.
    assert.deepEqual((await ada("GET", "/api/social/rail")).json.assets, { count: 0, tokens: [] });

    // A plain reply to a post with a photo: with images off the reply shows,
    // but not the photo post above it.
    const more = new Client({ connectionString: process.env.DATABASE_URL });
    await more.connect();
    try {
      await more.query("INSERT INTO posts (id, by_name, text, at, reply_to, root) VALUES ('fr','bob','a reply',$1,'f56','f56')", [
        1_000_000 + 60 * 60_000,
      ]);
    } finally {
      await more.end();
    }
    const above = async (query: string) => {
      const posts = (await ada("GET", `/api/social/timeline?${query}`)).json.posts as { id: string; context?: { id: string }[] }[];
      return posts.find((post) => post.id === "fr")?.context?.map((card) => card.id);
    };
    assert.deepEqual(await above(""), ["f56"]);
    assert.deepEqual(await above("images=0"), [], "f56 has a photo");
    assert.deepEqual(await above("audio=0"), ["f56"], "f56 has no memo");
  } finally {
    await new Promise<void>((resolve, reject) => server.close((err) => (err ? reject(err) : resolve())));
  }
});

test("a reply is a post on the timeline, under what it answers and the thread's first post", async () => {
  await useTestDatabase();
  await ensureSchema();
  await resetSocial();
  const app = express();
  app.set("trust proxy", true);
  app.use("/api/social", socialRouter);
  const server: Server = await new Promise((resolve) => {
    const listening = createServer(app);
    listening.listen(0, "127.0.0.1", () => resolve(listening));
  });
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("no port");
  const base = `http://127.0.0.1:${address.port}`;

  async function join(name: string) {
    let jar = "";
    const call = async (method: string, urlPath: string, body?: Record<string, unknown>) => {
      const headers: Record<string, string> = { Origin: base, Accept: "application/json", "X-Forwarded-For": `10.4.0.${++ip % 250}` };
      if (jar) headers.Cookie = jar;
      if (body) headers["Content-Type"] = "application/json";
      const res = await fetch(base + urlPath, { method, headers, body: body && JSON.stringify(body) });
      for (const cookie of res.headers.getSetCookie?.() ?? []) jar = cookie.split(";")[0];
      const text = await res.text();
      return { status: res.status, json: JSON.parse(text) as Record<string, any>, text };
    };
    const joined = await call("POST", "/api/social/register", { username: name, password: "password1", terms: true });
    assert.equal(joined.status, 200, joined.text);
    await addPasskey(call, joined.json?.passkeySetup, base);
    return call;
  }
  type Card = { id: string; text: string; replies: number; replyTo: string | null; root: string | null; repost: string | null; context?: Card[] };
  const ids = (cards: Card[] | undefined) => (cards ?? []).map((card) => card.text);

  try {
    const amy = await join("amy");
    const bob = await join("bob");
    const top = (await amy("POST", "/api/social/post", { text: "top" })).json.post as Card;
    const reply = async (call: typeof amy, to: string, text: string) => {
      // A millisecond apart at least, so the timeline's order is the order they were made in.
      await new Promise((resolve) => setTimeout(resolve, 5));
      const made = await call("POST", "/api/social/reply", { post: to, text });
      assert.equal(made.status, 200, made.text);
      return made.json.reply as Card;
    };
    // A thread four deep, and replies wait for nothing: no ten minutes between them.
    const one = await reply(bob, top.id, "one");
    const two = await reply(amy, one.id, "two");
    const three = await reply(bob, two.id, "three");
    assert.equal(one.replyTo, top.id);
    assert.equal(three.replyTo, two.id);
    assert.equal(three.root, top.id, "every reply knows the post its thread started from");

    // Each reply is on the timeline under what it answers, and under the
    // first post once it is further down than that.
    const feed = (await amy("GET", "/api/social/timeline")).json.posts as Card[];
    assert.deepEqual(ids(feed), ["three", "two", "one", "top"]);
    const byText = (text: string) => feed.find((card) => card.text === text);
    assert.deepEqual(ids(byText("one")?.context), ["top"]);
    assert.deepEqual(ids(byText("two")?.context), ["top", "one"]);
    assert.deepEqual(ids(byText("three")?.context), ["top", "two"], "the first post, then the one it answers");
    assert.equal(byText("three")?.context?.[1].replyTo, one.id, "which is how the page knows to break the line");
    assert.equal(byText("top")?.context, undefined);
    assert.equal(byText("top")?.replies, 1, "a post counts its own replies, not its thread's");
    // So is a profile.
    const profile = (await amy("GET", "/api/social/u/bob")).json.user.posts as Card[];
    assert.deepEqual(ids(profile.find((card) => card.text === "three")?.context), ["top", "two"]);

    // A reply's page: the thread above it, first post first, then its own replies.
    const opened = (await amy("POST", "/api/social/open", { post: two.id })).json;
    assert.deepEqual(ids(opened.above), ["top", "one"]);
    assert.deepEqual(ids(opened.replies), ["three"]);
    assert.deepEqual((await amy("POST", "/api/social/open", { post: top.id })).json.above, []);

    // A reply to a re-post answers the original, and the re-post's page shows the original's.
    assert.equal((await bob("POST", "/api/social/repost", { post: top.id })).status, 200);
    const shared = ((await bob("GET", "/api/social/timeline")).json.posts as Card[]).find((card) => card.repost === top.id);
    assert.ok(shared);
    const viaRepost = await reply(amy, shared.id, "via the re-post");
    assert.equal(viaRepost.replyTo, top.id);
    const sharedPage = (await bob("POST", "/api/social/open", { post: shared.id })).json;
    assert.deepEqual(ids(sharedPage.replies), ["one", "via the re-post"]);
    assert.equal(sharedPage.post.replies, 2);

    // Bob is told of the reply to his, and the note opens the reply.
    const notes = (await bob("GET", "/api/social/notes")).json.notes as { kind: string; post: string; from: string }[];
    assert.deepEqual(
      notes.filter((note) => note.kind === "reply").map((note) => note.post),
      [two.id],
      "amy's reply to bob's; amy's own posts tell bob nothing",
    );

    // Words up to MAX_POST, on a post and a reply alike, and never empty on a reply.
    const long = "a".repeat(MAX_POST);
    assert.equal((await amy("POST", "/api/social/reply", { post: top.id, text: long })).status, 200);
    assert.equal((await amy("POST", "/api/social/reply", { post: top.id, text: `${long}a` })).status, 400);
    assert.equal((await amy("POST", "/api/social/reply", { post: top.id, text: "   " })).status, 400);
    const blank = await amy("POST", "/api/social/reply", { post: top.id, text: "\n \r\n\n\t\n" });
    assert.equal(blank.status, 400, "line breaks alone are no reply");
    assert.equal(blank.json.error, "Write something.");
    assert.equal((await amy("POST", "/api/social/reply", { post: "nope", text: "hi" })).status, 404);
    const longPost = await bob("POST", "/api/social/post", { text: "é".repeat(MAX_POST) });
    assert.equal(longPost.status, 200, longPost.text);
    assert.equal(longPost.json.post.text.length, MAX_POST);
  } finally {
    await new Promise<void>((resolve, reject) => server.close((err) => (err ? reject(err) : resolve())));
  }
});

test("alerts are on app by app for each device, and the last one off forgets it", async () => {
  await useTestDatabase();
  await ensureSchema();
  await resetSocial();
  const rows = new Client({ connectionString: process.env.DATABASE_URL });
  await rows.connect();
  try {
    for (const name of ["ann", "bob"]) {
      await rows.query(
        "INSERT INTO users (name, uid, pass_salt, pass_hash, phrase_salt, phrase_iv, phrase_tag, phrase_ct, address, created) VALUES ($1, $2, '', '', '', '', '', '', $3, 0)",
        [name, `u-${name}`, `addr-${name}`],
      );
    }
    const sub = { endpoint: "https://fcm.googleapis.com/fcm/send/one", p256dh: "k".repeat(87), auth: "a".repeat(22) };
    assert.deepEqual(await subscribe("ann", sub, ["social"]), ["social"]);
    assert.deepEqual(await subscribe("ann", sub, ["wallet"]), ["social", "wallet"]);
    assert.deepEqual(await subscribe("ann", sub, ["wallet"]), ["social", "wallet"], "twice on is once");
    assert.deepEqual(await appsOn("ann", sub.endpoint), ["social", "wallet"]);
    assert.deepEqual(await appsOn("bob", sub.endpoint), [], "another account sees nothing of it");

    assert.deepEqual(await unsubscribe("ann", sub.endpoint, "social"), ["wallet"]);
    assert.deepEqual(await unsubscribe("ann", sub.endpoint, "wallet"), []);
    const left = await rows.query("SELECT count(*)::int AS n FROM push_subs WHERE endpoint = $1", [sub.endpoint]);
    assert.equal(left.rows[0].n, 0, "nothing on, nothing kept");

    // The browser switched to another account: it starts again with only what that one turned on.
    await subscribe("ann", sub, ["cow", "packages"]);
    assert.deepEqual(await subscribe("bob", sub, ["social"]), ["social"]);
    assert.deepEqual(await appsOn("ann", sub.endpoint), []);

    // A device from before there was a choice took the two there were.
    await rows.query("DELETE FROM push_subs");
    await rows.query("INSERT INTO push_subs (endpoint, name, p256dh, auth, at) VALUES ($1, 'ann', $2, $3, 0)", [sub.endpoint, sub.p256dh, sub.auth]);
    assert.deepEqual(await appsOn("ann", sub.endpoint), ["cow", "packages"]);
  } finally {
    await rows.end();
  }
});

test("comments from before replies become replies, once", async () => {
  await useTestDatabase();
  await ensureSchema();
  await resetSocial();
  const rows = new Client({ connectionString: process.env.DATABASE_URL });
  await rows.connect();
  try {
    await rows.query(
      "INSERT INTO users (name, uid, pass_salt, pass_hash, phrase_salt, phrase_iv, phrase_tag, phrase_ct, address, created) VALUES ('old', 'u-old', '', '', '', '', '', '', 'addr-old', 0)",
    );
    await rows.query("INSERT INTO posts (id, by_name, text, at) VALUES ('p1', 'old', 'post', 1), ('p2', 'old', 'post', 2)");
    await rows.query("INSERT INTO posts (id, by_name, text, at, repost) VALUES ('p3', 'old', 'post', 3, 'p1')");
    await rows.query("CREATE TABLE comments (id text PRIMARY KEY, post text NOT NULL, by_name text NOT NULL, text text NOT NULL, at bigint NOT NULL)");
    await rows.query("INSERT INTO comments VALUES ('c1', 'p1', 'old', 'first', 10), ('c2', 'p3', 'old', 'on the re-post', 11)");
    // ensureSchema runs once a process; this is the next boot, and the one after.
    await rows.query(SCHEMA);
    await rows.query(SCHEMA);
    const replies = await rows.query("SELECT id, text, reply_to, root FROM posts WHERE reply_to IS NOT NULL ORDER BY at");
    assert.deepEqual(replies.rows, [
      { id: "c1", text: "first", reply_to: "p1", root: "p1" },
      { id: "c2", text: "on the re-post", reply_to: "p1", root: "p1" },
    ]);
    assert.equal((await rows.query("SELECT to_regclass('comments') AS t")).rows[0].t, null, "the old table is gone");
  } finally {
    await rows.end();
  }
});

test("a name's colours are its own, never black or white, and dither from one end to the other", async () => {
  assert.deepEqual(palette("ada"), palette("ada"));
  assert.notDeepEqual(palette("ada").from, palette("adb").from, "a letter apart, a different colour");
  const lightness = ([r, g, b]: number[]) => (Math.max(r, g, b) + Math.min(r, g, b)) / 510;
  const hueOf = ([r, g, b]: number[]) => {
    const max = Math.max(r, g, b);
    const d = max - Math.min(r, g, b);
    const h = max === r ? ((g - b) / d + 6) % 6 : max === g ? (b - r) / d + 2 : (r - g) / d + 4;
    return h * 60;
  };
  const slices = new Array(12).fill(0);
  for (let i = 0; i < 2000; i++) {
    const name = `user_${i.toString(36)}`;
    const colours = palette(name);
    for (const colour of [colours.from, colours.to, colours.figure]) {
      const l = lightness(colour);
      assert.ok(l > 0.38 && l < 0.9, `${name}: ${colour} is too close to black or white`);
      assert.ok(Math.max(...colour) - Math.min(...colour) > 20, `${name}: ${colour} is a grey`);
    }
    slices[Math.floor(hueOf(colours.from) / 30) % 12] += 1;
  }
  // Every twelfth of the wheel gets its share, give or take half: no colour for everyone.
  for (const n of slices) assert.ok(n > 2000 / 12 / 2 && n < (2000 / 12) * 2, `hues spread over the wheel: ${slices}`);

  // Opaque, the lighter end at the top left and the darker at the bottom right, whatever the shape.
  const { from, to } = palette("ada");
  for (const [w, h] of [[480, 480], [80, 80], [360, 480], [37, 91]]) {
    const out = new Uint8ClampedArray(w * h * 4);
    backdrop("ada", w, h, out);
    assert.deepEqual([...out.subarray(0, 4)], [...from, 255], `${w}×${h} top left`);
    assert.deepEqual([...out.subarray(out.length - 4)], [...to, 255], `${w}×${h} bottom right`);
    for (let i = 3; i < out.length; i += 4) assert.equal(out[i], 255);
  }

  // Both files fit what an upload may be, and the same name draws the same bytes.
  for (const name of ["ada", "tobi_k", "zzzzzzzzzzzzzzzz", "a_1"]) {
    const pic = await drawAvatar(name);
    assert.ok(pic.full.length <= SOCIAL_BYTES && pic.tiny.length <= TINY_BYTES, name);
    assert.deepEqual(jpegSize(pic.full), { w: 480, h: 480 });
    assert.deepEqual(jpegSize(pic.tiny), { w: 80, h: 80 });
    assert.ok((await drawAvatar(name)).full.equals(pic.full));
  }
});

test("Trending assets leave out stablecoins, tagged by Jupiter or not", () => {
  const token = (symbol: string, name: string, price: number, change24h: number, extra: Partial<TokenRecord> = {}) =>
    ({ mint: symbol, symbol, name, price, change24h, liquidity: 1e7, verified: true, priceAt: 0, checkedAt: 0, ...extra }) as TokenRecord;
  // Prices and moves from a real day's index, before the tags came in.
  const stable = [
    token("USDC", "USD Coin", 0.9998, -0.01),
    token("USDT", "USDT", 0.9994, -0.02),
    token("PYUSD", "PayPal USD", 1, -0.013),
    token("JupUSD", "Jupiter USD", 0.9997, 0.008),
    token("jlUSDC", "Jupiter Lend USDC", 1.0621, 0.002),
    token("EURC", "EURC", 1.1349, 0.3),
    token("VCHF", "VNX Swiss Franc", 1.2292, 0.1),
    token("CASH", "CASH", 0.9998, 0.012),
    token("JUICED", "JUICED", 1.039, 0),
    token("PRIME", "PRIME", 1.0618, -0.07),
    token("ANY", "Anything", 42, 5, { stable: true }),
  ];
  const traded = [
    token("SOL", "Wrapped SOL", 120.83, -0.22),
    token("JLP", "Jupiter Perps", 4.89, 0.02),
    token("JitoSOL", "Jito Staked SOL", 157.68, -0.04),
    token("BP", "Backpack", 1.2074, -9.09),
    token("SUI", "SUI", 1.183, 1.82),
    token("NEWx", "New xStock", 1.05, 0, { equity: true }),
  ];
  for (const rec of stable) assert.equal(isStable(rec), true, rec.symbol);
  for (const rec of traded) assert.equal(isStable(rec), false, rec.symbol);
});

test("every token is one kind, read off Jupiter's tags", () => {
  // Tags as Jupiter served them, verified and token-2022 left out.
  const cases: [string, string[], string[], TokenKind][] = [
    ["USDC", ["strict", "stable"], [], "stables"],
    ["jlUSDC", ["community-assist", "jup-lend-earn", "yb", "yield"], [], "stables"],
    ["ANTHROPIC", ["prestocks", "stocks", "rwa"], [], "stocks"],
    ["XAI", ["prestocks", "rwa"], [], "stocks"],
    ["NVDAx", ["moonshot-verified", "xstocks", "stocks", "rwa", "equities"], ["NVDA", "NVIDIA"], "stocks"],
    ["SPCX", ["stocks", "rwa", "backpack"], ["SpaceX"], "stocks"],
    ["XAUt0", ["rwa", "commodities"], [], "rwas"],
    ["PAXG", ["rwa"], [], "rwas"],
    ["SOL", ["community", "strict", "major"], ["SOL"], "majors"],
    ["LBTC", ["community-assist", "major", "yield"], [], "majors"],
    ["cbBTC", ["community", "moonshot-verified"], ["BTC"], "majors"],
    ["JitoSOL", ["original-lst", "strict", "yield", "community", "lst"], [], "defi"],
    ["xORCA", ["yield"], [], "defi"],
    ["TRUMP", ["birdeye-trending", "community", "moonshot-verified", "meme"], [], "memes"],
    ["JUP", ["defi", "birdeye-trending", "community", "strict"], [], "defi"],
    ["RENDER", ["infra", "community", "strict"], [], "defi"],
    ["ZEC", ["moonshot-verified"], [], "other"],
  ];
  for (const [symbol, tags, aliases, kind] of cases) assert.equal(tokenKind(tags, aliases, true), kind, symbol);
  // Anyone can call a token Wrapped BTC; only a verified one is taken at its word.
  assert.equal(tokenKind([], ["BTC"], false), "other");
});

test("the wallet page's lists: Trending is $UTCC then the busiest 5%, each kind all of itself, paged by cursor", () => {
  const token = (symbol: string, volume24h: number, extra: Partial<TokenRecord> = {}) =>
    ({ mint: `m-${symbol}`, symbol, name: symbol, price: 2, change24h: 3, volume24h, liquidity: 1e7, verified: true, priceAt: 0, checkedAt: 0, ...extra }) as TokenRecord;
  const kinds: TokenKind[] = ["memes", "stocks", "majors", "defi", "other"];
  const traded = Array.from({ length: 41 }, (_, i) => token(`T${i}`, 1000 - i * 10, { kind: kinds[i % kinds.length] }));
  // Two at the same volume, so the order has to fall back on the mint.
  traded.push(token("TIEb", 500, { kind: "memes" }), token("TIEa", 500, { kind: "memes" }));
  const usdc = token("USDC", 1e9, { price: 1, kind: "stables", stable: true });
  const order = [usdc, ...traded].sort((a, b) => (b.volume24h ?? 0) - (a.volume24h ?? 0) || (a.mint < b.mint ? -1 : 1));
  const lists = buildLists(order);

  // 43 traded, the stablecoin left out before the cut: 5% is 3, rounded up, busiest first.
  const trending = lists.get("trending")!;
  assert.equal(trending.length, 3);
  assert.deepEqual(trending.map((r) => r.symbol), order.slice(1, 4).map((r) => r.symbol));
  assert.ok(![...lists.values()].some((list) => list.includes(usdc)), "no stablecoin on any list");
  assert.equal(lists.get("memes")!.length, 11);
  assert.deepEqual(lists.get("rwas"), []);
  for (const [key, list] of lists) {
    if (key !== "trending") assert.ok(list.every((r) => r.kind === key), key);
  }

  // Page through memes three at a time: every row once, in order, and no cursor after the last.
  const memes = lists.get("memes")!;
  const seen: string[] = [];
  let after = "";
  for (let pages = 0; pages < 10; pages += 1) {
    const page = pageOf(memes, after, 3);
    assert.equal(page.total, 11);
    seen.push(...page.tokens.map((t) => t.symbol));
    if (!page.after) break;
    after = page.after;
  }
  assert.deepEqual(seen, memes.map((r) => r.symbol));
  assert.ok(seen.indexOf("TIEa") === seen.indexOf("TIEb") - 1, "ties ordered by mint");

  // A cursor names a place in the order, not an offset: after a rebuild drops
  // a row from the first page, the next page still starts where this one ended.
  const first = pageOf(memes, "", 3);
  const rebuilt = memes.filter((r) => r.symbol !== first.tokens[0].symbol);
  assert.equal(pageOf(rebuilt, first.after!, 3).tokens[0].symbol, memes[3].symbol);
  assert.deepEqual(pageOf(memes, "garbage", 3).tokens, []);

  // A pinned mint leads Trending whatever its volume, and sits at its place on its kind's list.
  const utcc = token("UTCC", 5, { kind: "majors", verified: false });
  const pinned = buildLists(order, [utcc]);
  const head = pinned.get("trending")!;
  assert.deepEqual(head.map((r) => r.symbol), ["UTCC", ...trending.map((r) => r.symbol)]);
  assert.equal(pinned.get("majors")!.at(-1), utcc);
  // Paged one at a time, the cursor on it resumes after it, and every row comes once.
  const rows: string[] = [];
  after = "";
  for (let pages = 0; pages < 10; pages += 1) {
    const page = pageOf(head, after, 1, 1);
    rows.push(...page.tokens.map((t) => t.symbol));
    if (!page.after) break;
    after = page.after;
  }
  assert.deepEqual(rows, head.map((r) => r.symbol));
  // A cursor ahead of every busy row, as after a rebuild that cut their volumes,
  // resumes at the first of them, never at the pinned one again.
  assert.deepEqual(pageOf(head, "1e12_zzz", 3, 1).tokens.map((t) => t.symbol), head.slice(1, 4).map((r) => r.symbol));
});

test("a rebuild that missed $UTCC keeps the record already held, and only that", () => {
  const rec = (mint: string, price: number) =>
    ({ mint, symbol: mint.slice(0, 4), name: mint, price, liquidity: 0, verified: false, priceAt: 0, checkedAt: 0 }) as TokenRecord;
  const held = [rec(UTCC_MINT, 9e-6), rec("gone", 1)];
  // Its lookup was rate-limited: the held $UTCC stays, and a delisted mint does not come back.
  assert.deepEqual(keepPinned([rec("SOL", 100)], held).map((r) => r.mint), ["SOL", UTCC_MINT]);
  // Its lookup answered: the fresh record wins, at its fresh price.
  const fresh = keepPinned([rec(UTCC_MINT, 1e-5)], held);
  assert.equal(fresh.length, 1);
  assert.equal(fresh[0].price, 1e-5);
});

test("a swap that fails for want of SOL says so, with the amounts", () => {
  // A wallet that has never held SOL simulates as AccountNotFound.
  const empty = simulationError("AccountNotFound", [], { have: 0n, need: 2_100_000n, spendsSol: false });
  assert.equal(empty.status, 400);
  assert.equal(empty.extra.needsSol, true);
  assert.match(empty.message, /Not enough SOL for network fees.*0\.0021 SOL.*has 0 SOL/);

  // A failed wrap deep in the route is the same shortage.
  const wrap = simulationError(
    { InstructionError: [2, { Custom: 1 }] },
    ["Program 11111111111111111111111111111111 invoke [1]", "Transfer: insufficient lamports 100, need 2039280"],
    { have: 100n, need: 1_000_000n, spendsSol: true },
  );
  assert.match(wrap.message, /^Not enough SOL\. This trade needs about 0\.001 SOL/);

  const moved = simulationError(
    { InstructionError: [3, { Custom: 6001 }] },
    ["Program log: Error: custom program error: 0x1771"],
    { have: 5_000_000_000n, need: 10_000n, spendsSol: false },
  );
  assert.equal(moved.status, 409);
  assert.equal(moved.extra.requote, true);

  const other = simulationError({ InstructionError: [3, { Custom: 42 }] }, [], { have: 5_000_000_000n, need: 10_000n, spendsSol: false });
  assert.match(other.message, /would fail right now/);
});

test("an ad's link is https to a named host, and its words are one plain line", () => {
  assert.equal(adUrl("https://example.com/a?b=1"), "https://example.com/a?b=1");
  assert.equal(adUrl(" https://Shop.Example.co.uk "), "https://shop.example.co.uk/");
  for (const bad of [
    "http://example.com",
    "javascript:alert(1)",
    "data:text/html,<script>",
    "https://user:pw@example.com",
    "https://127.0.0.1/",
    "https://localhost/",
    "https://example.com:8443/",
    "example.com",
    `https://example.com/${"a".repeat(200)}`,
  ]) {
    assert.equal(adUrl(bad), null, bad);
  }
  assert.equal(adKeyword("  Solana   RPC! "), "solana rpc");
  assert.equal(adKeyword("Café, Zürich"), "café zürich");
  assert.equal(adKeyword("!!!"), null);
  assert.equal(adKeyword("a".repeat(41)), null);
  const text = adText("Fast‮ RPC\n<b>now</b>", 60);
  assert.deepEqual(text, { ok: true, text: "Fast RPC <b>now</b>" });
  assert.equal(adText("x".repeat(61), 60).ok, false);
});

test("a transfer names its order by reference, by memo, or by its exact amount", () => {
  const payTo = "PayeeWa11et1111111111111111111111111111111";
  const order = (id: string, at: number, lamports: number | null, usdc: number, memo = "UG-ABCDEFGH"): AdOrder => ({
    id, ad: "a", title: "T", reference: `Ref${id}`, memo, payTo, cents: 250, usdc, lamports, at, paidAt: null,
    signature: null, fund: null, received: null, payer: null, matched: null,
  });
  const usdc = (memo: string, before: string, after: string, err: unknown = null, owner = payTo): ParsedTx => ({
    meta: {
      err,
      preTokenBalances: [{ mint: USDC_MINT, owner, uiTokenAmount: { amount: before } }],
      postTokenBalances: [{ mint: USDC_MINT, owner, uiTokenAmount: { amount: after } }],
      innerInstructions: [],
    },
    transaction: { message: { accountKeys: [{ pubkey: "Payer" }], instructions: [{ program: "spl-token" }, { program: "spl-memo", parsed: memo }] } },
  });
  // What Phantom's scanner sent: a plain system transfer, no memo, no reference.
  const sol = (gained: number, to = payTo, extra: string[] = [], memo?: string): ParsedTx => ({
    meta: { err: null, preBalances: [9e9, 890_880, 1], postBalances: [9e9 - gained - 5000, 890_880 + gained, 1] },
    transaction: {
      message: {
        accountKeys: [{ pubkey: "Payer" }, { pubkey: to }, { pubkey: "11111111111111111111111111111111" }, ...extra.map((pubkey) => ({ pubkey }))],
        instructions: [{ program: "system" }, ...(memo ? [{ program: "spl-memo", parsed: memo }] : [])],
      },
    },
  });
  const now = Date.now();
  const first = order("o1", now - 60_000, 32_747_123, 2_500_042);
  const second = order("o2", now - 30_000, 32_747_456, 2_500_077);
  const open = [second, first];
  const one = (tx: ParsedTx, at = now) => transfersIn("sig", at, tx, payTo);

  const plain = one(sol(32_747_456));
  assert.equal(plain.length, 1);
  assert.deepEqual({ fund: plain[0].fund, received: plain[0].received, payer: plain[0].payer }, { fund: "sol", received: 32_747_456, payer: "Payer" });
  assert.deepEqual(matchTransfer(plain[0], open), { order: second, matched: "amount" }, "the exact amount names it");
  assert.equal(matchTransfer(one(sol(32_747_455))[0], open), null, "a lamport off names none");
  assert.equal(matchTransfer(one(sol(32_747_456), now - 3 * 60_000)[0], open), null, "made after the transfer");
  assert.deepEqual(matchTransfer(one(sol(40_000_000, payTo, ["Refo2"]))[0], open), { order: second, matched: "reference" });
  assert.deepEqual(matchTransfer(one(sol(40_000_000, payTo, [], "UG-ABCDEFGH"))[0], open), { order: first, matched: "memo" }, "the oldest it covers");
  assert.deepEqual(matchTransfer(one(sol(32_747_456, payTo, [], "UG-ABCDEFGH"))[0], open), { order: second, matched: "memo" }, "the one asking exactly this");
  assert.equal(matchTransfer(one(sol(1_000, payTo, [], "UG-ABCDEFGH"))[0], open), null, "the memo, but not the money");
  assert.deepEqual(one(sol(32_747_456, "Someone")), [], "paid elsewhere");
  assert.deepEqual(matchTransfer(one(usdc("", "1000000", "3500042"))[0], open), { order: first, matched: "amount" });
  assert.deepEqual(one(usdc("UG-ABCDEFGH", "1000000", "3500042", { InstructionError: [0, "x"] })), [], "failed");
  assert.deepEqual(one(usdc("UG-ABCDEFGH", "1000000", "3500042", null, "Someone")), []);
  assert.equal(matchTransfer(one(sol(32_747_123))[0], [{ ...first, lamports: null }]), null, "no SOL price, no SOL order");

  // An order's amount is its own: a mark under a cent, unlike every open order's.
  const taken = [{ usdc: 2_500_001, lamports: null }];
  for (let i = 0; i < 50; i++) {
    const amounts = orderAmounts(250, taken);
    assert.ok(amounts.usdc > 2_500_000 && amounts.usdc < 2_510_000, String(amounts.usdc));
    assert.notEqual(amounts.usdc, 2_500_001);
  }
  assert.equal(decimal(2_500_042, 6), "2.500042");
  assert.equal(decimal(52_341_000, 9), "0.052341");
  assert.equal(dollars(100), "1");
  assert.equal(dollars(1205), "12.05");
  const codes = orderCodes();
  assert.match(codes.memo, /^UG-[0-9A-HJKMNP-TV-Z]{8}$/);
  assert.equal(base58Decode(codes.reference)?.length, 32);
  assert.match(payUrl(first, "sol"), /^solana:PayeeWa11et1+\?amount=0\.032747123&reference=Refo1&label=UtopianGO&message=UtopianGO%20ad&memo=UG-ABCDEFGH$/);
  assert.match(payUrl(first, "usdc"), /amount=2\.500042&spl-token=EPjF/);
});

test("an ad runs once paid: the higher bid first, on search and in timelines, each viewer charged once, until its budget is spent", async () => {
  await useTestDatabase();
  await ensureSchema();
  await resetSocial();
  const app = express();
  app.set("trust proxy", true);
  app.use("/api/social", socialRouter);
  const server: Server = await new Promise((resolve) => {
    const listening = createServer(app);
    listening.listen(0, "127.0.0.1", () => resolve(listening));
  });
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("no port");
  const base = `http://127.0.0.1:${address.port}`;
  async function join(name: string) {
    let jar = "";
    const call = async (method: string, urlPath: string, body?: Buffer | Record<string, unknown>, agent = "Mozilla/5.0 (Macintosh)") => {
      const headers: Record<string, string> = {
        Origin: base,
        Accept: "application/json",
        "User-Agent": agent,
        "X-Forwarded-For": `10.4.0.${++ip % 250}`,
      };
      if (jar) headers.Cookie = jar;
      if (body) headers["Content-Type"] = Buffer.isBuffer(body) ? "application/octet-stream" : "application/json";
      const res = await fetch(base + urlPath, { method, headers, body: Buffer.isBuffer(body) ? body : body && JSON.stringify(body) });
      for (const cookie of res.headers.getSetCookie?.() ?? []) jar = cookie.split(";")[0];
      const text = await res.text();
      return { status: res.status, json: JSON.parse(text) as Record<string, any>, text };
    };
    const joined = await call("POST", "/api/social/register", { username: name, password: "password1", terms: true });
    assert.equal(joined.status, 200, joined.text);
    await addPasskey(call, joined.json?.passkeySetup, base);
    return call;
  }
  const packAd = (json: Record<string, unknown>, banner?: [Buffer, Buffer]) => {
    const text = Buffer.from(JSON.stringify(json));
    const head = Buffer.alloc(2);
    head.writeUInt16BE(text.length);
    if (!banner) return Buffer.concat([head, text]);
    const lens = Buffer.alloc(8);
    lens.writeUInt32BE(banner[0].length, 0);
    lens.writeUInt32BE(banner[1].length, 4);
    return Buffer.concat([head, text, lens, ...banner]);
  };
  const creative: AdCreative = { cta: "Try it", url: "https://rpc.example.com/", title: "Fast RPC", body: "Low latency.", devices: "all", bid: 1 };
  const visit = (who: string, agent = "Mozilla/5.0 (Macintosh)", extra: Record<string, string> = {}) => {
    const headers: Record<string, string> = { "user-agent": agent, ...extra };
    return { ip: who, get: (name: string) => headers[name.toLowerCase()] } as unknown as express.Request;
  };
  const save = (owner: string, id: string | null, over: Partial<AdCreative>, plan: { keyword: string; cents: number }[], keywords = plan.map((p) => p.keyword)) =>
    saveAd({
      id,
      owner,
      creative: { ...creative, ...over },
      keywords,
      plan,
      minimum: 100,
      banner: null,
      codes: orderCodes(),
      pay: plan.length ? { to: "Payee", usdc: plan.reduce((n, p) => n + p.cents, 0) * 10_000 + 7, lamports: 600_000 } : null,
      reuse: Date.now() - 15 * 60_000,
      at: Date.now(),
    });
  const paid = async (owner: string, over: Partial<AdCreative>, keywords: string[]) => {
    const { ad, order } = await save(owner, null, over, keywords.map((keyword) => ({ keyword, cents: 100 })));
    assert.ok(order);
    assert.equal(ad.status, "pending");
    assert.equal(order.memo, ad.memo, "the order carries its campaign's memo");
    assert.equal(order.usdc, order.cents * 10_000 + 7);
    assert.equal(order.payTo, "Payee");
    const proof = { signature: `sig-${order.id}`, fund: "sol" as const, received: 600_000, payer: "Payer", matched: "amount" as const };
    assert.equal(await payOrder(order.id, proof, Date.now()), true);
    assert.equal(await payOrder(order.id, proof, Date.now()), false, "credited once");
    return ad.id;
  };

  try {
    const amy = await join("amy");
    const ben = await join("ben");
    const cat = await join("cat");
    assert.deepEqual((await amy("GET", "/api/social/ads")).json.ads, []);

    // Every field through its validator, before anything is stored.
    const refused = async (over: Record<string, unknown>, why: RegExp) => {
      const res = await amy("POST", "/api/social/ads", packAd({ ...creative, banner: false, keywords: [{ keyword: "rpc", add: 100 }], ...over }));
      assert.equal(res.status, 400, res.text);
      assert.match(res.json.error, why);
    };
    await refused({ url: "javascript:alert(1)" }, /https/);
    await refused({ title: "" }, /^Title/);
    await refused({ bid: 0 }, /Bid/);
    await refused({ bid: 1.5 }, /Bid/);
    await refused({ devices: "tv" }, /where/);
    await refused({ keywords: [] }, /keyword/);
    await refused({ keywords: [{ keyword: "rpc", add: 150 }] }, /whole dollars/);
    await refused({ keywords: [{ keyword: "rpc", add: 100 }, { keyword: "RPC!", add: 100 }] }, /twice/);
    const wide = await amy("POST", "/api/social/ads", packAd({ ...creative, banner: true, keywords: [{ keyword: "rpc", add: 100 }] }, [jpeg(400, 400), jpeg(1200, 400)]));
    assert.equal(wide.status, 400);
    assert.match(wide.json.error, /3:1/);
    // Valid, but this server has nowhere to be paid: nothing is saved.
    const unpaid = await amy("POST", "/api/social/ads", packAd({ ...creative, banner: false, keywords: [{ keyword: "rpc", add: 100 }] }));
    assert.equal(unpaid.status, 503, unpaid.text);

    // A pending ad is not listed and not served; checking out again keeps its memo.
    const pending = await save("amy", null, {}, [{ keyword: "solana", cents: 100 }]);
    const again = await save("amy", pending.ad.id, {}, [{ keyword: "solana", cents: 200 }]);
    assert.equal(again.ad.memo, pending.ad.memo);
    assert.equal(again.order?.memo, pending.ad.memo);
    assert.notEqual(again.order?.id, pending.order?.id, "another budget, another order");
    const same = await save("amy", pending.ad.id, { title: "Retitled" }, [{ keyword: "solana", cents: 200 }]);
    assert.equal(same.order?.id, again.order?.id, "the same budget again: the same order, and the same code");
    assert.equal(same.ad.title, "Retitled");
    await assert.rejects(save("amy", null, {}, [], ["solana"]), /at least \$1/);

    const cheap = await paid("amy", { title: "Cheap" }, ["solana rpc"]);
    const dear = await paid("ben", { title: "Dear", bid: 2 }, ["solana"]);
    const phones = await paid("ben", { title: "Phones", devices: "mobile", bid: 5 }, ["wallet"]);
    await reloadAds();
    const listed = (await amy("GET", "/api/social/ads")).json;
    assert.equal(listed.ads.length, 1);
    assert.equal(listed.receipts, 3, "every checkout, paid or not");
    const receipts = (await amy("GET", "/api/social/ads/receipts")).json.receipts;
    assert.deepEqual(receipts.map((r: { status: string }) => r.status), ["paid", "open", "open"]);
    assert.equal(receipts[0].matched, "amount");
    assert.equal(receipts[0].signature, `sig-${receipts[0].id}`);
    assert.equal(receipts[0].urls, null);
    assert.match(receipts[1].urls.usdc, /^solana:Payee\?amount=2\.000007&spl-token=/);
    assert.equal(receipts[1].memo, pending.ad.memo);
    const reused = { signature: `sig-${receipts[0].id}`, fund: "sol" as const, received: 600_000, payer: "Payer", matched: "amount" as const };
    assert.equal(await payOrder(receipts[1].id, reused, Date.now()), false, "one transfer pays one order");
    assert.match(adFor(visit("1.1.1.1"), "SOLANA!"), />Dear</, "matched as words");
    assert.match(adFor(visit("1.1.1.1"), "best solana rpc"), />Dear</, "the higher bid first");
    assert.equal(adFor(visit("1.1.1.3"), "rpc"), "", "every word of a keyword");
    assert.equal(adFor(visit("1.1.1.4"), "wallet"), "", "a mobile ad, to a computer");
    assert.match(adFor(visit("1.1.1.5", "Mozilla/5.0 (iPhone)"), "wallet"), />Phones</);
    assert.equal(adFor(visit("1.1.1.6", "Googlebot/2.1"), "solana"), "", "no ads for crawlers");
    assert.ok(!adFor(visit("1.1.1.7"), "solana").includes("<img"), "search is words only");

    // Search put Dear on three pages, the same viewer twice: two impressions at 2¢.
    await flushAds();
    let ad = await getAd(dear);
    assert.deepEqual(ad?.keywords, [{ keyword: "solana", budget: 100, spent: 4, shown: 2, social: 0 }]);

    // Social: what someone last posted about that an ad matched picks their timeline's ad.
    assert.equal((await cat("GET", "/api/social/timeline")).json.ad, null, "nothing posted yet");
    assert.equal((await cat("POST", "/api/social/post", { text: "Loving Solana today" })).status, 200);
    const feed = await cat("GET", "/api/social/timeline");
    assert.equal(feed.json.ad.title, "Dear");
    assert.equal(feed.json.ad.owner, "ben");
    assert.equal(feed.json.ad.host, "rpc.example.com");
    assert.equal(feed.json.ad.img, "");
    assert.equal(Object.keys(feed.json.ad).includes("bid"), false, "only what the post draws");
    assert.equal((await cat("GET", `/api/social/timeline?before=${feed.json.posts[0].at}&id=${feed.json.posts[0].id}`)).json.ad, null, "first page only");
    assert.equal((await cat("GET", "/api/social/timeline?saved=1")).json.ad, null, "not among saved posts");
    // A post no ad matches leaves the topic as it was.
    const sql = new Client({ connectionString: process.env.DATABASE_URL });
    await sql.connect();
    await sql.query("UPDATE users SET last_post = 0 WHERE name = 'cat'");
    await sql.end();
    assert.equal((await cat("POST", "/api/social/post", { text: "Just coffee" })).status, 200);
    assert.equal((await cat("GET", "/api/social/timeline")).json.ad.title, "Dear");
    assert.match((await cat("GET", "/api/social/timeline", undefined, "Mozilla/5.0 (iPhone)")).json.ad.title, /Dear/);
    // Your own ad shows where it runs, and your looking costs it nothing: ben's Dear outbids amy's Cheap.
    assert.equal((await ben("POST", "/api/social/post", { text: "solana rpc tips" })).status, 200);
    assert.equal((await ben("GET", "/api/social/timeline")).json.ad.title, "Dear");
    // cat saw Dear on three timelines, on two devices: one viewer, signed in, so one impression.
    await flushAds();
    ad = await getAd(dear);
    assert.deepEqual(ad?.keywords, [{ keyword: "solana", budget: 100, spent: 6, shown: 3, social: 1 }]);

    // Spend the rest; then the 1¢ ad is the one left.
    for (let i = 0; i < 47; i++) assert.match(adFor(visit(`2.0.0.${i}`), "solana rpc"), />Dear</);
    assert.match(adFor(visit("2.0.1.0"), "solana rpc"), />Cheap</);
    await flushAds();
    ad = await getAd(dear);
    assert.equal(ad?.keywords[0].spent, 100, "never past the budget");
    assert.equal(ad?.keywords[0].shown, 50);

    // A script cycling user agents from one address is five viewers at most;
    // an <img> pointed at a results page, and a prefetch, show the ad to no one.
    for (let i = 0; i < 10; i++) assert.match(adFor(visit("4.0.0.1", `Mozilla/5.0 (Macintosh) v${i}`), "solana rpc"), />Cheap</);
    assert.match(adFor(visit("5.0.0.1", undefined, { "sec-fetch-dest": "image" }), "solana rpc"), />Cheap</);
    assert.match(adFor(visit("5.0.0.2", undefined, { "sec-fetch-dest": "document", "sec-purpose": "prefetch;prerender" }), "solana rpc"), />Cheap</);
    assert.match(adFor(visit("5.0.0.3", undefined, { "sec-fetch-dest": "document" }), "solana rpc"), />Cheap</);
    await flushAds();
    assert.equal((await getAd(cheap))?.keywords[0].shown, 1 + 5 + 1);

    // Paid budget stays: words change at once, a keyword with budget left cannot go.
    const edit = (json: Record<string, unknown>) => amy("POST", `/api/social/ads/${cheap}`, packAd({ ...creative, banner: false, ...json }));
    const kept = await edit({ keywords: [{ keyword: "solana", add: 0 }] });
    assert.equal(kept.status, 400);
    assert.match(kept.json.error, /budget left/);
    const xss = await edit({ title: '<img src=x onerror="alert(1)">', keywords: [{ keyword: "solana rpc", add: 0 }] });
    assert.equal(xss.status, 200, xss.text);
    assert.equal(xss.json.order, null);
    assert.equal(xss.json.ad.title, '<img src=x onerror="alert(1)">', "stored as written");
    const shown = adFor(visit("3.0.0.1"), "solana rpc");
    assert.ok(shown.includes("&lt;img src=x onerror=&quot;alert(1)&quot;&gt;"), shown);
    assert.ok(!shown.includes("<img src=x"));
    assert.equal((await amy("GET", `/api/social/ads/${dear}`)).status, 404, "someone else's");
    assert.equal((await amy("GET", `/api/social/ads/${pending.ad.id}`)).status, 404, "not paid");
    assert.equal((await amy("POST", `/api/social/ads/${dear}`, packAd({ ...creative, banner: false, keywords: [{ keyword: "solana", add: 0 }] }))).status, 404);
    assert.ok(phones);
    const markup = adMarkup({ cta: "Go", title: "T", body: "B", url: "https://a.example.com/$&" });
    assert.ok(markup.includes('href="https://a.example.com/&#36;&amp;"'), markup);
  } finally {
    server.close();
  }
});

test("a badge or a status is worn only from a pack owned, and a picture of one's own only as a 64px PNG", async () => {
  assert.equal(badgeFor("blue", [], 0), null);
  assert.equal(badgeFor("blue", ["checks"], 0), "blue");
  assert.equal(badgeFor("teal", ["checks"], 0), null, "no such colour");
  assert.equal(badgeFor("u", ["custom"], 0), null, "nothing uploaded yet");
  assert.equal(badgeFor("u", ["custom"], 3), "u3");
  assert.equal(badgeFor("", [], 0), "", "none is always yours");
  assert.equal(statusFor("mango", ["checks"]), null);
  assert.equal(statusFor("mango", ["fruit"]), "mango");
  assert.equal(statusFor("toString", ["fruit"]), null);
  assert.equal(markOf({ badge: "", status: "" }), undefined);
  assert.equal(markOf({ badge: "blue", status: "" }), "blue ");
  assert.equal(markOf({ badge: "", status: "mango" }), " mango");
  const png = (px: number) => sharp({ create: { width: px, height: px, channels: 4, background: "#f00" } }).png().toBuffer();
  assert.ok(isBadgePng(await png(64)));
  assert.ok(!isBadgePng(await png(32)));
  assert.ok(!isBadgePng(jpeg(64, 64)));
});

test("a Shop pack is owned once paid, and what is worn follows the name everywhere", async () => {
  await useTestDatabase();
  await ensureSchema();
  await resetSocial();
  const app = express();
  app.set("trust proxy", true);
  app.use("/api/social", socialRouter);
  app.get("/social/k/:name", sendBadge);
  const server: Server = await new Promise((resolve) => {
    const listening = createServer(app);
    listening.listen(0, "127.0.0.1", () => resolve(listening));
  });
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("no port");
  const base = `http://127.0.0.1:${address.port}`;
  async function join(name: string) {
    let jar = "";
    const call = async (method: string, urlPath: string, body?: Buffer | Record<string, unknown>) => {
      const headers: Record<string, string> = { Origin: base, Accept: "application/json", "X-Forwarded-For": `10.5.0.${++ip % 250}` };
      if (jar) headers.Cookie = jar;
      if (body) headers["Content-Type"] = Buffer.isBuffer(body) ? "image/png" : "application/json";
      const res = await fetch(base + urlPath, { method, headers, body: Buffer.isBuffer(body) ? body : body && JSON.stringify(body) });
      for (const cookie of res.headers.getSetCookie?.() ?? []) jar = cookie.split(";")[0];
      const text = await res.text();
      let json: Record<string, any> = {};
      try {
        json = JSON.parse(text);
      } catch {
        // A file, not JSON.
      }
      return { status: res.status, json, text };
    };
    const joined = await call("POST", "/api/social/register", { username: name, password: "password1", terms: true });
    assert.equal(joined.status, 200, joined.text);
    await addPasskey(call, joined.json?.passkeySetup, base);
    return call;
  }
  let n = 0;
  const order = (name: string, pack: "checks" | "fruit" | "custom", reuse = Date.now() - 15 * 60_000) =>
    openShopOrder({
      name,
      pack,
      cents: 500,
      codes: { reference: `ref-${++n}`, memo: `UG-SHOP${n}` },
      pay: { to: "Payee", usdc: 5_000_007, lamports: 600_000 },
      reuse,
      at: Date.now(),
    });
  const paid = async (name: string, pack: "checks" | "fruit" | "custom") => {
    const o = await order(name, pack);
    assert.ok(await payShopOrder(o.id, { signature: `sig-${o.id}`, fund: "usdc", received: o.usdc, payer: "Payer", matched: "amount" }, Date.now()));
  };
  try {
    const amy = await join("amy");
    const bob = await join("bob");
    const shop = await amy("GET", "/api/social/shop");
    assert.equal(shop.status, 200, shop.text);
    assert.deepEqual(shop.json.owned, []);
    assert.equal(shop.json.badge, "");
    assert.equal((await amy("POST", "/api/social/shop/wear", { badge: "blue" })).status, 403, "not bought");
    assert.equal((await amy("POST", "/api/social/shop/buy", { pack: "checks" })).status, 503, "no payee in tests");
    assert.equal((await amy("POST", "/api/social/shop/buy", { pack: "hats" })).status, 400);

    const first = await order("amy", "checks");
    assert.equal((await order("amy", "checks")).id, first.id, "a second press shows the same checkout");
    assert.notEqual((await order("amy", "checks", Date.now() + 1)).id, first.id, "after a while, a new one");
    assert.deepEqual((await amy("GET", `/api/social/shop/order/${first.id}`)).json, { paid: false, open: true });
    assert.equal((await bob("GET", `/api/social/shop/order/${first.id}`)).status, 404, "not bob's");
    const proof = { signature: "sig-checks", fund: "usdc" as const, received: first.usdc, payer: "Payer", matched: "amount" as const };
    assert.ok(await payShopOrder(first.id, proof, Date.now()));
    assert.ok(!(await payShopOrder(first.id, { ...proof, signature: "sig-again" }, Date.now())), "paid once");
    assert.deepEqual((await amy("GET", `/api/social/shop/order/${first.id}`)).json, { paid: true, open: false });
    await assert.rejects(order("amy", "checks"), /already/);
    const fruit = await order("amy", "fruit");
    assert.ok(!(await payShopOrder(fruit.id, proof, Date.now())), "one transfer pays one order");
    assert.deepEqual((await amy("GET", "/api/social/shop")).json.owned, ["checks"]);

    assert.equal((await amy("POST", "/api/social/shop/wear", { badge: "blue" })).status, 200);
    assert.equal((await amy("POST", "/api/social/shop/wear", { status: "mango" })).status, 403, "fruit not bought");
    assert.ok(await payShopOrder(fruit.id, { ...proof, signature: "sig-fruit" }, Date.now()));
    const worn = await amy("POST", "/api/social/shop/wear", { status: "mango" });
    assert.equal(worn.status, 200, worn.text);
    assert.deepEqual([worn.json.badge, worn.json.status], ["blue", "mango"], "a field left out stays");

    const post = await createPost("amy", "hello", Date.now(), [], null, []);
    assert.ok(!("wait" in post));
    assert.equal(post.mark, "blue mango", "a new post carries it");
    const feed = await bob("GET", "/api/social/timeline");
    assert.equal(feed.json.posts[0].mark, "blue mango");
    assert.equal((await bob("GET", "/api/social/u/amy")).json.user.mark, "blue mango");
    assert.equal((await bob("GET", "/api/social/u/bob")).json.user.mark, undefined, "nothing worn, nothing sent");
    await bob("POST", "/api/social/friends", { username: "amy" });
    assert.equal((await bob("GET", "/api/social/friends")).json.friends[0].mark, "blue mango");
    const reply = await bob("POST", "/api/social/repost", { post: post.id });
    assert.ok(reply.status < 300, reply.text);
    const notes = await amy("GET", "/api/social/notes");
    assert.equal(notes.json.notes[0].mark, undefined, "bob wears nothing");
    const reposted = (await amy("GET", "/api/social/timeline")).json.posts[0];
    assert.equal(reposted.repostBy, "amy");
    assert.equal(reposted.originalMark, "blue mango", "the original's author wears theirs on a re-post");
    assert.equal(reposted.mark, undefined);

    assert.equal((await amy("POST", "/api/social/shop/wear", { badge: "" })).json.badge, "");
    assert.equal((await bob("GET", "/api/social/u/amy")).json.user.mark, " mango");

    const pic = await png64();
    assert.equal((await amy("POST", "/api/social/shop/badge", pic)).status, 403, "the pack first");
    await paid("amy", "custom");
    assert.equal((await amy("POST", "/api/social/shop/wear", { badge: "u" })).status, 403, "nothing uploaded yet");
    assert.equal((await amy("POST", "/api/social/shop/badge", Buffer.from("not a png"))).status, 400);
    assert.equal((await amy("POST", "/api/social/shop/badge", pic)).json.badgeRev, 1);
    assert.equal((await amy("POST", "/api/social/shop/wear", { badge: "u" })).json.badge, "u1");
    assert.equal((await amy("POST", "/api/social/shop/badge", pic)).json.badgeRev, 2);
    assert.equal((await amy("GET", "/api/social/shop")).json.badge, "u2", "a badge worn moves to the new picture");
    // A gift: amy checks out, bob owns it. The checkout is amy's to watch, the pack bob's to wear.
    assert.equal((await amy("POST", "/api/social/shop/buy", { pack: "checks", for: "nobody here" })).status, 400);
    await assert.rejects(openShopOrder({ name: "amy", forName: "zed", pack: "checks", cents: 500, codes: { reference: "ref-zed", memo: "UG-ZED" }, pay: { to: "Payee", usdc: 5_000_011, lamports: null }, reuse: 0, at: Date.now() }), /No such person/);
    const gift = await openShopOrder({ name: "amy", forName: "bob", pack: "checks", cents: 500, codes: { reference: "ref-gift", memo: "UG-GIFT" }, pay: { to: "Payee", usdc: 5_000_009, lamports: null }, reuse: 0, at: Date.now() });
    assert.equal(gift.forName, "bob");
    assert.equal((await amy("GET", `/api/social/shop/order/${gift.id}`)).json.paid, false, "the buyer watches it");
    assert.ok(await payShopOrder(gift.id, { ...proof, signature: "sig-gift" }, Date.now()));
    assert.deepEqual((await bob("GET", "/api/social/shop")).json.owned, ["checks"], "bob owns what amy gave");
    assert.equal((await bob("POST", "/api/social/shop/wear", { badge: "pink" })).status, 200);
    await assert.rejects(openShopOrder({ name: "amy", forName: "bob", pack: "checks", cents: 500, codes: { reference: "ref-gift2", memo: "UG-GIFT2" }, pay: { to: "Payee", usdc: 5_000_013, lamports: null }, reuse: 0, at: Date.now() }), /bob has this already/);

    // Admins (SHOP_ADMINS) unlock for themselves and others, for nothing; no one else can.
    const had = process.env.SHOP_ADMINS;
    process.env.SHOP_ADMINS = " Bob , someone";
    try {
      assert.equal((await amy("GET", "/api/social/shop")).json.admin, false);
      assert.equal((await bob("GET", "/api/social/shop")).json.admin, true);
      assert.equal((await amy("POST", "/api/social/shop/grant", { pack: "fruit", for: "bob" })).status, 403, "amy is no admin");
      assert.equal((await bob("POST", "/api/social/shop/grant", { pack: "hats" })).status, 400);
      assert.equal((await bob("POST", "/api/social/shop/grant", { pack: "fruit" })).status, 200, "for themselves");
      assert.equal((await bob("POST", "/api/social/shop/grant", { pack: "fruit" })).status, 409, "once");
      assert.equal((await bob("POST", "/api/social/shop/grant", { pack: "custom", for: "zed" })).status, 404);
      assert.equal((await bob("POST", "/api/social/shop/grant", { pack: "checks", for: "amy" })).status, 409, "amy has it");
      assert.deepEqual((await bob("GET", "/api/social/shop")).json.owned.sort(), ["checks", "fruit"]);
      assert.equal((await bob("POST", "/api/social/shop/wear", { status: "lime" })).status, 200);
    } finally {
      if (had === undefined) delete process.env.SHOP_ADMINS;
      else process.env.SHOP_ADMINS = had;
    }

    const file = await fetch(`${base}/social/k/amy?v=2`);
    assert.equal(file.status, 200);
    assert.equal(file.headers.get("content-type"), "image/png");
    assert.equal((await fetch(`${base}/social/k/bob`)).status, 404);
  } finally {
    server.close();
  }

  async function png64() {
    return sharp({ create: { width: 64, height: 64, channels: 4, background: "#0a0" } }).png().toBuffer();
  }
});

test("Fruit Slots' odds: what a line pays, exactly, and stops drawn evenly and only from the game's secret", () => {
  // Every reel holds each fruit WEIGHTS times, never beside itself.
  for (const reel of REELS) {
    assert.equal(reel.length, 31);
    for (const fruit of FRUITS) assert.equal(reel.filter((f) => f === fruit).length, WEIGHTS[fruit], fruit);
    assert.ok(reel.every((f, i) => f !== reel[(i + 1) % reel.length]), "no fruit beside itself");
  }
  // Over all 31³ lines: pays back 93.9%, something on 42% of spins.
  let paid = 0;
  let hits = 0;
  let all = 0;
  for (let a = 0; a < 31; a++)
    for (let b = 0; b < 31; b++)
      for (let c = 0; c < 31; c++) {
        const times = payout(lineOf([a, b, c]));
        paid += times;
        hits += times ? 1 : 0;
        all++;
      }
  assert.ok(Math.abs(paid / all - 0.9387) < 0.0005, String(paid / all));
  assert.ok(Math.abs(hits / all - 0.4216) < 0.0005, String(hits / all));
  assert.equal(payout(["banana", "banana", "banana"]), THREE.banana);
  assert.equal(payout(["cherry", "lime", "cherry"]), CHERRIES[2]);
  assert.equal(payout(["lime", "lime", "cherry"]), CHERRIES[1]);
  assert.equal(payout(["lime", "lime", "grape"]), 0);
  // Credits: the bet off, the win on, no cap short of a safe integer; lost below the smallest bet.
  assert.equal(settle(100, 10, 0), 90);
  assert.equal(settle(990, 25, 4), 1065, "a balance grows past 1,000");
  assert.equal(settle(MAX_CREDITS, 25, 500), MAX_CREDITS);
  assert.ok(isOver(0) && isOver(4) && !isOver(5) && !isOver(START) && !isOver(5000));
  for (const bad of [0, 1, 7, "10", 10.5, -5, null, [10], 1000]) assert.ok(!isBet(bad), JSON.stringify(bad));
  assert.ok(BETS.every(isBet));
  // Deterministic from the secret, different across secrets and spins, and evenly spread.
  const { seed, commit } = newSeed();
  assert.equal(commitOf(seed), commit);
  assert.deepEqual(drawStops(seed, 7), drawStops(seed, 7));
  assert.notDeepEqual([0, 1, 2, 3].map((n) => drawStops(seed, n).join()), Array(4).fill(drawStops(seed, 0).join()));
  const counts = new Array(31).fill(0);
  for (let n = 0; n < 31_000; n++) for (const stop of drawStops(seed, n)) counts[stop]++;
  for (const count of counts) assert.ok(count > 2700 && count < 3300, `stop drawn ${count} of ~3000 times`);
});

/** An HTTP harness of its own for a test: accounts with passkeys, each with its cookie, and direct SQL for setting a scene. */
/** The client addresses the test servers' requests come from: counted across the file, so no test inherits another's rate limits. */
let ip = 0;

async function gameServer() {
  await useTestDatabase();
  await ensureSchema();
  await resetSocial();
  resetSessions();
  const sql = new Client({ connectionString: databaseUrl() });
  await sql.connect();
  const app = express();
  app.set("trust proxy", true);
  app.use("/api/social", socialRouter);
  const server: Server = await new Promise((resolve) => {
    const listening = createServer(app);
    listening.listen(0, "127.0.0.1", () => resolve(listening));
  });
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("no port");
  const base = `http://127.0.0.1:${address.port}`;
  type Res = { status: number; json: Record<string, any>; text: string };
  async function raw(method: string, urlPath: string, body?: unknown, extra: Record<string, string> = {}, jar = "") {
    const headers: Record<string, string> = { Origin: base, Accept: "application/json", "X-Forwarded-For": `10.6.${++ip % 250}.${ip % 199}`, ...extra };
    if (jar) headers.Cookie = jar;
    if (body !== undefined) headers["Content-Type"] = "application/json";
    const res = await fetch(base + urlPath, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
    const text = await res.text();
    let json: Record<string, any> = {};
    try {
      json = JSON.parse(text);
    } catch {
      // Not JSON.
    }
    return { status: res.status, json, text, cookies: res.headers.getSetCookie?.() ?? [] };
  }
  async function join(name: string, passkey = true) {
    let jar = "";
    const call = async (method: string, urlPath: string, body?: unknown, extra: Record<string, string> = {}): Promise<Res> => {
      const res = await raw(method, urlPath, body, extra, jar);
      for (const cookie of res.cookies) jar = cookie.split(";")[0];
      return res;
    };
    const joined = await call("POST", "/api/social/register", { username: name, password: "password1", terms: true });
    assert.equal(joined.status, 200, joined.text);
    if (passkey) await addPasskey(call, joined.json?.passkeySetup, base);
    return call;
  }
  return {
    sql,
    raw,
    join,
    async close() {
      server.close();
      await sql.end();
    },
  };
}

test("Fruit Slots is played on the server: a balance kept until it runs out, a spin played once, and statuses bought with credits", async () => {
  const { sql, raw, join, close } = await gameServer();
  /** A secret whose first spin pays exactly `times` (0 for nothing), to stand in for a game's own. */
  function seedPaying(test: (times: number) => boolean) {
    for (;;) {
      const fresh = newSeed();
      if (test(payout(lineOf(drawStops(fresh.seed, 0))))) return fresh;
    }
  }
  try {
    const amy = await join("amy");
    const bob = await join("bob");
    const cat = await join("cat");
    const nokey = await join("nokey", false);

    // Signed out: the board only. Nothing to play, nothing to post.
    assert.deepEqual((await raw("GET", "/api/social/slots")).json, { best: 0, signed: false });
    assert.equal((await raw("POST", "/api/social/slots/new", {})).status, 401);
    assert.equal((await raw("POST", "/api/social/slots/spin", { bet: 5, n: 0 })).status, 401);
    assert.equal((await raw("POST", "/api/social/slots/buy", { status: "mango" })).status, 401);
    // No passkey, no game; and no page elsewhere may play for you.
    assert.equal((await nokey("POST", "/api/social/slots/new", {})).status, 403);
    assert.equal((await amy("POST", "/api/social/slots/new", {}, { Origin: "https://evil.example" })).status, 403, "cross-origin");
    assert.equal((await amy("POST", "/api/social/slots/new", {}, { Origin: "" })).status, 403, "no origin");
    // No route takes a score, and banking is gone: a balance is kept until it runs out.
    for (const path of ["/api/social/slots", "/api/social/slots/score", "/api/social/slots/cashout"]) {
      assert.equal((await amy("POST", path, { score: 1000, n: 0 })).status, 404, path);
    }

    assert.equal((await amy("POST", "/api/social/slots/spin", { bet: 5, n: 0 })).status, 409, "a spin needs a game");
    let state = await amy("GET", "/api/social/slots");
    assert.deepEqual([state.json.game, state.json.left, state.json.name, state.json.statuses], [null, 1, "amy", []]);

    // Three presses at once start one game.
    const starts = await Promise.all([1, 2, 3].map(() => amy("POST", "/api/social/slots/new", {})));
    assert.ok(starts.every((r) => r.status === 200), starts.map((r) => r.text).join());
    assert.equal(new Set(starts.map((r) => r.json.game.id)).size, 1, "one open game");
    assert.equal(starts[0].json.left, 0, "today's fresh start is used");
    const game = starts[0].json.game;
    assert.deepEqual([game.credits, game.spins, game.over, game.peak], [START, 0, false, START]);
    assert.equal(game.secret, undefined, "the secret stays on the server while the game is open");
    const seedRow = (await sql.query("SELECT seed FROM slot_games WHERE id = $1", [game.id])).rows[0].seed;
    assert.ok(!(await amy("GET", "/api/social/slots")).text.includes(seedRow));

    // Anything that is not a bet, or not the next spin, is refused and plays nothing.
    for (const bet of [0, 1, 7, 100, -5, "10", 10.5, null, [5], { bet: 5 }, 1e300]) {
      assert.equal((await amy("POST", "/api/social/slots/spin", { bet, n: 0 })).status, 400, JSON.stringify(bet));
    }
    for (const n of [-1, 0.5, "0", null, 2 ** 60]) {
      assert.equal((await amy("POST", "/api/social/slots/spin", { bet: 5, n })).status, 400, JSON.stringify(n));
    }
    assert.equal((await amy("POST", "/api/social/slots/spin", { bet: 5, n: 1 })).status, 409, "ahead of the game");
    assert.equal((await bob("POST", "/api/social/slots/spin", { bet: 5, n: 0 })).status, 409, "bob has no game; amy's is not his");
    assert.equal((await amy("GET", "/api/social/slots")).json.game.spins, 0, "nothing was played");

    // The same spin sent five times at once is played once.
    const racing = await Promise.all([1, 2, 3, 4, 5].map(() => amy("POST", "/api/social/slots/spin", { bet: 10, n: 0 })));
    assert.deepEqual(racing.map((r) => r.status).sort(), [200, 409, 409, 409, 409], racing.map((r) => r.text).join());
    const first = racing.find((r) => r.status === 200)!.json.game;
    assert.equal(first.credits, settle(START, 10, payout(lineOf(first.stops))));
    assert.equal(first.win, 10 * payout(lineOf(first.stops)));
    await sql.query("UPDATE slot_games SET credits = 20 WHERE id = $1", [game.id]);
    assert.equal((await amy("POST", "/api/social/slots/spin", { bet: 25, n: 1 })).status, 400, "a bet past the credits");
    await sql.query("UPDATE slot_games SET credits = $2 WHERE id = $1", [game.id, first.credits]);

    // The balance is the same on the next visit: nothing ends it but running out.
    let current = first;
    const played = [{ bet: 10, stops: first.stops }];
    for (let i = 0; i < 6 && !current.over; i++) {
      const r = await amy("POST", "/api/social/slots/spin", { bet: 5, n: current.spins });
      assert.equal(r.status, 200, r.text);
      current = r.json.game;
      played.push({ bet: 5, stops: current.stops });
    }
    if (!current.over) {
      const later = (await amy("GET", "/api/social/slots")).json.game;
      assert.deepEqual([later.id, later.credits, later.spins], [game.id, current.credits, current.spins], "kept as it was");
      // Run it dry: a losing spin at 5 credits ends it.
      const dry = seedPaying((t) => t === 0);
      const n = current.spins;
      await sql.query("UPDATE slot_games SET seed = $2, commit = $3, credits = 5, spins = 0 WHERE id = $1", [game.id, dry.seed, dry.commit]);
      const lost = await amy("POST", "/api/social/slots/spin", { bet: 5, n: 0 });
      assert.deepEqual([lost.json.game.credits, lost.json.game.over], [0, true]);
      assert.equal(commitOf(lost.json.game.secret), dry.commit, "the secret comes out once the game is over");
      assert.deepEqual(drawStops(lost.json.game.secret, 0), lost.json.game.stops);
      assert.ok(n > 0);
    } else {
      // It ran dry on its own: every spin replays from the secret it reveals.
      assert.equal(commitOf(current.secret), game.commit);
      let credits = START;
      played.forEach((spin, n) => {
        assert.deepEqual(drawStops(current.secret, n), spin.stops, `spin ${n}`);
        credits = settle(credits, spin.bet, payout(lineOf(spin.stops)));
      });
      assert.equal(current.credits, credits);
    }
    assert.equal((await amy("POST", "/api/social/slots/spin", { bet: 5, n: 1 })).status, 409, "a lost game plays no more");
    // One fresh start a day.
    const tomorrow = await amy("POST", "/api/social/slots/new", {});
    assert.equal(tomorrow.status, 429, tomorrow.text);

    // Your best is the highest balance, written as a spin reaches it.
    const bobGame = (await bob("POST", "/api/social/slots/new", {})).json.game;
    const lucky = seedPaying((t) => t >= 4);
    await sql.query("UPDATE slot_games SET seed = $2, commit = $3, credits = 990 WHERE id = $1", [bobGame.id, lucky.seed, lucky.commit]);
    const big = await bob("POST", "/api/social/slots/spin", { bet: 25, n: 0 });
    assert.equal(big.status, 200, big.text);
    assert.ok(big.json.game.credits > 1000 && !big.json.game.over, "past 1,000 and still playing");
    assert.equal(big.json.game.peak, big.json.game.credits);
    assert.equal((await bob("GET", "/api/social/slots")).json.best, big.json.game.credits);

    // Spending: a status for 1,000 credits, for yourself or as a gift.
    await sql.query("UPDATE slot_games SET credits = 2500 WHERE id = $1", [bobGame.id]);
    for (const status of ["toString", "kiwi", "", null, ["mango"]]) {
      assert.equal((await bob("POST", "/api/social/slots/buy", { status })).status, 400, JSON.stringify(status));
    }
    assert.equal((await bob("POST", "/api/social/slots/buy", { status: "mango" }, { Origin: "https://evil.example" })).status, 403);
    assert.equal((await bob("POST", "/api/social/shop/wear", { status: "mango" })).status, 403, "not yet");
    const mine = await bob("POST", "/api/social/slots/buy", { status: "mango" });
    assert.equal(mine.status, 200, mine.text);
    assert.deepEqual([mine.json.game.credits, mine.json.statuses, mine.json.gift], [1500, ["mango"], false]);
    assert.equal((await bob("POST", "/api/social/slots/buy", { status: "mango" })).status, 409, "had already");
    assert.equal((await bob("POST", "/api/social/slots/buy", { status: "mango", for: "bob" })).status, 409, "for oneself is for oneself");
    assert.equal((await bob("POST", "/api/social/shop/wear", { status: "mango" })).status, 200, "worn");
    assert.equal((await bob("POST", "/api/social/shop/wear", { status: "lime" })).status, 403, "only what was bought");
    assert.deepEqual((await bob("GET", "/api/social/shop")).json.items, ["st:mango"]);
    // A gift: not to no one, nor to a bad name; it costs the same, and the other person unlocks it.
    assert.equal((await bob("POST", "/api/social/slots/buy", { status: "lime", for: "zed" })).status, 404);
    assert.equal((await bob("POST", "/api/social/slots/buy", { status: "lime", for: "a b" })).status, 400);
    assert.equal((await bob("GET", "/api/social/slots")).json.game.credits, 1500, "refusals cost nothing");
    // Two buys at once with credits for one: one is bought, one refused.
    const both = await Promise.all([
      bob("POST", "/api/social/slots/buy", { status: "lime", for: "cat" }),
      bob("POST", "/api/social/slots/buy", { status: "grape", for: "cat" }),
    ]);
    assert.deepEqual(both.map((r) => r.status).sort(), [200, 400], both.map((r) => r.text).join());
    assert.equal((await bob("GET", "/api/social/slots")).json.game.credits, 500);
    const gift = (await cat("GET", "/api/social/shop")).json.prizes;
    assert.equal(gift.length, 1);
    assert.equal(gift[0].givenBy, "bob");
    const fruit = gift[0].item.slice(3);
    assert.ok(["lime", "grape"].includes(fruit));
    // Only cat can unlock it, once; then it is cat's to wear.
    assert.equal((await bob("POST", `/api/social/shop/prize/${gift[0].id}/unlock`, {})).status, 404);
    assert.equal((await cat("POST", "/api/social/shop/wear", { status: fruit })).status, 403);
    const unlocks = await Promise.all([1, 2, 3].map(() => cat("POST", `/api/social/shop/prize/${gift[0].id}/unlock`, {})));
    assert.deepEqual(unlocks.map((r) => r.status).sort(), [200, 404, 404]);
    assert.equal((await cat("POST", "/api/social/shop/wear", { status: fruit })).status, 200);
    assert.deepEqual((await cat("GET", "/api/social/shop")).json.owned, [], "one status, not the pack");
    // Nobody is given what they have.
    await sql.query("UPDATE slot_games SET credits = 1000 WHERE id = $1", [bobGame.id]);
    assert.equal((await bob("POST", "/api/social/slots/buy", { status: fruit, for: "cat" })).status, 409);
    // Spending a balance down past the smallest bet ends it, as losing does.
    const last = await bob("POST", "/api/social/slots/buy", { status: "peach" });
    assert.deepEqual([last.json.game.credits, last.json.game.over], [0, true]);
    assert.equal((await bob("POST", "/api/social/slots/buy", { status: "apple" })).status, 409, "nothing left to spend");

    // A prize from before, for the whole pack, still unlocks the whole pack.
    await sql.query(`INSERT INTO slot_prizes (id, game, pack, won_by, holder, won_at) VALUES ('oldprize','g-old','fruit','amy','amy',1)`);
    assert.equal((await amy("POST", "/api/social/shop/prize/oldprize/unlock", {})).status, 200);
    assert.deepEqual((await amy("GET", "/api/social/shop")).json.owned, ["fruit"]);
    assert.equal((await amy("GET", "/api/social/slots")).json.statuses.length, 10);
  } finally {
    await close();
  }
});

/**
 * A snake played by a simple bot, as a page would play it, steering for the
 * apple and away from its body. Gives the syncs a page would send, each with
 * the time it would be sent, until the snake dies or `limit` steps pass.
 */
function botSnake(seed: string, start: number, limit = 4000) {
  const rand = seeded(seed);
  const s: SnakeState = fresh();
  lay(s, "up", rand);
  s.state = "play";
  const syncs: { at: number; body: Record<string, unknown> }[] = [{ at: start, body: { d: "u", k: 0, t: "" } }];
  let now = start;
  let log = "";
  let lastSync = start;
  let steps = 0;
  const occupied = (x: number, y: number) => s.snake.slice(0, -1).some((c) => c.x === x && c.y === y);
  while (s.state === "play" && steps < limit) {
    const options = (Object.keys(DIRS) as Dir[]).filter((d) => d === s.dir || d !== BACK[s.dir]);
    const head = s.snake[0];
    const at = (d: Dir) => ({ x: (head.x + DIRS[d][0] + COLS) % COLS, y: (head.y + DIRS[d][1] + ROWS) % ROWS });
    const safe = options.filter((d) => !occupied(at(d).x, at(d).y));
    const dist = (d: Dir) => (s.apple ? Math.abs(at(d).x - s.apple.x) + Math.abs(at(d).y - s.apple.y) : 0);
    const pick = (safe.length ? safe : options).sort((a, b) => dist(a) - dist(b))[0];
    if (pick !== s.dir) {
      log += `${steps}${LETTER[pick]}`;
      s.dir = pick;
    }
    now += stepMsAt(s.snake.length);
    advance(s, rand);
    steps++;
    if (now - lastSync >= 2000) {
      syncs.push({ at: now, body: { k: steps, t: log, s: s.score } });
      log = "";
      lastSync = now;
    }
  }
  return { syncs, end: { at: now + 50, body: { k: steps, t: log, s: s.score } }, score: s.score, over: (s.state as string) === "over" };
}

test("a Snake or Pinball game counts only when synced throughout: replayed, never faster than real time, never out of order", () => {
  resetSessions();
  const t0 = 1_000_000;
  // A real game, synced as a page syncs it, replays to the same score.
  let session = startSession("amy", "snake", t0);
  const game = botSnake(session.apples, t0 + 10);
  assert.ok(game.over && game.score >= 50, `the bot should eat a few apples (${game.score})`);
  for (const sync of game.syncs) syncSession("amy", "snake", { id: session.id, ...sync.body }, sync.at);
  assert.equal(endSession("amy", "snake", { id: session.id, ...game.end.body }, game.end.at), game.score);
  assert.equal(openSessions(), 0, "a game's session goes with it");

  /** Play `game` into a new session, then hand the last sync to `last`, as tampered. */
  function tamper(last: (body: Record<string, unknown>) => Record<string, unknown>, at = (t: number) => t, end = true) {
    const s = startSession("amy", "snake", t0);
    const g = botSnake(s.apples, t0 + 10);
    for (const sync of end ? g.syncs : g.syncs.slice(0, -1)) syncSession("amy", "snake", { id: s.id, ...sync.body }, sync.at);
    const final = g.syncs.length > 1 ? g.syncs[g.syncs.length - 1] : g.end;
    const run = () =>
      end
        ? endSession("amy", "snake", { id: s.id, ...last(g.end.body) }, at(g.end.at))
        : syncSession("amy", "snake", { id: s.id, ...last(final.body) }, at(final.at));
    return { run, s, g };
  }
  // A forged score, a death that never happened, a reversal, turns out of order, garbage.
  assert.throws(tamper((b) => ({ ...b, s: (b.s as number) + 10 })).run, /isn’t the game’s/);
  assert.throws(tamper((b) => ({ ...b, k: (b.k as number) - 1 })).run, /hasn’t ended|ended earlier|make no sense/);
  assert.throws(tamper((b) => ({ ...b, k: (b.k as number) + 5 })).run, /already ended|faster/);
  assert.throws(tamper((b) => ({ ...b, t: `${b.t}${(b.k as number) - 1}x` })).run, /make no sense/);
  assert.throws(tamper((b) => ({ ...b, t: "5u3l" }), (t) => t, false).run, /make no sense|turned back|went backwards/);
  assert.throws(tamper((b) => ({ ...b, k: -1 }), (t) => t, false).run, /backwards/);
  assert.throws(tamper((b) => ({ ...b, k: "9" }), (t) => t, false).run, /backwards/);
  // Faster than snakes move: every step played in a fraction of the time.
  const fast = startSession("amy", "snake", t0);
  const g = botSnake(fast.apples, t0);
  syncSession("amy", "snake", { id: fast.id, d: "u", k: 0, t: "" }, t0);
  assert.throws(() => endSession("amy", "snake", { id: fast.id, ...g.end.body, t: g.syncs.map((x) => x.body.t ?? "").join("") + g.end.body.t }, t0 + 3000), /faster than snakes/);
  // A missed sync: the game no longer counts, whatever comes after.
  const gap = startSession("amy", "snake", t0);
  syncSession("amy", "snake", { id: gap.id, d: "u", k: 0, t: "" }, t0);
  assert.throws(() => syncSession("amy", "snake", { id: gap.id, k: 0, t: "" }, t0 + GAP_MS + 1), /missed/);
  assert.throws(() => syncSession("amy", "snake", { id: gap.id, k: 0, t: "" }, t0 + GAP_MS + 2), /isn’t synced/, "gone for good");
  // Paused, it may wait; but steps can't be taken while paused, so time paused buys nothing.
  const pause = startSession("amy", "snake", t0);
  syncSession("amy", "snake", { id: pause.id, d: "u", k: 0, t: "", p: 1 }, t0);
  syncSession("amy", "snake", { id: pause.id, k: 0, t: "" }, t0 + PAUSE_MS - 1);
  assert.throws(() => syncSession("amy", "snake", { id: pause.id, k: 40, t: "" }, t0 + PAUSE_MS + 500), /faster than snakes/);
  // A session is its account's alone, and a new one ends the old.
  const one = startSession("amy", "snake", t0);
  assert.throws(() => syncSession("bob", "snake", { id: one.id, d: "u", k: 0 }, t0), /isn’t synced/);
  assert.throws(() => syncSession("amy", "pinball", { id: one.id, s: 0 }, t0), /isn’t synced/, "nor another game's");
  startSession("amy", "snake", t0);
  assert.throws(() => syncSession("amy", "snake", { id: one.id, d: "u", k: 0 }, t0), /isn’t synced/);
  assert.throws(() => syncSession("amy", "snake", { id: "made-up", d: "u", k: 0 }, t0), /isn’t synced/);

  // Pinball: only up, by tens, and no faster than the table pays.
  const pin = (scores: [number, number][]) => {
    const p = startSession("bob", "pinball", t0);
    for (const [at, score] of scores) syncSession("bob", "pinball", { id: p.id, s: score }, t0 + at);
    return p;
  };
  const ok = pin([[0, 0], [2000, 15_000], [4000, 2_500_000], [6000, 2_600_000]]);
  assert.equal(endSession("bob", "pinball", { id: ok.id, s: 2_700_000 }, t0 + 8000), 2_700_000);
  for (const bad of [[[0, 0], [2000, 15_005]], [[0, 0], [2000, 500], [4000, 400]], [[0, 0], [2000, "100"]], [[0, 0], [2000, -10]], [[0, 0], [2000, 3e9]]]) {
    assert.throws(() => pin(bad as [number, number][]), /not a pinball score/, JSON.stringify(bad));
  }
  assert.throws(() => pin([[0, 0], [2000, PINBALL_BURST + 10_000_000]]), /faster than the table/);
  // Jackpot after jackpot is still more than the table pays over a game.
  const flood: [number, number][] = [[0, 0]];
  for (let i = 1; i <= 10; i++) flood.push([i * 2000, i * 55_000_000]);
  assert.throws(() => pin(flood), /faster than the table/);
  // Memory: sessions that went quiet are swept.
  resetSessions();
  for (let i = 0; i < 50; i++) startSession(`p${i}`, "pinball", t0);
  startSession("late", "pinball", t0 + 31 * 60_000);
  assert.equal(openSessions(), 1, "the quiet ones are gone");
  resetSessions();
});

test("a place in a board's top ten, when a game ends, unlocks that place's badge and every commoner one, for good", async () => {
  assert.deepEqual(badgesForRank("snake", 1), ["bd:sn1", "bd:sn2", "bd:sn3", "bd:sn4", "bd:sn5"]);
  assert.deepEqual(badgesForRank("snake", 3), ["bd:sn3", "bd:sn4", "bd:sn5"]);
  assert.deepEqual(badgesForRank("pinball", 6), ["bd:pb4", "bd:pb5"]);
  assert.deepEqual(badgesForRank("pinball", 10), ["bd:pb5"]);
  assert.deepEqual(badgesForRank("pinball", 11), []);
  assert.deepEqual(badgeFor("sn1", ["checks", "custom"], 1, ["bd:sn2"]), null, "a pack is no place on a board");
  assert.equal(badgeFor("sn2", [], 0, ["bd:sn2"]), "sn2");

  const { sql, join, close } = await gameServer();
  try {
    // Twelve players, each a pinball game in sync. Their places decide their badges.
    const players: Record<string, Awaited<ReturnType<typeof join>>> = {};
    for (let i = 1; i <= 12; i++) players[`pl${i}`] = await join(`pl${i}`);
    async function play(name: string, score: number) {
      const call = players[name];
      const { id } = (await call("POST", "/api/social/pinball/start")).json;
      assert.equal((await call("POST", "/api/social/pinball/sync", { id, s: 0 })).status, 200);
      const end = await call("POST", "/api/social/pinball/end", { id, s: score });
      assert.equal(end.status, 200, end.text);
      return end.json;
    }
    // Scores from before the boards were synced are gone, once: the step is recorded.
    assert.deepEqual((await sql.query("SELECT id FROM schema_steps WHERE id = 'boards-synced'")).rows.length, 1);
    for (let i = 1; i <= 12; i++) {
      const r = await play(`pl${i}`, i * 1000);
      assert.equal(r.rank, 1, "each beats the last");
    }
    // The first to play is twelfth now: off the board's top ten, but what it won stays.
    const items = async (name: string) => (await sql.query("SELECT item FROM unlocks WHERE name = $1 ORDER BY item", [name])).rows.map((r) => r.item);
    assert.deepEqual(await items("pl1"), ["bd:pb1", "bd:pb2", "bd:pb3", "bd:pb4", "bd:pb5"]);
    // A game that ends lower than one's best changes nothing on the board, and ranks by the best.
    const worse = await play("pl5", 10);
    assert.deepEqual([worse.best, worse.rank, worse.unlocked], [5000, 8, []]);
    // A newcomer placing third gets the third's badge and those after it, nothing rarer.
    const newcomer = await join("neo");
    players.neo = newcomer;
    const third = await play("neo", 10_500);
    assert.deepEqual([third.rank, third.unlocked], [3, ["bd:pb3", "bd:pb4", "bd:pb5"]]);
    // Climbing to first later unlocks the rarer ones.
    const top = await play("neo", 50_000);
    assert.deepEqual([top.rank, top.unlocked], [1, ["bd:pb1", "bd:pb2"]]);
    // Off the top ten: nothing.
    const low = await join("low");
    players.low = low;
    assert.deepEqual((await play("low", 20)).unlocked, []);
    // Wearing: only what was won.
    assert.equal((await low("POST", "/api/social/shop/wear", { badge: "pb5" })).status, 403);
    assert.equal((await newcomer("POST", "/api/social/shop/wear", { badge: "pb1" })).status, 200);
    assert.equal((await newcomer("GET", "/api/social/u/neo")).json.user.mark, "pb1 ");
    // The games draw themselves in the badge worn: the board says which, to the one wearing it.
    assert.equal((await newcomer("GET", "/api/social/pinball")).json.badge, "pb1");
    assert.equal((await newcomer("GET", "/api/social/snake")).json.badge, "pb1", "a mushroom on the snake page draws no snake");
    assert.equal((await low("GET", "/api/social/pinball")).json.badge, "");
    assert.deepEqual((await newcomer("GET", "/api/social/shop")).json.items, ["bd:pb1", "bd:pb2", "bd:pb3", "bd:pb4", "bd:pb5"]);
    // Over HTTP, a snake session hands the page its apple seed (guard.ts scrubs any `seed`, so it is `apples`).
    const opened = (await low("POST", "/api/social/snake/start")).json;
    assert.match(opened.apples, /^[0-9a-f]{32}$/, JSON.stringify(opened));
    // A snake game that never ended counts for nothing.
    const { id } = opened;
    await low("POST", "/api/social/snake/sync", { id, d: "u", k: 0, t: "" });
    const early = await low("POST", "/api/social/snake/end", { id, k: 0, t: "", s: 0 });
    assert.equal(early.status, 409, early.text);
    assert.equal((await low("GET", "/api/social/snake")).json.best, 0);
  } finally {
    await close();
  }
});

test("a $ticker is called out once, at its price when posted, and never an amount or part of a word", () => {
  const SOL = "So11111111111111111111111111111111111111112";
  const listed: Record<string, TokenQuote> = {
    SOL: { mint: SOL, symbol: "SOL", name: "Wrapped SOL", price: 150.25 },
    // Another ticker for the same mint, as an alias puts it there.
    WSOL: { mint: SOL, symbol: "SOL", name: "Wrapped SOL", price: 150.25 },
    BONK: { mint: "DezXAZ8z7PnrnRJjz3wXBoRgixCa6xjnB7YaB1pPB263", symbol: "Bonk", name: "Bonk", price: 0.00002113 },
    GO: { mint: "GoGoGoGoGoGoGoGoGoGoGoGoGoGoGoGoGoGoGoGoGo11", symbol: "GO", name: "Go", price: 2 },
    WIF: { mint: "EKpQGSJtjMFqKZ9KQanSqYXRcF8fBopzLHYxdM65zcjm", symbol: "WIF", name: "dogwifhat", price: 1.5 },
    FREE: { mint: "FreeFreeFreeFreeFreeFreeFreeFreeFreeFree1111", symbol: "FREE", name: "No price", price: 0 },
  };
  const asked: string[] = [];
  // What the store's lookupToken does with it: a `$` query, matched case-blind.
  const quote = (q: string) => {
    asked.push(q);
    assert.ok(q.startsWith("$"), "asked as an explicit ticker, so stopwords like $GO get through");
    return listed[q.slice(1).toUpperCase()] ?? null;
  };
  const symbols = (text: string) => calloutsIn(text, quote).map((c) => c.symbol);

  assert.deepEqual(calloutsIn("$SOL to the moon", quote), [{ mint: SOL, symbol: "SOL", price: 150.25, tickers: ["SOL"] }]);
  assert.deepEqual(symbols("$sol, $SOL's run, and $WSOL too."), ["SOL"], "one card a mint, however it is named");
  assert.deepEqual(calloutsIn("$sol, $SOL's run, and $WSOL too.", quote)[0].tickers, ["SOL", "WSOL"], "each ticker that came to it, once");
  assert.deepEqual(symbols("$5 or $100k, US$20, a$SOL, $$SOL, $S"), [], "amounts, words, $$ and one letter are text");
  assert.deepEqual(symbols("$NOPE $FREE $BONK"), ["Bonk"], "unknown or unpriced is left as text");
  assert.equal(MAX_CALLOUTS, 3);
  assert.deepEqual(symbols("$GO $BONK $WIF $SOL"), ["GO", "Bonk", "WIF"], "the first three, in the order named");
  asked.length = 0;
  calloutsIn("$GO $BONK $WIF $SOL $NOPE", quote);
  assert.equal(asked.length, 3, "nothing past the third is looked up");
  assert.deepEqual(symbols("$ABCDEFGHIJKLM"), [], "longer than a ticker is not one");

  // A draft's preview: the same cards, and which tickers went where, for the composer to colour.
  const draft = resolveTickers(["go", "NOPE", "Bonk", "WIF", "GO", "SOL"], quote);
  assert.deepEqual(draft.calls.map((c) => c.symbol), ["GO", "Bonk", "WIF"]);
  assert.deepEqual(draft.named, { GO: listed.GO.mint, BONK: listed.BONK.mint, WIF: listed.WIF.mint }, "not $NOPE, and nothing past the third card");
  assert.ok(isTicker("SOL") && isTicker("a1") && !isTicker("1A") && !isTicker("S") && !isTicker("SOL,") && !isTicker("ABCDEFGHIJKLM"));
});

test("a called-out ticker rides its post to the timeline, the post page, a profile and a re-post", async () => {
  await useTestDatabase();
  await ensureSchema();
  await resetSocial();
  const app = express();
  app.set("trust proxy", true);
  app.use("/api/social", socialRouter);
  app.use(apiRouter);
  const server: Server = await new Promise((resolve) => {
    const listening = createServer(app);
    listening.listen(0, "127.0.0.1", () => resolve(listening));
  });
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("no port");
  const base = `http://127.0.0.1:${address.port}`;

  async function join(name: string) {
    let jar = "";
    const call = async (method: string, urlPath: string, body?: Record<string, unknown>) => {
      const headers: Record<string, string> = { Origin: base, Accept: "application/json", "X-Forwarded-For": `10.3.0.${++ip % 250}` };
      if (jar) headers.Cookie = jar;
      if (body) headers["Content-Type"] = "application/json";
      const res = await fetch(base + urlPath, { method, headers, body: body && JSON.stringify(body) });
      for (const cookie of res.headers.getSetCookie?.() ?? []) jar = cookie.split(";")[0];
      const text = await res.text();
      let json: Record<string, any> | null = null;
      try {
        json = JSON.parse(text);
      } catch {
        json = null;
      }
      return { status: res.status, json, text };
    };
    const joined = await call("POST", "/api/social/register", { username: name, password: "password1", terms: true });
    assert.equal(joined.status, 200, joined.text);
    await addPasskey(call, joined.json?.passkeySetup, base);
    return call;
  }

  try {
    const amy = await join("amy");
    const bob = await join("bob");
    // A sub-cent price keeps every digit through jsonb and back.
    const coins = [
      { mint: "So11111111111111111111111111111111111111112", symbol: "SOL", price: 150.25, tickers: ["SOL"] },
      { mint: "DezXAZ8z7PnrnRJjz3wXBoRgixCa6xjnB7YaB1pPB263", symbol: "Bonk", price: 0.00002113, tickers: ["BONK"] },
    ];
    const made = await createPost("amy", "$SOL and $BONK", Date.now() - 1000, [], null, coins);
    assert.ok(!("wait" in made));
    assert.deepEqual(made.coins, coins);
    // With no index to look in (tests start none), a ticker is only text.
    const plain = await bob("POST", "/api/social/post", { text: "$SOL soon" });
    assert.equal(plain.status, 200, plain.text);
    assert.deepEqual(plain.json?.post.coins, []);

    const feed = await bob("GET", "/api/social/timeline");
    const byText = (posts: { text: string; repost: string | null; coins: unknown }[], text: string) =>
      posts.filter((p) => p.text === text && !p.repost);
    assert.deepEqual(byText(feed.json?.posts, "$SOL and $BONK")[0]?.coins, coins);
    assert.deepEqual(byText(feed.json?.posts, "$SOL soon")[0]?.coins, []);
    assert.deepEqual((await bob("POST", "/api/social/open", { post: made.id })).json?.post.coins, coins);
    assert.deepEqual((await bob("GET", "/api/social/u/amy")).json?.user.posts[0].coins, coins);

    // A re-post shows the original's tickers, at the original's prices.
    assert.equal((await bob("POST", "/api/social/repost", { post: made.id })).status, 200);
    const after = await amy("GET", "/api/social/timeline");
    const shared = (after.json?.posts as { repost: string | null; coins: unknown }[]).find((p) => p.repost === made.id);
    assert.deepEqual(shared?.coins, coins);

    // The price now is asked for separately, by mint, from memory.
    assert.equal((await amy("GET", "/api/quotes")).status, 400);
    assert.equal((await amy("GET", "/api/quotes?m=not-a-mint")).status, 400);
    assert.equal((await amy("GET", `/api/quotes?m=${Array(61).fill(coins[0].mint).join(",")}`)).status, 400);
    const quotes = await amy("GET", `/api/quotes?m=${coins.map((c) => c.mint).join(",")}`);
    assert.equal(quotes.status, 200, quotes.text);
    assert.deepEqual(quotes.json, { tokens: [] }, "nothing indexed, so no card");

    // A draft sends its tickers, never its words.
    assert.equal((await amy("GET", "/api/callouts")).status, 400);
    assert.equal((await amy("GET", "/api/callouts?t=I%20love%20SOL")).status, 400);
    assert.equal((await amy("GET", `/api/callouts?t=${Array(21).fill("SOL").join(",")}`)).status, 400);
    const draft = await amy("GET", "/api/callouts?t=SOL,BONK");
    assert.equal(draft.status, 200, draft.text);
    assert.deepEqual(draft.json, { tokens: [], named: {} }, "nothing indexed, so nothing blue");
  } finally {
    await new Promise<void>((resolve, reject) => server.close((err) => (err ? reject(err) : resolve())));
  }
});

test("the login page goes on only to a page on this site, and signed out the home rows go by it", () => {
  assert.equal(nextPath("/wallet"), "/wallet");
  assert.equal(nextPath("/social/u/ada?x=1&y=2"), "/social/u/ada?x=1&y=2");
  for (const away of ["//evil.com", "/\\evil.com", "https://evil.com", "evil.com", "/wal let", "/login", "/register?next=/wallet", "", undefined, ["/wallet"]]) {
    assert.equal(nextPath(away), "/", JSON.stringify(away));
  }
  assert.equal(authPath("/login", "/wallet"), "/login?next=/wallet");
  assert.equal(authPath("/register", "/"), "/register");
  assert.equal(authPath("/login", "/social?a=1&b=2"), "/login?next=/social%3Fa%3D1%26b%3D2");
  assert.equal(authPath("/login", "/social", true), "/login?next=/social&add=1");
  assert.equal(authPath("/login", "/", true), "/login?add=1");

  const shell =
    '<nav id="hm-nv" aria-label="Go to"><a href="/wallet" data-to="/wallet">Wallet</a><a href="/social" data-to="/social">Social</a><a href="/pinball">Pinball</a></nav>' +
    '<nav id="ac" aria-label="Account"><a class="ac-w ac-in" href="/wallet">Log in</a></nav>';
  assert.equal(homeNav(shell, true), shell);
  const out = homeNav(shell, false);
  assert.ok(out.includes('<a href="/wallet" data-to="/wallet">Wallet</a><a href="/login?next=/social" data-to="/social">Social</a>'), "the wallet is anyone's; Social goes by login");
  assert.ok(out.includes('<a href="/pinball">Pinball</a>'), "pinball needs no account");
  assert.ok(out.includes('class="ac-w ac-in" href="/wallet"'), "only the home rows");

  const page =
    '<title>Log in</title><body class="au" data-m="login"><p class="au-to" id="au-to"></p>' +
    '<a href="/register" id="au-tr">Create account</a><a href="/login" id="au-tl">Log in</a>';
  const reg = renderAuth(page, "register", "/social?a=1&b=2");
  assert.ok(reg.includes('<body class="au" data-m="register">'));
  assert.ok(reg.includes("<title>Create account</title>"));
  assert.ok(reg.includes(">to continue to Social</p>"));
  assert.ok(reg.includes('href="/register?next=/social%3Fa%3D1%26b%3D2" id="au-tr"'));
  assert.ok(renderAuth(page, "login", "/").includes('<p class="au-to" id="au-to"></p><a href="/register" id="au-tr">'), "nowhere to name, no ?next=");
  assert.throws(() => renderAuth(page.replace(' id="au-tl"', ""), "login", "/"), /au-tl/);
});

test("a Social page paints in the frame its script leaves it in", () => {
  assert.deepEqual(socialFrame("/social"), { cls: "tl", side: true });
  assert.deepEqual(socialFrame("/social/"), { cls: "tl", side: true });
  assert.deepEqual(socialFrame("/social/p/AbC_12-x"), { cls: "tl detail", side: true });
  assert.deepEqual(socialFrame("/social/u/ludwig"), { cls: "profile", side: true });
  assert.deepEqual(socialFrame("/social/c/ludwig"), { cls: "chat", side: true });
  assert.deepEqual(socialFrame("/social/ads/new"), { cls: "ads", side: false });
  assert.deepEqual(socialFrame("/social/friends"), { cls: "", side: false });
  assert.deepEqual(socialFrame("/social/nope"), { cls: "", side: true });

  const doc = '<body class="res soc" data-x="1"><div id="mn"><div id="m"></div><aside id="sd"><div class="pn" id="side"></div></aside></div>';
  assert.ok(frameSocial(doc, "/social").startsWith('<body class="res soc tl" data-x="1"><div id="mn"><div id="m"></div><aside id="sd">'));
  const friends = frameSocial(doc, "/social/notifications");
  assert.ok(friends.includes('<body class="res soc" data-x="1"><div id="mn" class="solo">'));
  assert.ok(friends.includes('<aside id="sd" hidden>'));
  assert.equal(frameSocial(doc, "/social/nope"), doc);
  assert.throws(() => frameSocial(doc.replace('<aside id="sd">', "<aside>"), "/social/edit"), /sd/);
});

test("Shotgun: the wheel's prizes, its prices, and what the waves can pay", () => {
  assert.equal(SEGMENTS.length, 12);
  assert.equal(SEGMENTS.filter((p) => p.kind === "gun").length, 3, "a gun one spin in four");
  assert.deepEqual([0, 1, 2, 3, 4].map(spinPrice), [0, 20, 40, 80, 160]);
  const bank = { credits: 10, kit: emptyKit() };
  assert.deepEqual(applyPrize(bank, { kind: "credits", n: 40 }), { credits: 50, kit: emptyKit() });
  const armed = applyPrize(bank, { kind: "gun", gun: "smg" });
  assert.deepEqual(armed.kit, { gun: "smg", ammo: WHEEL_AMMO.smg, mult: 1 });
  assert.equal(applyPrize(armed, { kind: "gun", gun: "smg" }).kit.ammo, WHEEL_AMMO.smg * 2, "the same gun again: more ammo");
  assert.deepEqual(applyPrize(armed, { kind: "gun", gun: "rifle" }).kit, { gun: "rifle", ammo: WHEEL_AMMO.rifle, mult: 1 });
  assert.equal(applyPrize(applyPrize(bank, { kind: "mult", x: 1.5 }), { kind: "mult", x: 3 }).kit.mult, 4.5);
  // Waves 1 and 2 have no blue zombies; from 3, every one could be.
  assert.equal(maxEarned(1), waveSize(1) + 1);
  assert.equal(maxEarned(3), waveSize(1) + 1 + waveSize(2) + 2 + waveSize(3) * 3 + 3);
  assert.equal(reachMs(0), 0);
  assert.ok(reachMs(2) > 5000 && reachMs(3) > reachMs(2));
});

test("Shotgun: a synced game's credits are held to its waves, and banked at the kit's multiplier", () => {
  resetSessions();
  const t0 = 1_000_000;
  const s = startSession("amy", "shotgun", t0);
  setMult(s.id, 2);
  syncSession("amy", "shotgun", { id: s.id, w: 0, e: 0 }, t0);
  syncSession("amy", "shotgun", { id: s.id, w: 1, e: 5 }, t0 + 2000);
  // More than wave 1 can pay.
  assert.throws(() => syncSession("amy", "shotgun", { id: s.id, w: 1, e: maxEarned(1) + 1 }, t0 + 4000), /pay that much/);
  const g = startSession("amy", "shotgun", t0);
  syncSession("amy", "shotgun", { id: g.id, w: 0, e: 0 }, t0);
  // Wave 5 a few seconds in: sooner than its zombies can arrive.
  assert.throws(() => syncSession("amy", "shotgun", { id: g.id, w: 5, e: 10 }, t0 + 3000), /sooner/);
  /** A game synced every two seconds, as the page does, each wave as soon as it can come, paying all it can. */
  function play(id: string, waves: number): number {
    syncSession("amy", "shotgun", { id, w: 0, e: 0 }, t0);
    let at = t0;
    for (let w = 1; w <= waves; w++) {
      while (at < t0 + reachMs(w)) {
        at += 2000;
        syncSession("amy", "shotgun", { id, w: w - 1, e: maxEarned(w - 1) }, at);
      }
      syncSession("amy", "shotgun", { id, w, e: maxEarned(w - 1) }, at);
    }
    return at;
  }
  const h = startSession("amy", "shotgun", t0);
  const at = play(h.id, 4);
  // Credits only go up.
  assert.throws(() => syncSession("amy", "shotgun", { id: h.id, w: 4, e: 1 }, at + 1000), /credits/);
  const k = startSession("amy", "shotgun", t0);
  setMult(k.id, 1.5);
  const end = play(k.id, 3);
  assert.deepEqual(endShotgun("amy", { id: k.id, w: 3, e: 41 }, end + 2000), { earned: 41, wave: 3, banked: 61 });
  assert.equal(openSessions(), 0);
});

test("Rally: every course closes on itself, and its coins, checkpoints and prices add up", () => {
  for (const { id } of COURSES) {
    const track = buildTrack(id);
    const gap = Math.hypot(track.p[0] - track.p[(track.n - 1) * 3], track.p[2] - track.p[(track.n - 1) * 3 + 2]);
    assert.ok(gap < 2, `${id}: the lap ends ${gap} m from its start`);
    assert.equal(coinsBefore(id, 1, CHECKPOINTS), coinCount(id));
    assert.equal(coinsBefore(id, 5, CHECKPOINTS * 5), coinCount(id) * 5, "the coins come back every lap");
    for (let k = 1; k <= CHECKPOINTS * 3; k++) assert.ok(coinsBefore(id, 3, k) >= coinsBefore(id, 3, k - 1));
    assert.ok(track.road.includes(0), `${id}: a jump has a gap`);
    if (id !== "country") {
      assert.ok(track.highways.length > 0 && track.tunnel.includes(1), `${id}: a highway between tunnels`);
      for (const h of track.highways) assert.ok(track.tunnel[h.a - 1] && track.tunnel[h.b], `${id}: the highway runs from a tunnel into a tunnel`);
    }
  }
  assert.ok(buildTrack("country").inLoop.includes(1), "there is a loop");
  assert.equal(priceOf("car:red"), null);
  assert.equal(priceOf(`car:${CARS[1].id}`), CARS[1].price);
  assert.equal(priceOf("bd:rl3"), 2500);
  assert.equal(priceOf("bd:sg1"), null);
  assert.equal(lapTime(64_371), "1:04.37");
  // The longer races pay more, finished; a race not finished keeps its coins.
  assert.deepEqual([earnedBy(40, true, 1), earnedBy(40, true, 3), earnedBy(40, true, 5), earnedBy(40, false, 5)], [65, 98, 130, 40]);
});

test("Rally: a synced race is held to its course and laps, and its time to the server's clock", () => {
  resetSessions();
  const t0 = 1_000_000;
  /** A race synced every two seconds, each checkpoint as soon as it can be reached, every coin taken. */
  function drive(id: string, upTo = CHECKPOINTS, course: CourseId = "country", laps: Laps = 1): number {
    syncSession("amy", "rally", { id, k: 0, c: 0, m: course, l: laps }, t0);
    let at = t0;
    for (let k = 1; k <= upTo; k++) {
      at = Math.max(at + 1, t0 + Math.ceil(rallyReachMs(course, k)));
      syncSession("amy", "rally", { id, k, c: coinsBefore(course, laps, k) }, at);
    }
    return at;
  }
  const s = startSession("amy", "rally", t0);
  syncSession("amy", "rally", { id: s.id, k: 0, c: 0 }, t0);
  // A checkpoint sooner than flat out.
  assert.throws(() => syncSession("amy", "rally", { id: s.id, k: 5, c: 0 }, t0 + 1000), /that fast/);
  const g = startSession("amy", "rally", t0);
  syncSession("amy", "rally", { id: g.id, k: 0, c: 0 }, t0);
  // Coins that lie past the next checkpoint.
  assert.throws(() => syncSession("amy", "rally", { id: g.id, k: 0, c: coinsBefore("country", 1, 0) + 1 }, t0 + 2000), /coins/);
  // No such course, nor laps; and a race can't change its course once started.
  assert.throws(() => syncSession("amy", "rally", { id: startSession("amy", "rally", t0).id, k: 0, c: 0, m: "moon" }, t0), /race/);
  assert.throws(() => syncSession("amy", "rally", { id: startSession("amy", "rally", t0).id, k: 0, c: 0, l: 2 }, t0), /race/);
  const m = startSession("amy", "rally", t0);
  syncSession("amy", "rally", { id: m.id, k: 0, c: 0, m: "desert", l: 3 }, t0);
  assert.throws(() => syncSession("amy", "rally", { id: m.id, k: 0, c: 0, m: "mountains" }, t0 + 2000), /race/);
  // Crashed before the line: its coins, no time.
  const c = startSession("amy", "rally", t0);
  const crashed = drive(c.id, 4);
  const four = coinsBefore("country", 1, 4);
  assert.deepEqual(endRally("amy", { id: c.id, k: 4, c: four }, crashed + 500), { coins: four, earned: four, ms: null, course: "country", laps: 1 });
  // Finished: a time that agrees with the server's clock counts, with the bonus.
  const f = startSession("amy", "rally", t0);
  const done = drive(f.id);
  const took = done + 1000 - t0;
  const all = coinCount("country");
  assert.deepEqual(endRally("amy", { id: f.id, k: CHECKPOINTS, c: all, t: took - 500 }, done + 1000), { coins: all, earned: all + FINISH_BONUS, ms: took - 500, course: "country", laps: 1 });
  // A time much faster than the race took is refused.
  const h = startSession("amy", "rally", t0);
  const done2 = drive(h.id);
  assert.throws(() => endRally("amy", { id: h.id, k: CHECKPOINTS, c: all, t: done2 - t0 - RALLY_LAG_MS - 2000 }, done2), /time/);
  // Three laps of the Mountains: past the first lap's line is not the finish; three laps is, paid half again.
  const three = startSession("amy", "rally", t0);
  const lapped = drive(three.id, CHECKPOINTS + 2, "mountains", 3);
  assert.equal(endRally("amy", { id: three.id, k: CHECKPOINTS + 2, c: coinsBefore("mountains", 3, CHECKPOINTS + 2) }, lapped + 500).ms, null);
  const whole = startSession("amy", "rally", t0);
  const end = drive(whole.id, CHECKPOINTS * 3, "mountains", 3);
  const coins = coinCount("mountains") * 3;
  const won = endRally("amy", { id: whole.id, k: CHECKPOINTS * 3, c: coins, t: end + 1000 - t0 }, end + 1000);
  assert.deepEqual(won, { coins, earned: earnedBy(coins, true, 3), ms: end + 1000 - t0, course: "mountains", laps: 3 });
  assert.equal(openSessions(), 0);
});

test("Rally over HTTP: a synced race banks its coins, puts its lap on the board, and buys a car and a badge", async () => {
  const { sql, join, close } = await gameServer();
  try {
    const amy = await join("amy");
    const first = await amy("GET", "/api/social/rally");
    assert.deepEqual([first.json.signed, first.json.best, first.json.bank, first.json.course, first.json.laps], [true, 0, { credits: 0, items: [] }, "country", 1]);
    assert.equal((await amy("GET", "/api/social/rally?c=moon&l=1")).status, 400);
    // Each course and lap count is its own board: a time put on one is not on another.
    await sql.query("INSERT INTO rally_races (name, course, laps, ms, at) VALUES ('amy', 'desert', 3, 400000, 1)");
    const desert = await amy("GET", "/api/social/rally?c=desert&l=3");
    assert.deepEqual([desert.json.best, desert.json.top], [400000, [{ name: "amy", ms: 400000 }]]);
    assert.deepEqual((await amy("GET", "/api/social/rally?c=desert&l=1")).json.top, []);
    // A race that stopped at the start: no time, nothing banked, and nothing on the board.
    const { id } = (await amy("POST", "/api/social/rally/start")).json;
    assert.equal((await amy("POST", "/api/social/rally/sync", { id, k: 0, c: 0 })).status, 200);
    const short = await amy("POST", "/api/social/rally/end", { id, k: 0, c: 0 });
    assert.equal(short.status, 200, short.text);
    assert.deepEqual([short.json.ms, short.json.rank, short.json.bank.credits], [null, null, 0]);
    // A finish claimed seconds into a race is refused.
    const g = (await amy("POST", "/api/social/rally/start")).json;
    await amy("POST", "/api/social/rally/sync", { id: g.id, k: 0, c: 0 });
    assert.equal((await amy("POST", "/api/social/rally/end", { id: g.id, k: CHECKPOINTS, c: 3, t: 60_000 })).status, 409);
    // The store: short of a car, refused; with the credits, bought once, a badge too, then worn.
    assert.equal((await amy("POST", "/api/social/rally/buy", { item: "car:sky" })).status, 400);
    assert.equal((await amy("POST", "/api/social/rally/buy", { item: "car:red" })).status, 400, "the free car isn't sold");
    await sql.query("INSERT INTO rally_banks (name, credits, at) VALUES ('amy', $1, 0) ON CONFLICT (name) DO UPDATE SET credits = $1", [2500 + 150 + 7]);
    const car = await amy("POST", "/api/social/rally/buy", { item: "car:sky" });
    assert.equal(car.status, 200, car.text);
    assert.deepEqual(car.json.bank, { credits: 2507, items: ["car:sky"] });
    assert.equal((await amy("POST", "/api/social/rally/buy", { item: "car:sky" })).status, 409, "had already");
    const badge = await amy("POST", "/api/social/rally/buy", { item: "bd:rl5" });
    assert.equal(badge.status, 200, badge.text);
    assert.equal(badge.json.bank.credits, 7);
    assert.equal((await amy("POST", "/api/social/shop/wear", { badge: "rl5" })).status, 200);
    assert.equal((await amy("GET", "/api/social/u/amy")).json.user.mark, "rl5 ");
    assert.equal((await amy("GET", "/api/social/shop")).json.rally, 7);
  } finally {
    await close();
  }
});

test("Shotgun over HTTP: the bank spins the wheel, banks a synced game, and buys a badge", async () => {
  const { sql, join, close } = await gameServer();
  try {
    const amy = await join("amy");
    assert.deepEqual((await amy("GET", "/api/social/shotgun")).json.bank, { credits: 0, most: 0, bestWave: 0, spins: 0, kit: emptyKit() });
    // The first spin is free; the next costs 20, which an empty bank can't pay unless the wheel paid it.
    const first = await amy("POST", "/api/social/shotgun/spin", { n: 0 });
    assert.equal(first.status, 200, first.text);
    assert.ok(first.json.segment >= 0 && first.json.segment < 12);
    assert.equal(first.json.bank.spins, 1);
    // The same spin sent again is not played twice.
    const again = await amy("POST", "/api/social/shotgun/spin", { n: 0 });
    assert.equal(again.status, 409);
    assert.equal(again.json.bank.spins, 1);
    // A game: the kit is spent on its first sync, and its credits banked at the end.
    await sql.query("UPDATE shotgun_banks SET mult = 2, gun = 'rifle', ammo = 60 WHERE name = 'amy'");
    const { id } = (await amy("POST", "/api/social/shotgun/start")).json;
    assert.equal((await amy("POST", "/api/social/shotgun/sync", { id, w: 0, e: 0 })).status, 200);
    const kit = (await amy("GET", "/api/social/shotgun")).json.bank;
    assert.deepEqual([kit.spins, kit.kit], [0, emptyKit()], "spent on the game, and the prices start over");
    // A forged game is refused, and banks nothing.
    const forged = await amy("POST", "/api/social/shotgun/end", { id, w: 1, e: 9000 });
    assert.equal(forged.status, 409, forged.text);
    const credits = (await amy("GET", "/api/social/shotgun")).json.bank.credits;
    // An honest one, ended at wave 0 with nothing earned, banks nothing either, but counts.
    const g = (await amy("POST", "/api/social/shotgun/start")).json;
    await amy("POST", "/api/social/shotgun/sync", { id: g.id, w: 0, e: 0 });
    const ended = await amy("POST", "/api/social/shotgun/end", { id: g.id, w: 0, e: 0 });
    assert.equal(ended.status, 200, ended.text);
    assert.equal(ended.json.bank.credits, credits);
    // Badges: short of 10,000, refused; with it, bought once, worn, and the bank paid down.
    assert.equal((await amy("POST", "/api/social/shotgun/buy", { badge: "sg3" })).status, 400);
    await sql.query("UPDATE shotgun_banks SET credits = $1 WHERE name = 'amy'", [BADGE_PRICE + 5]);
    assert.equal((await amy("POST", "/api/social/shop/wear", { badge: "sg3" })).status, 403, "not yet bought");
    const bought = await amy("POST", "/api/social/shotgun/buy", { badge: "sg3" });
    assert.equal(bought.status, 200, bought.text);
    assert.equal(bought.json.bank.credits, 5);
    assert.deepEqual(bought.json.items, ["bd:sg3"]);
    assert.equal((await amy("POST", "/api/social/shotgun/buy", { badge: "sg3" })).status, 409, "had already");
    assert.equal((await amy("POST", "/api/social/shotgun/buy", { badge: "sn1" })).status, 400, "not a Shotgun badge");
    assert.equal((await amy("POST", "/api/social/shop/wear", { badge: "sg3" })).status, 200);
    assert.equal((await amy("GET", "/api/social/u/amy")).json.user.mark, "sg3 ");
    assert.equal((await amy("GET", "/api/social/shop")).json.shotgun, 5);
  } finally {
    await close();
  }
});

test("a bio's addresses and @names are links, and the rest stays escaped", async () => {
  const { linkedBio } = await import("../pages");
  assert.equal(
    linkedBio("Copy at https://utopiango.com/cow. Ask @Mara <3"),
    'Copy at <a href="https://utopiango.com/cow" target="_blank" rel="noopener nofollow ugc" title="https://utopiango.com/cow">utopiango.com/cow</a>. Ask <a href="/social/u/mara">@mara</a> &lt;3',
  );
  assert.equal(linkedBio('www.x.io/"><script>'), '<a href="https://www.x.io/" target="_blank" rel="noopener nofollow ugc" title="https://www.x.io/">x.io</a>&quot;&gt;&lt;script&gt;');
});
