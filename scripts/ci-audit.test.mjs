import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, delimiter } from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const cli = fileURLToPath(new URL('./ci-audit.mjs', import.meta.url));

function audit(report, status) {
  const temp = mkdtempSync(join(tmpdir(), 'ci-audit-fixture-'));
  try {
    writeFileSync(join(temp, 'npm'), '#!/usr/bin/env node\nprocess.stdout.write(process.env.TEST_AUDIT_OUTPUT);\nprocess.exit(+process.env.TEST_AUDIT_STATUS);\n', { mode: 0o700 });
    return spawnSync(process.execPath, [cli], {
      encoding: 'utf8',
      env: { ...process.env, PATH: temp + delimiter + process.env.PATH,
        TEST_AUDIT_OUTPUT: JSON.stringify(report), TEST_AUDIT_STATUS: String(status) },
    });
  } finally { rmSync(temp, { recursive: true, force: true }); }
}

function report(vulnerabilities = {}) {
  const counts = { info: 0, low: 0, moderate: 0, high: 0, critical: 0, total: 0 };
  for (const entry of Object.values(vulnerabilities)) {
    counts[entry.severity]++;
    counts.total++;
  }
  return { auditReportVersion: 2, vulnerabilities, metadata: { vulnerabilities: counts } };
}

test('dependency audit accepts a complete clean response', () => {
  assert.equal(audit(report(), 0).status, 0);
});

test('dependency audit refuses unavailable or internally inconsistent results', () => {
  for (const [result, exit] of [
    [{ error: { code: 'E503' } }, 1],
    [{ vulnerabilities: {} }, 0],
    [report(), 1],
    [{ ...report(), metadata: { vulnerabilities: { total: 1 } } }, 0],
    [report({ dep: { severity: 'high', via: ['missing'] } }), 1],
  ]) {
    const run = audit(result, exit);
    assert.equal(run.status, 1, JSON.stringify(result));
    assert.match(run.stderr, /audit result unavailable/i);
  }
});

test('valid audit with a high advisory remains blocked', () => {
  const run = audit(report({ dep: { severity: 'high', via: [{ severity: 'high', url: 'https://example.test/advisory' }] } }), 1);
  assert.equal(run.status, 1);
  assert.match(run.stderr, /High\/critical production advisories: dep/);
});
