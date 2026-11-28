/**
 * The picture a new account starts with: horizontal lines drawn one after
 * another, top to bottom, every line's thickness and colour its own draw from
 * a generator seeded by the name's hash. Now and then a line is a gradient
 * rather than one colour, and that gradient is dithered down to a few shades
 * so it reads as a pattern, not a blur.
 *
 * Over the lines, centred and big, sits one shape — a square, a circle, a
 * triangle or a five-pointed star, every corner rounded — made of frosted
 * glass: the lines show through it blurred, lightened, and grainy, with a lit
 * rim and a soft shadow. The kind comes from a second generator off the same
 * seed, so adding it left the lines underneath as they were.
 *
 * Drawn once, at sign-up, into the same two files an upload writes, and from
 * then on only ever served from disk: nothing draws it again on a request,
 * and an upload replaces it like any other photo. ./repaint.ts redraws
 * the ones nobody replaced when this drawing changes.
 */
import sharp from "sharp";
import { seed, type Rgb } from "./backdrop";
import { SOCIAL_BYTES, TINY_BYTES } from "./limits";

/** Cells across and down. 8 px each at 480, so every cell is one JPEG block. */
const GRID = 60;
const FULL = 480;
/** Fewest and most lines, and the thinnest one, in cells. */
const MIN_LINES = 6;
const MAX_LINES = 14;
const MIN_THICK = 2;
/** How often a line is a gradient, and how many shades a gradient is dithered to. */
const GRADIENT_ODDS = 0.28;
const LEVELS = 4;
/** Ordered-dither thresholds, a 4 × 4 Bayer matrix. */
const BAYER = [0, 8, 2, 10, 12, 4, 14, 6, 3, 11, 1, 9, 15, 7, 13, 5];

