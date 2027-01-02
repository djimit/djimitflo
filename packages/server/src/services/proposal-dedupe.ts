import { randomUUID } from 'crypto';
import type { Database } from 'better-sqlite3';
import { endpointBackoff } from './nvidia-backoff';
import { nvidiaFetch } from './content-safety';
import { recordLlmCall } from './model-selector';
import { dimsMatch } from './embedding-dims';

/**
 * Plan K2a: the same improvement idea keeps arriving in other words (the fingerprint only catches exact repeats), which
 * swells the parked stock. Each new proposal is embedded (NVIDIA nemotron-3-embed-1b, ~0.2 s, 2048 dims, measured
 * 2026-09-27) and compared with the last 30 days; a cosine >= PROPOSAL_DEDUPE_THRESHOLD (0.92) records a
 * 'proposal_near_duplicate' judgment. SHADOW ONLY: nothing is merged or archived. Fail-open.
 *   PROPOSAL_DEDUPE_MODE=shadow + NVIDIA_API_KEY (default off)
 */
export const proposalDedupeEnabled = (env: NodeJS.ProcessEnv = process.env): boolean => env.PROPOSAL_DEDUPE_MODE === 'shadow' && Boolean(env.NVIDIA_API_KEY);

const nvidiaModel = () => process.env.EMBEDDING_MODEL || 'nvidia/nemotron-3-embed-1b';

export function validVector(value: unknown): Float32Array | null {
  if (!Array.isArray(value) || !value.length || !value.every(Number.isFinite)) return null;
  const v = Float32Array.from(value);
  return v.every(Number.isFinite) && v.some(x => x !== 0) ? v : null;
}

/** `source` (re-20261105 C4): where the text came from (e.g. 'kb_page') for the egress shadow judgment on the ledger row. */
export async function embed(text: string, fetchFn: typeof fetch = fetch, inputType: 'passage' | 'query' = 'passage', source?: string): Promise<Float32Array | null> {
  const result = await nvidiaVector(text, fetchFn, inputType, source);
  return result === 'gone' ? null : result;
}

