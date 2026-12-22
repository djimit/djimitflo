import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import Database from 'better-sqlite3';
import { schema } from '../database/schema';
import { runMigrations } from '../database/migrate';
import { buildEvolutionEvidence, cachedEvolutionEvidence } from '../services/evolution-evidence';
import { ExperienceRetrievalService } from '../services/experience-retrieval-service';
import { SkillEvolutionEngine } from '../services/skill-evolution-engine';
import { embeddingFailure, observeExperience } from '../services/learning-history';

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

const observeOne = (metadata: Record<string, unknown>, runMeta = '{}', lessons: string[] = []) => {
  observeExperience(db, { id: 'r', status: 'failed', metadata: runMeta },
    [{ id: 'm', metadata: JSON.stringify(metadata), status: 'completed' }], 'failure', lessons);
  const row = db.prepare('SELECT attempts FROM learning_history ORDER BY seq DESC LIMIT 1').get() as { attempts: string };
  return JSON.parse(row.attempts)[0] as Record<string, unknown>;
};

it('tracks embedding failure counts by reason and only in shadow mode', () => {
  embeddingFailure(db, 'timeout');
  embeddingFailure(db, 'timeout');
  embeddingFailure(db, 'http_404');
  expect(report().embedding_errors).toEqual({ timeout: 2, http_404: 1 });
});

it('does not track embedding failures when shadow is off', () => {
  vi.stubEnv('LEARNING_HISTORY_MODE', 'off');
  embeddingFailure(db, 'timeout');
  vi.stubEnv('LEARNING_HISTORY_MODE', 'shadow');
  expect(report().embedding_errors).toEqual({});
});

it('does not observe experience when shadow is off', () => {
  vi.stubEnv('LEARNING_HISTORY_MODE', 'off');
  observeExperience(db, { id: 'r', status: 'failed', metadata: '{}' }, [], 'failure', []);
  vi.stubEnv('LEARNING_HISTORY_MODE', 'shadow');
  expect(db.prepare("SELECT name FROM sqlite_master WHERE name='learning_history'").get()).toBeUndefined();
});

it('classifies demonstration runs by proof_run_id in run metadata', () => {
  observeExperience(db, { id: 'r', status: 'failed', metadata: '{"proof_run_id":"p1"}' }, [], 'failure', []);
  expect(report()).toMatchObject({ demos: 1, failures: 0 });
});

it('classifies demonstration runs by generated_by in run metadata', () => {
  observeExperience(db, { id: 'r', status: 'failed', metadata: '{"generated_by":"proof-run-service"}' },
    [{ id: 'm', metadata: '{}', status: 'completed' }], 'failure', []);
  expect(report()).toMatchObject({ demos: 1, failures: 0 });
});

it('rejects more than 128 makers and records the write error', () => {
  const makers = Array.from({ length: 129 }, (_, i) => ({ id: `m${i}`, metadata: '{}', status: 'completed' }));
  observeExperience(db, { id: 'r', status: 'failed', metadata: '{}' }, makers, 'failure', []);
  expect(report()).toMatchObject({ versions: 0, writeErrors: 1 });
});

it('accepts exactly 128 makers', () => {
  const makers = Array.from({ length: 128 }, (_, i) => ({ id: `m${i}`, metadata: '{}', status: 'completed' }));
  observeExperience(db, { id: 'r', status: 'failed', metadata: '{}' }, makers, 'failure', []);
  expect(report()).toMatchObject({ versions: 1, writeErrors: 0 });
});

it('rejects makers without a lease id', () => {
  observeExperience(db, { id: 'r', status: 'failed', metadata: '{}' },
    [{ id: undefined, metadata: '{}', status: 'completed' }], 'failure', []);
  expect(report()).toMatchObject({ versions: 0, writeErrors: 1 });
});

it('sorts maker attempts by lease id', () => {
  observeExperience(db, { id: 'r', status: 'failed', metadata: '{}' }, [
    { id: 'c', metadata: '{}', status: 'completed' },
    { id: 'a', metadata: '{}', status: 'completed' },
    { id: 'b', metadata: '{}', status: 'completed' },
  ], 'failure', []);
  const row = db.prepare('SELECT attempts FROM learning_history ORDER BY seq DESC LIMIT 1').get() as { attempts: string };
  expect(JSON.parse(row.attempts).map((a: { lease: string }) => a.lease)).toEqual(['a', 'b', 'c']);
});

