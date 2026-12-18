import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ExecutionEngine } from '../execution/execution-engine';
import { MockExecutor } from '../execution/executors/mock-executor';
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
    vi.unstubAllGlobals();
    db.close();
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
