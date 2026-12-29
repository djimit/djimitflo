import type { Task } from '@djimitflo/shared';
import { OpenCodeExecutor } from '../execution/executors/opencode-executor';
import { afterEach, expect, it, vi } from 'vitest';
import { EventEmitter } from 'node:events';
import type { ChildProcess } from 'node:child_process';
import { watchOpenCodeMemory } from '../execution/executors/opencode-memory';

afterEach(() => { vi.useRealTimers(); vi.unstubAllEnvs(); });
const worker = () => Object.assign(new EventEmitter(), { pid: 123 }) as ChildProcess;

it('stays inert unless explicitly shadow, never signals a process', async () => {
  const read = vi.fn();
  const report = vi.fn();
  for (const mode of [undefined, 'on', 'off']) {
    vi.stubEnv('OPENCODE_MEMORY_MODE', mode);
    const child = worker();
    watchOpenCodeMemory(child, 'test', read, report, 'linux');
    child.emit('close');
  }
  expect(read).not.toHaveBeenCalled();
  expect(report).not.toHaveBeenCalled();
});

it('reports a threshold crossing once, the largest observed root HWM and gaps, then stops', async () => {
  vi.useFakeTimers();
  vi.stubEnv('OPENCODE_MEMORY_MODE', 'shadow');
  const read = vi.fn().mockResolvedValueOnce('VmHWM: 2048 kB')
    .mockRejectedValueOnce(new Error('private')).mockResolvedValueOnce('VmHWM: 2097152 kB')
    .mockResolvedValueOnce('VmHWM: 2097160 kB');
  const report = vi.fn();
  const child = worker();
  watchOpenCodeMemory(child, 'test', read, report, 'linux');
  await vi.advanceTimersByTimeAsync(3000);
  child.emit('exit');
  child.emit('close');
  await vi.advanceTimersByTimeAsync(5000);
  expect(read).toHaveBeenCalledTimes(4);
  expect(read).toHaveBeenCalledWith('/proc/123/status');
  expect(report.mock.calls.map(c => c[0])).toEqual([
    { sessionId: 'test', phase: 'threshold', peakKiB: 2097152, samples: 2, gaps: 1 },
    { sessionId: 'test', phase: 'end', peakKiB: 2097160, samples: 3, gaps: 1 },
  ]);
});

it('does not overlap reads or report late data after exit', async () => {
  vi.useFakeTimers();
  vi.stubEnv('OPENCODE_MEMORY_MODE', 'shadow');
  let resolve!: (value: string) => void;
  const pending = new Promise<string>(done => { resolve = done; });
  const read = vi.fn(() => pending);
  const report = vi.fn();
  const child = worker();
  watchOpenCodeMemory(child, 'test', read, report, 'linux');
  await vi.advanceTimersByTimeAsync(4000);
  expect(read).toHaveBeenCalledTimes(1);
  child.emit('exit');
  resolve('VmHWM: 3000000 kB');
  await vi.advanceTimersByTimeAsync(3000);
  expect(report).toHaveBeenCalledExactlyOnceWith({ sessionId: 'test', phase: 'end', peakKiB: null, samples: 0, gaps: 0 });
});

it('observes an actual CLI session only on Linux and keeps a successful exit intact', async () => {
  vi.useRealTimers();
  vi.stubEnv('OPENCODE_MEMORY_MODE', 'shadow');
  const log = vi.spyOn(console, 'info').mockImplementation(() => {});
  try {
    const session = await new OpenCodeExecutor('/bin/echo').start(
      { id: 'memory-test', title: 'fixture', description: 'test' } as Task, { timeout: 5000 });
    for await (const _event of session.events) { /* drain the stream */ }
    await session.closed;
    expect(session.exit?.code).toBe(0);
    const rows = log.mock.calls.filter(([name]) => name === 'opencode_memory');
    expect(rows.length).toBe(process.platform === 'linux' ? 1 : 0);
    if (rows.length) expect(JSON.parse(rows[0][1])).toMatchObject({ phase: 'end', sessionId: session.id });
  } finally { log.mockRestore(); }
});
