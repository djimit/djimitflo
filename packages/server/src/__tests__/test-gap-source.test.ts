import { execFileSync } from 'node:child_process';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import Database from 'better-sqlite3';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { schema } from '../database/schema';
import { runMigrations } from '../database/migrate';
import { laneOfTitle, lanePaused, recordLaneFeedback } from '../services/lane-feedback';
import { TestGapSourceService, discoverDashboardGaps, discoverExportGaps, discoverMutationGaps, discoverPackageGaps, discoverTestGaps, mutationCheckEnv, mutationLocCap, mutationLocCapMode, gapSkipReasonMode } from '../services/test-gap-source-service';

let db: Database.Database; let repo: string;
const body = (n: number, exp = 'export class X {}') => `${exp}\n${'// filler\n'.repeat(n)}`;
const write = (rel: string, text: string) => { const f = path.join(repo, rel); fs.mkdirSync(path.dirname(f), { recursive: true }); fs.writeFileSync(f, text); };

beforeEach(() => {
  db = new Database(':memory:'); db.pragma('foreign_keys = OFF'); db.exec(schema); runMigrations(db);
  repo = fs.mkdtempSync(path.join(os.tmpdir(), 'gap-'));
  write('packages/server/src/services/alpha.ts', body(40, 'export function alpha() {}'));            // untested, in range
  write('packages/server/src/services/beta.ts', body(60, 'export class Beta {}'));                   // untested, larger
  write('packages/server/src/services/gamma.ts', body(50, 'export const gamma = 1;'));               // tested (imported)
  write('packages/server/src/services/tiny.ts', 'export const t = 1;\n');                            // too small
  write('packages/server/src/services/huge.ts', body(400));                                          // too large
  write('packages/server/src/services/noexports.ts', body(60, 'const hidden = 1;'));                 // nothing to test
  write('packages/server/src/__tests__/gamma.test.ts', "import { gamma } from '../services/gamma';\n");
  write('packages/server/src/services/orphan.ts', body(40, 'export function orphan() {}'));          // untested, but dead code
  // N12a: production code imports every service above except orphan
  write('packages/server/src/index.ts', ['alpha', 'beta', 'gamma', 'tiny', 'huge', 'noexports'].map((n) => `import * as ${n} from './services/${n}';`).join('\n'));
  process.env.LOOP_DAEMON_REPOSITORY_PATH = repo; process.env.PROPOSAL_GROUNDING_REQUIRED = 'true';
});
afterEach(() => { delete process.env.MUTATION_PORTFOLIO_MODE; delete process.env.GAP_SKIP_REASON_MODE; delete process.env.MUTATION_LOC_CAP_MODE; delete process.env.MUTATION_LOC_CAP; delete process.env.LOOP_DAEMON_REPOSITORY_PATH; delete process.env.PROPOSAL_GROUNDING_REQUIRED; delete process.env.TEST_GAP_MAX_PER_DAY; delete process.env.MUTATION_GAP_ENABLED; db.close(); fs.rmSync(repo, { recursive: true, force: true }); });

it('finds untested, mid-sized services that export something, smallest first', () => {
  expect(discoverTestGaps(repo).map((g) => g.service)).toEqual(['alpha', 'beta']);
  expect(discoverTestGaps(repo)[0]).toMatchObject({ testPath: 'packages/server/src/__tests__/alpha.test.ts', exports: ['alpha'] });
});
it('creates fully grounded proposals (they pass the grounding gate), never twice for the same file, within the daily cap', () => {
  process.env.TEST_GAP_MAX_PER_DAY = '1';
  const svc = new TestGapSourceService(db);
  expect(svc.run().created).toBe(1);
  const row = db.prepare("SELECT status, description, source FROM self_improvements").get() as { status: string; description: string; source: string };
  expect(row).toMatchObject({ status: 'proposed', source: 'gap_analysis' }); // grounded => reaches the panel, not parked as needs_grounding
  expect(row.description).toContain('RUNTIME COMMAND'); expect(row.description).toContain('src/__tests__/alpha.test.ts');
  expect(svc.run().skipped).toBe('daily cap reached');
  process.env.TEST_GAP_MAX_PER_DAY = '5';
  expect(svc.run().created).toBe(1); // beta next; alpha is never proposed again
  expect(svc.run().created).toBe(0);
});
it('TEST_GAP_REQUEUE_RESERVE keeps daily slots free for requeues: the generator stops below the cap', () => {
  process.env.TEST_GAP_MAX_PER_DAY = '2'; process.env.TEST_GAP_MAX_IN_FLIGHT = '5'; process.env.TEST_GAP_REQUEUE_RESERVE = '1';
  try {
    const svc = new TestGapSourceService(db);
    expect(svc.run().created).toBe(1); // 2 - 1 reserved
    expect(svc.run().skipped).toBe('daily cap reached');
  } finally { delete process.env.TEST_GAP_REQUEUE_RESERVE; delete process.env.TEST_GAP_MAX_IN_FLIGHT; }
});

