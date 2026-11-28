/**
 * The land round Rally's two newer courses: the Mountains' peaks, and the
 * Desert's mesas, dunes, palms and oasis; the tunnels on both (bored through
 * a mountain on one, a mesa on the other), lit inside; and the highways'
 * sign gantries. Built once a course, from the course itself, clear of its
 * road.
 */
import { Geo, rgb } from "./gl.js";
import { at, cone, nearRoad, random } from "./scene.js";

/** @typedef {import("../../src/social/rallyTrack.ts").Track} Track */

/** p + a·u + b·v. @param {number[]} p @param {number[]} u @param {number} a @param {number[]} [v] @param {number} [b] */
const off = (p, u, a, v = [0, 0, 0], b = 0) => [p[0] + u[0] * a + v[0] * b, p[1] + u[1] * a + v[1] * b, p[2] + u[2] * a + v[2] * b];

/* ---------- Tunnels ---------- */

/** The tunnel's inside: walls up from beside the barriers, an arch over. Half its width and the height of its walls and its crown. */
const TW = 8.2;
const WALL = 4.4;
const CROWN = 8.6;
/** Points across the tunnel's inside, in the road's terms (across, up), left to right. */
const INSIDE = (() => {
  const pts = [[-TW, -0.4], [-TW, WALL]];
  for (let k = 1; k < 8; k++) {
    const a = Math.PI - (k / 8) * Math.PI;
    pts.push([TW * Math.cos(a), WALL + (CROWN - WALL) * Math.sin(a)]);
  }
  pts.push([TW, WALL], [TW, -0.4]);
  return pts;
})();

/**
 * The tunnels: each a run of the course under a mountain (or a mesa), its
 * inside tiled and lit by a row of lights each side of its crown, its
 * outside the land it is bored through, a cliff at each mouth with a
 * concrete portal round it. Returns the rock and the tunnels' insides, the
 * lights (glowing), and where the light comes from.
 * @param {Track} tr
 */
