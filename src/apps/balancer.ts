import { createHash, randomBytes } from "crypto";
import { TREASURY_WALLET, JUP_SWAP_ENDPOINT } from "../config";
import { jupFetch } from "../lib/jupiterGate";
import { waitForSignature } from "../lib/txStatus";
import { type KeyBox, openForServer } from "../social/auth";
import { type User, getUser, newId, sql } from "../social/db";
import { base58Decode, generateMnemonic, solanaAddress, solanaSeed } from "../social/keys";
import { SocialError } from "../social/limits";
import { SOL_MINT, sendFor, sendInstructions } from "../social/send";
import { swapFor } from "../social/swap";
import { type Basket, BASKETS, basketById, strayed, targetsOf, weightsFrom } from "./baskets";
import { type Ix, USDC_MINT, lamports, sendIxs, tokenBalances } from "./chain";
import { openBasket, sealBasket } from "./keys";
import { notify } from "./push";
import { appSchema } from "./schema";

/**
 * Packages: buy a basket, and it keeps itself in equal parts.
 *
 * Each package bought is a wallet of its own, made for it, its phrase sealed
 * under BASKET_KEY. Buying moves USDC (less the fee) and a little SOL for
 * network fees from the buyer's main wallet into it, after a fresh passkey;
 * from then on the server trades only inside it, only through Jupiter swaps
 * that swap.ts checks instruction by instruction and simulates before
 * signing, and only between USDC and the package's own assets. Selling swaps
 * everything back to USDC and sends it, with the SOL left, to the owner's
 * main wallet; nothing in this file sends a package's money anywhere else.
 *
 * A package can be a gift, by link: it is whoever's opens the link first
 * while signed in. The
 * link's code is shown once and kept only as its hash. Unclaimed after
 * GIFT_DAYS, it goes back to whoever paid.
 */

/** What Packages keeps of every purchase: 20 basis points. */
export const FEE_BPS = 20;
const MIN_BUY = 10;
/** SOL moved into a new package for its network fees and token accounts. */
const BASKET_SOL = 20_000_000n;
/** The most a buy may lose to price impact on any one asset, in percent. */
const MAX_IMPACT = 2;
const GIFT_DAYS = 30;
const SLIPPAGE_BPS = 100;
/** The least a rebalancing trade moves, in dollars: below it, the fee and gas outweigh the point. */
const MIN_TRADE = 2;
/** How often an active package is valued, and rebalanced if it has strayed. */
const CHECK_MS = 60 * 60_000;
/** The most a sale to USDC may fall short of the asset's market value, in percent: worse, it waits for a better market. */
const MAX_SELL_LOSS = 3;
/** Below this, in dollars, what a package still holds is dust and not worth a swap. */
const DUST = 0.5;
/**
 * A package pays its own network fees in SOL, and a swap into SOL itself
 * needs SOL up front (the fee, and rent for the wrapped-SOL account it opens
 * and closes). So below GAS_FLOOR, well before it runs dry, the package swaps
 * some of its own holdings into SOL, back up to FEE_RESERVE.
 */
const GAS_FLOOR = 4_000_000n;

