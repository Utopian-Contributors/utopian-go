import { type User, getUser, sql } from "../../social/db";
import { base58Decode, solanaSeed } from "../../social/keys";
import { openForServer } from "../../social/auth";
import { SocialError } from "../../social/limits";
import { botAddress, botSeed } from "../keys";
import { notify } from "../push";
import { appSchema } from "../schema";
import { usdcOf } from "../balancer";
import { TREASURY_WALLET } from "../../config";
import { sendInstructions } from "../../social/send";
import { USDC_MINT, lamports, sendIxs, tokenBalances } from "../chain";
import { tokenByMint } from "../../lib/tokens/store";
import { JUP_FEE_BPS } from "../../config";
import { quoteOut, swapFor } from "../../social/swap";
import * as phx from "./phoenix";
import { type Call, type Outcome } from "./signals";
import { type Trade, marked } from "./record";
import { startListener } from "./telegram";
import { ensureProfile, postSignal } from "./social";

/**
 * Cow Trader: every call Mark posts, copied into the Phoenix account of
 * everyone who has turned it on.
 *
 * Sizing: each call gets SHARE of the account's value as margin, at the
 * call's leverage (5x so far, capped at the market's own limit), and at most
 * MAX_OPEN calls are open at once, so the account is never more than
 * SHARE × MAX_OPEN × leverage exposed. The stop and the final target go on
 * chain with the order; the bot moves the stop to just behind entry when
 * Mark says TP1 was reached, and closes at market when he closes early.
 *
 * Safety rails, each of which stops new positions and never blocks closing:
 *  - COW_PAUSED=1 stops every new position for everyone.
 *  - A call older than FRESH_MS when we read it is not taken: late is a
 *    worse entry than the one Mark's stop and targets were set around.
 *  - A price more than DRIFT_PCT away from the call's entry is not taken.
 *  - An account that loses DAY_LOSS of its value in a day is paused, and told.
 */

const SHARE = 0.2;
/** 7 Oct 2026, 00:00 UTC: where the paper record starts. */
const PAPER_FROM = Date.UTC(2026, 9, 7);
const MAX_OPEN = 5;
const FRESH_MS = 10 * 60_000;
const DRIFT_PCT = 1;
const DAY_LOSS = 0.25;
const MIN_DEPOSIT = 20;
const MAX_DEPOSIT = 10_000;
const MIN_NOTIONAL = 10;
/**
 * A vault worth less than this, with nothing open, is empty: what a
 * withdrawal of everything leaves behind (it keeps a cent back for rounding),
 * or what losses did. An empty vault takes no calls and may be deleted.
 */
const EMPTY = 0.1;