export function tunnels(tr) {
  const rock = new Geo();
  const lights = new Geo();
  /** @type {number[][]} */
  const lamps = [];
  const desert = tr.course === "desert";
  const rand = random(tr.n);
  // Runs of tunnel along the lap.
  /** @type {number[][]} */
  const runs = [];
  for (let i = 0; i < tr.n; i++) {
    if (!tr.tunnel[i] || (i > 0 && tr.tunnel[i - 1])) continue;
    let j = i;
    while (j + 1 < tr.n && tr.tunnel[j + 1]) j++;
    runs.push([i, j + 1]);
  }
  const tile = rgb("#c9c6bc");
  const tile2 = rgb("#bdbab0");
  const vault = rgb("#55585e");
  const portal = rgb("#a6a39a");
  const glow = rgb("#ffe3ad");
  const STRATA = ["#c4673f", "#d58b55", "#b9563a", "#dca06a", "#c97446"].map(rgb);
  for (const [i0, i1] of runs) {
    // The land over it: a ridge as high as `H` over the road, falling to the ground `R` out each side.
    const len = i1 - i0;
    const phase = rand() * 10;
    /** The outside, across, at sample i, in the world: K points matching INSIDE's. @param {number} i */
    const outside = (i) => {
      const q = at(tr, i);
      const lv = Math.hypot(q.r[0], q.r[2]) || 1;
      const R = [q.r[0] / lv, 0, q.r[2] / lv];
      const f = (i - i0) / len;
      const H = desert ? 30 + 6 * Math.sin(phase + f * 5) : 30 + 9 * Math.sin(phase + f * 7) + 6 * Math.sin(phase * 2 + f * 13);
      const reach = desert ? 46 : 58 + 10 * Math.sin(phase + f * 4);
      return INSIDE.map((_, k) => {
        const t = k / (INSIDE.length - 1);
        const x = (t * 2 - 1) * reach;
        // A mountain's ridge rises to a crest; a mesa's sides are steep, its top flat.
        const lift = desert ? Math.min(1, (1 - Math.abs(t * 2 - 1)) * 3.2) : Math.sin(Math.PI * t) ** 0.8;
        const top = q.p[1] + Math.max(CROWN + 1.5, H * lift);
        const y = tr.ground + (top - tr.ground) * (desert ? 1 : Math.min(1, lift * 1.6));
        return [q.p[0] + R[0] * x, k === 0 || k === INSIDE.length - 1 ? tr.ground : y, q.p[2] + R[2] * x];
      });
    };
    /** The inside, across, at sample i. @param {number} i */
    const inside = (i) => {
      const q = at(tr, i);
      return INSIDE.map(([u, h]) => off(q.p, q.r, u, q.n, h));
    };
    for (let i = i0; i < i1; i += 2) {
      const j = Math.min(i1, i + 2);
      const a = inside(i);
      const b = inside(j);
      const A = outside(i);
      const B = outside(j);
      for (let k = 0; k + 1 < INSIDE.length; k++) {
        // Inside: tiles low on the walls, the vault dark above.
        const col = k === 0 || k === INSIDE.length - 2 ? (Math.floor(i / 6) % 2 ? tile : tile2) : vault;
        rock.quad(a[k], b[k], b[k + 1], a[k + 1], col);
        // Outside: a mountain's rock, snow on its crest; a mesa's bands of red.
        const h = (A[k][1] + A[k + 1][1]) / 2 - tr.ground;
        const out = desert ? STRATA[Math.max(0, Math.floor(h / 5)) % STRATA.length] : h > 30 ? rgb("#eef1f5") : Math.floor(i / 10 + k) % 2 ? rgb("#7e776c") : rgb("#8a8378");
        rock.quad(A[k], A[k + 1], B[k + 1], B[k], out);
      }
      // The lights: a strip each side of the crown, a few metres on, a few off.
      if (i % 6 === 0) {
        const q = at(tr, i);
        const r = at(tr, i + 4);
        for (const side of [-1, 1]) {
          const u0 = side * TW * 0.5;
          const u1 = side * TW * 0.62;
          const h0 = WALL + (CROWN - WALL) * Math.sqrt(1 - 0.25) - 0.12;
          const h1 = WALL + (CROWN - WALL) * Math.sqrt(1 - 0.62 * 0.62) - 0.12;
          lights.quad(off(q.p, q.r, u0, q.n, h0), off(q.p, q.r, u1, q.n, h1), off(r.p, r.r, u1, r.n, h1), off(r.p, r.r, u0, r.n, h0), glow);
        }
      }
      if ((i - i0) % 24 === 12) {
        const q = at(tr, i);
        lamps.push([...off(q.p, q.n, CROWN - 1.6), 0.55]);
      }
    }
    // Each mouth: the cliff face from the portal out to the land's edge, and a concrete frame round the arch.
    for (const [i, facing] of [[i0, -1], [i1, 1]]) {
      const a = inside(i);
      const A = outside(i);
      const q = at(tr, i);
      for (let k = 0; k + 1 < INSIDE.length; k++) {
        const h = (A[k][1] + A[k + 1][1]) / 2 - tr.ground;
        const col = desert ? STRATA[Math.max(0, Math.floor(h / 5)) % STRATA.length] : rgb("#736d63");
        rock.quad(a[k], a[k + 1], A[k + 1], A[k], col);
        // The portal: a band round the arch, standing proud of the cliff.
        const lip = 1.4;
        const p0 = a[k];
        const p1 = a[k + 1];
        const o0 = off(p0, q.t, facing * 0.5);
        const o1 = off(p1, q.t, facing * 0.5);
        const [u0, h0] = INSIDE[k];
        const [u1, h1] = INSIDE[k + 1];
        const grow = (/** @type {number} */ u, /** @type {number} */ h) => {
          const m = Math.hypot(u, h - WALL * 0.6) || 1;
          return [(u / m) * lip, ((h - WALL * 0.6) / m) * lip];
        };
        const [du0, dh0] = grow(u0, h0);
        const [du1, dh1] = grow(u1, h1);
        const e0 = off(off(o0, q.r, du0), q.n, dh0);
        const e1 = off(off(o1, q.r, du1), q.n, dh1);
        rock.quad(o0, o1, e1, e0, portal);
        rock.quad(p0, p1, o1, o0, portal);
      }
    }
  }
  return { rock, lights, lamps };
}

