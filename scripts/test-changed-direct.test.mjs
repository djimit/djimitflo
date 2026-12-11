// node scripts/test-changed-direct.test.mjs — selection of scripts/test-changed-direct.mjs
import assert from 'node:assert/strict';
import { select } from './test-changed-direct.mjs';

const files = {
  'packages/server/src/__tests__/a.test.ts': "import { a } from '../services/a.js';\n",
  'packages/server/src/__tests__/b.test.ts': "import { b } from '../services/b';\nvi.mock('../services/a');\n",
  'packages/server/src/__tests__/far.test.ts': "import { c } from '../services/c.js'; // c imports a: distance 2, left to CI\n",
  'packages/server/src/__tests__/dyn.test.ts': "const m = await import('../services/dir');\n",
  'packages/dashboard/src/pages/P.test.tsx': "import P from './P';\n",
};
const tests = Object.keys(files);
const read = (f) => files[f];

// a changed source file selects only the tests that import it directly (import, vi.mock), not its transitive users
assert.deepEqual(select(['packages/server/src/services/a.ts'], tests, read),
  { uncoveredSources: 0, byWorkspace: { server: ['packages/server/src/__tests__/a.test.ts', 'packages/server/src/__tests__/b.test.ts'] } });
// a changed test file is always selected; a directory import resolves to its index
assert.deepEqual(select(['packages/server/src/__tests__/far.test.ts', 'packages/server/src/services/dir/index.ts'], tests, read),
  { uncoveredSources: 0, byWorkspace: { server: ['packages/server/src/__tests__/far.test.ts', 'packages/server/src/__tests__/dyn.test.ts'] } });
// workspaces are kept apart
assert.deepEqual(select(['packages/dashboard/src/pages/P.tsx'], tests, read), { uncoveredSources: 0, byWorkspace: { dashboard: ['packages/dashboard/src/pages/P.test.tsx'] } });
// nothing imports it: an empty selection, not a fallback
assert.deepEqual(select(['packages/server/src/services/lonely.ts'], tests, read), { uncoveredSources: 1, byWorkspace: {} });
// An extensionless import cannot identify which changed sibling it resolves to.
assert.equal(select(['packages/server/src/services/b.ts', 'packages/server/src/services/b.tsx'], tests, read).uncoveredSources, 2);
// anything that is not a workspace source file is not narrowed
for (const f of ['package.json', 'packages/server/package.json', 'packages/server/vitest.config.ts', 'scripts/x.mjs'])
  assert.match(select(['packages/server/src/services/a.ts', f], tests, read).fallback, /not a workspace source file/);
console.log('test-changed-direct: ok');

// Exercise the command through git selection, npm workspace dispatch and Vitest discovery.
const { mkdtempSync, mkdirSync, writeFileSync, symlinkSync, rmSync } = await import('node:fs');
const { tmpdir } = await import('node:os');
const { join, resolve } = await import('node:path');
const { spawnSync } = await import('node:child_process');
const root = mkdtempSync(join(tmpdir(), 'direct-evidence-'));
const write = (p, value) => writeFileSync(join(root, p), value);
const run = (...args) => spawnSync(args[0], args.slice(1), { cwd: root, encoding: 'utf8' });
try {
  for (const ws of ['server', 'shared', 'agent-catalog']) {
    mkdirSync(join(root, 'packages', ws, 'src'), { recursive: true });
    write('packages/' + ws + '/package.json', JSON.stringify({
      name: '@fixture/' + ws, type: 'module', scripts: { build: 'node -v', test: 'vitest run --passWithNoTests' },
    }));
  }
  write('package.json', JSON.stringify({ private: true, workspaces: ['packages/*'] }));
  write('.gitignore', 'node_modules\n');
  symlinkSync(resolve(import.meta.dirname, '../node_modules'), join(root, 'node_modules'), 'dir');
  assert.equal(run('git', 'init', '-q').status, 0);
  assert.equal(run('git', 'add', '.').status, 0);
  assert.equal(run('git', '-c', 'user.name=Fixture', '-c', 'user.email=fixture@localhost', 'commit', '-qm', 'fixture').status, 0);
  const check = () => run(process.execPath, resolve(import.meta.dirname, 'test-changed-direct.mjs'));
  write('packages/server/src/lonely.ts', 'export const value = 2;');
  assert.equal(check().status, 2, 'empty selection is inconclusive');
  write('packages/server/src/a.test.js', "import { it } from 'vitest'; it.skip('unused', () => {});");
  assert.equal(check().status, 2, 'skipped tests cannot verify a change');
  write('packages/server/src/a.test.js', "import { it, expect } from 'vitest'; it('checks', () => expect(2).toBe(2));");
  write('packages/server/src/b.test.js', "import { it } from 'vitest'; it('empty body', () => {});");
  assert.equal(check().status, 2, 'a discovered test without an observed Vitest assertion is inconclusive');
  write('packages/server/src/b.test.js', "import { it, expect } from 'vitest'; it('fails', () => expect(1).toBe(2));");
  assert.equal(check().status, 1, 'a genuine failure keeps its failed outcome');
  write('packages/server/src/b.test.js', "import {it} from 'vitest'; it.fails('expected failure', () => {});");
  assert.equal(check().status, 2, 'expected failure can invert the missing-assertion error');
  rmSync(join(root, 'packages/server/src/b.test.js'));
  // The passing changed test imports one of two changed sources.
  write('packages/server/src/handled.ts', 'export const handled = 2;');
  write('packages/server/src/a.test.js', "import {it, expect} from 'vitest'; import {handled} from './handled.ts'; it('handles', () => expect(handled).toBe(2));");
  const mixed = check();
  assert.equal(mixed.status, 2, 'one passing direct test leaves another changed source uncovered');
  assert.match(mixed.stdout, /uncovered_sources=1/);
  write('packages/server/src/handled.ts', 'export const handled = 1;');
  assert.equal(check().status, 1, 'a real failure takes precedence over uncovered sources');
  write('packages/server/src/handled.ts', 'export const handled = 2;');
  write('packages/server/src/a.test.js', "import {it, expect} from 'vitest'; import {handled} from './handled.ts'; import {value} from './lonely.ts'; it('handles both', () => expect(handled + value).toBe(4));");
  const positive = check();
  assert.equal(positive.status, 0, positive.stderr);
  assert.match(positive.stdout, /direct-evidence selected=1 discovered=1 executed=1/);
  // Negative control: direct coverage alone can miss a regression reached through a wrapper.
  write('packages/server/src/wrapper.js', "export { value } from './lonely.ts';");
  write('packages/server/src/a.test.js', "import {it, expect} from 'vitest'; import {value} from './lonely.ts'; it('positive', () => expect(value).toBeGreaterThan(0));");
  write('packages/server/src/contract.test.js', "import {it, expect} from 'vitest'; import {value} from './wrapper.js'; it('exact', () => expect(value).toBe(2));");
  assert.equal(run('git', 'add', '.').status, 0);
  assert.equal(run('git', '-c', 'user.name=Fixture', '-c', 'user.email=fixture@localhost', 'commit', '-qm', 'control').status, 0);
  const full = () => run('npm', 'run', 'test', '-w', 'packages/server');
  assert.equal(full().status, 0);
  write('packages/server/src/lonely.ts', 'export const value = 3;');
  assert.equal(check().status, 0);
  assert.equal(full().status, 1, 'full suite detects the transitive regression');

} finally {
  rmSync(root, { recursive: true, force: true });
}
