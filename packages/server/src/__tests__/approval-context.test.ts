import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { UserRole, type AuthTokenPayload } from '@djimitflo/shared';
import Database from 'better-sqlite3';
import { schema } from '../database/schema';
import { runMigrations } from '../database/migrate';
import { approvalContext } from '../services/approval-context';

describe('approvalContext', () => {
  let db: Database.Database;
  beforeEach(() => { db = new Database(':memory:'); db.pragma('foreign_keys = OFF'); db.exec(schema); runMigrations(db); });
  afterEach(() => db.close());

  const task = (id: string, metadata: object, description = 'Do the thing') => db.prepare(
    "INSERT INTO tasks (id, title, description, status, priority, risk_level, execution_mode, tags, metadata, created_at, updated_at) VALUES (?, 't', ?, 'awaiting_approval', 'low', 'high', 'local', '[]', ?, datetime('now'), datetime('now'))"
  ).run(id, description, JSON.stringify(metadata));

  it('explains a loop-worker approval: goal, proposal, runtime, directory and what the worker is asked', () => {
    db.prepare("INSERT INTO goals (id, objective, status, risk_class, acceptance_criteria_json, budget_json, improvement_id, metadata, created_at, updated_at) VALUES ('g1', 'Add an idempotency test', 'running', 'low', '[]', '{}', 'imp1', '{}', datetime('now'), datetime('now'))").run();
    db.prepare("INSERT INTO self_improvements (id, type, title, description, rationale, source, status, priority, created_at, updated_at) VALUES ('imp1', 'feature', 'Idempotent sweep test', 'd', 'r', 'reflection', 'executing', 0.5, datetime('now'), datetime('now'))").run();
    db.prepare("INSERT INTO loop_runs (id, goal_id, loop_name, mode, status) VALUES ('run1', 'g1', 'doc-drift-and-small-fix-loop', 'closed', 'running')").run();
    db.prepare("INSERT INTO worker_leases (id, loop_run_id, role, runtime, status, metadata, created_at, updated_at) VALUES ('lease1', 'run1', 'maker', 'opencode', 'prepared', '{}', datetime('now'), datetime('now'))").run();
    task('t1', { loop_run_id: 'run1', lease_id: 'lease1', workingDirectory: '/data/loop-worktrees/run1/f1' }, 'x'.repeat(900));
    expect(approvalContext(db, 't1')).toMatchObject({
      kind: 'loop_worker', goal_objective: 'Add an idempotency test', proposal_title: 'Idempotent sweep test',
      loop_run_id: 'run1', lease_role: 'maker', runtime: 'opencode', working_directory: '/data/loop-worktrees/run1/f1',
    });
    expect(approvalContext(db, 't1')!.prompt_preview!.length).toBe(500);
  });

  it('shows shadow research context only for the task bound by its worker lease', () => {
    vi.stubEnv('COMMONS_APPROVAL_CONTEXT_MODE', 'shadow');
    try {
      db.prepare("INSERT INTO self_improvements (id,type,title,description,rationale,source,status,priority) VALUES ('p','feature','pilot','d','r','reflection','executing',0.5)").run();
      db.prepare("INSERT INTO goals (id,objective,status,risk_class,acceptance_criteria_json,budget_json,improvement_id) VALUES ('g','measure','running','low','[]','{}','p')").run();
      db.prepare("INSERT INTO loop_runs (id,goal_id,loop_name,mode,status) VALUES ('r','g','pilot','closed','running')").run();
      db.prepare("INSERT INTO worker_leases (id,loop_run_id,role,runtime,status,metadata) VALUES ('l','r','maker','mock','prepared',?)").run(JSON.stringify({ execution_task_id: 't' }));
      db.prepare("INSERT INTO commons_proposal_reviews (improvement_id,thread_id,status,reply_count,posted_at) VALUES ('p','social:abc','completed',3,datetime('now'))").run();
      task('t', { loop_run_id: 'r', lease_id: 'l' });
      task('unrelated', { loop_run_id: 'r', lease_id: 'l' });
      const admin = { sub: 'operator', role: UserRole.ADMIN } as AuthTokenPayload;
      expect(approvalContext(db, 't')).not.toHaveProperty('research');
      expect(approvalContext(db, 't', { ...admin, role: UserRole.AUDITOR })).not.toHaveProperty('research');
      db.prepare("INSERT INTO worker_leases (id,loop_run_id,role,runtime,status,metadata) VALUES ('other','r','checker','unrelated','prepared','{}')").run();
      expect(approvalContext(db, 't', admin)).toMatchObject({ research: { review_status: 'completed', replies: 3, goal_token_limit: null, checker_runtime: null } });
      expect(approvalContext(db, 'unrelated', admin)).not.toHaveProperty('research');
      db.prepare("UPDATE worker_leases SET metadata=? WHERE id='other'").run(JSON.stringify({ maker_lease_id: 'l' }));
      expect(approvalContext(db, 't', admin)?.research?.checker_runtime).toBe('unrelated');
      vi.stubEnv('COMMONS_APPROVAL_CONTEXT_MODE', 'off');
      expect(approvalContext(db, 't', admin)).not.toHaveProperty('research');
    } finally { vi.unstubAllEnvs(); }
  });

  it('is null for ordinary tasks and for unknown tasks (never breaks the queue)', () => {
    task('plain', { executor: 'opencode' });
    expect(approvalContext(db, 'plain')).toBeNull();
    expect(approvalContext(db, 'missing')).toBeNull();
  });
});
