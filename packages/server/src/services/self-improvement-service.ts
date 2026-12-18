import { assessGrounding, groundingRequired, GROUNDING_REQUIRED_SOURCES, type Grounding } from './proposal-grounding';
import { checkProposalDuplicate, proposalDedupeEnabled } from './proposal-dedupe';
import { createHash, randomUUID } from 'crypto';
import type { Database } from 'better-sqlite3';
import { SpecialistPanelService } from './specialist-panel-service';
import { judgmentMode, runJudgment } from './judgment-service';
import { reflectionTriage } from './judgments/reflection-triage';
import { recordNegativeEvidenceMatches } from './negative-evidence-check';

export type ImprovementStatus = 'proposed' | 'scheduled' | 'executing' | 'verified' | 'evaluating' | 'applied' | 'rejected' | 'no_change' | 'regressed' | 'needs_more_evidence' | 'needs_grounding' | 'archived' | 'infra_failed';

export interface ImprovementProposal {
  id: string;
  type: 'bug_fix' | 'feature' | 'refactor' | 'performance' | 'security';
  title: string;
  description: string;
  rationale: string;
  source: 'reflection' | 'invention' | 'gap_analysis' | 'feedback' | 'refinement' | 'dream_state' | 'operator_request';
  status: ImprovementStatus;
  priority: number;
  evidenceRefs: string[];
  panelId: string | null;
  approvedBy: string | null;
  /** Set once a refinement child has been created from this proposal — bounds refinement to at most one attempt. */
  refinedAt: string | null;
  /** Set when this proposal IS a refinement of another — prevents refinement chains. */
  refinedFromId: string | null;
  createdAt: string;
  updatedAt: string;
}

interface ImprovementRow {
  id: string; type: string; title: string; description: string; rationale: string;
  source: string; status: string; priority: number; evidence_refs_json?: string;
  panel_id?: string | null; approved_by?: string | null; created_at: string; updated_at?: string | null;
  refined_at?: string | null; refined_from_id?: string | null;
}

type ReflectionInput = {
  whatFailed: string[];
  lessonsLearned: string[];
  proposedImprovements: string[];
  loopRunId?: string;
  reflectionId?: string;
  /** set by the Commons for a learning in a `signal:<signature>` thread (commons-signal-bridge.ts) */
  signalSignature?: string;
};

type ProposalInput = Pick<ImprovementProposal, 'type' | 'title' | 'description' | 'rationale' | 'source' | 'priority'> & {
  evidenceRefs?: string[];
  /** When set, links this new proposal to the parked proposal it refines and flags that parent as refined. */
  refinedFromId?: string;
  /** Explicit anchor (target/test/metric); see proposal-grounding.ts. */
  grounding?: Partial<Grounding>;
};

/**
 * Z1 (plan Phase Z): test-gap and mutation-gap proposals come from a machine source with a one-command oracle; prod 30-09 →
 * 01-10 the specialist panel parked 6/6 mutation proposals the pre-screen had passed. With ORACLE_LANES_SKIP_PANEL=true they
 * become goals without a panel round; the maker approval, the deterministic checks and the human merge stay.
 * The dead-code lane (`dead-code:` refs) deliberately keeps the panel: a deletion is the operator's call per batch.
 */
export function oracleLaneSkipsPanel(p: Pick<ImprovementProposal, 'source' | 'evidenceRefs'>, env: NodeJS.ProcessEnv = process.env): boolean {
  return env.ORACLE_LANES_SKIP_PANEL === 'true' && p.source === 'gap_analysis' && p.evidenceRefs.some((r) => /^(test-gap|mutation-gap):/.test(r));
}

/** D5: reason prefix of a pre-screen park (the `prescreen_park` judgment and the /decisions row). */
export const PRESCREEN_PARK_PREFIX = 'prescreen: ';

/**
 * AC-10: the reflection-source admission cap (J4). REFLECTION_PROPOSALS_MAX_PER_DAY is parsed exactly as the cap check
 * always did (`Number(...)`, finite and >= 0, else no cap) and counted over the preceding 24 h, for every producer that
 * creates source='reflection' proposals — not a Commons-only or calendar-day quota.
 */
export const REFLECTION_PROPOSAL_WINDOW_MS = 86_400_000;
/** Every caller of generateFromReflection/decideFromReflection; they all draw on the one shared cap. */
export const REFLECTION_PROPOSAL_PRODUCERS = ['commons_social_learning', 'continuous_learning_loop', 'memory_candidate_review'] as const;
/** judgments.judgment for the per-message disposition the Commons learning path records (agent-communication-service). */
export const REFLECTION_PROPOSAL_DISPOSITION = 'reflection_proposal_disposition';

export function reflectionProposalCap(env: NodeJS.ProcessEnv = process.env): number | null {
  const cap = Number(env.REFLECTION_PROPOSALS_MAX_PER_DAY);
  return Number.isFinite(cap) && cap >= 0 ? cap : null;
}

/** A proposal from a signal thread carries the ref `signal:<signature>`; it draws on its own quota, not on the shared cap. */
const SIGNAL_REF_SQL = `evidence_refs_json LIKE '%"signal:%'`;
function reflectionProposalsInWindow(db: Database, now = Date.now(), signal = false): number {
  return (db.prepare(`SELECT COUNT(*) AS n FROM self_improvements WHERE source = 'reflection' AND created_at >= ? AND ${signal ? '' : 'NOT '}${SIGNAL_REF_SQL}`)
    .get(new Date(now - REFLECTION_PROPOSAL_WINDOW_MS).toISOString()) as { n: number }).n;
}

