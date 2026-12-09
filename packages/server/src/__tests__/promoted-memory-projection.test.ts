import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Database from 'better-sqlite3';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { schema } from '../database/schema';
import { runMigrations } from '../database/migrate';
import { ContextInjectionService } from '../services/context-injection-service';
import { MemoryCandidateService } from '../services/memory-candidate-service';
import { pointIdForTask } from '../utils/qdrant-point-id';

let okfBase: string;
let swarmExcerpt: string;
let okfExcerpt: string;
let okfTitle: string | undefined;
let db: Database.Database;
let candidateId: string;
let memory: MemoryCandidateService;
let requests: ReturnType<typeof vi.fn>;

beforeEach(() => {
  okfBase = mkdtempSync(join(tmpdir(), 'memory-eligibility-'));
  vi.stubEnv('OKF_BASE', okfBase);
  swarmExcerpt = 'Canonical reviewed content';
  okfExcerpt = 'reviewed content';
  okfTitle = undefined;
  db = new Database(':memory:');
  db.exec(schema);
  runMigrations(db);
  memory = new MemoryCandidateService(db);
  candidateId = memory.create({ title: 'Reviewed rule', content: 'Canonical reviewed content' }).id;
  memory.promote(candidateId, { sinks: ['qdrant', 'okf'] });
  vi.stubEnv('PROOF_RUN_MEMORY_FLYWHEEL', 'true');
  vi.stubEnv('QDRANT_URL', 'http://qdrant.invalid');
  vi.stubEnv('OLLAMA_URL', 'http://ollama.invalid');
  vi.stubEnv('DJIMITKB_MCP_URL', '');
  requests = vi.fn(async (url: string) => {
    if (url.includes('/api/embed')) return Response.json({ embedding: [1] });
    if (url.endsWith('/collections/djimitflo_swarm')) return Response.json({ result: { config: { params: { vectors: { size: 1 } } } } });
    if (url.endsWith('/djimitflo_swarm/points/search')) return Response.json({ result: [
      { id: candidateId, score: 0.9, payload: { agent_type: 'memory_curator', task_id: candidateId, content_excerpt: swarmExcerpt } },
      { id: pointIdForTask('task-a'), score: 0.9, payload: { agent_type: 'memory_curator', task_id: 'task-a', content_excerpt: 'Ordinary task' } },
    ] });
    if (url.endsWith('/djimit_okf/points/search')) return Response.json({ result: [
      { score: 0.9, payload: { type: 'MemoryCandidate', concept_id: 'memory/' + candidateId, title: okfTitle, content_excerpt: okfExcerpt } },
    ] });
    return Response.json({ result: [] });
  });
  vi.stubGlobal('fetch', requests);
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  db.close();
  rmSync(okfBase, { recursive: true, force: true });
});

it('blocks a stale promoted marker before embedding or publishing', async () => {
  db.prepare("UPDATE memory_candidates SET status='rejected' WHERE id=?").run(candidateId);
  expect(await memory.upsertToSwarmMemory(candidateId)).toMatchObject({ ok: false });
  expect(requests).not.toHaveBeenCalled();
  expect(() => memory.promote(candidateId)).toThrow('MEMORY_PROMOTION_REJECTED_CANDIDATE');
});

it('rechecks both projections on every read and keeps task-writer points', async () => {
  const reader = new ContextInjectionService(db);
  const hits = () => reader.collectCandidates('find reviewed rule');
  const eligible = (await hits()).filter(hit => hit.memory_candidate_id === candidateId);
  expect(eligible).toHaveLength(2);
  expect(eligible.find(hit => hit.source === 'qdrant_swarm')).toMatchObject({ title: swarmExcerpt, excerpt: swarmExcerpt });
  expect(eligible.find(hit => hit.source === 'okf_search')).toMatchObject({ title: undefined, excerpt: okfExcerpt });
  expect((await reader.injectContextSnapshot('find reviewed rule')).memory_candidate_ids).toEqual([candidateId]);
  db.prepare("UPDATE memory_candidates SET status='rejected' WHERE id=?").run(candidateId);
  expect((await reader.injectContextSnapshot('find reviewed rule')).memory_candidate_ids).toBeUndefined();
  expect((await hits()).map(x => x.excerpt)).toEqual(['Ordinary task']);
  db.prepare("UPDATE memory_candidates SET status='promoted', promotion_status='rejected' WHERE id=?").run(candidateId);
  expect((await hits()).map(x => x.excerpt)).toEqual(['Ordinary task']);
  db.prepare('DELETE FROM memory_candidates WHERE id=?').run(candidateId);
  expect((await hits()).map(x => x.excerpt)).toEqual(['Ordinary task']);
  expect((await new ContextInjectionService().collectCandidates('find reviewed rule')).map(x => x.excerpt)).toEqual(['Ordinary task']);
});

