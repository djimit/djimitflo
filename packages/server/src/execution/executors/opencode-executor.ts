/**
 * OpenCode CLI executor — spawns OpenCode process and streams structured events
 *
 * CLI contract verified against OpenCode 1.15.4 (2026-05-18, live binary):
 *   --dir <path>                          working directory (NOT --cwd)
 *   --format json|default                  output format (default: default)
 *   --model <provider/model>              model selection
 *   --agent <name>                        agent selection (build/plan/explore/scout/custom)
 *   --auto                               auto-approve permissions (default: false)
 *   --continue / --session <id>           session continuity (future scope)
 *   --variant <level>                     model reasoning effort
 *   --file <path>                         attach files to message
 *
 * Invalid flags removed in Phase 5.1: --cwd, --temperature, --max-tokens
 *
 * JSON event stream (NDJSON, one JSON object per line):
 *   { type: "step_start",  sessionID, timestamp, part: { type: "step-start", ... } }
 *   { type: "tool_use",    sessionID, timestamp, part: { type: "tool", tool, callID, state: { ... } } }
 *   { type: "text",        sessionID, timestamp, part: { type: "text", text, ... } }
 *   { type: "step_finish", sessionID, timestamp, part: { type: "step-finish", reason, tokens, ... } }
 */

import { Task, ExecutionEventType, LogLevel, ExecutionEventCreateInput } from '@djimitflo/shared';
import { TaskExecutor, ExecutionSession, ExecutionResult, ExecutorOptions, ExecutorKind } from '../types';
import { buildExecutorEnv } from './executor-env';
import { runtimeProcessClosed, spawnRuntime, stopRuntimeProcess } from './runtime-process';
import { randomUUID } from 'crypto';
import type { ChildProcess } from 'child_process';
import { EventEmitter } from 'events';
import { reportOpenCodeMemory, watchOpenCodeMemory } from './opencode-memory';
import { captureExecutorOutput } from '../executor-output';

// ── Structured OpenCode JSON event types ────────────────────────────────────

interface OpenCodeStepStart {
  type: 'step-start';
  id: string;
  messageID: string;
  sessionID: string;
  snapshot?: string;
}

interface OpenCodeToolUse {
  type: 'tool';
  tool: string;
  callID: string;
  state: {
    status: string;
    input?: Record<string, unknown>;
    output?: string;
    error?: string;
    metadata?: Record<string, unknown>;
  };
  id: string;
  messageID: string;
  sessionID: string;
}

const PERMISSION_POLICY_DENIAL = /The user (?:has specified a rule which prevents you from using this specific tool call|rejected permission to use this specific tool call)\.?/i;

function verificationFailureReason(name: string, detail: string): { reason: string; policyBlocked: boolean } {
  if (PERMISSION_POLICY_DENIAL.test(detail)) {
    return {
      reason: `${name} verification blocked by the runtime permission policy; rerun inside the assigned worktree`,
      policyBlocked: true,
    };
  }
  return { reason: `${name} verification: ${detail}`, policyBlocked: false };
}

interface OpenCodeText {
  type: 'text';
  text: string;
  id: string;
  messageID: string;
  sessionID: string;
  time?: { start: number; end: number };
}

interface OpenCodeStepFinish {
  type: 'step-finish';
  reason: string;
  tokens?: {
    total?: number;
    input?: number;
    output?: number;
    reasoning?: number;
    cache?: { write?: number; read?: number };
  };
  cost?: number;
  id: string;
  messageID: string;
  sessionID: string;
  snapshot?: string;
}

type OpenCodeEventPart = OpenCodeStepStart | OpenCodeToolUse | OpenCodeText | OpenCodeStepFinish;

interface OpenCodeEvent {
  type: string;
  timestamp?: number;
  sessionID?: string;
  part: OpenCodeEventPart & Record<string, unknown>;
}

// ── Heuristic fallback (kept for degraded mode) ─────────────────────────────

interface ParsedOutput {
  type: 'log' | 'tool_call' | 'tool_result' | 'error' | 'approval_request' | 'thinking' | 'unknown';
  message: string;
  level: LogLevel;
  metadata?: Record<string, unknown>;
}

