import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import Database from 'better-sqlite3';
import { schema } from '../database/schema';
import { runMigrations } from '../database/migrate';
import { BASELINE_GENOME, HOLDOUT_SIZE, INFRA_GIVE_UP, dreamEvolutionEnabled, ensureBaseline, fireCheckVoid, frozenHoldoutCommits, genome, genomeDelivery, genomeFireCheck, generateMutants, gymProdGatesOn, holdout, holdoutEpoch, makerSpeciesKey, mutantDecidingTiers, mutantHoldout, mutantHoldoutKeys, mutantHoldoutTiers, mutantTrialsEnabled, nextTrialAttempt, parseFireCheck, requestedHoldoutEpoch, strategyGenomeFor, trialHeadroomPrecheck, WRITE_TEST_HOLDOUT_MIN, writeTestHoldout, writeTestHoldoutEnabled, writeTestHoldoutKeys } from '../services/genome-registry';
import type { FailureTask } from '../services/gym-failure-tasks';
import type { MutantTask } from '../services/gym-mutants';
import type { HoldoutExclusions } from '../services/holdout-exposure';
import { RemoteGymService } from '../services/remote-gym-service';

const TASK = (commit: string) => ({ commit, source: 'packages/server/src/services/x.ts', tests: ['packages/server/src/__tests__/x.test.ts'], sourceLines: 5 });
const TASKS = Array.from({ length: 40 }, (_, i) => TASK(`c${String(i).padStart(2, '0')}`));
let db: Database.Database;
beforeEach(() => {
  db = new Database(':memory:'); db.pragma('foreign_keys = OFF'); db.exec(schema); runMigrations(db);
  vi.stubEnv('EVOLUTION_GYM_REMOTE_ENABLED', 'true'); vi.stubEnv('LOOP_DAEMON_REPOSITORY_PATH', '/repo');
});
afterEach(() => { vi.unstubAllEnvs(); db.close(); });

const mutant = (id: string, lines: string[]) => db.prepare(`INSERT INTO maker_genomes (id, parent_id, gene, lines_json, origin, status, created_at, updated_at)
  VALUES (?, ?, 'strategy_lines', ?, 'dream', 'trial', datetime('now'), datetime('now'))`).run(id, BASELINE_GENOME, JSON.stringify(lines));

it('Y3: the holdout is picked once, spread over the task list, and never changes', () => {
  const first = holdout(db, TASKS);
  expect(first).toHaveLength(HOLDOUT_SIZE);
  expect(first[0]).toBe('c00'); expect(first[1]).toBe('c02');
  expect(holdout(db, [TASK('zz')])).toEqual(first);
});

it('Y3: trial attempts are paired — the parent first on each holdout task, then the mutant', () => {
  ensureBaseline(db);
  expect(nextTrialAttempt(db, 'atomic@llama-router', ['c00', 'c02'])).toBeNull(); // no trial genome
  mutant('g1', ['Read the failing test first.']);
  expect(nextTrialAttempt(db, 'atomic@llama-router', ['c00', 'c02'])).toEqual({ genomeId: BASELINE_GENOME, commit: 'c00' });
  const attempt = (genome: string, commit: string, reason = 'tests green, source only') => db.prepare(`INSERT INTO loop_runs (id, loop_name, mode, status, findings_json, plan_json, gates_json, next_actions_json, metadata, created_at, updated_at)
    VALUES (?, 'evolution-gym', 'closed', 'completed', '[]', '{}', '[]', '[]', ?, datetime('now'), datetime('now'))`).run(`${genome}-${commit}-${reason.length}`, JSON.stringify({ gym: { commit, species: 'atomic@llama-router', genome }, gym_result: { status: 'success', reason } }));
  attempt(BASELINE_GENOME, 'c00');
  expect(nextTrialAttempt(db, 'atomic@llama-router', ['c00', 'c02'])).toEqual({ genomeId: 'g1', commit: 'c00' });
  attempt('g1', 'c00', 'infra: npm ci failed'); // an infra discard does not count as the attempt
  expect(nextTrialAttempt(db, 'atomic@llama-router', ['c00', 'c02'])).toEqual({ genomeId: 'g1', commit: 'c00' });
  attempt('g1', 'c00');
  expect(nextTrialAttempt(db, 'atomic@llama-router', ['c00', 'c02'])).toEqual({ genomeId: BASELINE_GENOME, commit: 'c02' });
});

