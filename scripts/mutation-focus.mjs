// Offline only. The grounded mutation-gain check remains the acceptance oracle.
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import { isDeepStrictEqual } from 'node:util';
import { pathToFileURL } from 'node:url';

const hash = text => createHash('sha256').update(text).digest('hex');
const statuses = new Set(['Survived', 'NoCoverage', 'Killed', 'Timeout', 'Ignored', 'RuntimeError', 'CompileError']);

function mutationIndex(file, source) {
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
  return index;
}

export function focus(file, source, before, after) {
  const index = mutationIndex(file, source);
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

// Four reports, identical service and mutation population. Changing only the
// target test lets us distinguish pre-existing coverage from incremental kills.
export function portfolio(file, source, base, candidate, wideBase, wideCandidate) {
  const target = file.replace('/services/', '/__tests__/').replace(/\.ts$/, '.test.ts');
  const reports = [base, candidate, wideBase, wideCandidate];
  if (!base?.framework?.version || reports.some(r => r?.framework?.name !== 'StrykerJS'
    || r.framework.version !== base.framework.version || r.schemaVersion !== '1.0'
    || r.config?.testRunner !== 'vitest' || r.config.coverageAnalysis !== 'perTest' || r.config.incremental !== false
    || !isDeepStrictEqual(r.config.vitest, base.config.vitest) || !isDeepStrictEqual(r.config.mutator, base.config.mutator))) {
    throw Error('incompatible measurement settings');
  }
  const tests = reports.map(r => r?.testFiles ?? {});
  const siblings = Object.keys(tests[2]).filter(name => name !== target);
  if (!siblings.length || tests.some((t, i) => Object.keys(t).length !== (i < 2 ? 1 : siblings.length + 1)
      || typeof t[target]?.source !== 'string' || t[target].source !== tests[i % 2][target]?.source)
    || tests[0][target].source === tests[1][target].source
    || siblings.some(name => typeof tests[2][name]?.source !== 'string' || tests[2][name].source !== tests[3][name]?.source)) {
    throw Error('test suite mismatch');
  }

  const maps = reports.map(mutationIndex(file, source));
  if (maps.some(map => map.size !== maps[0].size)) throw Error('population mismatch');
  let valid = 0, standaloneKills = 0, alreadyDetected = 0, additionalKills = 0, lostKills = 0;
  let before = 0, after = 0;
  for (const key of maps[0].keys()) {
    const states = maps.map(map => map.get(key)?.status);
    if (states.every(s => s === 'Ignored')) continue;
    if (states.includes(undefined) || states.includes('Ignored')) throw Error('population mismatch');
    if (states.some(s => !['Survived', 'NoCoverage', 'Killed'].includes(s))) throw Error('incomplete evidence');
    const [old, edited, broad, combined] = states.map(s => s === 'Killed');
    valid++;
    if (!old && edited) {
      standaloneKills++;
      if (broad) alreadyDetected++;
    }
    if (!broad && combined) additionalKills++;
    if (broad && !combined) lostKills++;
    if (broad) before++;
    if (combined) after++;
  }
  if (!valid) throw Error('incomplete evidence');
  const suiteHash = t => hash(JSON.stringify(Object.keys(t).sort().map(name => [name, hash(t[name].source)])));
  return { file, sourceHash: hash(source), suiteHashes: tests.map(suiteHash), siblingCount: siblings.length,
    valid, standaloneKills, alreadyDetected,
    additionalKills, lostKills, before, after };
}

function read(file) {
  const stat = fs.lstatSync(file);
  if (!stat.isFile() || stat.size > 16 * 1024 * 1024) throw Error('expected regular file up to 16 MiB');
  return fs.readFileSync(file, 'utf8');
}
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [file, ...inputs] = process.argv.slice(2);
  if (![1, 2, 4].includes(inputs.length) || !/^packages\/server\/src\/services\/[\w-]+\.ts$/.test(file))
    throw Error('usage: node scripts/mutation-focus.mjs packages/server/src/services/NAME.ts BEFORE.json [AFTER.json [WIDE_BEFORE.json WIDE_AFTER.json]]');
  const analyze = inputs.length === 4 ? portfolio : focus;
  console.log(JSON.stringify(analyze(file, read(file), ...inputs.map(input => JSON.parse(read(input))))));
}
