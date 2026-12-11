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
    ['run', 'completed'], ['goal', 'completed'], ['panel', 'goal_authorized: goal'], ['proposal', 'executing'], ['message', 'learning'], ['message', 'question'], ['signal_card', 'card (shadow)'],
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

it('shows actual approved task progress through its owned lease, including changes after the goal cursor', () => {
  db.exec(`INSERT INTO tasks (id,title,description,status,priority,risk_level,execution_mode)
    VALUES ('task','t','t','running','low','low','local');
    INSERT INTO approvals (id,task_id,status,risk_level,request_type,request_message,request_data)
    VALUES ('a','task','approved','low','tool_call','m','{}');`);
  db.prepare("UPDATE tasks SET updated_at=? WHERE id='task'").run(at(10));
  db.prepare("UPDATE goals SET status='blocked',metadata=? WHERE id='g1'")
    .run(JSON.stringify({ awaiting_approval: { approval_id: 'a', lease_id: 'mk', run_id: 'r1' } }));
  db.prepare("UPDATE worker_leases SET metadata=? WHERE id='mk'").run(JSON.stringify({ execution_task_id: 'task' }));
  const progress = () => roomTimeline(db, { since: at(9), ref: 'p1' }).events.filter(e => e.title === 'Goal continuation');
  expect(progress()).toMatchObject([{ at: at(10), state: 'approval approved · task running', refs: { goal_id: 'g1', run_id: 'r1' } }]);
  for (const ref of ['task', 'mk']) {
    expect(roomTimeline(db, { since: at(9), ref }).events).toEqual(progress());
  }
  db.prepare("UPDATE worker_leases SET metadata=? WHERE id='mk'").run(JSON.stringify({ execution_task_id: 'other', approval_id: 'a' }));
  expect(progress()).toEqual([]);
});

it('separates a completed maker task with a timed-out check from technical maker failure', () => {
  db.exec(`INSERT INTO tasks (id,title,description,status,priority,risk_level,execution_mode)
    VALUES ('task','t','t','completed','low','low','local')`);
  db.prepare("UPDATE worker_leases SET status='failed',metadata=?,updated_at=? WHERE id='mk'").run(JSON.stringify({
    execution_task_id: 'task', deterministic_checks: [{ name: 'test:changed', status: 'fail', timed_out: true }]
  }), at(12));
  expect(roomTimeline(db, { ref: 'p1', since: at(11) }).events).toMatchObject([
    { kind: 'run', state: 'verification_timeout', detail: 'test:changed', refs: { run_id: 'r1' } }
  ]);
  db.exec("UPDATE worker_leases SET metadata=json_set(metadata,'$.deterministic_checks','[broken') WHERE id='mk'");
  expect(roomTimeline(db, { ref: 'p1', since: at(11) }).events).toEqual([]);
  db.prepare("UPDATE worker_leases SET metadata=? WHERE id='mk'").run(JSON.stringify({
    execution_task_id: 'task', deterministic_checks: [null, 'legacy', { name: 'test:changed', status: 'fail', timed_out: true }]
  }));
  db.exec("UPDATE tasks SET status='failed' WHERE id='task'");
  expect(roomTimeline(db, { ref: 'p1', since: at(11) }).events).toEqual([]);
});

it('follows exactly one completed task or maker lease among sibling verifier timeouts', () => {
  for (const suffix of ['a', 'b']) {
    const task = 'task-' + suffix;
    db.prepare(`INSERT INTO tasks (id,title,description,status,priority,risk_level,execution_mode)
      VALUES (?,'t','t','completed','low','low','local')`).run(task);
    db.prepare(`INSERT INTO worker_leases (id,loop_run_id,role,runtime,status,metadata,updated_at)
      VALUES (?,'r1','maker','opencode','failed',?,?)`).run('lease-' + suffix, JSON.stringify({
        execution_task_id: task, deterministic_checks: [{ name: 'lint', status: 'fail', timed_out: true }]
      }), at(12));
  }
  for (const ref of ['task-b', 'lease-b']) {
    expect(roomTimeline(db, { ref }).events.map(e => e.id)).toEqual(['verification_timeout:lease-b']);
  }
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