const feeTo = (): string => process.env.BALANCER_FEE_TO || TREASURY_WALLET;
const hashCode = (code: string) => createHash("sha256").update(code).digest("hex");
const usd = (n: number) => `$${n.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;

export interface Holding {
  id: string;
  owner: string | null;
  basket: string;
  address: string;
  box: KeyBox;
  status: "buying" | "active" | "selling" | "closed" | "failed";
  deposited: number;
  fee: number;
  value: number | null;
  value_at: number | null;
  rebalanced: number | null;
  gift_from: string | null;
  gift_hash: string | null;
  gift_until: number | null;
  note: string | null;
  /** The shares chosen at purchase, one per asset; null for equal parts. */
  weights: number[] | null;
  created: number;
}

const COLS = "id, owner, basket, address, box, status, deposited::float8 AS deposited, fee::float8 AS fee, value::float8 AS value, value_at, rebalanced, gift_from, gift_hash, gift_until, note, weights, created";

/* —— Prices and quotes —— */

async function jupiter(url: string, init: RequestInit = {}): Promise<any> {
  const res = await jupFetch(url, { ...init, headers: { Accept: "application/json", ...(init.headers ?? {}) } }, "trade", { timeoutMs: 10_000, maxWaitMs: 30_000 });
  const body: any = await res.json().catch(() => ({}));
  if (!res.ok) throw new SocialError(502, typeof body?.error === "string" ? body.error : "Jupiter did not answer.");
  return body;
}

export async function prices(mints: string[]): Promise<Map<string, number>> {
  const body = await jupiter(`https://lite-api.jup.ag/price/v3?ids=${mints.join(",")}`);
  const out = new Map<string, number>();
  for (const m of mints) {
    const p = Number(body?.[m]?.usdPrice);
    if (p > 0) out.set(m, p);
  }
  return out;
}

async function quote(input: string, output: string, amount: bigint): Promise<{ out: bigint; impact: number }> {
  const q = await jupiter(
    `${JUP_SWAP_ENDPOINT}/quote?${new URLSearchParams({ inputMint: input, outputMint: output, amount: amount.toString(), slippageBps: String(SLIPPAGE_BPS) })}`,
  );
  return { out: BigInt(q.outAmount ?? 0), impact: Number(q.priceImpactPct ?? 1) * 100 };
}

/**
 * Swap inside a package's own wallet, at a fresh quote, with no referral fee.
 * `worth`, for a sale to USDC, is what the amount is worth at market price:
 * a quote more than MAX_SELL_LOSS under it is refused. Answers only once the
 * swap has landed, so the balances read after it are the balances after it;
 * one still in flight throws, and the worker looks again next minute.
 */
async function swapIn(h: Holding, input: string, output: string, amount: bigint, worth?: number): Promise<bigint> {
  const { out } = await quote(input, output, amount);
  if (out <= 0n) throw new Error(`no route ${input} → ${output}`);
  if (worth != null && output === USDC_MINT && Number(out) / 1e6 < worth * (1 - MAX_SELL_LOSS / 100)) {
    throw new Error(`a sale for ${usd(Number(out) / 1e6)} of what is worth ${usd(worth)} is too far under market; waiting for a better one`);
  }
  const phrase = openBasket(h.box);
  const r = await swapFor(h.address, phrase, { input, output, amount: amount.toString(), slippageBps: SLIPPAGE_BPS, quotedOut: out, noFee: true });
  if (!r.confirmed) throw new Error(`swap ${r.signature} has not landed yet`);
  return BigInt(r.outAmount);
}

/** Send from a package's wallet and wait until it has landed; false if it has not (yet). */
async function sendOut(h: Holding, to: string, mint: string, amount: bigint): Promise<boolean> {
  const { signature } = await sendFor(h.address, openBasket(h.box), { to: base58Decode(to)!, mint, amount });
  const landed = await waitForSignature(signature, 60_000);
  if (landed.status === "failed") throw new Error(`send ${signature} failed: ${landed.error}`);
  return landed.status === "confirmed";
}

/* —— Reading a package —— */

export interface Valued {
  total: number;
  usdc: number;
  parts: { symbol: string; mint: string; amount: bigint; decimals: number; value: number; weight: number }[];
}

/**
 * SOL a package keeps for its own network fees. In Majors, SOL is also an
 * asset (held native, as swaps unwrap it): only what is above this counts
 * as the asset, and only that is ever sold.
 */
const FEE_RESERVE = 10_000_000n;

