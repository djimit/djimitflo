import { expect, it } from 'vitest';
import { daemonCheckOptions, daemonMakerTimeoutMs, daemonReviewerTimeoutMs } from '../services/loop-daemon';

it('defaults to the standard scripts and 120 s', () => {
  expect(daemonCheckOptions({})).toEqual({ timeout_ms: 120_000 });
});
it('scopes scripts and clamps the timeout to 600 s', () => {
  expect(daemonCheckOptions({ LOOP_DAEMON_CHECK_SCRIPTS: ' test:changed, lint ,', LOOP_DAEMON_CHECK_TIMEOUT_MS: '900000' }))
    .toEqual({ scripts: ['test:changed', 'lint'], timeout_ms: 600_000 });
  expect(daemonCheckOptions({ LOOP_DAEMON_CHECK_TIMEOUT_MS: 'x' }).timeout_ms).toBe(120_000);
});
it('gives reviewers 300 s by default, configurable and clamped to 900 s (prod 2026-09-24: 2/7 reviews hit 120 s)', () => {
  expect(daemonReviewerTimeoutMs({})).toBe(300_000);
  expect(daemonReviewerTimeoutMs({ LOOP_REVIEWER_TIMEOUT_MS: '240000' })).toBe(240_000);
  expect(daemonReviewerTimeoutMs({ LOOP_REVIEWER_TIMEOUT_MS: '5000000' })).toBe(900_000);
  expect(daemonReviewerTimeoutMs({ LOOP_REVIEWER_TIMEOUT_MS: 'x' })).toBe(300_000);
});

it('maker timeout: 600 s for the mutation lane, else LOOP_MAKER_TIMEOUT_MS (default 300 s, capped at 600 s)', () => {
  expect(daemonMakerTimeoutMs(true, {})).toBe(600_000);
  expect(daemonMakerTimeoutMs(false, {})).toBe(300_000);
  expect(daemonMakerTimeoutMs(false, { LOOP_MAKER_TIMEOUT_MS: '450000' })).toBe(450_000);
  expect(daemonMakerTimeoutMs(false, { LOOP_MAKER_TIMEOUT_MS: '9999999' })).toBe(600_000);
});

it('MUTATION_MAKER_TIMEOUT_MS raises only the mutation lane, between 600 s and 900 s', () => {
  expect(daemonMakerTimeoutMs(true, { MUTATION_MAKER_TIMEOUT_MS: '900000' })).toBe(900_000);
  expect(daemonMakerTimeoutMs(true, { MUTATION_MAKER_TIMEOUT_MS: '9999999' })).toBe(900_000);
  expect(daemonMakerTimeoutMs(true, { MUTATION_MAKER_TIMEOUT_MS: '1000' })).toBe(600_000);
  expect(daemonMakerTimeoutMs(true, { MUTATION_MAKER_TIMEOUT_MS: 'x' })).toBe(600_000);
  expect(daemonMakerTimeoutMs(false, { MUTATION_MAKER_TIMEOUT_MS: '900000' })).toBe(300_000);
});

it('A3+EV3: a maker that timed out or crashed without a change is infra_failed; one that exited non-zero after changing files regressed', async () => {
  const Database = (await import('better-sqlite3')).default;
  const { schema } = await import('../database/schema');
  const { runMigrations } = await import('../database/migrate');
  const { runOutcomeOnFailure } = await import('../services/loop-daemon');
  const db = new Database(':memory:'); db.pragma('foreign_keys = OFF'); db.exec(schema); runMigrations(db);
  const lease = (id: string, meta: object) => db.prepare("INSERT INTO worker_leases (id, loop_run_id, role, runtime, status, metadata) VALUES (?, 'r', 'maker', 'opencode', 'failed', ?)").run(id, JSON.stringify(meta));
  lease('timeout', { timed_out: true, failure_reason: 'maker_gate_failed:maker_runtime_exit_zero,diff_under_threshold' });
  lease('contract', { failure_reason: 'runtime_contract_unavailable_or_drifted' });
  lease('evaluated', { exit_status: 0 }); // ran, produced a change, checks/reviewers rejected it
  lease('never-ran', {}); // prod fbbe8eb6: no exit status, no completion, no checks
  lease('exit127', { exit_status: 0, changed_files: ['a.test.ts'], deterministic_checks: [{ exit_status: 127 }, { exit_status: 0 }] }); // prod 5e75951a
  lease('no-diff', { exit_status: 0, changed_files: [], deterministic_checks: [{ exit_status: 0 }] }); // prod f502ad83
  lease('real-failure', { exit_status: 0, changed_files: ['a.ts'], deterministic_checks: [{ exit_status: 1 }] });
  // EV3 prod 03-10: exit 1 after editing README/CONTRIBUTING is the maker's fault; exit 1 without a change is a crash
  lease('wrong-change', { exit_status: 1, failure_reason: 'maker_gate_failed:maker_runtime_exit_zero', changed_files: ['README.md', 'CONTRIBUTING.md'] });
  lease('crash', { exit_status: 1, failure_reason: 'maker_gate_failed:maker_runtime_exit_zero', changed_files: [] });
  expect(['timeout', 'contract', 'evaluated', 'never-ran', 'exit127', 'no-diff', 'real-failure', 'wrong-change', 'crash'].map((id) => runOutcomeOnFailure(db, id)))
    .toEqual(['infra_failed', 'infra_failed', 'regressed', 'infra_failed', 'infra_failed', 'no_change', 'regressed', 'regressed', 'infra_failed']);
  db.close();
});
