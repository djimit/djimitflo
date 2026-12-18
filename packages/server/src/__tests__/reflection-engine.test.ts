import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import Database from 'better-sqlite3';
import { ReflectionEngine } from '../services/reflection-engine';
import { schema } from '../database/schema';
import { runMigrations } from '../database/migrate';
import type { TrajectoryStore } from '../services/trajectory-store';

let db: Database.Database;
let engine: ReflectionEngine;

beforeEach(() => {
  db = new Database(':memory:');
  db.pragma('foreign_keys = ON');
  db.exec(schema);
  runMigrations(db);
  engine = new ReflectionEngine(db);
});

afterEach(() => {
  db?.close();
});

function insertRunWithLeases(runId: string, leases: Array<{ cap: string | null; status: string; runtime?: string }>) {
  db.prepare("INSERT INTO loop_runs (id, loop_name, mode, status, created_at, updated_at) VALUES (?, 'doc-drift-and-small-fix-loop', 'closed', 'completed', datetime('now'), datetime('now'))").run(runId);
  for (let i = 0; i < leases.length; i++) {
    const l = leases[i];
    const leaseId = l.cap ? `${runId}-${l.cap}` : `${runId}-nolease-${i}`;
    const runtime = l.runtime ?? 'opencode';
    db.prepare("INSERT INTO worker_leases (id, loop_run_id, role, runtime, status, capability_id, created_at, updated_at) VALUES (?, ?, 'maker', ?, ?, ?, datetime('now'), datetime('now'))").run(leaseId, runId, runtime, l.status, l.cap);
  }
}

describe('G65: Reflection Engine', () => {
  it('reflects on successful run', () => {
    insertRunWithLeases('run-1', [{ cap: 'ts-fix', status: 'completed' }]);
    const reflection = engine.reflectOnRun('run-1');
    expect(reflection.whatWorked.length).toBe(1);
    expect(reflection.whatFailed.length).toBe(0);
  });

  it('reflects on failed run', () => {
    insertRunWithLeases('run-2', [{ cap: 'ts-fix', status: 'failed' }]);
    const reflection = engine.reflectOnRun('run-2');
    expect(reflection.whatFailed.length).toBe(1);
    expect(reflection.lessonsLearned.length).toBeGreaterThan(0);
  });

  it('generates improvement proposals', () => {
    insertRunWithLeases('run-3', [{ cap: 'ts-fix', status: 'failed' }]);
    engine.reflectOnRun('run-3');
    const improvements = engine.getProposedImprovements();
    expect(improvements.length).toBeGreaterThan(0);
  });

  it('extracts lessons learned', () => {
    insertRunWithLeases('run-4', [{ cap: 'ts-fix', status: 'failed' }, { cap: 'lint-fix', status: 'completed' }]);
    engine.reflectOnRun('run-4');
    const lessons = engine.getLessonsLearned();
    expect(lessons.length).toBeGreaterThan(0);
  });

  it('gets reflection history', () => {
    insertRunWithLeases('run-5', [{ cap: 'ts-fix', status: 'completed' }]);
    engine.reflectOnRun('run-5');
    const reflections = engine.getReflections(10);
    expect(reflections.length).toBe(1);
  });

  it('all success generates positive lesson', () => {
    insertRunWithLeases('run-6', [{ cap: 'ts-fix', status: 'completed' }, { cap: 'lint-fix', status: 'completed' }]);
    const reflection = engine.reflectOnRun('run-6');
    expect(reflection.lessonsLearned.some(l => l.includes('succeeded'))).toBe(true);
  });
});

