import Database from 'better-sqlite3';
import { expect, it } from 'vitest';
import { cachedEvolutionEvidence } from '../services/evolution-evidence';
import { repairEvidence } from '../services/repair-evidence';

const now = Date.parse('2026-12-21T12:00:00Z');
const since = new Date(now - 86400000).toISOString();
const shadow = { REPAIR_ROUTING_MODE: 'shadow' };

it('reports only an aggregate replay with no writes, input disclosure or promotion', () => {
  const db = new Database(':memory:');
  db.exec(`CREATE TABLE goals(id, objective, risk_class);
    CREATE TABLE loop_runs(id, goal_id, metadata, loop_name);
    CREATE TABLE worker_leases(id,loop_run_id,role,status,created_at,metadata,runtime);
    INSERT INTO goals VALUES(1,'refactor private task','low'),(2,'review','high');
    INSERT INTO loop_runs VALUES(1,1,'{}','loop'),(2,2,'{}','loop'),(3,1,'{"synthetic":true}','loop');`);
  const add = db.prepare("INSERT INTO worker_leases VALUES(?,?,'maker','failed',?,?,'local')");
  const check = { deterministic_checks: [{ name: 'test:changed', status: 'fail', timed_out: false, exit_status: 1 }] };
  for (const [i, meta] of [check, { timed_out: true }, { ...check, retry_attempt: 1 }, {},
    { ...check, retry_of_maker_lease_id: 'prior' }, { ...check, retry_attempt: -1 },
    { deterministic_checks: [{ name: 'type-check', status: 'fail', timed_out: false, exit_status: 1 }] }].entries()) {
    add.run(i, 1, since, JSON.stringify(meta));
  }
  add.run(8, 2, since, JSON.stringify(check));
  add.run(9, 1, since, '{');
  add.run(10, 1, '2020-01-01T00:00:00Z', JSON.stringify(check));
  add.run(11, 1, '2027-01-01T00:00:00Z', JSON.stringify(check));
  add.run(12, 3, since, JSON.stringify(check));
  const checkCases = [
    { timed_out: true, exit_status: null }, { exit_status: 127 }, { reason: 'missing_script' },
    { timed_out: false, exit_status: null }, { timed_out: false, exit_status: 1 },
  ];
  for (const [i, detail] of checkCases.entries()) {
    add.run(13 + i, 1, since, JSON.stringify({ deterministic_checks: [{ name: 'test', status: 'fail', ...detail }] }));
  }
  db.pragma('query_only = ON');
  const result = repairEvidence(db, since, shadow, now);
  expect(result).toEqual({ sampled: 14, truncated: false, insufficient: 7, diagnose: 2, repair: 3, defer: 2,
    timeouts: { execution: 1, check: 1 }, failures: { timeout: 2, test: 4, typecheck: 1 } });
  expect(JSON.stringify(result)).not.toContain('private');
  expect(repairEvidence(db, since, {}, now)).toBeNull();
  expect(repairEvidence(db, since, { REPAIR_ROUTING_MODE: 'on' }, now)).toBeNull();
  db.close();
});

it('does not present a missing database as zero failures', () => {
  const db = new Database(':memory:');
  expect(repairEvidence(db, since, shadow, now)).toBeNull();
  db.close();
});

it('keeps shadow cache entries separate and caps the latest sample at 500 leases', () => {
  const db = new Database(':memory:');
  db.exec(`CREATE TABLE goals(id, objective, risk_class);
    CREATE TABLE loop_runs(id, goal_id, metadata, loop_name);
    CREATE TABLE worker_leases(id,loop_run_id,role,status,created_at,metadata,runtime);
    INSERT INTO goals VALUES(1,'refactor','low');
    INSERT INTO loop_runs VALUES(1,1,'{}','loop');
    WITH RECURSIVE seq(i) AS (SELECT 1 UNION ALL SELECT i+1 FROM seq WHERE i<501)
    INSERT INTO worker_leases SELECT i,1,'maker','failed','2026-12-21T11:00:00Z','{"timed_out":true}','local' FROM seq;`);
  expect(repairEvidence(db, since, shadow, now)).toMatchObject({ sampled: 500, truncated: true, diagnose: 500 });
  db.close();
  const empty = new Database(':memory:');
  expect(cachedEvolutionEvidence(empty, shadow, now).inference.repair_preview).toBeNull();
  expect(cachedEvolutionEvidence(empty, {}, now).inference).not.toHaveProperty('repair_preview');
  empty.close();
});