/* ---------- The Mountains ---------- */

/**
 * Peaks all round the course and in the space inside it: rough cones of
 * rock, the tall ones capped with snow. Clear of the road by more than their
 * own reach, so none stands in it or pokes into a tunnel.
 * @param {Track} tr
 */
export function peaks(tr) {
  const g = new Geo();
  const near = nearRoad(tr);
  const rand = random(31);
  const box = bounds(tr);
  /** @type {number[][]} */
  const spots = [];
  const rocks = ["#7a746b", "#857e74", "#6f6a63"].map(rgb);
  const snow = rgb("#f1f4f8");
  for (let tries = 0; tries < 1400 && spots.length < 70; tries++) {
    const far = rand() < 0.55;
    const x = box.x0 - (far ? 900 : 200) + rand() * (box.x1 - box.x0 + (far ? 1800 : 400));
    const z = box.z0 - (far ? 900 : 200) + rand() * (box.z1 - box.z0 + (far ? 1800 : 400));
    if (near(x, z, 120)) continue;
    const d = distance(tr, x, z);
    const r = Math.min(d - 40, 80 + rand() * 260);
    if (r < 70) continue;
    if (spots.some(([sx, sz, sr]) => Math.hypot(sx - x, sz - z) < (sr + r) * 0.55)) continue;
    spots.push([x, z, r]);
    const h = r * (0.55 + rand() * 0.55);
    peak(g, x, tr.ground, z, r, h, rocks[Math.floor(rand() * rocks.length)], snow, rand);
  }
  return { geo: g, taken: (/** @type {number} */ x, /** @type {number} */ z) => spots.some(([sx, sz, sr]) => Math.hypot(sx - x, sz - z) < sr * 0.9) };
}

/**
 * One peak: a ring at its foot, another two-fifths up, the summit; every
 * point a little out of true, so no two look alike. Snow on its upper part
 * when it is tall enough to hold it.
 * @param {Geo} g @param {number} x @param {number} y @param {number} z @param {number} r @param {number} h
 * @param {number[]} rock @param {number[]} snow @param {() => number} rand
 */
function peak(g, x, y, z, r, h, rock, snow, rand) {
  const n = 9;
  const tip = [x + (rand() - 0.5) * r * 0.25, y + h, z + (rand() - 0.5) * r * 0.25];
  const foot = [];
  const mid = [];
  const line = [];
  for (let i = 0; i < n; i++) {
    const a = (i / n) * Math.PI * 2;
    const f = 0.75 + rand() * 0.45;
    foot.push([x + Math.cos(a) * r * f, y, z + Math.sin(a) * r * f]);
    const m = 0.42 + rand() * 0.15;
    mid.push([x + (tip[0] - x) * 0.4 + Math.cos(a) * r * f * m, y + h * (0.38 + rand() * 0.1), z + (tip[2] - z) * 0.4 + Math.sin(a) * r * f * m]);
    // The snow line: two-thirds up.
    const s = 0.62 + rand() * 0.08;
    line.push([mid[i][0] + (tip[0] - mid[i][0]) * s * 0.6, mid[i][1] + (tip[1] - mid[i][1]) * s * 0.6, mid[i][2] + (tip[2] - mid[i][2]) * s * 0.6]);
  }
  const capped = h > 110;
  for (let i = 0; i < n; i++) {
    const j = (i + 1) % n;
    g.quad(foot[i], foot[j], mid[j], mid[i], rock);
    g.quad(mid[i], mid[j], line[j], line[i], capped ? snow : rock);
    g.tri(line[i], line[j], tip, capped ? snow : rock);
  }
}

/* ---------- The Desert ---------- */