describe('reflectOnRun message content', () => {
  it('records exact whatWorked message with runtime', () => {
    insertRunWithLeases('r-msg', [{ cap: 'ts-fix', status: 'completed', runtime: 'codex' }]);
    const reflection = engine.reflectOnRun('r-msg');
    expect(reflection.whatWorked).toEqual(['ts-fix succeeded with codex']);
    expect(reflection.whatFailed).toEqual([]);
  });

  it('records exact whatFailed message with runtime', () => {
    insertRunWithLeases('r-fail', [{ cap: 'lint-fix', status: 'failed', runtime: 'opencode' }]);
    const reflection = engine.reflectOnRun('r-fail');
    expect(reflection.whatFailed).toEqual(['lint-fix failed with opencode']);
  });

  it('records exact lesson and improvement for a failed lease', () => {
    insertRunWithLeases('r-fail-lesson', [{ cap: 'unit-test', status: 'failed', runtime: 'codex' }]);
    const reflection = engine.reflectOnRun('r-fail-lesson');
    expect(reflection.lessonsLearned).toContain('codex may not be optimal for unit-test');
    expect(reflection.proposedImprovements).toContain('Try different runtime for unit-test');
  });

  it('records the all-success positive lesson verbatim', () => {
    insertRunWithLeases('r-all', [
      { cap: 'a', status: 'completed' },
      { cap: 'b', status: 'completed' },
    ]);
    const reflection = engine.reflectOnRun('r-all');
    expect(reflection.lessonsLearned).toContain('All tasks succeeded — current strategy is effective');
    expect(reflection.whatFailed.length).toBe(0);
  });

  it('records the more-failures-than-successes lesson and improvement', () => {
    insertRunWithLeases('r-more', [
      { cap: 'a', status: 'failed' },
      { cap: 'b', status: 'failed' },
      { cap: 'c', status: 'completed' },
    ]);
    const reflection = engine.reflectOnRun('r-more');
    expect(reflection.whatFailed.length).toBe(2);
    expect(reflection.whatWorked.length).toBe(1);
    expect(reflection.lessonsLearned).toContain('More failures than successes — review approach');
    expect(reflection.proposedImprovements).toContain('Consider breaking tasks into smaller steps');
  });

  it('does not emit all-success lesson when there are failures', () => {
    insertRunWithLeases('r-mixed', [
      { cap: 'a', status: 'completed' },
      { cap: 'b', status: 'failed' },
    ]);
    const reflection = engine.reflectOnRun('r-mixed');
    expect(reflection.lessonsLearned).not.toContain('All tasks succeeded — current strategy is effective');
    expect(reflection.lessonsLearned).not.toContain('More failures than successes — review approach');
  });

  it('does not emit more-failures lesson when failures equal successes', () => {
    insertRunWithLeases('r-equal', [
      { cap: 'a', status: 'failed' },
      { cap: 'b', status: 'completed' },
    ]);
    const reflection = engine.reflectOnRun('r-equal');
    expect(reflection.lessonsLearned).not.toContain('More failures than successes — review approach');
    expect(reflection.proposedImprovements).not.toContain('Consider breaking tasks into smaller steps');
  });

  it('ignores leases without a capability_id', () => {
    insertRunWithLeases('r-nocap', [
      { cap: null, status: 'completed' },
      { cap: null, status: 'failed' },
    ]);
    const reflection = engine.reflectOnRun('r-nocap');
    expect(reflection.whatWorked).toEqual([]);
    expect(reflection.whatFailed).toEqual([]);
    expect(reflection.lessonsLearned).toEqual([]);
    expect(reflection.proposedImprovements).toEqual([]);
  });

  it('returns a uuid id and ISO createdAt', () => {
    insertRunWithLeases('r-id', [{ cap: 'a', status: 'completed' }]);
    const reflection = engine.reflectOnRun('r-id');
    expect(reflection.id).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/);
    expect(reflection.loopRunId).toBe('r-id');
    expect(() => new Date(reflection.createdAt).toISOString()).not.toThrow();
    expect(new Date(reflection.createdAt).toString()).not.toBe('Invalid Date');
  });

  it('persists the reflection row and reads it back', () => {
    insertRunWithLeases('r-persist', [{ cap: 'a', status: 'failed', runtime: 'codex' }]);
    const reflection = engine.reflectOnRun('r-persist');
    const rows = engine.getReflections(5);
    expect(rows.length).toBe(1);
    expect(rows[0].id).toBe(reflection.id);
    expect(rows[0].whatFailed).toEqual(['a failed with codex']);
  });
});

describe('trajectory delegation', () => {
  it('recordTrajectoryStep is a no-op without a trajectory store', () => {
    expect(() => engine.recordTrajectoryStep({
      runId: 'r', actionType: 'execute', outcome: 'success',
    })).not.toThrow();
  });

  it('delegates recordTrajectoryStep to the configured store with the exact input', () => {
    const recordStep = vi.fn();
    engine.setTrajectoryStore({ recordStep } as unknown as TrajectoryStore);
    const input = {
      runId: 'run-traj',
      actionType: 'execute' as const,
      capabilityId: 'cap-1',
      runtime: 'opencode',
      outcome: 'success' as const,
      durationMs: 42,
      metadata: { foo: 'bar' },
    };
    engine.recordTrajectoryStep(input);
    expect(recordStep).toHaveBeenCalledTimes(1);
    expect(recordStep).toHaveBeenCalledWith(input);
  });

  it('does not delegate when no store is set', () => {
    const recordStep = vi.fn();
    engine.recordTrajectoryStep({ runId: 'r', actionType: 'plan', outcome: 'success' });
    expect(recordStep).not.toHaveBeenCalled();
  });
});