interface OpenCodeRunMetrics {
  tokenUsage: number;
  costDollars: number;
  /** sum over steps (each step re-sends its context), i.e. what the run actually consumed so far */
  tokenSum?: number;
  finishedSteps?: number;
  /** set only while the A4 brake is armed: OPENCODE_BRAKE_CACHE_READ_WEIGHT for this run */
  brakeWeight?: number;
  /** what the A4 brake counts: per step total − (1 − brakeWeight) × cache.read; tokenSum stays the provider total */
  brakeSum?: number;
}

/**
 * A4 runaway brake (OPENCODE_MAX_RUN_TOKENS, default off). Prod 2026-09-25: one maker fighting its environment used
 * 1.95 M tokens before the wall-clock timeout; the post-run token gate only notices afterwards. The run is stopped as soon
 * as the summed step tokens pass the cap.
 */
export function maxRunTokens(env: NodeJS.ProcessEnv = process.env): number | null {
  const n = Number(env.OPENCODE_MAX_RUN_TOKENS);
  return Number.isFinite(n) && n > 0 ? n : null;
}

const warnedBrakeWeights = new Set<string>();
/**
 * OPENCODE_BRAKE_CACHE_READ_WEIGHT (0..1, default 1 = the brake counts every token, as before). Prod 7 d to 2026-11-07: 15 of 31
 * opencode makers were stopped by the 1 M brake, and ~92 % of what it counted were cache reads (total 1 009 869, cache.read
 * 932 503, input 50 517) — re-read context, not runaway fresh work. The weight scales cache reads in the brake sum only;
 * reported tokens and token accounting keep the full provider numbers. An invalid value is 1, with one warning per value.
 */
export function brakeCacheReadWeight(env: NodeJS.ProcessEnv = process.env, warn: (message: string) => void = console.warn): number {
  const raw = env.OPENCODE_BRAKE_CACHE_READ_WEIGHT;
  if (raw === undefined || raw.trim() === '') return 1;
  const n = Number(raw);
  if (Number.isFinite(n) && n >= 0 && n <= 1) return n;
  if (!warnedBrakeWeights.has(raw)) {
    warnedBrakeWeights.add(raw);
    warn(`[opencode] OPENCODE_BRAKE_CACHE_READ_WEIGHT=${JSON.stringify(raw)} is not a number in 0..1; using 1 (cache reads count fully)`);
  }
  return 1;
}

/** one step's contribution to the brake: total − (1 − weight) × cache.read, at least 0 (missing cache = 0, missing total = 0) */
export function brakeStepTokens(tokens: OpenCodeStepFinish['tokens'], weight: number): number {
  const total = tokens?.total;
  if (typeof total !== 'number') return 0;
  const cacheRead = typeof tokens?.cache?.read === 'number' ? tokens.cache.read : 0;
  return Math.max(0, total - (1 - weight) * cacheRead);
}

/**
 * OpenCode copies the AI SDK finish reason into `step_finish.part.reason`; the 1.18.31 binary carries the enum
 * ["stop","length","content-filter","tool-calls","error","other"]. None of them is terminal for the run. Anything outside
 * the enum (or missing) stays a diagnostic — never success, never a task failure.
 */
export type OpenCodeStepOutcome = 'continuation' | 'final' | 'abnormal' | 'error' | 'unrecognized';
export function stepOutcome(reason: string): OpenCodeStepOutcome {
  if (reason === 'tool-calls') return 'continuation';
  if (reason === 'stop' || reason === 'complete') return 'final';
  if (reason === 'error') return 'error';
  if (reason === 'length' || reason === 'content-filter' || reason === 'other') return 'abnormal';
  return 'unrecognized';
}

interface OpenCodeRunOutcome {
  verificationFailures: Array<{ tool: string; reason: string; name?: string; policyBlocked?: boolean }>;
}

// ── Executor ────────────────────────────────────────────────────────────────

export class OpenCodeExecutor implements TaskExecutor {
  readonly kind: ExecutorKind = 'opencode';
  private readonly opencodePath: string;
  private readonly executionTimeoutMs: number;
  private readonly skipPermissions: boolean;
  private readonly outputFormat: 'json' | 'default';