/**
 * The desert round the course: mesas of banded red rock, low dunes, and an
 * oasis or two by the road, a pool ringed with grass and palms, a few mud
 * houses whose windows light up at night. Palms line the start.
 * @param {Track} tr
 */
export function desert(tr) {
  const g = new Geo();
  const water = new Geo();
  const lit = new Geo();
  const unlit = new Geo();
  const near = nearRoad(tr);
  const rand = random(41);
  const box = bounds(tr);
  const y = tr.ground;
  /** Taken ground: [x, z, r]. @type {number[][]} */
  const spots = [];
  const free = (/** @type {number} */ x, /** @type {number} */ z, /** @type {number} */ r) => !spots.some(([sx, sz, sr]) => Math.hypot(sx - x, sz - z) < sr + r);

  // The oases: beside the road, where it is clear for 50 m round.
  /** @type {number[][]} */
  const lamps = [];
  let oases = 0;
  for (let i = Math.floor(tr.n * 0.62); i < tr.n * 1.6 && oases < 2; i += 37) {
    const q = at(tr, i);
    for (const side of [-1, 1]) {
      const lv = Math.hypot(q.r[0], q.r[2]) || 1;
      const ox = q.p[0] + (q.r[0] / lv) * side * 82;
      const oz = q.p[2] + (q.r[2] / lv) * side * 82;
      if (near(ox, oz, 58) || !free(ox, oz, 60)) continue;
      oasis(g, water, lit, unlit, ox, y, oz, rand, lamps);
      spots.push([ox, oz, 52]);
      oases++;
      i += 900;
      break;
    }
  }
  // Mesas: big and far, smaller nearer.
  const STRATA = ["#c4673f", "#d58b55", "#b9563a", "#dca06a", "#c97446"].map(rgb);
  for (let tries = 0; tries < 900 && spots.length < 40; tries++) {
    const far = rand() < 0.6;
    const x = box.x0 - (far ? 900 : 200) + rand() * (box.x1 - box.x0 + (far ? 1800 : 400));
    const z = box.z0 - (far ? 900 : 200) + rand() * (box.z1 - box.z0 + (far ? 1800 : 400));
    if (near(x, z, 60)) continue;
    const r = Math.min(distance(tr, x, z) - 35, 25 + rand() * 110);
    if (r < 22 || !free(x, z, r)) continue;
    spots.push([x, z, r]);
    mesa(g, x, y, z, r, 18 + rand() * 50, STRATA, rand);
  }
  // Dunes: low, smooth swells of sand.
  const sand = rgb("#d2b47c");
  const sand2 = rgb("#c9aa72");
  for (let tries = 0; tries < 600; tries++) {
    const x = box.x0 - 400 + rand() * (box.x1 - box.x0 + 800);
    const z = box.z0 - 400 + rand() * (box.z1 - box.z0 + 800);
    const r = 18 + rand() * 30;
    if (near(x, z, r + 20) || !free(x, z, r)) continue;
    spots.push([x, z, r * 0.8]);
    dune(g, x, y, z, r, 2.5 + rand() * 5, rand() < 0.5 ? sand : sand2, rand);
    if (spots.length > 110) break;
  }
  // Palms along the start, both sides.
  const s0 = Math.round(tr.start);
  for (let k = -90; k < 160; k += 22) {
    const q = at(tr, s0 + k);
    for (const side of [-1, 1]) {
      const lv = Math.hypot(q.r[0], q.r[2]) || 1;
      const d = 14 + rand() * 4;
      palm(g, q.p[0] + (q.r[0] / lv) * side * d, y, q.p[2] + (q.r[2] / lv) * side * d, 8 + rand() * 4 + (q.p[1] - y), rand);
    }
  }
  return { geo: g, water, lit, unlit, lamps, taken: (/** @type {number} */ x, /** @type {number} */ z) => spots.some(([sx, sz, sr]) => Math.hypot(sx - x, sz - z) < sr) };
}

