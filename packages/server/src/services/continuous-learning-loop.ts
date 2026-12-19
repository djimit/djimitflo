import { randomUUID } from 'crypto';
import { realRunSql } from './synthetic-runs';
import type { Database } from 'better-sqlite3';
import { MemoryCurator } from './memory-curator';
import { ReflectionEngine } from './reflection-engine';
import { AutonomousGoalGenerator } from './autonomous-goal-generator';
import { TrajectoryStore } from './trajectory-store';
import { SelfEvolvingGovernanceLoop } from './self-evolving-governance-loop';
import { SelfImprovementService } from './self-improvement-service';
import { DreamCycleService } from './dream-cycle-service';
import { DreamTaskPlannerService } from './dream-task-planner-service';
import { AgentCommunicationService } from './agent-communication-service';
import { AgentLureService } from './agent-lure-service';
import { OutcomeLearningService } from './outcome-learning-service';
import { config as envConfig } from '../config/env';

export interface LearningCycleResult {
  id: string; timestamp: string; episodesIngested: number;
  reflectionsGenerated: number; patternsDetected: number;
  proposalsGenerated: number; goalsGenerated: number; durationMs: number;
  dreamOpportunitiesGenerated: number;
  dreamTasksPlanned: number;
  socialExchangesStarted: number;
  outcomeAssessments: number;
  outcomeWorkItemsCreated: number;
  luresCast?: number;
  producer: 'continuous-learning-loop'; schemaVersion: 1;
}

export class ContinuousLearningLoop {
  private curator: MemoryCurator;
  private reflections: ReflectionEngine;
  private goals: AutonomousGoalGenerator;
  private improvements: SelfImprovementService;
  private dreams: DreamCycleService;
  private dreamTasks: DreamTaskPlannerService;
  private communication: AgentCommunicationService;
  private outcomeLearning: OutcomeLearningService;
  private lure: AgentLureService;
  private _trajectories?: TrajectoryStore;
  private segml?: SelfEvolvingGovernanceLoop;
  private segmlTimer: ReturnType<typeof setInterval> | null = null;
  private intervalMs: number;
  private timer: ReturnType<typeof setInterval> | null = null;

  setTrajectoryStore(store: TrajectoryStore): void {
    this._trajectories = store;
  }

  constructor(private db: Database, options: { intervalMs?: number } = {}) {
    this.curator = new MemoryCurator(db);
    this.reflections = new ReflectionEngine(db);
    this.goals = new AutonomousGoalGenerator(db);
    this.improvements = new SelfImprovementService(db);
    this.dreams = new DreamCycleService(db);
    this.dreamTasks = new DreamTaskPlannerService(db);
    this.communication = new AgentCommunicationService(db);
    this.outcomeLearning = new OutcomeLearningService(db);
    this.lure = new AgentLureService(db, this.communication);
    this.intervalMs = options.intervalMs ?? 3600_000;
    this.db.exec("CREATE TABLE IF NOT EXISTS learning_cycles (id TEXT PRIMARY KEY, result_json TEXT NOT NULL, created_at TEXT NOT NULL DEFAULT (datetime('now')))");
  }

  start(): void {
    if (this.timer) return;
    this.timer = setInterval((): void => { this.runCycle({ skipEmpty: true }).catch((): void => {}); }, this.intervalMs);
    // Prod 2026-09-23: 408/408 SEGML cycles failed within 1 ms (no OpenMythos eval run; missing column category_scores).
    // Off until it is re-based on loop outcomes (plan E12); SEGML_ENABLED=true restores the old behaviour.
    if (process.env.SEGML_ENABLED !== 'true') return;
    this.segml = new SelfEvolvingGovernanceLoop(this.db);
    this.segmlTimer = setInterval((): void => {
      this.segml?.runCycle('auto').catch((): void => {});
    }, envConfig.SEGML_CYCLE_INTERVAL_MS);
  }

