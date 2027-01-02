import { observeSearch } from './commons-agenda-observation';
import { execFileSync } from 'child_process';
import { existsSync, readdirSync, readFileSync, statSync } from 'fs';
import { randomUUID } from 'crypto';
import { resolve, sep } from 'path';
import type { Database } from 'better-sqlite3';
import { judgmentMode } from './judgment-service';
import { SelfImprovementService } from './self-improvement-service';

/**
 * G10: Agent Commons as a grounding guild. Prod 2026-09-24: 237 proposals waited in needs_grounding for a target file and a
 * test, while the Commons residents (kimi/glm) spent ~100 threads a day on self-chosen topics and ended every answer with
 * "I cannot verify current functionality" — they never saw code. Here a parked proposal becomes the topic, with candidate
 * files from a code search as evidence, and the answer's TARGET/TEST lines are checked in code.
 *   COMMONS_AGENDA_GROUNDING=true  → parked proposals become Commons topics (talk only)
 *   COMMONS_GROUNDING_APPLY=true   → a valid grounding becomes a grounded refinement for the specialist panel (operator decision)
 */
export const commonsGroundingAgendaEnabled = (): boolean => process.env.COMMONS_AGENDA_GROUNDING === 'true';
export const commonsGroundingApplyEnabled = (): boolean => process.env.COMMONS_GROUNDING_APPLY === 'true';

export function repoRoot(env: NodeJS.ProcessEnv = process.env): string {
  return env.LOOP_DAEMON_REPOSITORY_PATH || env.LOOP_REPOSITORY_PATH || env.TEST_GAP_REPO_PATH || process.cwd();
}

const STOP = new Set(['about', 'after', 'agent', 'agents', 'before', 'being', 'change', 'could', 'djimitflo', 'every', 'evidence', 'first', 'improve', 'improvement', 'means', 'other', 'peer', 'proposal', 'should', 'system', 'their', 'there', 'these', 'thing', 'through', 'unverified', 'where', 'which', 'while', 'would']);
// Never ground into these: the same boundary as the evolve-loop design (no security/auth/deploy changes by the loop).
const MAX_TARGET_LINES = 800;
export const SENSITIVE = /(^|\/)(auth|secrets?|deploy|\.env|\.github)(\/|\.|$)|middleware\/auth|spawn-token/i;

/** Distinctive words of a proposal: identifiers first (camelCase, kebab, snake), then long words. */
export function keywords(text: string, max = 6): string[] {
  const words = [...new Set((text.match(/[A-Za-z][A-Za-z0-9_-]{4,}/g) ?? []).map((w) => w.replace(/[-_]+$/, '')))]
    .filter((w) => !STOP.has(w.toLowerCase()));
  const score = (w: string) => (/[a-z][A-Z]|[-_]/.test(w) ? 100 : 0) + w.length;
  return words.sort((a, b) => score(b) - score(a)).slice(0, max);
}

type SearchMode = 'best-effort' | 'strict' | { incomplete: boolean };

/** Source files that match the most distinct keywords (git grep on tracked files; tests and sensitive paths excluded). */
export function candidateFiles(text: string, root: string, max = 5, mode: SearchMode = 'best-effort'): string[] {
  const hits = new Map<string, number>();
  for (const kw of keywords(text)) {
    let out: string;
    try {
      // Keep private replay terms out of process arguments.
      const pattern = mode === 'strict' ? ['-f', '-'] : ['-e', kw];
      out = execFileSync('git', ['-C', root, 'grep', '-l', '-i', '-F', ...pattern, '--', ':(glob)packages/*/src/**'],
        { encoding: 'utf8', input: mode === 'strict' ? kw + '\n' : undefined, stdio: ['pipe', 'pipe', 'ignore'], timeout: 5_000 });
    } catch (error) {
      if ((error as { status?: number }).status !== 1) {
        if (mode === 'strict') throw new Error('incomplete code search', { cause: error });
        if (typeof mode === 'object') mode.incomplete = true;
      }
      continue;
    }
    for (const f of out.split('\n').filter(Boolean)) if (!f.includes('__tests__') && !SENSITIVE.test(f)) hits.set(f, (hits.get(f) ?? 0) + 1);
  }
  // A file validateGrounding would reject as too broad is no candidate (prod 2026-09-25: 5 threads in a row picked loop-service.ts).
  for (const f of hits.keys()) {
    try { if (readFileSync(resolve(root, f), 'utf8').split('\n').length > MAX_TARGET_LINES) hits.delete(f); } catch {
      if (mode === 'strict') throw new Error('incomplete source read');
      if (typeof mode === 'object') mode.incomplete = true;
      hits.delete(f);
    }
  }
  return [...hits.entries()].sort((a, b) => b[1] - a[1] || a[0].length - b[0].length).slice(0, max).map(([f]) => f);
}

