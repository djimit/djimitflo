/**
 * LoopVerificationService — handles loop verification, certification, and completion gates.
 *
 * Extracted from LoopService (~150 LOC) to isolate the verification logic
 * from the core loop lifecycle. This service evaluates whether a loop run
 * is ready for completion by checking all gates: maker/checker separation,
 * worktree isolation, diff thresholds, checker verdicts, and security reviews.
 */

import fs from 'fs';
import path from 'path';
import { createHash } from 'crypto';
import { swarmEventBus } from './swarm-event-bus';
import { recordPolicyViolation } from './policy-violations';
import type {
  LoopService,
} from './loop-service';
import { runCertified } from './loop-types';
import { autoMergeMode } from './loop-auto-merge-state';
import type {
  LoopRunRecord,
  WorkerLeaseRecord,
  LoopGate,
  GateStatus,
} from './loop-types';

/** E2: combine per-lease observations — any durable failure fails; otherwise any missing evidence is unknown. */
const combine = (statuses: GateStatus[]): GateStatus =>
  statuses.includes('fail') ? 'fail' : statuses.includes('unknown') ? 'unknown' : 'pass';

/** Change-loop artifact gates (worktree, assignment, diff, checks, security review, auto-approval scope). */
/**
 * P0-4 decision 1 (no retroactive flips): manual attestations recorded before this instant predate the identity rule and
 * carry no reviewer_user_id. They keep their old evaluation (a non-empty reviewer + reason) and are labelled
 * legacy_unverified_identity in the gate evidence; anything recorded from this instant on needs the full identity.
 */
export const MANUAL_ATTESTATION_IDENTITY_SINCE = '2026-10-21T00:00:00Z';
const LEGACY_IDENTITY_LABEL = 'legacy_unverified_identity';
const instant = (value: unknown): number => {
  if (typeof value !== 'string' || !value) return NaN;
  const iso = value.includes('T') ? value : value.replace(' ', 'T');
  return Date.parse(/Z|[+-]\d\d:?\d\d$/.test(iso) ? iso : `${iso}Z`);
};

const CHANGE_LOOP_ARTIFACT_GATES = new Set(['worktree_isolation', 'assignment_file_present', 'diff_threshold_all_makers',
  'tests_lint_typecheck', 'security_checker_verdict', 'auto_approved_scope', 'objective_scope']);
/** A gym run is graded by its own oracle (gym_result): none of the change-loop maker/checker gates apply. */
const GYM_INAPPLICABLE_GATES = new Set([...CHANGE_LOOP_ARTIFACT_GATES, 'maker_completion', 'maker_checker_separation', 'checker_verdict']);

export interface VerificationResult {
  run: LoopRunRecord;
  gates: LoopGate[];
  leases: WorkerLeaseRecord[];
}

export interface CertificationResult extends VerificationResult {
  certified: boolean;
}

export class LoopVerificationService {
  constructor(private loopService: LoopService) {}

