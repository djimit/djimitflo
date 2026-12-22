import { createHash } from 'node:crypto';
import type { Database } from 'better-sqlite3';

// No results are reused. Observe how often suppressing a search for an hour
// would hide a later hit, including after a checkout changes under the same root.
type Totals = {
  since: string; searches: number; repeats: number; recovered: number;
  incomplete: number; evictions: number; repeat_ms: number;
};
const sessions = new WeakMap<Database,{ totals: Totals; misses: Map<string,number>; last: number }>();
const hour = 3600_000;

export function observeSearch(db: Database, identity: (string | null)[], hit: boolean, incomplete: boolean,
  elapsed: number, now = Date.now()): void {
  if (process.env.COMMONS_CONTRIBUTION_REVIEW_MODE !== 'shadow') return;
  let state = sessions.get(db);
  if (!state || now < state.last || now-state.last >= 24*hour) {
    state = { last: now, misses: new Map(), totals: {
      since: new Date(now).toISOString(), searches: 0, repeats: 0, recovered: 0,
      incomplete: 0, evictions: 0, repeat_ms: 0,
    } };
    sessions.set(db,state);
  }
  state.last = now;
  const { totals, misses } = state;
  totals.searches++;
  const key = createHash('sha256').update(JSON.stringify(identity)).digest('hex');
  // Insertion order is expiry order. A repeat never extends the original window.
  for (const [id,at] of misses) {
    if (now-at < hour) break;
    misses.delete(id);
  }
  if (incomplete) {
    totals.incomplete++;
    misses.delete(key);
  } else if (hit) {
    if (misses.delete(key)) totals.recovered++;
  } else if (misses.has(key)) {
    totals.repeats++;
    totals.repeat_ms += Math.round(elapsed);
  } else {
    if (misses.size >= 256) {
      misses.delete(misses.keys().next().value!);
      totals.evictions++;
    }
    misses.set(key,now);
  }
}

export function agendaObservation(db: Database, now = Date.now()): Totals | null {
  const state = sessions.get(db);
  if (!state || now < state.last || now-state.last >= 24*hour) return null;
  return { ...state.totals };
}
