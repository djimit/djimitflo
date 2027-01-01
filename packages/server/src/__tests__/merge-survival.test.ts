import { expect, it, vi } from 'vitest';
import Database from 'better-sqlite3';
import { schema } from '../database/schema';
import { runMigrations } from '../database/migrate';
import {
  addedLines, addedLinesV2, checkLoopPrs, emptySettlementCounts, loopPrSettlements,
  mergeSurvivalEnabled, mergeSurvivalV2, minRetained, parseOutcome, prClaimEvidence,
  prEvidenceTime, settlementState, survivalCounts, SURVIVAL_DAYS,
} from '../services/merge-survival';
import { SkillEvolutionEngine } from '../services/skill-evolution-engine';

const NOW_MS = Date.parse('2026-10-30T12:00:00Z');
const DAY = 86_400_000;

const NOW = new Date('2026-10-30T12:00:00Z');
const env = { GITHUB_REPOSITORY: 'o/r', GITHUB_TOKEN: 't' } as NodeJS.ProcessEnv;
const PATCH = '@@ -0,0 +1,3 @@\n+it("adds two", () => {\n+  expect(add(1, 1)).toBe(2);\n+});';

function seed() {
  const db = new Database(':memory:'); db.pragma('foreign_keys = OFF'); db.exec(schema); runMigrations(db);
  const run = (id: string, pr: number) => {
    db.prepare(`INSERT INTO loop_runs (id, loop_name, mode, status, findings_json, plan_json, gates_json, next_actions_json, metadata, created_at, updated_at)
      VALUES (?, 'doc-drift-and-small-fix-loop', 'closed', 'completed', '[]', '{}', '[]', '[]', ?, '2026-10-10T00:00:00Z', '2026-10-10T00:00:00Z')`).run(id, JSON.stringify({ pr_url: `https://github.com/o/r/pull/${pr}` }));
    db.prepare("INSERT INTO worker_leases (id, loop_run_id, role, runtime, status, metadata, created_at, updated_at) VALUES (?, ?, 'maker', 'remote', 'completed', ?, datetime('now'), datetime('now'))")
      .run(`m-${id}`, id, JSON.stringify({ model: 'workstation/atomic@llama-router', prompt_hash: 'abc123' }));
  };
  run('survived', 1); run('rewritten', 2); run('rejected', 3); run('young', 4); run('open', 5);
  return db;
}

it('D1: added lines are the PR content that must survive (blank lines and bare braces ignored)', () => {
  expect(addedLines([{ filename: 'a.test.ts', patch: PATCH }, { filename: 'b.md' }]).get('a.test.ts')).toEqual(['it("adds two", () => {', 'expect(add(1, 1)).toBe(2);']);
});

