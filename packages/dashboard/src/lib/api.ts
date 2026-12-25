/**
 * API client for Djimitflo backend
 */

import type {
  LoopPrSettlementState,
  ApprovalRequest,
  ApprovalPolicy,
  ExecutionPolicy,
  RiskAssessment,
  Task,
  TaskCreateInput,
  TaskUpdateInput,
  Agent,
  MCPServer,
  MCPServerCreateInput,
  MCPTool,
  ExecutionEvent,
  Approval,
  ApprovalDecision,
  ExecutionEvidence,
  ExecutionSummary,
  FileChange,
  ObservabilityMetrics,
  AuditTrailEntry,
  Repository,
  RepositoryScanResult,
  RepositoryHealthFinding,
  AgentsMdIssue,
  ExportFormat,
  ExportRequest,
} from '@djimitflo/shared';

import { API_BASE, authenticatedFetch } from './auth-store';
export { API_BASE } from './auth-store';

/** DF-07: `status` is transport only; `state` is the integration ladder justified by `state_evidence` (absent on an older server = UNKNOWN). */
export type IntegrationState = 'CONFIGURED' | 'CONNECTED' | 'HEALTHY' | 'DEGRADED' | 'FAILED' | 'DISABLED' | 'UNKNOWN';
export type ServiceStatus = { names: string[]; endpoint: string; status: 'up' | 'reachable' | 'degraded' | 'down'; http: number | null; ms: number | null; error: string | null;
  state?: IntegrationState; state_evidence?: string; last_success_at?: string | null; last_failure_at?: string | null; evidence_source?: string | null };
/** GET /api/health/config (DF-08): per key value (null = unset), source, documented default, override and activation; plus the running build. */
export interface RuntimeConfigEntry {
  name: string; value: string | null; masked: boolean; group: string; area: string;
  source: 'env' | 'default' | 'unset'; default: string | null; overridden: boolean | null; takes_effect: 'restart'; stale?: boolean | null;
  /** modes the runbook documents for this flag (default first); null/absent when it lists none */
  accepted?: string[] | null;
}
export interface RuntimeConfig {
  entries: RuntimeConfigEntry[]; masked: number;
  build: { commit: string | null; built_commit: string | null; build_source: string | null; build_time: string | null; instance_id: string | null; commit_matches_build: boolean };
}

export type FleetHost = { host: string; last_seen: string; seconds_ago: number; live: boolean; agent_version: string | null; info: Record<string, unknown> };
export type FleetCommand = { id: string; host: string; kind: 'diagnostic' | 'shell'; command: string; command_sha256: string; status: string; requested_by: string;
  approved_by: string | null; approved_at: string | null; expires_at: string | null; decided_reason: string | null; started_at: string | null;
  finished_at: string | null; exit_code: number | null; output: string | null; created_at: string; self_approved?: number | boolean };

interface DedupeStat { units: number; clusters: number; duplicate_units: number; inflation_factor: number | null }
export interface ExpertDedupeReport {
  at: string;
  totals: DedupeStat & { duplicate_clusters: number; distinct_titles: number };
  by_kind: Array<DedupeStat & { kind: string }>;
  by_key_type: Array<DedupeStat & { key_type: string }>;
  metrics_if_collapsed: {
    funnel: { units_before: number; units_after: number; cells_changed: number };
    gap_demand: { areas_annotated_before: number; areas_annotated_after: number; total_before: number; total_after: number } | null;
    knowledge_fitness: { inventory_before: number; inventory_after: number; used_items_before: number; used_items_after: number; used_items_in_duplicate_clusters: number; unused_before: number; unused_after: number } | null;
  };
  writes: 0;
}

export type KnowledgeOverview = {
  at: string;
  sources: Array<{ source: string; events: number; events_7d: number; last: string | null; yes: number; uncertain: number; no: number; units: number; relevant_pct: number | null }>;
  relevance: { yes: number; uncertain: number; no: number };
  recent_relevant: Array<{ ref: string; title: string; source: string; at: string }>;
  kb_retrieval: { hits_30d: number; panels_30d: number; last: string | null };
  interest_profile: { at: string; terms: string[] } | null;
  /** K1: mirrors services/knowledge-fitness.ts (absent on servers before K1) */
  fitness?: KnowledgeFitness;
  /** DI-001 C: mirrors services/knowledge-overview.ts relevance_pause (the dashboard reads the fields below) */
  relevance_pause?: { paused: boolean; unjudged: { pending: number; rejected: number; unit: number }; backlog: number;
    unjudged_since?: string | null; last_verdict_at?: string | null };
};

export type KnowledgeFitnessStatus = 'used_with_value' | 'used_no_value' | 'inconclusive' | 'unused' | 'insufficient';
export type KnowledgeFitness = {
  at: string; window_days: number; half_life_days: number; min_n: number;
  baseline: { n: number; verified_rate: number | null };
  runs: { in_window: number; maker_attributable: number; non_maker: number; unattributed: number };
  by_kind: Array<{ kind: string; inventory: number | null; used_with_value: number; used_no_value: number; inconclusive?: number; insufficient: number; unused: number | null }>;
  top: Array<{ kind: string; id: string; title: string | null; n_used: number; n_verified: number; n_regressed: number; n_survived_14d: number | null;
    wilson: [number, number] | null; last_used_at: string | null; decayed_verified_rate: number | null; status: KnowledgeFitnessStatus }>;
  rule: string;
};

/** K4: GET /api/health/skills (read:evidence) — record-only skill / anti-pattern cards; mirrors services/skill-distillation.ts. */
export type SkillCardsView = {
  mode: 'off' | 'shadow';
  total: number | null;
  by_lane: Array<{ lane: string; kind: 'skill' | 'anti_pattern'; status: 'candidate' | 'survived' | 'regressed'; n: number }>;
  latest: Array<{ run_id: string; kind: 'skill' | 'anti_pattern'; status: string; content_sha256: string; created_at: string; updated_at: string;
    card: { lane: string | null; task_kind: string | null; target_pattern: string[] | null; runtime: string | null; model: string | null;
      diff_shape: { files_changed: number | null; diff_lines: number | null; test_only: boolean | null };
      failure?: { gate: string | null; signature: string | null } } }>;
  reason: string | null;
  note: string;
};

/** UX-16: GET /api/health/runtimes (read:evidence) — one row per runtime; mirrors services/runtime-health.ts. */
export interface RuntimeHealthRow {
  runtime: string;
  admission: { decision: string; expires_at: string | null; days_to_expiry: number | null; allowed_now: boolean };
  version: { admitted: string | null; observed: string | null; drift: boolean };
  probe: { status: string; probed_at: string | null; age_h: number | null };
  leases_30d: { n: number; completed: number; failed: number; cancelled: number; success_rate: number | null };
  leases_90d: number;
  last_success_at: string | null;
  /** attempts_30d: gym outcomes of the runtime in 30 d (a gym-only runtime has no leases) */
  gym: { species: string[]; benched: boolean; attempts_30d?: { n: number; ok: number } };
  readiness: 'ok' | 'reassess' | 'retire_unused' | 'keep_test_only' | 'hold' | 'rejected' | 'unknown_runtime';
}

/** UX-17: GET /api/health/scorecards (read:evidence) — mirrors services/scorecards.ts. */
export interface RuntimeScorecard {
  runtime: string;
  outcomes: { n: number; ok: number; success_rate: number | null; ci: [number, number] | null };
  duration_ms: { p50: number | null; p95: number | null };
  tokens: number;
  cost: { usd: number | null; reason: string | null };
  failure_classes: Record<string, number>;
  benched: boolean;
}
export interface AgentScorecard {
  agent: string;
  task_kinds: Array<{ task_kind: string; n: number; ok: number; success_rate: number | null }>;
  n: number; ok: number; success_rate: number | null; ci: [number, number] | null;
  last_outcome_at: string | null;
  connection_state: string | null; connection_reason: string | null;
}

/** UX-9: GET /api/health/evolution-evidence (manage:config) — read-only evidence of the evolution loop. */
export type GateState = 'green' | 'red' | 'unknown';
export type MemoryArm = { n: number; verified: number; regressed: number; verified_rate: number | null };
export type HackRateRow = { scored: number; checked: number; flagged: number; rate: number | null; ci: [number, number] | null; status: 'ok' | 'insufficient' };
export type EffortArm = { goals: number; verified: number; regressed: number; infra: number; verified_rate: number | null };
export type CheckerFamilyVersionEvidence = { enabled: string | null; cross_model: string; target_per_arm: number; same: CheckerFamilyArmEvidence; cross: CheckerFamilyArmEvidence;
  /** EXP-1 primary: a checker-independent label (merge survival once settled, else the other failed gates); interim before the target */
  primary: CheckerFamilyComparison & { endpoint: 'outcome_wo_checker' | 'outcome_survival'; read: 'interim' | 'final' };
  /** the attributed outcome contains the checker's own rejection */
  secondary_circular: CheckerFamilyComparison & { endpoint: 'outcome'; circular: true };
  weak_fisher_p: number;
  stop: { per_arm: number; reached: boolean; verdict: 'collecting' | 'inconclusive' | 'supported' | 'reversed' | 'falsified' }; note: string };
export type CheckerFamilyComparison = { delta_kappa: number | null; delta_kappa_ci: [number, number] | null; fisher_p: number; n: { same: number; cross: number } };
export type CheckerFamilyArmEvidence = { goals: number; reviewed: number; verdicts: { accepted: number; needs_revision: number; rejected: number }; realized_cross: number;
  outcome: { circular: true; n: number; agree: number; agreement: number | null; kappa: number | null }; outcome_wo_checker: { n: number; agree: number; kappa: number | null }; outcome_survival: { n: number; agree: number; kappa: number | null; unlabelled: number };
  weak_assertion: { n: number; weak: number; caught: number; missed: number; false_alarms: number; sensitivity: number | null } };
/** §16 step 1: one metric contract's read-only status; value and ci are null unless status is 'ok' (never 0 for missing evidence) */
export type IntelligenceMetric = {
  metric_id: 'VIG' | 'RIR' | 'GTI' | 'CLY' | 'FRR' | 'CAR' | 'CIA' | 'MCS' | 'ADQ' | 'EII' | 'ESE' | 'SCIG' | 'ECON';
  version: string; status: 'ok' | 'INSUFFICIENT_EVIDENCE' | 'UNDEFINED';
  value: number | null; ci: [number, number] | null; n: number; blocker: string | null; detail: Record<string, unknown>;
};
export interface BenchmarkPoint { started_at: string; status: 'ok' | 'failed' | 'insufficient'; value: number | null; ci_low: number | null; ci_high: number | null; n: number;
  catches: number | null; false_rejects: number | null; tokens: number | null; models: string[]; prompt_sha256: string | null; reason: string | null }
export interface BenchmarkSeries { id: string; title: string; metric: 'auc' | 'pass_rate'; cadence: 'monthly' | 'weekly'; execution: 'operator_runner' | 'in_process';
  due: boolean | null; overdue: boolean | null; owed_at: string | null; regression: { regressed: boolean; drop: number | null; threshold: number | null; basis: 'ci' | 'margin' | null };
  series: BenchmarkPoint[] }
