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

  it('checks probabilities, score levels and the allowed choice keys', async () => {
    const questions = {
      urgent: { type: 'noul', instructions: 'Urgent?' },
      route: { type: 'choice', instructions: 'Where?', criteria: { local: '' } },
      risk: { type: 'score', instructions: 'Risk?', criteria: { '0': 'low', '1': 'high' } },
    } as const;
    const valid = { urgent: { type: 'noul', noul: 0.8 }, route: { type: 'choice', choice: 'local' }, risk: { type: 'score', score: 1, expected_level: 0.8 } };
    const decide = (answers: unknown) => new GlideClient('http://glide', '', 5_000, vi.fn(async () => response({ answers }))).decide({ questions, state: {} });
    await expect(decide(valid)).resolves.toMatchObject({ answers: valid });
    for (const change of [{ urgent: { type: 'noul', noul: -1 } }, { risk: { type: 'score', score: 2 } }, { route: { type: 'choice', choice: 'other' } }]) {
      await expect(decide({ ...valid, ...change })).rejects.toThrow('GLIDE_INVALID_RESPONSE');
    }
  });

  it('fails closed on HTTP and malformed responses', async () => {
    await expect(new GlideClient('http://glide', '', 5_000, vi.fn(async () => response({ error: 'down' }, false, 503))).decide({ state: 'x', questions: {} })).rejects.toThrow('GLIDE_HTTP_503');
    await expect(new GlideClient('http://glide', '', 5_000, vi.fn(async () => response({ nope: true }))).decide({ state: 'x', questions: {} })).rejects.toThrow('GLIDE_INVALID_RESPONSE');
  });
});
