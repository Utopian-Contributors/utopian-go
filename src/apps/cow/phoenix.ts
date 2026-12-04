import { HELIUS_RPC_URL, PHX_BUILDER_AUTHORITY, PHX_FEE_BPS } from "../../config";
import { base58Decode } from "../../social/keys";
import { rpc } from "../../social/pay";
import { type Ix, sendCosigned, sendIxs } from "../chain";

/**
 * Phoenix perpetuals, through Ellipsis Labs' Rise SDK for the instructions
 * and our own signing (src/social/keys.ts) for the rest.
 *
 * Who signs what is the whole security model:
 *
 *  - The person's own wallet, after a fresh passkey, signs registering their
 *    Phoenix account, depositing into it, naming the bot its position
 *    authority, and withdrawing. Collateral only ever leaves to that wallet.
 *  - The bot (COW_BOT_KEY) signs orders and their stop-loss and take-profit
 *    triggers, and nothing else: Phoenix lets a position authority trade an
 *    account and never withdraw from it.
 *
 * Rise is an ES module; this server compiles to CommonJS, so it is imported
 * at run time rather than required.
 */

// eslint-disable-next-line @typescript-eslint/no-implied-eval
const esm = new Function("s", "return import(s)") as (s: string) => Promise<any>;

type Rise = any;
let loaded: Promise<{ rise: Rise; client: any }> | null = null;

async function phoenix(): Promise<{ rise: Rise; client: any }> {
  loaded ??= esm("@ellipsis-labs/rise").then((rise: Rise) => ({
    rise,
    client: rise.createPhoenixClient({
      ws: false,
      ...(HELIUS_RPC_URL ? { rpcUrl: HELIUS_RPC_URL } : {}),
      // Orders go through our Flight builder, which takes the builder fee.
      ...(PHX_BUILDER_AUTHORITY ? { flight: { builderAuthority: PHX_BUILDER_AUTHORITY, feeBpsOverride: PHX_FEE_BPS } } : {}),
    }),
  }));
  return loaded.catch((err) => {
    loaded = null;
    throw err;
  });
}

const API = "https://perp-api.phoenix.trade";

async function api<T>(path: string): Promise<T> {
  const res = await fetch(`${API}${path}`, { headers: { Accept: "application/json" }, signal: AbortSignal.timeout(10_000) });
  if (!res.ok) throw new Error(`phoenix ${path} ${res.status}`);
  return (await res.json()) as T;
}

export interface Market {
  symbol: string;
  status: string;
  tickSize: number;
  baseLotsDecimals: number;
  maxLeverage: number;
  isolatedOnly: boolean;
  /** Phoenix's logo for the market (record.ts serves it on, as a PNG). */
  logo: string | null;
}

let markets: { at: number; bySymbol: Map<string, Market> } | null = null;

export async function market(symbol: string): Promise<Market | null> {
  if (!markets || Date.now() - markets.at > 10 * 60_000) {
    const list = await api<Array<Record<string, any>>>("/v1/view/exchange/markets");
    markets = {
      at: Date.now(),
      bySymbol: new Map(
        list.map((m) => [
          m.symbol,
          {
            symbol: m.symbol,
            status: m.marketStatus,
            tickSize: Number(m.tickSize),
            baseLotsDecimals: Number(m.baseLotsDecimals),
            maxLeverage: Number(m.leverageTiers?.[0]?.maxLeverage ?? 1),
            isolatedOnly: !!m.isolatedOnly,
            logo: typeof m.metadata?.logoUri === "string" ? m.metadata.logoUri : null,
          },
        ]),
      ),
    };
  }
  return markets.bySymbol.get(symbol) ?? null;
}

export async function markPrice(symbol: string): Promise<number> {
  const s = await api<{ mark_price?: number }>(`/v1/market/${encodeURIComponent(symbol)}/stats/latest`);
  if (!(Number(s.mark_price) > 0)) throw new Error(`no mark price for ${symbol}`);
  return Number(s.mark_price);
}