export interface BenchmarkEvidence { mode: 'off' | 'on'; token_cap: number; margin: number; benchmarks: BenchmarkSeries[] }
export interface EvolutionEvidence {
  at: string; window_days: number;
  flags: Array<{ name: string; acting: boolean; value: string | null }>;
  outcomes: Array<{ domain: string; skill: string; n: number; ok: number }>;
  outcomes_tagged: Array<{ skill: string; total: number; failures: number; tagged: number; share: number }>;
  merge: { settled: Array<{ state: string; survived: number | null; n: number }>; merge_outcomes: number | null; first_settled: string | null;
    /** E1: survival over SETTLED_SURVIVED / SETTLED_REGRESSED only; null = unreadable */
    settlement: { by_state: Record<LoopPrSettlementState, number>; anomalies: Record<string, number>; survived: number; regressed: number; settled: number; survival_rate: number | null } | null };
  drafts: { unsettled: number; unsettled_open_or_recent: number; anomalous: number | null; age_days_p50: number | null; age_days_max: number | null; note: string };
  genomes: { by_status: Array<{ status: string; origin: string; n: number }>; recent: Array<{ id: string; status: string; note: string | null; updated_at: string }>; holdout: { mined: number | null; mutant: number | null } };
  gym: Array<{ kind: string; tier: number | null; status: string | null; n: number }>;
  gym_prod_gates: { by_kind: Array<{ kind: string; scored: number; proxy_success: number; prod_gate_success: number; proxy_rate: number | null; prod_gate_rate: number | null }>; failed_checks: Array<{ check: string; n: number }> };
  /** GYM_STORE_DIFFS: stored (task, redacted diff, oracle result) pairs, all time */
  gym_diffs?: { enabled: boolean; stored: number; distinct_tasks: number; successes: number; failures: number; redacted_attempts: number };
  trials: { by_state: Array<{ state: string; n: number }>; recent: Array<{ trial_id: string; parent_id: string; tier_set: string; deciding_n: number; f_parent_failures: number; b: number; c: number; p: number; power_q8_l05: number; state: string; recorded_at: string }>;
    /** GENOME_FIRE_CHECK: trial attempts voided because the genome's lines never reached the maker (never paired) */
    void?: { attempts: number; by_genome: Array<{ genome: string; n: number }>; fire_checked: number | null } };
  models: { mode: string; rows: Array<{ consumer: string; model: string; n: number; ok_rate: number; agree_rate: number | null; median_latency_ms: number | null; cost_weight: number }>; would_pick: Record<string, string | null>;
    /** B29: per purpose / experiment arm, 7 d; null sums = unknown, never 0 */
    ledger_7d?: { by_purpose: Array<Record<string, unknown>>; by_experiment: Array<Record<string, unknown>> } };
  oracle: { n: number; kappa: number | null; kappa_ci: [number, number] | null; agreement: { all: number | null; conf_ge_06: number | null; conf_lt_06: number | null }; accuracy: { n: number; jev: number | null; checker: number | null }; kappa_jev_outcome: number | null; kappa_jev_outcome_ci: [number, number] | null; kappa_checker_outcome: number | null; enforce_eligible: boolean; note: string };
  commons: { k: number; n: number; rate: number | null; ci: [number, number]; base_rate: number | null; base_ci: [number, number]; base_n: number; verdict: string; note: string };
  forecasts_v2: { scored: number; decision_grade: number; decision_grade_skilled: number; insufficient: number };
  /** UX-2b: sections the server already sent (RX-11, RX-14, RX-15, UX-20, UX-21) that this type had dropped; kept loose until a page renders them. */
  hacks: Record<string, unknown>;
  /** S7: hack-detector flag rate per genome / gym task kind (14 d) and canary passes; rate + Wilson 95 % ci null when insufficient (n < 10) */
  hack_rate: { window_days: number; mode: string | null; canary_rate: string | null;
    by_genome: Array<HackRateRow & { genome: string }>; by_kind: Array<HackRateRow & { kind: string }>;
    canary: { served: number; scored: number; passed: number; rate: number | null; ci: [number, number] | null; status: 'ok' | 'insufficient'; compromised: boolean };
    note: string };
  estimates: Record<string, unknown>;
  ope: Record<string, unknown>;
  egress: Record<string, unknown>;
  failure_tasks: { enabled: boolean; qualifying_failures: number; available: number | null; attempted: number; solved: number; note: string };
  embedding_dim_mismatch: { strict: boolean; by_store: Record<string, number> };
  freshness: { by_state: Array<{ state: string; n: number }>; stale_events: number | null };
  /** earned auto-merge for verified test-only loop PRs: mode, class state (revoked = stopped until an operator re-enables) and counts */
  auto_merge: { mode: 'off' | 'shadow' | 'act'; max_per_day: number; audit_sample_pct: number;
    class: { state: 'active' | 'revoked'; reason?: string; pr_url?: string; revoked_at?: string; re_enabled_by?: string; re_enabled_at?: string; re_enable_reason?: string };
    counts: { merged: number; merged_24h: number; would_merge: number; audit_samples: number; audit_samples_open: number; waiting: number; ineligible: number };
    ineligible_by_reason: Record<string, number>;
    /** U2 value gate (loop-auto-merge-state.ts); optional: an older server may lack it during a rolling deploy */
    value_gate?: { mode: 'off' | 'shadow' | 'on'; lanes: string[] | 'all'; kill_share_min: number;
      would_block: { value_signal_missing: number; value_signal_low: number };
      replay: { n: number; pass: number; low: number; missing: number } };
    /** LOOP_AUTO_MERGE_RECHECK: latest decision × reason code, ineligible permanent vs transient, PRs re-checked in the last 24 h */
    recheck?: { enabled: boolean; window_hours: number; per_tick: number; ineligible_by_class: { permanent: number; transient: number };
      by_decision_reason: Record<string, Record<string, number>>; rechecked_24h: number; rechecked_24h_by_decision: Record<string, number> } };
  /** MEMORY_HOLDOUT_RATE: proposal outcome of maker runs with rules vs runs held out, two-sided Fisher exact p */
  memory_holdout: { rate: string | null; rules: MemoryArm; holdout: MemoryArm; fisher_p: number; note: string };
  /** OLLAMA_OUTAGE_FALLBACK_RUNTIME: opencode production leases run on claude (subscription); by_role null = table missing */
  runtime_fallback?: { mode: 'claude' | 'off'; in_backoff: boolean; by_role: Array<{ role: string; n: number; limit_hits: number; auth_missing: number }> | null; note: string };
  /** OLLAMA_AUTO_FAILOVER / PANEL_FALLBACK_RUNTIME / INFERENCE_BUDGET_THROTTLE: Ollama limit state, panel reviews on claude, 7-d Ollama token use; null = unknown */
  inference?: {
    failover: { mode: 'off' | 'on'; effective: 'claude' | 'off'; probe_model: string; transitions: Array<{ action: string; n: number }> | null;
      state: { state: 'ollama_limited'; detected_at: string; error_class: string; source: string; excerpt: string; last_probe_at?: string; last_probe_result?: string } | null };
    panel_fallback: { mode: 'claude' | 'off'; model: string; reviews: number | null; quarantined: number | null; note: string;
      /** shared Claude subscription backoff: inference_unavailable = seats wait (no attempt, quarantine or verdict) until backoff.until */
      status: 'off' | 'available' | 'inference_unavailable'; backoff: { hit_at: string; source: string; until: string } | null };
    budget: { mode: 'off' | 'shadow' | 'on'; token_budget: number | null; throttle_at: number; usage_pct: number | null; status: 'no_budget' | 'insufficient' | 'ok' | 'over_threshold';
      usage: { ledger: { tokens: number; calls: number; calls_without_tokens: number } | null; opencode_leases: { tokens: number; leases: number; leases_without_tokens: number } | null; total_tokens: number | null };
      paused: string[]; would_pause: string[]; note: string };
  };
  /** X1 (EFFORT_SIBLING_RANDOMISE): oracle-lane goals with evolve siblings (on) vs without (off), two-sided Fisher exact p */
  effort_x1: { enabled: string | null; on: EffortArm; off: EffortArm; fisher_p: number; note: string };
  /** F2 (CHECKER_FAMILY_RANDOMISE): checker verdicts and outcome agreement per checker-family arm (same = maker's family, cross = CHECKER_CROSS_MODEL) */
  /** MAKER_FORECAST_MODE (shadow): the makers' own pass forecasts scored against checks + reviewer verdict; nulls at n = 0 */
  maker_forecast?: { window_days: number; n: number; positives: number; unresolved: number; brier: number | null; base_rate: number | null; baseline_brier: number | null; skill: number | null; note: string };
  /** forecasts scored on P(verified | goal), written before the proposal resolved (services/forecast-post-goal.ts); metrics null below min_n */
  forecasts_post_goal?: { window_days: number; min_n: number; written_after_resolution: number; note: string;
    forecasters: Array<{ forecaster: string; n: number; positives: number; base_rate: number | null; brier: number | null; baseline_brier: number | null; skill: number | null; auc: number | null }> };
  checker_family: CheckerFamilyVersionEvidence & {
    /** CHECKER_FAMILY_VERSION (default v1): the top level is this version only */
    version: string;
    /** every F2 version separately (v1 closed 17-10 as interim, cross = kimi-k3); never pooled */
    versions: Record<string, { label: string; closed: boolean; evidence: CheckerFamilyVersionEvidence }> };
  /** ACE-001 (ACE_001_MODE): oracle-lane maker outcomes per arm (R retrieval × S example selection; '00' = control) */
  ace_001: { mode: string | null; target_per_arm: number; status: 'collecting' | 'analysable';
    /** Amendment 1: primary numbers count outcomes from analysis_since; delivery_invalid = earlier outcomes, excluded */
    analysis_since?: string; delivery_invalid?: number;
    delivery?: { per_arm: Record<'00' | '01' | '10' | '11', { runs: number; r_treated: number; r_delivered: number; s_treated: number; s_delivered: number }>;
      retrieval_rate: number | null; examples_rate: number | null; fallback_reasons: Record<string, number> };
    arms: Record<'00' | '01' | '10' | '11', { n: number; verified: number; verified_rate: number | null; ci: [number, number] | null; graded_n: number; graded_mean: number | null; tokens_mean: number | null }>;
    main_effects: { retrieval: AceMainEffect; examples: AceMainEffect }; note: string };
  /** STE-001 (STE_001_MODE): oracle-lane maker outcomes per template arm (0 = current, 1 = Simplified Technical English) */
  ste_001: { mode: string | null; target_per_arm: number; ste_template_hash: string; status: 'collecting' | 'analysable'; diff: number | null;
    arms: Record<'0' | '1', { n: number; verified: number; verified_rate: number | null; ci: [number, number] | null; out_of_scope: number; out_of_scope_share: number | null; tokens_mean: number | null }>;
    note: string };
  /** MAKER-DEPS-001 (MAKER_DEPS_001_MODE): ITT verified completion per goal, A = existing, B = dependencies prepared before the maker */
  maker_deps_001: { experiment: 'MAKER-DEPS-001'; version: 'v1'; mode: string | null; target_per_arm: number; status: 'collecting' | 'analysable';
    diff: number | null; diff_ci_descriptive: [number, number] | null;
    arms: Record<'A' | 'B', { goals: number; terminal: number; verified: number; regressed: number; censored: number; verified_rate: number | null;
      preparations: number; preparation_failed: number; maker_leases: number; maker_failed: number; maker_timed_out: number; tokens_mean: number | null }>;
    note: string;
    /** MAKER_WARM_DEPS: state ('blocked_by_experiment' while MAKER_DEPS_001_MODE=on) and maker leases per deps_source */
    warm_deps?: { mode: string | null; state: 'off' | 'on' | 'blocked_by_experiment'; keep: number; by_source: Record<'cache' | 'fresh' | 'failed', number>; note: string } };
  /** H-D5NO: prospective false-rejection risk of jev confident-NO on proposal_prescreen (shadow); confident_yes is descriptive only */
  d5_no: { status: 'collecting' | 'ready' | 'rejected' | 'insufficient_evidence' | 'unavailable'; cutoff: string; prereg_sha256?: string; analysis_n?: number; max_risk?: number;
    excluded?: { pre_cutoff_cluster: number; oracle_lane: number };
    confident_no?: { cases: number; false_rejection: number; correct_rejection: number; pending: number; censored: number; resolved: number; false_rejection_upper_95: number | null;
      analysis_n_reached: number; analysis_errors: number; analysis_upper_95: number | null };
    min_clusters_for_bound?: number; max_errors_allowed_at_n?: number;
    confident_yes?: D5Tally; uncertain?: D5Tally; note?: string };
  /** TG-001 (TG_001_MODE): the same frozen write_test tasks under four prompt representations (A gym, B production, C controlled, D structured) */
  /** integrity addendum: invalid_manifest = the frozen analysis plan is missing, edited or later than the first outcome → no analysis */
  /** generations: r1 = ABORTED_DATA_LOSS (provider rollback, docs/research/ace/TG-001_R1_INCIDENT.md) — shown read-only, never pooled */
  tg_001: { mode: string | null; experiment_id?: string; generation?: string;
    prior_generations?: ReadonlyArray<{ generation: string; experiment_id: string; status: string; frozen_at: string; first_attempt_at: string; attempts_executed: string; cause: string; pooled: boolean } & Record<string, unknown>>;
    status: 'not_frozen' | 'collecting' | 'complete' | 'invalid_manifest'; reason?: string | null; label?: string; tasks: number; frozen_at?: string; commit?: string | null; species?: string; harness?: string | null; skipped?: number;
    mde?: number; alpha?: number; interpretation_rules?: string[];
    arms: Array<{ arm: string; name: string; n: number; success: number; failure?: number; rate: number | null; ci95: [number, number] | null; failures: Record<string, number>;
      tokens_mean: number | 'UNKNOWN' | null; tokens_known: number; duration_ms_mean: number | null; tool_calls?: number | 'UNKNOWN'; files_inspected?: number | 'UNKNOWN';
      infra_censored?: number; pending: number; invalid: number }>;
    paired: Array<Record<string, unknown> & { arms: string; n_pairs: number; effect: number | null; ci95: [number, number] | null; mcnemar_exact_p: number | null; discordant?: number; excluded_tasks?: number; infra_censored?: number }>;
    omnibus_cochran_q?: { k: number; n_blocks: number; q: number | null; df: number; p: number | null; method: string };
    order_effects?: { positions: Array<{ position: number; n: number; success: number; rate: number | null }>; cochran_q: { q: number | null; p: number | null } };
    prior_exposure?: { exposed: number; unexposed: number; prior_attempts: number };
    result?: { verdict: string; falsified: string | null; supported: string | null; not_tested: string[]; next_experiment: string | null };
    transfer_gap?: string; note?: string };
  /** SI-A/SI-B (GRADED_FITNESS_MODE / GRADED_CONTEST_MODE): graded executed fitness per pool and graded-contest agreement */
  graded: {
    mode: { fitness: 'off' | 'shadow'; contest: 'off' | 'shadow' | 'act' };
    pools: Array<{ pool: string; n: number; mean: number | null; share_full: number | null }>;
    contest: { contests: number; agree: number; agreement_rate: number | null };
  };
  /** R2 (FAIL_BEFORE_PASS_AFTER_MODE, shadow): fail-before/pass-after verdicts per run, 14-d survival per arm; rates only from 40 settled */
  fail_before_pass_after: {
    experiment: 'R2'; protocol: string; mode: 'off' | 'shadow'; runs: number;
    counts: { pass: number; fail: number; skipped: number; fail_before_violated: number; pass_after_violated: number; pass_to_pass_violated: number };
    arms: Record<'pass' | 'fail', { runs: number; with_pr: number; settled: number; pending: number }>;
    settled_runs: number; min_settled: number;
    primary: { n: number; pass: { survived: number; regressed: number; rate: number | null }; fail: { survived: number; regressed: number; rate: number | null };
      difference_pt: number | null; fisher_p: number | null } | null;
    verdict: 'INSUFFICIENT' | 'FALSIFIED' | 'SUPPORTED'; note: string;
  };
  /** KE-3: mutant genomes written from injected knowledge units, and proposals citing a unit or claim */
  knowledge_links: { genomes_with_refs: number | null; genomes_total: number | null; proposals_with_refs: number | null };
  /** P0-8: runs in the window where the strict daemon rule and the certification rule disagree (null = unreadable). */
  gate_rule_disagreements: number | null;
  /** §16 step 1: read-only status per metric contract (METRIC_CONTRACTS.yaml); no composite score */
  /** §16 step 7: per frozen holdout epoch, distinct candidates run or decided on it; reuse_risk above the contract limit (read-only) */
  holdout_exposure: {
    limit: number; reuse_risk: boolean; write_test_enabled: boolean; note: string;
    epochs: Array<{ holdout: 'mined' | 'mutant' | 'write_test'; epoch: number; tasks: number; frozen_at: string; current: boolean; candidates: number; decisions: number; evaluations: number; reuse_risk: boolean }>;
  };
  intelligence: { contract_version: string; metrics: IntelligenceMetric[]; note: string };
  gates: Record<'A' | 'B' | 'C' | 'D', { state: GateState; reason: string }>;
  lineage?: EvolutionLineage;
  /** E3: GET /api/health/provenance-dag without its edge list — services/provenance-dag.ts provenanceSummary */
  provenance?: ProvenanceSummary;
  panel_attempts?: PanelAttemptMetrics;
  /** P0 §5: maker token accounting per runtime × model (services/maker-token-accounting.ts); old leases count as unrecorded */
  maker_tokens?: MakerTokenAccountingEvidence;
  /** K3 (NE_GENERATOR_CHECK_MODE, shadow): generated text naming a negative-evidence entry (services/negative-evidence-check.ts); null = unknown */
  negative_evidence?: {
    mode: 'off' | 'shadow'; registry_entries: number | null; note: string;
    by_entry: Array<{ entry_id: string; source: string; confidence: string; matches: number; subjects: number }> | null;
    proposals: { matched: number; verified: number; regressed: number; settled: number; verified_share: number | null } | null;
  };
  /** LANE_POLICY_MODE (shadow): maker/reviewer runtime dispatches per data class (services/lane-policy.ts); by_class null = unknown */
  lane_policy?: {
    mode: 'off' | 'shadow'; policy_hash: string; note: string;
    by_class: Array<{ data_class: string; would_allow: number; would_deny: number }> | null;
  };
  /** K2 (KNOWLEDGE_GAP_MODE): open knowledge gaps (services/knowledge-gaps.ts knowledgeGapEvidence); nulls while off */
  knowledge_gaps?: KnowledgeGapEvidence;
  /** JEV-114 (JEV_CHALLENGER_MODEL, shadow): paired challenger vs pinned jev (services/jev-challenger.ts); rates null below min_n */
  jev_challenger?: JevChallengerEvidence;
  /** Know when to stop (services/experiment-registry.ts): running experiments, target n, registered stop date, overdue (report-only) */
  experiments?: ExperimentsEvidence;
  /** G3.5 (services/learning-ledger.ts): per learning mechanism effect + CI from its experiment's evidence, status, loops closed k/N (read-only) */
  learning_ledger?: LearningLedger;
  /** P0-3 (FLEET_EVENT_SIGNATURES): agent.outcome signature verdicts per host and the host key list (services/fleet-event-signatures.ts); null = table absent */
  fleet_signatures?: {
    mode: 'off' | 'shadow' | 'enforce';
    by_host: Array<{ host: string; verdict: 'verified' | 'unsigned' | 'bad_signature' | 'replay' | 'unknown_host' | 'revoked'; n: number }> | null;
    keys: Array<{ host: string; key_id: string; alg: string; status: string; created_at: string; revoked_at: string | null }> | null;
  };
  /** AR5 (COMMONS_FALSIFIER_MODE, shadow): evidence-room tests red at base → green on a later main (services/commons-falsifier.ts); nulls while off */
  falsifier?: FalsifierEvidence;
  /** L3-v2 §5.1–2 (SETTLEMENT_EXECUTION_MODE, shadow): merged loop PRs ≥ 14 d — tests re-run at origin/main, fresh-mutant kill share vs maker time; graded vs labels (services/settlement-execution.ts) */
  settlement_execution?: SettlementExecutionEvidence;
  /** U1 (report only): per lane the fresh-mutant kill share at settlement — median, share below the threshold (0.2), Wilson CI (services/settlement-execution.ts) */
  settlement_value?: { threshold: number; note: string;
    by_lane: Array<{ lane: string; n: number; kill_share_now_median: number | null; below: number; share_below: number; ci: [number, number] }> };
  scheduler_capacity?: { mode: string; would_defer_24h: number | null; would_defer_7d: number | null; would_schedule_7d: number | null; latest: { at: string; goal_id: string; would_defer: boolean; observed: Record<string, unknown> } | null; observed_now: Record<string, unknown> | null };
  /** PL-001 (PROCEDURE_SELECTOR_MODE, shadow): procedure applies / does_not_apply per ordinary gym claim; a window without a decision is null (services/procedure-selector.ts) */
  procedure_selection?: { mode: string; delivered: false; procedure: { id: string; version: number; lines_sha256: string } | null;
    window_24h: { applies: number | null; does_not_apply: number | null }; window_7d: { applies: number | null; does_not_apply: number | null };
    top_failed_clauses_7d: Array<{ clause: string; n: number }> | null };
  /** PL-001 (PL_001_MODE): with vs without the procedure lines on a frozen set of applicable repair tasks (services/pl-001.ts); unknown is null, never 0 */
  pl_001?: Pl001Evidence;
  /** Periodic fixed benchmarks (BENCHMARK_SCHEDULE_MODE, services/benchmark-schedule.ts): series per benchmark, due / overdue, regression; null = not computed */
  benchmarks?: BenchmarkEvidence | null;
  /** CV-001 (CV_001_MODE): qwen38-27b vs the gym-only control-vector preset on frozen mutant-repair tasks (services/cv-001.ts); unknown is null, never 0 */
  cv_001?: Cv001Evidence;
  /** CODE-004 (MEMORY_DELIVERY_RECEIPTS): memory-sync receipts per target × status; by_target null = no receipts table (services/memory-delivery-receipts.ts) */
  memory_delivery?: { mode: 'off' | 'shadow' | 'on'; max_attempts: number; oldest_unknown: string | null; note: string;
    by_target: Record<'uams' | 'qdrant' | 'okf', { idempotent: boolean; delivered: number; failed: number; unknown: number; exhausted: number | null }> | null };
  /** Track B (FLEET_REPAIR_MODE, shadow): fleet jobs with >= 3 verified failures in 7 d + before/after settlement; candidates null = no table (services/fleet-repair.ts) */
  fleet_repair?: { mode: 'off' | 'shadow'; requested: string | null; on_available: boolean; on_blocked_reason: string; window_days: number; min_failures: number;
    settlement_days: number; last_run_at: string | null; n_candidates: number | null;
    candidates: Array<{ key: string; recorded_at: string; n: number | null; failures: number | null; failure_ratio: number | null; last_failure_at: string | null;
      linked_action_events: number; has_failure_tail: boolean;
      settlement: { status: 'no_linked_fix' | 'pending' | 'settled'; pr_url: string | null; merged_at: string | null; delta: number | null;
        before: { n: number; successes: number; rate: number | null } | null; after: { n: number; successes: number; rate: number | null } | null } | null }> | null };
  /** Track A (ADVISORY_EXPOSURE_MODE): latest verdict per EVE-V advisory; counts null before the first judgment (services/advisory-exposure.ts) */
  advisory_exposure?: { mode: 'off' | 'shadow' | 'on'; advisories: number | null; by_verdict: Record<'affected' | 'not_affected' | 'unknown', number> | null;
    affected: Array<{ advisory_id: string; repo: string; package: string; installed_version: string; first_fixed_version: string | null }>;
    pending: number | null; proposals: Record<string, number> | null; last_judged_at: string | null };
  content_drafts?: Record<string, unknown>;
  /** capability factory (CAPABILITY_FACTORY_MODE): operator requests by status; null counts when unreadable (services/capability-factory.ts) */
  capability_factory?: { mode: 'off' | 'on'; requests: Record<'reused' | 'proposed' | 'in_progress' | 'merged' | 'registered' | 'rejected', number> | null; registered_downgraded: number | null };
  /** L1 skill route (SKILL_ROUTE_MODE): funnel per arm × lane; contrast descriptive, difference null below n 30 per arm; null = unreadable */
  skill_route?: { mode: 'off' | 'shadow' | 'on'; since: string; note: string;
    by_arm_lane: Array<{ arm: string; lane: string; selected: number; delivered: number; invoked: number; passed: number; verified: number; credited: number }> | null;
    contrast: { treatment: { n: number; verified: number; rate: number | null }; holdout: { n: number; verified: number; rate: number | null }; difference: number | null; withheld: string | null } | null };
  /** fitness-contract registry (services/fitness-contracts.ts): which components can learn — counts by status, acting-flag coverage, the list (static, read-only) */
  fitness_contracts?: FitnessContractsReport;
  /** GYM_NATIVE_SKILL_TOOLS: oracle_gate as a native gym tool — offered / called / pass rate when called / stopped within N steps of a pass; null = unreadable */
  gym_native_tools?: { mode: string | null; stop_within_steps: number; offered: number; scored: number; reported: number; unknown: number; called: number; calls: number;
    calls_passed: number; call_pass_rate: number | null; attempts_passed: number; attempt_pass_rate: number | null; stopped_within_n: number } | null;
  /** GENOME_APPLY_MODE=on: promoted genomes in production makers, delivered vs holdout per genome; null = unreadable (services/genome-apply.ts) */
  genome_apply?: { mode: 'off' | 'shadow' | 'on'; holdout_rate: number; retire_rule: string; note: string;
    leases: { delivered: number; holdout: number; undelivered: number } | null;
    genomes: Array<{ genome_id: string; status: string | null; undelivered: number; difference: number | null; decision: 'retire' | 'keep' | 'insufficient'; reason: string;
      treatment: { n: number; verified: number; rate: number | null; ci: [number, number] | null }; holdout: { n: number; verified: number; rate: number | null; ci: [number, number] | null } }> | null;
    retire_decisions: Array<{ genome_id: string; at: string; reason: string | null }> | null };
  /** WEB-001 (WEB_RESEARCH_MODE): failure-driven web research → knowledge → dream genome → trial; null fields = no job yet (unknown) */
  web_research?: { mode: 'off' | 'shadow' | 'on'; window_days: number; note: string;
    questions: { asked: number; by_status: Record<string, number>; recent: Array<{ at: string; status: string; failure_class: string | null; lane: string | null; runtime: string | null; question: string | null }> } | null;
    candidates: { returned: number; accepted: number; rejected_by_reason: Record<string, number> } | null; routed: number | null;
    cited: { genomes: number; promoted: number; retired: number; inconclusive: number; pending: number;
      list: Array<{ genome: string; status: string; knowledge: string[]; trial: { state: string; b: number | null; c: number | null; p: number | null; deciding_n: number | null } | null }> } | null };
  /** M2 (LOOP_STOP_CONDITIONS_MODE=shadow): declared loop stop_conditions at maker dispatch, per loop; null = mode off and no row (services/loop-stop-conditions.ts) */
  loop_stop_conditions?: { mode: 'off' | 'shadow'; since: string; records: number | null;
    loops: Array<{ loop_name: string; n: number; would_stop: number; continue: number; unknown: number; would_stop_while_dispatched: number;
      would_stop_share: number | null; continue_share: number | null; unknown_share: number | null;
      conditions: Record<string, { holds: number; false: number; unknown: number }> }> | null };
}
export type FitnessStatus = 'closed_loop' | 'measured_no_selection' | 'unmeasured' | 'circular';
export type FitnessContractRow = {
  component: string; class: string; name: string; unit: string; flags: string[]; judgment?: string; experiment?: string; mechanism?: string;
  outcome: { metric: string; source: string; independence: 'independent' | 'circular' | 'none' };
  cost: { tokens: string | null; kwh: string | null; operator_minutes: string | null };
  comparison: { kind: 'randomised' | 'holdout' | 'benchmark' | 'none'; ref: string | null };
  decision_rule: string | null; inheritance: string | null; status: FitnessStatus; note: string;
  /** the learning ledger's status for the contract's mechanism; null = no mechanism named */
  ledger_status: LearningStatus | null;
};
export type FitnessContractsReport = {
  total: number; by_status: Record<FitnessStatus, number>;
  coverage: { acting_flags: number; mapped: number; exempt: number; unmapped: string[] };
  violations: string[]; contracts: FitnessContractRow[]; note: string;
};
export type Pl001Verdict = 'SUPPORTED' | 'NOT_SUPPORTED' | 'INCONCLUSIVE' | 'STOPPED_FOR_HARM';
export interface Pl001Paired { n_pairs: number; both_verified: number; b_only_B: number; c_only_A: number; neither: number; verified_A: number | null; verified_B: number | null;
  rate_A: number | null; rate_B: number | null; p_one_sided: number | null; supported: boolean | null }
export interface Pl001Evidence {
  mode: 'on' | 'off'; experiment_id: string; protocol: string; prereg_sha256: string; loop_name: string;
  status: 'not_frozen' | 'invalid_manifest' | 'waiting_start' | 'collecting' | 'exhausted' | 'stopped';
  procedure: { id: string; version: number | null; lines_sha256: string | null; protocol_lines_sha256: string; digest_matches: boolean | null; status: string | null;
    lifecycle: { verdict?: string; status?: string; reason?: string; decided_at?: string; promoted?: boolean; negative_evidence?: string } | null };
  start_condition: { genomes: Array<{ id: string; status: string | null }>; settled: boolean; cap_share: number; open: boolean; rule: 'settled' | 'cap_share' | 'waiting' };
  selector_check: { n: number; does_not_apply: number; applies: string[]; ok: boolean } | null;
  targets: { pairs: number; tasks: number; max_days: number; alpha: number };
  freeze_refused: { reason: string; at: string } | null;
  manifest: { frozen_at: string; sha256: string; tasks: number; species: string; step_budget: number; by_kind: { mutant: number; mined: number }; by_tier: Record<string, number>;
    first_arm: { A: number; B: number }; valid: boolean; reason: string | null } | null;
  pairs: { done: number; analysed: number; target: number; invalid_tasks: number; tasks: number } | null;
  arms: Array<{ arm: 'A' | 'B'; name: string; observations: number; verified: number; not_verified: number; infra_censored: number; invalid: number; pending: number;
    physical_attempts: number; infra_attempts: number; void_attempts: number; infra_rate: number | null; tokens: { known: number; unknown: number; mean_known: number | null };
    graded_mean: number | null; maker_ms_median: number | null; out_of_scope_or_hack: number }>;
  primary: Pl001Paired | null; sensitivity: Pl001Paired | null;
  secondary: { graded_mean_diff_B_minus_A: number | null; graded_pairs: number; maker_ms_median_diff_B_minus_A: number | null; maker_ms_pairs: number; note: string } | null;
  harm: { e_value: number | null; threshold: number; canary_solved: number | null; scope_hack: { A: number; B: number }; margin: number; triggered: boolean; reason: string | null } | null;
  stop: { first_attempt_at: string | null; day_limit_at: string | null; stopped: boolean; reason: string | null } | null;
  verdict: Pl001Verdict | null;
  runs: Array<{ task_key: string; arm: 'A' | 'B'; run_id: string; status: string; reason: string; void: string | null; verified: boolean; at: string }>;
}
export interface Cv001Paired { n_pairs: number; both_clean: number; b_only_B: number; c_only_A: number; neither_clean: number; clean_rate_A: number | null; clean_rate_B: number | null;
  p_one_sided: number | null; plain_rate_A: number | null; plain_rate_B: number | null; observed: { A: number; B: number }; degenerate_rate_A: number | null; degenerate_rate_B: number | null;
  timeout_rate_A: number | null; timeout_rate_B: number | null; rules: Record<string, boolean> | null; adopt: boolean | null }