/**
 * COMMONS_SIGNAL_PROPOSALS_MAX_PER_DAY (default 2, 0–10): proposals per 24 h from signal threads, only with
 * COMMONS_SIGNAL_BRIDGE_MODE=on. Prod 2026-11-29: the shared cap of 2 was used up by two proposals about other systems,
 * which the grounding agenda skips, and 11 later ones were refused unseen. A signal card is built from Djimitflo's own
 * records, so what its thread proposes is the part of the inflow the grounding guild can place. One open proposal per
 * signature. Everything after creation (grounding, panel, approval) is the same path as any reflection proposal.
 */
export function signalProposalQuota(env: NodeJS.ProcessEnv = process.env): number | null {
  if (env.COMMONS_SIGNAL_BRIDGE_MODE !== 'on') return null;
  const n = Math.trunc(Number(env.COMMONS_SIGNAL_PROPOSALS_MAX_PER_DAY));
  return env.COMMONS_SIGNAL_PROPOSALS_MAX_PER_DAY !== undefined && env.COMMONS_SIGNAL_PROPOSALS_MAX_PER_DAY !== '' && Number.isFinite(n) ? Math.min(10, Math.max(0, n)) : 2;
}

export interface ReflectionProposalPolicy {
  env: 'REFLECTION_PROPOSALS_MAX_PER_DAY';
  /** null = unset/invalid = no cap */
  cap: number | null;
  /** disabled = cap 0; exhausted = cap reached in the window; open = capacity left; uncapped = no cap */
  state: 'disabled' | 'exhausted' | 'open' | 'uncapped';
  created_in_window: number;
  remaining: number | null;
  window: 'rolling_24h'; window_hours: 24; scope: 'global'; source: 'reflection';
  shared_producers: readonly string[];
}

/** Current effective policy (a read; says nothing about why an individual historical message has no proposal). */
export function reflectionProposalPolicy(db: Database, env: NodeJS.ProcessEnv = process.env, now = Date.now()): ReflectionProposalPolicy {
  const cap = reflectionProposalCap(env);
  const created = reflectionProposalsInWindow(db, now);
  const state = cap === null ? 'uncapped' : cap === 0 ? 'disabled' : created >= cap ? 'exhausted' : 'open';
  return { env: 'REFLECTION_PROPOSALS_MAX_PER_DAY', cap, state, created_in_window: created, remaining: cap === null ? null : Math.max(0, Math.ceil(cap - created)),
    window: 'rolling_24h', window_hours: 24, scope: 'global', source: 'reflection', shared_producers: REFLECTION_PROPOSAL_PRODUCERS };
}

export type ReflectionProposalReason = 'created' | 'pending_grounding' | 'duplicate' | 'policy_disabled' | 'rate_limited' | 'runtime_failure';
export interface ReflectionProposalDecision {
  reason: ReflectionProposalReason;
  /** created/pending_grounding: the new proposal; duplicate: the existing one, only when includeExisting (else null) */
  proposal_id: string | null;
  cap: number | null; created_in_window: number | null;
  window: 'rolling_24h'; scope: 'global'; source: 'reflection';
  /** runtime_failure only: an error code (UPPER_SNAKE message) or the error class name — never a free-text message */
  error_code?: string;
}
export interface ReflectionProposalOutcome { proposals: ImprovementProposal[]; decisions: ReflectionProposalDecision[]; failed: boolean; error?: unknown }

const errorCode = (error: unknown): string => {
  const message = error instanceof Error ? error.message : '';
  return /^[A-Z][A-Z0-9_]{2,80}$/.test(message) ? message : error instanceof Error ? error.name : 'unknown';
};

export class SelfImprovementService {
  private panels: SpecialistPanelService;

  constructor(private db: Database, private readonly sampleBeta: (alpha: number, beta: number) => number = betaSample) {
    this.panels = new SpecialistPanelService(db);
  }

  /** Compatibility API (every existing caller): the proposals of decideFromReflection; a runtime failure still throws. */
  generateFromReflection(reflection: ReflectionInput, includeExisting = false): ImprovementProposal[] {
    const outcome = this.decideFromReflection(reflection, includeExisting);
    if (outcome.failed) throw outcome.error;
    return outcome.proposals;
  }

