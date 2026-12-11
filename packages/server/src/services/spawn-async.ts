import { spawn, type ChildProcess, type SpawnOptions } from 'child_process';
import { runtimeProcessClosed, spawnRuntime, stopRuntimeProcess } from '../execution/executors/runtime-process';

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
    // hard ceiling at the sink: timeouts can originate in a request body (POST /loops/runs/:id/run-checks); clamped to MAX_TIMEOUT_MS
    // (callers clamp to <= 600 s, so only a bug reaches this; ponytail: an upper-bound guard is what CodeQL recognises, Math.min is not)
    let ms = Number(timeout) || 0;
    if (ms > MAX_TIMEOUT_MS) ms = MAX_TIMEOUT_MS;
    let child: ChildProcess;
    let drainTimer: NodeJS.Timeout | undefined;
    const options: SpawnOptions = { ...spawnOpts, stdio: ['ignore', 'pipe', 'pipe'] };
    try {
      child = ms > 0 ? spawnRuntime(command, args, options, 'after-close') : spawn(command, args, options);
    } catch (e) {
      resolve({ status: null, stdout, stderr, error: e instanceof Error ? e : new Error(String(e)) }); return;
    }
    child.stdout?.on('data', (c: Buffer) => { stdout = append(stdout, c); });
    child.stderr?.on('data', (c: Buffer) => { stderr = append(stderr, c); });
    if (ms > 0 && ms <= MAX_TIMEOUT_MS) {
      void runtimeProcessClosed(child);
      timer = setTimeout(() => {
        error = new Error(`spawnAsync ${command} ETIMEDOUT`);
        void stopRuntimeProcess(child, { graceMs: 5_000 });
        // A Windows or separately detached descendant may keep our pipes open after the
        // owned process has exited. Release only our local handles after TERM/KILL grace.
        drainTimer = setTimeout(() => {
          child.stdout?.destroy();
          child.stderr?.destroy();
          finish(null);
        }, 5_250);
        drainTimer.unref();
      }, ms);
    }
    let done = false;
    const finish = (code: number | null) => {
      if (done) return;
      done = true;
      if (timer) clearTimeout(timer);
      if (drainTimer) clearTimeout(drainTimer);
      resolve({ status: error ? null : code, stdout, stderr, error });
    };
    child.once('error', (e) => { error ??= e; if (child.pid === undefined) finish(null); }); // not started (ENOENT): no 'close' guaranteed
    child.once('close', (code) => finish(code));
  });
}