const usd = (n: number) => `${n < 0 ? "−" : ""}$${Math.abs(n).toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;

interface Row {
  name: string;
  address: string;
  state: "on" | "off" | "paused";
  deposited: number;
  withdrawn: number;
  equity: number | null;
  equity_at: number | null;
  day_start: number | null;
  day_at: number | null;
  created: number;
}

const ROW = "name, address, state, deposited::float8 AS deposited, withdrawn::float8 AS withdrawn, equity::float8 AS equity, equity_at, day_start::float8 AS day_start, day_at, created::float8 AS created";

async function accountRow(name: string): Promise<Row | null> {
  const [r] = await sql<Row>(`SELECT ${ROW} FROM cow_accounts WHERE name = $1`, [name]);
  return r ?? null;
}

/* —— Access —— */

/**
 * What a month costs, in USDC to TREASURY_WALLET, to see the paper record's
 * open positions and Mark's latest calls. The record's figure and line are
 * anyone's; signed out, the page asks for a login, signed in, for this.
 * Nothing renews by itself (a payment takes a passkey): when the month runs
 * out, the page asks again.
 */
export const UNLOCK_USD = 5;
/** How long one payment unlocks for. */
export const UNLOCK_MS = 30 * 86_400_000;

/** Unlocks in flight, by name, so a double tap never pays twice. */
const unlocking = new Set<string>();

/** A month paid for and not yet over, or a vault: whoever trades with Cow Trader sees what it trades. */
export async function hasAccess(name: string): Promise<boolean> {
  await appSchema();
  const [r] = await sql<{ ok: boolean }>(
    "SELECT EXISTS (SELECT 1 FROM cow_access WHERE name = $1 AND until > $2) OR EXISTS (SELECT 1 FROM cow_accounts WHERE name = $1) AS ok",
    [name, Date.now()],
  );
  return !!r?.ok;
}

/** Checked before the passkey prompt, so a refusal never costs a ceremony. */
export async function unlockPreflight(me: User): Promise<void> {
  if (await hasAccess(me.name)) throw new SocialError(409, "Cow Trader is already unlocked.");
  if (!base58Decode(TREASURY_WALLET)) throw new SocialError(503, "Unlocking is not set up yet.");
  if (!me.keyBox) throw new SocialError(409, "Log in with your password once to use this account.", { setup: true });
  const have = await usdcOf(me.address);
  if (have < UNLOCK_USD) throw new SocialError(400, `Unlocking takes ${usd(UNLOCK_USD)} USDC and your wallet has ${usd(have)}. Add USDC first.`);
}

/** Pay UNLOCK_USD from the wallet to the treasury, then let the record show everything. */
export async function unlock(me: User): Promise<string> {
  if (unlocking.has(me.name)) throw new SocialError(409, "Already unlocking.");
  unlocking.add(me.name);
  try {
    await unlockPreflight(me);
    const ixs = await sendInstructions(base58Decode(me.address)!, base58Decode(TREASURY_WALLET)!, USDC_MINT, BigInt(UNLOCK_USD * 1e6));
    const seed = solanaSeed(openForServer(me.keyBox!));
    let signature: string;
    try {
      signature = await sendIxs(me.address, seed, ixs);
    } finally {
      seed.fill(0);
    }
    // A month from now, or from the end of the month still running, whichever is later.
    const now = Date.now();
    await sql(
      `INSERT INTO cow_access (name, paid, signature, at, until) VALUES ($1,$2,$3,$4::bigint,$4::bigint + $5::bigint)
       ON CONFLICT (name) DO UPDATE SET paid = $2, signature = $3, at = $4::bigint, until = GREATEST(cow_access.until, $4::bigint) + $5::bigint`,
      [me.name, UNLOCK_USD, signature, now, UNLOCK_MS],
    );
    return signature;
  } finally {
    unlocking.delete(me.name);
  }
}

/* —— What the page shows —— */

export async function paperRecord() {
  const { result, list } = await paperMarked();
  // The trades themselves are not drawn on the chart, so they are not sent.
  const { trades: _t, ...paper } = result;
  return { result: paper, recent: list.slice(-10).reverse() };
}

/** The paper record with every trade's dollars, for @cowtrader's posts (./social.ts) as well as the page. */
export async function paperMarked() {
  await appSchema();
  const rows = await sql<{ id: number; at: number; kind: string; call_id: number; symbol: string; body: any }>(
    "SELECT id, at, kind, call_id, symbol, body FROM cow_signals ORDER BY id",
  );
  const calls = new Map<number, Trade & { stop: number; targets: number[] }>();
  for (const r of rows) {
    if (r.kind === "call") {
      const c = r.body as Call;
      calls.set(r.id, { id: r.id, at: r.at, symbol: r.symbol, side: c.side, pct: null, closedAt: null, how: null, entry: c.entry, exit: null, leverage: c.leverage, stop: c.stop, targets: c.targets, tp: 0 });
      continue;
    }
    const call = calls.get(r.call_id);
    if (!call) continue;
    const o = (r.body as { outcome: Outcome }).outcome;
    if (o.kind === "target") call.tp = Math.max(call.tp, o.n);
    else {
      call.pct = o.pct;
      call.exit = o.exit;
      call.closedAt = r.at;
      call.how = o.how;
    }
  }
  const list = [...calls.values()];
  // From the day Mark's own $10,000 challenge starts (markaitrader.com), so the
  // two records cover the same span; the channel's earlier calls came from a
  // signal system before it.
  const result = await marked(list.filter((c) => c.at >= PAPER_FROM), SHARE);
  return { result, list };
}

/**
 * The record as someone without access may see it: the figure, the line and
 * the exposure, but no market, side or price of any trade, open or closed.
 * `locked` says what opens it: a login, or the unlock.
 */
export function lockedRecord(paper: Awaited<ReturnType<typeof paperRecord>>["result"], locked: "login" | "pay") {
  return { paper: { ...paper, open: [], openCount: paper.open.length }, recent: [], locked, price: UNLOCK_USD };
}

/**
 * The vault's history from Phoenix: each deposit and withdrawal, and its value
 * over time. Kept five minutes (the page redraws each minute), and dropped
 * after the person's own deposit or withdrawal.
 */
const histories = new Map<string, { at: number; task: Promise<{ flows: phx.Flow[]; series: { at: number; value: number }[] } | null> }>();
/** Phoenix's record of the first deposit lands before the vault's row is written: this much slack. */
const SLACK_MS = 15 * 60_000;

function history(address: string, created: number) {
  const key = `${address}:${created}`;
  const held = histories.get(key);
  if (held && Date.now() - held.at < 5 * 60_000) return held.task;
  const from = created - SLACK_MS;
  const task = Promise.all([phx.flows(address, from), phx.values(address, from).catch(() => [])])
    .then(([flows, series]) => ({ flows, series }))
    .catch((err) => {
      console.warn("[cow] history:", (err as Error)?.message ?? err);
      histories.delete(key);
      return null;
    });
  histories.set(key, { at: Date.now(), task });
  return task;
}

function forget(address: string): void {
  for (const key of histories.keys()) if (key.startsWith(`${address}:`)) histories.delete(key);
}

const isEmpty = (live: phx.Account) => live.exists && live.positions.length === 0 && live.equity < EMPTY;

export async function myCow(me: User) {
  await appSchema();
  let row = await accountRow(me.name);
  const positions = await sql<any>(
    `SELECT call_id, symbol, side, size::float8 AS size, entry::float8 AS entry, stop::float8 AS stop, status, opened, closed, exit::float8 AS exit, pnl::float8 AS pnl, note
     FROM cow_positions WHERE name = $1 ORDER BY opened DESC LIMIT 30`,
    [me.name],
  );
  let live: phx.Account | null = null;
  if (row) {
    live = await phx.account(me.address).catch(() => null);
    if (live?.exists) {
      await sql("UPDATE cow_accounts SET equity = $2, equity_at = $3 WHERE name = $1", [me.name, live.equity, Date.now()]);
      // Emptied (by a withdrawal or by losses): it stops taking calls.
      if (isEmpty(live) && row.state !== "off") {
        await sql("UPDATE cow_accounts SET state = 'off' WHERE name = $1", [me.name]);
        row = { ...row, state: "off" };
      }
    }
  }
  const empty = !!live && isEmpty(live);
  const equity = empty ? 0 : live?.exists ? live.equity : (row?.equity ?? 0);
  // What the open positions are worth at today's marks: the vault's exposure.
  let exposure = 0;
  const open = [];
  for (const p of live?.positions ?? []) {
    const mark = (await phx.markPrice(p.symbol).catch(() => p.entry)) || p.entry;
    exposure += Math.abs(p.size) * mark;
    // Where it stands: its move on the margin a 5x call puts behind it.
    const usd = (mark - p.entry) * p.size;
    const margin = (Math.abs(p.size) * p.entry) / 5;
    open.push({ ...p, mark, usd, pct: margin > 0 ? (usd / margin) * 100 : null, leverage: 5 });
  }
  // Money in and out, from Phoenix's own record: a withdrawal whose
  // confirmation timed out here still counts as one, never as a loss. Our
  // own count stands in while Phoenix has yet to index a deposit or
  // withdrawal just made, and when it does not answer.
  const past = row ? await history(row.address, row.created) : null;
  let deposited = row?.deposited ?? 0;
  let withdrawn = row?.withdrawn ?? 0;
  if (row && past) {
    const sum = (sign: 1 | -1) => past.flows.reduce((s, f) => (Math.sign(f.amount) === sign ? s + Math.abs(f.amount) : s), 0);
    const [dep, wd] = [Math.max(deposited, sum(1)), Math.max(withdrawn, sum(-1))];
    if (Math.abs(dep - deposited) > 0.005 || Math.abs(wd - withdrawn) > 0.005) {
      await sql("UPDATE cow_accounts SET deposited = $2, withdrawn = $3 WHERE name = $1", [me.name, dep, wd]);
    }
    [deposited, withdrawn] = [dep, wd];
  }
  // PnL is the trading alone: what the vault is worth beyond what went in and came out.
  const pnl = row ? equity - (deposited - withdrawn) : 0;
  // The value over time, its last point now; the vault's chart draws it with each deposit and withdrawal on it.
  const series = past?.series.length ? [...past.series.filter((p) => p.at < Date.now() - 60_000), { at: Date.now(), value: equity }] : [];
  return {
    state: row?.state ?? "none",
    empty,
    deposited,
    withdrawn,
    equity,
    withdrawable: live?.withdrawable ?? 0,
    pnl,
    pnlPct: deposited > 0 ? (pnl / deposited) * 100 : 0,
    series,
    flows: past?.flows ?? [],
    since: row?.created ?? null,
    open,
    exposure,
    positions,
    usdc: await usdcOf(me.address).catch(() => 0),
    // The account card: Phoenix's figure, what the bot may do there, and the rules it trades by.
    onPhoenix: live?.exists ? live.equity : 0,
    botTrades: !!row && !!live?.exists,
    leverage: 5,
    sharePct: SHARE * 100,
    maxOpen: MAX_OPEN,
    dayLossPct: DAY_LOSS * 100,
  };
}

/* —— Coins to swap into USDC before a deposit —— */

const SOL_MINT = "So11111111111111111111111111111111111111112";
/** Slippage on a swap into USDC: half a percent, as the wallet's trade dialog takes. */
const SWAP_SLIPPAGE_BPS = 50;
/**
 * SOL kept back from a swap of it all: Phoenix's account rent on a first
 * deposit (about 0.028 SOL) and the network fees after it.
 */
export const SOL_KEEP = 0.04;
/** Holdings worth less than this are not offered. */
const MIN_COIN_USD = 0.5;

/** What the wallet holds besides USDC, by value, that a swap could turn into USDC. */
export async function coins(me: User) {
  const [sol, held] = await Promise.all([lamports(me.address), tokenBalances(me.address)]);
  const out: { mint: string; symbol: string; name: string; decimals: number; amount: number; usd: number }[] = [];
  const solRec = tokenByMint(SOL_MINT);
  out.push({ mint: SOL_MINT, symbol: "SOL", name: "Solana", decimals: 9, amount: Number(sol) / 1e9, usd: (Number(sol) / 1e9) * (solRec?.price ?? 0) });
  for (const [mint, b] of held) {
    if (mint === USDC_MINT || mint === SOL_MINT || b.amount === 0n) continue;
    const rec = tokenByMint(mint);
    if (!rec?.price) continue;
    const amount = Number(b.amount) / 10 ** b.decimals;
    const usd = amount * rec.price;
    if (usd < MIN_COIN_USD) continue;
    out.push({ mint, symbol: rec.symbol, name: rec.name, decimals: b.decimals, amount, usd });
  }
  out.sort((a, b) => (a.mint === SOL_MINT ? -1 : b.mint === SOL_MINT ? 1 : b.usd - a.usd));
  return { coins: out, feeBps: JUP_FEE_BPS, solKeep: SOL_KEEP };
}

/** `amount` (base units) of `mint` in USDC base units now, fee taken. */
export async function swapQuote(mint: unknown, amount: unknown): Promise<{ outAmount: string }> {
  const { input, units } = swapInput(mint, amount);
  return { outAmount: await quoteOut(input, USDC_MINT, units, SWAP_SLIPPAGE_BPS) };
}

/** Swap `amount` of `mint` into USDC in the person's wallet, no worse than the `quotedOut` they reviewed. */
export async function swapToUsdc(me: User, mint: unknown, amount: unknown, quotedOut: unknown) {
  const { input, units } = swapInput(mint, amount);
  if (typeof quotedOut !== "string" || !/^\d{1,30}$/.test(quotedOut) || BigInt(quotedOut) <= 0n) throw new SocialError(400, "Review the swap first.");
  if (!me.keyBox) throw new SocialError(409, "Log in with your password once to use this account.", { setup: true });
  if (input === SOL_MINT && Number(await lamports(me.address)) - Number(units) < SOL_KEEP * 1e9) {
    throw new SocialError(400, `Keep at least ${SOL_KEEP} SOL for Phoenix's account and network fees.`);
  }
  return swapFor(me.address, openForServer(me.keyBox), { input, output: USDC_MINT, amount: units, slippageBps: SWAP_SLIPPAGE_BPS, quotedOut: BigInt(quotedOut) });
}

