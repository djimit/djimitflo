import { createHmac, randomBytes } from 'node:crypto';

// At most one configuration per transport per operation. Never cache prompts, responses or credentials.
export function endpointBackoff(operation: 'safety' | 'query', unavailable: number) {
  // A process-local tag lets credential rotation invalidate a pause without retaining the credential.
  const nonce = randomBytes(32);
  const pauses = new WeakMap<typeof fetch, { key: string; until: number }>();
  return (transport: typeof fetch, model: string) => {
    const mode = process.env.NVIDIA_BACKOFF_MODE;
    if (mode !== 'shadow' && mode !== 'on') return;
    const key = createHmac('sha256', process.env.NVIDIA_API_KEY ?? '')
      .update(nonce).update(JSON.stringify([mode, process.env.NVIDIA_BASE_URL, model])).digest('hex');
    const prior = pauses.get(transport);
    const paused = prior?.key === key && Date.now() < prior.until;
    if (paused) console.info('nvidia_backoff', { operation, mode, status: unavailable });
    return {
      skip: paused && mode === 'on',
      observe(status: number) {
        // A simulated skip never sends a request in active mode. Its response cannot
        // extend or clear the simulated window. Count missed HTTP recovery separately.
        if (paused && mode === 'shadow') {
          if (status >= 200 && status < 300) console.info('nvidia_backoff_recovery', { operation, status });
          return;
        }
        if (status === unavailable) pauses.set(transport, { key, until: Date.now() + 600_000 });
        else if (pauses.get(transport)?.key === key) pauses.delete(transport);
      },
    };
  };
}
