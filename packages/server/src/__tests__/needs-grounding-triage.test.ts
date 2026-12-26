import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import Database from 'better-sqlite3';
import { schema } from '../database/schema';
import { runMigrations } from '../database/migrate';
import { NeedsGroundingTriageService } from '../services/needs-grounding-triage-service';

let db: Database.Database;
const si = (id: string, status = 'needs_grounding') => db.prepare(`INSERT INTO self_improvements (id, type, title, description, rationale, source, status, priority, created_at, updated_at)
  VALUES (?, 'feature', 't', 'd', 'r', 'reflection', ?, 0.5, datetime('now'), datetime('now'))`).run(id, status);
const triage = (id: string, subject: string, choice: string, confidence: number,
  decision = choice === 'djimitflo_change' ? 'yes' : 'no', mode = 'enforce', type = 'self_improvement') =>
  db.prepare(`INSERT INTO judgments (id, judgment, subject_type, subject_id, state_hash, mode, decision, reason, answers_json, created_at)
    VALUES (?, 'reflection_triage', ?, ?, 'h', ?, ?, ?, ?, '2026-09-24T01:00:00Z')`)
    .run(id, type, subject, mode, decision, `jev=${choice} conf=${confidence.toFixed(2)}`, JSON.stringify({ kind: { choice, confidence } }));
const status = (id: string) => (db.prepare('SELECT status FROM self_improvements WHERE id = ?').get(id) as { status: string }).status;

beforeEach(() => {
  db = new Database(':memory:'); db.exec(schema); runMigrations(db);
  vi.stubEnv('NEEDS_GROUNDING_TRIAGE_ENABLED', 'true');
  vi.stubEnv('TYPESAFE_REFLECTION_TRIAGE_MODE', 'enforce');
});
afterEach(() => { vi.useRealTimers(); vi.unstubAllEnvs(); db.close(); });

it.each([['false', 'enforce'], ['true', 'off'], ['true', 'shadow']])('requires both gates on every run (%s, %s)', (flag, mode) => {
  si('p'); triage('j', 'p', 'other_system', 1);
  const svc = new NeedsGroundingTriageService(db);
  vi.stubEnv('NEEDS_GROUNDING_TRIAGE_ENABLED', flag);
  vi.stubEnv('TYPESAFE_REFLECTION_TRIAGE_MODE', mode);
  expect(svc.run()).toEqual({ toRefinement: 0, archived: 0, skipped: 0 });
  expect(status('p')).toBe('needs_grounding');
});

it('uses only the latest enforced improvement judgment, with deterministic ties', () => {
  si('p'); triage('a', 'p', 'other_system', 1); triage('b', 'p', 'djimitflo_change', 0.6);
  triage('c', 'p', 'other_system', 1, 'no', 'shadow');
  triage('d', 'p', 'other_system', 1, 'no', 'enforce', 'task');
  si('shadow'); triage('e', 'shadow', 'other_system', 1, 'no', 'shadow');
  si('done', 'verified'); triage('f', 'done', 'aspiration', 1);
  si('archive'); triage('g', 'archive', 'aspiration', 0.8);
  expect(new NeedsGroundingTriageService(db).run()).toEqual({ toRefinement: 1, archived: 1, skipped: 0 });
  expect([status('p'), status('shadow'), status('done'), status('archive')])
    .toEqual(['needs_more_evidence', 'needs_grounding', 'verified', 'archived']);
});

it('does not trust rounded, contradictory, malformed or superseded answers', () => {
  for (const key of ['rounded','wrong','uncertain','missing','broken','range']) si(key);
  triage('a', 'rounded', 'other_system', 0.799);
  triage('b', 'wrong', 'djimitflo_change', 1, 'no');
  triage('c', 'uncertain', 'aspiration', 1);
  triage('d', 'uncertain', 'other_system', 1, 'uncertain');
  triage('e', 'missing', 'aspiration', 1);
  triage('f', 'broken', 'other_system', 1);
  triage('g', 'range', 'other_system', 1.01);
  db.exec("UPDATE judgments SET answers_json=NULL WHERE id='e'; UPDATE judgments SET answers_json='{' WHERE id='f'");
  expect(new NeedsGroundingTriageService(db).run()).toEqual({ toRefinement: 0, archived: 0, skipped: 6 });
});

it('limits moves without letting uncertain proposals starve later ones', () => {
  for (let i=0; i<22; i++) {
    const key = String(i).padStart(2, '0');
    si(key); triage(key, key, 'other_system', i < 11 ? 0.7 : 0.9);
  }
  db.exec("UPDATE self_improvements SET created_at='2025-01-01' WHERE id<'11'");
  const svc = new NeedsGroundingTriageService(db);
  expect(svc.run()).toEqual({ toRefinement: 0, archived: 10, skipped: 11 });
  expect(svc.run()).toEqual({ toRefinement: 0, archived: 1, skipped: 11 });
});

it('cancels the initial tick and recurring work on stop', () => {
  vi.useFakeTimers();
  si('p'); triage('j', 'p', 'other_system', 1);
  const svc = new NeedsGroundingTriageService(db);
  svc.start(); svc.stop();
  vi.advanceTimersByTime(7 * 3600_000);
  expect(status('p')).toBe('needs_grounding');
});

it('leaves already refined parents untouched', () => {
  si('parent');
  triage('j','parent','other_system',1);
  db.exec("UPDATE self_improvements SET refined_at='2026-09-24' WHERE id='parent'");
  expect(new NeedsGroundingTriageService(db).run().archived).toBe(0);
  expect(status('parent')).toBe('needs_grounding');
});