function swapInput(mint: unknown, amount: unknown): { input: string; units: string } {
  if (typeof mint !== "string" || !base58Decode(mint) || mint === USDC_MINT) throw new SocialError(400, "Pick a coin to swap.");
  if (typeof amount !== "string" || !/^\d{1,20}$/.test(amount) || BigInt(amount) <= 0n) throw new SocialError(400, "Enter an amount.");
  return { input: mint, units: amount };
}

/* —— What the person does (each after a passkey, checked by the route) —— */

export async function deposit(me: User, amount: unknown): Promise<string> {
  const dollars = Number(amount);
  if (!Number.isFinite(dollars) || dollars < MIN_DEPOSIT) throw new SocialError(400, `Deposit at least $${MIN_DEPOSIT}.`);
  if (!me.keyBox) throw new SocialError(409, "Log in with your password once to use this account.", { setup: true });
  await appSchema();
  const row = await accountRow(me.name);
  if ((row ? row.deposited - row.withdrawn : 0) + dollars > MAX_DEPOSIT) throw new SocialError(400, `Cow Trader holds at most $${MAX_DEPOSIT.toLocaleString("en-US")} per person for now.`);
  const have = await usdcOf(me.address);
  if (have < dollars) throw new SocialError(400, `Your wallet has ${usd(have)} USDC. Add USDC or deposit less.`);
  const seed = solanaSeed(openForServer(me.keyBox));
  let signature: string;
  try {
    signature = await phx.enroll(me.address, seed, botAddress(), dollars);
  } finally {
    seed.fill(0);
  }
  await sql(
    `INSERT INTO cow_accounts (name, address, state, deposited, created) VALUES ($1,$2,'on',$3,$4)
     ON CONFLICT (name) DO UPDATE SET deposited = cow_accounts.deposited + $3, state = 'on', address = $2`,
    [me.name, me.address, dollars, Date.now()],
  );
  forget(me.address);
  await notify(me.name, { app: "cow", title: `Deposited ${usd(dollars)} into the cow vault`, body: "Cow Trader takes the next call for you.", url: "/cow" });
  return signature;
}