it('a holdout task that keeps timing out for a genome becomes unscorable: skipped, and the trial can still settle (prod 02-10)', async () => {
  const { evaluateTrials } = await import('../services/dream-evolution');
  ensureBaseline(db); mutant('g1', ['A']);
  const run = (id: string, genome: string, commit: string, status: string, reason: string) => db.prepare(`INSERT INTO loop_runs (id, loop_name, mode, status, findings_json, plan_json, gates_json, next_actions_json, metadata, created_at, updated_at)
    VALUES (?, 'evolution-gym', 'closed', 'completed', '[]', '{}', '[]', '[]', ?, datetime('now'), datetime('now'))`).run(id, JSON.stringify({ gym: { commit, species: 'atomic@llama-router', genome, prod_gates: 1 }, gym_result: { status, reason, ...(status === 'success' ? { prod_gates: { lint: 'pass' } } : {}) } }));
  run('b0', BASELINE_GENOME, 'c00', 'failure', 'tests still red'); run('b1', BASELINE_GENOME, 'c02', 'success', 'tests green, source only');
  run('g1', 'g1', 'c02', 'success', 'tests green, source only');
  for (let i = 0; i < 3; i++) run(`t${i}`, 'g1', 'c00', 'discarded', `infra: maker crashed or timed out (${i})`);
  expect(nextTrialAttempt(db, 'atomic@llama-router', ['c00', 'c02'])).toBeNull(); // c00 given up for g1, c02 done for both
  const settled = evaluateTrials(db, 'atomic@llama-router', ['c00', 'c02']);
  expect(settled).toEqual([{ id: 'g1', status: 'retired', wins: 1, parentWins: 1 }]); // compared on c02 only: 0 vs 0 discordant
});

it('Z5: the mutant holdout is frozen once (tier 2 and 3, task stored); trials are judged on it, the mined holdout may cost one task net', async () => {
  const { evaluateTrials } = await import('../services/dream-evolution');
  let n = 0;
  const make = (tier: number) => ({ commit: `mut:b:${n}:${tier}:${n++}`, base: 'b', source: 's.ts', tests: ['s.test.ts'], sourceLines: 9, mutant: 'x', tier });
  const first = mutantHoldout(db, make);
  expect(first).toHaveLength(HOLDOUT_SIZE);
  expect(first.map((t) => t.tier).filter((t) => t === 3)).toHaveLength(HOLDOUT_SIZE / 2);
  expect(mutantHoldout(db, make).map((t) => t.commit)).toEqual(first.map((t) => t.commit)); // never re-picked
  ensureBaseline(db); mutant('g1', ['A']);
  const run = (genome: string, commit: string, ok: boolean) => db.prepare(`INSERT INTO loop_runs (id, loop_name, mode, status, findings_json, plan_json, gates_json, next_actions_json, metadata, created_at, updated_at)
    VALUES (?, 'evolution-gym', 'closed', 'completed', '[]', '{}', '[]', '[]', ?, ?, ?)`).run(`${genome}-${commit}`, JSON.stringify({ gym: { commit, species: 'atomic@llama-router', genome, prod_gates: 1 }, gym_result: { status: ok ? 'success' : 'failure', reason: ok ? 'tests green, source only' : 'tests still red', ...(ok ? { prod_gates: { lint: 'pass' } } : {}) } }),
    new Date().toISOString(), new Date().toISOString()); // judged at Date.now() below: seed on the same clock
  const mined = ['c00', 'c02', 'c04'];
  const mutants = first.slice(0, 6).map((t) => t.commit);
  // mined: g1 loses c00 (net -1, allowed); mutants: g1 wins all 6, baseline none -> McNemar p = 1/64
  for (const c of mined) { run(BASELINE_GENOME, c, true); run('g1', c, c !== 'c00'); }
  for (const c of mutants) { run(BASELINE_GENOME, c, false); run('g1', c, true); }
  expect(evaluateTrials(db, 'atomic@llama-router', mined, Date.now(), mutants)).toEqual([{ id: 'g1', status: 'active', wins: 8, parentWins: 3 }]);
  // same mutant win, but two mined tasks lost -> retired
  db.prepare("UPDATE maker_genomes SET status = 'trial', updated_at = '2000-01-01' WHERE id = 'g1'").run();
  db.prepare("UPDATE loop_runs SET metadata = json_set(metadata, '$.gym_result.status', 'failure') WHERE id = 'g1-c02'").run();
  expect(evaluateTrials(db, 'atomic@llama-router', mined, Date.now(), mutants)[0].status).toBe('retired');
});

