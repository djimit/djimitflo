// Host-only shadow replay. No production mounts, credentials, lease writes or model calls.
import { createHash, randomUUID } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';
async function readJob() {
  const chunks = [];
  let size = 0;
  for await (const chunk of process.stdin) {
    size += chunk.length;
    if (size > 3 * 1024 * 1024) throw Error('input too large');
    chunks.push(chunk);
  }
  return JSON.parse(Buffer.concat(chunks).toString('utf8'));
}

export function validate({ file, base, diff, sha256, id, pack, rule }) {
  if (![file, base, diff, sha256, id, pack, rule].every(v => typeof v === 'string' && v && !v.includes('\0'))
    || !/^packages\/server\/src\/(?:[\w-]+\/)*[\w.-]+\.tsx?$/.test(file)
    || ![id, pack].every(v => /^[a-f0-9]{16}$/.test(v)) || !/^[a-z-]+$/.test(rule)
    || Buffer.byteLength(base) > 1024 * 1024 || Buffer.byteLength(diff) > 65536
    || createHash('sha256').update(diff).digest('hex') !== sha256) throw Error('invalid finding input');
  const [header, index, before, after, hunk] = diff.split('\n');
  const old = /^index ([a-f0-9]{7,40})\.\.[a-f0-9]{7,40} 100644$/.exec(index)?.[1];
  const blob = createHash('sha1').update('blob ' + Buffer.byteLength(base) + '\0' + base).digest('hex');
  if (!old || !blob.startsWith(old) || header !== 'diff --git a/' + file + ' b/' + file ||
    before !== '--- a/' + file || after !== '+++ b/' + file || !hunk?.startsWith('@@ ') ||
    diff.match(/^diff --git /gm)?.length !== 1) throw Error('not a single matching modification');
}

// Runs only in the disposable container. Only source and patch bytes cross stdin.
function check() {
  const fs = process.getBuiltinModule('node:fs'), cp = process.getBuiltinModule('node:child_process');
  const data = JSON.parse(fs.readFileSync(0, 'utf8'));
  const { file, base, diff, id, rule, pack } = data;
  if (process.getuid() !== 1002 || process.getgid() !== 1002 || process.cwd() !== '/work' ||
    process.env.HOME !== '/home/maker' || fs.existsSync('/data/djimitflo.sqlite')) throw Error('unexpected context');
  process.umask(0o077);
  const git = (...args) => cp.execFileSync('git', args, { encoding: 'utf8' });
  git('init', '-q');
  fs.mkdirSync(process.getBuiltinModule('node:path').dirname(file), { recursive: true });
  fs.writeFileSync(file, base);
  fs.writeFileSync('tsconfig.json', '{}');
  git('add', '--', file, 'tsconfig.json');
  git('-c', 'user.email=shadow@localhost', '-c', 'user.name=shadow', 'commit', '-qm', 'base');
  // Lease storage trims trailing whitespace, including final empty context lines.
  // Recount only with verification of the resulting Git object against the recorded index.
  cp.execFileSync('git', ['apply', '--recount', '--whitespace=nowarn', '-'], { input: diff.endsWith('\n') ? diff : diff + '\n' });
  if (git('diff', '--name-status', 'HEAD') !== 'M\t' + file + '\n' || !fs.lstatSync(file).isFile())
    throw Error('out of scope');
  const expected = diff.split('\n')[1].split('..')[1].split(' ')[0];
  if (!git('hash-object', '--', file).trim().startsWith(expected)) throw Error('postimage mismatch');
  const result = cp.spawnSync(process.execPath, ['/app/scripts/finding-fix-gate.mjs'], {
    env: { PATH: process.env.PATH, HOME: process.env.HOME, FINDING_FIX_ESLINT_FROM: '/opt/finding-fix-eslint',
      FINDING_FIX_FILE: file, FINDING_FIX_RULE: rule, FINDING_FIX_ID: id, FINDING_FIX_PACK: pack },
    encoding: 'utf8', timeout: 20000,
  });
  const g = JSON.parse(result.stdout).finding_fix_gate;
  if (typeof g.pass !== 'boolean' || result.status !== (g.pass ? 0 : 1) || g.pack_sha !== pack ||
    g.id !== id || !Number.isInteger(g.before?.count) || !Number.isInteger(g.after?.count)) throw Error('unmeasured');
  console.log(JSON.stringify({ shadow: true, uid: process.getuid(), pass: g.pass, before: g.before.count, after: g.after.count, pack }));
}

export function isolationArgs(image) {
  if (!/^sha256:[0-9a-f]{64}$/.test(image)) throw Error('expected immutable image ID');
  return ['run', '--rm', '-i', '--init', '--pull=never', '--network=none', '--user=1002:1002', '--read-only',
    '--cap-drop=ALL', '--security-opt=no-new-privileges', '--pids-limit=96', '--cpus=1', '--memory=512m',
    '--memory-swap=512m', '--no-healthcheck', '--log-driver=none', '--tmpfs=/data:mode=000,size=1m',
    ...['/work','/home/maker','/tmp'].map(p => '--tmpfs=' + p + ':uid=1002,gid=1002,mode=0700,size=32m,noexec,nosuid,nodev'),
    '-w', '/work', '-e', 'HOME=/home/maker', '--entrypoint=/usr/bin/timeout', image,
    '-k', '2s', '30s', '/usr/local/bin/node', '-e', '(' + check.toString() + ')()'];
}

export function replay(image, job) {
  validate(job);
  const docker = (args, input) => execFileSync('docker', args, { input, encoding: 'utf8', timeout: 45000,
    killSignal: 'SIGKILL', stdio: ['pipe', 'pipe', 'pipe'] }).trim();
  const name = 'maker-shadow-' + randomUUID();
  const [command, ...options] = isolationArgs(image);
  const args = [command, '--name', name, ...options];
  try {
    const { file, base, diff, id, pack, rule } = job;
    const result = JSON.parse(docker(args, JSON.stringify({ file, base, diff, id, pack, rule })));
    if (result.shadow !== true || result.uid !== 1002 || result.pack !== job.pack ||
      typeof result.pass !== 'boolean') throw Error('invalid shadow result');
    return { ...result, image, patch: job.sha256 };
  } finally {
    // Docker owns normal cleanup, even if the client disconnects. Check for an interrupted run.
    const left = () => docker(['ps', '-aq', '--no-trunc', '--filter', 'name=^/' + name + '$']);
    const cid = left();
    if (cid && /^[a-f0-9]{64}$/.test(cid)) {
      try { docker(['rm', '-fv', cid]); } catch { /* --rm may have won the race */ }
    }
    if (cid && left()) throw Error('cleanup unconfirmed');
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const args = process.argv.slice(2);
  if (!args.length) console.log('Dry run. With --apply sha256:<image-id>, replay one finding on local Docker and remove the container.');
  else if (args.length !== 2 || args[0] !== '--apply' || !/^sha256:[0-9a-f]{64}$/.test(args[1])) process.exitCode = 2;
  else {
    try { console.log(JSON.stringify(replay(args[1], await readJob()))); }
    catch { console.error('Isolation replay incomplete. No verdict.'); process.exitCode = 1; }
  }
}