/** Close every open position, then send `amount` (or everything) back to the wallet. */
export async function withdraw(me: User, amount: unknown): Promise<{ signature: string; amount: number }> {
  if (!me.keyBox) throw new SocialError(409, "Log in with your password once to use this account.", { setup: true });
  await appSchema();
  const row = await accountRow(me.name);
  if (!row) throw new SocialError(404, "There is nothing in the cow vault.");
  const all = amount === "all";
  let live = await phx.account(me.address);
  if (all && live.positions.length) {
    const seed = botSeed();
    try {
      for (const p of live.positions) await phx.close(me.address, botAddress(), seed, p);
    } finally {
      seed.fill(0);
    }
    await sql("UPDATE cow_positions SET status = 'closed', closed = $2, note = 'closed to withdraw' WHERE name = $1 AND status = 'open'", [me.name, Date.now()]);
    live = await phx.account(me.address);
  }
  const want = all ? live.withdrawable : Number(amount);
  if (!Number.isFinite(want) || want <= 0) throw new SocialError(400, "Enter an amount.");
  // A hair under what Phoenix says is free, so rounding never asks for a cent too many.
  const dollars = Math.floor(Math.min(want, live.withdrawable) * 100) / 100 - (all ? 0.01 : 0);
  if (dollars <= 0) throw new SocialError(400, "Nothing can be withdrawn right now: it is all holding open positions.");
  const seed = solanaSeed(openForServer(me.keyBox));
  let signature: string;
  try {
    signature = await phx.withdraw(me.address, seed, dollars);
  } finally {
    seed.fill(0);
  }
  // Everything out, or all that was left: the vault is empty and takes no more calls.
  const emptied = all || (live.positions.length === 0 && live.equity - dollars < EMPTY);
  await sql("UPDATE cow_accounts SET withdrawn = withdrawn + $2, state = CASE WHEN $3 THEN 'off' ELSE state END WHERE name = $1", [me.name, dollars, emptied]);
  forget(me.address);
  await notify(me.name, { app: "cow", title: `Withdrew ${usd(dollars)} from the cow vault`, body: "The USDC is back in your wallet.", url: "/wallet" });
  return { signature, amount: dollars };
}