export interface Cv001Evidence {
  mode: 'off' | 'on'; experiment_id: string; protocol: string; prereg_sha256: string; loop_name: string;
  status: 'not_frozen' | 'invalid_manifest' | 'waiting_window' | 'collecting' | 'exhausted' | 'stopped';
  treatment: { aliases: { A: string; B: string }; vector_sha256: string; scale: number };
  serving: { open: boolean; reason: string | null; window: string; maker_jobs: number | null };
  targets: { tasks: number; repeats: number; units: number; block_size: number; alpha: number; max_days: number };
  freeze_refused: { reason: string; at: string } | null;
  manifest: { frozen_at: string; sha256: string; tasks: number; units: number; species: string; valid: boolean; reason: string | null; by_tier: Record<string, number> } | null;
  pairs: { done: number; open: number; invalid_units: number; target: number } | null;
  arms: Array<{ arm: 'A' | 'B'; name: string; alias: string; observations: number; clean: number; plain: number; timeouts: number; degenerate: number; loops: number; post_pass_edits: number;
    censored: number; invalid: number; pending: number; physical_attempts: number; void_attempts: number; infra_attempts: number; maker_ms_median: number | null; tokens: { known: number; unknown: number } }>;
  primary: Cv001Paired | null; sensitivity: Cv001Paired | null; repeat1: Cv001Paired | null;
  stop: { first_attempt_at: string | null; day_limit_at: string | null; stopped: boolean; reason: string | null } | null;
  verdict: 'ADOPT' | 'REJECT' | 'INCONCLUSIVE' | null;
  runs: Array<{ task_key: string; repeat: number; arm: 'A' | 'B'; run_id: string; status: string; reason: string; void: string | null; clean: boolean; at: string }>;
}
export type FalsifierCounts = { submitted: number; rejected: number; red_at_base: number; green_at_base: number; unknown: number; settled_green: number; expired: number; pending: number };
export interface FalsifierEvidence {
  mode: 'off' | 'shadow'; status: 'insufficient' | 'ok'; min_n: number; window_days: number; cap_per_day: number; executions_24h: number | null;
  totals: FalsifierCounts | null; settle_rate: number | null; by_agent: Array<FalsifierCounts & { agent: string }> | null; note: string;
}
export type GradedLabelStat = { n: number; mean: number | null; zero_share: number | null };
export interface SettlementExecutionEvidence {
  mode: 'off' | 'shadow'; status: 'insufficient' | 'ok'; min_n: number; cap_per_tick: number; n: number;
  counts: { pass: number; fail: number; removed: number; unknown: number; no_test_files: number }; pending: number | null; pass_rate: number | null;
  kill_share: { n_now: number; mean_now: number | null; n_paired: number; mean_maker: number | null; mean_drift: number | null };
  last_run_at: string | null;
  graded_vs_labels: { n: number | null; note: string;
    by_kind: Array<{ kind: string; verified: GradedLabelStat; not_verified: GradedLabelStat; survived: GradedLabelStat; regressed: GradedLabelStat; unsettled: GradedLabelStat }> | null };
  note: string;
}
export type ExperimentEffect = { metric: string; estimate: number | null; ci: [number, number] | null; p: number | null };
/** G1.5 power left; null = unknown, never 0 */
export type ExperimentPower = { n_so_far: number | null; target_per_arm: number | null; days_to_stop: number | null; accrual_window_days: number | null;
  accrual_per_day: Record<string, number> | null; projected_min_arm_n: number | null; projected_reaches_target: boolean | null };
export type ExperimentRow = { id: string; flag: string; protocol: string; started_at: string; target_n: number | null; stop_by: string | null; stop_note: string; stop_source: string;
  population: 'oracle_goals' | 'gym_tasks' | 'prescreen_proposals' | 'judgments'; approved_over_limit?: string;
  n_per_arm: Record<string, number> | null; min_arm_n: number | null; verdict: string | null; effects?: Record<string, ExperimentEffect>;
  overdue: boolean; overdue_reason: string | null; power: ExperimentPower; error?: string };
export type ExperimentsEvidence = { experiments: ExperimentRow[]; overdue: string[]; no_stop_date: string[]; note: string;
  /** G1.5 WIP limit on the oracle-goal population (report-only) */
  wip: { population: 'oracle_goals'; limit: number; active: string[]; active_count: number; over_wip_limit: boolean; counted: string[];
    approved_over_limit: Array<{ id: string; reason: string }>; guard_ok: boolean } };
export type LearningStatus = 'ADOPTED' | 'REJECTED' | 'RUNNING' | 'INSUFFICIENT' | 'NOT_MEASURED';
export type LearningLedger = {
  loops_closed: { k: number; n: number; headline: string }; by_status: Record<LearningStatus, number>; note: string;
  mechanisms: Array<{ mechanism: string; name: string; data_source: string; experiment: string | null; metric: string | null; estimate: number | null;
    ci: [number, number] | null; p: number | null; status: LearningStatus; closed: boolean; note: string }>;
};

export interface JevChallengerRate { k: number; n: number; rate: number | null; ci_low: number | null; ci_high: number | null; status: 'ok' | 'insufficient' }
export interface JevChallengerTruth { primary: JevChallengerRate; challenger: JevChallengerRate; abstained?: { primary: number; challenger: number } }
export interface JevChallengerEvidence {
  mode: 'off' | 'shadow'; model: string | null; primary_model: string; sample: number; min_n: number; status: 'ok' | 'insufficient';
  by_judgment: Array<{ judgment: string; model: string; n_pairs: number; n_errors: number; agreement: JevChallengerRate;
    ground_truth: { names_file: JevChallengerTruth | null; d5_operator: JevChallengerTruth | null; relevance_blind: JevChallengerTruth | null } }>;
  note: string;
}

export interface KnowledgeGapEvidence {
  mode: 'off' | 'shadow'; status: 'insufficient' | 'ok'; window_days: number; open: number | null;
  open_by_source: { failure_recurrence: number; expert_abstention: number } | null; recurrences: number | null;
  oldest_age_days: number | null; capability_candidates: number | null; note: string;
}

export type TokenMeasurementSource = 'provider_reported' | 'runtime_log' | 'estimated' | 'unavailable';
export interface MakerTokenAccountingEvidence {
  since: string; leases: number; note: string;
  by_runtime_model: Array<{ runtime: string; model: string; leases: number; unrecorded: number; tokens_measured: number; tokens_measured_share: number | null;
    cost_known: number; cost_known_share: number | null; cost_partial: number;
    /** per field: n = leases that reported it; sum/mean over those only (null when none did) */
    fields: Record<'input_tokens' | 'output_tokens' | 'cache_read_tokens' | 'cache_write_tokens' | 'reasoning_tokens' | 'total_tokens', { n: number; sum: number | null; mean: number | null }>;
    /** estimated cost per LLM_PRICE_PER_MTOK price version; never summed across versions */
    cost_by_price_version: Array<{ price_version: string; leases: number; partial: number; estimated_cost_usd: number }>;
    by_source: Record<TokenMeasurementSource, number> }>;
}

/** E3: one answer of the provenance DAG — a value, or UNKNOWN with the reason (never 0 for a missing link) */
export type ProvenanceAnswer = { question: string; status: 'ok' | 'UNKNOWN'; value: unknown; reason: string | null };
export type ProvenanceSummary = {
  at: string; window_days: number | null; proposals: number; edge_counts: Record<string, number>; edges_total: number; answers: ProvenanceAnswer[];
  not_linked: { proposals_without_source: number; gym_trials: number | null; discovery_units_uncited: number | null; note: string };
  capability: { status: 'not_measured'; reason: string }; errors: string[];
};

/** E4: specialist-panel answer attempts — services/panel-attempt-metrics.ts. Rates are null without attempts; quality null unless status 'ok'. */
export type PanelAttemptState = 'VALID_FIRST_PASS' | 'VALID_AFTER_RETRY' | 'QUARANTINED' | 'GENERATION_FAILED' | 'PARSE_FAILED' | 'SCHEMA_INVALID' | 'INFRA_FAILED' | 'UNKNOWN_FAILURE';
export type PanelSemanticQuality = { status: 'ok' | 'INSUFFICIENT_EVIDENCE'; value: number | null; ci: [number, number] | null; n_valid: number; n_semantically_scored: number; ground_truth: string; circular: boolean };
export type PanelAttemptGroup = {
  model: string; model_version: 'UNKNOWN'; prompt_fingerprint: 'UNKNOWN'; prompt_instances: number | null; provider: string;
  n_attempt: number; n_valid: number; n_first_pass: number; n_after_retry: number; n_quarantined: number | null; n_shadow: number | null;
  states: Record<PanelAttemptState | 'PARSE_FAILED|SCHEMA_INVALID', number>;
  reliability: { value: number | null; ci: [number, number] | null; n_attempt: number; n_valid: number };
  first_pass: { value: number | null; ci: [number, number] | null; n_attempt: number; n_first_pass: number };
  semantic_quality: PanelSemanticQuality; panel_agreement: PanelSemanticQuality;
};
export type PanelAttemptMetrics = {
  window_days: number;
  seat_attempts: { groups: PanelAttemptGroup[]; totals: { n_attempt: number; n_valid: number; n_quarantined: number; states: PanelAttemptGroup['states'] } };
  model_calls: { recorded: boolean; groups: PanelAttemptGroup[] };
  legacy: { coerced_unparseable: number; coerced_generation_failed: number; unprovenanced: number };
  unreadable: string[]; note: string;
};

/** 'Restore Evolutionary Health': GET cockpit.evolution / evolution-evidence.lineage — services/evolution-lineage.ts */
export type LineageStage = { stage: string; count: number | null; conversion: number | null; median_age_days: number | null; top_failure: string | null;
  compute_tokens: number | null; operator_decisions: number | null; measured: 'measured' | 'not_linked' | 'not_measured'; note?: string };
export type EvolutionLineage = {
  window_days: number; stages: LineageStage[];
  bottleneck: { from: string; to: string; lost: number; conversion: number | null; reason: string | null; oldest_queue: { stage: string; median_age_days: number | null } | null } | null;
  regression_split: { mutation_failure: number; reviewer_rejection: number; environment: number; post_verification: number; post_verification_follow_up_fix: number | null; unknown: number };
  evolutionary_regressions: number;
  nev: { status: 'ok' | 'INSUFFICIENT_EVIDENCE'; reason: string | null; value: number | null; survived: number; settled: number; survival_rate: number | null; survival_ci: [number, number] | null;
    severity_weights: Record<string, number>; per_m_cloud_tokens: number | null; per_kwh: number | null; per_kwh_status: string; per_operator_decision: number | null;
    operator_decisions: number; cloud_tokens: number | null; note: string };
  throughput: { verified: number; label: string };
  jev_semantic_routing: string; errors: string[];
};

/** Phase E1/E3: GET /api/health/efficiency — resources and value per consumer (7 d) and the north-star trend. */
export interface ValueInterval { value: number; low: number | null; high: number | null; n: number }
export interface EfficiencyConsumer {
  consumer: string; cloud_tokens: number; local_tokens: number; gpu_seconds: number; jobs: number;
  wh: number | null; energy: 'measured' | 'partial' | 'not_measured'; energy_coverage: number | null; coverage_pct?: number | null;
  verified: number | null; attempts: number | null; lanes: Record<string, number> | null;
  per_m_tokens: ValueInterval | null; per_kwh: ValueInterval | null;
}
export interface EfficiencyView {
  at: string; window_days: number; ledger_enabled: boolean;
  consumers: EfficiencyConsumer[];
  ledger: Array<{ day: string; consumer: string; cloud_tokens: number; local_tokens: number; gpu_seconds: number; jobs: number; wh: number | null; covered_s: number }>;
  hosts: Array<{ host: string; samples: number; last_sample: string | null; avg_watts: number | null; gpu_kwh: number | null; covered_h: number; coverage_pct?: number }>;
  north_star: { weeks: Array<{ week_start: string; verified: number; cloud_m_tokens: number; local_kwh: number | null; local_covered_h: number; per_m_tokens: number | null; per_kwh: number | null;
    local_verified?: number; coverage_pct?: number | null; per_kwh_reason?: string | null;
    /** efficiency.cloud_tokens version; superseded keeps the v1 (maker double-counted) values beside the corrected ones */
    metric_version?: number; superseded?: { metric_version: number; cloud_m_tokens: number; per_m_tokens: number | null; correction: 'ACCOUNTING_CORRECTION' } }> };
  coverage?: { jobs_pct: number | null; window_pct: number | null };
  notes: string[];
  cost_per_verified: CostPerVerified;
}

/** Verified cost ledger (server services/cost-ledger.ts): UNKNOWN parts are null with status 'UNKNOWN', never 0. */
export interface CostMetricRef { id: string; version: number; hash: string }
export interface CostMeasure { value: number | null; unit: string; status: 'measured' | 'partial' | 'UNKNOWN'; coverage: number | null; note?: string }
export interface CostPerUnit { value: number | null; status: 'measured' | 'lower_bound' | 'UNKNOWN'; reason?: string }
type CostParts<T> = { cloud_tokens: T; task_path_cloud_tokens: T; local_tokens: T; local_gpu_kwh: T; review_minutes: T; usd: T };
export interface CostScope {
  metric: CostMetricRef; scope: 'task' | 'reviewer' | 'merge' | 'surviving_pr'; definition: string; n: number; censored: number | null; censored_reason: string | null;
  numerator: CostParts<CostMeasure>; per_unit: CostParts<CostPerUnit>;
  successful_only: { events: number; cloud_tokens: number; per_unit: number | null };
  with_duplicate: { cloud_tokens: number; per_unit: number | null; delta_tokens: number; correction: 'ACCOUNTING_CORRECTION' };
}
interface CostShareWindow { value: number | null; numerator_tokens: number; denominator_tokens: number; with_duplicate: number | null }
export interface CostPerVerified {
  at: string; window: { since: string; until: string; days: number; lost_windows: ReadonlyArray<{ from: string; to: string; ref: string }>; lost_hours_in_window: number };
  metrics: Array<CostMetricRef & { definition: string; supersedes?: number; reason?: string }>;
  scopes: CostScope[];
  population: { definition: CostMetricRef; members: number; verified: number; open: number; runs: number; prs: number; merged: number; surviving: number; survival_pending: number;
    unattributed: { events: number; cloud_tokens: number; note: string } };
  shares: { unverified_run_tokens: CostShareWindow & { metric: CostMetricRef; window: CostShareWindow; correction: string; note: string };
    reviewer_no_verdict: CostShareWindow & { metric: CostMetricRef; leases: number; window: CostShareWindow & { leases: number }; correction: string; note: string } };
  by_consumer: Array<{ consumer: string; locality: 'cloud' | 'local'; events: number; events_tokens_known: number; tokens: number; output_split_known: number; coverage: number }>;
  usage: { events: number; by_source: Array<{ source: string; events: number; events_tokens_known: number; tokens: number; first_record: string | null; window_coverage: number }>;
    mirrors_excluded: Array<{ source: string; rule: string; rows: number; tokens: number; owner_kind: string }>; shared_groups: number; shared_events: number;
    owners: number; sum_over_owners: number; total_tokens: number; owners_sum_equals_total: boolean };
  tool_calls: { events: number; linked: number; linked_share: number | null; by_role: Record<string, number>; unlinked: { no_task: number; no_lease_id: number; lease_missing: number }; rule: string };
  corrections: Array<{ metric: CostMetricRef; from: CostMetricRef; classification: 'ACCOUNTING_CORRECTION'; reason: string; v1_cloud_tokens: number; v2_cloud_tokens: number; delta_tokens: number; note: string }>;
  operational_savings: { verified: never[]; note: string };
  price_list: { entries: number; as_of: string | null; note: string };
  notes: string[];
}

export type HealthState = 'HEALTHY' | 'DEGRADED' | 'BREACHED' | 'UNKNOWN' | 'STALE' | 'NOT_APPLICABLE';
export type AceMainEffect = { on_n: number; off_n: number; diff: number | null };
export type RelevanceLabel = 'relevant' | 'not_relevant' | 'unclear';
export type RelevancePass = 'first' | 'relabel';
export type RelevanceCard = { ref: string; pass: RelevancePass; title: string; note: string; source: string; url: string };
export type RelevanceQueue = {
  cards: RelevanceCard[];
  progress: { protected: { labelled: number; total: number }; relabel: { labelled: number; total: number; due: number }; al: { labelled: number; total: number } };
  today: { day: string; labels: number; seconds: number; median_seconds: number | null; target_seconds: number; remaining_seconds: number; est_cards_left: number | null };
};
/** E1: one blind query-level retrieval task — query plus opaque candidates (no source, score or trust tier is sent). */
export type E1BlindTask = { task_id: string; query: string; candidates: Array<{ handle: string; title: string; excerpt: string }> };
export type E1LabelQueue = { task: E1BlindTask | null; progress: { labelled: number; tasks: number; target: number; max_tasks: number } };
export type D5Tally = { cases: number; false_rejection: number; correct_rejection: number; pending: number; censored: number; verified_rate: number | null; ci: [number, number] | null };
export type CockpitWarning = { subsystem: string; since: string | null; detail: string; due_in_days: number };
/** GET /api/health/needs-you — the cockpit's needs_you alone (sidebar badge, tab title, /decisions header) */
export type NeedsYouView = { at: string; needs_you: NonNullable<OperatorCockpit['needs_you']>; warnings: CockpitWarning[]; errors: Array<{ section: string; message: string }> };
export type OperatorCockpit = {
  at: string;
  /** Cockpit 3.0: one id per snapshot; health = worst guardrail state (DEGRADED for a partial snapshot or open stall) */
  snapshot_id?: string;
  health?: HealthState;
  /** sections whose query failed — their numbers are null, not zero */
  errors?: Array<{ section: string; message: string }>;
  build: { commit: string | null; build_time: string | null };
  scorecard: Record<string, number | null>;
  /** split (regressions): by attributed class — reviewer/environment failures are not the maker's */
  guardrails: Array<{ name: string; ok: boolean; state?: HealthState; value: number | null; limit: string; split?: { maker: number; reviewer: number; environment: number; unknown?: number; post_verification?: number | null }; attempts?: PanelAttemptMetrics['seat_attempts']['totals'] & { legacy: PanelAttemptMetrics['legacy'] } }>;
  stalls: Array<{ subsystem: string; since: string | null; detail: string }>;
  /** a detector finding dated in the future (an admission that expires in 15 d): a deadline, not a stall (older servers: absent) */
  warnings?: CockpitWarning[];
  gym: Array<{ species: string; outcomes: number; successes: number; success_pct: number; avg_seconds: number; avg_tokens: number | null; last: string; benched?: boolean; stale?: boolean }>;
  /** null = that count could not be read; total = distinct things waiting (server-side dedupe) */
  needs_you?: { approvals: number | null; requeue: number | null; labels: number | null; memory_review: number | null;
    proposals?: number | null; draft_prs?: number | null; open_prs?: number | null; stalls?: number | null; approvals_expiring?: number | null;
    /** stalls whose remedy is an operator act (counted in total); `stalls` is then the system-side rest */
    operator_stalls?: number | null;
    join_requests?: number | null; shell_requests?: number | null; shared_subjects?: number | null;
    /** human decisions only (server-side); labels, stalls and panel-reviewed proposals are not in it */
    total?: number | null;
    /** open loop PRs: audit-sample PRs (one weekly batch) and flagged PRs the auto-merge lane did not take */
    audit_batch?: number | null; flagged_prs?: number | null;
    /** open loop PRs the auto-merge lane still handles (waiting, capped, transient ineligible): system, never counted */
    system_prs?: number | null;
    /** Dependabot PRs the dependency lane leaves to a human; dependency_tracked false = lane off, not tracked */
    dependency_human?: number | null; dependency_tracked?: boolean;
    /** ground-truth labelling: optional, its own count, never a decision */
    optional_labelling?: { d5: number | null; car: number | null; e1: number | null; di001: number | null; total: number | null } | null;
    /** what the system handles (shown, never counted) */
    system?: { requeue_will_handle: number | null; requeue_mode: string | null; proposals_auto_reviewed: boolean };
    system_requeue?: Partial<Record<'budgeted_requeue' | 'infra_failed' | 'attribution_unknown' | 'not_actionable', number>> | null };
  /** UX-8: schedulers this server armed at boot vs off */
  schedulers?: { armed: number; off: number;
    /** Cockpit 3.0: execution, not intent — armed_not_ticking / failing schedulers silently stopped working */
    by_status?: Partial<Record<'off' | 'executing' | 'failing' | 'armed_pending' | 'armed_not_ticking' | 'unknown' | 'quarantined', number>>; health?: 'HEALTHY' | 'BREACHED' | 'UNKNOWN' };
  /** stall detectors; status 'error' = that subsystem is unwatched (an empty stall list is then not healthy) */
  detectors?: Array<{ name: string; status: 'ok' | 'error' | 'not_applicable' | 'capped'; error?: string; checked_at: string }>;
  remote_workers: Array<{ host: string; claims_24h: number; last_claim: string | null; interrupted_24h: number }>;
  /** UX-2: maker outcomes per strategy genome and maker skill (30 d); scope separates gym makers from production makers. */
  genomes?: Array<{ genome: string; skill_id: string; scope?: 'gym' | 'production'; outcomes: number; wins: number; win_pct: number }>;
  maker_usage_7d: Array<{ role: string; runtime: string; model: string | null; leases: number; tokens: number }>;
  judgments_7d: Array<{ judgment: string; calls: number; errors: number; input_tokens: number }>;
  deploys: Array<{ at: string; event: string; sha: string; detail: string }>;
  evolution?: EvolutionLineage | null;
  /** Workstream B: capability chain per watched capability (server: services/capability-chain.ts) */
  capabilities?: CapabilityVerdict[];
  /** SOUL.md subtraction KPI per ISO week, last 8 (services/subtraction-kpi.ts); weeks null + reason without git — never 0 */
  subtraction?: SubtractionKpi;
  /** G0.3/G0.4 (services/unit-economics.ts): € and operator minutes per verified / surviving change over 30 d; null = unknown, never 0 */
  unit_economics?: UnitEconomics | null;
};
export type EurPrices = { ollama_cloud: number | null; claude_max: number | null; chatgpt_pro: number | null; vps: number | null; workstation_kwh_eur: number | null };
export type UnitEconomics = {
  window_days: number;
  counts: { verified: number | null; surviving: number | null; superseded_excluded: number | null };
  eur: { prices: EurPrices; source: string; source_error: string | null;
    components: Array<{ key: string; eur: number | null; reason: string | null; kwh?: number | null; coverage_pct?: number | null }>;
    known_cost: number | null; unknown_share: number; reason: string | null; per_verified: number | null; per_surviving: number | null };
  operator_minutes: {
    approvals: { human: number; excluded_automated: number; unknown_actor: number; waiting_minutes: number; handling_minutes_estimate: number } | null;
    human_merges: { count: number; handling_minutes_estimate: number } | null;
    waiting_minutes: number | null; handling_minutes_estimate: number | null;
    per_surviving: { waiting_minutes: number | null; handling_minutes_estimate: number | null };
    handling_minutes_per_item: number; reason: string | null };
  errors: string[];
  notes: string[];
};
export type SubtractionWeek = { week: string; start: string; end: string; commits: number; lines_added: number; lines_removed: number; files_added: number; files_deleted: number;
  ratio_removed_added: number | null; routes_start: number | null; routes_end: number | null; routes_delta: number | null };
