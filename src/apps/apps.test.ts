import assert from "node:assert/strict";
import { test } from "node:test";
import { BASKETS, despike, simulate, targetsOf, weightsFrom } from "./baskets";
import { paper, parseSignal } from "./cow/signals";
import { validSubscription } from "./push";
import { postText } from "./cow/social";

const CALL = `🔴 XRPUSDT  ·  SHORT  ·  x5

Entry   0.97542
Stop    1.0047   (-3.00%)

TP1     0.9608   (+1.50%)
TP2     0.9462   (+3.00%)
TP3     0.9266   (+5.01%)

🤖 Mark's call #185 · live on markaitrader.com
After TP1 the stop moves to 0.9803, just behind entry. The whole position runs to TP3 or the stop.`;

test("a call is read whole", () => {
  const s = parseSignal(CALL);
  assert.deepEqual(s, {
    kind: "call",
    symbol: "XRP",
    side: "short",
    leverage: 5,
    entry: 0.97542,
    stop: 1.0047,
    targets: [0.9608, 0.9462, 0.9266],
    number: 185,
    breakeven: 0.9803,
  });
});

test("a call with its stop on the wrong side is refused", () => {
  assert.equal(parseSignal(CALL.replace("Stop    1.0047", "Stop    0.9")), null);
  assert.equal(parseSignal(CALL.replace("TP3     0.9266", "TP3     1.2")), null);
});

test("each kind of reply is read", () => {
  const tp1 = parseSignal(`🔥 ADAUSDT SHORT — TP1 reached

📉 0.1507 → 0.1484  (+7.63% on margin at x5, still open)
🛡 Stop moves to 0.1515, just behind entry.`);
  assert.deepEqual(tp1, { kind: "update", symbol: "ADA", side: "short", outcome: { kind: "target", n: 1, stop: 0.1515, pct: 7.63 } });

  const stopped = parseSignal(`⛔️ SUIUSDT SHORT — stopped

-15.45% on margin after fees  (x5)
📈 0.6665 → 0.6865  (+3.00% price)`);
  assert.deepEqual(stopped, { kind: "update", symbol: "SUI", side: "short", outcome: { kind: "closed", how: "stopped", pct: -15.45, exit: 0.6865 } });

  const timed = parseSignal(`⏱ AAVEUSDT SHORT — closed

+12.37% on margin after fees  (x5)
📉 95.858 → 93.4005  (-2.56% price)`);
  assert.equal(timed?.kind === "update" && timed.outcome.kind === "closed" && timed.outcome.how, "timed");

  const tp3 = parseSignal(`🔥🔥🔥 SOLUSDT SHORT — TP3 hit

💰 +25.00% on margin  (x5)
📉 68.910 → 65.465  (-5.00% price)`);
  assert.equal(tp3?.kind === "update" && tp3.outcome.kind === "closed" && tp3.outcome.how, "tp3");

  const flat = parseSignal(`🛡 SOLUSDT SHORT — back at entry

TP1 was hit, then price returned to 68.085. Closed flat (fees only).`);
  assert.deepEqual(flat, { kind: "update", symbol: "SOL", side: "short", outcome: { kind: "closed", how: "breakeven", pct: null, exit: 68.085 } });
});

test("whale and open-interest alerts move nothing", () => {
  assert.equal(parseSignal("🐋 WHALE ALERT\n\n🟢 OPENED ETH LONG · $26.7M @ 1,738 · 25x"), null);
  assert.equal(parseSignal("⚡ $UNI · 🟢 Longs piling in\nOpen interest +2.3% in 15m ($81M)"), null);
});

test("the paper record compounds a fifth per call, after Phoenix's fees", () => {
  // A short from 100 to 98 at 5x: +10% on margin, less 0.35% in fees.
  // A short stopped from 100 at 103: −15%, less 0.35%.
  const r = paper([
    { id: 1, at: 0, symbol: "A", side: "short", pct: 9.9, closedAt: 1, how: "timed", entry: 100, exit: 98, leverage: 5 },
    { id: 2, at: 0, symbol: "B", side: "short", pct: -15.45, closedAt: 2, how: "stopped", entry: 100, exit: 103, leverage: 5 },
    { id: 3, at: 0, symbol: "C", side: "short", pct: null, closedAt: null, how: null, entry: 100, leverage: 5 },
    { id: 4, at: 0, symbol: "D", side: "long", pct: null, closedAt: 3, how: "breakeven", leverage: 5 },
  ]);
  assert.equal(r.start, 10_000);
  assert.equal(r.closed, 3);
  assert.equal(r.wins, 1);
  assert.equal(r.losses, 2);
  const want = 10_000 * (1 + 0.2 * 0.0965) * (1 - 0.2 * 0.1535) * (1 - 0.2 * 0.0035);
  assert.ok(Math.abs(r.value - want) < 1e-6, `${r.value} vs ${want}`);
});

