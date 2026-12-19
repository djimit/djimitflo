import Database from 'better-sqlite3';
import { expect, it, vi } from 'vitest';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { schema } from '../database/schema';
import { runMigrations } from '../database/migrate';
import { MemoryCandidateService } from '../services/memory-candidate-service';
import { KnowledgeRuntimeService } from '../services/knowledge-runtime-service';

it('keeps content approval distinct from delivery and safely retries a previously approved OKF sink', () => {
  const temp = mkdtempSync(join(tmpdir(), 'memory-receipt-'));
  const blocker = join(temp, 'memory');
  const db = new Database(':memory:');
  const resolve = vi.spyOn(KnowledgeRuntimeService, 'resolveCanonicalOkfBase').mockReturnValue(temp);
  try {
    db.exec(schema);
    runMigrations(db);
    const service = new MemoryCandidateService(db);
    writeFileSync(blocker, 'fixture blocks the destination directory');
    const candidate = service.create({ title: 'fixture', content: 'fixture content' });
    const first = service.promote(candidate.id, { sinks: ['okf'], actor: 'first' });
    expect(first.candidate.metadata).toMatchObject({ promoted_by: 'first', delivery_state: 'not_delivered', usage_state: 'not_measured' });
    expect(first.sinks).toMatchObject([{ sink: 'okf', status: 'failed' }]);
    rmSync(blocker);
    const second = service.promote(candidate.id, { sinks: ['okf'], actor: 'second' });
    expect(second.sinks).toMatchObject([{ sink: 'okf', status: 'pass', read_back: true }]);
    expect(second.candidate.metadata).toMatchObject({ promoted_by: 'first', delivery_state: 'read_back', usage_state: 'not_measured' });
    expect(service.promote(candidate.id).sinks).toEqual(second.sinks);
    const unavailable = service.promote(service.create({ title: 'unwired', content: 'fixture UAMS' }).id, { sinks: ['uams'] });
    expect(unavailable.candidate.metadata).toMatchObject({ delivery_state: 'not_delivered' });
    expect(unavailable.sinks).toMatchObject([{ sink: 'uams', status: 'skipped' }]);
  } finally { resolve.mockRestore(); db.close(); rmSync(temp, { recursive: true, force: true }); }
});
