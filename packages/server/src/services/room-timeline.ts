import type { Database } from 'better-sqlite3';
import { runReceipt } from './execution-receipt';
import { redactSecrets } from './secret-patterns';
import { realRunSql } from './synthetic-runs';

/**
 * Room timeline: one time-ordered stream of what the agents said and what became of it, as a read-only projection over
 * records that already exist — Commons messages, signal cards, groundings, proposals, panel decisions, goals and loop runs
 * with their execution receipt. No table, no writer, no flag: it changes nothing and a caller only needs `read:evidence`.
 *
 * "Live" is the dashboard polling this with `since` (the `at` of the newest event it holds).
 * ponytail: polling, a few seconds behind. Push it over the existing /ws channel when that latency matters.
 *
 * Text an agent wrote is data: it is redacted (secret-patterns.ts), cut to one line and never interpreted. A source table
 * that cannot be read on this schema is listed in `unavailable`; its events are missing, not zero.
 */
export type TimelineKind = 'message' | 'signal_card' | 'grounding' | 'proposal' | 'panel' | 'goal' | 'run';
export interface TimelineEvent {
  /** stable across polls: `<kind>:<source row id>[:<state>]` */
  id: string;
  at: string;
  kind: TimelineKind;
  actor: string | null;
  title: string;
  detail: string | null;
  /** what happened to it, in the source's own vocabulary; null when the source has no such notion */
  state: string | null;
  refs: { thread_id?: string; topic_ref?: string; improvement_id?: string; goal_id?: string; run_id?: string; signature?: string };
}
export interface Timeline { events: TimelineEvent[]; since: string | null; latest: string | null; unavailable: string[] }

export const TIMELINE_MAX = 200;
type Json = Record<string, unknown>;
const json = (text: unknown): Json => { try { const v = JSON.parse(String(text ?? '')) as unknown; return v && typeof v === 'object' && !Array.isArray(v) ? v as Json : {}; } catch { return {}; } };
const str = (v: unknown): string | null => (typeof v === 'string' && v.trim() ? v.trim() : null);
const line = (v: unknown, max = 240): string | null => { const s = str(v); return s ? redactSecrets(s.replace(/\s+/g, ' ')).redacted.slice(0, max) : null; };
// SQLite datetime('now') has no zone; both forms are UTC
const iso = (t: unknown): string | null => { const s = str(t); if (!s) return null; const ms = Date.parse(/[zZ]|[+-]\d\d:?\d\d$/.test(s) ? s : `${s.replace(' ', 'T')}Z`); return Number.isFinite(ms) ? new Date(ms).toISOString() : null; };

