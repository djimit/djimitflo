import { mkdtempSync, mkdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it, vi } from 'vitest';
import { ContextInjectionService } from '../services/context-injection-service';
import { KnowledgeRuntimeService } from '../services/knowledge-runtime-service';

it('reads only regular concepts in the configured OKF tree', () => {
  const temp = mkdtempSync(join(tmpdir(), 'okf-boundary-'));
  const root = join(temp, 'okf');
  mkdirSync(root);
  writeFileSync(join(temp, 'outside.md'), 'unrelated fixture');
  writeFileSync(join(root, 'inside.md'), 'trusted fixture');
  symlinkSync(join(temp, 'outside.md'), join(root, 'alias.md'));
  const resolve = vi.spyOn(KnowledgeRuntimeService, 'resolveCanonicalOkfBase').mockReturnValue(root);
  try {
    const service = new ContextInjectionService() as unknown as { readOkfConcept(id: string): string | null };
    expect(service.readOkfConcept('inside')).toBe('trusted fixture');
    expect(service.readOkfConcept('../outside')).toBeNull();
    expect(service.readOkfConcept('alias')).toBeNull();
  } finally { resolve.mockRestore(); rmSync(temp, { recursive: true, force: true }); }
});
