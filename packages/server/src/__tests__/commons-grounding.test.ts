import { contributionReview } from '../services/commons-contribution-review';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { execFileSync } from 'child_process';
import { afterEach, beforeEach, expect, it } from 'vitest';
import Database from 'better-sqlite3';
import { schema } from '../database/schema';
import { runMigrations } from '../database/migrate';
import { AgentCommunicationService } from '../services/agent-communication-service';
import { candidateFiles, parseGrounding, pickGroundingTopic, recordCommonsGrounding, signalSeedFile, validateGrounding } from '../services/commons-grounding';

let db: Database.Database; let root: string;
const env = { ...process.env };
const write = (rel: string, body: string) => { fs.mkdirSync(path.dirname(path.join(root, rel)), { recursive: true }); fs.writeFileSync(path.join(root, rel), body); };
const park = (id: string, title: string, description: string) => db.prepare(`INSERT INTO self_improvements (id, type, title, description, rationale, source, status, priority, evidence_refs_json, created_at, updated_at)
  VALUES (?, 'feature', ?, ?, 'r', 'reflection', 'needs_grounding', 0.5, '["reflection:x"]', ?, ?)`).run(id, title, description, new Date().toISOString(), new Date().toISOString());

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'grounding-'));
  execFileSync('git', ['init', '-q', root]);
  write('packages/server/src/services/queue-hygiene-service.ts', 'export function sweepZombies() { /* stale runs */ }\n');
  write('packages/server/src/services/other.ts', 'export const unrelated = 1;\n');
  write('packages/server/src/middleware/auth.ts', 'export const sweepZombies = 0;\n');
  execFileSync('git', ['-C', root, 'add', '.']);
  db = new Database(':memory:'); db.exec(schema); runMigrations(db);
  new AgentCommunicationService(db); // creates agent_messages
  process.env.LOOP_REPOSITORY_PATH = root;
});
afterEach(() => { db.close(); process.env = { ...env }; });

it('finds candidate files by distinctive words, never tests or sensitive paths', () => {
  expect(candidateFiles('Make sweepZombies close stale runs', root)).toEqual(['packages/server/src/services/queue-hygiene-service.ts']);
  expect(candidateFiles('xyzzy plugh frobnicate', root)).toEqual([]);
});

it('parses the last TARGET/TEST lines and validates them in code', () => {
  expect(parseGrounding('first TARGET: a.ts\n...\nTARGET: `packages/x.ts`\nTEST: packages/server/src/__tests__/x.test.ts')).toEqual({ target: 'packages/x.ts', test: 'packages/server/src/__tests__/x.test.ts' });
  const target = 'packages/server/src/services/queue-hygiene-service.ts';
  expect(validateGrounding({ target, test: 'packages/server/src/__tests__/queue-hygiene.test.ts' }, root).valid).toBe(true); // new test file is fine
  expect(validateGrounding({ target: 'packages/nope.ts', test: 'x' }, root).reason).toBe('target not found: packages/nope.ts');
  expect(validateGrounding({ target: 'packages/server/src/middleware/auth.ts', test: 'packages/server/src/__tests__/a.test.ts' }, root).valid).toBe(false);
  expect(validateGrounding({ target: '../../etc/passwd', test: 'x' }, root).valid).toBe(false);
  expect(validateGrounding({ target, test: 'scripts/run.sh' }, root).valid).toBe(false);
  expect(validateGrounding({ target: 'none' }, root).reason).toBe('no target');
});

it.each([
  ['shadow', 'shadow', 'no', true],
  ['enforce', 'shadow', 'no', true],
  ['shadow', 'enforce', 'no', true],
  ['off', 'enforce', 'no', true],
  ['enforce', 'enforce', 'uncertain', true],
  ['enforce', 'enforce', 'no', false],
] as const)('agenda eligibility for current %s, stored %s, decision %s', (current, stored, decision, eligible) => {
  process.env.TYPESAFE_REFLECTION_TRIAGE_MODE = current;
  park('p-kb', 'Close orphaned runs', 'sweepZombies should close stale running runs');
  expect(pickGroundingTopic(db, root)?.topicRef).toBe('proposal:p-kb');
  db.prepare(`INSERT INTO judgments (id, judgment, subject_type, subject_id, state_hash, mode, decision, reason, created_at)
    VALUES ('j', 'reflection_triage', 'self_improvement', 'p-kb', 'h', ?, ?, 'jev=other_system conf=0.90', ?)`)
    .run(stored, decision, new Date().toISOString());
  expect(pickGroundingTopic(db, root)?.topicRef).toBe(eligible ? 'proposal:p-kb' : undefined);
});

