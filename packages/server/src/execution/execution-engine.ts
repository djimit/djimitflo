/**
 * Execution engine - orchestrates task execution, event persistence, and WebSocket broadcasting
 */

import { assertSkillAssignmentCurrent, ExecutableSkills, skillFirstMode } from '../services/executable-skills';
import type { Database } from 'better-sqlite3';
import {
  ApprovalRequestType,
  AuditEventType,
  ExecutionEventCreateInput,
  ExecutionEventType,
  LogLevel,
  Task,
  TaskStatus,
  WebSocketEventType,
} from '@djimitflo/shared';
import {
  TaskExecutor,
  ExecutionSession,
  ExecutorKind,
  ExecutionFailureError,
  type ExecutionFailure,
  type ExecutionResult,
} from './types';
import { MockExecutor } from './executors/mock-executor';
import { OpenCodeExecutor } from './executors/opencode-executor';
import { CodexExecutor } from './executors/codex-executor';
import { ClaudeExecutor } from './executors/claude-executor';
import { HermesExecutor } from './executors/hermes-executor';
import { AtomicExecutor } from './executors/atomic-executor';
import { RemoteMakerExecutor } from './executors/remote-maker-executor';
import { GeminiExecutor } from './executors/gemini-executor';
import { EditorExecutor } from './executors/editor-executor';
import { PiExecutor } from './executors/pi-executor';
import { DeepAgentExecutor } from './executors/deep-agent-executor';
import { DjimitSecExecutor } from './executors/djimitsec-executor';
import { DockerSandboxExecutor, DEFAULT_SANDBOX_CONFIG, isPinnedSandboxImage } from './executors/docker-sandbox-executor';
import { CircuitBreakerService } from '../services/circuit-breaker-service';
import { FallbackChainService, ExecutionMode } from '../services/fallback-chain-service';
import { ExecutionModePolicyService } from '../services/execution-mode-policy-service';
import { WebSocketService } from '../services/websocket-service';
import { createHash, randomUUID } from 'crypto';
import { CommandRiskClassifier } from '../services/command-risk-classifier';
import { PolicyDecisionService } from '../services/policy-decision-service';
import { ToolBroker } from '../services/tool-broker';
import { ApprovalService } from '../services/approval-service';
import { GovernanceGateService } from '../services/governance-gate-service';
import { AuditService } from '../services/audit-service';
import { EvidenceService } from '../services/evidence-service';
import { DiffCaptureService } from '../services/diff-capture';
import { MemorySyncService } from '../services/memory-sync-service';
import { ReasoningBankService } from '../services/reasoning-bank-service';
import { RuntimeLeaseRegistry } from '../services/loop-recovery-service';
import { TrajectoryStore } from '../services/trajectory-store';
import { MetaOrchestrationService } from '../services/meta-orchestration-service';
import { SkillEvolutionEngine, COMPLETED_UNVERIFIED_REF } from '../services/skill-evolution-engine';
import { SkillLoaderService, configuredSkillsDir, type SkillDefinition } from '../services/skill-loader-service';
import { runtimeConcurrencySemaphore } from '../services/concurrency-semaphore';
import { RuntimeGovernanceService } from '../services/runtime-governance-service';
import { canonicalJson, DeepAgentContractIssuer } from '../services/deep-agent-contract-issuer';
import { DennisAgentService } from '../services/dennis-agent-service';
import { EvidenceType, EvidenceSeverity, RiskLevel } from '@djimitflo/shared';
import { createError } from '../middleware/error-handler';
import { checkAdmission, type AdmissionCheck } from './runtime-admission';
import { recordPolicyViolation } from '../services/policy-violations';

// Probe rows written before this process started may describe a binary from the previous image.
const ENGINE_BOOT_ISO = new Date().toISOString();

/** M0-F: the reason a worker task is cancelled instead of executed when its approval arrives after the lease or run ended. */
export const LEASE_NOT_ACTIVE_AT_APPROVAL = 'lease_not_active_at_approval';

export interface ExecuteTaskResult {
  status: 'started' | 'awaiting_approval' | 'denied';
  approvalId?: string;
  reason?: string;
  completion?: Promise<ExecutionResult>;
}

/**
 * Permission bypass is an operator-armed exception, never a task-controlled flag.
 * Keep this guard at the final executor boundary so direct task execution cannot
 * accidentally enable an unsandboxed CLI even when metadata requests it.
 */
export function resolveExecutorSkipPermissions(requested: unknown): boolean {
  return requested === true && process.env.RUNTIME_ALLOW_SKIP_PERMISSIONS === 'true';
}

/** A reported token count, or null when the runtime reported none (0 / absent is unknown, as for tasks.token_usage). */
const reportedTokens = (tokens: number | null | undefined): number | null =>
  typeof tokens === 'number' && Number.isFinite(tokens) && tokens > 0 ? tokens : null;

const RETRYABLE_PROVIDER_ERROR = /(timeout|timed out|ECONN|ENOTFOUND|EAI_AGAIN|429|5\d\d|rate limit|temporar|unavailable|process exited|exit code)/i;

/**
 * Rule approvers whose maker approval a bound reviewer lease of the same run may inherit (exact match; never `inherit:*`,
 * `system`, `auto` or another `autonomy:*`). Each approves only an oracle-lane / test-gap / finding-fix maker on its
 * deterministic one-file scope (auto_approved_scope), and the reviewer is read-only by contract.
 * ponytail: a fixed list, not a registry — prod 14 d: 232 of 240 reviewer inheritances came from the first two, so excluding
 * them stalls every oracle-lane reviewer; autonomy:finding-fix-v1 (FINDING_FIX_AUTO_APPROVE) is the third. Upgrade trigger:
 * a rule approver whose reviewers need a different inheritance rule.
 */
export const REVIEWER_INHERITABLE_AUTONOMY_APPROVERS: readonly string[] = ['autonomy:oracle-lane-v1', 'autonomy:test-gap-rule-v1', 'autonomy:finding-fix-v1'];

export class ExecutionEngine {
  private db: Database;
  private wsService: WebSocketService;
  private executors: Map<ExecutorKind, TaskExecutor>;
  private activeSessions: Map<string, ExecutionSession>; // taskId -> session
  private pendingExecutions = new Set<string>();
  private diffContexts: Map<string, { repositoryId: string; repositoryPath: string; preSnapshotId: string | null }>; // taskId -> diff context
  private riskClassifier: CommandRiskClassifier;
  private policyDecisionService: PolicyDecisionService;
  private auditService: AuditService;
  private approvalService: ApprovalService;
  private evidenceService: EvidenceService;
  private governanceGate: GovernanceGateService;
  private diffCaptureService: DiffCaptureService;
  private memorySyncService?: MemorySyncService;
  private reasoningBankService?: ReasoningBankService;
  private trajectoryStore?: TrajectoryStore;
  private metaOrchestration?: MetaOrchestrationService;
  private circuitBreaker: CircuitBreakerService;
  private fallbackChain: FallbackChainService;
  private executionModePolicy: ExecutionModePolicyService;
  private skillEvolution: SkillEvolutionEngine;
  private skillLoader: SkillLoaderService;
  private readonly skillsDirectory: string | null;
  private toolBroker: ToolBroker;
  private runtimeGovernance: RuntimeGovernanceService;
  private deepAgentIssuer?: DeepAgentContractIssuer;

  setMemorySyncService(service: MemorySyncService): void {
    this.memorySyncService = service;
  }

  setReasoningBankService(service: ReasoningBankService): void {
    this.reasoningBankService = service;
  }

  setTrajectoryStore(store: TrajectoryStore): void {
    this.trajectoryStore = store;
  }

  setMetaOrchestration(service: MetaOrchestrationService): void {
    this.metaOrchestration = service;
  }

  getToolBroker(): ToolBroker {
    return this.toolBroker;
  }

  constructor(
    db: Database,
    wsService?: WebSocketService,
    skillsDir?: string,
    runtimeGovernance = new RuntimeGovernanceService(db),
  ) {
    this.db = db;
    this.wsService = wsService || ({
      broadcastTaskEvent: () => {},
      broadcastTaskEventById: () => {},
    } as unknown as WebSocketService);
    this.executors = new Map();
    this.circuitBreaker = new CircuitBreakerService();
    this.fallbackChain = new FallbackChainService();
    this.executionModePolicy = new ExecutionModePolicyService();
    this.skillEvolution = new SkillEvolutionEngine(db);
    this.skillsDirectory = skillsDir ?? configuredSkillsDir();
    this.skillLoader = new SkillLoaderService(db, this.skillsDirectory);
    this.activeSessions = new Map();
    this.diffContexts = new Map();
    this.riskClassifier = new CommandRiskClassifier();
    this.policyDecisionService = new PolicyDecisionService(db);
    this.toolBroker = new ToolBroker(db);
    this.auditService = new AuditService(db);
    this.approvalService = new ApprovalService(db, this.wsService, this.auditService);
    this.evidenceService = new EvidenceService(db);
    this.governanceGate = new GovernanceGateService(db);
    this.diffCaptureService = new DiffCaptureService(db);
    this.runtimeGovernance = runtimeGovernance;
    
    // Register default executors
    this.registerExecutor(new DjimitSecExecutor(db));
    this.registerExecutor(new MockExecutor());
    this.registerExecutor(new OpenCodeExecutor());
    this.registerExecutor(new CodexExecutor());
    this.registerExecutor(new ClaudeExecutor());
    this.registerExecutor(new HermesExecutor());
    this.registerExecutor(new GeminiExecutor());
    this.registerExecutor(new EditorExecutor());
    this.registerExecutor(new PiExecutor());
    this.registerExecutor(new AtomicExecutor());
    this.registerExecutor(new RemoteMakerExecutor(this.db));
    if (process.env.DJIMIT_DEEP_ENABLED === 'true') {
      this.deepAgentIssuer = new DeepAgentContractIssuer();
      this.registerExecutor(new DeepAgentExecutor());
    }
  }
  
  /**
   * Register an executor implementation
   */
  registerExecutor(executor: TaskExecutor): void {
    this.executors.set(executor.kind, executor);
    console.log(`📦 Registered executor: ${executor.kind}`);
  }
  
  /**
   * Get executor by kind
   */
  getExecutor(kind: ExecutorKind): TaskExecutor | undefined {
    return this.executors.get(kind);
  }