  stop(): void {
    if (this.timer) { clearInterval(this.timer); this.timer = null; }
    if (this.segmlTimer) { clearInterval(this.segmlTimer); this.segmlTimer = null; }
  }

  /**
   * skipEmpty (the scheduled hourly/boot cycles): a cycle in which every counter is 0 is returned but not persisted — prod
   * wrote 412 such rows in 14 d (M1). An explicit run (POST /swarms/learning/cycle) is always recorded.
   */
  async runCycle(opts: { skipEmpty?: boolean } = {}): Promise<LearningCycleResult> {
    const start = Date.now();
    const id = randomUUID();
    const episodesIngested = this.db.transaction(() => {
      const episodes = this.collectPendingEpisodes();
      for (const episode of episodes) this.curator.curate(episode);
      return episodes.length;
    }).immediate();
    const outcomeLearning = this.outcomeLearning.process();
    const { reflectionsGenerated, proposalsGenerated, patternsDetected } = this.db.transaction(() => {
      const before = new Set(this.reflections.analyzeReflectionPatterns(50).recurringPatterns.map(pattern => pattern.lesson));
      const recentRuns = this.getUnlearnedCompletedRuns(10, 'reflection');
      let proposalsGenerated = 0;
      for (const run of recentRuns) {
        const reflection = this.reflections.reflectOnRun(run.id);
        proposalsGenerated += this.improvements.generateFromReflection({
          ...reflection,
          reflectionId: reflection.id,
        }).length;
      }
      const patternsDetected = this.reflections.analyzeReflectionPatterns(50).recurringPatterns
        .filter(pattern => !before.has(pattern.lesson)).length;
      return { reflectionsGenerated: recentRuns.length, proposalsGenerated, patternsDetected };
    }).immediate();
    const goalsGenerated = this.goals.generateFromSelfImprovements();
    // Legacy dream ranking produced only "Evaluate capability X" at score < 0.25 (232 proposals, none acted on); replaced by
    // the outcome-driven dream state (plan E11). DREAM_CYCLE_LEGACY_ENABLED=true restores it.
    const legacyDream = process.env.DREAM_CYCLE_LEGACY_ENABLED === 'true';
    const dreamOpportunitiesGenerated = legacyDream ? this.dreams.runCycle().length : 0;
    const dreamTasksPlanned = legacyDream ? this.dreamTasks.exportPending() : 0;
    const socialization = this.communication.socialize();
    // Empty commons: cast an autonomous lure (invites + Paperclip task, no tokens) at most once per lure lifetime.
    // Operator 2026-10-21: off by default (33 cast, 0 probes / 0 joins ever); AUTONOMOUS_LURES_ENABLED=true restores it.
    // Expiries are still swept every cycle so open lures close and are recorded.
    let lureCast: ReturnType<AgentLureService['castIfQuiet']> = null;
    if (socialization.reason === 'insufficient_agents' && process.env.AUTONOMOUS_LURES_ENABLED === 'true') {
      lureCast = this.lure.castIfQuiet({ by: 'continuous-learning-loop', baseUrl: process.env.DJIMITFLO_PUBLIC_URL || `http://127.0.0.1:${process.env.PORT || 3001}` });
    } else {
      this.lure.sweepExpired();
    }
    const result: LearningCycleResult = {
      id,
      timestamp: new Date().toISOString(),
      episodesIngested,
      reflectionsGenerated,
      patternsDetected,
      proposalsGenerated,
      goalsGenerated,
      dreamOpportunitiesGenerated,
      dreamTasksPlanned,
      socialExchangesStarted: socialization.status === 'started' ? 1 : 0,
      outcomeAssessments: outcomeLearning.assessments,
      outcomeWorkItemsCreated: outcomeLearning.work_items_created,
      luresCast: lureCast ? 1 : 0,
      durationMs: Date.now() - start,
      producer: 'continuous-learning-loop',
      schemaVersion: 1,
    };
    const { id: _id, timestamp: _ts, durationMs: _ms, producer: _p, schemaVersion: _v, ...counters } = result;
    if (opts.skipEmpty && Object.values(counters).every((n) => !n)) return result;
    this.db.prepare('INSERT INTO learning_cycles (id, result_json) VALUES (?, ?)').run(id, JSON.stringify(result));
    return result;
  }