it('D1: a merged PR survives only if its added lines are still on main after 14 d — a rewritten file is removed, not survived', async () => {
  const db = seed();
  const pulls: Record<string, object> = {
    1: { state: 'closed', merged_at: '2026-10-11T00:00:00Z', created_at: '2026-10-10T00:00:00Z' }, 2: { state: 'closed', merged_at: '2026-10-11T00:00:00Z', created_at: '2026-10-10T12:00:00Z' },
    3: { state: 'closed', merged_at: null }, 4: { state: 'closed', merged_at: '2026-10-25T00:00:00Z' }, 5: { state: 'open', merged_at: null },
  };
  const file = (text: string) => ({ ok: true, status: 200, json: async () => ({ content: Buffer.from(text).toString('base64'), encoding: 'base64' }) });
  const fetchImpl = vi.fn(async (url: string) => {
    const m = /pulls\/(\d+)(\/\w+)?$/.exec(url);
    if (m?.[2] === '/files') return { ok: true, status: 200, json: async () => [{ filename: `t${m[1]}.test.ts`, patch: PATCH }] };
    if (m?.[2] === '/commits') return { ok: true, status: 200, json: async () => [{ commit: { author: { name: 'djimitflo-loop' } } }, ...(m[1] === '1' ? [{ commit: { author: { name: 'reviewer' } } }] : [])] };
    if (m) return { ok: true, status: 200, json: async () => pulls[m[1]] };
    return url.includes('t1.test.ts') ? file('import x\nit("adds two", () => {\n  expect(add(1, 1)).toBe(2);\n});') : file('// rewritten by hand\nit("other", () => {});');
  }) as unknown as typeof fetch;
  // §16 step 9: the merge outcome inherits the skill content hash of the run's own maker outcome (none → null)
  new SkillEvolutionEngine(db).recordOutcome('loop-maker:doc-drift-and-small-fix-loop:remote', { success: true, tokensUsed: 0, durationMs: 0, domain: 'doc-drift-and-small-fix-loop', taskId: 'survived', skillContentHash: 'c'.repeat(64) });
  expect(await checkLoopPrs(db, fetchImpl, env, NOW)).toEqual({ checked: 5, settled: 3 });
  expect(db.prepare("SELECT task_id, skill_content_hash AS h FROM skill_outcomes WHERE domain = 'merge' ORDER BY task_id").all()).toEqual([
    { task_id: 'rejected', h: null }, { task_id: 'rewritten', h: null }, { task_id: 'survived', h: 'c'.repeat(64) }]);
  const outcomes = db.prepare("SELECT task_id, success, evidence_refs_json FROM skill_outcomes WHERE domain = 'merge' ORDER BY task_id").all() as Array<{ task_id: string; success: number; evidence_refs_json: string }>;
  expect(outcomes.map((o) => [o.task_id, o.success])).toEqual([['rejected', 0], ['rewritten', 0], ['survived', 1]]);
  const survived = JSON.parse((db.prepare("SELECT metadata FROM loop_runs WHERE id = 'survived'").get() as { metadata: string }).metadata).pr_outcome;
  expect(survived).toMatchObject({ state: 'merged', survived: true, retained: 1, human_commits: 1, review_latency_h: 24, attribution: { runtime: 'remote', prompt_hash: 'abc123' } });
  const rewritten = JSON.parse((db.prepare("SELECT metadata FROM loop_runs WHERE id = 'rewritten'").get() as { metadata: string }).metadata).pr_outcome;
  expect(rewritten).toMatchObject({ survived: false, retained: 0 });
  // settled runs are never checked again; young (merged < 14 d) and open stay pending
  expect(await checkLoopPrs(db, fetchImpl, env, NOW)).toEqual({ checked: 2, settled: 0 });
});

it('mergeSurvivalEnabled / mergeSurvivalV2 are default-off and opt-in on "true" only', () => {
  expect(mergeSurvivalEnabled({})).toBe(false);
  expect(mergeSurvivalEnabled({ MERGE_SURVIVAL_ENABLED: 'false' })).toBe(false);
  expect(mergeSurvivalEnabled({ MERGE_SURVIVAL_ENABLED: 'true' })).toBe(true);
  expect(mergeSurvivalV2({})).toBe(false);
  expect(mergeSurvivalV2({ MERGE_SURVIVAL_V2: '1' })).toBe(false);
  expect(mergeSurvivalV2({ MERGE_SURVIVAL_V2: 'true' })).toBe(true);
});