  constructor(opencodePath?: string) {
    this.opencodePath = opencodePath || process.env.OPENCODE_BIN_PATH || 'opencode';
    this.executionTimeoutMs = parseInt(process.env.OPENCODE_EXECUTION_TIMEOUT_MS || '600000', 10);
    this.skipPermissions = process.env.OPENCODE_SKIP_PERMISSIONS === 'true';
    this.outputFormat = (process.env.OPENCODE_OUTPUT_FORMAT as 'json' | 'default') || 'json';
  }

  canExecute(_task: Task): boolean {
    return true;
  }

  buildCommand(task: Task, options?: ExecutorOptions): { command: string; args: string[] } {
    return { command: this.opencodePath, args: this.buildOpenCodeArgs(task, options) };
  }

  async start(task: Task, options?: ExecutorOptions): Promise<ExecutionSession> {
    const sessionId = randomUUID();
    const startedAt = new Date();

    const args = this.buildOpenCodeArgs(task, options);

    const emitter = new EventEmitter();
    const metrics: OpenCodeRunMetrics = { tokenUsage: 0, costDollars: 0 };
    const outcome: OpenCodeRunOutcome = { verificationFailures: [] };
    let metricsBuffer = '';
    let childProcess: ChildProcess | null = null;
    let resolveClosed!: () => void;
    const closed = new Promise<void>(resolve => { resolveClosed = resolve; });

    const skipPerms = options?.skipPermissions ?? this.skipPermissions;

    const spawnProcess = () => {
      if (session.status === 'cancelled') { resolveClosed(); emitter.emit('exit', null); return; }
      const cwd = options?.workingDirectory || process.cwd();
      const env = buildExecutorEnv(options?.environment, this.kind);
      const timeoutMs = options?.timeout ?? this.executionTimeoutMs;

      const child = spawnRuntime(this.opencodePath, args, {
        cwd,
        env,
        stdio: ['ignore', 'pipe', 'pipe'],
      });

      childProcess = child;
      let reportMemory = reportOpenCodeMemory;
      void runtimeProcessClosed(child).then(resolveClosed);

      const timeoutHandle = setTimeout(() => {
        stopRuntimeProcess(child);
        emitter.emit('error', new Error(`OpenCode execution timed out after ${timeoutMs}ms`));
      }, timeoutMs);

      // The event consumer can stop before the child. Sample the existing metrics
      // parser independently, without extending raw output capture or touching gates.
      if (process.env.WORKER_TIMING_MODE === 'shadow'
          && /^loop-worker-(?:[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}|lease-[a-f0-9]{8})-[a-f0-9]{8}$/.test(task.id)
          && task.metadata?.lease_id === task.id.slice('loop-worker-'.length, -9) && task.metadata.loop_run_id) {
        metrics.finishedSteps = 0;
        const start = performance.now();
        const progress = () => ({
          task_id: task.id, elapsed_ms: Math.round(performance.now() - start),
          budget_ms: timeoutMs, steps: metrics.finishedSteps, reported_tokens: metrics.tokenSum ?? null,
        });
        // Memory pressure can kill both processes before the first timed sample.
        // Keep the counters together with the existing threshold record.
        reportMemory = record => reportOpenCodeMemory(record.phase === 'threshold'
          ? { ...record, progress: progress() } : record);
        const sample = (phase: string) => {
          try { console.info('worker_progress', { ...progress(), phase }); }
          catch { /* telemetry must not affect the worker */ }
        };
        const halfway = setTimeout(() => sample('half'), timeoutMs * 0.5).unref();
        const warning = setTimeout(() => sample('four_fifths'), timeoutMs * 0.8).unref();
        child.once('close', () => {
          clearTimeout(halfway);
          clearTimeout(warning);
          queueMicrotask(() => sample('closed'));
        });
      }

      watchOpenCodeMemory(child, sessionId, undefined, reportMemory);
      const tokenCap = maxRunTokens();
      if (tokenCap) metrics.brakeWeight = brakeCacheReadWeight();
      let braked = false;
      child.stdout?.on('data', (data) => {
        const text = data.toString();
        metricsBuffer = this.collectMetricsFromText(text, metrics, metricsBuffer, outcome);
        emitter.emit('output', text, 'stdout');
        if (tokenCap && !braked && (metrics.brakeSum ?? 0) > tokenCap) {
          braked = true;
          stopRuntimeProcess(child);
          const counted = metrics.brakeWeight === 1
            ? `${metrics.tokenSum} > ${tokenCap} tokens (OPENCODE_MAX_RUN_TOKENS)`
            : `${Math.round(metrics.brakeSum ?? 0)} > ${tokenCap} tokens (OPENCODE_MAX_RUN_TOKENS, cache reads weighted ${metrics.brakeWeight}; provider total ${metrics.tokenSum})`;
          emitter.emit('error', new Error(`OpenCode token budget exceeded: ${counted}`));
        }
      });

      child.stderr?.on('data', (data) => {
        const text = data.toString();
        metricsBuffer = this.collectMetricsFromText(text, metrics, metricsBuffer, outcome);
        emitter.emit('output', text, 'stderr');
      });

      child.on('close', (code, signal) => {
        session.exit = { code, signal };
        clearTimeout(timeoutHandle);
        if (metricsBuffer.trim()) {
          this.collectMetricsFromLine(metricsBuffer, metrics, outcome);
          metricsBuffer = '';
        }
        emitter.emit('exit', code);
      });

      child.on('error', (error) => {
        emitter.emit('error', error);
      });
    };

    const result = this.createResultPromise(task, emitter, metrics, outcome);
    const events = this.createEventStream(task, emitter, spawnProcess, skipPerms, result);

    const session: ExecutionSession = {
      id: sessionId,
      taskId: task.id,
      executorKind: this.kind,
      status: 'starting',
      startedAt,
      events,
      result,
      closed,
      cancel: async () => {
        session.status = 'cancelled';
        await stopRuntimeProcess(childProcess);
        if (!childProcess) resolveClosed();
        session.completedAt = new Date();
      },
    };

    return session;
  }

