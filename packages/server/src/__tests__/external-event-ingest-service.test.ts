import { afterEach, describe, expect, it, vi } from 'vitest';
import Database from 'better-sqlite3';
import { schema } from '../database/schema';
import { runMigrations, runPreSchemaMigrations } from '../database/migrate';
import { ExternalEventIngestService } from '../services/external-event-ingest-service';
import { FrontierExpertRegistryService } from '../services/frontier-expert-registry-service';

describe('ExternalEventIngestService', () => {
  afterEach(() => vi.unstubAllGlobals());

  function createDb(): Database.Database {
    const db = new Database(':memory:');
    runPreSchemaMigrations(db);
    db.exec(schema);
    runMigrations(db);
    return db;
  }

  it('preserves event time and rejects ambiguous versions without discarding the event', async () => {
    const db = createDb();
    const timestamp = '2026-01-02T03:04:05Z';
    const occurred = '2026-01-01T03:04:05Z';
    const events = ['0', '-1', '1.5', '9007199254740992', '1'].map((version, i) => ({
      _id: String(i), event_type: 'agent.note', source: 'fixture', aggregate_version: version,
      timestamp, occurred_at: i === 4 ? occurred : undefined,
    }));
    vi.stubGlobal('fetch', async () => new Response(JSON.stringify({ events })));
    try {
      expect(await new ExternalEventIngestService(db, 'http://event-bus', 'djimit.events').pollOnce()).toBe(5);
      const rows = db.prepare('SELECT aggregate_version, occurred_at FROM external_events ORDER BY id').all();
      expect(rows).toEqual([
        ...Array(4).fill({ aggregate_version: null, occurred_at: timestamp }),
        { aggregate_version: 1, occurred_at: occurred },
      ]);
    } finally { db.close(); }
  });

  it('rolls back a mixed intake batch on storage failure and reconstructs candidate risk and context on replay', async () => {
    const db = createDb();
    vi.stubEnv('EVE_V_TENDER_INTAKE', 'on');
    const events = ['critical', 'low', 'high', 'unrated', 'tender'].map((severity, i) => ({
      _id: String(i + 1), source: 'fixture', event_type: severity === 'tender' ? 'eve-v.tender' : 'roborev.finding',
      task_title: '  Item ' + i + '  ', dedupe_key: 'item-' + i, severity, match_score: '5',
      context: i % 2 ? 'full context' : '  ', task_type: i === 0 ? 'review_fix' : 'research',
    }));
    vi.stubGlobal('fetch', async () => new Response(JSON.stringify({ events })));
    const service = new ExternalEventIngestService(db, 'http://event-bus', 'fixture');
    try {
      db.exec(`CREATE TRIGGER unavailable BEFORE INSERT ON work_items WHEN NEW.source = 'eve-v-tender'
        BEGIN SELECT RAISE(ABORT, 'fixture unavailable'); END`);
      await expect(service.pollOnce()).rejects.toThrow('fixture unavailable');
      expect(db.prepare('SELECT count(*) n FROM work_items').get()).toEqual({ n: 0 });
      expect(db.prepare('SELECT count(*) n FROM external_events').get()).toEqual({ n: 0 });
      expect(db.prepare("SELECT value FROM system_state WHERE key='external_event_ingest_cursor:fixture'").get()).toBeUndefined();
      db.exec('DROP TRIGGER unavailable');
      expect(await service.pollOnce()).toBe(5);
      expect(await service.pollOnce()).toBe(0);
      expect(db.prepare('SELECT title, description, risk_class, status, recommended_loop FROM work_items ORDER BY source_ref').all())
        .toEqual(['critical', 'low', 'high', 'medium', 'low'].map((risk_class, i) => ({
          title: 'Item ' + i, description: i % 2 ? 'full context' : 'Item ' + i,
          risk_class, status: 'candidate', recommended_loop: i === 0 ? 'repo-maintenance-loop' : 'research-loop',
        })));
    } finally { vi.unstubAllEnvs(); db.close(); }
  });

  it('keeps shadow tenders observational and reports only new events', async () => {
    const db = createDb();
    vi.stubEnv('EVE_V_TENDER_INTAKE', 'shadow');
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    const tender = { _id: '1', event_type: 'eve-v.tender', source: 'fixture', task_title: 'Item', dedupe_key: 'one', match_score: '5' };
    vi.stubGlobal('fetch', async () => new Response(JSON.stringify({ events: [tender] })));
    const service = new ExternalEventIngestService(db, 'http://event-bus', 'fixture');
    try {
      expect(await service.pollOnce()).toBe(1);
      expect(await service.pollOnce()).toBe(0);
      expect(log.mock.calls.filter(([msg]) => String(msg).includes('shadow: tender work item one'))).toHaveLength(1);
      expect(db.prepare('SELECT count(*) n FROM work_items').get()).toEqual({ n: 0 });
    } finally { log.mockRestore(); vi.unstubAllEnvs(); db.close(); }
  });

  it('imports one causal Paperclip transition despite bus redelivery', async () => {
    const db = createDb();
    vi.stubGlobal('fetch', vi.fn().mockImplementation(async () => new Response(JSON.stringify({ events: [
      null,
      { _id: '1-0', event_id: 'paperclip:issue-1:1', event_type: 'paperclip.issue.created', source: 'paperclip', correlation_id: 'issue-1', aggregate_id: 'issue-1', aggregate_version: '1', dedupe_key: 'paperclip:issue-1:todo', occurred_at: '2026-08-20T00:00:00Z' },
      { _id: '2-0', event_id: 'paperclip:issue-1:retry', event_type: 'paperclip.issue.created', source: 'paperclip', correlation_id: 'issue-1', aggregate_id: 'issue-1', aggregate_version: '1', dedupe_key: 'paperclip:issue-1:todo', occurred_at: '2026-08-20T00:00:00Z' },
      { _id: '3-0', event_type: 'fleet.status.changed', source: 'agent-registry' },
    ] }), { status: 200 })));

    const service = new ExternalEventIngestService(db, 'http://event-bus', 'djimit.events');
    expect(await service.pollOnce()).toBe(1);
    expect(await service.pollOnce()).toBe(0);
    expect(db.prepare('SELECT id, correlation_id, causation_id, aggregate_id, aggregate_version FROM external_events').all()).toEqual([
      { id: 'paperclip:issue-1:1', correlation_id: 'issue-1', causation_id: null, aggregate_id: 'issue-1', aggregate_version: 1 },
    ]);
    db.close();
  });

  it('G1: turns a fleet discovery into an expert unit only when source units are enabled', async () => {
    const db = createDb();
    new FrontierExpertRegistryService(db).seedTaxonomy();
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response(JSON.stringify({ events: [
      { _id: 'd-1', event_id: 'discovery:arxiv:2609.12345', event_type: 'discovery.paper', source: 'hermes-macmini', ref: 'arxiv:2609.12345', title: 'Scalable oversight for coding agents', dedupe_key: 'discovery:arxiv:2609.12345' },
    ] }), { status: 200 })));
    vi.stubEnv('FRONTIER_EXPERT_SOURCE_UNITS_ENABLED', 'true');
    try {
      expect(await new ExternalEventIngestService(db, 'http://event-bus').pollOnce()).toBe(1);
    } finally { vi.unstubAllEnvs(); }
    expect(db.prepare("SELECT kind, lifecycle_state AS state FROM expert_identities WHERE kind = 'paper'").all()).toEqual([{ kind: 'paper', state: 'CAPABILITY_INFERRED' }]);
    db.close();
  });

  it('JEV-BURST: the fleet-source gate (knowledge overview, ~0.7 s on prod) runs once per source per batch, not once per discovery', async () => {
    const db = createDb();
    new FrontierExpertRegistryService(db).seedTaxonomy();
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response(JSON.stringify({ events: Array.from({ length: 8 }, (_, i) => (
      { _id: `d-${i}`, event_id: `discovery:arxiv:2610.6000${i}`, event_type: 'discovery.paper', source: 'djimitflo-scout', agent: 'djimitflo-scout', ref: `arxiv:2610.6000${i}`, title: `Mutation-guided test generation for coding agents ${i}` })) }), { status: 200 })));
    vi.stubEnv('FRONTIER_EXPERT_SOURCE_UNITS_ENABLED', 'true'); vi.stubEnv('ARENA_GATE_ENABLED', 'true');
    const prepare = db.prepare.bind(db); let overviews = 0;
    vi.spyOn(db, 'prepare').mockImplementation(((sql: string) => { if (sql.includes('AS n7')) overviews += 1; return prepare(sql); }) as typeof db.prepare);
    try {
      expect(await new ExternalEventIngestService(db, 'http://event-bus').pollOnce()).toBe(8);
    } finally { vi.unstubAllEnvs(); }
    expect(overviews).toBe(1);
    expect((db.prepare("SELECT COUNT(*) n FROM expert_identities WHERE kind = 'paper'").get() as { n: number }).n).toBe(8);
    db.close();
  });

  it('imports a board handoff as a causal event without treating it as approval', async () => {
    const db = createDb();
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response(JSON.stringify({ events: [
      { _id: 'board-1-0', event_id: 'board-handoff:agent_messages:1', event_type: 'agent.board.handoff.created', source: 'djimitflo-board', correlation_id: 'agent_messages:1', causation_id: 'message-1', aggregate_id: 'work-1', aggregate_version: 1, dedupe_key: 'board-handoff:agent_messages:1', approval_state: 'REVIEW_REQUIRED' },
    ] }), { status: 200 })));
    const service = new ExternalEventIngestService(db, 'http://event-bus');
    expect(await service.pollOnce()).toBe(1);
    expect(db.prepare('SELECT event_type, source, correlation_id FROM external_events').get()).toEqual({
      event_type: 'agent.board.handoff.created', source: 'djimitflo-board', correlation_id: 'agent_messages:1',
    });
    db.close();
  });

  it('imports the EVE-V receipt so downstream reconciliation remains causal', async () => {
    const db = createDb();
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response(JSON.stringify({ events: [
      { _id: 'receipt-1-0', event_id: 'eve-v-received:board-1', event_type: 'eve-v.board.handoff.received', source: 'eve-v', correlation_id: 'agent_messages:1', causation_id: 'board-handoff:agent_messages:1', aggregate_id: 'board-candidate-1', dedupe_key: 'eve-v-received:board-handoff:agent_messages:1', approval_state: 'REVIEW_REQUIRED', requires_human_approval: true, occurred_at: '2026-09-09T00:00:00Z' },
    ] }), { status: 200 })));
    const service = new ExternalEventIngestService(db, 'http://event-bus');
    expect(await service.pollOnce()).toBe(1);
    expect(db.prepare('SELECT event_type, source, causation_id, aggregate_id, dedupe_key FROM external_events').get()).toEqual({
      event_type: 'eve-v.board.handoff.received', source: 'eve-v', causation_id: 'board-handoff:agent_messages:1', aggregate_id: 'board-candidate-1', dedupe_key: 'eve-v-received:board-handoff:agent_messages:1',
    });
    db.close();
  });

  it('backfills beyond 5000 events and resumes from a durable cursor', async () => {
    const db = createDb();
    const events = Array.from({ length: 5001 }, (_, index) => ({
      _id: `${6000 - index}-0`,
      event_id: `fleet:${index}`,
      event_type: 'fleet.status.changed',
    }));
    events[0] = { ...events[0], event_id: 'paperclip:newest', event_type: 'paperclip.issue.created' };
    events[5000] = { ...events[5000], event_id: 'paperclip:oldest', event_type: 'paperclip.issue.created' };
    const fetchMock = vi.fn().mockImplementation(async (input: string | URL | Request) => {
      const count = Number(new URL(String(input)).searchParams.get('count'));
      return new Response(JSON.stringify({ events: events.slice(0, count) }), { status: 200 });
    });
    vi.stubGlobal('fetch', fetchMock);

    expect(await new ExternalEventIngestService(db, 'http://event-bus').pollOnce()).toBe(2);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect((db.prepare("SELECT value FROM system_state WHERE key = 'external_event_ingest_cursor:djimit.events'").get() as { value: string }).value).toBe('6000-0');

    events.unshift({ _id: '7000-0', event_id: 'paperclip:after-restart', event_type: 'paperclip.issue.created' });
    expect(await new ExternalEventIngestService(db, 'http://event-bus').pollOnce()).toBe(1);
    expect(fetchMock).toHaveBeenCalledTimes(3);
    expect(db.prepare('SELECT id FROM external_events ORDER BY id').all()).toEqual([
      { id: 'paperclip:after-restart' },
      { id: 'paperclip:newest' },
      { id: 'paperclip:oldest' },
    ]);
    db.close();
  });

  it('adds causal columns to an existing external-events table', () => {
    const db = new Database(':memory:');
    db.exec(`CREATE TABLE external_events (
      id TEXT PRIMARY KEY, event_type TEXT NOT NULL, source TEXT NOT NULL,
      correlation_id TEXT, occurred_at TEXT NOT NULL, payload TEXT NOT NULL
    )`);

    runPreSchemaMigrations(db);
    db.exec(schema);

    const columns = db.prepare('PRAGMA table_info(external_events)').all() as Array<{ name: string }>;
    expect(columns.map(({ name }) => name)).toEqual(expect.arrayContaining([
      'causation_id', 'aggregate_id', 'aggregate_version', 'dedupe_key',
    ]));
    const insert = db.prepare("INSERT OR IGNORE INTO external_events (id, event_type, source, dedupe_key, occurred_at, payload) VALUES (?, 'paperclip.issue.created', 'paperclip', 'same', '2026-08-20T00:00:00Z', '{}')");
    expect(insert.run('first').changes).toBe(1);
    expect(insert.run('redelivery').changes).toBe(0);
    db.close();
  });

  it('imports a complete outcome once and rejects incomplete outcome evidence', async () => {
    const db = createDb();
    const outcome = {
      event_id: 'outcome:publication-1:qualified-lead',
      event_type: 'outcome.observed',
      source: 'eve-v',
      outcome_id: 'outcome-1',
      subject_type: 'publication',
      subject_id: 'publication-1',
      task_id: 'task-1',
      candidate_id: 'candidate-1',
      capability_id: 'eve-content',
      model_id: 'model-1',
      skill_hash: 'sha256:skill',
      runtime_identity: 'git:abc123',
      metric: 'qualified_lead',
      value: 1,
      baseline: 0,
      observation_window: 'P30D',
      evidence_refs: ['paperclip:task-1'],
      confidence: 0.8,
      causal_status: 'correlated',
      observed_at: '2026-08-29T14:00:00+02:00',
      occurred_at: '2026-08-29T13:00:00Z',
      dedupe_key: 'outcome:publication-1:qualified-lead:P30D',
    };
    vi.stubGlobal('fetch', vi.fn().mockImplementation(async () => new Response(JSON.stringify({ events: [
      outcome,
      { ...outcome, event_id: '   ', _id: 'outcome:fallback', outcome_id: 'outcome-2', dedupe_key: 'outcome:fallback' },
      { ...outcome, event_id: {}, _id: 'outcome:object-id-fallback', outcome_id: 'outcome-3', dedupe_key: 'outcome:object-id-fallback' },
      { ...outcome, event_id: 'outcome:redelivery' },
      { ...outcome, event_id: 'outcome:padded-redelivery', dedupe_key: ` ${outcome.dedupe_key} ` },
      { ...outcome, event_id: 'outcome:missing-dedupe', dedupe_key: undefined },
      { ...outcome, event_id: 'outcome:blank-id', outcome_id: '   ', dedupe_key: 'outcome:blank-id' },
      { event_id: 'outcome:invalid', event_type: 'outcome.observed', outcome_id: 'missing-fields' },
    ] }), { status: 200 })));

    const service = new ExternalEventIngestService(db, 'http://event-bus', 'djimit.events');
    expect(await service.pollOnce()).toBe(3);
    expect(db.prepare("SELECT id, event_type, source, occurred_at FROM external_events WHERE event_type = 'outcome.observed'").all()).toEqual([
      { id: outcome.event_id, event_type: 'outcome.observed', source: 'eve-v', occurred_at: '2026-08-29T12:00:00.000Z' },
      { id: 'outcome:fallback', event_type: 'outcome.observed', source: 'eve-v', occurred_at: '2026-08-29T12:00:00.000Z' },
      { id: 'outcome:object-id-fallback', event_type: 'outcome.observed', source: 'eve-v', occurred_at: '2026-08-29T12:00:00.000Z' },
    ]);
    db.close();
  });
  it('CONTENT_SAFETY_SCOPE=decision: a fleet discovery event gets no content_safety call and no judgment row', async () => {
    const db = createDb();
    vi.stubEnv('CONTENT_SAFETY_MODE', 'shadow'); vi.stubEnv('NVIDIA_API_KEY', 'k'); vi.stubEnv('CONTENT_SAFETY_SCOPE', 'decision');
    const fetchMock = vi.fn().mockImplementation(async () => new Response(JSON.stringify({ events: [
      { _id: 'd-9', event_id: 'discovery:arxiv:2610.00001', event_type: 'discovery.paper', source: 'hermes-macmini', title: 'A paper', dedupe_key: 'discovery:arxiv:2610.00001' },
    ] }), { status: 200 }));
    vi.stubGlobal('fetch', fetchMock);
    try {
      await new ExternalEventIngestService(db, 'http://event-bus', 'djimit.events').pollOnce();
      await new Promise((resolve) => setImmediate(resolve));
      expect(fetchMock.mock.calls.every(([url]) => String(url).startsWith('http://event-bus'))).toBe(true);
      expect(db.prepare("SELECT COUNT(*) AS n FROM judgments WHERE judgment = 'content_safety'").get()).toEqual({ n: 0 });
    } finally { vi.unstubAllEnvs(); db.close(); }
  });
});
