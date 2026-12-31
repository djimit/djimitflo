import fs from 'fs';
import { randomUUID } from 'crypto';
import type { Database } from 'better-sqlite3';
import { detectStallsWithHealth, type DetectorHealth, type Stall } from './stall-watch';
import { subtractionKpi, type SubtractionKpi } from './subtraction-kpi';
import type { CapabilityVerdict } from './capability-chain';
import { infraFailing } from './evolution-gym-service';
import { ATTRIBUTION_OF_PROPOSAL, decisionsInbox, openDecisionCounts } from './decisions-inbox';
import { listSchedulers, type SchedulerHealth, type SchedulerStatus } from './scheduler-registry';
import { nonMakerRunSql, outcomeAttributionEnabled } from './outcome-attribution';
import { supersededMergeOutcomeSql } from './merge-superseded';
import { realRunIdSql, realRunSql } from './synthetic-runs';
import { evolutionLineage, postVerificationRegressions } from './evolution-lineage';
import { panelAttemptMetrics, type PanelAttemptMetrics } from './panel-attempt-metrics';
import { unitEconomics, type UnitEconomics } from './unit-economics';
import { dependencyHuman, openLoopPrSplit, optionalLabelling, type OptionalLabelling } from './needs-you-classes';

/**
 * S1 (operator 2026-09-28): one read-only snapshot of what the operator otherwise measures by hand over SSH —
 * scorecard + guardrails (plan §3), stalls, gym species (D6), remote workers, model/judgment usage. Every query is
 * fail-soft (a missing table yields null), so the cockpit never breaks on an older or partial schema.
 * Cockpit 3.0: fail-soft is not fail-green — a failed query is null + an `errors` entry, and a guardrail without its
 * inputs is UNKNOWN, never ok.
 */
export type HealthState = 'HEALTHY' | 'DEGRADED' | 'BREACHED' | 'UNKNOWN' | 'STALE' | 'NOT_APPLICABLE';
/** worst first; `health` is the worst state of the guardrails (plus DEGRADED for a partial snapshot or an open stall) */
const SEVERITY: HealthState[] = ['BREACHED', 'UNKNOWN', 'STALE', 'DEGRADED', 'HEALTHY', 'NOT_APPLICABLE'];
export const worstState = (states: HealthState[]): HealthState =>
  states.reduce<HealthState>((w, x) => (SEVERITY.indexOf(x) < SEVERITY.indexOf(w) ? x : w), 'NOT_APPLICABLE');
/**
 * split: regressions by attributed class — with OUTCOME_ATTRIBUTION_ENABLED the guardrail counts maker only.
 * unknown = no outcome_attribution judgment (was silently 'maker'). ok = state === 'HEALTHY' (kept for older clients).
 */
export interface Guardrail { name: string; ok: boolean; state: HealthState; value: number | null; limit: string; split?: { maker: number; reviewer: number; environment: number; unknown: number; post_verification: number | null };
  /** E4: the panel guardrail's attempt split (7 d) — services/panel-attempt-metrics.ts */
  attempts?: PanelAttemptMetrics['seat_attempts']['totals'] & { legacy: PanelAttemptMetrics['legacy'] } }