  /**
   * Startup-only reconciliation under the existing single-server-per-DB model.
   * Lost JS ownership is NOT proof an external CLI/container has stopped.
   * Never replay work, kill unknown PIDs, or clear an uncertain recovery hold.
   */
  recoverInterruptedTasks(): { failedMockTasks: number; heldTasks: number } {
    const result = { failedMockTasks: 0, heldTasks: 0 };
    const tasks = this.db.prepare("SELECT id, metadata FROM tasks WHERE status = 'running'").all() as Array<{ id: string; metadata: string }>;
    for (const task of tasks) {
      if (this.activeSessions.has(task.id) || this.pendingExecutions.has(task.id)) continue;
      let metadata: Record<string, any>;
      try {
        metadata = JSON.parse(task.metadata || '{}');
        if (!metadata || typeof metadata !== 'object' || Array.isArray(metadata)) metadata = {};
      } catch { metadata = { execution_recovery_invalid_metadata: true }; }
      const stamp = metadata.execution_recovery_attempt;
      // Correlate the protected stamp with the latest engine-authored admission.
      // Requested model/runtime metadata and legacy uncorrelated logs are not proof.
      const admitted = this.db.prepare(`SELECT id, metadata FROM execution_events WHERE task_id = ?
        AND json_valid(metadata) AND json_extract(metadata, '$.source') = 'execution-engine'
        AND json_extract(metadata, '$.phase') = 'admitted' ORDER BY rowid DESC LIMIT 1`).get(task.id) as { id: string; metadata: string } | undefined;
      const actual = admitted ? JSON.parse(admitted.metadata) : null;
      const safeMock = Boolean(stamp && typeof stamp === 'object' && admitted && actual
        && stamp.event_id === admitted.id && typeof stamp.attempt_id === 'string' && stamp.attempt_id === actual.attempt_id
        && stamp.executorKind === 'mock' && actual.executorKind === 'mock'
        && stamp.inProcess === true && actual.inProcess === true && stamp.sandboxed === false && actual.sandboxed === false);
      const now = new Date().toISOString();
      const status = safeMock ? TaskStatus.FAILED : TaskStatus.PAUSED;
      const reason = safeMock
        ? 'Server ownership was lost; the confirmed in-process mock cannot survive server exit.'
        : 'Server ownership was lost. External execution outcome is unknown; operator reconciliation is required before redispatch.';
      const nextMetadata = { ...metadata, execution_recovery_hold: !safeMock,
        execution_recovery_reason: 'server_restart', execution_recovery_reconciled_at: now,
        execution_recovery_outcome: safeMock ? 'interrupted_in_process' : 'unknown' };
      this.db.transaction(() => {
        this.db.prepare('UPDATE tasks SET status = ?, metadata = ?, failed_at = ?, updated_at = ? WHERE id = ?')
          .run(status, JSON.stringify(nextMetadata), safeMock ? now : null, now, task.id);
        const eventId = this.persistEvent({ task_id: task.id,
          event_type: safeMock ? ExecutionEventType.TASK_FAILED : ExecutionEventType.TASK_PAUSED,
          level: LogLevel.WARNING, message: reason, metadata: { source: 'startup-recovery', outcome: nextMetadata.execution_recovery_outcome } });
        this.auditService.record({ event_type: safeMock ? AuditEventType.TASK_EXECUTED : AuditEventType.EXECUTION_PAUSED,
          action: 'execution_reconciled_after_restart', task_id: task.id, resource_type: 'task', resource_id: task.id,
          execution_event_id: eventId, before: { status: 'running' }, after: { status }, metadata: { outcome: nextMetadata.execution_recovery_outcome, automatic_replay: false } });
        this.evidenceService.captureEvidence({ task_id: task.id, execution_event_id: eventId,
          evidence_type: EvidenceType.EXECUTION_SUMMARY, severity: EvidenceSeverity.WARNING,
          title: 'Execution ownership lost at server restart', summary: reason,
          details: { outcome: nextMetadata.execution_recovery_outcome, automaticReplay: false, externalProcessTerminationConfirmed: false }, source: 'system' });
      })();
      this.wsService.broadcastTaskEvent(this.getTask(task.id), { type: WebSocketEventType.TASK_UPDATED,
        payload: { task: this.getTask(task.id) }, timestamp: now });
      if (safeMock) result.failedMockTasks++; else result.heldTasks++;
    }
    return result;
  }
  
  /**
   * Execute a task
   */
  async executeTask(
    taskId: string,
    executorKind: ExecutorKind = 'opencode',
    dispatcherId?: string,
    options: { riskAssessmentText?: string } = {},
  ): Promise<ExecuteTaskResult> {
    // Check if task is already running
    if (this.activeSessions.has(taskId) || this.pendingExecutions.has(taskId)) {
      throw new Error('Task is already running');
    }
    
    // Load task from database
    const task = this.db.prepare('SELECT * FROM tasks WHERE id = ?').get(taskId) as any;
    if (!task) {
      throw new Error('Task not found');
    }
    if (task.status === TaskStatus.RUNNING) {
      throw createError(409, 'TASK_RUNNING: Durable running state must be reconciled before redispatch', 'TASK_RUNNING');
    }
    
    // Parse JSON fields
    const parsedTask: Task = {
      ...task,
      tags: JSON.parse(task.tags || '[]'),
      metadata: JSON.parse(task.metadata || '{}'),
    };
    if (parsedTask.metadata.djimitsecScan !== undefined && executorKind !== 'djimitsec') {
      throw createError(409, 'Repository scan tasks require the fixed DjimitSec executor', 'DJIMITSEC_EXECUTOR_REQUIRED');
    }

    if (parsedTask.metadata.execution_recovery_hold === true) {
      throw createError(409, 'EXECUTION_RECOVERY_REQUIRED: External execution outcome must be reconciled before redispatch', 'EXECUTION_RECOVERY_REQUIRED');
    }

    if (parsedTask.metadata.deep_agent_assurance_hold === true) {
      throw new Error('DEEP_AGENT_ASSURANCE_HOLD: Independent EVE-V assurance is required before redispatch.');
    }

    this.assertTaskLoopNotPaused(parsedTask);
    const latestApproval = this.approvalService.getLatestPendingForTask(taskId, { executionOnly: true });
    if (latestApproval) {
      throw new Error('Task is awaiting approval');
    }

    if (parsedTask.agent_id && !this.runtimeGovernance.isAllowed(parsedTask.agent_id)) {
      const reason = `Agent ${parsedTask.agent_id} is blocked by runtime governance`;
      this.updateTaskStatus(taskId, TaskStatus.CANCELLED);
      this.persistEvent({
        task_id: taskId,
        event_type: ExecutionEventType.ERROR,
        message: reason,
        level: LogLevel.ERROR,
        metadata: { agentId: parsedTask.agent_id, source: 'runtime-governance' },
      });
      return { status: 'denied', reason };
    }

    this.assertAssignedAgentAvailable(parsedTask);

    const attributionBlockReason = this.blockInvalidSkillAttribution(parsedTask);
    if (attributionBlockReason) {
      return { status: 'denied', reason: attributionBlockReason };
    }
    
    // Get executor
    const executor = this.executors.get(executorKind);
    if (!executor) {
      throw new Error(`Executor not found: ${executorKind}`);
    }
    if (executor instanceof DjimitSecExecutor) await executor.prepare(parsedTask);

    // Registered is not admitted: the runtime@version needs an admission record before any policy work is spent on it.
    const admission = this.admitRuntime(taskId, executorKind);
    if (!admission.allowed) return { status: 'denied', reason: `RUNTIME_NOT_ADMITTED: ${admission.reasons[0]}` };

    if (executorKind !== 'deep-agent' && !executor.canExecute(parsedTask)) {
      throw new Error(`Executor ${executorKind} cannot execute this task`);
    }

    const riskAssessmentText = options.riskAssessmentText;
    const assessment = this.riskClassifier.assessTask(parsedTask, executorKind, process.cwd(), riskAssessmentText);
    let evaluation = this.policyDecisionService.evaluate(assessment);
    this.persistRiskAssessment(taskId, assessment, `${parsedTask.title}: ${parsedTask.description}`);

    // Governance gate: benchmark evidence can only TIGHTEN the policy decision.
    const gateVerdict = this.governanceGate.assess(parsedTask, executorKind);
    if (gateVerdict.action === 'require_approval' && evaluation.decision === 'allow') {
      evaluation = { ...evaluation, decision: 'require_approval', explanation: gateVerdict.reason };
      this.evidenceService.captureEvidence({
        task_id: taskId,
        evidence_type: EvidenceType.POLICY_DECISION,
        severity: EvidenceSeverity.WARNING,
        title: 'Governance gate tightened execution to require approval',
        summary: gateVerdict.reason,
        details: {
          agentKey: gateVerdict.agentKey,
          score: gateVerdict.score,
          floor: gateVerdict.floor,
          trend: gateVerdict.trend,
          retirement_candidate: gateVerdict.flagRetirement,
          executorKind,
        },
        source: 'governance-gate',
      });
    }

    if (evaluation.decision === 'deny') {
      this.evidenceService.captureEvidence({
        task_id: taskId,
        evidence_type: EvidenceType.POLICY_DECISION,
        severity: EvidenceSeverity.CRITICAL,
        title: 'Execution denied by policy',
        summary: evaluation.explanation,
        details: { assessment, matchingPolicies: evaluation.matchingPolicies.map((p) => p.id), decision: 'deny' },
        source: 'policy',
      });
      this.updateTaskStatus(taskId, TaskStatus.CANCELLED);
      this.persistEvent({
        task_id: taskId,
        event_type: ExecutionEventType.ERROR,
        message: `Execution denied by policy. ${evaluation.explanation}`,
        level: LogLevel.ERROR,
        metadata: { assessment, matchingPolicies: evaluation.matchingPolicies.map((policy) => policy.id) },
      });
      this.auditService.record({
        event_type: AuditEventType.EXECUTION_DENIED,
        action: 'execution_denied_by_policy',
        resource_type: 'task',
        resource_id: taskId,
        task_id: taskId,
        risk_level: assessment.risk_level,
        metadata: { explanation: evaluation.explanation },
      });
      this.wsService.broadcastTaskEvent(this.getTask(taskId), {
        type: WebSocketEventType.EXECUTION_DENIED_BY_POLICY,
        payload: { task: this.getTask(taskId) },
        timestamp: new Date().toISOString(),
      });
      return { status: 'denied', reason: evaluation.explanation };
    }

    if (evaluation.decision === 'require_approval' && !this.hasApprovedStart(taskId, executorKind)) {
      this.evidenceService.captureEvidence({
        task_id: taskId,
        evidence_type: EvidenceType.RISK_ASSESSMENT,
        severity: EvidenceSeverity.WARNING,
        title: 'Execution requires approval',
        summary: evaluation.explanation,
        details: { assessment, matchingPolicies: evaluation.matchingPolicies.map((p) => p.id), decision: 'require_approval' },
        source: 'policy',
      });
      const approval = this.approvalService.createApproval({
        task: parsedTask,
        assessment,
        requestType: ApprovalRequestType.HIGH_RISK_ACTION,
        title: 'Approval required before task execution',
        description: evaluation.explanation,
        policyId: evaluation.matchingPolicies[0]?.id,
        metadata: { executorKind, executionInputHash: this.executionInputHash(parsedTask, executorKind) },
        requestedBy: dispatcherId,
      });
      this.updateTaskStatus(taskId, TaskStatus.AWAITING_APPROVAL);
      this.persistEvent({
        task_id: taskId,
        event_type: ExecutionEventType.APPROVAL_REQUESTED,
        message: evaluation.explanation,
        level: LogLevel.WARNING,
        approval_id: approval.id,
        metadata: { assessment, policyId: evaluation.matchingPolicies[0]?.id || null },
      });
      this.wsService.broadcastTaskEventById(parsedTask.id, {
        type: WebSocketEventType.EXECUTION_PAUSED_FOR_APPROVAL,
        payload: { approval },
        timestamp: new Date().toISOString(),
      });
      this.auditService.record({
        event_type: AuditEventType.EXECUTION_PAUSED,
        action: 'execution_paused_for_approval',
        resource_type: 'task',
        resource_id: taskId,
        task_id: taskId,
        risk_level: assessment.risk_level,
        metadata: { approvalId: approval.id },
      });
      return { status: 'awaiting_approval', approvalId: approval.id, reason: evaluation.explanation };
    }
    
    // Update task status to queued
    this.updateTaskStatus(taskId, TaskStatus.QUEUED);

    this.evidenceService.captureEvidence({
      task_id: taskId,
      evidence_type: EvidenceType.EXECUTION_SUMMARY,
      severity: EvidenceSeverity.INFO,
      title: `Execution admitted to queue (${evaluation.decision})`,
      summary: `Risk: ${assessment.risk_level}. Policy decision: ${evaluation.decision}. Executor: ${executorKind}.`,
      details: { riskLevel: assessment.risk_level, policyDecision: evaluation.decision, executorKind },
      source: 'system',
    });

    // Capture pre-execution git snapshot if task has a repository
    const repositoryId = parsedTask.repository_id || task.repository_id;
    this.capturePreExecutionDiff(taskId, repositoryId);
    
    // Meta-orchestration: predict failure before execution
    if (this.metaOrchestration) {
      const prediction = this.metaOrchestration.predictFailure({
        title: parsedTask.title,
        description: parsedTask.description,
        priority: parsedTask.priority,
        riskLevel: parsedTask.risk_level,
        executionMode: parsedTask.execution_mode,
        tags: parsedTask.tags,
        metadata: parsedTask.metadata as Record<string, unknown>,
      });
      if (prediction.willFail && prediction.confidence > 0.7) {
        this.evidenceService.captureEvidence({
          task_id: taskId,
          evidence_type: EvidenceType.RISK_ASSESSMENT,
          severity: EvidenceSeverity.WARNING,
          title: `Meta-orchestration: predicted failure (${(prediction.confidence * 100).toFixed(0)}% confidence)`,
          summary: prediction.reasons.join('; '),
          details: { prediction },
          source: 'system',
        });
      }
    }

    this.pendingExecutions.add(taskId);
    try {
      await runtimeConcurrencySemaphore.acquire(`execution:${taskId}`);
    } catch (error) {
      this.assertTaskLoopNotPaused(parsedTask);
      throw error;
    } finally {
      this.pendingExecutions.delete(taskId);
    }
    try {
      const currentTask = this.getTask(taskId);
      this.assertTaskLoopNotPaused(currentTask);
      this.assertAssignedAgentAvailable(currentTask);
      if (currentTask.metadata.execution_recovery_hold === true) {
        throw createError(409, 'Task now requires execution recovery', 'EXECUTION_RECOVERY_REQUIRED');
      }
      if (currentTask.metadata.deep_agent_assurance_hold === true) {
        throw createError(409, 'Task now requires independent EVE-V assurance', 'DEEP_AGENT_ASSURANCE_HOLD');
      }
      if (currentTask.status !== TaskStatus.QUEUED) {
        throw createError(409, 'Task state changed while waiting for capacity', 'TASK_EXECUTION_STATE_CHANGED');
      }
      if (this.executionInputHash(parsedTask, executorKind) !== this.executionInputHash(currentTask, executorKind)) {
        throw createError(409, 'TASK_EXECUTION_INPUT_CHANGED: Task changed while waiting for capacity; request execution again', 'TASK_EXECUTION_INPUT_CHANGED');
      }

      // Task bytes alone do not bind mutable policy or governance evidence.
      // Reassess at admission after the asynchronous capacity wait, before any
      // provider starts; a tighter decision requires a new explicit request.
      const currentAssessment = this.riskClassifier.assessTask(currentTask, executorKind, process.cwd(), riskAssessmentText);
      let currentEvaluation = this.policyDecisionService.evaluate(currentAssessment);
      const currentGate = this.governanceGate.assess(currentTask, executorKind);
      if (currentGate.action === 'require_approval' && currentEvaluation.decision === 'allow') {
        currentEvaluation = { ...currentEvaluation, decision: 'require_approval', explanation: currentGate.reason };
      }
      this.persistRiskAssessment(taskId, currentAssessment, `${currentTask.title}: ${currentTask.description}`);
      this.evidenceService.captureEvidence({
        task_id: taskId,
        evidence_type: EvidenceType.POLICY_DECISION,
        severity: currentEvaluation.decision === 'deny' ? EvidenceSeverity.CRITICAL
          : currentEvaluation.decision === 'require_approval' ? EvidenceSeverity.WARNING : EvidenceSeverity.INFO,
        title: 'Execution admission revalidated after capacity wait',
        summary: currentEvaluation.explanation,
        details: { previousDecision: evaluation.decision, decision: currentEvaluation.decision,
          riskLevel: currentAssessment.risk_level, governanceAction: currentGate.action,
          matchingPolicyIds: currentEvaluation.matchingPolicies.map(policy => policy.id), executorKind },
        source: 'queue-admission',
      });
      if (currentEvaluation.decision === 'deny') {
        throw createError(409, 'Execution denied by current policy after capacity wait', 'EXECUTION_POLICY_DENIED');
      }
      if (currentEvaluation.decision === 'require_approval' && !this.hasApprovedStart(taskId, executorKind)) {
        throw createError(409, 'Execution approval is no longer current; request execution again', 'EXECUTION_APPROVAL_STALE');
      }
      if (executorKind === 'deep-agent') {
        if (!this.deepAgentIssuer) throw new Error('Deep Agent Federation issuer is unavailable');
        parsedTask.metadata.deep_agent_contract = this.deepAgentIssuer.issue(parsedTask, dispatcherId || '');
        this.db.prepare("UPDATE tasks SET metadata = json_remove(COALESCE(metadata, '{}'), '$.deep_agent_contract') WHERE id = ?").run(taskId);
        if (!executor.canExecute(parsedTask)) throw new Error('Executor deep-agent cannot execute this task');
      }
      const workingDirectory = (parsedTask.metadata as Record<string, unknown> | undefined)?.workingDirectory as string | undefined;
      const mode = (parsedTask.metadata?.executionMode as ExecutionMode) || 'standard';
      const fixedSandbox = (parsedTask.metadata.sandbox as { enabled?: unknown } | undefined)?.enabled === true;
      const maxRetries = parsedTask.metadata.project_room != null || fixedSandbox ? 0 : this.executionModePolicy.getConfig(mode).maxRetries;
      const session = await this.startExecutionAttempt(parsedTask, executorKind, mode, 0, maxRetries, workingDirectory, riskAssessmentText);
      const completion = session.closed ? session.result.then(
        // the child's exit is known only once it closed: a timeout or brake resolves the result first (L3 v2 P7: runtime_signal was null on every failed maker)
        async result => { await session.closed; return session.exit ? { ...result, exitCode: session.exit.code, signal: session.exit.signal } : result; },
        async error => { await session.closed; throw error; },
      ) : session.result;
      return { status: 'started', completion };
    } catch (error) {
      runtimeConcurrencySemaphore.release(`execution:${taskId}`);
      // Preserve an explicit operator cancellation/pause observed at admission.
      if (![TaskStatus.CANCELLED, TaskStatus.PAUSED].includes(this.getTask(taskId).status)) {
        this.updateTaskStatus(taskId, TaskStatus.FAILED, {
          failed_at: new Date().toISOString(),
        });
      }
      throw error;
    }
  }

