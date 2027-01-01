// OPS-001: mutation-gain.mjs fails closed when the baseline cannot be measured. Real Stryker never runs: a fake `npx` on
// PATH writes the report (or fails) per run, and each case gets its own throwaway git repo.
// Run: node scripts/mutation-gain.test.mjs
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const SCRIPT = path.join(path.dirname(fileURLToPath(import.meta.url)), 'mutation-gain.mjs');
const TEST = 'pkg/widget.test.ts';

/** Fake `npx stryker run`: FAKE_BASELINE / FAKE_CANDIDATE = a score 0..100, 'fail' (exit 1) or 'none' (no valid mutants). */
const FAKE_NPX = `#!/usr/bin/env node
const fs = require('node:fs');
const which = process.env.MUTATE_TEST.includes('.mutation-baseline.') ? 'baseline' : 'candidate';
fs.appendFileSync(process.env.FAKE_NPX_LOG, which + '\\n');
const spec = process.env[which === 'baseline' ? 'FAKE_BASELINE' : 'FAKE_CANDIDATE'];
if (spec === 'fail') { console.error('stryker: compile error'); process.exit(1); }
const mutants = spec === 'none' ? [{ status: 'CompileError' }]
  : Array.from({ length: 100 }, (_, i) => ({ status: i < Number(spec) ? 'Killed' : 'Survived' }));
fs.writeFileSync(process.env.MUTATE_REPORT, JSON.stringify({ files: { 'pkg/widget.ts': { mutants } } }));
`;

