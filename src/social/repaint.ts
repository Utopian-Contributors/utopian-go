/**
 * Redraws every account's default profile picture (./avatar.ts) and bumps its
 * avatar_rev, so the ?v= on every cached copy moves on.
 *
 * Safe to run again: a picture that is already the current default is
 * skipped. Only pictures nobody chose are touched: an account with no file at all, or
 * one whose file is still byte for byte the earlier default, the head and
 * shoulders over the name's gradient, which `previous` below still draws. An
 * uploaded photo never matches it, so it stays.
 *
 *   npm run build:server && node --env-file=.env dist/social/repaint.js [--dry]
 */
import sharp from "sharp";
import { readFileSync } from "fs";
import { Client } from "pg";
import { drawAvatar } from "./avatar";
import { backdrop, palette, type Rgb } from "./backdrop";
import { databaseUrl } from "./db";
import { SOCIAL_BYTES } from "./limits";
import { avatarFile, writeAvatar } from "./store";

const css = ([r, g, b]: Rgb) => `rgb(${r},${g},${b})`;

/** The default before the lines: the 480 px copy, exactly as sign-up drew it. */
async function previous(name: string): Promise<Buffer> {
  const size = 480;
  const pixels = Buffer.alloc(size * size * 4);
  backdrop(name, size, size, pixels);
  const figure = css(palette(name).figure);
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${size}" height="${size}" viewBox="0 0 480 480">
    <circle cx="240" cy="200" r="92" fill="${figure}"/>
    <path d="M70 480c10-110 80-170 170-170s160 60 170 170z" fill="${figure}"/>
  </svg>`;
  for (let quality = 88; quality >= 40; quality -= 8) {
    const out = await sharp(pixels, { raw: { width: size, height: size, channels: 4 } })
      .composite([{ input: Buffer.from(svg) }])
      .jpeg({ quality, mozjpeg: true })
      .toBuffer();
    if (out.length <= SOCIAL_BYTES) return out;
  }
  throw new Error("previous default does not fit");
}

async function main(): Promise<void> {
  const dry = process.argv.includes("--dry");
  const client = new Client({ connectionString: databaseUrl() });
  await client.connect();
  try {
    const { rows } = await client.query<{ name: string; avatar_rev: number }>(
      "SELECT name, avatar_rev FROM users ORDER BY name",
    );
    let redrawn = 0;
    let current = 0;
    const kept: string[] = [];
    for (const { name, avatar_rev } of rows) {
      const file = avatarFile(name);
      const pic = await drawAvatar(name);
      const bytes = file ? readFileSync(file) : null;
      if (bytes?.equals(pic.full)) {
        current++;
        continue;
      }
      if (bytes && !bytes.equals(await previous(name))) {
        kept.push(`${name} (rev ${avatar_rev})`);
        continue;
      }
      redrawn++;
      if (dry) continue;
      writeAvatar(name, pic.full, pic.tiny);
      await client.query("UPDATE users SET avatar_rev = avatar_rev + 1 WHERE name = $1", [name]);
    }
    console.log(
      `${dry ? "would redraw" : "redrew"} ${redrawn} of ${rows.length}; ${current} already current; kept ${kept.length} uploaded`,
    );
    if (kept.length) console.log(`kept: ${kept.join(", ")}`);
  } finally {
    await client.end();
  }
}

main().catch((err: unknown) => {
  console.error(err);
  process.exit(1);
});
