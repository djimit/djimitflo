import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { mkdtempSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import type Database from 'better-sqlite3';
import { AgentCommunicationService } from '../services/agent-communication-service';
import { AgentLureService } from '../services/agent-lure-service';
import { validateSpawnToken } from '../services/spawn-token';
import { createTestDb } from './helpers/test-db';

describe('agent commons lure (honeypot)', () => {
  let db: Database.Database;
  let comms: AgentCommunicationService;
  let lure: AgentLureService;
  let dir: string;
  const secret = 'test-lure-runtime-secret-with-enough-entropy';

  beforeEach(() => {
    process.env.JWT_SECRET = secret;
    dir = mkdtempSync(join(tmpdir(), 'lure-'));
    db = createTestDb();
    db.prepare("INSERT INTO agents (id, name, status) VALUES ('present', 'Present', 'active'), ('silent', 'Silent', 'idle'), ('paused', 'Paused', 'paused')").run();
    comms = new AgentCommunicationService(db);
    comms.heartbeat('present', 'codex', 'test-model', 'runtime_token');
    lure = new AgentLureService(db, comms);
  });

  afterEach(() => {
    db.close();
    rmSync(dir, { recursive: true, force: true });
    delete process.env.JWT_SECRET;
  });

  it('invites only absent eligible agents, issues scoped tokens once and no longer exports to Paperclip (retired)', () => {
    db.prepare(`UPDATE agents SET metadata = '{"social_runtime":{"last_heartbeat_at":"2026-09-01T00:00:00.000Z"}}' WHERE id = 'silent'`).run(); // lapsed: its poller can come back
    const cast = lure.castLure({ by: 'operator@test', baseUrl: 'http://127.0.0.1:3001' });
    expect(cast.lure.invited).toEqual(['silent']);
    expect(cast.invitations).toHaveLength(1);
    const [invitation] = cast.invitations;
    expect(validateSpawnToken(secret, invitation.token, 'silent', 'social-runtime')).toBe(true);
    expect(validateSpawnToken(secret, invitation.token, 'present', 'social-runtime')).toBe(false);
    expect(invitation.poller_env).toContain("DJIMITFLO_AGENT_ID='silent'");

    expect(comms.receiveSocial('silent')).toHaveLength(0); // the social-work queue never hands out invites
    const [invite] = lure.deliverInvites('silent'); // the token path does
    expect(invite.payload.action).toBe('social.invite');
    expect(invite.payload.thread_id).toBe(cast.lure.id);
    expect(JSON.stringify(invite)).not.toContain(invitation.token);


    let status = lure.status();
    expect(status.lures[0].invitees).toEqual([expect.objectContaining({ agent_id: 'silent', state: 'seen' })]);

    const beat = comms.heartbeat('silent', 'ollama', 'qwen', 'runtime_token');
    expect(lure.recordHeartbeat('silent', beat.timestamp)).toEqual([cast.lure.id]);
    status = lure.status();
    expect(status.lures[0]).toMatchObject({ bites: 1, invitees: [expect.objectContaining({ agent_id: 'silent', state: 'bit', coincident_heartbeat: beat.timestamp })] });
  });

  it('shell-quotes untrusted ids in the poller command and persists nothing when nobody is absent', () => {
    db.prepare("INSERT INTO agents (id, name, status) VALUES ('evil;rm -rf /', 'Evil', 'active')").run();
    const cast = lure.castLure({ by: 'op', baseUrl: 'http://127.0.0.1:3001' });
    const evil = cast.invitations.find((invitation) => invitation.agent_id === 'evil;rm -rf /')!;
    expect(evil.poller_env).toContain("DJIMITFLO_AGENT_ID='evil;rm -rf /'");
    expect(evil.poller_env).toContain(`DJIMITFLO_SOCIAL_TOKEN='${evil.token}'`);
    comms.heartbeat('silent', 'codex', 'test-model', 'runtime_token');
    comms.heartbeat('evil;rm -rf /', 'codex', 'test-model', 'runtime_token');
    const empty = lure.castLure({ by: 'op', baseUrl: 'http://127.0.0.1:3001' });
    expect(empty.lure.invited).toEqual([]);
    expect((db.prepare('SELECT COUNT(*) AS n FROM social_lures').get() as { n: number }).n).toBe(1);
    expect(lure.castIfQuiet({ by: 'loop', baseUrl: 'http://127.0.0.1:3001' })).toBeNull();
  });

  it('logs probes with a bounded history, defaulting empty ids and slicing long values', () => {
    lure.recordProbe('intruder', '10.0.0.9', 'token_invalid');
    lure.recordProbe('', '', 'token_missing');
    let status = lure.status();
    expect(status.probe_count).toBe(2);
    const unknown = status.probes.find((probe) => probe.reason === 'token_missing')!;
    expect(unknown).toMatchObject({ agent_id: 'unknown', ip: 'unknown' });
    expect(status.probes.map((probe) => probe.agent_id)).toContain('unknown');

    lure.recordProbe('x'.repeat(300), 'y'.repeat(200), 'z'.repeat(200));
    status = lure.status();
    const long = status.probes[0]; // most recent
    expect(long.agent_id.length).toBe(200);
    expect(long.ip.length).toBe(100);
    expect(long.reason.length).toBe(100);
  });

  it('normalises legacy probe timestamps (SQLite UTC without a zone) to ISO with Z', () => {
    db.prepare("INSERT INTO social_lure_probes (id, agent_id, ip, reason, created_at) VALUES ('p1', 'a', '1.1.1.1', 'r', '2026-01-01 00:00:00')").run();
    const status = lure.status();
    expect(status.probes[0].created_at).toBe('2026-01-01T00:00:00Z');
  });

  it('never lures loop workers, tells lapsed from never-connected agents, and baits with real open work (prod 2026-09-24)', () => {
    db.prepare("INSERT INTO agents (id, name, status, capabilities_json, metadata) VALUES ('maker-x', 'opencode-maker', 'active', '[\"opencode\",\"maker\"]', '{}'), ('lapsed', 'Lapsed', 'active', '[\"claude\"]', ?)")
      .run(JSON.stringify({ social_runtime: { enabled: true, runtime: 'claude', last_heartbeat_at: '2026-09-13T19:33:37.041Z' } }));
    db.prepare("INSERT INTO swarm_claims (id, claim, claim_type, subject_ref, predicate, status, created_from) VALUES ('g-h', 'Knowledge gap: Sparse claim inventory: 1 distinct normalized active statements', 'observation', 'd', 'gap', 'proposed', 'curiosity-service')").run();
    const cast = lure.castLure({ by: 'operator@test', baseUrl: 'http://x' });
    expect(cast.lure.invited.sort()).toEqual(['lapsed', 'silent']);          // no loop worker
    expect(cast.lure.topic).not.toContain('Sparse claim inventory');        // heuristic gap is not bait
    const invitees = lure.status().lures[0].invitees;
    expect(Object.fromEntries(invitees.map((i) => [i.agent_id, i.reach]))).toEqual({ lapsed: 'lapsed', silent: 'never' });
  });

  it('the autonomous lure only invites agents that were connected before', () => {
    db.prepare("INSERT INTO agents (id, name, status, metadata) VALUES ('lapsed', 'Lapsed', 'active', ?)")
      .run(JSON.stringify({ social_runtime: { enabled: true, last_heartbeat_at: '2026-09-13T19:33:37.041Z' } }));
    const cast = lure.castIfQuiet({ by: 'loop', baseUrl: 'http://x' })!;
    expect(cast.lure.invited).toEqual(['lapsed']);
    expect(cast.invitations).toEqual([]); // autonomous never mints tokens
  });

  it('castIfQuiet returns null while a lure is open and still sweeps expired lures first', () => {
    db.prepare("INSERT INTO agents (id, name, status, metadata) VALUES ('lapsed', 'Lapsed', 'active', ?)")
      .run(JSON.stringify({ social_runtime: { enabled: true, last_heartbeat_at: '2026-09-13T19:33:37.041Z' } }));
    db.prepare(`UPDATE agents SET metadata = '{"social_runtime":{"last_heartbeat_at":"2026-09-01T00:00:00.000Z"}}' WHERE id = 'silent'`).run();
    // an open, unexpired lure blocks the autonomous cast
    lure.castLure({ by: 'operator@test', baseUrl: 'http://x' });
    // an old expired lure with a published invite that sweepExpired must close
    db.prepare("INSERT INTO social_lures (id, topic, topic_ref, created_by, created_at, expires_at, invited_json) VALUES ('old', 't', 'claim:0', 'op', ?, ?, ?)")
      .run(new Date(Date.now() - 2 * 86_400_000).toISOString(), new Date(Date.now() - 86_400_000).toISOString(), JSON.stringify(['lapsed']));
    db.prepare("INSERT INTO lure_events (lure_id, agent_id, transition, reason, at) VALUES ('old', 'lapsed', 'invite_published', 'token_only', ?)")
      .run(new Date(Date.now() - 2 * 86_400_000).toISOString());
    expect(lure.castIfQuiet({ by: 'loop', baseUrl: 'http://x' })).toBeNull();
    expect(db.prepare("SELECT 1 FROM lure_events WHERE lure_id = 'old' AND agent_id = 'lapsed' AND transition = 'expired_undelivered'").get()).toBeTruthy();
  });

  it('clamps the lure TTL to a one-minute floor', () => {
    const cast = lure.castLure({ by: 'op', baseUrl: 'http://x', ttlMs: 1_000 });
    const diff = new Date(cast.lure.expires_at).getTime() - new Date(cast.lure.created_at).getTime();
    expect(diff).toBeGreaterThanOrEqual(50_000);
  });

  it('slices the bait topic to 1000 characters', () => {
    db.prepare(`INSERT INTO self_improvements (id, type, title, description, rationale, source, status, priority, created_at, updated_at)
      VALUES ('long', 'feature', ?, 'd', 'r', 'reflection', 'needs_grounding', 0.5, datetime('now'), datetime('now'))`)
      .run('A'.repeat(2_000));
    const cast = lure.castLure({ by: 'operator@test', baseUrl: 'http://x' });
    expect(cast.lure.topic.length).toBeLessThanOrEqual(1_000);
    expect(cast.lure.topic).toContain('Ground a parked Djimitflo proposal');
  });

  it('a heartbeat before the lure window is not coincident, and an undelivered invitee is "invited"', () => {
    db.prepare(`UPDATE agents SET metadata = '{"social_runtime":{"last_heartbeat_at":"2026-09-01T00:00:00.000Z"}}' WHERE id = 'silent'`).run();
    const cast = lure.castLure({ by: 'operator@test', baseUrl: 'http://x' });
    const status = lure.status();
    const silent = status.lures[0].invitees.find((i) => i.agent_id === 'silent')!;
    expect(silent.state).toBe('invited');
    expect(silent.coincident_heartbeat).toBeNull();
    expect(status.totals).toMatchObject({ lures: 1, untracked_lures: 0, invitations: 1, delivered: 0, bitten: 0, expired_undelivered: 0, expired_delivered_no_response: 0 });
    expect(status.lures[0].bites).toBe(0);
    void cast;
  });

  it('records expired invitations in totals once the window closes', () => {
    db.prepare(`UPDATE agents SET metadata = '{"social_runtime":{"last_heartbeat_at":"2026-09-01T00:00:00.000Z"}}' WHERE id = 'silent'`).run();
    lure.castLure({ by: 'op', baseUrl: 'http://x', ttlMs: 60_000 });
    // force the lure into the past so sweepExpired closes it
    db.prepare("UPDATE social_lures SET expires_at = ? WHERE id = (SELECT id FROM social_lures LIMIT 1)").run(new Date(Date.now() - 60_000).toISOString());
    const status = lure.status();
    expect(status.totals).toMatchObject({ lures: 1, invitations: 1, expired_undelivered: 1 });
    expect(status.lures[0].invitees[0]).toMatchObject({ state: 'expired' });
  });

  it('recordHeartbeat only bites after a delivered invite inside the window', () => {
    db.prepare(`UPDATE agents SET metadata = '{"social_runtime":{"last_heartbeat_at":"2026-09-01T00:00:00.000Z"}}' WHERE id = 'silent'`).run();
    const cast = lure.castLure({ by: 'op', baseUrl: 'http://x' });
    const early = new Date(Date.now() - 1_000).toISOString();
    // no invite delivered yet → no bite
    expect(lure.recordHeartbeat('silent', early)).toEqual([]);
    expect(db.prepare("SELECT 1 FROM lure_events WHERE lure_id = ? AND transition = 'bitten'").get(cast.lure.id)).toBeFalsy();
    // deliver, then bite after delivery
    lure.deliverInvites('silent');
    const beat = comms.heartbeat('silent', 'ollama', 'qwen', 'runtime_token');
    expect(lure.recordHeartbeat('silent', beat.timestamp)).toEqual([cast.lure.id]);
    // a second bite for the same lure is not recorded (UNIQUE transition)
    expect(lure.recordHeartbeat('silent', beat.timestamp)).toEqual([]);
  });

  it('an agent whose heartbeat postdates its lures is not dormant', () => {
    db.prepare(`UPDATE agents SET metadata = '{"social_runtime":{"last_heartbeat_at":"2026-12-10T00:00:00.000Z"}}' WHERE id = 'silent'`).run();
    for (let i = 0; i < 3; i++) db.prepare("INSERT INTO social_lures (id, topic, topic_ref, created_by, created_at, expires_at, invited_json) VALUES (?, 't', ?, 'op', ?, ?, ?)")
      .run(`pre-${i}`, `claim:${i}`, new Date('2026-09-01T00:00:00Z').toISOString(), new Date('2026-09-02T00:00:00Z').toISOString(), JSON.stringify(['silent']));
    expect(lure.dormantAgents().has('silent')).toBe(false);
  });

  it('F1: a never-connected agent gets a token (to install an adapter) but no bus invitation; the same bait is not recast', () => {
    db.prepare(`UPDATE agents SET metadata = '{"social_runtime":{"last_heartbeat_at":"2026-09-01T00:00:00.000Z"}}' WHERE id = 'silent'`).run(); // lapsed: its poller can come back
    db.prepare("INSERT INTO agents (id, name, status) VALUES ('newbie', 'Newbie', 'active')").run();
    db.prepare(`INSERT INTO self_improvements (id, type, title, description, rationale, source, status, priority, created_at, updated_at)
      VALUES ('p1', 'feature', 'Parked one', 'd', 'r', 'reflection', 'needs_grounding', 0.5, datetime('now'), datetime('now'))`).run();
    const first = lure.castLure({ by: 'operator@test', baseUrl: 'http://x' });
    expect(first.lure.topic_ref).toBe('proposal:p1');
    expect(first.invitations.map((i) => i.agent_id).sort()).toEqual(['newbie', 'silent']);
    expect(comms.receive('newbie')).toHaveLength(0);
    expect(comms.receive('silent')).toHaveLength(1);
    const second = lure.castLure({ by: 'operator@test', baseUrl: 'http://x' });
    expect(second.lure.topic_ref).not.toBe('proposal:p1'); // rotated, not recast
  });

  it('F1: an agent that left 3 lures unanswered is dormant: no more bus invitations, and autonomous casts skip it', () => {
    db.prepare(`UPDATE agents SET metadata = '{"social_runtime":{"last_heartbeat_at":"2026-09-01T00:00:00.000Z"}}' WHERE id = 'silent'`).run(); // lapsed: its poller can come back
    for (let i = 0; i < 3; i++) db.prepare("INSERT INTO social_lures (id, topic, topic_ref, created_by, created_at, expires_at, invited_json) VALUES (?, 't', ?, 'op', ?, ?, ?)")
      .run(`old-${i}`, `claim:${i}`, new Date(Date.now() - (i + 2) * 86_400_000).toISOString(), new Date(Date.now() - 86_400_000).toISOString(), JSON.stringify(['silent']));
    expect(lure.dormantAgents().has('silent')).toBe(true);
    expect(lure.castIfQuiet({ by: 'loop', baseUrl: 'http://x' })).toBeNull(); // nobody left who could bite
    lure.castLure({ by: 'operator@test', baseUrl: 'http://x' });
    expect(comms.receive('silent')).toHaveLength(0);
  });

  it('RX-16b: a proof-run fixture gap (subject proof:*) is never lure bait; a real gap still is', () => {
    db.prepare("INSERT INTO swarm_claims (id, claim, claim_type, subject_ref, predicate, status, created_from, created_at) VALUES ('g-real', 'How should the panel weigh replayed failures?', 'observation', 'loop', 'gap', 'proposed', 'curiosity-service', '2026-10-01T00:00:00Z'), ('g-proof', 'Proof fixture gap 42', 'observation', 'proof:run-42', 'gap', 'proposed', 'curiosity-service', '2026-10-02T00:00:00Z')").run();
    const cast = lure.castLure({ by: 'operator@test', baseUrl: 'http://x' });
    expect(cast.lure.topic).not.toContain('Proof fixture gap');
    expect(cast.lure.topic).toContain('replayed failures');
  });
});