  /**
   * AC-10: the reflection→proposal path with one typed decision per proposed improvement. Admission is unchanged: the cap
   * is checked before each item, duplicates are linked only with includeExisting, and processing stops at the first error
   * (earlier items stay committed, as before) — reported as `failed` + a runtime_failure decision instead of a throw.
   */
  decideFromReflection(reflection: ReflectionInput, includeExisting = false): ReflectionProposalOutcome {
    // a signal thread's learning (bridge on) is counted against the signal quota instead of the shared cap, and names its signal
    const signalQuota = reflection.signalSignature && /^[0-9a-f]{8,64}$/.test(reflection.signalSignature) ? signalProposalQuota() : null;
    const signalRef = signalQuota !== null ? `signal:${reflection.signalSignature}` : null;
    const evidenceRefs = [
      reflection.loopRunId && `loop:${reflection.loopRunId}`,
      reflection.reflectionId && `reflection:${reflection.reflectionId}`,
      signalRef,
    ].filter((ref): ref is string => Boolean(ref));
    // J4: a daily cap on reflection proposals (REFLECTION_PROPOSALS_MAX_PER_DAY, unset = no cap). Prod 2026-09-24: 139 a day,
    // almost all parked in needs_grounding, 0 ever verified; the grounding guild (G10) can only drain a bounded inflow.
    const cap = signalRef ? signalQuota : reflectionProposalCap();
    const outcome: ReflectionProposalOutcome = { proposals: [], decisions: [], failed: false };
    for (const description of reflection.proposedImprovements) {
      let createdInWindow: number | null = null;
      const decide = (reason: ReflectionProposalReason, proposalId: string | null, extra: Partial<ReflectionProposalDecision> = {}) =>
        outcome.decisions.push({ reason, proposal_id: proposalId, cap, created_in_window: createdInWindow, window: 'rolling_24h', scope: 'global', source: 'reflection', ...extra });
      try {
        createdInWindow = reflectionProposalsInWindow(this.db, Date.now(), Boolean(signalRef));
        if (cap !== null && createdInWindow >= cap) { decide(cap === 0 ? 'policy_disabled' : 'rate_limited', null); continue; }
        if (signalRef) { // one open proposal per signal: a second learner in the thread, or a later thread, does not add another
          const open = this.db.prepare(`SELECT id FROM self_improvements WHERE status NOT IN ('rejected', 'archived', 'no_change', 'regressed', 'infra_failed') AND evidence_refs_json LIKE ? LIMIT 1`).get(`%"${signalRef}"%`) as { id: string } | undefined;
          if (open) { decide('duplicate', includeExisting ? open.id : null); if (includeExisting) outcome.proposals.push(this.getImprovement(open.id)); continue; }
        }
        const type = this.classifyImprovement(description);
        const { proposal, duplicateOf } = this.createProposalWithOutcome({
          type,
          title: description.slice(0, 80),
          description,
          rationale: reflection.lessonsLearned.join('; ') || 'Generated from reflection',
          source: 'reflection',
          priority: type === 'bug_fix' ? 0.9 : type === 'security' ? 0.95 : 0.6,
          evidenceRefs,
        }, includeExisting);
        if (proposal) outcome.proposals.push(proposal);
        if (duplicateOf) decide('duplicate', proposal ? proposal.id : null);
        else if (proposal) decide(proposal.status === 'needs_grounding' ? 'pending_grounding' : 'created', proposal.id);
      } catch (error) {
        decide('runtime_failure', null, { error_code: errorCode(error) });
        return { ...outcome, failed: true, error };
      }
    }
    return outcome;
  }

  generateFromGaps(gaps: Array<{ domain: string; description: string }>): ImprovementProposal[] {
    return gaps.flatMap((gap) => {
      const proposal = this.createProposal({
        type: 'feature',
        title: `Address knowledge gap: ${gap.domain}`,
        description: gap.description,
        rationale: `Knowledge gap identified in domain '${gap.domain}'`,
        source: 'gap_analysis',
        priority: 0.7,
        evidenceRefs: [`knowledge-gap:${gap.domain}`],
      });
      return proposal ? [proposal] : [];
    });
  }

  /** Deterministic, fully grounded gap proposal (target + runtime command + artifact + budget) from a machine source. */
  generateFromGroundedGap(gap: { title: string; description: string; rationale: string; evidenceRef: string; grounding: Partial<Grounding>; type?: ImprovementProposal['type']; extraEvidenceRefs?: string[] }): ImprovementProposal | null {
    return this.createProposal({
      type: gap.type ?? 'feature', title: gap.title, description: gap.description, rationale: gap.rationale,
      source: 'gap_analysis', priority: 0.6, evidenceRefs: [gap.evidenceRef, ...(gap.extraEvidenceRefs ?? [])], grounding: gap.grounding,
    });
  }

  /** Grounded fix proposal for a recurring loop-failure cause found by the dream state (plan E11 step 4). */
  generateFromDreamCause(input: { title: string; description: string; rationale: string; evidenceRef: string; grounding: Partial<Grounding> }): ImprovementProposal | null {
    return this.createProposal({
      type: 'bug_fix', title: input.title, description: input.description, rationale: input.rationale,
      source: 'dream_state', priority: 0.7, evidenceRefs: [input.evidenceRef], grounding: input.grounding,
    });
  }

  /**
   * Capability factory (CAPABILITY_FACTORY_MODE): one operator-requested, grounded proposal. It takes the normal path — the
   * specialist panel, then the human maker approval; no auto-approve rule matches its `capability-request:` ref.
   * Null when an open proposal with the same title and description already exists.
   */
  generateFromOperatorRequest(input: { title: string; description: string; rationale: string; evidenceRefs: string[]; grounding: Partial<Grounding> }): ImprovementProposal | null {
    return this.createProposal({
      type: 'feature', title: input.title, description: input.description, rationale: input.rationale,
      source: 'operator_request', priority: 0.6, evidenceRefs: input.evidenceRefs, grounding: input.grounding,
    });
  }

  generateFromBuildErrors(errors: string[]): ImprovementProposal[] {
    // Operator 2026-10-08: 0 of 31 build-failure proposals verified, ~26 panel reviews/week; requeue covers those runs.
    // Security findings (generateFromSecurityFindings) share source 'feedback' and are NOT affected by this flag.
    if (process.env.BUILD_ERROR_PROPOSALS_ENABLED === 'false') {
      if (errors.length > 0) console.log(`[self-improvement] BUILD_ERROR_PROPOSALS_ENABLED=false: skipped ${errors.length} build-failure proposal(s)`);
      return [];
    }
    return errors.slice(0, 5).flatMap((error) => {
      const proposal = this.createProposal({
        type: 'bug_fix',
        title: `Fix: ${error.slice(0, 60)}`,
        description: error,
        rationale: 'Build/test failure detected',
        source: 'feedback',
        priority: 0.95,
        evidenceRefs: ['build:test-failure'],
      });
      return proposal ? [proposal] : [];
    });
  }