export interface CockpitSnapshot {
  at: string;
  /** one id per snapshot; every section is read in this one synchronous pass, so `at` is each section's observation time */
  snapshot_id: string;
  health: HealthState;
  /** sections whose query failed (missing table, SQL error) — their values are null/empty, not zero */
  errors: Array<{ section: string; message: string }>;
  build: { commit: string | null; build_time: string | null };
  scorecard: Record<string, number | null>;
  guardrails: Guardrail[];
  /** current stalls (an operator-action stall stays here and is also counted in needs_you.operator_stalls) */
  stalls: Stall[];
  /** a detector finding dated in the future (an admission that expires in 15 d): a deadline, not a stall — no health effect */
  warnings: Warning[];
  /** stale: no outcome for 72 h — the species is not running, whatever its success rate says (sorted after the active ones) */
  /** avg_tokens: mean over the outcomes whose runtime reported a count; null = none did (unknown, not 0) */
  gym: Array<{ species: string; outcomes: number; successes: number; success_pct: number; avg_seconds: number; avg_tokens: number | null; last: string; benched: boolean; stale: boolean }>;
  /** W3: what waits for the operator right now (the /decisions sections). */
  /** null = that count could not be read (see errors) — never shown as 'nothing waiting' */
  needs_you: { approvals: number | null; requeue: number | null; labels: number | null; memory_review: number | null;
    /** UX-6: every other thing that can block the loop on the operator */
    /** open loop draft PRs wait for a human merge or close; draft_prs (unsettled) also holds merged PRs still settling */
    /** stalls: current stalls the system side owns (not counted); operator_stalls: stalls whose remedy is an operator act (counted) */
    proposals: number | null; draft_prs: number | null; open_prs: number | null; stalls: number | null; operator_stalls: number | null; approvals_expiring: number | null;
    join_requests: number | null; shell_requests: number | null;
    /** proposals listed in two sections (operator requeue + unlabelled pre-screen) — subtracted once from total */
    shared_subjects: number | null;
    /**
     * HUMAN_DECISION items only (needs-you-classes.ts): approvals + join + shell requests, requeue rows no system handles,
     * memory reviews (not template duplicates), the audit batch, flagged loop PRs, Dependabot PRs the lane leaves to a human
     * (when the lane is tracked), stalls that tell the operator to act, and proposals when no auto-review panel runs. Not:
     * labels (optional_labelling), system stalls, warnings and panel-reviewed proposals (system). null if any part is unknown.
     */
    total: number | null;
    /** open_prs split: audit-sample PRs (one weekly batch), the rest (flagged: the auto-merge lane did not take them) and
     * system_prs (waiting / capped / audit_passed / transient ineligible, and in AUDIT_SAMPLE_AUTO_MODE=act an audit not yet run: the lane still handles them — shown, not in total) */
    audit_batch: number | null; flagged_prs: number | null; system_prs: number | null;
    /** open Dependabot PRs the dependency lane leaves to a human; null + dependency_tracked false when the lane is off */
    dependency_human: number | null; dependency_tracked: boolean;
    /** ground-truth labelling (D5, CAR, E1, DI-001): optional, its own count, never in total */
    optional_labelling: OptionalLabelling | null;
    /** what the system handles (shown, not in total): auto-requeue rows, stalls, panel-reviewed proposals */
    system: { requeue_will_handle: number | null; requeue_mode: string | null; proposals_auto_reviewed: boolean };
    /** requeue candidates that are system work, not decisions (counted, never hidden) */
    system_requeue: Partial<Record<'budgeted_requeue' | 'infra_failed' | 'attribution_unknown' | 'not_actionable', number>> | null };
  /** UX-8: armed/off = intent; by_status + health = execution (Cockpit 3.0: armed_not_ticking / failing degrade the snapshot) */
  schedulers: { armed: number; off: number; by_status: Record<SchedulerStatus, number>; health: SchedulerHealth };
  /** stall detectors: an `error` detector means its subsystem is unwatched — an empty stall list is then not 'healthy' */
  detectors: DetectorHealth[];
  /** Y2: maker outcomes per strategy genome and maker skill (30 d) — what Y3's dreaming mutates and the bandit selects.
   *  scope: 'gym' for loop-maker:gym:* (benchmark makers), 'production' for makers on real goals — never mixed in one table. */
  genomes: Array<{ genome: string; skill_id: string; scope: 'gym' | 'production'; outcomes: number; wins: number; win_pct: number }>;
  remote_workers: Array<{ host: string; claims_24h: number; last_claim: string | null; interrupted_24h: number }>;
  maker_usage_7d: Array<{ role: string; runtime: string; model: string | null; leases: number; tokens: number }>;
  judgments_7d: Array<{ judgment: string; calls: number; errors: number; input_tokens: number }>;
  deploys: Array<{ at: string; event: string; sha: string; detail: string }>;
  /** 'Restore Evolutionary Health': lineage funnel, 4-way regression split, survival-adjusted NEV (shadow, read-only) */
  evolution: ReturnType<typeof evolutionLineage> | null;
  /** Workstream B: capability chain per watched capability (state, broken link, observed facts, remediation) */
  capabilities: CapabilityVerdict[];
  /** SOUL.md subtraction KPI: lines/files/routes added vs removed per ISO week, last 8 (report-only; null weeks + reason without git) */
  subtraction: SubtractionKpi;
  /** G0.3/G0.4: € and operator minutes per verified / surviving change (30 d); null prices = unknown, never 0 */
  unit_economics: UnitEconomics | null;
}

