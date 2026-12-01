import { afterEach, beforeEach, expect, it } from 'vitest';
import Database from 'better-sqlite3';
import { schema } from '../database/schema';
import { runMigrations } from '../database/migrate';
import { AgentCommunicationService } from '../services/agent-communication-service';
import { TIMELINE_MAX, TIMELINE_REF_WINDOW, TIMELINE_WINDOW, roomTimeline } from '../services/room-timeline';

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
  db.prepare("INSERT INTO goals (id, objective, risk_class, status, improvement_id, metadata, created_at, updated_at) VALUES ('g1', 'Warm maker deps', 'low', 'completed', 'p1', ?, ?, ?)").run(JSON.stringify({ source: 'self-improvement', commons_signal: { signature: 'sig-1' } }), at(5), at(5));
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
  expect(t.window).toBe(TIMELINE_WINDOW);
  expect(t.events.find((e) => e.kind === 'proposal')!.at).toBe(at(3)); // SQLite datetime text is the same clock
  expect(roomTimeline(db).events.map((e) => e.id)).toEqual(t.events.map((e) => e.id));
  expect(t.events.find((e) => e.id === 'goal:g1:completed')!.refs).toEqual({ goal_id: 'g1', improvement_id: 'p1', signature: 'sig-1' });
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
  // the event at the cursor comes back (merged by id on the page): writers stamp whole seconds, so `>` would lose its neighbours
  expect(roomTimeline(db, { since: first.latest }).events.map((e) => e.id)).toEqual(['run:r1:completed']);
  db.prepare("INSERT INTO goals (id, objective, risk_class, status, created_at, updated_at) VALUES ('g-same', 'same second as the cursor', 'low', 'created', ?, ?)").run(at(6), at(6));
  expect(roomTimeline(db, { since: first.latest }).events.map((e) => e.id).sort()).toEqual(['goal:g-same:created', 'run:r1:completed']);
  message('q2', 30, 'social.response', { topic_ref: 'signal:sig-1' });
  expect(roomTimeline(db, { since: at(29) }).events.map((e) => e.id)).toEqual(['message:q2']);
  // a state change is a new event: the goal that was 'completed' at creation time shows again when it changes
  db.prepare("UPDATE goals SET status = 'failed', updated_at = ? WHERE id = 'g1'").run(at(40));
  expect(roomTimeline(db, { since: at(31) }).events.map((e) => [e.id, e.state])).toEqual([['goal:g1:failed', 'failed']]);
  expect(roomTimeline(db, { ref: 'social:t1' }).events.map((e) => e.id)).toEqual(['message:q2', 'message:l1', 'message:q1']);
  expect(roomTimeline(db, { ref: 'p1' }).events.map((e) => e.kind)).toEqual(['goal', 'panel', 'proposal', 'message']);
  expect(roomTimeline(db, { ref: 'sig-1' }).events.map((e) => e.kind)).toEqual(['goal', 'message', 'signal_card']);
  expect(roomTimeline(db, { since: 'not a date' }).since).toBeNull(); // a bad cursor is no cursor
});

it('reads a bounded window: the limit is capped, a reference looks further back, and what lies beyond is not called empty', () => {
  const insert = db.prepare("INSERT INTO agent_messages (id, from_agent, to_agent, type, payload_json, timestamp) VALUES (?, 'agent-a', 'agent-b', 'question', ?, ?)");
  db.transaction(() => { for (let n = 0; n < TIMELINE_REF_WINDOW + 50; n += 1) insert.run(`bulk-${n}`, JSON.stringify({ action: 'social.question', thread_id: n < TIMELINE_WINDOW + 20 ? 'social:old' : 'social:new', params: {} }), new Date(Date.parse(at(50)) + n * 1000).toISOString()); })();
  expect(roomTimeline(db, { limit: 9999 }).events).toHaveLength(TIMELINE_MAX);
  // 'social:old' is older than the stream window but inside the reference window
  expect(roomTimeline(db).events.some((e) => e.refs.thread_id === 'social:old')).toBe(false);
  const old = roomTimeline(db, { ref: 'social:old', limit: 5 });
  expect(old.events).toHaveLength(5);
  expect(old.window).toBe(TIMELINE_REF_WINDOW);
  // the first thread of the fixture is now beyond both windows: no events, and the response names the window it searched
  expect(roomTimeline(db, { ref: 'social:t1' })).toMatchObject({ events: [], window: TIMELINE_REF_WINDOW, unavailable: [] });
});