  /**
   * Routes security-scan findings through the same specialist-panel review
   * gate every other self-improvement proposal gets. Before this,
   * AutonomousGoalGenerator.generateFromSecurityFindings() created goals
   * directly at risk_class:'high', fully autonomous, with no review at all —
   * the one category most needing scrutiny skipped it entirely. Mirrors
   * generateFromBuildErrors() exactly; createProposal()'s existing
   * type==='security' handling already forces risk_class:'high' and
   * specialist_ids:['systems_architect','security_reviewer'] — no new
   * review logic needed.
   */
  generateFromSecurityFindings(findings: string[]): ImprovementProposal[] {
    return findings.slice(0, 5).flatMap((finding) => {
      const proposal = this.createProposal({
        type: 'security',
        title: `Security: ${finding.slice(0, 60)}`,
        description: finding,
        rationale: 'Security scan finding detected',
        source: 'feedback',
        priority: 0.95,
        evidenceRefs: ['security-scan'],
      });
      return proposal ? [proposal] : [];
    });
  }

  listImprovements(status?: ImprovementStatus, limit = 100): ImprovementProposal[] {
    const normalizedLimit = Math.max(1, Math.min(Number(limit || 100), 500));
    const rows = status
      ? this.db.prepare('SELECT * FROM self_improvements WHERE status = ? ORDER BY priority DESC, created_at DESC LIMIT ?').all(status, normalizedLimit)
      : this.db.prepare('SELECT * FROM self_improvements ORDER BY created_at DESC LIMIT ?').all(normalizedLimit);
    return (rows as ImprovementRow[]).map((row) => this.rowToProposal(row));
  }

  getImprovement(id: string): ImprovementProposal {
    const row = this.db.prepare('SELECT * FROM self_improvements WHERE id = ?').get(id) as ImprovementRow | undefined;
    if (!row) throw new Error('SELF_IMPROVEMENT_NOT_FOUND');
    return this.rowToProposal(row);
  }

  getProposedImprovements(): ImprovementProposal[] {
    return this.listImprovements('proposed');
  }

  getImprovementHistory(limit = 20): ImprovementProposal[] {
    return this.listImprovements(undefined, limit);
  }

  approveImprovement(id: string, approvedBy: string): ImprovementProposal {
    if (!approvedBy.trim()) throw new Error('SELF_IMPROVEMENT_OPERATOR_REQUIRED');
    return this.authorizeGoal(id, approvedBy);
  }

  /**
   * Autonomous counterpart to approveImprovement(): same consensus and
   * reviewer-separation requirements, but callable without a human operator
   * and without throwing when the panel simply isn't at consensus yet (that's
   * the normal, frequent case for a scheduler polling proposals — not an
   * error). `runId` scopes the approver identity so it's traceable to a
   * specific scheduler tick, and — same as the reviewer-separation check
   * below — is a distinct identity from every reviewer on this panel.
   *
   * Returns the updated proposal whenever this call changed its status
   * (authorized as a goal, or parked as needs_more_evidence), null when
   * there was nothing to do yet. Parking matters: without it a panel that
   * reaches consensus_ready on anything other than 'goal' left the proposal
   * at 'proposed' forever, silently re-checked every tick with no signal
   * that it was effectively dead — found in production on 2026-09-19, where
   * 104 reviewed proposals had sat unresolved for up to 6 days.
   */
  agentApproveIfReady(id: string, runId: string): ImprovementProposal | null {
    const proposal = this.getImprovement(id);
    if (proposal.status !== 'proposed' || !proposal.panelId) return null;
    if (oracleLaneSkipsPanel(proposal)) return this.authorizeGoal(id, `agent:oracle-lane:${runId}`, true);
    const panel = this.panels.getPanel(proposal.panelId);
    if (panel.status !== 'consensus_ready') return null;
    if (panel.consensus.decision === 'goal') return this.authorizeGoal(id, `agent:approver:${runId}`);
    // a panel whose every review is a model failure (unparseable / generation failed) is not a verdict: prod 25–26-09
    // parked 10 of 24 validly grounded Commons proposals this way. Retry the panel once; a second all-failure panel is
    // infra_failed, never needs_more_evidence.
    if (this.panels.allReviewsMachineFailed(panel.id)) {
      const retried = this.db.prepare("SELECT 1 FROM judgments WHERE judgment = 'panel_failed' AND subject_id = ? LIMIT 1").get(id);
      this.db.prepare(`INSERT INTO judgments (id, judgment, subject_type, subject_id, state_hash, mode, decision, reason, created_at)
        VALUES (?, 'panel_failed', 'self_improvement', ?, ?, 'enforce', 'infra', ?, ?)`)
        .run(randomUUID(), id, panel.id, `infra: every specialist review failed to generate or parse${retried ? '; second time, infra_failed' : '; panel reset for one retry'}`, new Date().toISOString());
      if (retried) this.transition(id, 'infra_failed'); else this.panels.resetMachineFailedReviews(panel.id);
      return this.getImprovement(id);
    }
    this.transition(id, 'needs_more_evidence');
    return this.getImprovement(id);
  }