it('picks a parked proposal the code search can place', () => {
  park('p-1', 'Close orphaned runs', 'sweepZombies should close stale running runs');
  const t = pickGroundingTopic(db, root)!;
  expect(t.topicRef).toBe('proposal:p-1');
  expect(t.evidence).toEqual(['proposal:p-1', 'file:packages/server/src/services/queue-hygiene-service.ts']);
  expect(t.contexts[0]).toContain('TARGET: <repo path>');
});

it('records a grounding in shadow; with COMMONS_GROUNDING_APPLY a valid one becomes one grounded refinement for the panel', () => {
  park('p-1', 'Close orphaned runs', 'sweepZombies should close stale running runs');
  const text = 'Belongs in the reaper.\nTARGET: packages/server/src/services/queue-hygiene-service.ts\nTEST: packages/server/src/__tests__/zombie-reaper.test.ts';
  expect(recordCommonsGrounding(db, 'p-1', 'm1', text, root)).toEqual({ valid: true, refinementId: null });
  expect(db.prepare("SELECT mode, decision FROM judgments WHERE judgment = 'commons_grounding'").get()).toEqual({ mode: 'shadow', decision: 'yes' });
  expect(db.prepare('SELECT COUNT(*) AS n FROM self_improvements').get()).toEqual({ n: 1 });

  process.env.COMMONS_GROUNDING_APPLY = 'true';
  const { refinementId } = recordCommonsGrounding(db, 'p-1', 'm2', text, root);
  const r = db.prepare('SELECT status, source, panel_id, grounding_json, refined_from_id FROM self_improvements WHERE id = ?').get(refinementId) as Record<string, string>;
  expect(r).toMatchObject({ status: 'proposed', source: 'refinement', refined_from_id: 'p-1' });
  expect(r.panel_id).toBeTruthy();
  expect(JSON.parse(r.grounding_json)).toMatchObject({ target: 'packages/server/src/services/queue-hygiene-service.ts', acceptanceTest: 'packages/server/src/__tests__/zombie-reaper.test.ts', derived: false });
  expect(recordCommonsGrounding(db, 'p-1', 'm3', text, root).refinementId).toBeNull(); // one refinement per original
});

it('end to end: a grounding round asks for TARGET/TEST and its learning makes no new proposal', () => {
  process.env.COMMONS_AGENDA_GROUNDING = 'true';
  park('p-1', 'Close orphaned runs', 'sweepZombies should close stale running runs');
  db.prepare(`INSERT INTO agents (id, name, description, status, capabilities) VALUES ('agent-a', 'A', 'a', 'active', '["security"]'), ('agent-b', 'B', 'b', 'active', '["ux"]')`).run();
  const comms = new AgentCommunicationService(db);
  comms.heartbeat('agent-a', 'codex', 'm', 'runtime_token'); comms.heartbeat('agent-b', 'opencode', 'm', 'runtime_token');
  expect(comms.socialize(0).topic).toBe('Ground parked proposal: Close orphaned runs');
  const [q] = comms.receiveSocial('agent-b');
  expect(q.payload.context).toContain('TARGET: <repo path>');
  const reply = { answer: 'The reaper. TARGET: packages/server/src/services/queue-hygiene-service.ts', uncertainty: 'u', falsifiable_next_step: 'TEST: packages/server/src/__tests__/zombie-reaper.test.ts',
    creative_alternative: 'c', stop_condition: 's', runtime: 'opencode', model_id: 'm', ecosystem_component: 'Djimitflo', proposed_improvement: 'Reap orphaned runs.', delivery_lease_token: q.deliveryLeaseToken };
  const response = comms.respondSocial('agent-b', q.id, reply);
  const peer = comms.receiveSocial('agent-a').find((m) => m.id === response.message.id)!;
  const learning = comms.respondSocial('agent-a', peer.id, { ...reply, delivery_lease_token: peer.deliveryLeaseToken });
  expect(learning.message.payload.params.improvement_id).toBe('p-1');
  expect(db.prepare('SELECT COUNT(*) AS n FROM self_improvements').get()).toEqual({ n: 1 }); // no proposal about the proposal
  expect(db.prepare("SELECT decision FROM judgments WHERE judgment = 'commons_grounding'").get()).toEqual({ decision: 'yes' });
  // G10i: reputation from outcomes, per agent
  expect(comms.listSocialCommons().stats?.guild).toEqual([{ agent: 'agent-a', groundings: 1, valid: 1, verified: 0 }]);
});

