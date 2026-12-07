import Database from 'better-sqlite3';
import { expect, it } from 'vitest';
import { schema } from '../database/schema';
import { runMigrations } from '../database/migrate';
import { UsageService } from '../services/usage-service';

it('counts inserts, honors a reported total and distinguishes true zero from no measurement', () => {
  const db = new Database(':memory:');
  try {
    db.exec(schema);
    runMigrations(db);
    const usage = new UsageService(db);
    const timestamp = '2026-12-07T01:00:00Z';
    const log = { id: 'one', total_tokens: 321, created_at: timestamp, provider: 'fixture' };
    expect(usage.batchInsertLogs([log])).toBe(1);
    expect(usage.batchInsertLogs([log])).toBe(0);
    expect(usage.batchInsertLogs([
      { id: 'conflict', total_tokens: 10, prompt_tokens: 1, completion_tokens: 2, created_at: timestamp, provider: 'fixture' },
      { id: 'zero', total_tokens: 0, created_at: timestamp, provider: 'zero' },
      { id: 'unknown', created_at: timestamp, provider: 'unknown' },
    ])).toBe(3);
    const query = usage.getTokenUsage({ group_by: 'day' });
    expect(query).toMatchObject({ total_tokens: 331, measured_rows: 3, total_rows: 4, conflicting_rows: 1 });
    expect(query.breakdown).toMatchObject([{ date: '2026-12-07', tokens: 331, total_rows: 4, measured_rows: 3 }]);
    expect(usage.getTokenUsage({ provider: 'zero' }).total_tokens).toBe(0);
    expect(usage.getTokenUsage({ provider: 'unknown' }).total_tokens).toBeNull();
    expect(usage.getTokenUsage({ provider: 'missing' }).total_tokens).toBeNull();
  } finally { db.close(); }
});