export interface Position {
  symbol: string;
  /** Signed: negative is short. */
  size: number;
  entry: number;
  /** Conditional stop-loss/take-profit order ids on this position. */
  conditional: number[];
}

export interface Account {
  exists: boolean;
  /** Portfolio value in USDC: collateral plus unrealized PnL. */
  equity: number;
  withdrawable: number;
  positions: Position[];
}

/** Their Phoenix account as it stands: none (never registered), or its value and positions. */
export async function account(authority: string): Promise<Account> {
  const { client } = await phoenix();
  const res = await client.api.traders().getTraderStateSnapshot(authority, { traderPdaIndex: 0 });
  const snap = res?.snapshot;
  const exists = !!snap && snap.capabilities?.state !== "uninitialized" && (snap.subaccounts?.length ?? 0) > 0;
  if (!exists) return { exists: false, equity: 0, withdrawable: 0, positions: [] };
  let equity = 0;
  let withdrawable = 0;
  const positions: Position[] = [];
  for (const sub of snap.subaccounts) {
    const m = sub.margin;
    // Without margin, collateral alone: raw USDC base units (6 decimals) over REST.
    equity += m ? Number(m.portfolioValue?.ui ?? 0) : Number(sub.collateral ?? 0) / 1e6;
    withdrawable += m ? Number(m.withdrawableQuoteCollateral?.ui ?? 0) : 0;
    for (const p of sub.positions ?? []) {
      // REST gives the size in base lots (basePositionLots); a market's
      // baseLotsDecimals says how many lots make one unit. basePositionUnits
      // comes only on some responses, so it is not relied on.
      const lots = Number(p.basePositionLots ?? 0);
      const mk = lots ? await market(p.symbol) : null;
      const size = p.basePositionUnits != null ? Number(p.basePositionUnits) : mk ? lots / 10 ** mk.baseLotsDecimals : 0;
      if (!size) continue;
      positions.push({
        symbol: p.symbol,
        size,
        entry: Number(p.entryPriceUsd ?? 0),
        conditional: [
          ...(p.conditionalStopLossTriggers ?? []).map((t: any) => Number(t.conditionalStopLossId)),
          ...(p.conditionalTakeProfitTriggers ?? []).map((t: any) => Number(t.conditionalTakeProfitId)),
        ].filter((n) => Number.isInteger(n) && n >= 0),
      });
    }
  }
  return { exists: true, equity, withdrawable, positions };
}

/** A deposit (+) or a withdrawal (−) of USDC, from Phoenix's own record of the account. */
export interface Flow {
  at: number;
  amount: number;
}

/**
 * Every deposit and withdrawal since `from` (ms), oldest first, from the
 * account's collateral history. The rest of that history ("transfer") is
 * trading settling into the account, which is PnL, not money in or out.
 */
export async function flows(authority: string, from: number): Promise<Flow[]> {
  const out: Flow[] = [];
  let cursor: string | null = null;
  // Newest first, a thousand at a time; a cow account settles a few times a call, so a page or two.
  for (let page = 0; page < 20; page += 1) {
    const q: string = `limit=1000${cursor ? `&nextCursor=${encodeURIComponent(cursor)}` : ""}`;
    const res: { data?: { eventType: string; amount: number; timestamp: string | number }[]; nextCursor?: string | null; hasMore?: boolean } = await api(
      `/v1/trader/${encodeURIComponent(authority)}/collateral-history?${q}`,
    );
    let older = false;
    for (const e of res.data ?? []) {
      const at = typeof e.timestamp === "number" ? e.timestamp * (e.timestamp < 1e12 ? 1000 : 1) : Date.parse(e.timestamp);
      if (at < from) {
        older = true;
        continue;
      }
      const usd = Math.abs(Number(e.amount)) / 1e6;
      if (e.eventType === "deposit") out.push({ at, amount: usd });
      else if (e.eventType === "withdrawal") out.push({ at, amount: -usd });
    }
    if (older || !res.hasMore || !res.nextCursor) break;
    cursor = res.nextCursor;
  }
  return out.sort((a, b) => a.at - b.at);
}