it('Z5: a new tier set freezes its own mutant holdout next to the old one (nothing deleted); keys follow the configured tiers', () => {
  let n = 0;
  const make = (tier: number) => ({ commit: `mut:b:${n}:${tier}:${n++}`, base: 'b', source: 's.ts', tests: ['s.test.ts'], sourceLines: 9, mutant: 'x', tier });
  const easy = mutantHoldout(db, make, undefined, [2, 3]);
  const hard = mutantHoldout(db, make, undefined, [4, 5]);
  expect(hard).toHaveLength(HOLDOUT_SIZE);
  expect(new Set(hard.map((t) => t.tier))).toEqual(new Set([4, 5]));
  expect(mutantHoldoutKeys(db, [2, 3])).toEqual(easy.map((t) => t.commit).sort());
  expect(mutantHoldoutKeys(db, [4, 5])).toEqual(hard.map((t) => t.commit).sort());
  expect(mutantHoldout(db, make, undefined, [4, 5]).map((t) => t.commit)).toEqual(hard.map((t) => t.commit)); // frozen
  expect(db.prepare('SELECT COUNT(*) AS n FROM gym_mutant_holdout').get()).toEqual({ n: 2 * HOLDOUT_SIZE });
});

it('Y3: with dream evolution on, the remote gym serves trial work with the genome lines and records genome evidence', () => {
  vi.stubEnv('DREAM_EVOLUTION_ENABLED', 'true');
  const svc = new RemoteGymService(db, () => TASKS);
  ensureBaseline(db); mutant('g1', ['Read the failing test first.']);
  const first = svc.claim('workstation', ['atomic@llama-router']) as { runId: string; task: { commit: string }; genome?: { id: string; lines: string[] } };
  expect(first).toMatchObject({ task: { commit: 'c00' }, genome: { id: BASELINE_GENOME, lines: [] } });
  svc.record(first.runId, 'workstation', { status: 'success', changed_files: ['packages/server/src/services/fixed.ts'], diff: '+fixed', reason: 'tests green, source only' });
  const second = svc.claim('workstation', ['atomic@llama-router']) as { runId: string; genome?: { id: string; lines: string[] } };
  expect(second.genome).toEqual({ id: 'g1', lines: ['Read the failing test first.'] });
  svc.record(second.runId, 'workstation', { status: 'failure', reason: 'tests still red' });
  expect(db.prepare("SELECT COUNT(*) AS n FROM skill_outcomes WHERE evidence_refs_json LIKE '%genome:g1%'").get()).toEqual({ n: 1 });
  expect(db.prepare("SELECT COUNT(*) AS n FROM skill_outcomes WHERE evidence_refs_json LIKE '%genome:baseline%'").get()).toEqual({ n: 1 });
  vi.stubEnv('DREAM_EVOLUTION_ENABLED', 'false'); // off: normal replays, no genome
  const normal = svc.claim('workstation', ['atomic@llama-router']) as { genome?: unknown };
  expect(normal.genome).toBeUndefined();
});

it('D2: a production maker of the evolving species is attributed to the active genome (else baseline); other species have none', () => {
  ensureBaseline(db);
  expect(strategyGenomeFor(db, 'remote', 'workstation/atomic@llama-router')?.id).toBe(BASELINE_GENOME);
  expect(strategyGenomeFor(db, 'atomic', 'llama-router')?.id).toBe(BASELINE_GENOME);
  expect(strategyGenomeFor(db, 'opencode', null)).toBeNull();
  mutant('g1', ['Run the target test first.']);
  db.prepare("UPDATE maker_genomes SET status = 'active', updated_at = datetime('now') WHERE id = 'g1'").run();
  expect(strategyGenomeFor(db, 'remote', 'workstation/atomic@llama-router')).toMatchObject({ id: 'g1', lines: ['Run the target test first.'] });
});

it('GENOME_FIRE_CHECK: a VOID trial attempt is not an attempt; after 3 the pair is unscorable', async () => {
  const { unscorable } = await import('../services/genome-registry');
  ensureBaseline(db); mutant('g1', ['A']);
  const run = (id: string, genome: string, commit: string, extra: Record<string, unknown> = {}) => db.prepare(`INSERT INTO loop_runs (id, loop_name, mode, status, findings_json, plan_json, gates_json, next_actions_json, metadata, created_at, updated_at)
    VALUES (?, 'evolution-gym', 'closed', 'completed', '[]', '{}', '[]', '[]', ?, datetime('now'), datetime('now'))`).run(id, JSON.stringify({ gym: { commit, species: 'atomic@llama-router', genome }, gym_result: { status: 'success', reason: 'tests green, source only', ...extra } }));
  run('b0', BASELINE_GENOME, 'c00');
  run('v0', 'g1', 'c00', { void: 'fire_check: 0 of 1 genome lines in the maker prompt' });
  expect(nextTrialAttempt(db, 'atomic@llama-router', ['c00'])).toEqual({ genomeId: 'g1', commit: 'c00' });
  run('v1', 'g1', 'c00', { void: 'fire_check: no evidence that the genome lines reached the maker' }); run('v2', 'g1', 'c00', { void: 'fire_check: x' });
  expect(unscorable(db, 'atomic@llama-router', 'g1', 'c00')).toBe(true);
  expect(nextTrialAttempt(db, 'atomic@llama-router', ['c00'])).toBeNull();
});

