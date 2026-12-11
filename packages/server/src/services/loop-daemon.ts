import fs from 'fs';
import type { Database } from 'better-sqlite3';
import { FINDING_FIX_AUTO_APPROVE_MAX_LINES, FINDING_FIX_AUTO_APPROVER, findingFixAutoApproveScope, recordAutoApproveShadow, testGapAutoApproveScope } from './autonomy-shadow-service';
import { mutationCheckEnv } from './test-gap-source-service';
import { deadCodeCheckEnv } from './dead-code-source-service';
import { FINDING_FIX_DIFF_MAX, findingFixCheckEnv } from './finding-fix-source';
import { ADVISORY_DIFF_MAX, advisoryGoalRefs } from './advisory-exposure';
import { DEFAULT_MAX_FINDINGS, LoopService, loopContractStopConditions } from './loop-service';
import { recordStopConditions, stopConditionsMode } from './loop-stop-conditions';
import { randomUUID } from 'node:crypto';
import { WorkerLeaseRepo } from './loop-worker-lease-repo';
import { CANCEL_LEASE_METADATA_SQL, cancelLeaseBind } from './lease-failure';
import { swarmEventBus } from './swarm-event-bus';
import { GoalDecomposer } from './goal-decomposer';
import { ResourceScheduler } from './resource-scheduler';
import { SwarmIntelligenceService } from './swarm-intelligence-service';
import { LoopEventService } from './loop-event-service';
import { blockOnUnmetDependencies, settleDependencyBlockedGoals } from './goal-dependency-gate';
import { inheritableApproval } from './approval-inheritance';
import { CommonsProposalReviewService } from './commons-proposal-review-service';
import { recordSignalOutcome } from './commons-signal-bridge';
import { SelfImprovementService } from './self-improvement-service';
import { LoopDraftPrService } from './loop-draft-pr-service';
import { syncWorkItemOutcome } from './work-item-outcome-sync';
import { evolveEligible, evolveSpecies, selectEvolveWinner } from './evolve-selection';
import { leaseGradedRefs, recordMakerGraded } from './graded-fitness';
import { recordFailBeforePassAfter } from './fail-before-pass-after';
import { assignSiblingArm, recordEffortSibling, siblingRandomiseEnabled } from './effort-controller';
import { assignCheckerFamily, checkerFamilyEnabled } from './checker-family';
import { runAce001, runGenome, skillContentHash } from './maker-genome';
import { runSte001 } from './ste-001';
import { extraRepoChecks, goalExtraRepo, goalRepoSlug, primaryRepo, repoSkillPrefix, type ExtraRepo } from './repo-registry';
import { recordMakerCall } from './model-call-ledger';
import { genomeDelivery, strategyGenomeFor } from './genome-registry';
import { applyGenomeToLease, genomeApplyMode, genomeApplyRefs, genomeApplyRetireCheck } from './genome-apply';
import { settleSkillRoute, skillRouteCreditable, skillRouteMode, skillRouteOutcomeState } from './skill-route';
import { banditSpecies, chooseSpecies, speciesKey } from './runtime-bandit';
import { recordFactorySpecialist } from './capability-factory';
import { recordFitnessShadow } from './fitness-view';
import { buildProvenance, provenanceJson } from './judgment-provenance';
import { SkillEvolutionEngine } from './skill-evolution-engine';
import { allGatesPassed, gatePassesStrict } from './loop-types';
import { authorityGateForGoal } from './authority-gate';
import { remoteMakerWaitMs } from '../execution/executors/remote-maker-executor';
import { recordFailureGaps } from './knowledge-gaps';
import { F2_SUSPENDED_ARM, FALLBACK_REF, effectiveFallbackRuntime } from './ollama-outage-fallback';
import { leaseRanOn, makerFailureClass, recordOutcomeAttribution, reviewerSubReason, type AttributionLease, type MakerMeta } from './outcome-attribution';
/** Deterministic checks for daemon runs. The repo-wide `test` script cannot finish in 120 s, so hosts can scope it
 *  (LOOP_DAEMON_CHECK_SCRIPTS=test:changed,lint,type-check) and raise the per-script timeout (LOOP_DAEMON_CHECK_TIMEOUT_MS, max 600000). */
export function daemonCheckOptions(env: NodeJS.ProcessEnv = process.env, repo: ExtraRepo | null = null): { scripts?: string[]; timeout_ms: number } {
  // an extra repo (EXTRA_REPOS_ENABLED) has its own scripts (EXTRA_REPO_CHECKS_<SLUG>, default `test`), never djimitflo's
  const scripts = repo ? extraRepoChecks(repo.slug, env) : (env.LOOP_DAEMON_CHECK_SCRIPTS || '').split(',').map((v) => v.trim()).filter(Boolean);
  const timeout = Number(env.LOOP_DAEMON_CHECK_TIMEOUT_MS);
  return { ...(scripts.length ? { scripts } : {}), timeout_ms: Number.isFinite(timeout) && timeout >= 1000 ? Math.min(timeout, 600_000) : 120_000 };
}

/**
 * Maker timeout. Prod 2026-09-25: the first mutation-lane maker (npm ci + two Stryker runs) hit the fixed 300 s; that lane
 * gets the executor maximum (600 s), others LOOP_MAKER_TIMEOUT_MS (default 300 000).
 */
export function daemonMakerTimeoutMs(mutationLane: boolean, env: NodeJS.ProcessEnv = process.env): number {
  if (mutationLane) return 600_000;
  const timeout = Number(env.LOOP_MAKER_TIMEOUT_MS);
  return Number.isFinite(timeout) && timeout >= 1000 ? Math.min(timeout, 600_000) : 300_000;
}

/**
 * A3: a failed run is a regression only when the change was evaluated. Prod 2026-09-25: the first mutation-lane maker hit the
 * timeout in an image without `ps` and its proposal was recorded `regressed`, which the guardrail then counted.
 */
/**
 * U1 follow-up (29-09): of the doc-drift maker's 'regressions' in 30 days most were not about the change — the maker never ran,
 * a check could not find its tool (exit 127: no node_modules, fixed by #514), or the maker changed nothing. Those are now
 * infra_failed / no_change, so the per-class track record (earned autonomy) and the regression guardrail count real failures only.
 */
export function runOutcomeOnFailure(db: Database, makerLeaseId: string): 'regressed' | 'infra_failed' | 'no_change' {
  const lease = db.prepare('SELECT metadata FROM worker_leases WHERE id = ?').get(makerLeaseId) as { metadata: string } | undefined;
  return makerFailureClass(JSON.parse(lease?.metadata || '{}') as MakerMeta);
}

/**
 * E2: the outcome class of a run that did not pass all its gates. When no gate failed and some gate only lacks evidence
 * ('unknown'), nothing negative was observed: the run is operational (infra_failed), never a semantic 'regressed'.
 */
export function verificationFailureOutcome(db: Database, makerLeaseId: string, gates: Array<{ status: string }>): 'regressed' | 'infra_failed' | 'no_change' {
  if (!gates.some((g) => g.status === 'fail') && gates.some((g) => g.status === 'unknown')) return 'infra_failed';
  // OLLAMA_OUTAGE_FALLBACK_RUNTIME: a lease of the run refused or limited on the subscription (no token / usage limit) is infra
  if (db.prepare(`SELECT 1 FROM worker_leases WHERE loop_run_id = (SELECT loop_run_id FROM worker_leases WHERE id = ?)
    AND json_extract(metadata, '$.runtime_fallback') IS NOT NULL AND json_extract(metadata, '$.failure_reason') LIKE 'infra: subscription_%' LIMIT 1`).get(makerLeaseId)) return 'infra_failed';
  return runOutcomeOnFailure(db, makerLeaseId);
}

/** Reviewer (checker/security) timeout. Prod 2026-09-24: accepted reviews took 45–119 s; 2/7 reviews hit the old fixed 120 s. */
export function daemonReviewerTimeoutMs(env: NodeJS.ProcessEnv = process.env): number {
  const timeout = Number(env.LOOP_REVIEWER_TIMEOUT_MS);
  return Number.isFinite(timeout) && timeout >= 1000 ? Math.min(timeout, 900_000) : 300_000;
}
import { engineProfileRunner, projectRoomMode, proposeRoomCandidates, ROOM_WAIT, roomSelected, runProjectRoom } from './project-room';
import { objectiveModeEnabled, objectiveModeMaxPerTick, goalQualifiesForObjectiveMode } from './objective-loop-gate';

/** A reviewer lease whose runtime gave out (timeout or OPENCODE_MAX_RUN_TOKENS) delivered no verdict at all — retryable.
 *  A reviewer that ran to completion and said no is a real rejection (status 'completed', never matched here).
 *  Prod 2026-10-08: since #687 all 5 regressions were a missing reviewer verdict (2× timed_out, 2× token budget). */
export function reviewerRetryable(role: string, status: string | undefined, failureReason: unknown): boolean {
  if (status !== 'failed' || typeof failureReason !== 'string' || !failureReason.startsWith(`${role}_runtime_failed:`)) return false;
  return /timed_out=true/.test(failureReason) || /token budget exceeded/i.test(failureReason);
}

/**
 * LOOP_REVIEWER_STRATEGY=bounded (challenger, default off; docs/research/di-001/REVIEWER_NO_VERDICT.md): once the checker
 * (after its one retry) has no accepted/needs_revision/rejected verdict, the checker_verdict gate cannot pass, so the
 * security checker is not dispatched. Prod 09-13..10-14: 9 such runs spent 3.97 M security tokens. Gates are unchanged;
 * the missing verdict stays insufficient_evidence (reviewer_failure), never accept or reject.
 */
export const reviewerStrategyBounded = (env: NodeJS.ProcessEnv = process.env): boolean => env.LOOP_REVIEWER_STRATEGY === 'bounded';
const DECISIVE_VERDICTS = ['accepted', 'needs_revision', 'rejected'];

/**
 * A run the daemon set 'blocked' (failed gates) with its goal 'failed' is terminal; its still-prepared leases (manual
 * reviewers nobody will run) are cancelled with the O2b cascade reason. Prod 2026-10-29: 10 such leases on 4 runs stayed
 * 'prepared' for up to 48 h and counted as live (C-reliability 30-10 §1d). Running leases are never touched, and neither is
 * a run any of whose leases still waits on a pending approval. Returns the number cancelled.
 */
export function cancelPreparedLeasesOfBlockedRun(db: Database, runId: string, now = new Date().toISOString()): number {
  const meta = (col: string, key: string) => `json_extract(CASE WHEN json_valid(${col}) THEN ${col} ELSE '{}' END, '$.${key}')`;
  return db.prepare(`UPDATE worker_leases SET status = 'cancelled', updated_at = ?, ${CANCEL_LEASE_METADATA_SQL}
    WHERE loop_run_id = ? AND status = 'prepared'
      AND EXISTS (SELECT 1 FROM loop_runs r JOIN goals g ON g.id = r.goal_id WHERE r.id = ? AND r.status = 'blocked' AND g.status = 'failed')
      AND NOT EXISTS (SELECT 1 FROM worker_leases w JOIN approvals a ON a.status = 'pending'
        AND (a.id = ${meta('w.metadata', 'approval_id')} OR a.task_id = ${meta('w.metadata', 'execution_task_id')})
        WHERE w.loop_run_id = ?)`)
    .run(now, ...cancelLeaseBind('cascade:run_blocked', now), runId, runId, runId).changes;
}