it('J3: finds exported functions of tested services that no test names, and proposes them behind TEST_GAP_EXPORTS_ENABLED', () => {
  write('packages/server/src/services/gamma.ts', `export const gamma = 1;\nexport function covered() {}\nexport function orphanA() {}\nexport const orphanB = async (x: number) => x;\nexport const flagEnabled = (): boolean => process.env.FLAG === 'true';\n${'// filler\n'.repeat(40)}`); // flag readers are skipped
  write('packages/server/src/__tests__/gamma.test.ts', "import { gamma, covered } from '../services/gamma';\ncovered();\n");
  expect(discoverExportGaps(repo)).toEqual([expect.objectContaining({ service: 'gamma', kind: 'exports', exports: ['orphanA', 'orphanB'],
    testPath: 'packages/server/src/__tests__/gamma.exports.test.ts' })]);
  process.env.TEST_GAP_MAX_PER_DAY = '5'; process.env.TEST_GAP_MAX_IN_FLIGHT = '5';
  const svc = new TestGapSourceService(db);
  expect(svc.run().created).toBe(2); // alpha + beta only: the export lane is off by default
  process.env.TEST_GAP_EXPORTS_ENABLED = 'true';
  try {
    expect(svc.run().created).toBe(1);
    const row = db.prepare("SELECT title, description, evidence_refs_json FROM self_improvements WHERE title LIKE 'Test untested exports%'").get() as Record<string, string>;
    expect(row.title).toBe('Test untested exports of services/gamma.ts');
    expect(row.description).toContain('src/__tests__/gamma.exports.test.ts');
    expect(row.evidence_refs_json).toContain('test-gap:gamma#exports');
    expect(svc.run().created).toBe(0); // never twice
  } finally { delete process.env.TEST_GAP_EXPORTS_ENABLED; delete process.env.TEST_GAP_MAX_IN_FLIGHT; }
});

