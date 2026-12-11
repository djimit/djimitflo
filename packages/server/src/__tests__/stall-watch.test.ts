import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import Database from 'better-sqlite3';
import { schema } from '../database/schema';
import { runMigrations } from '../database/migrate';
import { detectStalls, detectStallsWithHealth } from '../services/stall-watch';
import { infraFailing } from '../services/evolution-gym-service';
import { SkillEvolutionEngine } from '../services/skill-evolution-engine';
/** capability chain (stall-watch): a configured environment, so these tests see only the legacy detectors they assert on */
const C = { DJIMITFLO_SKILLS_DIR: __dirname, DJIMIT_SKILL_TRAINING_EVAL_RUNNER: __filename };

let db: Database.Database;
const NOW = Date.parse('2026-09-27T18:00:00Z');
const at = (hoursAgo: number) => new Date(NOW - hoursAgo * 3_600_000).toISOString();
beforeEach(() => { db = new Database(':memory:'); db.exec(schema); runMigrations(db); db.pragma('foreign_keys = OFF'); new SkillEvolutionEngine(db); });
afterEach(() => db.close());
const subsystems = (env: NodeJS.ProcessEnv = {}) => detectStalls(db, NOW, { ...C, ...env }).map((s) => s.subsystem).sort();

it('is quiet on a healthy system', () => {
  db.prepare("INSERT INTO skill_outcomes (id, skill_id, success, tokens_used, duration_ms, domain, created_at) VALUES ('o1', 'loop-maker:gym:atomic', 1, 0, 1, 'gym', ?)").run(at(1));
  expect(subsystems({ EVOLUTION_GYM_ENABLED: 'true' })).toEqual([]);
});

it('fires on the three silent failures of 2026-09-27', () => {
  // gym benched: last outcome 10 h ago, three infra discards since
  db.prepare("INSERT INTO skill_outcomes (id, skill_id, success, tokens_used, duration_ms, domain, created_at) VALUES ('o1', 'loop-maker:gym:atomic', 1, 0, 1, 'gym', ?)").run(at(10));
  for (const i of [1, 2, 3]) db.prepare("INSERT INTO loop_runs (id, loop_name, mode, status, metadata, created_at) VALUES (?, 'evolution-gym', 'closed', 'completed', ?, ?)").run(`g${i}`, JSON.stringify({ gym_result: { reason: 'infra: maker produced nothing (no change)' } }), at(9 - i));
  // safety check swallowed by 429s
  for (let i = 0; i < 12; i++) db.prepare("INSERT INTO judgments (id, judgment, subject_type, subject_id, state_hash, mode, decision, reason, created_at) VALUES (?, 'content_safety', 'kb_page', ?, 'h', 'shadow', ?, 'x', ?)").run(`j${i}`, `p${i}`, i < 8 ? 'error' : 'yes', at(1));
  // review goal left running after its run completed
  db.prepare("INSERT INTO goals (id, objective, risk_class, status, created_at, updated_at) VALUES ('g-z', 'review', 'low', 'running', ?, ?)").run(at(20), at(20));
  db.prepare("INSERT INTO loop_runs (id, loop_name, mode, status, goal_id, created_at) VALUES ('r-z', 'repo-maintenance-loop', 'closed', 'completed', 'g-z', ?)").run(at(20));
  expect(subsystems({ EVOLUTION_GYM_ENABLED: 'true' })).toEqual(['goals', 'gym', 'judgment:content_safety']);
  expect(detectStalls(db, NOW, { ...C, EVOLUTION_GYM_ENABLED: 'true' }).find((s) => s.subsystem === 'gym')?.detail).toContain('3 infra discard');
  expect(subsystems()).not.toContain('gym'); // gym disabled: not a stall
});

it('names a benched species even while other species keep producing outcomes', () => {
  db.prepare("INSERT INTO skill_outcomes (id, skill_id, success, tokens_used, duration_ms, domain, created_at) VALUES ('o1', 'loop-maker:gym:opencode', 1, 0, 1, 'gym', ?)").run(at(1));
  const run = (id: string, sp: string, reason: string, h: number) => db.prepare("INSERT INTO loop_runs (id, loop_name, mode, status, metadata, created_at) VALUES (?, 'evolution-gym', 'closed', 'completed', ?, ?)").run(id, JSON.stringify({ gym: { species: sp }, gym_result: { reason } }), at(h));
  run('a1', 'atomic@llama-router', 'infra: maker produced nothing (no change)', 3); run('a2', 'atomic@llama-router', 'infra: maker produced nothing (no change)', 2); run('a3', 'atomic@llama-router', 'infra: maker produced nothing (no change)', 1);
  run('o1', 'opencode@kimi-k3', 'tests green, source only', 1);
  const stalls = detectStalls(db, NOW, { ...C, EVOLUTION_GYM_ENABLED: 'true' });
  expect(stalls).toEqual([{ subsystem: 'gym:atomic@llama-router', since: at(1), detail: expect.stringContaining('3 qualifying infra discards') }]);
});

