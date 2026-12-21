import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import Database from 'better-sqlite3';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import express from 'express';
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { schema } from '../database/schema';
import { runMigrations } from '../database/migrate';
import { LoopService } from '../services/loop-service';
import { ExperienceRetrievalService } from '../services/experience-retrieval-service';
import type { WorkerLeaseRecord } from '../services/loop-types';
import { createLoopRoutes } from '../routes/loops';
import { errorHandler } from '../middleware/error-handler';

let db: Database.Database;
let loops: LoopService;
let root: string;

beforeEach(() => {
  vi.spyOn(ExperienceRetrievalService.prototype, 'indexRun').mockResolvedValue();
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'djimitflo-completion-gates-'));
  db = new Database(':memory:'); db.exec(schema); runMigrations(db);
  loops = new LoopService(db, path.join(root, 'evidence'));
  db.prepare('INSERT INTO loop_runs(id,loop_name,mode,status,repository_path,findings_json,metadata) VALUES(?,?,?,?,?,?,?)')
    .run('run', 'doc-drift-and-small-fix-loop', 'closed', 'running', root,
      JSON.stringify([{ id: 'finding', type: 'todo_marker', severity: 'low', file: 'README.md', message: 'Fixture', evidence: 'Synthetic', suggested_fix: 'None' }]),
      JSON.stringify({ risk_class: 'high', provenance: 'retained' }));
  for (const index of [1, 2]) {
    const worktree = path.join(root, `maker-${index}`); fs.mkdirSync(worktree);
    const assignment = path.join(worktree, 'LOOP_WORK.md'); fs.writeFileSync(assignment, 'Synthetic assignment');
    for (const role of ['maker', 'checker', 'security_checker'] as const) {
      const id = `${role}-${index}`;
      loops.insertWorkerLease({ id, loopRunId: 'run', role, runtime: 'manual', findingId: 'finding',
        worktreePath: role === 'maker' ? worktree : null, branchName: null, now: new Date().toISOString(),
        metadata: role === 'maker' ? { assignment_file: assignment, diff_lines: 0, diff_max_lines: 20,
          required_deterministic_checks: ['fixture'], deterministic_checks: [{ name: 'fixture', status: 'pass' }] } : { maker_lease_id: `maker-${index}` } });
      loops.updateWorkerLeaseStatus(id, 'completed', role === 'maker' ? {} : { verdict: 'accepted', manual_review_attestation: { reviewer: 'test-operator', reviewer_type: 'human', reviewer_user_id: 'user-op', reason: 'fixture manual review' } });
    }
  }
});

afterEach(() => { vi.restoreAllMocks(); db.close(); fs.rmSync(root, { recursive: true, force: true }); });

it.each(['prepared', 'running', 'failed', 'cancelled'] as WorkerLeaseRecord['status'][])
('does not certify a completed subset while another active maker is %s', (status) => {
  loops.updateWorkerLeaseStatus('maker-2', status, {});
  loops.updateWorkerLeaseStatus('checker-2', 'prepared', {});
  loops.updateWorkerLeaseStatus('security_checker-2', 'prepared', {});
  const result = loops.certifyLoopRun('run');
  expect(result.certified).toBe(false);
  expect(result.run.status).not.toBe('ready_for_human_merge');
  expect(result.gates.find(gate => gate.name === 'maker_completion')?.status).toBe('fail');
  expect(() => loops.completeLoopRun('run', { human_approval_ref: 'fixture' })).toThrow(/LOOP_COMPLETION/);
});

it('does not certify vacuously when no maker is completed', () => {
  loops.updateWorkerLeaseStatus('maker-1', 'prepared', {});
  loops.updateWorkerLeaseStatus('maker-2', 'prepared', {});
  expect(loops.certifyLoopRun('run').certified).toBe(false);
});

it('does not treat skipped deterministic checks as verified work', () => {
  loops.updateWorkerLeaseStatus('maker-1', 'completed', {
    deterministic_checks: [{ name: 'test', status: 'skipped' }],
  });
  const result = loops.certifyLoopRun('run');
  expect(result.certified).toBe(false);
  expect(result.gates.find(gate => gate.name === 'tests_lint_typecheck')?.status).toBe('fail');
});

