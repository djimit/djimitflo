import { describe, it, expect, vi, beforeEach } from 'vitest';
import { EventEmitter } from 'events';
import { OpenCodeExecutor } from '../execution/executors/opencode-executor';
import type { Task } from '@djimitflo/shared';
import type { ExecutorOptions } from '../execution/types';

function makeTask(overrides: Partial<Task> = {}): Task {
  return {
    id: 'test-task-id',
    title: 'Test task',
    description: 'echo hello world',
    status: 'pending' as any,
    priority: 'medium' as any,
    risk_level: 'low' as any,
    execution_mode: 'local' as any,
    agent_id: null,
    parent_task_id: null,
    repository_id: null,
    instruction_profile_id: null,
    started_at: null,
    completed_at: null,
    failed_at: null,
    execution_time_ms: null,
    token_usage: null,
    tags: [],
    metadata: {},
    created_at: new Date().toISOString(),
    updated_at: new Date().toISOString(),
    ...overrides,
  };
}

describe('OpenCodeExecutor', () => {
  let executor: OpenCodeExecutor;

  beforeEach(() => {
    executor = new OpenCodeExecutor('/usr/bin/opencode');
  });

  it('starts the requested runtime deadline on dispatch even after a longer pre-dispatch wait', async () => {
    const timeout = 100;
    const executor = new OpenCodeExecutor(process.execPath);
    // Keep the real process lifecycle and timer, replacing only the external OpenCode CLI arguments.
    vi.spyOn(executor as any, 'buildOpenCodeArgs').mockReturnValue(['-e', 'setInterval(() => {}, 1000)']);
    const session = await executor.start(makeTask(), { timeout });
    let settled = false;
    void session.result.then(() => { settled = true; });
    const events = session.events[Symbol.asyncIterator]();
    try {
      await new Promise(resolve => setTimeout(resolve, timeout * 2));
      expect(settled).toBe(false);
      const dispatchedAt = performance.now();
      await events.next();
      await expect(session.result).resolves.toMatchObject({
        status: 'failed', message: expect.stringContaining(`execution timed out after ${timeout}ms`),
      });
      expect(performance.now() - dispatchedAt).toBeGreaterThanOrEqual(timeout - 10);
      await session.closed;
    } finally {
      await session.cancel();
      await events.return?.();
    }
  });

  describe('canExecute', () => {
    it('returns true for any task', () => {
      expect(executor.canExecute(makeTask())).toBe(true);
    });
  });

  describe('buildOpenCodeArgs — correct flags', () => {
    it('includes run command and --format json by default', () => {
      const task = makeTask({ description: 'test prompt' });
      const args = (executor as any).buildOpenCodeArgs(task, {});
      expect(args[0]).toBe('run');
      expect(args).toContain('--format');
      expect(args[args.indexOf('--format') + 1]).toBe('json');
    });

    it('uses --dir for working directory instead of --cwd', () => {
      const task = makeTask({ description: 'test prompt' });
      const options: ExecutorOptions = { workingDirectory: '/tmp/project' };
      const args = (executor as any).buildOpenCodeArgs(task, options);
      expect(args).toContain('--dir');
      expect(args).not.toContain('--cwd');
      expect(args[args.indexOf('--dir') + 1]).toBe('/tmp/project');
    });

    it('uses --model for model selection', () => {
      const task = makeTask({ description: 'test prompt' });
      const options: ExecutorOptions = { model: 'anthropic/claude-sonnet-4-20250514' };
      const args = (executor as any).buildOpenCodeArgs(task, options);
      expect(args).toContain('--model');
      expect(args[args.indexOf('--model') + 1]).toBe('anthropic/claude-sonnet-4-20250514');
    });

    it('uses --agent for agent selection', () => {
      const task = makeTask({ description: 'test prompt' });
      const options: ExecutorOptions = { agentKind: 'build' };
      const args = (executor as any).buildOpenCodeArgs(task, options);
      expect(args).toContain('--agent');
      expect(args[args.indexOf('--agent') + 1]).toBe('build');
    });

    it('places task description as last positional argument', () => {
      const task = makeTask({ description: 'fix the bug' });
      const args = (executor as any).buildOpenCodeArgs(task, {});
      expect(args[args.length - 1]).toBe('fix the bug');
    });
  });

  describe('buildOpenCodeArgs — invalid flags NOT generated', () => {
    it('never generates --cwd', () => {
      const task = makeTask({ description: 'test' });
      const options: ExecutorOptions = { workingDirectory: '/tmp' };
      const args = (executor as any).buildOpenCodeArgs(task, options);
      expect(args).not.toContain('--cwd');
    });

    it('never generates --temperature', () => {
      const task = makeTask({ description: 'test' });
      const options: ExecutorOptions = {};
      const args = (executor as any).buildOpenCodeArgs(task, options);
      expect(args).not.toContain('--temperature');
    });

    it('never generates --max-tokens', () => {
      const task = makeTask({ description: 'test' });
      const options: ExecutorOptions = {};
      const args = (executor as any).buildOpenCodeArgs(task, options);
      expect(args).not.toContain('--max-tokens');
    });
  });

  describe('buildOpenCodeArgs — skip permissions', () => {
    it('does NOT include --auto when skipPermissions is false', () => {
      const task = makeTask({ description: 'test' });
      const options: ExecutorOptions = { skipPermissions: false };
      const args = (executor as any).buildOpenCodeArgs(task, options);
      expect(args).not.toContain('--auto');
    });

    it('does NOT include --auto when skipPermissions is undefined', () => {
      const task = makeTask({ description: 'test' });
      const options: ExecutorOptions = {};
      const args = (executor as any).buildOpenCodeArgs(task, options);
      expect(args).not.toContain('--auto');
    });

    it('includes --auto when skipPermissions is true', () => {
      const task = makeTask({ description: 'test' });
      const options: ExecutorOptions = { skipPermissions: true };
      const args = (executor as any).buildOpenCodeArgs(task, options);
      expect(args).toContain('--auto');
    });

    it('respects OPENCODE_SKIP_PERMISSIONS env var when options not provided', () => {
      const originalEnv = process.env.OPENCODE_SKIP_PERMISSIONS;
      process.env.OPENCODE_SKIP_PERMISSIONS = 'true';
      const envExecutor = new OpenCodeExecutor('/usr/bin/opencode');
      const task = makeTask({ description: 'test' });
      const args = (envExecutor as any).buildOpenCodeArgs(task, {});
      expect(args).toContain('--auto');
      process.env.OPENCODE_SKIP_PERMISSIONS = originalEnv;
    });

    it('defaults skip permissions to false when env var is not "true"', () => {
      const originalEnv = process.env.OPENCODE_SKIP_PERMISSIONS;
      delete process.env.OPENCODE_SKIP_PERMISSIONS;
      const envExecutor = new OpenCodeExecutor('/usr/bin/opencode');
      const task = makeTask({ description: 'test' });
      const args = (envExecutor as any).buildOpenCodeArgs(task, {});
      expect(args).not.toContain('--auto');
      if (originalEnv !== undefined) process.env.OPENCODE_SKIP_PERMISSIONS = originalEnv;
    });
  });

  describe('buildOpenCodeArgs — format', () => {
    it('uses --format json when format is json', () => {
      const task = makeTask({ description: 'test' });
      const options: ExecutorOptions = { format: 'json' };
      const args = (executor as any).buildOpenCodeArgs(task, options);
      expect(args).toContain('--format');
      expect(args[args.indexOf('--format') + 1]).toBe('json');
    });

    it('omits --format when format is default', () => {
      const task = makeTask({ description: 'test' });
      const options: ExecutorOptions = { format: 'default' };
      const args = (executor as any).buildOpenCodeArgs(task, options);
      expect(args).not.toContain('--format');
    });
  });

  describe('parseJsonEvent — structured JSON parsing', () => {
    it('parses step_start event', () => {
      const line = JSON.stringify({ type: 'step_start', sessionID: 'ses_123', timestamp: 1234, part: { type: 'step-start', id: 'prt_1', messageID: 'msg_1', sessionID: 'ses_123' } });
      const result = (executor as any).parseJsonEvent(line);
      expect(result).not.toBeNull();
      expect(result.type).toBe('step_start');
      expect(result.sessionID).toBe('ses_123');
    });

    it('parses tool_use event', () => {
      const line = JSON.stringify({ type: 'tool_use', sessionID: 'ses_123', timestamp: 1234, part: { type: 'tool', tool: 'bash', callID: 'call_1', state: { status: 'completed' }, id: 'prt_2', messageID: 'msg_1', sessionID: 'ses_123' } });
      const result = (executor as any).parseJsonEvent(line);
      expect(result).not.toBeNull();
      expect(result.type).toBe('tool_use');
      expect(result.part.tool).toBe('bash');
    });

    it('parses text event', () => {
      const line = JSON.stringify({ type: 'text', sessionID: 'ses_123', timestamp: 1234, part: { type: 'text', text: 'hello world', id: 'prt_3', messageID: 'msg_1', sessionID: 'ses_123' } });
      const result = (executor as any).parseJsonEvent(line);
      expect(result).not.toBeNull();
      expect(result.type).toBe('text');
      expect(result.part.text).toBe('hello world');
    });

    it('parses step_finish event', () => {
      const line = JSON.stringify({ type: 'step_finish', sessionID: 'ses_123', timestamp: 1234, part: { type: 'step-finish', reason: 'stop', tokens: { total: 100, input: 80, output: 20 }, id: 'prt_4', messageID: 'msg_1', sessionID: 'ses_123' } });
      const result = (executor as any).parseJsonEvent(line);
      expect(result).not.toBeNull();
      expect(result.type).toBe('step_finish');
    });

    it('collects max step_finish token and cost metrics from JSON lines', () => {
      const metrics = { tokenUsage: 0, costDollars: 0 };
      const first = JSON.stringify({ type: 'step_finish', part: { type: 'step-finish', reason: 'stop', tokens: { total: 100 }, cost: 0.01 } });
      const second = JSON.stringify({ type: 'step_finish', part: { type: 'step-finish', reason: 'stop', tokens: { total: 250 }, cost: 0.03 } });

      const buffer = (executor as any).collectMetricsFromText(`${first}\n${second}\n`, metrics);

      expect(buffer).toBe('');
      expect(metrics).toEqual({ tokenUsage: 250, costDollars: 0.03, tokenSum: 350 });
    });

    it('A4: the runaway brake is off by default and reads OPENCODE_MAX_RUN_TOKENS', async () => {
      const { maxRunTokens } = await import('../execution/executors/opencode-executor');
      expect(maxRunTokens({})).toBeNull();
      expect(maxRunTokens({ OPENCODE_MAX_RUN_TOKENS: '1000000' })).toBe(1_000_000);
      expect(maxRunTokens({ OPENCODE_MAX_RUN_TOKENS: 'x' })).toBeNull();
    });

    it('OPENCODE_BRAKE_CACHE_READ_WEIGHT: default 1, 0..1 accepted, anything else is 1 with one warning per value', async () => {
      const { brakeCacheReadWeight } = await import('../execution/executors/opencode-executor');
      const warn = vi.fn();
      expect(brakeCacheReadWeight({}, warn)).toBe(1);
      expect(brakeCacheReadWeight({ OPENCODE_BRAKE_CACHE_READ_WEIGHT: ' ' }, warn)).toBe(1);
      expect(brakeCacheReadWeight({ OPENCODE_BRAKE_CACHE_READ_WEIGHT: '0.1' }, warn)).toBe(0.1);
      expect(brakeCacheReadWeight({ OPENCODE_BRAKE_CACHE_READ_WEIGHT: '0' }, warn)).toBe(0);
      expect(brakeCacheReadWeight({ OPENCODE_BRAKE_CACHE_READ_WEIGHT: '1' }, warn)).toBe(1);
      expect(warn).not.toHaveBeenCalled();
      for (const bad of ['abc', '-0.1', '1.01', 'Infinity', 'abc']) expect(brakeCacheReadWeight({ OPENCODE_BRAKE_CACHE_READ_WEIGHT: bad }, warn), bad).toBe(1);
      expect(warn).toHaveBeenCalledTimes(4); // 'abc' twice → one warning
      expect(warn.mock.calls[0][0]).toContain('OPENCODE_BRAKE_CACHE_READ_WEIGHT');
    });

    it('the brake sum weights cache reads per step (clamped at 0); tokenSum and tokenUsage stay the provider totals', async () => {
      const { brakeStepTokens } = await import('../execution/executors/opencode-executor');
      const step = { total: 40_395, input: 2_021, output: 1_074, cache: { read: 37_300, write: 0 } };
      expect(brakeStepTokens(step, 1)).toBe(40_395);
      expect(brakeStepTokens(step, 0.1)).toBeCloseTo(6_825, 6);
      expect(brakeStepTokens({ total: 500 }, 0)).toBe(500); // missing cache = 0
      expect(brakeStepTokens({ total: 10, cache: { read: 50 } }, 0)).toBe(0); // clamp
      expect(brakeStepTokens(undefined, 0.5)).toBe(0);

      const line = JSON.stringify({ type: 'step_finish', part: { type: 'step-finish', reason: 'tool-calls', tokens: step, cost: 0.01 } });
      const weighted = { tokenUsage: 0, costDollars: 0, brakeWeight: 0.1 };
      (executor as any).collectMetricsFromText(`${line}\n${line}\n`, weighted);
      expect(weighted).toMatchObject({ tokenUsage: 40_395, costDollars: 0.01, tokenSum: 80_790 });
      expect((weighted as { brakeSum?: number }).brakeSum).toBeCloseTo(13_650, 6);
      const unarmed = { tokenUsage: 0, costDollars: 0 }; // brake off: no brake sum, metrics exactly as before
      (executor as any).collectMetricsFromText(`${line}\n`, unarmed);
      expect(unarmed).toEqual({ tokenUsage: 40_395, costDollars: 0.01, tokenSum: 40_395 });
    });

    it('returns null for blank lines', () => {
      expect((executor as any).parseJsonEvent('')).toBeNull();
      expect((executor as any).parseJsonEvent('   ')).toBeNull();
    });

    it('returns null for non-JSON lines', () => {
      expect((executor as any).parseJsonEvent('Using tool: bash')).toBeNull();
      expect((executor as any).parseJsonEvent('some random text')).toBeNull();
    });

    it('returns null for malformed JSON', () => {
      expect((executor as any).parseJsonEvent('{invalid json')).toBeNull();
    });

    it('returns null for JSON without type field', () => {
      expect((executor as any).parseJsonEvent('{"foo":"bar"}')).toBeNull();
    });
  });

  describe('mapJsonEventToExecutionEvent — step_start', () => {
    it('maps step_start to TASK_STARTED', () => {
      const event = { type: 'step_start', sessionID: 'ses_123', timestamp: 1234, part: { type: 'step-start', id: 'prt_1', messageID: 'msg_1', sessionID: 'ses_123' } };
      const result = (executor as any).mapJsonEventToExecutionEvent('task-1', event);
      expect(result).not.toBeNull();
      expect(result.event_type).toBe('task.started');
      expect(result.metadata.executor).toBe('opencode');
    });
  });

  describe('mapJsonEventToExecutionEvent — tool_use', () => {
    it('maps tool_use to TOOL_CALL with tool name', () => {
      const event = { type: 'tool_use', sessionID: 'ses_123', timestamp: 1234, part: { type: 'tool', tool: 'bash', callID: 'call_1', state: { status: 'completed', input: { command: 'ls' } }, id: 'prt_2', messageID: 'msg_1', sessionID: 'ses_123' } };
      const result = (executor as any).mapJsonEventToExecutionEvent('task-1', event);
      expect(result).not.toBeNull();
      expect(result.event_type).toBe('tool.call');
      expect(result.tool_name).toBe('bash');
    });

    it('maps a rejected type-check command to an error event', () => {
      const event = {
        type: 'tool_use',
        sessionID: 'ses_123',
        part: {
          type: 'tool',
          tool: 'bash',
          callID: 'call_1',
          state: {
            status: 'error',
            input: { command: 'npm run type-check 2>&1 | tail -20' },
            error: 'The user rejected permission to use this specific tool call.',
          },
          id: 'prt_2',
          messageID: 'msg_1',
          sessionID: 'ses_123',
        },
      };

      const result = (executor as any).mapJsonEventToExecutionEvent('task-1', event);

      expect(result).toMatchObject({
        event_type: 'error',
        level: 'error',
        tool_name: 'bash',
        metadata: { verification_failed: true, verification_name: 'type-check', verification_policy_blocked: true },
      });
      expect(result.tool_error).toBe('type-check verification blocked by the runtime permission policy; rerun inside the assigned worktree');
      expect(result.tool_error).not.toContain('The user rejected');
    });
  });

  describe('completion grounding', () => {
    function toolEvent(tool: string, state: Record<string, unknown>) {
      return JSON.stringify({
        type: 'tool_use',
        sessionID: 'ses_123',
        part: {
          type: 'tool',
          tool,
          callID: 'call_1',
          state,
          id: 'prt_2',
          messageID: 'msg_1',
          sessionID: 'ses_123',
        },
      });
    }

    async function resultAfter(
      lines: string[],
      metrics = { tokenUsage: 0, costDollars: 0 },
    ) {
      const outcome = { verificationFailures: [] };
      (executor as any).collectMetricsFromText(`${lines.join('\n')}\n`, metrics, '', outcome);
      const emitter = new EventEmitter();
      const result = (executor as any).createResultPromise(makeTask(), emitter, metrics, outcome);
      emitter.emit('exit', 0);
      return result;
    }

    it('does not report success when a required type-check was rejected despite exit code 0', async () => {
      const result = await resultAfter([
        toolEvent('bash', {
          status: 'error',
          input: { command: 'npm run type-check 2>&1 | tail -20' },
          error: 'The user rejected permission to use this specific tool call.',
        }),
      ]);

      expect(result).toMatchObject({
        status: 'failed',
        failure: {
          code: 'VERIFICATION_FAILED',
          retryable: false,
          sideEffectsPossible: true,
          failureDomain: 'opencode',
        },
      });
      expect(result.message).toContain('type-check');
    });

    it('does not report success when a structured lint result has a non-zero exit code', async () => {
      const result = await resultAfter([
        toolEvent('lint', {
          status: 'completed',
          input: { mode: 'check' },
          output: JSON.stringify({ success: true, exitCode: 1 }),
        }),
      ]);

      expect(result.status).toBe('failed');
      expect(result.failure?.code).toBe('VERIFICATION_FAILED');
      expect(result.message).toContain('exit 1');
    });

    it('keeps exit-code success when verification passes', async () => {
      const result = await resultAfter([
        toolEvent('bash', {
          status: 'completed',
          input: { command: 'npm run type-check' },
          output: JSON.stringify({ success: true, exitCode: 0 }),
        }),
      ]);

      expect(result.status).toBe('completed');
      expect(result.failure).toBeUndefined();
    });

    // prod 2026-11-11 (run 0ee0cc71): a vitest call that touched /tmp outside the worktree was refused by the isolation
    // rule; the maker re-ran the test inside the worktree, yet the whole run was failed as VERIFICATION_FAILED
    it('a later completed run of the same check supersedes an earlier refused one', async () => {
      const result = await resultAfter([
        toolEvent('bash', {
          status: 'error',
          input: { command: 'cp /tmp/dbg.test.ts src/__tests__/dbg.test.ts && npx vitest run src/__tests__/dbg.test.ts' },
          error: 'The user has specified a rule which prevents you from using this specific tool call.',
        }),
        toolEvent('bash', { status: 'completed', input: { command: 'npx vitest run src/__tests__/dbg.test.ts' }, output: 'Tests 3 passed' }),
      ]);
      expect(result.status).toBe('completed');
    });

    it('a refused check that never re-ran still fails, and another check passing does not clear it', async () => {
      const result = await resultAfter([
        toolEvent('bash', { status: 'error', input: { command: 'npx vitest run x.test.ts' }, error: 'The user has specified a rule which prevents you from using this specific tool call.' }),
        toolEvent('bash', { status: 'completed', input: { command: 'npx eslint src' }, output: '' }),
      ]);
      expect(result.status).toBe('failed');
      expect(result.message).toContain('vitest');
    });

    it('a check name inside a path is not a verification call (prod 2026-11-09: cat /opt/finding-fix-eslint/...)', async () => {
      const result = await resultAfter([
        toolEvent('bash', {
          status: 'error',
          input: { command: "cat /opt/finding-fix-eslint/node_modules/eslint/package.json | grep '\"version\"'" },
          error: 'The user has specified a rule which prevents you from using this specific tool call.',
        }),
      ]);
      expect(result.status).toBe('completed');
    });

    it('does not fail the run for a recoverable non-verification tool error', async () => {
      const result = await resultAfter([
        toolEvent('read', {
          status: 'error',
          input: { path: '/missing' },
          error: 'File not found',
        }),
      ]);

      expect(result.status).toBe('completed');
    });
  });

  describe('mapJsonEventToExecutionEvent — text', () => {
    it('maps text event to LOG with message text', () => {
      const event = { type: 'text', sessionID: 'ses_123', timestamp: 1234, part: { type: 'text', text: 'result text', id: 'prt_3', messageID: 'msg_1', sessionID: 'ses_123' } };
      const result = (executor as any).mapJsonEventToExecutionEvent('task-1', event);
      expect(result).not.toBeNull();
      expect(result.event_type).toBe('log');
      expect(result.message).toBe('result text');
    });
  });

  describe('mapJsonEventToExecutionEvent — step_finish', () => {
    it('maps step_finish with reason "stop" to a non-terminal final-step log (the outcome comes from the process)', () => {
      const event = { type: 'step_finish', sessionID: 'ses_123', timestamp: 1234, part: { type: 'step-finish', reason: 'stop', tokens: { total: 100, input: 80, output: 20 }, id: 'prt_4', messageID: 'msg_1', sessionID: 'ses_123' } };
      const result = (executor as any).mapJsonEventToExecutionEvent('task-1', event);
      expect(result).not.toBeNull();
      expect(result.event_type).toBe('log');
      expect(result.metadata).toMatchObject({ step_outcome: 'final', terminal: false });
      expect(result.metadata.tokens).toEqual({ total: 100, input: 80, output: 20 });
    });

    it('maps step_finish with reason "error" to a non-terminal ERROR diagnostic', () => {
      const event = { type: 'step_finish', sessionID: 'ses_123', timestamp: 1234, part: { type: 'step-finish', reason: 'error', id: 'prt_4', messageID: 'msg_1', sessionID: 'ses_123' } };
      const result = (executor as any).mapJsonEventToExecutionEvent('task-1', event);
      expect(result).not.toBeNull();
      expect(result).toMatchObject({ event_type: 'error', level: 'error', metadata: { step_outcome: 'error', terminal: false } });
    });

    it('maps step_finish with reason "tool-calls" to INFO progress, not a failure (DF-03)', () => {
      const result = (executor as any).mapJsonEventToExecutionEvent('task-1', { type: 'step_finish', part: { type: 'step-finish', reason: 'tool-calls' } });
      expect(result).toMatchObject({ event_type: 'log', level: 'info', metadata: { step_outcome: 'continuation', terminal: false } });
    });

    it('maps a flattened step_finish event without crashing', () => {
      const result = (executor as any).mapJsonEventToExecutionEvent('task-1', { type: 'step_finish', reason: 'stop' });
      expect(result).toMatchObject({ event_type: 'log', message: 'OpenCode step finished: stop' });
    });

    it('records malformed tool events instead of throwing', () => {
      const result = (executor as any).mapJsonEventToExecutionEvent('task-1', { type: 'tool_use', sessionID: 'ses_123' });
      expect(result).toMatchObject({ event_type: 'log', level: 'warning', metadata: { malformed: true } });
    });

    it('maps a step_finish event with no reason as an unrecognized diagnostic, not success', () => {
      const result = (executor as any).mapJsonEventToExecutionEvent('task-1', { type: 'step_finish', part: { type: 'step-finish' } });
      expect(result).toMatchObject({ event_type: 'log', level: 'warning', message: 'OpenCode step finished: unknown', metadata: { step_outcome: 'unrecognized' } });
    });
  });

  describe('mapJsonEventToExecutionEvent — unknown event type', () => {
    it('maps unknown event type to LOG with raw type in metadata', () => {
      const event = { type: 'custom_event', sessionID: 'ses_123', part: { type: 'custom', data: 'test' } };
      const result = (executor as any).mapJsonEventToExecutionEvent('task-1', event);
      expect(result).not.toBeNull();
      expect(result.event_type).toBe('log');
      expect(result.metadata.raw_type).toBe('custom_event');
    });
  });

  describe('parseHeuristicLine — fallback parsing', () => {
    it('detects tool calls from "Using tool:" pattern', () => {
      const result = (executor as any).parseHeuristicLine('Using tool: bash', 'stdout');
      expect(result.type).toBe('tool_call');
    });

    it('detects tool calls from "Tool:" pattern', () => {
      const result = (executor as any).parseHeuristicLine('Tool: Read', 'stdout');
      expect(result.type).toBe('tool_call');
    });

    it('detects tool results from "Tool result:" pattern', () => {
      const result = (executor as any).parseHeuristicLine('Tool result: success', 'stdout');
      expect(result.type).toBe('tool_result');
    });

    it('detects errors from stderr stream', () => {
      const result = (executor as any).parseHeuristicLine('some output', 'stderr');
      expect(result.type).toBe('error');
    });

    it('detects errors from "error" keyword', () => {
      const result = (executor as any).parseHeuristicLine('Error: permission denied', 'stdout');
      expect(result.type).toBe('error');
    });

    it('defaults to log for unknown patterns', () => {
      const result = (executor as any).parseHeuristicLine('some regular output', 'stdout');
      expect(result.type).toBe('log');
    });
  });

  describe('extractToolName — heuristic extraction', () => {
    it('extracts tool name from "Using tool:" pattern', () => {
      expect((executor as any).extractToolName('Using tool: bash')).toBe('bash');
    });

    it('extracts tool name from "Tool:" pattern', () => {
      expect((executor as any).extractToolName('Tool: Read')).toBe('Read');
    });

    it('returns undefined for non-matching lines', () => {
      expect((executor as any).extractToolName('some random text')).toBeUndefined();
    });
  });

  describe('constructor — environment variables', () => {
    it('uses OPENCODE_BIN_PATH from environment', () => {
      const original = process.env.OPENCODE_BIN_PATH;
      process.env.OPENCODE_BIN_PATH = '/custom/path/opencode';
      const customExecutor = new OpenCodeExecutor();
      expect((customExecutor as any).opencodePath).toBe('/custom/path/opencode');
      if (original !== undefined) process.env.OPENCODE_BIN_PATH = original;
      else delete process.env.OPENCODE_BIN_PATH;
    });

    it('uses default binary path when env var not set', () => {
      const original = process.env.OPENCODE_BIN_PATH;
      delete process.env.OPENCODE_BIN_PATH;
      const defaultExecutor = new OpenCodeExecutor();
      expect((defaultExecutor as any).opencodePath).toBe('opencode');
      if (original !== undefined) process.env.OPENCODE_BIN_PATH = original;
    });

    it('uses constructor argument over env var', () => {
      process.env.OPENCODE_BIN_PATH = '/env/path/opencode';
      const overrideExecutor = new OpenCodeExecutor('/arg/path/opencode');
      expect((overrideExecutor as any).opencodePath).toBe('/arg/path/opencode');
      delete process.env.OPENCODE_BIN_PATH;
    });

    it('uses OPENCODE_EXECUTION_TIMEOUT_MS from environment', () => {
      const original = process.env.OPENCODE_EXECUTION_TIMEOUT_MS;
      process.env.OPENCODE_EXECUTION_TIMEOUT_MS = '300000';
      const timeoutExecutor = new OpenCodeExecutor();
      expect((timeoutExecutor as any).executionTimeoutMs).toBe(300000);
      if (original !== undefined) process.env.OPENCODE_EXECUTION_TIMEOUT_MS = original;
      else delete process.env.OPENCODE_EXECUTION_TIMEOUT_MS;
    });

    it('defaults timeout to 600000ms', () => {
      const original = process.env.OPENCODE_EXECUTION_TIMEOUT_MS;
      delete process.env.OPENCODE_EXECUTION_TIMEOUT_MS;
      const defaultExecutor = new OpenCodeExecutor();
      expect((defaultExecutor as any).executionTimeoutMs).toBe(600000);
      if (original !== undefined) process.env.OPENCODE_EXECUTION_TIMEOUT_MS = original;
    });
  });
});
