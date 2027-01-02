import { afterEach, expect, it, vi } from 'vitest';
import Database from 'better-sqlite3';
import { schema } from '../database/schema';
import { runMigrations } from '../database/migrate';
import { checkContentSafety, resetContentSafetyPause } from '../services/content-safety';
import { nvidiaVector } from '../services/proposal-dedupe';
import { LoopWorkerExecutorService } from '../services/loop-worker-executor-service';
import type { LoopService } from '../services/loop-service';

function setup() {
  const db = new Database(':memory:');
  db.exec(schema); runMigrations(db);
  vi.stubEnv('CONTENT_SAFETY_MODE', 'shadow'); vi.stubEnv('NVIDIA_API_KEY', 'fixture');
  resetContentSafetyPause();
  return db;
}
afterEach(() => { vi.unstubAllEnvs(); vi.useRealTimers(); });

it('backs off missing shadow classifiers without clearing subjects or bypassing acting checks', async () => {
  const db = setup();
  vi.stubEnv('NVIDIA_BACKOFF_MODE', 'on');
  const f = vi.fn().mockResolvedValue({ ok: false, status: 404 });
  const call = (acting = false) => checkContentSafety(db, { type: 'social_reply', id: 'a' }, 'hello', f, false, acting);
  expect(await call()).toBeNull(); expect(await call()).toBeNull();
  expect(f).toHaveBeenCalledTimes(1);
  expect(db.prepare('SELECT decision FROM judgments').all()).toEqual([{ decision: 'error' }]);
  await call(true); expect(f).toHaveBeenCalledTimes(2);
  vi.stubEnv('CONTENT_SAFETY_MODEL', 'other');
  await call(); expect(f).toHaveBeenCalledTimes(3);
  db.close();
});

it('bounds repeat query probes after 410, isolates passage calls and retries after expiry', async () => {
  vi.useFakeTimers(); vi.stubEnv('NVIDIA_BACKOFF_MODE', 'on');
  const f = vi.fn().mockResolvedValue({ ok: false, status: 410 });
  const query = () => nvidiaVector('text', f, 'query');
  expect(await query()).toBe('gone'); expect(await query()).toBe('gone');
  expect(f).toHaveBeenCalledTimes(1);
  await nvidiaVector('text', f, 'passage'); expect(f).toHaveBeenCalledTimes(2);
  vi.advanceTimersByTime(600001);
  f.mockResolvedValue({ ok: true, json: async () => ({ data: [{ embedding: [1, 0] }] }) });
  expect(await query()).toEqual(new Float32Array([1, 0]));
});

it.each(['off', 'shadow'])('keeps transport unchanged in %s', async mode => {
  vi.stubEnv('NVIDIA_BACKOFF_MODE', mode);
  const f = vi.fn().mockResolvedValue({ ok: false, status: 410 });
  await nvidiaVector('a', f, 'query'); await nvidiaVector('b', f, 'query');
  expect(f).toHaveBeenCalledTimes(2);
});

it('retains task time and configured model provenance across approval resume without inferring an effective model', async () => {
  const db = setup();
  vi.stubEnv('WORKER_TIMING_MODE', 'shadow');
  const meta = { lease_id: 'l', loop_run_id: 'r', timeoutMs: 300000, executionResult: { status: 'failed', message: 'timed out' } };
  db.prepare("INSERT INTO tasks(id,title,description,status,priority,risk_level,execution_mode,metadata,started_at,failed_at,execution_time_ms) VALUES('t','test','fixture','failed','low','low','local',?,'2026-01-01T10:00:00Z','2026-01-01T10:05:01Z',301000)").run(JSON.stringify(meta));
  const service = new LoopWorkerExecutorService(db, {} as LoopService);
  const resume = (id: string) => Reflect.get(service, 'executeViaEngine').call(service, { id: 'r' }, { id, metadata: { execution_task_id: 't', model_id: 'ollama/configured' } }, 'opencode');
  const result = await resume('l');
  expect(result.timedOut).toBe(true);
  expect(result.timedOutAt).toBeUndefined();
  expect(result.taskObservation).toMatchObject({ elapsed_ms: 301000, timeout_ms: 300000, failed_at: '2026-01-01T10:05:01Z', model_source: 'configured_only', resumed: true });
  expect((await resume('other')).taskObservation).toBeUndefined();
  vi.stubEnv('WORKER_TIMING_MODE','off');
  expect((await resume('l')).taskObservation).toBeUndefined();
  db.close();
});

