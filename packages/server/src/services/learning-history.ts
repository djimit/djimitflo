import { createHash } from 'node:crypto';
import type { Database } from 'better-sqlite3';

type EmbedFailure = 'timeout' | 'transport' | 'http_404' | 'http_4xx' | 'http_5xx' | 'http_other' | 'invalid_json' | 'invalid_vector';
const embeddingFailures = new WeakMap<Database, Partial<Record<EmbedFailure, number>>>();

export function embeddingFailure(db: Database, reason: EmbedFailure): null {
  if (historyShadow()) {
    const counts = embeddingFailures.get(db) ?? {};
    counts[reason] = (counts[reason] ?? 0) + 1;
    embeddingFailures.set(db, counts);
  }
  return null;
}

const LIMIT = 10_000;
const failures = new WeakMap<Database, number>();

export function historyShadow(env: NodeJS.ProcessEnv = process.env): boolean {
  return env.LEARNING_HISTORY_MODE === 'shadow';
}

function demo(meta: Record<string, unknown>) {
  return meta.proof_run_id != null || meta.generated_by === 'proof-run-service' || meta.proof_run_kind === 'commercial_demo';
}

// Only observed index writes. Do not infer the order of earlier decisions from run.created_at.
export function observeExperience(db: Database, run: { id: string; status: string; metadata?: string },
  makers: { id?: string; metadata: string; status: string }[], outcome: string, lessons: string[]) {
  if (!historyShadow()) return;
  try {
    db.exec(`CREATE TABLE IF NOT EXISTS learning_history (
      seq INTEGER PRIMARY KEY, run_id TEXT NOT NULL REFERENCES loop_runs(id) ON DELETE CASCADE,
      observed_at TEXT NOT NULL, status TEXT NOT NULL, outcome TEXT NOT NULL,
      demo INTEGER NOT NULL, lesson_count INTEGER NOT NULL, lesson_digest TEXT NOT NULL,
      attempts TEXT NOT NULL);
      CREATE INDEX IF NOT EXISTS learning_history_run ON learning_history(run_id,seq)`);
    db.transaction(() => {
      if (!run.metadata || makers.length > 128) throw new Error('incomplete history');
      const attempts = makers.map(row => {
        if (!row.id) throw new Error('unknown maker');
        const meta = JSON.parse(row.metadata);
        const tokens = meta.runtime_usage?.total_tokens;
        const route = meta.skill_route;
        const skill = typeof route?.artifact_digest === 'string' && /^sha256:[a-f0-9]{64}$/.test(route.artifact_digest)
          && [route.version, route.capability_id].every(v => typeof v === 'string' && v.trim() && v.length <= 160)
          ? { capability: route.capability_id, version: route.version, digest: route.artifact_digest } : null;
        const task = typeof meta.execution_task_id === 'string' && meta.execution_task_id.length <= 160 ? meta.execution_task_id : null;
        return { lease: row.id, task, status: row.status, skill, tokens: Number.isSafeInteger(tokens) && tokens > 0 ? tokens : null };
      }).sort((a,b) => a.lease < b.lease ? -1 : a.lease > b.lease ? 1 : 0);
      const digest = createHash('sha256').update(JSON.stringify(lessons)).digest('hex');
      const values = { run: run.id, status: run.status, outcome, demo: Number(demo(JSON.parse(run.metadata))),
        count: lessons.filter(x => x.trim()).length, digest, attempts: JSON.stringify(attempts), now: new Date().toISOString() };
      db.prepare(`INSERT INTO learning_history(run_id,observed_at,status,outcome,demo,lesson_count,lesson_digest,attempts)
        SELECT @run,@now,@status,@outcome,@demo,@count,@digest,@attempts
        WHERE (SELECT COUNT(*) FROM learning_history) < ${LIMIT}
        AND NOT EXISTS (SELECT 1 FROM learning_history WHERE seq=(SELECT max(seq) FROM learning_history WHERE run_id=@run)
          AND status=@status AND outcome=@outcome AND demo=@demo AND lesson_digest=@digest AND attempts=@attempts)`).run(values);
    })();
  } catch {
    // A shadow failure must not change the result of the primary write.
    failures.set(db, (failures.get(db) ?? 0) + 1);
  }
}