it('counts only non-blank lessons', () => {
  observeExperience(db, { id: 'r', status: 'failed', metadata: '{}' },
    [{ id: 'm', metadata: '{}', status: 'completed' }], 'failure', ['real', '', '  ', 'lesson2']);
  const row = db.prepare('SELECT lesson_count FROM learning_history ORDER BY seq DESC LIMIT 1').get() as { lesson_count: number };
  expect(row.lesson_count).toBe(2);
});

it('parses a valid skill route into the attempt', () => {
  const digest = 'sha256:' + 'a'.repeat(64);
  const attempt = observeOne({ skill_route: { capability_id: 'cap', version: 'v1', artifact_digest: digest } });
  expect(attempt.skill).toEqual({ capability: 'cap', version: 'v1', digest });
});

it('rejects a skill route with an unanchored digest', () => {
  const digest = 'sha256:' + 'a'.repeat(64);
  expect(observeOne({ skill_route: { capability_id: 'cap', version: 'v1', artifact_digest: 'x' + digest } }).skill).toBeNull();
  expect(observeOne({ skill_route: { capability_id: 'cap', version: 'v1', artifact_digest: digest + 'x' } }).skill).toBeNull();
});

it('rejects a skill route with empty or whitespace-only version or capability', () => {
  const digest = 'sha256:' + 'a'.repeat(64);
  expect(observeOne({ skill_route: { capability_id: 'cap', version: '', artifact_digest: digest } }).skill).toBeNull();
  expect(observeOne({ skill_route: { capability_id: '  ', version: 'v1', artifact_digest: digest } }).skill).toBeNull();
});

it('rejects a skill route with non-string version or capability', () => {
  const digest = 'sha256:' + 'a'.repeat(64);
  expect(observeOne({ skill_route: { capability_id: 'cap', version: 42, artifact_digest: digest } }).skill).toBeNull();
  expect(observeOne({ skill_route: { capability_id: null, version: 'v1', artifact_digest: digest } }).skill).toBeNull();
});

it('rejects a skill route with over-length version or capability', () => {
  const digest = 'sha256:' + 'a'.repeat(64);
  const long = 'x'.repeat(161);
  expect(observeOne({ skill_route: { capability_id: 'cap', version: long, artifact_digest: digest } }).skill).toBeNull();
  expect(observeOne({ skill_route: { capability_id: long, version: 'v1', artifact_digest: digest } }).skill).toBeNull();
});

it('requires both version and capability to be valid', () => {
  const digest = 'sha256:' + 'a'.repeat(64);
  expect(observeOne({ skill_route: { capability_id: 'cap', version: undefined, artifact_digest: digest } }).skill).toBeNull();
  expect(observeOne({ skill_route: { capability_id: undefined, version: 'v1', artifact_digest: digest } }).skill).toBeNull();
});

it('parses a valid execution task id into the attempt', () => {
  expect(observeOne({ execution_task_id: 'task-1' }).task).toBe('task-1');
});

it('rejects a non-string or over-length execution task id', () => {
  expect(observeOne({ execution_task_id: 42 }).task).toBeNull();
  expect(observeOne({ execution_task_id: 'x'.repeat(161) }).task).toBeNull();
});

it('records positive integer token counts and rejects the rest', () => {
  expect(observeOne({ runtime_usage: { total_tokens: 100 } }).tokens).toBe(100);
  expect(observeOne({ runtime_usage: { total_tokens: 0 } }).tokens).toBeNull();
  expect(observeOne({ runtime_usage: { total_tokens: -5 } }).tokens).toBeNull();
  expect(observeOne({ runtime_usage: { total_tokens: 1.5 } }).tokens).toBeNull();
});

it('returns UNAVAILABLE when the report query fails', () => {
  observeExperience(db, { id: 'r', status: 'failed', metadata: '{}' }, [], 'failure', []);
  db.exec('DROP TABLE learning_history');
  expect(report()).toMatchObject({ state: 'UNAVAILABLE' });
});
