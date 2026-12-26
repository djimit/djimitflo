import type { SpawnOptions } from 'child_process';
import { runtimeProcessGroupKillEnabled, spawnRuntime, stopRuntimeProcess } from '../execution/executors/runtime-process';

/**
 * Event-loop-freeze plan (2026-11-18): `spawnSync` for minutes-long commands (npm checks, npm ci) froze the whole server —
 * prod 00:08–00:17Z: a 7m40s test:changed, /health timing out, no request served. This is the non-blocking twin with the
 * result shape the callers already read from spawnSync: `status` (null when killed/not started), `stdout`, `stderr`, and
 * `error` whose message contains ETIMEDOUT on a timeout. Output beyond `maxBuffer` is dropped (spawnSync would kill instead).
 */
const MAX_TIMEOUT_MS = 60 * 60_000;

export interface SpawnAsyncResult { status: number | null; stdout: string; stderr: string; error?: Error }

export function spawnAsync(command: string, args: readonly string[], opts: SpawnOptions & { timeout?: number; maxBuffer?: number } = {}): Promise<SpawnAsyncResult> {
  const { timeout, maxBuffer = 5 * 1024 * 1024, ...spawnOpts } = opts;
  return new Promise((resolve) => {
    let stdout = '', stderr = '', error: Error | undefined, timer: NodeJS.Timeout | undefined;
    const append = (cur: string, chunk: Buffer) => (cur.length >= maxBuffer ? cur : (cur + chunk.toString('utf8')).slice(0, maxBuffer));
    const grouped = runtimeProcessGroupKillEnabled();
    let child;
    try { child = spawnRuntime(command, args, { ...spawnOpts, stdio: ['ignore', 'pipe', 'pipe'] }); } catch (e) {
      resolve({ status: null, stdout, stderr, error: e instanceof Error ? e : new Error(String(e)) }); return;
    }
    child.stdout?.on('data', (c: Buffer) => { stdout = append(stdout, c); });
    child.stderr?.on('data', (c: Buffer) => { stderr = append(stderr, c); });
    // hard ceiling at the sink: timeouts can originate in a request body (POST /loops/runs/:id/run-checks); clamped to MAX_TIMEOUT_MS
    // (callers clamp to <= 600 s, so only a bug reaches this; ponytail: an upper-bound guard is what CodeQL recognises, Math.min is not)
    let ms = Number(timeout) || 0;
    if (ms > MAX_TIMEOUT_MS) ms = MAX_TIMEOUT_MS;
    if (ms > 0 && ms <= MAX_TIMEOUT_MS) timer = setTimeout(() => {
      error = new Error(`spawnAsync ${command} ETIMEDOUT`);
      // npm may exit before its test runner closes the inherited stdout/stderr pipes.
      if (grouped) void stopRuntimeProcess(child);
      else child.kill('SIGTERM');
    }, ms);
    let done = false;
    const finish = (code: number | null) => { if (done) return; done = true; if (timer) clearTimeout(timer); resolve({ status: error ? null : code, stdout, stderr, error }); };
    child.once('error', (e) => { error ??= e; if (child.pid === undefined) finish(null); }); // not started (ENOENT): no 'close' guaranteed
    child.once('close', (code) => finish(code));
  });
}
