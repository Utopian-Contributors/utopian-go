import { sql } from "../../social/db";
import { appSchema } from "../schema";
import { parseSignal } from "./signals";

/**
 * Mark's channel, read through a Telegram user session (MTProto, via
 * mtcute). A bot account cannot do this: Telegram never shows a bot what
 * another bot posts.
 *
 * TELEGRAM_SESSION is a logged-in session string. One session must never be
 * used from two places at once (Telegram can revoke it as AUTH_KEY_DUPLICATED),
 * so this runs only where COW_LISTEN=1: production, or one dev machine.
 *
 * It polls rather than holding an update stream: every 15 seconds it asks
 * for what is newer than the last message it kept. Calls come on the hour and
 * the stops and targets are on chain, so 15 seconds costs nothing, and a
 * missed update or a reconnect can never leave a gap.
 */

const POLL_MS = 15_000;
/** The only sender whose messages count: Mark's own bot in the group. Everyone else, the old channel included, is chat. */
const CALLER = "askmarkai_bot";

function fromMark(m: { sender?: { username?: string | null } | null }): boolean {
  return m.sender?.username?.toLowerCase() === CALLER;
}
/** On first start, how far back to read, for the paper record. */
const BACKFILL = 600;

// eslint-disable-next-line @typescript-eslint/no-implied-eval
const esm = new Function("s", "return import(s)") as (s: string) => Promise<any>;

export function listening(): boolean {
  return process.env.COW_LISTEN === "1" && !!process.env.TELEGRAM_SESSION && !!process.env.TELEGRAM_API_ID && !!process.env.TELEGRAM_API_HASH;
}

/**
 * Keep one parsed message. A call is its own call_id. An update names the
 * call it replies to; Mark's own results are not replies, so they go to the
 * last call on the same coin and side that has no close yet.
 */
export async function keep(m: { id: number; at: number; text: string; replyTo: number | null }): Promise<boolean> {
  const s = parseSignal(m.text);
  if (!s) return false;
  let callId: number | null = s.kind === "call" ? m.id : m.replyTo;
  if (s.kind === "update" && !callId && s.side) {
    const [c] = await sql<{ id: number }>(
      `SELECT c.id FROM cow_signals c
       WHERE c.kind = 'call' AND c.symbol = $1 AND c.body->>'side' = $2 AND c.id < $3
         AND NOT EXISTS (SELECT 1 FROM cow_signals u WHERE u.call_id = c.id AND u.kind = 'closed')
       ORDER BY c.id DESC LIMIT 1`,
      [s.symbol, s.side, m.id],
    );
    callId = c?.id ?? null;
  }
  if (!callId) return false;
  const kind = s.kind === "call" ? "call" : s.outcome.kind === "target" ? "target" : "closed";
  const rows = await sql(
    `INSERT INTO cow_signals (id, at, kind, call_id, symbol, body) VALUES ($1,$2,$3,$4,$5,$6)
     ON CONFLICT (id) DO NOTHING RETURNING id`,
    [m.id, m.at, kind, callId, s.symbol, JSON.stringify(s)],
  );
  return rows.length > 0;
}

/** A connected client for the session, with the channel's access hash in hand. */
async function connect(): Promise<any> {
  const { TelegramClient, MemoryStorage } = await esm("@mtcute/node");
  const tg = new TelegramClient({
    apiId: Number(process.env.TELEGRAM_API_ID),
    apiHash: process.env.TELEGRAM_API_HASH!,
    storage: new MemoryStorage(),
    logLevel: 1,
  });
  await tg.importSession(process.env.TELEGRAM_SESSION!);
  await tg.connect();
  // The channel's access hash comes with the dialog list.
  for await (const _ of tg.iterDialogs({ limit: 100 })) void _;
  return tg;
}

/**
 * Read the channel's whole history, oldest first, and keep every call and
 * result, each marked done: history is for the paper record, never traded.
 * Safe to run again. Uses the session, so not while a listener is reading
 * with it elsewhere (src/apps/cow/backfill.ts says how to run it).
 */
export async function backfill(): Promise<{ read: number; kept: number; from: number | null }> {
  await appSchema();
  const chat = Number(process.env.TELEGRAM_CHAT);
  const tg = await connect();
  try {
    const seen = new Map<number, { id: number; at: number; text: string; replyTo: number | null }>();
    let below: number | undefined;
    // Newest to oldest, a page at a time. Telegram slows a long read with
    // FLOOD_WAIT: wait what it asks, then go on from the oldest message read.
    for (;;) {
      try {
        for await (const m of tg.iterHistory(chat, { limit: Infinity, ...(below ? { offset: { id: below, date: 0 } } : {}) })) {
          below = below ? Math.min(below, m.id) : m.id;
          if (!fromMark(m)) continue;
          seen.set(m.id, { id: m.id, at: m.date.getTime(), text: m.text ?? "", replyTo: m.replyToMessage?.id ?? null });
        }
        break;
      } catch (err) {
        const wait = Number((err as { seconds?: number }).seconds);
        if (!/FLOOD_WAIT/.test(String((err as Error).message ?? (err as { text?: string }).text)) || !(wait > 0)) throw err;
        console.log(`[cow] Telegram asked to wait ${wait}s; ${seen.size} read so far`);
        await new Promise((r) => setTimeout(r, (wait + 1) * 1000));
      }
    }
    const all = [...seen.values()].sort((a, b) => a.id - b.id);
    let kept = 0;
    for (const m of all) if (await keep(m)) kept++;
    await sql("UPDATE cow_signals SET done = true WHERE NOT done AND at < $1", [Date.now() - 10 * 60_000]);
    return { read: all.length, kept, from: all[0]?.at ?? null };
  } finally {
    await tg.destroy();
  }
}

export function startListener(onNew: () => void): void {
  if (!listening()) {
    console.log("[cow] not reading Telegram here (COW_LISTEN is not 1)");
    return;
  }
  void run(onNew);
}

async function run(onNew: () => void): Promise<void> {
  const chat = Number(process.env.TELEGRAM_CHAT);
  let tg: any = null;
  let backoff = POLL_MS;
  for (;;) {
    try {
      await appSchema();
      if (!tg) {
        tg = await connect();
        console.log(`[cow] reading Telegram chat ${chat}, calls of @${CALLER}`);
      }
      const [last] = await sql<{ id: number }>("SELECT coalesce(max(id), 0)::int AS id FROM cow_signals");
      const since = last?.id ?? 0;
      let added = 0;
      const fresh: { id: number; at: number; text: string; replyTo: number | null }[] = [];
      for await (const m of tg.iterHistory(chat, { limit: BACKFILL })) {
        if (since && m.id <= since) break;
        if (!fromMark(m)) continue;
        fresh.push({ id: m.id, at: m.date.getTime(), text: m.text ?? "", replyTo: m.replyToMessage?.id ?? null });
      }
      // Oldest first, so a call is always kept before a reply to it.
      for (const m of fresh.reverse()) if (await keep(m)) added++;
      if (added) onNew();
      backoff = POLL_MS;
    } catch (err) {
      console.warn("[cow] telegram:", (err as Error)?.message ?? err);
      if (/AUTH_KEY|SESSION_REVOKED|USER_DEACTIVATED/.test(String((err as Error)?.message))) {
        console.error("[cow] the Telegram session no longer works; reading stops until TELEGRAM_SESSION is replaced");
        return;
      }
      try {
        await tg?.destroy();
      } catch {
        // Gone either way.
      }
      tg = null;
      backoff = Math.min(backoff * 2, 5 * 60_000);
    }
    await new Promise((r) => setTimeout(r, backoff));
  }
}