  /**
   * Operator re-panel of a proposal that was parked before the retry above existed: its panel holds no valid review, so the
   * idea was never judged (prod: 10 of 21 grounded Commons children). Also reopens one that queue hygiene archived as parked.
   * Same reset as the first failure above and it counts as that one retry: the `panel_failed` record written here sends a
   * second all-failure panel to infra_failed. The proposal goes back to 'proposed'; the normal panel decides, no gate is skipped.
   */
  repanelMachineFailed(id: string, actor: string, reason: string): ImprovementProposal {
    if (!actor.trim()) throw new Error('SELF_IMPROVEMENT_REPANEL_ACTOR_REQUIRED');
    if (reason.trim().length < 5) throw new Error('SELF_IMPROVEMENT_REPANEL_REASON_REQUIRED');
    const proposal = this.getImprovement(id);
    const hygieneArchived = proposal.status === 'archived' && proposal.evidenceRefs.some((ref) => ref.startsWith('hygiene:parked_'));
    if (proposal.status !== 'needs_more_evidence' && !hygieneArchived) throw new Error('SELF_IMPROVEMENT_REPANEL_STATUS_NOT_ALLOWED');
    const panelId = proposal.panelId;
    if (!panelId || !this.panels.allReviewsMachineFailed(panelId)) throw new Error('SELF_IMPROVEMENT_REPANEL_PANEL_HAS_VERDICT');
    if (this.db.prepare("SELECT 1 FROM judgments WHERE judgment = 'panel_failed' AND subject_id = ? LIMIT 1").get(id)) throw new Error('SELF_IMPROVEMENT_REPANEL_ALREADY_RETRIED');
    try {
      this.db.transaction(() => {
        this.db.prepare(`INSERT INTO judgments (id, judgment, subject_type, subject_id, state_hash, mode, decision, reason, created_at)
          VALUES (?, 'panel_failed', 'self_improvement', ?, ?, 'enforce', 'infra', ?, ?)`)
          .run(randomUUID(), id, panelId, `infra: every specialist review failed to generate or parse; panel reset for one retry by ${actor.trim()}: ${reason.trim().slice(0, 200)}`, new Date().toISOString());
        this.panels.resetMachineFailedReviews(panelId);
        this.transition(id, 'proposed');
      })();
    } catch (error) {
      // the partial unique fingerprint index: an active proposal with the same fingerprint already exists
      if (error instanceof Error && /UNIQUE constraint/i.test(error.message)) throw new Error('SELF_IMPROVEMENT_REPANEL_DUPLICATE_ACTIVE');
      throw error;
    }
    return this.getImprovement(id);
  }

  /**
   * D5: the pre-screen (enforce mode) parks a confident 'no' before any panel review. Audited as a `prescreen_park` judgment
   * whose reason starts with `prescreen:` — that row is what makes the parked proposal requeue-able (D2) and keeps it out of
   * dissent refinement (it has no panel dissent). Only from 'proposed'; null when the proposal moved on meanwhile.
   */
  parkByPrescreen(id: string, reason: string): ImprovementProposal | null {
    const now = new Date().toISOString();
    const parked = this.db.transaction(() => {
      const changed = this.db.prepare("UPDATE self_improvements SET status = 'needs_more_evidence', updated_at = ? WHERE id = ? AND status = 'proposed'").run(now, id).changes;
      if (changed) this.db.prepare(`INSERT INTO judgments (id, judgment, subject_type, subject_id, state_hash, mode, decision, reason, created_at)
        VALUES (?, 'prescreen_park', 'self_improvement', ?, 'proposal_prescreen', 'enforce', 'no', ?, ?)`).run(randomUUID(), id, `${PRESCREEN_PARK_PREFIX}${reason}`.slice(0, 300), now);
      return changed === 1;
    })();
    return parked ? this.getImprovement(id) : null;
  }

  private authorizeGoal(id: string, approvedBy: string, oracleLane = false): ImprovementProposal {
    const proposal = this.getImprovement(id);
    if (proposal.status !== 'proposed') throw new Error('SELF_IMPROVEMENT_NOT_PROPOSED');
    if (!proposal.panelId) throw new Error('SELF_IMPROVEMENT_PANEL_REQUIRED');
    const panel = this.panels.getPanel(proposal.panelId);
    // Z1: an oracle lane's review is its one-command oracle + the deterministic checks + the human merge; a panel that
    // already reached 'blocked' still stops it
    const consensusOk = oracleLane
      ? !(panel.status === 'consensus_ready' && panel.consensus.decision === 'blocked')
      : panel.status === 'consensus_ready' && panel.consensus.decision === 'goal';
    if (!consensusOk) throw new Error('SELF_IMPROVEMENT_CONSENSUS_REQUIRED');
    const reviewerActors = (this.db.prepare('SELECT reviewer_actor FROM specialist_reviews WHERE panel_id = ?').all(panel.id) as Array<{ reviewer_actor?: string }>)
      .map((review) => review.reviewer_actor)
      .filter(Boolean);
    if (reviewerActors.includes(approvedBy)) throw new Error('SELF_IMPROVEMENT_OPERATOR_SEPARATION_REQUIRED');
    const now = new Date().toISOString();
    this.db.prepare("UPDATE self_improvements SET status = 'scheduled', approved_by = ?, updated_at = ? WHERE id = ?")
      .run(approvedBy, now, id);
    this.db.prepare("UPDATE specialist_panels SET status = 'goal_created', updated_at = ? WHERE id = ?")
      .run(now, panel.id);
    return this.getImprovement(id);
  }

