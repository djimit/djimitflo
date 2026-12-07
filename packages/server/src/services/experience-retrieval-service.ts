import type { Database } from 'better-sqlite3';

export interface ExperienceResult {
  runId: string;
  objective: string;
  outcome: 'success' | 'failure';
  retries: number;
  runtime: string;
  capabilityId: string;
  lessons: string[];
  similarity: number | null;
  scoreKind: 'vector' | 'lexical';
  totalTokens: number;
  createdAt: string;
  sourceClass: 'observed_episode';
  evidenceRefs: string[];
}

interface LoopRunRow {
  id: string;
  goal_id: string | null;
  status: string;
  created_at: string;
}

interface GoalRow {
  id: string;
  objective: string;
}

interface LeaseRow {
  loop_run_id: string;
  role: string;
  runtime: string;
  capability_id: string | null;
  status: string;
  metadata: string;
}

interface ExperienceRow {
  run_id: string;
  objective: string;
  outcome: string;
  retries: number;
  runtime: string;
  capability_id: string;
  lessons: string;
  total_tokens: number;
  created_at: string;
}

const evidenceRefsFor = (runId: string): string[] => [`loop:${runId}`, `experience:${runId}`];

export class ExperienceRetrievalService {
  private qdrantUrl: string;
  private collectionName = 'djimitflo_experience';