export async function valueOf(h: Holding, b: Basket): Promise<Valued> {
  const [bal, px, sol] = await Promise.all([tokenBalances(h.address), prices(b.assets.map((a) => a.mint)), lamports(h.address)]);
  const usdc = Number(bal.get(USDC_MINT)?.amount ?? 0n) / 1e6;
  const parts = b.assets.map((a) => {
    const held = a.mint === SOL_MINT ? { amount: sol > FEE_RESERVE ? sol - FEE_RESERVE : 0n, decimals: 9 } : bal.get(a.mint);
    const amount = held?.amount ?? 0n;
    const decimals = held?.decimals ?? 0;
    const value = (Number(amount) / 10 ** decimals) * (px.get(a.mint) ?? 0);
    return { symbol: a.symbol, mint: a.mint, amount, decimals, value, weight: 0 };
  });
  const total = usdc + parts.reduce((s, p) => s + p.value, 0);
  for (const p of parts) p.weight = total > 0 ? p.value / total : 0;
  return { total, usdc, parts };
}

/** Keep the package's SOL for fees topped up from its own holdings: its USDC first, else its largest asset. */
async function keepGas(h: Holding, b: Basket): Promise<boolean> {
  const have = await lamports(h.address);
  if (have >= GAS_FLOOR) return false;
  if (have < 2_500_000n) {
    throw new Error(`has ${Number(have) / 1e9} SOL, too little even to swap for more; it needs about 0.01 SOL sent to ${h.address}`);
  }
  const solPrice = (await prices([SOL_MINT])).get(SOL_MINT);
  if (!solPrice) throw new Error("no SOL price to top up its network fees");
  // 10% over, for slippage and the fee of the swap itself.
  const dollars = (Number(FEE_RESERVE - have) / 1e9) * solPrice * 1.1;
  const v = await valueOf(h, b);
  if (v.usdc >= dollars) {
    await swapIn(h, USDC_MINT, SOL_MINT, BigInt(Math.ceil(dollars * 1e6)));
  } else {
    const top = v.parts.filter((p) => p.mint !== SOL_MINT && p.value >= dollars).sort((x, y) => y.value - x.value)[0];
    if (!top) throw new Error(`holds nothing worth the ${usd(dollars)} of SOL its network fees need`);
    await swapIn(h, top.mint, SOL_MINT, BigInt(Math.ceil((Number(top.amount) * dollars) / top.value)));
  }
  console.warn(`[balancer] ${h.id} swapped ${usd(dollars)} of its holdings into SOL for network fees`);
  return true;
}

/* —— Buying —— */

export async function usdcOf(address: string): Promise<number> {
  return Number((await tokenBalances(address)).get(USDC_MINT)?.amount ?? 0n) / 1e6;
}

/**
 * Check a purchase before any money moves: the basket, the amount, the
 * buyer's USDC and SOL, and every asset's price impact.
 */
export async function preflight(me: User, basketId: unknown, amount: unknown, gift: { link?: unknown }, shares?: unknown) {
  const b = basketById(basketId);
  if (!b) throw new SocialError(404, "No such package.");
  const { weights, error } = weightsFrom(b, shares);
  if (error) throw new SocialError(400, error);
  const targets = targetsOf(b, weights);
  const dollars = Number(amount);
  if (!Number.isFinite(dollars) || dollars < MIN_BUY) throw new SocialError(400, `The least a package takes is ${usd(MIN_BUY)}.`);
  if (dollars > b.maxBuy) throw new SocialError(400, `${b.name} takes at most ${usd(b.maxBuy)} at a time, for the depth of its markets.`);
  const have = await usdcOf(me.address);
  if (have < dollars) throw new SocialError(400, `Your wallet has ${usd(have)} USDC. Add USDC or buy less.`);
  if ((await lamports(me.address)) < BASKET_SOL + 5_000_000n) {
    throw new SocialError(400, "A package needs 0.025 SOL from your wallet for its network fees, and the wallet has less.", { needsSol: true });
  }
  const net = (dollars * (10_000 - FEE_BPS)) / 10_000;
  for (const [i, a] of b.assets.entries()) {
    const share = BigInt(Math.floor(net * targets[i] * 1e6));
    const { impact, out } = await quote(USDC_MINT, a.mint, share);
    if (out <= 0n || impact > MAX_IMPACT) {
      throw new SocialError(409, `${a.symbol} does not have enough market on Solana right now for ${usd(dollars)}: it would cost ${impact.toFixed(1)}% in price impact. Try a smaller amount.`);
    }
  }
  return { b, dollars, link: gift.link === true, weights };
}

