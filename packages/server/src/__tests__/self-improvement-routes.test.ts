import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import express from 'express';
import type { Server } from 'http';
import type { AddressInfo } from 'net';
import type Database from 'better-sqlite3';
import { createTestDb } from './helpers/test-db';
import { createSelfImprovementRoutes } from '../routes/self-improvement';
import { errorHandler } from '../middleware/error-handler';
import { SelfImprovementService } from '../services/self-improvement-service';
import { SpecialistPanelService } from '../services/specialist-panel-service';

describe('self-improvement routes', () => {
  let db: Database.Database;
  let server: Server;
  let baseUrl: string;

  beforeEach(async () => {
    db = createTestDb();
    const app = express();
    app.use(express.json());
    app.use('/self-improve', createSelfImprovementRoutes(db, {
      requirePermission: () => (req: any, _res: any, next: any) => {
        req.user = { sub: 'route-admin', email: 'admin@example.test', role: 'admin' };
        next();
      },
    } as any));
    app.use(errorHandler);
    server = await new Promise<Server>((resolve) => {
      const listening = app.listen(0, () => resolve(listening));
    });
    baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}/self-improve`;
  });

  afterEach(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    db.close();
  });

  it('keeps a proposal inert until consensus and records the authenticated operator', async () => {
    const service = new SelfImprovementService(db);
    const [proposal] = service.generateFromReflection({
      whatFailed: ['checker failed'],
      lessonsLearned: ['Preserve checker evidence'],
      proposedImprovements: ['Fix checker evidence capture'],
      loopRunId: 'loop-route',
      reflectionId: 'reflection-route',
    });

    expect((await fetch(`${baseUrl}/proposals/${proposal.id}/approve`, { method: 'POST' })).status).toBe(409);

    const panels = new SpecialistPanelService(db);
    const panel = panels.getPanel(proposal.panelId!);
    for (const specialist of panel.panel) {
      panels.submitReview(panel.id, {
        specialist_id: specialist.id,
        stance: 'support',
        confidence: 0.9,
        evidence_refs: proposal.evidenceRefs,
      }, `route-reviewer-${specialist.id}`);
    }

    const response = await fetch(`${baseUrl}/proposals/${proposal.id}/approve`, { method: 'POST' });
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ proposal: { status: 'executing', approvedBy: 'route-admin' }, goalCreated: true });
    expect((db.prepare('SELECT COUNT(*) AS count FROM goals').get() as { count: number }).count).toBe(1);

    const retrieved = await fetch(`${baseUrl}/proposals/${proposal.id}`);
    expect(retrieved.status).toBe(200);
    expect(await retrieved.json()).toMatchObject({ id: proposal.id, status: 'executing' });

    const [rejected] = new SelfImprovementService(db).generateFromReflection({
      whatFailed: ['duplicate proposal'],
      lessonsLearned: ['reject stale work'],
      proposedImprovements: ['Reject stale work proposal'],
      loopRunId: 'loop-route-reject',
    });
    const rejectedResponse = await fetch(`${baseUrl}/proposals/${rejected.id}/reject`, { method: 'POST' });
    expect(rejectedResponse.status).toBe(200);
    expect(await rejectedResponse.json()).toMatchObject({ proposal: { id: rejected.id, status: 'rejected' } });
  });

  it('rejects an invalid status filter', async () => {
    expect((await fetch(`${baseUrl}/proposals?status=anything`)).status).toBe(400);
  });

  it('accepts needs_more_evidence as a valid status filter', async () => {
    const response = await fetch(`${baseUrl}/proposals?status=needs_more_evidence`);
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ proposals: [] });
  });

  it('rejects malformed pagination before proposal reads', async () => {
    const response = await fetch(`${baseUrl}/proposals?limit=NaN`);
    expect(response.status).toBe(400);
    expect((await response.json()).error.code).toBe('VALIDATION_ERROR');
  });

  it('scans documentation gaps from the workspace launch context', async () => {
    const scan = await fetch(`${baseUrl}/docs/scan`);
    expect(scan.status).toBe(200);
    const body = await scan.json() as { count: number; gaps: unknown[] };
    expect(body.count).toBeGreaterThan(0);
    expect(body.gaps.length).toBe(body.count);
    const stats = await fetch(`${baseUrl}/docs/stats`);
    expect(stats.status).toBe(200);
    expect((await stats.json() as { totalGaps: number }).totalGaps).toBe(body.count);

    const reconciled = await fetch(`${baseUrl}/reconcile`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ claims: [{ title: '[Test Coverage] Add tests for a future isolated module' }] }),
    });
    expect(reconciled.status).toBe(200);
    expect(await reconciled.json()).toMatchObject({ totalClaims: 1, source: 'api', applied: false });
    const latest = await fetch(`${baseUrl}/reconciliation`);
    expect(latest.status).toBe(200);
    expect(await latest.json()).toMatchObject({ totalClaims: 1, source: 'api', applied: false });
  });

  it('re-panels a parked proposal whose panel has no valid review, as the authenticated operator', async () => {
    const { SelfImprovementAgentReviewService } = await import('../services/self-improvement-agent-review-service');
    db.exec(`CREATE TABLE IF NOT EXISTS judgments (id TEXT PRIMARY KEY, judgment TEXT NOT NULL, subject_type TEXT NOT NULL, subject_id TEXT NOT NULL,
      state_hash TEXT NOT NULL, mode TEXT NOT NULL, decision TEXT NOT NULL, reason TEXT, created_at TEXT NOT NULL)`);
    const service = new SelfImprovementService(db);
    const [proposal] = service.generateFromReflection({ whatFailed: [], lessonsLearned: [], proposedImprovements: ['Fix error handling in the loop worker'] });
    const reviewer = new SelfImprovementAgentReviewService(db, async () => 'garbage');
    await reviewer.reviewMissingSpecialists(proposal.panelId!, 'run-1');
    await reviewer.reviewMissingSpecialists(proposal.panelId!, 'run-2');
    db.prepare("UPDATE self_improvements SET status = 'needs_more_evidence' WHERE id = ?").run(proposal.id);
    const post = (id: string, body: unknown) => fetch(`${baseUrl}/proposals/${id}/repanel`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });

    expect((await post(proposal.id, {})).status).toBe(400);
    expect((await post('missing', { reason: 'panel never answered' })).status).toBe(404);
    const ok = await post(proposal.id, { reason: 'panel never answered' });
    expect(ok.status).toBe(200);
    expect((await ok.json()).status).toBe('proposed');
    expect((db.prepare("SELECT reason FROM judgments WHERE judgment = 'panel_failed' AND subject_id = ?").get(proposal.id) as { reason: string }).reason).toContain('by route-admin: panel never answered');
    expect((await post(proposal.id, { reason: 'panel never answered' })).status).toBe(409);
  });
});