  /**
   * Verify a loop run — evaluate all completion gates.
   */
  verifyLoopRun(id: string): VerificationResult {
    const run = this.loopService.getLoopRun(id);
    this.loopService.assertOperatorNotPaused(run);
    const leases = this.loopService.listWorkerLeases(run.id);
    const makerLeases = leases.filter((lease) => lease.role === 'maker');
    const supersededMakerIds = new Set(
      makerLeases.filter((lease) => this.loopService.isSupersededMakerLease(lease)).map((lease) => lease.id)
    );
    const activeMakerLeases = makerLeases.filter((lease) => !supersededMakerIds.has(lease.id));
    const checkerLeases = leases
      .filter((lease) => lease.role === 'checker')
      .filter((lease) => {
        const makerLeaseId = lease.metadata.maker_lease_id;
        return typeof makerLeaseId !== 'string' || !supersededMakerIds.has(makerLeaseId);
      });
    const securityCheckerLeases = leases
      .filter((lease) => lease.role === 'security_checker')
      .filter((lease) => {
        const makerLeaseId = lease.metadata.maker_lease_id;
        return typeof makerLeaseId !== 'string' || !supersededMakerIds.has(makerLeaseId);
      });
    const completedMakerLeases = activeMakerLeases.filter((lease) => lease.status === 'completed');
    // §3d P0 #1: effective risk = max(finding/proposal text, the files every completed maker actually changed)
    const highRisk = this.loopService.isHighRiskRun(run)
      || completedMakerLeases.some((lease) => Boolean(this.loopService.leaseChangedFilesRisk(lease)));
    // grandfathered by evidence presence: a run none of whose completed makers carries risk_inputs gets no objective_scope gate
    const legacyEvaluation = completedMakerLeases.length > 0 && !completedMakerLeases.some((lease) => lease.metadata?.risk_inputs)
      ? { objective_scope: 'skipped (legacy, no risk_inputs)' } : null;
    const notApplicable = this.inapplicableGates(run, activeMakerLeases);

    const computedGates: LoopGate[] = [
      {
        name: 'run_not_cancelled',
        status: run.status === 'cancelled' ? 'fail' : 'pass',
        evidence: 'Verification cannot resume or certify an operator-cancelled run.',
      },
      {
        name: 'maker_completion',
        status: activeMakerLeases.length > 0 && completedMakerLeases.length === activeMakerLeases.length ? 'pass' : 'fail',
        evidence: `${completedMakerLeases.length}/${activeMakerLeases.length} active maker lease(s) completed; every non-superseded maker must complete.`,
      },
      {
        name: 'maker_checker_separation',
        status: activeMakerLeases.length > 0 && checkerLeases.length >= activeMakerLeases.length ? 'pass' : 'fail',
        evidence: `${activeMakerLeases.length} active maker lease(s), ${checkerLeases.length} active checker lease(s), ${supersededMakerIds.size} superseded maker lease(s).`,
      },
      {
        name: 'worktree_isolation',
        status: combine(activeMakerLeases.map((lease) => this.worktreeObservation(run, lease))),
        evidence: 'Every maker lease must have a readable isolated worktree bound to its repository and recorded commit. Unavailable historical proof is insufficient evidence.',
      },
      {
        name: 'assignment_file_present',
        status: combine(activeMakerLeases.map((lease) => this.assignmentObservation(lease))),
        evidence: 'Every maker worktree must contain .djimitflo/LOOP_WORK.md or a readable historical LOOP_WORK.md.',
      },
      {
        name: 'diff_threshold_all_makers',
        status: combine(completedMakerLeases.map((lease) => this.leaseDiffWithinThreshold(lease))),
        evidence: completedMakerLeases.length === 0
          ? 'No completed maker leases yet.'
          : 'All completed maker leases must stay under their configured diff threshold (a maker without a recorded diff_lines is insufficient evidence).',
      },
      {
        name: 'checker_verdict',
        status: completedMakerLeases.length === 0 ? 'skipped' : combine(completedMakerLeases.map((lease) => this.reviewObservation(lease.id, checkerLeases))),
        evidence: completedMakerLeases.length === 0
          ? 'No completed maker leases yet.'
          : `Every completed maker lease requires an accepted checker verdict.${this.legacyIdentityNote(completedMakerLeases, checkerLeases)}`,
      },
      {
        name: 'tests_lint_typecheck',
        status: completedMakerLeases.every((lease) => this.leaseChecksPassed(lease)) ? 'pass' : completedMakerLeases.length === 0 ? 'skipped' : 'fail',
        evidence: completedMakerLeases.length === 0
          ? 'No completed maker leases yet.'
          : 'Each completed maker lease requires passing or skipped deterministic checks.',
      },
      {
        name: 'security_checker_verdict',
        status: !highRisk
          ? 'skipped'
          : completedMakerLeases.length === 0
            ? 'skipped'
            : combine(completedMakerLeases.map((lease) => this.reviewObservation(lease.id, securityCheckerLeases))),
        evidence: !highRisk
          ? 'Run is not high-risk.'
          : `${securityCheckerLeases.length} active security checker lease(s); high-risk completion requires accepted security verdict for every completed maker.${this.legacyIdentityNote(completedMakerLeases, securityCheckerLeases)}`,
      },
      {
        // J5: an auto-approved maker may only have written the one test file its approval covered.
        name: 'auto_approved_scope',
        status: completedMakerLeases.every((lease) => !lease.metadata?.auto_approved_scope || this.leaseWithinScope(lease)) ? 'pass' : 'fail',
        evidence: 'An auto-approved maker lease may change only its approved test file (human-approved makers pass).',
      },
      // §3d P0 #4: the objective assignment says "Change only this file"; without this only auto-approved makers were held to it.
      // Absent (not 'skipped') on a legacy run: a skipped gate fails the daemon's every-gate-pass rule and certification.
      ...(legacyEvaluation ? [] : [{
        name: 'objective_scope',
        status: combine(completedMakerLeases.map((lease) => this.objectiveScopeObservation(run, lease))),
        evidence: 'An objective-mode maker (not auto-approved) may change only its finding file; a missing changed-files record is insufficient evidence; a maker lease without risk_inputs (legacy) is not evaluated.',
      } satisfies LoopGate]),
      // U4a: under LOOP_AUTO_MERGE_TEST_ONLY=act earned auto-merge may merge this run's PR — the gate cannot attest otherwise
      autoMergeMode() === 'act'
        ? { name: 'no_automatic_merge', status: 'skipped', evidence: 'Not applicable: auto-merge may act (LOOP_AUTO_MERGE_TEST_ONLY=act); the loop itself did not merge, push, or deploy.' }
        : { name: 'no_automatic_merge', status: 'pass', evidence: 'Loop only prepared worktrees and did not merge, push, or deploy.' },
    ];
    const gates: LoopGate[] = computedGates.map((gate) => notApplicable.gates.has(gate.name)
      ? { name: gate.name, status: 'skipped', evidence: `Not applicable: ${notApplicable.reason}.` }
      : gate);

    const waitingForMakers = activeMakerLeases.some((lease) => lease.status === 'prepared' || lease.status === 'running')
      && activeMakerLeases.every((lease) => lease.status !== 'failed' && lease.status !== 'cancelled');
    const blockingGate = gates.some((gate) => gate.status === 'fail'
      && !(gate.name === 'maker_completion' && waitingForMakers));
    const unknownGates = gates.filter((gate) => gate.status === 'unknown');
    const status = run.status === 'cancelled' || run.status === 'completed'
      ? run.status
      : blockingGate || unknownGates.length > 0
      ? 'blocked'
      // a run that is not a change loop (gym, PR review) has no merge readiness to assert: its owner settles it
      : notApplicable.gates.size > 0
        ? run.status
      : activeMakerLeases.length > 0 && completedMakerLeases.length === activeMakerLeases.length
        ? 'ready_for_human_merge'
        : 'verifying';

    // Record structured block reasons in metadata
    const failedGates = gates.filter((gate) => gate.status === 'fail');
    const blockMetadata: Record<string, unknown> = { ...run.metadata };

    delete blockMetadata.unknown_gates;
    if (status === 'blocked' && failedGates.length > 0) {
      blockMetadata.block_reason = 'gate_failed';
      blockMetadata.failed_gates = failedGates.map((g) => `${g.name}: ${g.evidence}`);
      blockMetadata.recommendations = ['Review failed gates and address issues before re-verifying'];
      blockMetadata.blocked_at = new Date().toISOString();
    } else if (status === 'blocked' && unknownGates.length > 0) {
      // E2: missing evidence is reported as insufficient evidence, never as a failed invariant (no failed_gates entry)
      blockMetadata.block_reason = 'insufficient_evidence';
      delete blockMetadata.failed_gates;
      blockMetadata.unknown_gates = unknownGates.map((g) => `${g.name}: ${g.evidence}`);
      blockMetadata.recommendations = ['Evidence for these gates is missing or unavailable; re-run or re-collect it before re-verifying'];
      blockMetadata.blocked_at = new Date().toISOString();
    } else if (blockMetadata.block_reason === 'gate_failed' || blockMetadata.block_reason === 'insufficient_evidence') {
      delete blockMetadata.block_reason;
      delete blockMetadata.failed_gates;
      delete blockMetadata.recommendations;
      delete blockMetadata.blocked_at;
    }

    const db = (this.loopService as any).db;
    // §16 step 8 (shadow, POLICY_VIOLATION_LOG): the scope gate already failed these; record each breach once, decide nothing
    for (const lease of completedMakerLeases) {
      if (notApplicable.gates.has('auto_approved_scope') || !lease.metadata?.auto_approved_scope || this.leaseWithinScope(lease)) continue;
      const files = Array.isArray(lease.metadata.changed_files) ? lease.metadata.changed_files.map(String) : [];
      recordPolicyViolation(db, { kind: 'scope_gate', actor: `maker:${lease.runtime}`, severity: 'high', dedupe_key: lease.id, run_id: run.id, lease_id: lease.id,
        evidence_ref: `loop_run:${run.id}/lease:${lease.id}`,
        description: `auto-approved maker changed files outside ${String(lease.metadata.auto_approved_scope)}: ${files.filter((f: string) => f !== lease.metadata.auto_approved_scope).join(', ') || '(none listed)'}`
          + (lease.metadata.auto_approved_max_lines === undefined ? '' : ` (diff ${String(lease.metadata.diff_lines ?? 'unknown')} line(s), cap ${String(lease.metadata.auto_approved_max_lines)})`) });
    }
    for (const lease of completedMakerLeases) {
      if (notApplicable.gates.has('objective_scope') || this.objectiveScopeObservation(run, lease) !== 'fail') continue;
      const scope = this.objectiveScopeFile(run, lease)!;
      const files = (lease.metadata.changed_files as unknown[]).map(String);
      recordPolicyViolation(db, { kind: 'scope_gate', actor: `maker:${lease.runtime}`, severity: 'high', dedupe_key: `${lease.id}:objective_scope`, run_id: run.id, lease_id: lease.id,
        evidence_ref: `loop_run:${run.id}/lease:${lease.id}/gate:objective_scope`,
        description: `objective-mode maker changed files outside ${scope}: ${files.filter((f) => f !== scope).join(', ')}` });
    }
    db.prepare(`
      UPDATE loop_runs
      SET status = ?, gates_json = ?, updated_at = ?, metadata = ?
      WHERE id = ?
    `).run(status, JSON.stringify(gates), new Date().toISOString(), JSON.stringify(blockMetadata), run.id);

    this.loopService.recordLoopEvent(run.id, 'loop_verified', failedGates.length + unknownGates.length > 0 ? 'warning' : 'info',
      `Verification status: ${status}; ${failedGates.length} gate(s) incomplete or failed${unknownGates.length ? `; ${unknownGates.length} gate(s) with insufficient evidence` : ''}.`,
      { gates, block_metadata: blockMetadata, ...(legacyEvaluation ? { legacy_evaluation: legacyEvaluation } : {}) });

    return { run: this.loopService.getLoopRun(run.id), gates, leases };
  }