it('prEvidenceTime parses sqlite and ISO timestamps and rejects impossible days', () => {
  expect(Number.isFinite(prEvidenceTime(123 as unknown))).toBe(false);
  expect(Number.isNaN(prEvidenceTime(undefined as unknown))).toBe(true);
  // sqlite format → treated as UTC
  expect(prEvidenceTime('2026-10-11 00:00:00')).toBe(Date.parse('2026-10-11T00:00:00Z'));
  expect(prEvidenceTime('2026-10-11 00:00:00.123')).toBe(Date.parse('2026-10-11T00:00:00.123Z'));
  // ISO with Z
  expect(prEvidenceTime('2026-10-11T00:00:00Z')).toBe(Date.parse('2026-10-11T00:00:00Z'));
  expect(prEvidenceTime('2024-02-29T23:59:59Z')).toBe(Date.parse('2024-02-29T23:59:59Z'));
  // ISO with numeric offset
  expect(prEvidenceTime('2026-10-11T12:00:00+12:00')).toBe(Date.parse('2026-10-11T12:00:00+12:00'));
  expect(prEvidenceTime('2026-10-11T00:00:00-08:00')).toBe(Date.parse('2026-10-11T00:00:00-08:00'));
  // boundary hours 00 / 23 accepted
  expect(Number.isFinite(prEvidenceTime('2026-10-11T00:00:00Z'))).toBe(true);
  expect(Number.isFinite(prEvidenceTime('2026-10-11T23:59:59Z'))).toBe(true);
  // impossible calendar day rolls forward → rejected by the day guard
  expect(Number.isNaN(prEvidenceTime('2026-02-30T00:00:00Z'))).toBe(true);
  expect(Number.isNaN(prEvidenceTime('2026-13-01T00:00:00Z'))).toBe(true);
  // malformed formats → NaN
  expect(Number.isNaN(prEvidenceTime('2026-10-11'))).toBe(true);
  expect(Number.isNaN(prEvidenceTime('2026-10-11 00:00:00Z'))).toBe(true);
  expect(Number.isNaN(prEvidenceTime('2026-10-11T24:00:00Z'))).toBe(true);
  expect(Number.isNaN(prEvidenceTime('2026-10-11T12:60:00Z'))).toBe(true);
  expect(Number.isNaN(prEvidenceTime('2026-10-11T12:00:00'))).toBe(true);
});

it('settlementState: no outcome → OPEN_BLOCKED then never_polled anomaly', () => {
  const created = '2026-10-30T11:30:00Z'; // 30 min before now, within one interval + slack
  expect(settlementState(created, null, NOW_MS)).toMatchObject({ state: 'OPEN_BLOCKED', reason: 'not_polled_yet', terminal: false, since: created });
  const old = '2026-09-01T00:00:00Z'; // far past the slack
  expect(settlementState(old, null, NOW_MS)).toMatchObject({ state: 'PIPELINE_ANOMALY', reason: 'never_polled' });
  expect(settlementState('not-a-date', null, NOW_MS)).toMatchObject({ state: 'PIPELINE_ANOMALY', reason: 'never_polled:no_created_at' });
});

it('settlementState: outcome without state is an anomaly', () => {
  expect(settlementState(null, { merged_at: '2026-10-11T00:00:00Z' }, NOW_MS)).toMatchObject({ state: 'PIPELINE_ANOMALY', reason: 'outcome_without_state' });
});

it('settlementState: open outcomes stay OPEN_BLOCKED unless settlement leaked in', () => {
  expect(settlementState('2026-10-10T00:00:00Z', { state: 'open' }, NOW_MS)).toMatchObject({ state: 'OPEN_BLOCKED', reason: 'open' });
  expect(settlementState('2026-10-10T00:00:00Z', { state: 'open', merged_at: '2026-10-11T00:00:00Z' }, NOW_MS)).toMatchObject({ state: 'PIPELINE_ANOMALY', reason: 'open_with_merged_at' });
  expect(settlementState('2026-10-10T00:00:00Z', { state: 'open', settled_at: '2026-10-12T00:00:00Z' }, NOW_MS)).toMatchObject({ state: 'PIPELINE_ANOMALY', reason: 'settled_while_unmerged' });
  expect(settlementState('2026-10-10T00:00:00Z', { state: 'open', survived: true }, NOW_MS)).toMatchObject({ state: 'PIPELINE_ANOMALY', reason: 'settled_while_unmerged' });
});

it('settlementState: closed unmerged is a terminal OPEN_BLOCKED (or anomaly on bad data)', () => {
  const closedAt = '2026-10-15T00:00:00Z';
  expect(settlementState(null, { state: 'closed_unmerged', settled_at: closedAt }, NOW_MS)).toMatchObject({ state: 'OPEN_BLOCKED', reason: 'closed_unmerged', terminal: true, since: closedAt });
  expect(settlementState(null, { state: 'closed_unmerged', settled_at: closedAt, merged_at: '2026-10-11T00:00:00Z' }, NOW_MS)).toMatchObject({ state: 'PIPELINE_ANOMALY', reason: 'closed_unmerged_with_merged_at' });
  expect(settlementState(null, { state: 'closed_unmerged', settled_at: closedAt, survived: false }, NOW_MS)).toMatchObject({ state: 'PIPELINE_ANOMALY', reason: 'settled_while_unmerged' });
  expect(settlementState(null, { state: 'closed_unmerged' }, NOW_MS)).toMatchObject({ state: 'PIPELINE_ANOMALY', reason: 'closed_without_settlement' });
  expect(settlementState(null, { state: 'closed_unmerged', settled_at: '2027-01-01T00:00:00Z' }, NOW_MS)).toMatchObject({ state: 'PIPELINE_ANOMALY', reason: 'settled_at_in_future' });
});