/**
 * Buy: one transaction from the buyer's wallet — USDC into the new basket,
 * the fee to Packages, SOL for the package's fees — then the package buys its
 * assets in the background (work()).
 */
export async function buy(me: User, p: Awaited<ReturnType<typeof preflight>>): Promise<{ id: string; code: string | null }> {
  if (!me.keyBox) throw new SocialError(409, "Log in with your password once to buy from this account.", { setup: true });
  await appSchema();
  const fee = Math.round(((p.dollars * FEE_BPS) / 10_000) * 1e6) / 1e6;
  const net = p.dollars - fee;
  const phrase = generateMnemonic();
  const address = solanaAddress(phrase);
  const box = sealBasket(phrase);

  const from = base58Decode(me.address)!;
  const basketKey = base58Decode(address)!;
  const ixs: Ix[] = [
    ...(await sendInstructions(from, basketKey, USDC_MINT, BigInt(Math.round(net * 1e6)))),
    ...(await sendInstructions(from, basketKey, SOL_MINT, BASKET_SOL)),
  ];
  const treasury = feeTo();
  if (treasury && fee > 0) ixs.push(...(await sendInstructions(from, base58Decode(treasury)!, USDC_MINT, BigInt(Math.round(fee * 1e6)))));

  const id = newId();
  const code = p.link ? randomBytes(18).toString("base64url") : null;
  const owner = p.link ? null : me.name;
  // Written before the money moves, as failed until it lands: a crash between
  // the two leaves a row that names the wallet the money went to.
  await sql(
    `INSERT INTO bal_holdings (id, owner, basket, address, box, status, deposited, fee, gift_from, gift_hash, gift_until, created, weights)
     VALUES ($1,$2,$3,$4,$5,'failed',$6,$7,$8,$9,$10,$11,$12)`,
    [id, owner, p.b.id, address, JSON.stringify(box), p.dollars, fee, p.link ? me.name : null, code ? hashCode(code) : null, code ? Date.now() + GIFT_DAYS * 86_400_000 : null, Date.now(), p.weights ? JSON.stringify(p.weights) : null],
  );
  const seed = solanaSeed(openForServer(me.keyBox));
  try {
    await sendIxs(me.address, seed, ixs);
  } finally {
    seed.fill(0);
  }
  await sql("UPDATE bal_holdings SET status = 'buying' WHERE id = $1", [id]);
  kick();
  return { id, code };
}

/* —— Gifts —— */

export async function claim(me: User, code: unknown): Promise<Holding> {
  await appSchema();
  if (typeof code !== "string" || !/^[A-Za-z0-9_-]{20,40}$/.test(code)) throw new SocialError(400, "That gift link is not right.");
  const [h] = await sql<Holding>(
    `UPDATE bal_holdings SET owner = $1, gift_hash = NULL, gift_until = NULL
     WHERE gift_hash = $2 AND owner IS NULL AND gift_until > $3 RETURNING ${COLS}`,
    [me.name, hashCode(code), Date.now()],
  );
  if (!h) throw new SocialError(404, "This gift has been claimed already, or has expired.");
  const b = basketById(h.basket)!;
  if (h.gift_from) {
    await notify(h.gift_from, { app: "packages", title: `${me.name} claimed your ${b.name} package`, body: "Your gift is in their wallet now.", url: "/packages" });
  }
  return h;
}