export async function setState(me: User, on: boolean): Promise<void> {
  await appSchema();
  if (on) {
    const row = await accountRow(me.name);
    const live = row ? await phx.account(row.address).catch(() => null) : null;
    if (live && isEmpty(live)) throw new SocialError(409, "The vault is empty. Deposit to start again.");
  }
  const rows = await sql("UPDATE cow_accounts SET state = $2, day_start = NULL WHERE name = $1 RETURNING name", [me.name, on ? "on" : "off"]);
  if (!rows.length) throw new SocialError(404, "Deposit first.");
}

/**
 * Delete an empty vault: the bot's permission on the Phoenix account goes
 * back to the wallet, and the vault and its trades are forgotten here. The
 * Phoenix account itself is the person's and stays; a new deposit opens a
 * new vault on it.
 */
export async function removeVault(me: User): Promise<{ revoked: boolean }> {
  if (!me.keyBox) throw new SocialError(409, "Log in with your password once to use this account.", { setup: true });
  await appSchema();
  const row = await accountRow(me.name);
  if (!row) throw new SocialError(404, "There is no cow vault to delete.");
  const live = await phx.account(row.address);
  if (live.positions.length) throw new SocialError(409, "Positions are still open. Stop Cow Trader first: it closes them and withdraws.");
  if (live.exists && live.equity >= EMPTY) throw new SocialError(409, `The vault still holds ${usd(live.equity)}. Withdraw it first.`);
  // Best effort: the bot only ever trades vaults listed here, so a vault deleted is never traded either way.
  let revoked = false;
  if (live.exists) {
    const seed = solanaSeed(openForServer(me.keyBox));
    try {
      await phx.revoke(row.address, seed);
      revoked = true;
    } catch (err) {
      console.warn(`[cow] revoke for ${me.name}:`, (err as Error)?.message ?? err);
    } finally {
      seed.fill(0);
    }
  }
  await sql("DELETE FROM cow_positions WHERE name = $1", [me.name]);
  await sql("DELETE FROM cow_accounts WHERE name = $1", [me.name]);
  forget(row.address);
  return { revoked };
}