  private assertTaskLoopNotPaused(task: Task, stopOnly = false): void {
    const loopIds = new Set<string>();
    // Resolve server-owned pointers as well: old clients could previously erase
    // the task's editable metadata, but cannot detach its canonical worker.
    const workers = this.db.prepare(`SELECT loop_run_id, status FROM worker_leases
      WHERE json_extract(CASE WHEN json_valid(metadata) THEN metadata ELSE '{}' END, '$.execution_task_id') = ?`)
      .all(task.id) as Array<{ loop_run_id: string; status: string }>;
    for (const worker of workers) {
      if (worker.status === 'cancelled') throw createError(409, 'Worker lease has been stopped', 'LOOP_STOPPED');
      loopIds.add(worker.loop_run_id);
    }
    if (typeof task.metadata.loop_run_id === 'string') loopIds.add(task.metadata.loop_run_id);
    if (typeof task.metadata.lease_id === 'string') {
      const lease = this.db.prepare('SELECT loop_run_id FROM worker_leases WHERE id = ?').get(task.metadata.lease_id) as { loop_run_id: string } | undefined;
      if (lease) loopIds.add(lease.loop_run_id);
    }
    for (const loopId of loopIds) {
      const run = this.db.prepare(`SELECT r.status AS status, r.metadata AS run_metadata, g.metadata AS goal_metadata
        FROM loop_runs r LEFT JOIN goals g ON g.id = r.goal_id WHERE r.id = ?`).get(loopId) as { status: string; run_metadata: string; goal_metadata: string | null } | undefined;
      if (!run) continue;
      if (run.status === 'cancelled') throw createError(409, 'The owning loop has been stopped', 'LOOP_STOPPED');
      if (stopOnly) continue;
      if (JSON.parse(run.run_metadata || '{}').operator_paused !== true
        && JSON.parse(run.goal_metadata || '{}').operator_paused !== true) continue;
      this.persistEvent({ task_id: task.id, event_type: ExecutionEventType.ERROR, level: LogLevel.ERROR,
        message: 'Loop execution is paused by its operator', metadata: { source: 'loop-dispatch-admission', loopRunId: loopId } });
      throw createError(409, 'LOOP_OPERATOR_PAUSED: Resume the operator-paused goal before dispatch', 'LOOP_OPERATOR_PAUSED');
    }
  }

  private assertAssignedAgentAvailable(task: Task): void {
    if (!task.agent_id) return;
    const agent = this.db.prepare('SELECT status, retired_at FROM agents WHERE id = ?').get(task.agent_id) as { status: string; retired_at: string | null } | undefined;
    const reason = !agent
      ? `Assigned agent ${task.agent_id} no longer exists`
      : agent.retired_at
        ? `Assigned agent ${task.agent_id} is retired`
      : !['idle', 'active'].includes(agent.status)
        ? `Assigned agent ${task.agent_id} cannot dispatch while ${agent.status}`
        : !this.runtimeGovernance.isAllowed(task.agent_id)
          ? `Assigned agent ${task.agent_id} is blocked by runtime governance`
          : null;
    if (!reason) return;
    this.persistEvent({ task_id: task.id, event_type: ExecutionEventType.ERROR,
      level: LogLevel.ERROR, message: reason,
      metadata: { source: 'agent-dispatch-admission', agentId: task.agent_id, agentStatus: agent?.status ?? 'missing' } });
    throw createError(409, reason, 'AGENT_UNAVAILABLE');
  }