export function roomTimeline(db: Database, opts: { since?: string | null; limit?: number; ref?: string | null } = {}): Timeline {
  const limit = Math.min(TIMELINE_MAX, Math.max(1, Math.trunc(Number(opts.limit)) || 100));
  const since = iso(opts.since) ?? null;
  const from = since ?? '1970-01-01T00:00:00.000Z';
  const unavailable: string[] = [];
  const events: TimelineEvent[] = [];
  /** newest `limit` rows of one source after the cursor; a source that cannot be read is reported, not counted as empty */
  const read = <T>(source: string, sql: string, each: (row: T) => TimelineEvent | null) => {
    let rows: T[];
    try { rows = db.prepare(sql).all(from, limit) as T[]; } catch { unavailable.push(source); return; }
    for (const row of rows) { const e = each(row); if (e && e.at > from) events.push(e); }
  };
  const window = (col: string) => `datetime(${col}) >= datetime(?) ORDER BY ${col} DESC LIMIT ?`;

  read<{ id: string; from_agent: string; to_agent: string; timestamp: string; payload_json: string }>('agent_messages',
    `SELECT id, from_agent, to_agent, timestamp, payload_json FROM agent_messages WHERE json_extract(payload_json, '$.action') LIKE 'social.%' AND ${window('timestamp')}`, (r) => {
      const p = json(r.payload_json); const params = json(JSON.stringify(p.params ?? {})); const at = iso(r.timestamp);
      const action = String(p.action ?? '').replace('social.', '');
      return at ? { id: `message:${r.id}`, at, kind: 'message', actor: r.from_agent, title: `${r.from_agent} → ${r.to_agent}: ${action}`,
        detail: line(params.board_summary) ?? line(params.topic), state: action || null,
        refs: { ...(str(p.thread_id) ? { thread_id: str(p.thread_id)! } : {}), ...(str(params.topic_ref) ? { topic_ref: str(params.topic_ref)! } : {}), ...(str(params.improvement_id) ? { improvement_id: str(params.improvement_id)! } : {}),
          ...(str(params.signal_signature) ? { signature: str(params.signal_signature)! } : {}) } } : null;
    });

  read<{ id: string; judgment: string; subject_id: string; mode: string; decision: string; reason: string | null; created_at: string }>('judgments',
    `SELECT id, judgment, subject_id, mode, decision, reason, created_at FROM judgments WHERE judgment IN ('commons_signal', 'commons_grounding', 'commons_signal_goal', 'commons_signal_outcome') AND ${window('created_at')}`, (r) => {
      const at = iso(r.created_at); if (!at) return null;
      const state = `${r.decision} (${r.mode})`;
      if (r.judgment === 'commons_signal') return { id: `signal_card:${r.id}`, at, kind: 'signal_card', actor: null, title: 'Signal card', detail: line(r.reason), state, refs: { signature: r.subject_id } };
      if (r.judgment === 'commons_grounding') return { id: `grounding:${r.id}`, at, kind: 'grounding', actor: null, title: 'Commons grounding checked', detail: line(r.reason), state, refs: { improvement_id: r.subject_id } };
      if (r.judgment === 'commons_signal_goal') return { id: `goal_gate:${r.id}`, at, kind: 'goal', actor: null, title: 'Signal goal gate', detail: line(r.reason), state, refs: { improvement_id: r.subject_id } };
      return { id: `outcome:${r.id}`, at, kind: 'run', actor: null, title: 'Signal goal outcome', detail: line(r.reason), state, refs: { goal_id: r.subject_id } };
    });

  read<{ id: string; title: string; source: string; status: string; created_at: string }>('self_improvements',
    `SELECT id, title, source, status, created_at FROM self_improvements WHERE ${window('created_at')}`, (r) => {
      const at = iso(r.created_at);
      return at ? { id: `proposal:${r.id}`, at, kind: 'proposal', actor: r.source, title: 'Proposal', detail: line(r.title), state: r.status, refs: { improvement_id: r.id } } : null;
    });

  read<{ id: string; topic: string; status: string; consensus_json: string; metadata: string; updated_at: string }>('specialist_panels',
    `SELECT id, topic, status, consensus_json, metadata, updated_at FROM specialist_panels WHERE status IN ('consensus_ready', 'goal_created', 'backlog_created', 'cancelled') AND ${window('updated_at')}`, (r) => {
      const at = iso(r.updated_at); const improvementId = str(json(r.metadata).self_improvement_id);
      return at ? { id: `panel:${r.id}:${r.status}`, at, kind: 'panel', actor: 'specialist-panel', title: 'Panel decision', detail: line(r.topic),
        state: `${r.status}${str(json(r.consensus_json).decision) ? `: ${str(json(r.consensus_json).decision)}` : ''}`, refs: improvementId ? { improvement_id: improvementId } : {} } : null;
    });

  read<{ id: string; objective: string; status: string; improvement_id: string | null; metadata: string; created_at: string }>('goals',
    `SELECT id, objective, status, improvement_id, metadata, created_at FROM goals WHERE ${window('created_at')}`, (r) => {
      const at = iso(r.created_at); const meta = json(r.metadata); const improvementId = r.improvement_id ?? str(meta.improvement_id);
      const signature = str(json(JSON.stringify(meta.commons_signal ?? {})).signature);
      return at ? { id: `goal:${r.id}`, at, kind: 'goal', actor: str(meta.source), title: 'Goal', detail: line(r.objective), state: r.status,
        refs: { goal_id: r.id, ...(improvementId ? { improvement_id: improvementId } : {}), ...(signature ? { signature } : {}) } } : null;
    });

  read<{ id: string; goal_id: string | null; loop_name: string; status: string; updated_at: string }>('loop_runs',
    `SELECT id, goal_id, loop_name, status, updated_at FROM loop_runs WHERE ${realRunSql()} AND ${window('updated_at')}`, (r) => {
      const at = iso(r.updated_at); if (!at) return null;
      // the receipt says what was independently verified; a run that only says "completed" stays unknown
      const receipt = ['completed', 'ready_for_human_merge', 'blocked', 'failed'].includes(r.status) ? runReceipt(db, r.id) : null;
      return { id: `run:${r.id}:${r.status}`, at, kind: 'run', actor: receipt?.runtime_observed ?? null, title: `Run ${r.loop_name}`,
        detail: receipt ? `receipt: ${receipt.verdict}${receipt.reasons.length ? ` (${receipt.reasons[0]})` : ''}` : null, state: r.status, refs: { run_id: r.id, ...(r.goal_id ? { goal_id: r.goal_id } : {}) } };
    });

  const ref = str(opts.ref);
  const kept = (ref ? events.filter((e) => Object.values(e.refs).includes(ref)) : events).sort((a, b) => (a.at < b.at ? 1 : a.at > b.at ? -1 : a.id.localeCompare(b.id))).slice(0, limit);
  return { events: kept, since, latest: kept[0]?.at ?? null, unavailable };
}