it('rechecks after embedding before writing a point', async () => {
  requests.mockImplementationOnce(async () => {
    db.prepare("UPDATE memory_candidates SET status='rejected' WHERE id=?").run(candidateId);
    return Response.json({ embedding: [1] });
  });
  expect(await memory.upsertToSwarmMemory(candidateId)).toMatchObject({ ok: false });
  expect(requests.mock.calls.some(([, init]) => init?.method === 'PUT')).toBe(false);
});

it('excludes candidate IDs outside the rendered budget', async () => {
  vi.stubEnv('DJIMITKB_MCP_URL', 'http://kb.invalid');
  const fallback = requests.getMockImplementation()!;
  requests.mockImplementation((url, init) => url.startsWith('http://kb.invalid')
    ? Promise.resolve(Response.json({ results: [{ type: 'entity', excerpt: 'x'.repeat(6000), title: 'Knowledge' }] }))
    : fallback(url, init));
  const snapshot = await new ContextInjectionService(db).injectContextSnapshot('find reviewed rule');
  expect(snapshot.sources).toEqual(['djimitkb_search']);
  expect(snapshot.memory_candidate_ids).toBeUndefined();
});

it('rejects forged text, forged titles and a selector for a different candidate', async () => {
  const reader = new ContextInjectionService(db);
  const hits = () => reader.collectCandidates('find reviewed rule');
  swarmExcerpt = 'forged';
  okfTitle = 'unreviewed title';
  expect((await hits()).map(hit => hit.excerpt)).toEqual(['Ordinary task']);
  okfTitle = undefined;
  okfExcerpt = 'distinctive forged excerpt';
  const unrelated = memory.create({ title: 'Private title', content: 'Private source for another record' });
  memory.promote(unrelated.id, { sinks: ['qdrant', 'okf'] });
  candidateId = unrelated.id;
  expect((await hits()).map(hit => hit.excerpt)).toEqual(['Ordinary task']);
});

it.each(['okf', 'qdrant'] as const)('rejects projections outside the nominated %s sink', async sink => {
  const other = memory.create({ title: 'Other title', content: swarmExcerpt });
  memory.promote(other.id, { sinks: [sink] });
  candidateId = other.id;
  if (sink === 'okf') {
    expect(await memory.upsertToSwarmMemory(candidateId)).toMatchObject({ ok: false });
    expect(requests).not.toHaveBeenCalled();
  }
  const hits = await new ContextInjectionService(db).collectCandidates('find reviewed rule');
  expect(hits.filter(hit => hit.memory_candidate_id === candidateId).map(hit => hit.source)).toEqual([sink === 'okf' ? 'okf_search' : 'qdrant_swarm']);
});

it('checks existing seals at read and write boundaries without sealing history', async () => {
  const reader = new ContextInjectionService(db);
  const selectedIds = async () => (await reader.injectContextSnapshot('find reviewed rule')).memory_candidate_ids;
  expect(await selectedIds()).toEqual([candidateId]);
  expect(db.prepare('SELECT content_hash FROM memory_candidates WHERE id=?').get(candidateId)).toEqual({ content_hash: null });
  const seal = createHash('sha256').update(swarmExcerpt).digest('hex');
  db.prepare('UPDATE memory_candidates SET content_hash=? WHERE id=?').run(seal, candidateId);
  expect(await selectedIds()).toEqual([candidateId]);
  swarmExcerpt = 'tampered content still matching projected bytes';
  okfExcerpt = 'matching projected bytes';
  db.prepare('UPDATE memory_candidates SET content=? WHERE id=?').run(swarmExcerpt, candidateId);
  expect(await selectedIds()).toBeUndefined();
  requests.mockClear();
  expect(await memory.upsertToSwarmMemory(candidateId)).toMatchObject({ ok: false });
  expect(requests).not.toHaveBeenCalled();
});