/**
 * The account's value over time since `from` (ms), oldest first: hourly
 * while that fits Phoenix's 2,000 points, then every four hours, then daily
 * (and never more than the year Phoenix answers for).
 */
export async function values(authority: string, from: number): Promise<{ at: number; value: number }[]> {
  const now = Date.now();
  const HOUR = 3_600_000;
  const start = Math.max(from, now - 364 * 24 * HOUR);
  const span = now - start;
  const resolution = span <= 1990 * HOUR ? "1h" : span <= 1990 * 4 * HOUR ? "4h" : "1d";
  const rows = await api<{ timestamp: number; value: number }[]>(
    `/v1/users/${encodeURIComponent(authority)}/portfolio-values?resolution=${resolution}&startTime=${start}&endTime=${now}&limit=2000`,
  );
  return (Array.isArray(rows) ? rows : [])
    .map((r) => ({ at: Number(r.timestamp) * 1000, value: Number(r.value) }))
    .filter((r) => Number.isFinite(r.at) && Number.isFinite(r.value) && r.at >= from)
    .sort((a, b) => a.at - b.at);
}

/* —— Transactions —— */

type KitIx = { programAddress: string; accounts: { address: string; role: number }[]; data: Uint8Array };

/** A Rise (@solana/kit) instruction as src/social/send.ts compiles them. Roles: 0 read, 1 write, 2 read+sign, 3 write+sign. */
function toIx(ix: KitIx): Ix {
  return {
    program: base58Decode(ix.programAddress)!,
    keys: ix.accounts.map((a) => ({ key: base58Decode(a.address)!, signer: a.role >= 2, writable: a.role === 1 || a.role === 3 })),
    data: Buffer.from(ix.data),
  };
}

function send(payer: string, seed: Buffer, rise: KitIx[], units = 600_000): Promise<string> {
  return sendIxs(payer, seed, rise.map(toIx), units);
}

/** USDC in base units (6 decimals). */
const usdc = (amount: number): bigint => BigInt(Math.floor(amount * 1e6));

/**
 * Turn Cow Trader on, or top it up: register the person's Phoenix account if
 * it has none, deposit, and make the bot its position authority. One
 * transaction, signed by their wallet.
 */
export async function enroll(authority: string, seed: Buffer, bot: string, amount: number): Promise<string> {
  const { client } = await phoenix();
  if (!(await onboarded(authority))) await onboard(authority, seed);
  const ixs: any[] = [];
  const dep = await client.ixs.buildDepositIxs({ authority, amount: usdc(amount) });
  ixs.push(...dep.instructions);
  ixs.push(await client.ixs.buildDelegateTrader({ traderWallet: authority, traderPdaIndex: 0, traderSubaccountIndex: 0, newPositionAuthority: bot }));
  return send(authority, seed, ixs, 800_000);
}

/**
 * Phoenix is invite-only: an account trades and deposits only once Phoenix
 * has onboarded it. Without a referral code that is Phoenix's register API:
 * it builds registering the account (signed by the person's wallet, which
 * pays the rent) and onboarding it (signed by Phoenix's onboarder), and
 * adds the onboarder's signature when it sends.
 */
async function onboard(authority: string, seed: Buffer): Promise<void> {
  const { client } = await phoenix();
  const ex = client.api.exchange();
  const built = await ex.buildRegisterIxs({ traderAuthority: authority, txFeePayer: authority, maxPositions: 128 });
  const ixs: Ix[] = built.instructions.map((ix: { programId: string; keys: { pubkey: string; isSigner: boolean; isWritable: boolean }[]; data: number[] }) => ({
    program: base58Decode(ix.programId)!,
    keys: ix.keys.map((k) => ({ key: base58Decode(k.pubkey)!, signer: k.isSigner, writable: k.isWritable })),
    data: Buffer.from(ix.data),
  }));
  if (!ixs.length) return;
  await sendCosigned(authority, seed, ixs, built.traderOnboarder, async (transaction) => {
    const sent = await ex.sendRegisterIxs({ transaction, traderAuthority: authority, txFeePayer: authority, maxPositions: 128, traderPdaIndex: 0, traderSubaccountIndex: 0 });
    return sent.signature;
  });
}