  private async startExecutionAttempt(
    task: Task,
    executorKind: ExecutorKind,
    mode: ExecutionMode,
    attempt: number,
    maxRetries: number,
    workingDirectory?: string,
    riskAssessmentText?: string,
  ): Promise<ExecutionSession> {
    // Capacity waits and fallback attempts are new admission boundaries: an
    // agent can be paused, retired or quarantined after the initial request.
    this.assertTaskLoopNotPaused(task);
    this.assertAssignedAgentAvailable(task);
    const projectRoom = task.metadata.project_room != null;
    if (projectRoom && (executorKind !== 'codex' || attempt !== 0 ||
        task.metadata.codexSandbox !== 'read-only' || task.metadata.skipPermissions === true ||
        (task.metadata.sandbox as { enabled?: boolean } | undefined)?.enabled === true)) {
      throw createError(409, 'Project Room requires the fixed read-only profile', 'PROJECT_ROOM_RUNTIME_NOT_READ_ONLY');
    }
    const executor = this.executors.get(executorKind);
    if (!executor || !executor.canExecute(task)) {
      throw new Error(`Executor ${executorKind} cannot execute this task`);
    }
    if (!this.circuitBreaker.canExecute(executorKind)) {
      if (projectRoom || executorKind === 'deep-agent' || executorKind === 'djimitsec') throw new Error('Fixed runtime circuit breaker is open; fallback is forbidden');
      const fallback = this.fallbackChain.getNextAvailable(executorKind, mode, this.circuitBreaker);
      if (!fallback || attempt >= maxRetries) throw new Error(`No fallback available for ${executorKind}`);
      return this.startExecutionAttempt(task, fallback, mode, attempt + 1, maxRetries, workingDirectory, riskAssessmentText);
    }
    if (attempt > 0 && !this.fallbackAdmitted(task, executorKind, riskAssessmentText)) {
      throw new Error(`Fallback executor ${executorKind} was not admitted by policy`);
    }
    // every attempt, including fallbacks, passes runtime admission (a fallback chain is not a bypass)
    if (executor instanceof DjimitSecExecutor) await executor.prepare(task);
    const admission = this.admitRuntime(task.id, executorKind);
    if (!admission.allowed) throw new Error(`RUNTIME_NOT_ADMITTED: ${executorKind}: ${admission.reasons[0]}`);

    const sandboxMeta = task.metadata.sandbox;
    const wantsSandbox = sandboxMeta !== null && typeof sandboxMeta === 'object' &&
      !Array.isArray(sandboxMeta) && (sandboxMeta as { enabled?: unknown }).enabled === true;
    if (sandboxMeta !== undefined && (sandboxMeta === null || typeof sandboxMeta !== 'object' ||
        Array.isArray(sandboxMeta) || Object.keys(sandboxMeta).some(key => key !== 'enabled') ||
        typeof (sandboxMeta as { enabled?: unknown }).enabled !== 'boolean')) {
      throw createError(400, 'Docker isolation parameters are owned by the server', 'DOCKER_SANDBOX_PROFILE_REQUIRED');
    }
    if (wantsSandbox && (executorKind === 'deep-agent' || executorKind === 'djimitsec')) {
      throw createError(409, 'Execution sandboxing is controlled by the sovereign runtime', 'DOCKER_SANDBOX_PROFILE_REQUIRED');
    }
    if (wantsSandbox && (workingDirectory || task.metadata.skipPermissions === true ||
        !isPinnedSandboxImage(DEFAULT_SANDBOX_CONFIG.image))) {
      throw createError(409, 'No approved Docker execution profile for this task', 'DOCKER_SANDBOX_PROFILE_REQUIRED');
    }
    const activeExecutor = wantsSandbox ? new DockerSandboxExecutor(executor, {
      ...DEFAULT_SANDBOX_CONFIG,
      networkMode: 'none',
      bindMounts: [],
      allowHostWorkspace: false,
      user: '1000:1000',
    }) : executor;

    try {
      const executionMetadata = task.metadata as Record<string, unknown>;
      if (executionMetadata.model !== undefined && (typeof executionMetadata.model !== 'string' || !executionMetadata.model.trim() || executionMetadata.model.length > 200)) {
        throw new Error('INVALID_EXECUTION_MODEL');
      }
      const reasoningEffort = executionMetadata.reasoningEffort;
      if (reasoningEffort !== undefined && !['low', 'medium', 'high', 'xhigh', 'max'].includes(String(reasoningEffort))) {
        throw new Error('INVALID_REASONING_EFFORT');
      }
      const codexSandbox = executionMetadata.codexSandbox;
      if (codexSandbox !== undefined && !['read-only', 'workspace-write'].includes(String(codexSandbox))) {
        throw new Error('INVALID_CODEX_SANDBOX');
      }
      // Record the actual attempt before any external start, including fallback
      // and sandbox selection. This is provenance, not durable process ownership.
      const admission = { source: 'execution-engine', phase: 'admitted', attempt_id: randomUUID(),
        executorKind: activeExecutor.kind, inProcess: activeExecutor instanceof MockExecutor,
        sandboxed: wantsSandbox };
      this.db.transaction(() => {
        const eventId = this.persistEvent({ task_id: task.id, event_type: ExecutionEventType.LOG,
          level: LogLevel.INFO, message: 'Execution attempt admitted; process start not yet confirmed', metadata: admission });
        this.db.prepare(`UPDATE tasks SET status = 'running', metadata = json_set(COALESCE(metadata, '{}'),
          '$.execution_recovery_attempt', json(?)), updated_at = ? WHERE id = ?`)
          .run(JSON.stringify({ ...admission, event_id: eventId }), new Date().toISOString(), task.id);
      })();
      this.assertTaskLoopNotPaused(task);
      assertSkillAssignmentCurrent(this.db, task);
      this.recordSkillDeliveryReceipt(task, activeExecutor.kind);
      const session = await activeExecutor.start(task, {
        ...(executionMetadata.model ? { model: String(executionMetadata.model) } : {}),
        ...(reasoningEffort ? { reasoningEffort: reasoningEffort as 'low' | 'medium' | 'high' | 'xhigh' | 'max' } : {}),
        ...(codexSandbox ? { codexSandbox: codexSandbox as 'read-only' | 'workspace-write' } : {}),
        ...(workingDirectory ? { workingDirectory } : {}),
        ...(executionMetadata.environment ? { environment: executionMetadata.environment as Record<string, string> } : {}),
        ...(executionMetadata.timeoutMs ? { timeout: Number(executionMetadata.timeoutMs) } : {}),
        ...(projectRoom ? { skipPermissions: false } : resolveExecutorSkipPermissions(executionMetadata.skipPermissions) ? { skipPermissions: true } : {}),
      });
      this.activeSessions.set(task.id, session);
      try {
        this.assertTaskLoopNotPaused(task, true);
      } catch (error) {
        // The start promise may resolve after a concurrent stop. This session
        // belongs to the stopped task and must not proceed or schedule fallback.
        void session.result.catch(() => {});
        await this.cancelTask(task.id);
        throw error;
      }
      const leaseId = task.metadata.lease_id;
      if (typeof leaseId === 'string') {
        const lease = this.db.prepare("SELECT id, runtime FROM worker_leases WHERE id = ? AND json_extract(metadata, '$.execution_task_id') = ?").get(leaseId, task.id) as { id: string; runtime: string } | undefined;
        if (lease) {
          // P0-7: a fallback (circuit open or failed attempt) switches the executor without touching the lease, so learners
          // attributed the run to the requested runtime. Record what actually started; requested_runtime keeps the ask.
          // A switched runtime's model is unknown (the requested model belongs to the requested runtime): null, not a guess.
          const switched = executorKind !== lease.runtime;
          try { this.db.prepare(`UPDATE worker_leases SET metadata = json_set(COALESCE(NULLIF(metadata, ''), '{}'),
            '$.requested_runtime', COALESCE(json_extract(NULLIF(metadata, ''), '$.requested_runtime'), json_extract(NULLIF(metadata, ''), '$.runtime_fallback.from'), ?),
            '$.effective_runtime', ?, '$.effective_model', ?) WHERE id = ?`)
            .run(lease.runtime, executorKind, !switched && typeof executionMetadata.model === 'string' ? executionMetadata.model : null, lease.id); } catch { /* provenance must never fail a started session */ }
          const unregister = RuntimeLeaseRegistry.register(leaseId, async () => {
            if (this.activeSessions.get(task.id) === session) await this.cancelTask(task.id);
          });
          const cleanup = async () => { if (session.closed) await session.closed; unregister(); };
          void session.result.then(cleanup, cleanup);
        }
      }
      this.updateTaskStatus(task.id, TaskStatus.RUNNING, {
        started_at: session.startedAt.toISOString(),
      });
      this.persistEvent({
        task_id: task.id,
        event_type: 'log' as any,
        message: `Execution attempt ${attempt + 1} started with ${executorKind}`,
        level: 'info' as any,
        metadata: { attempt: attempt + 1, executorKind, maxRetries },
      });
      this.processEventStream(session).catch((error) => {
        console.error(`Error processing event stream for task ${task.id}:`, error);
      });
      session.result.then((result) => {
        void this.handleAttemptResult(task, session, result, mode, attempt, maxRetries, workingDirectory, riskAssessmentText);
      }).catch((error: unknown) => {
        void this.handleAttemptFailure(
          task,
          session,
          this.normalizeFailure(error, true, session.executorKind),
          mode,
          attempt,
          maxRetries,
          workingDirectory,
          undefined,
          riskAssessmentText,
        );
      });
      return session;
    } catch (error) {
      this.circuitBreaker.recordFailure(executorKind);
      const failure = this.normalizeFailure(error, false, executorKind);
      const fallback = this.nextRetryExecutor(executorKind, mode, attempt, maxRetries, failure);
      if (!fallback) throw new ExecutionFailureError(failure);
      this.persistFallbackEvent(task.id, executorKind, fallback, attempt + 2, failure);
      return this.startExecutionAttempt(task, fallback, mode, attempt + 1, maxRetries, workingDirectory, riskAssessmentText);
    }
  }

  private async handleAttemptResult(
    task: Task,
    session: ExecutionSession,
    result: ExecutionResult,
    mode: ExecutionMode,
    attempt: number,
    maxRetries: number,
    workingDirectory?: string,
    riskAssessmentText?: string,
  ): Promise<void> {
    if (session.closed) await session.closed;
    if (session.status === 'cancelled' || this.activeSessions.get(task.id) !== session) return;
    try {
      this.assertTaskLoopNotPaused(task, true);
    } catch (error) {
      if ((error as { code?: string }).code !== 'LOOP_STOPPED') throw error;
      await this.cancelTask(task.id);
      return;
    }
    if (result.status === 'completed') {
      this.circuitBreaker.recordSuccess(session.executorKind);
      if (this.trajectoryStore) {
        this.trajectoryStore.recordStep({
          runId: task.id,
          actionType: 'execute',
          capabilityId: task.execution_mode || null,
          runtime: session.executorKind,
          outcome: 'success',
          metadata: { title: task.title, attempt: attempt + 1 },
        });
      }
      this.handleExecutionComplete(task.id, session, result);
      return;
    }
    const failure = result.failure || {
      code: 'EXECUTION_FAILED',
      message: result.error || result.message,
      retryable: false,
      sideEffectsPossible: true,
      failureDomain: session.executorKind,
    };
    if (result.status === 'failed') {
      await this.handleAttemptFailure(task, session, failure, mode, attempt, maxRetries, workingDirectory, result, riskAssessmentText);
      return;
    }
    this.handleExecutionComplete(task.id, session, result);
  }

  private async handleAttemptFailure(
    task: Task,
    session: ExecutionSession,
    failure: ExecutionFailure,
    mode: ExecutionMode,
    attempt: number,
    maxRetries: number,
    workingDirectory?: string,
    failedResult?: ExecutionResult,
    riskAssessmentText?: string,
  ): Promise<void> {
    if (session.closed) await session.closed;
    if (session.status === 'cancelled' || this.activeSessions.get(task.id) !== session) return;
    this.circuitBreaker.recordFailure(session.executorKind);
    const fallback = this.nextRetryExecutor(session.executorKind, mode, attempt, maxRetries, failure);
    if (fallback) {
      this.persistFallbackEvent(task.id, session.executorKind, fallback, attempt + 2, failure);
      try {
        await this.startExecutionAttempt(task, fallback, mode, attempt + 1, maxRetries, workingDirectory, riskAssessmentText);
        return;
      } catch (fallbackError) {
        failure = this.normalizeFailure(fallbackError, false, fallback);
      }
    }
    if (failedResult) this.handleExecutionComplete(task.id, session, failedResult);
    else this.handleExecutionError(task.id, new ExecutionFailureError(failure), session);
  }

  private nextRetryExecutor(
    current: ExecutorKind,
    mode: ExecutionMode,
    attempt: number,
    maxRetries: number,
    failure: ExecutionFailure,
  ): ExecutorKind | null {
    if (current === 'deep-agent') return null;
    if (attempt >= maxRetries || !failure.retryable || failure.sideEffectsPossible) {
      return null;
    }
    return this.fallbackChain.getNextAvailable(current, mode, this.circuitBreaker);
  }

  private normalizeFailure(
    error: unknown,
    sideEffectsPossible: boolean,
    failureDomain: string,
  ): ExecutionFailure {
    if (error instanceof ExecutionFailureError) return error.failure;
    const message = error instanceof Error ? error.message : String(error);
    return {
      code: 'EXECUTOR_ERROR',
      message,
      retryable: !sideEffectsPossible && RETRYABLE_PROVIDER_ERROR.test(message),
      sideEffectsPossible,
      failureDomain,
    };
  }