it('never suppresses prompt-bound or enforced checks and probes again after credential rotation', async () => {
  const db = setup();
  vi.stubEnv('NVIDIA_BACKOFF_MODE', 'on');
  const f = vi.fn().mockResolvedValue({ ok: false, status: 404 });
  const call = (prompt = false) => checkContentSafety(db, { type: 'social_reply', id: 'a' }, 'hello', f, prompt);
  await call(); await call(true);
  vi.stubEnv('CONTENT_SAFETY_MODE', 'enforce');
  await call();
  vi.stubEnv('CONTENT_SAFETY_MODE', 'shadow'); vi.stubEnv('NVIDIA_API_KEY', 'rotated-fixture');
  await call(); await call();
  expect(f).toHaveBeenCalledTimes(4);
  expect(db.prepare("SELECT count(*) n FROM judgments WHERE decision!='error'").get()).toEqual({ n: 0 });
  db.close();
});

it('does not turn transient, auth or 404 embedding failures into a retired vector space', async () => {
  vi.stubEnv('NVIDIA_BACKOFF_MODE', 'on');
  for (const status of [400, 401, 403, 404]) {
    const f = vi.fn().mockResolvedValue({ ok: false, status });
    expect(await nvidiaVector('a', f, 'query')).toBeNull();
    expect(await nvidiaVector('b', f, 'query')).toBeNull();
    expect(f).toHaveBeenCalledTimes(2);
  }
});

it.each(['on','shadow'])('bounds concurrent recovery probes only in active mode (%s)', async mode => {
  vi.useFakeTimers(); vi.stubEnv('NVIDIA_BACKOFF_MODE', mode);
  const gone = { ok: false, status: 410 };
  let release!: () => void;
  const delayed = new Promise(resolve => { release = () => resolve(gone); });
  const f = vi.fn().mockResolvedValue(gone).mockResolvedValueOnce(gone).mockReturnValueOnce(delayed);
  const query = () => nvidiaVector('example', f, 'query');
  await query();
  vi.advanceTimersByTime(600_001);
  const pending = query();
  await Promise.all(Array.from({ length: 20 }, query));
  expect(f).toHaveBeenCalledTimes(mode === 'on' ? 2 : 22);
  await nvidiaVector('example', f, 'passage');
  expect(f).toHaveBeenCalledTimes(mode === 'on' ? 3 : 23);
  release(); await pending;
});

it('releases a recovery probe after a transport failure', async () => {
  vi.useFakeTimers(); vi.stubEnv('NVIDIA_BACKOFF_MODE','on');
  const f = vi.fn().mockResolvedValueOnce({ok:false,status:410}).mockRejectedValue(new Error('offline'));
  await nvidiaVector('x',f,'query');
  vi.advanceTimersByTime(600_001);
  expect(await nvidiaVector('x',f,'query')).toBeNull();
  expect(await nvidiaVector('x',f,'query')).toBeNull();
  expect(f).toHaveBeenCalledTimes(3);
});

it('reserves one safety recovery check and leaves acting requests independent', async () => {
  const db = setup();
  vi.useFakeTimers(); vi.stubEnv('NVIDIA_BACKOFF_MODE','on');
  const missing = {ok:false,status:404};
  let release!: () => void;
  const delayed = new Promise(resolve => { release = () => resolve(missing); });
  const f = vi.fn().mockResolvedValue(missing).mockResolvedValueOnce(missing).mockReturnValueOnce(delayed);
  const check = (acting = false) => checkContentSafety(db,{type:'social_reply',id:'s'},'example',f,false,acting);
  await check();
  vi.advanceTimersByTime(600_001);
  const probe = check();
  expect(await check()).toBeNull();
  expect(f).toHaveBeenCalledTimes(2);
  await check(true);
  expect(f).toHaveBeenCalledTimes(3);
  release(); await probe;
  expect(db.prepare('SELECT count(*) n FROM judgments WHERE decision != ?').get('error')).toEqual({n:0});
  db.close();
});