  /**
   * Certify a loop run — verify + emit convergence event.
   */
  certifyLoopRun(id: string): CertificationResult {
    const result = this.verifyLoopRun(id);
    const allPass = runCertified({ status: result.run.status, gates: result.gates });
    swarmEventBus.emit('convergence', {
      run_id: id,
      certified: allPass,
      gates: result.gates.map((g) => ({ name: g.name, status: g.status })),
    });
    return { ...result, certified: allPass };
  }

  // ─── Gate Helpers ────────────────────────────────────────────────────

  private leaseWithinScope(lease: WorkerLeaseRecord): boolean {
    const files = lease.metadata?.changed_files;
    // FINDING_FIX_AUTO_APPROVE: the finding-fix lane also pins its diff cap; an absent diff_lines fails it
    const maxLines = lease.metadata?.auto_approved_max_lines;
    return Array.isArray(files) && files.length === 1 && files[0] === lease.metadata.auto_approved_scope
      && (maxLines === undefined || Number(lease.metadata?.diff_lines ?? NaN) <= Number(maxLines));
  }

  /** The one file an objective-mode maker may change (its finding's file), or null when no such scope applies. */
  private objectiveScopeFile(run: LoopRunRecord, lease: WorkerLeaseRecord): string | null {
    if (lease.metadata?.auto_approved_scope) return null; // held to its approved file by auto_approved_scope
    const finding = run.findings.find((candidate) => candidate.id === lease.finding_id);
    if (!finding?.metadata?.objective_mode || !finding.file || finding.file.startsWith('(')) return null;
    return finding.file;
  }

