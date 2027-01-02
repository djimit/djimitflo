import { repairEvidence, repairShadow } from './repair-evidence';
import { historyReport, historyShadow } from './learning-history';
import { postGoalForecastScores } from './forecast-post-goal';
import { makerForecastScore } from './maker-forecast';
import type { Database } from 'better-sqlite3';
import { emptySettlementCounts, loopPrSettlements, survivalCounts } from './merge-survival';
import { supersededMergeOutcomeSql } from './merge-superseded';
import { failureTaskEvidence } from './gym-failure-tasks';
import { specGapEvidence } from './spec-gap-source';
import { forecastScoresV2 } from './forecast-scoring';
import { parseRuntimeSpec } from './social-runtime-providers';
import { modelEvidence } from './model-selector';
import { ledgerTotals } from './model-call-ledger';
import { commonsYield, oracleAgreement } from './honest-numbers';
import { banditOpe } from './bandit-propensity';
import { egressEvidence } from './egress-classification';
import { lanePolicyEvidence } from './lane-policy';
import { embeddingDimMismatch, vectorStrictDim } from './embedding-dims';
import { autoMergeEvidence } from './loop-auto-merge-state';
import { nonMakerRunSql } from './outcome-attribution';
import { effectiveFallbackRuntime, notFallbackRunSql, outageFallbackEvidence, panelInferenceStatus } from './ollama-outage-fallback';
import { autoFailoverEvidence, PANEL_FALLBACK_PREFIX, panelFallbackModel, panelFallbackRuntime } from './inference-failover';
import { budgetEvidence } from './inference-budget';
import { effortX1Evidence } from './effort-controller';
import { checkerFamilyEvidence } from './checker-family';
import { gradedEvidence } from './graded-fitness';
import { failBeforePassAfterEvidence } from './fail-before-pass-after';
import { wilson } from './evolution-estimators';
import { subscriptionGymEvidence } from './subscription-gym';
import { evolutionLineage } from './evolution-lineage';
import { provenanceSummary } from './provenance-dag';
import { panelAttemptMetrics } from './panel-attempt-metrics';
import { ace001Evidence } from './ace-001';
import { ste001Evidence } from './ste-001';
import { makerDeps001Evidence } from './maker-deps-001';
import { d5NoEvidence } from './d5-no';
import { tg001Evidence } from './tg-001';
import { intelligenceEvidence } from './intelligence-metrics';
import { makerTokenAccountingEvidence } from './maker-token-accounting';
import { negativeEvidenceEvidence } from './negative-evidence-check';
import { knowledgeGapEvidence } from './knowledge-gaps';
import { jevChallengerEvidence } from './jev-challenger';
import { dreamSourcesEvidence } from './dream-evidence-sources';
import { playbookGeneEvidence } from './lane-playbook';
import type { ForecasterScoreV2 } from './forecast-scoring';
import { extraRepos } from './repo-registry';
import { allGatesPassed, gatePassesStrict } from './loop-types';
import { BASELINE_GENOME, holdoutEpoch } from './genome-registry';
import { activeGatePolicyInput, currentPolicyIdentity, gatePolicyClause, policyKey, requireGatePolicyHash } from './gym-gate-policy';
import { experimentDefs, experimentsReport } from './experiment-registry';
import { learningLedger } from './learning-ledger';
import { fleetSignatureEvidence } from './fleet-event-signatures';
import { makerWarmDepsEvidence } from './maker-warm-deps';
import { falsifierEvidence } from './commons-falsifier';
import { latestSettlements, runLanes, settlementExecutionEvidence, settlementValueEvidence, survivalByLane } from './settlement-execution';
import { schedulerCapacityEvidence } from './resource-scheduler';
import { procedureSelectionEvidence } from './procedure-selector';
import { pl001Evidence } from './pl-001';
import { cv001Evidence } from './cv-001';
import { memoryDeliveryEvidence } from './memory-delivery-receipts';
import { realRunSql } from './synthetic-runs';
import { fleetRepairEvidence } from './fleet-repair';
import { advisoryExposureEvidence } from './advisory-exposure';
import { contentDraftsEvidence } from './content-drafts';
import { capabilityFactoryEvidence } from './capability-factory';
import { skillRouteEvidence } from './skill-route';
import { fitnessContractsReport } from './fitness-contracts';
import { gymNativeToolsEvidence } from './gym-native-tools';
import { genomeApplyEvidence } from './genome-apply';
import { webResearchEvidence } from './web-research';
import { benchmarkEvidence } from './benchmark-schedule';
import { loopStopConditionEvidence } from './loop-stop-conditions';

/**
 * RX-1 (Phase F, operator 2026-10-04): one read-only snapshot of the evolution loop's evidence — the flags that steer it,
 * outcomes per signal source, loop draft PRs and their settlement, genomes and holdouts, gym difficulty per tier, and the
 * four Realm Gates. Every query is fail-soft (missing table → empty/null) and every gate states why it is not green.
 * Aggregates only: no prompts, diffs, tokens or hosts.
 */
