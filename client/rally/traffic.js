/**
 * Rally's highway traffic: cars in the highway's three lanes, slower than
 * the racer, to be got past. Each keeps to its lane at its own pace, slows
 * behind a slower car (or the racer) and, given room, pulls out to pass it.
 * They come onto the highway out of the tunnel before it and leave it into
 * the tunnel after, only ever where the racer can't see them come and go.
 *
 * Seeded from the course, so every race meets the same traffic at the start,
 * and stepped with the race (car.js), so it plays the same at any frame rate.
 */
import { random } from "./scene.js";

/** @typedef {import("../../src/social/rallyTrack.ts").Track} Track */

/** The lanes' middles, right of the road's middle: driving on the right, the slow lane is the right one. */
export const LANES = [-4.33, 0, 4.33];
/** Each lane's pace, m/s: overtaking on the left. */
const PACE = [
  [27, 31],
  [23, 27],
  [19, 23],
];
/** Cars to a kilometre of highway. */
const DENSITY = 11;
/** How fast a car moves across into another lane, m/s. */
const SHIFT = 2.2;

/**
 * @typedef {{s: number, u: number, ps: number, pu: number, lane: number, v: number, cruise: number, kind: number, on: boolean, hw: number, think: number}} Car
 * @typedef {{a: number, b: number, from: number, to: number, wait: number}} Way
 */

/**
 * The traffic for a race on `tr`: its cars, spread along each highway, and
 * where each highway's cars come on and go off.
 * @param {Track} tr @param {number} kinds how many paints there are to choose from
 */
export function traffic(tr, kinds) {
  const rand = random(tr.len | 0);
  /** @type {Way[]} */
  const ways = tr.highways.map((h) => {
    // On out of the tunnel before it (up to 60 m in), off into the tunnel after (as deep as it goes).
    let before = 0;
    while (before < 60 && tr.tunnel[idx(tr, h.a - before - 1)]) before++;
    let after = 0;
    while (after < 400 && tr.tunnel[idx(tr, h.b + after)]) after++;
    return { a: h.a, b: h.b, from: h.a - Math.max(5, before - 10), to: h.b + Math.max(5, after - 12), wait: 0 };
  });
  /** @type {Car[]} */
  const cars = [];
  ways.forEach((w, hw) => {
    const count = Math.round(((w.b - w.a) / 1000) * DENSITY);
    for (let k = 0; k < count; k++) {
      const lane = Math.floor(rand() * 3);
      const s = w.from + ((k + 0.2 + rand() * 0.6) / count) * (w.b - w.from);
      const cruise = PACE[lane][0] + rand() * (PACE[lane][1] - PACE[lane][0]);
      cars.push({ s, u: LANES[lane], ps: s, pu: LANES[lane], lane, v: cruise, cruise, kind: Math.floor(rand() * kinds), on: true, hw, think: rand() });
    }
  });
  return { cars, ways, rand };
}

/** @typedef {ReturnType<typeof traffic>} Traffic */

/** @param {Track} tr @param {number} s */
const idx = (tr, s) => ((Math.floor(s / tr.ds) % tr.n) + tr.n) % tr.n;

/** `s` less `from` along the lap, the short way round. @param {Track} tr @param {number} s @param {number} from */
export function gap(tr, s, from) {
  let d = (s - from) % tr.len;
  if (d > tr.len / 2) d -= tr.len;
  if (d < -tr.len / 2) d += tr.len;
  return d;
}

/**
 * One step of the traffic, around the racer at (s, u) going `v`.
 * @param {Traffic} t @param {Track} tr @param {{s: number, u: number, v: number}} me @param {number} dt
 */
