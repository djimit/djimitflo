import { describe, expect, it, vi } from 'vitest';
import { GlideClient } from '../services/glide-client';

const response = (body: unknown, ok = true, status = 200) => {
  const result = new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
  Object.defineProperty(result, 'ok', { value: ok });
  return result;
};

describe('GlideClient', () => {
  it('posts the System One request and returns typed decisions', async () => {
    const fetchImpl = vi.fn(async () => response({ model: 'glide-0.4b', answers: { route: { type: 'choice', choice: 'local', confidence: 0.9 } } }));
    const client = new GlideClient('http://127.0.0.1:8001/', 'secret', 5_000, fetchImpl);

    await expect(client.decide({ state: { task: 'test' }, questions: { route: { type: 'choice', instructions: 'Where?', criteria: { local: 'Local' } } } })).resolves.toMatchObject({ model: 'glide-0.4b' });
    expect(fetchImpl).toHaveBeenCalledWith('http://127.0.0.1:8001/v1/systemone', expect.objectContaining({
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer secret' },
    }));
  });

  it.each([null, {}, { type: 'choice' }, { type: 'score', score: 1 }, { type: 'choice', choice: 'local', confidence: 'high' }])(
    'rejects invalid decisions for the requested question', async (route) => {
      const client = new GlideClient('http://glide', '', 5_000, vi.fn(async () => response({ answers: { route } })));
      await expect(client.decide({ state: {}, questions: { route: { type: 'choice', instructions: 'Where?' } } })).rejects.toThrow('GLIDE_INVALID_RESPONSE');
    },
  );

  it('fails closed on HTTP and malformed responses', async () => {
    await expect(new GlideClient('http://glide', '', 5_000, vi.fn(async () => response({ error: 'down' }, false, 503))).decide({ state: 'x', questions: {} })).rejects.toThrow('GLIDE_HTTP_503');
    await expect(new GlideClient('http://glide', '', 5_000, vi.fn(async () => response({ nope: true }))).decide({ state: 'x', questions: {} })).rejects.toThrow('GLIDE_INVALID_RESPONSE');
  });
});
