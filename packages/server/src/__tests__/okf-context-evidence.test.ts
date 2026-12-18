import { afterEach, expect, it, vi } from 'vitest';
import { ContextInjectionService } from '../services/context-injection-service';

afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

function fixture(payloads: unknown[]) {
  vi.stubEnv('QDRANT_URL', 'http://fixture.invalid');
  vi.stubEnv('DJIMITKB_MCP_URL', '');
  vi.stubGlobal('fetch', vi.fn(async (url: string) => {
    if (url.endsWith('/api/embeddings')) return Response.json({ embedding: [1] });
    if (url.endsWith('/collections/djimit_okf/points/search')) {
      return Response.json({ result: payloads.map(payload => ({ score: 0.9, payload })) });
    }
    return new Response(null, { status: 503 });
  }));
  return new ContextInjectionService();
}

it('does not present a text-only OKF point as usable evidence', async () => {
  const service = fixture([{ text: 'unreviewed', source: 'other' }]);
  const snapshot = await service.injectContextSnapshot('question');
  expect(snapshot.sources).toEqual([]);
  expect(snapshot.text).toBe('');
  expect(snapshot.unavailable).toContainEqual({ source: 'okf_search', reason: 'invalid_content_excerpt' });
  expect(await service.collectCandidates('question')).toEqual([]);
});

it('preserves usable OKF evidence and reports partial results', async () => {
  const service = fixture([{ content_excerpt: '  ' }, { content_excerpt: 42 }, { content_excerpt: 'valid passage' }]);
  const snapshot = await service.injectContextSnapshot('question');
  expect(snapshot.sources).toEqual(['okf_search']);
  expect(snapshot.text).toContain('valid passage');
  expect(snapshot.unavailable?.filter(entry => entry.source === 'okf_search')).toEqual([
    { source: 'okf_search', reason: 'invalid_content_excerpt' },
  ]);
  expect(await service.collectCandidates('question')).toHaveLength(1);
});

it('distinguishes no OKF hits from malformed hits', async () => {
  const snapshot = await fixture([]).injectContextSnapshot('question');
  expect(snapshot.unavailable?.some(entry => entry.source === 'okf_search')).toBeFalsy();
});

it('identifies an empty related passage without blaming the valid primary hit', async () => {
  const service = fixture([]);
  vi.spyOn(service as unknown as { searchOkfMcp(): Promise<unknown[]> }, 'searchOkfMcp').mockResolvedValue([
    { source: 'okf_search', excerpt: 'valid passage', score: 0.9 },
    { source: 'okf_related', excerpt: ' ', score: 0.85 },
  ]);
  const snapshot = await service.injectContextSnapshot('question');
  expect(snapshot.sources).toEqual(['okf_search']);
  expect(snapshot.unavailable?.filter(entry => entry.source.startsWith('okf_'))).toEqual([
    { source: 'okf_related', reason: 'invalid_content_excerpt' },
  ]);
});