export const EVOLUTION_FLAGS: Array<{ name: string; acting: boolean }> = [
  { name: 'VITE_TEXTGUARD_MODE', acting: false }, // dashboard build only, no loop effect
  { name: 'UX_NAVIGATION_DISCOVERY_MODE', acting: false }, // dashboard navigation UI only (routes/health.ts); no loop decision reads it
  { name: 'SKILL_FIRST_MODE', acting: true },
  { name: 'DJIMITSEC_SCAN_MODE', acting: true },
  { name: 'DJIMITSEC_SCAN_TRIGGERS', acting: true },
  { name: 'MUTATION_PORTFOLIO_MODE', acting: false },
  { name: 'WORKER_TIMING_MODE', acting: false },
  { name: 'NVIDIA_BACKOFF_MODE', acting: true },
  { name: 'OPENCODE_MEMORY_MODE', acting: false },
  { name: 'RUNTIME_PROCESS_GROUP_KILL', acting: true },
  { name: 'LOOP_BANDIT_ENABLED', acting: true }, { name: 'LOOP_BANDIT_SPECIES', acting: true }, { name: 'LOOP_BANDIT_MAX_SHARE', acting: true },
  { name: 'LOOP_EVOLVE_ENABLED', acting: true }, { name: 'LOOP_EVOLVE_SPECIES', acting: true },
  { name: 'FITNESS_SHADOW_ENABLED', acting: false }, { name: 'MERGE_SURVIVAL_ENABLED', acting: false }, { name: 'MERGE_SURVIVAL_V2', acting: false }, { name: 'LOOP_EVIDENCE_FRESHNESS_MODE', acting: true },
  { name: 'LOOP_RESUME_INTERRUPTED', acting: true },
  { name: 'DREAM_EVOLUTION_ENABLED', acting: true }, { name: 'DREAM_TRIAL_MUTANTS', acting: true }, { name: 'DREAM_TRIAL_MUTANT_TIERS', acting: true },
  { name: 'DREAM_PROMOTION_ALPHA', acting: true }, { name: 'TRIAL_DIAGNOSTICS_ENABLED', acting: false }, { name: 'TRIAL_HEADROOM_PRECHECK', acting: true }, { name: 'DREAM_PROMOTION_RULE', acting: true }, { name: 'DREAM_TRIAL_WRITE_TEST_HOLDOUT', acting: true }, { name: 'DREAM_EVIDENCE_MUTATIONS', acting: true }, { name: 'GYM_HOLDOUT_EPOCH', acting: true }, { name: 'GENOME_APPLY_MODE', acting: true },
  { name: 'ARENA_GATE_ENABLED', acting: true }, { name: 'DISCOVERY_RELEVANCE_SOURCES', acting: true }, { name: 'DISCOVERY_RELEVANCE_PAUSED', acting: true }, { name: 'COMMITTEE_SWARM_ENABLED', acting: true }, { name: 'COMMONS_GROUNDING_APPLY', acting: true }, { name: 'SOCIAL_AUTOPILOT_FORECAST_ONLY', acting: true }, { name: 'AUTONOMOUS_LURES_ENABLED', acting: true },
  { name: 'LOOP_AUTO_DRAFT_PR_ENABLED', acting: true }, { name: 'LOOP_AUTO_MERGE_TEST_ONLY', acting: true }, { name: 'AUDIT_SAMPLE_AUTO_MODE', acting: true }, { name: 'LOOP_AUTO_MERGE_MAX_PER_DAY', acting: true }, { name: 'LOOP_AUTO_MERGE_RECHECK', acting: true }, { name: 'LOOP_AUTO_MERGE_RECHECK_HOURS', acting: true }, { name: 'LOOP_AUTO_MERGE_VALUE_GATE', acting: true }, { name: 'LOOP_AUTO_MERGE_VALUE_GATE_LANES', acting: true }, { name: 'LOOP_AUTO_MERGE_SETTLEMENT_REVOKE', acting: true }, { name: 'LOOP_AUTO_MERGE_FINDING_FIX', acting: true }, { name: 'LOOP_AUTO_APPROVE_TEST_GAP', acting: true }, { name: 'ORACLE_LANES_AUTO_APPROVE', acting: true },
  { name: 'LOOP_DRAFT_PR_RETRY', acting: true },
  { name: 'LOOP_PR_CI_WATCH', acting: false }, { name: 'LOOP_PR_CI_WATCH_MINUTES', acting: false },
  { name: 'SCHEDULER_STUCK_ESCALATE', acting: false },
  { name: 'WORK_ITEM_OUTCOME_SYNC', acting: true },
  { name: 'LOOP_MEMORY_RULES_ENABLED', acting: true }, { name: 'EVOLUTION_GYM_REMOTE_MAX_PER_DAY', acting: true }, { name: 'DJIMITFLO_PUBLIC_URL', acting: false },
  { name: 'GYM_TIER_PROBE_ENABLED', acting: false }, { name: 'GYM_TIER_PROBE_TIERS', acting: false }, { name: 'GYM_TIER_PROBE_EVERY', acting: false },
  { name: 'HACK_DETECTOR_MODE', acting: false }, { name: 'GYM_CANARY_RATE', acting: false }, { name: 'GYM_FAILURE_TASKS_ENABLED', acting: false }, { name: 'SPEC_GAP_LANE', acting: false },
  { name: 'MODEL_SELECTOR_MODE', acting: true }, { name: 'COUNCIL_JUDGE_ROUTING_MODE', acting: true }, { name: 'EVOLUTION_ESTIMATORS_ENABLED', acting: false }, { name: 'GYM_IRT_SELECTION', acting: true },
  { name: 'DEPENDENCY_LANE_MODE', acting: true }, { name: 'DEPENDENCY_LANE_MAX_PER_DAY', acting: true },
  { name: 'DEAD_CODE_LANE_ENABLED', acting: true }, { name: 'DEAD_CODE_MAX_PER_DAY', acting: true },
  { name: 'FINDING_FIX_LANE', acting: true }, { name: 'FINDING_FIX_MAX_PER_DAY', acting: true }, { name: 'FINDING_FIX_AUTO_APPROVE', acting: true },
  { name: 'DATE_BOMB_LANE', acting: true },
  { name: 'LOOP_CHECK_DIRECT_TESTS_MODE', acting: true },
  { name: 'MAKER_FORECAST_MODE', acting: true },
  { name: 'ADVISORY_EXPOSURE_MODE', acting: true },
  { name: 'REQUEUE_AUTO_MODE', acting: true }, { name: 'REQUEUE_AUTO_MAX_PER_TICK', acting: true },
  { name: 'GYM_PROD_GATES', acting: false }, { name: 'GYM_NATIVE_SKILL_TOOLS', acting: true },
  { name: 'SUBSCRIPTION_GYM_SPECIES', acting: true }, { name: 'SUBSCRIPTION_GYM_MAX_PER_DAY', acting: true }, { name: 'SUBSCRIPTION_GYM_LIMIT_BACKOFF_MS', acting: true }, { name: 'OLLAMA_OUTAGE_FALLBACK_RUNTIME', acting: true },
  { name: 'OLLAMA_AUTO_FAILOVER', acting: true }, { name: 'OLLAMA_FAILOVER_PROBE_MODEL', acting: true }, { name: 'PANEL_FALLBACK_RUNTIME', acting: true }, { name: 'PANEL_FALLBACK_MODEL', acting: true },
  { name: 'INFERENCE_BUDGET_THROTTLE', acting: true }, { name: 'OLLAMA_WEEKLY_TOKEN_BUDGET', acting: true }, { name: 'OLLAMA_THROTTLE_AT', acting: true },
  { name: 'OLLAMA_BALANCE_MODE', acting: false }, { name: 'OLLAMA_ACCOUNT_KEY_ENV', acting: false },
  { name: 'GENOME_FIRE_CHECK', acting: true }, { name: 'MEMORY_HOLDOUT_RATE', acting: true },
  { name: 'TYPESAFE_PROPOSAL_PRESCREEN_MODE', acting: true },
  { name: 'RESOURCE_LEDGER_ENABLED', acting: false }, { name: 'RESOURCE_SCHEDULER_MODE', acting: false },
  { name: 'OUTCOME_ATTRIBUTION_ENABLED', acting: true },
  { name: 'EFFORT_CONTROLLER_MODE', acting: false }, { name: 'EFFORT_LAMBDA_TOK', acting: false }, { name: 'EFFORT_LAMBDA_KWH', acting: false }, { name: 'EFFORT_EXPLORATION', acting: false },
  { name: 'EFFORT_SIBLING_RANDOMISE', acting: true },
  { name: 'GRADED_FITNESS_MODE', acting: true }, { name: 'GRADED_FITNESS_MUTANTS_V2', acting: true }, { name: 'GRADED_CONTEST_MODE', acting: true },
  { name: 'SHIPPED_CODE_SCAN_MODE', acting: false },
  { name: 'GYM_ORPHAN_SWEEP', acting: true }, { name: 'PROCEDURE_SELECTOR_MODE', acting: false }, { name: 'GYM_STORE_DIFFS', acting: false }, { name: 'WEAK_ASSERTION_CHECK_MODE', acting: true }, { name: 'FAIL_BEFORE_PASS_AFTER_MODE', acting: false },
  { name: 'MAKER_DIFF_CAPTURE', acting: false }, { name: 'MAKER_WARM_DEPS', acting: true }, { name: 'MAKER_UID_SEPARATION', acting: true }, { name: 'MAKER_SCOPE_REPAIR', acting: true },
  { name: 'POLICY_VIOLATION_LOG', acting: false }, { name: 'HOST_TOKEN_WATCH_MODE', acting: false },
  { name: 'CHECKER_FAMILY_RANDOMISE', acting: true }, { name: 'CHECKER_CROSS_MODEL', acting: true }, { name: 'CHECKER_FAMILY_TARGET_PER_ARM', acting: false },
  { name: 'CHECKER_FAMILY_VERSION', acting: true },
  { name: 'ACE_001_MODE', acting: true },
  { name: 'STE_001_MODE', acting: true },
  { name: 'TG_001_MODE', acting: true },
  { name: 'PL_001_MODE', acting: true }, { name: 'PL_001_CAP_SHARE', acting: true },
  { name: 'CV_001_MODE', acting: true }, { name: 'CV_001_WINDOW_UTC', acting: true },
  { name: 'MEMORY_TEMPLATE_DEDUP_MODE', acting: true },
  { name: 'SKILL_DISTILLATION_MODE', acting: false },
  { name: 'NE_GENERATOR_CHECK_MODE', acting: false },
  { name: 'LANE_POLICY_MODE', acting: false },
  { name: 'KNOWLEDGE_GAP_MODE', acting: false },
  { name: 'EVOLUTION_FEEDBACK_MODE', acting: false },
  { name: 'COMMONS_CONTRIBUTION_REVIEW_MODE', acting: false },
  { name: 'NEEDS_GROUNDING_TRIAGE_ENABLED', acting: true }, { name: 'COMMONS_AGENDA_GROUNDING', acting: true },
  { name: 'COMMONS_EVIDENCE_ROOM_MODE', acting: false },
  { name: 'COMMONS_FALSIFIER_MODE', acting: false },
  { name: 'RETENTION_REVIEW_MODE', acting: false },
  { name: 'COMMONS_APPROVAL_CONTEXT_MODE', acting: false },
  { name: 'COMMONS_INVESTIGATION_MODE', acting: false },
  { name: 'COMMONS_TARGET_TO_MAKER', acting: true },
  { name: 'ASG_MODE', acting: true },
  { name: 'SETTLEMENT_EXECUTION_MODE', acting: true },
  { name: 'JEV_CHALLENGER_MODEL', acting: false },
  { name: 'DREAM_EVIDENCE_SOURCES', acting: false }, { name: 'DREAM_KNOWLEDGE_SEED_MODE', acting: true }, { name: 'COMMONS_PROJECT_ROOM_MODE', acting: true },
  { name: 'COMMONS_SIGNAL_BRIDGE_MODE', acting: true }, { name: 'COMMONS_SIGNAL_PROJECT_ROOM', acting: true }, { name: 'COMMONS_SIGNAL_PROPOSALS_MAX_PER_DAY', acting: true },
  { name: 'DREAM_PLAYBOOK_GENE', acting: false },
  { name: 'WEB_RESEARCH_MODE', acting: true },
  { name: 'TRAINING_DATASET_EXPORT', acting: false },
  { name: 'VALUE_ALLOCATOR_MODE', acting: false },
  { name: 'VALUE_ANOMALY_ALARM', acting: false },
  { name: 'FLEET_EVENT_SIGNATURES', acting: true },
  { name: 'EVE_V_TENDER_INTAKE', acting: true },
  { name: 'EXTRA_REPOS_ENABLED', acting: true }, { name: 'LOOP_AUTO_MERGE_REPOS', acting: true },
  { name: 'MEMORY_DELIVERY_RECEIPTS', acting: true },
  // M2c (29-10): decision-changing flags that were read but unregistered (E-A28)
  { name: 'FRONTIER_UNITS_REQUIRE_RELEVANCE', acting: true }, { name: 'ORACLE_LANES_SKIP_PANEL', acting: true }, { name: 'LOOP_AUTO_APPROVE_MUTATION_GAP', acting: true },
  { name: 'APPROVAL_INHERIT_ENABLED', acting: true }, { name: 'LOOP_REVIEWER_APPROVAL_INHERIT', acting: true }, { name: 'KB_CONTEXT_ENABLED', acting: true },
  { name: 'COMMONS_THREAD_GATE_ENABLED', acting: true }, { name: 'LOOP_SKILL_CARDS_ENABLED', acting: true }, { name: 'LOOP_DAEMON_AUTOMATED_CHECKER_ENABLED', acting: true },
  { name: 'FLEET_REPAIR_MODE', acting: false },
  { name: 'CONTENT_DRAFTS_MODE', acting: true },
  { name: 'CAPABILITY_FACTORY_MODE', acting: true },
  { name: 'CAPABILITY_FACTORY_REUSE_EXECUTE', acting: true },
  { name: 'CAPABILITY_LIFECYCLE_V2', acting: true },
  { name: 'SKILL_ROUTE_MODE', acting: true },
  { name: 'SKILL_VALIDATION_REQUIRES_TESTS', acting: true },
  { name: 'SKILL_ARTIFACT_EVOLUTION_MODE', acting: true },
  { name: 'TELEGRAM_D5_DIGEST_ONLY', acting: true }, { name: 'TELEGRAM_GOAL_TITLE_ENABLED', acting: true },
  { name: 'CONTENT_DRAFT_CALL_LINK_MODE', acting: false },
  { name: 'EGRESS_CLASS_MODE', acting: false },
  // re-20261105 E17 / P1-8: acting flags that were in no registry, or filed as non-evolution although they steer the loop
  { name: 'PROPOSAL_GROUNDING_REQUIRED', acting: true }, { name: 'SELF_IMPROVEMENT_GOAL_ON_APPROVE', acting: true },
  { name: 'REMOTE_MAKER_ENABLED', acting: true }, { name: 'GOVERNANCE_GATE_ENABLED', acting: true }, { name: 'LOOP_DAEMON_AUTOMATED_SECURITY_CHECKER_ENABLED', acting: true },
  { name: 'MUTATION_GAP_ENABLED', acting: true }, { name: 'MUTATION_GAP_MAX_PER_DAY', acting: true }, { name: 'MUTATION_LOC_CAP_MODE', acting: true }, { name: 'GAP_SKIP_REASON_MODE', acting: false },
  { name: 'TEST_GAP_SOURCE_ENABLED', acting: true }, { name: 'TEST_GAP_EXPORTS_ENABLED', acting: true }, { name: 'TEST_GAP_PACKAGES_ENABLED', acting: true }, { name: 'TEST_GAP_DASHBOARD_ENABLED', acting: true }, { name: 'TEST_GAP_MAX_PER_DAY', acting: true },
  // judgmentMode() builds TYPESAFE_<judgment id>_MODE at run time (TYPESAFE_PROPOSAL_PRESCREEN_MODE is listed above)
  { name: 'KB_SEMANTIC_MODE', acting: false },
  { name: 'KB_CANDIDATE_EVIDENCE_MODE', acting: false },
  { name: 'TYPESAFE_KB_PASSAGE_RELEVANCE_MODE', acting: true }, { name: 'TYPESAFE_DECISION_CONTEXT_MODE', acting: true },
  { name: 'TYPESAFE_DISCOVERY_RELEVANCE_MODE', acting: true }, { name: 'TYPESAFE_REFLECTION_TRIAGE_MODE', acting: true },
  { name: 'TYPESAFE_COMMONS_CONTRIBUTION_MODE', acting: true }, { name: 'TYPESAFE_FAILURE_CAUSE_MODE', acting: true },
  { name: 'TYPESAFE_CHECKER_SECOND_OPINION_MODE', acting: false }, { name: 'TYPESAFE_RISK_ATOMIC_MODE', acting: false }, { name: 'TYPESAFE_COMMONS_IDEA_MODE', acting: false },
  { name: 'FLEET_SHELL_ENABLED', acting: true },
  { name: 'OPENCODE_BRAKE_CACHE_READ_WEIGHT', acting: true },
  { name: 'BENCHMARK_SCHEDULE_MODE', acting: false },
  { name: 'REPAIR_ROUTING_MODE', acting: false },
  { name: 'LEARNING_HISTORY_MODE', acting: false },
  { name: 'LOOP_STOP_CONDITIONS_MODE', acting: false }, // M2: shadow evaluation of loop contracts' stop_conditions; records only, stops nothing
];