function repo({ committed = true } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mutation-gain-'));
  const bin = path.join(dir, '.bin'); fs.mkdirSync(bin);
  fs.writeFileSync(path.join(bin, 'npx'), FAKE_NPX, { mode: 0o755 });
  const git = (...a) => execFileSync('git', a, { cwd: dir, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
  git('init', '-q');
  fs.mkdirSync(path.join(dir, 'pkg')); fs.writeFileSync(path.join(dir, 'pkg/widget.ts'), 'export const x = 1;\n');
  if (committed) fs.writeFileSync(path.join(dir, TEST), 'committed test\n');
  git('add', '.'); git('-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-qm', 'init');
  fs.writeFileSync(path.join(dir, TEST), 'working-tree test\n');
  return { dir, bin, git };
}

function gain(r, scores) {
  const log = path.join(r.dir, 'npx.log'); fs.writeFileSync(log, '');
  const p = spawnSync(process.execPath, [SCRIPT], {
    cwd: r.dir, encoding: 'utf8',
    env: { ...process.env, PATH: `${r.bin}${path.delimiter}${process.env.PATH}`, MUTATE_FILE: 'pkg/widget.ts', MUTATE_TEST: TEST,
      FAKE_NPX_LOG: log, FAKE_BASELINE: String(scores.baseline), FAKE_CANDIDATE: String(scores.candidate) },
  });
  const line = p.stdout.split('\n').find((l) => l.startsWith('{"mutation_gain"'));
  return { code: p.status, out: line ? JSON.parse(line).mutation_gain : null, runs: fs.readFileSync(log, 'utf8').split('\n').filter(Boolean) };
}

test('a failed baseline run is not a 0: candidate 50 does not pass and no gain is reported', () => {
  const { code, out } = gain(repo(), { baseline: 'fail', candidate: 50 });
  assert.notEqual(code, 0);
  assert.equal(out.status, 'baseline_unavailable');
  assert.equal(out.before, null);
  assert.equal(out.gain, null);
  assert.equal(out.pass, false);
});

test('a baseline with no valid mutants is not a 0 either', () => {
  const { code, out } = gain(repo(), { baseline: 'none', candidate: 50 });
  assert.notEqual(code, 0);
  assert.equal(out.status, 'baseline_unavailable');
  assert.equal(out.pass, false);
});

test('valid baseline 40 + candidate 50 passes via the gain rule', () => {
  const { code, out, runs } = gain(repo(), { baseline: 40, candidate: 50 });
  assert.equal(code, 0);
  assert.deepEqual(runs, ['baseline', 'candidate']);
  assert.deepEqual({ status: out.status, before: out.before, after: out.after, gain: out.gain, rule: out.rule, pass: out.pass },
    { status: 'ok', before: 40, after: 50, gain: 10, rule: 'gain', pass: true });
});

test('valid baseline 95 + candidate 90 passes via the labelled absolute rule, not as a positive gain', () => {
  const { code, out } = gain(repo(), { baseline: 95, candidate: 90 });
  assert.equal(code, 0);
  assert.deepEqual({ status: out.status, gain: out.gain, rule: out.rule, pass: out.pass }, { status: 'ok', gain: -5, rule: 'absolute_90', pass: true });
});

test('below both rules fails with rule null', () => {
  const { code, out } = gain(repo(), { baseline: 40, candidate: 45 });
  assert.notEqual(code, 0);
  assert.deepEqual({ status: out.status, rule: out.rule, pass: out.pass }, { status: 'ok', rule: null, pass: false });
});

test('a test file absent at HEAD is new: before 0 is legitimate and no baseline runs', () => {
  const { code, out, runs } = gain(repo({ committed: false }), { baseline: 'fail', candidate: 50 });
  assert.equal(code, 0);
  assert.deepEqual(runs, ['candidate']);
  assert.deepEqual({ status: out.status, before: out.before, gain: out.gain, rule: out.rule }, { status: 'ok', before: 0, gain: 50, rule: 'gain' });
});

test('unreadable history (missing blob) is not a new file: fail closed, no Stryker run', () => {
  const r = repo();
  const blob = r.git('rev-parse', `HEAD:${TEST}`).trim();
  fs.rmSync(path.join(r.dir, '.git/objects', blob.slice(0, 2), blob.slice(2)));
  const { code, out, runs } = gain(r, { baseline: 40, candidate: 50 });
  assert.notEqual(code, 0);
  assert.equal(out.status, 'baseline_history_unreadable');
  assert.deepEqual({ before: out.before, after: out.after, gain: out.gain, pass: out.pass }, { before: null, after: null, gain: null, pass: false });
  assert.deepEqual(runs, []);
});

test('unreadable history (no HEAD commit) fails closed too', () => {
  const r = repo();
  fs.rmSync(path.join(r.dir, '.git'), { recursive: true }); r.git('init', '-q');
  const { code, out } = gain(r, { baseline: 40, candidate: 50 });
  assert.notEqual(code, 0);
  assert.equal(out.status, 'baseline_history_unreadable');
});

test('a failed candidate run reports after null, never 0', () => {
  const { code, out } = gain(repo(), { baseline: 40, candidate: 'fail' });
  assert.notEqual(code, 0);
  assert.deepEqual({ status: out.status, before: out.before, after: out.after, gain: out.gain, pass: out.pass },
    { status: 'candidate_unavailable', before: 40, after: null, gain: null, pass: false });
});

test('offline focus pairs by mutation, never by id, and distinguishes lost kills from timeouts', async () => {
  const { focus } = await import('./mutation-focus.mjs');
  const file = 'packages/server/src/services/example.ts';
  const source = 'x < y';
  const mutant = (id, status, replacement = 'x <= y') => ({
    id, status, replacement, mutatorName: 'EqualityOperator',
    location: { start: { line: 1, column: 1 }, end: { line: 1, column: 6 } },
  });
  const report = (...mutants) => ({ files: { [file]: { source, mutants } } });
  const before = report(mutant('1', 'Survived'), mutant('2', 'Killed', 'true'));
  const after = report(mutant('1', 'Timeout', 'true'), mutant('2', 'Killed'));
  const result = focus(file, source, before, after);
  assert.equal(result.newKills, 1);
  assert.equal(result.lostKills, 1);
  assert.equal(result.timeouts, 1);
  assert.equal(result.queue.length, 0);
  assert.throws(() => focus(file, source + ' ', before), /source/);
  assert.throws(() => focus(file, source, before, report(mutant('1', 'Killed'))), /population/);
  assert.throws(() => focus(file, source, report(mutant('1', 'Killed'), mutant('2', 'Survived'))), /duplicate/);
  const batch = focus(file, source, report(...Array.from({ length: 10 }, (_, i) =>
    mutant(String(i), i ? 'Survived' : 'NoCoverage', 'untrusted' + i))));
  assert.equal(batch.queue.length, 8);
  assert.equal(batch.omitted, 2);
  assert.equal(batch.newKills, null);
  assert.equal(batch.queue[0].action, 'cover_path');
  assert.ok(!JSON.stringify(batch).includes('untrusted'));
});

test('only unresolved targets get a review hint, never a dispatch or a pass decision', async () => {
  const { focus } = await import('./mutation-focus.mjs');
  const file = 'packages/server/src/services/example.ts';
  const source = 'x';
  const report = status => ({ files: { [file]: { source, mutants: [{
    status, replacement: 'false', mutatorName: 'ConditionalExpression',
    location: { start: { line: 1, column: 1 }, end: { line: 1, column: 2 } },
  }] } } });
  const old = report('Survived');
  assert.equal(focus(file, source, old).queue[0].review, false);
  assert.equal(focus(file, source, old, report('Survived')).queue[0].review, true);
  assert.equal(focus(file, source, report('Killed'), old).lostKills, 1);
  assert.throws(() => focus(file, source, old, report('Ignored')), /population/);
  assert.throws(() => focus(file, source, report('Invalid')), /invalid/);
});

test('portfolio measures only additional kills, rejects drift and withholds incomplete results', async () => {
  const { portfolio } = await import('./mutation-focus.mjs');
  const file = 'packages/server/src/services/example.ts';
  const target = 'packages/server/src/__tests__/example.test.ts';
  const sibling = 'packages/server/src/__tests__/example-extra.test.ts';
  const report = (source, statuses, extra) => ({
    schemaVersion: '1.0', framework: { name: 'StrykerJS', version: '10' },
    config: { testRunner: 'vitest', coverageAnalysis: 'perTest', incremental: false },
    testFiles: { [target]: { source }, ...(extra ? { [sibling]: { source: extra } } : {}) },
    files: { [file]: { source: 'abc', mutants: statuses.map((status, i) => ({
      status, mutatorName: 'BooleanLiteral', replacement: 'false',
      location: { start: { line: 1, column: i + 1 }, end: { line: 1, column: i + 2 } },
    })) } },
  });
  const k = 'Killed', s = 'Survived';
  const base = report('original', [s, s, k]), candidate = report('edit', [k, k, k]);
  const wide = report('original', [k, s, k], 'same');
  const compare = after => portfolio(file, 'abc', base, candidate, wide, after);
  const result = compare(report('edit', [k, k, k], 'same'));
  assert.throws(() => compare({ ...wide, config: { incremental: true } }), /settings/);
  assert.equal(result.alreadyDetected, 1);
  assert.equal(result.additionalKills, 1);
  assert.equal(result.lostKills, 0);
  assert.equal(result.standaloneKills, 2);
  assert.equal(compare(report('edit', [k, k, s], 'same')).lostKills, 1);
  assert.throws(() => compare(report('edit', [k, k, k], 'changed')), /test/);
  assert.throws(() => compare(report('wrong', [k, k, k], 'same')), /test/);
  assert.throws(() => compare(candidate), /test/);
  assert.throws(() => compare(report('edit', [k, 'Timeout', k], 'same')), /incomplete/);
  assert.throws(() => compare(report('edit', [k], 'same')), /population/);
});