it('value filter: the mutation lane never hardens the loop\'s own machinery', () => {
  const own = ['loop-stop-conditions', 'evolution-lineage', 'gym-irt', 'fitness-view', 'mutation-gain', 'self-improvement-service'];
  for (const n of own) { write(`packages/server/src/services/${n}.ts`, body(50)); write(`packages/server/src/__tests__/${n}.test.ts`, '// t'); }
  write('packages/server/src/index.ts', [...own, 'gamma'].map((n, i) => `import * as m${i} from './services/${n}';`).join('\n'));
  expect(discoverMutationGaps(repo).map((g) => g.service)).toEqual(['gamma']);
});
it('the compiled (CJS) module never shadows `exports`: a local `const exports` broke every test-gap run in prod (TDZ, 17-11)', () => {
  // tsc CJS rewrites an exported const `X` used in a function into `exports.X`; a block-local `const exports` then throws
  // "Cannot access 'exports' before initialization". vitest's transform does not, so only the source can guard it.
  const src = fs.readFileSync(path.join(__dirname, '../services/test-gap-source-service.ts'), 'utf8');
  expect(src).not.toMatch(/\b(const|let|var)\s+exports\b/);
});
it('frozen features: no lane proposes tests for explainer/expert/council/... services', () => {
  const frozen = ['explainer-ask-service', 'expert-unit-dedupe', 'council-registry', 'fleet-mesh-service'];
  for (const n of frozen) { write(`packages/server/src/services/${n}.ts`, body(50)); write(`packages/server/src/__tests__/${n}.test.ts`, '// t'); }
  write('packages/server/src/services/explainer-author-service.ts', body(50)); // untested and frozen
  write('packages/server/src/index.ts', [...frozen, 'explainer-author-service', 'gamma', 'fleet-event-signatures'].map((n, i) => `import * as m${i} from './services/${n}';`).join('\n'));
  write('packages/server/src/services/fleet-event-signatures.ts', body(50)); write('packages/server/src/__tests__/fleet-event-signatures.test.ts', '// t');
  expect(discoverMutationGaps(repo).map((g) => g.service).sort()).toEqual(['fleet-event-signatures', 'gamma']);
  expect(discoverTestGaps(repo).map((g) => g.service)).not.toContain('explainer-author-service');
});
it('M2: mutation gaps are tested, mid-sized, non-sensitive services; one grounded proposal at a time, and its check gets MUTATE_*', () => {
  write('packages/server/src/services/token-vault.ts', body(50)); write('packages/server/src/__tests__/token-vault.test.ts', '// t');
  expect(discoverMutationGaps(repo).map((g) => g.service)).toEqual(['gamma']); // alpha/beta untested, token-vault sensitive
  const svc = new TestGapSourceService(db);
  expect(svc.runMutationGaps().skipped).toBe('disabled');
  process.env.MUTATION_GAP_ENABLED = 'true';
  expect(svc.runMutationGaps().created).toBe(1);
  const row = db.prepare("SELECT id, status, description FROM self_improvements WHERE evidence_refs_json LIKE '%mutation-gap:gamma%'").get() as { id: string; status: string; description: string };
  expect(row.status).toBe('proposed');
  expect(row.description).toContain('MUTATE_FILE=packages/server/src/services/gamma.ts MUTATE_TEST=packages/server/src/__tests__/gamma.test.ts npm run test:mutation:grounded');
  expect(svc.runMutationGaps().skipped).toBe('one in flight');
  db.prepare("INSERT INTO goals (id, objective, risk_class, status, metadata, improvement_id, created_at, updated_at) VALUES ('g', 'o', 'low', 'running', '{}', ?, datetime('now'), datetime('now'))").run(row.id);
  expect(mutationCheckEnv(db, 'g')).toEqual({ MUTATE_FILE: 'packages/server/src/services/gamma.ts', MUTATE_TEST: 'packages/server/src/__tests__/gamma.test.ts' });
  expect(mutationCheckEnv(db, null)).toEqual({});
});

it('N12a: a service no production file imports is dead code: no test lane proposes work on it', () => {
  expect(discoverTestGaps(repo).map((g) => g.service)).not.toContain('orphan');
  write('packages/server/src/routes/x.ts', "import { orphan } from '../services/orphan';");
  expect(discoverTestGaps(repo).map((g) => g.service)).toContain('orphan');
});

it('M1: finds untested modules in the other Node workspaces, each with its own test path and package-relative command', () => {
  write('packages/shared/src/types/codes.ts', body(40, 'export const CODES = {};'));           // colocated layout
  write('packages/shared/src/index.ts', body(40, 'export const x = 1;'));                     // index: skipped
  write('packages/agent-catalog/src/parser.ts', body(60, 'export function parse() {}'));      // test/ layout
  write('packages/agent-catalog/src/db.ts', body(60, 'export class CatalogDB {}'));           // tested below
  write('packages/agent-catalog/test/db.test.ts', "import { CatalogDB } from '../src/db.js';\n");
  write('packages/mcp-server/src/goals.ts', body(50, 'export function registerGoalTools() {}')); // src/__tests__ layout
  const gaps = discoverPackageGaps(repo).map((g) => [g.service, g.testPath]);
  expect(gaps).toEqual([
    ['shared/codes', 'packages/shared/src/types/codes.test.ts'],
    ['mcp-server/goals', 'packages/mcp-server/src/__tests__/goals.test.ts'],
    ['agent-catalog/parser', 'packages/agent-catalog/test/parser.test.ts'],
  ]);
  process.env.TEST_GAP_PACKAGES_ENABLED = 'true'; process.env.TEST_GAP_MAX_PER_DAY = '20'; process.env.TEST_GAP_MAX_IN_FLIGHT = '20';
  try {
    new TestGapSourceService(db).run();
    const d = db.prepare("SELECT title, description FROM self_improvements WHERE evidence_refs_json LIKE '%test-gap:agent-catalog/parser%'").get() as { title: string; description: string };
    expect(d.title).toBe('Add unit tests for agent-catalog/src/parser.ts');
    expect(d.description).toContain('from packages/agent-catalog run `npx vitest run test/parser.test.ts`');
  } finally { delete process.env.TEST_GAP_PACKAGES_ENABLED; delete process.env.TEST_GAP_MAX_PER_DAY; delete process.env.TEST_GAP_MAX_IN_FLIGHT; }
});