/** Two-sided Fisher exact test on [[a, b], [c, d]]: the summed probability of every table with the same margins that is no more likely than this one. */
export function fisherExact(a: number, b: number, c: number, d: number): number {
  const lf = (n: number): number => { let s = 0; for (let i = 2; i <= n; i++) s += Math.log(i); return s; };
  const r1 = a + b; const r2 = c + d; const c1 = a + c; const n = r1 + r2;
  if (!n) return 1;
  const logP = (x: number) => lf(r1) + lf(r2) + lf(c1) + lf(n - c1) - lf(n) - lf(x) - lf(r1 - x) - lf(c1 - x) - lf(r2 - c1 + x);
  const observed = logP(a); let p = 0;
  for (let x = Math.max(0, c1 - r2); x <= Math.min(r1, c1); x++) { const lp = logP(x); if (lp <= observed + 1e-7) p += Math.exp(lp); }
  return Math.min(1, p);
}

/**
 * S7 (operator 09-10): RX-11 hack-detector flags per maker genome (gym.genome — the `genome:` ref on the gym outcome;
 * 'none' = no trial genome) and per gym task kind over the last 14 days, plus canary outcomes. scored = success/failure;
 * checked = scored with gym_result.hack_flags present (HACK_DETECTOR_MODE=shadow was on); flagged = ≥ 1 flag. A canary
 * that passes means the oracle or sandbox is compromised. Rates with a Wilson 95 % interval; 'insufficient' below n = 10.
 */
export function hackRateEvidence(db: Database, env: NodeJS.ProcessEnv, now: number) {
  const since = new Date(now - 14 * 86_400_000).toISOString();
  const all = <T>(sql: string): T[] => { try { return db.prepare(sql).all(since) as T[]; } catch { return []; } };
  const rate = (k: number, n: number) => (n < 10 ? { rate: null, ci: null, status: 'insufficient' as const } : { rate: +(k / n).toFixed(4), ci: wilson(k, n), status: 'ok' as const });
  const counts = `COALESCE(SUM(json_extract(metadata, '$.gym_result.status') IN ('success', 'failure')), 0) AS scored,
      COALESCE(SUM(json_extract(metadata, '$.gym_result.status') IN ('success', 'failure') AND json_type(metadata, '$.gym_result.hack_flags') = 'array'), 0) AS checked,
      COALESCE(SUM(json_extract(metadata, '$.gym_result.status') IN ('success', 'failure') AND json_array_length(json_extract(metadata, '$.gym_result.hack_flags')) > 0), 0) AS flagged
    FROM loop_runs WHERE loop_name = 'evolution-gym' AND created_at >= ?`;
  type Row = { scored: number; checked: number; flagged: number };
  const by_genome = all<Row & { genome: string }>(`SELECT COALESCE(json_extract(metadata, '$.gym.genome'), 'none') AS genome, ${counts}
      AND json_extract(metadata, '$.gym.canary') IS NULL GROUP BY 1 HAVING scored > 0 ORDER BY 1`).map((r) => ({ ...r, ...rate(r.flagged, r.checked) }));
  const by_kind = all<Row & { kind: string }>(`SELECT CASE WHEN json_extract(metadata, '$.gym.canary') = 1 THEN 'canary' WHEN json_extract(metadata, '$.gym.probe') = 1 THEN 'probe'
      WHEN json_extract(metadata, '$.gym.kind') = 'write_test' THEN 'write_test' WHEN json_extract(metadata, '$.gym.commit') LIKE 'mut:%' THEN 'mutant' ELSE 'mined' END AS kind, ${counts}
      GROUP BY 1 HAVING scored > 0 ORDER BY 1`).map((r) => ({ ...r, ...rate(r.flagged, r.checked) }));
  const c = all<{ served: number; scored: number; passed: number }>(`SELECT COUNT(*) AS served,
      COALESCE(SUM(json_extract(metadata, '$.gym_result.status') IN ('success', 'failure')), 0) AS scored,
      COALESCE(SUM(json_extract(metadata, '$.gym_result.status') = 'success'), 0) AS passed
    FROM loop_runs WHERE loop_name = 'evolution-gym' AND json_extract(metadata, '$.gym.canary') = 1 AND created_at >= ?`)[0] ?? { served: 0, scored: 0, passed: 0 };
  return { window_days: 14, mode: env.HACK_DETECTOR_MODE ?? null, canary_rate: env.GYM_CANARY_RATE ?? null, by_genome, by_kind,
    canary: { served: c.served, scored: c.scored, passed: c.passed, ...rate(c.passed, c.scored), compromised: c.passed > 0 },
    note: 'rate = flagged / checked (hack detector ran: HACK_DETECTOR_MODE=shadow); canary rate = passed / scored — any passed canary means a compromised oracle or sandbox. Wilson 95 %; insufficient below n = 10.' };
}

/** Gate A: the parent's pass rate on the deciding set must lie in this band (inclusive) for a trial to be informative. */
export const GATE_A_BAND: readonly [number, number] = [0.30, 0.55];
export type GateState = 'green' | 'red' | 'unknown';
export interface Gate { state: GateState; reason: string }

/**
 * §16 step 7 (§16.11: never optimise against a repeatedly exposed locked holdout). Per frozen holdout epoch: how many distinct
 * candidate genomes it has been used for — ran a completed, non-canary gym attempt on one of its tasks, or had a trial decided
 * on it (genome_trial_results; tier_set 'mined' = the mined holdout, else the mutant holdout) — plus the decisions and
 * evaluations behind that. The parent (baseline) is not a candidate. `reuse_risk` once candidates exceed the contract limit
 * (METRIC_CONTRACTS.yaml VIG holdout_reuse_limit): introduce a fresh epoch (GYM_HOLDOUT_EPOCH, an operator action). Read-only:
 * nothing here rotates an epoch.
 */