export function operatorCockpit(db: Database, now = Date.now(), env: NodeJS.ProcessEnv = process.env): CockpitSnapshot {
  const d7 = new Date(now - 7 * 86_400_000).toISOString(); const d1 = new Date(now - 86_400_000).toISOString();
  const errors: CockpitSnapshot['errors'] = [];
  const fail = (section: string, e: unknown) => { errors.push({ section, message: (e instanceof Error ? e.message : String(e)).slice(0, 200) }); };
  let section = 'scorecard';
  const one = (sql: string, ...args: unknown[]): number | null => {
    try { const r = db.prepare(sql).get(...args) as Record<string, unknown> | undefined; const v = r ? Object.values(r)[0] : null; return v === null || v === undefined ? null : Number(v); } catch (e) { fail(section, e); return null; }
  };
  const all = <T>(sql: string, ...args: unknown[]): T[] | null => { try { return db.prepare(sql).all(...args) as T[]; } catch (e) { fail(section, e); return null; } };
  // Window spend includes failures. Direct spend follows all attempts of the verified
  // proposals, even older ones. Neither ratio is defined with incomplete usage.
  const verified = one("SELECT COUNT(*) FROM self_improvements WHERE status = 'verified' AND updated_at >= ?", d7);
  const worker = "l.role IN ('maker', 'checker', 'security_checker') AND l.runtime != 'manual'";
  const tokens = `CASE WHEN json_valid(l.metadata) THEN CASE
    WHEN json_type(l.metadata, '$.runtime_usage.total_tokens') = 'integer'
    AND json_extract(l.metadata, '$.runtime_usage.total_tokens') BETWEEN 0 AND 9007199254740991
    THEN json_extract(l.metadata, '$.runtime_usage.total_tokens') END END`;
  const spend = all<{ leases: number; measured: number; reported: number | null }>(
    `SELECT COUNT(*) AS leases, COUNT(${tokens}) AS measured, SUM(${tokens}) AS reported
     FROM worker_leases l WHERE ${worker} AND l.created_at >= ? AND ${realRunIdSql('l.loop_run_id')}`, d7)?.[0];
  const perVerified = verified && spend?.reported != null && spend.leases === spend.measured
    ? Math.round(spend.reported / verified) : null;
  // The event stream can stop before the child. Even multiple step reports
  // only identify a lease with partial evidence, never its final usage.
  const timing = env.WORKER_TIMING_MODE === 'shadow';
  const gaps = timing && spend && spend.leases > spend.measured
    ? all<{ held: number; partial: number }>(`SELECT COUNT(*) AS held, COUNT(CASE WHEN EXISTS (
        SELECT 1 FROM execution_events e INDEXED BY idx_execution_events_task_id
        WHERE e.task_id = t.id AND e.event_type IN ('log', 'error')
          AND json_extract(e.metadata, '$.executor') = 'opencode'
          AND json_type(e.metadata, '$.step_finish') = 'true'
          AND json_type(e.metadata, '$.tokens.total') = 'integer'
          AND json_extract(e.metadata, '$.tokens.total') BETWEEN 0 AND 9007199254740991
      ) THEN 1 END) AS partial
      FROM worker_leases l JOIN tasks t ON t.id = json_extract(l.metadata, '$.execution_task_id')
      WHERE ${worker} AND l.runtime = 'opencode' AND l.created_at >= ? AND ${tokens} IS NULL
        AND ${realRunIdSql('l.loop_run_id')}
        AND t.status = 'paused' AND json_extract(t.metadata, '$.lease_id') = l.id
        AND json_extract(t.metadata, '$.loop_run_id') = l.loop_run_id
        AND json_type(t.metadata, '$.execution_recovery_hold') = 'true'
        AND json_extract(t.metadata, '$.execution_recovery_reason') = 'server_restart'
        AND json_extract(t.metadata, '$.execution_recovery_outcome') = 'unknown'`, d7)?.[0]
    : undefined;
  const scorecard = {
    verified_7d: verified,
    regressed_7d: one("SELECT COUNT(*) FROM self_improvements WHERE status = 'regressed' AND updated_at >= ?", d7),
    infra_failed_7d: one("SELECT COUNT(*) FROM self_improvements WHERE status = 'infra_failed' AND updated_at >= ?", d7),
    approvals_decided_7d: one("SELECT COUNT(*) FROM approvals WHERE status IN ('approved', 'denied') AND updated_at >= ?", d7),
    approvals_expired_7d: one("SELECT COUNT(*) FROM approvals WHERE status = 'expired' AND updated_at >= ?", d7),
    approvals_pending: one("SELECT COUNT(*) FROM approvals WHERE status = 'pending'"),
    // U3: synthetic PR-review bookkeeping runs and their leases are not loop work (synthetic-runs.ts)
    runs_failed_7d: one(`SELECT COUNT(*) FROM loop_runs WHERE status IN ('failed', 'interrupted') AND created_at >= ? AND ${realRunSql()}`, d7),
    // #784 quarantines invalid answers instead of storing a coerced 'could not be parsed' review: count both, so neither the
    // pre-#784 rows nor the new attempts read as 0; an unreadable quarantine table is UNKNOWN (null), not 0
    panel_unparseable_7d: one(`SELECT (SELECT COUNT(*) FROM specialist_reviews WHERE findings_json LIKE '%could not be parsed%' AND created_at >= ?)
      + (SELECT COUNT(*) FROM specialist_review_quarantine WHERE created_at >= ?)`, d7, d7),
    ...(timing && spend && spend.leases > spend.measured ? {
      restart_gaps_7d: gaps?.held ?? null, restart_gaps_with_steps_7d: gaps?.partial ?? null,
    } : {}),
    worker_leases_7d: spend?.leases ?? null,
    measured_worker_leases_7d: spend?.measured ?? null,
    reported_worker_tokens_7d: spend?.reported ?? null,
    spend_per_verified_change_7d: perVerified,
    tokens_per_verified_change_7d: perVerified, // older clients
    direct_tokens_per_verified_change_7d: verified ? one(`SELECT CASE
      WHEN COUNT(DISTINCT s.id) = ? AND COUNT(*) = COUNT(${tokens})
      THEN ROUND(SUM(${tokens}) * 1.0 / COUNT(DISTINCT s.id)) END
      FROM self_improvements s JOIN goals g ON g.improvement_id = s.id JOIN loop_runs r ON r.goal_id = g.id
      JOIN worker_leases l ON l.loop_run_id = r.id
      WHERE s.status = 'verified' AND s.updated_at >= ? AND ${worker} AND ${realRunSql('r')}`, verified, d7) : null,
    reflection_inflow_24h: one("SELECT COUNT(*) FROM self_improvements WHERE source = 'reflection' AND created_at >= ?", d1),
    needs_grounding_stock: one("SELECT COUNT(*) FROM self_improvements WHERE status = 'needs_grounding'"),
    needs_more_evidence_stock: one("SELECT COUNT(*) FROM self_improvements WHERE status = 'needs_more_evidence'"),
    memory_reads_7d: one('SELECT COUNT(*) FROM memory_access_log WHERE accessed_at >= ?', d7),
  };
  const v = scorecard.verified_7d;
  // funnel phase 3: each regressed proposal by its newest outcome attribution (on the proposal or any of its runs); none = unknown
  section = 'regression_split';
  const split = { maker: 0, reviewer: 0, environment: 0, unknown: 0, post_verification: null as number | null };
  const splitRows = all<{ cls: string | null; n: number }>(`SELECT ${ATTRIBUTION_OF_PROPOSAL} AS cls, COUNT(*) AS n
    FROM self_improvements s WHERE s.status = 'regressed' AND s.updated_at >= ? GROUP BY 1`, d7);
  for (const r of splitRows ?? []) {
    if (r.cls === 'reviewer_failure') split.reviewer += r.n; else if (r.cls === 'environment_failure') split.environment += r.n;
    else if (r.cls === 'maker_failure') split.maker += r.n; else split.unknown += r.n;
  }
  const attributed = outcomeAttributionEnabled(env);
  // evolutionary regressions = maker (mutation) failures + verified-and-merged changes that did not survive; a reviewer
  // rejection is the gate working, not a regression
  split.post_verification = postVerificationRegressions(db, d7, now);
  const regressions = attributed ? (splitRows && split.post_verification !== null ? split.maker + split.post_verification : null) : scorecard.regressed_7d;
  const state = (value: number | null, bad: boolean): HealthState => (value === null ? 'UNKNOWN' : bad ? 'BREACHED' : 'HEALTHY');
  const guard = (g: Omit<Guardrail, 'ok'>): Guardrail => ({ ...g, ok: g.state === 'HEALTHY' });
  // regressions: maker-failed (attribution on) or all regressed proposals updated in 7 d, vs verified proposals updated in 7 d.
  // Unattributed regressions keep it DEGRADED under attribution: they may be maker failures nobody classified yet.
  let regState: HealthState = v === null ? 'UNKNOWN' : state(regressions, (regressions ?? 0) > v / 5);
  if (attributed && regState === 'HEALTHY' && split.unknown > 0) regState = 'DEGRADED';
  const expiredBad = (scorecard.approvals_expired_7d ?? 0) > (scorecard.approvals_decided_7d ?? 0) / 5;
  // plan §3 guardrails
  // E4: the same 7 d window split per attempt state (first pass / retry / parse / schema / generation / infra), legacy apart
  const panelAttempts7d = panelAttemptMetrics(db, { days: 7, now });
  const guardrails: Guardrail[] = [
    guard({ name: 'regressions', value: regressions, state: regState, split,
      limit: `<= verified/5 (${v === null ? '?' : (v / 5).toFixed(1)})${attributed ? `, maker failures + post-verification regressions${split.unknown ? `; ${split.unknown} unattributed` : ''}` : ''}` }),
    // specialist reviews created in 7 d whose findings could not be parsed; any is a breach
    guard({ name: 'panel unparseable (7 d)', value: scorecard.panel_unparseable_7d, limit: '0', state: state(scorecard.panel_unparseable_7d, (scorecard.panel_unparseable_7d ?? 0) > 0),
      attempts: { ...panelAttempts7d.seat_attempts.totals, legacy: panelAttempts7d.legacy } }),
    // reflection-sourced proposals created in the last 24 h
    // NOT_APPLICABLE when reflection proposals are capped at 0 (Y7): 0 inflow then says nothing about health
    guard({ name: 'reflection inflow (24 h)', value: scorecard.reflection_inflow_24h, limit: '<= 25',
      state: env.REFLECTION_PROPOSALS_MAX_PER_DAY === '0' ? 'NOT_APPLICABLE' : state(scorecard.reflection_inflow_24h, (scorecard.reflection_inflow_24h ?? 0) > 25) }),
    // approvals expired in 7 d vs approved + denied in 7 d — a ratio, not a trend
    guard({ name: 'approvals expired (7 d)', value: scorecard.approvals_expired_7d, limit: '<= decided/5 (7 d)',
      state: scorecard.approvals_decided_7d === null ? 'UNKNOWN' : state(scorecard.approvals_expired_7d, expiredBad) }),
  ];
  section = 'gym';
  const gym = (all<{ species: string; outcomes: number; successes: number; avg_seconds: number; avg_tokens: number | null; last: string }>(
    // per runtime@model (prod 2026-09-30: atomic@llama-router and atomic@qwen36-2060 were merged into one 'atomic' row)
    `SELECT replace(skill_id, 'loop-maker:gym:', '') || COALESCE('@' || model, '') AS species, COUNT(*) AS outcomes, SUM(success) AS successes,
       ROUND(AVG(duration_ms) / 1000) AS avg_seconds, ROUND(AVG(tokens_used)) AS avg_tokens, MAX(created_at) AS last
       FROM skill_outcomes WHERE domain = 'gym' GROUP BY skill_id, model ORDER BY outcomes DESC`) ?? [])
    .map((g) => {
      const stale = !(Date.parse(g.last) >= now - 72 * 3_600_000); // prod 08-10: species silent for days still read 'active'
      // the circuit breaker's own verdict: a benched species takes no gym work (prod 2026-09-30: benched for hours, unseen)
      let benched = false;
      try { benched = infraFailing(db, g.species, d1); } catch { /* loop_runs absent */ }
      return { ...g, success_pct: g.outcomes ? Math.round((100 * g.successes) / g.outcomes) : 0, benched, stale };
    })
    .sort((a, b) => Number(a.stale) - Number(b.stale)); // stable: active first, each group still by outcomes
  section = 'remote_workers';
  const remote_workers = all<{ host: string; claims_24h: number; last_claim: string | null; interrupted_24h: number }>(
    `SELECT json_extract(metadata, '$.gym.remote_host') AS host, SUM(created_at >= ?) AS claims_24h, MAX(created_at) AS last_claim,
       SUM(created_at >= ? AND status = 'interrupted') AS interrupted_24h FROM loop_runs WHERE json_extract(metadata, '$.gym.remote_host') IS NOT NULL GROUP BY host`, d1, d1) ?? [];
  section = 'usage';
  const maker_usage_7d = all<{ role: string; runtime: string; model: string | null; leases: number; tokens: number }>(
    `SELECT role, runtime, json_extract(metadata, '$.model') AS model, COUNT(*) AS leases, COALESCE(SUM(json_extract(metadata, '$.runtime_usage.total_tokens')), 0) AS tokens
       FROM worker_leases WHERE created_at >= ? AND runtime != 'manual' AND ${realRunIdSql('worker_leases.loop_run_id')} GROUP BY role, runtime, model ORDER BY tokens DESC`, d7) ?? []; // U3: by run — an LLM review checker is not 'manual'
  const judgments_7d = all<{ judgment: string; calls: number; errors: number; input_tokens: number }>(
    `SELECT judgment, COUNT(*) AS calls, SUM(decision = 'error') AS errors, COALESCE(SUM(input_tokens), 0) AS input_tokens FROM judgments WHERE created_at >= ? GROUP BY judgment ORDER BY calls DESC`, d7) ?? [];
  const d30 = new Date(now - 30 * 86_400_000).toISOString();
  // prod 08-10: the 'real makers' table was mostly gym makers (loop-maker:gym:*); each scope now gets its own top 20
  section = 'genomes';
  const genomesIn = (scope: 'gym' | 'production') => (all<{ genome: string; skill_id: string; outcomes: number; wins: number }>(
    `SELECT substr(r.value, 8) AS genome, s.skill_id, COUNT(*) AS outcomes, SUM(s.success) AS wins
       FROM skill_outcomes s, json_each(s.evidence_refs_json) r
      WHERE r.value LIKE 'genome:%' AND s.created_at >= ? AND (s.skill_id LIKE 'loop-maker:gym:%') = ?
        AND NOT (s.success = 0 AND ${nonMakerRunSql('s.task_id', env)}) AND NOT ${supersededMergeOutcomeSql('s')} GROUP BY 1, 2 ORDER BY outcomes DESC LIMIT 20`, d30, scope === 'gym' ? 1 : 0) ?? [])
    .map((g) => ({ ...g, scope, win_pct: g.outcomes ? Math.round((100 * g.wins) / g.outcomes) : 0 }));
  const genomes = [...genomesIn('production'), ...genomesIn('gym')];
  const ny = needsYouSnapshot(db, now, env);
  errors.push(...ny.errors);
  const { needs_you, stalls, warnings, detectors, capabilities } = ny;
  section = 'evolution';
  let evolution: CockpitSnapshot['evolution'] = null;
  try { evolution = evolutionLineage(db, now, env); for (const m of evolution.errors) fail('evolution', new Error(m)); } catch (e) { fail('evolution', e); }
  let unit_economics: UnitEconomics | null = null;
  try { unit_economics = unitEconomics(db, now); for (const m of unit_economics.errors) fail('unit_economics', new Error(m)); } catch (e) { fail('unit_economics', e); }
  const { armed, off, by_status, health: schedulersHealth } = listSchedulers(now);
  const health = worstState([...guardrails.map((g) => g.state), errors.length || stalls.length ? 'DEGRADED' : 'HEALTHY',
    // a failed detector leaves its subsystem unwatched; a scheduler that stopped ticking or fails is work that silently stopped
    detectors.some((d) => d.status === 'error') ? 'UNKNOWN' : 'HEALTHY', schedulersHealth === 'BREACHED' ? 'DEGRADED' : 'HEALTHY']);
  return {
    at: new Date(now).toISOString(), snapshot_id: randomUUID(), health, errors,
    build: { commit: process.env.DJIMITFLO_BUILD_COMMIT ?? null, build_time: process.env.DJIMITFLO_BUILD_TIME ?? null },
    scorecard, guardrails, stalls, warnings, gym, remote_workers, maker_usage_7d, judgments_7d, needs_you, schedulers: { armed, off, by_status, health: schedulersHealth }, detectors, genomes, deploys: recentDeploys(), evolution, capabilities,
    subtraction: subtractionKpi(env, now), unit_economics,
  };
}