it('settlementState: merged needs merged_at and a future check is an anomaly', () => {
  expect(settlementState(null, { state: 'merged' }, NOW_MS)).toMatchObject({ state: 'PIPELINE_ANOMALY', reason: 'merged_without_merged_at' });
  expect(settlementState(null, { state: 'merged', merged_at: '2027-01-01T00:00:00Z' }, NOW_MS)).toMatchObject({ state: 'PIPELINE_ANOMALY', reason: 'merged_at_in_future' });
});

it('settlementState: merged inside the 14 d window is pending', () => {
  const mergedAt = '2026-10-28T00:00:00Z'; // 2 days ago, < 14 d
  expect(settlementState(null, { state: 'merged', merged_at: mergedAt }, NOW_MS)).toMatchObject({ state: 'MERGED_SURVIVAL_PENDING', reason: 'within_14d_window', since: mergedAt });
});

it('settlementState: merged past the window but not yet checked is awaiting, then overdue', () => {
  const mergedAt = '2026-10-16T06:00:00Z'; // 14 d ended 6 h ago, within poll slack → awaiting
  expect(settlementState(null, { state: 'merged', merged_at: mergedAt }, NOW_MS)).toMatchObject({ state: 'MERGED_SURVIVAL_PENDING', reason: 'awaiting_survival_check' });
  const veryOld = '2026-08-01T00:00:00Z'; // well past window + poll slack → overdue
  expect(settlementState(null, { state: 'merged', merged_at: veryOld }, NOW_MS)).toMatchObject({ state: 'PIPELINE_ANOMALY', reason: 'survival_check_overdue' });
});

it('settlementState: settled merged outcomes resolve to survived/regressed with edge anomalies', () => {
  const mergedAt = '2026-10-11T00:00:00Z';
  const settledAt = '2026-10-30T00:00:00Z'; // 19 days after merge, in the past
  expect(settlementState(null, { state: 'merged', merged_at: mergedAt, settled_at: settledAt, survived: true }, NOW_MS))
    .toMatchObject({ state: 'SETTLED_SURVIVED', reason: 'survived', terminal: false, since: settledAt });
  expect(settlementState(null, { state: 'merged', merged_at: mergedAt, settled_at: settledAt, survived: false }, NOW_MS))
    .toMatchObject({ state: 'SETTLED_REGRESSED', reason: 'removed', since: settledAt });
  // settled exactly at window end (14 d) is valid
  const atWindow = new Date(Date.parse(mergedAt) + SURVIVAL_DAYS * DAY).toISOString();
  expect(settlementState(null, { state: 'merged', merged_at: mergedAt, settled_at: atWindow, survived: true }, NOW_MS).state).toBe('SETTLED_SURVIVED');
  // settled before the window ended → anomaly
  const beforeWindow = new Date(Date.parse(mergedAt) + 5 * DAY).toISOString();
  expect(settlementState(null, { state: 'merged', merged_at: mergedAt, settled_at: beforeWindow }, NOW_MS)).toMatchObject({ state: 'PIPELINE_ANOMALY', reason: 'settled_before_window' });
  // settled_at in the future → anomaly
  expect(settlementState(null, { state: 'merged', merged_at: mergedAt, settled_at: '2027-01-01T00:00:00Z' }, NOW_MS)).toMatchObject({ state: 'PIPELINE_ANOMALY', reason: 'settled_at_in_future' });
  // unparseable settled_at → anomaly
  expect(settlementState(null, { state: 'merged', merged_at: mergedAt, settled_at: 'garbage' }, NOW_MS)).toMatchObject({ state: 'PIPELINE_ANOMALY', reason: 'unparseable_settled_at' });
  // survived flag present without settled_at → anomaly
  expect(settlementState(null, { state: 'merged', merged_at: mergedAt, survived: true }, NOW_MS)).toMatchObject({ state: 'PIPELINE_ANOMALY', reason: 'survived_without_settled_at' });
  // survived flag AND not_scored together → anomaly
  expect(settlementState(null, { state: 'merged', merged_at: mergedAt, settled_at: settledAt, survived: true, not_scored: 'docs_only' }, NOW_MS)).toMatchObject({ state: 'PIPELINE_ANOMALY', reason: 'verdict_and_not_scored' });
  // settled without a verdict and without not_scored → anomaly
  expect(settlementState(null, { state: 'merged', merged_at: mergedAt, settled_at: settledAt }, NOW_MS)).toMatchObject({ state: 'PIPELINE_ANOMALY', reason: 'settled_without_verdict' });
  // settled without a verdict but flagged not_scored → anomaly naming it
  expect(settlementState(null, { state: 'merged', merged_at: mergedAt, settled_at: settledAt, not_scored: 'deletion_only' }, NOW_MS)).toMatchObject({ state: 'PIPELINE_ANOMALY', reason: 'not_scored:deletion_only' });
});