/** a failure-derived write_test task as gym-failure-tasks builds it (3 seeded mutants of the target) */
const WT = (i: number): FailureTask => ({ commit: `fail:r${String(i).padStart(2, '0')}`, kind: 'write_test', base: 'a'.repeat(40), source: `packages/server/src/__tests__/w${i}.test.ts`,
  tests: [`packages/server/src/__tests__/w${i}.test.ts`], target: 'packages/server/src/services/widget.ts', sourceLines: 3, run_id: `r${i}`, lane: 'test-gap',
  mutants: [1, 2, 3].map((k) => ({ key: `mut:aaaaaaaaaaaa:packages/server/src/services/widget.ts:1:${k}`, content: `export const widget = () => ${k};\n` })), oracle: 'o' });
const WT_POOL = Array.from({ length: 30 }, (_, i) => WT(i)).reverse();
const attemptRun = (genome: string, commit: string, status = 'success') => db.prepare(`INSERT INTO loop_runs (id, loop_name, mode, status, findings_json, plan_json, gates_json, next_actions_json, metadata, created_at, updated_at)
  VALUES (?, 'evolution-gym', 'closed', 'completed', '[]', '{}', '[]', '[]', ?, datetime('now'), datetime('now'))`).run(`${genome}-${commit}`, JSON.stringify({ gym: { commit, species: 'atomic@llama-router', genome }, gym_result: { status, reason: status === 'success' ? 'tests green, source only' : 'tests still red' } }));

it('WT-HOLDOUT: the write_test holdout is frozen once per epoch (≤ 20, deterministic, mutants stored); too few tasks freeze nothing; a new epoch takes fresh tasks', () => {
  expect(writeTestHoldoutEnabled({})).toBe(false); expect(writeTestHoldoutEnabled({ DREAM_TRIAL_WRITE_TEST_HOLDOUT: 'true' })).toBe(true);
  expect(writeTestHoldout(db, () => WT_POOL.slice(0, WRITE_TEST_HOLDOUT_MIN - 1))).toEqual([]); // too few to judge anything on: wait
  expect(writeTestHoldoutKeys(db)).toEqual([]);
  const first = writeTestHoldout(db, () => WT_POOL);
  const sorted = WT_POOL.map((t) => t.commit).sort();
  expect(first.map((t) => t.commit)).toEqual(sorted.slice(0, HOLDOUT_SIZE));
  expect(first[0]).toEqual(WT(0)); // the whole task (base, target, mutants) is frozen: a deploy changes the checkout
  expect(writeTestHoldout(db, () => [WT(99)]).map((t) => t.commit)).toEqual(first.map((t) => t.commit)); // never re-picked
  expect(writeTestHoldoutKeys(db)).toEqual(first.map((t) => t.commit));
  vi.stubEnv('GYM_HOLDOUT_EPOCH', '1'); // RX-12: a new epoch never reuses a task of another one
  expect(writeTestHoldout(db, () => WT_POOL).map((t) => t.commit)).toEqual(sorted.slice(HOLDOUT_SIZE));
  expect(writeTestHoldoutKeys(db)).toEqual(sorted.slice(HOLDOUT_SIZE));
});

