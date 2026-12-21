import Database from 'better-sqlite3';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { embeddingFailure, observeExperience, historyReport } from '../services/learning-history';

/**
 * G2/G3 exports: embeddingFailure tallies embedding error reasons into a
 * per-database WeakMap (shadow only) and always returns null; observeExperience
 * records an observed loop outcome into the shadow learning_history table.
 * These exported helpers had no test naming them; this test-only file covers
 * them with a minimal in-memory schema (only the columns learning-history.ts
 * touches).
 */
let db: Database.Database;

beforeEach(() => {
  db = new Database(':memory:');
  db.exec(`
    CREATE TABLE loop_runs (id TEXT PRIMARY KEY, status TEXT NOT NULL, metadata TEXT);
  `);
});
afterEach(() => { db.close(); vi.unstubAllEnvs(); });

/** Insert a loop_run row so the learning_history FK is satisfied. */
function seedRun(id: string, status = 'completed', metadata = '{}') {
  db.prepare('INSERT INTO loop_runs (id, status, metadata) VALUES (?, ?, ?)').run(id, status, metadata);
}

describe('embeddingFailure', () => {
  it('always returns null', () => {
    vi.stubEnv('LEARNING_HISTORY_MODE', 'shadow');
    expect(embeddingFailure(db, 'timeout')).toBeNull();
    expect(embeddingFailure(db, 'http_5xx')).toBeNull();
  });

  it('counts embedding errors per reason in the shadow report', () => {
    vi.stubEnv('LEARNING_HISTORY_MODE', 'shadow');
    embeddingFailure(db, 'timeout');
    embeddingFailure(db, 'timeout');
    embeddingFailure(db, 'transport');
    expect(historyReport(db).embedding_errors).toEqual({ timeout: 2, transport: 1 });
  });

  it('does not tally when history shadow mode is off', () => {
    vi.stubEnv('LEARNING_HISTORY_MODE', 'off');
    embeddingFailure(db, 'timeout');
    expect(historyReport(db).embedding_errors).toEqual({});
  });
});

describe('observeExperience', () => {
  it('is a no-op when history shadow mode is off', () => {
    vi.stubEnv('LEARNING_HISTORY_MODE', 'off');
    observeExperience(db, { id: 'r', status: 'completed', metadata: '{}' }, [], 'success', []);
    expect(db.prepare("SELECT name FROM sqlite_master WHERE name='learning_history'").get()).toBeUndefined();
  });

  it('records an observed outcome into learning_history in shadow mode', () => {
    vi.stubEnv('LEARNING_HISTORY_MODE', 'shadow');
    seedRun('r1');
    const makers = [
      { id: 'm1', metadata: JSON.stringify({}), status: 'completed' },
    ];
    observeExperience(db, { id: 'r1', status: 'completed', metadata: '{}' }, makers, 'success', ['keep it small']);
    const rows = db.prepare('SELECT run_id, status, outcome, lesson_count FROM learning_history').all() as Array<{ run_id: string; status: string; outcome: string; lesson_count: number }>;
    expect(rows).toEqual([{ run_id: 'r1', status: 'completed', outcome: 'success', lesson_count: 1 }]);
  });

  it('skips duplicate observations for the same run/status/outcome/lessons', () => {
    vi.stubEnv('LEARNING_HISTORY_MODE', 'shadow');
    seedRun('r2');
    const makers = [{ id: 'm1', metadata: JSON.stringify({}), status: 'completed' }];
    const run = { id: 'r2', status: 'completed', metadata: '{}' };
    observeExperience(db, run, makers, 'success', ['a']);
    observeExperience(db, run, makers, 'success', ['a']);
    expect((db.prepare('SELECT count(*) n FROM learning_history').get() as { n: number }).n).toBe(1);
  });

  it('records a fresh row when the outcome changes', () => {
    vi.stubEnv('LEARNING_HISTORY_MODE', 'shadow');
    seedRun('r3', 'failed');
    const makers = [{ id: 'm1', metadata: JSON.stringify({}), status: 'completed' }];
    const run = { id: 'r3', status: 'failed', metadata: '{}' };
    observeExperience(db, run, makers, 'success', ['a']);
    observeExperience(db, run, makers, 'failure', ['a']);
    expect((db.prepare('SELECT count(*) n FROM learning_history').get() as { n: number }).n).toBe(2);
  });

  it('swallows incomplete history (missing run metadata) without throwing', () => {
    vi.stubEnv('LEARNING_HISTORY_MODE', 'shadow');
    expect(() => observeExperience(db, { id: 'r4', status: 'completed', metadata: '' }, [], 'success', [])).not.toThrow();
    expect((db.prepare('SELECT count(*) n FROM learning_history').get() as { n: number }).n).toBe(0);
    expect(historyReport(db).writeErrors).toBe(1);
  });

  it('swallows unknown maker (missing id) without throwing', () => {
    vi.stubEnv('LEARNING_HISTORY_MODE', 'shadow');
    const makers = [{ id: '', metadata: '{}', status: 'completed' }];
    expect(() => observeExperience(db, { id: 'r5', status: 'completed', metadata: '{}' }, makers, 'success', [])).not.toThrow();
    expect((db.prepare('SELECT count(*) n FROM learning_history').get() as { n: number }).n).toBe(0);
    expect(historyReport(db).writeErrors).toBe(1);
  });
});