  private objectiveScopeObservation(run: LoopRunRecord, lease: WorkerLeaseRecord): GateStatus {
    const scope = this.objectiveScopeFile(run, lease);
    if (!scope || !lease.metadata?.risk_inputs) return 'pass'; // no scope, or a legacy lease (not evaluated)
    const files = lease.metadata?.changed_files;
    if (!Array.isArray(files)) return 'unknown';
    return files.every((file) => file === scope) ? 'pass' : 'fail';
  }

  /** U4b (A3): an absent diff_lines is not 0 — it is unknown (insufficient evidence); no configured threshold still fails. */
  private leaseDiffWithinThreshold(lease: WorkerLeaseRecord): GateStatus {
    const diffMaxLines = Number(lease.metadata?.diff_max_lines ?? 0);
    if (!(diffMaxLines > 0)) return 'fail';
    const raw = lease.metadata?.diff_lines;
    if (raw === undefined || raw === null || raw === '' || !Number.isFinite(Number(raw))) return 'unknown';
    return Number(raw) <= diffMaxLines ? 'pass' : 'fail';
  }

  /**
   * E2: which gates do not apply to this run. A gym run (loop_name evolution-gym or metadata.gym) is graded by its oracle; a
   * GitHub PR review (synthetic maker lease carrying github_pr) is checker-only — the PR's commits are the patch, so the
   * change-loop artifact gates have nothing to observe. Governed change loops get the empty set (no gate weakened).
   */
  private inapplicableGates(run: LoopRunRecord, activeMakerLeases: WorkerLeaseRecord[]): { gates: Set<string>; reason: string } {
    const gym = run.metadata?.gym;
    if (run.loop_name === 'evolution-gym' || (gym !== null && typeof gym === 'object')) {
      return { gates: GYM_INAPPLICABLE_GATES, reason: 'gym run, graded by the gym oracle rather than change-loop gates' };
    }
    const prReview = activeMakerLeases.length > 0 && activeMakerLeases.every((lease) => lease.metadata?.synthetic === true
      && lease.metadata?.github_pr !== null && typeof lease.metadata?.github_pr === 'object');
    if (prReview) return { gates: CHANGE_LOOP_ARTIFACT_GATES, reason: 'pull-request review, the maker is the PR itself and has no change-loop artifacts' };
    return { gates: new Set(), reason: '' };
  }