it('failure and grounding topics alternate, so a failure backlog cannot starve grounding', () => {
  process.env.COMMONS_AGENDA_GROUNDING = 'true'; process.env.COMMONS_AGENDA_FROM_FAILURES = 'true';
  park('p-1', 'Close orphaned runs', 'sweepZombies should close stale running runs');
  const now = new Date().toISOString();
  for (const id of ['r1', 'r2']) {
    db.prepare(`INSERT INTO loop_runs (id, loop_name, mode, status, gates_json, created_at, updated_at) VALUES (?, 'doc-drift-and-small-fix-loop', 'closed', 'blocked', ?, ?, ?)`)
      .run(id, JSON.stringify([{ name: id === 'r1' ? 'checker_verdict' : 'maker_completion', status: 'fail' }]), now, now);
    db.prepare(`INSERT INTO judgments (id, judgment, subject_type, subject_id, state_hash, mode, decision, reason, created_at) VALUES (?, 'failure_cause', 'loop_run', ?, 'h', 'shadow', 'yes', 'cause=infra conf=0.9 platform_fault=0.9', ?)`).run(`j-${id}`, id, now);
  }
  db.prepare(`INSERT INTO agents (id, name, description, status, capabilities) VALUES ('agent-a', 'A', 'a', 'active', '["security"]'), ('agent-b', 'B', 'b', 'active', '["ux"]')`).run();
  const comms = new AgentCommunicationService(db);
  comms.heartbeat('agent-a', 'codex', 'm', 'runtime_token'); comms.heartbeat('agent-b', 'opencode', 'm', 'runtime_token');
  const refs = [0, 1, 2].map(() => comms.socialize(0).messages[0].payload.params.topic_ref as string);
  expect(refs.map((r) => r.split(':')[0])).toEqual(['run', 'proposal', 'run']);
});

it('K3: wiki pages that cite a candidate file join the evidence and the question', () => {
  write('openwiki/operations/hygiene.md', '---\ntype: concept\nsources:\n  - id: s1\n    resource: repo://packages/server/src/services/queue-hygiene-service.ts\n---\n# Hygiene\n');
  write('openwiki/concepts/other.md', '---\nsources:\n  - id: s2\n    resource: repo://packages/server/src/services/other.ts\n---\n# Other\n');
  park('p-1', 'Close orphaned runs', 'sweepZombies should close stale running runs');
  const t = pickGroundingTopic(db, root)!;
  expect(t.evidence).toContain('wiki:openwiki/operations/hygiene.md');
  expect(t.evidence).not.toContain('wiki:openwiki/concepts/other.md');
  expect(t.contexts[0]).toContain('The project wiki explains them in: openwiki/operations/hygiene.md');
});