it('TEST_GAP_DASHBOARD: finds untested dashboard modules (colocated layout), skips tested ones, barrels, big, type-only, generated and shell-bound files', () => {
  const D = 'packages/dashboard/src';
  write(`${D}/lib/helper.ts`, body(40, 'export function helper() {}'));                         // untested lib helper
  write(`${D}/components/Badge.tsx`, body(40, 'export function Badge() { return null; }'));     // untested component
  write(`${D}/pages/widgets/Panel.tsx`, body(50, 'export default function Panel() { return null; }')); // untested page section
  write(`${D}/components/Card.tsx`, body(40, 'export function Card() {}'));
  write(`${D}/components/Card.test.tsx`, '// colocated by name');                               // tested: colocated
  write(`${D}/lib/fmt.ts`, body(40, 'export const fmt = 1;'));
  write(`${D}/UX.test.tsx`, "import { fmt } from '@/lib/fmt';\nimport { Hero } from './components/explore';\n"); // tested: alias import + barrel
  write(`${D}/hooks/useThing.ts`, body(40, 'export function useThing() {}'));
  write(`${D}/pages/Section.render.test.tsx`, "import { useThing } from '../hooks/useThing';\n");  // tested: relative import
  write(`${D}/components/explore/index.ts`, body(40, "export { Hero } from './Hero';"));        // barrel: skipped
  write(`${D}/components/explore/Hero.tsx`, body(40, 'export function Hero() {}'));             // tested through the barrel
  write(`${D}/components/Big.tsx`, body(900, 'export function Big() {}'));                      // > 800 lines
  write(`${D}/lib/types.ts`, body(40, 'export interface Row { id: string }'));                  // type-only
  write(`${D}/lib/schema.generated.ts`, body(40, 'export const schema = {};'));                 // generated
  write(`${D}/lib/codes.ts`, `// @generated by a script, do not edit\n${body(40, 'export const CODES = {};')}`); // generated header
  write(`${D}/components/Badge.stories.tsx`, body(40, 'export const Default = {};'));          // story
  write(`${D}/pages/FooPage.tsx`, body(40, 'export function FooPage() {}'));                    // route-level page
  write(`${D}/pages/Nav.tsx`, `import { Link } from 'react-router-dom';\n${body(40, 'export function Nav() {}')}`); // needs the router
  write(`${D}/components/Live.tsx`, `import { useWebSocket } from '../hooks/useWebSocket';\n${body(40, 'export function Live() {}')}`); // app shell
  write(`${D}/App.tsx`, body(40, 'export default function App() {}'));                          // entry point
  write(`${D}/test-utils/fixtures.ts`, body(40, 'export const fixture = {};'));                 // test helper
  expect(discoverDashboardGaps(repo).map((g) => [g.service, g.testPath])).toEqual([
    ['dashboard/lib/helper', `${D}/lib/helper.test.ts`],
    ['dashboard/components/Badge', `${D}/components/Badge.test.tsx`],
    ['dashboard/pages/widgets/Panel', `${D}/pages/widgets/Panel.test.tsx`],
  ]);
  expect(discoverDashboardGaps(repo)[2]).toMatchObject({ pkg: 'dashboard', sourcePath: `${D}/pages/widgets/Panel.tsx`, exports: ['Panel'] });
});