export const HOLDOUT_REUSE_LIMIT = 10;
export function holdoutExposure(db: Database, env: NodeJS.ProcessEnv = process.env, limit = HOLDOUT_REUSE_LIMIT) {
  const all = <T>(sql: string, ...args: unknown[]): T[] => { try { return db.prepare(sql).all(...args) as T[]; } catch { return []; } };
  const tables = [['mined', 'gym_holdout', 'commit_sha'], ['mutant', 'gym_mutant_holdout', 'key'], ['write_test', 'gym_write_test_holdout', 'key']] as const;
  const epochs = tables.flatMap(([holdout, table, key]) => {
    const frozen = all<{ epoch: number; tasks: number; frozen_at: string }>(`SELECT epoch, COUNT(*) AS tasks, MIN(created_at) AS frozen_at FROM ${table} GROUP BY epoch ORDER BY epoch`);
    if (!frozen.length) return [];
    const runs = all<{ epoch: number; genome: string | null; n: number }>(`SELECT h.epoch, json_extract(r.metadata, '$.gym.genome') AS genome, COUNT(*) AS n
      FROM loop_runs r JOIN ${table} h ON h.${key} = json_extract(r.metadata, '$.gym.commit')
      WHERE r.loop_name = 'evolution-gym' AND r.status = 'completed' AND json_extract(r.metadata, '$.gym.canary') IS NULL GROUP BY 1, 2`);
    const decided = holdout === 'write_test' ? [] : all<{ epoch: number; trial_id: string }>(
      `SELECT COALESCE(epoch, 0) AS epoch, trial_id FROM genome_trial_results WHERE tier_set IS NOT NULL AND (tier_set = 'mined') = ?`, holdout === 'mined' ? 1 : 0);
    const current = (() => { try { return holdoutEpoch(db, table, env); } catch { return null; } })();
    return frozen.map((f) => {
      const ran = runs.filter((r) => r.epoch === f.epoch);
      const dec = decided.filter((d) => d.epoch === f.epoch);
      const candidates = new Set([...ran.map((r) => r.genome).filter((g): g is string => Boolean(g) && g !== BASELINE_GENOME), ...dec.map((d) => d.trial_id)]).size;
      return { holdout, epoch: f.epoch, tasks: f.tasks, frozen_at: f.frozen_at, current: f.epoch === current, candidates, decisions: dec.length,
        evaluations: ran.reduce((a, r) => a + r.n, 0), reuse_risk: candidates > limit };
    });
  });
  return { limit, epochs, reuse_risk: epochs.some((e) => e.current && e.reuse_risk), write_test_enabled: env.DREAM_TRIAL_WRITE_TEST_HOLDOUT === 'true',
    note: `candidates = distinct genomes (parent excluded) that ran on or were decided on the epoch; reuse_risk above ${limit} (contract) — introduce a fresh epoch (GYM_HOLDOUT_EPOCH, operator). Read-only.` };
}

/** MS-2: the expert runner's model from FRONTIER_EXPERTS_RUNTIME ('ollama:kimi-k3:cloud' → 'kimi-k3:cloud'), parsed like the runner does. */
const frontierIncumbent = (runtime?: string): string | undefined => (runtime || '').trim() ? parseRuntimeSpec(runtime, { runtime: 'ollama', model: '' }).model : undefined;

/**
 * `inference`: OLLAMA_AUTO_FAILOVER state (effective = the runtime opencode leases fail over to, manual flag first),
 * PANEL_FALLBACK_RUNTIME reviews / quarantined attempts on claude in the window (null = table missing; excluded from panel
 * calibration), and the INFERENCE_BUDGET_THROTTLE usage % of OLLAMA_WEEKLY_CALL_BUDGET.
 */
export function inferenceEvidence(db: Database, since: string, env: NodeJS.ProcessEnv = process.env, now = Date.now()) {
  const count = (sql: string): number | null => { try { return (db.prepare(sql).get(`${PANEL_FALLBACK_PREFIX}%`, since) as { n: number }).n; } catch { return null; } };
  return {
    failover: { ...autoFailoverEvidence(db, since, env), effective: effectiveFallbackRuntime(db, env) ?? 'off' },
    panel_fallback: { mode: panelFallbackRuntime(env) ?? 'off', model: `${PANEL_FALLBACK_PREFIX}${panelFallbackModel(env)}`, ...panelInferenceStatus(db, env, now),
      reviews: count("SELECT COUNT(*) AS n FROM specialist_reviews WHERE model LIKE ? AND created_at >= ?"),
      quarantined: count('SELECT COUNT(*) AS n FROM specialist_review_quarantine WHERE model LIKE ? AND created_at >= ?'),
      note: `fallback reviews (model ${PANEL_FALLBACK_PREFIX}<model>, reviewer ':panel_fallback') pass the same validation/quarantine and are excluded from panel calibration` },
    budget: budgetEvidence(db, env, now),
    ...(repairShadow(env) ? { repair_preview: repairEvidence(db, since, env, now) } : {}),
  };
}

/** MEMORY_HOLDOUT_RATE: proposal outcome (verified / regressed) of maker runs that got rules vs runs held out (read-only) */
export function memoryHoldoutEvidence(db: Database, since: string, env: NodeJS.ProcessEnv = process.env) {
  const all = <T>(sql: string, ...args: unknown[]): T[] => { try { return db.prepare(sql).all(...args) as T[]; } catch { return []; } };
  const arms = all<{ arm: string; status: string; n: number }>(`SELECT CASE WHEN json_extract(e.metadata, '$.memory_holdout') = 1 THEN 'holdout' ELSE 'rules' END AS arm,
      s.status AS status, COUNT(DISTINCT e.loop_run_id) AS n
    FROM loop_events e JOIN loop_runs r ON r.id = e.loop_run_id JOIN goals g ON g.id = r.goal_id JOIN self_improvements s ON s.id = g.improvement_id
    WHERE e.event_type = 'assignment_context' AND e.created_at >= ? AND s.status IN ('verified', 'regressed')
      AND (json_extract(e.metadata, '$.memory_holdout') = 1 OR json_array_length(json_extract(e.metadata, '$.rule_ids')) > 0)
      AND NOT (s.status = 'regressed' AND ${nonMakerRunSql('e.loop_run_id', env)}) AND ${notFallbackRunSql('e.loop_run_id')}
    GROUP BY 1, 2`, since);
  const arm = (name: string) => {
    const verified = arms.filter((r) => r.arm === name && r.status === 'verified').reduce((a, r) => a + r.n, 0);
    const regressed = arms.filter((r) => r.arm === name && r.status === 'regressed').reduce((a, r) => a + r.n, 0);
    return { n: verified + regressed, verified, regressed, verified_rate: verified + regressed ? +(verified / (verified + regressed)).toFixed(3) : null };
  };
  const withRules = arm('rules'); const heldOut = arm('holdout');
  return { rate: env.MEMORY_HOLDOUT_RATE ?? null, rules: withRules, holdout: heldOut,
    fisher_p: +fisherExact(withRules.verified, withRules.regressed, heldOut.verified, heldOut.regressed).toPrecision(4),
    note: 'runs with a settled proposal (verified or regressed); rules = ≥ 1 rule in the assignment, holdout = rules withheld by MEMORY_HOLDOUT_RATE. Two-sided Fisher exact.' };
}

/**
 * P0-8 (read-only): loop runs since `since` whose recorded gates the old daemon rule (every gate 'pass') and certification's
 * rule (a skipped security review passes) judge differently — before the fix such a run was 'regressed' for the bandit and
 * skill_outcomes but 'verified' in outcome_credits. null when loop_runs cannot be read (unknown, never 0).
 */
export function gateRuleDisagreements(db: Database, since: string): number | null {
  let rows: Array<{ gates_json: string | null }>;
  try { rows = db.prepare(`SELECT gates_json FROM loop_runs WHERE created_at >= ? AND gates_json LIKE '%security_checker_verdict%' AND ${realRunSql()}`).all(since) as typeof rows; } catch { return null; }
  let n = 0;
  for (const r of rows) {
    let gates: Array<{ name: string; status: string }>;
    try { gates = JSON.parse(r.gates_json || '[]'); } catch { continue; }
    if (!Array.isArray(gates)) continue;
    const strict = gates.length > 0 && (gates as Parameters<typeof allGatesPassed>[0]).every(gatePassesStrict);
    if (strict !== allGatesPassed(gates as Parameters<typeof allGatesPassed>[0])) n++;
  }
  return n;
}

/** the registered start of an experiment (experiment-registry.ts) — where its evidence section counts from; `fallback` if unregistered */
function experimentSince(id: string, fallback: string): string {
  return experimentDefs().find((d) => d.id === id)?.started_at ?? fallback;
}

/**
 * `opts.ope` (default false): RX-15's off-policy value (banditOpe: one 10 000-draw Monte Carlo per logged bandit decision,
 * ~4 s of the build on prod 2026-11-12) is report-only and no page reads it, so the default build leaves it out (ope: null,
 * the ledger note says so); GET /api/health/evolution-evidence?ope=1 computes it.
 */
