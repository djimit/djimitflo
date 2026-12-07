import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

test('declarations follow the committed source and report incomplete parsing', (t) => {
  const cwd = mkdtempSync(join(tmpdir(), 'context-probe-'));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const dir = join(cwd, 'packages/server/src/services');
  mkdirSync(dir, { recursive: true });
  const put = (name, source) => writeFileSync(join(dir, name), source);
  const git = (...args) => execFileSync('git', args, { cwd, encoding: 'utf8' }).trim();
  git('init', '-q');
  put('source.ts', 'export function lookup<T>() {}\n');
  put('comment.ts', '// export function lookup() {}\n');
  put('invalid.ts', 'export function broken( {\n');
  git('add', '.');
  git('-c', 'user.name=probe', '-c', 'user.email=probe@example.invalid', '-c', 'commit.gpgsign=false', 'commit', '-qm', 'fixture');
  const sha = git('rev-parse', 'HEAD');
  put('source.ts', 'export function edited() {}\n');
  const script = fileURLToPath(new URL('./context-declaration-probe.mjs', import.meta.url));
  const probe = (symbol) => {
    const child = spawnSync(process.execPath, [script, sha, symbol], { cwd, encoding: 'utf8' });
    return { exit: child.status, ...JSON.parse(child.stdout) };
  };
  const found = probe('lookup');
  assert.equal(found.status, 'COMPLETE_WITHIN_SCOPE');
  assert.deepEqual(found.evidence.map(x => [x.path, x.line]), [['packages/server/src/services/source.ts', 1]]);
  assert.equal(probe('edited').candidates, 0);
  const broken = probe('broken');
  assert.equal(broken.exit, 1);
  assert.deepEqual(broken.omissions, ['parse error']);
});