it('strips prose punctuation after a path, and reads TARGET/TEST from the peer response when the learning omits them (prod 2026-09-25)', () => {
  expect(parseGrounding('TARGET: none,').target).toBe('none');
  expect(parseGrounding("TARGET: none'").target).toBe('none'); // prod 2026-09-25 02:11Z
  expect(parseGrounding('TARGET: packages/x.ts. TEST: packages/server/src/__tests__/x.test.ts)')).toEqual({ target: 'packages/x.ts', test: 'packages/server/src/__tests__/x.test.ts' });

  process.env.COMMONS_AGENDA_GROUNDING = 'true';
  park('p-1', 'Close orphaned runs', 'sweepZombies should close stale running runs');
  db.prepare(`INSERT INTO agents (id, name, description, status, capabilities) VALUES ('agent-a', 'A', 'a', 'active', '["security"]'), ('agent-b', 'B', 'b', 'active', '["ux"]')`).run();
  const comms = new AgentCommunicationService(db);
  comms.heartbeat('agent-a', 'codex', 'm', 'runtime_token'); comms.heartbeat('agent-b', 'opencode', 'm', 'runtime_token');
  comms.socialize(0);
  const [q] = comms.receiveSocial('agent-b');
  expect(q.payload.context).toContain('a NEW file under packages/server/src/__tests__/');
  const base = { uncertainty: 'u', creative_alternative: 'c', stop_condition: 's', runtime: 'opencode', model_id: 'm', ecosystem_component: 'Djimitflo', proposed_improvement: 'Reap orphaned runs.' };
  const response = comms.respondSocial('agent-b', q.id, { ...base, answer: 'The reaper. TARGET: packages/server/src/services/queue-hygiene-service.ts', falsifiable_next_step: 'TEST: packages/server/src/__tests__/zombie-reaper.test.ts', delivery_lease_token: q.deliveryLeaseToken });
  const peer = comms.receiveSocial('agent-a').find((m) => m.id === response.message.id)!;
  comms.respondSocial('agent-a', peer.id, { ...base, answer: 'Agreed with the peer.', falsifiable_next_step: 'Run it.', delivery_lease_token: peer.deliveryLeaseToken });
  expect(db.prepare("SELECT decision, reason FROM judgments WHERE judgment = 'commons_grounding'").get())
    .toEqual({ decision: 'yes', reason: 'target=packages/server/src/services/queue-hygiene-service.ts test=packages/server/src/__tests__/zombie-reaper.test.ts' });
});

it('a huge core file is too broad to be a grounding target', () => {
  write('packages/server/src/services/loop-core.ts', 'export const x = 1;\n'.repeat(900));
  expect(validateGrounding({ target: 'packages/server/src/services/loop-core.ts', test: 'packages/server/src/__tests__/loop-core.test.ts' }, root))
    .toEqual({ valid: false, reason: 'target too broad (901 lines): packages/server/src/services/loop-core.ts' });
});

it('never offers a file too broad to be a target as a candidate', () => {
  write('packages/server/src/services/huge-sweepZombies.ts', 'sweepZombies\n'.repeat(900));
  execFileSync('git', ['-C', root, 'add', '.']);
  expect(candidateFiles('Make sweepZombies close stale runs', root)).toEqual(['packages/server/src/services/queue-hygiene-service.ts']);
});