/**
 * A mesa: a flat-topped block of rock in bands of red, its sides steep and
 * its outline rough.
 * @param {Geo} g @param {number} x @param {number} y @param {number} z @param {number} r @param {number} h @param {number[][]} bands @param {() => number} rand
 */
function mesa(g, x, y, z, r, h, bands, rand) {
  const n = 10;
  const rim = [];
  for (let i = 0; i < n; i++) {
    const a = (i / n) * Math.PI * 2;
    const f = 0.7 + rand() * 0.4;
    rim.push([Math.cos(a) * r * f, Math.sin(a) * r * f]);
  }
  const layers = Math.max(2, Math.round(h / 9));
  for (let l = 0; l < layers; l++) {
    const y0 = y + (l / layers) * h;
    const y1 = y + ((l + 1) / layers) * h;
    // A little narrower as it rises, and a ledge now and then.
    const k0 = 1.12 - (l / layers) * 0.18;
    const k1 = 1.12 - ((l + 1) / layers) * 0.18;
    const col = bands[(((l + Math.floor(x)) % bands.length) + bands.length) % bands.length];
    for (let i = 0; i < n; i++) {
      const [ax, az] = rim[i];
      const [bx, bz] = rim[(i + 1) % n];
      g.quad([x + ax * k0, y0, z + az * k0], [x + bx * k0, y0, z + bz * k0], [x + bx * k1, y1, z + bz * k1], [x + ax * k1, y1, z + az * k1], col);
    }
  }
  const k = 1.12 - 0.18;
  const top = bands[3];
  for (let i = 0; i < n; i++) {
    const [ax, az] = rim[i];
    const [bx, bz] = rim[(i + 1) % n];
    g.tri([x, y + h, z], [x + bx * k, y + h, z + bz * k], [x + ax * k, y + h, z + az * k], top);
  }
}

/** A dune: a low swell, steeper on its lee. @param {Geo} g @param {number} x @param {number} y @param {number} z @param {number} r @param {number} h @param {number[]} col @param {() => number} rand */
function dune(g, x, y, z, r, h, col, rand) {
  const n = 10;
  const rings = 3;
  const a0 = rand() * Math.PI;
  /** @param {number} ring @param {number} i */
  const pt = (ring, i) => {
    const a = (i / n) * Math.PI * 2;
    const f = 1 - ring / rings;
    const lee = 1 + 0.45 * Math.cos(a - a0);
    return [x + Math.cos(a) * r * f * lee, y + h * Math.sin((ring / rings) * Math.PI * 0.5), z + Math.sin(a) * r * f];
  };
  for (let ring = 0; ring < rings; ring++) {
    for (let i = 0; i < n; i++) {
      if (ring === rings - 1) g.tri(pt(ring, i), pt(ring, i + 1), [x, y + h, z], col);
      else g.quad(pt(ring, i), pt(ring, i + 1), pt(ring + 1, i + 1), pt(ring + 1, i), col);
    }
  }
}

/**
 * A palm: a trunk leaning and curving up in ringed segments, a crown of
 * long drooping fronds, and a few coconuts.
 * @param {Geo} g @param {number} x @param {number} y @param {number} z @param {number} h @param {() => number} rand
 */