  completeImprovement(id: string): void {
    if (this.getImprovement(id).status !== 'evaluating') throw new Error('SELF_IMPROVEMENT_NOT_EVALUATING');
    this.transition(id, 'applied');
  }

  rejectImprovement(id: string): ImprovementProposal {
    const proposal = this.getImprovement(id);
    if (!['proposed', 'scheduled'].includes(proposal.status)) throw new Error('SELF_IMPROVEMENT_CLOSED');
    this.db.transaction(() => {
      this.transition(id, 'rejected');
      if (proposal.panelId) {
        this.db.prepare("UPDATE specialist_panels SET status = 'cancelled', updated_at = ? WHERE id = ?")
          .run(new Date().toISOString(), proposal.panelId);
      }
    })();
    return this.getImprovement(id);
  }

  private createProposal(input: ProposalInput, includeExisting = false): ImprovementProposal | null {
    return this.createProposalWithOutcome(input, includeExisting).proposal;
  }

  /** createProposal plus whether an active proposal with the same fingerprint already existed (AC-10 duplicate reason). */
  private createProposalWithOutcome(input: ProposalInput, includeExisting = false): { proposal: ImprovementProposal | null; duplicateOf: string | null } {
    const fingerprint = createHash('sha256')
      .update(`${input.source}\0${input.title.trim().toLowerCase()}\0${input.description.trim().toLowerCase()}`)
      .digest('hex');
    const duplicate = this.db.prepare(
      "SELECT id FROM self_improvements WHERE fingerprint = ? AND status IN ('proposed', 'scheduled', 'executing', 'verified', 'evaluating', 'needs_grounding') LIMIT 1"
    ).get(fingerprint) as { id: string } | undefined;
    if (duplicate) {
      if (!includeExisting) return { proposal: null, duplicateOf: duplicate.id };
      return { duplicateOf: duplicate.id, proposal: this.db.transaction(() => {
        const proposal = this.getImprovement(duplicate.id);
        const additions = (input.evidenceRefs || []).filter(ref => !proposal.evidenceRefs.includes(ref));
        if (!additions.length || !proposal.panelId) return proposal;
        const panel = this.panels.getPanel(proposal.panelId);
        const now = new Date().toISOString();
        if (proposal.status === 'proposed' && panel.status === 'planned' && !panel.reviews?.length) {
          const evidenceRefs = [...new Set([...proposal.evidenceRefs, ...additions])];
          this.db.prepare('UPDATE self_improvements SET evidence_refs_json = ?, updated_at = ? WHERE id = ?')
            .run(JSON.stringify(evidenceRefs), now, proposal.id);
          this.db.prepare('UPDATE specialist_panels SET context_json = ?, updated_at = ? WHERE id = ?')
            .run(JSON.stringify({ ...panel.context, evidence_refs: evidenceRefs }), now, panel.id);
        } else {
          // Freeze the reviewed decision basis; later corroboration remains explicitly unreviewed.
          const pending = Array.isArray(panel.metadata.pending_evidence_refs) ? panel.metadata.pending_evidence_refs : [];
          this.db.prepare('UPDATE specialist_panels SET metadata = ?, updated_at = ? WHERE id = ?')
            .run(JSON.stringify({ ...panel.metadata, pending_evidence_refs: [...new Set([...pending, ...additions])] }), now, panel.id);
        }
        return this.getImprovement(proposal.id);
      })() };
    }

    const id = randomUUID();
    const now = new Date().toISOString();
    const evidenceRefs = Array.from(new Set(input.evidenceRefs || []));
    const grounding = assessGrounding({ description: input.description, rationale: input.rationale, evidenceRefs, grounding: input.grounding });
    if (groundingRequired() && GROUNDING_REQUIRED_SOURCES.has(input.source) && !grounding) {
      // Ungrounded free text never reaches the panel: park it visibly instead of spending reviews on it.
      this.db.prepare(`
        INSERT INTO self_improvements (
          id, type, title, description, rationale, source, status, priority,
          fingerprint, evidence_refs_json, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, 'needs_grounding', ?, ?, ?, ?, ?)
      `).run(id, input.type, input.title, input.description, input.rationale, input.source, input.priority, fingerprint, JSON.stringify(evidenceRefs), now, now);
      // shadow: record what this parked proposal is, to calibrate a ground-or-archive rule (fire-and-forget, fail-open)
      if (judgmentMode(reflectionTriage.id) !== 'off') void runJudgment(this.db, reflectionTriage, { type: 'self_improvement', id },
        { proposal: { title: input.title, description: input.description, rationale: input.rationale } }).catch(() => null);
      if (proposalDedupeEnabled()) void checkProposalDuplicate(this.db, { id, title: input.title, description: input.description }).catch(() => null);
      recordNegativeEvidenceMatches(this.db, { type: 'self_improvement', id }, `${input.title}\n${input.description}\n${input.rationale}`, 'proposal');
      return { proposal: this.getImprovement(id), duplicateOf: null };
    }
    const riskClass = input.type === 'security' ? 'high' : 'low';
    const specialistIds = input.type === 'security'
      ? ['systems_architect', 'security_reviewer']
      : ['systems_architect', 'runtime_engineer'];
    const priority = this.adjustPriorityForHistory(input.source, input.priority);

    const create = this.db.transaction(() => {
      this.db.prepare(`
        INSERT INTO self_improvements (
          id, type, title, description, rationale, source, status, priority,
          fingerprint, evidence_refs_json, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, 'proposed', ?, ?, ?, ?, ?)
      `).run(id, input.type, input.title, input.description, input.rationale, input.source, priority, fingerprint, JSON.stringify(evidenceRefs), now, now);
      const panel = this.panels.createPanel({
        topic: input.title,
        question: `Should self-improvement proposal ${id} be authorized as a goal?`,
        risk_class: riskClass,
        specialist_ids: specialistIds,
        context: { proposal_id: id, description: input.description, rationale: input.rationale, evidence_refs: evidenceRefs, ...(grounding ? { grounding } : {}) },
        metadata: { self_improvement_id: id },
      });
      this.db.prepare('UPDATE self_improvements SET panel_id = ?, grounding_json = ? WHERE id = ?').run(panel.id, grounding ? JSON.stringify(grounding) : null, id);
      if (input.refinedFromId) {
        this.db.prepare('UPDATE self_improvements SET refined_from_id = ? WHERE id = ?').run(input.refinedFromId, id);
        this.db.prepare('UPDATE self_improvements SET refined_at = ?, updated_at = ? WHERE id = ?').run(now, now, input.refinedFromId);
      }
    });
    create();
    // K2a (shadow): the same idea in other words — recorded, never acted on
    if (proposalDedupeEnabled()) void checkProposalDuplicate(this.db, { id, title: input.title, description: input.description }).catch(() => null);
    // K3 (NE_GENERATOR_CHECK_MODE=shadow): does the proposal name a negative-evidence entry? Recorded only, never acted on
    recordNegativeEvidenceMatches(this.db, { type: 'self_improvement', id }, `${input.title}\n${input.description}\n${input.rationale}`, 'proposal');
    return { proposal: this.getImprovement(id), duplicateOf: null };
  }

