import { mkdtempSync, mkdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it, vi } from 'vitest';
import { ContextInjectionService } from '../services/context-injection-service';
import { KnowledgeRuntimeService } from '../services/knowledge-runtime-service';

it('reads only regular concepts in the configured OKF tree', () => {
  const temp = mkdtempSync(join(tmpdir(), 'okf-boundary-'));
  const root = join(temp, 'okf');
  mkdirSync(root);
  writeFileSync(join(temp, 'outside.md'), 'unrelated fixture');
  writeFileSync(join(root, 'inside.md'), 'trusted fixture');
  symlinkSync(join(temp, 'outside.md'), join(root, 'alias.md'));
  const resolve = vi.spyOn(KnowledgeRuntimeService, 'resolveCanonicalOkfBase').mockReturnValue(root);
  try {
    const service = new ContextInjectionService() as unknown as { readOkfConcept(id: string): string | null };
    expect(service.readOkfConcept('inside')).toBe('trusted fixture');
    expect(service.readOkfConcept('../outside')).toBeNull();
    expect(service.readOkfConcept('alias')).toBeNull();
  } finally { resolve.mockRestore(); rmSync(temp, { recursive: true, force: true }); }
});

it('separates denied and unavailable sources from a successful empty result', async () => {
  vi.stubEnv('QDRANT_URL', 'https://vectors.example.test');
  vi.stubEnv('DJIMITKB_MCP_URL', 'https://knowledge.example.test');
  let degraded = true;
  vi.stubGlobal('fetch', vi.fn(async (request: string) => {
    const path = new URL(request).pathname;
    const json = (body: unknown) => new Response(JSON.stringify(body));
    if (path === '/api/embeddings') return json({ embedding: [1, 0, 0] });
    if (path === '/collections/djimitflo_swarm') return json({ result: { config: { params: { vectors: { size: 3 } } } } });
    if (path === '/collections/djimitflo_swarm/points/search') return json({ result: [] });
    if (path === '/collections/djimit_okf/points/search') {
      return degraded ? new Response(null, { status: 401 }) : json({ result: [] });
    }
    if (path === '/search') return degraded ? new Response(null, { status: 503 }) : json({ results: [] });
    throw new Error('Unplanned fixture request');
  }));
  try {
    const service = new ContextInjectionService();
    const unavailable = await service.injectContextSnapshot('synthetic task');
    expect(unavailable).toMatchObject({ text: '', sources: [], unavailable: expect.arrayContaining([
      { source: 'okf_search', reason: 'access_denied' },
      { source: 'djimitkb_search', reason: 'http_503' },
    ]) });
    degraded = false;
    const empty = await service.injectContextSnapshot('synthetic task');
    expect(empty).toMatchObject({ text: '', sources: [] });
    expect(empty.unavailable).toBeUndefined();
  } finally { vi.unstubAllEnvs(); vi.unstubAllGlobals(); }
});