/** Take back a link gift nobody has claimed yet. */
export async function revoke(me: User, id: unknown): Promise<void> {
  await appSchema();
  const rows = await sql(
    "UPDATE bal_holdings SET owner = $1, gift_hash = NULL, gift_until = NULL WHERE id = $2 AND owner IS NULL AND gift_from = $1 RETURNING id",
    [me.name, id],
  );
  if (!rows.length) throw new SocialError(404, "That gift has been claimed, or is not yours.");
}

/* —— Selling —— */

export async function sell(me: User, id: unknown): Promise<void> {
  await appSchema();
  const rows = await sql("UPDATE bal_holdings SET status = 'selling', paid = 0 WHERE id = $1 AND owner = $2 AND status IN ('active','buying') RETURNING id", [id, me.name]);
  if (!rows.length) throw new SocialError(404, "That package is not yours to sell, or is already being sold.");
  kick();
}

/* —— Lists —— */

export async function holdingsOf(name: string): Promise<Holding[]> {
  await appSchema();
  return sql<Holding>(
    `SELECT ${COLS} FROM bal_holdings WHERE (owner = $1 OR (owner IS NULL AND gift_from = $1)) AND status <> 'closed' AND status <> 'failed' ORDER BY created DESC`,
    [name],
  );
}

export function publicHolding(h: Holding, viewer: string) {
  const b = basketById(h.basket);
  return {
    id: h.id,
    basket: h.basket,
    name: b?.name ?? h.basket,
    address: h.address,
    status: h.status,
    deposited: h.deposited,
    fee: h.fee,
    value: h.value,
    valueAt: h.value_at,
    rebalanced: h.rebalanced,
    pendingGift: h.owner == null && h.gift_from === viewer ? { until: h.gift_until } : null,
    weights: h.weights,
    giftFrom: h.owner === viewer && h.gift_from && h.gift_from !== viewer ? h.gift_from : null,
    note: h.note,
    created: h.created,
  };
}

/* —— The worker ——
   One at a time, every minute and whenever something is bought or sold. */

let running: Promise<void> | null = null;
let again = false;

export function kick(): void {
  if (running) {
    again = true;
    return;
  }
  running = work()
    .catch((err) => console.warn("[balancer] work:", (err as Error)?.message ?? err))
    .finally(() => {
      running = null;
      if (again) {
        again = false;
        kick();
      }
    });
}

export function startBalancer(): void {
  setInterval(kick, 60_000).unref();
  setTimeout(() => void reopenLeftovers().catch((err) => console.warn("[balancer] leftovers:", (err as Error)?.message ?? err)).finally(kick), 5_000).unref();
}

async function work(): Promise<void> {
  await appSchema();
  const now = Date.now();
  // Link gifts nobody claimed go back to whoever paid.
  const expired = await sql<Holding>(
    `UPDATE bal_holdings SET owner = gift_from, gift_hash = NULL, gift_until = NULL
     WHERE owner IS NULL AND gift_until < $1 RETURNING ${COLS}`,
    [now],
  );
  for (const h of expired) {
    if (h.owner) await notify(h.owner, { app: "packages", title: "Your gift link expired", body: `Nobody claimed your ${basketById(h.basket)?.name} basket, so it is yours again.`, url: "/packages" });
  }
  const todo = await sql<Holding>(
    `SELECT ${COLS} FROM bal_holdings WHERE status IN ('buying','selling') OR (status = 'active' AND (value_at IS NULL OR value_at < $1)) ORDER BY created`,
    [now - CHECK_MS],
  );
  for (const h of todo) {
    const b = basketById(h.basket);
    if (!b) continue;
    try {
      if (h.status === "buying") await fill(h, b);
      else if (h.status === "selling") await liquidate(h, b);
      else await rebalance(h, b);
    } catch (err) {
      const msg = (err as Error)?.message ?? String(err);
      console.warn(`[balancer] ${h.id} ${h.status}:`, msg);
      await sql("UPDATE bal_holdings SET note = $2 WHERE id = $1", [h.id, msg.slice(0, 300)]);
    }
  }
}

