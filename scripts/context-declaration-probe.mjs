// Offline development baseline over a named commit; no working-tree file dereferences.
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { performance } from 'node:perf_hooks';
import ts from 'typescript';

const [sha, symbol, ...flags] = process.argv.slice(2);
const includeEscaped = flags.length === 1 && flags[0] === '--include-escaped';
if ((flags.length && !includeEscaped) || !/^[0-9a-f]{40}$/.test(sha ?? '') || !/^[A-Za-z_][A-Za-z_0-9]{0,127}$/.test(symbol ?? '')) {
  throw new Error('usage: node scripts/context-declaration-probe.mjs FULL_COMMIT_SHA SYMBOL [--include-escaped]');
}
const start = performance.now();
const git = (...args) => execFileSync('git', ['--no-replace-objects', ...args], { env: { ...process.env, GIT_NO_LAZY_FETCH: '1' }, timeout: Math.max(1, Math.ceil(5000 - (performance.now() - start))), maxBuffer: 1024 * 1024, encoding: 'utf8' });
const scope = 'packages/server/src/services/*.ts';
const evidence = [];
const omissions = [];
let scanned = 0;
let candidates = null;
try {
  if (git('cat-file', '-t', sha).trim() !== 'commit') throw new Error('expected a commit');
  function matchingPaths(...patterns) {
    try {
      return git('grep', '--no-textconv', '-Ilz', ...patterns, sha, '--', scope).split('\0').filter(Boolean);
    } catch (error) {
      if (error.status !== 1) throw error;
      return [];
    }
  }
  const literal = matchingPaths('-w', '-F', symbol);
  const paths = [...literal];
  if (includeEscaped) {
    // An escaped identifier must encode at least one of the requested ASCII code points.
    // Include both JS spellings. TypeScript verifies the decoded declaration name.
    const codes = [...new Set(symbol)].map(c => c.codePointAt(0).toString(16)).join('|');
    const encoded = String.raw`\\u(00(${codes})|\{0*(${codes})\})`;
    const seen = new Set(literal);
    for (const spec of matchingPaths('-i', '-E', encoded)) {
      if (!seen.has(spec)) paths.push(spec);
    }
  }
  candidates = paths.length;
  if (paths.length > 40) omissions.push('file budget');
  for (const spec of paths.slice(0, 40)) {
    if (performance.now() - start > 5000) { omissions.push('time budget'); break; }
    if (Number(git('cat-file', '-s', spec)) > 262144) { omissions.push('file size limit'); continue; }
    const path = spec.slice(sha.length + 1);
    const source = ts.createSourceFile(path, git('cat-file', 'blob', spec), ts.ScriptTarget.Latest, true);
    if (source.parseDiagnostics.length) { omissions.push('parse error'); continue; }
    scanned++;
    for (const node of source.statements) {
      if (!ts.isFunctionDeclaration(node) || node.name?.text !== symbol ||
          !node.modifiers?.some(m => m.kind === ts.SyntaxKind.ExportKeyword)) continue;
      const line = source.getLineAndCharacterOfPosition(node.name.getStart(source)).line + 1;
      evidence.push({ path, line, blob: git('rev-parse', spec).trim(),
        line_sha256: createHash('sha256').update(source.text.split(/\r?\n/)[line - 1]).digest('hex') });
    }
  }
} catch {
  omissions.push('snapshot search failed');
}
console.log(JSON.stringify({ sha, symbol, scope, parser: ts.version, candidates, scanned, evidence,
  prefilter: includeEscaped ? 'literal identifier or Unicode escape' : 'git grep -I -w literal identifier', status: omissions.length ? 'PARTIAL' : 'COMPLETE_FOR_LEXICAL_CANDIDATES', omissions: [...new Set(omissions)],
  elapsed_ms: Math.round(performance.now() - start) }));
if (omissions.length) process.exitCode = 1;