  // ── CLI argument construction ───────────────────────────────────────────────

  private buildOpenCodeArgs(task: Task, options?: ExecutorOptions): string[] {
    const args: string[] = [];

    args.push('run');

    const format = options?.format ?? this.outputFormat;
    if (format === 'json') {
      args.push('--format', 'json');
    }

    if (options?.workingDirectory) {
      args.push('--dir', options.workingDirectory);
    }

    if (options?.model) {
      args.push('--model', options.model);
    }

    if (options?.agentKind) {
      args.push('--agent', options.agentKind);
    }

    const skipPerms = options?.skipPermissions ?? this.skipPermissions;
    if (skipPerms) {
      args.push('--auto');
    }

    args.push(task.description);

    return args;
  }

  // ── Structured JSON event parsing ──────────────────────────────────────────

  private parseJsonEvent(line: string): OpenCodeEvent | null {
    try {
      const event = JSON.parse(line) as OpenCodeEvent;
      if (typeof event.type === 'string') {
        return event;
      }
      return null;
    } catch {
      return null;
    }
  }

  private collectMetricsFromText(
    text: string,
    metrics: OpenCodeRunMetrics,
    buffer = '',
    outcome?: OpenCodeRunOutcome,
  ): string {
    const lines = `${buffer}${text}`.split('\n');
    const nextBuffer = lines.pop() || '';
    for (const line of lines) {
      this.collectMetricsFromLine(line, metrics, outcome);
    }
    return nextBuffer;
  }

