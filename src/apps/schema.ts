import { sql } from "../social/db";

/**
 * The apps' tables, beside Social's in the same database. Made or brought
 * up to date on first use, like Social's SCHEMA.
 */
const SCHEMA = `
-- Every device that said yes to alerts: one row per push subscription.
CREATE TABLE IF NOT EXISTS push_subs (
  endpoint text PRIMARY KEY,
  name text NOT NULL REFERENCES users(name) ON DELETE CASCADE,
  p256dh text NOT NULL,
  auth text NOT NULL,
  at bigint NOT NULL
);
CREATE INDEX IF NOT EXISTS push_subs_name ON push_subs (name);
-- Which apps each device takes alerts from (src/apps/push.ts ALERT_APPS).
ALTER TABLE push_subs ADD COLUMN IF NOT EXISTS apps text[] NOT NULL DEFAULT '{}';
`;

let ready: Promise<void> | null = null;

export function appSchema(): Promise<void> {
  ready ??= sql(SCHEMA).then(
    () => undefined,
    (err) => {
      ready = null;
      throw err;
    },
  );
  return ready;
}
