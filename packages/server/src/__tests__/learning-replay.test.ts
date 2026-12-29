import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtempSync, writeFileSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterEach, beforeEach, expect, it } from 'vitest';
import Database from 'better-sqlite3';
import { recoverRouteVersion, replay as evaluate } from '../services/learning-replay';

let db: Database.Database;
let assignments: Record<string, unknown>[];
const replay = (database: Database.Database, input: unknown, now: number) => evaluate(database, input, now, assignments);
const day = 86_400_000;
const t = Date.parse('2026-01-01T00:00:00Z');
const hash = (n: number) => n.toString(16).padStart(64, '0');
const iso = (ms: number) => new Date(ms).toISOString();
beforeEach(() => {
  assignments = [];
  db = new Database(':memory:');
  db.exec(`
    CREATE TABLE tasks(id TEXT PRIMARY KEY,agent_id,status,metadata,updated_at);
    CREATE TABLE execution_events(task_id,event_type,timestamp,metadata);
    CREATE TABLE loop_runs(id TEXT PRIMARY KEY,status,metadata,completed_at);
    CREATE TABLE worker_leases(id TEXT PRIMARY KEY,loop_run_id,role,runtime,status,capability_id,metadata,created_at,completed_at);
    CREATE TABLE loop_events(loop_run_id,event_type,metadata);
    CREATE TABLE skill_outcomes(id TEXT PRIMARY KEY,agent_id,task_id,capability_id,artifact_digest,skill_version,evidence_refs_json);
  `);
});
afterEach(() => db.close());

function trial(prefix: string, agent: string, start: number, losses: number[]) {
  const settings = {
    agent, version: 'v1', agentBuild: hash(agent === 'a' ? 1 : 2), evaluator: hash(3), rubric: hash(4),
    permissions: hash(5), model: hash(6), budget: hash(7), corpus: hash(8), started: start, finished: start + 10
  };
  const cases = Array.from({ length: 30 }, (_, i) => {
    const run = prefix + i, lease = 'm' + run, check = 'c' + run;
    const pass = !losses.includes(i);
    const insertTask = db.prepare("INSERT INTO tasks VALUES(?,?,'completed','{}',?)");
    insertTask.run(lease, agent, iso(start + 5));
    insertTask.run(check, 'grader', iso(start + 7));
    const admit = db.prepare("INSERT INTO execution_events VALUES(?,'start',?,'{\"source\":\"execution-engine\",\"phase\":\"admitted\",\"executorKind\":\"mock\"}')");
    admit.run(lease, iso(start + 1));
    admit.run(check, iso(start + 6));
    db.prepare("INSERT INTO loop_runs VALUES(?,?,'{}',?)").run(run, pass ? 'completed' : 'failed', iso(start + 10));
    const insert = db.prepare("INSERT INTO worker_leases VALUES(?,?,?,'mock','completed',NULL,?,?,?)");
    insert.run(lease, run, 'maker', JSON.stringify({
      execution_task_id: lease, evidence_read_set: { base: hash(1) },
      deterministic_checks: [{ name: 'acceptance', status: pass ? 'pass' : 'fail', exit_status: pass ? 0 : 1 }]
    }), iso(start), iso(start + 5));
    insert.run(check, run, 'checker', JSON.stringify({ execution_task_id: check, maker_lease_id: lease, verdict: pass ? 'accepted' : 'rejected' }), iso(start + 6), iso(start + 7));
    const binding = { caseId: 'case' + i, specialty: i === 0 ? 'rare' : 'general', initialState: hash(i), lease };
    const { finished: _end, ...pins } = settings;
    assignments.push({ ...binding, ...pins, task: lease, assignedAt: start, sourceRevision: hash(1), checkNames: ['acceptance'] });
    return {
      ...binding,
      cost: { currency: 'EUR', complete: true, lines: [{ id: run, micros: 10 }] }
    };
  });
  return { ...settings, cases };
}
function pair(losses: number[] = []) {
  return { baseline: trial('base', 'a', t, [1, 2]), candidate: trial('next', 'b', t, losses), followups: [] as ReturnType<typeof trial>[] };
}

