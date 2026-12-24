import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ExecutionEngine } from '../execution/execution-engine';
import { MockExecutor } from '../execution/executors/mock-executor';
import { runtimeConcurrencySemaphore } from '../services/concurrency-semaphore';
import { taskTrace } from '../services/execution-receipt';
vi.mock('../execution/runtime-admission', () => import('./helpers/admission-now').then((m) => m.admissionAtFixedNow()));
import express from 'express';
import request from 'supertest';
import Database from 'better-sqlite3';
import { createHash } from 'node:crypto';
import { schema } from '../database/schema';
import { runMigrations } from '../database/migrate';
import { createTaskRoutes } from '../routes/tasks';
import { errorHandler } from '../middleware/error-handler';
import { ContextInjectionService } from '../services/context-injection-service';

describe('task context reaches the durable executor input', () => {
  let db: Database.Database;

  beforeEach(() => {
    db = new Database(':memory:');
    db.pragma('foreign_keys = ON');
    db.exec(schema);
    runMigrations(db);
    // Retrieval is deliberately exercised through the local fallback. Remote
    // stores are unavailable in this proof and must remain non-blocking.
    vi.stubGlobal('fetch', vi.fn(async () => new Response('', { status: 503 })));
    new ContextInjectionService(db);
    db.prepare(`INSERT INTO experience_embeddings
      (run_id, objective, outcome, retries, runtime, capability_id, lessons, total_tokens)
      VALUES ('episode-context', 'Fix context execution chain', 'success', 1, 'codex', 'context-proof', ?, 1200)`)
      .run(JSON.stringify(['preserve the exact input snapshot']));
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    db.close();
  });

  it.each([
    ['http', true], ['maker', true], ['http', false], ['maker', false],
  ] as const)('checks the %s rule after waiting for capacity (revoked=%s)', async (source, revoke) => {
    const rule = 'queued-rule';
    db.prepare(`INSERT INTO memory_candidates (id,title,content,memory_type,store,status,promotion_status,sensitivity)
      VALUES (?, 'Example', 'Old rule', 'engineering_rule', 'procedural','promoted','promoted','normal')`).run(rule);
    const snapshot = { text: 'Old rule', sha256: createHash('sha256').update('Old rule').digest('hex'),
      advisory: true as const, independently_reviewed: false as const, sources: ['qdrant_swarm'], memory_candidate_ids: [rule] };
    const intake = vi.spyOn(ContextInjectionService.prototype, 'injectContextSnapshot');
    if (source === 'http') intake.mockResolvedValue(snapshot);
    const app = express(); app.use(express.json());
    app.use((req: any, _res, next) => { req.user = { sub: 'owner', role: 'admin' }; next(); });
    app.use('/tasks', createTaskRoutes(db));
    const { body: task } = await request(app).post('/tasks').send({ title: 'Validate example', description: source === 'maker' ? 'Check the example using Old rule' : 'Check the example', use_swarm_context: source === 'http' }).expect(201);
    intake.mockRestore();
    if (source === 'maker') {
      db.prepare("INSERT INTO loop_runs (id,loop_name,mode,status) VALUES ('r','example','closed','completed')").run();
      db.prepare("INSERT INTO worker_leases (id,loop_run_id,role,runtime,status,metadata) VALUES ('l','r','maker','mock','prepared',?)")
        .run(JSON.stringify({ execution_task_id: task.id, assignment_receipt: { blocks: { memory_rules: { ids: [rule] } } } }));
    }
    const engine = new ExecutionEngine(db);
    const executor = new MockExecutor();
    const start = vi.spyOn(executor, 'start');
    engine.registerExecutor(executor);
    vi.stubEnv('RUNTIME_MAX_CONCURRENCY', '1');
    await runtimeConcurrencySemaphore.acquire('rule-fixture');
    const dispatch = engine.executeTask(task.id, 'mock');
    try {
      await Promise.resolve();
      expect(db.prepare('SELECT status FROM tasks WHERE id=?').get(task.id)).toEqual({ status: 'queued' });
      if (revoke) db.prepare("UPDATE memory_candidates SET status='rejected' WHERE id=?").run(rule);
    } finally {
      runtimeConcurrencySemaphore.release('rule-fixture');
    }
    if (revoke) {
      await expect(dispatch.then(async result => { await result.completion; return result.status; })).rejects.toMatchObject({ code: 'TASK_CONTEXT_MEMORY_REVOKED' });
      expect(start).not.toHaveBeenCalled();
    } else {
      await (await dispatch).completion;
      expect(start.mock.calls[0]?.[0].description).toContain('Old rule');
    }
  });

  it('preserves the intake snapshot through edits and completed local dispatch', async () => {
    const app = express();
    app.use(express.json());
    app.use((req: any, _res, next) => { req.user = { sub: 'owner', role: 'admin' }; next(); });
    app.use('/tasks', createTaskRoutes(db));
    app.use(errorHandler);

    const response = await request(app).post('/tasks').send({
      title: 'Context execution',
      description: 'Validate context chain',
      use_swarm_context: true,
    });
    expect(response.status).toBe(201);

    const task = response.body;
    const metadata = task.metadata as Record<string, any>;
    expect(task.description).toContain('## Past Experience (advisory observed episodes)');
    expect(task.description).toContain('Source class: observed_episode; independently reviewed: no');
    expect(task.description).toContain('loop:episode-context');
    expect(metadata.context_snapshot).toMatchObject({
      advisory: true,
      independently_reviewed: false,
      sources: ['experience_retrieval'],
    });

    const context = task.description.slice('Validate context chain\n\n'.length);
    expect(metadata.swarm_context).toBe(context);
    expect(metadata.context_snapshot.sha256).toBe(createHash('sha256').update(context).digest('hex'));

    for (const patch of [{ note: 'reviewed' }, { swarm_context: 'replacement', context_snapshot: { sha256: 'changed' } }]) {
      const updated = await request(app).patch(`/tasks/${task.id}`).send({ metadata: patch });
      expect(updated.status).toBe(200);
      expect(updated.body.metadata.context_snapshot).toEqual(metadata.context_snapshot);
      expect(updated.body.metadata.swarm_context).toBe(context);
    }

    const engine = new ExecutionEngine(db);
    const executor = new MockExecutor();
    const started = vi.spyOn(executor, 'start');
    engine.registerExecutor(executor);
    const execution = await engine.executeTask(task.id, 'mock');
    await execution.completion;
    expect(started.mock.calls[0]?.[0].description).toBe(task.description);
    expect(taskTrace(db, task.id)).toMatchObject({ task_id: task.id, state: 'completed', admitted_event_runtime: 'mock' });

    db.prepare("UPDATE tasks SET metadata = '{}' WHERE id = ?").run(task.id);
    const legacy = await request(app).patch(`/tasks/${task.id}`).send({
      metadata: { note: 'legacy', context_snapshot: metadata.context_snapshot, swarm_context: context },
    });
    expect(legacy.status).toBe(200);
    expect(legacy.body.metadata).toEqual({ note: 'legacy' });

    // Restart-equivalent retrieval produces the same bounded snapshot hash.
    const replay = await new ContextInjectionService(db).injectContextSnapshot('Context execution Validate context chain', true);
    expect(replay.text).toBe(context);
    expect(replay.sha256).toBe(metadata.context_snapshot.sha256);
  });
});