/**
 * Whether Phoenix lets this wallet's account take a deposit (onboard). Read
 * from the account's own capabilities: Phoenix's invite check says false for
 * accounts let in without an invite.
 */
async function onboarded(authority: string): Promise<boolean> {
  const { client } = await phoenix();
  const res = await client.api.traders().getTraderStateSnapshot(authority, { traderPdaIndex: 0 });
  const dep = res?.snapshot?.capabilities?.capabilities?.depositCollateral;
  return !!(dep?.immediate || dep?.viaColdActivation);
}

/**
 * Take the bot's trading permission away: the account's position authority
 * goes back to the person's own wallet, which signs.
 */
export async function revoke(authority: string, seed: Buffer): Promise<string> {
  const { client } = await phoenix();
  const ix = await client.ixs.buildDelegateTrader({ traderWallet: authority, traderPdaIndex: 0, traderSubaccountIndex: 0, newPositionAuthority: authority });
  return send(authority, seed, [ix], 300_000);
}

/** Collateral back to the person's own wallet as USDC. */
export async function withdraw(authority: string, seed: Buffer, amount: number): Promise<string> {
  const { client } = await phoenix();
  const w = await client.ixs.buildWithdrawIxs({ authority, amount: usdc(amount) });
  return send(authority, seed, w.instructions, 600_000);
}

/**
 * Open a position for `authority` as the bot, with its stop and final target
 * placed on chain in the same transaction, so the exits stand even if this
 * server is down. `units` is the size in the market's base units.
 */
export async function open(
  authority: string,
  bot: string,
  seed: Buffer,
  p: { symbol: string; side: "short" | "long"; units: number; limit: number; stop: number; target: number },
): Promise<string> {
  const { rise, client } = await phoenix();
  const m = await market(p.symbol);
  if (!m) throw new Error(`no Phoenix market ${p.symbol}`);
  const mp = { tickSize: m.tickSize, baseLotsDecimals: m.baseLotsDecimals };
  const entrySide = p.side === "short" ? rise.Side.Ask : rise.Side.Bid;
  const exitSide = p.side === "short" ? rise.Side.Bid : rise.Side.Ask;
  const orderPacket = await client.orderPackets.buildMarketOrderPacket({
    symbol: p.symbol,
    side: entrySide,
    baseUnits: p.units.toFixed(Math.max(0, m.baseLotsDecimals)),
    priceLimitUsd: p.limit.toPrecision(8),
  });
  const order = await client.ixs.buildPlaceMarketOrder({ authority, positionAuthority: bot, symbol: p.symbol, orderPacket });
  const triggers = await exits(rise, client, authority, bot, p.symbol, p.side, exitSide, mp, p.stop, p.target);
  return send(bot, seed, [order, ...triggers], 900_000);
}