it('WT-HOLDOUT: served in trials after the mined phase, only to a write_test worker, never outside trials; off = as before', () => {
  vi.stubEnv('DREAM_EVOLUTION_ENABLED', 'true'); vi.stubEnv('GYM_FAILURE_TASKS_ENABLED', 'true');
  const svc = new RemoteGymService(db, () => TASKS);
  svc.failureTasks = () => WT_POOL.slice(0, 8);
  ensureBaseline(db); mutant('g1', ['Read the failing test first.']);
  type Claim = { runId: string; task: { commit: string; kind?: string; mutants?: unknown[] }; genome?: { id: string } };
  const claim = (caps: string[] = ['write_test']) => svc.claim('workstation', ['atomic@llama-router'], new Date(), { capabilities: caps }) as Claim;
  // off: the mined holdout is all a trial needs; with no trial left, a write_test worker gets an ordinary failure task
  const frozen = holdout(db, TASKS);
  for (const c of frozen) { attemptRun(BASELINE_GENOME, c); attemptRun('g1', c); }
  const off = claim();
  expect(off.genome).toBeUndefined(); expect(off.task.kind).toBe('write_test');
  expect(writeTestHoldoutKeys(db)).toEqual([]);
  db.prepare('DELETE FROM loop_runs WHERE id = ?').run(off.runId);
  vi.stubEnv('DREAM_TRIAL_WRITE_TEST_HOLDOUT', 'true');
  const keys = WT_POOL.slice(0, 8).map((t) => t.commit).sort();
  const first = claim();
  expect(writeTestHoldoutKeys(db)).toEqual(keys);
  expect(first).toMatchObject({ task: { commit: keys[0], kind: 'write_test' }, genome: { id: BASELINE_GENOME } }); // after the mined phase
  expect(first.task.mutants).toHaveLength(3);
  expect(db.prepare("SELECT json_extract(metadata, '$.gym.mutant_keys') AS k FROM loop_runs WHERE id = ?").get(first.runId)).toEqual({ k: JSON.stringify(WT(22).mutants.map((m) => m.key)) });
  svc.record(first.runId, 'workstation', { status: 'failure', reason: 'tests still red' });
  expect(claim()).toMatchObject({ task: { commit: keys[0] }, genome: { id: 'g1' } }); // paired: then the mutant
  db.prepare("DELETE FROM loop_runs WHERE json_extract(metadata, '$.gym_result') IS NULL").run();
  // a worker without the capability cannot run a write_test task: no trial attempt for it, and never a holdout task
  const plain = claim([]);
  expect(plain.genome).toBeUndefined(); expect(keys).not.toContain(plain.task.commit);
  db.prepare('DELETE FROM loop_runs WHERE id = ?').run(plain.runId);
  // with no trial running, the ordinary failure-task path never serves a frozen holdout task (even an untried one)
  db.prepare("UPDATE maker_genomes SET status = 'retired' WHERE id = 'g1'").run();
  db.prepare("DELETE FROM loop_runs WHERE json_extract(metadata, '$.gym.commit') LIKE 'fail:%'").run();
  expect(keys).toContain(WT(29).commit); expect(keys).not.toContain(WT(0).commit);
  svc.failureTasks = () => [WT(29), WT(0)];
  const ordinary = claim();
  expect(ordinary.genome).toBeUndefined(); expect(ordinary.task.commit).toBe(WT(0).commit);
});

it('env flags: dream evolution, mutant trials, fire check, headroom precheck, prod gates default off; epoch parsed', () => {
  expect(dreamEvolutionEnabled({})).toBe(false);
  expect(dreamEvolutionEnabled({ DREAM_EVOLUTION_ENABLED: 'true' })).toBe(true);
  expect(mutantTrialsEnabled({})).toBe(false);
  expect(mutantTrialsEnabled({ DREAM_TRIAL_MUTANTS: 'true' })).toBe(true);
  expect(genomeFireCheck({})).toBe(false);
  expect(genomeFireCheck({ GENOME_FIRE_CHECK: 'true' })).toBe(true);
  expect(trialHeadroomPrecheck({})).toBe(false);
  expect(trialHeadroomPrecheck({ TRIAL_HEADROOM_PRECHECK: 'true' })).toBe(true);
  expect(gymProdGatesOn({})).toBe(false);
  expect(gymProdGatesOn({ GYM_PROD_GATES: 'true' })).toBe(true);
  expect(requestedHoldoutEpoch({})).toBe(0);
  expect(requestedHoldoutEpoch({ GYM_HOLDOUT_EPOCH: '2' })).toBe(2);
  expect(requestedHoldoutEpoch({ GYM_HOLDOUT_EPOCH: '-1' })).toBe(0);
  expect(requestedHoldoutEpoch({ GYM_HOLDOUT_EPOCH: '1.5' })).toBe(0);
  expect(requestedHoldoutEpoch({ GYM_HOLDOUT_EPOCH: 'x' })).toBe(0);
});

it('mutantHoldoutTiers: parses comma tiers 1-8, defaults 2,3, drops invalid and falls back when empty', () => {
  expect(mutantHoldoutTiers({})).toEqual([2, 3]);
  expect(mutantHoldoutTiers({ DREAM_TRIAL_MUTANT_TIERS: '4,5' })).toEqual([4, 5]);
  expect(mutantHoldoutTiers({ DREAM_TRIAL_MUTANT_TIERS: '1,8' })).toEqual([1, 8]);
  expect(mutantHoldoutTiers({ DREAM_TRIAL_MUTANT_TIERS: '0,9,3' })).toEqual([3]);
  expect(mutantHoldoutTiers({ DREAM_TRIAL_MUTANT_TIERS: 'abc' })).toEqual([2, 3]);
  expect(mutantHoldoutTiers({ DREAM_TRIAL_MUTANT_TIERS: '' })).toEqual([2, 3]);
  expect(mutantHoldoutTiers({ DREAM_TRIAL_MUTANT_TIERS: '2,2,3' })).toEqual([2, 2, 3]);
});