it('settlementState: unknown state is an anomaly', () => {
  expect(settlementState(null, { state: 'wat' }, NOW_MS)).toMatchObject({ state: 'PIPELINE_ANOMALY', reason: 'unknown_state:wat' });
  const long = 'x'.repeat(60);
  expect(settlementState(null, { state: long }, NOW_MS).reason).toBe(`unknown_state:${long.slice(0, 40)}`);
});

it('settlementState: age_days is computed from since and null when since is unparseable', () => {
  const since = '2026-10-29T12:00:00Z'; // exactly 1 day before NOW_MS
  expect(settlementState(null, { state: 'closed_unmerged', settled_at: since }, NOW_MS).age_days).toBe(1);
  expect(settlementState(null, { state: 'closed_unmerged', settled_at: 'garbage' }, NOW_MS).age_days).toBeNull();
});

it('survivalCounts rates only SETTLED_SURVIVED/SETTLED_REGRESSED', () => {
  expect(survivalCounts(['SETTLED_SURVIVED', 'SETTLED_REGRESSED', 'SETTLED_SURVIVED', 'MERGED_SURVIVAL_PENDING', 'PIPELINE_ANOMALY']))
    .toEqual({ survived: 2, regressed: 1, settled: 3, rate: +(2 / 3).toFixed(3) });
  expect(survivalCounts([])).toEqual({ survived: 0, regressed: 0, settled: 0, rate: null });
  expect(survivalCounts(['SETTLED_SURVIVED'])).toEqual({ survived: 1, regressed: 0, settled: 1, rate: 1 });
});

it('parseOutcome: null/empty → null, object → itself, non-object/json → unknown state', () => {
  expect(parseOutcome(null)).toBeNull();
  expect(parseOutcome(undefined)).toBeNull();
  expect(parseOutcome('')).toBeNull();
  const o = { state: 'merged', survived: true };
  expect(parseOutcome(JSON.stringify(o))).toEqual(o);
  expect(parseOutcome('not json')).toEqual({ state: 'unparseable' });
  expect(parseOutcome('42')).toEqual({ state: 'unparseable' });
  expect(parseOutcome('null')).toEqual({ state: 'unparseable' });
});

it('emptySettlementCounts initializes every settlement state to 0', () => {
  const counts = emptySettlementCounts();
  for (const v of Object.values(counts)) expect(v).toBe(0);
  expect(Object.keys(counts).sort()).toEqual([...new Set([...Object.keys(counts)])].sort());
});

it('minRetained: valid (0,1] env override else default 0.5', () => {
  expect(minRetained({})).toBe(0.5);
  expect(minRetained({ MERGE_SURVIVAL_MIN_RETAINED: '0.7' })).toBe(0.7);
  expect(minRetained({ MERGE_SURVIVAL_MIN_RETAINED: '1' })).toBe(1);
  expect(minRetained({ MERGE_SURVIVAL_MIN_RETAINED: '0' })).toBe(0.5);
  expect(minRetained({ MERGE_SURVIVAL_MIN_RETAINED: '-0.5' })).toBe(0.5);
  expect(minRetained({ MERGE_SURVIVAL_MIN_RETAINED: '1.5' })).toBe(0.5);
  expect(minRetained({ MERGE_SURVIVAL_MIN_RETAINED: 'abc' })).toBe(0.5);
});

