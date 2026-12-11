#!/usr/bin/env node
// test-changed-direct.mjs — `npm run test:changed:direct`: the bounded local form of `test:changed`.
//
// Why (prod 2026-11-22): `vitest --changed` follows the import graph to the end. A change to a widely imported service
// selects ~575 of 897 test files, which a 2-core host cannot run inside the 600 s check cap, so 13 of 18 failed lint-fix
// makers died on the timeout with lint, type-check and the finding check green — and only test-only changes (1 file) ever
// verified. This runs the changed test files plus the test files that import a changed source file DIRECTLY. The whole
// suite still runs in CI on the PR head, which is the merge gate (merge-train.sh merges only a green pinned head).
//
// Anything it cannot reason about (a change outside packages/<ws>/src, a package.json, a config) falls back to
// `npm run test:changed`, so the selection is never narrower than vitest's own for those.
// ponytail: distance-1 by regex over import specifiers, no module resolution (tsconfig paths, barrels re-exporting the
// file are missed — CI catches those). Raise to distance 2 if LOOP_CHECK_DIRECT_TESTS_MODE=shadow shows misses.
import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { fileURLToPath } from 'node:url';

const TEST_RE = /\.test\.[cm]?[jt]sx?$/;
const SRC_RE = /^packages\/([^/]+)\/src\/.+\.[cm]?[jt]sx?$/;
const SPEC_RE = /(?:from\s*|import\s*\(\s*|require\s*\(\s*|vi\.(?:do)?[mM]ock\s*\(\s*|importActual\s*\(\s*)['"](\.{1,2}\/[^'"]+)['"]/g;
const noExt = (p) => p.replace(/\.[cm]?[jt]sx?$/, '');

/** select(changed, testFiles, read) → { fallback: reason } | { byWorkspace: { <ws>: [test paths relative to the repo] }, uncoveredSources } */
export function select(changed, testFiles, read) {
  const odd = changed.find((f) => !SRC_RE.test(f));
  if (odd) return { fallback: `not a workspace source file: ${odd}` };
  const sources = [...new Set(changed.filter((f) => !TEST_RE.test(f)))];
  const targets = new Map();
  for (const source of sources) {
    const stem = noExt(source);
    // Two changed files with the same extensionless name need module resolution.
    targets.set(stem, targets.has(stem) ? null : source);
  }
  const matched = new Set();
  const picked = new Set(changed.filter((f) => TEST_RE.test(f)));
  if (targets.size) for (const t of testFiles) {
    for (const m of read(t).matchAll(SPEC_RE)) {
      const hit = noExt(path.posix.normalize(path.posix.join(path.posix.dirname(t), m[1])));
      const candidates = [hit, `${hit}/index`].filter((stem) => targets.has(stem));
      if (!candidates.length) continue;
      picked.add(t);
      const source = targets.get(candidates[0]);
      if (candidates.length === 1 && source) matched.add(source);
    }
  }
  const byWorkspace = {};
  for (const t of picked) (byWorkspace[t.split('/')[1]] ??= []).push(t);
  return { byWorkspace, uncoveredSources: sources.length - matched.size };
}

// Vitest reporter. The parent creates a private directory for this one workspace.
// Counts are per file so a broad filter or a skipped module cannot mask a missing test.
export default class DirectCaseReporter {
  onTestRunEnd(modules, errors, reason) {
    const files = modules.map((mod) => {
      const row = { path: mod.moduleId, discovered: 0, executed: 0, withoutAssertion: 0, expectedFailures: 0,
        failed: mod.errors().length > 0 || [...mod.children.allSuites()].some((suite) => suite.errors().length > 0) };
      for (const test of mod.children.allTests()) {
        row.discovered++;
        const result = test.result();
        if (!['passed', 'failed'].includes(result.state)) continue;
        row.executed++;
        if (test.options.fails) row.expectedFailures++;
        if (result.state === 'failed') {
          if (result.errors?.length && result.errors.every((error) => error.message === 'expected any number of assertion, but got none')) row.withoutAssertion++;
          else row.failed = true;
        }
      }
      return row;
    });
    fs.writeFileSync(process.env.DIRECT_CASE_REPORT, JSON.stringify({ files, failed: errors.length > 0 || reason === 'interrupted' }));
  }
}

function main() {
  const git = (...a) => execFileSync('git', a, { encoding: 'utf8' }).split('\n').filter(Boolean);
  const npm = (...a) => spawnSync('npm', a, { stdio: 'inherit' }).status ?? 1;
  // same change set as `vitest --changed`: uncommitted and untracked files
  const changed = [...new Set([...git('diff', '--name-only', 'HEAD'), ...git('ls-files', '--others', '--exclude-standard')])];
  const tests = git('ls-files', '--cached', '--others', '--exclude-standard', 'packages').filter((f) => TEST_RE.test(f));
  const sel = select(changed, tests, (f) => { try { return fs.readFileSync(f, 'utf8'); } catch { return ''; } });
  if (sel.fallback) {
    console.log('direct-evidence fallback=outside_workspace_source');
    console.log(`direct-tests: fallback to test:changed (${sel.fallback})`);
    process.exit(npm('run', 'test:changed'));
  }
  const n = Object.values(sel.byWorkspace).flat().length;
  console.log(`direct-tests: ${n} test file(s) for ${changed.length} changed file(s)`);
  let discovered = 0;
  let executed = 0;
  let withoutAssertion = 0;
  let expectedFailures = 0;
  const reportCounts = () => console.log(`direct-evidence selected=${n} discovered=${discovered} executed=${executed} without_assertion=${withoutAssertion} expected_failures=${expectedFailures} uncovered_sources=${sel.uncoveredSources}`);
  if (!n) {
    reportCounts();
    process.exitCode = 2;
    return;
  }
  for (const ws of ['shared', 'agent-catalog']) if (npm('run', 'build', '-w', `packages/${ws}`)) process.exit(1);
  const temporary = fs.mkdtempSync(path.join(os.tmpdir(), 'direct-vitest-'));
  try {
    let incomplete = sel.uncoveredSources > 0;
    for (const [ws, files] of Object.entries(sel.byWorkspace)) {
      const report = path.join(temporary, ws + '.json');
      const args = ['run', 'test', '-w', `packages/${ws}`, '--', ...files.map((f) => f.slice(`packages/${ws}/`.length)),
        '--expect.requireAssertions', '--reporter=default', '--reporter', fileURLToPath(import.meta.url)];
      const child = spawnSync('npm', args, { stdio: 'inherit', env: { ...process.env, DIRECT_CASE_REPORT: report } });
      const status = child.status ?? 1;
      if (!fs.existsSync(report)) {
        console.error('direct-tests: workspace report missing');
        process.exitCode = status || 2;
        return;
      }
      const result = JSON.parse(fs.readFileSync(report, 'utf8'));
      let missingHere = 0;
      for (const file of files) {
        const matching = result.files.filter((row) => row.path === path.resolve(file));
        if (matching.length !== 1) { incomplete = true; continue; }
        const row = matching[0];
        discovered += row.discovered;
        executed += row.executed;
        expectedFailures += row.expectedFailures;
        missingHere += row.withoutAssertion;
        if (!row.executed || row.expectedFailures || row.withoutAssertion) incomplete = true;
      }
      withoutAssertion += missingHere;
      if (status === 1 && missingHere && !result.failed && !result.files.some((row) => row.failed)) continue;
      if (status) {
        reportCounts();
        process.exitCode = status;
        return;
      }
    }
    reportCounts();
    if (incomplete) process.exitCode = 2;
  } finally {
    fs.rmSync(temporary, { recursive: true, force: true });
  }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) main();