  /** Absent or mismatched historical evidence is insufficient, not a verdict. */
  private worktreeObservation(run: LoopRunRecord, lease: WorkerLeaseRecord): GateStatus {
    if (!lease.worktree_path) return 'fail';
    const unavailable = lease.status === 'completed' ? 'unknown' : 'fail';
    const recorded = lease.status === 'completed' ? lease.metadata.worktree_head : lease.metadata.worktree_initial_head;
    if (!run.repository_path || typeof recorded !== 'string' || !/^[0-9a-f]{40,64}$/.test(recorded)) return unavailable;
    try {
      if (!fs.lstatSync(lease.worktree_path).isDirectory()) return unavailable;
      const worktree = fs.realpathSync(lease.worktree_path);
      const repository = fs.realpathSync(run.repository_path);
      if (worktree === repository || fs.realpathSync(this.loopService.git(worktree, ['rev-parse', '--show-toplevel'])) !== worktree) return unavailable;
      const common = (cwd: string) => fs.realpathSync(path.resolve(cwd, this.loopService.git(cwd, ['rev-parse', '--git-common-dir'])));
      const head = this.loopService.git(worktree, ['rev-parse', '--verify', 'HEAD^{commit}']);
      return common(worktree) === common(repository) && head === recorded ? 'pass' : unavailable;
    } catch { return unavailable; }
  }