it('a signal proposal is offered the file that writes its kind of record first (prod 2026-11-30: it got a scanner and picked it)', () => {
  const SIG = 'ab'.repeat(12);
  write('packages/server/src/services/lease-failure.ts', 'export const failure = 1;\n');
  write('packages/server/src/services/shipped-code-scan.ts', 'export const contentHash = "content-hash instrumentation";\n');
  execFileSync('git', ['-C', root, 'add', '.']);
  const card = (signature: string, source: string, mode: string) => db.prepare("INSERT INTO judgments (id, judgment, subject_type, subject_id, state_hash, mode, decision, reason, answers_json, created_at) VALUES (?, 'commons_signal', 'signal', ?, 'h', ?, 'card', 'r', ?, ?)")
    .run(`c-${signature}-${mode}`, signature, mode, JSON.stringify({ signature, source }), new Date().toISOString());
  card(SIG, 'trace', 'on');
  db.prepare(`INSERT INTO self_improvements (id, type, title, description, rationale, source, status, priority, evidence_refs_json, created_at, updated_at)
    VALUES ('sig-1', 'bug_fix', 'Causal-Trace Anchor', 'the failure record must include a content-hash; add instrumentation', 'r', 'reflection', 'needs_grounding', 0.5, ?, ?, ?)`)
    .run(JSON.stringify(['reflection:x', `signal:${SIG}`]), new Date().toISOString(), new Date().toISOString());
  const topic = pickGroundingTopic(db, root)!;
  expect(topic.evidence.slice(0, 3)).toEqual(['proposal:sig-1', 'file:packages/server/src/services/lease-failure.ts', 'file:packages/server/src/services/shipped-code-scan.ts']);
  expect(topic.contexts[0]).toContain('candidate files: packages/server/src/services/lease-failure.ts, packages/server/src/services/shipped-code-scan.ts');

  expect(signalSeedFile(db, JSON.stringify([`signal:${SIG}`]), root)).toBe('packages/server/src/services/lease-failure.ts');
  // not a signal proposal, no card in `on`, a source without one focused writer, a missing or too broad file: the keyword search only
  expect(signalSeedFile(db, '["reflection:x"]', root)).toBeNull();
  expect(signalSeedFile(db, 'not json', root)).toBeNull();
  card('cd'.repeat(12), 'trace', 'shadow');
  expect(signalSeedFile(db, JSON.stringify([`signal:${'cd'.repeat(12)}`]), root)).toBeNull();
  card('ef'.repeat(12), 'loop', 'on');
  expect(signalSeedFile(db, JSON.stringify([`signal:${'ef'.repeat(12)}`]), root)).toBeNull();
  card('12'.repeat(12), 'memory', 'on');
  expect(signalSeedFile(db, JSON.stringify([`signal:${'12'.repeat(12)}`]), root)).toBeNull(); // memory-candidate-service.ts is not in this checkout
  // a proposal whose words match no file is still offered its source's file, instead of being skipped by every round
  write('packages/server/src/services/agent-connection-state.ts', 'export const state = 1;\n');
  card('34'.repeat(12), 'commons', 'on');
  db.prepare(`INSERT INTO self_improvements (id, type, title, description, rationale, source, status, priority, evidence_refs_json, created_at, updated_at)
    VALUES ('sig-2', 'bug_fix', 'Zzqx anchor', 'qqvvzz poll-cadence', 'r', 'reflection', 'needs_grounding', 0.5, ?, ?, ?)`)
    .run(JSON.stringify([`signal:${'34'.repeat(12)}`]), new Date(Date.now() + 1000).toISOString(), new Date().toISOString());
  expect(pickGroundingTopic(db, root)!.evidence).toEqual(['proposal:sig-2', 'file:packages/server/src/services/agent-connection-state.ts']);
  write('packages/server/src/services/lease-failure.ts', 'x\n'.repeat(900));
  expect(signalSeedFile(db, JSON.stringify([`signal:${SIG}`]), root)).toBeNull();
});

it('a signal proposal the keyword search cannot place is still offered its writer', () => {
  write('packages/server/src/services/lease-failure.ts', 'export const failure = 1;\n');
  execFileSync('git', ['-C', root, 'add', '.']);
  db.prepare("INSERT INTO judgments (id, judgment, subject_type, subject_id, state_hash, mode, decision, reason, answers_json, created_at) VALUES ('c', 'commons_signal', 'signal', ?, 'h', 'on', 'card', 'r', ?, ?)")
    .run('ab'.repeat(12), JSON.stringify({ source: 'trace' }), new Date().toISOString());
  db.prepare(`INSERT INTO self_improvements (id, type, title, description, rationale, source, status, priority, evidence_refs_json, created_at, updated_at)
    VALUES ('sig-2', 'bug_fix', 'xyzzy plugh', 'frobnicate', 'r', 'reflection', 'needs_grounding', 0.5, ?, ?, ?)`).run(JSON.stringify([`signal:${'ab'.repeat(12)}`]), new Date().toISOString(), new Date().toISOString());
  expect(pickGroundingTopic(db, root)!.evidence).toEqual(['proposal:sig-2', 'file:packages/server/src/services/lease-failure.ts']);
});