it('makerSpeciesKey: remote host/species → species; non-slash remote model → runtime@model; bare runtime', () => {
  expect(makerSpeciesKey('remote', 'host/atomic@llama-router')).toBe('atomic@llama-router');
  expect(makerSpeciesKey('remote', 'atomic@llama-router')).toBe('remote@atomic@llama-router');
  expect(makerSpeciesKey('remote', null)).toBe('remote');
  expect(makerSpeciesKey('remote', '/host/x')).toBe('remote@/host/x');
  expect(makerSpeciesKey('atomic', 'host/x')).toBe('atomic@host/x');
  expect(makerSpeciesKey('atomic', 'llama-router')).toBe('atomic@llama-router');
  expect(makerSpeciesKey('opencode', null)).toBe('opencode');
  expect(makerSpeciesKey('opencode', undefined)).toBe('opencode');
});

it('genome: parses lines_json, filters non-strings, tolerates malformed JSON; missing row → null', () => {
  const ins = (id: string, lines_json: string) => db.prepare(`INSERT INTO maker_genomes (id, parent_id, gene, lines_json, origin, status, created_at, updated_at)
    VALUES (?, NULL, 'g', ?, 'dream', 'active', 'now', 'now')`).run(id, lines_json);
  ins('gA', '["x","y"]'); ins('gB', 'not json'); ins('gC', '[1, "a", true, "b"]');
  expect(genome(db, 'gA')?.lines).toEqual(['x', 'y']);
  expect(genome(db, 'gB')?.lines).toEqual([]);
  expect(genome(db, 'gC')?.lines).toEqual(['a', 'b']);
  expect(genome(db, 'missing')).toBeNull();
});

it('frozenHoldoutCommits: deciding commits of the current epoch, sorted; calibration rows excluded', () => {
  db.prepare("INSERT INTO gym_holdout (commit_sha, created_at, epoch, role) VALUES ('c02','now',0,'deciding'), ('c00','now',0,'deciding'), ('c01','now',0,'calibration')").run();
  expect(frozenHoldoutCommits(db)).toEqual(['c00', 'c02']);
});

it('holdoutEpoch: a wanted epoch not present waits at the current epoch while a genome is in trial (warns once)', () => {
  db.prepare("INSERT INTO gym_holdout (commit_sha, created_at, epoch) VALUES ('a','now',0), ('b','now',1)").run();
  mutant('g1', ['A']); // status 'trial'
  vi.stubEnv('GYM_HOLDOUT_EPOCH', '2');
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
  expect(holdoutEpoch(db, 'gym_holdout')).toBe(1); // max(0,1)=1, not the wanted 2
  expect(warn).toHaveBeenCalled();
  warn.mockClear();
  holdoutEpoch(db, 'gym_holdout');
  expect(warn).not.toHaveBeenCalled();
  // without a trial genome the wanted epoch is returned even if absent
  db.prepare("UPDATE maker_genomes SET status = 'retired' WHERE id = 'g1'").run();
  expect(holdoutEpoch(db, 'gym_holdout')).toBe(2);
  warn.mockRestore();
});