/**
 * G16+G19: ParallelLoopDaemon — continuous + parallel operation mode.
 *
 * Wraps LoopService to run an always-on goal queue. On each tick, loads pending goals,
 * sorts by (risk_class desc, created_at asc), and starts as many as fit within the
 * AIMD controller's available slots (dynamicLimit - activeGoals).
 *
 * Each goal gets its own swarm (maker/checker/nested) in its own worktree. Goals run
 * concurrently — the AIMD controller is the global concurrency gate, bounding the total
 * number of concurrent runtime leases across ALL goals.
 *
 * Goals are submitted via the existing POST /goals endpoint. The daemon polls the
 * queue at GOAL_QUEUE_POLL_MS (default 5000ms).
 *
 * The daemon runs in-process, using the existing continueLoopRun machinery. It
 * starts on server boot, after recoverInterruptedRuns (bootstrap/recovery.ts, index.ts). With LOOP_RESUME_INTERRUPTED=on
 * (default off) boot re-queues this boot's interrupted runs (resumeInterruptedRuns: fresh maker, goal 'decomposed' +
 * resume_run_id), which this daemon then runs like an approval resume.
 */

/**
 * DI-001 (PR #828: task selection is deterministic and no propensity was logged → BLOCKED_CAUSAL_IDENTIFICATION). The policy
 * that orders the goal queue (loadQueue: risk_class desc, created_at asc, first `slots` not already executing). It is
 * deterministic, so the chosen goal's selection probability is 1.0 — recorded honestly, not invented. Bump `version` whenever
 * loadQueue's ordering or the slot rule changes.
 */
export const SELECTION_POLICY = { id: 'loop-daemon.queue:risk_desc_created_asc', version: 1 } as const;
const MAX_LOGGED_CANDIDATES = 200;

/** One additive `selection_propensity` judgment per dispatched goal: candidate set, chosen, p, policy. Telemetry only. */
export function recordSelectionPropensity(db: Database, tickId: string, candidates: string[], chosen: string, rank: number, slots: number, now = new Date()): void {
  const at = now.toISOString();
  const reason = `deterministic queue order, rank ${rank} of ${candidates.length}`;
  const answers = { chosen, propensity: 1, deterministic: true, policy_id: SELECTION_POLICY.id, policy_version: SELECTION_POLICY.version, rank, slots,
    candidate_count: candidates.length, candidates: candidates.slice(0, MAX_LOGGED_CANDIDATES), candidates_truncated: candidates.length > MAX_LOGGED_CANDIDATES };
  // DI-001 B (#824): versioned provenance like every instrumented judgment writer. No model decides here (model_id stays null).
  const provenance = provenanceJson(buildProvenance({
    writer: 'loop-daemon.selection', mode: 'shadow', state: { candidates, slots }, subject: { type: 'goal', id: chosen }, stateHash: tickId, at,
    decision: 'selected', reason, evaluator: `${SELECTION_POLICY.id}/v${SELECTION_POLICY.version}`,
    def: { id: SELECTION_POLICY.id, policyVersion: String(SELECTION_POLICY.version), questions: {}, decide: loadQueueOrder },
  }));
  db.prepare(`INSERT INTO judgments (id, judgment, subject_type, subject_id, state_hash, mode, decision, reason, answers_json, model, created_at, provenance_json)
    VALUES (?, 'selection_propensity', 'goal', ?, ?, 'shadow', 'selected', ?, ?, ?, ?, ?)`).run(
    randomUUID(), chosen, tickId, reason, JSON.stringify(answers), 'policy', at, provenance);
}

/** The ordering loadQueue applies, as a function so the provenance prompt_version hashes the actual rule. */
function loadQueueOrder(): string {
  return "ORDER BY CASE risk_class WHEN 'critical' THEN 4 WHEN 'high' THEN 3 WHEN 'medium' THEN 2 WHEN 'low' THEN 1 ELSE 0 END DESC, created_at ASC; first `slots` not executing";
}

interface QueueEntry {
  id: string;
  objective: string;
  risk_class: string;
  metadata: Record<string, unknown>;
  created_at: string;
}

export class LoopDaemon {
  private running = false;
  private timer: ReturnType<typeof setTimeout> | null = null;
  private pollMs: number;
  // G19: track active goals for parallel scheduling.
  private activeGoals = new Set<string>();
  /** Goals with an executeGoal() in flight in this process (activeGoals is persisted and restored, so it can't say that). */
  private executing = new Set<string>();
  // G19: max concurrent goals (separate from AIMD runtime leases — a goal may have
  // multiple leases). Default: min(4, dynamicLimit). Operator-tunable via GOAL_MAX_CONCURRENT.
  private maxConcurrentGoals: number;

  private decomposer: GoalDecomposer;
  private scheduler: ResourceScheduler;

  constructor(
    private db: Database,
    private loops: LoopService,
    opts: { pollMs?: number; maxConcurrentGoals?: number } = {},
  ) {
    this.pollMs = opts.pollMs ?? (Number(process.env.GOAL_QUEUE_POLL_MS) || 5000);
    this.maxConcurrentGoals = opts.maxConcurrentGoals ?? (Number(process.env.GOAL_MAX_CONCURRENT) || 4);
    // G21+G24: goal decomposer + resource scheduler
    const intelligence = new SwarmIntelligenceService(db);
    this.decomposer = new GoalDecomposer(db, loops, intelligence);
    this.scheduler = new ResourceScheduler();
  }

  /**
   * Start the daemon — polls the goal queue at pollMs intervals.
   */
  start(): void {
    if (this.running) return;
    this.running = true;
    // G19: restore active goals from system_state on restart.
    this.restoreActiveGoals();
    swarmEventBus.emit('recovery', { daemon: 'started', poll_ms: this.pollMs, max_concurrent: this.maxConcurrentGoals });
    this.tick();
  }