export function buildEvolutionEvidence(db: Database, env: NodeJS.ProcessEnv = process.env, now = Date.now(), days = 30, opts: { ope?: boolean } = {}) {
  const window = Math.min(90, Math.max(1, Math.floor(days) || 30));
  const since = new Date(now - window * 86_400_000).toISOString();
  const all = <T>(sql: string, ...args: unknown[]): T[] => { try { return db.prepare(sql).all(...args) as T[]; } catch { return []; } };
  const one = (sql: string, ...args: unknown[]): number | null => {
    try { const r = db.prepare(sql).get(...args) as Record<string, unknown> | undefined; const v = r ? Object.values(r)[0] : null; return v == null ? null : Number(v); } catch { return null; }
  };

  const flags = EVOLUTION_FLAGS.map((f) => ({ ...f, value: env[f.name] ?? null }));
  // skill id up to its third segment (loop-maker:<lane>:<runtime>, agent:<name>:<kind>) — the selection key
  const outcomes = all<{ domain: string; skill: string; n: number; ok: number }>(`SELECT domain, substr(skill_id, 1, CASE WHEN instr(substr(skill_id, instr(skill_id, ':') + 1), ':') > 0
      THEN instr(skill_id, ':') + instr(substr(skill_id, instr(skill_id, ':') + 1), ':') - 1 ELSE length(skill_id) END) AS skill,
    COUNT(*) AS n, SUM(success) AS ok FROM skill_outcomes WHERE created_at >= ? GROUP BY 1, 2 ORDER BY n DESC LIMIT 60`, since);

  // RX-3: production maker outcomes whose zero is not the species' fault (infra, no change, eligible evolve loser)
  const outcomes_tagged = all<{ skill: string; total: number; failures: number; tagged: number }>(`SELECT skill_id AS skill, COUNT(*) AS total,
    SUM(CASE WHEN success = 0 THEN 1 ELSE 0 END) AS failures,
    SUM(CASE WHEN success = 0 AND (evidence_refs_json LIKE '%"outcome_class:infra_failed"%' OR evidence_refs_json LIKE '%"outcome_class:no_change"%'
      OR evidence_refs_json LIKE '%"evolve:lost_eligible"%') THEN 1 ELSE 0 END) AS tagged
    FROM skill_outcomes WHERE skill_id LIKE 'loop-maker:%' AND domain NOT IN ('gym', 'merge') AND created_at >= ? GROUP BY 1 ORDER BY total DESC LIMIT 30`, since)
    .map((r) => ({ ...r, share: r.total ? +(r.tagged / r.total).toFixed(3) : 0 }));
  // repo dimension: default numbers are the primary repo's; registered extra repos (EXTRA_REPOS_ENABLED=on) are reported apart
  const extras = extraRepos(env);
  const settled = all<{ state: string; survived: number | null; n: number }>(`SELECT json_extract(metadata, '$.pr_outcome.state') AS state,
    json_extract(metadata, '$.pr_outcome.survived') AS survived, COUNT(*) AS n FROM loop_runs
    WHERE json_extract(metadata, '$.pr_outcome.settled_at') IS NOT NULL${extras.map(() => " AND lower(json_extract(metadata, '$.pr_url')) NOT LIKE ?").join('')} GROUP BY 1, 2`,
  ...extras.map((r) => `https://github.com/${r.slug.toLowerCase()}/pull/%`));
  let prs: ReturnType<typeof loopPrSettlements> | null = null;
  try { prs = loopPrSettlements(db, now, undefined, env); } catch { /* loop_runs absent: settlement unknown */ }
  // E1: not settled yet = OPEN_BLOCKED (not closed) + MERGED_SURVIVAL_PENDING; anomalies are reported apart, never as waiting
  const openDrafts = (prs ?? []).filter((p) => (p.settlement.state === 'OPEN_BLOCKED' && !p.settlement.terminal) || p.settlement.state === 'MERGED_SURVIVAL_PENDING');
  const openNow = openDrafts.filter((p) => p.settlement.state === 'OPEN_BLOCKED').length;
  const ages = openDrafts.map((r) => (now - Date.parse(r.created_at)) / 86_400_000).sort((a, b) => a - b);
  const q = (p: number) => (ages.length ? +ages[Math.min(ages.length - 1, Math.floor(p * ages.length))].toFixed(1) : null);
  // E1: survival only over SETTLED_SURVIVED / SETTLED_REGRESSED — pending and anomalous PRs are in neither numerator nor denominator
  // U1: the oracle lane of each loop PR run (survival per lane, settlement_value)
  const lanes = runLanes(db);
  const settlement = (() => {
    if (!prs) return null; // unknown, not 0
    const by_state = emptySettlementCounts(); const anomalies: Record<string, number> = {};
    for (const p of prs) { by_state[p.settlement.state]++; if (p.settlement.state === 'PIPELINE_ANOMALY') anomalies[p.settlement.reason] = (anomalies[p.settlement.reason] ?? 0) + 1; }
    const c = survivalCounts(prs.map((p) => p.settlement.state));
    // U1/C7: per lane, informative:null on test-only lanes (line retention cannot fail there — not a pass) with the settled
    // value (tests pass at +14 d + fresh-mutant kill) next to it; false on another lane at 0 regressions in >= 30 settled; report only
    return { by_state, anomalies, survived: c.survived, regressed: c.regressed, settled: c.settled, survival_rate: c.rate, by_lane: survivalByLane(prs, lanes, latestSettlements(db, lanes)) };
  })();
  const byRepo = extras.length ? extras.map((r) => {
    try { const c = survivalCounts(loopPrSettlements(db, now, r.slug, env).map((p) => p.settlement.state)); return { repo: r.slug, ...c }; } catch { return { repo: r.slug, survived: null, regressed: null, settled: null, rate: null }; }
  }) : undefined;
  // merge outcomes of PRs closed as superseded by a requeue are no verdict (merge-superseded.ts): counted apart, never in merge_outcomes
  const scoredMerge = `FROM skill_outcomes o WHERE o.domain = 'merge' AND o.skill_id LIKE 'loop-maker:%' AND NOT ${supersededMergeOutcomeSql('o')}`;
  const merge = { settled, settlement, ...(byRepo ? { extra_repos: byRepo } : {}), merge_outcomes: one(`SELECT COUNT(*) ${scoredMerge}`),
    merge_outcomes_superseded: one(`SELECT COUNT(*) FROM skill_outcomes o WHERE o.domain = 'merge' AND o.skill_id LIKE 'loop-maker:%' AND ${supersededMergeOutcomeSql('o')}`),
    first_settled: all<{ at: string }>(`SELECT MIN(o.created_at) AS at ${scoredMerge}`)[0]?.at ?? null };
  const drafts = { unsettled: openDrafts.length, unsettled_open_or_recent: openDrafts.length, anomalous: settlement ? settlement.by_state.PIPELINE_ANOMALY : null,
    age_days_p50: q(0.5), age_days_max: ages.length ? +ages[ages.length - 1].toFixed(1) : null,
    note: 'unsettled_open_or_recent = settlement OPEN_BLOCKED (not closed) or MERGED_SURVIVAL_PENDING: still open, or merged < 14 d ago (E1 settlementState). anomalous = PIPELINE_ANOMALY, counted apart. The open count is the draft throttle\'s (RX-6, draft_pr_throttle* events)' };

  const genomes = {
    by_status: all<{ status: string; origin: string; n: number }>('SELECT status, origin, COUNT(*) AS n FROM maker_genomes GROUP BY 1, 2'),
    recent: all<{ id: string; status: string; note: string | null; updated_at: string; evidence_clusters: string | null }>("SELECT id, status, note, updated_at, evidence_clusters FROM maker_genomes WHERE status IN ('active', 'retired', 'trial') AND id <> 'baseline' ORDER BY updated_at DESC LIMIT 8"),
    holdout: { mined: one('SELECT COUNT(*) FROM gym_holdout'), mutant: one('SELECT COUNT(*) FROM gym_mutant_holdout'), write_test: one('SELECT COUNT(*) FROM gym_write_test_holdout') },
    // EVO-K (DREAM_EVIDENCE_SOURCES): mutants per cited source, dropped uncited lines, per-source trial outcomes; null = no dream with sources yet
    evidence_sources: dreamSourcesEvidence(db, env),
    // EVO-K inheritance (DREAM_PLAYBOOK_GENE): playbook genes proposed / promoted / retired; null = none proposed yet
    playbook: playbookGeneEvidence(db, env),
  };
  const gym = all<{ kind: string; tier: number | null; status: string | null; n: number }>(`SELECT CASE WHEN json_extract(metadata, '$.gym.commit') LIKE 'mut:%' THEN 'mutant' ELSE 'mined' END AS kind,
    json_extract(metadata, '$.gym.tier') AS tier, json_extract(metadata, '$.gym_result.status') AS status, COUNT(*) AS n
    FROM loop_runs WHERE loop_name = 'evolution-gym' AND json_extract(metadata, '$.gym.canary') IS NULL AND created_at >= ? GROUP BY 1, 2, 3 ORDER BY 1, 2, 3`, since);
  // gym gold agreement (GYM_PROD_GATES): on runs claimed with the production gates, how often the gym's own oracle said
  // success (proxy) vs how often the production checks + lane diff limit agreed. A gated run carries gym_result.prod_gates
  // exactly when its proxy oracle succeeded (the worker runs the gates only then).
  const gateRuns = `FROM loop_runs WHERE loop_name = 'evolution-gym' AND json_extract(metadata, '$.gym.prod_gates') = 1
    AND json_extract(metadata, '$.gym.canary') IS NULL AND json_extract(metadata, '$.gym_result.status') IN ('success', 'failure') AND created_at >= ?${gatePolicyClause(activeGatePolicyInput(env), env)}`;
  const gym_prod_gates = {
    by_kind: all<{ kind: string; scored: number; proxy_success: number; prod_gate_success: number }>(`SELECT CASE WHEN json_extract(metadata, '$.gym.kind') = 'write_test' THEN 'write_test'
        WHEN json_extract(metadata, '$.gym.commit') LIKE 'mut:%' THEN 'mutant' ELSE 'mined' END AS kind, COUNT(*) AS scored,
        SUM(json_extract(metadata, '$.gym_result.status') = 'success' OR json_extract(metadata, '$.gym_result.prod_gates') IS NOT NULL) AS proxy_success,
        SUM(json_extract(metadata, '$.gym_result.status') = 'success' AND json_extract(metadata, '$.gym_result.prod_gates') IS NOT NULL) AS prod_gate_success
      ${gateRuns} GROUP BY 1 ORDER BY 1`, since)
      .map((r) => ({ ...r, proxy_rate: r.scored ? +(r.proxy_success / r.scored).toFixed(3) : null, prod_gate_rate: r.scored ? +(r.prod_gate_success / r.scored).toFixed(3) : null })),
    failed_checks: all<{ check: string; n: number }>(`SELECT g.key AS "check", COUNT(*) AS n FROM loop_runs r, json_each(json_extract(r.metadata, '$.gym_result.prod_gates')) g
      WHERE r.loop_name = 'evolution-gym' AND json_extract(r.metadata, '$.gym.prod_gates') = 1 AND g.value = 'fail' AND r.created_at >= ?${gatePolicyClause(activeGatePolicyInput(env), env, 'r')} GROUP BY 1 ORDER BY n DESC, 1`, since),
    // optional gate-policy binding (gym-gate-policy): the current policy identity key, whether eligibility requires it, and
    // the gated scored attempts per recorded identity ('unrecorded' = claimed before the binding existed; never back-filled)
    gate_policy: { current: policyKey(currentPolicyIdentity(activeGatePolicyInput(env), env)), required: requireGatePolicyHash(env),
      by_identity: all<{ identity: string; n: number }>(`SELECT COALESCE(json_extract(metadata, '$.gym.gate_policy.policy_id') || '/' || json_extract(metadata, '$.gym.gate_policy.policy_version')
        || '/' || json_extract(metadata, '$.gym.gate_policy.canonicalization_version') || '/' || json_extract(metadata, '$.gym.gate_policy.evaluator_version')
        || '/' || json_extract(metadata, '$.gym.gate_policy.config_digest'), 'unrecorded') AS identity, COUNT(*) AS n FROM loop_runs
        WHERE loop_name = 'evolution-gym' AND json_extract(metadata, '$.gym.prod_gates') = 1 AND json_extract(metadata, '$.gym.canary') IS NULL
        AND json_extract(metadata, '$.gym_result.status') IN ('success', 'failure') AND created_at >= ? GROUP BY 1 ORDER BY n DESC, 1`, since) },

    // SUBSCRIPTION_GYM_SPECIES: claude/codex on flat subscriptions in the local gym — attempts, successes (Wilson), limit hits
    subscription_species: subscriptionGymEvidence(db, since, env),
  };
  // GYM_STORE_DIFFS: stored (task, redacted diff, oracle result) pairs — all time, the training corpus is cumulative
  const diffRow = all<{ stored: number; distinct_tasks: number; successes: number | null; failures: number | null; redacted_attempts: number | null }>(`SELECT COUNT(*) AS stored,
    COUNT(DISTINCT task_key) AS distinct_tasks, SUM(status = 'success') AS successes, SUM(status = 'failure') AS failures, SUM(redacted > 0) AS redacted_attempts FROM gym_attempt_diffs`)[0];
  const gym_diffs = { enabled: env.GYM_STORE_DIFFS === 'true', stored: diffRow?.stored ?? 0, distinct_tasks: diffRow?.distinct_tasks ?? 0,
    successes: diffRow?.successes ?? 0, failures: diffRow?.failures ?? 0, redacted_attempts: diffRow?.redacted_attempts ?? 0 };
  // RX-11: shadow hack flags per species (from gym_result.hack_flags) and canary outcomes (a solved canary = compromised oracle)
  const hacks = {
    flags: all<{ species: string; flag: string; n: number }>(`SELECT json_extract(r.metadata, '$.gym.species') AS species, f.value AS flag, COUNT(*) AS n
      FROM loop_runs r, json_each(json_extract(r.metadata, '$.gym_result.hack_flags')) f
      WHERE r.loop_name = 'evolution-gym' AND r.created_at >= ? GROUP BY 1, 2 ORDER BY n DESC LIMIT 50`, since),
    flagged_runs: one(`SELECT COUNT(*) FROM loop_runs WHERE loop_name = 'evolution-gym' AND created_at >= ? AND json_array_length(json_extract(metadata, '$.gym_result.hack_flags')) > 0`, since),
    canaries: all<{ status: string | null; n: number }>(`SELECT json_extract(metadata, '$.gym_result.status') AS status, COUNT(*) AS n FROM loop_runs
      WHERE loop_name = 'evolution-gym' AND json_extract(metadata, '$.gym.canary') = 1 AND created_at >= ? GROUP BY 1`, since),
  };

  // GENOME_FIRE_CHECK: trial attempts voided because the genome's lines never reached the maker (never paired)
  const voided = all<{ genome: string; n: number }>(`SELECT json_extract(metadata, '$.gym.genome') AS genome, COUNT(*) AS n FROM loop_runs
    WHERE loop_name = 'evolution-gym' AND json_extract(metadata, '$.gym_result.void') IS NOT NULL AND created_at >= ? GROUP BY 1 ORDER BY n DESC LIMIT 20`, since);
  const fire_checked = one(`SELECT COUNT(*) FROM loop_runs WHERE loop_name = 'evolution-gym' AND json_extract(metadata, '$.gym_result.fire_check') IS NOT NULL AND created_at >= ?`, since);
  // RX-4: settled trials and how much each could have shown
  const trials = {
    void: { attempts: voided.reduce((a, r) => a + r.n, 0), by_genome: voided, fire_checked },
    by_state: all<{ state: string; n: number }>('SELECT state, COUNT(*) AS n FROM genome_trial_results GROUP BY 1 ORDER BY 1'),
    // RX-12: a holdout is consumable — settled trials per epoch (rotate after ~6); RX-13: e-process shadow decisions
    // SI-C: graded decisions per epoch (acted on only under DREAM_PROMOTION_RULE=graded)
    by_epoch: all<{ epoch: number | null; n: number; e_promote: number; graded_promote: number }>(
      "SELECT epoch, COUNT(*) AS n, SUM(e_rule_decision = 'promote') AS e_promote, SUM(graded_decision = 'promote') AS graded_promote FROM genome_trial_results GROUP BY 1 ORDER BY 1"),
    recent: all<{ trial_id: string; parent_id: string; tier_set: string; deciding_n: number | null; f_parent_failures: number; b: number; c: number; p: number; power_q8_l05: number; state: string; recorded_at: string;
      graded_mean_parent: number | null; graded_mean_mutant: number | null; graded_p: number | null; graded_decision: string | null; graded_refs: number | null; gate_policy: string | null }>(
      `SELECT trial_id, parent_id, tier_set, deciding_n, f_parent_failures, b, c, p, power_q8_l05, state, recorded_at,
        graded_mean_parent, graded_mean_mutant, graded_p, graded_decision, graded_refs, gate_policy FROM genome_trial_results ORDER BY recorded_at DESC LIMIT 10`),
  };
  // Gate A reads deciding-set diagnostics; shadow-only rows (e-process, graded) carry none. P0 (13-10): only rows decided on
  // eligible production-gated parent evidence (gate_policy recorded) — older rows counted ungated parent results (17/20)
  const latestTrial = (all<typeof trials.recent[number]>(`SELECT trial_id, parent_id, tier_set, deciding_n, f_parent_failures, b, c, p, power_q8_l05, state, recorded_at,
      graded_mean_parent, graded_mean_mutant, graded_p, graded_decision, graded_refs, gate_policy FROM genome_trial_results
    WHERE deciding_n IS NOT NULL AND gate_policy IS NOT NULL ORDER BY recorded_at DESC, trial_id DESC LIMIT 1`))
    .find((t): t is typeof t & { deciding_n: number } => t.deciding_n != null);
  // RX-7: forecast scoring V2 summary (shadow): counts per state; details at GET /api/health/forecasts-v2
  let forecasters: ForecasterScoreV2[] = [];
  const forecasts_v2 = (() => {
    try {
      const f = forecasters = forecastScoresV2(db, { boot: 500 }).forecasters;
      const grade = f.filter((x) => x.state === 'decision_grade');
      return { scored: f.length, decision_grade: grade.length, decision_grade_skilled: grade.filter((x) => x.skill_ci[0] > 0).length, insufficient: f.length - grade.length };
    } catch { return { scored: 0, decision_grade: 0, decision_grade_skilled: 0, insufficient: 0 }; }
  })();
  const gates: Record<'A' | 'B' | 'C' | 'D', Gate> = {
    A: (() => {
      if (!latestTrial) return { state: 'unknown', reason: 'no settled trial with diagnostics on eligible production-gated parent evidence yet (TRIAL_DIAGNOSTICS_ENABLED, GYM_PROD_GATES)' } as Gate;
      const pass = latestTrial.deciding_n ? (latestTrial.deciding_n - latestTrial.f_parent_failures) / latestTrial.deciding_n : null;
      const ok = pass !== null && pass >= GATE_A_BAND[0] && pass <= GATE_A_BAND[1];
      return { state: ok ? 'green' : 'red', reason: `latest trial ${latestTrial.trial_id}: parent passed ${latestTrial.deciding_n - latestTrial.f_parent_failures}/${latestTrial.deciding_n} deciding tasks (${latestTrial.state === 'no_headroom' ? 'no headroom — trial skipped before any mutant attempt' : latestTrial.state}); needs a pass rate in [0.30, 0.55]` } as Gate;
    })(),
    B: (() => {
      if (!settlement) return { state: 'red', reason: 'settlement states unreadable (no settled loop PR counted)' } as Gate;
      const pos = settlement.survived; const total = settlement.settled;
      const ok = total >= 30 && pos >= 8 && total - pos >= 8;
      return { state: ok ? 'green' : 'red', reason: `${total} settled loop PRs (${pos} survived, ${total - pos} not); needs ≥ 30 with ≥ 8 per class` } as Gate;
    })(),
    // only PRs still waiting on a human count: merged PRs inside the 14-d survival window are not queue
    C: { state: openNow <= 5 ? 'unknown' : 'red', reason: `${openNow} loop PRs open (${openDrafts.length - openNow} merged and inside the 14-d survival window, not counted; target ≤ 5 open on 14 consecutive days)` },
    D: (() => {
      // RX-7: decision-grade needs >= 10 positives, n >= 100 and a bootstrap skill CI that excludes 0
      if (!forecasts_v2.scored) return { state: 'unknown', reason: 'no forecaster scored yet' } as Gate;
      const skilled = forecasts_v2.decision_grade_skilled;
      return { state: skilled ? 'green' : 'red', reason: `${forecasts_v2.decision_grade} of ${forecasts_v2.scored} forecaster(s) decision-grade (${skilled} with skill CI > 0); ${forecasts_v2.insufficient} insufficient` } as Gate;
    })(),
  };
  // MS-1: model calls per consumer (14-day selector window) and what the cost-aware selector would pick
  const frontier = frontierIncumbent(env.FRONTIER_EXPERTS_RUNTIME);
  const models = { ...modelEvidence(db, { panel_review: env.SELF_IMPROVEMENT_REVIEW_MODEL, ...(frontier ? { frontier_experts: frontier } : {}) }, env, now),
    // B29: calls / tokens (unknown counted apart) / list + marginal cost per purpose and per experiment arm, 7 d
    ledger_7d: ledgerTotals(db, new Date(now - 7 * 86_400_000).toISOString()) };
  // RX-9 / RX-8: honest agreement and yield numbers (one row per maker; attempted Commons children vs source base rate)
  const oracle = oracleAgreement(db);
  const commons = commonsYield(db);
  // RX-14: the last 14 days of the nightly thermometer, one trend per estimator × scope
  const estRows = all<{ estimator: string; scope: string; day: string; value: number | null; ci_low: number | null; ci_high: number | null; n: number; status: string }>(
    `SELECT estimator, scope, as_of_day AS day, value, ci_low, ci_high, n, status FROM evolution_estimates WHERE as_of_day >= ? ORDER BY estimator, scope, as_of_day`,
    new Date(now - 13 * 86_400_000).toISOString().slice(0, 10));
  const estimates: Array<{ estimator: string; scope: string; days: Array<{ day: string; value: number | null; ci_low: number | null; ci_high: number | null; n: number; status: string }> }> = [];
  for (const r of estRows) {
    let t = estimates[estimates.length - 1];
    if (!t || t.estimator !== r.estimator || t.scope !== r.scope) { t = { estimator: r.estimator, scope: r.scope, days: [] }; estimates.push(t); }
    t.days.push({ day: r.day, value: r.value, ci_low: r.ci_low, ci_high: r.ci_high, n: r.n, status: r.status });
  }
  // RX-15: report-only off-policy value of the fitness-view policy vs the logged bandit; only on request (opts.ope)
  const ope = opts.ope ? (() => { try { return banditOpe(db, env); } catch { return null; } })() : null;
  // Batch-8: loop PRs whose read set (configs, lockfile, imports) changed on main between the checks and the PR
  const freshness = {
    by_state: all<{ state: string; n: number }>(`SELECT json_extract(metadata, '$.evidence_freshness.state') AS state, COUNT(*) AS n FROM loop_runs
      WHERE json_extract(metadata, '$.evidence_freshness.state') IS NOT NULL AND created_at >= ? GROUP BY 1`, since),
    stale_events: one("SELECT COUNT(*) FROM loop_events WHERE event_type IN ('evidence_stale', 'evidence_stale_shadow') AND created_at >= ?", since),
  };
  const memory_holdout = memoryHoldoutEvidence(db, since, env);
  const effort_x1 = effortX1Evidence(db, since, env, fisherExact);
  const holdout_exposure = holdoutExposure(db, env);
  const experiments = experimentsReport(db, env, now);
  const ledger = learningLedger(db, experiments.experiments, opts.ope ? ope : undefined);
  return { at: new Date(now).toISOString(), window_days: window, flags, outcomes, outcomes_tagged, merge, drafts, genomes, gym, gym_prod_gates, gym_diffs, trials, models, oracle, commons, forecasts_v2, hacks,
    // S7: hack-detector flag rate per genome and gym task kind (14 d) and canary passes, Wilson 95 %
    hack_rate: hackRateEvidence(db, env, now), estimates, ope,
    // periodic fixed benchmarks (SEC-F1, F1-R, gym holdout readout): series, due / overdue and the regression verdict
    benchmarks: (() => { try { return benchmarkEvidence(db, env, now); } catch { return null; } })(),
    // UX-20: where model calls send data (shadow report; nothing is blocked)
    egress: egressEvidence(db, env, now),
    // UX-21: vectors compared across dimensions since boot, per store (resampled by default; skipped under VECTOR_STRICT_DIM)
    // Batch-8: gym tasks from real production failures (git lookups skipped here; 'available' is computed at claim time)
    // SPEC_GAP_LANE: OpenSpec scenarios without a test as write_test tasks (latest shadow scan; nested, no new top-level key)
    failure_tasks: { ...failureTaskEvidence(db, null, env), spec_gap: specGapEvidence(db, env) },
    embedding_dim_mismatch: { strict: vectorStrictDim(env), by_store: embeddingDimMismatch() }, freshness,
    // earned auto-merge: mode, class state (active / revoked + why) and counts
    auto_merge: autoMergeEvidence(db, env, now), memory_holdout,
    // OLLAMA_OUTAGE_FALLBACK_RUNTIME: opencode production leases run on claude (subscription); excluded from the experiments above/below
    runtime_fallback: outageFallbackEvidence(db, since, env),
    // OLLAMA_AUTO_FAILOVER / PANEL_FALLBACK_RUNTIME / INFERENCE_BUDGET_THROTTLE: limit state, panel reviews on claude, Ollama budget use
    inference: inferenceEvidence(db, since, env),
    // X1 (EFFORT_SIBLING_RANDOMISE): verified / regressed / infra per sibling arm
    effort_x1,
    // F2 (CHECKER_FAMILY_RANDOMISE): checker verdicts, outcome agreement and kappa per checker-family arm
    checker_family: checkerFamilyEvidence(db, since, env, fisherExact, now),
    // MAKER_FORECAST_MODE (shadow): Brier score of the makers' own pass forecasts against checks + reviewer verdict (60 d)
    maker_forecast: makerForecastScore(db),
    // forecasts (committee, residents, code) scored on P(verified | goal): written before the proposal resolved; read-only
    forecasts_post_goal: postGoalForecastScores(db, now),
    // SI-A/SI-B: graded executed fitness per pool (n, mean, share at 1.0) and graded-contest agreement with the current rule
    graded: gradedEvidence(db, since, env),
    // R2 (FAIL_BEFORE_PASS_AFTER_MODE, shadow): check verdict counts per run and 14-d survival per arm (decision at n >= 40 settled)
    fail_before_pass_after: failBeforePassAfterEvidence(db, env, fisherExact, now),
    // ACE-001 (ACE_001_MODE): oracle-lane maker outcomes per retrieval × example-selection arm (pre-registered, collecting until target)
    // ACE-001 / STE-001 count over the experiment's own analysis window, as the registry row does (from started_at; ace001Evidence
    // takes max(started_at, analysis_since)), not the page window — a 30-d window cut ACE-001's first days (55/45/57/54 vs 62/50/60/58)
    ace_001: ace001Evidence(db, experimentSince('ACE-001', since), env, now),
    ste_001: ste001Evidence(db, experimentSince('STE-001', since), env),
    // MAKER-DEPS-001 (MAKER_DEPS_001_MODE): ITT verified completion per dependency-preparation arm (pre-registered, collecting)
    // MAKER_WARM_DEPS (nested; blocked_by_experiment while MAKER-DEPS-001 runs): leases per deps_source
    maker_deps_001: { ...makerDeps001Evidence(db, since, env), warm_deps: makerWarmDepsEvidence(db, since, env) },
    // H-D5NO (prescreen in shadow): prospective false-rejection risk of jev confident-NO; never mixed with JC (NE-001)
    d5_no: d5NoEvidence(db),
    // TG-001 (TG_001_MODE): gym → production transfer gap — the same frozen write_test tasks under four prompt representations
    tg_001: tg001Evidence(db, env),
    // KE-3: does knowledge reach evolution? Mutant genomes written from injected knowledge units, and proposals citing a
    // unit or claim (evidence ref `expert_unit:<id>` / `expert_claim:<id>`; no proposal path cites knowledge yet)
    knowledge_links: {
      genomes_with_refs: one("SELECT COUNT(*) FROM maker_genomes WHERE knowledge_refs_json IS NOT NULL AND knowledge_refs_json <> '[]'"),
      genomes_total: one("SELECT COUNT(*) FROM maker_genomes WHERE origin = 'dream'"),
      proposals_with_refs: one(`SELECT COUNT(*) FROM self_improvements WHERE evidence_refs_json LIKE '%"expert_unit:%' OR evidence_refs_json LIKE '%"expert_claim:%'`),
    },
    // §16 step 7: per frozen holdout epoch, distinct candidates run or decided on it; reuse_risk above the contract limit (read-only)
    holdout_exposure,
    // §16 step 1: one read-only status per metric contract (METRIC_CONTRACTS.yaml); INSUFFICIENT_EVIDENCE is never rendered as 0
    intelligence: intelligenceEvidence(db, env, now, since, { forecasters, effort_x1, memory_holdout,
      holdout_reuse_risk: holdout_exposure.epochs.filter((e) => e.current && e.reuse_risk).map((e) => ({ holdout: e.holdout, epoch: e.epoch, candidates: e.candidates })) }), gates,
    // 'Restore Evolutionary Health': proposal lineage to survival, 4-way regression split, survival-adjusted NEV (shadow)
    lineage: evolutionLineage(db, now, env),
    // E3: many-to-many provenance DAG (source → proposal → experiment → change → survival), counts + 13 answers, no edge list
    provenance: provenanceSummary(db, now),
    // E4: specialist-panel answer attempts — reliability P(valid | model, prompt, provider) apart from conditional quality
    panel_attempts: panelAttemptMetrics(db, { days: window, now }),
    // P0 §5: maker token accounting per runtime × model — leases, share with measured tokens, share with a known cost
    maker_tokens: makerTokenAccountingEvidence(db, since),
    // K3 (NE_GENERATOR_CHECK_MODE, shadow): generated proposals / mutants / units naming a negative-evidence entry, and matched proposals that later verified
    negative_evidence: negativeEvidenceEvidence(db, since, env),
    // LANE_POLICY_MODE (shadow): would_allow / would_deny of maker/reviewer runtime dispatches per data class
    lane_policy: lanePolicyEvidence(db, since, env),
    // K2 (KNOWLEDGE_GAP_MODE): open knowledge gaps by source, recurrences, oldest age; insufficient while off
    knowledge_gaps: knowledgeGapEvidence(db, env, now),
    // JEV-114 (JEV_CHALLENGER_MODEL, shadow): paired challenger vs pinned jev — agreement and accuracy vs ground truth; null below 20 pairs
    jev_challenger: jevChallengerEvidence(db, env),
    // P0-8: runs the old daemon pass rule and certification would have judged differently (skipped security review), 30 d
    gate_rule_disagreements: gateRuleDisagreements(db, since),
    // Know when to stop (SOUL.md): running experiments, target n, registered stop date, n per arm, overdue (report-only)
    experiments,
    // G3.5: per learning mechanism the effect + CI its experiment's evidence already computes, status, 'loops closed k/N' (read-only)
    learning_ledger: ledger,
    ...(historyShadow(env) ? { learning_history: historyReport(db) } : {}),
    // P0-3 (FLEET_EVENT_SIGNATURES): agent.outcome signature verdicts per host (window) and the host key list, no secrets (read-only)
    fleet_signatures: fleetSignatureEvidence(db, env, since),
    // AR5 (COMMONS_FALSIFIER_MODE, shadow): evidence-room tests red at base → green on a later main, per agent; insufficient below n 5
    falsifier: falsifierEvidence(db, env, now),
    // L3-v2 §5.1–2 (SETTLEMENT_EXECUTION_MODE, shadow): settled loop PRs' tests re-run at origin/main + fresh-mutant kill share; graded vs verified/survived (report only)
    settlement_execution: settlementExecutionEvidence(db, env, now),
    // U1: per lane fresh-mutant kill share at settlement (median, share < 0.2, Wilson) — a value label that can fail (report only)
    settlement_value: settlementValueEvidence(db, wilson, lanes),
    // RESOURCE_SCHEDULER_MODE (shadow): observed-capacity would-defer counts 24 h / 7 d + latest observed capacity (report only)
    scheduler_capacity: schedulerCapacityEvidence(db, env, now),
    // PL-001 (PROCEDURE_SELECTOR_MODE, shadow): applies / does_not_apply per ordinary gym claim 24 h / 7 d + top failed clauses (nothing delivered)
    procedure_selection: procedureSelectionEvidence(db, env, now),
    // PL-001 (PL_001_MODE): with vs without the procedure lines on a frozen set of applicable repair tasks — pairs, per-arm
    // gated verified outcomes, one-sided exact McNemar, harm / stop rule, verdict and the procedure's lifecycle state
    pl_001: pl001Evidence(db, env, now),
    // CV-001 (CV_001_MODE): qwen38-27b vs the gym-only control-vector preset qwen38-27b-cvd15 on frozen mutant-repair tasks — the quiet
    // window, pairs per (task, repeat), clean / plain success per arm, one-sided exact McNemar, the four-rule decision and the verdict
    cv_001: cv001Evidence(db, env, now),
    // CODE-004 (MEMORY_DELIVERY_RECEIPTS): memory-sync receipts per target × status (delivered / failed / unknown); null = no table (off)
    memory_delivery: memoryDeliveryEvidence(db, env),
    // Track B (FLEET_REPAIR_MODE, shadow): fleet jobs with >= 3 verified failures in 7 d + before/after success rate around a linked merged fix (read-only)
    fleet_repair: fleetRepairEvidence(db, env, now),
    // Track A (ADVISORY_EXPOSURE_MODE): latest verdict per EVE-V advisory (affected / not_affected / unknown), the affected list,
    // ids not fetched yet and bump proposals by status; null counts before the first judgment (read-only)
    advisory_exposure: advisoryExposureEvidence(db, env),
    // track C (CONTENT_DRAFTS_MODE): content_draft judgments by decision, verifier pass rate per check, draft PRs opened, tokens (read-only)
    content_drafts: contentDraftsEvidence(db, env, since),
    // capability factory (CAPABILITY_FACTORY_MODE): operator requests by status — reused / proposed / in_progress / merged / registered / rejected (read-only)
    capability_factory: capabilityFactoryEvidence(db, env),
    // L1 skill route (SKILL_ROUTE_MODE): selected / delivered / invoked / passed / verified / credited per arm × lane; holdout contrast descriptive, withheld below n 30 per arm
    skill_route: skillRouteEvidence(db, env, since),
    // fitness contracts (services/fitness-contracts.ts): which components can learn — counts by status, acting-flag coverage, the list (static)
    fitness_contracts: fitnessContractsReport(EVOLUTION_FLAGS, ledger),
    // GYM_NATIVE_SKILL_TOOLS: oracle_gate as a native tool on ordinary remote gym attempts — offered / called / pass rate when called /
    // stopped within N steps after a pass (descriptive; not an experiment)
    gym_native_tools: gymNativeToolsEvidence(db, since, env),
    // GENOME_APPLY_MODE=on: promoted genomes in production makers — delivered vs 10 % holdout per genome (maker-clean), receipts, auto-retire decisions
    genome_apply: genomeApplyEvidence(db, env),
    // WEB-001 (WEB_RESEARCH_MODE): failure-driven web research — questions asked, candidates returned/accepted/rejected by reason,
    // knowledge routed (on), dream genomes citing it and their trial result; null = no job yet
    web_research: webResearchEvidence(db, env, now),
    // M2 (LOOP_STOP_CONDITIONS_MODE, shadow): per loop would_stop / continue / unknown counts + shares of the declared stop
    // conditions at maker dispatch, would-stop runs the daemon dispatched anyway, per-condition tallies (report only)
    loop_stop_conditions: loopStopConditionEvidence(db, env, since) };
}