  /**
   * Runtime admission (execution/runtime-admission.ts). The observed version comes from Djimitflo's own contract probe of
   * the binary, never from the task or the runtime's output. Every decision is recorded on the task. RUNTIME_ADMISSION_MODE
   * =shadow is the operator's rollback: it records the denial and lets the run proceed.
   */
  private admitRuntime(taskId: string, executorKind: ExecutorKind): AdmissionCheck {
    let observed: string | null = null;
    try {
      const row = this.db.prepare("SELECT json_extract(contract_json, '$.version') AS v FROM runtime_contract_probes WHERE runtime = ? AND probed_at >= ?")
        .get(executorKind, ENGINE_BOOT_ISO) as { v: string | null } | undefined;
      observed = row?.v ?? null;
    } catch { /* no probe table: version not observed */ }
    const check = checkAdmission(executorKind, observed);
    const shadow = process.env.RUNTIME_ADMISSION_MODE === 'shadow';
    this.persistEvent({
      task_id: taskId,
      event_type: check.allowed ? ExecutionEventType.LOG : ExecutionEventType.ERROR,
      message: `runtime admission ${check.allowed ? 'passed' : shadow ? 'failed (shadow, not enforced)' : 'denied'}: ${executorKind} ${check.decision}${check.reasons[0] ? ` — ${check.reasons[0]}` : ''}`,
      level: check.allowed ? LogLevel.INFO : shadow ? LogLevel.WARNING : LogLevel.ERROR,
      metadata: { source: 'runtime-admission', runtime: executorKind, observed_version: observed, ...check },
    });
    // §16 step 8 (shadow, POLICY_VIOLATION_LOG): a refused admission is a violation whether or not RUNTIME_ADMISSION_MODE enforces it
    if (!check.allowed) recordPolicyViolation(this.db, { kind: 'runtime_admission', actor: `runtime:${executorKind}`, severity: 'high', dedupe_key: `${taskId}:${executorKind}`,
      task_id: taskId, evidence_ref: check.ref ? `runtime_admission:${check.ref}` : `runtime_admission:${executorKind}`,
      description: `runtime ${executorKind} ${check.decision}${shadow ? ' (admission shadow, not enforced)' : ''}: ${check.reasons[0] ?? ''}` });
    return shadow ? { ...check, allowed: true } : check;
  }

  private fallbackAdmitted(task: Task, executorKind: ExecutorKind, riskAssessmentText?: string): boolean {
    const assessment = this.riskClassifier.assessTask(task, executorKind, process.cwd(), riskAssessmentText);
    const evaluation = this.policyDecisionService.evaluate(assessment);
    this.persistRiskAssessment(task.id, assessment, `${task.title}: ${task.description}`);
    if (evaluation.decision === 'deny') return false;
    return evaluation.decision !== 'require_approval' || this.hasApprovedStart(task.id, executorKind);
  }

  private persistFallbackEvent(taskId: string, from: ExecutorKind, to: ExecutorKind, attempt: number, failure: ExecutionFailure): void {
    this.persistEvent({
      task_id: taskId,
      event_type: 'log' as any,
      message: `Retrying with fallback executor ${to}`,
      level: 'warning' as any,
      metadata: {
        attempt,
        from,
        to,
        reason: failure.message,
        failureCode: failure.code,
        failureDomain: failure.failureDomain,
        retryable: failure.retryable,
        sideEffectsPossible: failure.sideEffectsPossible,
      },
    });
  }

  async handleApprovalDecision(approvalId: string, approved: boolean, decidedBy?: string, reason?: string): Promise<ExecuteTaskResult | null> {
    if (approved) {
      const refused = this.refuseEndedWorker(approvalId);
      if (refused) return refused;
    }
    const approval = this.approvalService.decideApproval(approvalId, approved, decidedBy || 'system', reason);
    if (approval.metadata?.manual_action === true) {
      this.evidenceService.captureEvidence({
        task_id: approval.task_id, approval_id: approvalId,
        evidence_type: EvidenceType.APPROVAL_DECISION,
        severity: approved ? EvidenceSeverity.INFO : EvidenceSeverity.WARNING,
        title: approved ? 'Action approved' : 'Action denied',
        summary: reason || 'Manual action reviewed; execution is not implied.', source: 'approval',
      });
      return null;
    }
    if (!approved) {
      if (approval.metadata?.dennis_action === 'materialize_dry_run') {
        new DennisAgentService(this.db).finalizeDeniedDryRun(approvalId, decidedBy);
      }
      this.evidenceService.captureEvidence({
        task_id: approval.task_id,
        approval_id: approvalId,
        evidence_type: EvidenceType.APPROVAL_DECISION,
        severity: EvidenceSeverity.WARNING,
        title: 'Approval denied',
        summary: reason || 'Approval denied',
        source: 'approval',
      });
      this.updateTaskStatus(approval.task_id, TaskStatus.CANCELLED);
      this.persistEvent({
        task_id: approval.task_id,
        event_type: ExecutionEventType.APPROVAL_DENIED,
        message: reason || 'Approval denied',
        level: LogLevel.WARNING,
        approval_id: approvalId,
      });
      return { status: 'denied', reason: reason || 'Approval denied' };
    }

    if (approval.metadata?.dennis_action === 'materialize_dry_run') {
      new DennisAgentService(this.db).materializeApprovedDryRun(approvalId, decidedBy);
      return null;
    }

    this.evidenceService.captureEvidence({
      task_id: approval.task_id,
      approval_id: approvalId,
      evidence_type: EvidenceType.APPROVAL_DECISION,
      severity: EvidenceSeverity.INFO,
      title: 'Approval granted',
      summary: 'Approval granted. Resuming execution.',
      source: 'approval',
    });
    this.persistEvent({
      task_id: approval.task_id,
      event_type: ExecutionEventType.APPROVAL_GRANTED,
      message: 'Approval granted. Resuming execution.',
      level: LogLevel.INFO,
      approval_id: approvalId,
    });
    this.wsService.broadcastTaskEventById(approval.task_id, {
      type: WebSocketEventType.EXECUTION_RESUMED_AFTER_APPROVAL,
      payload: { approval },
      timestamp: new Date().toISOString(),
    });
    this.auditService.record({
      event_type: AuditEventType.EXECUTION_RESUMED,
      action: 'execution_resumed_after_approval',
      resource_type: 'task',
      resource_id: approval.task_id,
      task_id: approval.task_id,
      risk_level: approval.risk_level,
      metadata: { approvalId },
    });
    const executorKind = (approval.metadata?.executorKind as ExecutorKind | undefined) || 'opencode';
    return this.executeTask(approval.task_id, executorKind, decidedBy);
  }
  
  /**
   * M0-F: an approval is evidence for live work, not authority to run a worker whose lease already ended or whose loop run
   * is terminal (prod lease ac827d48: superseded 05:48Z, approved 06:44Z, its task completed 06:50Z with nobody reading it).
   * The approval is expired (never recorded as approved, so it cannot be inherited), the task cancelled with the reason.
   */
  private refuseEndedWorker(approvalId: string): ExecuteTaskResult | null {
    const pending = this.approvalService.getApproval(approvalId);
    if (!pending || pending.status !== 'pending' || pending.metadata?.manual_action === true) return null;
    const ended = this.approvalService.endedWorker(approvalId);
    if (!ended || !this.approvalService.expireForEndedWorker(approvalId, LEASE_NOT_ACTIVE_AT_APPROVAL)) return null;
    const taskId = pending.task_id;
    const evidence = { reason: LEASE_NOT_ACTIVE_AT_APPROVAL, lease_id: ended.lease_id, lease_status: ended.lease_status, loop_run_id: ended.loop_run_id, run_status: ended.run_status };
    this.db.prepare("UPDATE tasks SET metadata = json_set(CASE WHEN json_valid(metadata) THEN metadata ELSE '{}' END, '$.cancellation_reason', ?) WHERE id = ?")
      .run(LEASE_NOT_ACTIVE_AT_APPROVAL, taskId);
    if (!['cancelled', 'completed', 'failed'].includes(this.getTask(taskId).status)) this.updateTaskStatus(taskId, TaskStatus.CANCELLED);
    this.persistEvent({
      task_id: taskId,
      event_type: ExecutionEventType.TASK_CANCELLED,
      message: `Not executed: worker lease ${ended.lease_id} is ${ended.lease_status}, loop run ${ended.loop_run_id} is ${ended.run_status ?? 'unknown'}`,
      level: LogLevel.WARNING,
      approval_id: approvalId,
      metadata: evidence,
    });
    this.auditService.record({
      event_type: AuditEventType.EXECUTION_DENIED,
      action: 'execution_refused_worker_ended',
      resource_type: 'task',
      resource_id: taskId,
      task_id: taskId,
      risk_level: pending.risk_level,
      metadata: { approvalId, ...evidence },
    });
    return { status: 'denied', reason: LEASE_NOT_ACTIVE_AT_APPROVAL };
  }

  /**
   * Cancel a running task
   */
  async cancelTask(taskId: string): Promise<void> {
    const session = this.activeSessions.get(taskId);
    if (!session) {
      throw new Error('Task is not running');
    }
    
    session.status = 'cancelled';
    try { await session.cancel(); }
    catch (error) {
      if (session.executorKind === 'djimitsec') {
        if (session.closed) await session.closed;
        this.db.prepare(`UPDATE tasks SET status='paused', metadata=json_set(COALESCE(metadata,'{}'), '$.execution_recovery_hold', json('true'), '$.execution_recovery_outcome', 'djimitsec_cancellation_unconfirmed'), updated_at=? WHERE id=?`).run(new Date().toISOString(), taskId);
        this.persistEvent({ task_id: taskId, event_type: ExecutionEventType.TASK_PAUSED, level: LogLevel.WARNING, message: 'Scanner cancellation unconfirmed; reconcile the existing remote identity', metadata: { automaticReplay: false, externalProcessTerminationConfirmed: false } });
        this.activeSessions.delete(taskId);
        runtimeConcurrencySemaphore.release(`execution:${taskId}`);
        this.diffContexts.delete(taskId);
      }
      throw error;
    }
    if (session.closed) await session.closed;
    if (this.activeSessions.get(taskId) !== session) return;
    this.activeSessions.delete(taskId);
    runtimeConcurrencySemaphore.release(`execution:${taskId}`);
    this.diffContexts.delete(taskId);
    
    // Update task status
    this.updateTaskStatus(taskId, TaskStatus.CANCELLED);
    
    // Broadcast cancellation event
    this.wsService.broadcastTaskEvent(this.getTask(taskId), {
      type: WebSocketEventType.TASK_CANCELLED,
      payload: { task: this.getTask(taskId) },
      timestamp: new Date().toISOString(),
    });
  }
  
  /**
   * Get active session for a task
   */
  getSession(taskId: string): ExecutionSession | undefined {
    return this.activeSessions.get(taskId);
  }
  
  /**
   * Check if task is running
   */
  isTaskRunning(taskId: string): boolean {
    return this.activeSessions.has(taskId);
  }
  
  /**
   * Process event stream from execution session
   */
  private async processEventStream(session: ExecutionSession): Promise<void> {
    const streamTimeoutMs = Number(process.env.EXECUTION_EVENT_STREAM_TIMEOUT_MS || "300000");
    try {
      const streamDeadline = Date.now() + streamTimeoutMs;
      for await (const event of session.events) {
        if (Date.now() > streamDeadline) {
          const truncatedEvent: ExecutionEventCreateInput = {
            task_id: session.taskId,
            event_type: ExecutionEventType.STREAM_TRUNCATED,
            message: `Execution event stream truncated after ${streamTimeoutMs}ms`,
            level: LogLevel.WARNING,
            metadata: { stream_timeout_ms: streamTimeoutMs, executor_kind: session.executorKind },
          };
          const truncatedEventId = this.persistEvent(truncatedEvent);
          this.broadcastExecutionEvent(session.taskId, truncatedEventId, truncatedEvent);
          break;
        }
        // Persist event to database
        const eventId = this.persistEvent(event);
        
        // Broadcast via WebSocket
        this.broadcastExecutionEvent(session.taskId, eventId, event);
      }
    } catch (error) {
      console.error(`Error in event stream for task ${session.taskId}:`, error);
      throw error;
    }
  }
  