/**
 * K3: OpenWiki pages (generated, sourced) that cite any of the files. Each page's front matter lists its sources as
 * `resource: repo://<path>`; a page that cites a candidate file is the fastest way for a resident to understand it.
 */
export function wikiPagesFor(files: string[], root: string, max = 3): string[] {
  const dir = resolve(root, 'openwiki');
  if (!files.length || !existsSync(dir)) return [];
  const want = new Set(files);
  const pages: string[] = [];
  const walk = (d: string) => {
    for (const e of readdirSync(d, { withFileTypes: true })) {
      if (e.name.startsWith('.')) continue;
      const full = resolve(d, e.name);
      if (e.isDirectory()) walk(full);
      else if (e.name.endsWith('.md')) {
        const head = readFileSync(full, 'utf8').split('\n---', 2)[0];
        if ([...head.matchAll(/resource:\s*repo:\/\/(\S+)/g)].some((m) => want.has(m[1]))) pages.push(full.slice(resolve(root).length + 1));
      }
    }
  };
  try { walk(dir); } catch { return []; }
  return pages.sort().slice(0, max);
}

/**
 * A proposal from a signal thread (evidence ref `signal:<signature>`, commons-signal-bridge.ts) is about a kind of record,
 * and the file that writes that record is the first place to look. Prod 2026-11-30: the first signal proposal ("maker
 * leases fail at maker (unknown)") was offered shipped-code-scan.ts and segml-psychometry-bridge.ts — keyword hits on
 * "content-hash" and "instrumentation" — and the resident duly picked the scanner. Only sources with one focused,
 * non-protected writer are listed; the others keep the keyword search.
 */
const SIGNAL_SOURCE_FILES: Record<string, string> = {
  trace: 'packages/server/src/services/lease-failure.ts',
  memory: 'packages/server/src/services/memory-candidate-service.ts',
  project_room: 'packages/server/src/services/project-room.ts',
  // an unanswered question is expired in agent-communication-service.ts, too broad to be a target; why the addressee did
  // not answer (never connected, lapsed, no runtime) is this read model. Prod 2026-12-01: the proposal from "Commons
  // questions to opencode-macbook expire unanswered" got no candidate at all and was skipped by every round.
  commons: 'packages/server/src/services/agent-connection-state.ts',
};
export function signalSeedFile(db: Database, evidenceRefsJson: string | null | undefined, root: string, probe?: { incomplete: boolean }): string | null {
  let refs: unknown;
  try { refs = JSON.parse(evidenceRefsJson || '[]'); } catch { if (probe) probe.incomplete = true; return null; }
  const signature = (Array.isArray(refs) ? refs : []).map((r) => /^signal:([0-9a-f]{8,64})$/.exec(String(r))?.[1]).find(Boolean);
  if (!signature) return null;
  let source: string | null;
  try {
    source = (db.prepare("SELECT json_extract(answers_json, '$.source') AS source FROM judgments WHERE judgment = 'commons_signal' AND subject_id = ? AND mode = 'on' ORDER BY created_at DESC LIMIT 1")
      .get(signature) as { source: string | null } | undefined)?.source ?? null;
  } catch { if (probe) probe.incomplete = true; return null; }
  return seedForSource(source,root,probe);
}