it('mutantDecidingTiers: a manifest-frozen epoch decides on its own frozen tiers; configured ignored for it', () => {
  expect(mutantDecidingTiers(db, { DREAM_TRIAL_MUTANT_TIERS: '4,5' })).toEqual([4, 5]);
  expect(mutantDecidingTiers(db, {})).toEqual([2, 3]);
  const freeze = (epoch: number) => db.prepare("INSERT INTO gym_holdout_freezes (epoch, manifest_sha256, frozen_at, holdout_size, counts_json, manifest_json) VALUES (?, 'sha', 'now', 40, '{}', '{}')").run(epoch);
  const mt = (tier: number): MutantTask => ({ commit: `m:${tier}`, base: 'b', source: 's.ts', tests: ['s.test.ts'], sourceLines: 1, mutant: 'x', tier });
  freeze(1);
  const ins = db.prepare(`INSERT INTO gym_mutant_holdout (key, task_json, created_at, epoch, role) VALUES (?, ?, 'now', 1, 'deciding')`);
  for (const t of [mt(3), mt(4), mt(5), mt(6)]) ins.run(t.commit, JSON.stringify(t));
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
  expect(mutantDecidingTiers(db, { DREAM_TRIAL_MUTANT_TIERS: '2,3', GYM_HOLDOUT_EPOCH: '1' })).toEqual([3, 4, 5, 6]);
  expect(warn).toHaveBeenCalled();
  // manifest frozen but no deciding mutant tasks → configured returned
  warn.mockClear();
  freeze(2);
  expect(mutantDecidingTiers(db, { DREAM_TRIAL_MUTANT_TIERS: '7,8', GYM_HOLDOUT_EPOCH: '2' })).toEqual([7, 8]);
  expect(warn).not.toHaveBeenCalled();
  // malformed task_json → tier NaN, filtered out → no frozen tiers → configured returned
  freeze(3);
  db.prepare("INSERT INTO gym_mutant_holdout (key, task_json, created_at, epoch, role) VALUES ('bad', 'notjson', 'now', 3, 'deciding')").run();
  expect(mutantDecidingTiers(db, { GYM_HOLDOUT_EPOCH: '3' })).toEqual([2, 3]);
  warn.mockRestore();
});

const noEx = (): HoldoutExclusions => ({ frozen: new Set<string>(), tg: new Set<string>(), trialAttempted: new Set<string>(),
  exposedCommits: new Set<string>(), exposedSources: new Set<string>(), exposedRuns: new Set<string>(), dreamGenomes: 0 });
const mtier = (commit: string, source: string, tier: number): MutantTask => ({ commit, base: 'b', source, tests: ['t'], sourceLines: 1, mutant: 'x', tier });

it('generateMutants: round-robin tiers, breaks on null, caps per source', () => {
  let i = 0;
  const make = (tier: number) => mtier(`c${i}`, `s${i++}`, tier);
  expect(generateMutants(noEx(), make, [2, 3], 4).map((t) => t.tier)).toEqual([2, 3, 2, 3]);
  expect(generateMutants(noEx(), () => null, [2], 3)).toEqual([]);
  let j = 0;
  const same = (tier: number) => mtier(`x${j++}`, 'only.ts', tier);
  expect(generateMutants(noEx(), same, [2], 5, 1)).toHaveLength(1);
});

it('generateMutants: skips already-tried (frozen) and excluded commits', () => {
  const ex: HoldoutExclusions = { ...noEx(), frozen: new Set(['frozen1']), exposedCommits: new Set(['excl']) };
  let k = 0;
  const order = ['frozen1', 'excl', 'n2', 'n3'];
  const make = (tier: number) => { const commit = order[k++]!; return mtier(commit, `s${commit}`, tier); };
  expect(generateMutants(ex, make, [2], 2).map((t) => t.commit)).toEqual(['n2', 'n3']);
});

it('parseFireCheck: validates goal_sha256 (64 lowercase hex) and integer counts (0<=found<=lines)', () => {
  const sha = 'a'.repeat(64);
  expect(parseFireCheck(null)).toBeNull();
  expect(parseFireCheck('x')).toBeNull();
  expect(parseFireCheck({})).toBeNull();
  expect(parseFireCheck({ goal_sha256: 'short' })).toBeNull();
  expect(parseFireCheck({ goal_sha256: 'A'.repeat(64) })).toBeNull();
  expect(parseFireCheck({ goal_sha256: 'x' + sha, genome_lines: 1, genome_lines_found: 1 })).toBeNull();
  expect(parseFireCheck({ goal_sha256: sha + 'x', genome_lines: 1, genome_lines_found: 1 })).toBeNull();
  expect(parseFireCheck({ goal_sha256: 'a', genome_lines: 1, genome_lines_found: 1 })).toBeNull();
  expect(parseFireCheck({ goal_sha256: sha })).toBeNull();
  expect(parseFireCheck({ goal_sha256: sha, genome_lines: 2, genome_lines_found: 1 })).toEqual({ goal_sha256: sha, genome_lines: 2, genome_lines_found: 1 });
  expect(parseFireCheck({ goal_sha256: sha, genome_lines: 0, genome_lines_found: 0 })).toEqual({ goal_sha256: sha, genome_lines: 0, genome_lines_found: 0 });
  expect(parseFireCheck({ goal_sha256: sha, genome_lines: 2, genome_lines_found: 3 })).toBeNull();
  expect(parseFireCheck({ goal_sha256: sha, genome_lines: -1, genome_lines_found: 0 })).toBeNull();
  expect(parseFireCheck({ goal_sha256: sha, genome_lines: 1, genome_lines_found: -1 })).toBeNull();
  expect(parseFireCheck({ goal_sha256: sha, genome_lines: 1.5, genome_lines_found: 0 })).toBeNull();
});