  private collectMetricsFromLine(
    line: string,
    metrics: OpenCodeRunMetrics,
    outcome?: OpenCodeRunOutcome,
  ): void {
    const event = this.parseJsonEvent(line.trim());
    if (!event) return;

    const verification = this.classifyVerification(event);
    if (outcome && verification?.failure
      && !outcome.verificationFailures.some((failure) =>
        failure.tool === verification.failure!.tool && failure.reason === verification.failure!.reason)) {
      outcome.verificationFailures.push({ ...verification.failure, name: verification.name });
    }
    // the maker iterates: a later run of the same check that completed without a failure supersedes the earlier one
    if (outcome && verification && !verification.failure) {
      outcome.verificationFailures = outcome.verificationFailures.filter((failure) => failure.name !== verification.name);
    }

    if (event.type !== 'step_finish') return;
    if (metrics.finishedSteps !== undefined) metrics.finishedSteps++;

    const part = (event.part || event) as OpenCodeStepFinish;
    const total = part.tokens?.total;
    if (typeof total === 'number') {
      metrics.tokenUsage = Math.max(metrics.tokenUsage, total);
      metrics.tokenSum = (metrics.tokenSum ?? 0) + total;
    }
    if (metrics.brakeWeight !== undefined) {
      metrics.brakeSum = (metrics.brakeSum ?? 0) + brakeStepTokens(part.tokens, metrics.brakeWeight);
    }
    if (typeof part.cost === 'number') {
      metrics.costDollars = Math.max(metrics.costDollars, part.cost);
    }
  }

  private getVerificationFailure(event: OpenCodeEvent): { tool: string; reason: string; policyBlocked?: boolean } | null {
    return this.classifyVerification(event)?.failure ?? null;
  }

  /** null = not a verification call; failure null = it ran and reported no failure; a refused call (isolation rule) is a failure until a later run of the same check passes */
  private classifyVerification(event: OpenCodeEvent): { name: string; failure: { tool: string; reason: string; policyBlocked?: boolean } | null } | null {
    if (event.type !== 'tool_use') return null;

    const part = (event.part || event) as Partial<OpenCodeToolUse>;
    if (typeof part.tool !== 'string' || !part.state || typeof part.state !== 'object') return null;
    const command = typeof part.state?.input?.command === 'string' ? part.state.input.command : '';
    const tool = part.tool.toLowerCase();
    const commandMatch = command.match(/(?<![\w-])(type-?check|tsc|eslint|vitest|jest|pytest|cargo test|go test|npm (?:run )?test)(?![\w/-])/i);
    const isVerification = /^(build_check|lint|test|typecheck|type-check)$/.test(tool)
      || (tool === 'bash' && Boolean(commandMatch));
    if (!isVerification) return null;
    const verificationName = commandMatch?.[1].toLowerCase() || part.tool;

    if (/^(error|failed|rejected|cancelled)$/.test(part.state.status)) {
      const detail = part.state.error || `tool status: ${part.state.status}`;
      const failure = verificationFailureReason(verificationName, detail);
      return { name: verificationName, failure: { tool: part.tool, ...failure } };
    }
    // only a finished call counts as a run without failure (pending / running prove nothing)
    if (part.state.status !== 'completed') return null;

    if (!part.state.output) return { name: verificationName, failure: null };
    try {
      const output = JSON.parse(part.state.output) as {
        success?: boolean;
        exitCode?: number;
        verdict?: string;
        summary?: { failed_count?: number };
      };
      if (output.success === false
        || (typeof output.exitCode === 'number' && output.exitCode !== 0)
        || output.verdict === 'fail'
        || (output.summary?.failed_count ?? 0) > 0) {
        return { name: verificationName, failure: { tool: part.tool, reason: `verification output reported failure${output.exitCode !== undefined ? ` (exit ${output.exitCode})` : ''}` } };
      }
    } catch {
      // Non-JSON tool output has no reliable machine-readable failure contract.
    }

    return { name: verificationName, failure: null };
  }

