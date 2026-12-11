import { afterEach, describe, expect, it, vi } from 'vitest';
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
  it('refuses success observed after the monotonic deadline even when the timer has not run', async () => {
    const clock = vi.spyOn(performance, 'now').mockReturnValueOnce(0).mockReturnValue(1100);
    try {
      const r = await spawnAsync(process.execPath, ['-e', 'process.exit(0)'], { timeout: 1000 });
      expect(r.status).toBeNull();
      expect(r.error?.message).toContain('ETIMEDOUT');
    } finally { clock.mockRestore(); }
  });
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

describe.skipIf(process.platform === 'win32')('bounded verifier process group', () => {
  afterEach(() => vi.unstubAllEnvs());

  it.each([false, true])('stops the inherited-pipe child at timeout (parent exited: %s)', async (earlyExit) => {
    vi.stubEnv('RUNTIME_PROCESS_GROUP_KILL', 'on');
    const worker = [
      "process.on('SIGTERM', () => { console.log('terminated'); process.exit(0); });",
      "console.log('started');",
      "setTimeout(() => console.log('natural finish'), 2500);",
    ].join(' ');
    const code = [
      "const { spawn } = require('node:child_process');",
      `const child = spawn(process.execPath, ['-e', ${JSON.stringify(worker)}], {stdio:['ignore','inherit','inherit']});`,
      earlyExit ? "child.unref();" : "setInterval(() => {}, 1000);",
    ].join(' ');
    const result = await spawnAsync(process.execPath, ['-e', code], { timeout: 1000 });
    expect(result.error?.message).toContain('ETIMEDOUT');
    expect(result.status).toBeNull();
    expect(result.stdout.trim().split(/\r?\n/)).toEqual(['started', 'terminated']);
  });

  it('retains a separate owner after the command exits and only a detached descendant holds a pipe', async () => {
    vi.stubEnv('RUNTIME_PROCESS_GROUP_KILL', 'on');
    const code = [
      "const owner = process.ppid;",
      `if (owner === ${process.pid}) process.exit(8);`,
      "const probe = 'setTimeout(() => { process.kill(' + owner + ', 0); console.log(\"owner alive\") }, 200)';",
      "require('node:child_process').spawn(process.execPath, ['-e', probe], {detached:true,stdio:['ignore','inherit','inherit']}).unref();",
    ].join(' ');
    const result = await spawnAsync(process.execPath, ['-e', code], { timeout: 2000 });
    expect(result).toMatchObject({ status: 0, stdout: 'owner alive\n' });
  });

  it('lets naturally draining output finish within the verifier deadline after its parent exits', async () => {
    vi.stubEnv('RUNTIME_PROCESS_GROUP_KILL', 'on');
    const code = "require('node:child_process').spawn(process.execPath,['-e','setTimeout(() => console.log(\"verified\"), 2400)'], {stdio:['ignore','inherit','inherit']}).unref();";
    const result = await spawnAsync(process.execPath, ['-e', code], { timeout: 4500 });
    expect(result.error).toBeUndefined();
    expect(result.status).toBe(0);
    expect(result.stdout.trim()).toBe('verified');
  });
});
