import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import Database from 'better-sqlite3';
import { schema } from '../database/schema';
import { runMigrations } from '../database/migrate';
import { buildEvolutionEvidence, cachedEvolutionEvidence } from '../services/evolution-evidence';
import { ExperienceRetrievalService } from '../services/experience-retrieval-service';
import { SkillEvolutionEngine } from '../services/skill-evolution-engine';

let db: Database.Database;
let service: ExperienceRetrievalService;
const report = () => buildEvolutionEvidence(db, { LEARNING_HISTORY_MODE: 'shadow' }).learning_history;
beforeEach(() => {
  vi.stubEnv('LEARNING_HISTORY_MODE', 'shadow');
  db = new Database(':memory:');
  db.exec(schema);
  runMigrations(db);
  new SkillEvolutionEngine(db);
  service = new ExperienceRetrievalService(db, '');
  db.exec(`INSERT INTO loop_runs(id,loop_name,mode,status,metadata,created_at,updated_at)
    VALUES ('r','example','closed','failed','{}',datetime('now'),datetime('now'))`);
});
afterEach(() => { db.close(); vi.unstubAllEnvs(); });

it('records a change of outcome once and separates observation time from run creation', async () => {
  await service.indexRun('r');
  await service.indexRun('r');
  db.exec("UPDATE loop_runs SET status='completed'");
  expect(report()).toMatchObject({ versions: 1, drift: 1 });
  await service.indexRun('r', { certified: true, lessons: ['never export me'] });
  const result = report();
  expect(result).toMatchObject({ versions: 2, drift: 0, successes: 1, failures: 0, with_lessons: 1 });
  expect(JSON.stringify(result)).not.toContain('never export me');
  expect(JSON.stringify(db.prepare('SELECT * FROM learning_history').all())).not.toContain('never export me');
});

it.each(['off', 'on', 'unknown'])('does not collect or expose history in %s', async mode => {
  vi.stubEnv('LEARNING_HISTORY_MODE', mode);
  await service.indexRun('r');
  expect(db.prepare("SELECT name FROM sqlite_master WHERE name='learning_history'").get()).toBeUndefined();
  expect(buildEvolutionEvidence(db, { LEARNING_HISTORY_MODE: mode })).not.toHaveProperty('learning_history');
  expect(db.prepare('SELECT outcome FROM experience_embeddings').get()).toEqual({ outcome: 'failure' });
});

it('separates demonstration and conflicting observations even after a later metadata change', async () => {
  db.exec(`UPDATE loop_runs SET metadata='{"proof_run_kind":"commercial_demo"}'`);
  await service.indexRun('r');
  db.exec(`UPDATE loop_runs SET metadata='{}'`);
  expect(report()).toMatchObject({ demos: 1, failures: 0, successes: 0 });
  await service.indexRun('r', { certified: true });
  expect(report()).toMatchObject({ demos: 1, successes: 0 });
});

it('binds only observed maker leases and checks route ID, version, digest and evidence reference', async () => {
  const digest = 'sha256:' + 'a'.repeat(64);
  const addMaker = db.prepare(`INSERT INTO worker_leases(id,loop_run_id,role,runtime,status,metadata,created_at,updated_at)
    VALUES (?,'r','maker','mock','completed',?,datetime('now'),datetime('now'))`);
  const route = { capability_id: 'skill-X', version: 'v1', artifact_digest: digest };
  addMaker.run('a', JSON.stringify({ runtime_usage: { total_tokens: 40 }, skill_route: route }));
  await service.indexRun('r');
  addMaker.run('b', JSON.stringify({ skill_route: route }));
  const outcome = db.prepare(`INSERT INTO skill_outcomes(id,skill_id,task_id,agent_id,capability_id,artifact_digest,evidence_refs_json)
    VALUES (?, 'maker','r',?,'skill-X',?,'["loop_run:r","skill:skill-X@v1"]')`);
  outcome.run('oa','a',digest);
  outcome.run('ob','b',digest);
  expect(report()).toMatchObject({ terminal_makers: 1, complete_maker_tokens: 40, linked_skills: 1, version_matches: 1 });
  db.exec("UPDATE skill_outcomes SET artifact_digest='different' WHERE id='oa'");
  expect(report()).toMatchObject({ version_matches: 0 });
  await service.indexRun('r');
  expect(report()).toMatchObject({ versions: 2, terminal_makers: 2, measured_makers: 1, complete_maker_tokens: null, version_matches: 1 });
  db.exec("UPDATE skill_outcomes SET evidence_refs_json='[]'");
  expect(report()).toMatchObject({ linked_skills: 0, version_matches: 0 });
});