export function seedForSource(source: string | null, root: string, probe?: { incomplete: boolean }): string | null {
  const file = source && Object.hasOwn(SIGNAL_SOURCE_FILES, source) ? SIGNAL_SOURCE_FILES[source] : undefined;
  // the same limits as any candidate: it exists, is not sensitive and is focused enough to be a valid target
  try { return file && !SENSITIVE.test(file) && readFileSync(resolve(root, file), 'utf8').split('\n').length <= MAX_TARGET_LINES ? file : null; } catch { if (probe) probe.incomplete = true; return null; }
}

export function groundingFiles(text: string, root: string, seed: string | null, mode: SearchMode = 'best-effort'): string[] {
  const found = candidateFiles(text, root, 5, mode);
  return seed ? [seed, ...found.filter((f) => f !== seed)].slice(0, 5) : found;
}

export interface GroundingTopic { topic: string; topicRef: string; evidence: string[]; contexts: [string, string] }

/** Newest parked proposal not discussed yet that the code search can place; only enforced triage may exclude a topic (ADR 0002). */
export function pickGroundingTopic(db: Database, root = repoRoot()): GroundingTopic | null {
  const discussed = `('proposal:' || s.id) NOT IN (SELECT json_extract(payload_json, '$.params.topic_ref') FROM agent_messages
    WHERE json_extract(payload_json, '$.action') = 'social.question' AND json_type(payload_json, '$.params.topic_ref') = 'text')`;
  const triage = judgmentMode('reflection_triage') === 'enforce' ? `AND COALESCE((
          SELECT j.decision FROM judgments j
          WHERE j.judgment = 'reflection_triage' AND j.subject_type = 'self_improvement'
            AND j.subject_id = s.id AND j.mode = 'enforce'
          ORDER BY j.created_at DESC, j.id DESC LIMIT 1
        ), 'uncertain') <> 'no'` : '';
  let rows: Array<{ id: string; title: string; description: string; refs: string | null }>;
  try {
    rows = db.prepare(`SELECT s.id, s.title, s.description, s.evidence_refs_json AS refs FROM self_improvements s
      WHERE s.status = 'needs_grounding' AND s.refined_at IS NULL AND ${discussed}
        ${triage}
      ORDER BY s.created_at DESC LIMIT 10`).all() as typeof rows;
  } catch { return null; } // agent_messages/judgments missing on minimal schemas
  for (const p of rows) {
    const probe = process.env.COMMONS_CONTRIBUTION_REVIEW_MODE === 'shadow' ? { incomplete: false } : undefined;
    const start = probe ? performance.now() : 0;
    const seed = signalSeedFile(db, p.refs, root, probe);
    const files = groundingFiles(`${p.title} ${p.description}`, root, seed, probe);
    if (probe) {
      try {
        observeSearch(db, [root,p.id,p.title,p.description,p.refs,seed], files.length > 0, probe.incomplete, performance.now()-start);
      } catch { /* telemetry must never prevent a question */ }
    }
    if (!files.length) continue;
    const topicRef = `proposal:${p.id}`;
    const wiki = wikiPagesFor(files, root);
    const ask = `Ground the parked Djimitflo proposal "${p.title.slice(0, 120)}": ${p.description.replace(/\s+/g, ' ').slice(0, 300)}. `
      + `A code search found these candidate files: ${files.join(', ')}. `
      + (wiki.length ? `The project wiki explains them in: ${wiki.join(', ')}. ` : '')
      + `Pick the ONE file this change belongs in (a focused file of at most ${MAX_TARGET_LINES} lines) and ONE test that proves it works. `
      + 'The test may be an existing test file or a NEW file under packages/server/src/__tests__/ (for example packages/server/src/__tests__/<service>.test.ts). '
      + 'End every reply with two lines: "TARGET: <repo path>" and "TEST: <test file path>". If no file fits, write "TARGET: none".';
    return {
      topic: `Ground parked proposal: ${p.title.slice(0, 200)}`,
      topicRef,
      evidence: [topicRef, ...files.map((f) => `file:${f}`), ...wiki.map((w) => `wiki:${w}`)],
      contexts: [ask, `${ask} Challenge the peer's choice if a different candidate file fits better.`],
    };
  }
  return null;
}

