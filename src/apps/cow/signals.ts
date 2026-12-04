/**
 * Mark's channel, read. Only two kinds of message move money:
 *
 *  - A call: a new position, with its entry, stop and three targets.
 *
 *      🔴 XRPUSDT  ·  SHORT  ·  x5
 *      Entry   0.97542
 *      Stop    1.0047   (-3.00%)
 *      TP1     0.9608   (+1.50%)  …  TP3 …
 *      🤖 Mark's call #185 · live on markaitrader.com
 *
 *  - A reply to a call, saying what became of it: a target reached (after
 *    TP1 the stop moves to just behind entry), stopped, back at entry, closed
 *    on time, or TP3 hit. Most carry the result on margin after fees.
 *
 * Whale alerts, open-interest alerts, weekly reports and chat are read and
 * ignored. Nothing here trusts a reply on its own: an update counts only as
 * a reply to a call we already hold (the caller checks call_id).
 */

export type Side = "short" | "long";

export interface Call {
  kind: "call";
  symbol: string;
  side: Side;
  leverage: number;
  entry: number;
  stop: number;
  targets: number[];
  /** Mark's own number for the call, "#185"; null on an older message without one. */
  number: number | null;
  /** Where the stop goes once TP1 is reached, when the call says. */
  breakeven: number | null;
}

export type Outcome =
  /** A target reached; the position stays open, and after TP1 the stop moves. */
  | { kind: "target"; n: number; stop: number | null; pct: number | null }
  /** The whole position closed: TP3, the stop, back at entry, or on time. */
  | { kind: "closed"; how: "tp3" | "stopped" | "stopped_after_tp" | "breakeven" | "timed"; pct: number | null; exit: number | null };

/** `side` is null on the older replies, which leave it to the call they answer. */
export type Update = { kind: "update"; symbol: string; side: Side | null; outcome: Outcome };

export type Signal = Call | Update;

const num = (s: string | undefined): number | null => {
  if (!s) return null;
  const n = Number(s.replace(/,/g, ""));
  return Number.isFinite(n) ? n : null;
};

/** "XRPUSDT" → "XRP". The channel only quotes USDT pairs. */
function base(pair: string): string {
  return pair.replace(/USDT$/, "");
}

