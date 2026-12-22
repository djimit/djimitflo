import { describe, expect, it, vi } from 'vitest';
import { spawnAsync } from '../services/spawn-async';

describe('spawnAsync (event-loop-freeze plan)', () => {
  it('returns exit status and output like spawnSync', async () => {
    const r = await spawnAsync(process.execPath, ['-e', 'process.stdout.write("out"); process.stderr.write("err"); process.exit(3)']);
    expect(r).toMatchObject({ status: 3, stdout: 'out', stderr: 'err' });
    expect(r.error).toBeUndefined();
  });
  it('a timeout kills the child, status null, error mentions ETIMEDOUT', async () => {
    const r = await spawnAsync(process.execPath, ['-e', 'setTimeout(() => {}, 10000)'], { timeout: 200 });
    expect(r.status).toBeNull();
    expect(r.error?.message).toContain('ETIMEDOUT');
  });
  it.skipIf(process.platform === 'win32')('terminates the test runner holding npm stdout on timeout', async () => {
    vi.stubEnv('RUNTIME_PROCESS_GROUP_KILL', 'on');
    try {
      // The descendant inherits the pipe and would otherwise outlive the npm-like wrapper.
      const nested = "process.stdout.write('ready'); setTimeout(() => process.stdout.write('late'), 3500)";
      const wrapper = `require('node:child_process').spawn(process.execPath, ['-e', ${JSON.stringify(nested)}], { stdio: 'inherit' })`;
      const result = await spawnAsync(process.execPath, ['-e', wrapper], { timeout: 1500 });
      expect(result.error?.message).toContain('ETIMEDOUT');
      expect(result.status).toBeNull();
      expect(result.stdout).toBe('ready');
    } finally { vi.unstubAllEnvs(); }
  }, 12_000);
  it('a missing binary resolves (status null + error) instead of throwing', async () => {
    const r = await spawnAsync('definitely-not-a-binary-xyz', []);
    expect(r.status).toBeNull();
    expect(r.error).toBeDefined();
  });
  it('keeps the event loop free while the child runs', async () => {
    let ticks = 0; const iv = setInterval(() => { ticks++; }, 20);
    await spawnAsync(process.execPath, ['-e', 'setTimeout(() => {}, 300)']);
    clearInterval(iv);
    expect(ticks).toBeGreaterThan(5);
  });
  it('caps output at maxBuffer', async () => {
    const r = await spawnAsync(process.execPath, ['-e', 'process.stdout.write("x".repeat(5000))'], { maxBuffer: 100 });
    expect(r.stdout.length).toBe(100);
  });
});
