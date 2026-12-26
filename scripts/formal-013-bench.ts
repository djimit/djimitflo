// Local, synthetic, no external inference. Run with node --import tsx scripts/formal-013-bench.ts
import assert from 'node:assert/strict';
import Database from 'better-sqlite3';
import { ExperienceRetrievalService } from '../packages/server/src/services/experience-retrieval-service';
import { historyReport } from '../packages/server/src/services/learning-history';

async function measure(mode: 'off' | 'shadow') {
  process.env.LEARNING_HISTORY_MODE = mode;
  const db = new Database(':memory:');
  db.exec(`
    CREATE TABLE loop_runs(id TEXT PRIMARY KEY,goal_id,status,metadata,created_at);
    CREATE TABLE worker_leases(id,loop_run_id,role,runtime,capability_id,status,metadata);
    CREATE INDEX by_run ON worker_leases(loop_run_id);
    CREATE TABLE tasks(id TEXT PRIMARY KEY, agent_id);
    CREATE TABLE memory_candidates(source_ref,metadata);
    CREATE TABLE skill_outcomes(id,skill_id,task_id,agent_id,skill_version,skill_content_hash,capability_id,artifact_digest,evidence_refs_json);
    CREATE TABLE skill_artifact_versions(source_outcome_id,skill_id,origin_task_id,parent_hash,candidate_id);
    CREATE TABLE skill_evolution_comparisons(id,candidate_id,verdict,baseline_eval_id,candidate_eval_id);
    WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i+1 FROM n WHERE i<=10000)
      INSERT INTO loop_runs SELECT 'r'||i,NULL,'failed','{}',datetime('now') FROM n;
    INSERT INTO worker_leases SELECT id,id,'maker','mock',NULL,'failed','{"runtime_usage":{"total_tokens":12}}' FROM loop_runs;
    INSERT INTO skill_outcomes SELECT id,'example',id,id,NULL,NULL,NULL,NULL,json_array('loop_run:'||id) FROM loop_runs;
  `);
  const service = new ExperienceRetrievalService(db, '');
  const start = performance.now();
  for (let i=1; i<=10001; i++) await service.indexRun('r'+i);
  const writeMs = performance.now()-start;
  assert.equal((db.prepare('SELECT count(*) n FROM experience_embeddings').get() as {n:number}).n,10001);
  if (mode === 'off') {
    assert.equal(db.prepare("SELECT name FROM sqlite_master WHERE name='learning_history'").get(), undefined);
    console.log(JSON.stringify({mode,writeMs}));
  } else {
    const read = performance.now();
    const result = historyReport(db);
    const reportMs = performance.now()-read;
    assert.equal(result.state, 'PARTIAL');
    assert.equal(result.versions,10000);
    assert.ok('linked_skills' in result && result.linked_skills===10000);
    console.log(JSON.stringify({mode,writeMs,reportMs,versions:result.versions}));
  }
  db.close();
}

async function main() {
  for (const mode of ['off','shadow','shadow','off','off','shadow'] as const) await measure(mode);
}
void main();
