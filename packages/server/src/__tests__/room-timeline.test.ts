import { afterEach, beforeEach, expect, it } from 'vitest';
import Database from 'better-sqlite3';
import { schema } from '../database/schema';
import { runMigrations } from '../database/migrate';
import { AgentCommunicationService } from '../services/agent-communication-service';
import { roomTimeline } from '../services/room-timeline';

const SECRET = `ghp_${'a1B2c3D4e5'.repeat(3)}abcdef`;
let db: Database.Database;
const at = (minute: number) => `2026-11-29T10:${String(minute).padStart(2, '0')}:00.000Z`;
const message = (id: string, minute: number, action: string, params: Record<string, unknown>) => db.prepare("INSERT INTO agent_messages (id, from_agent, to_agent, type, payload_json, timestamp) VALUES (?, 'agent-a', 'agent-b', 'question', ?, ?)")
  .run(id, JSON.stringify({ action, thread_id: 'social:t1', params }), at(minute));

beforeEach(() => {
  db = new Database(':memory:'); db.exec(schema); runMigrations(db);
  new AgentCommunicationService(db); // creates agent_messages
  message('q1', 1, 'social.question', { topic_ref: 'signal:sig-1', signal_signature: 'sig-1', board_summary: `why do checks time out? ${SECRET}\nsecond line` });
  db.prepare("INSERT INTO judgments (id, judgment, subject_type, subject_id, state_hash, mode, decision, reason, created_at) VALUES ('j1', 'commons_signal', 'signal', 'sig-1', 'h', 'shadow', 'card', 'maker leases fail at checks (timeout)', ?)").run(at(0));
  message('l1', 2, 'social.learning', { topic_ref: 'signal:sig-1', improvement_id: 'p1', board_summary: 'warm the deps' });
  db.prepare("INSERT INTO self_improvements (id, type, title, description, rationale, source, status, created_at, updated_at) VALUES ('p1', 'bug_fix', 'Warm maker deps', 'd', 'r', 'reflection', 'executing', '2026-11-29 10:03:00', '')").run(); // SQLite datetime text
  db.prepare("INSERT INTO specialist_panels (id, topic, question, status, risk_class, consensus_json, metadata, updated_at) VALUES ('panel-1', 'Warm maker deps', 'q', 'goal_created', 'low', ?, ?, ?)").run(JSON.stringify({ decision: 'goal' }), JSON.stringify({ self_improvement_id: 'p1' }), at(4));
  db.prepare("INSERT INTO goals (id, objective, risk_class, status, improvement_id, metadata, created_at) VALUES ('g1', 'Warm maker deps', 'low', 'completed', 'p1', ?, ?)").run(JSON.stringify({ source: 'self-improvement', commons_signal: { signature: 'sig-1' } }), at(5));
  db.prepare("INSERT INTO loop_runs (id, goal_id, loop_name, mode, status, created_at, updated_at) VALUES ('r1', 'g1', 'test-gap', 'closed', 'completed', ?, ?)").run(at(6), at(6));
  db.prepare("INSERT INTO worker_leases (id, loop_run_id, role, runtime, status, metadata) VALUES ('mk', 'r1', 'maker', 'opencode', 'completed', '{}')").run(); // no checker, no checks
  db.prepare("INSERT INTO loop_runs (id, loop_name, mode, status, metadata, created_at, updated_at) VALUES ('syn', 'repo-maintenance-loop', 'closed', 'completed', ?, ?, ?)").run(JSON.stringify({ synthetic: true }), at(7), at(7));
});
afterEach(() => db.close());

it('is one time-ordered stream from message to run, newest first, with stable ids and the chain refs', () => {
  const t = roomTimeline(db);
  expect(t.events.map((e) => [e.kind, e.state])).toEqual([
    ['run', 'completed'], ['goal', 'completed'], ['panel', 'goal_created: goal'], ['proposal', 'executing'], ['message', 'learning'], ['message', 'question'], ['signal_card', 'card (shadow)'],
  ]);
  expect(t.latest).toBe(at(6));
  expect(t.unavailable).toEqual([]);
  expect(t.events.find((e) => e.kind === 'proposal')!.at).toBe(at(3)); // SQLite datetime text is the same clock
  expect(roomTimeline(db).events.map((e) => e.id)).toEqual(t.events.map((e) => e.id));
  expect(t.events.find((e) => e.id === 'goal:g1')!.refs).toEqual({ goal_id: 'g1', improvement_id: 'p1', signature: 'sig-1' });
  expect(t.events.some((e) => e.refs.run_id === 'syn')).toBe(false); // synthetic PR-review bookkeeping is not Room activity
});

it('a run that only says completed is shown as unknown by its receipt, never as verified', () => {
  const run = roomTimeline(db).events.find((e) => e.id === 'run:r1:completed')!;
  expect(run.detail).toMatch(/^receipt: unknown \(/);
  expect(run.actor).toBeNull(); // no observed runtime
});

it('agent text is one redacted line', () => {
  const q = roomTimeline(db).events.find((e) => e.id === 'message:q1')!;
  expect(q.detail).toContain('why do checks time out?');
  expect(q.detail).not.toContain(SECRET.slice(0, 12));
  expect(q.detail).not.toContain('\n');
});

it('follows live: `since` returns only what is newer, and `ref` narrows to one thread, proposal, goal or signal', () => {
  const first = roomTimeline(db, { limit: 3 });
  expect(first.events).toHaveLength(3);
  expect(roomTimeline(db, { since: first.latest }).events).toEqual([]);
  message('q2', 30, 'social.response', { topic_ref: 'signal:sig-1' });
  expect(roomTimeline(db, { since: first.latest }).events.map((e) => e.id)).toEqual(['message:q2']);
  expect(roomTimeline(db, { ref: 'social:t1' }).events.map((e) => e.id)).toEqual(['message:q2', 'message:l1', 'message:q1']);
  expect(roomTimeline(db, { ref: 'p1' }).events.map((e) => e.kind)).toEqual(['goal', 'panel', 'proposal', 'message']);
  expect(roomTimeline(db, { ref: 'sig-1' }).events.map((e) => e.kind)).toEqual(['goal', 'message', 'signal_card']);
  expect(roomTimeline(db, { since: 'not a date', limit: 9999 }).events.length).toBe(8); // a bad cursor is no cursor; the limit is capped
});

it('a source that cannot be read is reported as unavailable, not as an empty source', () => {
  db.exec('DROP TABLE specialist_panels');
  const t = roomTimeline(db);
  expect(t.unavailable).toEqual(['specialist_panels']);
  expect(t.events.some((e) => e.kind === 'panel')).toBe(false);
  expect(t.events.length).toBe(6);
});

it('reads only: no row is written', () => {
  const count = () => db.prepare("SELECT (SELECT COUNT(*) FROM judgments) + (SELECT COUNT(*) FROM agent_messages) + (SELECT COUNT(*) FROM goals) AS n").get();
  const before = count(); roomTimeline(db); roomTimeline(db, { ref: 'g1' });
  expect(count()).toEqual(before);
});