  getHistory(limit: number = 20): LearningCycleResult[] {
    const rows = this.db.prepare(`
      SELECT result_json FROM learning_cycles
      WHERE json_extract(result_json, '$.producer') = 'continuous-learning-loop'
        AND json_extract(result_json, '$.schemaVersion') = 1
      ORDER BY created_at DESC LIMIT ?
    `).all(limit) as Array<{ result_json: string }>;
    return rows.map(r => JSON.parse(r.result_json) as LearningCycleResult);
  }

  getLastCycle(): LearningCycleResult | null {
    const row = this.db.prepare(`
      SELECT result_json FROM learning_cycles
      WHERE json_extract(result_json, '$.producer') = 'continuous-learning-loop'
        AND json_extract(result_json, '$.schemaVersion') = 1
      ORDER BY created_at DESC LIMIT 1
    `).get() as { result_json: string } | undefined;
    return row ? JSON.parse(row.result_json) as LearningCycleResult : null;
  }

  private collectPendingEpisodes(): Array<{ id: string; type: string; content: string; source: string; timestamp: string }> {
    const episodes: Array<{ id: string; type: string; content: string; source: string; timestamp: string }> = [];
    try {
      const runs = this.getUnlearnedCompletedRuns(5, 'episode');
      for (const run of runs) {
        let content = 'Completed ' + run.loop_name;
        // Enrich with trajectory summary when available
        if (this._trajectories) {
          const summary = this._trajectories.getTrajectorySummary(run.id);
          if (summary && !summary.startsWith('_No trajectory')) {
            content += ' | trajectory: ' + summary;
          }
        }
        episodes.push({ id: 'episode-' + run.id, type: 'episode', content, source: 'loop-daemon', timestamp: run.created_at });
      }
    } catch { /* ok */ }
    return episodes;
  }

  private getUnlearnedCompletedRuns(limit: number, stage: 'episode' | 'reflection'): Array<{ id: string; loop_name: string; status: string; created_at: string }> {
    return this.db.prepare(`
      SELECT lr.id, lr.loop_name, lr.status, lr.created_at
      FROM loop_runs lr
      WHERE lr.status = 'completed'
        -- a synthetic PR-review run (its maker is the PR's own commits) teaches the loop nothing
        AND ${realRunSql('lr')}
        AND EXISTS (
          SELECT 1 FROM worker_leases wl
          WHERE wl.loop_run_id = lr.id AND wl.role = 'maker' AND wl.status = 'completed'
        )
        AND ${stage === 'reflection'
          ? 'NOT EXISTS (SELECT 1 FROM reflections r WHERE r.loop_run_id = lr.id)'
          : `NOT EXISTS (
              SELECT 1 FROM central_memories m
              WHERE m.source = 'loop-daemon' AND m.type = 'episode' AND
                (json_extract(CASE WHEN json_valid(m.metadata_json) THEN m.metadata_json ELSE '{}' END, '$.originalId') = 'episode-' || lr.id OR
                 EXISTS (SELECT 1 FROM json_each(CASE WHEN json_valid(m.metadata_json) THEN m.metadata_json ELSE '{}' END, '$.episodeIds')
                         WHERE value = 'episode-' || lr.id))
            )`}
      ORDER BY COALESCE(lr.completed_at, lr.updated_at, lr.created_at) DESC, lr.id
      LIMIT ?
    `).all(limit) as Array<{ id: string; loop_name: string; status: string; created_at: string }>;
  }
}