it('keeps the primary index available when the shadow write fails', async () => {
  await service.indexRun('r');
  db.exec("CREATE TRIGGER reject_sample BEFORE INSERT ON learning_history BEGIN SELECT RAISE(ABORT,'test'); END");
  await service.indexRun('r', { lessons: ['new'] });
  expect(report()).toMatchObject({ state: 'PARTIAL', writeErrors: 1, versions: 1 });
  expect(db.prepare('SELECT lessons FROM experience_embeddings').get()).toEqual({ lessons: '["new"]' });
});

it('separates cached off and shadow reports', async () => {
  const now = Date.now();
  await service.indexRun('r');
  expect(cachedEvolutionEvidence(db, {}, now)).not.toHaveProperty('learning_history');
  expect(cachedEvolutionEvidence(db, { LEARNING_HISTORY_MODE: 'shadow' }, now).learning_history).toMatchObject({ versions: 1 });
  expect(cachedEvolutionEvidence(db, {}, now)).not.toHaveProperty('learning_history');
});

it('links memory by run and excludes demonstrations identified only by their memory', async () => {
  await service.indexRun('r');
  db.exec(`INSERT INTO memory_candidates(id,title,content,memory_type,source_ref,status,promotion_status,sensitivity,created_at,updated_at,metadata)
    VALUES('m','title','private','engineering_rule','loop:r','candidate','proposed','normal',datetime('now'),datetime('now'),'{}')`);
  expect(report()).toMatchObject({ with_memory_ref: 1, failures: 1 });
  db.exec(`UPDATE memory_candidates SET metadata='{"proof_run_id":"demo"}'`);
  expect(report()).toMatchObject({ with_memory_ref: 0, demos: 1, failures: 0 });
});

it('refuses to count a certification that conflicts with the run state', async () => {
  await service.indexRun('r', { certified: true });
  expect(report()).toMatchObject({ drift: 1, successes: 0, complete_maker_tokens: null });
});

it('tracks failed paired evaluations only for the originating task, actor and skill revision', async () => {
  db.exec(`INSERT INTO agents(id,name,description,status,capabilities) VALUES('a','fixture','fixture','idle','[]');
    INSERT INTO tasks(id,title,description,status,priority,risk_level,execution_mode,agent_id)
    VALUES('t','test','test','completed','low','low','local','a');
    INSERT INTO worker_leases(id,loop_run_id,role,runtime,status,metadata,created_at,updated_at)
    VALUES ('w','r','maker','mock','completed','{"execution_task_id":"t"}',datetime('now'),datetime('now'));
    INSERT INTO skill_outcomes(id,skill_id,task_id,agent_id,skill_version,skill_content_hash,success,evidence_refs_json)
    VALUES ('o','skill','t','a','1','parent',1,'["skill_delivery:delivered"]');
    INSERT INTO skill_artifact_versions(skill_id,version,content_hash,source_package_hash,parent_hash,instructions,lifecycle,
      candidate_id,created_by,created_at,origin_task_id,source_outcome_id)
    VALUES ('skill','2','new','src','parent','test','candidate','c','builder',datetime('now'),'t','o');
    INSERT INTO skill_evolution_comparisons(id,candidate_id,baseline_eval_id,candidate_eval_id,verdict,reason,case_results_json,manifest_json,created_at)
    VALUES ('p','c','b','f','FAIL','test','[]','{}',datetime('now'))`);
  await service.indexRun('r');
  expect(report()).toMatchObject({ with_task_agent: 1, paired_records: 1, failed_comparisons: 1 });
  db.exec("UPDATE skill_outcomes SET agent_id='unrelated'");
  expect(report()).toMatchObject({ paired_records: 0 });
  db.exec("UPDATE skill_outcomes SET agent_id='a',skill_content_hash='other'");
  expect(report()).toMatchObject({ paired_records: 0 });
});