it('does not certify when a required deterministic check is missing', () => {
  loops.updateWorkerLeaseStatus('maker-1', 'completed', {
    required_deterministic_checks: ['test', 'lint'],
    deterministic_checks: [{ name: 'test', status: 'pass' }],
  });
  const result = loops.certifyLoopRun('run');
  expect(result.certified).toBe(false);
  expect(result.gates.find(gate => gate.name === 'tests_lint_typecheck')?.status).toBe('fail');
});

it('keeps appended evidence checks under the B1 rule once every required script passed', () => {
  for (const id of ['maker-1', 'maker-2']) loops.updateWorkerLeaseStatus(id, 'completed', {
    required_deterministic_checks: ['fixture'],
    deterministic_checks: [{ name: 'fixture', status: 'pass' }, { name: 'test:assertion-strength', status: 'skipped' }],
  });
  expect(loops.certifyLoopRun('run').gates.find(gate => gate.name === 'tests_lint_typecheck')?.status).toBe('pass');
  loops.updateWorkerLeaseStatus('maker-1', 'completed', {
    deterministic_checks: [{ name: 'fixture', status: 'pass' }, { name: 'fixture', status: 'pass' }],
  });
  expect(loops.certifyLoopRun('run').gates.find(gate => gate.name === 'tests_lint_typecheck')?.status).toBe('fail');
});

it('requires at least one non-superseded maker', () => {
  db.prepare('DELETE FROM worker_leases').run();
  const result = loops.certifyLoopRun('run');
  expect(result.certified).toBe(false);
  expect(result.gates.find(gate => gate.name === 'maker_completion')?.status).toBe('fail');
});

it('preserves a cancelled run and refuses completion even if every lease was reviewed', () => {
  db.prepare('UPDATE loop_runs SET status = ? WHERE id = ?').run('cancelled', 'run');
  const result = loops.certifyLoopRun('run');
  expect(result.run.status).toBe('cancelled');
  expect(result.certified).toBe(false);
  expect(() => loops.completeLoopRun('run', { human_approval_ref: 'fixture' })).toThrow('LOOP_COMPLETION_CANCELLED');
  expect(loops.getLoopRun('run').status).toBe('cancelled');
});

it('preserves completed status on reverify and returns completion idempotently', () => {
  const completed = loops.completeLoopRun('run', { human_approval_ref: 'fixture-original' }).run;
  const eventCount = loops.listLoopEvents('run').filter(event => event.event_type === 'loop_completed').length;
  expect(loops.verifyLoopRun('run').run.status).toBe('completed');
  const repeated = loops.completeLoopRun('run').run;
  expect(repeated.status).toBe('completed');
  expect(repeated.completed_at).toBe(completed.completed_at);
  expect(repeated.metadata.human_approval_ref).toBe('fixture-original');
  expect(loops.listLoopEvents('run').filter(event => event.event_type === 'loop_completed')).toHaveLength(eventCount);
});

it('certifies a fully reviewed high-risk run but still requires human approval to complete', () => {
  const result = loops.certifyLoopRun('run');
  expect(result.certified).toBe(true);
  expect(result.run.status).toBe('ready_for_human_merge');
  expect(result.gates.find(gate => gate.name === 'security_checker_verdict')?.status).toBe('pass');
  expect(result.run.metadata.provenance).toBe('retained');
  expect(() => loops.completeLoopRun('run')).toThrow('LOOP_HUMAN_APPROVAL_REQUIRED');
});

it('ignores reviews of superseded makers consistently when a retry is fully reviewed', () => {
  loops.updateWorkerLeaseStatus('maker-1', 'failed', { superseded_by_maker_lease_id: 'maker-2' });
  loops.updateWorkerLeaseStatus('checker-1', 'prepared', {});
  loops.updateWorkerLeaseStatus('security_checker-1', 'prepared', {});
  expect(loops.certifyLoopRun('run').certified).toBe(true);
  expect(loops.completeLoopRun('run', { human_approval_ref: 'fixture' }).run.status).toBe('completed');
});