it('one malformed row does not blank a source, and identifiers an agent chose are redacted like any text', () => {
  db.prepare("INSERT INTO agent_messages (id, from_agent, to_agent, type, payload_json, timestamp) VALUES ('bad', 'agent-a', 'agent-b', 'question', '{not json', ?)").run(at(20));
  db.prepare("INSERT INTO agent_messages (id, from_agent, to_agent, type, payload_json, timestamp) VALUES ('leak', ?, 'agent-b', 'question', ?, ?)").run(SECRET, JSON.stringify({ action: 'social.question', thread_id: SECRET, params: {} }), at(21));
  const t = roomTimeline(db);
  expect(t.unavailable).toEqual([]);
  expect(t.events.some((e) => e.id === 'message:bad')).toBe(false);
  expect(t.events.filter((e) => e.kind === 'message')).toHaveLength(3);
  expect(JSON.stringify(t.events)).not.toContain(SECRET.slice(0, 12));
});

it('a source that cannot be read is reported as unavailable, not as an empty source', () => {
  db.exec('DROP TABLE specialist_panels');
  const t = roomTimeline(db);
  expect(t.unavailable).toEqual(['specialist_panels']);
  expect(t.events.some((e) => e.kind === 'panel')).toBe(false);
  expect(t.events.length).toBe(6);
  expect(t.events.every((e) => e.kind !== 'run' || e.detail !== null)).toBe(true); // the other sources are complete
});

it('reads only: no row is written', () => {
  const before = db.pragma('data_version', { simple: true }); const changes = db.prepare('SELECT total_changes() AS n').get();
  roomTimeline(db); roomTimeline(db, { ref: 'g1' }); roomTimeline(db, { since: at(1) });
  expect(db.prepare('SELECT total_changes() AS n').get()).toEqual(changes); // no INSERT, UPDATE or DELETE on any table
  expect(db.pragma('data_version', { simple: true })).toBe(before);
});

it('emits grounding, goal-gate and outcome events for the other commons judgment kinds (not all signal cards)', () => {
  db.prepare("INSERT INTO judgments (id, judgment, subject_type, subject_id, state_hash, mode, decision, reason, created_at) VALUES ('jg', 'commons_grounding', 'improvement', 'imp-1', 'h', 'panel', 'grounded', 'ok', ?)").run(at(10));
  db.prepare("INSERT INTO judgments (id, judgment, subject_type, subject_id, state_hash, mode, decision, reason, created_at) VALUES ('jgg', 'commons_signal_goal', 'improvement', 'imp-2', 'h', 'panel', 'approved', 'ok', ?)").run(at(11));
  db.prepare("INSERT INTO judgments (id, judgment, subject_type, subject_id, state_hash, mode, decision, reason, created_at) VALUES ('jo', 'commons_signal_outcome', 'goal', 'goal-9', 'h', 'panel', 'met', 'ok', ?)").run(at(12));
  const t = roomTimeline(db, { since: at(9) });
  expect(t.events.map((e) => [e.id, e.kind])).toEqual([
    ['outcome:jo', 'run'], ['goal_gate:jgg', 'goal'], ['grounding:jg', 'grounding'],
  ]);
  expect(t.events.find((e) => e.id === 'grounding:jg')!.refs).toEqual({ improvement_id: 'imp-1' });
  expect(t.events.find((e) => e.id === 'goal_gate:jgg')!.refs).toEqual({ improvement_id: 'imp-2' });
  expect(t.events.find((e) => e.id === 'outcome:jo')!.refs).toEqual({ goal_id: 'goal-9' });
});

it('message and run titles carry the actor names and the action, not just question marks', () => {
  const t = roomTimeline(db);
  const q = t.events.find((e) => e.id === 'message:q1')!;
  expect(q.title).toContain('agent-a');
  expect(q.title).toContain('agent-b');
  expect(q.title).toContain('question');
  expect(t.events.find((e) => e.id === 'message:l1')!.title).toContain('learning');
  expect(t.events.find((e) => e.id === 'run:r1:completed')!.title).toContain('test-gap');
});