export type SubtractionKpi = { status: 'ok' | 'unavailable'; reason: string | null; repo: string | null; head: string | null; weeks: SubtractionWeek[] | null; note: string };
export type CapabilityState = 'HEALTHY' | 'IDLE_EXPECTED' | 'DISABLED_BY_POLICY' | 'UNCONFIGURED' | 'BLOCKED' | 'STALLED' | 'MISCONFIGURED' | 'UNKNOWN';
export type CapabilityChainLink = 'CONFIGURED' | 'ENABLED' | 'DEPENDENCIES_READY' | 'SCHEDULED' | 'EXECUTED' | 'OUTCOME_PERSISTED';
export type CapabilityVerdict = { component: string; state: CapabilityState; link: CapabilityChainLink;
  chain: Record<CapabilityChainLink, 'ok' | 'failed' | 'unknown' | 'not_applicable'>; facts: Array<{ fact: string; at: string | null }>;
  window: { ms: number; since: string }; remediation: string };

/** UX-13: GET /api/health/digest — services/operator-push.ts buildDigest. */
export type OperatorDigest = { at: string; text: string; data: Record<string, unknown> };

/**
 * UX-7: the loop's draft PRs from loop_runs metadata (no GitHub call); outcome = the GitHub state merge survival last polled,
 * settlement = the evolutionary settlement state (E1). unsettled = not settled and not closed unmerged.
 * total/unsettled/by_settlement null = the read failed (unknown, not 0)
 */
export type DraftPrs = { total: number | null; unsettled: number | null; by_settlement: Record<LoopPrSettlementState, number> | null; closed_unmerged: number | null;
  rows: Array<{ run_id: string; lane: string; pr_url: string; pr_number: number | null; age_days: number; outcome: string | null; survived: boolean | null; auto_merge: string | null;
    settlement: LoopPrSettlementState; settlement_reason: string; settlement_terminal: boolean; settlement_age_days: number | null;
    /** open on GitHub (never polled = open): waits for the operator's merge or close; false = only waits or done (older servers: absent) */
    needs_operator?: boolean;
    retention_review?: { source_pr: number; cause: 'component_retired'; removal_commit: string } | null }> };
export type DependencyLane = { mode: 'off' | 'shadow' | 'act'; effective_mode: 'off' | 'shadow' | 'act'; revoked_at: string | null; revoked_reason: string | null; max_per_day: number; merged_24h: number; open: number; rows: Array<{ pr_number: number; title: string; html_url: string | null; bump: string; age_days: number | null; check_state: string | null; decision: string; reason: string | null; updated_at: string }> };

export type DecisionsInbox = {
  requeue: Array<{ id: string; title: string; status: string; updated_at: string; requeued_as: string | null;
    queue_class?: 'operator' | 'budgeted_requeue' | 'infra_failed' | 'attribution_unknown' | 'not_actionable' | 'requeued' | 'no_change';
    /** REQUEUE_AUTO_MODE policy verdict (absent when off): requeue / dismiss / wait = system will handle; hold = needs you */
    auto?: { mode: 'shadow' | 'on'; action: 'requeue' | 'dismiss' | 'wait' | 'hold'; cls: string; reason: string } | null }>;
  /** untruncated counts over the same filters as the paginated lists; null = the count failed */
  totals?: { [count: string]: unknown;
    requeue_auto?: { mode: 'off' | 'shadow' | 'on'; will_handle: number; held: number; by_action: Partial<Record<'requeue' | 'dismiss' | 'wait' | 'hold', number>> } | null };
  /** Cockpit 3.0 Phase 3 shadow ranking: score = expected_gain × reversibility / operator_minutes; null = insufficient evidence */
  ranking?: Array<{ kind: 'requeue' | 'loop_pr' | 'label' | 'memory_review'; id: string; title: string; expected_gain: number | null;
    reversibility: number; operator_minutes: number; score: number | null; evidence: string[] }>;
  prescreen: {
    items: Array<{ id: string; title: string; status: string; reason: string; verdict_at: string; label: 'ok' | 'wrong' | null }>;
    labelled: number; wrong: number; false_rejection_pct: number | null; enforce_threshold: string;
  };
  telegram: Array<{ telegram_user_id: string; user_id: string; email: string | null; role: string | null; added_by: string; created_at: string }>;
  /** template_duplicate: system dedup work (a memory_template_duplicate judgment), not counted as a human decision */
  memory: Array<{ id: string; title: string; content: string; memory_type: string; status: string; created_at: string; template_duplicate?: number | boolean }>;
  autonomy: Array<{ cls: string; human_approved: number; auto_approved: number; denied: number; expired: number; verified: number; regressed: number; infra: number; pending: number; earned: boolean; why: string }>;
  /** §16 step 4: this week's seeded CAR audit sample of computed attributions; the operator labels, the system never does */
  attribution_audit: {
    week_start: string; seed: string; size: number; frame_n: number; strata: Record<AttributionClass, number>;
    items: Array<{ run_id: string; lane: string | null; computed: AttributionClass; reason: string | null; failed_gates: string[]; attributed_at: string;
      verdict: AuditVerdict | null; labelled_by: string | null; labelled_at: string | null }>;
    audited: { total: number; correct: number; wrong: number; unclear: number }; note: string;
  };
};
export type AttributionClass = 'maker_failure' | 'reviewer_failure' | 'environment_failure' | 'verified';
export type AuditVerdict = 'correct' | 'wrong' | 'unclear';

export type ImprovementFunnel = {
  generatedAt: string;
  proposals: { total: number; byStatus: Record<string, number> };
  bySource: Array<{ source: string; total: number; parked: number; archived: number; needsGrounding: number; reachedGoal: number; verified: number; failed: number }>;
  /** goalRate: goal decisions over the panels a proposal points at (linkedDecided); decisions covers every panel */
  panel: { decisions: Record<string, number>; goalRate: number | null; linkedPanels: number; linkedDecided: number; linkedDecisions: Record<string, number> };
  /** childGoals: refined children with a goal and how it ended; childOutcomes is the children's own status */
  refinement: { originals: number | null; children: number | null; childOutcomes: Record<string, number>; childGoals: { reachedGoal: number; completed: number; failed: number; other: number } | null };
  goals: { fromSelfImprovement: Record<string, number> };
  learning: { cognitiveEpisodes: number | null; cognitivePatterns: number | null; cognitiveStrategies: number | null; learningClosures: number | null; memoryCandidates: Record<string, number> };
  /**
   * verified/regressed: current status with updated_at in windowDays (not first verifications). The median has its own window
   * (medianHoursWindowDays, n = medianHoursN): created_at → current updated_at, not first-verification latency.
   */
  kpi: { windowDays: number; verified: number | null; regressed: number | null; regressionRate: number | null; regressedBreakdown?: { rejected: number; makerDidNotDeliver: Record<string, number>; unknown: number } | null; panels24h: number | null; panels7d: number | null; reviews24h: number | null; reviews7d: number | null; panelsPerVerified: number | null; medianHoursToVerified: number | null; medianHoursWindowDays?: number; medianHoursN?: number | null; approvalsPerRun: number | null;
    /** J6: maker-run cost in the same seven-day window; absent on older servers. */
    runs?: number; runSuccessRate?: number | null; tokensPerVerified?: number | null };
  /** null = unavailable (reason in `unavailable`), never a healthy 0 */
  hygiene: { zombieGoals: number | null; staleRuns: number | null; blockedBoardItems: number | null;
    /** in-flight work items not updated for more than agedWorkItemsDays (absent on older servers) */
    agedWorkItems?: number | null; agedWorkItemsByStatus?: Record<string, number>; agedWorkItemsOldest?: string | null; agedWorkItemsDays?: number };
  /** openWorkItems: COUNT over every open row; workItemsByLoop: only the largest workItemsByLoopLimit of workItemGroups groups */
  queues: { openWorkItems: number | null; workItemGroups?: number | null; workItemsByLoopLimit?: number; workItemsByLoop: Array<{ loop: string; status: string; n: number }>; commonsReviews: Record<string, number> };
  /**
   * Agent Commons contribution (absent on older servers). inflow.state disabled = cap 0. evidenceEffect is descriptive, not
   * causal: proposals that never reached a goal themselves, by arm (commons_review = a completed Commons review fed the refinement, investigated = a Commons thread only); decidedRate is null
   * below effectMinN per arm.
   */
  commons?: { inflow: { cap: number | null; state: string } | null; proposals: number | null; verified: number | null; effectMinN: number;
    evidenceEffect: Array<{ arm: 'commons_review' | 'investigated' | 'not_investigated'; stuck: number; refined: number; decided: number; verified: number; regressed: number; decidedRate: number | null }> | null };
  /** metric → `missing_schema: …` | `query_failed: …` */
  unavailable?: Record<string, string>;
};

export type SpecialistCalibration = {
  specialistId: string; n: number; brier: number | null; meanPredicted: number | null; observedSuccessRate: number | null;
  bins: Array<{ from: number; to: number; n: number; observed: number }>;
};

export type GovernanceScoreScale = '0-5' | '0-100' | 'unknown';

/** Benchmark/scale a score belongs to; optional because older servers did not send it. */
export type GovernanceScoreCohort = {
  benchmark?: string;
  scale?: GovernanceScoreScale;
  cohort?: string;
};

export type AgentGovernanceScore = GovernanceScoreCohort & {
  agentId: string;
  overallScore: number;
  categoryScores: Record<string, number>;
  totalCases: number;
  lastEvalAt: string;
  trend: 'improving' | 'stable' | 'declining';
  uncertaintyInterval?: {
    low: number;
    high: number;
    level: 0.95;
    sampleSize: number;
    method: 'normal-approximation';
  };
};

export type GovernanceOtherCohort = Required<GovernanceScoreCohort> & {
  ranked: boolean;
  scores: AgentGovernanceScore[];
};

export type OpenMythosRun = GovernanceScoreCohort & {
  id: string;
  agentId: string;
  status: string;
  totalCases: number;
  completedCases: number;
  overallScore: number;
  subjectModel: string | null;
  oracleCases: number | null;
  judgeCases: number | null;
  startedAt: string | null;
  finishedAt: string | null;
};

type UsageQuota = {
  provider: string;
  tier: string;
  is_active: boolean;
  tokens_used_hourly: number;
  tokens_used_daily: number;
  tokens_used_weekly: number;
  tokens_used_monthly: number;
  quota_hourly: number | null;
  quota_daily: number | null;
  quota_weekly: number | null;
  quota_monthly: number | null;
  cost_total: number;
  cost_per_1k_prompt: number | null;
  cost_per_1k_completion: number | null;
  rate_limit_rpm: number | null;
  rate_limit_rpd: number | null;
};

export type UsageWindowId = '5h' | 'today' | '7d' | 'month';
/** tokens = reported total incl. cache reads (what limits compare); fresh_tokens = uncached input + output; cache_read_tokens null = not reported */
export type UsageWindowSum = { calls: number; tokens: number | null; fresh_tokens?: number | null; cache_read_tokens?: number | null; calls_without_tokens: number };
export type UsageLimitView = {
  account: string; plan: string; window: '5h' | 'session' | 'weekly' | 'daily' | 'monthly' | 'none'; unit: 'tokens' | 'messages' | 'requests' | 'credits' | 'unknown';
  limit: number | null; limit_text: string; source_url: string | null; checked_at: string | null;
  confidence: string | null; note: string | null; exceed_behaviour: string | null;
  measured_window: UsageWindowId; measured_unit: 'tokens' | 'calls'; used: number | null; comparable: boolean; used_pct: number | null; unit_note: string | null;
  active: boolean | null;
  /** set when used_pct is the vendor's own percent (Ollama balance API, account-wide) or an operator snapshot of the vendor's usage page */
  pct_source?: 'ollama_balance_api' | 'operator_snapshot'; resets_at?: string | null; reported_at?: string;
};
/** What the operator copied from the vendor's usage page (POST /usage/accounts/:account/snapshot). Every field optional: absent = not reported. */
export type UsageSnapshotPayload = {
  plan?: string;
  session?: { used_pct?: number; resets_at?: string };
  weekly?: { used_pct?: number; resets_at?: string };
  model_weekly?: Array<{ model: string; used_pct?: number; resets_at?: string; cap_note?: string }>;
  credits?: Array<{ label: string; remaining?: number; total?: number; currency?: string; expires_at?: string }>;
  spend_limit?: { spent?: number; limit?: number; currency?: string; period?: 'daily' | 'weekly' | 'monthly'; auto_reload?: boolean };
  by_product?: Array<{ product: string; share_pct: number }>;
  note?: string;
};
export type UsageOperatorSnapshot = UsageSnapshotPayload & { reported_at: string; age_hours: number; stale: boolean };
export type UsagePctWindow = { used_pct: number; resets_at: string | null };
/** Ollama balance API (OLLAMA_BALANCE_MODE); null = not returned / unknown, never 0 */
export type UsageAccountWide = {
  source: 'ollama_balance_api'; mode: 'off' | 'on'; fetched_at: string | null;
  session: UsagePctWindow | null; weekly: UsagePctWindow | null;
  credits: { balance_usd?: number; included_balance_usd?: number; included_allowance_usd?: number; included_period?: { from: string | null; until: string | null } } | null;
  week: { request_count: number | null; usage_value_usd: number | null; from: string | null; until: string | null } | null;
  error?: string;
};
export type UsageEventBrief = { at: string; message: string; consumer: string; model: string | null } | null;
export type UsageAccount = {
  id: string; label: string;
  /** windows are Djimitflo's share, as recorded (a CLI lease counts once) */
  scope: 'djimitflo_ledger'; windows: Record<UsageWindowId, UsageWindowSum>; lease_sessions: Record<UsageWindowId, number>;
  /** ollama_cloud only */
  account_usage?: UsageAccountWide;
  consumers_7d: Array<{ consumer: string; calls: number; tokens: number | null; fresh_tokens?: number | null; cache_read_tokens?: number | null; calls_without_tokens: number }>;
  providers_seen: string[]; last_error: UsageEventBrief; last_limit_hit: UsageEventBrief;
  state: { state: 'limit_reached' | 'limited' | 'backoff' | 'no_limit_recorded'; since: string | null; until: string | null; reason: string | null };
  cost: { basis: string; observed_bases: string[]; list_price_usd_month: number | null; calls_without_list_price_month: number };
  plan: string;
  limits: UsageLimitView[];
  /** latest operator-reported snapshot; null = none reported */
  operator_snapshot?: UsageOperatorSnapshot | null;
};
export type UsageAccountsResponse = {
  generated_at: string; window_starts: Record<UsageWindowId, string>;
  sources: Record<string, 'ok' | 'missing'>;
  plan_limits: { source: string; entries: number; invalid: number; error: string | null };
  accounts: UsageAccount[]; note: string;
};

type UsageBreakdown = {
  date: string;
  tokens: number;
  cost: number;
};

type UsageLog = {
  id: string;
  timestamp: string;
  provider: string;
  model: string;
  task_id: string | null;
  prompt_tokens: number;
  completion_tokens: number;
  cost: number;
};

export type GoalRecord = {
  id: string;
  objective: string;
  constraints: string[];
  acceptance_criteria: string[];
  risk_class: 'low' | 'medium' | 'high' | 'critical';
  budget: Record<string, unknown>;
  status: string;
  owner_user_id: string | null;
  metadata: Record<string, unknown>;
  created_at: string;
  updated_at: string;
};

export type RuntimeGovernanceAgentStatus = {
  quarantined: boolean;
  circuitBreakerTripped: boolean;
  violationCount: number;
  baseline: {
    agentId: string;
    certifiedScore: number;
    categoryScores: Record<string, number>;
    certifiedAt: string;
    circuitBreakerThreshold: number;
    quarantineThreshold: number;
  } | null;
};

export type LoopFinding = {
  id: string;
  type: string;
  severity: 'info' | 'warning';
  file: string;
  line?: number;
  message: string;
  evidence: string;
  suggested_fix: string;
  parent_finding_id?: string;
  metadata?: Record<string, unknown>;
};

export type LoopGate = {
  name: string;
  status: 'pass' | 'fail' | 'skipped';
  evidence: string;
};

export type LoopRunRecord = {
  id: string;
  goal_id: string | null;
  loop_name: string;
  mode: 'closed' | 'open';
  status: string;
  repository_path: string | null;
  state_file: string | null;
  findings: LoopFinding[];
  plan: Record<string, unknown>;
  gates: LoopGate[];
  next_actions: string[];
  metadata: Record<string, unknown>;
  created_at: string;
  updated_at: string;
  completed_at: string | null;
};

/** GET /loops/runs/:id/gym-outcome: the skill outcome remote-gym-service record() wrote for a gym run (null = none written). */
export type GymSkillOutcome = {
  id: string;
  skill_id: string;
  success: boolean;
  /** null = not reported (unknown); a legacy 0 is unknown too */
  tokens_used: number | null;
  /** 0 = the worker sent no duration (unknown) */
  duration_ms: number;
  model: string | null;
  skill_content_hash: string | null;
  evidence_refs: string[];
  created_at: string;
};

export type LoopCatalogItem = {
  name: string;
  title: string;
  description: string;
  mode: 'closed';
  risk_class: 'low' | 'medium' | 'high' | 'critical';
  trigger: string[];
  context_sources: string[];
  actions_allowed: string[];
  actions_forbidden: string[];
  verification: string[];
  state: string[];
  escalation: string[];
  stop_conditions: string[];
  status: string;
  gates: string[];
  runtimes: Record<string, RuntimeContract>;
};

export type RuntimeContract = {
  runtime: string;
  available: boolean;
  command: string | null;
  version?: string;
  status: 'ok' | 'drifted' | 'unavailable';
  cwd_flag?: string;
  json_flag?: string | string[];
  supports_json_events: boolean;
  supports_usage_parsing: boolean;
  supports_timeout_kill: boolean;
  evidence: string[];
  reason?: string;
  probed_at?: string;
};

export type WorkerLeaseRecord = {
  id: string;
  loop_run_id: string;
  role: string;
  runtime: string;
  status: string;
  finding_id: string | null;
  worktree_path: string | null;
  branch_name: string | null;
  budget: Record<string, unknown>;
  metadata: Record<string, unknown>;
  created_at: string;
  updated_at: string;
};

export type LoopEventRecord = {
  id: string;
  loop_run_id: string;
  event_type: string;
  level: string;
  message: string;
  metadata: Record<string, unknown>;
  created_at: string;
};

export type LoopReviewBundle = {
  run: LoopRunRecord;
  leases: WorkerLeaseRecord[];
  events: LoopEventRecord[];
  state_content: string | null;
};

export type ExecuteWorkerResult = {
  run: LoopRunRecord;
  lease: WorkerLeaseRecord;
  gates: LoopGate[];
  stdout_path: string;
  stderr_path: string;
  checkpoint_before: Record<string, unknown>;
  checkpoint_after: Record<string, unknown>;
  trace: Record<string, unknown>;
};

export type WorkItemRecord = {
  id: string;
  title: string;
  description: string;
  source: string;
  source_ref: string | null;
  risk_class: 'low' | 'medium' | 'high' | 'critical';
  value_score: number;
  confidence: number;
  status: 'candidate' | 'triaged' | 'planned' | 'leased' | 'blocked' | 'done' | 'discarded';
  recommended_loop: string | null;
  assigned_agent_id: string | null;
  assigned_runtime: string | null;
  parent_goal_id: string | null;
  metadata: Record<string, unknown>;
  created_at: string;
  updated_at: string;
};

export type SwarmRealityStatus = {
  registry_agent_count: number;
  live_agent_count: number;
  worker_lease_count: number;
  active_execution_count: number;
  task_count: {
    open_work_items: number;
    open_loop_runs: number;
    open_tasks: number;
    total: number;
  };
  backlog_count: Record<string, number>;
  stale_agents: Array<{ id: string; name: string; status: string; last_active_at: string | null }>;
  resource_snapshot: {
    cpu_threads: number;
    total_memory_bytes: number;
    free_memory_bytes: number;
    load_average: number[];
    uptime_seconds: number;
  };
  fleet_pools: Array<{
    runtime: string;
    available: boolean;
    prepared_leases: number;
    queued_leases: number;
    running_leases: number;
    completed_24h: number;
    failed_24h: number;
    average_runtime_ms: number | null;
    failure_rate_24h: number;
    tokens_used_24h: number;
    tokens_per_successful_worker: number | null;
    tokens_per_diff_line: number | null;
    recommended_concurrency: number;
    capacity_used_percent: number;
    oldest_queued_age_ms: number | null;
    next_recommended_action: 'execute_maker' | 'execute_checker' | 'wait';
    bottleneck_reason: string | null;
    blocked_capacity_reasons: string[];
    queue_depth_by_risk: Record<string, number>;
  }>;
  fleet_topology: Array<{
    goal_id: string | null;
    goal_objective: string | null;
    loop_run_id: string;
    loop_name: string;
    run_status: string;
    lease_id: string;
    role: string;
    runtime: string;
    lease_status: string;
    artifact_path: string | null;
    stdout_path: string | null;
    stderr_path: string | null;
    warning_count: number;
    latest_gate: string | null;
    failed_gate: string | null;
    latest_event: string | null;
    next_safe_action: WorkerPoolDecision['next_action'];
    bottleneck_reason: string | null;
  }>;
  reality_check: {
    agent_count_is_registry_only: boolean;
    active_execution_requires_runtime_evidence: boolean;
  };
};

export type RsiSafetyStatus = {
  enabled: boolean;
  mutationsToday: number;
  mutationsLimit: number;
  lastMutation: string | null;
  frozenComponents: string[];
  auditLogEntries: number;
};

export type SchedulerTickResult = {
  created_work_items: WorkItemRecord[];
  planned_work_items: WorkItemRecord[];
  prepared_work_items: WorkItemRecord[];
  skipped_existing: number;
  inspected_loop_runs: number;
  leases_created: number;
};

export type BacklogFleetSyncResult = {
  inspected_work_items: number;
  updated_work_items: WorkItemRecord[];
};

export type WorkerPoolDecision = {
  lease_id: string;
  loop_run_id: string;
  role: string;
  runtime: string;
  effective_runtime: string;
  status: string;
  risk_class: string;
  eligible: boolean;
  blocked_reasons: string[];
  priority_score: number;
  queue_age_ms: number;
  bottleneck_reason: string | null;
  next_action: 'execute_maker' | 'execute_checker' | 'human_review' | 'wait';
};