it('counts failures in total cost and never infers retention from elapsed time', () => {
  const p = pair();
  expect(replay(db, p, t + day)).toMatchObject({
    decision: 'REVIEW_ONLY', baselinePass: 28, candidatePass: 30,
    gained: 2, baselineMicrosPerPass: 300 / 28, candidateMicrosPerPass: 10, retained: null
  });
  expect(replay(db, p, t + 40 * day)).toMatchObject({ windows: [1, 7, 30].map(days => ({ days, state: 'UNKNOWN' })) });
});
it('vetoes loss of a rare specialty even with net improvement', () => {
  expect(replay(db, pair([0]), t + day)).toMatchObject({ decision: 'REJECT', lost: 1, specialtiesLost: 1, gained: 2 });
});
it('requires distinct observations in all three windows and keeps regressions visible', () => {
  const p = pair();
  p.followups = [1, 7, 30].map(d => trial('w' + d + '-', 'b', t + 10 + d * day, []));
  expect(replay(db, p, t + 31 * day)).toMatchObject({ retained: true });
  p.followups.push(trial('extra', 'b', t + 30 * day + 500, [2]));
  p.followups.reverse();
  expect(replay(db, p, t + 31 * day)).toMatchObject({ decision: 'REJECT', retained: false });
});
it('refuses reused receipts, changed settings, duplicate cases and future observations', () => {
  const p = pair();
  p.followups = [{ ...p.candidate, started: t + day + 10, finished: t + day + 20 }];
  expect(replay(db, p, t + 31 * day).decision).toBe('INSUFFICIENT');
  p.followups = [];
  expect(replay(db, p, t).decision).toBe('INSUFFICIENT');
  p.candidate.permissions = hash(80);
  expect(replay(db, p, t + day).decision).toBe('INSUFFICIENT');
  p.candidate.permissions = p.baseline.permissions;
  p.candidate.cases[1].caseId = p.candidate.cases[0].caseId;
  expect(replay(db, p, t + day).decision).toBe('INSUFFICIENT');
});
it('requires a separate complete assignment set with the same control settings', () => {
  const p = pair();
  expect(evaluate(db, p, t + day, []).decision).toBe('INSUFFICIENT');
  assignments[0].permissions = hash(81);
  expect(replay(db, p, t + day).decision).toBe('INSUFFICIENT');
});
it('rejects swapped case assignments at the same source revision', () => {
  const p = pair();
  const [a, b] = p.candidate.cases;
  [a.lease, b.lease] = [b.lease, a.lease];
  expect(replay(db, p, t + day).decision).toBe('INSUFFICIENT');
});
it.each([

  "UPDATE worker_leases SET created_at='2026-01-01T00:00:00.001Z' WHERE id='cnext0'",
  "UPDATE worker_leases SET metadata=json_set(metadata,'$.deterministic_checks[0].exit_status',0) WHERE id='mbase1'",
  "DELETE FROM execution_events WHERE task_id='cnext0'",
  "UPDATE execution_events SET timestamp='2026-02-30T00:00:00Z' WHERE task_id='cnext0'",
  "UPDATE execution_events SET timestamp='2026-01-01T00:00:00.002Z' WHERE task_id='cnext0'",
  "UPDATE tasks SET agent_id='b' WHERE id='cnext0'",
  "UPDATE worker_leases SET metadata=json_remove(metadata,'$.deterministic_checks[0].status') WHERE id='mnext0'",
  "UPDATE worker_leases SET metadata=json_set(metadata,'$.verdict','accepted') WHERE id='cbase1'",
  "UPDATE loop_runs SET metadata='{\"proof_run_kind\":\"commercial_demo\"}' WHERE id='next0'",
  "UPDATE loop_runs SET status='cancelled' WHERE id='base1'",
  "DELETE FROM execution_events WHERE task_id='mnext0'",
])('rejects insufficient execution evidence %s', sql => {
  const p = pair();
  db.exec(sql);
  expect(replay(db, p, t + day).decision).toBe('INSUFFICIENT');
});
it('does not silently price incomplete, mixed or duplicate costs', () => {
  const p = pair();
  const c = p.candidate.cases[0].cost;
  c.complete = false;
  expect(replay(db, p, t + day)).toMatchObject({ candidateMicrosPerPass: null, baselineMicrosPerPass: null });
  c.complete = true;
  c.currency = 'USD';
  expect(replay(db, p, t + day)).toMatchObject({ candidateMicrosPerPass: null });
  c.currency = 'EUR';
  c.lines[0].id = 'base0';
  expect(replay(db, p, t + day)).toMatchObject({ baselineMicrosPerPass: null });
});
it('recovers a unique route reference without modifying the source', () => {
  const d = 'sha256:' + hash(1);
  db.prepare("INSERT INTO skill_outcomes VALUES('o','m','r','skill',?,NULL,'[\"loop_run:r\",\"skill:skill@v3\"]')").run(d);
  db.prepare("INSERT INTO worker_leases VALUES('m','r','maker','mock','completed',NULL,?,NULL,NULL)").run(
    JSON.stringify({ skill_route: { version: 'v3', capability_id: 'skill', artifact_digest: d } }));
  expect(recoverRouteVersion(db, 'o')).toBe('v3');
  expect(db.prepare('SELECT skill_version FROM skill_outcomes').get()).toEqual({ skill_version: null });
  db.exec(`UPDATE skill_outcomes SET evidence_refs_json='["loop_run:r","skill:skill@v2","skill:skill@v3"]'`);
  expect(recoverRouteVersion(db, 'o')).toBeNull();
});

it('runs the offline CLI on an unchanged snapshot and refuses a changed assignment file', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'formal014-'));
  const file = join(dir, 'audit.sqlite'), manifest = join(dir, 'manifest.json'), review = join(dir, 'review.json');
  const hashFile = (name: string) => createHash('sha256').update(readFileSync(name)).digest('hex');
  try {
    writeFileSync(manifest, JSON.stringify(pair()));
    writeFileSync(review, JSON.stringify(assignments));
    await db.backup(file);
    const before = hashFile(file);
    const command = ['--import', 'tsx', resolve(__dirname, '../../../../scripts/formal-014-replay.ts'), '--shadow', file];
    const args = [...command, manifest, review, hashFile(review)];
    expect(JSON.parse(execFileSync(process.execPath, args, { encoding: 'utf8' }))).toMatchObject({ decision: 'REVIEW_ONLY', retained: null });
    expect(JSON.parse(execFileSync(process.execPath, command, { encoding: 'utf8' }))).toEqual({ eligibleForInspection: 0, recovered: 0 });
    writeFileSync(review, '[]');
    expect(() => execFileSync(process.execPath, args, { stdio: 'pipe' })).toThrow();
    expect(hashFile(file)).toEqual(before);
  } finally { rmSync(dir, { recursive: true, force: true }); }
}, 15000);