function parseCall(text: string): Call | null {
  // "🔴 XRPUSDT · SHORT · x5"; before Sep 28 the leverage came on a line of
  // its own lower down ("⚡️ Leverage  x5").
  const head = text.match(/^\s*(?:🔴|🟢)\s*([A-Z0-9]{2,12})USDT\s*·\s*(SHORT|LONG)\s*(?:·\s*x(\d{1,3}))?\s*$/mu);
  if (!head) return null;
  head[3] ??= text.match(/Leverage\s+x(\d{1,3})/)?.[1] as string;
  const entry = num(text.match(/^\s*Entry\s+(\d[\d,]*(?:\.\d+)?)/m)?.[1]);
  const stop = num(text.match(/^\s*Stop\s+(\d[\d,]*(?:\.\d+)?)/m)?.[1]);
  const targets: number[] = [];
  for (const m of text.matchAll(/^\s*TP(\d)\s+(\d[\d,]*(?:\.\d+)?)/gm)) {
    const v = num(m[2]);
    if (v != null) targets[Number(m[1]) - 1] = v;
  }
  const side: Side = head[2] === "SHORT" ? "short" : "long";
  const leverage = Number(head[3]);
  if (entry == null || stop == null || entry <= 0 || stop <= 0 || !targets.length || targets.some((t) => !(t > 0))) return null;
  // The stop on the losing side of entry, every target on the winning side.
  const wins = (p: number) => (side === "short" ? p < entry : p > entry);
  if (wins(stop) || !targets.every(wins)) return null;
  if (!(leverage >= 1 && leverage <= 50)) return null;
  return {
    kind: "call",
    symbol: base(head[1]),
    side,
    leverage,
    entry,
    stop,
    targets,
    number: num(text.match(/call\s*#(\d+)/i)?.[1]),
    breakeven: num(text.match(/After TP1 the stop moves to\s+(\d[\d,]*(?:\.\d+)?)/i)?.[1]),
  };
}

/**
 * The replies before Sep 28: "🔥 TP1 HIT — NEARUSDT 🔥" with "💰 Profit:
 * +7.50%  (x5)", and "⛔️ STOPPED — NEARUSDT" with "📉 -15.00%  (x5)". They
 * do not say the side; the call they reply to does.
 */
function parseOldUpdate(text: string): Update | null {
  const head = text.match(/^\s*(?:🔥+\s*TP(\d)\s+HIT|⛔️?\s*(STOPPED))\s+—\s+([A-Z0-9]{2,12})USDT/mu);
  if (!head) return null;
  const pct = num(text.match(/Profit:\s*([+-]?\d+(?:\.\d+)?)%/)?.[1] ?? text.match(/📉\s*([+-]?\d+(?:\.\d+)?)%\s*\(x/u)?.[1]);
  const exit = num(text.match(/\d[\d,]*(?:\.\d+)?\s*→\s*(\d[\d,]*(?:\.\d+)?)/)?.[1]);
  const symbol = base(head[3]);
  if (head[2]) return { kind: "update", symbol, side: null, outcome: { kind: "closed", how: "stopped", pct, exit } };
  const n = Number(head[1]);
  if (n >= 3) return { kind: "update", symbol, side: null, outcome: { kind: "closed", how: "tp3", pct, exit } };
  return { kind: "update", symbol, side: null, outcome: { kind: "target", n, stop: null, pct } };
}

function parseUpdate(text: string): Update | null {
  const head = text.match(/^\s*(?:🔥+|⛔️?|🛡️?|⏱️?)\s*([A-Z0-9]{2,12})USDT\s+(SHORT|LONG)\s+—\s+(.+?)\s*$/mu);
  if (!head) return null;
  const symbol = base(head[1]);
  const side: Side = head[2] === "SHORT" ? "short" : "long";
  const what = head[3].toLowerCase();
  // "+12.37% on margin after fees", "-15.45% on margin", "(+7.63% on margin at x5, still open)"
  const pct = num(text.match(/([+-]?\d+(?:\.\d+)?)%\s+on margin/)?.[1]);
  // "📉 95.858 → 93.4005": entry, then where it is now or where it closed.
  const exit = num(text.match(/\d[\d,]*(?:\.\d+)?\s*→\s*(\d[\d,]*(?:\.\d+)?)/)?.[1]);
  const movedStop = num(text.match(/Stop moves to (?:entry \()?(\d[\d,]*(?:\.\d+)?)/i)?.[1]);

  const tp = what.match(/^tp(\d)\s+(reached|hit)$/);
  if (tp) {
    const n = Number(tp[1]);
    if (n >= 3) return { kind: "update", symbol, side, outcome: { kind: "closed", how: "tp3", pct, exit } };
    return { kind: "update", symbol, side, outcome: { kind: "target", n, stop: movedStop, pct } };
  }
  if (/^stopped after tp\d$/.test(what)) return { kind: "update", symbol, side, outcome: { kind: "closed", how: "stopped_after_tp", pct, exit } };
  if (what === "stopped") return { kind: "update", symbol, side, outcome: { kind: "closed", how: "stopped", pct, exit } };
  if (what === "back at entry") {
    const at = num(text.match(/returned to (\d[\d,]*(?:\.\d+)?)/)?.[1]);
    return { kind: "update", symbol, side, outcome: { kind: "closed", how: "breakeven", pct, exit: at ?? exit } };
  }
  if (what === "closed") return { kind: "update", symbol, side, outcome: { kind: "closed", how: "timed", pct, exit } };
  return null;
}

const N = String.raw`(\d[\d,]*(?:\.\d+)?)`;

/**
 * Mark's own form, as @AskMarkAI_bot posts it in the group:
 *
 *   short $ADA from 0.1453                     second go at $SUI short, from 0.6586
 *   stop 0.1497 · targets 0.1431 / 0.1409 / 0.1380
 *   5x, 20% of the account
 *   after tp1 the stop moves to just behind entry (0.5%)
 *
 * Whale alerts, recaps and chart notes also name a coin and a side, but
 * never "from", "stop" and "targets" together, so they never read as a call.
 */
function parseMarkCall(text: string): Call | null {
  const head =
    text.match(/^[^\n]*?\b(short|long)\s+\$([A-Z0-9]{2,12})\b[^\n]*?\bfrom\s+\$?(\d[\d,]*(?:\.\d+)?)/im) ??
    text.match(/^[^\n]*?\$([A-Z0-9]{2,12})\s+(short|long)\b[^\n]*?\bfrom\s+\$?(\d[\d,]*(?:\.\d+)?)/im);
  if (!head) return null;
  const [sideWord, symbol] = /^(short|long)$/i.test(head[1]) ? [head[1], head[2]] : [head[2], head[1]];
  const side: Side = sideWord.toLowerCase() === "short" ? "short" : "long";
  const entry = num(head[3]);
  const stop = num(text.match(new RegExp(String.raw`\bstop\s+\$?${N}`, "i"))?.[1]);
  const list = text.match(/\btargets?[ \t]+([\d.,\/$ \t]+)/i)?.[1] ?? "";
  const targets = list.split("/").map((t) => num(t.trim().replace(/^\$/, ""))).filter((t): t is number => t != null);
  const leverage = Number(text.match(/\b(\d{1,2})x\b/i)?.[1] ?? 5);
  if (entry == null || stop == null || entry <= 0 || stop <= 0 || !targets.length || targets.some((t) => !(t > 0))) return null;
  const wins = (p: number) => (side === "short" ? p < entry : p > entry);
  if (wins(stop) || !targets.every(wins)) return null;
  if (!(leverage >= 1 && leverage <= 50)) return null;
  // "after tp1 the stop moves to just behind entry (0.5%)": the stop then sits that far on the losing side.
  let breakeven: number | null = null;
  if (/stop moves to just behind (?:the )?entry/i.test(text)) {
    const pct = Number(text.match(/just behind (?:the )?entry\s*\((\d+(?:\.\d+)?)%\)/i)?.[1] ?? 0.5);
    breakeven = entry * (side === "short" ? 1 + pct / 100 : 1 - pct / 100);
  }
  return { kind: "call", symbol: symbol.toUpperCase(), side, leverage, entry, stop, targets, number: null, breakeven };
}

/**
 * Mark's own results. They are not replies to the call, so the listener
 * matches them to the last open call on the same coin and side.
 *
 *   tp1 hit on $BNB short at 543.208 … still open, stop now at 554.237 …
 *   closed in profit: tp3 done on $ADA short / 0.1487 to 0.1413 / +811 usd (+24.53% on margin)
 *   stopped on $UNI short. … 4.6151 to 4.7536 … (-15.45% on margin)
 *   stopped just behind entry on $BNB short. the stop sat 0.5% behind entry after tp1
 *   $ADA short closed by hand at market / 0.1417 to 0.1455
 */
function parseMarkUpdate(text: string): Update | null {
  if (/whale|🐋|\brecap\b|bull case|bear case/i.test(text)) return null;
  const coin = text.match(/\$([A-Z0-9]{2,12})\s+(short|long)\b/i);
  if (!coin) return null;
  const symbol = coin[1].toUpperCase();
  const side: Side = coin[2].toLowerCase() === "short" ? "short" : "long";
  const pct = num(text.match(/([+-]?\d+(?:\.\d+)?)%\s+on margin/i)?.[1]);
  const exit = num(text.match(new RegExp(String.raw`${N}\s*(?:to|→)\s*${N}`, "i"))?.[2]);
  const first = text.split("\n")[0];
  const tp = first.match(/\btp([1-9])\s+(?:hit|reached|done)\b/i);
  if (tp) {
    const n = Number(tp[1]);
    if (n >= 3) return { kind: "update", symbol, side, outcome: { kind: "closed", how: "tp3", pct, exit } };
    const stop = num(text.match(new RegExp(String.raw`stop (?:now at|moves to|moved to)\s+\$?${N}`, "i"))?.[1]);
    return { kind: "update", symbol, side, outcome: { kind: "target", n, stop, pct } };
  }
  if (/^\s*stopped\b/i.test(first)) {
    const how = /behind (?:the )?entry|after tp\d/i.test(first) ? "stopped_after_tp" : "stopped";
    return { kind: "update", symbol, side, outcome: { kind: "closed", how, pct, exit } };
  }
  if (/\bback at entry\b/i.test(first)) return { kind: "update", symbol, side, outcome: { kind: "closed", how: "breakeven", pct, exit } };
  if (/\bclosed\b/i.test(first)) return { kind: "update", symbol, side, outcome: { kind: "closed", how: "timed", pct, exit } };
  return null;
}

export function parseSignal(text: string | null | undefined): Signal | null {
  if (!text || text.length > 4000) return null;
  return parseCall(text) ?? parseUpdate(text) ?? parseOldUpdate(text) ?? parseMarkCall(text) ?? parseMarkUpdate(text);
}

/**
 * What a $10,000 account would have made copying every call on Phoenix: each
 * call gets `share` of the account as it stands at the open, at the call's
 * leverage, and pays what Phoenix would have paid.
 *
 * The result is worked out from the call's own entry and the exit its reply
 * names, not taken from the figure posted with it: those were after another
 * exchange's fees (a stopped 5x call posted −15.45% for a 3% move, so about
 * 0.045% a side). Phoenix's taker fee, 3.5 bps a side
 * (docs.phoenix.trade/phoenix/matching-engine/fees), comes off the notional
 * on the way in and the way out: 0.35% of margin at 5x. A reply without an
 * exit falls back to the posted figure. Funding is left out: it is small
 * over hours and runs both ways. A call still open counts nothing yet.
 */
export interface PaperCall {
  id: number;
  at: number;
  symbol: string;
  side: Side;
  /** The result on margin, after Phoenix's fees once paper() has worked it out. */
  pct: number | null;
  closedAt: number | null;
  how: string | null;
  entry?: number;
  exit?: number | null;
  leverage?: number;
  /** What the call made or lost on the paper account, in dollars, once paper() has run. */
  usd?: number;
}

export interface PaperResult {
  start: number;
  value: number;
  since: number | null;
  calls: number;
  closed: number;
  wins: number;
  losses: number;
  series: { at: number; value: number }[];
}

/** Phoenix's taker fee, a side, as a fraction of notional. */
export const PHOENIX_TAKER = 0.00035;

/** A closed call's result on margin, in percent, after Phoenix's fees on both sides. */
export function phoenixPct(c: PaperCall): number | null {
  const lev = c.leverage ?? 5;
  const fees = 2 * PHOENIX_TAKER * lev * 100;
  if (c.entry && c.exit) {
    const move = (c.exit / c.entry - 1) * (c.side === "short" ? -1 : 1);
    return move * lev * 100 - fees;
  }
  if (c.how === "breakeven") return -fees;
  return c.pct;
}

export function paper(calls: PaperCall[], share = 0.2, start = 10_000): PaperResult {
  for (const c of calls) if (c.closedAt != null) c.pct = phoenixPct(c);
  const done = calls.filter((c) => c.closedAt != null && c.pct != null).sort((a, b) => a.closedAt! - b.closedAt!);
  let value = start;
  const series = [{ at: calls.length ? Math.min(...calls.map((c) => c.at)) : Date.now(), value }];
  let wins = 0;
  let losses = 0;
  for (const c of done) {
    c.usd = value * share * (c.pct! / 100);
    value += c.usd;
    if (c.pct! > 0) wins++;
    else losses++;
    series.push({ at: c.closedAt!, value });
  }
  return {
    start,
    value,
    since: series[0]?.at ?? null,
    calls: calls.length,
    closed: done.length,
    wins,
    losses,
    series,
  };
}