/* —— The engine —— */

let running: Promise<void> | null = null;
let again = false;

export function runEngine(): void {
  if (running) {
    again = true;
    return;
  }
  running = step()
    .catch((err) => console.warn("[cow] engine:", (err as Error)?.message ?? err))
    .finally(() => {
      running = null;
      if (again) {
        again = false;
        runEngine();
      }
    });
}

export function startCow(): void {
  ensureProfile().catch((err) => console.warn("[cow] profile:", (err as Error)?.message ?? err));
  startListener(runEngine);
  // Positions closed on chain by their stop or target, and each day's loss check.
  setInterval(runEngine, 5 * 60_000).unref();
  setTimeout(runEngine, 10_000).unref();
}

async function step(): Promise<void> {
  await appSchema();
  const todo = await sql<{ id: number; at: number; kind: string; call_id: number; symbol: string; body: any }>(
    "SELECT id, at, kind, call_id, symbol, body FROM cow_signals WHERE NOT done ORDER BY id",
  );
  for (const s of todo) {
    try {
      if (s.kind === "call") await onCall(s.id, s.at, s.body as Call);
      else await onUpdate(s.call_id, s.body.outcome as Outcome, s.body.symbol);
    } catch (err) {
      console.warn(`[cow] signal ${s.id}:`, (err as Error)?.message ?? err);
    }
    await sql("UPDATE cow_signals SET done = true WHERE id = $1", [s.id]);
    // On Social as @cowtrader (./social.ts); a failed post never holds up a trade.
    await postSignal(s.id).catch((err) => console.warn(`[cow] post for signal ${s.id}:`, (err as Error)?.message ?? err));
  }
  await reconcile();
}

