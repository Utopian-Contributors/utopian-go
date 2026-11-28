import { closePool } from "../../social/db";
import { backfill } from "./telegram";

/**
 * Seed cow_signals with the channel's whole history, for the paper record:
 *
 *   npm run build:server && node --env-file=.env dist/apps/cow/backfill.js
 *
 * Every message kept is marked done, so the engine never trades history.
 * Run it where no listener (COW_LISTEN=1) is using the same Telegram session.
 */
backfill()
  .then((r) => {
    console.log(`[cow] read ${r.read} messages from ${r.from ? new Date(r.from).toISOString() : "—"}, kept ${r.kept} new calls and results`);
  })
  .catch((err) => {
    console.error("[cow] backfill failed:", err);
    process.exitCode = 1;
  })
  .finally(() => closePool());