it('fireCheckVoid: baseline/undefined genome or non-settling status → null; no evidence → reason; found<want → reason', () => {
  ensureBaseline(db); mutant('g1', ['A']);
  const sha = 'a'.repeat(64);
  expect(fireCheckVoid(db, undefined, 'success', null)).toBeNull();
  expect(fireCheckVoid(db, BASELINE_GENOME, 'success', null)).toBeNull();
  expect(fireCheckVoid(db, 'g1', 'pending', null)).toBeNull();
  expect(fireCheckVoid(db, 'g1', 'success', null)).toBe('fire_check: no evidence that the genome lines reached the maker');
  expect(fireCheckVoid(db, 'g1', 'failure', null)).toBe('fire_check: no evidence that the genome lines reached the maker');
  expect(fireCheckVoid(db, 'g1', 'success', { goal_sha256: sha, genome_lines: 1, genome_lines_found: 1 })).toBeNull();
  expect(fireCheckVoid(db, 'g1', 'success', { goal_sha256: sha, genome_lines: 0, genome_lines_found: 0 })).toBe('fire_check: 0 of 1 genome lines in the maker prompt');
  // missing genome → want = max(1, 0) = 1
  expect(fireCheckVoid(db, 'ghost', 'success', { goal_sha256: sha, genome_lines: 0, genome_lines_found: 0 })).toBe('fire_check: 0 of 1 genome lines in the maker prompt');
});

it('genomeDelivery: counts trimmed lines present in the assignment; baseline always delivered', () => {
  ensureBaseline(db);
  const baseline = genome(db, BASELINE_GENOME)!;
  expect(genomeDelivery(db, baseline, 'any text')).toMatchObject({ delivered: true, reason: null, genome_lines: 0, genome_lines_found: 0 });
  mutant('g2', ['A', 'B']);
  const g2 = genome(db, 'g2')!;
  expect(genomeDelivery(db, g2, 'A then B')).toMatchObject({ delivered: true, reason: null, genome_lines: 2, genome_lines_found: 2 });
  expect(genomeDelivery(db, g2, 'no match')).toMatchObject({ delivered: false, reason: 'fire_check: 0 of 2 genome lines in the maker prompt', genome_lines_found: 0 });
  mutant('g3', ['  A  ']);
  const g3 = genome(db, 'g3')!;
  expect(genomeDelivery(db, g3, 'A').genome_lines_found).toBe(1);
  expect(genomeDelivery(db, g3, 'no match').genome_lines_found).toBe(0);
});

it('TRIAL_HEADROOM_PRECHECK: the parent\'s whole holdout comes before any mutant attempt', () => {
  vi.stubEnv('TRIAL_HEADROOM_PRECHECK', 'true');
  ensureBaseline(db); mutant('g1', ['A']);
  const attempt = (genome: string, commit: string, reason = 'tests green, source only') => db.prepare(`INSERT INTO loop_runs (id, loop_name, mode, status, findings_json, plan_json, gates_json, next_actions_json, metadata, created_at, updated_at)
    VALUES (?, 'evolution-gym', 'closed', 'completed', '[]', '{}', '[]', '[]', ?, datetime('now'), datetime('now'))`).run(`${genome}-${commit}-${reason.length}`, JSON.stringify({ gym: { commit, species: 'atomic@llama-router', genome }, gym_result: { status: 'success', reason } }));
  expect(nextTrialAttempt(db, 'atomic@llama-router', ['c00', 'c02'])).toEqual({ genomeId: BASELINE_GENOME, commit: 'c00' });
  attempt(BASELINE_GENOME, 'c00');
  // parent c02 before any mutant attempt (precheck): without precheck the mutant c00 would come next
  expect(nextTrialAttempt(db, 'atomic@llama-router', ['c00', 'c02'])).toEqual({ genomeId: BASELINE_GENOME, commit: 'c02' });
});

it('nextTrialAttempt: canServe false skips a task for both parent and mutant (paired order holds)', () => {
  ensureBaseline(db); mutant('g1', ['A']);
  // c00 unservable → c02 served for the parent first
  expect(nextTrialAttempt(db, 'atomic@llama-router', ['c00', 'c02'], (c) => c !== 'c00')).toEqual({ genomeId: BASELINE_GENOME, commit: 'c02' });
});

it('INFRA_GIVE_UP is 3', () => { expect(INFRA_GIVE_UP).toBe(3); });
