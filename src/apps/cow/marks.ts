import { markPrice } from "./phoenix";
import { noteMark } from "./record";

/**
 * Phoenix marks as they move, for Cow Trader's pages open on them.
 *
 * Phoenix answers one market per call (/v1/market/<symbol>/stats/latest), so
 * this asks for each market some page is watching, once a tick, whatever the
 * number of watchers: a handful of open positions is a handful of calls every
 * MARK_MS. Nothing is asked while nobody is watching. Each mark also goes into
 * the record's own live cache (record.ts), so the next full read agrees with
 * what ticked.
 */

/** Phoenix's stats carry a whole-second timestamp; a tick faster than this would mostly repeat. */
const MARK_MS = 3_000;

type Listener = (changed: Map<string, number>) => void;

interface Watcher {
  symbols: ReadonlySet<string>;
  listen: Listener;
  end: () => void;
}

const watchers = new Set<Watcher>();
const last = new Map<string, number>();
let timer: NodeJS.Timeout | null = null;
let ticking = false;

async function tick(): Promise<void> {
  if (ticking) return;
  const symbols = new Set<string>();
  for (const w of watchers) for (const s of w.symbols) symbols.add(s);
  if (!symbols.size) return;
  ticking = true;
  try {
    const changed = new Map<string, number>();
    await Promise.all(
      [...symbols].map(async (s) => {
        const mark = await markPrice(s).catch(() => null);
        if (mark == null) return;
        noteMark(s, mark);
        if (last.get(s) === mark) return;
        last.set(s, mark);
        changed.set(s, mark);
      }),
    );
    if (!changed.size) return;
    for (const w of watchers) {
      let mine: Map<string, number> | null = null;
      for (const s of w.symbols) {
        const m = changed.get(s);
        if (m != null) (mine ??= new Map()).set(s, m);
      }
      if (mine) w.listen(mine);
    }
  } finally {
    ticking = false;
  }
}

/** The marks known now for `symbols`, from the last tick. */
export function knownMarks(symbols: Iterable<string>): Map<string, number> {
  const out = new Map<string, number>();
  for (const s of symbols) {
    const m = last.get(s);
    if (m != null) out.set(s, m);
  }
  return out;
}

/** Hear every move of these markets until the returned function is called. */
export function watchMarks(symbols: ReadonlySet<string>, listen: Listener, end: () => void): () => void {
  const w: Watcher = { symbols, listen, end };
  watchers.add(w);
  if (!timer) {
    timer = setInterval(() => void tick(), MARK_MS);
    timer.unref();
    void tick();
  }
  return () => {
    watchers.delete(w);
    if (watchers.size || !timer) return;
    clearInterval(timer);
    timer = null;
    last.clear();
  };
}

/** Every stream ended, for a shutdown (see lib/tokens/live.ts endLiveStreams). */
export function endMarkStreams(): void {
  for (const w of [...watchers]) w.end();
}

export function markWatchers(): number {
  return watchers.size;
}