describe('getReflections', () => {
  it('defaults to a limit of 20', () => {
    for (let i = 0; i < 25; i++) {
      insertRunWithLeases(`many-${i}`, [{ cap: 'a', status: 'completed' }]);
      engine.reflectOnRun(`many-${i}`);
    }
    expect(engine.getReflections().length).toBe(20);
  });

  it('respects a smaller explicit limit', () => {
    for (let i = 0; i < 5; i++) {
      insertRunWithLeases(`lim-${i}`, [{ cap: 'a', status: 'completed' }]);
      engine.reflectOnRun(`lim-${i}`);
    }
    expect(engine.getReflections(2).length).toBe(2);
  });
});

describe('getLessonsLearned / getProposedImprovements dedup', () => {
  it('deduplicates identical lessons across reflections', () => {
    insertRunWithLeases('d1', [{ cap: 'a', status: 'failed', runtime: 'codex' }]);
    insertRunWithLeases('d2', [{ cap: 'a', status: 'failed', runtime: 'codex' }]);
    engine.reflectOnRun('d1');
    engine.reflectOnRun('d2');
    const lessons = engine.getLessonsLearned(10);
    // the per-failure lesson is identical, so it appears once
    expect(lessons.filter(l => l === 'codex may not be optimal for a').length).toBe(1);
  });

  it('deduplicates identical improvements across reflections', () => {
    insertRunWithLeases('i1', [{ cap: 'a', status: 'failed' }]);
    insertRunWithLeases('i2', [{ cap: 'a', status: 'failed' }]);
    engine.reflectOnRun('i1');
    engine.reflectOnRun('i2');
    const improvements = engine.getProposedImprovements(10);
    expect(improvements.filter(l => l === 'Try different runtime for a').length).toBe(1);
  });
});

describe('analyzeReflectionPatterns', () => {
  it('reports recurring lessons (count >= 3) and recurring improvements (count >= 2)', () => {
    // Each run has one failed lease (same-cap/codex) producing a lesson and an improvement,
    // plus one completed lease so the "more failures" branch does not also fire.
    for (let i = 0; i < 3; i++) {
      insertRunWithLeases(`p-${i}`, [
        { cap: 'same-cap', status: 'failed', runtime: 'codex' },
        { cap: 'other-cap', status: 'completed', runtime: 'opencode' },
      ]);
      engine.reflectOnRun(`p-${i}`);
    }
    const report = engine.analyzeReflectionPatterns(50);
    expect(report.totalReflections).toBe(3);
    expect(report.recurringPatterns.length).toBe(1);
    expect(report.recurringPatterns[0].count).toBe(3);
    expect(report.recurringPatterns[0].type).toBe('recurring_lesson');
    expect(report.recurringImprovements.length).toBe(1);
    expect(report.recurringImprovements[0].count).toBe(3);
    expect(report.recurringImprovements[0].type).toBe('recurring_improvement');
  });

  it('normalizes lessons case-insensitively and trims whitespace before counting', () => {
    // Manually insert reflections with lessons differing only by case/whitespace.
    const insert = (id: string, lessons: string[]) => {
      db.prepare("INSERT INTO loop_runs (id, loop_name, mode, status, created_at, updated_at) VALUES (?, 'doc-drift-and-small-fix-loop', 'closed', 'completed', datetime('now'), datetime('now'))").run(id);
      db.prepare(`INSERT INTO reflections (id, loop_run_id, what_worked_json, what_failed_json, lessons_learned_json, proposed_improvements_json, created_at)
        VALUES (?, ?, '[]', '[]', ?, '[]', datetime('now'))`).run(id, id, JSON.stringify(lessons));
    };
    insert('norm-1', ['  Slow tests  ']);
    insert('norm-2', ['slow tests']);
    insert('norm-3', ['SLOW TESTS']);
    const report = engine.analyzeReflectionPatterns(50);
    const pat = report.recurringPatterns.find(p => p.lesson === 'slow tests');
    expect(pat).toBeDefined();
    expect(pat!.count).toBe(3);
  });

  it('does not report a recurring lesson when count is below 3', () => {
    insertRunWithLeases('below-1', [{ cap: 'a', status: 'failed', runtime: 'codex' }]);
    insertRunWithLeases('below-2', [{ cap: 'a', status: 'failed', runtime: 'codex' }]);
    engine.reflectOnRun('below-1');
    engine.reflectOnRun('below-2');
    const report = engine.analyzeReflectionPatterns(50);
    expect(report.recurringPatterns.length).toBe(0);
  });

  it('ranks topLessons and topImprovements by descending count and caps at 5', () => {
    // Build two lessons: "a" appears 4 times, "b" appears 2 times.
    const insert = (id: string, lessons: string[]) => {
      db.prepare("INSERT INTO loop_runs (id, loop_name, mode, status, created_at, updated_at) VALUES (?, 'doc-drift-and-small-fix-loop', 'closed', 'completed', datetime('now'), datetime('now'))").run(id);
      db.prepare(`INSERT INTO reflections (id, loop_run_id, what_worked_json, what_failed_json, lessons_learned_json, proposed_improvements_json, created_at)
        VALUES (?, ?, '[]', '[]', ?, '[]', datetime('now'))`).run(id, id, JSON.stringify(lessons));
    };
    for (let i = 0; i < 4; i++) insert(`top-a-${i}`, ['a']);
    for (let i = 0; i < 2; i++) insert(`top-b-${i}`, ['b']);
    const report = engine.analyzeReflectionPatterns(50);
    expect(report.topLessons[0]).toBe('a');
    expect(report.topLessons).toContain('b');
    expect(report.topLessons.length).toBeLessThanOrEqual(5);
  });

  it('returns empty arrays when there are no reflections', () => {
    const report = engine.analyzeReflectionPatterns(50);
    expect(report.totalReflections).toBe(0);
    expect(report.recurringPatterns).toEqual([]);
    expect(report.recurringImprovements).toEqual([]);
    expect(report.topLessons).toEqual([]);
    expect(report.topImprovements).toEqual([]);
  });
});