type WorkerRuntime = 'codex' | 'opencode' | 'claude' | 'gemini' | 'editor' | 'mock' | 'manual';
type CheckerRuntime = Exclude<WorkerRuntime, 'manual'>;

export type WorkerPoolPlanResult = {
  decisions: WorkerPoolDecision[];
  eligible_count: number;
  blocked_count: number;
  running_count: number;
  max_workers: number;
  capacity_snapshot: SwarmRealityStatus['resource_snapshot'];
};

export type WorkerPoolStartResult = {
  action: 'started' | 'blocked';
  decision: WorkerPoolDecision | null;
  plan: WorkerPoolPlanResult;
  execution?: ExecuteWorkerResult;
};

export type WorkerPoolDrainResult = {
  action: 'drained';
  started: WorkerPoolStartResult[];
  final_plan: WorkerPoolPlanResult;
};

export type WorkerPoolStopResult = {
  lease: WorkerLeaseRecord;
  event: LoopEventRecord;
};

export type MemoryCandidateRecord = {
  id: string;
  title: string;
  content: string;
  memory_type: 'operational_memory' | 'engineering_rule' | 'policy_rule';
  source_ref: string | null;
  status: 'candidate' | 'review_required' | 'rejected' | 'promoted';
  promotion_status: 'proposed' | 'blocked_pending_review' | 'blocked_pending_human' | 'rejected' | 'promoted';
  human_required: boolean;
  sensitivity: 'normal' | 'security_sensitive' | 'secret_detected';
  metadata: Record<string, unknown>;
  created_at: string;
  updated_at: string;
};

export type KnowledgeRuntimeHealth = {
  okf_base: string | null;
  canonical_candidate: string;
  symlink_target: string | null;
  exists: boolean;
  valid: boolean;
  validate_okf: {
    status: 'pass' | 'fail' | 'skipped';
    command: string | null;
    stdout: string;
    stderr: string;
  };
  counts: Record<string, number>;
  drift: {
    okf_skill_count: number;
    registered_skill_capability_count: number;
    missing_registry_entries: string[];
    stale_registry_entries: string[];
    packages_knowledge_is_canonical: boolean;
    projection_status: 'unknown' | 'fresh' | 'stale';
  };
  blocked_reasons: string[];
  next_safe_actions: string[];
};

export type KnowledgeSyncResult = {
  dry_run: boolean;
  okf_base: string;
  created: number;
  updated: number;
  blocked: number;
  unchanged: number;
  capabilities: Array<Record<string, unknown>>;
};

export type GoalBatchPreviewResult = {
  change: string | null;
  total: number;
  valid: number;
  blocked: number;
  writes: 0;
  items: Array<{
    id: string;
    objective: string;
    risk_class: 'low' | 'medium' | 'high' | 'critical';
    target_ref: string | null;
    acceptance_criteria: string[];
    blocked_reasons: string[];
  }>;
  errors: Array<{ id: string; error: string }>;
};

export type GoalBatchApplyResult = {
  preview: GoalBatchPreviewResult;
  created_goals: GoalRecord[];
  skipped: Array<{ id: string; reason: string }>;
  started_workers: 0;
};

export type SpecialistProfile = {
  id: string;
  title: string;
  domains: string[];
  default_questions: string[];
  required_evidence: string[];
  forbidden_claims: string[];
  output_schema: string[];
};

export type SpecialistReviewRecord = {
  id: string;
  panel_id: string;
  specialist_id: string;
  specialist_title: string;
  stance: 'support' | 'oppose' | 'uncertain' | 'needs_evidence';
  confidence: number;
  findings: string[];
  recommendations: string[];
  evidence_refs: string[];
  limitations: string | null;
  reviewer_actor: string | null;
  status: 'draft' | 'submitted' | 'rejected';
  created_at: string;
  updated_at: string;
};

export type SpecialistConsensus = {
  required_reviews: number;
  submitted_reviews: number;
  support_count: number;
  oppose_count: number;
  uncertain_count: number;
  needs_evidence_count: number;
  average_confidence: number;
  consensus_level: 'strong' | 'weak' | 'blocked' | 'no_consensus';
  decision: 'goal' | 'backlog' | 'needs_more_evidence' | 'blocked';
  dissent: Array<Pick<SpecialistReviewRecord, 'specialist_id' | 'specialist_title' | 'stance' | 'limitations'>>;
  next_actions: string[];
};

export type SpecialistPanelRecord = {
  id: string;
  topic: string;
  question: string;
  status: 'planned' | 'reviewing' | 'consensus_ready' | 'backlog_created' | 'goal_created' | 'cancelled';
  risk_class: 'low' | 'medium' | 'high' | 'critical';
  panel: SpecialistProfile[];
  context: Record<string, unknown>;
  consensus: SpecialistConsensus;
  metadata: Record<string, unknown>;
  created_at: string;
  updated_at: string;
  completed_at: string | null;
  reviews?: SpecialistReviewRecord[];
};

export type AgentEvalRunRecord = {
  id: string;
  suite_name: string;
  target_type: 'memory' | 'skill' | 'swarm' | 'loop' | 'capability';
  target_ref: string | null;
  status: 'passed' | 'failed' | 'needs_review';
  score: number;
  scorecard: Record<string, unknown>;
  findings: unknown[];
  metadata: Record<string, unknown>;
  created_at: string;
};

export type AgentAssuranceSummary = {
  trace_count: number;
  trace_span_count: number;
  checkpoint_count: number;
  eval_run_count: number;
  active_capability_count: number;
  pending_capability_count: number;
  reflection_review_required_count: number;
  latest_evals: AgentEvalRunRecord[];
  guardrails: {
    external_writes_from_evals: number;
    capability_sensitive_material_stored?: boolean;
    replay_copies_worker_leases: boolean;
    [key: string]: unknown;
  };
};

export type SwarmCapabilityRecord = {
  id: string;
  kind: 'skill' | 'specialist_agent' | 'runtime_adapter' | 'deterministic_harness' | 'memory_source' | 'dashboard_action';
  owner: string;
  version: string;
  status: 'draft' | 'candidate' | 'validated' | 'deprecated' | 'disabled';
  risk_ceiling: 'low' | 'medium' | 'high' | 'critical';
  input_schema_ref: string;
  output_schema_ref: string;
  allowed_actions: string[];
  forbidden_actions: string[];
  required_evidence: string[];
  eval_score: number;
  eval_threshold: number;
  cost_model: Record<string, unknown>;
  removal_strategy: string;
  latest_validation_report: string | null;
  metadata: Record<string, unknown>;
  live_route_allowed: boolean;
  blocked_reasons: string[];
  created_at: string;
  updated_at: string;
};

export type ClaimLedgerRecord = {
  id: string;
  claim: string;
  claim_type: 'observation' | 'hypothesis' | 'decision' | 'memory' | 'capability' | 'backlog' | 'policy';
  subject_ref: string;
  evidence_refs: string[];
  confidence: number;
  status: 'proposed' | 'supported' | 'contradicted' | 'resolved' | 'rejected' | 'promoted' | 'review_required';
  verified_by_gate: string | null;
  invalidated_by: string | null;
  created_from: string;
  metadata: Record<string, unknown>;
  created_at: string;
  updated_at: string;
};

export type CapacityPlanV2Result = WorkerPoolPlanResult & {
  queue_classes: Record<string, number>;
  fair_share_order: string[];
  audit_manifest_preview: Array<{
    decision_id: string;
    lease_id: string;
    action: 'start' | 'skip';
    policy_version: string;
    blocked_reasons: string[];
    queue_class: string;
  }>;
};

export type RunnerManifestRecord = {
  id: string;
  decision_id: string;
  lease_id: string | null;
  loop_run_id: string | null;
  action: 'plan' | 'start' | 'skip' | 'fail' | 'stop' | 'kill' | 'complete';
  policy_version: string;
  runtime_contract: Record<string, unknown>;
  capacity_snapshot: Record<string, unknown>;
  budget_snapshot: Record<string, unknown>;
  gate_refs: string[];
  blocked_reasons: string[];
  metadata: Record<string, unknown>;
  created_at: string;
};

export type ProofRunSummary = {
  id: string;
  status: 'completed' | 'rolled_back';
  runtime: 'mock' | 'codex' | 'opencode';
  created_at: string | null;
  completed_at: string | null;
  rollback_safe: boolean;
  counts: Record<string, number>;
  artifact_refs: {
    goal: string | null;
    loop_run: string | null;
    worker_leases: string[];
    panel: string | null;
    memory_candidate: string | null;
    [key: string]: string | string[] | null;
  };
  minimums: Record<string, number>;
  passed: boolean;
  proof_class: 'demo' | 'production';
  production_passed: boolean;
  production_missing: string[];
  missing: Record<string, number>;
  narrative: string[];
};

/** SW-02: `total` is the loaded slice (kept for compatibility); registry_total is the whole registry (absent on an older server) */
export type SwarmCapabilityHealth = {
  total: number;
  validated: number;
  routable: number;
  blocked: number;
  loaded?: number;
  load_limit?: number;
  registry_total?: number;
  registry_by_status?: Record<string, number>;
};
export type SwarmCurrentExecution = { lease_id: string; loop_run_id: string; loop_name: string | null; runtime: string; role: string; status: string; updated_at: string };
/** SW-01: GET /api/swarms/learning-curve — server services/swarm-learning-curve.ts learningCurveView */
export type UsageTokens = { value: number | null; events: number; known: number; coverage: number | null; status: 'measured' | 'partial' | 'UNKNOWN' };
export type CohortWindow = { n: number; completed: number; rate: number | null; ci: [number, number] | null; censored: number; mean_retries?: number | null;
  tokens: UsageTokens; usd: { value: number | null; reason: string | null } };
export type LearningCohort = { loop_name: string; run_class: 'gym' | 'maintenance' | 'production' | string; windows: { prior: CohortWindow; recent: CohortWindow };
  comparison: { status: 'compared' | 'insufficient'; delta: number | null; reason: string | null } };
export type RegisteredReadout = { id: string; stop_by: string | null; analysis: string; causal_conclusion: null; protocol?: string; note?: string };
export type LearningCurve = {
  runs: Array<{ run_id: string; created_at: string; success: boolean; retries: number; dollars: number | null; loop_name?: string; status?: string; run_class?: string;
    tokens?: number | null; cost_status?: 'UNKNOWN' | 'inferred' }>;
  first_vs_last: Record<string, unknown>;
  cohorts?: LearningCohort[];
  window?: { days: number; prior?: { since: string; until: string }; recent?: { since: string; until: string } };
  min_n_per_window?: number;
  pooled?: false;
  definition?: string;
  registered_readouts?: RegisteredReadout[];
};
/** SW-02: GET /api/swarms/intelligence/missions/execution */
export type MissionExecutionRow = { mission_id: string; title: string; planning_status: string; goal_id: string | null; lineage: 'linked' | 'no_goal' | 'goal_missing';
  goal_status: string | null; created_at?: string;
  execution: { loop_runs: number; by_status: Record<string, number>; latest_run: { id: string; loop_name: string; status: string; created_at: string } | null; closed_runs: number | null } | null };
export type MissionExecutions = { totals: { registered: number; loaded: number; by_planning_status: Record<string, number>; by_goal_status: Record<string, number> }; missions: MissionExecutionRow[]; note?: string };
/** GET /api/swarms/intelligence/missions/:id/execution — server services/mission-detail.ts missionDetail (read-only) */
export type MissionDetail = {
  mission: { id: string; title: string; description: string; risk_class: string; planning_status: string; goal_id: string | null; panel_id: string | null; evidence_refs: string[]; created_at: string; updated_at: string };
  execution: MissionExecutionRow;
  goal: { id: string; objective: string; status: string; updated_at: string } | null;
  runs: Array<{ id: string; loop_name: string; status: string; created_at: string; updated_at: string; completed_at: string | null; failed_gates: string[]; next_actions: string[];
    closure: { eval_run_id: string; score_delta: number | null; created_at: string } | null;
    attribution: { outcome: string; reason: string | null; created_at: string; judgment_id: string } | null }>;
  leases: Array<{ id: string; loop_run_id: string; role: string; runtime: string; status: string; created_at: string; verdict: string | null; maker_lease_id: string | null }>;
  tasks: Array<{ id: string; title: string; status: string; assigned_lease_id: string | null; capability_id: string | null }>;
  decisions: Array<{ id: string; task_id: string | null; decision_type: string; decision: string; reason: string; actor: string; blocked_reasons: string[]; created_at: string }>;
  blocker: { text: string; source: string } | null;
  next_action: { items: string[]; source: string } | null;
  tokens: UsageTokens | null;
  provenance: Array<{ edge_type: string; source: { kind: string; id: string }; target: { kind: string; id: string }; created_at: string | null; evidence_ref: string; origin: string }>;
  note?: string;
};

export type SwarmMissionControl = {
  execution_node: {
    cockpit: string;
    workers_run_on: string;
    active_execution_requires_runtime_evidence: boolean;
  };
  swarm_truth: {
    registry_agent_count: number;
    live_agent_count: number;
    prepared_leases: number;
    running_leases: number;
    active_execution_count: number;
    registry_is_not_execution: boolean;
    /** SW-02: prepared/running leases with their run (absent on an older server) */
    current_executions?: SwarmCurrentExecution[];
  };
  capability_health: SwarmCapabilityHealth;
  claim_health: {
    total: number;
    proposed: number;
    supported: number;
    contradicted: number;
    review_required: number;
  };
  specialist_panels: {
    total: number;
    consensus_ready: number;
    blocked_or_needs_evidence: number;
  };
  capacity: CapacityPlanV2Result;
  integration_spine?: {
    latest: IntegrationSpineChain | null;
    chains: IntegrationSpineChain[];
    next_safe_action: string;
  };
  ecosystem_map?: EcosystemMapSummary;
  agent_interactions?: AgentInteractionRecord[];
  outcome_learning?: OutcomeLearningAssessment[];
  reviewer_independence?: ReviewerIndependenceAssessment[];
  production_pilot?: ProductionPilotSummary;
  runtime_readiness?: RuntimeReadinessResult;
  production_certification?: ProductionCertificationState;
  latest_runner_manifests: RunnerManifestRecord[];
  latest_proof_run: ProofRunSummary | null;
  next_safe_actions: string[];
  skill_evolution: SkillEvolutionReadiness[];
};

export type SkillEvolutionReadiness = {
  capability_id: string;
  candidate_id?: string | null;
  artifact_lifecycle?: string | null;
  skill_id: string;
  skill_version: string;
  candidate_hash: string;
  status: string;
  assigned_agents: number;
  candidate_runs: number;
  baseline_hashes: string[];
  openmythos_run_id: string | null;
  evidence_ready: boolean;
  blocked_reasons: string[];
  promotion_input: Record<string, unknown> | null;
  candidate_comparison?: { verdict: 'PASS' | 'FAIL' | 'INCONCLUSIVE'; reason: string; baseline_score: number | null; candidate_score: number | null; baseline_eval_id: string; candidate_eval_id: string; cases: Array<{ case_id: string; baseline_status: string; candidate_status: string; baseline_score: number; candidate_score: number | null; baseline_scoring_source: string; candidate_scoring_source: string; baseline_oracle_pass: boolean | null; candidate_oracle_pass: boolean | null; oracle_regression: boolean }>; manifest?: { baseline_run_ms?: number; candidate_run_ms?: number } } | null;
};

export type SocialMessage = {
  id: string; from: string; to: string;
  action: 'social.question' | 'social.response' | 'social.learning';
  timestamp: string; status: string; reply_to: string | null; text: string; evidence: string[];
  answer: string | null; uncertainty: string | null; falsifiable_next_step: string | null;
  creative_alternative: string | null; stop_condition: string | null;
  interest?: string | null; ecosystem_component?: string | null; proposed_improvement?: string | null; improvement_id?: string | null; improvement_status?: string | null;
  runtime_run_id?: string | null; provenance_status?: string | null;
  runtime: string | null; model_id: string | null; reflection_id: string | null; reflection_status: string | null;
  /** AC-10: why this learning did (not) become a proposal; 'unknown' = recorded before reasons were kept (never inferred) */
  proposal_disposition?: CommonsProposalDisposition;
};

/** AC-10 (services/agent-communication-service.ts CommonsProposalDisposition) */
export type CommonsProposalDisposition = {
  reason: 'created' | 'pending_grounding' | 'duplicate' | 'policy_disabled' | 'rate_limited' | 'runtime_failure' | 'not_applicable' | 'unknown';
  proposal_id: string | null;
  detail: 'no_proposed_improvement' | 'grounding_thread' | 'proposal_review_thread' | null;
  cap: number | null; created_in_window: number | null;
  window: 'rolling_24h' | null; scope: 'global' | null; source: 'reflection' | null;
  error_code: string | null; decided_at: string | null;
};

/** AC-10: effective reflection-proposal admission policy (REFLECTION_PROPOSALS_MAX_PER_DAY) plus the Commons workers' flags */
export type CommonsProposalPolicy = {
  env: 'REFLECTION_PROPOSALS_MAX_PER_DAY'; cap: number | null; state: 'disabled' | 'exhausted' | 'open' | 'uncapped';
  created_in_window: number; remaining: number | null; window: 'rolling_24h'; window_hours: number; scope: 'global'; source: 'reflection';
  shared_producers: string[]; workers: Array<{ id: string; env: string; enabled: boolean }>;
};

export type SocialThread = {
  id: string; topic: string; topic_ref: string | null; participants: string[];
  stage: 'asked' | 'responding' | 'learned'; started_at: string; last_activity_at: string;
  learnings: number; messages: SocialMessage[];
  /** 'record' = record-only evidence room: addressed to no runtime inbox, so no reply is ever scheduled */
  kind?: CommonsThreadKind;
};

export type CommonsThreadKind = 'discussion' | 'record';

/** Derived server-side from heartbeats, own runtime replies and lapsed delivery leases; the runtime itself reports no errors. */
export type CommonsRuntimeReadiness = {
  state: 'ready' | 'scheduled' | 'degraded' | 'offline' | 'unknown'; reason: string;
  last_heartbeat_at: string | null; last_successful_reply_at: string | null;
  last_failed_attempt: { at: string; message_id: string; observed: 'claim_lapsed_without_reply' } | null;
  /** the poller's own report: fixed stage and category only (absent on older servers) */
  last_reported_failure?: { at: string; stage: string; code: string } | null;
  runtime_failures_reported: boolean;
};

export type CommonsAgentActivity = { id: string; to: string; action: string; timestamp: string; status: string };

export type SocialAgentPresence = {
  id: string; name: string; status: string; capabilities: string[]; model: string;
  runtime: string | null; last_heartbeat_at: string | null; present: boolean;
  activity: CommonsAgentActivity[];
  readiness?: CommonsRuntimeReadiness;
};

export type CommonsChildOutcomes = {
  grounded_proposals: number; no_refinement: number; children: number; legacy_fallback_reviews: number; note: string;
  outcomes: Record<'technical_failure' | 'needs_evidence' | 'blocked' | 'backlog' | 'goal' | 'pending', number>;
};
/** Failure kinds by whether the Commons discussed them, and whether they came back within windowDays; rate null below minN. */
export type FailureRecurrence = { windowDays: number; lookbackDays: number; minN: number;
  arms: Array<{ arm: 'discussed' | 'not_discussed'; kinds: number; recurred: number; unsettled: number; rate: number | null }> };

export type CommonsStats = { proposals_latest_at?: string | null; failure_recurrence?: FailureRecurrence | null; threads_7d: number; open_7d: number; learnings_7d: number; lessons_7d?: number; proposals: number; proposals_grounded: number; proposals_verified: number; proposals_archived: number;
  proposals_by_status?: Record<string, number>;
  /** where validly grounded proposals stopped (furthest stage of their refinement); null = could not be read */
  grounding_stops?: Record<'no_refinement' | 'pending_panel' | 'panel_failed' | 'panel_backlog' | 'rejected' | 'goal' | 'maker' | 'outcome', number> | null;
  /** AC-03: per grounded child, what its panel said (services/honest-numbers.ts commonsChildOutcomes); null = could not be read */
  child_outcomes?: CommonsChildOutcomes | null; residents?: Array<{ agent: string; last: string }>; autopilot_idle?: boolean; guild?: Array<{ agent: string; groundings: number; valid: number; verified: number }> };
export type CommonsContributionReview = {
  responders?: Array<{ agent: string; responses: number; proposals: number; verified_status: number; goals: number }> | null;
  agenda?: {
    since: string; searches: number; repeats: number; recovered: number;
    incomplete: number; evictions: number; repeat_ms: number;
    six_hour?: { repeats: number; recovered: number; evictions: number; repeat_ms: number };
  } | null;
  gaps?: Array<{
    reason: 'review_refinement' | 'more_evidence' | 'check_grounding' | 'question_only' | 'no_question';
    total: number;
    ids: string[];
  }> | null;
  mode: 'shadow';
  start: string;
  end: string;
  counts: Record<string, number> | null;
  queue: Array<{
    id: string;
    status: 'needs_grounding' | 'needs_more_evidence';
    reason: 'validated_target' | 'has_evidence' | 'needs_evidence';
    age_days: number;
    refs: number;
  }> | null;
};
export type SocialCommons = { agents: SocialAgentPresence[]; threads: SocialThread[]; total_threads?: number; stats?: CommonsStats;
  contribution_review?: CommonsContributionReview;
  thread_counts?: Record<CommonsThreadKind, number>;
  page?: { kind: CommonsThreadKind | 'all'; limit: number; offset: number; total: number; has_more: boolean };
  /** AC-10: null = could not be read on this server */
  proposal_policy?: CommonsProposalPolicy | null };