export function palm(g, x, y, z, h, rand) {
  const lean = rand() * Math.PI * 2;
  const lx = Math.cos(lean);
  const lz = Math.sin(lean);
  const bend = 0.12 + rand() * 0.16;
  const segs = 6;
  const bark = rgb("#8a6a44");
  const bark2 = rgb("#7a5c3a");
  /** @param {number} t */
  const trunk = (t) => [x + lx * bend * h * t * t, y + h * t, z + lz * bend * h * t * t];
  for (let s = 0; s < segs; s++) {
    const a = trunk(s / segs);
    const b = trunk((s + 1) / segs);
    const w = 0.55 - (s / segs) * 0.18;
    const mid = [(a[0] + b[0]) / 2, (a[1] + b[1]) / 2, (a[2] + b[2]) / 2];
    g.box(mid[0], mid[1], mid[2], w, h / segs + 0.05, w, s % 2 ? bark : bark2, { top: 0.85 });
  }
  const top = trunk(1);
  const leaf = rgb("#3f8a3a");
  const leaf2 = rgb("#4f9c40");
  const fronds = 8;
  for (let f = 0; f < fronds; f++) {
    const a = (f / fronds) * Math.PI * 2 + rand() * 0.3;
    const dx = Math.cos(a);
    const dz = Math.sin(a);
    const len = h * (0.42 + rand() * 0.12);
    // Out and drooping: a stalk of three, wide in the middle.
    const p0 = top;
    const p1 = [top[0] + dx * len * 0.45, top[1] + len * 0.12, top[2] + dz * len * 0.45];
    const p2 = [top[0] + dx * len, top[1] - len * 0.35, top[2] + dz * len];
    const sx = -dz * len * 0.16;
    const sz = dx * len * 0.16;
    const col = f % 2 ? leaf : leaf2;
    g.quad(p0, [p1[0] + sx, p1[1], p1[2] + sz], p2, [p1[0] - sx, p1[1], p1[2] - sz], col);
  }
  const nut = rgb("#5a4026");
  for (let c = 0; c < 3; c++) {
    const a = (c / 3) * Math.PI * 2;
    g.box(top[0] + Math.cos(a) * 0.35, top[1] - 0.35, top[2] + Math.sin(a) * 0.35, 0.32, 0.32, 0.32, nut);
  }
}

/**
 * An oasis at (x, z): a pool, a ring of grass round it, palms, and a few
 * mud-brick houses with windows lit at night, and a lamp or two.
 * @param {Geo} g @param {Geo} water @param {Geo} lit @param {Geo} unlit @param {number} x @param {number} y @param {number} z @param {() => number} rand @param {number[][]} lamps
 */
function oasis(g, water, lit, unlit, x, y, z, rand, lamps) {
  const n = 14;
  const pool = [];
  const grass = [];
  for (let i = 0; i < n; i++) {
    const a = (i / n) * Math.PI * 2;
    const f = 0.8 + rand() * 0.35;
    pool.push([x + Math.cos(a) * 22 * f, y + 0.06, z + Math.sin(a) * 16 * f]);
    grass.push([x + Math.cos(a) * 36 * f, y + 0.03, z + Math.sin(a) * 30 * f]);
  }
  const green = rgb("#6aa244");
  const wet = rgb("#2c86ad");
  for (let i = 0; i < n; i++) {
    const j = (i + 1) % n;
    g.quad(grass[i], grass[j], pool[j], pool[i], green);
    water.tri([x, y + 0.06, z], pool[j], pool[i], wet);
  }
  // Palms round the pool, between the water and the grass's edge.
  for (let k = 0; k < 13; k++) {
    const a = (k / 13) * Math.PI * 2 + rand() * 0.3;
    const d = 0.95 + rand() * 0.35;
    palm(g, x + Math.cos(a) * 27 * d, y, z + Math.sin(a) * 21 * d, 7 + rand() * 6, rand);
  }
  // Mud houses beyond the grass, flat-roofed, windows lit at night.
  const mud = ["#c99a68", "#d4a876", "#bf8e5c"].map(rgb);
  const glass = rgb("#ffcf78");
  const dark = rgb("#2a2520");
  for (let k = 0; k < 4; k++) {
    const a = rand() * Math.PI * 2;
    const hx = x + Math.cos(a) * 44;
    const hz = z + Math.sin(a) * 38;
    const w = 6 + rand() * 3;
    const d = 5 + rand() * 3;
    const h = 3.2 + rand() * 1.5;
    g.box(hx, y + h / 2, hz, w, h, d, mud[k % mud.length]);
    // A low parapet round the roof.
    g.box(hx, y + h + 0.25, hz, w, 0.5, d, mud[(k + 1) % mud.length], { top: 0.92 });
    // A window on each long side, and a door.
    for (const side of [-1, 1]) {
      const geo = rand() < 0.7 ? lit : unlit;
      const c = geo === lit ? glass : dark;
      const fz = hz + side * (d / 2 + 0.03);
      geo.quad([hx - 0.6, y + 1.3, fz], [hx + 0.6, y + 1.3, fz], [hx + 0.6, y + 2.3, fz], [hx - 0.6, y + 2.3, fz], c);
    }
    g.quad([hx + w / 2 + 0.03, y, hz - 0.5], [hx + w / 2 + 0.03, y, hz + 0.5], [hx + w / 2 + 0.03, y + 2, hz + 0.5], [hx + w / 2 + 0.03, y + 2, hz - 0.5], rgb("#5a3a28"));
  }
  lamps.push([x, y + 6, z, 0.6]);
}