  constructor(
    private db: Database,
    qdrantUrl: string = process.env.QDRANT_URL || '', // unset = no vector write/search (SQLite fallback only)
  ) {
    this.qdrantUrl = qdrantUrl.replace(/\/$/, '');
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS experience_embeddings (
        run_id TEXT PRIMARY KEY,
        objective TEXT NOT NULL,
        outcome TEXT NOT NULL CHECK(outcome IN ('success', 'failure')),
        retries INTEGER NOT NULL DEFAULT 0,
        runtime TEXT NOT NULL,
        capability_id TEXT,
        lessons TEXT,
        total_tokens INTEGER NOT NULL DEFAULT 0,
        created_at TEXT NOT NULL DEFAULT (datetime('now'))
      )
    `);
    this.db.exec('CREATE INDEX IF NOT EXISTS idx_exp_outcome ON experience_embeddings(outcome)');
    this.db.exec('CREATE INDEX IF NOT EXISTS idx_exp_runtime ON experience_embeddings(runtime)');
    this.db.exec('CREATE INDEX IF NOT EXISTS idx_exp_capability ON experience_embeddings(capability_id)');
    this.db.exec('CREATE INDEX IF NOT EXISTS idx_exp_created ON experience_embeddings(created_at)');
  }

  async indexRun(loopRunId: string, options: { certified?: boolean; lessons?: string[] } = {}): Promise<void> {
    const run = this.db.prepare('SELECT id, goal_id, status, created_at FROM loop_runs WHERE id = ?').get(loopRunId) as LoopRunRow | undefined;
    if (!run) return;

    let objective = run.id;
    if (run.goal_id) {
      const goal = this.db.prepare('SELECT id, objective FROM goals WHERE id = ?').get(run.goal_id) as GoalRow | undefined;
      if (goal) objective = goal.objective;
    }

    const leases = this.db.prepare('SELECT loop_run_id, role, runtime, capability_id, status, metadata FROM worker_leases WHERE loop_run_id = ?').all(loopRunId) as LeaseRow[];
    // Review leases are evidence about a maker, not additional executions.
    const makers = leases.filter(l => l.role === 'maker' && (l.status === 'completed' || l.status === 'failed'));
    const primaryMaker = makers.find(l => l.status === 'completed') || makers[0];
    const runtime = primaryMaker?.runtime || 'unknown';
    const capabilityId = primaryMaker?.capability_id || '';
    const retries = Math.max(0, makers.length - 1);
    const terminalFailure = ['failed', 'cancelled', 'escalated', 'interrupted'].includes(run.status);
    if (!options.certified && !terminalFailure) return;
    const outcome: 'success' | 'failure' = options.certified ? 'success' : 'failure';

    let totalTokens = 0;
    for (const lease of makers) {
      try {
        const meta = JSON.parse(lease.metadata || '{}');
        const usage = meta.runtime_usage as { total_tokens?: number } | undefined;
        if (usage?.total_tokens) totalTokens += usage.total_tokens;
      } catch { /* skip */ }
    }

    this.db.prepare(
      'INSERT OR REPLACE INTO experience_embeddings (run_id, objective, outcome, retries, runtime, capability_id, lessons, total_tokens, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)'
    ).run(loopRunId, objective, outcome, retries, runtime, capabilityId, JSON.stringify(options.lessons || []), totalTokens, run.created_at);

    try {
      await this.upsertToQdrant(loopRunId, objective, outcome);
    } catch { /* best-effort */ }
  }

  async retrieveRelevantRuns(objective: string, limit: number = 5): Promise<ExperienceResult[]> {
    return (await this.retrieveWithProvenance(objective, limit)).results;
  }

  async retrieveWithProvenance(objective: string, limit = 5): Promise<{
    vector: 'matched' | 'empty' | 'denied' | 'unavailable' | 'disabled';
    results: ExperienceResult[];
  }> {
    if (!this.qdrantUrl) return { vector: 'disabled', results: this.retrieveLocalRelevantRuns(objective, limit) };
    try {
      const results = await this.queryQdrant(objective, limit);
      if (results.length) return { vector: 'matched', results };
      return { vector: 'empty', results: this.retrieveLocalRelevantRuns(objective, limit) };
    } catch (error) {
      return { vector: (error as Error).message === 'VECTOR_ACCESS_DENIED' ? 'denied' : 'unavailable',
        results: this.retrieveLocalRelevantRuns(objective, limit) };
    }
  }

  private vectorHeaders(): Record<string, string> {
    const configured = process.env.QDRANT_URL?.replace(/\/$/, '');
    const key = process.env.QDRANT_API_KEY;
    return {
      'Content-Type': 'application/json',
      ...(key && configured === this.qdrantUrl ? { 'api-key': key } : {}),
    };
  }

  formatExperienceContext(results: ExperienceResult[]): string {
    if (results.length === 0) return '';
    const lines: string[] = ['## Past Experience (advisory observed episodes)', ''];
    for (const r of results) {
      lines.push('### ' + (r.outcome === 'success' ? 'Observed Success' : 'Observed Failure') + ': ' + r.objective);
      lines.push(`- Source class: ${r.sourceClass}; independently reviewed: no; retrieval: ${r.scoreKind}; evidence: ${r.evidenceRefs.join(', ')}`);
      lines.push('- Runtime: ' + r.runtime + ', Retries: ' + r.retries + ', Tokens: ' + r.totalTokens);
      if (r.lessons.length > 0) lines.push('- Lessons: ' + r.lessons.join('; '));
      lines.push('');
    }
    return lines.join('\n');
  }

  async purgeOld(maxDays: number = 90): Promise<number> {
    const cutoff = new Date(Date.now() - maxDays * 86400000).toISOString();
    const result = this.db.prepare('DELETE FROM experience_embeddings WHERE created_at < ?').run(cutoff);
    return result.changes;
  }

  private async upsertToQdrant(runId: string, objective: string, outcome: string): Promise<void> {
    if (!this.qdrantUrl) return;
    try {
      const embedding = await this.embedText(objective);
      if (!embedding) return;
      const controller = new AbortController();
      const timeout = setTimeout(() => controller.abort(), 2000);
      await fetch(this.qdrantUrl + '/collections/' + this.collectionName + '/points', {
        method: 'PUT',
        headers: this.vectorHeaders(),
        redirect: 'error',
        body: JSON.stringify({ points: [{ id: runId, vector: embedding, payload: { objective, outcome, embedding_model: 'nomic-embed-text', embedding_dim: embedding.length } }] }),
        signal: controller.signal,
      });
      clearTimeout(timeout);
    } catch { /* best-effort */ }
  }

  private async queryQdrant(objective: string, limit: number): Promise<ExperienceResult[]> {
    if (!this.qdrantUrl) return [];
    const embedding = await this.embedText(objective);
    if (!embedding) throw new Error('VECTOR_EMBEDDING_UNAVAILABLE');
    {
      // STATE-03: AbortSignal.timeout bounds the body read too (a timer cleared after headers did not).
      const response = await fetch(this.qdrantUrl + '/collections/' + this.collectionName + '/points/search', {
        method: 'POST',
        headers: this.vectorHeaders(),
        redirect: 'error',
        body: JSON.stringify({ vector: embedding, limit, with_payload: true }),
        signal: AbortSignal.timeout(2000),
      });
      if (response.status === 401 || response.status === 403) throw new Error('VECTOR_ACCESS_DENIED');
      if (!response.ok) throw new Error('VECTOR_QUERY_UNAVAILABLE');
      const data = await response.json() as { result?: Array<{ id: string; score: number }> };
      if (!Array.isArray(data.result)) throw new Error('VECTOR_RESPONSE_INVALID');
      const unique = new Set<string>();
      const results: ExperienceResult[] = [];
      for (const point of data.result) {
        if (typeof point?.id !== 'string' || !Number.isFinite(point.score) || unique.has(point.id)) continue;
        unique.add(point.id);
        const dbRow = this.db.prepare('SELECT * FROM experience_embeddings WHERE run_id = ?').get(point.id) as ExperienceRow | undefined;
        if (!dbRow) continue;
        results.push({
          runId: dbRow.run_id, objective: dbRow.objective, outcome: dbRow.outcome as 'success' | 'failure',
          retries: dbRow.retries, runtime: dbRow.runtime, capabilityId: dbRow.capability_id,
          lessons: JSON.parse(dbRow.lessons || '[]'), similarity: point.score, scoreKind: 'vector',
          totalTokens: dbRow.total_tokens, createdAt: dbRow.created_at,
          sourceClass: 'observed_episode', evidenceRefs: evidenceRefsFor(dbRow.run_id),
        });
      }
      return results;
    }
  }

  private async embedText(text: string): Promise<number[] | null> {
    try {
      const ollamaUrl = process.env.OLLAMA_URL;
      if (!ollamaUrl) return null;
      // STATE-03: AbortSignal.timeout bounds the body read too (a timer cleared after headers did not).
      const response = await fetch(ollamaUrl + '/api/embeddings', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ model: 'nomic-embed-text', prompt: text }),
        signal: AbortSignal.timeout(2000),
      });
      if (!response.ok) return null;
      const data = await response.json() as { embedding?: number[] };
      return data.embedding || null;
    } catch { return null; }
  }

  /** Bounded local lookup for synchronous loop assignment generation. */
  public retrieveLocalRelevantRuns(objective: string, limit: number = 5): ExperienceResult[] {
    const words = objective.toLowerCase().split(/\s+/).filter(w => w.length > 3);
    if (words.length === 0) return [];
    const conditions = words.map(() => 'objective LIKE ?').join(' OR ');
    const params = words.map(w => '%' + w + '%');
    const rows = this.db.prepare(
      'SELECT * FROM experience_embeddings WHERE ' + conditions + ' ORDER BY created_at DESC LIMIT ?'
    ).all(...params, limit) as ExperienceRow[];
    return rows.map(r => ({
      runId: r.run_id,
      objective: r.objective,
      outcome: r.outcome as 'success' | 'failure',
      retries: r.retries,
      runtime: r.runtime,
      capabilityId: r.capability_id,
      lessons: JSON.parse(r.lessons || '[]'),
      similarity: null,
      scoreKind: 'lexical',
      totalTokens: r.total_tokens,
      createdAt: r.created_at,
      sourceClass: 'observed_episode', evidenceRefs: evidenceRefsFor(r.run_id),
    }));
  }
}