  private mapJsonEventToExecutionEvent(taskId: string, event: OpenCodeEvent): ExecutionEventCreateInput | null {
    // OpenCode normally nests payloads under `part`, but some CLI versions
    // flatten step-finish/tool events. Fall back to the envelope so malformed
    // or version-drifted events cannot crash the execution stream.
    const part = (event.part || event) as OpenCodeEventPart & Record<string, unknown>;

    switch (event.type) {
      case 'step_start':
        return {
          task_id: taskId,
          event_type: ExecutionEventType.TASK_STARTED,
          message: 'OpenCode step started',
          level: LogLevel.INFO,
          metadata: { executor: 'opencode', sessionID: event.sessionID, snapshot: part?.snapshot },
        };

      case 'tool_use': {
        const toolPart = part as OpenCodeToolUse;
        if (typeof toolPart.tool !== 'string' || !toolPart.state) {
          return {
            task_id: taskId,
            event_type: ExecutionEventType.LOG,
            message: 'Malformed OpenCode tool_use event',
            level: LogLevel.WARNING,
            metadata: { executor: 'opencode', raw_type: event.type, raw_event: event, malformed: true },
          };
        }
        const verificationFailure = this.getVerificationFailure(event);
        const verification = this.classifyVerification(event);
        return {
          task_id: taskId,
          event_type: verificationFailure ? ExecutionEventType.ERROR : ExecutionEventType.TOOL_CALL,
          message: verificationFailure?.reason
            || toolPart.state?.input?.description as string
            || `Tool call: ${toolPart.tool}`,
          level: verificationFailure ? LogLevel.ERROR : LogLevel.INFO,
          tool_name: toolPart.tool,
          tool_error: verificationFailure?.reason,
          metadata: {
            executor: 'opencode',
            callID: toolPart.callID,
            sessionID: event.sessionID,
            status: toolPart.state?.status,
            input: toolPart.state?.input,
            verification_failed: Boolean(verificationFailure),
            ...(verification ? {
              verification_name: verification.name,
              verification_policy_blocked: Boolean(verificationFailure?.policyBlocked),
            } : {}),
          },
        };
      }

      case 'text': {
        const textPart = part as OpenCodeText;
        return {
          task_id: taskId,
          event_type: ExecutionEventType.LOG,
          message: typeof textPart.text === 'string' ? textPart.text : 'Malformed OpenCode text event',
          level: LogLevel.INFO,
          metadata: { executor: 'opencode', sessionID: event.sessionID, malformed: typeof textPart.text !== 'string' },
        };
      }

      case 'step_finish': {
        // A step is one model turn inside the run, never the task outcome (DF-03): `tool-calls` hands off to a tool and the
        // run continues, so it was wrong to persist it as task.failed. The terminal event comes from the process result.
        const finishPart = part as OpenCodeStepFinish;
        const reason = typeof finishPart.reason === 'string' && finishPart.reason ? finishPart.reason : 'unknown';
        const outcome = stepOutcome(reason);
        return {
          task_id: taskId,
          event_type: outcome === 'error' ? ExecutionEventType.ERROR : ExecutionEventType.LOG,
          message: `OpenCode step finished: ${reason}`,
          level: outcome === 'error' ? LogLevel.ERROR
            : outcome === 'abnormal' || outcome === 'unrecognized' ? LogLevel.WARNING : LogLevel.INFO,
          metadata: {
            executor: 'opencode',
            sessionID: event.sessionID,
            reason,
            step_finish: true,
            step_outcome: outcome,
            terminal: false,
            tokens: finishPart.tokens,
            cost: finishPart.cost,
          },
        };
      }

      default:
        return {
          task_id: taskId,
          event_type: ExecutionEventType.LOG,
          message: `Unknown OpenCode event: ${event.type}`,
          level: LogLevel.DEBUG,
          metadata: { executor: 'opencode', raw_type: event.type, raw_event: event },
        };
    }
  }

  // ── Heuristic fallback parsing (deprecated, kept for degraded mode) ────────

  private parseHeuristicLine(line: string, stream: 'stdout' | 'stderr'): ParsedOutput {
    if (line.includes('Using tool:') || line.includes('Tool:') || line.includes('Calling')) {
      return { type: 'tool_call', message: line, level: LogLevel.INFO };
    }
    if (line.includes('Tool result:') || line.includes('Result:') || line.includes('Success:')) {
      return { type: 'tool_result', message: line, level: LogLevel.INFO };
    }
    if (stream === 'stderr' || line.toLowerCase().includes('error') || line.toLowerCase().includes('failed')) {
      return { type: 'error', message: line, level: LogLevel.ERROR };
    }
    if (line.includes('Thinking') || line.includes('Planning') || line.includes('Analyzing')) {
      return { type: 'thinking', message: line, level: LogLevel.DEBUG };
    }
    return { type: 'log', message: line, level: LogLevel.INFO };
  }