it('the TEST line is a path: "Falsifiable test: constructing…" in the prose is not the test file (prod 2026-11-30)', () => {
  expect(parseGrounding('TARGET: packages/a.ts\nTEST: packages/server/src/__tests__/a.test.ts\nFalsifiable test: constructing two records must differ')).toEqual({ target: 'packages/a.ts', test: 'packages/server/src/__tests__/a.test.ts' });
  expect(parseGrounding('TARGET: packages/a.ts. Falsifiable test: constructing two records')).toEqual({ target: 'packages/a.ts', test: 'constructing' }); // no path anywhere: the last match stands, and validation refuses it
  expect(parseGrounding('TEST: packages/server/src/__tests__/a.test.ts\nTEST: packages/server/src/__tests__/b.test.ts').test).toBe('packages/server/src/__tests__/b.test.ts');
});

it('uses the latest enforced decision and ignores a newer shadow row', () => {
  process.env.TYPESAFE_REFLECTION_TRIAGE_MODE = 'enforce';
  park('p', 'Orphan runs', 'sweepZombies should close stale runs');
  const add = db.prepare(`INSERT INTO judgments (id, judgment, subject_type, subject_id, state_hash, mode, decision, reason, created_at)
    VALUES (?, 'reflection_triage', 'self_improvement', 'p', 'h', ?, ?, ?, ?)`);
  add.run('j1', 'enforce', 'no', 'jev=other_system', '2026-01-01T00:00:00Z');
  expect(pickGroundingTopic(db, root)).toBeNull();
  add.run('j2', 'enforce', 'yes', 'jev=djimitflo_change', '2026-01-02T00:00:00Z');
  add.run('j3', 'shadow', 'no', 'jev=aspiration', '2026-01-03T00:00:00Z');
  expect(pickGroundingTopic(db, root)?.topicRef).toBe('proposal:p');
});

it('does not depend on a judgments table when triage is off', () => {
  process.env.TYPESAFE_REFLECTION_TRIAGE_MODE = 'off';
  park('p', 'Orphan runs', 'sweepZombies should close stale runs');
  db.exec('DROP TABLE judgments');
  expect(pickGroundingTopic(db, root)?.topicRef).toBe('proposal:p');
});

it('strict offline search distinguishes a failed checkout from a real miss', () => {
  expect(() => candidateFiles('sweepZombies', path.join(root,'missing'), 5, 'strict')).toThrow('incomplete');
  expect(candidateFiles('sweepZombies', path.join(root,'missing'))).toEqual([]);
  expect(candidateFiles('sweepZombies', root, 5, 'strict')).toEqual(candidateFiles('sweepZombies', root));
  expect(candidateFiles('absentSymbol', root, 5, 'strict')).toEqual([]);
});

it('observes repeated misses without suppressing a later hit or changing a topic', () => {
  park('sample', 'privateUnmatchedSymbol', '');
  process.env.COMMONS_CONTRIBUTION_REVIEW_MODE = 'off';
  expect(pickGroundingTopic(db,root)).toBeNull();
  process.env.COMMONS_CONTRIBUTION_REVIEW_MODE = 'shadow';
  expect(contributionReview(db)?.agenda).toBeNull();
  const before = db.prepare('SELECT total_changes() n').get();
  expect(pickGroundingTopic(db,root)).toBeNull();
  expect(pickGroundingTopic(db,root)).toBeNull();
  write('packages/server/src/services/new.ts','export const privateUnmatchedSymbol = 1;');
  execFileSync('git',['-C',root,'add','.']);
  const actual = pickGroundingTopic(db,root);
  expect(actual?.topicRef).toBe('proposal:sample');
  const stats = contributionReview(db)?.agenda;
  expect(stats).toMatchObject({searches:3, repeats:1, recovered:1, incomplete:0});
  expect(JSON.stringify(stats)).not.toContain('privateUnmatchedSymbol');
  expect(db.prepare('SELECT total_changes() n').get()).toEqual(before);
  process.env.COMMONS_CONTRIBUTION_REVIEW_MODE = 'off';
  expect(pickGroundingTopic(db,root)).toEqual(actual);
});

it('does not count failed git searches as reusable misses', () => {
  process.env.COMMONS_CONTRIBUTION_REVIEW_MODE = 'shadow';
  park('sample', 'unmatchedSymbol', '');
  for (let i=0;i<2;i++) pickGroundingTopic(db,path.join(root,'missing'));
  expect(contributionReview(db)?.agenda).toMatchObject({searches:2,repeats:0,incomplete:2});
});