it('clears the per-species alert at the first probe boundary, then matches the selector after another discard or a success', () => {
  const species = 'atomic@llama-router';
  const env = { EVOLUTION_GYM_REMOTE_ENABLED: 'true', EVOLUTION_GYM_INFRA_TRIP: '2', EVOLUTION_GYM_BREAKER_RETRY_MS: '3600000' };
  const write = (id: string, h: number, status: string, reason: string, gym = {}) =>
    db.prepare(`INSERT INTO loop_runs (id,loop_name,mode,status,metadata,created_at)
      VALUES (?,'evolution-gym','closed','completed',?,?)`).run(id, JSON.stringify({ gym: { species, ...gym }, gym_result: { status, reason } }), at(h));
  const assertState = (time: number, expected: boolean) => {
    vi.setSystemTime(time);
    expect(infraFailing(db, species, new Date(time - 86_400_000).toISOString())).toBe(expected);
    const alerts = detectStalls(db, time, { ...C, ...env }).filter(s => s.subsystem === 'gym:' + species);
    expect(alerts).toHaveLength(Number(expected));
  };
  vi.useFakeTimers();
  vi.stubEnv('EVOLUTION_GYM_INFRA_TRIP', env.EVOLUTION_GYM_INFRA_TRIP);
  vi.stubEnv('EVOLUTION_GYM_BREAKER_RETRY_MS', env.EVOLUTION_GYM_BREAKER_RETRY_MS);
  try {
    write('one', 5, 'discarded', 'infra: crash');
    write('canary', 4, 'discarded', 'infra: crash', { canary: true });
    write('experiment', 3, 'discarded', 'infra: crash', { pl: {} });
    assertState(NOW - 3 * 3_600_000, false);
    write('two', 2, 'discarded', 'infra: crash');
    write('noninfra', 1.5, 'failure', 'tests failed');
    assertState(NOW - 3_600_001, true);
    assertState(NOW - 3_600_000, false);
    write('probe', 0.5, 'discarded', 'infra: crash');
    assertState(NOW, true);
    write('ok', 0, 'success', 'tests passed');
    assertState(NOW, false);
  } finally { vi.useRealTimers(); vi.unstubAllEnvs(); }
});
it('does not report a species as benched after three historical infra discards and a quiet cooldown', () => {
  for (const h of [9, 8, 7]) db.prepare(`INSERT INTO loop_runs (id, loop_name, mode, status, metadata, created_at)
    VALUES (?, 'evolution-gym','closed','completed',?,?)`).run('g' + h, JSON.stringify({ gym: { species: 'atomic' }, gym_result: { reason: 'infra: timeout' } }), at(h));
  expect(subsystems({ EVOLUTION_GYM_ENABLED: 'true' })).not.toContain('gym:atomic');
});

it('T1: errors of the local shadow (<judgment>@local) are not production stalls', () => {
  const ins = db.prepare("INSERT INTO judgments (id, judgment, subject_type, subject_id, state_hash, mode, decision, created_at) VALUES (?, 'discovery_relevance@local', 's', 'x', 'h', 'shadow', 'error', ?)");
  for (let i = 0; i < 12; i++) ins.run(`l${i}`, at(1));
  expect(subsystems().filter((s) => s.startsWith('judgment:'))).toEqual([]);
});

it('EP6: a remote gym at its daily cap is waiting by design, not stalled; below its cap it still stalls', () => {
  // last gym outcome 7 h ago; local gym off, remote gym on with cap 20
  db.prepare("INSERT INTO skill_outcomes (id, skill_id, success, tokens_used, duration_ms, domain, created_at) VALUES ('o1', 'loop-maker:gym:atomic', 1, 0, 1, 'gym', ?)").run(at(7));
  const claim = (i: number, h: number) => db.prepare("INSERT INTO loop_runs (id, loop_name, mode, status, metadata, created_at) VALUES (?, 'evolution-gym', 'closed', 'completed', ?, ?)")
    .run(`rc${i}`, JSON.stringify({ gym: { remote_host: 'workstation', species: 'atomic@llama-router' }, gym_result: { status: 'success' } }), at(h));
  const env = { EVOLUTION_GYM_REMOTE_ENABLED: 'true', EVOLUTION_GYM_REMOTE_MAX_PER_DAY: '20' };
  for (let i = 0; i < 19; i++) claim(i, 23 - i);
  expect(subsystems(env)).toContain('gym'); // 19/20: below the cap and silent for 7 h → a real stall
  claim(19, 8);
  expect(subsystems(env)).not.toContain('gym');
  const r = detectStallsWithHealth(db, NOW, { ...C, ...env });
  const gym = r.detectors.find((d) => d.name === 'gym');
  expect(gym?.status).toBe('capped');
  expect(gym?.detail).toContain('daily cap 20/20');
  expect(gym?.detail).toContain(new Date(Date.parse(at(23)) + 86_400_000).toISOString());
  expect(r.health).toBe('HEALTHY');
  // the local gym on: its own budget is not this cap, so a silent gym still stalls
  expect(subsystems({ ...env, EVOLUTION_GYM_ENABLED: 'true' })).toContain('gym');
});