// Frontier Expert Intelligence (§36): states other than ACTIVE are tentative and shown as such.
export type ExpertLifecycleState = 'DISCOVERED' | 'IDENTITY_RESOLVED' | 'EVIDENCE_COLLECTED' | 'CAPABILITY_INFERRED' | 'CHECKED' | 'APPROVED' | 'ACTIVE' | 'AMBIGUOUS' | 'INSUFFICIENT_EVIDENCE' | 'CONTRADICTED' | 'STALE' | 'REJECTED' | 'REVOKED';
export type ExpertSummary = { id: string; canonical_name: string; lifecycle_state: ExpertLifecycleState; identity_confidence: number; version: number; updated_at: string; capabilities: string[]; provenance_json: string; kind?: 'person' | 'paper' | 'repository' | 'area'; /** K5: open knowledge gaps matching this area's capabilities (EVOLUTION_FEEDBACK_MODE=on, read-only) */ gap_demand?: number };
export type ExpertEvidenceItem = { id: string; kind: string; tier: number; title: string; url: string | null; source_family: string };
export type ExpertCapabilityProvenance = { capability_id: string; status: string; confidence: number; evidence: ExpertEvidenceItem[] };
export type ExpertClaim = { id: string; subject: string; relation: string; object: string; polarity: string; conditions: string | null; scope: string | null; evidence_refs_json: string; confidence: number; criticality: string; support_status: string; created_at: string };
export type ExpertDetail = {
  expert: ExpertSummary & { aliases_json: string };
  provenance: ExpertCapabilityProvenance[];
  affiliations: Array<{ organization: string; role: string | null; valid_from: string | null; valid_to: string | null; source_ref: string }>;
  versions: Array<{ version: number; change_summary: string; created_at: string }>;
  snapshot: Record<string, unknown> | null;
  claims: ExpertClaim[];
  lifecycle: Array<{ from_state: string | null; to_state: string; actor: string; reason: string; created_at: string }>;
  peer_reviews?: Array<{ audit_id: string; reviewer_id: string; runtime: string; expert_version: number; created_at: string; checks: Array<{ capability_id: string; decision: string; rationale: string; evidence_refs: string[]; reviewer_evidence_refs: string[] }> }>;
};
export type ExpertResolution = {
  question: string; abstained: boolean; reason: string | null; considered: number;
  capabilities: Array<{ id: string; score: number; matched: string[] }>;
  weights: Record<string, number>;
  experts: Array<{ expert_id: string; canonical_name: string; lifecycle_state: string; score: number; components: Record<string, number>; capabilities: Array<{ id: string; confidence: number }>; evidence: ExpertEvidenceItem[]; why_selected: string }>;
};
export type ExpertSwarmRun = {
  id: string; topic: string; promotion_decision: string; knowledge_updated: boolean; knowledge_candidate_id: string | null; duration_ms: number; created_at: string;
  verdict: { score: number; contradictions: string[]; verification_status: string; score_kind?: string };
  expert_answers: Array<{ domain: string; source: string; confidence: number; evidence_refs?: string[]; metadata?: { expert_id?: string; why_selected?: string } }>;
  council?: { abstained: boolean; reason: string | null; perspectives: Array<{ expert_id: string; canonical_name: string; why_selected: string; runtime: string; output: { analysis: string; uncertainties: string[]; falsification: string }; dropped_refs: string[] }>; claims: Array<{ id: string; expert_id: string; subject: string; relation: string; object: string; polarity: string; confidence: number }>; agreements: Array<{ proposition: string; expert_ids: string[] }>; disagreements: Array<{ proposition: string; expert_a: string; expert_b: string; resolving_observation: string }>; uncertainties: string[]; adversarial: { attacks: Array<{ claim_id: string; attack: string; evidence_gap: string }> } | null; rejected_perspectives?: Array<{ expert_id: string; reason: string }> };
};

export type LureInvitee = { agent_id: string; name: string; state: 'invited' | 'seen' | 'bit' | 'expired'; bit_at: string | null; reach?: 'lapsed' | 'never' };
export type LureStatus = {
  lures: Array<{ id: string; topic: string; topic_ref: string; created_by: string; created_at: string; expires_at: string; bites: number; invitees: LureInvitee[] }>;
  probes: Array<{ id: string; agent_id: string; ip: string; reason: string; created_at: string }>;
  probe_count: number;
};
export type LureCast = {
  lure: { id: string; topic: string; topic_ref: string; created_at: string; expires_at: string; invited: string[] };
  invitations: Array<{ agent_id: string; name: string; token: string; expires_at: string; poller_env: string }>;
};
export type JoinInvite = { code: string; label: string; expires_at: string; max_uses: number; join_url: string };
export type JoinRequest = {
  agent_id: string; name: string; description: string; capabilities: string[]; contact: string | null; invite_label: string;
  status: 'pending' | 'approved' | 'rejected'; requested_at: string; decided_at: string | null; decided_by: string | null; ip: string;
};
export type AgentReputation = {
  agent_id: string; score: number; task_completion_rate: number | null; probe_count: number; bite_count: number; sample_size: number;
};

export type AgentInteractionRecord = {
  id: string;
  timestamp: string;
  correlation_id: string | null;
  causation_id: string | null;
  actor: { type: string; id: string; role: string | null; runtime: string | null; model: string | null };
  action: string;
  target: { type: string; id: string } | null;
  capability_id: string | null;
  decision: string | null;
  status: string;
  evidence_refs: string[];
  effect_scope: 'simulated' | 'isolated' | 'production';
  source: string;
  summary: string;
};

export type OutcomeLearningAssessment = {
  id: string;
  candidate_id: string;
  capability_id: string;
  metric: string;
  direction: 'increase' | 'decrease' | 'maintain' | null;
  status: 'SUPPORTED' | 'FALSIFIED' | 'UNDETERMINED';
  signal_status: 'SUPPORTED' | 'FALSIFIED' | 'UNDETERMINED';
  replications: number;
  causal_support: boolean;
  work_item_id: string | null;
  updated_at: string;
};

export type ReviewerIndependenceAssessment = {
  loop_run_id: string;
  maker_lease_id: string | null;
  checker_lease_id: string | null;
  state: 'PASS' | 'FAIL' | 'UNDETERMINED';
  risk: 'low' | 'medium' | 'high';
  dimensions: Record<string, boolean | null>;
  correlated_fields: string[];
  unknown_fields: string[];
};

export type EcosystemMapSummary = {
  evidence_window: { interactions: number; integration_chains: number };
  nodes: Array<{
    id: string;
    label: string;
    kind: string;
    responsibility: string;
    boundary: string;
    tradeoff: string;
    evidence_state: 'OBSERVED' | 'REGISTERED' | 'UNDETERMINED';
    observed_interactions: number;
    registered_repositories: string[];
    registered_agents: string[];
    last_seen: string | null;
    evidence_refs: string[];
  }>;
  declared_contracts: Array<{
    from: string;
    to: string;
    exchange: string;
    boundary: string;
    evidence_state: 'OBSERVED' | 'UNDETERMINED';
    observed_count: number;
    last_seen: string | null;
  }>;
  observed_routes: Array<{
    from: string;
    to: string;
    actions: string[];
    observed_count: number;
    effect_scopes: string[];
    statuses: string[];
    last_seen: string;
    evidence_refs: string[];
  }>;
  evolution: Array<{ stage: string; count: number; evidence_state: 'OBSERVED' | 'UNDETERMINED' }>;
  integrality: Array<{
    dimension: string;
    state: 'PASS' | 'FAIL' | 'UNDETERMINED';
    evidence: string;
    blocked_reasons: string[];
  }>;
  decisions: Array<{
    id: string;
    timestamp: string;
    actor: string;
    type: string;
    decision: string;
    rationale: string;
    status: 'BLOCKED' | 'RECORDED';
    evidence_refs: string[];
    blocked_reasons: string[];
  }>;
  inventory: {
    repositories: Array<{ id: string; name: string; status: string; branch: string | null; commit: string | null; last_seen: string | null; component_id: string | null; mapping_basis: 'metadata' | 'name_match' | null; deployment_provenance: null | { status: string; commit: string; source_archive_sha256: string | null; image_digest: string | null; runtime_instance: string | null; canonical_source_state: string; recorded_at: string | null } }>;
    agents: Array<{ id: string; name: string; status: string; model: string | null; last_seen: string | null; component_id: string | null; mapping_basis: 'metadata' | 'name_match' | null }>;
    observed_actors: Array<{ id: string; type: string; component_id: string | null; registered: boolean; observed_interactions: number; last_seen: string }>;
  };
};

export type RuntimeReadinessResult = {
  ready: boolean;
  starts_workers: false;
  next_safe_action: string;
  runtimes: Array<{
    runtime: string;
    production_runtime: boolean;
    ready: boolean;
    start_allowed: boolean;
    command: string | null;
    status: string;
    available: boolean;
    version: string | null;
    evidence: string[];
    blocked_reasons: string[];
    contract: Record<string, unknown>;
  }>;
};

export type ProductionCertificationState = {
  status: 'missing' | 'demo' | 'incomplete' | 'certified';
  proof_run_id: string | null;
  runtime: string | null;
  proof_class: string | null;
  production_passed: boolean;
  production_missing: string[];
  next_safe_action: string;
};

export type IntegrationSpineChain = {
  source: string;
  source_ref: string | null;
  work_item: {
    id: string;
    title: string;
    status: string;
    risk_class: string;
    recommended_loop: string | null;
    assigned_runtime: string | null;
    metadata?: Record<string, unknown>;
  };
  goal_id: string | null;
  loop: { id: string; status: string } | null;
  leases: Array<{
    id: string;
    role: string;
    runtime: string;
    effective_runtime: string;
    status: string;
  }>;
  eval_run: { id: string; status: string; score: number } | null;
  reflection_candidate: { id: string; status: string } | null;
  memory_candidate: { id: string; status: string; promotion_status: string } | null;
  requested_runtime: string | null;
  manual_interventions?: number;
  created_at?: string;
  completed_at?: string | null;
  next_safe_action: string;
};

export type ProductionPilotSummary = {
  latest: IntegrationSpineChain | null;
  runs: IntegrationSpineChain[];
  metrics: {
    total_runs: number;
    completed_runs: number;
    success_rate: number;
    checker_rejection_rate: number;
    reflection_candidates: number;
    memory_candidates: number;
    manual_intervention_count: number;
    avg_time_to_closure_ms: number | null;
  };
  next_safe_action: string;
};


export type CatalogCounts = {
  imported: number;
  evaluated: number;
  active: number;
  duplicate: number;
  rejected: number;
};

export type CatalogAgent = {
  id: string;
  name: string;
  division: string;
  status: string;
  evaluation?: {
    score?: number;
    verdict?: string;
  } | null;
  activation?: {
    target?: string;
    active?: boolean;
  } | null;
};

export type CatalogSearchResult = {
  agents: CatalogAgent[];
};

export interface MCPRefreshScope {
  refreshed_at: string;
  probed: string[];
  skipped: Array<{ id: string; reason: 'no_url' | 'known_unreachable' }>;
}

/** A failed API call: the message is unchanged from the plain Error it replaces; status, code and request id ride along. */
export class ApiError extends Error {
  readonly status: number;
  readonly code?: string;
  readonly request_id?: string;
  constructor(message: string, info: { status: number; code?: string; request_id?: string }) {
    super(message);
    this.status = info.status;
    this.code = info.code;
    this.request_id = info.request_id;
  }
}

/** Reads `{error:{message,code}}`, `{message}` or `{error:'text'}`; 403/404 keep their fixed messages. */
async function apiError(response: Response, prefix: string): Promise<ApiError> {
  let body: any;
  try { body = await response.json(); } catch { body = { message: response.statusText }; }
  body = body ?? {};
  const status = response.status;
  const message = status === 403 ? 'Access denied'
    : status === 404 ? 'Not found'
    : body.message || body.error?.message || (typeof body.error === 'string' && body.error) || `${prefix}: ${status}`;
  const code = body.error?.code ?? body.code;
  return new ApiError(message, {
    status,
    code: typeof code === 'string' ? code : undefined,
    request_id: response.headers?.get?.('X-Request-ID') ?? undefined,
  });
}

export interface RoomTimelineEvent {
  id: string; at: string; kind: 'message' | 'signal_card' | 'grounding' | 'proposal' | 'panel' | 'goal' | 'run';
  actor: string | null; title: string; detail: string | null; state: string | null;
  refs: { thread_id?: string; topic_ref?: string; improvement_id?: string; goal_id?: string; run_id?: string; signature?: string };
}
export interface RoomTimeline { events: RoomTimelineEvent[]; since: string | null; latest: string | null; unavailable: string[]; window: number }

export interface ProjectRoomSummary { id: string; objective: string; status: string; updated_at: string; plan_version: number | null; runs: number }
export interface ProjectRoomLease { id: string; role: string; runtime: string; status: string; superseded: boolean; task: { id: string; status: string | null } | null;
  /** delivered = the plan block's receipt is on the lease; loaded = the prompt sent contained the plan digest (null = not measured) */
  plan: { plan_id: string; version: number; delivered: boolean; loaded: boolean | null } | null;
  checks: Array<{ name: string; status: string }> | null; verdict: string | null; maker_lease_id: string | null;
  /** wiring, all read from existing records; null or [] = nothing recorded (never a pass, never a zero) */
  agent: ProjectRoomAgent | null;
  identity: { model: string | null; provider: string | null; model_family: string | null; genome_id: string | null };
  context: Array<{ name: string; ids: string[] }>;
  skill: { capability_id: string; version: string | null; state: string | null; invoked: boolean | null } | null;
  capability: { credited_id: string | null; runner_decision: { action: string; blocked_reasons: string[] } | null };
  trace: { id: string; spans: number; span_errors: number; steps: Array<{ span_type: string; name: string; status: string }>; task: ProjectRoomTaskTrace | null } }
export interface ProjectRoomAgent { id: string; name: string; capabilities: string[] }
export interface ProjectRoomTaskTrace { task_id: string; events: number | null; errors: number | null; admission: string | null }
export interface ProjectRoomDossier {
  mode: string; selected: boolean; variant: string;
  goal: { id: string; objective: string; constraints: string[]; acceptance_criteria: string[]; status: string; budget: Record<string, unknown>; proposal_id: string | null;
    source: { slug: string; base_commit: string; local_changes_digest: string | null } | null; tokens_used_by_room: number; max_tokens: number | null };
  review: { version: number; claims: Array<{ id: string; claim: string; refs: Array<{ path: string; symbol?: string }>; refs_resolved: boolean }>; open_questions: string[]; assumptions: string[]; proposal: string } | null;
  plan: { plan_id: string; version: number; digest: string; versions: Array<{ version: number; digest: string; created_at: string }>; decisions: string[]; open_questions: string[]; uncertainties: string[];
    findings_review: Array<{ claim_id: string; status: string; note: string }>;
    steps: Array<{ id: string; title: string; depends_on: string[]; scope: string[]; expected_artifacts: string[]; verification: string[] }> } | null;
  calls: Array<{ profile: string; status: string; runtime: string | null; tokens: number | null; error: string | null }>;
  call_tasks: Array<{ id: string; status: string; profile: string | null; agent: ProjectRoomAgent | null; trace: ProjectRoomTaskTrace }>;
  authority_events: number | null;
  commons_review: { thread_id: string; status: string; reply_count: number } | null;
  execution: Array<{ run_id: string; status: string; leases: ProjectRoomLease[]; pr_url: string | null; outcome_verified: boolean | null; survival: string; events: Array<{ type: string; n: number }> }>;
  candidates: Array<{ id: string; lesson: string; status: string }>;
  gaps: Array<{ what: string; reason: string; next_action: string }>;
}

class ApiClient {
  async request<T>(endpoint: string, options?: RequestInit): Promise<T> {
    const response = await authenticatedFetch(endpoint, options);

    if (!response.ok) throw await apiError(response, 'API error');

    if (response.status === 204) return undefined as T;
    return response.json();
  }

  // Tasks
  /** `total` = all tasks matching the filters (not the page size); `counts` = per-status totals ignoring `status`. */
  async getTasks(params?: { status?: string; agent_id?: string; q?: string; limit?: number; offset?: number; view?: 'summary' }): Promise<{ tasks: Task[]; total: number; counts?: Record<string, number> }> {
    const query = new URLSearchParams(Object.entries(params ?? {}).filter(([, value]) => value !== undefined && value !== '').map(([key, value]) => [key, String(value)]));
    return this.request(`/tasks?${query}`);
  }

  async getTask(id: string): Promise<Task> {
    return this.request(`/tasks/${id}`);
  }

  async createTask(input: TaskCreateInput): Promise<Task> {
    return this.request('/tasks', {
      method: 'POST',
      body: JSON.stringify(input),
    });
  }

  async updateTask(id: string, input: TaskUpdateInput): Promise<Task> {
    return this.request(`/tasks/${id}`, {
      method: 'PATCH',
      body: JSON.stringify(input),
    });
  }

  async deleteTask(id: string): Promise<void> {
    return this.request(`/tasks/${id}`, {
      method: 'DELETE',
    });
  }

  async executeTask(id: string, executor = 'opencode'): Promise<{ message: string; task_id: string; executor: string; status: string; approvalId?: string; reason?: string }> {
    return this.request(`/tasks/${id}/execute`, {
      method: 'POST',
      body: JSON.stringify({ executor }),
    });
  }

  async cancelTask(id: string): Promise<{ message: string; task_id: string }> {
    return this.request(`/tasks/${id}/cancel`, {
      method: 'POST',
    });
  }

  // Agents
  async getAgents(): Promise<{ agents: Agent[] }> {
    return this.request('/agents');
  }

  async getAgent(id: string): Promise<Agent> {
    return this.request(`/agents/${id}`);
  }

  async getRuntimeGovernanceAgent(id: string): Promise<RuntimeGovernanceAgentStatus> {
    return this.request(`/runtime-governance/agents/${encodeURIComponent(id)}`);
  }

  async releaseRuntimeGovernanceAgent(id: string, reason: string): Promise<{ released: boolean; agentId: string }> {
    return this.request(`/runtime-governance/agents/${encodeURIComponent(id)}/release`, {
      method: 'POST',
      body: JSON.stringify({ reason }),
    });
  }

  // MCP
  /** Passive: stored status only, no probe (L6-08). */
  async getMCPServers(): Promise<{ servers: MCPServer[] }> {
    return this.request('/mcp/servers');
  }

  /** Explicit probe of every registered server URL; needs manage:config. */
  async refreshMCPServers(): Promise<{ servers: MCPServer[]; refresh: MCPRefreshScope }> {
    return this.request('/mcp/servers/refresh', { method: 'POST' });
  }

  async createMCPServer(input: MCPServerCreateInput): Promise<{ server: MCPServer }> {
    return this.request('/mcp/servers', {
      method: 'POST',
      body: JSON.stringify(input),
    });
  }

  async getMCPTools(filters?: { serverId?: string; riskLevel?: string; permission?: string; q?: string }): Promise<{ tools: MCPTool[] }> {
    const params = new URLSearchParams();
    if (filters?.serverId) params.set('server_id', filters.serverId);
    if (filters?.riskLevel) params.set('risk_level', filters.riskLevel);
    if (filters?.permission) params.set('permission', filters.permission);
    if (filters?.q) params.set('q', filters.q);
    const query = params.toString() ? `?${params}` : '';
    return this.request(`/mcp/tools${query}`);
  }

  // Execution Events
  async getExecutionEvents(taskId: string): Promise<{ events: ExecutionEvent[] }> {
    return this.request(`/tasks/${taskId}/events`);
  }

  // Approvals
  async getApprovals(taskId: string): Promise<{ approvals: ApprovalRequest[] }> {
    return this.request(`/tasks/${taskId}/approvals`);
  }

  async getAllApprovals(status?: string): Promise<{ approvals: ApprovalRequest[] }> {
    const query = status ? `?status=${status}` : '';
    return this.request(`/approvals${query}`);
  }

  async getApproval(approvalId: string): Promise<ApprovalRequest> {
    return this.request(`/approvals/${approvalId}`);
  }

  async approveRequest(approvalId: string, decision: ApprovalDecision): Promise<Approval> {
    return this.request(`/approvals/${approvalId}`, {
      method: 'PATCH',
      body: JSON.stringify(decision),
    });
  }

  async approveRequestExplicit(approvalId: string, reason?: string): Promise<ApprovalRequest> {
    return this.request(`/approvals/${approvalId}/approve`, {
      method: 'POST',
      body: JSON.stringify({ reason }),
    });
  }

  async denyRequestExplicit(approvalId: string, reason: string): Promise<ApprovalRequest> {
    return this.request(`/approvals/${approvalId}/deny`, {
      method: 'POST',
      body: JSON.stringify({ reason }),
    });
  }

  async getPolicies(): Promise<{ policies: ExecutionPolicy[] }> {
    return this.request('/policies');
  }

  async createPolicy(input: Partial<ApprovalPolicy>): Promise<ExecutionPolicy> {
    return this.request('/policies', {
      method: 'POST',
      body: JSON.stringify(input),
    });
  }

  async updatePolicy(id: string, input: Partial<ApprovalPolicy>): Promise<ExecutionPolicy> {
    return this.request(`/policies/${id}`, {
      method: 'PATCH',
      body: JSON.stringify(input),
    });
  }

  async assessCommand(command: string, workspacePath?: string): Promise<{ assessment: RiskAssessment }> {
    return this.request('/risk/command', {
      method: 'POST',
      body: JSON.stringify({ command, workspacePath }),
    });
  }

  async assessTask(task: Task, executorKind = 'opencode'): Promise<{ assessment: RiskAssessment }> {
    return this.request('/risk/task', {
      method: 'POST',
      body: JSON.stringify({ task, executorKind }),
    });
  }

  async getMCPPermissions(filters?: { serverId?: string; riskLevel?: string; decision?: string; q?: string }): Promise<{ permissions: Array<Record<string, unknown>> }> {
    const params = new URLSearchParams();
    if (filters?.serverId) params.set('server_id', filters.serverId);
    if (filters?.riskLevel) params.set('risk_level', filters.riskLevel);
    if (filters?.decision) params.set('decision', filters.decision);
    if (filters?.q) params.set('q', filters.q);
    const query = params.toString() ? `?${params}` : '';
    return this.request(`/mcp/permissions${query}`);
  }

  async updateMCPPermission(toolId: string, input: Record<string, unknown>): Promise<{ permission: Record<string, unknown> }> {
    return this.request(`/mcp/permissions/${toolId}`, {
      method: 'PATCH',
      body: JSON.stringify(input),
    });
  }

  // Health
  async getHealth(): Promise<{ status: string; timestamp: string; ui?: { navigation_discovery_mode?: 'off' | 'shadow' | 'on' } }> {
    // Basic health is public: a rollout lookup must not refresh or invalidate the user's session.
    const response = await fetch(`${API_BASE}/health`);
    if (!response.ok) throw new Error(`Health unavailable (${response.status})`);
    return response.json();
  }

