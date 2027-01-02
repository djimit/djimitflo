import { safeGitSpawn } from './safe-git';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { Database } from 'better-sqlite3';
import { SelfImprovementService } from './self-improvement-service';
import { laneFeedbackClause, laneOfTitle, lanePaused } from './lane-feedback';
import { markRun, markTick } from './scheduler-registry';
import { extraRepos, extraReposMode, registeredExtraRepos, type ExtraRepo } from './repo-registry';
import { recordSpecGapShadow, specGapMode, specRepo } from './spec-gap-source';

/**
 * A deterministic, high-yield source of proposals: server services that no test imports. The 2026-09-21 loop proof showed
 * this class end to end (a test-only change, verified by one command, reviewed by a checker), while free-text "reflection"
 * proposals yielded 1 verified out of ~450. Every proposal is fully grounded (target file, runtime command, artifact, budget)
 * so the panel never has to ask for specifics. Default off: TEST_GAP_SOURCE_ENABLED=true.
 *   TEST_GAP_MAX_PER_DAY (default 2)   TEST_GAP_REQUEUE_RESERVE (default 0, slots kept for requeues)   TEST_GAP_MAX_IN_FLIGHT (default 2)   TEST_GAP_REPO_PATH (default LOOP_DAEMON_REPOSITORY_PATH)
 */
export const testGapSourceEnabled = (): boolean => process.env.TEST_GAP_SOURCE_ENABLED === 'true';
/** re-20261030 N7: the last result of each gap lane in this process (why it created nothing), read by the stall watch's
 *  no_oracle_work detector; in memory only — empty after a restart until the lanes run again (90 s after start). */
export const gapLaneResults = new Map<'test-gap' | 'mutation-gap', { created: number; skipped: string; at: string }>();

export interface TestGap { service: string; sourcePath: string; testPath: string; exports: string[]; loc: number; kind?: 'untested' | 'exports'; pkg?: string; command?: string }

const SERVICES_DIR = 'packages/server/src/services';
const TESTS_DIR = 'packages/server/src/__tests__';
const MIN_LOC = 30; const MAX_LOC = 250; const MAX_EXPORT_GAP_LOC = 600;

/**
 * N12a: services some production file imports. Prod 2026-09-25: 27 services (~6,000 lines) were imported by no
 * production code, and the test-gap lane had spent runs on three of them (hypothesis, safety, root-cause-analysis):
 * a test of dead code guards nothing. All test lanes now skip services outside this set.
 */
export function importedServices(repoPath: string): Set<string> {
  const root = path.join(repoPath, 'packages/server/src');
  const used = new Set<string>();
  const walk = (dir: string) => {
    for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
      if (e.isDirectory()) { if (e.name !== '__tests__' && e.name !== 'node_modules') walk(path.join(dir, e.name)); continue; }
      if (!/\.tsx?$/.test(e.name)) continue;
      const self = e.name.replace(/\.tsx?$/, '');
      for (const m of fs.readFileSync(path.join(dir, e.name), 'utf8').matchAll(/(?:from|import)\s*\(?\s*['"][^'"]*\/([A-Za-z0-9_-]+)(?:\.js)?['"]/g)) {
        const name = m[1];
        if (name !== self) used.add(name);
      }
    }
  };
  if (fs.existsSync(root)) walk(root);
  return used;
}

