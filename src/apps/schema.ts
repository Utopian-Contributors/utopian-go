import { sql } from "../social/db";

/**
 * Cow Trader's and Packages' tables, beside Social's in the same database.
 * Made or brought up to date on first use, like Social's SCHEMA.
 *
 * Nothing here holds an open key. A basket's wallet phrase is sealed under
 * BASKET_KEY (src/apps/keys.ts), an env key of its own: the rebalancer opens
 * basket wallets and nothing else, so a bug in it cannot reach anyone's main
 * wallet, whose phrase is under WALLET_KEY.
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
-- Which apps each device takes alerts from (src/apps/push.ts ALERT_APPS). A
-- device from before there was a choice said yes to the two there were.
ALTER TABLE push_subs ADD COLUMN IF NOT EXISTS apps text[] NOT NULL DEFAULT '{cow,packages}';

-- What the apps told each person: a trade, a rebalance, a gift. Shown in the
-- apps' pages and sent as a push to each of their devices.
CREATE TABLE IF NOT EXISTS app_events (
  id text PRIMARY KEY,
  name text NOT NULL REFERENCES users(name) ON DELETE CASCADE,
  app text NOT NULL,
  title text NOT NULL,
  body text NOT NULL,
  url text NOT NULL,
  at bigint NOT NULL
);
CREATE INDEX IF NOT EXISTS app_events_name_at ON app_events (name, at DESC);
-- Balancer was renamed Packages: its alerts follow.
UPDATE app_events SET app = 'packages' WHERE app = 'balancer';

-- Mark's channel, one row per message the parser understood
-- (src/apps/cow/signals.ts). id is the Telegram message id.
CREATE TABLE IF NOT EXISTS cow_signals (
  id integer PRIMARY KEY,
  at bigint NOT NULL,
  kind text NOT NULL,
  call_id integer,
  symbol text NOT NULL,
  body jsonb NOT NULL,
  done boolean NOT NULL DEFAULT false
);
CREATE INDEX IF NOT EXISTS cow_signals_call ON cow_signals (call_id);
CREATE INDEX IF NOT EXISTS cow_signals_todo ON cow_signals (id) WHERE NOT done;

-- Who has turned Cow Trader on. The money is in their own Phoenix account,
-- owned by their own wallet; the bot is only its position authority.
CREATE TABLE IF NOT EXISTS cow_accounts (
  name text PRIMARY KEY REFERENCES users(name) ON DELETE CASCADE,
  address text NOT NULL,
  state text NOT NULL DEFAULT 'on',
  deposited numeric NOT NULL DEFAULT 0,
  withdrawn numeric NOT NULL DEFAULT 0,
  equity numeric,
  equity_at bigint,
  peak numeric,
  day_start numeric,
  day_at bigint,
  created bigint NOT NULL
);

-- What the bot did for each person on each call.
CREATE TABLE IF NOT EXISTS cow_positions (
  name text NOT NULL REFERENCES users(name) ON DELETE CASCADE,
  call_id integer NOT NULL,
  symbol text NOT NULL,
  side text NOT NULL,
  size numeric NOT NULL,
  entry numeric NOT NULL,
  stop numeric NOT NULL,
  status text NOT NULL,
  opened bigint NOT NULL,
  closed bigint,
  exit numeric,
  pnl numeric,
  note text,
  PRIMARY KEY (name, call_id)
);
CREATE INDEX IF NOT EXISTS cow_positions_open ON cow_positions (call_id) WHERE status = 'open';

-- Who has paid to unlock Cow Trader's open positions and latest calls
-- (src/apps/cow/engine.ts unlock): a month at a time, in USDC, to
-- TREASURY_WALLET. until is when the month paid for runs out; paid,
-- signature and at are the latest payment's.
CREATE TABLE IF NOT EXISTS cow_access (
  name text PRIMARY KEY REFERENCES users(name) ON DELETE CASCADE,
  paid numeric NOT NULL,
  signature text NOT NULL,
  at bigint NOT NULL
);
-- From when an unlock was once and for good: a row from then has a month from its payment.
ALTER TABLE cow_access ADD COLUMN IF NOT EXISTS until bigint;
UPDATE cow_access SET until = at + 2592000000 WHERE until IS NULL;
CREATE INDEX IF NOT EXISTS cow_access_until ON cow_access (until);

-- A package bought on Packages (src/apps/balancer.ts): its own wallet, sealed under BASKET_KEY.
-- owner is null while a gift link waits to be claimed; gift_from is who paid.
CREATE TABLE IF NOT EXISTS bal_holdings (
  id text PRIMARY KEY,
  owner text REFERENCES users(name) ON DELETE SET NULL,
  basket text NOT NULL,
  address text NOT NULL UNIQUE,
  box jsonb NOT NULL,
  status text NOT NULL,
  deposited numeric NOT NULL,
  fee numeric NOT NULL,
  value numeric,
  value_at bigint,
  rebalanced bigint,
  gift_from text REFERENCES users(name) ON DELETE SET NULL,
  gift_hash text UNIQUE,
  gift_until bigint,
  note text,
  created bigint NOT NULL
);
CREATE INDEX IF NOT EXISTS bal_holdings_owner ON bal_holdings (owner);
-- Each package's suggested split, searched for daily (src/apps/tune.ts):
-- whole percents, and how it and equal shares did on the held-back days.
CREATE TABLE IF NOT EXISTS pkg_defaults (
  basket text PRIMARY KEY,
  weights jsonb NOT NULL,
  equal boolean NOT NULL,
  test real NOT NULL,
  equal_test real NOT NULL,
  at bigint NOT NULL
);
-- The shares a buyer chose (fractions, one per asset); null for equal parts.
ALTER TABLE bal_holdings ADD COLUMN IF NOT EXISTS weights jsonb;
CREATE INDEX IF NOT EXISTS bal_holdings_from ON bal_holdings (gift_from);
-- USDC a sale has paid out so far, confirmed on chain; null where a sale
-- predates it (or was reopened), so its total is not known.
ALTER TABLE bal_holdings ADD COLUMN IF NOT EXISTS paid numeric;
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