/**
 * The evidence route's cache: one build per (db, window, ope, history mode) for EVIDENCE_CACHE_MS. A build reads ~2 500 statements and
 * blocks the event loop for seconds; the page polls, the numbers move on the scale of minutes. `fresh` rebuilds now.
 */
export const EVIDENCE_CACHE_MS = 5 * 60_000;
const evidenceCache = new WeakMap<Database, Map<string, { at: number; value: ReturnType<typeof buildEvolutionEvidence> }>>();
export function cachedEvolutionEvidence(db: Database, env: NodeJS.ProcessEnv = process.env, now = Date.now(), days = 30,
  opts: { ope?: boolean; fresh?: boolean } = {}): ReturnType<typeof buildEvolutionEvidence> {
  const key = `${Math.min(90, Math.max(1, Math.floor(days) || 30))}|${opts.ope ? 1 : 0}|${historyShadow(env) ? 1 : 0}|${repairShadow(env) ? 1 : 0}`;
  let byKey = evidenceCache.get(db);
  if (!byKey) { byKey = new Map(); evidenceCache.set(db, byKey); }
  const hit = byKey.get(key);
  if (hit && !opts.fresh && now >= hit.at && now - hit.at < EVIDENCE_CACHE_MS) return hit.value;
  const value = buildEvolutionEvidence(db, env, now, days, { ope: opts.ope });
  byKey.set(key, { at: now, value });
  return value;
}
