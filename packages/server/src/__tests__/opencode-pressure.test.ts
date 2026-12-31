import { afterEach, expect, it, vi } from 'vitest';
import type { Task } from '@djimitflo/shared';
import { OpenCodeExecutor } from '../execution/executors/opencode-executor';
import * as memory from '../execution/executors/opencode-memory';

afterEach(() => { vi.restoreAllMocks(); vi.unstubAllEnvs(); });

it.each(['shadow','off','unbound','memory-off'])('captures partial worker counters on the actual memory threshold before exit (%s)', async mode => {
  vi.stubEnv('OPENCODE_MEMORY_MODE', mode === 'memory-off' ? 'off' : 'shadow');
  vi.stubEnv('WORKER_TIMING_MODE', mode === 'off' ? 'off' : 'shadow');
  const log = vi.spyOn(console,'info').mockImplementation(() => {});
  const watch = memory.watchOpenCodeMemory;
  vi.spyOn(memory,'watchOpenCodeMemory').mockImplementation((child, id, _read, report) =>
    watch(child, id, async () => 'VmHWM: 2200000 kB', report, 'linux'));
  const task = { id:'loop-worker-lease-12345678-abcdef01', title:'private', description:'private',
    metadata:{lease_id:mode === 'unbound' ? 'other' : 'lease-12345678',loop_run_id:'run'} } as unknown as Task;
  const session = await new OpenCodeExecutor('/bin/echo').start(task,{timeout:10000});
  for await (const _event of session.events) { /* drain */ }
  await session.closed;
  expect(session.exit?.code).toBe(0);
  const rows = log.mock.calls.filter(([name]) => name === 'opencode_memory').map(([,v]) => JSON.parse(v));
  if (mode === 'memory-off') return expect(rows).toHaveLength(0);
  expect(rows.map(r => r.phase)).toEqual(['threshold','end']);
  if (mode === 'shadow') {
    expect(rows[0].progress).toMatchObject({task_id:task.id,budget_ms:10000,steps:0,reported_tokens:null});
    expect(rows[0].progress.elapsed_ms).toBeGreaterThanOrEqual(0);
  } else expect(rows[0]).not.toHaveProperty('progress');
  expect(rows[1]).not.toHaveProperty('progress');
  expect(JSON.stringify(rows)).not.toContain('private');
});
