import Database from 'better-sqlite3';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { repairEvidence, repairShadow } from '../services/repair-evidence';

/**
 * G2/G3 exports: repairShadow flags the REPAIR_ROUTING_MODE shadow gate, and
 * repairEvidence aggregates retrospective repair-routing advice over recent
 * failed maker leases. Neither export had a test naming it; this test-only file
 * covers them with a minimal in-memory schema (only the columns repair-evidence.ts reads).
 */
const SHADOW = { REPAIR_ROUTING_MODE: 'shadow' };
const NOW = new Date('2026-11-16T00:00:00.000Z').getTime();
const SINCE = '2026-11-01T00:00:00.000Z';

let db: Database.Database;

beforeEach(() => {
  db = new Database(':memory:');
  db.exec(`
    CREATE TABLE loop_runs (id TEXT PRIMARY KEY, goal_id TEXT, loop_name TEXT, metadata TEXT, created_at TEXT NOT NULL);
    CREATE TABLE goals (id TEXT PRIMARY KEY, objective TEXT, risk_class TEXT);
    CREATE TABLE worker_leases (id TEXT PRIMARY KEY, loop_run_id TEXT NOT NULL, role TEXT NOT NULL, status TEXT NOT NULL, runtime TEXT, metadata TEXT, created_at TEXT NOT NULL);
  `);
});
afterEach(() => { db.close(); });

/** Insert the goals→loop_runs→worker_leases chain for one failed maker lease. */
function seedLease(opts: {
  id?: string;
  objective: string;
  risk: string;
  metadata?: Record<string, unknown> | null;
  createdAt?: string;
}): void {
  const leaseId = opts.id ?? `lease-${Math.random().toString(36).slice(2)}`;
  const runId = `run-${leaseId}`;
  const goalId = `goal-${leaseId}`;
  db.prepare('INSERT INTO goals (id, objective, risk_class) VALUES (?, ?, ?)').run(goalId, opts.objective, opts.risk);
  db.prepare('INSERT INTO loop_runs (id, goal_id, loop_name, metadata, created_at) VALUES (?, ?, ?, ?, ?)')
    .run(runId, goalId, 'self-improvement-loop', null, opts.createdAt ?? '2026-11-10T00:00:00.000Z');
  db.prepare('INSERT INTO worker_leases (id, loop_run_id, role, status, metadata, created_at) VALUES (?, ?, ?, ?, ?, ?)')
    .run(leaseId, runId, 'maker', 'failed', opts.metadata ? JSON.stringify(opts.metadata) : null, opts.createdAt ?? '2026-11-10T00:00:00.000Z');
}

describe('repairShadow', () => {
  it('is true only when REPAIR_ROUTING_MODE is "shadow"', () => {
    expect(repairShadow({ REPAIR_ROUTING_MODE: 'shadow' })).toBe(true);
    expect(repairShadow({ REPAIR_ROUTING_MODE: 'off' })).toBe(false);
    expect(repairShadow({})).toBe(false);
  });
});

describe('repairEvidence', () => {
  it('returns null outside shadow mode', () => {
    seedLease({ objective: 'Test untested exports of services/x.ts', risk: 'low', metadata: { timed_out: 1 } });
    expect(repairEvidence(db, SINCE, { REPAIR_ROUTING_MODE: 'off' }, NOW)).toBeNull();
  });

  it('returns a zero-sample report when no failed maker leases exist', () => {
    expect(repairEvidence(db, SINCE, SHADOW, NOW)).toEqual({
      sampled: 0, truncated: false, insufficient: 0,
      diagnose: 0, repair: 0, defer: 0,
      timeouts: { execution: 0, check: 0 },
      failures: { timeout: 0, test: 0, typecheck: 0 },
    });
  });

  it('counts an execution timeout as diagnose in the execution timeout bucket', () => {
    seedLease({ objective: 'Test untested exports of services/a.ts', risk: 'low', metadata: { timed_out: 1 } });
    const r = repairEvidence(db, SINCE, SHADOW, NOW);
    expect(r?.sampled).toBe(1);
    expect(r?.diagnose).toBe(1);
    expect(r?.failures.timeout).toBe(1);
    expect(r?.timeouts.execution).toBe(1);
    expect(r?.timeouts.check).toBe(0);
  });

  it('counts a low-complexity typecheck failure as diagnose', () => {
    seedLease({
      objective: 'Test untested exports of services/b.ts', risk: 'low',
      metadata: { deterministic_checks: [{ name: 'type-check', status: 'fail', timed_out: false, exit_status: 2 }] },
    });
    const r = repairEvidence(db, SINCE, SHADOW, NOW);
    expect(r?.diagnose).toBe(1);
    expect(r?.failures.typecheck).toBe(1);
    expect(r?.repair).toBe(0);
  });

  it('routes a medium-complexity test failure to repair', () => {
    seedLease({
      objective: 'Review the test suite of services/c.ts', risk: 'low',
      metadata: { deterministic_checks: [{ name: 'test', status: 'fail', timed_out: false, exit_status: 1 }] },
    });
    const r = repairEvidence(db, SINCE, SHADOW, NOW);
    expect(r?.repair).toBe(1);
    expect(r?.failures.test).toBe(1);
  });

  it('defers a high-risk objective and still counts the failure', () => {
    seedLease({
      objective: 'Fix the security review of services/d.ts', risk: 'high',
      metadata: { deterministic_checks: [{ name: 'test', status: 'fail', timed_out: false, exit_status: 1 }] },
    });
    const r = repairEvidence(db, SINCE, SHADOW, NOW);
    expect(r?.defer).toBe(1);
    expect(r?.failures.test).toBe(1);
    expect(r?.repair).toBe(0);
  });

  it('marks a row insufficient when the objective is blank', () => {
    seedLease({
      objective: '   ', risk: 'low',
      metadata: { deterministic_checks: [{ name: 'test', status: 'fail', timed_out: false, exit_status: 1 }] },
    });
    const r = repairEvidence(db, SINCE, SHADOW, NOW);
    expect(r?.insufficient).toBe(1);
    expect(r?.repair).toBe(0);
  });

  it('truncates and flags when more than 500 failed leases match', () => {
    for (let i = 0; i < 501; i++) {
      seedLease({
        id: `l${i}`, objective: 'Test untested exports of services/e.ts', risk: 'low',
        metadata: { timed_out: 1 }, createdAt: `2026-11-${String(10 + (i % 5)).padStart(2, '0')}T00:00:00.000Z`,
      });
    }
    const r = repairEvidence(db, SINCE, SHADOW, NOW);
    expect(r?.sampled).toBe(500);
    expect(r?.truncated).toBe(true);
  });

  it('ignores failed leases outside the since/now window', () => {
    seedLease({ objective: 'Test untested exports of services/f.ts', risk: 'low', metadata: { timed_out: 1 }, createdAt: '2026-10-01T00:00:00.000Z' });
    const r = repairEvidence(db, SINCE, SHADOW, NOW);
    expect(r?.sampled).toBe(0);
  });
});