export function discoverTestGaps(repoPath: string): TestGap[] {
  const servicesDir = path.join(repoPath, SERVICES_DIR); const testsDir = path.join(repoPath, TESTS_DIR);
  if (!fs.existsSync(servicesDir) || !fs.existsSync(testsDir)) return [];
  const live = importedServices(repoPath);
  const tested = new Set<string>();
  for (const file of fs.readdirSync(testsDir).filter((f) => /\.test\.tsx?$/.test(f))) {
    const text = fs.readFileSync(path.join(testsDir, file), 'utf8');
    for (const m of text.matchAll(/\/services\/([A-Za-z0-9_-]+)(?:['"/])/g)) tested.add(m[1]);
    tested.add(file.replace(/\.test\.tsx?$/, '')); // a same-named test counts even if it imports indirectly
  }
  const gaps: TestGap[] = [];
  for (const file of fs.readdirSync(servicesDir).filter((f) => /\.ts$/.test(f) && !/\.d\.ts$/.test(f))) {
    const service = file.replace(/\.ts$/, '');
    if (tested.has(service) || service === 'index' || !live.has(service) || FROZEN.test(service)) continue;
    const text = fs.readFileSync(path.join(servicesDir, file), 'utf8');
    const loc = text.split('\n').length;
    const names = [...text.matchAll(/export\s+(?:async\s+)?(?:class|function|const)\s+(\w+)/g)].map((m) => m[1]).slice(0, 6);
    if (loc < MIN_LOC || loc > MAX_LOC || !names.length) continue;
    gaps.push({ service, sourcePath: `${SERVICES_DIR}/${file}`, testPath: `packages/server/src/__tests__/${service}.test.ts`, exports: names, loc });
  }
  return gaps.sort((a, b) => a.loc - b.loc || a.service.localeCompare(b.service)); // smallest, most self-contained first
}

/**
 * M1 (27-09): the server's untested services run out in about a week (10 + 17 left at 4/day). The other Node workspaces
 * have the same contract — one new test file, one command run from that package — and ~30 untested modules
 * (shared 21 src / 2 tests, agent-catalog 8 / 2, mcp-server 19 / 9). TEST_GAP_PACKAGES_ENABLED=true (default off).
 * The deterministic gate's test:changed covers these workspaces too.
 */
const PACKAGE_LANES: Array<{ pkg: string; testDir: (rel: string) => string }> = [
  { pkg: 'shared', testDir: (rel) => `packages/shared/src/${path.dirname(rel) === '.' ? '' : `${path.dirname(rel)}/`}` }, // colocated
  { pkg: 'agent-catalog', testDir: () => 'packages/agent-catalog/test/' },
  { pkg: 'mcp-server', testDir: () => 'packages/mcp-server/src/__tests__/' },
];
export function discoverPackageGaps(repoPath: string): TestGap[] {
  const gaps: TestGap[] = [];
  for (const lane of PACKAGE_LANES) {
    const pkgRoot = path.join(repoPath, 'packages', lane.pkg); const src = path.join(pkgRoot, 'src');
    if (!fs.existsSync(src)) continue;
    const walk = (dir: string): string[] => fs.readdirSync(dir, { withFileTypes: true }).flatMap((e) => e.isDirectory()
      ? (e.name === 'node_modules' || e.name === 'dist' ? [] : walk(path.join(dir, e.name))) : [path.join(dir, e.name)]);
    const files = walk(pkgRoot);
    const tested = new Set<string>();
    for (const t of files.filter((f) => /\.test\.tsx?$/.test(f))) {
      tested.add(path.basename(t).replace(/\.test\.tsx?$/, ''));
      for (const m of fs.readFileSync(t, 'utf8').matchAll(/from\s+['"](\.{1,2}\/[^'"]+)['"]/g)) tested.add(path.basename(m[1]).replace(/\.(js|ts)$/, ''));
    }
    for (const f of files.filter((x) => x.startsWith(src + path.sep) && /\.ts$/.test(x) && !/\.(d|test)\.ts$/.test(x) && !x.includes(`${path.sep}__tests__${path.sep}`))) {
      const name = path.basename(f, '.ts'); const rel = path.relative(src, f);
      if (name === 'index' || tested.has(name)) continue;
      const text = fs.readFileSync(f, 'utf8'); const loc = text.split('\n').length;
      const names = [...text.matchAll(/export\s+(?:async\s+)?(?:class|function|const)\s+(\w+)/g)].map((m) => m[1]).slice(0, 6);
      if (loc < MIN_LOC || loc > MAX_LOC || !names.length) continue;
      gaps.push({ service: `${lane.pkg}/${name}`, pkg: lane.pkg, sourcePath: `packages/${lane.pkg}/src/${rel}`, testPath: `${lane.testDir(rel)}${name}.test.ts`, exports: names, loc });
    }
  }
  return gaps.sort((a, b) => a.loc - b.loc || a.service.localeCompare(b.service));
}

/**
 * The dashboard lane (TEST_GAP_DASHBOARD_ENABLED=true, default off). packages/dashboard keeps its tests colocated
 * (`<dir>/<Name>.test.tsx`, run by its vite.config.ts in jsdom), so a module is tested when a test file in its directory
 * carries its name (`Name.test.tsx`, `Name.render.test.tsx`) or any dashboard test imports it (relative or `@/` path).
 * Candidates: src/**\/*.ts(x) minus tests, stories, index barrels, .d.ts, generated files, src/test*\/ helpers, the entry
 * points (main.tsx, App.tsx), type-only files (no runtime export) and files outside 30..800 lines.
 * Rule for pages (keep it simple): a module that needs the router or the app shell is skipped — it imports
 * react-router-dom or the WebSocket provider/hook — as is every route-level `*Page.tsx` (their tests need route and API
 * fixtures). Sections and sub-components under pages/ stay. Pure lib helpers first, then hooks, components, pages.
 * Same contract as the other lanes: one new colocated test file, one command run from packages/dashboard.
 */
const DASHBOARD_MAX_LOC = 800;
const DASHBOARD_SHELL = /from\s+['"](?:react-router-dom|[^'"]*\/(?:WebSocketProvider|useWebSocket))['"]/;
export function discoverDashboardGaps(repoPath: string): TestGap[] {
  const src = path.join(repoPath, 'packages/dashboard/src');
  if (!fs.existsSync(src)) return [];
  const walk = (dir: string): string[] => fs.readdirSync(dir, { withFileTypes: true }).flatMap((e) => e.isDirectory()
    ? (e.name === 'node_modules' || e.name === 'dist' ? [] : walk(path.join(dir, e.name))) : /\.tsx?$/.test(e.name) ? [path.join(dir, e.name)] : []);
  const files = walk(src);
  const isTest = (f: string) => /\.(test|spec)\.tsx?$/.test(f);
  const noExt = (f: string) => f.replace(/\.tsx?$/, '');
  const tested = new Set<string>(); // absolute paths without extension
  for (const t of files.filter(isTest)) {
    tested.add(path.join(path.dirname(t), path.basename(t).split('.')[0])); // colocated by name
    for (const m of fs.readFileSync(t, 'utf8').matchAll(/(?:from|import)\s*\(?\s*['"]((?:\.{1,2}|@)\/[^'"]+)['"]/g)) {
      const spec = m[1].replace(/\.(js|tsx?)$/, '');
      const target = spec.startsWith('@/') ? path.join(src, spec.slice(2)) : path.resolve(path.dirname(t), spec);
      tested.add(target); tested.add(path.join(target, 'index')); // a directory import names its barrel
    }
  }
  // a tested barrel covers the modules it re-exports
  for (const barrel of files.filter((f) => /^index\.tsx?$/.test(path.basename(f)) && tested.has(noExt(f)))) {
    for (const m of fs.readFileSync(barrel, 'utf8').matchAll(/from\s+['"](\.{1,2}\/[^'"]+)['"]/g)) tested.add(path.resolve(path.dirname(barrel), m[1].replace(/\.(js|tsx?)$/, '')));
  }
  const tier = (g: TestGap) => ['lib', 'hooks', 'components', 'pages'].indexOf(g.sourcePath.split('/')[3]) + 1 || 5;
  const gaps: TestGap[] = [];
  for (const f of files) {
    const rel = path.relative(src, f).split(path.sep).join('/'); const name = path.basename(f).replace(/\.tsx?$/, '');
    if (isTest(f) || /\.(d|stories|generated)\.tsx?$/.test(f) || name === 'index' || /^test(-utils)?\//.test(rel) || rel === 'main.tsx' || rel === 'App.tsx') continue;
    if (tested.has(noExt(f)) || (rel.startsWith('pages/') && /Page$/.test(name))) continue;
    const text = fs.readFileSync(f, 'utf8'); const loc = text.split('\n').length;
    if (/^\s*\/[/*].*(?:@generated|\bgenerated\b.*do not edit)/i.test(text.split('\n', 1)[0]) || DASHBOARD_SHELL.test(text)) continue;
    const names = [...text.matchAll(/export\s+(?:default\s+)?(?:async\s+)?(?:class|function\*?|const|let)\s+(\w+)/g)].map((m) => m[1]).slice(0, 6);
    if (loc < MIN_LOC || loc > DASHBOARD_MAX_LOC || !names.length) continue; // no runtime export = type-only
    const ext = f.endsWith('.tsx') || name.startsWith('use') ? '.test.tsx' : '.test.ts';
    gaps.push({ service: `dashboard/${noExt(rel)}`, pkg: 'dashboard', sourcePath: `packages/dashboard/src/${rel}`,
      testPath: `packages/dashboard/src/${path.posix.dirname(rel) === '.' ? '' : `${path.posix.dirname(rel)}/`}${name}${ext}`, exports: names, loc });
  }
  return gaps.sort((a, b) => tier(a) - tier(b) || a.loc - b.loc || a.service.localeCompare(b.service));
}

/**
 * Multi-repo (EXTRA_REPOS_ENABLED): plain node:test JavaScript repos — tests in test/ (or tests/) as <name>.test.mjs, modules anywhere
 * under src/ (.mjs; also .js when package.json says "type":"module" — CommonJS .js stays out), one command `node --test <dir>/<name>.test.<ext>`
 * (the new test takes its module's extension). A module no test names (file name or import) is an untested gap; a tested
 * module whose exported functions no test names is an exports gap (`<dir>/<name>.exports.test.<ext>`). Same contract as the
 * server lanes: one new test file, one command.
 */
export function discoverNodeTestGaps(repoPath: string): TestGap[] {
  const dir = ['test', 'tests'].find((d) => fs.existsSync(path.join(repoPath, d))); const srcDir = path.join(repoPath, 'src');
  if (!dir || !fs.existsSync(srcDir)) return [];
  const testDir = path.join(repoPath, dir);
  let esm = false;
  try { esm = JSON.parse(fs.readFileSync(path.join(repoPath, 'package.json'), 'utf8')).type === 'module'; } catch { /* no package.json: .mjs only */ }
  const ext = esm ? 'm?js' : 'mjs';
  const testFiles = fs.readdirSync(testDir).filter((f) => new RegExp(`\\.test\\.${ext}$`).test(f));
  const testTexts = testFiles.map((f) => fs.readFileSync(path.join(testDir, f), 'utf8'));
  const tested = new Set<string>(testFiles.map((f) => f.replace(new RegExp(`\\.(exports\\.)?test\\.${ext}$`), '')));
  for (const t of testTexts) for (const m of t.matchAll(new RegExp(`(?:from|import)\\s*\\(?\\s*['"][^'"]*\\/([A-Za-z0-9_.-]+)\\.${ext}['"]`, 'g'))) tested.add(m[1]);
  const allTests = testTexts.join('\n');
  const walk = (d: string): string[] => fs.readdirSync(d, { withFileTypes: true }).flatMap((e) => e.isDirectory()
    ? (e.name === 'node_modules' ? [] : walk(path.join(d, e.name))) : new RegExp(`\\.${ext}$`).test(e.name) ? [path.join(d, e.name)] : []);
  const gaps: TestGap[] = [];
  for (const file of walk(srcDir)) {
    const fileExt = path.extname(file); const name = path.basename(file, fileExt); const rel = path.relative(repoPath, file).split(path.sep).join('/');
    if (name === 'index' || !/^[A-Za-z0-9_-]+$/.test(name)) continue;
    const text = fs.readFileSync(file, 'utf8'); const loc = text.split('\n').length;
    const names = [...text.matchAll(/export\s+(?:async\s+)?(?:class|function\*?|const|let)\s+(\w+)/g)].map((m) => m[1]);
    if (!names.length || loc > MAX_EXPORT_GAP_LOC) continue;
    if (!tested.has(name)) {
      if (loc < MIN_LOC || loc > MAX_LOC) continue;
      const testPath = `${dir}/${name}.test${fileExt}`;
      gaps.push({ service: name, sourcePath: rel, testPath, exports: names.slice(0, 6), loc, command: `node --test ${testPath}` });
      continue;
    }
    const untested = names.filter((fn) => !new RegExp(`\\b${fn}\\b`).test(allTests)).slice(0, 3);
    if (!untested.length || fs.existsSync(path.join(testDir, `${name}.exports.test${fileExt}`))) continue;
    const testPath = `${dir}/${name}.exports.test${fileExt}`;
    gaps.push({ service: name, sourcePath: rel, testPath, exports: untested, loc, kind: 'exports', command: `node --test ${testPath}` });
  }
  return gaps.sort((a, b) => a.loc - b.loc || a.service.localeCompare(b.service));
}

/**
 * J3: the second grounded lane. A service with tests can still export functions no test ever names. Same contract as a
 * test gap (one new test file, one command), so the loop's only working lane gets more work without new risk. The test
 * goes into a new `<service>.exports.test.ts`, never into an existing test file.
 */
export function discoverExportGaps(repoPath: string): TestGap[] {
  const servicesDir = path.join(repoPath, SERVICES_DIR); const testsDir = path.join(repoPath, TESTS_DIR);
  if (!fs.existsSync(servicesDir) || !fs.existsSync(testsDir)) return [];
  const live = importedServices(repoPath);
  const tests = fs.readdirSync(testsDir).filter((f) => /\.test\.tsx?$/.test(f)).map((f) => fs.readFileSync(path.join(testsDir, f), 'utf8'));
  const tested = new Set(tests.flatMap((t) => [...t.matchAll(/\/services\/([A-Za-z0-9_-]+)(?:['"/])/g)].map((m) => m[1])));
  const allTests = tests.join('\n');
  const gaps: TestGap[] = [];
  for (const file of fs.readdirSync(servicesDir).filter((f) => /\.ts$/.test(f) && !/\.d\.ts$/.test(f))) {
    const service = file.replace(/\.ts$/, '');
    if (!tested.has(service) || !live.has(service) || FROZEN.test(service)) continue; // untested services are discoverTestGaps' job
    const text = fs.readFileSync(path.join(servicesDir, file), 'utf8');
    const loc = text.split('\n').length;
    if (loc > MAX_EXPORT_GAP_LOC) continue;
    // One-line env-flag readers (`export const xEnabled = () => process.env.X === 'true'`) are not worth a loop run.
    const fns = [...text.matchAll(/export\s+(?:async\s+)?function\s+(\w+)[^\n]*|export\s+const\s+(\w+)\s*=\s*(?:async\s*)?\([^\n]*/g)]
      .filter((m) => !m[0].includes('process.env')).map((m) => m[1] ?? m[2]);
    const untested = fns.filter((fn) => !new RegExp(`\\b${fn}\\b`).test(allTests)).slice(0, 3);
    if (!untested.length) continue;
    gaps.push({ service, sourcePath: `${SERVICES_DIR}/${file}`, testPath: `${TESTS_DIR}/${service}.exports.test.ts`, exports: untested, loc, kind: 'exports' });
  }
  return gaps.sort((a, b) => a.loc - b.loc || a.service.localeCompare(b.service));
}

/**
 * M2 (plan WS-M): the mutation-gap lane. A service with a same-named test can still let most mutants survive (prod
 * 2026-09-25: secret-patterns.test.ts, written by the loop, killed 31 % of them). The task is to strengthen that test;
 * fitness is measured in code by scripts/mutation-gain.mjs (Stryker on the committed vs the working-tree test, pass at
 * +10 points or >= 90). MUTATION_GAP_ENABLED=true (default off), MUTATION_GAP_MAX_PER_DAY (default 2), 1 in flight.
 */
export interface MutationGap { service: string; sourcePath: string; testPath: string; loc: number }
const MAX_MUTATION_LOC = 400;
/**
 * MUTATION_LOC_CAP_MODE=off|shadow (default off). Prod, 60 d: the infra-failure share of mutation-gap runs rises with the source size
 * (under 100 lines 2/14, 150-200 21/41, 200-250 21/27, 300-400 6/6 with no success); the 15-minute maker budget runs out on large files.
 * In shadow a candidate above MUTATION_LOC_CAP (default 200) is still proposed exactly as before, and one `mutation_loc_cap` judgment
 * (would_skip) per service records what a cap would have skipped. Nothing reads it to decide anything; a later mode needs its own evidence.
 */
export const mutationLocCapMode = (env: NodeJS.ProcessEnv = process.env): 'off' | 'shadow' => (env.MUTATION_LOC_CAP_MODE === 'shadow' ? 'shadow' : 'off');
/** GAP_SKIP_REASON_MODE=off|shadow (default off): persist why a gap-lane tick created nothing (judgment gap_lane_skip). */
export const gapSkipReasonMode = (env: NodeJS.ProcessEnv = process.env): 'off' | 'shadow' => (env.GAP_SKIP_REASON_MODE === 'shadow' ? 'shadow' : 'off');
export const mutationLocCap = (env: NodeJS.ProcessEnv = process.env): number => { const n = Number(env.MUTATION_LOC_CAP); return Number.isFinite(n) && n >= 30 ? n : 200; };
const SENSITIVE = /(^|[-_])(auth|secrets?|deploy|token|credential|spawn)([-_]|$)/i;
// Value filter (review 2026-11-16): mutation-hardening the loop's own machinery cost ~0.5M tokens per run for PRs such as
// "raise the mutation score of loop-stop-conditions.ts" — the loop polishing itself. Those lanes stay covered by their
// regular tests; mutation budget goes to services that serve users.
const SELF_REFERENTIAL = /^(loop|evolution|gym|fitness|mutation|self-improvement)-/i;
// Frozen features (operator decision 2026-11-17): no nginx traffic in 9 days and no scheduler armed in prod, so no lane
// spends tokens testing them. ponytail: name list, not a flag; unfreeze = drop the prefix here.
const FROZEN = /^(explain|explainer|expert|frontier-expert|council|discussion|multi-agent-consensus|fleet-mesh|segml)-/i;
/** A bounded hint, not proof of an import or of coverage. Avoid scanning outside a checkout. */
export function mutationTestHints(repo: string, service: string): { revision: string | null; count: number | null } {
  const unknown = { revision: null, count: null };
  if (!/^[a-zA-Z0-9_-]{1,128}$/.test(service)) return unknown;
  const git = (...args: string[]) => safeGitSpawn(repo, args, { timeout: 500, maxBuffer: 128 * 1024 });
  const head = git('rev-parse', '--show-prefix', '--verify', 'HEAD');
  const [prefix, sha] = head.stdout?.trimEnd().split('\n') ?? [];
  if (head.error || head.stderr || head.status !== 0 || prefix !== '' || !sha || !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(sha)) return unknown;
  const pattern = `['"]\\.\\./services/${service}(\\.js)?['"]`;
  const result = git('grep', '--no-textconv', '--no-recurse-submodules', '-l', '-z', '-E', '-e', pattern, sha, '--',
    `:(glob)${TESTS_DIR}/*.test.ts`, `:(glob)${TESTS_DIR}/*.test.tsx`);
  if (result.error || result.stderr || (result.status !== 0 && result.status !== 1)) return { revision: sha, count: null };
  const names = result.stdout.split('\0').filter(Boolean);
  return { revision: sha, count: names.filter(name => name !== `${sha}:${TESTS_DIR}/${service}.test.ts`).length };
}

export function discoverMutationGaps(repoPath: string): MutationGap[] {
  const servicesDir = path.join(repoPath, SERVICES_DIR); const testsDir = path.join(repoPath, TESTS_DIR);
  if (!fs.existsSync(servicesDir) || !fs.existsSync(testsDir)) return [];
  const live = importedServices(repoPath);
  const gaps: MutationGap[] = [];
  for (const file of fs.readdirSync(servicesDir).filter((f) => /\.ts$/.test(f) && !/\.d\.ts$/.test(f))) {
    const service = file.replace(/\.ts$/, '');
    if (SENSITIVE.test(service) || SELF_REFERENTIAL.test(service) || FROZEN.test(service) || !live.has(service) || !fs.existsSync(path.join(testsDir, `${service}.test.ts`))) continue;
    const loc = fs.readFileSync(path.join(servicesDir, file), 'utf8').split('\n').length;
    if (loc < MIN_LOC || loc > MAX_MUTATION_LOC) continue;
    gaps.push({ service, sourcePath: `${SERVICES_DIR}/${file}`, testPath: `${TESTS_DIR}/${service}.test.ts`, loc });
  }
  return gaps.sort((a, b) => a.loc - b.loc || a.service.localeCompare(b.service));
}

/** MUTATE_FILE/MUTATE_TEST for the deterministic `test:mutation:grounded` check of a mutation-gap run, else {}. */
export function mutationCheckEnv(db: Database, goalId: string | null | undefined): Record<string, string> {
  if (!goalId) return {};
  const row = db.prepare(`SELECT s.evidence_refs_json AS refs, json_extract(s.grounding_json, '$.artifactPath') AS test
    FROM goals g JOIN self_improvements s ON s.id = g.improvement_id WHERE g.id = ?`).get(goalId) as { refs: string | null; test: string | null } | undefined;
  const service = row?.refs?.match(/"mutation-gap:([A-Za-z0-9_-]+)"/)?.[1];
  return service && row?.test ? { MUTATE_FILE: `${SERVICES_DIR}/${service}.ts`, MUTATE_TEST: row.test } : {};
}

export class TestGapSourceService {
  private timer: ReturnType<typeof setInterval> | null = null;
  constructor(private readonly db: Database) {}

  start(intervalMs = 6 * 3600_000): void {
    if (this.timer || !testGapSourceEnabled()) return;
    const run = () => {
      markTick('test_gap_source'); // D-S7-1: the attempt; the outcome (with the first error) is recorded after both passes
      let error: unknown;
      const note = (lane: 'test-gap' | 'mutation-gap', r: { created: number; skipped: string }) => { gapLaneResults.set(lane, { ...r, at: new Date().toISOString() }); this.recordLaneOutcome(lane, r); };
      const failed = (err: unknown) => ({ created: 0, skipped: `failed: ${err instanceof Error ? err.message : String(err)}`.slice(0, 200) });
      try { const r = this.run(); note('test-gap', r); if (r.created) console.log(`🧪 test-gap source: ${r.created} proposal(s) created`); } catch (err) { error ??= err; note('test-gap', failed(err)); console.warn('Test-gap source failed:', err instanceof Error ? err.message : String(err)); }
      try { const r = this.runMutationGaps(); note('mutation-gap', r); if (r.created) console.log(`🧬 mutation-gap source: ${r.created} proposal(s) created`); } catch (err) { error ??= err; note('mutation-gap', failed(err)); console.warn('Mutation-gap source failed:', err instanceof Error ? err.message : String(err)); }
      markRun('test_gap_source', error);
    };
    this.timer = setInterval(run, intervalMs); this.timer.unref?.();
    setTimeout(run, 90_000).unref?.();
  }
  stop(): void { if (this.timer) { clearInterval(this.timer); this.timer = null; } }

  run(now = new Date()): { created: number; skipped: string } {
    const repo = process.env.TEST_GAP_REPO_PATH || process.env.LOOP_DAEMON_REPOSITORY_PATH;
    if (extraReposMode() === 'shadow') this.recordExtraRepoShadow(now);
    if (repo && specGapMode() !== 'off') recordSpecGapShadow(this.db, specRepo(repo), now); // SPEC_GAP_LANE: counts only, never creates a proposal
    const extras = extraRepos(); // empty unless EXTRA_REPOS_ENABLED=on
    if (!repo && !extras.length) return { created: 0, skipped: 'no repository path' };
    const day = new Date(now.getTime() - 86_400_000).toISOString();
    const createdToday = (this.db.prepare("SELECT COUNT(*) n FROM self_improvements WHERE evidence_refs_json LIKE '%test-gap:%' AND created_at >= ?").get(day) as { n: number }).n;
    const inFlight = (this.db.prepare("SELECT COUNT(*) n FROM self_improvements WHERE evidence_refs_json LIKE '%test-gap:%' AND status IN ('proposed', 'scheduled', 'executing')").get() as { n: number }).n;
    // TEST_GAP_REQUEUE_RESERVE: daily slots the generator leaves for requeues (improvement-requeue.ts checks the full cap)
    const maxPerDay = Math.max(0, (Number(process.env.TEST_GAP_MAX_PER_DAY) || 2) - (Number(process.env.TEST_GAP_REQUEUE_RESERVE) || 0)); const maxInFlight = Number(process.env.TEST_GAP_MAX_IN_FLIGHT) || 2;
    if (createdToday >= maxPerDay) return { created: 0, skipped: 'daily cap reached' };
    if (inFlight >= maxInFlight) return { created: 0, skipped: 'enough proposals in flight' };
    const improvements = new SelfImprovementService(this.db);
    let created = 0;
    // Untested services first, then untested exports of tested services (J3: TEST_GAP_EXPORTS_ENABLED).
    const gaps: Array<TestGap & { repo?: ExtraRepo }> = repo ? [...discoverTestGaps(repo), ...(process.env.TEST_GAP_EXPORTS_ENABLED === 'true' ? discoverExportGaps(repo) : []), ...(process.env.TEST_GAP_PACKAGES_ENABLED === 'true' ? discoverPackageGaps(repo) : []), ...(process.env.TEST_GAP_DASHBOARD_ENABLED === 'true' ? discoverDashboardGaps(repo) : [])] : [];
    // multi-repo: registered extra repos after the primary repo's candidates, inside the same caps
    for (const extra of extras) gaps.push(...discoverNodeTestGaps(extra.path).map((g) => ({ ...g, repo: extra })));
    for (const gap of gaps) {
      if (createdToday + created >= maxPerDay || inFlight + created >= maxInFlight) break;
      if (gap.repo) { if (this.createExtraRepoGap(gap, gap.repo)) created += 1; continue; }
      const ref = gap.kind === 'exports' ? `test-gap:${gap.service}#exports` : `test-gap:${gap.service}`;
      // a file that ever had a test-gap proposal of this kind (any outcome) is never proposed again automatically
      if (this.db.prepare("SELECT 1 FROM self_improvements WHERE evidence_refs_json LIKE ? LIMIT 1").get(`%${ref}"%`)) continue;
      const title = gap.kind === 'exports' ? `Test untested exports of services/${gap.service}.ts` : `Add unit tests for ${gap.pkg ? gap.sourcePath.replace(/^packages\//, '') : `services/${gap.service}.ts`}`;
      const lane = laneOfTitle(title);
      if (lane && lanePaused(this.db, lane, now)) continue; // G3: the operator voted this lane down
      const testFile = path.basename(gap.testPath);
      const pkgDir = `packages/${gap.pkg ?? 'server'}`;
      const command = gap.pkg ? `npx vitest run ${path.relative(pkgDir, gap.testPath)}` : `npx vitest run src/__tests__/${testFile}`;
      const budget = 'one maker lease, <= 10 minutes wall clock, <= 30k tokens, one checker lease; abort if any file other than the new test file changes';
      const covering = gap.kind === 'exports' ? `the untested exported functions ${gap.exports.join(', ')} of ${gap.sourcePath} (no existing test names them)` : `the public behaviour of ${gap.sourcePath} (exports: ${gap.exports.join(', ')})`;
      const description = `Add ${gap.testPath} covering ${covering}. Test-only; no production code edits. `
        + `RUNTIME COMMAND: from ${pkgDir} run \`${command}\` (exit 0 = pass, Node 22, no network, no env flags needed). `
        + `ARTIFACT: the vitest stdout captured by the worker, plus the git diff of the single new test file (expected < 150 lines added). BUDGET: ${budget}.`
        + (lane ? laneFeedbackClause(this.db, lane) : '');
      const proposal = improvements.generateFromGroundedGap({
        title, description,
        rationale: gap.kind === 'exports'
          ? `${gap.exports.join(', ')} in ${gap.sourcePath} are exported but no test names them; a test-only change is verifiable by one command`
          : `${gap.sourcePath} (${gap.loc} lines) is not imported by any test; a test-only change is verifiable by one command`,
        evidenceRef: ref,
        grounding: { target: gap.sourcePath, acceptanceTest: command, runtimeCommand: command, artifactPath: gap.testPath, budget },
      });
      if (proposal) created += 1;
    }
    return { created, skipped: created ? '' : 'no untested candidate' };
  }

  /** One grounded proposal for a node:test repo gap; the ref is `test-gap:<slug>/<module>[#exports]`, plus `repo:<slug>`. */
  private createExtraRepoGap(gap: TestGap, repo: ExtraRepo): boolean {
    const ref = `test-gap:${repo.slug}/${gap.service}${gap.kind === 'exports' ? '#exports' : ''}`;
    if (this.db.prepare('SELECT 1 FROM self_improvements WHERE evidence_refs_json LIKE ? LIMIT 1').get(`%${ref}"%`)) return false;
    const command = gap.command ?? `node --test ${gap.testPath}`;
    const budget = 'one maker lease, <= 10 minutes wall clock, <= 30k tokens, one checker lease; abort if any file other than the new test file changes';
    const covering = gap.kind === 'exports' ? `the untested exported functions ${gap.exports.join(', ')} of ${gap.sourcePath} (no existing test names them)` : `the public behaviour of ${gap.sourcePath} (exports: ${gap.exports.join(', ')})`;
    const description = `Add ${gap.testPath} in the ${repo.slug} repository covering ${covering}. Test-only; no production code edits. Use node:test (\`import { test } from 'node:test'\`) and node:assert; write no files outside a temporary directory. `
      + `RUNTIME COMMAND: from the repository root run \`${command}\` (exit 0 = pass, Node 22, no network, no env flags needed). `
      + `ARTIFACT: the node:test stdout captured by the worker, plus the git diff of the single new test file (expected < 150 lines added). BUDGET: ${budget}.`;
    return Boolean(new SelfImprovementService(this.db).generateFromGroundedGap({
      title: gap.kind === 'exports' ? `Test untested exports of ${repo.slug}:${gap.sourcePath}` : `Add unit tests for ${repo.slug}:${gap.sourcePath}`, description,
      rationale: gap.kind === 'exports'
        ? `${gap.exports.join(', ')} in ${gap.sourcePath} are exported but no test names them; a test-only change is verifiable by one command`
        : `${gap.sourcePath} (${gap.loc} lines) is not imported by any test; a test-only change is verifiable by one command`,
      evidenceRef: ref, extraEvidenceRefs: [`repo:${repo.slug}`],
      grounding: { target: gap.sourcePath, acceptanceTest: command, runtimeCommand: command, artifactPath: gap.testPath, budget },
    }));
  }

  /** EXTRA_REPOS_ENABLED=shadow: what the node:test lane would propose per registered repo, as a judgments row (never acts). */
  private recordExtraRepoShadow(now: Date): void {
    try {
      const found = registeredExtraRepos().map((r) => ({ repo: r.slug, gaps: discoverNodeTestGaps(r.path).map((g) => `${g.sourcePath}${g.kind === 'exports' ? '#exports' : ''}`) }));
      this.db.prepare(`INSERT INTO judgments (id, judgment, subject_type, subject_id, state_hash, mode, decision, reason, answers_json, created_at)
        VALUES (?, 'extra_repo_test_gaps', 'repo_registry', 'test-gap', ?, 'shadow', 'recorded', ?, ?, ?)`)
        .run(randomUUID(), `repos:${found.length}`, found.map((f) => `${f.repo}: ${f.gaps.length} gap(s)`).join('; ') || 'no registered extra repo', JSON.stringify(found), now.toISOString());
    } catch { /* evidence only */ }
  }

  /**
   * GAP_SKIP_REASON_MODE=shadow: a lane tick that created nothing leaves one `gap_lane_skip` judgment with the skip reason
   * (the reason otherwise lives only in memory, `gapLaneResults`). Evidence only: explains dry spells, decides nothing.
   */
  recordLaneOutcome(lane: 'test-gap' | 'mutation-gap', r: { created: number; skipped: string }, now = new Date()): void {
    if (gapSkipReasonMode() !== 'shadow' || r.created > 0) return;
    try {
      this.db.prepare(`INSERT INTO judgments (id, judgment, subject_type, subject_id, state_hash, mode, decision, reason, created_at)
        VALUES (?, 'gap_lane_skip', 'gap_lane', ?, ?, 'shadow', 'skipped', ?, ?)`)
        .run(randomUUID(), lane, `tick:${now.toISOString().slice(0, 13)}`, r.skipped.slice(0, 200), now.toISOString());
    } catch { /* evidence only */ }
  }

  /** MUTATION_LOC_CAP_MODE=shadow: one would_skip judgment per service above the cap (evidence only, never acts). */
  private recordLocCapShadow(gap: MutationGap, now: Date): void {
    try {
      if (this.db.prepare("SELECT 1 FROM judgments WHERE judgment = 'mutation_loc_cap' AND subject_id = ? LIMIT 1").get(gap.service)) return;
      this.db.prepare(`INSERT INTO judgments (id, judgment, subject_type, subject_id, state_hash, mode, decision, reason, created_at)
        VALUES (?, 'mutation_loc_cap', 'mutation_gap', ?, ?, 'shadow', 'would_skip', ?, ?)`)
        .run(randomUUID(), gap.service, `loc:${gap.loc}`, `${gap.loc} lines > cap ${mutationLocCap()}`, now.toISOString());
    } catch { /* evidence only */ }
  }

  // Search committed text only. Never load a test module or pass a match to a worker.
  private recordMutationPortfolio(repo: string, proposalId: string, service: string, now: Date): void {
    try {
      const { revision, count } = mutationTestHints(repo, service);
      const decision = count === null ? 'unknown' : count ? 'inspect_siblings' : 'no_reference_match';
      this.db.prepare(`INSERT INTO judgments (id, judgment, subject_type, subject_id, state_hash, mode, decision, reason, answers_json, created_at)
        VALUES (?, 'mutation_portfolio', 'self_improvement', ?, ?, 'shadow', ?, ?, ?, ?)`)
        .run(randomUUID(), proposalId, revision ?? 'unknown', decision, 'Literal references only, coverage unmeasured',
          JSON.stringify({ sibling_count: count, revision }), now.toISOString());
    } catch { /* shadow evidence must not change proposal creation */ }
  }

  runMutationGaps(now = new Date()): { created: number; skipped: string } {
    if (process.env.MUTATION_GAP_ENABLED !== 'true') return { created: 0, skipped: 'disabled' };
    const repo = process.env.TEST_GAP_REPO_PATH || process.env.LOOP_DAEMON_REPOSITORY_PATH;
    if (!repo) return { created: 0, skipped: 'no repository path' };
    const day = new Date(now.getTime() - 86_400_000).toISOString();
    const createdToday = (this.db.prepare("SELECT COUNT(*) n FROM self_improvements WHERE evidence_refs_json LIKE '%mutation-gap:%' AND created_at >= ?").get(day) as { n: number }).n;
    const inFlight = (this.db.prepare("SELECT COUNT(*) n FROM self_improvements WHERE evidence_refs_json LIKE '%mutation-gap:%' AND status IN ('proposed', 'scheduled', 'executing')").get() as { n: number }).n;
    if (createdToday >= (Number(process.env.MUTATION_GAP_MAX_PER_DAY) || 2)) return { created: 0, skipped: 'daily cap reached' };
    if (inFlight >= 1) return { created: 0, skipped: 'one in flight' };
    if (lanePaused(this.db, 'mutation', now)) return { created: 0, skipped: 'lane paused by operator feedback' };
    for (const gap of discoverMutationGaps(repo)) {
      const ref = `mutation-gap:${gap.service}`;
      if (this.db.prepare("SELECT 1 FROM self_improvements WHERE evidence_refs_json LIKE ? LIMIT 1").get(`%"${ref}"%`)) continue;
      if (mutationLocCapMode() === 'shadow' && gap.loc > mutationLocCap()) this.recordLocCapShadow(gap, now);
      const command = `MUTATE_FILE=${gap.sourcePath} MUTATE_TEST=${gap.testPath} npm run test:mutation:grounded`;
      const description = `Strengthen ${gap.testPath} so it kills more Stryker mutants of ${gap.sourcePath}. Edit only that test file; no production code edits. `
        + `RUNTIME COMMAND: from the repository root run \`${command}\` — it runs Stryker on the committed and on your version of the test and exits 0 `
        + `when the mutation score gains >= 10 points (or reaches 90). Its JSON line shows before/after; aim at the surviving mutants. `
        + 'ARTIFACT: the command output plus the diff of the one test file. BUDGET: one maker lease, <= 15 minutes, one checker lease.'
        + laneFeedbackClause(this.db, 'mutation');
      const proposal = new SelfImprovementService(this.db).generateFromGroundedGap({
        title: `Raise the mutation score of services/${gap.service}.ts`, description,
        rationale: `${gap.testPath} exists, but a test that lets mutants survive does not guard behaviour; the gain is measured by one command`,
        evidenceRef: ref,
        grounding: { target: gap.testPath, acceptanceTest: command, runtimeCommand: command, artifactPath: gap.testPath, budget: 'one maker lease, <= 15 minutes, one checker lease' },
      });
      if (proposal) {
        if (process.env.MUTATION_PORTFOLIO_MODE === 'shadow') this.recordMutationPortfolio(repo, proposal.id, gap.service, now);
        return { created: 1, skipped: '' };
      }
    }
    return { created: 0, skipped: 'no candidate' };
  }
}