  /**
   * Persist execution event to database
   */
  private persistEvent(event: ExecutionEventCreateInput): string {
    const id = randomUUID();
    const now = new Date().toISOString();
    
    this.db.prepare(`
      INSERT INTO execution_events (
        id, task_id, event_type, timestamp, message, level,
        tool_name, tool_input, tool_output, tool_error,
        approval_id, artifact_id, metadata, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      id,
      event.task_id,
      event.event_type,
      now, // Use current timestamp
      event.message,
      event.level || 'info',
      event.tool_name || null,
      event.tool_input ? JSON.stringify(event.tool_input) : null,
      event.tool_output ? JSON.stringify(event.tool_output) : null,
      event.tool_error || null,
      event.approval_id || null,
      event.artifact_id || null,
      JSON.stringify(event.metadata || {}),
      now,
      now
    );
    
    return id;
  }
  
  /**
   * Broadcast execution event via WebSocket
   */
  private broadcastExecutionEvent(
    taskId: string,
    eventId: string,
    event: ExecutionEventCreateInput
  ): void {
    // The input deliberately has no timestamp. Use the persisted event's
    // canonical times so WebSocket and REST consumers receive the same record.
    const timestamps = this.db.prepare(`
      SELECT timestamp, created_at, updated_at FROM execution_events WHERE id = ? AND task_id = ?
    `).get(eventId, taskId) as { timestamp: string; created_at: string; updated_at: string };
    this.wsService.broadcastTaskEventById(taskId, {
      type: WebSocketEventType.EXECUTION_EVENT,
      payload: {
        event: {
          id: eventId,
          ...event,
          ...timestamps,
        },
      },
      timestamp: new Date().toISOString(),
    });
  }
  
  /**
   * Handle execution completion
   */
  private handleExecutionComplete(
    taskId: string,
    session: ExecutionSession,
    result: any
  ): void {
    if (this.activeSessions.get(taskId) !== session) return;
    this.activeSessions.delete(taskId);
    runtimeConcurrencySemaphore.release(`execution:${taskId}`);
    // The stored result is what an approval-resumed worker reads back (executeViaEngine), so it carries the child's exit as
    // the live completion does; it lacked it, and exit_observed was false on 169/169 failures (C-reliability 30-10 §1c).
    const stored = session.exit ? { ...result, exitCode: session.exit.code, signal: session.exit.signal } : result;
    this.db.prepare("UPDATE tasks SET metadata = json_set(COALESCE(metadata, '{}'), '$.executionResult', json(?)) WHERE id = ?")
      .run(JSON.stringify(stored), taskId);

    // Capture repository changes before any terminal status or assurance hold.
    this.capturePostExecutionDiff(taskId);

    if (session.executorKind === 'deep-agent' && result.status === 'completed') {
      this.db.prepare(`
        UPDATE tasks SET metadata = json_set(
          COALESCE(metadata, '{}'),
          '$.deep_agent_assurance_hold', json('true'),
          '$.deep_agent_assurance_reason', 'EVE_V_ADAPTER_REQUIRED'
        ) WHERE id = ?
      `).run(taskId);
      this.updateTaskStatus(taskId, TaskStatus.AWAITING_APPROVAL);
      this.evidenceService.captureEvidence({
        task_id: taskId,
        evidence_type: EvidenceType.POLICY_DECISION,
        severity: EvidenceSeverity.WARNING,
        title: 'Deep Agent completion held for independent assurance',
        summary: 'Executor success is not promotion authority; the authenticated EVE-V adapter is not installed.',
        details: { executorKind: session.executorKind },
        source: 'system',
      });
      this.persistEvent({
        task_id: taskId,
        event_type: ExecutionEventType.LOG,
        message: 'Deep Agent execution completed but authoritative task completion is on HOLD.',
        level: LogLevel.WARNING,
        metadata: { executor: session.executorKind, reason: 'EVE_V_ADAPTER_REQUIRED' },
      });
      return;
    }
    
    const completedAt = new Date().toISOString();
    const executionTimeMs = Date.now() - session.startedAt.getTime();
    
    if (result.status === 'completed') {
      this.updateTaskStatus(taskId, TaskStatus.COMPLETED, {
        completed_at: completedAt,
        execution_time_ms: executionTimeMs,
        token_usage: result.metrics?.tokenUsage || null,
      });

      this.evidenceService.captureEvidence({
        task_id: taskId,
        evidence_type: EvidenceType.EXECUTION_SUMMARY,
        severity: EvidenceSeverity.INFO,
        title: 'Task completed successfully',
        summary: `Completed in ${executionTimeMs}ms${result.metrics?.tokenUsage ? `, ${result.metrics.tokenUsage} tokens` : ''}.`,
        details: { durationMs: executionTimeMs, tokenUsage: result.metrics?.tokenUsage },
        source: 'executor',
      });
      
      this.wsService.broadcastTaskEvent(this.getTask(taskId), {
        type: WebSocketEventType.TASK_COMPLETED,
        payload: { task: this.getTask(taskId) },
        timestamp: new Date().toISOString(),
      });

      // Trigger memory sync (OKF + UAMS + Qdrant) after successful completion
      if (this.memorySyncService) {
        this.memorySyncService.onTaskCompleted(taskId).catch((err: any) => {
          console.warn(`Memory sync failed for task ${taskId}:`, err?.message || err);
        });
      }
      // Trigger reasoning bank (OKF memory + Qdrant reasoning collection)
      if (this.reasoningBankService) {
        this.reasoningBankService.recordReasoning(taskId).catch((err: any) => {
          console.warn(`Reasoning bank failed for task ${taskId}:`, err?.message || err);
        });
      }
      this.recordSkillOutcome(taskId, session, true, executionTimeMs, reportedTokens(result.metrics?.tokenUsage));
    } else if (result.status === 'failed') {
      this.updateTaskStatus(taskId, TaskStatus.FAILED, {
        failed_at: completedAt,
        execution_time_ms: executionTimeMs,
      });

      this.evidenceService.captureEvidence({
        task_id: taskId,
        evidence_type: EvidenceType.ERROR,
        severity: EvidenceSeverity.ERROR,
        title: 'Task execution failed',
        summary: `Failed after ${executionTimeMs}ms.`,
        details: { durationMs: executionTimeMs },
        source: 'executor',
      });

      this.wsService.broadcastTaskEvent(this.getTask(taskId), {
        type: WebSocketEventType.TASK_FAILED,
        payload: { task: this.getTask(taskId) },
        timestamp: new Date().toISOString(),
      });
      this.recordSkillOutcome(taskId, session, false, executionTimeMs, reportedTokens(result.metrics?.tokenUsage));
    }

    // Meta-orchestration: record outcome for learning
    if (this.metaOrchestration) {
      const task = this.getTask(taskId);
      this.metaOrchestration.recordOutcome({
        taskId,
        taskType: task?.execution_mode || 'coding',
        title: task?.title || '',
        description: task?.description || '',
        provider: 'litellm',
        model: session.executorKind || 'mock',
        runtime: session.executorKind || 'mock',
        success: result.status === 'completed',
        durationMs: executionTimeMs,
        costDollars: result.metrics?.costDollars || 0,
        tags: task?.tags || [],
        metadata: { riskLevel: task?.risk_level },
      });
    }
  }
  
  /**
   * Handle execution error
   */
  private handleExecutionError(taskId: string, error: Error, session?: ExecutionSession): void {
    if (session && this.activeSessions.get(taskId) !== session) return;
    this.activeSessions.delete(taskId);
    runtimeConcurrencySemaphore.release(`execution:${taskId}`);

    // Capture post-execution diff even on error (changes may have been made)
    this.capturePostExecutionDiff(taskId);

    this.updateTaskStatus(taskId, TaskStatus.FAILED, {
      failed_at: new Date().toISOString(),
    });
    
    // Persist error event
    this.persistEvent({
      task_id: taskId,
      event_type: 'error' as any,
      message: `Execution error: ${error.message}`,
      level: 'error' as any,
      metadata: { error: error.stack },
    });
    
    this.wsService.broadcastTaskEvent(this.getTask(taskId), {
      type: WebSocketEventType.TASK_FAILED,
      payload: { task: this.getTask(taskId) },
      timestamp: new Date().toISOString(),
    });

    const task = this.getTask(taskId);
    const startedAt = task.started_at ? new Date(task.started_at).getTime() : Date.now();
    this.recordSkillOutcome(taskId, session, false, Math.max(0, Date.now() - startedAt), reportedTokens(task.token_usage));
  }
  
  /**
   * Check if a task is compliant with its execution mode policy.
   */
  checkTaskCompliance(taskId: string): {
    compliant: boolean;
    missingEvidence: string[];
    missingGates: string[];
    reasons: string[];
  } {
    const task = this.getTask(taskId);
    if (!task) {
      return { compliant: false, missingEvidence: [], missingGates: [], reasons: ['Task not found'] };
    }

    const metadata = (task.metadata || {}) as Record<string, unknown>;
    const mode = (metadata.executionMode as any) || 'standard';

    // Collect actual evidence from database
    const evidenceRows = this.db.prepare(
      'SELECT evidence_type FROM execution_evidence WHERE task_id = ?'
    ).all(taskId) as Array<{ evidence_type: string }>;
    const evidence = evidenceRows.map((e) => e.evidence_type);

    // Check which gates passed
    const approvalRows = this.db.prepare(
      'SELECT status FROM approvals WHERE task_id = ? AND status = ?'
    ).all(taskId, 'approved') as Array<{ status: string }>;
    const hasHumanApproval = approvalRows.length > 0;

    // Check security gate (CodeGuardian scan present)
    const hasSecurityScan = evidence.includes('repository_scan');
    const hasTaskReview = evidence.includes('diff_summary');
    const hasComplianceGate = evidence.includes('approval_decision');

    const gatesPassed: string[] = [];
    if (hasTaskReview) gatesPassed.push('task_review');
    if (hasSecurityScan) gatesPassed.push('security_gate');
    if (hasComplianceGate) gatesPassed.push('compliance_gate');

    const sandboxUsed = (metadata.sandbox as Record<string, unknown>)?.enabled === true;

    const result = this.executionModePolicy.shouldBlockMerge(
      mode as any,
      evidence as any[],
      gatesPassed,
      hasHumanApproval,
      sandboxUsed,
    );

    return {
      compliant: !result.blocked,
      missingEvidence: result.reasons.filter((r: string) => r.includes('evidence')),
      missingGates: result.reasons.filter((r: string) => r.includes('gate')),
      reasons: result.reasons,
    };
  }

  /**
   * Update task status in database
   */
  private updateTaskStatus(
    taskId: string,
    status: TaskStatus,
    additionalFields?: Record<string, any>
  ): void {
    const updates: Record<string, any> = {
      status,
      updated_at: new Date().toISOString(),
      ...additionalFields,
    };
    
    const setClauses = Object.keys(updates).map(key => `${key} = ?`).join(', ');
    const values = Object.values(updates);
    
    const task = this.db.transaction(() => {
      const previous = this.getTask(taskId);
      this.db.prepare(`UPDATE tasks SET ${setClauses} WHERE id = ?`).run(...values, taskId);
      const current = this.getTask(taskId);
      if (previous.status !== current.status && (current.status === TaskStatus.COMPLETED || current.status === TaskStatus.FAILED)) {
        const completed = current.status === TaskStatus.COMPLETED;
        this.auditService.record({
          event_type: completed ? AuditEventType.TASK_EXECUTED : AuditEventType.EXECUTION_FAILED,
          action: completed ? 'execution_completed' : 'execution_failed',
          user_id: 'system', // Engine transition, not an inferred human approval.
          agent_id: current.agent_id || undefined,
          task_id: taskId,
          resource_type: 'task',
          resource_id: taskId,
          risk_level: current.risk_level,
          before: { status: previous.status, completed_at: previous.completed_at, failed_at: previous.failed_at },
          after: { status: current.status, completed_at: current.completed_at, failed_at: current.failed_at },
          metadata: { source: 'execution-engine', execution_time_ms: current.execution_time_ms },
        });
      }
      return current;
    })();
    
    this.wsService.broadcastTaskEvent(task, {
      type: WebSocketEventType.TASK_UPDATED,
      payload: { task },
      timestamp: new Date().toISOString(),
    });
  }
  
  /**
   * Get task from database
   */
  private getTask(taskId: string): Task {
    const task = this.db.prepare('SELECT * FROM tasks WHERE id = ?').get(taskId) as any;
    return {
      ...task,
      tags: JSON.parse(task.tags || '[]'),
      metadata: JSON.parse(task.metadata || '{}'),
    };
  }

  /**
   * The task's own independent verification: its `test_result` evidence (the verification evidence the execution-mode
   * policy requires). 'failed' when any is error/critical, 'passed' when there is at least one and all are info, else
   * null (none recorded, or only warnings) — unknown is not PASS and not FAIL. Process exit is never verification.
   */
  private taskVerification(taskId: string): 'passed' | 'failed' | null {
    const severities = (this.db.prepare(
      "SELECT severity FROM execution_evidence WHERE task_id = ? AND evidence_type = 'test_result'",
    ).all(taskId) as Array<{ severity: string }>).map((row) => row.severity);
    if (severities.some((s) => s === EvidenceSeverity.ERROR || s === EvidenceSeverity.CRITICAL)) return 'failed';
    if (severities.length && severities.every((s) => s === EvidenceSeverity.INFO)) return 'passed';
    return null;
  }

  /**
   * The model that ran, never the runtime: a bound lease's effective_model when the engine recorded one (null there = a
   * fallback runtime whose model is unknown, P0-7), else the task's requested metadata.model, else null.
   */
  private effectiveModel(task: Task): string | null {
    const leaseId = task.metadata?.lease_id;
    if (typeof leaseId === 'string') {
      try {
        const lease = this.db.prepare(`SELECT json_type(metadata, '$.effective_model') AS kind, json_extract(metadata, '$.effective_model') AS model
          FROM worker_leases WHERE id = ? AND json_valid(metadata) = 1 AND json_extract(metadata, '$.execution_task_id') = ?`)
          .get(leaseId, task.id) as { kind: string | null; model: unknown } | undefined;
        if (lease?.kind) return typeof lease.model === 'string' && lease.model.trim() ? lease.model : null;
      } catch { /* no lease table: fall back to the task's own metadata */ }
    }
    const model = task.metadata?.model;
    return typeof model === 'string' && model.trim() ? model.trim() : null;
  }

  private skillLoaderForTask(task: Task): SkillLoaderService {
    return (task.metadata?.skill_execution || task.metadata?.skill_evaluation_package_hash) && typeof task.metadata.skillId === 'string'
      ? new SkillLoaderService(this.db, this.skillsDirectory, undefined, task.metadata.skillId) : this.skillLoader;
  }

  /**
   * A skill outcome is a verification verdict, not a process exit. A completed process counts as success only with a
   * passed independent verification (taskVerification); without one it is `outcome_class:completed_unverified`, which
   * skill fitness leaves out. Runtime and executable identity are stored explicitly as well as in evidence refs;
   * `model` is the model or null; unknown token usage stays null. The loop daemon's outcomes are a separate path.
   */
  private recordSkillOutcome(
    taskId: string,
    session: ExecutionSession | undefined,
    processCompleted: boolean,
    durationMs: number,
    tokensUsed: number | null,
  ): void {
    const task = this.getTask(taskId);
    // Workflow success is not independent evidence that each component improved the result.
    if (task.metadata?.skill_execution && !task.metadata.skillId) return;
    const recorded = this.db.prepare(`SELECT details FROM execution_evidence WHERE task_id = ? AND source = 'system'
      AND json_extract(metadata, '$.reason') = 'skill_delivery_receipt' ORDER BY captured_at DESC, rowid DESC LIMIT 1`)
      .get(taskId) as { details: string } | undefined;
    let receipt: Record<string, unknown> | null = null;
    try { receipt = recorded ? JSON.parse(recorded.details) : null; } catch { /* legacy malformed evidence stays unpinned */ }
    const explicitSkillId = typeof task.metadata?.skillId === 'string'
      ? task.metadata.skillId.trim()
      : '';
    // Attribute the bytes handed to the runtime, not a package reloaded after execution.
    const pinned = receipt && typeof receipt.skill_id === 'string' && typeof receipt.skill_version === 'string'
      && typeof receipt.skill_content_hash === 'string' && /^[a-f0-9]{64}$/.test(receipt.skill_content_hash)
      && (!explicitSkillId || receipt.skill_id === explicitSkillId)
      && receipt.executor_kind === session?.executorKind
      ? { id: receipt.skill_id, version: receipt.skill_version, contentHash: receipt.skill_content_hash } : null;
    const loader = pinned ? null : this.skillLoaderForTask(task);
    let skill: Pick<SkillDefinition, 'id' | 'version' | 'contentHash'> | null = pinned
      ?? (explicitSkillId ? loader!.getSkill(explicitSkillId) : null);

    if (!pinned && !explicitSkillId && task.agent_id) {
      const assigned = loader!.getAgentSkills(task.agent_id);
      if (assigned.length === 1) skill = assigned[0];
      if (assigned.length > 1) {
        this.evidenceService.captureEvidence({
          task_id: taskId,
          evidence_type: EvidenceType.EXECUTION_SUMMARY,
          severity: EvidenceSeverity.WARNING,
          title: 'Skill outcome attribution skipped',
          summary: 'Multiple skills are assigned to the agent; set task metadata.skillId to attribute this outcome.',
          details: {
            assignedSkillIds: assigned.map((candidate) => candidate.id),
            processCompleted,
            tokensUsed,
            durationMs,
          },
          source: 'system',
          metadata: { reason: 'ambiguous_skill_attribution' },
        });
      }
    }
    if (!skill) return;

    const evidenceRefs = (this.db.prepare(
      'SELECT id FROM execution_evidence WHERE task_id = ? ORDER BY captured_at ASC',
    ).all(taskId) as Array<{ id: string }>).map((row) => row.id);

    const executablePackage = Boolean(task.metadata?.skill_execution || task.metadata?.skill_evaluation_package_hash);
    const verification = processCompleted && !executablePackage ? this.taskVerification(taskId) : null;
    const outcomeClass = !processCompleted ? null
      : verification === 'passed' ? null
        : verification === 'failed' ? 'outcome_class:regressed' : COMPLETED_UNVERIFIED_REF;
    const model = this.effectiveModel(task);
    const delivery = this.skillDeliveryRefs(taskId, skill);
    this.skillEvolution.recordOutcome(skill.id, {
      taskId,
      agentId: task.agent_id || undefined,
      skillVersion: skill.version,
      skillContentHash: skill.contentHash,
      ...(session?.executorKind ? { runtime: session.executorKind } : {}),
      ...(pinned && typeof receipt?.capability_id === 'string' ? { capabilityId: receipt.capability_id } : {}),
      ...(pinned && typeof receipt?.skill_package_hash === 'string' ? { artifactDigest: receipt.skill_package_hash } : {}),
      ...(model ? { model } : {}),
      success: verification === 'passed',
      tokensUsed,
      durationMs,
      domain: task.execution_mode || 'coding',
      evidenceRefs: [
        ...evidenceRefs,
        ...(session?.executorKind ? [`runtime:${session.executorKind}`] : []),
        ...(verification ? [`verification:test_result:${verification}`] : []),
        ...(outcomeClass ? [outcomeClass] : []),
        ...delivery,
      ],
    });
    const packageRef = delivery.find((ref) => ref.startsWith('skill_package_sha256:'));
    if (processCompleted && executablePackage && packageRef) {
      this.skillEvolution.settleTaskVerification(taskId, skill.id, skill.contentHash, packageRef.slice('skill_package_sha256:'.length));
    }
  }

  /**
   * INT-004: an assigned skill is not a delivered one. Just before the runtime starts, record what the engine can prove it
   * handed over: 'delivered' only when the admitted skill's instructions appear verbatim in the assignment text passed to
   * executor.start (path + sha256 of that text), else 'assigned'. Receipt only — the task the runtime receives is not
   * touched here (running experiments depend on identical prompts). Explicit skill-first tasks were rendered before
   * persistence; legacy assigned skills still require observed instruction delivery rather than registry presence.
   */
  private recordSkillDeliveryReceipt(task: Task, executorKind: string): void {
    if (task.metadata?.skill_execution && !task.metadata.skillId) return;
    const loader = this.skillLoaderForTask(task);
    const skillId = typeof task.metadata?.skillId === 'string' ? task.metadata.skillId.trim() : '';
    const assigned = !skillId && task.agent_id ? loader.getAgentSkills(task.agent_id) : [];
    const skill = skillId ? loader.getSkill(skillId) : assigned.length === 1 ? assigned[0] : null;
    if (!skill) return;
    const sha256 = (text: string) => createHash('sha256').update(text).digest('hex');
    const assignment = task.description ?? '';
    const delivered = skill.instructions.length > 0 && assignment.includes(skill.instructions);
    const pkg = task.metadata?.skill_execution || task.metadata?.skill_evaluation_package_hash
      ? new ExecutableSkills(this.db, this.skillsDirectory).load(skill.id) : null;
    if (pkg && (!assignment.includes(JSON.stringify(pkg.payload))
      || (task.metadata.skill_evaluation_package_hash && task.metadata.skill_evaluation_package_hash !== pkg.contentHash))) {
      throw new Error('SKILL_EVALUATION_PACKAGE_MISMATCH');
    }
    const packageHash = pkg?.contentHash ?? null;
    const selections = Array.isArray(task.metadata?.skill_package_receipts) ? task.metadata.skill_package_receipts as Array<Record<string, unknown>> : [];
    const selected = selections.find((item) => item.content_hash === packageHash && typeof item.capability_id === 'string');
    this.evidenceService.captureEvidence({
      task_id: task.id,
      evidence_type: EvidenceType.EXECUTION_SUMMARY,
      severity: EvidenceSeverity.INFO,
      title: 'Skill delivery receipt',
      summary: delivered
        ? `Skill ${skill.id} instructions are in the assignment handed to ${executorKind}.`
        : `Skill ${skill.id} is assigned; its instructions are not in the assignment handed to ${executorKind}.`,
      details: {
        skill_id: skill.id,
        skill_version: skill.version,
        skill_content_hash: skill.contentHash,
        skill_package_hash: packageHash,
        capability_id: selected?.capability_id ?? null,
        executor_kind: executorKind,
        delivery_state: delivered ? 'delivered' : 'assigned',
        delivery_path: delivered ? 'task.description' : null,
        delivered_sha256: delivered ? sha256(skill.instructions) : null,
        assignment_sha256: sha256(assignment),
      },
      source: 'system',
      metadata: { reason: 'skill_delivery_receipt' },
    });
  }

  /** Outcome refs: 'delivered' needs this task's latest receipt for the same skill content; anything else is unverified. */
  private skillDeliveryRefs(taskId: string, skill: Pick<SkillDefinition, 'id' | 'contentHash'>): string[] {
    const row = this.db.prepare(`SELECT details FROM execution_evidence WHERE task_id = ?
      AND json_extract(metadata, '$.reason') = 'skill_delivery_receipt' ORDER BY captured_at DESC, rowid DESC LIMIT 1`)
      .get(taskId) as { details: string | null } | undefined;
    let receipt: Record<string, unknown> | null = null;
    try { receipt = row?.details ? JSON.parse(row.details) : null; } catch { receipt = null; }
    if (!receipt || receipt.skill_id !== skill.id || receipt.skill_content_hash !== skill.contentHash) {
      return ['skill_delivery:unknown', 'skill_attribution:unverified'];
    }
    if (receipt.delivery_state === 'delivered' && typeof receipt.delivered_sha256 === 'string') {
      return ['skill_delivery:delivered', `skill_delivery_path:${String(receipt.delivery_path)}`, `skill_delivery_sha256:${receipt.delivered_sha256}`,
        ...(typeof receipt.skill_package_hash === 'string' ? [`skill_package_sha256:${receipt.skill_package_hash}`] : [])];
    }
    return ['skill_delivery:assigned', 'skill_attribution:unverified'];
  }

  private blockInvalidSkillAttribution(task: Task): string | null {
    if (task.metadata?.skill_evaluation_package_hash) {
      if (skillFirstMode() !== 'on' || typeof task.metadata.skillId !== 'string') throw new Error('SKILL_EVALUATION_DISABLED');
      const pkg = new ExecutableSkills(this.db, this.skillsDirectory).load(task.metadata.skillId);
      if (pkg.contentHash !== task.metadata.skill_evaluation_package_hash || !task.description.includes(JSON.stringify(pkg.payload))
        || !task.description.includes(pkg.skill.instructions)) throw new Error('SKILL_EVALUATION_PACKAGE_MISMATCH');
    }
    if (task.metadata?.skill_execution) {
      const ids = assertSkillAssignmentCurrent(this.db, task);
      if (task.agent_id) for (const id of ids) {
        const selected = new SkillLoaderService(this.db, this.skillsDirectory, undefined, id);
        if (!selected.getAgentSkills(task.agent_id).some((skill) => skill.id === id)) {
          return this.blockSkillAttribution(task, `Selected skill is not assigned to agent ${task.agent_id}: ${id}.`, ids, 'unassigned_skill_attribution');
        }
      }
      if (!task.metadata.skillId) return null;
    }
    const loader = this.skillLoaderForTask(task);
    const explicitSkillId = typeof task.metadata?.skillId === 'string'
      ? task.metadata.skillId.trim()
      : '';

    if (explicitSkillId) {
      const skill = loader.getSkill(explicitSkillId);
      if (!skill) {
        return this.blockSkillAttribution(task, `Task metadata.skillId is not an admitted skill: ${explicitSkillId}.`, [], 'invalid_skill_attribution');
      }
      if (task.agent_id) {
        const assigned = loader.getAgentSkills(task.agent_id);
        if (!assigned.some((candidate) => candidate.id === explicitSkillId)) {
          return this.blockSkillAttribution(
            task,
            `Task metadata.skillId is not assigned to agent ${task.agent_id}: ${explicitSkillId}.`,
            assigned.map((candidate) => candidate.id),
            'unassigned_skill_attribution',
          );
        }
      }
      return null;
    }

    if (!task.agent_id) return null;

    const assigned = loader.getAgentSkills(task.agent_id);
    if (assigned.length <= 1) return null;

    const reason = 'Multiple skills are assigned to the agent; set task metadata.skillId before execution.';
    return this.blockSkillAttribution(task, reason, assigned.map((skill) => skill.id), 'ambiguous_skill_attribution');
  }

  private blockSkillAttribution(task: Task, reason: string, assignedSkillIds: string[], code: string): string {
    this.evidenceService.captureEvidence({
      task_id: task.id,
      evidence_type: EvidenceType.POLICY_DECISION,
      severity: EvidenceSeverity.ERROR,
      title: 'Execution blocked: invalid skill attribution',
      summary: reason,
      details: { assignedSkillIds },
      source: 'policy',
      metadata: { reason: code },
    });
    this.updateTaskStatus(task.id, TaskStatus.CANCELLED);
    this.persistEvent({
      task_id: task.id,
      event_type: ExecutionEventType.ERROR,
      message: reason,
      level: LogLevel.ERROR,
      metadata: { reason: code },
    });
    return reason;
  }

  private persistRiskAssessment(taskId: string, assessment: any, subject: string): string {
    const id = randomUUID();
    const now = new Date().toISOString();
    this.db.prepare(`
      INSERT INTO risk_assessments (
        id, task_id, execution_event_id, action_type, subject, risk_level,
        recommended_decision, matched_rules, explanation, metadata, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      id,
      taskId,
      null,
      assessment.action_type,
      subject,
      assessment.risk_level,
      assessment.recommended_decision,
      JSON.stringify(assessment.matched_rules),
      assessment.explanation,
      JSON.stringify(assessment.metadata || {}),
      now,
      now
    );
    this.wsService.broadcastTaskEventById(taskId, {
      type: WebSocketEventType.RISK_DETECTED,
      payload: { assessment, task_id: taskId },
      timestamp: now,
    });
    return id;
  }

  private executionInputHash(task: Task, executorKind: ExecutorKind): string {
    const metadata = { ...task.metadata };
    // Runtime output/recovery stamps are not new execution instructions.
    for (const key of Object.keys(metadata)) {
      if (key === 'executionResult' || key === 'deep_agent_contract' || key.startsWith('execution_recovery_')) delete metadata[key];
    }
    return createHash('sha256').update(canonicalJson({
      executorKind, taskId: task.id, title: task.title, description: task.description,
      priority: task.priority, risk: task.risk_level, mode: task.execution_mode,
      agentId: task.agent_id ?? null, parentTaskId: task.parent_task_id ?? null,
      repositoryId: task.repository_id ?? null, instructionProfileId: task.instruction_profile_id ?? null,
      tags: task.tags, metadata,
    })).digest('hex');
  }

  private hasApprovedStart(taskId: string, executorKind: ExecutorKind): boolean {
    const approval = this.db.prepare(`
      SELECT * FROM approvals
      WHERE task_id = ?
        AND json_valid(COALESCE(metadata, '{}')) = 1
        AND json_extract(COALESCE(metadata, '{}'), '$.executorKind') = ?
        AND COALESCE(json_type(metadata, '$.manual_action'), 'null') != 'true'
      ORDER BY created_at DESC, rowid DESC
      LIMIT 1
    `).get(taskId, executorKind) as any;
    if (!approval || approval.status !== 'approved' || !approval.expires_at
      || !(Date.parse(approval.expires_at) > Date.now())) return this.reviewerInheritsRunApproval(taskId);
    // Historical unbound approvals stay evidence, not reusable execution grants.
    return JSON.parse(approval.metadata).executionInputHash === this.executionInputHash(this.getTask(taskId), executorKind);
  }

  /**
   * One maker approval per loop run (opt-in: LOOP_REVIEWER_APPROVAL_INHERIT=true). The maker is the mutating worker and
   * keeps its own approval; the checker / security checker of the SAME run are read-only by contract (the run fails
   * their read_only gate otherwise), so an approved, unexpired maker approval of that run also covers its bound reviewer
   * leases when it was decided by a human OR by exactly one of REVIEWER_INHERITABLE_AUTONOMY_APPROVERS. Never inherits
   * for makers, across runs, from an `inherit:*`, `system` or `auto` decision or any other `autonomy:*` approver, or after
   * the maker approval expired.
   */
  private reviewerInheritsRunApproval(taskId: string): boolean {
    if (process.env.LOOP_REVIEWER_APPROVAL_INHERIT !== 'true') return false;
    const task = this.db.prepare('SELECT tags, metadata FROM tasks WHERE id = ?').get(taskId) as { tags: string; metadata: string } | undefined;
    if (!task) return false;
    let tags: unknown; let meta: { loop_run_id?: unknown; lease_id?: unknown };
    try { tags = JSON.parse(task.tags || '[]'); meta = JSON.parse(task.metadata || '{}'); } catch { return false; }
    const runId = typeof meta.loop_run_id === 'string' ? meta.loop_run_id : '';
    if (!runId || !Array.isArray(tags) || !(tags.includes('checker') || tags.includes('security_checker')) || tags.includes('maker')) return false;
    // AUTHZ-F4: tags and metadata are free input on POST/PATCH /tasks (create:task). Only a task the loop itself created for a
    // reviewer lease of this run inherits: the lease names this task as its execution task (written server-side only).
    const leaseId = typeof meta.lease_id === 'string' ? meta.lease_id : '';
    const bound = leaseId && this.db.prepare(`SELECT 1 FROM worker_leases WHERE id = ? AND loop_run_id = ? AND role IN ('checker', 'security_checker')
      AND json_valid(COALESCE(metadata, '{}')) = 1 AND json_extract(metadata, '$.execution_task_id') = ?`).get(leaseId, runId, taskId);
    if (!bound) return false;
    const grant = this.db.prepare(`
      SELECT a.id FROM approvals a JOIN tasks t ON t.id = a.task_id
      WHERE a.status = 'approved' AND a.decided_by IS NOT NULL AND a.decided_by NOT IN ('system', 'auto')
        AND a.decided_by NOT LIKE 'inherit:%'
        AND (a.decided_by NOT LIKE 'autonomy:%' OR a.decided_by IN (${REVIEWER_INHERITABLE_AUTONOMY_APPROVERS.map(() => '?').join(', ')}))
        AND a.expires_at IS NOT NULL AND a.expires_at > ?
        AND json_valid(COALESCE(t.metadata, '{}')) = 1 AND json_extract(t.metadata, '$.loop_run_id') = ?
        AND json_valid(COALESCE(t.tags, '[]')) = 1 AND EXISTS (SELECT 1 FROM json_each(t.tags) WHERE value = 'maker')
      ORDER BY a.created_at DESC LIMIT 1
    `).get(...REVIEWER_INHERITABLE_AUTONOMY_APPROVERS, new Date().toISOString(), runId) as { id: string } | undefined;
    if (!grant) return false;
    try {
      this.auditService.record({
        event_type: AuditEventType.APPROVAL_GRANTED, action: 'reviewer_inherited_run_approval', resource_type: 'task', resource_id: taskId,
        task_id: taskId, risk_level: RiskLevel.MEDIUM, metadata: { loop_run_id: runId, inherited_from_approval: grant.id },
      });
    } catch { /* the audit trail must not break the gate */ }
    return true;
  }

  private capturePreExecutionDiff(taskId: string, repositoryId: string | null | undefined): void {
    if (!repositoryId) return;

    const repo = this.db.prepare('SELECT * FROM repositories WHERE id = ?').get(repositoryId) as any;
    if (!repo || !repo.path) return;

    try {
      const preSnapshot = this.diffCaptureService.capturePreExecutionSnapshot(repo.path, repositoryId, taskId);
      this.diffContexts.set(taskId, {
        repositoryId,
        repositoryPath: repo.path,
        preSnapshotId: preSnapshot?.id ?? null,
      });

      this.auditService.record({
        event_type: AuditEventType.REPOSITORY_SCANNED,
        action: 'pre_execution_snapshot_captured',
        resource_type: 'repository',
        resource_id: repositoryId,
        task_id: taskId,
        metadata: { preSnapshotId: preSnapshot?.id ?? null, isClean: preSnapshot?.isClean },
      });
    } catch (error) {
      console.error('Failed to capture pre-execution snapshot for task:', taskId, error);
    }
  }

  private capturePostExecutionDiff(taskId: string): void {
    const ctx = this.diffContexts.get(taskId);
    if (!ctx) return;

    this.diffContexts.delete(taskId);

    try {
      const result = this.diffCaptureService.capturePostExecutionDiff(
        ctx.repositoryPath,
        ctx.repositoryId,
        taskId,
        ctx.preSnapshotId,
      );

      if (result.files.length > 0) {
        this.auditService.record({
          event_type: AuditEventType.DIFF_CAPTURED,
          action: 'post_execution_diff_captured',
          resource_type: 'repository',
          resource_id: ctx.repositoryId,
          task_id: taskId,
          metadata: {
            filesChanged: result.files.length,
            totalAdditions: result.summary.totalAdditions,
            totalDeletions: result.summary.totalDeletions,
            redactedSecrets: result.summary.redactedSecrets,
            truncated: result.summary.truncated,
          },
        });
      }

      if (result.summary.redactedSecrets > 0) {
        this.auditService.record({
          event_type: AuditEventType.SECRET_REDACTED,
          action: 'secrets_redacted_in_diff',
          resource_type: 'task',
          resource_id: taskId,
          task_id: taskId,
          metadata: { count: result.summary.redactedSecrets },
        });
      }
    } catch (error) {
      console.error(`Failed to capture post-execution diff for task ${taskId}:`, error);
    }
  }
}