// Aggregate only. The existing learning ledger and policy consumers never read these counts.
export function historyReport(db: Database) {
  const writeErrors = failures.get(db) ?? 0;
  const embedding_errors = { ...embeddingFailures.get(db) };
  try {
    const versions = (db.prepare('SELECT count(*) n FROM learning_history').get() as {n: number}).n;
    const counts = db.prepare(`WITH latest AS (
      SELECT h.*,l.status live, l.metadata meta, e.outcome stored_outcome FROM learning_history h
      LEFT JOIN loop_runs l ON l.id=h.run_id LEFT JOIN experience_embeddings e ON e.run_id=h.run_id
      WHERE h.seq IN (SELECT max(seq) FROM learning_history GROUP BY run_id)
    ), classified AS MATERIALIZED (
      SELECT *, CASE WHEN demo=1 OR run_id IN (SELECT run_id FROM learning_history WHERE demo=1)
          OR run_id IN (SELECT substr(source_ref,6) FROM memory_candidates WHERE substr(source_ref,1,5)='loop:'
            AND (json_extract(metadata,'$.proof_run_id') IS NOT NULL OR json_extract(metadata,'$.proof_run_kind')='commercial_demo'
              OR json_extract(metadata,'$.generated_by')='proof-run-service'))
          OR json_extract(meta,'$.proof_run_id') IS NOT NULL
          OR json_extract(meta,'$.generated_by')='proof-run-service' OR json_extract(meta,'$.proof_run_kind')='commercial_demo' THEN 'demo'
        WHEN live IS NOT status OR stored_outcome IS NOT outcome OR meta IS NULL OR NOT json_valid(meta)
          OR (outcome='success' AND live<>'completed')
          OR (outcome='failure' AND live NOT IN ('failed','cancelled','escalated','interrupted')) THEN 'drift'
        ELSE outcome END bucket FROM latest
    ), usable AS MATERIALIZED (SELECT * FROM classified WHERE bucket IN ('success','failure')),
    usage AS MATERIALIZED (SELECT json_extract(j.value,'$.tokens') tokens, json_extract(j.value,'$.task') task FROM usable u,json_each(u.attempts) j),
    bindings AS MATERIALIZED (
      SELECT s.capability_id,s.artifact_digest,s.evidence_refs_json,j.value attempt FROM skill_outcomes s JOIN usable u ON u.run_id=s.task_id
      JOIN json_each(u.attempts) j ON json_extract(j.value,'$.lease')=s.agent_id
      WHERE EXISTS (SELECT 1 FROM json_each(s.evidence_refs_json) WHERE value='loop_run:'||u.run_id)
    ), comparisons AS (
      SELECT DISTINCT c.id,c.verdict FROM usage u
      JOIN tasks t ON t.id=u.task AND length(trim(t.agent_id))>0
      JOIN skill_outcomes s ON s.task_id=t.id AND s.agent_id=t.agent_id
      JOIN skill_artifact_versions v ON v.source_outcome_id=s.id AND v.skill_id=s.skill_id
        AND v.origin_task_id=t.id AND v.parent_hash=s.skill_content_hash
      JOIN skill_evolution_comparisons c ON c.candidate_id=v.candidate_id
      WHERE c.baseline_eval_id<>c.candidate_eval_id AND length(trim(s.skill_version))>0
    )
    SELECT count(*) runs, count(*) FILTER(WHERE bucket='demo') demos, count(*) FILTER(WHERE bucket='drift') drift,
      count(*) FILTER(WHERE bucket='success') successes, count(*) FILTER(WHERE bucket='failure') failures,
      (SELECT count(*) FROM usable WHERE lesson_count>0) with_lessons,
      (SELECT count(*) FROM usable WHERE run_id IN (SELECT substr(source_ref,6) FROM memory_candidates
        WHERE substr(source_ref,1,5)='loop:')) with_memory_ref,
      (SELECT count(*) FROM usage JOIN tasks t ON t.id=usage.task WHERE length(trim(t.agent_id))>0) with_task_agent,
      (SELECT count(*) FROM usage) terminal_makers, (SELECT count(tokens) FROM usage) measured_makers,
      (SELECT sum(tokens) FROM usage HAVING count(*)=count(tokens)
        AND NOT EXISTS (SELECT 1 FROM usable WHERE json_array_length(attempts)=0)) complete_maker_tokens,
      (SELECT count(*) FROM comparisons) paired_records,
      (SELECT count(*) FROM comparisons WHERE verdict='FAIL') failed_comparisons,
      (SELECT count(*) FROM comparisons WHERE verdict='INCONCLUSIVE') inconclusive_comparisons,
      (SELECT count(*) FROM bindings) linked_skills,
      (SELECT count(*) FROM bindings b WHERE b.capability_id=json_extract(attempt,'$.skill.capability')
        AND b.artifact_digest=json_extract(attempt,'$.skill.digest')
        AND EXISTS (SELECT 1 FROM json_each(b.evidence_refs_json) WHERE value='skill:'||b.capability_id||'@'||json_extract(attempt,'$.skill.version'))) version_matches
    FROM classified`).get() as Record<string, number | null>;
    return { state: writeErrors || versions >= LIMIT ? 'PARTIAL' : 'SHADOW', versions, writeErrors, embedding_errors, ...counts };
  } catch {
    return { state: 'UNAVAILABLE', versions: null, writeErrors, embedding_errors };
  }
}
