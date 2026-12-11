/**
 * Forensic audit 2026-10-26 OBS-003: a purge error is never reported as a green zero.
 * A missing table is a known no-op; any other DB error is a per-table error, the run is not 'ok', and the scheduler
 * registry shows it as failing.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import Database from 'better-sqlite3';
import { CognitiveLoopClosureService } from '../services/cognitive-loop-closure-service';
import { RetentionService } from '../services/retention-service';
import { listSchedulers } from '../services/scheduler-registry';

const retentionScheduler = () => listSchedulers().schedulers.find((s) => s.name === 'retention');

describe('RetentionService error reporting (OBS-003)', () => {
  const services: RetentionService[] = [];
  afterEach(() => { for (const s of services.splice(0)) s.stop(); });

  it('reports a DB error per table instead of zero deleted', async () => {
    const locked = () => { throw new Error('SQLITE_BUSY: database is locked'); };
    const failing = { prepare: locked, transaction: locked } as any;
    const retention = new RetentionService(failing);
    const result = await retention.purge();
    expect(result.status).toBe('error');
    expect(result.results).toHaveLength(8);
    for (const r of result.results) {
      expect(r.status).toBe('error');
      expect(r.deleted).toBeNull();
      expect(r.error).toContain('database is locked');
    }
    expect(retention.getStats().lastStatus).toBe('error');
    expect(retention.getStats().lastErrors).toHaveLength(8);
  });

  it('distinguishes a missing table (known no-op) from a real error and a real zero', async () => {
    const db = new Database(':memory:');
    db.exec(`CREATE TABLE cognitive_episodes (id TEXT PRIMARY KEY, recorded_at TEXT NOT NULL)`);
    db.exec(`CREATE TABLE trajectory_steps (id TEXT PRIMARY KEY)`); // wrong schema: no created_at column
    const result = await new RetentionService(db).purge();
    const byTable = Object.fromEntries(result.results.map((r) => [r.table, r]));
    expect(byTable.cognitive_episodes).toMatchObject({ status: 'ok', deleted: 0 });
    expect(byTable.experience_embeddings).toMatchObject({ status: 'missing', deleted: 0 });
    expect(byTable.trajectory_steps.status).toBe('error');
    expect(byTable.trajectory_steps.error).toMatch(/no such column/);
    expect(result.status).toBe('error');
    db.close();
  });

  it.each(['created_at', 'recorded_at'])('retains the cutoff and later episodes using %s', async column => {
    const db = new Database(':memory:');
    vi.spyOn(Date, 'now').mockReturnValue(Date.parse('2026-12-11T12:00:00.500Z'));
    vi.stubEnv('RETENTION_DAYS', '1');
    try {
      if (column === 'created_at') {
        const producer = new CognitiveLoopClosureService(db);
        // Backfilled activity has a fresh observation time even when its execution was long ago.
        producer.recordEpisode({ loopRunId: 'live', goalId: 'goal', goalType: 'test', mode: 'closed',
          startedAt: '2020-01-01T00:00:00Z', completedAt: '2020-01-01T00:00:01Z', durationMs: 1000,
          outcome: 'success', strategy: 'test', actions: [], metadata: {}, metrics: { totalLeases: 1,
            completedLeases: 1, failedLeases: 0, totalTokens: 0, totalCostDollars: 0, diffLinesChanged: 0,
            filesModified: 0, gatesPassed: 0, gatesFailed: 0 } });
        db.prepare("UPDATE cognitive_episodes SET created_at='2026-12-11 12:00:00' WHERE loop_run_id='live'").run();
      } else {
        db.exec('CREATE TABLE cognitive_episodes (id TEXT PRIMARY KEY, recorded_at TEXT NOT NULL)');
      }
      for (const [id, stamp] of [['old','2026-12-10 12:00:00.499'], ['edge','2026-12-10T12:00:00.500Z'], ['after','2026-12-10 12:00:01']]) {
        if (column === 'created_at') db.prepare(`INSERT INTO cognitive_episodes (id,loop_run_id,started_at,completed_at,created_at)
          VALUES (?,?,'2020-01-01','2020-01-01',?)`).run(id,id,stamp);
        else db.prepare('INSERT INTO cognitive_episodes (id,recorded_at) VALUES (?,?)').run(id,stamp);
      }
      const result = await new RetentionService(db).purge();
      expect(result.results.find(r => r.table === 'cognitive_episodes')).toMatchObject({ status: 'ok', deleted: 1 });
      expect(db.prepare("SELECT id FROM cognitive_episodes WHERE id IN ('old','edge','after') ORDER BY id").all()).toEqual([{id:'after'},{id:'edge'}]);
      if (column === 'created_at') expect(db.prepare("SELECT 1 FROM cognitive_episodes WHERE loop_run_id='live'").get()).toBeDefined();
    } finally { db.close(); vi.restoreAllMocks(); vi.unstubAllEnvs(); }
  });

  it.each(['created_at TEXT, recorded_at TEXT', 'completed_at TEXT'])('holds an unknown episode layout: %s', async columns => {
    const db = new Database(':memory:');
    try {
      db.exec(`CREATE TABLE cognitive_episodes (id TEXT PRIMARY KEY, ${columns}); INSERT INTO cognitive_episodes(id) VALUES ('keep')`);
      const result = await new RetentionService(db).purge();
      expect(result.results.find(r => r.table === 'cognitive_episodes')).toMatchObject({ status: 'error', deleted: null });
      expect(db.prepare('SELECT id FROM cognitive_episodes').all()).toEqual([{ id: 'keep' }]);
    } finally { db.close(); }
  });

  it.each(['not a timestamp', '0', '2026-02-31 00:00:00', null])('preserves the whole table on an unreadable clock: %s', async invalid => {
    const db = new Database(':memory:');
    try {
      db.exec("CREATE TABLE cognitive_episodes (id TEXT PRIMARY KEY, created_at TEXT); INSERT INTO cognitive_episodes VALUES ('old','2000-01-01 00:00:00')");
      db.prepare("INSERT INTO cognitive_episodes VALUES ('invalid', ?)").run(invalid);
      const result = await new RetentionService(db).purge();
      expect(result.results.find(r => r.table === 'cognitive_episodes')).toMatchObject({ status: 'error', deleted: null });
      expect(db.prepare('SELECT count(*) AS n FROM cognitive_episodes').get()).toEqual({ n: 2 });
    } finally { db.close(); }
  });

  it('a clean run is ok with known zeros', async () => {
    const db = new Database(':memory:');
    const result = await new RetentionService(db).purge();
    expect(result.status).toBe('ok');
    expect(result.results.every((r) => r.status === 'missing' && r.deleted === 0)).toBe(true);
    db.close();
  });

  it('a failing scheduled purge shows as failing in the scheduler registry', async () => {
    const failing = { prepare() { throw new Error('disk I/O error'); } } as any;
    const retention = new RetentionService(failing);
    services.push(retention);
    retention.start();
    await new Promise((r) => setTimeout(r, 20));
    expect(retentionScheduler()).toMatchObject({ armed: true, status: 'failing' });
    expect(retentionScheduler()!.last_error).toContain('disk I/O error');
  });
});