/** Who hears about a basket: its owner, or while a link waits, whoever paid. */
const listener = (h: Holding) => h.owner ?? h.gift_from;

/** Spend the package's USDC on its assets, in equal parts. Safe to repeat: it buys only with what USDC is left. */
async function fill(h: Holding, b: Basket): Promise<void> {
  let v = await valueOf(h, b);
  if (v.total < 1) {
    // The funding transaction never landed (it was sent, then dropped): nothing to buy with.
    if (Date.now() - h.created > 10 * 60_000) await sql("UPDATE bal_holdings SET status = 'failed', note = 'No USDC arrived.' WHERE id = $1", [h.id]);
    return;
  }
  if (await keepGas(h, b)) v = await valueOf(h, b);
  // The USDC split by what each asset is short of its share.
  const targets = targetsOf(b, h.weights);
  const gaps = v.parts.map((p, i) => Math.max(0, v.total * targets[i] - p.value));
  const gapSum = gaps.reduce((a, g) => a + g, 0);
  const usdcUnits = Math.floor(v.usdc * 1e6);
  if (gapSum > 0 && usdcUnits > 1_000_000) {
    for (const [i, p] of v.parts.entries()) {
      const units = BigInt(Math.floor((usdcUnits * gaps[i]) / gapSum));
      if (units >= 1_000_000n) await swapIn(h, USDC_MINT, p.mint, units);
    }
  }
  const after = await valueOf(h, b);
  await sql("UPDATE bal_holdings SET status = 'active', value = $2, value_at = $3, rebalanced = $3, note = NULL WHERE id = $1", [h.id, after.total, Date.now()]);
  const who = listener(h);
  if (who) {
    await notify(who, {
      app: "packages",
      title: `${b.name} package bought`,
      body: `${usd(after.total)} across ${b.assets.map((a) => a.symbol).join(", ")}. It rebalances itself from here.`,
      url: `/packages#${h.id}`,
    });
  }
}

/** Value the package; past DRIFT, sell what is over its share to USDC and buy what is under. */
async function rebalance(h: Holding, b: Basket): Promise<void> {
  await keepGas(h, b);
  const v = await valueOf(h, b);
  const targets = targetsOf(b, h.weights);
  const off = v.parts.some((p, i) => strayed(p.weight, targets[i]));
  if (!off || v.total < 5) {
    await sql("UPDATE bal_holdings SET value = $2, value_at = $3 WHERE id = $1", [h.id, v.total, Date.now()]);
    return;
  }
  const sold: string[] = [];
  const bought: string[] = [];
  for (const [i, p] of v.parts.entries()) {
    const extra = p.value - v.total * targets[i];
    if (extra <= MIN_TRADE) continue;
    const units = BigInt(Math.floor((Number(p.amount) * extra) / p.value));
    if (units <= 0n) continue;
    await swapIn(h, p.mint, USDC_MINT, units, extra);
    sold.push(`${usd(extra)} ${p.symbol}`);
  }
  const mid = await valueOf(h, b);
  const short = mid.parts.map((p, i) => ({ p, need: mid.total * targets[i] - p.value })).filter((x) => x.need > MIN_TRADE);
  const pool = Math.floor(mid.usdc * 1e6);
  const want = short.reduce((s, x) => s + x.need, 0);
  for (const { p, need } of short) {
    const units = BigInt(Math.floor((pool * need) / want));
    if (units < 1_000_000n) continue;
    await swapIn(h, USDC_MINT, p.mint, units);
    bought.push(`${usd(need)} ${p.symbol}`);
  }
  const after = await valueOf(h, b);
  await sql("UPDATE bal_holdings SET value = $2, value_at = $3, rebalanced = $3, note = NULL WHERE id = $1", [h.id, after.total, Date.now()]);
  const who = listener(h);
  if (who && (sold.length || bought.length)) {
    await notify(who, {
      app: "packages",
      title: `${b.name} rebalanced`,
      body: `Sold ${sold.join(", ") || "nothing"}; bought ${bought.join(", ") || "nothing"}. Now ${usd(after.total)}.`,
      url: `/packages#${h.id}`,
    });
  }
}