const queryPause = endpointBackoff('query', 410);
export async function nvidiaVector(text: string, fetchFn: typeof fetch, inputType: 'passage' | 'query', source?: string) {
  // UX-18: one ledger row per embedding call (consumer 'embeddings'); sizes only
  const t0 = Date.now(); const model = nvidiaModel();
  const pause = inputType === 'query' ? queryPause(fetchFn, model) : undefined;
  if (pause?.skip) return 'gone' as const;
  const ledger = (ok: boolean, status: string) => recordLlmCall({ consumer: 'embeddings', model, provider: 'nvidia', ok, latencyMs: Date.now() - t0, outChars: 0,
    tokensIn: Math.ceil(Math.min(text.length, 8_000) / 4), taskKind: inputType, status, dataSource: source });
  try {
    const res = await nvidiaFetch(`${(process.env.NVIDIA_BASE_URL || 'https://integrate.api.nvidia.com/v1').replace(/\/$/, '')}/embeddings`, {
      method: 'POST', signal: AbortSignal.timeout(60_000),
      headers: { Authorization: `Bearer ${process.env.NVIDIA_API_KEY}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ model, input: [text.slice(0, 8_000)], input_type: inputType, encoding_format: 'float' }),
    }, fetchFn);
    pause?.observe(res.status);
    if (!res.ok) { ledger(false, `HTTP ${res.status}`); return res.status === 410 ? 'gone' as const : null; }
    const v = ((await res.json()) as { data?: Array<{ embedding?: number[] }> }).data?.[0]?.embedding;
    const vector = validVector(v);
    ledger(Boolean(vector), vector ? 'ok' : 'invalid_vector');
    return vector;
  } catch (e) { ledger(false, (e instanceof Error ? e.message : String(e)).slice(0, 80)); return null; }
  finally { pause?.release(); }
}

// A retired NVIDIA endpoint must not silently change the vector space of KB readers/writers.
// Only proposal shadow comparisons can use the fleet's explicitly configured local model.
const gone = new WeakMap<typeof fetch, { key: string; until: number }>();
async function proposalVector(text: string, fetchFn: typeof fetch) {
  const model = nvidiaModel();
  const key = JSON.stringify([process.env.NVIDIA_BASE_URL, model]);
  const last = gone.get(fetchFn);
  const skip = last?.key === key && last.until > Date.now();
  const remote = skip ? 'gone' : await nvidiaVector(text, fetchFn, 'passage');
  if (remote !== 'gone') return { model, vector: remote };
  const { OLLAMA_URL: base, DJIMITFLO_EMBED_MODEL: local } = process.env;
  if (!base || local !== 'snowflake-arctic-embed:s') return { model, vector: null };
  if (!skip) gone.set(fetchFn, { key, until: Date.now() + 3600_000 });
  const started = Date.now();
  let vector: Float32Array | null = null;
  let status: string;
  try {
    const res = await fetchFn(`${base.replace(/\/$/, '')}/api/embed`, {
      method: 'POST', redirect: 'error', signal: AbortSignal.timeout(10_000),
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ model: local, input: text.slice(0, 8000) }),
    });
    status = `HTTP ${res.status}`;
    if (res.ok) {
      const row = (await res.json() as { embeddings?: unknown[] }).embeddings?.[0];
      if (Array.isArray(row) && row.length === 384) vector = validVector(row);
      status = vector ? 'ok' : 'invalid_vector';
    }
  } catch { status = 'request_failed'; }
  recordLlmCall({ consumer: 'embeddings', provider: 'ollama', model: local, taskKind: 'passage',
    ok: Boolean(vector), status, latencyMs: Date.now() - started, outChars: 0 });
  return { model: `ollama:${local}`, vector };
}

/** UX-21: additive embedding_dim (and embedding_model where the table had no model column). */
export function addDimColumn(db: Database, table: string, withModel = false): void {
  const cols = (db.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>).map((c) => c.name);
  if (!cols.includes('embedding_dim')) db.exec(`ALTER TABLE ${table} ADD COLUMN embedding_dim INTEGER`);
  if (withModel && !cols.includes('embedding_model')) db.exec(`ALTER TABLE ${table} ADD COLUMN embedding_model TEXT`);
}

export function cosine(a: Float32Array, b: Float32Array): number {
  if (a.length !== b.length) return 0;
  let dot = 0; let na = 0; let nb = 0;
  for (let i = 0; i < a.length; i++) { dot += a[i] * b[i]; na += a[i] * a[i]; nb += b[i] * b[i]; }
  return na && nb ? dot / Math.sqrt(na * nb) : 0;
}

export async function checkProposalDuplicate(db: Database, proposal: { id: string; title: string; description: string }, fetchFn: typeof fetch = fetch): Promise<{ id: string; score: number } | null> {
  if (!proposalDedupeEnabled()) return null;
  db.exec('CREATE TABLE IF NOT EXISTS proposal_embeddings (proposal_id TEXT PRIMARY KEY, model TEXT NOT NULL, vector BLOB NOT NULL, created_at TEXT NOT NULL)');
  addDimColumn(db, 'proposal_embeddings');
  const { vector: v, model } = await proposalVector(`${proposal.title}\n${proposal.description}`, fetchFn);
  if (!v) {
    // ACE-001 reads this to tell 'embedding_failed' from 'no_embedding' when a treated arm falls back to control
    try {
      db.prepare(`INSERT INTO judgments (id, judgment, subject_type, subject_id, state_hash, mode, decision, reason, created_at)
        VALUES (?, 'proposal_embedding', 'self_improvement', ?, 'embed', 'shadow', 'error', 'embedding call failed', ?)`).run(randomUUID(), proposal.id, new Date().toISOString());
    } catch { /* recording is best effort */ }
    return null;
  }
  const since = new Date(Date.now() - 30 * 86_400_000).toISOString();
  // a refinement / grounded child repeats its parent's text on purpose (prod 2026-09-27: commons grounding adds target +
  // test to an identical proposal → cosine 1.000); lineage is not duplication
  const refsOf = (id: string) => (db.prepare('SELECT evidence_refs_json AS r FROM self_improvements WHERE id = ?').get(id) as { r: string | null } | undefined)?.r ?? '';
  const mine = refsOf(proposal.id);
  // a requeued copy (D2) repeats its original verbatim too
  const related = (other: string) => mine.includes(`refinement-of:${other}`) || refsOf(other).includes(`refinement-of:${proposal.id}`)
    || mine.includes(`requeue-of:${other}`) || refsOf(other).includes(`requeue-of:${proposal.id}`);
  let best: { id: string; score: number } | null = null;
  for (const row of db.prepare('SELECT proposal_id, vector FROM proposal_embeddings WHERE created_at >= ? AND proposal_id != ? AND model = ?').all(since, proposal.id, model) as Array<{ proposal_id: string; vector: Buffer }>) {
    if (related(row.proposal_id)) continue;
    const other = new Float32Array(row.vector.buffer, row.vector.byteOffset, row.vector.byteLength / 4);
    if (!dimsMatch('proposal_embeddings', v.length, other.length)) continue; // a different vector space never scores (cosine was 0 before too)
    const score = cosine(v, other);
    if (!best || score > best.score) best = { id: row.proposal_id, score };
  }
  const now = new Date().toISOString();
  db.prepare('INSERT OR REPLACE INTO proposal_embeddings (proposal_id, model, vector, created_at, embedding_dim) VALUES (?, ?, ?, ?, ?)')
    .run(proposal.id, model, Buffer.from(v.buffer, v.byteOffset, v.byteLength), now, v.length);
  const threshold = Number(process.env.PROPOSAL_DEDUPE_THRESHOLD) || 0.92;
  if (!best || best.score < threshold) return null;
  db.prepare(`INSERT INTO judgments (id, judgment, subject_type, subject_id, state_hash, mode, decision, reason, model, created_at)
    VALUES (?, 'proposal_near_duplicate', 'self_improvement', ?, ?, 'shadow', 'yes', ?, ?, ?)`)
    .run(randomUUID(), proposal.id, best.id.slice(0, 16), `similar_to=${best.id} cosine=${best.score.toFixed(3)}`, model, now);
  return best;
}
