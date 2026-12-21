// Offline only. Supply an independently reviewed assignment file and its externally pinned SHA-256.
import { createHash } from 'node:crypto';
import { readFileSync, statSync } from 'node:fs';
import Database from 'better-sqlite3';
import { recoverRouteVersion, replay } from '../packages/server/src/services/learning-replay';

function read(path: string) {
  const stat = statSync(path);
  if (!stat.isFile() || stat.size > 8 * 1024 * 1024) throw new Error('size');
  return readFileSync(path);
}

function main() {
  const args = process.argv.slice(2);
  if (args[0] !== '--shadow' || ![2, 5].includes(args.length)) throw new Error('arguments');
  const [, file, experiment, reviewed, expected] = args;
  const db = new Database(file, { readonly: true, fileMustExist: true, timeout: 500 });
  try {
    db.pragma('query_only = ON');
    db.pragma('trusted_schema = OFF');
    db.pragma('temp_store = MEMORY');
    return db.transaction(() => {
      if (experiment) {
        const bytes = read(reviewed);
        if (createHash('sha256').update(bytes).digest('hex') !== expected) throw new Error('assignment identity');
        return replay(db, JSON.parse(read(experiment).toString()), Date.now(), JSON.parse(bytes.toString()));
      }
      const rows = db.prepare(`SELECT id FROM skill_outcomes WHERE skill_version IS NULL
        AND artifact_digest IS NOT NULL AND capability_id IS NOT NULL ORDER BY id LIMIT 1001`).all() as { id: string }[];
      if (rows.length > 1000) throw new Error('scope');
      return { eligibleForInspection: rows.length, recovered: rows.filter(r => recoverRouteVersion(db, r.id) !== null).length };
    })();
  } finally { db.close(); }
}

try {
  console.log(JSON.stringify(main()));
} catch {
  console.log(JSON.stringify({ decision: 'INSUFFICIENT', reason: 'invalid_input_or_unavailable_snapshot' }));
  process.exitCode = 2;
}