async function onCall(id: number, at: number, call: Call): Promise<void> {
  if (Date.now() - at > FRESH_MS) return;
  if (process.env.COW_PAUSED === "1") return;
  const accounts = await sql<Row>(`SELECT ${ROW} FROM cow_accounts WHERE state = 'on'`);
  if (!accounts.length) return;
  const m = await phx.market(call.symbol);
  if (!m || m.status !== "active" || m.isolatedOnly) {
    console.warn(`[cow] call ${id}: no tradable Phoenix market for ${call.symbol}`);
    return;
  }
  const mark = await phx.markPrice(call.symbol);
  const drift = Math.abs(mark / call.entry - 1) * 100;
  const leverage = Math.min(call.leverage, m.maxLeverage);
  const target = call.targets[call.targets.length - 1];
  const bot = botAddress();
  for (const a of accounts) {
    const record = (status: string, note: string, size = 0) =>
      sql(
        `INSERT INTO cow_positions (name, call_id, symbol, side, size, entry, stop, status, opened, note) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)
         ON CONFLICT DO NOTHING`,
        [a.name, id, call.symbol, call.side, size, mark, call.stop, status, Date.now(), note],
      );
    try {
      if (drift > DRIFT_PCT) {
        await record("skipped", `price had moved ${drift.toFixed(2)}% from the call's entry`);
        continue;
      }
      const live = await phx.account(a.address);
      const open = await sql<{ symbol: string }>("SELECT symbol FROM cow_positions WHERE name = $1 AND status = 'open'", [a.name]);
      if (open.length >= MAX_OPEN) {
        await record("skipped", `${MAX_OPEN} calls already open`);
        continue;
      }
      if (open.some((o) => o.symbol === call.symbol) || live.positions.some((p) => p.symbol === call.symbol)) {
        await record("skipped", `already in ${call.symbol}`);
        continue;
      }
      const notional = live.equity * SHARE * leverage;
      if (notional < MIN_NOTIONAL) {
        await record("skipped", "account too small for this call");
        continue;
      }
      const units = notional / mark;
      const limit = call.side === "short" ? mark * 0.995 : mark * 1.005;
      const seed = botSeed();
      try {
        await phx.open(a.address, bot, seed, { symbol: call.symbol, side: call.side, units, limit, stop: call.stop, target });
      } finally {
        seed.fill(0);
      }
      await record("open", "", call.side === "short" ? -units : units);
      await notify(a.name, {
        app: "cow",
        title: `${call.side === "short" ? "Shorted" : "Bought"} ${call.symbol} at ${mark.toPrecision(5)}`,
        body: `${usd(notional)} at ${leverage}x. Stop ${call.stop}, target ${target}.`,
        url: "/cow",
      });
    } catch (err) {
      const msg = (err as Error)?.message ?? String(err);
      console.warn(`[cow] call ${id} for ${a.name}:`, msg);
      await record("failed", msg.slice(0, 200));
    }
  }
}