  /**
   * Turns a parked (needs_more_evidence) proposal's reviewer dissent into one
   * refined follow-up proposal, so specific, actionable feedback ("lacks
   * technical specifications for X") isn't just discarded — found on
   * 2026-09-19/20: 0 of 357 proposals ever reached 'goal', all from vague
   * reflections. Bounded to at most one refinement per original: guarded here
   * against a proposal that's already spawned one (refinedAt set) or that is
   * itself already a refinement (refinedFromId set) — no recursive chains.
   */
  refineFromDissent(parkedId: string, draft: { title: string; description: string; rationale: string; target?: string; acceptanceTest?: string; baselineMetric?: string; runtimeCommand?: string; artifactPath?: string; budget?: string }): ImprovementProposal | null {
    const parked = this.getImprovement(parkedId);
    if (parked.status !== 'needs_more_evidence') return null;
    if (parked.refinedAt || parked.refinedFromId) return null;
    return this.createProposal({
      type: parked.type,
      title: draft.title.slice(0, 80),
      description: draft.description,
      rationale: draft.rationale,
      source: 'refinement',
      priority: parked.priority,
      evidenceRefs: [...parked.evidenceRefs, `refinement-of:${parkedId}`],
      refinedFromId: parkedId,
      ...(draft.target ? { grounding: { target: draft.target, acceptanceTest: draft.acceptanceTest, baselineMetric: draft.baselineMetric, runtimeCommand: draft.runtimeCommand, artifactPath: draft.artifactPath, budget: draft.budget } } : {}),
    });
  }

  /**
   * G10: a Commons thread named the file and the test for a parked (needs_grounding) proposal, checked in code
   * (commons-grounding.ts). One grounded refinement per original, which goes to the specialist panel like any proposal.
   */
  groundFromCommons(parkedId: string, grounding: { target: string; acceptanceTest: string }, evidenceRef: string): ImprovementProposal | null {
    const parked = this.getImprovement(parkedId);
    if (parked.status !== 'needs_grounding' || parked.refinedAt || parked.refinedFromId) return null;
    return this.createProposal({
      // the pre-screen's names-file question reads only the description (judgments/proposal-prescreen.ts): with the grounded
      // target in the rationale alone, all 18 grounded refinements on prod were rejected 'names no concrete file'
      type: parked.type, title: parked.title.slice(0, 80),
      description: `${parked.description}\n\nTarget: ${grounding.target}. Test: ${grounding.acceptanceTest}.`,
      rationale: `${parked.rationale}\n\nGrounded by Agent Commons: target ${grounding.target}, test ${grounding.acceptanceTest}.`,
      source: 'refinement', priority: parked.priority,
      evidenceRefs: [...parked.evidenceRefs, `refinement-of:${parkedId}`, evidenceRef],
      refinedFromId: parkedId, grounding,
    });
  }

  /** Parked proposals eligible for exactly one refinement attempt, oldest first. */
  getRefinementEligible(limit: number): ImprovementProposal[] {
    const normalizedLimit = Math.max(1, Math.min(Number(limit) || 10, 50));
    // With Commons review enabled, refine only proposals whose review finished (or timed out),
    // reviewed-first; otherwise behaviour is unchanged (oldest first).
    const gated = process.env.COMMONS_PROPOSAL_REVIEW_ENABLED === 'true';
    const rows = this.db.prepare(`
      SELECT s.* FROM self_improvements s
      LEFT JOIN commons_proposal_reviews r ON r.improvement_id = s.id
      WHERE s.status = 'needs_more_evidence' AND s.refined_at IS NULL AND s.refined_from_id IS NULL
        AND NOT EXISTS (SELECT 1 FROM judgments pp WHERE pp.judgment = 'prescreen_park' AND pp.subject_id = s.id)
        AND (? = 0 OR r.status IN ('completed', 'timeout'))
      ORDER BY (r.status = 'completed') DESC, s.created_at ASC LIMIT ?
    `).all(gated ? 1 : 0, normalizedLimit);
    return (rows as ImprovementRow[]).map((row) => this.rowToProposal(row));
  }