/** The last TARGET:/TEST: lines of an answer. */
export function parseGrounding(text: string): { target?: string; test?: string } {
  // trailing punctuation is prose, not part of the path (prod 2026-09-25: "TARGET: none," was read as the file "none,")
  const all = (label: string) => [...text.matchAll(new RegExp(`${label}:\\s*\`?([^\\s\`"]+)`, 'gi'))].map((m) => m[1]?.replace(/[.,;:)\]'"]+$/, ''));
  const last = (label: string) => all(label).at(-1);
  // "Falsifiable test: constructing two records…" is prose, not the TEST line (prod 2026-11-30: read as the test file
  // "constructing"). The last match that looks like a path wins; without one the last match stands, as before.
  return { target: last('TARGET'), test: all('TEST').filter((t) => t?.includes('/')).at(-1) ?? last('TEST') };
}

const inside = (root: string, p: string) => { const base = resolve(root); const full = resolve(base, p); return full.startsWith(base + sep) ? full : null; };

/** Target must be an existing, non-sensitive source file; the test must exist or be a new test file under __tests__. */
export function validateGrounding(g: { target?: string; test?: string }, root: string): { valid: boolean; reason: string } {
  if (!g.target || g.target.toLowerCase() === 'none') return { valid: false, reason: 'no target' };
  const target = inside(root, g.target);
  if (!target || !existsSync(target) || !statSync(target).isFile()) return { valid: false, reason: `target not found: ${g.target}` };
  if (SENSITIVE.test(g.target)) return { valid: false, reason: `sensitive target: ${g.target}` };
  // A grab-bag core file is not a grounding. Prod 2026-09-25: 3 of the first 5 valid groundings named loop-service.ts
  // (2,517 lines), the loop's own core; a precise home for a small change is a focused file.
  const lines = readFileSync(target, 'utf8').split('\n').length;
  if (lines > MAX_TARGET_LINES) return { valid: false, reason: `target too broad (${lines} lines): ${g.target}` };
  if (!g.test) return { valid: false, reason: 'no test' };
  const test = inside(root, g.test);
  if (!test) return { valid: false, reason: `test outside repo: ${g.test}` };
  if (!existsSync(test) && !/__tests__\/[^/]+\.test\.tsx?$/.test(g.test)) return { valid: false, reason: `test not found and not a new __tests__ file: ${g.test}` };
  return { valid: true, reason: `target=${g.target} test=${g.test}` };
}

/**
 * Records a Commons grounding as a `commons_grounding` judgment (checked in code, not by a model) and, when
 * COMMONS_GROUNDING_APPLY is set, turns a valid one into a grounded refinement that goes to the specialist panel.
 * Returns the refinement id when one was created.
 */
export function recordCommonsGrounding(db: Database, parkedId: string, messageId: string, text: string, root = repoRoot()): { valid: boolean; refinementId: string | null } {
  const g = parseGrounding(text);
  const { valid, reason } = validateGrounding(g, root);
  const apply = valid && commonsGroundingApplyEnabled();
  let refinementId: string | null = null;
  if (apply) {
    refinementId = new SelfImprovementService(db).groundFromCommons(parkedId, { target: g.target!, acceptanceTest: g.test! }, `commons-grounding:${messageId}`)?.id ?? null;
  }
  db.prepare(`INSERT INTO judgments (id, judgment, subject_type, subject_id, state_hash, mode, decision, reason, answers_json, created_at)
    VALUES (?, 'commons_grounding', 'self_improvement', ?, ?, ?, ?, ?, ?, ?)`)
    .run(randomUUID(), parkedId, messageId, apply ? 'enforce' : 'shadow', valid ? 'yes' : 'no', reason, JSON.stringify({ ...g, message_id: messageId, refinement_id: refinementId }), new Date().toISOString());
  return { valid, refinementId };
}