/**
 * Everything back to USDC, and the USDC and SOL back to the owner's main
 * wallet. Safe to repeat, and repeated each minute until it is done: every
 * swap and send must land before the next step reads balances, every sale
 * must fetch close to market value, and the package closes only once
 * nothing of value is left in it.
 */
async function liquidate(h: Holding, b: Basket): Promise<void> {
  if (!h.owner) throw new Error("no owner to pay out to");
  const owner = await getUser(h.owner);
  if (!owner) throw new Error("owner is gone");
  await keepGas(h, b);
  const v = await valueOf(h, b);
  for (const p of v.parts) if (p.amount > 0n && p.value >= DUST) await swapIn(h, p.mint, USDC_MINT, p.amount, p.value);
  const left = await valueOf(h, b);
  const unsold = left.parts.filter((p) => p.value >= DUST);
  if (unsold.length) throw new Error(`still holds ${unsold.map((p) => `${usd(p.value)} ${p.symbol}`).join(", ")}; selling again next minute`);

  const usdcUnits = (await tokenBalances(h.address)).get(USDC_MINT)?.amount ?? 0n;
  if (usdcUnits > 0n) {
    if (!(await sendOut(h, owner.address, USDC_MINT, usdcUnits))) throw new Error(`${usd(Number(usdcUnits) / 1e6)} USDC sent to the owner has not landed yet`);
    await sql("UPDATE bal_holdings SET paid = paid + $2 WHERE id = $1", [h.id, Number(usdcUnits) / 1e6]);
  }
  const sol = await lamports(h.address);
  if (sol > 10_000n) await sendOut(h, owner.address, SOL_MINT, sol - 5_000n).catch((err) => console.warn(`[balancer] ${h.id} SOL back:`, (err as Error)?.message));

  const [row] = await sql<{ paid: number | null }>(
    "UPDATE bal_holdings SET status = 'closed', value = COALESCE(paid, $2), value_at = $3, note = NULL WHERE id = $1 RETURNING paid::float8 AS paid",
    [h.id, Number(usdcUnits) / 1e6, Date.now()],
  );
  const sent = Number(usdcUnits) / 1e6;
  const total = row?.paid;
  const pnl = total == null ? null : total - h.deposited;
  await notify(owner.name, {
    app: "packages",
    title: `${b.name} package sold`,
    body:
      pnl == null
        ? `${usd(sent)} USDC is back in your wallet.`
        : `${usd(total!)} USDC is back in your wallet (${pnl >= 0 ? "+" : "−"}${usd(Math.abs(pnl))} on ${usd(h.deposited)}).`,
    url: "/wallet",
  });
}

/**
 * Packages a sale closed while money was still in them (sales before every
 * swap and send had to land): open them for selling again, so the worker
 * pays the rest out to the owner.
 */
async function reopenLeftovers(): Promise<void> {
  await appSchema();
  const closed = await sql<Holding>(`SELECT ${COLS} FROM bal_holdings WHERE status = 'closed' AND owner IS NOT NULL AND value_at > $1`, [Date.now() - 60 * 86_400_000]);
  for (const h of closed) {
    const b = basketById(h.basket);
    if (!b) continue;
    try {
      const v = await valueOf(h, b);
      if (v.total < 1) continue;
      console.warn(`[balancer] ${h.id} closed with ${usd(v.total)} still in it; selling again`);
      await sql("UPDATE bal_holdings SET status = 'selling', paid = NULL, note = $2 WHERE id = $1 AND status = 'closed'", [h.id, `Reopened: ${usd(v.total)} was left in it after the sale.`]);
    } catch (err) {
      console.warn(`[balancer] ${h.id} leftover check:`, (err as Error)?.message ?? err);
    }
  }
}

export { BASKETS };
