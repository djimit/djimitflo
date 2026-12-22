// Offline only. Input is a trusted eligibility snapshot with untrusted proposal text.
// Run with node --import tsx from a clean checkout. Never output the payload.
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { groundingFiles, seedForSource, SENSITIVE } from '../packages/server/src/services/commons-grounding.ts';
import { redactSecrets } from '../packages/server/src/services/secret-patterns.ts';
import { select } from './test-changed-direct.mjs';

export function simulate(rows, rotate, rounds, once = false) {
  const waiting = rows.map((_,i) => i);
  const seen = new Set();
  let cursor = 0, lookups = 0, questions = 0, withTest = 0;
  for (let r=0; r<rounds && waiting.length; r++) {
    const limit = Math.min(10,waiting.length);
    for (let n=0; n<limit; n++) {
      const index = rotate ? cursor % waiting.length : n;
      const id = waiting[index];
      seen.add(id);
      lookups++;
      if (rows[id] === 'miss') {
        if (once) {
          waiting.splice(index,1);
          cursor = index;
        } else cursor = index + 1;
        continue;
      }
      questions++;
      if (rows[id] === 'pair') withTest++;
      waiting.splice(index,1);
      cursor = index;
      break;
    }
  }
  return { visited:seen.size, lookups, questions, withTest };
}

export function classify(files, tests) {
  if (!files.length) return 'miss';
  for (const file of files) {
    if (/\.(?:test|spec)\.[cm]?[jt]sx?$/.test(file)) continue;
    const match = select([file], tests.keys(), path => tests.get(path));
    if (match.byWorkspace && Object.keys(match.byWorkspace).length) return 'pair';
  }
  return 'source';
}

const git = (...args) => execFileSync('git',args,{encoding:'utf8',timeout:5000}).trim();
function snapshot() {
  const revision = git('rev-parse','HEAD');
  if (git('status','--porcelain','--','packages')) throw Error('dirty');
  const tests = new Map();
  for (const line of git('ls-files','-s','--',':(glob)packages/*/src/**').split('\n')) {
    if (!line.startsWith('100')) throw Error('non-regular source');
    const path = line.split('\t')[1];
    if (/\.test\.[cm]?[jt]sx?$/.test(path) && !SENSITIVE.test(path)) tests.set(path,readFileSync(path,'utf8'));
  }
  return {revision,tests};
}

export function measure(rows,tests,root) {
  if (!Array.isArray(rows) || rows.length>64) throw Error('input');
  return rows.map(({text,seed}) => {
    if (typeof text!=='string' || !text.trim() || text.length>8192 ||
        !(seed===null || typeof seed==='string' && /^[a-z_]{1,48}$/.test(seed))) throw Error('row');
    const files = groundingFiles(redactSecrets(text).redacted,root,seedForSource(seed,root),'strict');
    return classify(files,tests);
  });
}

async function main() {
  if (process.argv.length!==3 || process.argv[2]!=='--shadow') throw Error('mode');
  const chunks = [];
  let size = 0;
  for await (const chunk of process.stdin) {
    size += chunk.length;
    if (size>524288) throw Error('size');
    chunks.push(chunk);
  }
  const {revision,tests} = snapshot();
  const start = performance.now();
  const rows = measure(JSON.parse(Buffer.concat(chunks).toString()),tests,process.cwd());
  if (git('rev-parse','HEAD')!==revision || git('status','--porcelain','--','packages')) throw Error('changed');
  console.log(JSON.stringify({revision,mode:'shadow',n:rows.length,elapsed_ms:Math.round(performance.now()-start),
    // Only the anonymous retrieval classes are needed to repeat the policies.
    rows, rounds:[3,rows.length].map(rounds=>({rounds,newest:simulate(rows,false,rounds),rotate:simulate(rows,true,rounds),once:simulate(rows,true,rounds,true)}))}));
}
if (process.argv[1]===fileURLToPath(import.meta.url)) main().catch(()=>{
  console.error('Replay incomplete. Check --shadow, input limits and checkout.'); process.exitCode=1;
});