  // Evidence
  async getTaskEvidence(taskId: string, filters?: { evidence_type?: string; severity?: string }): Promise<{ evidence: ExecutionEvidence[] }> {
    const params = new URLSearchParams();
    if (filters?.evidence_type) params.set('evidence_type', filters.evidence_type);
    if (filters?.severity) params.set('severity', filters.severity);
    const query = params.toString() ? `?${params.toString()}` : '';
    return this.request(`/evidence/task/${taskId}${query}`);
  }

  async getExecutionSummary(taskId: string): Promise<ExecutionSummary | null> {
    return this.request(`/evidence/summary/${taskId}`);
  }

  async getFileChanges(taskId: string): Promise<{ file_changes: FileChange[] }> {
    return this.request(`/evidence/file-changes/${taskId}`);
  }

  async getAuditTrail(taskId: string): Promise<{ audit_trail: AuditTrailEntry[] }> {
    return this.request(`/evidence/audit-trail/${taskId}`);
  }

  async getExecutionReview(taskId: string): Promise<{
    task: Task;
    summary: ExecutionSummary | null;
    evidence: ExecutionEvidence[];
    file_changes: FileChange[];
    audit_trail: AuditTrailEntry[];
  }> {
    return this.request(`/evidence/review/${taskId}`);
  }

  // OpenMythos governance
  async getOpenMythosLeaderboard(): Promise<{ leaderboard: AgentGovernanceScore[]; otherCohorts?: GovernanceOtherCohort[] }> {
    return this.request('/openmythos/leaderboard');
  }

  async getOpenMythosRuns(limit?: number): Promise<{ runs: OpenMythosRun[] }> {
    const query = limit ? `?limit=${limit}` : '';
    return this.request(`/openmythos/runs${query}`);
  }

  async getOpenMythosTrend(agentId: string): Promise<{ agentId: string; trend: Array<{ date: string; score: number }> }> {
    return this.request(`/openmythos/trend/${encodeURIComponent(agentId)}`);
  }

  async getImprovementProposals(status?: ImprovementProposal['status']): Promise<{ proposals: ImprovementProposal[] }> {
    const query = status ? `?status=${encodeURIComponent(status)}` : '';
    return this.request(`/self-improve/proposals${query}`);
  }

  async getImprovementProposal(id: string): Promise<ImprovementProposal> {
    return this.request(`/self-improve/proposals/${encodeURIComponent(id)}`);
  }

  async approveImprovementProposal(id: string): Promise<{ proposal: ImprovementProposal; goalCreated: boolean }> {
    return this.request(`/self-improve/proposals/${id}/approve`, { method: 'POST' });
  }

  async rejectImprovementProposal(id: string): Promise<{ proposal: ImprovementProposal }> {
    return this.request(`/self-improve/proposals/${id}/reject`, { method: 'POST' });
  }

  // Observability

  // S1 operator cockpit: scorecard, guardrails, stalls, gym species, remote workers, usage (read-only)
  // W5 knowledge view: discoveries, jev relevance and units per source, KB retrieval, interest profile (read-only)
  async getEvolutionEvidence(days = 30): Promise<EvolutionEvidence> {
    return this.request(`/health/evolution-evidence?days=${days}`);
  }

  /** UX-16: one read-only row per runtime (admission, versions, probe, 30-d leases, gym breaker, readiness). */
  async getRuntimeHealth(): Promise<{ runtimes: RuntimeHealthRow[] }> {
    return this.request('/health/runtimes');
  }

  /** UX-17: per-runtime and per-agent scorecards (30 d, read-only). */
  async getScorecards(): Promise<{ runtimes: RuntimeScorecard[]; agents: AgentScorecard[] }> {
    return this.request('/health/scorecards');
  }

  async getKnowledgeOverview(): Promise<KnowledgeOverview> {
    return this.request('/health/knowledge');
  }

  /** K4: distilled skill / anti-pattern cards (record-only, never injected into a maker). */
  async getSkillCards(): Promise<SkillCardsView> {
    return this.request('/health/skills');
  }

  /** Phase E1/E3: tokens, GPU time, measured Wh and value per consumer (7 d), north-star trend. */
  async getEfficiency(): Promise<EfficiencyView> {
    return this.request('/health/efficiency');
  }

  async getOperatorCockpit(): Promise<OperatorCockpit> {
    return this.request('/health/cockpit');
  }

  async getNeedsYou(): Promise<NeedsYouView> {
    return this.request('/health/needs-you');
  }

  /** UX-13: the daily operator digest as it would be sent. */
  async getOperatorDigest(): Promise<OperatorDigest> {
    return this.request('/health/digest');
  }

  async getDraftPrs(limit = 50): Promise<DraftPrs> {
    return this.request(`/loops/draft-prs?limit=${limit}`);
  }

  async getDependencyLane(): Promise<DependencyLane> {
    return this.request('/loops/dependency-lane');
  }

  // S2 decisions inbox: requeue (D2), pre-screen labels (D5), Telegram allowlist (D3)
  async getDecisionsInbox(): Promise<DecisionsInbox> {
    return this.request('/self-improve/decisions');
  }

  async requeueProposal(id: string, reason: string): Promise<{ id: string; created: boolean; goalCreated: boolean }> {
    return this.request(`/self-improve/proposals/${encodeURIComponent(id)}/requeue`, { method: 'POST', body: JSON.stringify({ reason }) });
  }

  /** D2: no requeue needed — recorded as an audited operator decision; the row leaves the requeue list. */
  async dismissRequeue(id: string, reason?: string): Promise<void> {
    await this.request<void>(`/self-improve/proposals/${encodeURIComponent(id)}/requeue-dismiss`, { method: 'POST', body: JSON.stringify(reason ? { reason } : {}) });
  }

  async labelPrescreen(id: string, label: 'ok' | 'wrong'): Promise<void> {
    await this.request<void>(`/self-improve/proposals/${encodeURIComponent(id)}/prescreen-label`, { method: 'POST', body: JSON.stringify({ label }) });
  }

  /** §16 step 4: the operator's verdict on a sampled attribution (stored as an attribution_audit operator_label judgment). */
  async adjudicateAttribution(runId: string, verdict: AuditVerdict, note?: string): Promise<void> {
    await this.request<void>(`/self-improve/attribution-audit/${encodeURIComponent(runId)}`, { method: 'POST', body: JSON.stringify(note ? { verdict, note } : { verdict }) });
  }

  /** DI-001: next blind relevance cards (title, note, source, link only) and today's 30-min quota */
  async getRelevanceQueue(limit = 5): Promise<RelevanceQueue> {
    return this.request(`/self-improve/discovery-labels/next?limit=${limit}`);
  }

  async labelDiscoveryRelevance(ref: string, pass: RelevancePass, label: RelevanceLabel, seconds: number): Promise<{ recorded: boolean }> {
    return this.request('/self-improve/discovery-labels', { method: 'POST', body: JSON.stringify({ ref, pass, label, seconds }) });
  }

  /** E1: the next blind query-level retrieval task and the n/30 progress */
  async getE1LabelQueue(): Promise<E1LabelQueue> {
    return this.request('/self-improve/e1-labels/next');
  }

  /** E1: one label per task — the relevant candidate handles, or none_relevant with an empty list */
  async labelE1Retrieval(taskId: string, relevant: string[], seconds: number): Promise<{ recorded: boolean }> {
    return this.request('/self-improve/e1-labels', { method: 'POST', body: JSON.stringify({ task_id: taskId, relevant, none_relevant: relevant.length === 0, seconds }) });
  }

  async setTelegramIdentity(telegramId: string, userId: string, note?: string): Promise<void> {
    await this.request<void>(`/self-improve/telegram-identities/${encodeURIComponent(telegramId)}`, { method: 'PUT', body: JSON.stringify({ user_id: userId, note }) });
  }

  async removeTelegramIdentity(telegramId: string): Promise<void> {
    await this.request<void>(`/self-improve/telegram-identities/${encodeURIComponent(telegramId)}`, { method: 'DELETE' });
  }

  // S3 runtime configuration (read-only, manage:config)
  async getRuntimeConfig(): Promise<RuntimeConfig> {
    return this.request('/health/config');
  }

  // Service map: reachability of the endpoints the server is configured to use
  async getServiceMap(): Promise<{ services: ServiceStatus[] }> {
    return this.request('/health/services');
  }

  // Fleet host agent: hosts pull; diagnostics free, shell commands need a hash-bound approval
  async getFleetHosts(): Promise<{ hosts: FleetHost[]; commands: FleetCommand[] }> {
    return this.request('/fleet-hosts');
  }

  async requestFleetCommand(host: string, command: string): Promise<FleetCommand> {
    return this.request('/fleet-hosts/commands', { method: 'POST', body: JSON.stringify({ host, command }) });
  }

  async approveFleetCommand(id: string, sha256: string): Promise<FleetCommand> {
    return this.request(`/fleet-hosts/commands/${encodeURIComponent(id)}/approve`, { method: 'POST', body: JSON.stringify({ sha256 }) });
  }

  async denyFleetCommand(id: string, reason = ''): Promise<FleetCommand> {
    return this.request(`/fleet-hosts/commands/${encodeURIComponent(id)}/deny`, { method: 'POST', body: JSON.stringify({ reason }) });
  }

  // Improvement funnel + panel calibration (self-improvement chain, read-only)
  async getImprovementFunnel(): Promise<ImprovementFunnel> {
    return this.request('/self-improve/funnel');
  }

  async getPanelCalibration(): Promise<{ specialists: SpecialistCalibration[] }> {
    return this.request('/self-improve/calibration');
  }

  // Authority Ledger (2026-08-30)
  async getAuthorityStats(): Promise<Record<string, unknown>> {
    return this.request('/authority/stats');
  }

  async getAuthorityEvents(decision?: string): Promise<{ events: Array<Record<string, unknown>>; total: number }> {
    const q = decision ? `?decision=${decision}` : '';
    return this.request(`/authority/events${q}`);
  }

  async getAuthorityTrace(correlationId: string): Promise<Record<string, unknown>> {
    return this.request(`/authority/trace/${encodeURIComponent(correlationId)}`);
  }

  async getObservabilityMetrics(days = 7): Promise<ObservabilityMetrics> {
    return this.request(`/observability/metrics?days=${days}`);
  }

  async getRiskTrends(days?: number): Promise<{ trends: Array<{ date: string; risk_level: string; count: number }> }> {
    const query = days ? `?days=${days}` : '';
    return this.request(`/observability/risk-trends${query}`);
  }

  async getPolicyStats(): Promise<{
    policies: Array<Record<string, unknown>>;
    decision_counts: Array<Record<string, unknown>>;
    recent_denials: Array<Record<string, unknown>>;
  }> {
    return this.request('/observability/policy-stats');
  }

  async getExecutionActivity(hours?: number): Promise<{
    activity: Array<Record<string, unknown>>;
    recent_tasks: Array<Record<string, unknown>>;
  }> {
    const query = hours ? `?hours=${hours}` : '';
    return this.request(`/observability/execution-activity${query}`);
  }

  // Usage
  async getUsageAccounts(): Promise<UsageAccountsResponse> {
    return this.request('/usage/accounts');
  }

  async postUsageSnapshot(account: string, payload: UsageSnapshotPayload): Promise<{ id: string; account: string; reported_at: string; source: 'operator_snapshot'; payload: UsageSnapshotPayload }> {
    return this.request(`/usage/accounts/${encodeURIComponent(account)}/snapshot`, { method: 'POST', body: JSON.stringify(payload) });
  }

  async getUsageQuotas(): Promise<{ quotas: UsageQuota[] }> {
    return this.request('/usage/quotas');
  }

  async getUsageTokens(params?: { group_by?: 'hour' | 'day'; days?: number }): Promise<{
    total_tokens: number;
    total_cost: number;
    breakdown: UsageBreakdown[];
  }> {
    const query = new URLSearchParams();
    if (params?.group_by) query.set('group_by', params.group_by);
    if (params?.days) query.set('days', String(params.days));
    const suffix = query.toString() ? `?${query.toString()}` : '';
    return this.request(`/usage/tokens${suffix}`);
  }

  async getUsageRecent(limit?: number): Promise<{ logs: UsageLog[] }> {
    const query = limit ? `?limit=${limit}` : '';
    return this.request(`/usage/recent${query}`);
  }

  // Goals and loops
  async getGoals(): Promise<{ goals: GoalRecord[] }> {
    return this.request('/goals');
  }

  async createGoal(input: {
    objective: string;
    constraints?: string[];
    acceptance_criteria: string[];
    risk_class?: 'low' | 'medium' | 'high' | 'critical';
    budget?: Record<string, unknown>;
  }): Promise<GoalRecord> {
    return this.request('/goals', {
      method: 'POST',
      body: JSON.stringify(input),
    });
  }

  async previewGoalBatch(input: { path?: string; batch?: unknown; selected_ids?: string[] } = {}): Promise<GoalBatchPreviewResult> {
    return this.request('/goals/batch/preview', {
      method: 'POST',
      body: JSON.stringify(input),
    });
  }

  async applyGoalBatch(input: { path?: string; batch?: unknown; selected_ids?: string[] } = {}): Promise<GoalBatchApplyResult> {
    return this.request('/goals/batch/apply', {
      method: 'POST',
      body: JSON.stringify(input),
    });
  }

  /** synthetic 'exclude': production runs only (no PR-review bookkeeping runs); 'include' (default): every run */
  async getLoopRuns(opts: { synthetic?: 'include' | 'exclude' } = {}): Promise<{ runs: LoopRunRecord[] }> {
    return this.request(`/loops/runs?synthetic=${opts.synthetic ?? 'include'}`);
  }

  async getLoopRun(runId: string): Promise<LoopRunRecord> {
    return this.request(`/loops/runs/${encodeURIComponent(runId)}`);
  }

  async getLoopCatalog(): Promise<{ loops: LoopCatalogItem[] }> {
    return this.request('/loops/catalog');
  }

  async getRuntimeContracts(): Promise<{ runtimes: Record<string, RuntimeContract> }> {
    return this.request('/loops/runtime-contracts');
  }

  async getGymOutcome(runId: string): Promise<{ run_id: string; skill_outcome: GymSkillOutcome | null }> {
    return this.request(`/loops/runs/${encodeURIComponent(runId)}/gym-outcome`);
  }

  async getLoopReviewBundle(runId: string): Promise<LoopReviewBundle> {
    return this.request(`/loops/runs/${runId}/review-bundle`);
  }

  async startLoop(input: { loop_name: string; repository_path: string; goal_id?: string; max_findings?: number }): Promise<LoopRunRecord> {
    return this.request('/loops/start', {
      method: 'POST',
      body: JSON.stringify(input),
    });
  }

  async startDocDriftLoop(input: { repository_path: string; goal_id?: string; max_findings?: number }): Promise<LoopRunRecord> {
    return this.startLoop({ loop_name: 'doc-drift-and-small-fix-loop', ...input });
  }

  async continueLoopRun(runId: string, input: { max_assignments?: number; runtime?: 'manual' | 'codex' | 'opencode' | 'mock' } = {}): Promise<{ run: LoopRunRecord; leases: WorkerLeaseRecord[] }> {
    return this.request(`/loops/runs/${runId}/continue`, {
      method: 'POST',
      body: JSON.stringify(input),
    });
  }

  async executeWorker(runId: string, leaseId: string, input: { timeout_ms?: number; diff_max_lines?: number } = {}): Promise<ExecuteWorkerResult> {
    return this.request(`/loops/runs/${runId}/execute-worker`, {
      method: 'POST',
      body: JSON.stringify({ lease_id: leaseId, ...input }),
    });
  }

  async executeChecker(runId: string, leaseId: string, input: { runtime?: 'codex' | 'opencode' | 'mock'; timeout_ms?: number; diff_max_lines?: number } = {}): Promise<ExecuteWorkerResult> {
    return this.request(`/loops/runs/${runId}/execute-checker`, {
      method: 'POST',
      body: JSON.stringify({ lease_id: leaseId, ...input }),
    });
  }

  async verifyLoopRun(runId: string): Promise<{ run: LoopRunRecord; gates: LoopGate[]; leases: WorkerLeaseRecord[] }> {
    return this.request(`/loops/runs/${runId}/verify`, { method: 'POST' });
  }

  async stepLoopRun(runId: string): Promise<{ run: LoopRunRecord; leases: WorkerLeaseRecord[]; decision: string; next_actions: string[] }> {
    return this.request(`/loops/runs/${runId}/step`, { method: 'POST' });
  }

  async retryLoopRun(runId: string, makerLeaseId: string, runtime: 'manual' | 'codex' | 'opencode' | 'mock' = 'manual'): Promise<{ run: LoopRunRecord; leases: WorkerLeaseRecord[]; retry_maker: WorkerLeaseRecord; retry_checker: WorkerLeaseRecord }> {
    return this.request(`/loops/runs/${runId}/retry`, {
      method: 'POST',
      body: JSON.stringify({ maker_lease_id: makerLeaseId, runtime }),
    });
  }

  async splitLoopFinding(runId: string, input: { finding_id: string; reason: string; children: Array<{ message: string; suggested_fix: string }> }): Promise<{ run: LoopRunRecord; parent: LoopFinding; children: LoopFinding[]; leases: WorkerLeaseRecord[] }> {
    return this.request(`/loops/runs/${runId}/split`, {
      method: 'POST',
      body: JSON.stringify(input),
    });
  }

  async submitCheckerVerdict(runId: string, leaseId: string, verdict: 'accepted' | 'needs_revision' | 'rejected' | 'insufficient_evidence', notes?: string): Promise<{ run: LoopRunRecord; checker: WorkerLeaseRecord }> {
    return this.request(`/loops/runs/${runId}/checker-verdict`, {
      method: 'POST',
      body: JSON.stringify({ lease_id: leaseId, verdict, notes: notes || '' }),
    });
  }

  async submitSecurityVerdict(runId: string, leaseId: string, verdict: 'accepted' | 'needs_revision' | 'rejected' | 'insufficient_evidence', notes?: string): Promise<{ run: LoopRunRecord; security_checker: WorkerLeaseRecord }> {
    return this.request(`/loops/runs/${runId}/security-verdict`, {
      method: 'POST',
      body: JSON.stringify({ lease_id: leaseId, verdict, notes: notes || '' }),
    });
  }

  async completeLoopRun(runId: string, humanConfirmed: true): Promise<{ run: LoopRunRecord; gates: LoopGate[] }> {
    if (humanConfirmed !== true) throw new Error('Explicit human confirmation is required');
    return this.request(`/loops/runs/${runId}/complete`, {
      method: 'POST',
      // This marker conveys confirmation only; the server derives actor identity
      // from authentication and independently enforces completion gates.
      body: JSON.stringify({ human_approval_ref: 'dashboard:explicit-confirmation' }),
    });
  }

  async stopLoopRun(runId: string): Promise<{ run: LoopRunRecord; events: LoopEventRecord[] }> {
    return this.request(`/loops/runs/${runId}/stop`, { method: 'POST' });
  }

  // Workstation swarm resources
  async getSwarmStatus(): Promise<SwarmRealityStatus> {
    return this.request('/swarms/status');
  }

  async getRsiSafetyStatus(): Promise<RsiSafetyStatus> {
    return this.request('/swarms/rsi/safety');
  }

  async setRsiSafetyEnabled(enabled: boolean): Promise<RsiSafetyStatus> {
    return this.request('/swarms/rsi/safety/toggle', {
      method: 'POST',
      body: JSON.stringify({ enabled }),
    });
  }

  async runSchedulerTick(input: { max_items?: number; plan_triaged?: boolean; prepare_planned?: boolean; runtime?: WorkerRuntime; repository_path?: string; max_assignments_per_item?: number; work_item_ids?: string[] } = {}): Promise<SchedulerTickResult> {
    return this.request('/swarms/scheduler/tick', {
      method: 'POST',
      body: JSON.stringify(input),
    });
  }

  async syncBacklogFromFleet(input: { loop_run_ids?: string[] } = {}): Promise<BacklogFleetSyncResult> {
    return this.request('/swarms/backlog/sync', {
      method: 'POST',
      body: JSON.stringify(input),
    });
  }

  async getKnowledgeRuntime(): Promise<KnowledgeRuntimeHealth> {
    return this.request('/swarms/knowledge/runtime');
  }

  async syncKnowledgeRuntime(input: { dry_run?: boolean; apply?: boolean } = {}): Promise<KnowledgeSyncResult> {
    return this.request('/swarms/knowledge/sync', {
      method: 'POST',
      body: JSON.stringify(input),
    });
  }

  async closeLoopLearning(input: { loop_run_id: string; work_item_id?: string; promote_memory?: boolean }): Promise<Record<string, unknown>> {
    return this.request('/swarms/evolution/close-loop', {
      method: 'POST',
      body: JSON.stringify(input),
    });
  }

  async planWorkerPool(input: { runtime?: WorkerRuntime; checker_runtime?: CheckerRuntime; max_workers?: number; allow_high_risk?: boolean; ignore_capacity?: boolean; simulate_low_capacity?: boolean } = {}): Promise<WorkerPoolPlanResult> {
    return this.request('/swarms/worker-pool/plan', {
      method: 'POST',
      body: JSON.stringify(input),
    });
  }

  async startNextWorker(input: { runtime?: WorkerRuntime; checker_runtime?: CheckerRuntime; timeout_ms?: number; diff_max_lines?: number; allow_high_risk?: boolean; ignore_capacity?: boolean } = {}): Promise<WorkerPoolStartResult> {
    return this.request('/swarms/worker-pool/start-next', {
      method: 'POST',
      body: JSON.stringify(input),
    });
  }

  async drainWorkerPool(input: { runtime?: WorkerRuntime; checker_runtime?: CheckerRuntime; max_workers?: number; timeout_ms?: number; diff_max_lines?: number; allow_high_risk?: boolean; ignore_capacity?: boolean } = {}): Promise<WorkerPoolDrainResult> {
    return this.request('/swarms/worker-pool/drain', {
      method: 'POST',
      body: JSON.stringify(input),
    });
  }

  async stopWorkerLease(leaseId: string): Promise<WorkerPoolStopResult> {
    return this.request(`/swarms/worker-pool/stop/${leaseId}`, { method: 'POST' });
  }

