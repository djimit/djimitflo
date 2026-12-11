import type { Database } from 'better-sqlite3';
import { runReceipt } from './execution-receipt';
import { redactSecrets } from './secret-patterns';

/**
 * Room timeline: one time-ordered stream of what the agents said and what became of it, as a read-only projection over
 * records that already exist — Commons messages, signal cards, groundings, proposals, panel decisions, goals and loop runs
 * with their execution receipt. No table, no writer, no flag: it changes nothing and a caller only needs `read:evidence`.
 *
 * Cost is bounded by construction, not by the size of the database: every source is read as its newest rows by rowid
 * (insertion order; no time predicate, no json_extract in SQL, no sort over a table), the judgments by kind through
 * idx_judgments_subject, and a run's receipt is computed only for the runs that are actually returned.
 * ponytail: the stream covers the newest `window` rows per source. An older record that changes state, or a reference whose
 * records are all older than the window, is not found — the response says so (`window`), it is never reported as empty.
 * Add a time index per source if the Room ever needs history.
 *
 * "Live" is the dashboard polling this with `since` (the `at` of the newest event it holds); events at exactly `since` are
 * returned again and merged by id, because several writers stamp whole seconds.
 * ponytail: polling, a few seconds behind. Push it over the existing /ws channel when that latency matters.
 *
 * Text an agent wrote is data: every string is redacted (secret-patterns.ts), cut to one line and never interpreted. A source
 * that cannot be read on this schema is listed in `unavailable`; its events are missing, not zero.
 */
export type TimelineKind = 'message' | 'signal_card' | 'grounding' | 'proposal' | 'panel' | 'goal' | 'run';
export interface TimelineEvent {
  /** stable across polls: `<kind>:<source row id>[:<state>]` — a state change is a new event */
  id: string;
  at: string;
  kind: TimelineKind;
  actor: string | null;
  title: string;
  detail: string | null;
  /** what happened to it, in the source's own vocabulary; null when the source has no such notion */
  state: string | null;
  refs: { thread_id?: string; topic_ref?: string; improvement_id?: string; goal_id?: string; run_id?: string; task_id?: string; lease_id?: string; signature?: string };
}
export interface Timeline { events: TimelineEvent[]; since: string | null; latest: string | null; unavailable: string[];
  /** newest rows read per source: an event older than these rows is outside the stream */
  window: number }

export const TIMELINE_MAX = 200;
/** rows per source for the stream, and for a reference (which has to look further back to find one thread or goal) */
export const TIMELINE_WINDOW = 400;
export const TIMELINE_REF_WINDOW = 1_000;
const SIGNAL_JUDGMENTS = ['commons_signal', 'commons_grounding', 'commons_signal_goal', 'commons_signal_outcome'] as const;

type Json = Record<string, unknown>;
const json = (text: unknown): Json => { try { const v = JSON.parse(String(text ?? '')) as unknown; return v && typeof v === 'object' && !Array.isArray(v) ? v as Json : {}; } catch { return {}; } };
const str = (v: unknown): string | null => (typeof v === 'string' && v.trim() ? v.trim() : null);
const line = (v: unknown, max = 240): string | null => { const s = str(v); return s ? redactSecrets(s.replace(/\s+/g, ' ')).redacted.slice(0, max) : null; };
/** an identifier or enum value an agent may have chosen: redacted and short, like every other string */
const tok = (v: unknown): string | null => line(v, 120);
// SQLite datetime('now') has no zone; both forms are UTC
const iso = (t: unknown): string | null => { const s = str(t); if (!s) return null; const ms = Date.parse(/[zZ]|[+-]\d\d:?\d\d$/.test(s) ? s : `${s.replace(' ', 'T')}Z`); return Number.isFinite(ms) ? new Date(ms).toISOString() : null; };
const refs = (pairs: Record<string, unknown>): TimelineEvent['refs'] => Object.fromEntries(Object.entries(pairs).map(([k, v]) => [k, tok(v)]).filter(([, v]) => v)) as TimelineEvent['refs'];