  private convertHeuristicToExecutionEvent(taskId: string, parsed: ParsedOutput, rawLine: string): ExecutionEventCreateInput {
    const baseEvent = {
      task_id: taskId,
      message: parsed.message,
      level: parsed.level,
      metadata: { ...parsed.metadata, raw_output: rawLine, parsing_mode: 'heuristic' as const },
    };

    switch (parsed.type) {
      case 'tool_call':
        return { ...baseEvent, event_type: ExecutionEventType.TOOL_CALL, tool_name: this.extractToolName(rawLine) };
      case 'tool_result':
        return { ...baseEvent, event_type: ExecutionEventType.TOOL_RESULT, tool_name: this.extractToolName(rawLine) };
      case 'error':
        return { ...baseEvent, event_type: ExecutionEventType.ERROR };
      default:
        return { ...baseEvent, event_type: ExecutionEventType.LOG };
    }
  }

  private extractToolName(line: string): string | undefined {
    const match = line.match(/(?:Using tool|Tool|Calling):\s*([a-zA-Z_]+)/i);
    return match?.[1];
  }

  // ── Event stream ───────────────────────────────────────────────────────────

  private async *createEventStream(
    task: Task,
    emitter: EventEmitter,
    spawnProcess: () => void,
    skipPerms: boolean,
    result: Promise<ExecutionResult>,
  ): AsyncIterable<ExecutionEventCreateInput> {
    spawnProcess();

    yield {
      task_id: task.id,
      event_type: ExecutionEventType.TASK_STARTED,
      message: 'OpenCode execution started',
      level: LogLevel.INFO,
      metadata: { executor: 'opencode', skip_permissions: skipPerms, output_format: this.outputFormat },
    };

    if (skipPerms) {
      yield {
        task_id: task.id,
        event_type: ExecutionEventType.LOG,
        message: 'SECURITY OVERRIDE: OpenCode permission prompts bypassed by OPENCODE_SKIP_PERMISSIONS=true. Approval gates will not be shown.',
        level: LogLevel.WARNING,
        metadata: { security_override: 'opencode_permissions_bypass', reason: 'Configured via OPENCODE_SKIP_PERMISSIONS environment variable' },
      };
    }

    let useJsonParsing = this.outputFormat === 'json';
    let heuristicWarningEmitted = false;

    let buffer = '';
    const outputQueue: Array<{ text: string; stream: 'stdout' | 'stderr' }> = [];
    const errorQueue: Error[] = [];
    let exitCode: number | null | undefined;
    let resolver: ((value: boolean) => void) | null = null;

    emitter.on('output', (text: string, stream: 'stdout' | 'stderr') => {
      outputQueue.push({ text, stream });
      if (resolver) { resolver(true); resolver = null; }
    });

    emitter.on('error', (error: Error) => {
      errorQueue.push(error);
      if (resolver) { resolver(true); resolver = null; }
    });

    emitter.on('exit', (code: number | null) => {
      exitCode = code;
      if (resolver) { resolver(false); resolver = null; }
    });

    while (exitCode === undefined) {
      if (outputQueue.length === 0 && errorQueue.length === 0) {
        await new Promise<boolean>((resolve) => { resolver = resolve; });
      }

      while (errorQueue.length > 0) {
        const error = errorQueue.shift()!;
        yield {
          task_id: task.id,
          event_type: ExecutionEventType.ERROR,
          message: `Process error: ${error.message}`,
          level: LogLevel.ERROR,
          metadata: { error: error.stack },
        };
      }

      while (outputQueue.length > 0) {
        const { text, stream } = outputQueue.shift()!;
        buffer += text;

        const lines = buffer.split('\n');
        buffer = lines.pop() || '';

        for (const line of lines) {
          const trimmed = line.trim();
          if (!trimmed) continue;

          if (useJsonParsing) {
            const jsonEvent = this.parseJsonEvent(trimmed);
            if (jsonEvent) {
              const mapped = this.mapJsonEventToExecutionEvent(task.id, jsonEvent);
              if (mapped) yield mapped;
            } else {
              // Not valid JSON — switch to heuristic fallback
              if (!heuristicWarningEmitted) {
                heuristicWarningEmitted = true;
                useJsonParsing = false;
                yield {
                  task_id: task.id,
                  event_type: ExecutionEventType.LOG,
                  message: 'EVIDENCE WARNING: OpenCode structured output unavailable; falling back to heuristic parsing. Event accuracy may be reduced.',
                  level: LogLevel.WARNING,
                  metadata: { parsing_mode: 'heuristic_fallback', reason: 'non_json_output_detected' },
                };
              }
              const parsed = this.parseHeuristicLine(trimmed, stream);
              yield this.convertHeuristicToExecutionEvent(task.id, parsed, trimmed);
            }
          } else {
            const parsed = this.parseHeuristicLine(trimmed, stream);
            yield this.convertHeuristicToExecutionEvent(task.id, parsed, trimmed);
          }
        }
      }
    }

    // Process remaining buffer
    if (buffer.trim()) {
      const trimmed = buffer.trim();
      if (useJsonParsing) {
        const jsonEvent = this.parseJsonEvent(trimmed);
        if (jsonEvent) {
          const mapped = this.mapJsonEventToExecutionEvent(task.id, jsonEvent);
          if (mapped) yield mapped;
        }
      } else {
        const parsed = this.parseHeuristicLine(trimmed, 'stdout');
        yield this.convertHeuristicToExecutionEvent(task.id, parsed, trimmed);
      }
    }

    // The one terminal event mirrors the result the engine uses for task status (it already resolved on exit/error), so
    // the stream cannot say completed while the result says failed (e.g. exit 0 with a failed verification).
    const final = await result;
    const completed = final.status === 'completed';
    yield {
      task_id: task.id,
      event_type: completed ? ExecutionEventType.TASK_COMPLETED : ExecutionEventType.TASK_FAILED,
      message: final.message || (completed ? 'OpenCode execution completed successfully' : `OpenCode execution failed with exit code ${exitCode}`),
      level: completed ? LogLevel.INFO : LogLevel.ERROR,
      metadata: { executor: 'opencode', exit_code: exitCode, terminal: true, ...(final.failure ? { failure_code: final.failure.code } : {}) },
    };
  }