it('returns an HTTP conflict rather than a server error for cancelled completion', async () => {
  db.prepare('UPDATE loop_runs SET status = ? WHERE id = ?').run('cancelled', 'run');
  const app = express(); app.use(express.json());
  app.use('/loops', createLoopRoutes(db, undefined, path.join(root, 'evidence')));
  app.use(errorHandler);
  const server = await new Promise<Server>((resolve, reject) => {
    const listener = app.listen(0, '127.0.0.1', () => resolve(listener));
    listener.once('error', reject);
  });
  try {
    const response = await fetch(`http://127.0.0.1:${(server.address() as AddressInfo).port}/loops/runs/run/complete`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ human_approval_ref: 'fixture' }),
    });
    expect(response.status).toBe(409);
    expect(await response.json()).toMatchObject({ error: { code: 'LOOP_COMPLETION_CANCELLED' } });
    expect(loops.getLoopRun('run').status).toBe('cancelled');
  } finally { await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve())); }
});

it('J5: an auto-approved maker fails verification when it touched more than its approved test file', () => {
  const scope = 'packages/server/src/__tests__/a.test.ts';
  loops.patchWorkerLeaseMetadata('maker-1', { auto_approved_scope: scope, changed_files: [scope, 'packages/server/src/services/a.ts'] });
  expect(loops.verifyLoopRun('run').gates.find((g) => g.name === 'auto_approved_scope')?.status).toBe('fail');
  loops.patchWorkerLeaseMetadata('maker-1', { changed_files: [scope] });
  expect(loops.verifyLoopRun('run').gates.find((g) => g.name === 'auto_approved_scope')?.status).toBe('pass');
});

describe('FINDING_FIX_AUTO_APPROVE: a finding-fix maker approved by autonomy:finding-fix-v1 is held to its finding file and 40 diff lines', () => {
  const file = 'packages/server/src/services/ollama-outage-fallback.ts';
  const scopeGate = (meta: Record<string, unknown>) => {
    loops.patchWorkerLeaseMetadata('maker-1', { auto_approved_scope: file, auto_approved_max_lines: 40, diff_max_lines: 60, ...meta });
    return loops.verifyLoopRun('run').gates.find((g) => g.name === 'auto_approved_scope')?.status;
  };
  it('passes with only the finding file and <= 40 diff lines', () => {
    expect(scopeGate({ changed_files: [file], diff_lines: 40 })).toBe('pass');
  });
  it.each([
    ['a second source file', [file, 'packages/server/src/services/other.ts']],
    ['package.json', [file, 'packages/server/package.json']],
    ['the lockfile', [file, 'package-lock.json']],
    ['a config file', [file, 'packages/server/tsconfig.json']],
    ['.github', [file, '.github/workflows/ci.yml']],
    ['a removed test', [file, 'packages/server/src/__tests__/ollama-outage-fallback.test.ts']],
    ['another file only', ['packages/server/src/services/other.ts']],
  ])('fails when the maker also changed %s', (_label, changed) => {
    expect(scopeGate({ changed_files: changed, diff_lines: 10 })).toBe('fail');
  });
  it('fails on a 41-line diff (the lane cap is 40, below the lane diff_max_lines 60)', () => {
    expect(scopeGate({ changed_files: [file], diff_lines: 41 })).toBe('fail');
    expect(loops.verifyLoopRun('run').gates.find((g) => g.name === 'diff_threshold_all_makers')?.status).toBe('pass');
  });
  it('fails when the diff size is not recorded', () => {
    expect(scopeGate({ changed_files: [file], diff_lines: undefined })).toBe('fail');
  });
});

it('admits a real completion to the verified set only after its evidence exists', () => {
  vi.mocked(ExperienceRetrievalService.prototype.indexRun).mockRestore();
  vi.stubEnv('QDRANT_URL', '');
  try {
    db.exec("INSERT INTO goals (id, objective, status, risk_class) VALUES ('g','Check archive recovery','completed','low')");
    db.exec("UPDATE loop_runs SET goal_id='g' WHERE id='run'");
    const service = new ExperienceRetrievalService(db, '');
    const before = Date.now() - 1;
    loops.completeLoopRun('run', { human_approval_ref: 'fixture' });
    expect(service.verifiedExamplesAt(before)).toEqual([]);
    expect(service.verifiedExamplesAt(Date.now())).toEqual(['run']);
  } finally {
    vi.unstubAllEnvs();
  }
});