  /**
   * Stop the daemon — cancels the timer.
   */
  stop(): void {
    this.running = false;
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = null;
    }
  }

  isRunning(): boolean {
    return this.running;
  }

  /**
   * G19: Get the number of active (in-flight) goals.
   */
  getActiveGoalCount(): number {
    return this.activeGoals.size;
  }

  /**
   * G19: Get the available slots for new goals.
   */
  getAvailableSlots(): number {
    return Math.max(0, this.maxConcurrentGoals - this.activeGoals.size);
  }

  /**
   * Process one tick: load pending goals, start as many as fit in available slots.
   * Each goal is started asynchronously (non-blocking) — the tick continues to the
   * next goal without waiting for the previous one to finish.
   */
  async tick(): Promise<void> {
    // Allow tick to run even when not started (for testing)
    this.pruneWorktrees();

    try {
      this.resumeApprovalBlockedGoals();
      try { settleDependencyBlockedGoals(this.db); } catch (error) { console.error('[LoopDaemon] dependency settle error:', error instanceof Error ? error.message : String(error)); }
      const queue = this.loadQueue();
      if (queue.length === 0) {
        this.scheduleNext();
        return;
      }

      // G19: start as many goals as fit in the available slots.
      const slots = this.getAvailableSlots();
      // prod 2026-10-01: a goal resumed after an approval is 'decomposed' while it runs, so every tick dispatched it again;
      // the second pass found the running evolve sibling and failed the goal with LOOP_WORKER_EXECUTION_IN_PROGRESS
      // An unmet depends_on parks the goal as dependency-blocked (one event) instead of dispatching it into a silent failure
      const eligible = queue.filter((g) => !this.executing.has(g.id)
        && !(Array.isArray(g.metadata?.depends_on_goal_keys) && g.metadata.depends_on_goal_keys.length > 0 && this.dependencyBlocked(g.id)));
      const toStart = eligible.slice(0, slots);
      let objectiveModeDispatchedThisTick = 0;
      const tickId = randomUUID(); // DI-001: groups the propensity records of one selection

      for (const goal of toStart) {
        // G3.4 authority gate (fail-closed; flag AUTHORITY_GATE).
        const authorityGateResult =
          authorityGateForGoal(this.db, goal);
        if (!authorityGateResult.allowed) {
          console.error(
            '[LoopDaemon] goal geweigerd door authority-gate:',
            goal.id, '-', authorityGateResult.reason,
          );
          swarmEventBus.emit('authority_deny', {
            goal_id: goal.id,
            reason: authorityGateResult.reason,
            mode: authorityGateResult.mode,
          });
          continue;
        }
        if (authorityGateResult.mode !== 'off') {
          swarmEventBus.emit('authority_gate', {
            goal_id: goal.id,
            reason: authorityGateResult.reason,
            mode: authorityGateResult.mode,
          });
        }
        // originele loop-body volgt hieronder


        // Objective-mode dispatch decision: whether this goal reaches a real
        // maker/checker cycle driven by its own objective, instead of the
        // safe doc-drift-and-small-fix-loop no-op. Deliberately conservative:
        // requires the flag, a qualifying goal (self-improvement source,
        // risk_class 'low'), and the per-tick cap not yet reached.
        //
        // Originally also required AUTHORITY_GATE=enforce as a
        // belt-and-suspenders condition, but that flag isn't scoped to this
        // feature — authorityGateForGoal() runs for every goal the daemon
        // processes, and fail-closes ALL goal execution (not just
        // self-improvement) when the authority_events table is missing,
        // which it is in every environment this has been checked against.
        // Dropped after finding this would have halted the entire daemon,
        // not just gated this feature — see PR history.
        const qualification = goalQualifiesForObjectiveMode(goal);
        const capped = objectiveModeDispatchedThisTick >= objectiveModeMaxPerTick();
        // A qualifying goal that only lost the per-tick cap must WAIT for the next tick. It used to fall through to the
        // doc-drift no-op, which "completed with no changes required" and marked its proposal no_change (2026-09-22: a
        // valid test-gap proposal was wasted this way, and the system learned a wrong lesson from it).
        if (objectiveModeEnabled() && qualification.qualifies && capped) {
          swarmEventBus.emit('convergence', { daemon: 'objective_mode_decision', goal_id: goal.id, allowed: false, reason: 'deferred_per_tick_cap', enabled: true });
          continue;
        }
        const allowObjectiveMode = objectiveModeEnabled() && qualification.qualifies && !capped;
        if (allowObjectiveMode) objectiveModeDispatchedThisTick += 1;

        // Mark goal as active + start it asynchronously.
        this.activeGoals.add(goal.id);
        this.persistActiveGoals();

        // Observability: log every self-improvement goal's dispatch decision,
        // not just the ones that succeed — closes the exact blind spot that
        // let 10/10 goals silently produce identical doc-drift no-ops.
        if (qualification.qualifies || objectiveModeEnabled()) {
          swarmEventBus.emit('convergence', {
            daemon: 'objective_mode_decision',
            goal_id: goal.id,
            allowed: allowObjectiveMode,
            reason: allowObjectiveMode
              ? 'dispatched'
              : capped ? 'per_tick_cap_reached'
              : qualification.reason,
            enabled: objectiveModeEnabled(),
          });
        }

        // DI-001: log the selection (candidate set + p of the chosen goal under the policy) — telemetry, never blocks dispatch
        try { recordSelectionPropensity(this.db, tickId, eligible.map((g) => g.id), goal.id, eligible.indexOf(goal), slots); } catch { /* telemetry only */ }

        // Non-blocking: start the goal and don't wait for it to finish.
        this.executing.add(goal.id);
        this.executeGoal(goal, { allowObjectiveMode, tickId }).catch((err) => {
          console.error('[LoopDaemon] goal execution error:', err instanceof Error ? err.message : String(err));
        }).finally(() => this.executing.delete(goal.id));
      }

      if (toStart.length > 0) {
        swarmEventBus.emit('convergence', {
          daemon: 'tick_processed',
          started: toStart.length,
          active: this.activeGoals.size,
          available_slots: this.getAvailableSlots(),
        });
      }
    } catch (error) {
      console.error('[LoopDaemon] tick error:', error instanceof Error ? error.message : String(error));
    }

    this.scheduleNext();
  }

  /**
   * The execution engine asks a human before a worker runs (approval policy). That is a wait, not a failure:
   * the goal used to be marked failed and its proposal parked (the approval then expired unseen, 2026-09-21).
   * Park the goal as 'blocked' with what it waits for; resumeApprovalBlockedGoals() continues or fails it.
   */
  private blockForApproval(goal: QueueEntry, runId: string, role: 'maker' | 'checker' | 'security_checker' = 'maker', retryLeaseId?: string): boolean {
    const lease = (retryLeaseId
      ? this.db.prepare('SELECT id, metadata FROM worker_leases WHERE id = ? AND loop_run_id = ?').get(retryLeaseId, runId)
      : this.db.prepare("SELECT id, metadata FROM worker_leases WHERE loop_run_id = ? AND role = ? ORDER BY created_at DESC LIMIT 1").get(runId, role)) as { id: string; metadata: string } | undefined;
    const leaseMeta = lease ? (JSON.parse(lease.metadata || '{}') as { approval_id?: string; execution_task_id?: string }) : {};
    // The engine records the approval on the task; not every lease path copies it onto the lease metadata (the checker's doesn't).
    const approvalId = leaseMeta.approval_id
      ?? (leaseMeta.execution_task_id
        ? (this.db.prepare('SELECT id FROM approvals WHERE task_id = ? ORDER BY created_at DESC LIMIT 1').get(leaseMeta.execution_task_id) as { id: string } | undefined)?.id
        : undefined);
    if (!lease || !approvalId) return false; // cannot resume without knowing what to wait for: fail as before
    const waiting = { approval_id: approvalId, run_id: runId, lease_id: lease.id, since: new Date().toISOString() };
    this.db.prepare("UPDATE goals SET status = 'blocked', metadata = json_set(COALESCE(NULLIF(metadata, ''), '{}'), '$.awaiting_approval', json(?)), updated_at = ? WHERE id = ?")
      .run(JSON.stringify(waiting), new Date().toISOString(), goal.id);
    try {
      new LoopEventService(this.db).recordEvent(runId, 'goal_awaiting_approval', 'warning', `Waiting for human approval ${approvalId}`, { goal_id: goal.id, approval_id: approvalId });
    } catch { /* best-effort */ }
    const shadow = recordAutoApproveShadow(this.db, goal.id, runId, approvalId); // plan E3: the rule; approves only via J5 below
    // Z4 (plan Phase Z, operator decision 01-10): rule-v1 says 'no' to the whole class after any regression and to keyword
    // 'high risk' (prod 01-10: 8/8 oracle-lane makers went to the human). With ORACLE_LANES_AUTO_APPROVE=true an oracle-lane
    // maker is approved on its deterministic one-test-file scope; the scope gate, checks, oracle and human merge stay, and
    // the rule's verdict is still recorded.
    // A retry maker that could not inherit (D4's strict rule) waits for a human: the lane auto-approvals below are for a
    // goal's first maker, and a retry used to reach none of them.
    const oracleLane = process.env.ORACLE_LANES_AUTO_APPROVE === 'true' && shadow?.decision !== 'yes';
    const scope = role === 'maker' && !retryLeaseId && (shadow?.decision === 'yes' || oracleLane) ? testGapAutoApproveScope(this.db, goal.id) : null;
    if (scope) {
      const why = oracleLane ? `Z4 oracle lane, scope ${scope}${shadow ? `; rule-v1: ${shadow.reason}` : ''}` : shadow!.reason;
      // Record the scope before approving: the maker resumes right after, and verification needs it to hold the diff to one file.
      this.db.prepare("UPDATE worker_leases SET metadata = json_set(COALESCE(NULLIF(metadata, ''), '{}'), '$.auto_approved_scope', ?) WHERE id = ?").run(scope, lease.id);
      try { new LoopEventService(this.db).recordEvent(runId, 'goal_auto_approved', 'info', `Auto-approved ${approvalId} (${oracleLane ? 'oracle lane' : 'test-gap lane'}, scope ${scope})`, { goal_id: goal.id, approval_id: approvalId, reason: why }); } catch { /* best-effort */ }
      this.loops.decideWorkerApproval(approvalId, true, oracleLane ? 'autonomy:oracle-lane-v1' : 'autonomy:test-gap-rule-v1', why)
        .catch((err: unknown) => console.warn(`[loop-daemon] auto-approve ${approvalId} failed:`, err instanceof Error ? err.message : String(err)));
    }
    // FINDING_FIX_AUTO_APPROVE=on (operator 11-14): a finding-fix maker on its finding file, the same mechanism and scope gate,
    // plus this lane's diff cap; null with the flag off, for every other lane, and once the lane revoked itself.
    const findingFix = !scope && role === 'maker' && !retryLeaseId ? findingFixAutoApproveScope(this.db, goal.id) : null;
    if (findingFix) {
      const why = `finding-fix lane, scope ${findingFix}, <= ${FINDING_FIX_AUTO_APPROVE_MAX_LINES} diff lines${shadow ? `; rule-v1: ${shadow.reason}` : ''}`;
      this.db.prepare("UPDATE worker_leases SET metadata = json_set(COALESCE(NULLIF(metadata, ''), '{}'), '$.auto_approved_scope', ?, '$.auto_approved_max_lines', ?) WHERE id = ?")
        .run(findingFix, FINDING_FIX_AUTO_APPROVE_MAX_LINES, lease.id);
      try { new LoopEventService(this.db).recordEvent(runId, 'goal_auto_approved', 'info', `Auto-approved ${approvalId} (finding-fix lane, scope ${findingFix})`, { goal_id: goal.id, approval_id: approvalId, reason: why }); } catch { /* best-effort */ }
      try {
        this.db.prepare(`INSERT INTO judgments (id, judgment, subject_type, subject_id, state_hash, mode, decision, reason, answers_json, latency_ms, model, created_at)
          VALUES (?, 'finding_fix_auto_approve', 'approval', ?, '', 'act', 'approve', ?, ?, 0, 'rule-v1', ?)`)
          .run(randomUUID(), approvalId, why, JSON.stringify({ goal_id: goal.id, run_id: runId, lease_id: lease.id, scope: findingFix, max_lines: FINDING_FIX_AUTO_APPROVE_MAX_LINES, approver: FINDING_FIX_AUTO_APPROVER }), new Date().toISOString());
      } catch { /* evidence; the approval's own audit row is written by the engine */ }
      this.loops.decideWorkerApproval(approvalId, true, FINDING_FIX_AUTO_APPROVER, why)
        .catch((err: unknown) => console.warn(`[loop-daemon] auto-approve ${approvalId} failed:`, err instanceof Error ? err.message : String(err)));
    }
    console.warn(`[loop-daemon] goal ${goal.id} waits for approval ${approvalId} (run ${runId})`);
    swarmEventBus.emit('convergence', { daemon: 'goal_awaiting_approval', goal_id: goal.id, run_id: runId, approval_id: approvalId });
    return true;
  }

  /** N6: approve an evolve sibling when the run's first maker was auto-approved (J5), with the same scope. */
  private async autoApproveSibling(runId: string, primaryLeaseId: string, siblingLeaseId: string): Promise<boolean> {
    const lease = (id: string) => this.db.prepare('SELECT metadata FROM worker_leases WHERE id = ?').get(id) as { metadata: string } | undefined;
    const primary = JSON.parse(lease(primaryLeaseId)?.metadata || '{}') as { auto_approved_scope?: string; auto_approved_max_lines?: number };
    const scope = primary.auto_approved_max_lines === undefined ? primary.auto_approved_scope : undefined; // finding-fix lane: siblings stay with the human
    const meta = JSON.parse(lease(siblingLeaseId)?.metadata || '{}') as { approval_id?: string; execution_task_id?: string };
    const approvalId = meta.approval_id ?? (meta.execution_task_id
      ? (this.db.prepare("SELECT id FROM approvals WHERE task_id = ? AND status = 'pending' ORDER BY created_at DESC LIMIT 1").get(meta.execution_task_id) as { id: string } | undefined)?.id
      : undefined);
    if (!scope || !approvalId) return false;
    this.db.prepare("UPDATE worker_leases SET metadata = json_set(COALESCE(NULLIF(metadata, ''), '{}'), '$.auto_approved_scope', ?) WHERE id = ?").run(scope, siblingLeaseId);
    try { new LoopEventService(this.db).recordEvent(runId, 'goal_auto_approved', 'info', `Auto-approved evolve sibling ${approvalId} (scope ${scope})`, { approval_id: approvalId, sibling_lease_id: siblingLeaseId }); } catch { /* logging */ }
    await this.loops.decideWorkerApproval(approvalId, true, 'autonomy:test-gap-rule-v1', `evolve sibling of auto-approved maker ${primaryLeaseId}`);
    return true;
  }

  /** D4: approve a retry/sibling maker's pending approval only when approval-inheritance's strict rule holds; recorded as an event. */
  private async inheritApproval(runId: string, leaseId: string): Promise<boolean> {
    const meta = JSON.parse((this.db.prepare('SELECT metadata FROM worker_leases WHERE id = ?').get(leaseId) as { metadata: string } | undefined)?.metadata || '{}') as { approval_id?: string; execution_task_id?: string };
    const approvalId = meta.approval_id ?? (meta.execution_task_id
      ? (this.db.prepare("SELECT id FROM approvals WHERE task_id = ? AND status = 'pending' ORDER BY created_at DESC LIMIT 1").get(meta.execution_task_id) as { id: string } | undefined)?.id
      : undefined);
    const inherit = approvalId ? inheritableApproval(this.db, approvalId, runId) : null;
    if (!approvalId || !inherit) return false;
    try { new LoopEventService(this.db).recordEvent(runId, 'approval_inherited', 'info', inherit.reason, { approval_id: approvalId, inherited_from: inherit.originalId, lease_id: leaseId }); } catch { /* logging */ }
    await this.loops.decideWorkerApproval(approvalId, true, `inherit:${inherit.originalId}`, inherit.reason);
    return true;
  }

  /** approved + task finished -> requeue the goal on its existing run; denied/expired -> fail it. Otherwise keep waiting. */
  private resumeApprovalBlockedGoals(): void {
    const rows = this.db.prepare("SELECT id, metadata FROM goals WHERE status = 'blocked' AND json_extract(metadata, '$.awaiting_approval') IS NOT NULL").all() as Array<{ id: string; metadata: string }>;
    for (const row of rows) {
      const waiting = (JSON.parse(row.metadata || '{}') as { awaiting_approval?: { approval_id: string; run_id: string; lease_id: string } }).awaiting_approval;
      if (!waiting) continue;
      const approval = this.db.prepare('SELECT status, task_id FROM approvals WHERE id = ?').get(waiting.approval_id) as { status: string; task_id: string } | undefined;
      const now = new Date().toISOString();
      if (!approval || approval.status === 'pending') continue;
      if (approval.status === 'approved') {
        // Approval is evidence for its task, not authority to resurrect stopped or reassigned work.
        this.db.transaction(() => {
          const current = this.db.prepare("SELECT metadata FROM goals WHERE id=? AND status='blocked'").get(row.id) as { metadata: string } | undefined;
          if (!current) return;
          const currentApproval = this.db.prepare('SELECT status,task_id FROM approvals WHERE id=?').get(waiting.approval_id) as { status: string; task_id: string } | undefined;
          if (currentApproval?.status !== 'approved' || currentApproval.task_id !== approval.task_id) return;
          const metadata = JSON.parse(current.metadata || '{}');
          if (metadata.operator_paused === true || JSON.stringify(metadata.awaiting_approval) !== JSON.stringify(waiting)) return;
          const run = this.db.prepare('SELECT goal_id,status,metadata FROM loop_runs WHERE id=?').get(waiting.run_id) as { goal_id: string; status: string; metadata: string } | undefined;
          if (run && JSON.parse(run.metadata || '{}').operator_paused === true) return;
          const lease = this.db.prepare('SELECT loop_run_id,status,metadata FROM worker_leases WHERE id=?').get(waiting.lease_id) as { loop_run_id: string; status: string; metadata: string } | undefined;
          const leaseMeta = JSON.parse(lease?.metadata || '{}');
          const task = this.db.prepare('SELECT status FROM tasks WHERE id=?').get(approval.task_id) as { status: string } | undefined;
          const owned = run?.goal_id === row.id && lease?.loop_run_id === waiting.run_id
            && (leaseMeta.execution_task_id ? leaseMeta.execution_task_id === approval.task_id : leaseMeta.approval_id === waiting.approval_id);
          const reason = !owned ? 'continuation_ownership_mismatch'
            : !['running', 'planning', 'verifying', 'blocked'].includes(run!.status) ? 'run_not_resumable'
            : lease?.status === 'cancelled' || task?.status === 'cancelled' ? 'worker_cancelled' : null;
          if (reason) {
            this.db.prepare("UPDATE goals SET metadata=json_set(json_remove(metadata,'$.awaiting_approval'),'$.continuation_hold',json(?)),updated_at=? WHERE id=?")
              .run(JSON.stringify({ ...waiting, reason, held_at: now }), now, row.id);
            if (run) new LoopEventService(this.db).recordEvent(waiting.run_id, 'goal_continuation_held', 'warning', reason, { goal_id: row.id, approval_id: waiting.approval_id, lease_id: waiting.lease_id });
            return;
          }
          // executeViaEngine consumes this task's stored result; it must not start another maker.
          if (!task || !['completed', 'failed'].includes(task.status)) return;
          this.db.prepare("UPDATE goals SET status='decomposed',metadata=json_set(json_remove(metadata,'$.awaiting_approval'),'$.resume_run_id',?),updated_at=? WHERE id=?")
            .run(waiting.run_id, now, row.id);
        }).immediate();
        continue;
      }
      // denied | expired: the human gate said no (or nobody answered in time)
      this.db.prepare("UPDATE goals SET status = 'failed', metadata = json_remove(metadata, '$.awaiting_approval'), updated_at = ? WHERE id = ?").run(now, row.id);
      syncWorkItemOutcome(this.db, row.id, 'failed', waiting.run_id); // PRC-3
      const reason = `approval ${approval.status}`;
      try { new LoopEventService(this.db).recordEvent(waiting.run_id, 'goal_failed', 'error', reason, { goal_id: row.id, approval_id: waiting.approval_id }); } catch { /* best-effort */ }
      try { new CommonsProposalReviewService(this.db).recordGoalOutcome(row.id, 'failed', reason); } catch { /* best-effort learning */ }
      try { recordSignalOutcome(this.db, row.id, { id: waiting.run_id, makerLeaseId: waiting.lease_id }, 'failed'); } catch { /* best-effort learning */ }
      swarmEventBus.emit('loop_completed', { loopRunId: waiting.run_id, goalId: row.id, goalType: 'doc-drift-and-small-fix-loop', mode: 'closed', status: 'failed', durationMs: 0, strategy: 'objective', startedAt: now, completedAt: now });
    }
  }

  /** True when the goal is (now) blocked on an unmet dependency; an evaluation error leaves dispatch as before. */
  private dependencyBlocked(goalId: string): boolean {
    try { return blockOnUnmetDependencies(this.db, goalId); } catch { return false; }
  }

  private scheduleNext(): void {
    // Allow tick to run even when not started (for testing)
    this.timer = setTimeout(() => this.tick(), this.pollMs);
  }

  /**
   * Load pending goals sorted by (risk desc, created_at asc).
   */
  private loadQueue(): QueueEntry[] {
    const rows = this.db.prepare(`
      SELECT id, objective, risk_class, metadata, created_at
      FROM goals
      WHERE status IN ('created', 'decomposed')
      ORDER BY
        CASE risk_class
          WHEN 'critical' THEN 4
          WHEN 'high' THEN 3
          WHEN 'medium' THEN 2
          WHEN 'low' THEN 1
          ELSE 0
        END DESC,
        created_at ASC
    `).all() as QueueEntry[];

    return rows.map((r) => ({
      ...r,
      metadata: typeof r.metadata === 'string' ? JSON.parse(r.metadata || '{}') : r.metadata,
    }));
  }

  /**
   * Execute a single goal: decompose → start loop → continue (execute workers) → certify → learn.
   * This is the FULLY AUTONOMOUS execution path — no manual intervention needed.
   * The daemon discovers findings, creates leases, executes the maker+checker, runs
   * deterministic checks, and certifies the result.
   */
  private async executeGoal(goal: QueueEntry, opts: { allowObjectiveMode: boolean; tickId?: string } = { allowObjectiveMode: false }): Promise<void> {
    let runId: string | null = null;
    let receiptMakerId: string | null = null;
    const startedAtMs = Date.now();
    // The cognitive/meta layer keys tuning by the run's loop name (loop-service getActiveLoopTuning), not by execution mode.
    let loopName = 'doc-drift-and-small-fix-loop';
    const executionMode = opts.allowObjectiveMode ? 'objective' : 'doc_drift';
    try {
      // 1. Decompose the goal if not already decomposed.
      const currentStatus = this.db.prepare('SELECT status FROM goals WHERE id = ?').get(goal.id) as { status: string } | undefined;
      if (currentStatus?.status === 'created') {
        const canSchedule = this.scheduler.canSchedule(goal.metadata);
        // RESOURCE_SCHEDULER_MODE=shadow: record what the observed capacity would decide; never changes canSchedule.
        this.scheduler.recordShadow(this.db, goal.id, goal.metadata);
        if (!canSchedule.canSchedule) {
          swarmEventBus.emit('convergence', {
            daemon: 'goal_deferred',
            goal_id: goal.id,
            reason: canSchedule.reason,
          });
          this.activeGoals.delete(goal.id);
          this.persistActiveGoals();
          return;
        }
        this.decomposer.decomposeGoalToDAG(goal.id);
      }

      // 2. Start the loop (discovers findings, creates the loop_run). A
      // qualifying self-improvement goal reaches a real maker/checker cycle
      // driven by its own objective instead of the safe doc-drift no-op —
      // see objective-loop-gate.ts for the dispatch decision made in tick().
      const resumeRunId = typeof goal.metadata?.resume_run_id === 'string' ? goal.metadata.resume_run_id : null;
      // Multi-repo: a goal whose proposal names another repo (`repo:<slug>`) runs in that repo's checkout — and never in
      // djimitflo's when the repo is not registered or EXTRA_REPOS_ENABLED is not on.
      const goalRepo = goalExtraRepo(this.db, goal.id);
      const namedRepo = goalRepoSlug(this.db, goal.id);
      if (namedRepo && !goalRepo && namedRepo.toLowerCase() !== primaryRepo().toLowerCase()) throw new Error(`REPO_NOT_REGISTERED: ${namedRepo}`);
      const repositoryPath = goalRepo?.path ?? process.env.LOOP_DAEMON_REPOSITORY_PATH;
      // Project room (COMMONS_PROJECT_ROOM_MODE=on, goals with metadata.task_profile = 'project_room' only): the read-only review
      // and plan are made before the run starts; a blocked room stops this goal's dispatch with its reason. off / shadow: no call.
      if (!resumeRunId && repositoryPath && projectRoomMode() === 'on' && roomSelected((goal.metadata ?? {}) as Record<string, unknown>)) {
        const room = await runProjectRoom(this.db, goal.id, repositoryPath, engineProfileRunner(this.db));
        if (room.status === 'blocked') throw new Error(room.reason);
      }
      const run = resumeRunId
        ? this.loops.getLoopRun(resumeRunId) // approved: continue the same run, its maker lease is prepared
        : opts.allowObjectiveMode
        // Objective mode needs a real git checkout to create worktrees; process.cwd() is /app in the
        // production image (not a repository). LOOP_DAEMON_REPOSITORY_PATH points at the checkout.
        ? this.loops.startObjectiveLoop({ goal_id: goal.id, ...(repositoryPath ? { repository_path: repositoryPath } : {}) })
        : this.loops.startDocDriftAndSmallFixLoop({ goal_id: goal.id });
      runId = run.id;
      loopName = (run as { loop_name?: string }).loop_name ?? loopName;
      // M2 (LOOP_STOP_CONDITIONS_MODE=shadow): the run's declared stop conditions, evaluated where it would go on to its maker
      // dispatch — one judgments row per run per tick; never stops anything. off: no-op (loop-stop-conditions.ts).
      if (stopConditionsMode() === 'shadow') {
        const contractStops = (run.metadata as { contract?: { stop_conditions?: unknown } } | undefined)?.contract?.stop_conditions;
        recordStopConditions(this.db, {
          runId: run.id, goalId: goal.id, loopName, tickId: opts.tickId ?? randomUUID(), run,
          declared: Array.isArray(contractStops) ? contractStops.filter((c): c is string => typeof c === 'string') : loopContractStopConditions(loopName) ?? [],
          scanBudget: DEFAULT_MAX_FINDINGS, daemonAction: run.findings.length === 0 ? 'complete_no_findings' : resumeRunId ? 'resume' : 'dispatch',
        });
      }

      // 3. Skip execution if no findings were discovered.
      if (run.findings.length === 0) {
        this.db.prepare('UPDATE goals SET status = ?, updated_at = ? WHERE id = ?')
          .run('completed', new Date().toISOString(), goal.id);
        try { recordSignalOutcome(this.db, goal.id, null, 'completed'); } catch { /* no work was executed */ }
        swarmEventBus.emit('convergence', {
          daemon: 'goal_completed',
          goal_id: goal.id,
          run_id: run.id,
          reason: 'no findings — goal completed (nothing to fix)',
          execution_mode: executionMode,
        });
        return;
      }

      swarmEventBus.emit('convergence', {
        daemon: 'goal_started',
        goal_id: goal.id,
        run_id: run.id,
        objective: goal.objective,
        active_goals: this.activeGoals.size,
        execution_mode: executionMode,
      });

      // 4. Continue the loop — creates maker+checker leases (prepared status).
      // G28+G33: the planner selects the runtime per finding based on per-runtime
      // competence (not hardcoded 'codex'). The plan is produced inside continueLoopRun.
      // A maker runtime is never inferred from a recommendation (loop-lifecycle-service): without an explicit
      // one the lease is 'manual' and every daemon goal died with MANUAL_MAKER_REQUIRES_HUMAN (seen in the
      // 2026-09-21 loop proof). LOOP_DAEMON_MAKER_RUNTIME is the operator's explicit choice, objective mode only.
      const makerRuntime = opts.allowObjectiveMode ? (process.env.LOOP_DAEMON_MAKER_RUNTIME as 'codex' | 'opencode' | 'claude' | 'gemini' | 'editor' | 'pi' | 'mock' | undefined) : undefined;
      const prepared = resumeRunId
        ? { run, leases: this.loops.listWorkerLeases(run.id) }
        : this.loops.continueLoopRun(run.id, {
          max_assignments: 1,
          max_maker_workers: 1,
          ...(makerRuntime ? { runtime: makerRuntime } : {}),
        });

      // 5. Find the prepared maker lease and execute it.
      // A run resumed after the checker's approval already has a completed maker: don't run it twice.
      // Y0b: a run resumed after an evolve sibling's approval runs that sibling (and ranks it below), even when the first
      // maker already completed — before, a completed first maker hid the approved sibling, or the sibling was dropped
      const pendingSibling = resumeRunId
        ? prepared.leases.find(l => l.role === 'maker' && l.status === 'prepared' && typeof l.metadata?.evolve_sibling_of === 'string')
        : undefined;
      // M0-A: a run resumed after its retry maker's approval reads that retry's result and evaluates it (the first maker,
      // completed with failing checks, is not re-checked, retried again or given evolve siblings). Only a retry that already
      // has an engine task: an interrupted-run recovery's fresh maker (also a retry, no task yet) runs as before.
      const pendingRetry = resumeRunId && !pendingSibling
        ? prepared.leases.find(l => l.role === 'maker' && l.status === 'prepared' && typeof l.metadata?.retry_of_maker_lease_id === 'string'
          && typeof l.metadata?.execution_task_id === 'string')
        : undefined;
      const makerAlreadyDone = resumeRunId && !pendingSibling && !pendingRetry ? prepared.leases.find(l => l.role === 'maker' && l.status === 'completed') : undefined;
      const makerLease = makerAlreadyDone ?? pendingSibling ?? pendingRetry ?? prepared.leases.find(l => l.role === 'maker' && l.status === 'prepared');
      if (!makerLease) {
        throw new Error('No prepared maker lease found after continueLoopRun');
      }

      receiptMakerId = makerLease.id;

      // 5b. E12 (LOOP_BANDIT_ENABLED): the maker species is chosen by outcome — Thompson over skill_outcomes, challengers
      // capped until they have enough runs. Y1 (operator 2026-10-01): with the bandit on it also chooses over
      // LOOP_DAEMON_MAKER_RUNTIME, which stays on the lease as the fallback when the bandit makes no choice.
      // Never on a resumed evolve sibling: its species is the point of the sibling (prod 2026-10-01: the bandit rewrote
      // remote@workstation siblings to opencode, which then ran the task twice and drifted into README/CONTRIBUTING edits).
      if (!makerAlreadyDone && !pendingSibling && !pendingRetry && (!makerRuntime || process.env.LOOP_BANDIT_ENABLED === 'true')) {
        const choice = chooseSpecies(this.db, loopName, banditSpecies());
        // D0 shadow: what a source-weighted, decaying fitness view (production + gym + merge survival) would have picked
        try { recordFitnessShadow(this.db, run.id, loopName, banditSpecies(), choice ? speciesKey(choice.species) : null); } catch { /* telemetry only */ }
        if (choice) {
          try {
            this.loops.assertRuntimeAvailable(choice.species.runtime);
            this.db.prepare(`UPDATE worker_leases SET runtime = ?, metadata = json_set(json_remove(COALESCE(metadata, '{}'), '$.model'), '$.bandit', json(?))
              WHERE id = ? AND status = 'prepared'`).run(choice.species.runtime, JSON.stringify({ reason: choice.reason, posterior: choice.posterior }), makerLease.id);
            if (choice.species.model) this.db.prepare(`UPDATE worker_leases SET metadata = json_set(metadata, '$.model', ?) WHERE id = ?`).run(choice.species.model, makerLease.id);
            (makerLease as { runtime: string }).runtime = choice.species.runtime;
            // RX-15: chosen + max_share make the propensity of this choice reconstructable for off-policy evaluation
            new LoopEventService(this.db).recordEvent(run.id, 'bandit_selected', 'info', `Maker species ${speciesKey(choice.species)}: ${choice.reason}`, { posterior: choice.posterior, chosen: speciesKey(choice.species), max_share: Number(process.env.LOOP_BANDIT_MAX_SHARE) || 0.1 });
          } catch (error) {
            try { new LoopEventService(this.db).recordEvent(run.id, 'bandit_skipped', 'warning', `Bandit choice ${speciesKey(choice.species)} not applied: ${error instanceof Error ? error.message : String(error)}`, {}); } catch { /* logging */ }
          }
        }
      }

      // GENOME_APPLY_MODE=on (genome-apply.ts): an active genome promoted by the gym rule gets its lines into this maker's
      // LOOP_WORK.md — oracle lanes and its trialled species only, 10 % per-goal holdout, receipt on the lease. off/shadow: no-op.
      const applyGenome = (leaseId: string) => { try { applyGenomeToLease(this.db, { runId: run.id, goalId: goal.id, loopName, leaseId }); } catch { /* never blocks a maker */ } };
      if (!makerAlreadyDone && !pendingRetry) applyGenome(makerLease.id); // a retry got its genome when it was prepared
      // D2: attribute the maker to its strategy genome (lease stamp → outcomes, merge survival); GENOME_APPLY_MODE=shadow logs
      // what an active genome would inject; =on injects (above), so its delivery is always checked (a holdout maker is undelivered).
      if (!makerAlreadyDone && !pendingRetry) try {
        const lease = this.db.prepare('SELECT runtime, json_extract(metadata, \'$.model\') AS model FROM worker_leases WHERE id = ?').get(makerLease.id) as { runtime: string; model: string | null } | undefined;
        const strategy = lease ? strategyGenomeFor(this.db, lease.runtime, lease.model) : null;
        // AG-trace gap A (SKILL_ROUTE_MODE shadow|on): the genome is this maker's strategy only if its lines are in the maker's
        // LOOP_WORK.md (the gym fire check); otherwise it is recorded as undelivered and earns no credit anywhere (off: today)
        const delivery = strategy && (skillRouteMode() !== 'off' || genomeApplyMode() === 'on') ? genomeDelivery(this.db, strategy, this.assignmentText(makerLease.id)) : null;
        if (strategy && delivery && !delivery.delivered) {
          this.db.prepare("UPDATE worker_leases SET metadata = json_set(json_remove(COALESCE(NULLIF(metadata, ''), '{}'), '$.genome_id'), '$.genome_undelivered', json(?)) WHERE id = ?")
            .run(JSON.stringify({ genome_id: strategy.id, genome_lines: delivery.genome_lines, genome_lines_found: delivery.genome_lines_found, goal_sha256: delivery.goal_sha256, reason: delivery.reason }), makerLease.id);
          new LoopEventService(this.db).recordEvent(run.id, 'genome_undelivered', 'info', `Genome ${strategy.id}: ${delivery.reason}; not credited`, { genome_id: strategy.id, maker_lease_id: makerLease.id, genome_lines: delivery.genome_lines, genome_lines_found: delivery.genome_lines_found });
        } else if (strategy) {
          this.db.prepare("UPDATE worker_leases SET metadata = json_set(COALESCE(NULLIF(metadata, ''), '{}'), '$.genome_id', ?) WHERE id = ?").run(strategy.id, makerLease.id);
          if (delivery) this.db.prepare("UPDATE worker_leases SET metadata = json_set(metadata, '$.genome_delivery', json(?)) WHERE id = ?")
            .run(JSON.stringify({ delivered: true, genome_lines: delivery.genome_lines, genome_lines_found: delivery.genome_lines_found, goal_sha256: delivery.goal_sha256 }), makerLease.id);
        }
        if (strategy && process.env.GENOME_APPLY_MODE === 'shadow' && strategy.lines.length) new LoopEventService(this.db).recordEvent(run.id, 'genome_apply_shadow', 'info',
          `Genome ${strategy.id} would add ${strategy.lines.length} strategy line(s) to this maker`, { genome_id: strategy.id, lines: strategy.lines, maker_lease_id: makerLease.id });
      } catch { /* attribution is best-effort */ }
      // capability factory (CAPABILITY_FACTORY_MODE=on): the species chosen above is the run's `specialist` (no-op otherwise)
      if (!makerAlreadyDone && !pendingRetry) try { recordFactorySpecialist(this.db, run.id, makerLease.id); } catch { /* attribution is best-effort */ }

      // 6. Execute the maker (runs the runtime — codex/opencode/pi).
      const mutationLane = Object.keys(mutationCheckEnv(this.db, goal.id)).length > 0;
      const makerTimeout = daemonMakerTimeoutMs(mutationLane);
      // strengthening a thin test to kill surviving mutants legitimately adds more lines (prod: 23-line test → 276 diff lines)
      // a dead-code removal is mostly deleted lines (units are <= 1 500); its gate checks adds <= 10 % of removed
      // a finding fix is one file, <= 30 changed lines (its gate); 60 leaves room for diff headers
      // an advisory bump rewrites lockfile lines of the package and its dependencies (package files only, its check)
      const makerDiffMax = mutationLane ? 400 : Object.keys(deadCodeCheckEnv(this.db, goal.id)).length ? 2_000
        : Object.keys(findingFixCheckEnv(this.db, goal.id)).length ? FINDING_FIX_DIFF_MAX : advisoryGoalRefs(this.db, goal.id) ? ADVISORY_DIFF_MAX : 200;
      if (!makerAlreadyDone) await this.loops.executeWorker(run.id, {
        lease_id: makerLease.id,
        timeout_ms: makerTimeout,
        diff_max_lines: makerDiffMax,
        skip_permissions: Boolean(process.env.RUNTIME_ALLOW_SKIP_PERMISSIONS),
      });

      // 7. Run deterministic checks (test, lint, type-check).
      let activeMakerLease = makerLease;
      try {
        const checks = await this.loops.runDeterministicChecks(run.id, {
          lease_id: makerLease.id,
          ...daemonCheckOptions(process.env, goalRepo),
        });

        // 8. If checks fail, retry once (G3 feedback law).
        if (checks.run.status === 'blocked' && !pendingRetry) {
          try {
            const retry = this.loops.retryLoopRun(run.id, { maker_lease_id: makerLease.id });
            const retryMaker = retry.retry_maker;
            applyGenome(retryMaker.id); // a fresh LOOP_WORK.md: same goal, same arm
            const retryInput = { lease_id: retryMaker.id, timeout_ms: makerTimeout, diff_max_lines: makerDiffMax, skip_permissions: Boolean(process.env.RUNTIME_ALLOW_SKIP_PERMISSIONS) };
            try {
              await this.loops.executeWorker(run.id, retryInput);
            } catch (error) {
              // a retry needs its own approval; it used to be dropped here silently. D4: inherit only under the strict rule.
              if (!/APPROVAL_REQUIRED/.test(error instanceof Error ? error.message : String(error))) throw error;
              if (!(await this.inheritApproval(run.id, retryMaker.id))) {
                // M0-A (prod 30 d: 13 of 76 retry makers): not inheritable was swallowed by the catch below, so the goal failed
                // while the approval stayed pending and an approved retry later ran with nobody reading its result. Wait on it,
                // like the reviewer path; the resumed run evaluates the retry (pendingRetry above).
                if (this.blockForApproval(goal, run.id, 'maker', retryMaker.id)) return;
                throw error;
              }
              await this.loops.awaitWorkerExecution(retryMaker.id);
              await this.loops.executeWorker(run.id, retryInput);
            }
            await this.loops.runDeterministicChecks(run.id, {
              lease_id: retryMaker.id,
              ...daemonCheckOptions(process.env, goalRepo),
            });
            activeMakerLease = retryMaker;
            receiptMakerId = retryMaker.id;
          } catch { /* best-effort retry */ }
        }
      } catch { /* best-effort: checks are not fatal for the daemon */ }

      // SI-A: graded executed fitness of a maker (shadow, idempotent, never throws; off = no-op)
      // R2 (FAIL_BEFORE_PASS_AFTER_MODE=shadow): then the fail-before/pass-after check, reusing the graded mutant kills
      const grade = (leaseId: string) => {
        try { recordMakerGraded(this.db, run.id, leaseId); } catch { /* evidence only */ }
        try { recordFailBeforePassAfter(this.db, run.id, leaseId); } catch { /* evidence only */ }
      };
      grade(activeMakerLease.id); // right after its checks, while the worktree is the maker's

      // 8a. Evolve (E13, LOOP_EVOLVE_ENABLED, test-gap goals only): sibling makers of other species on the same objective;
      // the fittest (computed in code) stays the only non-superseded maker and goes on to the reviewers.
      // Y1: never a sibling of the species the bandit already chose as the first maker (it would run the same work twice)
      const primary = this.db.prepare("SELECT runtime, json_extract(metadata, '$.model') AS model FROM worker_leases WHERE id = ?").get(makerLease.id) as { runtime: string; model: string | null } | undefined;
      const candidates = (!makerAlreadyDone && !pendingSibling && !pendingRetry && evolveEligible(this.db, goal.id) ? evolveSpecies() : [])
        .filter((sp) => !(primary && sp.runtime === primary.runtime && (sp.model ?? null) === (primary.model ?? null)));
      // X1 (EFFORT_SIBLING_RANDOMISE, acting): arm 'off' of the goal-id hash gets no sibling; arm 'on' is today's behaviour
      const species = candidates.length && siblingRandomiseEnabled() && assignSiblingArm(this.db, run.id, goal.id) === 'off' ? [] : candidates;
      // EVC effort controller (EFFORT_CONTROLLER_MODE=shadow): records what it would pick; changes nothing
      recordEffortSibling(this.db, run.id, loopName, candidates, species);
      if (species.length) {
        receiptMakerId = null; // No actor can be credited before sibling selection settles.
        const contenders = [activeMakerLease.id];
        for (const sp of species) {
          try {
            const sibling = this.loops.retryLoopRun(run.id, { maker_lease_id: makerLease.id, sibling: true, runtime: sp.runtime as never, ...(sp.model ? { model: sp.model } : {}) }).retry_maker;
            applyGenome(sibling.id); // only when the sibling is the genome's trialled species
            // Ranked even if it crashes below: creating it superseded the first maker, and selection must be able to undo that.
            contenders.push(sibling.id);
            const siblingInput = { lease_id: sibling.id, timeout_ms: makerTimeout, diff_max_lines: makerDiffMax, skip_permissions: Boolean(process.env.RUNTIME_ALLOW_SKIP_PERMISSIONS) };
            try {
              await this.loops.executeWorker(run.id, siblingInput);
            } catch (error) {
              // N6: a sibling is a maker, so it needs its own approval and used to fail here every time. In an auto-approved
              // lane (J5) it gets the same one-file scope and the same rule decision; anywhere else it still fails.
              if (!/APPROVAL_REQUIRED/.test(error instanceof Error ? error.message : String(error))
                || !((await this.autoApproveSibling(run.id, makerLease.id, sibling.id)) || (await this.inheritApproval(run.id, sibling.id)))) throw error;
              // a remote host may take up to REMOTE_MAKER_QUEUE_TIMEOUT_MS + REMOTE_MAKER_TIMEOUT_MS; the 11-min default gave up on
              // both first workstation makers (prod 2026-09-27: patches arrived at +13 and +26 min, after the run was blocked)
              // prod 2026-10-01: right after an automatic approval the engine had not yet marked the sibling's task running,
              // so the wait returned at once and the read-back hit LOOP_WORKER_EXECUTION_IN_PROGRESS — 4/4 goals failed while
              // their runs went on. An execution in progress is waited for (bounded), not a failure.
              for (let attempt = 0; ; attempt++) {
                await this.loops.awaitWorkerExecution(sibling.id, sp.runtime === 'remote' ? remoteMakerWaitMs() + 60_000 : undefined);
                try { await this.loops.executeWorker(run.id, siblingInput); break; } // returns the result of the approved execution
                catch (waitError) {
                  if (attempt >= 3 || !/LOOP_WORKER_EXECUTION_IN_PROGRESS/.test(waitError instanceof Error ? waitError.message : String(waitError))) throw waitError;
                }
              }
            }
            await this.loops.runDeterministicChecks(run.id, { lease_id: sibling.id, ...daemonCheckOptions(process.env, goalRepo) });
          } catch (error) {
            // Y0b (prod 2026-09-30 16:17/18:29): a sibling that still needs a human approval is not a failed sibling — the
            // run used to conclude 'no winner' at once and the approval arrived after the proposal was labelled regressed.
            // Propagate it: executeGoal parks the goal on that approval, and the resumed run ranks the sibling.
            if (/APPROVAL_REQUIRED/.test(error instanceof Error ? error.message : String(error))) throw error;
            try { new LoopEventService(this.db).recordEvent(run.id, 'evolve_sibling_failed', 'warning', `Evolve sibling ${sp.runtime}${sp.model ? `@${sp.model}` : ''} failed: ${error instanceof Error ? error.message : String(error)}`, { goal_id: goal.id }); } catch { /* logging */ }
          }
        }
        for (const id of contenders) grade(id); // SI-A (GRADED_FITNESS_MODE=shadow): kill share per gate-passing maker
        const winnerId = contenders.length > 1 ? selectEvolveWinner(this.db, run.id, contenders) : null;
        const winner = winnerId ? this.db.prepare('SELECT * FROM worker_leases WHERE id = ?').get(winnerId) as typeof activeMakerLease | undefined : undefined;
        if (winner) activeMakerLease = { ...activeMakerLease, id: winner.id, runtime: winner.runtime };
      } else if (pendingSibling) {
        // Y0b: the approved sibling just ran; rank it against the makers of the first pass instead of spawning new siblings
        const contenders = prepared.leases.filter(l => l.role === 'maker').map(l => l.id);
        for (const id of contenders) grade(id); // SI-A (GRADED_FITNESS_MODE=shadow): kill share per gate-passing maker
        const winnerId = contenders.length > 1 ? selectEvolveWinner(this.db, run.id, contenders) : null;
        const winner = winnerId ? this.db.prepare('SELECT * FROM worker_leases WHERE id = ?').get(winnerId) as typeof activeMakerLease | undefined : undefined;
        if (winner) activeMakerLease = { ...activeMakerLease, id: winner.id, runtime: winner.runtime };
      }

      receiptMakerId = activeMakerLease.id;

      // 8b. Dispatch the checker — gated, off by default. Checker leases are
      // always created with runtime:'manual' (loop-lifecycle-service.ts),
      // independent of whatever runtime the maker used — by design, code
      // review requires a human today. Without this, no maker-completed run
      // has ever had an accepted checker verdict: verifyLoopRun()'s
      // checker_verdict gate could never pass, allGatesPass was always
      // false, and closeLoop() (gated on allGatesPass) was never even
      // reached — the real reason loop_learning_closures stayed near-empty.
      // Found 2026-09-20/21, and explicitly confirmed with the user this is
      // a real autonomy expansion (removes human review from verification),
      // not a bug fix — so it stays off unless LOOP_DAEMON_AUTOMATED_CHECKER_ENABLED
      // is set, using the same runtime as whichever maker attempt actually
      // ran (self-review, not an independent reviewer — the simplest
      // automatable option, chosen deliberately over inventing a second
      // "reviewer runtime" concept). executeChecker() already auto-discovers
      // the current prepared checker lease (correctly picking up a retry's
      // checker lease) and already writes the real checkpoint/trace-span/
      // manifest evidence closeLoop() requires — no new writer needed.
      // prod 2026-10-01..07 (47 checker_dispatch_failed in 7 days): reviewers were dispatched after a maker that had already
      // failed (35× CHECKER_MAKER_NOT_COMPLETED — a cascade, not a second failure), the 'checker' pick took the first prepared
      // checker, i.e. the failed first maker's, not the evolve winner's (run 4418f34d: the winner was never reviewed), and a remote winner made
      // the reviewer 'remote' too, a maker-only executor that needs a model (19 reviewers failed "remote maker needs model").
      const activeMakerStatus = (this.db.prepare('SELECT status FROM worker_leases WHERE id = ?').get(activeMakerLease.id) as { status: string } | undefined)?.status;
      // OLLAMA_OUTAGE_FALLBACK_RUNTIME: a fallback maker's reviewers are dispatched on its original runtime; executeChecker applies the fallback
      const makerFallbackFrom = (this.db.prepare("SELECT json_extract(metadata, '$.runtime_fallback.from') AS f FROM worker_leases WHERE id = ?").get(activeMakerLease.id) as { f: string | null } | undefined)?.f;
      const reviewerRuntime = activeMakerLease.runtime === 'remote' ? process.env.LOOP_DAEMON_MAKER_RUNTIME : makerFallbackFrom ?? activeMakerLease.runtime;
      const reviewerSkip = activeMakerStatus === 'failed' || activeMakerStatus === 'cancelled' ? `maker ${activeMakerLease.id} is ${activeMakerStatus}`
        : !reviewerRuntime || reviewerRuntime === 'remote' ? 'the maker ran remote and LOOP_DAEMON_MAKER_RUNTIME names no local reviewer runtime' : null;
      if (process.env.LOOP_DAEMON_AUTOMATED_CHECKER_ENABLED === 'true' && reviewerSkip) {
        try { new LoopEventService(this.db).recordEvent(run.id, 'checker_dispatch_skipped', 'info', `Automated reviewers not dispatched: ${reviewerSkip}.`, { goal_id: goal.id, maker_lease_id: activeMakerLease.id }); } catch { /* logging */ }
      } else if (process.env.LOOP_DAEMON_AUTOMATED_CHECKER_ENABLED === 'true') {
        const runtime = reviewerRuntime as 'codex' | 'opencode' | 'claude' | 'gemini' | 'editor' | 'pi' | 'mock';
        const leaseDone = (role: string) => Boolean(this.db.prepare("SELECT 1 FROM worker_leases WHERE loop_run_id = ? AND role = ? AND status = 'completed' LIMIT 1").get(run.id, role));
        // the reviewer of the maker that goes on (retry or evolve winner), newest first; none → executeChecker's own discovery
        const reviewerFor = (role: string) => (this.db.prepare(`SELECT id FROM worker_leases WHERE loop_run_id = ? AND role = ? AND status = 'prepared'
          ORDER BY json_extract(metadata, '$.maker_lease_id') IS ? DESC, created_at DESC LIMIT 1`).get(run.id, role, activeMakerLease.id) as { id: string } | undefined)?.id;
        // LOOP_REVIEWER_RETRY_ENABLED: a reviewer whose runtime gave out gets ONE fresh lease for the same maker before the
        // gates are evaluated; the verdict is still required (gates unchanged), this only re-attempts obtaining one.
        const freshReviewerAfterRuntimeFailure = (role: 'checker' | 'security_checker', leaseId: string): string | undefined => {
          if (process.env.LOOP_REVIEWER_RETRY_ENABLED !== 'true') return undefined;
          const failed = this.db.prepare('SELECT status, finding_id, metadata FROM worker_leases WHERE id = ?').get(leaseId) as { status: string; finding_id: string | null; metadata: string } | undefined;
          const meta = JSON.parse(failed?.metadata || '{}') as Record<string, unknown>;
          if (!failed || !reviewerRetryable(role, failed.status, meta.failure_reason)) return undefined;
          if (meta.retry_of) return undefined; // already the retry: a second failure fails the run as before
          if (this.db.prepare("SELECT 1 FROM worker_leases WHERE loop_run_id = ? AND json_extract(metadata, '$.retry_of') = ? LIMIT 1").get(run.id, leaseId)) return undefined;
          const id = randomUUID();
          new WorkerLeaseRepo(this.db).insert({
            id, loopRunId: run.id, role, runtime: 'manual', findingId: failed.finding_id ?? '', worktreePath: null, branchName: null, now: new Date().toISOString(),
            metadata: {
              maker_lease_id: meta.maker_lease_id, retry_of: leaseId, retry_reason: meta.failure_reason,
              // F2: a randomised checker's retry keeps its arm and model (only the checker ever carries them)
              ...(role === 'checker' && meta.checker_family_arm ? Object.fromEntries(['model', 'checker_family_arm', 'checker_family_version', 'checker_model_id', 'checker_model_family', 'maker_model_family']
                .filter((k) => meta[k] !== undefined).map((k) => [k, meta[k]])) : {}),
              ...(role === 'checker' ? { requires_independent_review: true } : { requires_security_review: true, ...(meta.high_risk_reason ? { high_risk_reason: meta.high_risk_reason } : {}) }),
            },
          });
          try { new LoopEventService(this.db).recordEvent(run.id, 'reviewer_retry_dispatched', 'info', `${role} lease ${leaseId} gave out (${String(meta.failure_reason).slice(0, 120)}); one fresh ${role} lease ${id}.`, { goal_id: goal.id, retry_of: leaseId, lease_id: id, maker_lease_id: meta.maker_lease_id }); } catch { /* logging */ }
          return id;
        };
        const dispatch = async (role: 'checker' | 'security_checker', leaseId?: string): Promise<boolean> => {
          try {
            await this.loops.executeChecker(run.id, { ...(leaseId ? { lease_id: leaseId } : {}), runtime, timeout_ms: daemonReviewerTimeoutMs() });
            const retryLeaseId = leaseId ? freshReviewerAfterRuntimeFailure(role, leaseId) : undefined;
            if (retryLeaseId) await this.loops.executeChecker(run.id, { lease_id: retryLeaseId, runtime, timeout_ms: daemonReviewerTimeoutMs() });
          } catch (error) {
            // A reviewer is a worker too: the execution engine asks a human before it runs. That is a wait, not a failure
            // (previously swallowed here, so the run was verified without a verdict and failed).
            if (error instanceof Error && error.message === 'LOOP_WORKER_APPROVAL_REQUIRED' && this.blockForApproval(goal, run.id, role)) return true;
            // Best-effort otherwise (verifyLoopRun's verdict gates reflect reality below) — but never silently:
            // a swallowed dispatch error made the 2026-09-21 loop proof undiagnosable.
            try {
              new LoopEventService(this.db).recordEvent(run.id, 'checker_dispatch_failed', 'warning',
                `Automated ${role} dispatch failed: ${error instanceof Error ? error.message : String(error)}`, { goal_id: goal.id });
            } catch { /* logging must never break the daemon */ }
          }
          return false;
        };
        // A run resumed after a reviewer's approval already has the earlier reviewer's verdict: don't dispatch it twice.
        const checkerLease = reviewerFor('checker');
        // F2 (CHECKER_FAMILY_RANDOMISE=on, acting): an oracle-lane goal's checker runs on the default (same) or on
        // CHECKER_CROSS_MODEL (cross) by sha256 of the goal id; opencode only (the model is an opencode provider/model)
        // OLLAMA_OUTAGE_FALLBACK_RUNTIME on: assignment suspended — arm 'fallback_suspended' on the lease, never counted in F2
        if (checkerLease && !leaseDone('checker') && checkerFamilyEnabled() && runtime === 'opencode' && evolveEligible(this.db, goal.id)) {
          if (effectiveFallbackRuntime(this.db)) this.db.prepare("UPDATE worker_leases SET metadata = json_set(COALESCE(NULLIF(metadata, ''), '{}'), '$.checker_family_arm', ?) WHERE id = ?").run(F2_SUSPENDED_ARM, checkerLease);
          else try { assignCheckerFamily(this.db, run.id, goal.id, checkerLease, runtime); } catch { /* unassigned: the checker runs as today */ }
        }
        if (!leaseDone('checker') && await dispatch('checker', checkerLease)) return;
        // The security reviewer is a separate, higher autonomy step (removes human security review): its own flag.
        if (process.env.LOOP_DAEMON_AUTOMATED_SECURITY_CHECKER_ENABLED === 'true' && !leaseDone('security_checker')) {
          const security = reviewerFor('security_checker');
          const checkers = reviewerStrategyBounded() ? (this.db.prepare(`SELECT id, role, status, metadata FROM worker_leases WHERE loop_run_id = ? AND role = 'checker'
            AND (json_extract(metadata, '$.maker_lease_id') IS NULL OR json_extract(metadata, '$.maker_lease_id') = ?) ORDER BY rowid`).all(run.id, activeMakerLease.id) as Array<{ id: string; role: string; status: string; metadata: string }>)
            .map((l) => ({ ...l, metadata: JSON.parse(l.metadata || '{}') as AttributionLease['metadata'] })) : [];
          const checkerNoVerdict = checkers.length > 0 && !checkers.some((l) => l.status === 'completed' && DECISIVE_VERDICTS.includes(String(l.metadata.verdict)));
          if (security && checkerNoVerdict) {
            try {
              new LoopEventService(this.db).recordEvent(run.id, 'security_checker_dispatch_skipped', 'info', 'Security checker not dispatched: the checker has no verdict, so the checker_verdict gate cannot pass (LOOP_REVIEWER_STRATEGY=bounded).',
                { goal_id: goal.id, maker_lease_id: activeMakerLease.id, security_lease_id: security, strategy: 'bounded', checker_sub_reason: reviewerSubReason(checkers[checkers.length - 1], false) });
            } catch { /* logging */ }
          } else if (security && await dispatch('security_checker', security)) return;
        }
      }

      // 9-. A reviewer still running belongs to another pass over this run (e.g. an approval resume); verifying now
      // fails its verdict gate and records a false 'regressed'. That pass verifies when its reviewer finishes.
      const reviewerRunning = this.db.prepare("SELECT 1 FROM worker_leases WHERE loop_run_id = ? AND role IN ('checker', 'security_checker') AND status = 'running' LIMIT 1").get(run.id);
      if (reviewerRunning) {
        try {
          new LoopEventService(this.db).recordEvent(run.id, 'verify_deferred', 'info', 'Verification deferred: a reviewer lease is still running.', { goal_id: goal.id });
        } catch { /* logging must never break the daemon */ }
        return;
      }

      // 9. Verify the run (G3.4 convergence verification).
      const verification = this.loops.verifyLoopRun(run.id);
      // Completion (goal/run status, draft PR, learning closure) keeps the strict every-gate-'pass' rule.
      const allGatesPass = verification.gates.length > 0 && verification.gates.every(gatePassesStrict);
      // P0-8: what learners record (cognitive episode, proposal outcome, skill_outcomes/bandit, model-call ledger, gaps) uses
      // certification's rule — a skipped security review on a non-high-risk run passes — as outcome_credits already does.
      const outcomeVerified = allGatesPassed(verification.gates);

      // 9a. Feed the cognitive layer: it only learns from 'loop_completed' bus events, which were
      // previously sent solely by the human-approval completeLoopRun() route — so it stayed at 0
      // episodes. Emit one per executed run (recordEpisode dedupes on loopRunId).
      swarmEventBus.emit('loop_completed', {
        loopRunId: run.id,
        goalId: goal.id,
        goalType: loopName,
        mode: 'closed',
        status: outcomeVerified ? 'completed' : 'failed',
        durationMs: Date.now() - startedAtMs,
        strategy: executionMode,
        startedAt: new Date(startedAtMs).toISOString(),
        completedAt: new Date().toISOString(),
      });

      // 9a'. What the run achieved is the proposal's outcome (feeds the source bandit + panel calibration).
      try {
        const linked = this.db.prepare('SELECT improvement_id FROM goals WHERE id = ?').get(goal.id) as { improvement_id: string | null } | undefined;
        if (linked?.improvement_id) new SelfImprovementService(this.db).recordOutcome(linked.improvement_id, outcomeVerified ? 'verified' : verificationFailureOutcome(this.db, activeMakerLease.id, verification.gates));
      } catch { /* best-effort learning */ }

      // 9a'+. Attributable outcome (OUTCOME_ATTRIBUTION_ENABLED): maker / reviewer / environment failure or verified, recorded
      // once per run before the maker outcome below, so maker-side learners can leave reviewer/env failures out.
      // E2: a gate without evidence is passed on too, so an unknown-only run is never attributed 'verified' (it lands on environment/reviewer)
      // L1 M6/M7 (SKILL_ROUTE_MODE shadow|on): the daemon's check exit codes and this verdict settle the maker's skill attempt
      // before the credits below are written (no-op when off or no skill was selected)
      let skillRoute: ReturnType<typeof settleSkillRoute> = null;
      try { skillRoute = settleSkillRoute(this.db, run.id, activeMakerLease.id, outcomeVerified); } catch { /* evidence only */ }
      recordOutcomeAttribution(this.db, run.id, activeMakerLease.id, verification.gates.filter((g) => g.status === 'fail' || g.status === 'unknown').map((g) => g.name));

      // 9a''. Heritability (E10): each run is one outcome of its maker "skill" (loop × runtime) — the fitness signal the
      // skill-evolution engine and a later runtime bandit select on. Before this, skill_outcomes only got manual API writes.
      try {
        const maker = this.db.prepare('SELECT id, runtime, metadata FROM worker_leases WHERE id = ?').get(activeMakerLease.id) as { id: string; runtime: string; metadata: string } | undefined;
        const leaseMeta = maker ? JSON.parse(maker.metadata || '{}') as { model?: unknown; genome_id?: unknown; genome_undelivered?: { genome_id?: unknown }; graded?: unknown; runtime_usage?: { total_tokens?: unknown }; runtime_fallback?: unknown; effective_runtime?: unknown; effective_model?: unknown; genome_apply?: unknown } : {};
        // OLLAMA_OUTAGE_FALLBACK_RUNTIME: a fallback maker is its own species (loop-maker:<lane>:claude), tagged for experiment exclusion
        // P0-7: an engine fallback (effective_runtime on the lease) is attributed to the runtime that ran, with its model (unknown = none)
        const leaseRuntime = leaseMeta.runtime_fallback && maker ? maker.runtime : activeMakerLease.runtime;
        const ran = leaseRanOn(leaseRuntime, leaseMeta);
        const makerRuntime = ran.runtime;
        const meta = { ...leaseMeta, model: ran.model ?? undefined };
        const skills = new SkillEvolutionEngine(this.db); // ensures skill_outcomes exists
        // an extra repo's outcomes carry a `repo:<slug>:` prefix, so no primary-repo fitness / bandit view ever counts them
        const skillId = `${repoSkillPrefix(goalRepo)}loop-maker:${loopName}:${makerRuntime}`;
        // Y2: the strategy genome this maker ran with (template + examples + sealed rules), on the lease and the outcome
        const genome = runGenome(this.db, run.id);
        this.db.prepare("UPDATE worker_leases SET metadata = json_set(COALESCE(NULLIF(metadata, ''), '{}'), '$.genome', json(?)) WHERE id = ?").run(JSON.stringify(genome), activeMakerLease.id);
        // ACE-001: the arm and injected items of this maker's assignment, on the lease and as `ace-001-arm:<RS>` on the outcome
        const ace = runAce001(this.db, run.id);
        if (ace) this.db.prepare("UPDATE worker_leases SET metadata = json_set(COALESCE(NULLIF(metadata, ''), '{}'), '$.ace_001', json(?)) WHERE id = ?").run(JSON.stringify(ace), activeMakerLease.id);
        // STE-001: the template arm of this maker's assignment, on the lease and as `ste-001-arm:<0|1>` on the outcome
        const ste = runSte001(this.db, run.id);
        if (ste) this.db.prepare("UPDATE worker_leases SET metadata = json_set(COALESCE(NULLIF(metadata, ''), '{}'), '$.ste_001', json(?)) WHERE id = ?").run(JSON.stringify(ste), activeMakerLease.id);
        // OMEGA slice 1 (record-only, no gate reads it): the factory capabilities this maker was shown, as `capability:<id>@<version>`
        // refs; exactly one also becomes the lease's capability_id (competence per capability, meta-evolution dormancy)
        const capabilityIds = genome.capability_ids;
        // L1 M7: with the skill route on or in shadow a merely shown capability earns nothing (historical rows stay); the lease's
        // capability_id is set only by a credited skill attempt below
        const routeOn = skillRouteMode() !== 'off';
        const skillCredited = skillRoute !== null && skillRouteCreditable(skillRoute);
        if (skillCredited) this.db.prepare('UPDATE worker_leases SET capability_id = ? WHERE id = ? AND capability_id IS NULL').run(skillRoute!.capability_id, activeMakerLease.id);
        if (!routeOn && capabilityIds.length === 1) this.db.prepare('UPDATE worker_leases SET capability_id = ? WHERE id = ? AND capability_id IS NULL')
          .run(capabilityIds[0].slice(0, capabilityIds[0].lastIndexOf('@')), activeMakerLease.id);
        // One outcome per run: two daemon passes can finish the same run.
        const firstPass = !this.db.prepare('SELECT 1 FROM skill_outcomes WHERE skill_id = ? AND task_id = ? AND agent_id = ? LIMIT 1').get(skillId, run.id, activeMakerLease.id);
        // B29: the maker's model call in the ledger, with the experiment arms it ran in (opencode/remote runtime_usage; missing = null)
        if (firstPass) recordMakerCall(this.db, { runId: run.id, goalId: goal.id, loopName, runtime: makerRuntime, meta, ace, ste, durationMs: Date.now() - startedAtMs, ok: outcomeVerified });
        if (firstPass) skills.recordOutcome(skillId, {
          success: outcomeVerified,
          tokensUsed: Number(meta.runtime_usage?.total_tokens) || 0,
          durationMs: Date.now() - startedAtMs,
          domain: loopName,
          taskId: run.id,
          agentId: activeMakerLease.id,
          // §16 step 9: identity of the template + examples + sealed rules + strategy genome this maker ran with
          skillContentHash: skillContentHash(genome, typeof meta.genome_id === 'string' ? meta.genome_id : null),
          ...(capabilityIds.length ? { skillVersion: capabilityIds.join(',') } : {}),
          ...(skillCredited ? { capabilityId: skillRoute!.capability_id, artifactDigest: skillRoute!.artifact_digest } : {}),
          ...(typeof meta.model === 'string' ? { model: meta.model } : {}),
          evidenceRefs: [`loop_run:${run.id}`, `genome:${genome.id}`, ...(typeof meta.genome_id === 'string' ? [`strategy_genome:${meta.genome_id}`] : []), ...verification.gates.filter(g => g.status !== 'pass').map(g => `gate:${g.name}:${g.status}`),
            // RX-3: why a failed run failed (infra / no change / regressed) — the bandit counts all three as 0 today
            ...(outcomeVerified ? [] : [`outcome_class:${verificationFailureOutcome(this.db, activeMakerLease.id, verification.gates)}`]),
            ...leaseGradedRefs(meta), // SI-A: graded:<score>, graded_kind, graded_lane when the maker was graded
            ...(ace ? [`ace-001-arm:${ace.arm}`] : []), ...(ste ? [`ste-001-arm:${ste.arm}`] : []), ...(meta.runtime_fallback ? [FALLBACK_REF] : []),
            ...(ran.runtime !== leaseRuntime ? [`requested_runtime:${leaseRuntime}`] : []), ...capabilityIds.map((c) => `capability:${c}`),
            ...(typeof meta.genome_undelivered?.genome_id === 'string' ? [`strategy_genome_undelivered:${meta.genome_undelivered.genome_id}`] : []),
            ...genomeApplyRefs(meta), // GENOME_APPLY_MODE=on: genome-apply:<treatment|holdout|undelivered>:<genome id>
            ...(skillRoute ? [`skill_route:${skillRoute.arm}:${skillRouteOutcomeState(skillRoute)}`, `skill:${skillRoute.capability_id}@${skillRoute.version}`] : [])],
        });
        // GENOME_APPLY_MODE=on: a delivered genome far below its holdout goes back to 'retired' (never promotes; off/shadow: no-op)
        if (firstPass) genomeApplyRetireCheck(this.db);
      } catch { /* best-effort learning */ }

      // 9a'''. K2 (KNOWLEDGE_GAP_MODE=shadow): a failure signature recurring >= 3x in 14 d becomes one knowledge gap (never throws)
      if (!outcomeVerified) recordFailureGaps(this.db);

      // 9b. Record the certified outcome; hand verified work to a human.
      if (allGatesPass) {
        try { new CommonsProposalReviewService(this.db).recordGoalOutcome(goal.id, 'completed', `run ${run.id} certified`); } catch { /* best-effort learning */ }
        // G4: hand verified work to a human as a draft PR (default off; records draft_pr_failed on any problem).
        try { await new LoopDraftPrService(this.db).openForRun(run.id); } catch { /* never fail the daemon over a PR */ }
        // M1 (29-10): the loop-learning closure (vacuous eval + unconsumed work items) is retired; stored closures stay readable.
      }

      // 10. Update goal + run status.
      const goalStatus = allGatesPass ? 'completed' : 'failed';
      const runStatus = allGatesPass ? 'completed' : 'blocked';
      this.db.prepare('UPDATE goals SET status = ?, updated_at = ? WHERE id = ?')
        .run(goalStatus, new Date().toISOString(), goal.id);
      this.db.prepare('UPDATE loop_runs SET status = ?, updated_at = ? WHERE id = ?')
        .run(runStatus, new Date().toISOString(), run.id);
      // A failed verdict is a normal end to verification. Bind the receipt to the maker that settled this run.
      try { recordSignalOutcome(this.db, goal.id, { id: run.id, makerLeaseId: activeMakerLease.id }, goalStatus); } catch { /* best-effort learning */ }
      // PRC-3 (WORK_ITEM_OUTCOME_SYNC): the source work item learns the outcome (done / blocked + pr_url, run_id); never throws
      syncWorkItemOutcome(this.db, goal.id, allGatesPass ? 'completed' : 'failed', run.id);
      // project room: candidate knowledge only after an independently certified outcome (candidates, never promoted here)
      if (allGatesPass) { try { proposeRoomCandidates(this.db, goal.id); } catch { /* candidates are best-effort */ } }
      if (runStatus === 'blocked') {
        try { cancelPreparedLeasesOfBlockedRun(this.db, run.id); } catch { /* best-effort: the orphan cleanup still settles them */ }
      }

      swarmEventBus.emit('convergence', {
        daemon: 'goal_completed',
        goal_id: goal.id,
        run_id: run.id,
        certified: allGatesPass,
        gates: verification.gates.map(g => `${g.name}:${g.status}`),
        execution_mode: executionMode,
      });

    } catch (error) {
      if (runId && error instanceof Error && error.message === 'LOOP_WORKER_APPROVAL_REQUIRED' && this.blockForApproval(goal, runId)) return;
      // A dependency that became unmet after the pre-dispatch check (decompose/startLoop assert it again) is a wait, not a failure.
      if (error instanceof Error && error.message.startsWith('GOAL_DEPENDENCY_') && this.dependencyBlocked(goal.id)) return;
      // Project room: a call in flight, tracked local changes, a call the engine did not start or no read-only runtime is a wait
      // (the goal stays queued and is tried again next tick; no model call is made while the cause stands), not a failed goal.
      if (!runId && error instanceof Error && ROOM_WAIT.test(error.message)) { console.warn(`[loop-daemon] goal ${goal.id} waits for its project room: ${error.message}`); return; }
      // Mark the goal as failed if execution fails.
      this.db.prepare('UPDATE goals SET status = ?, updated_at = ? WHERE id = ?')
        .run('failed', new Date().toISOString(), goal.id);
      syncWorkItemOutcome(this.db, goal.id, 'failed', runId ?? null); // PRC-3
      // a run already left 'blocked' (e.g. by its failed checks) is now terminal too
      if (runId) { try { cancelPreparedLeasesOfBlockedRun(this.db, runId); } catch { /* best-effort */ } }

      const failureMessage = error instanceof Error ? error.message : String(error);
      console.error(`[loop-daemon] goal ${goal.id} failed (run ${runId ?? 'none'}): ${failureMessage}`);
      if (runId) {
        try {
          new LoopEventService(this.db).recordEvent(runId, 'goal_failed', 'error', failureMessage, {
            goal_id: goal.id,
            execution_mode: executionMode,
          });
        } catch { /* best-effort: never mask the original failure */ }
      }
      try { new CommonsProposalReviewService(this.db).recordGoalOutcome(goal.id, 'failed', failureMessage); } catch { /* best-effort learning */ }
      try { recordSignalOutcome(this.db, goal.id, runId && receiptMakerId ? { id: runId, makerLeaseId: receiptMakerId } : runId, 'failed'); } catch { /* best-effort learning */ }
      if (runId) {
        swarmEventBus.emit('loop_completed', {
          loopRunId: runId, goalId: goal.id, goalType: loopName, mode: 'closed', status: 'failed',
          durationMs: Date.now() - startedAtMs, strategy: executionMode,
          startedAt: new Date(startedAtMs).toISOString(), completedAt: new Date().toISOString(),
        });
      }

      swarmEventBus.emit('convergence', {
        daemon: 'goal_failed',
        goal_id: goal.id,
        run_id: runId,
        error: error instanceof Error ? error.message : String(error),
        execution_mode: executionMode,
      });
    } finally {
      // G19: remove from active goals when done (success or failure).
      this.activeGoals.delete(goal.id);
      this.persistActiveGoals();
      this.pruneWorktrees();
    }
  }

  /** The maker's LOOP_WORK.md text ('' when unreadable): what the gap-A fire check looks for the genome lines in. */
  private assignmentText(leaseId: string): string {
    try {
      const file = (this.db.prepare("SELECT json_extract(metadata, '$.assignment_file') AS f FROM worker_leases WHERE id = ?").get(leaseId) as { f: string | null } | undefined)?.f;
      return file ? fs.readFileSync(file, 'utf8') : '';
    } catch { return ''; }
  }

  private pruneWorktrees(): void {
    try {
      this.loops.pruneOrphanedWorktrees();
    } catch (error) {
      console.error('[LoopDaemon] worktree cleanup error:', error instanceof Error ? error.message : String(error));
    }
  }

  /**
   * G19: Persist active goal IDs to system_state so they survive restarts.
   */
  private persistActiveGoals(): void {
    try {
      this.db.prepare('INSERT OR REPLACE INTO system_state (key, value, updated_at) VALUES (?, ?, ?)')
        .run('daemon_active_goals', JSON.stringify(Array.from(this.activeGoals)), new Date().toISOString());
    } catch { /* table might not exist — non-fatal */ }
  }

  /**
   * G19: Restore active goals from system_state on restart.
   * The goals' runs are marked interrupted at boot (recoverInterruptedRuns) and, only with LOOP_RESUME_INTERRUPTED=on,
   * re-queued (resumeInterruptedRuns); this just restores the daemon's tracking set so it doesn't double-start them.
   */
  private restoreActiveGoals(): void {
    try {
      const row = this.db.prepare('SELECT value FROM system_state WHERE key = ?').get('daemon_active_goals') as { value?: string } | undefined;
      if (row?.value) {
        const ids = JSON.parse(row.value) as string[];
        // Check which goals are still active in the DB (not completed/failed).
        for (const id of ids) {
          const goal = this.db.prepare('SELECT status FROM goals WHERE id = ?').get(id) as { status: string } | undefined;
          if (goal && !['completed', 'failed', 'cancelled'].includes(goal.status)) {
            this.activeGoals.add(id);
          }
        }
      }
    } catch { /* non-fatal */ }
  }
}
