import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import Database from 'better-sqlite3';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { ServiceRefactoringAnalyzer } from '../services/service-refactoring-analyzer';
import { schema } from '../database/schema';
import { runMigrations } from '../database/migrate';

let db: Database.Database;
let analyzer: ServiceRefactoringAnalyzer;
let tmpDir: string;
let fixtureAPath: string;
let fixtureBPath: string;

// Fixture A: triggers every threshold.
//   7 imports -> 16 dependency names (mix of plain, `type`, `as` and multi-name imports)
//   21 brace methods
//   1 nested-brace comment -> complexity = 2
//   padded to exactly 1001 lines.
function fixtureA(): string {
  const lines: string[] = [
    "import { a } from './m1';",
    "import { b } from './m2';",
    "import type { T } from './m3';",
    "import { c as d } from './m4';",
    "import { e } from './m5';",
    "import { f } from './m6';",
    "import { g, h } from './m7';",
  ];
  for (let i = 0; i < 21; i++) {
    lines.push(`  method${i}() {`);
    lines.push(`  }`);
  }
  lines.push('/* {{ */');
  while (lines.length < 1001) lines.push('// pad');
  return lines.slice(0, 1001).join('\n');
}

// Fixture B: sits exactly on every boundary -> zero proposals.
//   5 imports -> 15 dependency names
//   20 brace methods
//   padded to exactly 1000 lines.
function fixtureB(): string {
  const lines: string[] = [
    "import { a, b } from './m1';",
    "import { c, d } from './m2';",
    "import { e, f } from './m3';",
    "import { g, h } from './m4';",
    "import { i, j } from './m5';",
  ];
  for (let i = 0; i < 20; i++) {
    lines.push(`  method${i}() {`);
    lines.push(`  }`);
  }
  while (lines.length < 1000) lines.push('// pad');
  return lines.slice(0, 1000).join('\n');
}

beforeEach(() => {
  db = new Database(':memory:');
  db.pragma('foreign_keys = ON');
  db.exec(schema);
  runMigrations(db);
  analyzer = new ServiceRefactoringAnalyzer(db);
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'refactor-analyzer-'));
  fixtureAPath = path.join(tmpDir, 'fixtureA.ts');
  fixtureBPath = path.join(tmpDir, 'fixtureB.ts');
  fs.writeFileSync(fixtureAPath, fixtureA());
  fs.writeFileSync(fixtureBPath, fixtureB());
});

afterEach(() => {
  db?.close();
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

describe('G103: Service Refactoring Analyzer', () => {
  it('returns empty array for a non-existent file', () => {
    expect(analyzer.analyzeService(path.join(tmpDir, 'nope.ts'))).toEqual([]);
  });

  it('produces no proposals when every metric sits exactly on the boundary', () => {
    // 1000 LOC, 20 methods, 15 deps -> all thresholds are strict `>`, so nothing fires.
    const proposals = analyzer.analyzeService(fixtureBPath);
    expect(proposals).toEqual([]);
    expect(analyzer.getProposals()).toEqual([]);
  });

  it('produces exactly three proposals just above every boundary', () => {
    const proposals = analyzer.analyzeService(fixtureAPath);
    expect(proposals).toHaveLength(3);
    const types = proposals.map(p => p.proposalType).sort();
    expect(types).toEqual(['extract_module', 'simplify', 'split']);
  });

  it('records the exact currentState metrics', () => {
    const byType = new Map(analyzer.analyzeService(fixtureAPath).map(p => [p.proposalType, p]));
    const split = byType.get('split')!;
    expect(split.currentState).toEqual({ loc: 1001, methods: 21, dependencies: 16, complexity: 2 });
  });

  it('builds the split proposal with high risk and 40% loc reduction', () => {
    const split = analyzer.analyzeService(fixtureAPath).find(p => p.proposalType === 'split')!;
    expect(split.risk).toBe('high');
    expect(split.status).toBe('proposed');
    expect(split.expectedImpact).toEqual({
      locReduction: 400,
      complexityReduction: 30,
      testabilityImprovement: 40,
    });
    expect(split.description).toBe(
      'Service has 1001 LOC (21 methods) — consider splitting into domain-specific modules',
    );
    expect(split.proposedChanges).toEqual([
      'Extract planning logic into separate service',
      'Extract execution logic into separate service',
      'Extract governance logic into separate service',
    ]);
    expect(split.id).toBe('refactor-fixtureA.ts-split');
    expect(split.targetService).toBe(path.relative(process.cwd(), fixtureAPath));
  });

  it('builds the extract_module proposal with medium risk and 20% loc reduction', () => {
    const extract = analyzer.analyzeService(fixtureAPath).find(p => p.proposalType === 'extract_module')!;
    expect(extract.risk).toBe('medium');
    expect(extract.expectedImpact).toEqual({
      locReduction: 200,
      complexityReduction: 20,
      testabilityImprovement: 30,
    });
    expect(extract.description).toBe(
      'Service has 21 methods — extract cohesive groups into helper modules',
    );
    expect(extract.proposedChanges).toHaveLength(3);
    expect(extract.id).toBe('refactor-fixtureA.ts-extract_module');
  });

  it('builds the simplify proposal with medium risk and zero loc reduction', () => {
    const simplify = analyzer.analyzeService(fixtureAPath).find(p => p.proposalType === 'simplify')!;
    expect(simplify.risk).toBe('medium');
    expect(simplify.expectedImpact).toEqual({
      locReduction: 0,
      complexityReduction: 15,
      testabilityImprovement: 25,
    });
    expect(simplify.description).toBe(
      'Service has 16 import dependencies — consider dependency injection or facade pattern',
    );
    expect(simplify.proposedChanges).toEqual([
      'Introduce dependency injection container',
      'Create facade for external services',
      'Lazy-load heavy dependencies',
    ]);
    expect(simplify.id).toBe('refactor-fixtureA.ts-simplify');
  });

  it('persists every proposal and re-analyzing replaces rows instead of duplicating', () => {
    analyzer.analyzeService(fixtureAPath);
    expect(analyzer.getProposals()).toHaveLength(3);
    expect(analyzer.getProposals('proposed')).toHaveLength(3);
    expect(analyzer.getProposals('approved')).toEqual([]);
    expect(analyzer.getProposals('rejected')).toEqual([]);

    analyzer.analyzeService(fixtureAPath);
    expect(analyzer.getProposals()).toHaveLength(3);
  });

  it('updates a proposal status and reflects it in filtered queries', () => {
    analyzer.analyzeService(fixtureAPath);
    const splitId = 'refactor-fixtureA.ts-split';
    analyzer.updateProposalStatus(splitId, 'approved');
    const approved = analyzer.getProposals('approved');
    expect(approved).toHaveLength(1);
    expect(approved[0].id).toBe(splitId);
    expect(approved[0].status).toBe('approved');
    expect(analyzer.getProposals('proposed')).toHaveLength(2);
  });

  it('rejects an unknown status update gracefully', () => {
    analyzer.analyzeService(fixtureAPath);
    analyzer.updateProposalStatus('does-not-exist', 'rejected');
    expect(analyzer.getProposals('rejected')).toEqual([]);
    expect(analyzer.getProposals()).toHaveLength(3);
  });

  it('analyzes all services in the repository services directory', () => {
    const proposals = analyzer.analyzeAllServices();
    expect(Array.isArray(proposals)).toBe(true);
    expect(proposals.length).toBeGreaterThan(0);
  });
});
