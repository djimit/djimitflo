import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import Database from 'better-sqlite3';
import { schema } from '../database/schema';
import { runMigrations } from '../database/migrate';
import { VectorMemoryService } from '../services/vector-memory-service';
import { ingestKbPages, kbContext } from '../services/kb-corpus';
import { embeddingDimMismatch, resetEmbeddingDimMismatch } from '../services/embedding-dims';
import { buildEvolutionEvidence } from '../services/evolution-evidence';

let db: Database.Database;
beforeEach(() => { db = new Database(':memory:'); db.exec(schema); runMigrations(db); db.pragma('foreign_keys = ON'); resetEmbeddingDimMismatch(); });
afterEach(() => { vi.unstubAllEnvs(); db.close(); });

/** A provider whose dimension can change between calls (a model switch mid-life). */
const provider = (dim: { n: number }) => ({ name: 'test:embed', embed: async (t: string) => Array.from({ length: dim.n }, (_, i) => ((t.length + i) % 7) / 7 + 0.1) });

it('UX-21: new vector-memory writes carry the embedding dimension', async () => {
  const svc = new VectorMemoryService(db, provider({ n: 4 }));
  await svc.storeMemory({ content: 'retry budgets bound backoff' });
  expect(db.prepare('SELECT embedding_provider AS m, embedding_dim AS d FROM vector_memories').get()).toEqual({ m: 'test:embed', d: 4 });
});

it('UX-21: default mode keeps resampling a mismatched vector but counts the mismatch', async () => {
  const dim = { n: 4 };
  const svc = new VectorMemoryService(db, provider(dim));
  await svc.storeMemory({ content: 'retry budgets bound backoff' });
  dim.n = 8; // the query embedding now has another dimension
  const hits = await svc.search('retry budgets with backoff', 5, 0);
  expect(hits).toHaveLength(1); // unchanged: still scored (resampled)
  expect(embeddingDimMismatch()).toEqual({ vector_memories: 1 });
});

it('UX-21: strict mode refuses a mismatched vector instead of resampling it', async () => {
  vi.stubEnv('VECTOR_STRICT_DIM', 'true');
  const dim = { n: 4 };
  const svc = new VectorMemoryService(db, provider(dim));
  await svc.storeMemory({ content: 'retry budgets bound backoff' });
  dim.n = 8;
  expect(await svc.search('retry budgets with backoff', 5, 0)).toEqual([]);
  expect(embeddingDimMismatch()).toEqual({ vector_memories: 1 });
});

it('UX-21: KB pages store model + dim, a mismatched page is counted and never retrieved, and the evidence shows the counter', async () => {
  vi.stubEnv('NVIDIA_API_KEY', 'k'); vi.stubEnv('KB_CONTEXT_ENABLED', 'true');
  let dims = 2;
  const fake = vi.fn(async (url: string) => (String(url).endsWith('/embeddings')
    ? { ok: true, json: async () => ({ data: [{ embedding: Array.from({ length: dims }, () => 1) }] }) }
    : { ok: true, json: async () => ({ choices: [{ message: { content: 'User Safety: safe' } }] }) })) as unknown as typeof fetch;
  await ingestKbPages(db, 'workstation', [{ path: 'concepts/retry.md', title: 'Retry', body: 'retry backoff' }], fake);
  expect(db.prepare('SELECT embedding_model AS m, embedding_dim AS d FROM kb_pages').get()).toEqual({ m: 'nvidia/nemotron-3-embed-1b', d: 2 });
  dims = 3;
  expect(await kbContext(db, { type: 'panel', id: 'p1' }, 'retry', 3, fake)).toBeNull();
  expect(embeddingDimMismatch()).toEqual({ kb_pages: 1 });
  expect(buildEvolutionEvidence(db, {}, Date.now()).embedding_dim_mismatch).toEqual({ strict: false, by_store: { kb_pages: 1 } });
});

it('KB search excludes legacy and foreign model spaces until explicitly re-ingested with the query model', async () => {
  vi.stubEnv('NVIDIA_API_KEY', 'k');
  vi.stubEnv('KB_CONTEXT_ENABLED', 'true');
  vi.stubEnv('CONTENT_SAFETY_MODE', 'off');
  vi.stubEnv('EMBEDDING_MODEL', 'first-model');
  const pages = ['foreign.md', 'legacy.md'].map(path => ({ path, title: 'Topic', body: 'Same text' }));
  const fake = vi.fn<typeof fetch>(async () => Response.json({ data: [{ embedding: [1, 0] }] }));
  await ingestKbPages(db, 'fixture', pages, fake);
  db.prepare('UPDATE kb_pages SET embedding_model = NULL WHERE path = ?').run('legacy.md');
  vi.stubEnv('EMBEDDING_MODEL', 'second-model');
  const subject = { type: 'panel', id: 'p' };
  fake.mockClear();
  expect(await kbContext(db, subject, 'Topic', 3, fake)).toBeNull();
  expect(fake).not.toHaveBeenCalled();
  const unavailable: typeof fetch = async () => new Response(null, { status: 410 });
  expect((await ingestKbPages(db, 'fixture', [pages[1]], unavailable)).failed).toEqual(['legacy.md']);
  expect(db.prepare('SELECT embedding_model FROM kb_pages WHERE path = ?').get('legacy.md')).toEqual({ embedding_model: null });

  const respond: typeof fetch = async (_url, init) => {
    expect(JSON.parse(String(init?.body)).model).toBe('second-model');
    vi.stubEnv('EMBEDDING_MODEL', 'next-model');
    return Response.json({ data: [{ embedding: [1, 0] }] });
  };
  expect((await ingestKbPages(db, 'fixture', [pages[1]], respond)).accepted).toEqual(['legacy.md']);
  expect(db.prepare('SELECT embedding_model FROM kb_pages WHERE path = ?').get('legacy.md')).toEqual({ embedding_model: 'second-model' });
  vi.stubEnv('EMBEDDING_MODEL', 'second-model');
  const result = await kbContext(db, subject, 'Topic', 3, respond);
  expect(result).toContain('[kb:legacy.md]');
  expect(result).not.toContain('foreign.md');
  expect(db.prepare("SELECT model FROM judgments WHERE judgment = 'kb_retrieval'").get()).toEqual({ model: 'second-model' });
});
