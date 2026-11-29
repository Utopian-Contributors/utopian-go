import { closePool, sql } from "../../social/db";
import { loadTokenSnapshot } from "../../lib/tokens/store";
import { postSignal } from "./social";

/**
 * Post the signals since a time as @cowtrader, oldest first, each dated when
 * it happened (the engine posts new ones by itself):
 *
 *   npm run build:server && node --env-file=.env dist/apps/cow/posts.js 2026-11-29T00:00:00Z
 *
 * A signal already posted is skipped, so it is safe to run again.
 */
async function main(): Promise<void> {
  const since = Date.parse(process.argv[2] ?? "");
  if (!Number.isFinite(since)) throw new Error("Pass the time to post from, e.g. 2026-11-29T00:00:00Z");
  // Without the index no ticker resolves, and a post's $tickers would stay plain text.
  if (!loadTokenSnapshot()) throw new Error("No token index snapshot here: run this where the server runs.");
  const rows = await sql<{ id: number }>("SELECT id FROM cow_signals WHERE at >= $1 ORDER BY at, id", [since]);
  let posted = 0;
  for (const r of rows) if (await postSignal(r.id, false)) posted++;
  console.log(`[cow] ${rows.length} signals since ${new Date(since).toISOString()}, ${posted} posted`);
}

main()
  .catch((err) => {
    console.error("[cow] posting failed:", err);
    process.exitCode = 1;
  })
  .finally(() => closePool());
