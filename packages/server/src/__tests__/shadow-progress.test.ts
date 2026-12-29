import { afterEach, expect, it, vi } from 'vitest';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Task } from '@djimitflo/shared';
import { OpenCodeExecutor } from '../execution/executors/opencode-executor';
import { endpointBackoff } from '../services/nvidia-backoff';

afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); vi.unstubAllEnvs(); });

it.each(['shadow','on'])('models fixed ten-minute windows without sliding on simulated skips (%s)', mode => {
  vi.useFakeTimers();
  vi.stubEnv('NVIDIA_BACKOFF_MODE', mode);
  const info = vi.spyOn(console,'info').mockImplementation(() => {});
  const pause = endpointBackoff('query',410);
  const calls = [0,6,12].map(minute => {
    vi.setSystemTime(minute * 60000);
    const attempt = pause(fetch,'test')!;
    if (!attempt.skip) attempt.observe(410);
    return !attempt.skip;
  });
  expect(calls).toEqual([true,mode === 'shadow',true]);
  expect(info.mock.calls.filter(([name]) => name === 'nvidia_backoff')).toHaveLength(1);
});

it('flags a successful shadow response that active backoff would have missed', () => {
  vi.stubEnv('NVIDIA_BACKOFF_MODE','shadow');
  const info = vi.spyOn(console,'info').mockImplementation(() => {});
  const pause = endpointBackoff('safety',404);
  pause(fetch,'test')!.observe(404);
  pause(fetch,'test')!.observe(200);
  expect(info).toHaveBeenCalledWith('nvidia_backoff_recovery',{operation:'safety',status:200});
});

it.each(['shadow','off','unbound','fast'])('records only worker counters even when event consumption ends early (%s)', async mode => {
  vi.stubEnv('WORKER_TIMING_MODE',mode === 'off' ? 'off' : 'shadow');
  vi.useFakeTimers({toFake:['setTimeout','clearTimeout']});
  const info = vi.spyOn(console,'info').mockImplementation(() => {});
  const dir = mkdtempSync(join(tmpdir(),'worker-progress-'));
  try {
    const bin = join(dir,'fixture');
    writeFileSync(bin, '#!/usr/bin/env node\nconsole.log(JSON.stringify({type:"step_finish",part:{reason:"private-output",tokens:{total:42}}}));\n',{mode:0o755});
    const task = { id:'loop-worker-12345678-1111-4444-aabb-123456789abc-abcdef01', title:'fixture', description:'private-input', metadata:{lease_id:'12345678-1111-4444-aabb-123456789abc',loop_run_id:'run'} } as unknown as Task;
    if (mode === 'unbound') task.metadata.lease_id = 'other';
    const session = await new OpenCodeExecutor(bin).start(task,{workingDirectory:dir,timeout:10000});
    for await (const _event of session.events) break;
    if (mode !== 'fast') vi.advanceTimersByTime(8500);
    await session.closed;
    vi.advanceTimersByTime(10000);
    expect((await session.result).status).toBe('completed');
    const logs = info.mock.calls.filter(([name]) => name === 'worker_progress');
    expect(logs.map(([,data]) => data.phase)).toEqual(mode === 'shadow' ? ['half','four_fifths','closed'] : mode === 'fast' ? ['closed'] : []);
    if (mode === 'shadow') {
      expect(logs[2][1]).toMatchObject({task_id:task.id,phase:'closed',steps:1,reported_tokens:42,budget_ms:10000});
      expect(JSON.stringify(logs)).not.toContain('private');
    }
  } finally { rmSync(dir,{recursive:true,force:true}); }
});
