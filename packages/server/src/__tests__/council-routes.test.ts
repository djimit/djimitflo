import express from 'express';
import type { Server } from 'http';
import type { AddressInfo } from 'net';
import Database from 'better-sqlite3';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { schema } from '../database/schema';
import { createCouncilRoutes } from '../routes/council';
import { errorHandler } from '../middleware/error-handler';

describe('Council routes', () => {
  let db: Database.Database;
  let server: Server;
  let modelServer: Server;
  let baseUrl: string;
  let modelRequests: any[];
  let originalJudgeRoutingMode: string | undefined;

  beforeEach(async () => {
    originalJudgeRoutingMode = process.env.COUNCIL_JUDGE_ROUTING_MODE;
    delete process.env.COUNCIL_JUDGE_ROUTING_MODE;
    db = new Database(':memory:');
    db.pragma('foreign_keys = ON');
    db.exec(schema);
    modelRequests = [];

    const models = express();
    models.use(express.json());
    models.post('/api/generate', (req, res) => {
      modelRequests.push(req.body);
      const candidates = [...String(req.body.prompt).matchAll(/Candidate ([A-Z]):/g)].map(match => match[1]);
      res.json({
        response: candidates.length ? JSON.stringify({
          evaluations: candidates.map(candidate => ({
            candidate, correctness: 4, evidence_quality: 4, completeness: 4,
            risk_score: 4, policy_compliance: 4, reasoning: 'sound',
          })),
          ranking: candidates,
          confidence: 0.8,
        }) : 'independent answer',
        eval_count: 10,
      });
    });
    modelServer = await new Promise<Server>((resolve) => {
      const listening = models.listen(0, () => resolve(listening));
    });
    process.env.OLLAMA_URL = `http://127.0.0.1:${(modelServer.address() as AddressInfo).port}`;

    const app = express();
    app.use(express.json());
    app.use('/council', createCouncilRoutes(db));
    app.use(errorHandler);
    server = await new Promise<Server>((resolve) => {
      const listening = app.listen(0, () => resolve(listening));
    });
    baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}/council`;
  });

  afterEach(async () => {
    delete process.env.OLLAMA_URL;
    if (originalJudgeRoutingMode === undefined) delete process.env.COUNCIL_JUDGE_ROUTING_MODE;
    else process.env.COUNCIL_JUDGE_ROUTING_MODE = originalJudgeRoutingMode;
    await Promise.all([server, modelServer].map(instance => new Promise<void>((resolve, reject) => {
      instance.close(error => error ? reject(error) : resolve());
    })));
    db.close();
  });

  async function request(path: string, init?: RequestInit) {
    const response = await fetch(`${baseUrl}${path}`, {
      ...init,
      headers: init?.body ? { 'content-type': 'application/json', ...init.headers } : init?.headers,
    });
    return { status: response.status, body: await response.json() };
  }

  it('previews a bounded repair without dispatch, promotion or changes to the classification', async () => {
    const classify = async (extra: Record<string, unknown> = {}) => (await request('/classify', {
      method: 'POST', body: JSON.stringify({ description: 'refactor resource ledger', repair: { failure: 'test', retries: 0 }, ...extra }),
    })).body;
    try {
      vi.stubEnv('REPAIR_ROUTING_MODE', 'off');
      const original = await classify();
      expect(original).not.toHaveProperty('repair_preview');
      vi.stubEnv('REPAIR_ROUTING_MODE', 'on');
      expect(await classify()).toEqual(original);
      vi.stubEnv('REPAIR_ROUTING_MODE', 'shadow');
      const { repair_preview, ...classification } = await classify();
      expect(classification).toEqual(original);
      expect(repair_preview).toMatchObject({
        action: 'repair', model: 'qwen2.5:32b-instruct-q4_K_M', promote: false,
        checks: ['development', 'held_out', 'independent_review'],
      });
      expect((await classify({ description: 'fix typo', repair: { failure: 'typecheck', retries: 0 } })).repair_preview)
        .toMatchObject({ action: 'diagnose', model: 'openmythos-r16:latest' });
      expect((await classify({ repair: { failure: 'timeout', retries: 0 } })).repair_preview.model).toBeNull();
      for (const extra of [{ realtime: true }, { budget_constraint: 'low' }, { risk_class: 'high' },
        { risk_class: 'critical' }, { description: 'production fix', risk_class: 'low' },
        { repair: { failure: 'test', retries: 1 } }]) {
        expect((await classify(extra)).repair_preview.action).toBe('defer');
      }
      for (const extra of [{ risk_class: '' }, { risk_class: false }, { risk_class: null }, { risk_class: 0 },
        { budget_constraint: 'unknown' }, { realtime: 0 }, { privacy_sensitive: 'false' }, { domains: [1] }]) {
        expect(await classify(extra)).not.toHaveProperty('repair_preview');
      }
      for (const repair of [null, {}, { failure: 'test' }, { failure: 'test', retries: -1 },
        { failure: 'test', retries: '0' }, { failure: 'other', retries: 0 }]) {
        expect(await classify({ repair })).not.toHaveProperty('repair_preview');
      }
      expect(modelRequests).toHaveLength(0);
    } finally { vi.unstubAllEnvs(); }
  });

  it('validates every route and completes a council session end to end', async () => {
    expect((await request('/sessions', { method: 'POST', body: '{}' })).status).toBe(400);
    expect((await request('/sessions', { method: 'POST', body: JSON.stringify({ task_description: 'x', max_cost: -1 }) })).status).toBe(400);
    expect((await request('/classify', { method: 'POST', body: '{}' })).status).toBe(400);
    expect((await request('/models?status=broken')).status).toBe(400);

    const modelIds: string[] = [];
    for (const model_name of ['generalist', 'skeptic', 'expert']) {
      const result = await request('/models', {
        method: 'POST',
        body: JSON.stringify({ provider: 'ollama', model_name, avg_governance_score: 4 }),
      });
      expect(result.status).toBe(201);
      modelIds.push(result.body.id);
    }

    expect((await request('/models')).body).toHaveLength(3);
    expect((await request(`/models/${modelIds[0]}`)).body.model_name).toBe('generalist');
    expect((await request('/classify', {
      method: 'POST',
      body: JSON.stringify({ description: 'Architecture security review' }),
    })).body.mode).toBe('council');

    const created = await request('/sessions', {
      method: 'POST',
      body: JSON.stringify({ task_description: 'Review architecture', mode: 'council', risk_class: 'high' }),
    });
    expect(created.status).toBe(201);
    const sessionId = created.body.id;

    const invalidLimit = await request('/sessions?limit=-2');
    expect(invalidLimit.status).toBe(400);
    expect(invalidLimit.body.error.code).toBe('VALIDATION_ERROR');
    expect((await request(`/sessions/${sessionId}`)).body.phase).toBe('diverging');

    const executed = await request(`/sessions/${sessionId}/execute`, { method: 'POST' });
    expect(executed.status).toBe(200);
    expect(modelRequests.length).toBeGreaterThan(0);
    expect(modelRequests.every(request => request.think === false)).toBe(true);
    expect(modelRequests.every(request => request.options?.num_predict === 512)).toBe(true);
    expect(executed.body.session.status).toBe('completed');
    expect(executed.body.requires_human_approval).toBe(true);
    expect(db.prepare(`SELECT COUNT(*) AS count FROM model_execution_outcomes
      WHERE task_type = 'council-diverge' AND success = 1`).get()).toEqual({ count: 3 });
    expect(db.prepare(`SELECT COUNT(*) AS count FROM model_execution_outcomes
      WHERE task_type = 'council-diverge-transport'`).get()).toEqual({ count: 0 });
    expect(db.prepare(`SELECT COUNT(*) AS count FROM model_execution_outcomes
      WHERE task_type = 'council-diverge-judge-rank'`).get()).toEqual({ count: 0 });
    expect((await request(`/sessions/${sessionId}/execute`, { method: 'POST' })).status).toBe(409);
    expect((await request(`/sessions/${sessionId}/outputs`)).body).toHaveLength(3);
    expect((await request(`/sessions/${sessionId}/evaluations`)).body.length).toBeGreaterThan(0);
    expect((await request(`/sessions/${sessionId}/aggregate?method=weighted_borda`)).body.aggregated.length).toBeGreaterThan(0);
    expect(db.prepare('SELECT COUNT(*) AS count FROM council_aggregations WHERE session_id = ?').get(sessionId)).toEqual({ count: 1 });
    expect((await request(`/sessions/${sessionId}/aggregate?method=invalid`)).status).toBe(400);
    expect((await request('/stats')).body.sessions.completed).toBe(1);

    const judge = await request('/models', {
      method: 'POST',
      body: JSON.stringify({ provider: 'ollama', model_name: 'judge', independence_score: 1, avg_governance_score: 5 }),
    });
    expect(judge.status).toBe(201);
    const independent = await request('/sessions', {
      method: 'POST',
      body: JSON.stringify({
        task_description: 'Review independently',
        mode: 'council',
        custom_models: ['generalist', 'skeptic', 'expert'],
        independent_judge: true,
        judge_model: 'judge',
      }),
    });
    process.env.COUNCIL_JUDGE_ROUTING_MODE = 'shadow';
    const requestOffset = modelRequests.length;
    expect((await request(`/sessions/${independent.body.id}/execute`, { method: 'POST' })).status).toBe(200);
    const reviewRequests = modelRequests.slice(requestOffset).filter(item => String(item.prompt).includes('Candidate '));
    expect(reviewRequests).toHaveLength(1);
    expect(reviewRequests[0].model).toBe('judge');
    const firstJudgeOutcomes = db.prepare(`SELECT model_id, success, score, evidence_ref FROM model_execution_outcomes
      WHERE task_type = 'council-diverge-judge-rank'`).all() as Array<{ model_id: string; success: number; score: number; evidence_ref: string }>;
    expect(firstJudgeOutcomes).toHaveLength(3);
    expect(firstJudgeOutcomes.every(outcome => outcome.evidence_ref === independent.body.id)).toBe(true);
    expect(firstJudgeOutcomes.filter(outcome => outcome.success === 1)).toHaveLength(1);
    expect(firstJudgeOutcomes.every(outcome => outcome.score > 0)).toBe(true);
    expect((db.prepare("SELECT COUNT(*) AS count FROM model_routing_decisions WHERE task_type = 'council-diverge-judge-rank'").get() as { count: number }).count).toBe(0);

    for (let run = 1; run < 5; run++) {
      const repeated = await request('/sessions', {
        method: 'POST',
        body: JSON.stringify({
          task_description: `Independent routing evidence ${run}`,
          mode: 'council',
          custom_models: ['generalist', 'skeptic', 'expert'],
          independent_judge: true,
          judge_model: 'judge',
        }),
      });
      expect((await request(`/sessions/${repeated.body.id}/execute`, { method: 'POST' })).status).toBe(200);
    }
    expect((db.prepare("SELECT COUNT(*) AS count FROM model_routing_decisions WHERE task_type = 'council-diverge-judge-rank'").get() as { count: number }).count).toBe(0);

    const routed = await request('/sessions', {
      method: 'POST',
      body: JSON.stringify({
        task_description: 'Route after enough independent judge comparisons',
        mode: 'council',
        custom_models: ['generalist', 'skeptic', 'expert'],
        independent_judge: true,
        judge_model: 'judge',
      }),
    });
    expect((await request(`/sessions/${routed.body.id}/execute`, { method: 'POST' })).status).toBe(200);
    const routingDecision = db.prepare("SELECT task_type, selected_model FROM model_routing_decisions WHERE task_type = 'council-diverge-judge-rank'").get() as { task_type: string; selected_model: string };
    expect(routingDecision.task_type).toBe('council-diverge-judge-rank');
    expect(['generalist', 'skeptic', 'expert'].some(name => routingDecision.selected_model === `council:${modelIds[['generalist', 'skeptic', 'expert'].indexOf(name)]}`)).toBe(true);

    process.env.COUNCIL_JUDGE_ROUTING_MODE = 'enforce';
    const enforced = await request('/sessions', {
      method: 'POST',
      body: JSON.stringify({
        task_description: 'Apply the measured council routing decision',
        mode: 'council',
        custom_models: ['generalist', 'skeptic', 'expert'],
        independent_judge: true,
        judge_model: 'judge',
      }),
    });
    expect((await request(`/sessions/${enforced.body.id}/execute`, { method: 'POST' })).status).toBe(200);
    const enforcedDecision = db.prepare("SELECT selected_model FROM model_routing_decisions WHERE task_type = 'council-diverge-judge-rank' ORDER BY created_at DESC LIMIT 1").get() as { selected_model: string };
    const firstDivergingModel = db.prepare(`SELECT model FROM council_outputs
      WHERE session_id = ? AND phase = 'diverge' AND anonymous_id = 'A'`).get(enforced.body.id) as { model: string };
    const selectedModelName = ['generalist', 'skeptic', 'expert'][modelIds.indexOf(enforcedDecision.selected_model.replace('council:', ''))];
    expect(firstDivergingModel.model).toBe(selectedModelName);

    expect((await request('/sessions/missing/outputs')).status).toBe(404);
    expect((await request('/sessions/missing/evaluations')).status).toBe(404);
    expect((await request('/sessions/missing/aggregate')).status).toBe(404);
    expect((await request('/models/missing', { method: 'DELETE' })).status).toBe(404);

    expect((await request(`/models/${modelIds[0]}`, { method: 'DELETE' })).status).toBe(200);
    expect((await request('/models?status=deprecated')).body).toHaveLength(1);

    const fast = await request('/sessions', {
      method: 'POST',
      body: JSON.stringify({ task_description: 'Answer directly', mode: 'fast', custom_models: ['skeptic'] }),
    });
    const fastResult = await request(`/sessions/${fast.body.id}/execute`, { method: 'POST' });
    expect(fastResult.status).toBe(200);
    expect(JSON.parse(fastResult.body.synthesis)).toMatchObject({
      conclusion: 'independent answer',
      confidence: 0,
      reasoning: { method: 'single_model_no_peer_review' },
    });
  });
});
