import Database from 'better-sqlite3';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { authorityGateForGoal as GateFn, AuthorityGateResult } from '../services/authority-gate';

/**
 * authority-gate.ts captures AUTHORITY_GATE at module load time, so each test
 * sets the env flag, resets the module cache, and dynamically imports the gate.
 * The schema mirrors only the columns the gate reads/writes.
 */
let db: Database.Database;

const COLUMNS = `
  id TEXT PRIMARY KEY,
  event_id TEXT NOT NULL UNIQUE,
  correlation_id TEXT NOT NULL,
  sequence INTEGER NOT NULL,
  occurred_at TEXT NOT NULL,
  actor_subject TEXT NOT NULL,
  actor_type TEXT NOT NULL,
  actor_issuer TEXT NOT NULL,
  artifact_id TEXT NOT NULL,
  requested_state TEXT NOT NULL,
  policy_decision TEXT NOT NULL,
  payload_digest TEXT NOT NULL,
  payload_json TEXT,
  evidence_refs_json TEXT NOT NULL DEFAULT '[]',
  source_system TEXT NOT NULL
`;

beforeEach(() => {
  db = new Database(':memory:');
});
afterEach(() => {
  db.close();
  delete process.env.AUTHORITY_GATE;
  vi.resetModules();
});

async function loadGate(flag: 'off' | 'on' | 'enforce'): Promise<typeof GateFn> {
  if (flag === 'off') delete process.env.AUTHORITY_GATE;
  else process.env.AUTHORITY_GATE = flag;
  vi.resetModules();
  const mod = await import('../services/authority-gate');
  return mod.authorityGateForGoal;
}

function createTable(): void {
  db.exec(`CREATE TABLE authority_events (${COLUMNS});`);
}

function insertAllow(goalId: string, eventId: string, state = 'PLAN_APPROVED'): void {
  db.prepare(
    `INSERT INTO authority_events
     (id, event_id, correlation_id, sequence, occurred_at, actor_subject,
      actor_type, actor_issuer, artifact_id, requested_state, policy_decision,
      payload_digest, payload_json, source_system)
     VALUES (?, ?, ?, 1, '2026-12-01T00:00:00.000Z', 'operator', 'human',
             'djimitflo', ?, ?, 'ALLOW', 'sha256:abc', '{}', 'test')`,
  ).run(eventId + '-id', eventId, goalId, goalId, state);
}

const GOAL = { id: 'goal-1234567890abcdef', objective: 'test objective' };

describe('authorityGateForGoal — flag off (default)', () => {
  it('allows unconditionally and reports mode off', async () => {
    const gate = await loadGate('off');
    const res = gate(db, GOAL);
    expect(res).toEqual({ allowed: true, reason: 'authority flag off', mode: 'off' });
  });
});

describe('authorityGateForGoal — flag on (observe)', () => {
  it('observes a missing authority_events table and still allows', async () => {
    const gate = await loadGate('on');
    const res = gate(db, GOAL) as AuthorityGateResult;
    expect(res.allowed).toBe(true);
    expect(res.mode).toBe('on');
    expect(res.reason).toBe('table missing (observed)');
  });

  it('observes a deny and emits a DENY event when no ALLOW exists', async () => {
    createTable();
    const gate = await loadGate('on');
    const res = gate(db, GOAL) as AuthorityGateResult;
    expect(res.allowed).toBe(true);
    expect(res.mode).toBe('on');
    expect(res.reason).toBe('observed deny (no ALLOW-approval)');
    expect(res.denyEmitted).toBeTruthy();
    const deny = db.prepare(
      "SELECT policy_decision, requested_state, source_system, correlation_id FROM authority_events WHERE event_id = ?",
    ).get(res.denyEmitted!) as { policy_decision: string; requested_state: string; source_system: string; correlation_id: string };
    expect(deny).toMatchObject({ policy_decision: 'DENY', requested_state: 'REJECT', source_system: 'loop-daemon', correlation_id: GOAL.id });
  });

  it('allows when an ALLOW approval exists and does not emit a deny', async () => {
    createTable();
    insertAllow(GOAL.id, 'evt-aaaaaaaa');
    const gate = await loadGate('on');
    const res = gate(db, GOAL) as AuthorityGateResult;
    expect(res.allowed).toBe(true);
    expect(res.mode).toBe('on');
    expect(res.reason).toContain('allow event evt-aaaa');
    expect(res.denyEmitted).toBeUndefined();
  });

  it('handles a db error gracefully (observe mode allows)', async () => {
    const gate = await loadGate('on');
    const badDb = { prepare: () => { throw new Error('boom'); } } as unknown as Database.Database;
    const res = gate(badDb, GOAL) as AuthorityGateResult;
    expect(res.allowed).toBe(true);
    expect(res.mode).toBe('on');
    expect(res.reason).toBe('gate error (observed)');
  });
});

describe('authorityGateForGoal — flag enforce (fail-closed)', () => {
  it('fails closed when the authority_events table is missing', async () => {
    const gate = await loadGate('enforce');
    const res = gate(db, GOAL) as AuthorityGateResult;
    expect(res.allowed).toBe(false);
    expect(res.mode).toBe('enforce');
    expect(res.reason).toBe('authority_events table missing (fail-closed)');
  });

  it('denies when no ALLOW-approval exists and emits a DENY event', async () => {
    createTable();
    const gate = await loadGate('enforce');
    const res = gate(db, GOAL) as AuthorityGateResult;
    expect(res.allowed).toBe(false);
    expect(res.mode).toBe('enforce');
    expect(res.reason).toContain('geen ALLOW-approval');
    const count = (db.prepare('SELECT COUNT(*) AS n FROM authority_events').get() as { n: number }).n;
    expect(count).toBe(1);
  });

  it('allows when an ALLOW approval exists', async () => {
    createTable();
    insertAllow(GOAL.id, 'evt-bbbbbbbb', 'DEPLOYED');
    const gate = await loadGate('enforce');
    const res = gate(db, GOAL) as AuthorityGateResult;
    expect(res.allowed).toBe(true);
    expect(res.mode).toBe('enforce');
    expect(res.reason).toContain('allow event evt-bbbb');
  });

  it('fails closed on a db error', async () => {
    const gate = await loadGate('enforce');
    const badDb = { prepare: () => { throw new Error('kaboom'); } } as unknown as Database.Database;
    const res = gate(badDb, GOAL) as AuthorityGateResult;
    expect(res.allowed).toBe(false);
    expect(res.mode).toBe('enforce');
    expect(res.reason).toContain('gate error: kaboom');
  });
});

describe('authorityGateForGoal — deny sequence increments', () => {
  it('increments the sequence for successive DENY events on the same goal', async () => {
    createTable();
    const gate = await loadGate('on');
    gate(db, GOAL);
    gate(db, GOAL);
    const seqs = db.prepare(
      'SELECT sequence FROM authority_events WHERE correlation_id=? ORDER BY sequence',
    ).all(GOAL.id) as { sequence: number }[];
    expect(seqs.map((s) => s.sequence)).toEqual([1, 2]);
  });
});