  // ── Result promise ─────────────────────────────────────────────────────────

  private async createResultPromise(
    _task: Task,
    emitter: EventEmitter,
    metrics: OpenCodeRunMetrics,
    outcome: OpenCodeRunOutcome,
  ): Promise<ExecutionResult> {
    const output = captureExecutorOutput(emitter);
    return new Promise((resolveResult) => {
      const resolve = (result: ExecutionResult) => resolveResult({ ...result, ...output() });
      emitter.on('exit', (code: number) => {
        if (code === 0) {
          if (outcome.verificationFailures.length > 0) {
            const message = `OpenCode execution finished, but verification failed: ${outcome.verificationFailures
              .map((failure) => `${failure.tool}: ${failure.reason}`)
              .join('; ')}`;
            resolve({
              status: 'failed',
              message,
              error: message,
              failure: {
                code: 'VERIFICATION_FAILED',
                message,
                retryable: false,
                sideEffectsPossible: true,
                failureDomain: 'opencode',
              },
              metrics: { executionTimeMs: 0, tokenUsage: metrics.tokenUsage, costDollars: metrics.costDollars },
            });
            return;
          }
          resolve({
            status: 'completed',
            message: 'OpenCode execution completed successfully',
            metrics: { executionTimeMs: 0, tokenUsage: metrics.tokenUsage, costDollars: metrics.costDollars },
          });
        } else {
          resolve({
            status: 'failed',
            message: `OpenCode execution failed with exit code ${code}`,
            error: `Process exited with code ${code}`,
            metrics: { executionTimeMs: 0, tokenUsage: metrics.tokenUsage, costDollars: metrics.costDollars },
          });
        }
      });

      emitter.on('error', (error: Error) => {
        resolve({
          status: 'failed',
          message: `OpenCode execution error: ${error.message}`,
          error: error.stack,
          metrics: { executionTimeMs: 0, tokenUsage: metrics.tokenUsage, costDollars: metrics.costDollars },
        });
      });
    });
  }
}