/** mulberry32: small, fast, and the same sequence everywhere for the same seed. */
function generator(start: number): () => number {
  let a = start >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function hsl(h: number, s: number, l: number): Rgb {
  const a = s * Math.min(l, 1 - l);
  const f = (n: number) => {
    const k = (n + h / 30) % 12;
    return Math.round(255 * (l - a * Math.max(-1, Math.min(k - 3, 9 - k, 1))));
  };
  return [f(0), f(8), f(4)];
}

type Line = { rows: number; from: Rgb; to: Rgb | null };

/**
 * The lines, top to bottom. Hues wander around one the name picks, so a
 * picture holds together; saturation and lightness stay off the extremes, so
 * no line is black, white, or a dead grey.
 */
function lines(name: string): Line[] {
  const next = generator(seed(name));
  const base = next() * 360;
  const colour = (): Rgb =>
    hsl((base + (next() - 0.5) * 170 + 360) % 360, 0.45 + next() * 0.4, 0.32 + next() * 0.48);
  const count = MIN_LINES + Math.floor(next() * (MAX_LINES - MIN_LINES + 1));
  // Share the rows out by weight, every line keeping its minimum.
  const weights = Array.from({ length: count }, () => 0.35 + next() ** 2 * 2);
  const total = weights.reduce((a, b) => a + b, 0);
  const spare = GRID - count * MIN_THICK;
  const rows = weights.map((w) => MIN_THICK + Math.floor((w / total) * spare));
  rows[Math.floor(next() * count)] += GRID - rows.reduce((a, b) => a + b, 0);
  return rows.map((r) => {
    const from = colour();
    return { rows: r, from, to: next() < GRADIENT_ODDS ? colour() : null };
  });
}

/** The picture at one pixel per cell, RGB. */
function cells(name: string): Buffer {
  const out = Buffer.alloc(GRID * GRID * 3);
  let y = 0;
  for (const line of lines(name)) {
    const shades: Rgb[] = [];
    if (line.to) {
      for (let i = 0; i < LEVELS; i++) {
        const t = i / (LEVELS - 1);
        shades.push([0, 1, 2].map((c) => Math.round(line.from[c] + (line.to![c] - line.from[c]) * t)) as Rgb);
      }
    }
    for (let r = 0; r < line.rows; r++, y++) {
      for (let x = 0; x < GRID; x++) {
        let px = line.from;
        if (line.to) {
          const at = (x / (GRID - 1)) * (LEVELS - 1);
          const low = Math.floor(at);
          const step = at - low > (BAYER[(y % 4) * 4 + (x % 4)] + 0.5) / 16 ? 1 : 0;
          px = shades[Math.min(LEVELS - 1, low + step)];
        }
        out.set(px, (y * GRID + x) * 3);
      }
    }
  }
  return out;
}

/** The lines alone, scaled up to 480 px with square cells, RGB. */
function linesAt480(name: string): Buffer {
  const grid = cells(name);
  const out = Buffer.alloc(FULL * FULL * 3);
  const cell = FULL / GRID;
  for (let y = 0; y < FULL; y++) {
    const row = Math.floor(y / cell) * GRID;
    for (let x = 0; x < FULL; x++) grid.copy(out, (y * FULL + x) * 3, (row + Math.floor(x / cell)) * 3, (row + Math.floor(x / cell)) * 3 + 3);
  }
  return out;
}

type Kind = "square" | "circle" | "triangle" | "star";
const KINDS: Kind[] = ["square", "circle", "triangle", "star"];
/** The shape's radius, as a share of the picture. */
const SIZE = 0.37;
/** The glass: how blurred, how much white it adds, how grainy (± in 0–255). */
const BLUR = 14;
const FROST = 0.22;
const GRAIN = 7;
/** The lit rim's width and the shadow's reach and depth, in pixels at 480. */
const RIM = 3;
const SHADOW = 14;
const SHADE = 0.28;

/**
 * Signed distance from (x, y) to a shape of radius r centred on the origin,
 * pointing up in image coordinates; negative inside. Corners are rounded by
 * drawing a shape `round` smaller and growing it back by `round`, which keeps
 * every edge smooth. After Inigo Quilez's 2D distance functions.
 */
function distance(kind: Kind, x: number, y: number, r: number, round: number): number {
  const s = r - round;
  if (kind === "circle") return Math.hypot(x, y) - r;
  if (kind === "square") {
    const b = s * 0.82;
    const qx = Math.abs(x) - b;
    const qy = Math.abs(y) - b;
    return Math.hypot(Math.max(qx, 0), Math.max(qy, 0)) + Math.min(Math.max(qx, qy), 0) - round;
  }
  // Flip y so the triangle and star point up in a picture whose y runs down.
  let px = x;
  let py = -y;
  if (kind === "triangle") {
    const k = Math.sqrt(3);
    const t = s * 0.95;
    py += t * 0.2; // sit the triangle's visual centre, not its centroid, on the point
    px = Math.abs(px) - t;
    py = py + t / k;
    if (px + k * py > 0) [px, py] = [(px - k * py) / 2, (-k * px - py) / 2];
    px -= Math.min(Math.max(px, -2 * t), 0);
    return -Math.hypot(px, py) * Math.sign(py) - round;
  }
  // Star: five points, inner radius 0.45 of the outer.
  const k1x = 0.809016994375;
  const k1y = -0.587785252292;
  const rf = 0.45;
  px = Math.abs(px);
  let d = 2 * Math.max(k1x * px + k1y * py, 0);
  px -= d * k1x;
  py -= d * k1y;
  d = 2 * Math.max(-k1x * px + k1y * py, 0);
  px -= d * -k1x;
  py -= d * k1y;
  px = Math.abs(px);
  py -= s;
  const bax = rf * -k1y;
  const bay = rf * k1x - 1;
  const h = Math.min(Math.max((px * bax + py * bay) / (bax * bax + bay * bay), 0), s);
  return Math.hypot(px - bax * h, py - bay * h) * Math.sign(py * bax - px * bay) - round;
}

/**
 * The glass shape, drawn into the 480 px lines. Inside, each pixel is the
 * blurred lines with some white and a little grain; the edge is blended by
 * how much of the pixel the shape covers, so the rounded outline stays
 * smooth. A bright rim runs just inside the edge and a shadow falls just
 * outside, down and to the right, so the glass reads as lifted off the lines.
 */
async function glass(name: string, out: Buffer): Promise<void> {
  const next = generator(seed(name) ^ 0x5bd1e995);
  const kind = KINDS[Math.floor(next() * KINDS.length)];
  const r = FULL * SIZE;
  const c = FULL / 2;
  const round = r * 0.16;
  const blurred = await sharp(out, { raw: { width: FULL, height: FULL, channels: 3 } }).blur(BLUR).raw().toBuffer();
  const grain = generator(seed(name) ^ 0x9e3779b9);
  for (let y = 0; y < FULL; y++) {
    for (let x = 0; x < FULL; x++) {
      const i = (y * FULL + x) * 3;
      const d = distance(kind, x + 0.5 - c, y + 0.5 - c, r, round);
      // The shadow: the same shape nudged down-right, fading over SHADOW px.
      const ds = distance(kind, x + 0.5 - c - 5, y + 0.5 - c - 8, r, round);
      if (d > 0 && ds < SHADOW) {
        const dark = SHADE * (1 - Math.max(0, ds) / SHADOW) ** 2;
        for (let k = 0; k < 3; k++) out[i + k] = Math.round(out[i + k] * (1 - dark));
      }
      const cover = Math.min(1, Math.max(0, 0.5 - d));
      const noise = (grain() - 0.5) * 2 * GRAIN;
      if (cover <= 0) continue;
      // Brightest at the very edge, gone RIM px in.
      const rim = d > -RIM ? 0.45 * (1 + d / RIM) : 0;
      const white = FROST + (1 - FROST) * rim;
      for (let k = 0; k < 3; k++) {
        const pane = Math.min(255, Math.max(0, blurred[i + k] + (255 - blurred[i + k]) * white + noise));
        out[i + k] = Math.round(out[i + k] + (pane - out[i + k]) * cover);
      }
    }
  }
}

/** One square, stepped down in quality until it fits, as the browser's own shrink does. */
async function encode(picture: Buffer, size: number, maxBytes: number): Promise<Buffer> {
  for (let quality = 88; quality >= 40; quality -= 8) {
    const out = await sharp(picture, { raw: { width: FULL, height: FULL, channels: 3 } })
      .resize(size, size, { kernel: "lanczos3" })
      .jpeg({ quality, mozjpeg: true })
      .toBuffer();
    if (out.length <= maxBytes) return out;
  }
  throw new Error(`avatar: a ${size}px picture does not fit in ${maxBytes} bytes`);
}

/** The profile copy (480 px) and the timeline copy (80 px), within an upload's limits. */
export async function drawAvatar(name: string): Promise<{ full: Buffer; tiny: Buffer }> {
  const picture = linesAt480(name);
  await glass(name, picture);
  const [full, tiny] = await Promise.all([encode(picture, FULL, SOCIAL_BYTES), encode(picture, 80, TINY_BYTES)]);
  return { full, tiny };
}