export function roomTimeline(db: Database, opts: { since?: string | null; limit?: number; ref?: string | null } = {}): Timeline {
  const limit = Math.min(TIMELINE_MAX, Math.max(1, Math.trunc(Number(opts.limit)) || 100));
  const since = iso(opts.since) ?? null;
  const ref = tok(opts.ref);
  const window = ref ? TIMELINE_REF_WINDOW : TIMELINE_WINDOW;
  const unavailable: string[] = [];
  const events: TimelineEvent[] = [];
  /** the newest `window` rows of one source; a source that cannot be read is reported, not counted as empty */
  const read = <T>(source: string, sql: string, each: (row: T) => TimelineEvent | null, ...args: unknown[]) => {
    let rows: T[];
    try { rows = db.prepare(sql).all(...args, window) as T[]; } catch { if (!unavailable.includes(source)) unavailable.push(source); return; }
    for (const row of rows) { const e = each(row); if (e && (!since || e.at >= since)) events.push(e); }
  };

  // Only the fields shown leave SQLite (prod 2026-11-29: 2,000 whole payloads were 6.5 MB, 2,000 whole panels 2.9 MB and
  // 123 ms). json_extract runs on the rows the LIMIT returns, never over the table; a malformed payload is no social message.
  const field = (col: string, path: string) => `CASE WHEN json_valid(${col}) THEN json_extract(${col}, '${path}') END`;
  read<{ id: string; from_agent: string; to_agent: string; timestamp: string; action: unknown; thread_id: unknown; summary: unknown; topic: unknown; topic_ref: unknown; improvement_id: unknown; signature: unknown }>('agent_messages',
    `SELECT id, from_agent, to_agent, timestamp, ${field('payload_json', '$.action')} AS action, ${field('payload_json', '$.thread_id')} AS thread_id,
      substr(${field('payload_json', '$.params.board_summary')}, 1, 600) AS summary, substr(${field('payload_json', '$.params.topic')}, 1, 600) AS topic, ${field('payload_json', '$.params.topic_ref')} AS topic_ref,
      ${field('payload_json', '$.params.improvement_id')} AS improvement_id, ${field('payload_json', '$.params.signal_signature')} AS signature
      FROM agent_messages ORDER BY rowid DESC LIMIT ?`, (r) => {
      const action = str(r.action); const at = iso(r.timestamp);
      if (!at || !action?.startsWith('social.')) return null;
      const what = tok(action.replace('social.', ''));
      return { id: `message:${r.id}`, at, kind: 'message', actor: tok(r.from_agent), title: `${tok(r.from_agent) ?? '?'} → ${tok(r.to_agent) ?? '?'}: ${what ?? '?'}`,
        detail: line(r.summary) ?? line(r.topic), state: what,
        refs: refs({ thread_id: r.thread_id, topic_ref: r.topic_ref, improvement_id: r.improvement_id, signature: r.signature }) };
    });

  for (const judgment of SIGNAL_JUDGMENTS) {
    read<{ id: string; subject_id: string; mode: string; decision: string; reason: string | null; created_at: string }>('judgments',
      'SELECT id, subject_id, mode, decision, reason, created_at FROM judgments WHERE judgment = ? ORDER BY rowid DESC LIMIT ?', (r) => {
        const at = iso(r.created_at); if (!at) return null;
        const state = `${tok(r.decision) ?? '?'} (${tok(r.mode) ?? '?'})`; const detail = line(r.reason);
        if (judgment === 'commons_signal') return { id: `signal_card:${r.id}`, at, kind: 'signal_card', actor: null, title: 'Signal card', detail, state, refs: refs({ signature: r.subject_id }) };
        if (judgment === 'commons_grounding') return { id: `grounding:${r.id}`, at, kind: 'grounding', actor: null, title: 'Commons grounding checked', detail, state, refs: refs({ improvement_id: r.subject_id }) };
        if (judgment === 'commons_signal_goal') return { id: `goal_gate:${r.id}`, at, kind: 'goal', actor: null, title: 'Signal goal gate', detail, state, refs: refs({ improvement_id: r.subject_id }) };
        return { id: `outcome:${r.id}`, at, kind: 'run', actor: null, title: 'Signal goal outcome', detail, state, refs: refs({ goal_id: r.subject_id }) };
      }, judgment);
  }

  // proposals and goals: the event is their current state, stamped when it last changed, so a change shows up as a new event
  read<{ id: string; title: string; source: string; status: string; created_at: string; updated_at: string | null }>('self_improvements',
    'SELECT id, title, source, status, created_at, updated_at FROM self_improvements ORDER BY rowid DESC LIMIT ?', (r) => {
      const at = iso(r.updated_at) ?? iso(r.created_at);
      return at ? { id: `proposal:${r.id}:${r.status}`, at, kind: 'proposal', actor: tok(r.source), title: 'Proposal', detail: line(r.title), state: tok(r.status), refs: refs({ improvement_id: r.id }) } : null;
    });

  read<{ id: string; topic: string; status: string; decision: unknown; improvement_id: unknown; updated_at: string }>('specialist_panels',
    `SELECT id, substr(topic, 1, 600) AS topic, status, ${field('consensus_json', '$.decision')} AS decision, ${field('metadata', '$.self_improvement_id')} AS improvement_id, updated_at
      FROM specialist_panels ORDER BY rowid DESC LIMIT ?`, (r) => {
      const at = iso(r.updated_at);
      if (!at || !['consensus_ready', 'goal_created', 'backlog_created', 'cancelled'].includes(r.status)) return null;
      const decision = tok(r.decision);
      return { id: `panel:${r.id}:${r.status}`, at, kind: 'panel', actor: 'specialist-panel', title: 'Panel decision', detail: line(r.topic),
        state: `${r.status === 'goal_created' ? 'goal_authorized' : r.status}${decision ? `: ${decision}` : ''}`, refs: refs({ improvement_id: r.improvement_id }) };
    });

  read<{ id: string; objective: string; status: string; improvement_id: string | null; metadata: string; created_at: string; updated_at: string | null }>('goals',
    'SELECT id, objective, status, improvement_id, metadata, created_at, updated_at FROM goals ORDER BY rowid DESC LIMIT ?', (r) => {
      const at = iso(r.updated_at) ?? iso(r.created_at); const meta = json(r.metadata);
      return at ? { id: `goal:${r.id}:${r.status}`, at, kind: 'goal', actor: tok(meta.source), title: 'Goal', detail: line(r.objective), state: tok(r.status),
        refs: refs({ goal_id: r.id, improvement_id: r.improvement_id ?? meta.improvement_id, signature: json(JSON.stringify(meta.commons_signal ?? {})).signature }) } : null;
    });

  // A blocked goal can own an already approved, running task. Only follow links that agree with the
  // lease and its run; goal metadata alone is not evidence that a different task belongs to this goal.
  read<{ goal_id: string; improvement_id: string | null; run_id: string; task_id: string; lease_id: string; approval: string; task: string;
    updated_at: string; decided_at: string | null; task_updated_at: string }>('goal_continuations',
    `WITH recent AS (
       SELECT id, improvement_id, status, metadata, updated_at FROM goals ORDER BY rowid DESC LIMIT ?
     )
     SELECT g.id AS goal_id, g.improvement_id, r.id AS run_id, t.id AS task_id, l.id AS lease_id,
            a.status AS approval, t.status AS task, g.updated_at, a.decided_at, t.updated_at AS task_updated_at
     FROM recent g
     JOIN approvals a ON a.id = ${field('g.metadata', '$.awaiting_approval.approval_id')}
     JOIN tasks t ON t.id = a.task_id
     JOIN loop_runs r ON r.id = ${field('g.metadata', '$.awaiting_approval.run_id')} AND r.goal_id = g.id
     JOIN worker_leases l ON l.id = ${field('g.metadata', '$.awaiting_approval.lease_id')} AND l.loop_run_id = r.id
     WHERE g.status = 'blocked' AND r.loop_name <> 'repo-maintenance-loop'
       AND COALESCE(${field('r.metadata', '$.synthetic')}, 0) <> 1 AND
       CASE WHEN ${field('l.metadata', '$.execution_task_id')} IS NOT NULL
            THEN ${field('l.metadata', '$.execution_task_id')} = t.id
            ELSE ${field('l.metadata', '$.approval_id')} = a.id END`, (r) => {
      const at = [r.updated_at, r.decided_at, r.task_updated_at].map(iso).filter((v): v is string => !!v).sort().at(-1);
      return at ? { id: `continuation:${r.goal_id}:${r.task_id}:${r.approval}:${r.task}`, at, kind: 'goal',
        actor: null, title: 'Goal continuation', detail: null, state: `approval ${r.approval} · task ${r.task}`,
        refs: refs({ goal_id: r.goal_id, run_id: r.run_id, task_id: r.task_id, lease_id: r.lease_id, improvement_id: r.improvement_id }) } : null;
    });

  // A maker task may complete before its verifier times out. This is separate from the run verdict.
  read<{ id: string; loop_run_id: string; task_id: string; goal_id: string | null; improvement_id: string | null; updated_at: string;
    checks: string | null }>('maker_verification',
    `WITH recent AS (
       SELECT rowid AS lease_row FROM worker_leases ORDER BY rowid DESC LIMIT ?
     )
     SELECT l.id, l.loop_run_id, t.id AS task_id, r.goal_id, g.improvement_id, l.updated_at,
        CASE WHEN json_valid(l.metadata) THEN CASE WHEN json_type(l.metadata, '$.deterministic_checks') = 'array'
          THEN json_extract(l.metadata, '$.deterministic_checks') END END AS checks
     FROM recent CROSS JOIN worker_leases l ON l.rowid = recent.lease_row AND l.role = 'maker' AND l.status = 'failed'
     CROSS JOIN tasks t ON t.id = ${field('l.metadata', '$.execution_task_id')} AND t.status = 'completed'
     JOIN loop_runs r ON r.id = l.loop_run_id
     LEFT JOIN goals g ON g.id = r.goal_id
     WHERE r.loop_name <> 'repo-maintenance-loop'
       AND COALESCE(${field('r.metadata', '$.synthetic')}, 0) <> 1`, (r) => {
      const checks: unknown[] = JSON.parse(r.checks ?? '[]');
      const names = checks.flatMap(check => {
        if (!check || typeof check !== 'object') return [];
        const c = check as Json;
        return c.status === 'fail' && c.timed_out === true ? [tok(c.name) ?? 'unnamed check'] : [];
      });
      const at = iso(r.updated_at);
      return at && names.length ? { id: `verification_timeout:${r.id}`, at, kind: 'run', actor: null,
        title: 'Verification timed out after maker task completion', detail: line(names.join(', ')), state: 'verification_timeout',
        refs: refs({ run_id: r.loop_run_id, goal_id: r.goal_id, task_id: r.task_id, lease_id: r.id, improvement_id: r.improvement_id }) } : null;
    });

  // ponytail: every repo-maintenance-loop run is left out (PR-review bookkeeping, synthetic-runs.ts); telling the few real
  // ones apart needs a lease lookup per run, which is what made the first version of this query quadratic.
  read<{ id: string; goal_id: string | null; loop_name: string; status: string; metadata: string; updated_at: string }>('loop_runs',
    'SELECT id, goal_id, loop_name, status, metadata, updated_at FROM loop_runs ORDER BY rowid DESC LIMIT ?', (r) => {
      const at = iso(r.updated_at);
      if (!at || r.loop_name === 'repo-maintenance-loop' || json(r.metadata).synthetic === true) return null;
      return { id: `run:${r.id}:${r.status}`, at, kind: 'run', actor: null, title: `Run ${tok(r.loop_name) ?? '?'}`, detail: null, state: tok(r.status), refs: refs({ run_id: r.id, goal_id: r.goal_id }) };
    });

  const kept = (ref ? events.filter((e) => Object.values(e.refs).includes(ref)) : events).sort((a, b) => (a.at < b.at ? 1 : a.at > b.at ? -1 : a.id.localeCompare(b.id))).slice(0, limit);
  // the receipt says what was independently verified; a run that only says "completed" stays unknown. Only for returned runs.
  for (const e of kept) {
    if (!e.id.startsWith('run:') || !e.refs.run_id || !['completed', 'ready_for_human_merge', 'blocked', 'failed'].includes(e.state ?? '')) continue;
    const receipt = runReceipt(db, e.refs.run_id);
    if (receipt) { e.actor = tok(receipt.runtime_observed); e.detail = line(`receipt: ${receipt.verdict}${receipt.reasons.length ? ` (${receipt.reasons[0]})` : ''}`); }
  }
  return { events: kept, since, latest: kept[0]?.at ?? null, unavailable, window };
}