test("rebalancing sells the winner and buys the laggard", () => {
  // Two assets: A doubles, B stays. Held: 500×2 + 500 = 1500.
  const days = [
    [1, 1],
    [2, 1],
  ];
  const r = simulate(days, 0.25, 0);
  assert.equal(r.held[1], 1500);
  assert.equal(r.values[1], 1500);
  assert.equal(r.rebalances, 1);
  // A then falls back: rebalanced, half of 1500 was in A at 2, so 375 units of A… worth 375 at 1, plus 750 in B.
  const back = simulate([...days, [1, 1]], 0.25, 0);
  assert.equal(back.held[2], 1000);
  assert.equal(back.values[2], 1125);
});

test("a one-day spike in a thin pool is dropped", () => {
  const c = [10, 10.2, 30, 10.1, 10.3].map((close, i) => ({ time: i, close }));
  assert.deepEqual(
    despike(c).map((x) => x.close),
    [10, 10.2, 10.1, 10.3],
  );
});

test("only real push services are accepted", () => {
  const keys = { p256dh: "B".repeat(87), auth: "a".repeat(22) };
  assert.ok(validSubscription({ endpoint: "https://fcm.googleapis.com/fcm/send/abc", keys }));
  assert.ok(validSubscription({ endpoint: "https://web.push.apple.com/QK1", keys }));
  assert.equal(validSubscription({ endpoint: "https://evil.example/hook", keys }), null);
  assert.equal(validSubscription({ endpoint: "http://fcm.googleapis.com/x", keys }), null);
});

test("the older format before Sep 28 is read too", () => {
  const call = parseSignal(`🔴 DOTUSDT  ·  SHORT
━━━━━━━━━━━━━━━━
Entry   1.248
Stop    1.285   (-3.00%)

TP1     1.229   (+1.50%)
TP2     1.210   (+3.00%)
TP3     1.185   (+5.00%)

⚡️ Leverage  x5
🎯 Short pressure — funding -0.06%/day`);
  assert.equal(call?.kind === "call" && `${call.symbol} ${call.side} x${call.leverage} ${call.targets.length}`, "DOT short x5 3");
  assert.deepEqual(parseSignal(`🔥 TP1 HIT — NEARUSDT 🔥
━━━━━━━━━━━━━━━━
💰 Profit: +7.50%  (x5)
📈 Move: +1.50%  ·  5.204 → 5.282`), { kind: "update", symbol: "NEAR", side: null, outcome: { kind: "target", n: 1, stop: null, pct: 7.5 } });
  assert.deepEqual(parseSignal(`⛔️ STOPPED — NEARUSDT
━━━━━━━━━━━━━━━━
📉 -15.00%  (x5)  ·  5.386 → 5.224
Risk managed. On to the next.`), { kind: "update", symbol: "NEAR", side: null, outcome: { kind: "closed", how: "stopped", pct: -15, exit: 5.224 } });
  const tp3 = parseSignal(`🔥🔥🔥 TP3 HIT — SUIUSDT 🔥🔥🔥
━━━━━━━━━━━━━━━━
💰 Profit: +25.00%  (x5)
📈 Move: +5.00%  ·  1.199 → 1.259`);
  assert.equal(tp3?.kind === "update" && tp3.outcome.kind === "closed" && tp3.outcome.pct, 25);
});

test("a buyer's shares are whole percents, 5 to 70 each, adding to 100", () => {
  const hw = BASKETS.find((b) => b.id === "hardware")!;
  assert.deepEqual(weightsFrom(hw, "40,20,20,20").weights, [0.4, 0.2, 0.2, 0.2]);
  assert.deepEqual(weightsFrom(hw, [25, 25, 25, 25]).weights, [0.25, 0.25, 0.25, 0.25]);
  assert.equal(weightsFrom(hw, undefined).weights, null);
  assert.ok(weightsFrom(hw, "50,20,20,20").error, "adds to 110");
  assert.ok(weightsFrom(hw, "85,5,5,5").error, "one over 70");
  assert.ok(weightsFrom(hw, "40,20,20").error, "one missing");
  assert.ok(weightsFrom(hw, "40.5,19.5,20,20").error, "not whole");
  assert.deepEqual(targetsOf(hw, null), [0.25, 0.25, 0.25, 0.25]);
});

test("the backtest holds the shares it is given", () => {
  // Two assets, 75/25: A doubles, so it is sold back down to 75%.
  const r = simulate([[1, 1], [2, 1]], 0.05, 0, [0.75, 0.25]);
  assert.equal(r.values[1], 1750);
  assert.equal(r.held[1], 1750);
  assert.equal(r.rebalances, 1);
});

test("Cow Trader's posts say the trade, and nothing for a target reached", () => {
  const call = parseSignal(CALL) as Parameters<typeof postText>[0];
  assert.equal(postText(call, null), "Opened a short on $XRP at 0.97542, 5x.");
  assert.equal(
    postText(call, { kind: "closed", how: "tp3", pct: 25.0, exit: 0.9266 }),
    "Closed the $XRP short at 0.9266: +25.0% on margin. Last target hit.",
  );
  assert.equal(postText(call, { kind: "closed", how: "stopped", pct: null, exit: 1.0047 })?.startsWith("Closed the $XRP short at 1.0047: −15.0%"), true);
  assert.equal(postText(call, { kind: "target", n: 1, stop: null, pct: null }), null);
});
