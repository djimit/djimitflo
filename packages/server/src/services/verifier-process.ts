import type { ChildProcess, SpawnOptions } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { signalRuntimeProcess, spawnRuntime } from '../execution/executors/runtime-process';

// This process owns the group's numeric id until the daemon has the command's result AND
// both output pipes have drained. A command wrapper can therefore exit without leaving
// a recyclable group id behind. The supervisor receives argv and environment over its
// private IPC channel. Candidate environment variables apply only to the actual command.
const supervisor = `
const { spawn } = require('node:child_process');
const { closeSync } = require('node:fs');
let stopping = false;
process.on('SIGTERM', () => { stopping = true; });
process.on('disconnect', () => process.kill(-process.pid, 'SIGKILL'));
process.once('message', ({ command, args, options, deadlineNs }) => {
  let worker;
  try {
    if (stopping || process.hrtime.bigint() >= BigInt(deadlineNs)) throw new Error('Verifier ETIMEDOUT before launch');
    worker = spawn(command, args, { ...options, stdio: ['ignore', 1, 2] });
  } catch (error) {
    closeSync(1); closeSync(2);
    process.send({ status: null, error: error.message, code: error.code });
    return;
  }
  closeSync(1); closeSync(2);
  let failure;
  worker.on('error', error => { failure = error; });
  worker.once('close', status => process.send({ status, error: failure?.message, code: failure?.code }));
});
`;

export function spawnVerifier(command: string, args: readonly string[], options: SpawnOptions, remainingMs: number,
  onResult: (status: number | null, error?: Error) => void): ChildProcess {
  const deadlineNs = (process.hrtime.bigint() + BigInt(Math.max(0, Math.floor(remainingMs * 1e6)))).toString();
  const request = { command, args, deadlineNs, options: { ...options,
    cwd: options.cwd instanceof URL ? fileURLToPath(options.cwd) : options.cwd, env: options.env ?? process.env } };
  const child = spawnRuntime(process.execPath, ['--input-type=commonjs', '-e', supervisor],
    { stdio: ['ignore', 'pipe', 'pipe', 'ipc'], env: {} }, 'supervised');
  let reported = false;
  const release = () => {
    if (reported && child.stdout?.readableEnded && child.stderr?.readableEnded) {
      // Only a live, owned leader can identify this group. Its exit discards ownership.
      signalRuntimeProcess(child, 'SIGKILL');
    }
  };
  child.once('message', (message: { status: number | null; error?: string; code?: string }) => {
    reported = true;
    onResult(message.status, message.error ? Object.assign(new Error(message.error), { code: message.code }) : undefined);
    release();
  });
  child.stdout?.once('end', release);
  child.stderr?.once('end', release);
  try {
    child.send(request, err => {
      if (err) {
        onResult(null, err);
        signalRuntimeProcess(child, 'SIGKILL');
      }
    });
  } catch (error) {
    signalRuntimeProcess(child, 'SIGKILL');
    throw error;
  }
  return child;
}