it('TEST_GAP_DASHBOARD_ENABLED: off proposes no dashboard task; on, one grounded task per module with the dashboard workspace command', () => {
  write('packages/dashboard/src/components/Badge.tsx', body(40, 'export function Badge() { return null; }'));
  process.env.TEST_GAP_MAX_PER_DAY = '20'; process.env.TEST_GAP_MAX_IN_FLIGHT = '20';
  try {
    const svc = new TestGapSourceService(db);
    expect(svc.run().created).toBe(2); // alpha + beta only
    expect(db.prepare("SELECT COUNT(*) n FROM self_improvements WHERE evidence_refs_json LIKE '%test-gap:dashboard/%'").get()).toEqual({ n: 0 });
    process.env.TEST_GAP_DASHBOARD_ENABLED = 'true';
    expect(svc.run().created).toBe(1);
    const d = db.prepare("SELECT title, description, status, grounding_json FROM self_improvements WHERE evidence_refs_json LIKE '%test-gap:dashboard/components/Badge\"%'").get() as Record<string, string>;
    expect(d.status).toBe('proposed');
    expect(d.title).toBe('Add unit tests for dashboard/src/components/Badge.tsx');
    expect(d.description).toContain('from packages/dashboard run `npx vitest run src/components/Badge.test.tsx`');
    expect(JSON.parse(d.grounding_json)).toMatchObject({ target: 'packages/dashboard/src/components/Badge.tsx', runtimeCommand: 'npx vitest run src/components/Badge.test.tsx',
      artifactPath: 'packages/dashboard/src/components/Badge.test.tsx' }); // the scope gate holds the maker to this one file
    expect(svc.run().created).toBe(0); // never twice
  } finally { delete process.env.TEST_GAP_DASHBOARD_ENABLED; delete process.env.TEST_GAP_MAX_IN_FLIGHT; }
});

it('TEST_GAP_DASHBOARD: the deterministic gate (test:changed) runs the dashboard workspace, so a new dashboard test file is executed', () => {
  const pkg = JSON.parse(fs.readFileSync(path.resolve(__dirname, '../../../../package.json'), 'utf8')) as { scripts: Record<string, string> };
  expect(pkg.scripts['test:changed']).toMatch(/-w @djimitflo\/dashboard\b/);
  const dash = JSON.parse(fs.readFileSync(path.resolve(__dirname, '../../../dashboard/package.json'), 'utf8')) as { scripts: Record<string, string> };
  expect(dash.scripts.test).toMatch(/^vitest run\b/); // `-- --changed` reaches vitest
});

