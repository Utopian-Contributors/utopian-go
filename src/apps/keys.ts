import { type KeyBox, envKey, openWith, sealWith } from "../social/auth";
import { base58, ed25519Public } from "../social/keys";

/**
 * The two keys the apps hold, each from the environment and never from
 * Postgres, each apart from WALLET_KEY.
 *
 *  - BASKET_KEY seals each package's wallet phrase (Packages, src/apps/balancer.ts). The rebalancer
 *    opens these and nothing else: it cannot reach a person's main wallet.
 *  - COW_BOT_KEY is the Cow Trader bot's own ed25519 seed. On Phoenix the bot
 *    is each enrolled trader account's position authority: it can place and
 *    cancel orders, and it cannot withdraw. It pays its own network fees, so
 *    its address needs a little SOL.
 *
 * Production refuses to start an app without its key; elsewhere one is made
 * once and kept in the social data dir, as WALLET_KEY is.
 */

export function sealBasket(phrase: string): KeyBox {
  return sealWith(envKey("BASKET_KEY", "basket-key"), phrase);
}

export function openBasket(box: KeyBox): string {
  return openWith(envKey("BASKET_KEY", "basket-key"), box);
}

/** A copy of the bot's seed; the caller zeroes it. */
export function botSeed(): Buffer {
  return Buffer.from(envKey("COW_BOT_KEY", "cow-bot-key"));
}

let botAddr = "";
export function botAddress(): string {
  if (!botAddr) {
    const seed = botSeed();
    try {
      botAddr = base58(ed25519Public(seed));
    } finally {
      seed.fill(0);
    }
  }
  return botAddr;
}