it('addedLinesV2 keeps "++"-prefixed content and drops only real diff headers', () => {
  const patch = '@@ -0,0 +1,2 @@\n+++ b/foo.ts\n++const xx = 1;\n+keepme;\n';
  const got = addedLinesV2([{ filename: 'foo.ts', patch }]);
  expect(got.get('foo.ts')).toEqual(['+const xx = 1;', 'keepme;']);
  // '+++ random' is not a real a/b//dev/null header → kept as content by v2
  expect(addedLinesV2([{ filename: 'a', patch: '@@ \n+++ random\n+keepme;\n' }]).get('a')).toEqual(['++ random', 'keepme;']);
  expect(addedLinesV2([{ filename: 'b', patch: '' }]).has('b')).toBe(false);
  expect(addedLinesV2([]).size).toBe(0);
});

it('addedLines ignores blank/short lines and bare braces', () => {
  expect(addedLines([{ filename: 'x', patch: '@@ \n+abcd;\n+xy;\n+   \n+efghi;\n' }]).get('x')).toEqual(['abcd;', 'efghi;']);
});

it('prClaimEvidence: merger verdict from merge state', () => {
  const mergedAt = '2026-10-11T00:00:00Z';
  expect(prClaimEvidence('merger', { state: 'merged', merged_at: mergedAt }, NOW_MS)).toEqual({ evidence: 'merge_state_record', verdict: true });
  expect(prClaimEvidence('merger', { state: 'merged', merged_at: '2027-01-01T00:00:00Z' }, NOW_MS).verdict).toBeNull();
  const closed = '2026-10-15T00:00:00Z';
  expect(prClaimEvidence('merger', { state: 'closed_unmerged', settled_at: closed }, NOW_MS)).toEqual({ evidence: 'merge_state_record', verdict: false });
  expect(prClaimEvidence('merger', null, NOW_MS)).toEqual({ evidence: 'merge_state_record', verdict: null });
  expect(prClaimEvidence('merger', { state: 'open' }, NOW_MS).verdict).toBeNull();
});

it('prClaimEvidence: retention verdict from a dated survival settlement', () => {
  const mergedAt = '2026-10-11T00:00:00Z';
  const settledAt = '2026-10-30T00:00:00Z';
  expect(prClaimEvidence('retention', { state: 'merged', merged_at: mergedAt, settled_at: settledAt, survived: true }, NOW_MS))
    .toEqual({ evidence: 'dated_survival_verdict', verdict: true });
  expect(prClaimEvidence('retention', { state: 'merged', merged_at: mergedAt, settled_at: settledAt, survived: false }, NOW_MS))
    .toEqual({ evidence: 'dated_survival_verdict', verdict: false });
  expect(prClaimEvidence('retention', { state: 'merged', merged_at: mergedAt }, NOW_MS)).toEqual({ evidence: 'dated_survival_verdict', verdict: null });
  expect(prClaimEvidence('retention', null, NOW_MS)).toEqual({ evidence: 'dated_survival_verdict', verdict: null });
});

it('loopPrSettlements derives settlements per loop PR (repo filter is case-insensitive)', () => {
  const db = seed();
  const all = loopPrSettlements(db, NOW_MS);
  expect(all.length).toBe(5);
  expect(all.every((r) => r.repo === 'o/r')).toBe(true);
  // never polled past the slack window → anomaly, not a survival verdict
  expect(all.every((r) => r.settlement.state === 'PIPELINE_ANOMALY' && r.settlement.reason === 'never_polled')).toBe(true);
  const none = loopPrSettlements(db, NOW_MS, 'other/repo');
  expect(none.length).toBe(0);
  const primary = loopPrSettlements(db, NOW_MS, 'O/R');
  expect(primary.length).toBe(5);
});
