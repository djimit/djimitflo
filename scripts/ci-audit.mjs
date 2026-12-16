import { spawnSync } from 'node:child_process';

const allowedAdvisories = new Set([
  // Dashboard is a client-rendered SPA and does not use React Router RSC actions.
  'https://github.com/advisories/GHSA-qwww-vcr4-c8h2',
  // Transitive deps — no upstream fix available yet.
  'https://github.com/advisories/GHSA-7p8r-x3mc-p8w7', // fast-uri
  'https://github.com/advisories/GHSA-mwp4-54f8-5fhr', // ip-address
  'https://github.com/advisories/GHSA-2v37-7h3g-55p8', // nanoid
  // picomatch <=4.0.7 extglob ReDoS (2026-11-17, operator-approved): no patched release yet (latest 4.0.7);
  // reached only via build/test tooling (vite, vitest) globbing repo paths, never user input. Drop once 4.0.8+ lands.
  'https://github.com/advisories/GHSA-fc5q-39xc-vjpf',
]);
const audit = spawnSync('npm', ['audit', '--omit=dev', '--json'], {
  encoding: 'utf8', timeout: 120_000, maxBuffer: 8 * 1024 * 1024,
});
const severity = { info: 0, low: 1, moderate: 2, high: 3, critical: 4 };
const isRecord = value => Boolean(value && typeof value === 'object' && !Array.isArray(value));

function readReport() {
  if (audit.error || audit.signal || ![0, 1].includes(audit.status)) throw new Error('npm audit did not complete');
  const report = JSON.parse(audit.stdout);
  if (!isRecord(report) || 'error' in report || report.auditReportVersion !== 2 ||
      !isRecord(report.vulnerabilities) || !isRecord(report.metadata?.vulnerabilities)) {
    throw new Error('invalid npm audit report');
  }

  const counts = { info: 0, low: 0, moderate: 0, high: 0, critical: 0, total: 0 };
  for (const entry of Object.values(report.vulnerabilities)) {
    if (!isRecord(entry) || !Object.hasOwn(severity, entry.severity) || !Array.isArray(entry.via) || !entry.via.length) {
      throw new Error('invalid npm audit finding');
    }
    counts[entry.severity]++;
    counts.total++;
    for (const via of entry.via) {
      if (typeof via === 'string') {
        if (!Object.hasOwn(report.vulnerabilities, via)) throw new Error('missing npm audit advisory reference');
      } else if (!isRecord(via) || typeof via.url !== 'string' || !via.url ||
                 !Object.hasOwn(severity, via.severity)) {
        throw new Error('invalid npm audit advisory');
      }
    }
  }
  if (Object.entries(counts).some(([level, count]) => report.metadata.vulnerabilities[level] !== count) ||
      (audit.status === 1 && counts.total === 0)) {
    throw new Error('inconsistent npm audit report');
  }
  const grounded = new Set();
  for (const [name, entry] of Object.entries(report.vulnerabilities)) {
    if (entry.via.some(via => typeof via !== 'string')) grounded.add(name);
  }
  for (let previous = -1; previous !== grounded.size;) {
    previous = grounded.size;
    for (const [name, entry] of Object.entries(report.vulnerabilities)) {
      if (entry.via.some(via => typeof via === 'string' && grounded.has(via))) grounded.add(name);
    }
  }
  if (grounded.size !== counts.total) throw new Error('npm audit findings without advisory evidence');
  return report.vulnerabilities;
}

try {
  const vulnerabilities = readReport();
  const exceptionsCurrent = Date.now() < Date.parse('2027-01-01T00:00:00Z');
  // Every advisory must have a concrete origin in this report. Walking the direct
  // entries covers transitive findings too, without treating graph cycles as clean.
  const failed = Object.entries(vulnerabilities).filter(([, entry]) => entry.via.some(via =>
    typeof via !== 'string' && severity[via.severity] >= severity.high &&
    !(exceptionsCurrent && allowedAdvisories.has(via.url)),
  )).map(([name]) => name);
  if (failed.length) {
    console.error(`High/critical production advisories: ${failed.join(', ')}`);
    process.exitCode = 1;
  } else {
    console.log('No unaccepted high/critical production advisories.');
  }
} catch (error) {
  console.error(`Dependency audit result unavailable: ${error instanceof SyntaxError ? 'invalid JSON' : error.message}`);
  process.exitCode = 1;
}
