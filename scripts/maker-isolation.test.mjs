import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { isolationArgs, validate } from './maker-isolation.mjs';

const file = 'packages/server/src/services/example.ts';
const base = 'let x=1;\n';
const hash = createHash('sha1').update('blob 9\0' + base).digest('hex');
const diff = `diff --git a/${file} b/${file}
index ${hash.slice(0,8)}..12345678 100644
--- a/${file}
+++ b/${file}
@@ -1 +1 @@
-let x=1;
+let x=2;
`;
const digest = s => createHash('sha256').update(s).digest('hex');
const input = { file, base, diff, sha256: digest(diff), id: 'a'.repeat(16), pack: 'b'.repeat(16), rule: 'no-useless-assignment' };
validate(input);
for (const patch of [{ file: '../bad.ts' }, { base: 'wrong' }, { sha256: 'bad' }, { pack: '' },
  { rule: 'echo bad' }, { diff: diff + diff, sha256: digest(diff + diff) }]) {
  assert.throws(() => validate({ ...input, ...patch }));
}
const image = 'sha256:' + 'c'.repeat(64);
assert.throws(() => isolationArgs('latest'));
const args = isolationArgs(image);
for (const arg of ['--network=none', '--user=1002:1002', '--read-only', '--cap-drop=ALL',
  '--security-opt=no-new-privileges', '--init', '--rm', '--pull=never', image]) assert.ok(args.includes(arg), arg);
assert.ok(!args.some(a => /^(-v|--mount|--privileged|--env-file)/.test(a)));
for (const flags of [[], ['--typo'], ['--apply','--extra']]) {
  const r = spawnSync(process.execPath, ['scripts/maker-isolation.mjs', ...flags], { env: { PATH: '' }, encoding: 'utf8' });
  assert.equal(r.status, flags.length ? 2 : 0);
  if (!flags.length) assert.match(r.stdout, /dry.run/i);
}
console.log('maker isolation boundary checks passed');