/** a stall dated in the future: a deadline the operator should meet (e.g. a runtime admission that expires in 15 d) */
export type Warning = Stall & { due_in_days: number };
/**
 * Stalls whose remedy is an operator act — record a verdict, settle a trial, release a quarantined scheduler, reinstall a host
 * agent or token, redeploy a drifted service, reassess an admission — not something a system retries (truth audit 11-12:
 * experiment:ACE-001 "record a verdict or stop it" was listed under "system handles").
 */
const OPERATOR_STALL = /^(experiment:|gym:trial_blocked|scheduler:|fleet:agent_outdated:|fleet_drift:|host_token|runtime_admission:)/;

/**
 * W3 needs-you on its own (GET /api/health/needs-you: the sidebar badge, the tab title and the /decisions header show the
 * cockpit's number without building the whole cockpit). Splits the stall watch into current stalls and future-dated warnings.
 */
export function needsYouSnapshot(db: Database, now = Date.now(), env: NodeJS.ProcessEnv = process.env): {
  needs_you: CockpitSnapshot['needs_you']; stalls: Stall[]; warnings: Warning[]; detectors: DetectorHealth[]; capabilities: CapabilityVerdict[]; errors: CockpitSnapshot['errors'] } {
  const errors: CockpitSnapshot['errors'] = [];
  const fail = (section: string, e: unknown) => { errors.push({ section, message: (e instanceof Error ? e.message : String(e)).slice(0, 200) }); };
  const one = (sql: string, ...args: unknown[]): number | null => {
    try { const r = db.prepare(sql).get(...args) as Record<string, unknown> | undefined; const v = r ? Object.values(r)[0] : null; return v === null || v === undefined ? null : Number(v); } catch (e) { fail('needs_you', e); return null; }
  };
  const in60 = new Date(now + 3_600_000).toISOString();
  // same predicates as loop-draft-pr-service listDraftPrs().unsettled / countOpenLoopPrs, kept inline so a failure is recorded as a section error
  let needs_you: CockpitSnapshot['needs_you'] = { approvals: one("SELECT COUNT(*) FROM approvals WHERE status = 'pending'"), requeue: null, labels: null, memory_review: null,
    proposals: one("SELECT COUNT(*) FROM self_improvements WHERE status = 'proposed'"),
    // merged loop PRs still settling (survival not decided) — disjoint from open_prs, which counts never-polled PRs as open
    draft_prs: one("SELECT COUNT(*) FROM loop_runs WHERE json_extract(metadata, '$.pr_url') IS NOT NULL AND json_extract(metadata, '$.pr_outcome.state') = 'merged' AND json_extract(metadata, '$.pr_outcome.survived') IS NULL"),
    open_prs: one("SELECT COUNT(*) FROM loop_runs WHERE json_extract(metadata, '$.pr_url') IS NOT NULL AND COALESCE(json_extract(metadata, '$.pr_outcome.state'), 'open') = 'open'"),
    stalls: null, operator_stalls: null,
    approvals_expiring: one("SELECT COUNT(*) FROM approvals WHERE status = 'pending' AND expires_at IS NOT NULL AND expires_at <= ?", in60),
    join_requests: one("SELECT COUNT(*) FROM social_join_requests WHERE status = 'pending'"),
    shell_requests: one("SELECT COUNT(*) FROM fleet_commands WHERE status = 'pending_approval'"),
    shared_subjects: null, total: null, system_requeue: null, ...openLoopPrSplit(db, env),
    dependency_human: null, dependency_tracked: false, optional_labelling: null,
    system: { requeue_will_handle: null, requeue_mode: null, proposals_auto_reviewed: env.SELF_IMPROVEMENT_AUTO_REVIEW_ENABLED === 'true' } };
  const dep = dependencyHuman(db, env, now);
  needs_you.dependency_human = dep.count; needs_you.dependency_tracked = dep.tracked;
  let inbox: ReturnType<typeof decisionsInbox> | null = null;
  try {
    inbox = decisionsInbox(db, now, env);
    const counts = openDecisionCounts(inbox);
    needs_you = { ...needs_you, ...counts };
    const auto = inbox.totals.requeue_auto;
    needs_you.system = { ...needs_you.system, requeue_mode: auto?.mode ?? null, requeue_will_handle: auto ? (auto.mode === 'on' ? auto.will_handle : 0) : null };
    const c = inbox.totals.requeue_classes;
    needs_you.system_requeue = c ? { budgeted_requeue: c.budgeted_requeue ?? 0, infra_failed: c.infra_failed ?? 0, attribution_unknown: c.attribution_unknown ?? 0, not_actionable: c.not_actionable ?? 0 } : null;
    if (Object.values(counts).some((c) => c === null)) fail('decisions', new Error('a decisions inbox count query failed'));
  } catch (e) { fail('decisions', e); }
  needs_you.optional_labelling = optionalLabelling(db, inbox, now);
  let stalls: Stall[] = []; let warnings: Warning[] = [];
  // an empty list from a failed detector is not 'no stalls': stalls stays [] but needs_you.stalls null + an error
  let detectors: DetectorHealth[] = [];
  let capabilities: CapabilityVerdict[] = [];
  try {
    const report = detectStallsWithHealth(db, now, env); detectors = report.detectors; capabilities = report.capabilities;
    const future = (x: Stall) => x.since !== null && Date.parse(x.since) > now;
    stalls = report.stalls.filter((x) => !future(x));
    warnings = report.stalls.filter(future).map((x) => ({ ...x, due_in_days: Math.ceil((Date.parse(x.since as string) - now) / 86_400_000) }));
    needs_you.operator_stalls = stalls.filter((x) => OPERATOR_STALL.test(x.subsystem)).length;
    needs_you.stalls = stalls.length - needs_you.operator_stalls;
    for (const d of detectors) if (d.status === 'error') fail(`detector:${d.name}`, new Error(d.error ?? 'detector query failed'));
  } catch (e) { fail('stalls', e); }
  // human decisions only (operator-action stalls included); labels are optional_labelling and other stalls are system health, so shared_subjects (a requeue row that
  // is also an unlabelled pre-screen rejection) no longer double-counts and is not subtracted
  const human = [needs_you.approvals, needs_you.join_requests, needs_you.shell_requests, needs_you.requeue, needs_you.memory_review,
    needs_you.audit_batch, needs_you.flagged_prs, needs_you.operator_stalls,
    ...(needs_you.dependency_tracked ? [needs_you.dependency_human] : []),
    ...(needs_you.system.proposals_auto_reviewed ? [] : [needs_you.proposals])];
  needs_you.total = human.some((x) => x === null) ? null : (human as number[]).reduce((a, b) => a + b, 0);
  return { needs_you, stalls, warnings, detectors, capabilities, errors };
}

/** Last deploy events written by the host's auto-deploy.sh into the mounted data dir (newest first). */
export function recentDeploys(file = process.env.DEPLOY_LOG_PATH || '/data/deploy-log.jsonl', limit = 12): CockpitSnapshot['deploys'] {
  try {
    return fs.readFileSync(file, 'utf8').trim().split('\n').slice(-limit).reverse()
      .map((line) => { try { return JSON.parse(line) as CockpitSnapshot['deploys'][number]; } catch { return null; } })
      .filter((e): e is CockpitSnapshot['deploys'][number] => Boolean(e?.event));
  } catch { return []; }
}