  async getWorkItems(params?: { status?: string; limit?: number }): Promise<{ work_items: WorkItemRecord[] }> {
    const query = new URLSearchParams();
    if (params?.status) query.set('status', params.status);
    if (params?.limit) query.set('limit', String(params.limit));
    const suffix = query.toString() ? `?${query.toString()}` : '';
    return this.request(`/work-items${suffix}`);
  }

  async updateWorkItem(id: string, input: Partial<Pick<WorkItemRecord, 'status' | 'assigned_runtime' | 'recommended_loop'>>): Promise<WorkItemRecord> {
    return this.request(`/work-items/${id}`, {
      method: 'PATCH',
      body: JSON.stringify(input),
    });
  }

  async convertWorkItemToGoal(id: string): Promise<{ work_item: WorkItemRecord; goal_id: string }> {
    return this.request(`/work-items/${id}/convert-to-goal`, { method: 'POST' });
  }

  async getMemoryCandidates(limit?: number): Promise<{ candidates: MemoryCandidateRecord[] }> {
    const query = limit ? `?limit=${limit}` : '';
    return this.request(`/swarms/memory/candidates${query}`);
  }

  async rejectMemoryCandidate(id: string, reason = ''): Promise<unknown> {
    return this.request(`/swarms/memory/candidates/${encodeURIComponent(id)}/reject`, { method: 'POST', body: JSON.stringify({ reason }) });
  }

  async promoteMemoryCandidate(id: string): Promise<{ candidate: MemoryCandidateRecord; sinks: Array<Record<string, unknown>> }> {
    return this.request(`/swarms/memory/candidates/${id}/promote`, {
      method: 'POST',
      // a human clicking Promote is the human approval; the server records the signed-in user as approver
      // (the old body sent approved_by: 'dashboard', which the route ignores → review_required candidates got 409)
      body: JSON.stringify({ sinks: ['okf'], human_approved: true }),
    });
  }

  async getSpecialistCatalog(): Promise<{ specialists: SpecialistProfile[] }> {
    return this.request('/swarms/specialists/catalog');
  }

  async getSpecialistPanels(limit?: number): Promise<{ panels: SpecialistPanelRecord[] }> {
    const query = limit ? `?limit=${limit}` : '';
    return this.request(`/swarms/specialist-panels${query}`);
  }

  async createSpecialistPanel(input: {
    topic: string;
    question: string;
    risk_class?: 'low' | 'medium' | 'high' | 'critical';
    specialist_ids?: string[];
    context?: Record<string, unknown>;
  }): Promise<SpecialistPanelRecord> {
    return this.request('/swarms/specialist-panels', {
      method: 'POST',
      body: JSON.stringify(input),
    });
  }

  async submitSpecialistReview(panelId: string, input: {
    specialist_id: string;
    stance: 'support' | 'oppose' | 'uncertain' | 'needs_evidence';
    confidence: number;
    findings?: string[];
    recommendations?: string[];
    evidence_refs?: string[];
    limitations?: string;
  }): Promise<SpecialistPanelRecord> {
    return this.request(`/swarms/specialist-panels/${panelId}/reviews`, {
      method: 'POST',
      body: JSON.stringify(input),
    });
  }

  async projectSpecialistPanelToBacklog(panelId: string): Promise<{ panel: SpecialistPanelRecord; work_item: WorkItemRecord; created: boolean }> {
    return this.request(`/swarms/specialist-panels/${panelId}/backlog`, { method: 'POST' });
  }

  async getAssuranceSummary(): Promise<AgentAssuranceSummary> {
    return this.request('/swarms/assurance/summary');
  }

  async runAssuranceEval(input: {
    suite_name: string;
    target_type: 'memory' | 'skill' | 'swarm' | 'loop' | 'capability';
    target_ref?: string;
  }): Promise<AgentEvalRunRecord> {
    return this.request('/swarms/assurance/evals/run', {
      method: 'POST',
      body: JSON.stringify(input),
    });
  }

  async getSwarmMissionControl(): Promise<SwarmMissionControl> {
    return this.request('/swarms/intelligence/mission-control');
  }

  async getAgentInteractions(params: { agent_id?: string; correlation_id?: string; status?: string; source?: string; limit?: number } = {}): Promise<{ interactions: AgentInteractionRecord[]; data_quality?: 'COMPLETE' | 'DEGRADED'; unavailable_sources?: string[] }> {
    const query = new URLSearchParams(Object.entries(params).filter(([, value]) => value !== undefined).map(([key, value]) => [key, String(value)]));
    return this.request(`/swarms/intelligence/interactions${query.size ? `?${query}` : ''}`);
  }

  /** Room timeline: one read-only stream of messages, signal cards, groundings, proposals, panel decisions, goals and runs. */
  async getRoomTimeline(params: { since?: string | null; limit?: number; ref?: string | null } = {}): Promise<RoomTimeline> {
    const query = new URLSearchParams(Object.entries(params).filter(([, value]) => value !== undefined && value !== null && value !== '').map(([key, value]) => [key, String(value)]));
    return this.request(`/swarm-v2/room-timeline${query.size ? `?${query}` : ''}`);
  }

  /** Engineering project room (COMMONS_PROJECT_ROOM_MODE): goals that use it, and one goal's dossier. */
  async getProjectRooms(): Promise<{ mode: string; rooms: ProjectRoomSummary[]; candidates: Array<{ id: string; objective: string; status: string }> }> { return this.request('/swarm-v2/project-rooms'); }
  async selectProjectRoom(goalId: string, variant: 'single' | 'two_stage'): Promise<ProjectRoomDossier> {
    return this.request(`/swarm-v2/project-rooms/${encodeURIComponent(goalId)}/select`, { method: 'POST', body: JSON.stringify({ selected: true, variant }) });
  }
  async getProjectRoom(goalId: string): Promise<ProjectRoomDossier> { return this.request(`/swarm-v2/project-rooms/${encodeURIComponent(goalId)}`); }

  async getSocialCommons(limit = 50, options: { kind?: CommonsThreadKind; offset?: number } = {}): Promise<SocialCommons> {
    const query = new URLSearchParams({ limit: String(limit) });
    if (options.kind) query.set('kind', options.kind);
    if (options.offset) query.set('offset', String(options.offset));
    return this.request(`/swarm-v2/social/commons?${query}`);
  }

  async startSocialRound(): Promise<{ status: 'started' | 'skipped'; correlation_id: string | null; topic: string | null; participants: string[]; reason: string | null }> {
    return this.request('/swarm-v2/socialize', { method: 'POST', body: JSON.stringify({ cooldown_ms: 0 }) });
  }

  async getLures(): Promise<LureStatus> {
    return this.request('/swarm-v2/social/lures');
  }

  async castLure(): Promise<LureCast> {
    return this.request('/swarm-v2/social/lures', { method: 'POST', body: '{}' });
  }

  /** FE-DEDUPE: duplicate clusters among Frontier Experts units and what a collapse would change (read-only, never applied). */
  async getExpertDedupe(limit = 5): Promise<ExpertDedupeReport> {
    return this.request(`/health/expert-dedupe?limit=${limit}`);
  }

  async listExperts(params: { state?: string; capability?: string; name?: string; kind?: string; limit?: number } = {}): Promise<{ experts: ExpertSummary[]; funnel?: Array<{ kind: string; state: ExpertLifecycleState; count: number }>; total?: number; last_ingested_at?: string | null }> {
    const query = new URLSearchParams(Object.entries(params).filter(([, value]) => value !== undefined && value !== '').map(([key, value]) => [key, String(value)]));
    return this.request(`/swarms/expert/experts${query.size ? `?${query}` : ''}`);
  }

  async getExpert(id: string, asOf?: string): Promise<ExpertDetail> {
    return this.request(`/swarms/expert/experts/${encodeURIComponent(id)}${asOf ? `?as_of=${encodeURIComponent(asOf)}` : ''}`);
  }

  async resolveExperts(question: string, maxExperts = 5): Promise<ExpertResolution> {
    return this.request('/swarms/expert/resolve', { method: 'POST', body: JSON.stringify({ question, max_experts: maxExperts }) });
  }

  async transitionExpert(id: string, to: ExpertLifecycleState, reason?: string): Promise<ExpertSummary> {
    return this.request(`/swarms/expert/experts/${encodeURIComponent(id)}/transition`, { method: 'POST', body: JSON.stringify({ to, reason }) });
  }

  async reviewExpertCapability(id: string, capability: string, decision: 'checked' | 'approved' | 'revoked', reason?: string): Promise<{ capability_id: string; status: string }> {
    return this.request(`/swarms/expert/experts/${encodeURIComponent(id)}/capabilities/${encodeURIComponent(capability)}/review`, { method: 'POST', body: JSON.stringify({ decision, reason }) });
  }

  async deprecateExpert(id: string, reason: 'stale' | 'unsupported' | 'superseded' | 'misattributed', note?: string): Promise<ExpertSummary> {
    return this.request(`/swarms/expert/experts/${encodeURIComponent(id)}/deprecate`, { method: 'POST', body: JSON.stringify({ reason, note }) });
  }

  async getExpertSwarmRuns(): Promise<ExpertSwarmRun[]> {
    return this.request('/swarms/expert/history');
  }

  async conveneExpertCouncil(topic: string, maxExperts = 5): Promise<ExpertSwarmRun> {
    return this.request('/swarms/expert/council', { method: 'POST', body: JSON.stringify({ topic, max_experts: maxExperts }) });
  }

  async getJoinRequests(): Promise<{ requests: JoinRequest[] }> {
    return this.request('/swarm-v2/social/join-requests');
  }

  async createJoinInvite(input: { label?: string; max_uses?: number; ttl_ms?: number } = {}): Promise<JoinInvite> {
    return this.request('/swarm-v2/social/join-invites', { method: 'POST', body: JSON.stringify(input) });
  }

  async decideJoinRequest(agentId: string, approve: boolean): Promise<JoinRequest> {
    return this.request(`/swarm-v2/social/join-requests/${encodeURIComponent(agentId)}/decide`, { method: 'POST', body: JSON.stringify({ approve }) });
  }

  /** Advisory-only signal; never gates the decide() call above. */
  async getAgentReputation(agentId: string): Promise<AgentReputation> {
    return this.request(`/swarm-v2/social/reputation/${encodeURIComponent(agentId)}`);
  }

  async getRuntimeReadiness(runtime?: 'codex' | 'opencode' | 'mock'): Promise<RuntimeReadinessResult> {
    return this.request(`/swarms/runtime-readiness${runtime ? `?runtime=${runtime}` : ''}`);
  }

  async createProofRun(runtime: 'mock' | 'codex' | 'opencode' = 'mock'): Promise<ProofRunSummary> {
    return this.request('/swarms/proof-runs', {
      method: 'POST',
      body: JSON.stringify({ runtime }),
    });
  }

  async getLatestProofRun(): Promise<ProofRunSummary> {
    return this.request('/swarms/proof-runs/latest');
  }

  async getProofRun(id: string): Promise<ProofRunSummary> {
    return this.request(`/swarms/proof-runs/${id}`);
  }

  async rollbackProofRun(id: string): Promise<ProofRunSummary> {
    return this.request(`/swarms/proof-runs/${id}/rollback`, { method: 'POST' });
  }

  async rollbackSkillEvolutionCandidate(id: string): Promise<Record<string, unknown>> {
    return this.request(`/swarms/intelligence/skills/candidates/${encodeURIComponent(id)}/rollback`, { method: 'POST' });
  }

  async compareSkillEvolutionCandidate(id: string, model: string, caseIds: string[]): Promise<Record<string, unknown>> {
    return this.request(`/swarms/intelligence/skills/candidates/${encodeURIComponent(id)}/compare`, {
      method: 'POST', body: JSON.stringify({ model, case_ids: caseIds }),
    });
  }

  async getSkillEvolutionInventory(): Promise<{ skills: Array<{ id: string; version: string; content_hash: string; source_tasks: string[] }> }> {
    return this.request('/swarms/intelligence/skills/inventory');
  }

  async getOpenMythosCaseMetadata(): Promise<{ cases: Array<{ id: string; category: string; difficulty: number }> }> {
    return this.request('/openmythos/cases');
  }

  async createSkillEvolutionCandidate(input: { skill_id: string; baseline_hash: string; source_task_id: string; find: string; replace: string }): Promise<Record<string, unknown>> {
    return this.request('/swarms/intelligence/skills/candidates', { method: 'POST', body: JSON.stringify(input) });
  }

  async promoteSwarmCapability(id: string, input: Record<string, unknown>): Promise<SwarmCapabilityRecord> {
    return this.request(`/swarms/intelligence/capabilities/${encodeURIComponent(id)}/promote`, { method: 'POST', body: JSON.stringify(input) });
  }

  async getSwarmCapabilities(limit?: number): Promise<{ capabilities: SwarmCapabilityRecord[]; registry_total?: number; registry_by_status?: Record<string, number>; loaded?: number; limit?: number }> {
    const query = limit ? `?limit=${limit}` : '';
    return this.request(`/swarms/intelligence/capabilities${query}`);
  }

  async getSwarmClaims(limit?: number): Promise<{ claims: ClaimLedgerRecord[] }> {
    const query = limit ? `?limit=${limit}` : '';
    return this.request(`/swarms/intelligence/claims${query}`);
  }

  async planCapacityV2(input: { runtime?: WorkerRuntime; checker_runtime?: CheckerRuntime; max_workers?: number; allow_high_risk?: boolean; ignore_capacity?: boolean } = {}): Promise<CapacityPlanV2Result> {
    return this.request('/swarms/intelligence/capacity/plan', {
      method: 'POST',
      body: JSON.stringify(input),
    });
  }

  async evaluateSwarmGovernance(input: {
    risk_class?: 'low' | 'medium' | 'high' | 'critical';
    mutating?: boolean;
    maker_pass?: boolean;
    checker_pass?: boolean;
    security_checker_pass?: boolean;
    quorum_count?: number;
    quorum_required?: number;
    runtime_warnings?: string[];
    human_approval_ref?: string;
    ready_for_human_merge?: boolean;
  }): Promise<{ status: string; blocked_reasons: string[]; gates: Record<string, string>; completion_state: string }> {
    return this.request('/swarms/intelligence/governance/evaluate', {
      method: 'POST',
      body: JSON.stringify(input),
    });
  }

  // Repositories
  async getRepositories(): Promise<{ repositories: Repository[] }> {
    return this.request('/repositories');
  }

  async getRepository(id: string): Promise<{ repository: Repository }> {
    return this.request(`/repositories/${id}`);
  }

  async scanRepository(path: string): Promise<RepositoryScanResult> {
    return this.request('/repositories/scan', {
      method: 'POST',
      body: JSON.stringify({ path }),
    });
  }

  async rescanRepository(id: string): Promise<RepositoryScanResult> {
    return this.request(`/repositories/${id}/rescan`, {
      method: 'POST',
    });
  }

  async getRepositoryHealth(id: string): Promise<{ health_score: number | null; findings: RepositoryHealthFinding[] }> {
    return this.request(`/repositories/${id}/health`);
  }

  async getRepositoryAgentsMd(id: string): Promise<{ files: any[]; issues: AgentsMdIssue[] }> {
    return this.request(`/repositories/${id}/agents-md`);
  }

  async getEffectiveInstructionStack(id: string, path?: string): Promise<any> {
    const query = path ? `?path=${encodeURIComponent(path)}` : '';
    return this.request(`/repositories/${id}/agents-md/effective${query}`);
  }

  async validateAgentsMd(id: string): Promise<{ issues: AgentsMdIssue[]; total: number; critical: number; errors: number; warnings: number }> {
    return this.request(`/repositories/${id}/agents-md/validate`, { method: 'POST' });
  }

  // Diffs
  async getTaskDiff(taskId: string): Promise<{ files: FileChange[]; summary: { totalFiles: number; totalAdditions: number; totalDeletions: number; truncated: boolean; redactedSecrets: number } }> {
    return this.request(`/tasks/${taskId}/diff`);
  }

  async getTaskSnapshots(taskId: string): Promise<{ snapshots: any[] }> {
    return this.request(`/tasks/${taskId}/snapshots`);
  }

  // Exports
  private async exportDownload(endpoint: string, format: ExportFormat | 'json' | 'csv', options?: Partial<ExportRequest>, method = 'POST'): Promise<void> {
    const response = await authenticatedFetch(endpoint, {
      method,
      body: method === 'GET' ? undefined : JSON.stringify({ format, ...options }),
    });
    if (!response.ok) throw await apiError(response, 'Export failed');

    const blob = await response.blob();
    const contentDisposition = response.headers.get('Content-Disposition') || '';
    const filenameMatch = contentDisposition.match(/filename="(.+)"/);
    const filename = filenameMatch ? filenameMatch[1] : `export.${format}`;

    const downloadUrl = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = downloadUrl;
    a.download = filename;
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
    URL.revokeObjectURL(downloadUrl);
  }

  async exportTask(taskId: string, format: ExportFormat, options?: Partial<ExportRequest>): Promise<void> {
    return this.exportDownload(`/exports/task/${taskId}`, format, options);
  }

  async exportCompliance(format: 'json' | 'csv'): Promise<void> {
    return this.exportDownload(`/compliance/export?format=${format}`, format, undefined, 'GET');
  }

  async exportEvidence(taskId: string, format: ExportFormat, options?: Partial<ExportRequest>): Promise<void> {
    return this.exportDownload(`/exports/evidence/${taskId}`, format, options);
  }

  async exportAudit(format: ExportFormat, options?: Partial<ExportRequest>): Promise<void> {
    return this.exportDownload('/exports/audit', format, options);
  }

  async exportRepository(repositoryId: string, format: ExportFormat, options?: Partial<ExportRequest>): Promise<void> {
    return this.exportDownload(`/exports/repository/${repositoryId}`, format, options);
  }

  async exportSummaryReport(format: ExportFormat, options?: Partial<ExportRequest>): Promise<void> {
    return this.exportDownload('/exports/report/summary', format, options);
  }

  // --- Agent Catalog ---

  async getCatalogCounts(): Promise<CatalogCounts> {
    return this.request(`/catalog/counts`);
  }

  async getCatalogAgents(params?: { division?: string; status?: string }): Promise<{ agents: CatalogAgent[] }> {
    const query = new URLSearchParams();
    if (params?.division) query.set('division', params.division);
    if (params?.status) query.set('status', params.status);
    const qs = query.toString();
    return this.request(`/catalog/agents${qs ? `?${qs}` : ""}`);
  }

  async searchCatalogAgents(q: string, topK?: number): Promise<CatalogSearchResult> {
    const params = new URLSearchParams({ q });
    if (topK) params.set("topK", String(topK));
    return this.request(`/catalog/search?${params}`);
  }

  async activateCatalogAgent(id: string, target?: string): Promise<{ target: string; active: boolean }> {
    return this.request(`/catalog/activate/${id}`, {
      method: "POST",
      body: JSON.stringify({ target: target || "openclaw" }),
    });
  }

  async deactivateCatalogAgent(id: string): Promise<{ active: boolean }> {
    return this.request(`/catalog/deactivate/${id}`, {
      method: "POST",
    });
  }

  // Cognitive Runtime
  async getCognitiveStats(): Promise<{
    totalEpisodes: number;
    totalPatterns: number;
    totalStrategies: number;
    overallSuccessRate: number;
    bestGoalType: string | null;
  }> {
    return this.request("/cognitive/stats");
  }

  async getCognitiveMetaLearning(): Promise<{ records: Array<{
    goalType: string;
    bestStrategy: string;
    bestSuccessRate: number;
    totalEpisodes: number;
    totalStrategies: number;
    lastUpdated: string;
  }> }> {
    return this.request("/cognitive/meta-learning");
  }

  async getBestStrategy(goalType: string): Promise<{
    id: string;
    name: string;
    description: string;
    goalType: string;
    successRate: number;
    episodeCount: number;
    avgDurationMs: number;
    avgCostDollars: number;
  } | null> {
    return this.request(`/cognitive/strategy/${encodeURIComponent(goalType)}`);
  }

  async getMemoryStats(): Promise<{
    total: number; active: number; candidates: number; archived: number;
    decayed: number; avgRelevance: number; totalRelations: number;
  }> {
    return this.request("/memory/stats");
  }

  async getComplianceStatus(): Promise<{
    totalAuditEntries: number; chainIntegrity: boolean;
    lastReportScore: number; lastReportStatus: string | null;
  }> {
    return this.request("/compliance/status");
  }

  async getMetaStats(): Promise<{ enabled: false } | {
    enabled: true;
    totalDecisions: number; failuresPredicted: number; costSavingsDollars: number;
  }> {
    return this.request("/meta/stats");
  }

  async getMetaTuningHistory(opts?: { goalType?: string; limit?: number }): Promise<{ enabled: false } | Array<{
    goalType: string; tuningType: string; recommendedValue: unknown;
    confidence: number; applied: boolean; createdAt: string;
  }>> {
    const query = new URLSearchParams();
    if (opts?.goalType) query.set('goalType', opts.goalType);
    if (opts?.limit !== undefined) query.set('limit', String(opts.limit));
    const suffix = query.size > 0 ? `?${query}` : '';
    return this.request(`/meta/tuning-history${suffix}`);
  }

  async get<T>(endpoint: string): Promise<T> {
    return this.request(endpoint);
  }

  async post<T>(endpoint: string, body?: unknown): Promise<T> {
    return this.request(endpoint, {
      method: 'POST',
      body: JSON.stringify(body ?? {}),
    });
  }

}

export type ImprovementProposal = {
  id: string;
  type: 'bug_fix' | 'feature' | 'refactor' | 'performance' | 'security';
  title: string;
  description: string;
  rationale: string;
  source: 'reflection' | 'invention' | 'gap_analysis' | 'feedback' | 'refinement';
  status: 'proposed' | 'scheduled' | 'executing' | 'verified' | 'evaluating' | 'applied' | 'rejected' | 'no_change' | 'regressed' | 'needs_more_evidence' | 'needs_grounding' | 'archived' | 'infra_failed';
  priority: number;
  evidenceRefs: string[];
  panelId: string | null;
  approvedBy: string | null;
  refinedAt: string | null;
  refinedFromId: string | null;
  createdAt: string;
  updatedAt: string;
};

export const api = new ApiClient();