it('a judgment with an unparseable timestamp is dropped, never an event with a null at', () => {
  db.prepare("INSERT INTO judgments (id, judgment, subject_type, subject_id, state_hash, mode, decision, reason, created_at) VALUES ('jbad', 'commons_signal', 'signal', 'sig-x', 'h', 'shadow', 'card', 'r', 'not a date')").run();
  const t = roomTimeline(db);
  expect(t.events.some((e) => e.id === 'signal_card:jbad')).toBe(false);
  expect(t.events.every((e) => e.at !== null)).toBe(true);
});

it('a panel in a non-terminal status and a panel with a bad timestamp are not Room events', () => {
  db.prepare("INSERT INTO specialist_panels (id, topic, question, status, risk_class, consensus_json, metadata, updated_at) VALUES ('panel-planned', 'planned topic', 'q', 'planned', 'low', '{}', '{}', ?)").run(at(15));
  db.prepare("INSERT INTO specialist_panels (id, topic, question, status, risk_class, consensus_json, metadata, updated_at) VALUES ('panel-bad', 'bad ts', 'q', 'consensus_ready', 'low', '{}', '{}', 'not a date')").run();
  const t = roomTimeline(db);
  expect(t.events.some((e) => e.kind === 'panel' && !e.id.startsWith('panel:panel-1:'))).toBe(false);
  expect(t.events.every((e) => e.at !== null)).toBe(true);
});

it('a source read several times is listed once in unavailable when every read fails', () => {
  db.exec('DROP TABLE judgments');
  const t = roomTimeline(db);
  expect(t.unavailable).toEqual(['judgments']);
});

it('repo-maintenance and synthetic runs are excluded even when only one of the two reasons applies', () => {
  db.prepare("INSERT INTO loop_runs (id, loop_name, mode, status, metadata, created_at, updated_at) VALUES ('rm-real', 'repo-maintenance-loop', 'closed', 'completed', '{}', ?, ?)").run(at(20), at(20));
  db.prepare("INSERT INTO loop_runs (id, loop_name, mode, status, metadata, created_at, updated_at) VALUES ('syn-real', 'real-loop', 'closed', 'completed', ?, ?, ?)").run(JSON.stringify({ synthetic: true }), at(21), at(21));
  db.prepare("INSERT INTO loop_runs (id, loop_name, mode, status, metadata, created_at, updated_at) VALUES ('bad-ts', 'real-loop', 'closed', 'completed', '{}', 'not a date', 'not a date')").run();
  const runs = roomTimeline(db).events.filter((e) => e.kind === 'run');
  expect(runs.map((e) => e.id)).toEqual(['run:r1:completed']);
  expect(runs.every((e) => e.at !== null && e.refs.run_id !== undefined)).toBe(true);
});

it('a goal with malformed metadata is still emitted (the json helper swallows the parse error)', () => {
  db.prepare("INSERT INTO goals (id, objective, risk_class, status, metadata, created_at, updated_at) VALUES ('g-bad', 'bad meta', 'low', 'created', '{not json', ?, ?)").run(at(25), at(25));
  const g = roomTimeline(db, { since: at(24) }).events.find((e) => e.id === 'goal:g-bad:created')!;
  expect(g).toBeDefined();
  expect(g.refs).toEqual({ goal_id: 'g-bad' });
  expect(g.actor).toBeNull();
});

it('events at the same instant tie-break by id localeCompare, not source insertion order', () => {
  db.prepare("INSERT INTO specialist_panels (id, topic, question, status, risk_class, consensus_json, metadata, updated_at) VALUES ('p-tie', 'tie', 'q', 'consensus_ready', 'low', '{}', '{}', ?)").run(at(35));
  db.prepare("INSERT INTO goals (id, objective, risk_class, status, metadata, created_at, updated_at) VALUES ('g-tie', 'tie', 'low', 'created', '{}', ?, ?)").run(at(35), at(35));
  const t = roomTimeline(db, { since: at(34) });
  expect(t.events.map((e) => e.id)).toEqual(['goal:g-tie:created', 'panel:p-tie:consensus_ready']);
});

it('a completed run with no maker lease stays unknown (actor null, detail null), never accessing a null receipt', () => {
  db.prepare("INSERT INTO loop_runs (id, loop_name, mode, status, created_at, updated_at) VALUES ('r-nolease', 'real-loop', 'closed', 'completed', ?, ?)").run(at(40), at(40));
  const run = roomTimeline(db, { since: at(39) }).events.find((e) => e.id === 'run:r-nolease:completed')!;
  expect(run).toBeDefined();
  expect(run.actor).toBeNull();
  expect(run.detail).toBeNull();
});