  /**
   * The first real outcome-feedback signal in this pipeline: found
   * 2026-09-21 that nothing reads past self_improvements/goals outcomes to
   * adjust future proposal generation — every past result was write-only.
   * Deliberately narrow: one signal (recent park rate for this source), one
   * bounded adjustment (priority only, never suppresses a proposal or
   * changes its content), applied uniformly across every source so a
   * struggling source (including 'refinement' itself) shows up rather than
   * being exempted from measurement.
   */
  private adjustPriorityForHistory(source: string, basePriority: number): number {
    // Thompson sampling over the source's recent outcomes: success = the proposal survived
    // verification, failure = it regressed/was rejected, parked counts half a failure (no_change is unlabeled). A struggling source is de-prioritised, an unproven one keeps exploring.
    const rows = this.db.prepare(`
      SELECT status, COUNT(*) as n FROM (
        SELECT status FROM self_improvements
        WHERE source = ? AND status IN ('verified', 'evaluating', 'applied', 'regressed', 'rejected', 'needs_more_evidence')
        ORDER BY created_at DESC LIMIT 50
      ) GROUP BY status
    `).all(source) as Array<{ status: string; n: number }>;
    const count = (statuses: string[]) => rows.filter((row) => statuses.includes(row.status)).reduce((sum, row) => sum + row.n, 0);
    const successes = count(['verified', 'evaluating', 'applied']);
    const failures = count(['regressed', 'rejected']); // no_change is ambiguous (no-op scanner era), not evidence against a source
    const parked = count(['needs_more_evidence']);
    if (successes + failures + parked < 5) return basePriority; // not enough resolved history to judge yet
    const theta = this.sampleBeta(1 + successes, 1 + failures + 0.5 * parked);
    return Math.min(1, Math.max(0.1, basePriority * (0.5 + theta)));
  }

  /**
   * Records what a goal's run actually achieved for its proposal (only from an in-flight state).
   * 'verified' also overrides a 'regressed': a later passing verification of the same work is the truer outcome
   * (2026-09-24: a verify racing a still-running security checker recorded 'regressed' for two verified runs).
   */
  /** `infra_failed`: the run never produced an evaluable change (runtime exit/timeout/contract) — no verdict on the proposal. */
  recordOutcome(id: string, outcome: 'verified' | 'regressed' | 'no_change' | 'infra_failed'): boolean {
    const from = outcome === 'verified' ? "('scheduled', 'executing', 'regressed', 'infra_failed')" : "('scheduled', 'executing')";
    const result = this.db.prepare(`UPDATE self_improvements SET status = ?, updated_at = ? WHERE id = ? AND status IN ${from}`)
      .run(outcome, new Date().toISOString(), id);
    return result.changes === 1;
  }

  private transition(id: string, status: ImprovementStatus): void {
    const result = this.db.prepare('UPDATE self_improvements SET status = ?, updated_at = ? WHERE id = ?')
      .run(status, new Date().toISOString(), id);
    if (result.changes === 0) throw new Error('SELF_IMPROVEMENT_NOT_FOUND');
  }

  private classifyImprovement(text: string): ImprovementProposal['type'] {
    const lower = text.toLowerCase();
    if (lower.includes('security') || lower.includes('vulnerability')) return 'security';
    if (lower.includes('performance') || lower.includes('slow') || lower.includes('optimize')) return 'performance';
    if (lower.includes('refactor') || lower.includes('cleanup') || lower.includes('restructure')) return 'refactor';
    if (lower.includes('fix') || lower.includes('bug') || lower.includes('error') || lower.includes('handle') || lower.includes('catch') || lower.includes('resolve')) return 'bug_fix';
    return 'feature';
  }

  private rowToProposal(row: ImprovementRow): ImprovementProposal {
    return {
      id: row.id,
      type: row.type as ImprovementProposal['type'],
      title: row.title,
      description: row.description,
      rationale: row.rationale,
      source: row.source as ImprovementProposal['source'],
      status: row.status as ImprovementStatus,
      priority: row.priority,
      evidenceRefs: JSON.parse(row.evidence_refs_json || '[]'),
      panelId: row.panel_id || null,
      approvedBy: row.approved_by || null,
      refinedAt: row.refined_at || null,
      refinedFromId: row.refined_from_id || null,
      createdAt: row.created_at,
      updatedAt: row.updated_at || row.created_at,
    };
  }
}

/** Beta(alpha, beta) sample via two Gamma draws (Marsaglia-Tsang). Injectable for deterministic tests. */
export function betaSample(alpha: number, beta: number, rng: () => number = Math.random): number {
  const normal = () => Math.sqrt(-2 * Math.log(1 - rng())) * Math.cos(2 * Math.PI * rng());
  const gamma = (shape: number): number => {
    if (shape < 1) return gamma(shape + 1) * Math.pow(rng(), 1 / shape);
    const d = shape - 1 / 3;
    const c = 1 / Math.sqrt(9 * d);
    for (;;) {
      const x = normal();
      const v = Math.pow(1 + c * x, 3);
      if (v <= 0) continue;
      const u = rng();
      if (Math.log(u) < 0.5 * x * x + d - d * v + d * Math.log(v)) return d * v;
    }
  };
  const a = gamma(alpha);
  const b = gamma(beta);
  return a / (a + b);
}
