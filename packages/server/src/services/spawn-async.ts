import { spawnVerifier } from './verifier-process';
import { spawn, type ChildProcess, type SpawnOptions } from 'child_process';
import { runtimeProcessClosed, runtimeProcessGroupKillEnabled, stopRuntimeProcess } from '../execution/executors/runtime-process';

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
  const started = performance.now();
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
    // Explicit detachment and AbortSignal require native spawn option semantics. Current
    // verification and install callers supply only cwd and env, plus timeout/output budgets.
    const supervised = ms > 0 && runtimeProcessGroupKillEnabled() && !spawnOpts.detached && !spawnOpts.signal;
    let verifierStatus: number | null | undefined;
    try {
      child = supervised ? spawnVerifier(command, args, spawnOpts, ms - (performance.now() - started), (status, err) => {
        verifierStatus = status;
        error ??= err;
      }) : spawn(command, args, options);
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
      // A busy event loop can dispatch close before the overdue timeout callback.
      if (ms > 0 && performance.now() - started >= ms) error ??= new Error(`spawnAsync ${command} ETIMEDOUT`);
      if (supervised && verifierStatus === undefined) error ??= new Error('Verifier supervisor exited without a result');
      const exitStatus = supervised ? verifierStatus ?? null : code;
      resolve({ status: error ? null : exitStatus, stdout, stderr, error });
    };
    child.once('error', (e) => { error ??= e; if (child.pid === undefined) finish(null); }); // not started (ENOENT): no 'close' guaranteed
    child.once('close', (code) => finish(code));
  });
}