async function exits(rise: Rise, client: any, authority: string, bot: string, symbol: string, side: "short" | "long", exitSide: number, mp: { tickSize: number; baseLotsDecimals: number }, stop: number, target: number) {
  const ticks = (usd: number) => rise.priceUsdToTicksWithMarketParams(usd.toPrecision(8), mp);
  // A short is stopped out as the price rises and takes profit as it falls; a long the other way.
  const stopOrder = { triggerDirection: side === "short" ? rise.Direction.GreaterThan : rise.Direction.LessThan, tradeSide: exitSide, orderKind: rise.StopLossOrderKind.IOC, triggerPrice: ticks(stop), slippageBps: 500 };
  const takeOrder = { triggerDirection: side === "short" ? rise.Direction.LessThan : rise.Direction.GreaterThan, tradeSide: exitSide, orderKind: rise.StopLossOrderKind.IOC, triggerPrice: ticks(target), slippageBps: 100 };
  const out: any[] = [];
  if (!(await conditionalAccountExists(client, authority))) {
    out.push(await client.ixs.buildCreateConditionalOrdersAccount({ authority, positionAuthority: bot, payer: bot }));
  }
  out.push(
    await client.ixs.buildPlacePositionConditionalOrder({
      authority,
      positionAuthority: bot,
      payer: bot,
      symbol,
      greaterTriggerOrder: side === "short" ? stopOrder : takeOrder,
      lessTriggerOrder: side === "short" ? takeOrder : stopOrder,
      sizePercent: 100,
    }),
  );
  return out;
}

const conditionalChecked = new Set<string>();
async function conditionalAccountExists(client: any, authority: string): Promise<boolean> {
  if (conditionalChecked.has(authority)) return true;
  try {
    const traderAccount = await client.pda.getTraderAddress({ authority, traderPdaIndex: 0, subaccountIndex: 0 });
    const addr = await client.pda.getConditionalOrdersAddress({ traderAccount });
    const info = (await rpc("getAccountInfo", [String(addr), { encoding: "base64", dataSlice: { offset: 0, length: 0 } }])) as { value?: unknown };
    if (info?.value) conditionalChecked.add(authority);
    return !!info?.value;
  } catch {
    return false;
  }
}

/** Move a position's stop: cancel its triggers, place the new stop and the same target. */
export async function moveStop(
  authority: string,
  bot: string,
  seed: Buffer,
  p: { symbol: string; side: "short" | "long"; stop: number; target: number; conditional: number[] },
): Promise<string> {
  const { rise, client } = await phoenix();
  const m = await market(p.symbol);
  if (!m) throw new Error(`no Phoenix market ${p.symbol}`);
  const cancels = [];
  for (const index of new Set(p.conditional)) {
    cancels.push(await rise.buildCancelConditionalOrder({ authority, positionAuthority: bot, symbol: p.symbol, conditionalOrderIndex: index, disableFirst: true, disableSecond: true }, client, 0, 0));
  }
  const exitSide = p.side === "short" ? rise.Side.Bid : rise.Side.Ask;
  const triggers = await exits(rise, client, authority, bot, p.symbol, p.side, exitSide, { tickSize: m.tickSize, baseLotsDecimals: m.baseLotsDecimals }, p.stop, p.target);
  return send(bot, seed, [...cancels, ...triggers], 900_000);
}

/** Close a whole position at market, as the bot, and clear its triggers. */
export async function close(authority: string, bot: string, seed: Buffer, p: { symbol: string; size: number; conditional: number[] }): Promise<string> {
  const { rise, client } = await phoenix();
  const m = await market(p.symbol);
  if (!m) throw new Error(`no Phoenix market ${p.symbol}`);
  const mark = await markPrice(p.symbol);
  const buyBack = p.size < 0;
  const orderPacket = await client.orderPackets.buildMarketOrderPacket({
    symbol: p.symbol,
    side: buyBack ? rise.Side.Bid : rise.Side.Ask,
    baseUnits: Math.abs(p.size).toFixed(Math.max(0, m.baseLotsDecimals)),
    // Up to 2% through the mark: a close should land.
    priceLimitUsd: (buyBack ? mark * 1.02 : mark * 0.98).toPrecision(8),
  });
  const order = await client.ixs.buildPlaceMarketOrder({ authority, positionAuthority: bot, symbol: p.symbol, orderPacket });
  const cancels = [];
  for (const index of new Set(p.conditional)) {
    cancels.push(await rise.buildCancelConditionalOrder({ authority, positionAuthority: bot, symbol: p.symbol, conditionalOrderIndex: index, disableFirst: true, disableSecond: true }, client, 0, 0));
  }
  return send(bot, seed, [order, ...cancels], 900_000);
}