async function onUpdate(callId: number, o: Outcome, symbol: string): Promise<void> {
  const [callRow] = await sql<{ body: Call }>("SELECT body FROM cow_signals WHERE id = $1 AND kind = 'call'", [callId]);
  if (!callRow) return;
  const call = callRow.body;
  const open = await sql<{ name: string; side: "short" | "long"; entry: number; size: number }>(
    "SELECT name, side, entry::float8 AS entry, size::float8 AS size FROM cow_positions WHERE call_id = $1 AND status = 'open'",
    [callId],
  );
  const bot = botAddress();
  for (const p of open) {
    const user = await getUser(p.name);
    if (!user) continue;
    try {
      const live = await phx.account(user.address);
      const pos = live.positions.find((x) => x.symbol === symbol);
      if (o.kind === "target") {
        if (o.n === 1 && pos) {
          const stop = o.stop ?? call.breakeven ?? p.entry;
          const seed = botSeed();
          try {
            await phx.moveStop(user.address, bot, seed, { symbol, side: p.side, stop, target: call.targets[call.targets.length - 1], conditional: pos.conditional });
          } finally {
            seed.fill(0);
          }
          await sql("UPDATE cow_positions SET stop = $3 WHERE name = $1 AND call_id = $2", [p.name, callId, stop]);
        }
        await notify(p.name, { app: "cow", title: `${symbol}: target ${o.n} reached`, body: o.n === 1 ? "The stop moved to just behind entry." : "Still holding for the last target.", url: "/cow" });
        continue;
      }
      // Closed: by its stop or target on chain already, or early by Mark (timed), which we do now.
      if (pos) {
        const seed = botSeed();
        try {
          await phx.close(user.address, bot, seed, pos);
        } finally {
          seed.fill(0);
        }
      }
      const exit = await phx.markPrice(symbol).catch(() => o.exit ?? p.entry);
      const pnl = (exit - p.entry) * p.size;
      await sql("UPDATE cow_positions SET status = 'closed', closed = $3, exit = $4, pnl = $5 WHERE name = $1 AND call_id = $2", [p.name, callId, Date.now(), exit, pnl]);
      await notify(p.name, {
        app: "cow",
        title: `${symbol} closed ${pnl >= 0 ? "+" : ""}${usd(pnl)}`,
        body: o.how === "tp3" ? "Last target hit." : o.how === "timed" ? "Closed early by the call." : o.how === "breakeven" ? "Back at entry." : "Stopped out.",
        url: "/cow",
      });
    } catch (err) {
      console.warn(`[cow] update on ${callId} for ${p.name}:`, (err as Error)?.message ?? err);
    }
  }
}

/** Positions Phoenix closed by their own stop or target; each account's value; the daily loss check. */
async function reconcile(): Promise<void> {
  const accounts = await sql<Row>(`SELECT ${ROW} FROM cow_accounts WHERE state <> 'off'`);
  for (const a of accounts) {
    try {
      const live = await phx.account(a.address);
      if (!live.exists) continue;
      const now = Date.now();
      const fresh = !a.day_at || now - a.day_at > 86_400_000;
      await sql(
        "UPDATE cow_accounts SET equity = $2, equity_at = $3, day_start = CASE WHEN $4 THEN $2 ELSE day_start END, day_at = CASE WHEN $4 THEN $3 ELSE day_at END WHERE name = $1",
        [a.name, live.equity, now, fresh],
      );
      const open = await sql<{ call_id: number; symbol: string; entry: number; size: number }>(
        "SELECT call_id, symbol, entry::float8 AS entry, size::float8 AS size FROM cow_positions WHERE name = $1 AND status = 'open'",
        [a.name],
      );
      for (const p of open) {
        if (live.positions.some((x) => x.symbol === p.symbol)) continue;
        const exit = await phx.markPrice(p.symbol).catch(() => p.entry);
        const pnl = (exit - p.entry) * p.size;
        await sql("UPDATE cow_positions SET status = 'closed', closed = $3, exit = $4, pnl = $5, note = 'closed on chain' WHERE name = $1 AND call_id = $2", [a.name, p.call_id, now, exit, pnl]);
        await notify(a.name, { app: "cow", title: `${p.symbol} closed ${pnl >= 0 ? "+" : ""}${usd(pnl)}`, body: "Its stop or target filled on Phoenix.", url: "/cow" });
      }
      // Emptied, by losses or by a withdrawal made elsewhere: it stops taking calls, once.
      if (isEmpty(live)) {
        await sql("UPDATE cow_accounts SET state = 'off' WHERE name = $1", [a.name]);
        if (a.state === "on") await notify(a.name, { app: "cow", title: "Cow Trader stopped", body: "Your cow vault is empty. Deposit to start again, or delete it.", url: "/cow" });
        continue;
      }
      const start = fresh ? live.equity : a.day_start;
      if (a.state === "on" && start && live.equity < start * (1 - DAY_LOSS)) {
        await sql("UPDATE cow_accounts SET state = 'paused' WHERE name = $1", [a.name]);
        await notify(a.name, { app: "cow", title: "Cow Trader paused", body: `Down ${Math.round(DAY_LOSS * 100)}% today. No new calls until you turn it back on; open positions keep their stops.`, url: "/cow" });
      }
    } catch (err) {
      console.warn(`[cow] reconcile ${a.name}:`, (err as Error)?.message ?? err);
    }
  }
}

export { getUser };
