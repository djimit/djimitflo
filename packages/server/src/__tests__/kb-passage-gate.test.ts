import { afterEach, beforeEach, expect, it } from 'vitest';
import Database from 'better-sqlite3';
import { schema } from '../database/schema';
import { runMigrations } from '../database/migrate';
import { gatePassages } from '../services/kb-corpus';
import type { TypeSafeClient } from '../services/typesafe-client';

let db: Database.Database; const env = { ...process.env };
const pages = [{ path: 'a.md', title: 'A', body: 'relevant' }, { path: 'b.md', title: 'B', body: 'unrelated' }];
let calls = 0;
const client = { systemOne: async () => { calls += 1; return { model: 'jev-1.13.0', answers: { p0: { type: 'noul', noul: 0.8 }, p1: { type: 'noul', noul: 0.1 } } }; } } as unknown as TypeSafeClient;
const failing = { systemOne: async () => { throw new Error('TYPESAFE_FAILED: HTTP 529'); } } as unknown as TypeSafeClient;
beforeEach(() => { db = new Database(':memory:'); db.exec(schema); runMigrations(db); calls = 0; process.env.TYPESAFE_API_KEY = 'test'; });
afterEach(() => { db.close(); process.env = { ...env }; });
const gate = (c = client) => gatePassages(db, { type: 'specialist_panel', id: 'p' }, 'proposal text', pages, c).then((s) => [...s].sort());

it('off: keeps every page and asks nothing', async () => {
  expect(await gate()).toEqual(['a.md', 'b.md']); expect(calls).toBe(0);
});
it('shadow: records one verdict for all pages and keeps them', async () => {
  process.env.TYPESAFE_KB_PASSAGE_RELEVANCE_MODE = 'shadow';
  expect(await gate()).toEqual(['a.md', 'b.md']); expect(calls).toBe(1);
  expect(db.prepare("SELECT decision, reason FROM judgments WHERE judgment = 'kb_passage_relevance'").get()).toEqual({ decision: 'yes', reason: 'a.md@0.80 b.md@0.10' });
});
it('enforce: drops pages jev reads as not helpful', async () => {
  process.env.TYPESAFE_KB_PASSAGE_RELEVANCE_MODE = 'enforce';
  expect(await gate()).toEqual(['a.md']);
  expect(db.prepare("SELECT json_type(provenance_json, '$.kb_candidates') AS captured FROM judgments WHERE judgment='kb_passage_relevance'").get()).toEqual({ captured: null });
});
it('enforce fails open when jev is unavailable', async () => {
  process.env.TYPESAFE_KB_PASSAGE_RELEVANCE_MODE = 'enforce';
  expect(await gate(failing)).toEqual(['a.md', 'b.md']);
});

it('links the full candidate ranking to the exact judgment when every page is dropped', async () => {
  process.env.TYPESAFE_KB_PASSAGE_RELEVANCE_MODE = 'enforce';
  process.env.KB_CANDIDATE_EVIDENCE_MODE = 'shadow';
  const ranked = pages.map((p, i) => ({ ...p, cosine: 0.91234 - i / 10 }));
  const reject = { systemOne: async () => ({ model: 'test', answers: {
    p0: { type: 'noul', noul: 0.01 }, p1: { type: 'noul', noul: 0.02 },
  } }) } as unknown as TypeSafeClient;
  expect(await gatePassages(db, { type: 'committee', id: 'same' }, 'private question', ranked, reject)).toEqual(new Set());
  const row = db.prepare("SELECT provenance_json FROM judgments WHERE judgment='kb_passage_relevance'").get() as { provenance_json: string };
  const evidence = JSON.parse(row.provenance_json).kb_candidates;
  expect(evidence.map((c: { cosine: number }) => c.cosine)).toEqual(ranked.map(p => p.cosine));
  expect(evidence[0]).toEqual({ path: 'a.md', cosine: ranked[0].cosine, body_sha256: expect.stringMatching(/^[0-9a-f]{64}$/) });
});
