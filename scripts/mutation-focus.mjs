// Offline only. The grounded mutation-gain check remains the acceptance oracle.
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import { pathToFileURL } from 'node:url';

const hash = text => createHash('sha256').update(text).digest('hex');
const statuses = new Set(['Survived', 'NoCoverage', 'Killed', 'Timeout', 'Ignored', 'RuntimeError', 'CompileError']);

export function focus(file, source, before, after) {
  const lines = source.split('\n');
  const valid = p => Number.isSafeInteger(p?.line) && Number.isSafeInteger(p.column)
    && p.line > 0 && p.line <= lines.length && p.column > 0 && p.column <= lines[p.line - 1].length + 1;
  function index(report) {
    const data = report?.files?.[file];
    if (!data || Object.keys(report.files).length !== 1 || data.source !== source) throw Error('source mismatch');
    if (!Array.isArray(data.mutants) || !data.mutants.length) throw Error('missing mutants');
    const map = new Map();
    for (const m of data.mutants) {
      const { start, end } = m.location ?? {};
      if (!valid(start) || !valid(end) || start.line > end.line || (start.line === end.line && start.column > end.column)
        || typeof m.replacement !== 'string' || typeof m.mutatorName !== 'string'
        || !/^[A-Za-z]{1,64}$/.test(m.mutatorName) || !statuses.has(m.status)) throw Error('invalid mutation');
      const key = hash(JSON.stringify([start.line, start.column, end.line, end.column, m.mutatorName, m.replacement]));
      if (map.has(key)) throw Error('duplicate mutation');
      map.set(key, m);
    }
    return map;
  }
  const base = index(before);
  const current = after === undefined ? base : index(after);
  if (base.size !== current.size) throw Error('population mismatch');
  const counts = {};
  const queue = [];
  let gained = 0, lost = 0;
  for (const [key, m] of current) {
    const previous = base.get(key);
    if (!previous || (previous.status === 'Ignored') !== (m.status === 'Ignored')) throw Error('population mismatch');
    counts[m.status] = (counts[m.status] ?? 0) + 1;
    if (previous.status === 'Killed' && m.status !== 'Killed') lost++;
    if (['Survived', 'NoCoverage'].includes(previous.status) && m.status === 'Killed') gained++;
    if (!['Survived', 'NoCoverage'].includes(m.status)) continue;
    const action = m.status === 'NoCoverage' ? 'cover_path'
      : m.mutatorName === 'EqualityOperator' ? 'check_boundary' : 'distinguish_behavior';
    const { line, column } = m.location.start;
    const review = current !== base && ['Survived', 'NoCoverage'].includes(previous.status);
    queue.push({ key, line, column, operator: m.mutatorName, action, review });
  }
  queue.sort((a, b) => Number(b.action === 'cover_path') - Number(a.action === 'cover_path')
    || a.line - b.line || a.column - b.column || a.key.localeCompare(b.key));
  return { file, sourceHash: hash(source), counts, timeouts: counts.Timeout ?? 0,
    newKills: current === base ? null : gained, lostKills: current === base ? null : lost,
    queue: queue.slice(0, 8), omitted: Math.max(0, queue.length - 8) };
}

function read(file) {
  const stat = fs.lstatSync(file);
  if (!stat.isFile() || stat.size > 16 * 1024 * 1024) throw Error('expected regular file up to 16 MiB');
  return fs.readFileSync(file, 'utf8');
}
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [file, before, after] = process.argv.slice(2);
  if (![4, 5].includes(process.argv.length) || !/^packages\/server\/src\/services\/[\w-]+\.ts$/.test(file))
    throw Error('usage: node scripts/mutation-focus.mjs packages/server/src/services/NAME.ts BEFORE.json [AFTER.json]');
  console.log(JSON.stringify(focus(file, read(file), JSON.parse(read(before)),
    after === undefined ? undefined : JSON.parse(read(after)))));
}
