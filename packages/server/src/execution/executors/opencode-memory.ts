import type { ChildProcess } from 'node:child_process';
import { readFile } from 'node:fs/promises';

type MemorySample = { sessionId: string; phase: 'threshold' | 'end'; peakKiB: number | null; samples: number; gaps: number;
  progress?: { task_id: string; elapsed_ms: number; budget_ms: number; steps?: number; reported_tokens: number | null };
};
export const reportOpenCodeMemory = (record: MemorySample) => console.info('opencode_memory', JSON.stringify(record));

/** Linux root process only. VmHWM is a high-water mark, not a limit or a process-tree measurement. */
export function watchOpenCodeMemory(
  child: ChildProcess, sessionId: string,
  read = (file: string) => readFile(file, 'utf8'),
  report = reportOpenCodeMemory,
  platform: NodeJS.Platform = process.platform,
): void {
  if (process.env.OPENCODE_MEMORY_MODE !== 'shadow' || platform !== 'linux' || !child.pid) return;
  const file = '/proc/' + child.pid + '/status';
  let peakKiB: number | null = null;
  let samples = 0, gaps = 0;
  let ended = false;
  let timer: NodeJS.Timeout | undefined;
  const emit = (phase: 'threshold' | 'end') => {
    try { report({ sessionId, phase, peakKiB, samples, gaps }); } catch { /* telemetry only */ }
  };
  const finish = () => {
    if (ended) return;
    ended = true;
    clearTimeout(timer);
    emit('end');
  };
  child.once('exit', finish);
  child.once('close', finish);
  const sample = async () => {
    let value = NaN;
    try {
      value = Number(/^VmHWM:[ \t]+(\d+) kB$/m.exec(await read(file))?.[1]);
    } catch { /* missing procfs entry is a gap */ }
    if (ended) return;
    if (Number.isSafeInteger(value) && value > 0) {
      samples++;
      const thresholdKiB = 2 * 1024 * 1024;
      const crossed = (peakKiB ?? 0) < thresholdKiB && value >= thresholdKiB;
      peakKiB = Math.max(peakKiB ?? 0, value);
      if (crossed) emit('threshold');
    } else gaps++;
    timer = setTimeout(sample, 1000);
    timer.unref();
  };
  void sample();
}
