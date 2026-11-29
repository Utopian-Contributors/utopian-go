// Log in to Telegram once and print a new TELEGRAM_SESSION string.
//
//   node --env-file=.env scripts/telegram-login.mjs
//
// Asks for the phone number, the code Telegram sends, and the 2FA password
// if there is one. Put the printed string in production's TELEGRAM_SESSION
// only: a session used from two places at once is revoked (AUTH_KEY_DUPLICATED).
import { TelegramClient, MemoryStorage } from "@mtcute/node";
import { createInterface } from "node:readline/promises";

const rl = createInterface({ input: process.stdin, output: process.stdout });
const tg = new TelegramClient({
  apiId: Number(process.env.TELEGRAM_API_ID),
  apiHash: process.env.TELEGRAM_API_HASH,
  storage: new MemoryStorage(),
  logLevel: 1,
});

try {
  const me = await tg.start({
    phone: () => rl.question("Phone number (with +country code): "),
    code: () => rl.question("Code from Telegram: "),
    password: () => rl.question("2FA password: "),
  });
  console.log(`\nLogged in as ${me.username ?? me.displayName}. TELEGRAM_SESSION:\n`);
  console.log(await tg.exportSession());
} finally {
  rl.close();
  await tg.destroy();
}
