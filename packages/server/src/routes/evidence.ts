import { rateLimit } from 'express-rate-limit';
import { Router, Request, Response, NextFunction } from 'express';
import type { Database } from 'better-sqlite3';
import { EvidenceService } from '../services/evidence-service';
import { AuthorizationService } from '../services/authorization-service';
import { AuthTokenPayload } from '@djimitflo/shared';
import type { AuthMiddleware } from '../middleware/auth';
import { param } from './params';

export function createEvidenceRoutes(db: Database, auth: AuthMiddleware): Router {
  const router = Router();
  router.use(rateLimit({ windowMs: 60_000, limit: 600, standardHeaders: 'draft-8', legacyHeaders: false })); // per-router limiter CodeQL can see; /api also caps 300/min
  const evidenceService = new EvidenceService(db);
  const requireAuth = auth.requireAuth;

  function getUser(req: Request): AuthTokenPayload {
    return (req as any).user;
  }

  function checkTaskAccess(req: Request, res: Response, taskId: string): boolean {
    if (!AuthorizationService.canReadTaskEvidence(db, getUser(req), taskId)) {
      res.status(404).json({ error: { message: 'Task not found', code: 'TASK_NOT_FOUND' } });
      return false;
    }
    return true;
  }

  // This is the canonical evidence-chain endpoint, including for MCP.
  router.get('/chain/:taskId', requireAuth, (req: Request, res: Response, next: NextFunction) => {
    try {
      const taskId = param(req, 'taskId');
      const chain = db.transaction(() => {
        if (!checkTaskAccess(req, res, taskId)) return null;
        return {
          task: db.prepare('SELECT id, title, status, risk_level, execution_mode, created_at FROM tasks WHERE id = ?').get(taskId),
          evidence: db.prepare(`
            SELECT id, task_id, evidence_type, severity, title, summary, source, captured_at
            FROM execution_evidence WHERE task_id = ? ORDER BY created_at DESC, id LIMIT 100
          `).all(taskId),
          events: db.prepare(`
            SELECT id, task_id, event_type, level, timestamp
            FROM execution_events WHERE task_id = ? ORDER BY created_at DESC, id LIMIT 50
          `).all(taskId),
          approvals: db.prepare(`
            SELECT id, task_id, status, risk_level, request_type, decided_at
            FROM approvals WHERE task_id = ? ORDER BY created_at DESC, id LIMIT 100
          `).all(taskId),
          // The legacy graph lacks ownership on both endpoints. No graph rows
          // can be safely included until both endpoints can be authorised.
          graph_edges: null,
        };
      })();
      if (chain) res.json(chain);
    } catch (error) {
      next(error);
    }
  });

  // GET /evidence/task/:taskId
  router.get('/task/:taskId', requireAuth, (req: Request, res: Response, next: NextFunction) => {
    try {
      if (!checkTaskAccess(req, res, param(req, 'taskId'))) return;
      const { evidence_type, severity } = req.query;
      const filters: Record<string, string> = {};
      if (evidence_type) filters.evidence_type = evidence_type as string;
      if (severity) filters.severity = severity as string;
      const evidence = evidenceService.getTaskEvidence(param(req, 'taskId'), filters);
      res.json({ evidence });
    } catch (error) {
      next(error);
    }
  });

  // GET /evidence/summary/:taskId
  router.get('/summary/:taskId', requireAuth, (req: Request, res: Response, next: NextFunction) => {
    try {
      if (!checkTaskAccess(req, res, param(req, 'taskId'))) return;
      const summary = evidenceService.getExecutionSummary(param(req, 'taskId'));
      if (!summary) {
        res.status(404).json({ error: { message: 'Summary not found', code: 'SUMMARY_NOT_FOUND' } });
        return;
      }
      res.json(summary);
    } catch (error) {
      next(error);
    }
  });

  // GET /evidence/file-changes/:taskId
  router.get('/file-changes/:taskId', requireAuth, (req: Request, res: Response, next: NextFunction) => {
    try {
      if (!checkTaskAccess(req, res, param(req, 'taskId'))) return;
      const changes = evidenceService.getFileChanges(param(req, 'taskId'));
      res.json({ file_changes: changes });
    } catch (error) {
      next(error);
    }
  });

  // GET /evidence/audit-trail/:taskId
  router.get('/audit-trail/:taskId', requireAuth, (req: Request, res: Response, next: NextFunction) => {
    try {
      if (!checkTaskAccess(req, res, param(req, 'taskId'))) return;
      const auditTrail = evidenceService.getAuditTrail(param(req, 'taskId'));
      res.json({ audit_trail: auditTrail });
    } catch (error) {
      next(error);
    }
  });

  // GET /evidence/review/:taskId
  router.get('/review/:taskId', requireAuth, (req: Request, res: Response, next: NextFunction) => {
    try {
      if (!checkTaskAccess(req, res, param(req, 'taskId'))) return;
      const taskId = param(req, 'taskId');
      const task = db.prepare('SELECT * FROM tasks WHERE id = ?').get(taskId) as any;
      if (!task) {
        res.status(404).json({ error: { message: 'Task not found', code: 'TASK_NOT_FOUND' } });
        return;
      }
      const parsedTask = {
        ...task,
        tags: JSON.parse(task.tags || '[]'),
        metadata: JSON.parse(task.metadata || '{}'),
        created_by: task.created_by || null,
        owner_user_id: task.owner_user_id || null,
        updated_by: task.updated_by || null,
      };
      const summary = evidenceService.getExecutionSummary(taskId);
      const evidence = evidenceService.getTaskEvidence(taskId);
      const fileChanges = evidenceService.getFileChanges(taskId);
      const auditTrail = evidenceService.getAuditTrail(taskId);
      res.json({
        task: parsedTask,
        summary,
        evidence,
        file_changes: fileChanges,
        audit_trail: auditTrail,
      });
    } catch (error) {
      next(error);
    }
  });

  return router;
}