describe('G2/G3 lane feedback (goal engineering)', () => {
  /** A merged loop PR #pr for the newest proposal titled like `title` — what the operator votes on. */
  const mergedPr = (pr: number) => {
    const imp = db.prepare('SELECT id FROM self_improvements ORDER BY created_at DESC, rowid DESC LIMIT 1').get() as { id: string };
    db.prepare("INSERT INTO goals (id, objective, risk_class, status, improvement_id) VALUES (?, 'o', 'low', 'created', ?)").run(`g${pr}`, imp.id);
    db.prepare("INSERT INTO loop_runs (id, goal_id, loop_name, mode, status, metadata) VALUES (?, ?, 'doc-drift-and-small-fix-loop', 'closed', 'completed', ?)").run(`r${pr}`, `g${pr}`, JSON.stringify({ pr_number: pr }));
  };
  afterEach(() => { delete process.env.TEST_GAP_MAX_IN_FLIGHT; });

  it('derives the lane from the proposal title', () => {
    expect(['Raise the mutation score of services/x.ts', 'Test untested exports of services/x.ts', 'Add unit tests for dashboard/src/pages/A.tsx', 'Add unit tests for services/x.ts', 'Add unit tests for shared/src/y.ts', 'Fix only finding z'].map(laneOfTitle))
      .toEqual(['mutation', 'exports', 'dashboard', 'untested', 'packages', null]);
  });

  it("an operator reason travels into the lane's next goal; three down-votes pause the lane", () => {
    process.env.TEST_GAP_MAX_PER_DAY = '1'; process.env.TEST_GAP_MAX_IN_FLIGHT = '10';
    const svc = new TestGapSourceService(db);
    expect(svc.run().created).toBe(1); // alpha
    process.env.TEST_GAP_MAX_PER_DAY = '10';
    mergedPr(901);
    expect(recordLaneFeedback(db, { prNumber: 901, verdict: 'down', reason: 'tests only restate the implementation', actor: 'u1' })).toEqual({ lane: 'untested' });
    expect(svc.run().created).toBe(1); // beta carries the reason
    const beta = db.prepare("SELECT description FROM self_improvements WHERE title LIKE '%beta%'").get() as { description: string };
    expect(beta.description).toContain('OPERATOR FEEDBACK ON THIS LANE (latest first): not useful: tests only restate the implementation');
    mergedPr(902);
    recordLaneFeedback(db, { prNumber: 902, verdict: 'down', actor: 'u1' });
    expect(lanePaused(db, 'untested')).toBe(false);
    recordLaneFeedback(db, { prNumber: 902, verdict: 'down', actor: 'u1' });
    expect(lanePaused(db, 'untested')).toBe(true);
    recordLaneFeedback(db, { prNumber: 901, verdict: 'up', actor: 'u1' });
    expect(lanePaused(db, 'untested')).toBe(true); // 3 down > 1 up
    expect(() => recordLaneFeedback(db, { prNumber: 999, verdict: 'down', actor: 'u1' })).toThrow('LANE_PR_UNKNOWN');
  });

  it('a paused lane proposes nothing, other lanes go on', () => {
    process.env.TEST_GAP_MAX_PER_DAY = '1'; process.env.TEST_GAP_MAX_IN_FLIGHT = '10';
    const svc = new TestGapSourceService(db);
    expect(svc.run().created).toBe(1); mergedPr(903); // alpha
    process.env.TEST_GAP_MAX_PER_DAY = '10';
    for (let i = 0; i < 3; i++) recordLaneFeedback(db, { prNumber: 903, verdict: 'down', actor: 'u1' });
    expect(svc.run()).toEqual({ created: 0, skipped: 'no untested candidate' }); // beta (untested lane) skipped
    process.env.MUTATION_GAP_ENABLED = 'true';
    db.prepare("UPDATE self_improvements SET title = 'Raise the mutation score of services/alpha.ts'").run();
    for (let i = 0; i < 3; i++) recordLaneFeedback(db, { prNumber: 903, verdict: 'down', actor: 'u1' });
    expect(svc.runMutationGaps().skipped).toBe('lane paused by operator feedback');
  });
});

it('MUTATION_LOC_CAP_MODE: off by default; shadow records one would_skip per service above the cap and still proposes it', () => {
  expect(mutationLocCapMode({})).toBe('off');
  expect(mutationLocCapMode({ MUTATION_LOC_CAP_MODE: 'on' })).toBe('off');
  expect(mutationLocCap({ MUTATION_LOC_CAP: '5' })).toBe(200); // below the lane minimum: ignored
  process.env.MUTATION_GAP_ENABLED = 'true'; process.env.MUTATION_LOC_CAP = '30';
  const svc = new TestGapSourceService(db);
  expect(svc.runMutationGaps().created).toBe(1); // off: no judgment
  expect(db.prepare("SELECT COUNT(*) n FROM judgments WHERE judgment = 'mutation_loc_cap'").get()).toEqual({ n: 0 });
  db.prepare("DELETE FROM self_improvements").run();
  process.env.MUTATION_LOC_CAP_MODE = 'shadow';
  expect(svc.runMutationGaps().created).toBe(1); // shadow: proposed exactly as before
  const rows = db.prepare("SELECT subject_id, mode, decision FROM judgments WHERE judgment = 'mutation_loc_cap'").all();
  expect(rows).toEqual([{ subject_id: 'gamma', mode: 'shadow', decision: 'would_skip' }]);
  db.prepare("DELETE FROM self_improvements").run();
  expect(svc.runMutationGaps().created).toBe(1);
  expect(db.prepare("SELECT COUNT(*) n FROM judgments WHERE judgment = 'mutation_loc_cap'").get()).toEqual({ n: 1 }); // once per service
});

function snapshot() {
  const git = (...args: string[]) => execFileSync('git', ['-C', repo, ...args], { encoding: 'utf8' }).trim();
  git('init', '-q');
  git('add', 'packages');
  git('-c', 'user.name=fixture', '-c', 'user.email=test@example.invalid', '-c', 'commit.gpgsign=false', 'commit', '-qm', 'fixture');
  return git('rev-parse', 'HEAD');
}