describe('generateMetaLearningProposals', () => {
  it('produces proposals for recurring lessons and improvements', () => {
    for (let i = 0; i < 3; i++) {
      insertRunWithLeases(`meta-${i}`, [{ cap: 'same-cap', status: 'failed', runtime: 'codex' }]);
      engine.reflectOnRun(`meta-${i}`);
    }
    const proposals = engine.generateMetaLearningProposals();
    expect(proposals.some(p => p.includes('Meta-learning:') && p.includes('"codex may not be optimal for same-cap"') && p.includes('3 times'))).toBe(true);
    expect(proposals.some(p => p.includes('Process improvement:') && p.includes('"try different runtime for same-cap"') && p.includes('3 times'))).toBe(true);
  });

  it('returns no proposals when there are no recurring patterns', () => {
    insertRunWithLeases('meta-none', [{ cap: 'a', status: 'completed' }]);
    engine.reflectOnRun('meta-none');
    expect(engine.generateMetaLearningProposals()).toEqual([]);
  });
});

describe('correlateWithOutcomes', () => {
  function insertRealRun(id: string, status: string) {
    db.prepare("INSERT INTO loop_runs (id, loop_name, mode, status, created_at, updated_at) VALUES (?, 'doc-drift-and-small-fix-loop', 'closed', ?, datetime('now'), datetime('now'))").run(id, status);
  }

  it('correlates reflections with run completion status', () => {
    insertRealRun('corr-1', 'completed');
    insertRealRun('corr-2', 'failed');
    insertRealRun('corr-3', 'completed'); // no reflection
    // reflections directly tied to corr-1 and corr-2 only
    db.prepare(`INSERT INTO reflections (id, loop_run_id, what_worked_json, what_failed_json, lessons_learned_json, proposed_improvements_json, created_at)
      VALUES ('refl-1', 'corr-1', '[]', '[]', '[]', '[]', datetime('now'))`).run();
    db.prepare(`INSERT INTO reflections (id, loop_run_id, what_worked_json, what_failed_json, lessons_learned_json, proposed_improvements_json, created_at)
      VALUES ('refl-2', 'corr-2', '[]', '[]', '[]', '[]', datetime('now'))`).run();
    const report = engine.correlateWithOutcomes();
    expect(report.totalRuns).toBe(3);
    expect(report.runsWithReflections).toBe(2);
    expect(report.reflectionSuccessRate).toBe(0.5); // corr-1 completed, corr-2 failed
    expect(report.overallSuccessRate).toBe(2 / 3);
  });

  it('returns zero rates when there are no runs', () => {
    const report = engine.correlateWithOutcomes();
    expect(report.totalRuns).toBe(0);
    expect(report.runsWithReflections).toBe(0);
    expect(report.reflectionSuccessRate).toBe(0);
    expect(report.overallSuccessRate).toBe(0);
  });

  it('returns zero reflectionSuccessRate when no runs have reflections', () => {
    insertRealRun('no-refl-1', 'completed');
    insertRealRun('no-refl-2', 'completed');
    const report = engine.correlateWithOutcomes();
    expect(report.runsWithReflections).toBe(0);
    expect(report.reflectionSuccessRate).toBe(0);
    expect(report.overallSuccessRate).toBe(1);
  });
});