/* ---------- Highways ---------- */

/**
 * The highways' gantries: every 320 m a frame over all three lanes, green
 * signs on it, white bars for their writing.
 * @param {Track} tr
 */
export function gantries(tr) {
  const g = new Geo();
  const post = rgb("#8d939b");
  const sign = rgb("#1f7a4a");
  const ink = rgb("#f4f6f2");
  const hw = tr.width / 2 + 1.4;
  for (const { a, b } of tr.highways) {
    for (let s = a + 120; s < b - 60; s += 320) {
      const q = at(tr, Math.round(s / tr.ds));
      const up = 7.2;
      for (const side of [-1, 1]) {
        const p = off(q.p, q.r, side * hw);
        g.box(p[0], p[1] + up / 2, p[2], 0.5, up, 0.5, post);
      }
      // The beam across, then two signs on it, facing the oncoming cars.
      const L = off(q.p, q.r, -hw, [0, 1, 0], up - 0.3);
      const R = off(q.p, q.r, hw, [0, 1, 0], up - 0.3);
      g.quad(L, R, off(R, [0, 1, 0], 0.35), off(L, [0, 1, 0], 0.35), post);
      for (const u of [-3.4, 3.4]) {
        const face = off(q.p, q.t, -0.3);
        const c0 = off(face, q.r, u - 2.6, [0, 1, 0], up - 1.9);
        const c1 = off(face, q.r, u + 2.6, [0, 1, 0], up - 1.9);
        const c2 = off(face, q.r, u + 2.6, [0, 1, 0], up + 0.6);
        const c3 = off(face, q.r, u - 2.6, [0, 1, 0], up + 0.6);
        g.quad(c0, c1, c2, c3, sign);
        // The writing: a line, and a shorter one under it, a little proud.
        const ink0 = off(face, q.t, -0.03);
        for (const [y0, w] of [[up - 0.1, 1.8], [up - 0.9, 1.2]]) {
          g.quad(off(ink0, q.r, u - w, [0, 1, 0], y0), off(ink0, q.r, u + w, [0, 1, 0], y0), off(ink0, q.r, u + w, [0, 1, 0], y0 + 0.32), off(ink0, q.r, u - w, [0, 1, 0], y0 + 0.32), ink);
        }
      }
    }
  }
  return g;
}

/* ---------- Helpers ---------- */

/** The course's extent from above. @param {Track} tr */
function bounds(tr) {
  let x0 = Infinity;
  let x1 = -Infinity;
  let z0 = Infinity;
  let z1 = -Infinity;
  for (let i = 0; i < tr.n; i++) {
    x0 = Math.min(x0, tr.p[i * 3]);
    x1 = Math.max(x1, tr.p[i * 3]);
    z0 = Math.min(z0, tr.p[i * 3 + 2]);
    z1 = Math.max(z1, tr.p[i * 3 + 2]);
  }
  return { x0, x1, z0, z1 };
}

/** How far (x, z) is from the road, from above, to within a few metres. @param {Track} tr @param {number} x @param {number} z */
function distance(tr, x, z) {
  let d = Infinity;
  for (let i = 0; i < tr.n; i += 5) d = Math.min(d, (tr.p[i * 3] - x) ** 2 + (tr.p[i * 3 + 2] - z) ** 2);
  return Math.sqrt(d);
}