export function stepTraffic(t, tr, me, dt) {
  const { cars, ways, rand } = t;
  for (const c of cars) {
    c.ps = c.s;
    c.pu = c.u;
    if (!c.on) continue;
    // Whoever is ahead in its lane: another car, or the racer.
    let ahead = Infinity;
    let aheadV = c.cruise;
    for (const o of cars) {
      if (o === c || !o.on || Math.abs(o.u - c.u) > 2.6) continue;
      const d = gap(tr, o.s, c.s);
      if (d > 0 && d < ahead) {
        ahead = d;
        aheadV = o.v;
      }
    }
    const mine = gap(tr, me.s, c.s);
    if (Math.abs(me.u - c.u) < 2.6 && mine > 0 && mine < ahead) {
      ahead = mine;
      aheadV = me.v;
    }
    // Keep a safe distance: a second and a half, closing on it no faster than it can stop.
    let want = c.cruise;
    if (ahead < 60) {
      const room = ahead - 9 - aheadV * 0.6;
      want = Math.min(want, Math.max(0, aheadV + room * 0.35));
    }
    const dv = want - c.v;
    c.v += Math.max(-9 * dt, Math.min(3 * dt, dv));
    c.v = Math.max(0, c.v);
    // Held up: pull out to pass, given room in the lane beside, the faster one first.
    c.think -= dt;
    if (c.think <= 0) {
      c.think = 0.6 + rand() * 0.8;
      const settled = Math.abs(c.u - LANES[c.lane]) < 0.2;
      if (settled && ahead < 45 && aheadV < c.cruise - 1.5) {
        for (const lane of [c.lane - 1, c.lane + 1]) {
          if (lane < 0 || lane > 2 || !clear(t, tr, c, LANES[lane], me)) continue;
          c.lane = lane;
          break;
        }
      } else if (settled && c.lane < 2 && rand() < 0.15 && clear(t, tr, c, LANES[c.lane + 1], me)) {
        // Back to the right, given room, now and then.
        c.lane++;
        c.cruise = Math.max(PACE[c.lane][0], Math.min(PACE[c.lane][1] + 2, c.cruise));
      }
    }
    const to = LANES[c.lane];
    c.u += Math.max(-SHIFT * dt, Math.min(SHIFT * dt, to - c.u));
    c.s += c.v * dt;
    // Off, into the tunnel after: once it is out of the racer's sight (behind, or far ahead round the
    // tunnel's bend), or as deep in as the tunnel goes.
    const w = ways[c.hw];
    const past = gap(tr, c.s, w.b);
    if (past > 0) {
      const d = gap(tr, c.s, me.s);
      if (past > 20 && (d > 130 || d < -15)) c.on = false;
      else if (gap(tr, c.s, w.to) > (d > -15 && d < 40 ? 60 : 0)) c.on = false;
    }
  }
  // On, out of the tunnel before: one at a time, into a clear lane, never in the racer's sight.
  for (let hw = 0; hw < ways.length; hw++) {
    const w = ways[hw];
    w.wait -= dt;
    if (w.wait > 0) continue;
    const d = gap(tr, w.from, me.s);
    if (d < 240 && d > -30) continue;
    const c = cars.find((o) => !o.on && o.hw === hw);
    if (!c) continue;
    const lane = Math.floor(rand() * 3);
    const near = cars.some((o) => o.on && Math.abs(o.u - LANES[lane]) < 2.6 && Math.abs(gap(tr, o.s, w.from)) < 40);
    if (near) continue;
    c.on = true;
    c.lane = lane;
    c.s = c.ps = w.from;
    c.u = c.pu = LANES[lane];
    c.cruise = PACE[lane][0] + rand() * (PACE[lane][1] - PACE[lane][0]);
    c.v = c.cruise;
    w.wait = 1.6 + rand() * 2.2;
  }
}

/** Whether lane `u` is free beside car `c`: no car, nor the racer, near it. @param {Traffic} t @param {Track} tr @param {Car} c @param {number} u @param {{s: number, u: number}} me */
function clear(t, tr, c, u, me) {
  for (const o of t.cars) {
    if (o === c || !o.on) continue;
    if (Math.abs(o.u - u) > 2.6 && Math.abs(LANES[o.lane] - u) > 0.5) continue;
    const d = gap(tr, o.s, c.s);
    if (d > -24 && d < 30) return false;
  }
  const d = gap(tr, me.s, c.s);
  return !(Math.abs(me.u - u) < 3 && d > -30 && d < 30);
}
