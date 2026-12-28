import { createHash } from 'node:crypto';

// At most one configuration per transport per operation. Never cache prompts, responses or credentials.
export function endpointBackoff(operation: 'safety' | 'query', unavailable: number) {
  const pauses = new WeakMap<typeof fetch, { key: string; until: number }>();
  return (transport: typeof fetch, model: string) => {
    const mode = process.env.NVIDIA_BACKOFF_MODE;
    if (mode !== 'shadow' && mode !== 'on') return;
    const key = createHash('sha256').update(JSON.stringify([mode, process.env.NVIDIA_BASE_URL, model, process.env.NVIDIA_API_KEY])).digest('hex');
    const prior = pauses.get(transport);
    const paused = prior?.key === key && Date.now() < prior.until;
    if (paused) console.info('nvidia_backoff', { operation, mode, status: unavailable });
    return {
      skip: paused && mode === 'on',
      observe(status: number) {
        if (status === unavailable) pauses.set(transport, { key, until: Date.now() + 600_000 });
        else if (pauses.get(transport)?.key === key) pauses.delete(transport);
      },
    };
  };
}