it('records sibling references only in shadow, without changing mutation proposals or following symlinks', () => {
  const tests = 'packages/server/src/__tests__';
  write(tests + '/gamma.exports.test.ts', "import { x } from '../services/gamma'; // sensitive text");
  write(tests + '/other.test.ts', 'import "../services/gamma.js";');
  write(tests + '/gamma-v2.test.ts', '');
  write(tests + '/gammadelta.test.ts', '');
  fs.symlinkSync('gamma.test.ts', path.join(repo, tests, 'gamma-link.test.ts'));
  const revision = snapshot();
  write(tests + '/later.test.ts', "import '../services/gamma';");
  process.env.MUTATION_GAP_ENABLED = 'true';
  const svc = new TestGapSourceService(db);
  const generate = () => {
    db.prepare('DELETE FROM self_improvements').run();
    expect(svc.runMutationGaps().created).toBe(1);
    return db.prepare('SELECT title, description, grounding_json FROM self_improvements').get();
  };
  const observations = () => db.prepare(`SELECT j.mode, j.decision, j.answers_json FROM judgments j
    JOIN self_improvements s ON j.subject_id = s.id WHERE j.judgment = 'mutation_portfolio'`).all();
  delete process.env.MUTATION_PORTFOLIO_MODE;
  const off = generate();
  expect(observations()).toEqual([]);
  process.env.MUTATION_PORTFOLIO_MODE = 'on';
  expect(generate()).toEqual(off);
  expect(observations()).toEqual([]);
  process.env.MUTATION_PORTFOLIO_MODE = 'shadow';
  expect(generate()).toEqual(off);
  expect(observations()).toEqual([{ mode: 'shadow', decision: 'inspect_siblings', answers_json: JSON.stringify({ sibling_count: 2, revision }) }]);
  db.exec("CREATE TRIGGER reject_shadow BEFORE INSERT ON judgments WHEN NEW.judgment='mutation_portfolio' BEGIN SELECT RAISE(FAIL, 'test'); END");
  expect(generate()).toEqual(off);
});

it('separates no sibling matches from an unavailable checkout', () => {
  process.env.MUTATION_GAP_ENABLED = 'true';
  process.env.MUTATION_PORTFOLIO_MODE = 'shadow';
  const svc = new TestGapSourceService(db);
  const generate = () => {
    db.prepare('DELETE FROM self_improvements').run();
    expect(svc.runMutationGaps().created).toBe(1);
    return db.prepare(`SELECT j.decision, j.answers_json FROM judgments j
      JOIN self_improvements s ON j.subject_id = s.id WHERE j.judgment = 'mutation_portfolio'`).get();
  };
  expect(generate()).toEqual({ decision: 'unknown', answers_json: '{"sibling_count":null,"revision":null}' });
  const revision = snapshot();
  expect(generate()).toEqual({ decision: 'no_reference_match', answers_json: JSON.stringify({ sibling_count: 0, revision }) });
});

it('GAP_SKIP_REASON_MODE: off by default; shadow records one gap_lane_skip per tick that created nothing', () => {
  expect(gapSkipReasonMode({})).toBe('off');
  expect(gapSkipReasonMode({ GAP_SKIP_REASON_MODE: 'on' })).toBe('off');
  const svc = new TestGapSourceService(db);
  const count = () => db.prepare("SELECT COUNT(*) n FROM judgments WHERE judgment = 'gap_lane_skip'").get();
  svc.recordLaneOutcome('mutation-gap', { created: 0, skipped: 'no candidate' });
  expect(count()).toEqual({ n: 0 }); // off
  process.env.GAP_SKIP_REASON_MODE = 'shadow';
  svc.recordLaneOutcome('mutation-gap', { created: 1, skipped: '' });
  expect(count()).toEqual({ n: 0 }); // created something: nothing to explain
  svc.recordLaneOutcome('mutation-gap', { created: 0, skipped: 'no candidate' });
  expect(db.prepare("SELECT subject_id, mode, decision, reason FROM judgments WHERE judgment = 'gap_lane_skip'").all())
    .toEqual([{ subject_id: 'mutation-gap', mode: 'shadow', decision: 'skipped', reason: 'no candidate' }]);
});