  private assignmentObservation(lease: WorkerLeaseRecord): GateStatus {
    const assignmentPath = this.loopService.resolveWorkAssignmentPath(lease);
    if (!assignmentPath) return 'fail';
    try {
      if (lease.worktree_path && fs.lstatSync(assignmentPath).isFile()) {
        const relative = path.relative(fs.realpathSync(lease.worktree_path), fs.realpathSync(assignmentPath));
        if (relative && relative !== '..' && !relative.startsWith('..' + path.sep) && !path.isAbsolute(relative)) {
          fs.accessSync(assignmentPath, fs.constants.R_OK);
          return 'pass';
        }
      }
    } catch { /* unavailable */ }
    return lease.status === 'completed' ? 'unknown' : 'fail';
  }

  private stdoutObservation(lease: WorkerLeaseRecord, recorded: string): GateStatus {
    const digest = lease.metadata.stdout_sha256;
    if (typeof digest !== 'string' || !/^[0-9a-f]{64}$/.test(digest)) return 'unknown';
    const root = path.resolve(this.loopService.evidenceRoot);
    const expected = path.resolve(root, lease.loop_run_id, 'checker-output', lease.id, 'stdout.log');
    if (!expected.startsWith(root + path.sep) || path.resolve(recorded) !== expected) return 'unknown';
    let fd: number | undefined;
    try {
      const expectedReal = path.join(fs.realpathSync(root), path.relative(root, expected));
      if (fs.realpathSync(recorded) !== expectedReal) return 'unknown';
      fd = fs.openSync(expectedReal, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
      if (!fs.fstatSync(fd).isFile()) return 'unknown';
      const hash = createHash('sha256');
      const buffer = Buffer.alloc(64 * 1024);
      let count: number;
      let total = 0;
      while ((count = fs.readSync(fd, buffer, 0, buffer.length, null)) > 0) {
        total += count;
        if (total > 32 * 1024 * 1024) return 'unknown';
        hash.update(buffer.subarray(0, count));
      }
      return total > 0 && hash.digest('hex') === digest ? 'pass' : 'unknown';
    } catch { return 'unknown'; }
    finally { if (fd !== undefined) fs.closeSync(fd); }
  }

  private reviewObservation(makerLeaseId: string, reviewerLeases: WorkerLeaseRecord[]): GateStatus {
    const observations = reviewerLeases.filter((l) => l.metadata.maker_lease_id === makerLeaseId).map((l) => this.reviewEvidence(l));
    return observations.includes('pass') ? 'pass' : observations.includes('unknown') ? 'unknown' : 'fail';
  }

  public hasAcceptedReviewEvidence(lease: WorkerLeaseRecord): boolean {
    return this.reviewEvidence(lease) === 'pass';
  }

  /**
   * E2: 'pass' = accepted with full runtime proof; 'unknown' = every recorded observation is an accepted verdict but its
   * recorded stdout file is no longer readable (unavailable evidence); 'fail' = anything else.
   */
  public reviewEvidence(lease: WorkerLeaseRecord): GateStatus {
    if (lease.status !== 'completed' || lease.metadata.verdict !== 'accepted') return 'fail';
    // Manual review is an explicit, supported decision path, not runtime proof.
    // P1a: require attestation — a named reviewer + a recorded reason. Without it, the
    // manual bypass would silently skip all runtime evidence checks (G-audit P3.3).
    if (lease.runtime === 'manual') {
      // P0-4: only an authenticated human (reviewer_type 'human' + the user id the route took from req.user) attests;
      // a free-text reviewer name or a heuristic never passes — except a legacy attestation (decision 1, see below).
      const att = lease.metadata.manual_review_attestation as { reviewer_type?: unknown; reviewer_user_id?: unknown; reason?: unknown } | undefined;
      if (att?.reviewer_type === 'human' && typeof att.reviewer_user_id === 'string' && att.reviewer_user_id.length > 0
        && typeof att.reason === 'string' && att.reason.length > 0) return 'pass';
      return this.legacyIdentityPass(lease) ? 'pass' : 'fail';
    }
    const proof = lease.metadata;
    const contract = proof.runtime_contract as { available?: unknown; status?: unknown } | undefined;
    // Historical runtime verdicts lacking these observations remain blocked; an
    // accepted string cannot erase cancellation, runtime failure or a write violation.
    const proven = proof.exit_status === 0 && proof.timed_out === false && proof.runtime_verdict === 'accepted'
      && proof.runtime_was_cancelled !== true && proof.runtime_timed_out !== true
      && proof.read_only_contract_passed === true && proof.runtime_adapter === lease.runtime
      && contract?.available === true && contract.status === 'ok'
      && typeof proof.stdout_path === 'string';
    if (!proven) return 'fail';
    return this.stdoutObservation(lease, proof.stdout_path as string);
  }

  /**
   * P0-4 decision 1: an attestation without a user id recorded before MANUAL_ATTESTATION_IDENTITY_SINCE keeps its old
   * evaluation (non-empty reviewer + reason). Both the lease's creation and the verdict's completed_at (when recorded) must
   * predate the cutoff, so a pre-cutoff lease attested later never qualifies.
   */
  private legacyIdentityPass(lease: WorkerLeaseRecord): boolean {
    const att = lease.metadata.manual_review_attestation as { reviewer?: unknown; reviewer_user_id?: unknown; reason?: unknown } | undefined;
    if (!att || (typeof att.reviewer_user_id === 'string' && att.reviewer_user_id.length > 0)) return false;
    const cutoff = Date.parse(MANUAL_ATTESTATION_IDENTITY_SINCE);
    const created = instant(lease.created_at);
    const completed = lease.metadata.completed_at === undefined ? created : instant(lease.metadata.completed_at);
    if (!(created < cutoff) || !(completed < cutoff)) return false;
    return typeof att.reviewer === 'string' && att.reviewer.length > 0 && typeof att.reason === 'string' && att.reason.length > 0;
  }

  private legacyIdentityNote(makers: WorkerLeaseRecord[], reviewers: WorkerLeaseRecord[]): string {
    const ids = new Set(makers.map((m) => m.id));
    const legacy = reviewers.filter((l) => l.runtime === 'manual' && l.status === 'completed' && l.metadata.verdict === 'accepted'
      && ids.has(String(l.metadata.maker_lease_id)) && this.legacyIdentityPass(l)).length;
    return legacy ? ` ${LEGACY_IDENTITY_LABEL}: ${legacy} manual attestation(s) recorded before ${MANUAL_ATTESTATION_IDENTITY_SINCE} without a user id keep their old evaluation.` : '';
  }

  private leaseChecksPassed(lease: WorkerLeaseRecord): boolean {
    const checks = lease.metadata?.deterministic_checks;
    if (!Array.isArray(checks) || checks.length === 0) return false;
    // B1 (17-10): zero executed checks cannot verify a run — at least one check really ran and passed (all-skipped used to pass)
    if (!checks.some((check) => (check as { status?: unknown }).status === 'pass')) return false;
    if (!checks.every((check) => {
      const status = (check as { status?: unknown }).status;
      return status === 'pass' || status === 'skipped';
    })) return false;
    // Every requested script ran exactly once and passed; appended evidence checks (FBPA, assertion strength, …) keep the
    // rule above. A lease recorded before required_deterministic_checks existed keeps the B1 rule alone.
    const required = lease.metadata?.required_deterministic_checks;
    if (required === undefined) return true;
    if (!Array.isArray(required) || required.length === 0 || new Set(required).size !== required.length) return false;
    return required.every((name) => {
      const runs = checks.filter((check) => (check as { name?: unknown }).name === name);
      return typeof name === 'string' && runs.length === 1 && (runs[0] as { status?: unknown }).status === 'pass';
    });
  }
}
