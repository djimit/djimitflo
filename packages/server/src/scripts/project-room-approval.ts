// Local experiment only. Keep the caller alive until the ordinary approval route returns the real dispatch.
import Database from 'better-sqlite3';
import express from 'express';
import { rateLimit } from 'express-rate-limit';
import { once } from 'node:events';
import { realpathSync } from 'node:fs';
import { ExecutionEngine, type ExecuteTaskResult } from '../execution/execution-engine';
import { createAuthMiddleware } from '../middleware/auth';
import { errorHandler } from '../middleware/error-handler';
import { createApprovalRoutes } from '../routes/approvals';
import { createAuthRoutes } from '../routes/auth';
import { ApprovalService } from '../services/approval-service';
import { AuditService } from '../services/audit-service';
import { AuthService } from '../services/auth-service';

export function operatorIdentity(file: string): { service: AuthService; close: () => void } {
  if (process.env.JWT_SECRET || process.env.NODE_ENV === 'production') {
    throw new Error('Run the local experiment without a shared JWT_SECRET and outside production');
  }
  // Read current accounts on each request. Keep login sessions and their indexes in a disposable database.
  const db = new Database(':memory:');
  try {
    const service = new AuthService(db);
    db.prepare('ATTACH DATABASE ? AS identity').run(realpathSync(file));
    db.exec('CREATE TEMP VIEW users AS SELECT * FROM identity.users');
    db.pragma('query_only = ON');
    if (!db.prepare('SELECT 1 FROM users WHERE is_active = 1 LIMIT 1').get()) throw new Error('No active operator accounts');
    return { service, close: () => db.close() };
  } catch (error) { db.close(); throw error; }
}

export class ExperimentEngine extends ExecutionEngine {
  constructor(private experiment: Database.Database, private identity: AuthService) { super(experiment); }

  override async executeTask(...args: Parameters<ExecutionEngine['executeTask']>): Promise<ExecuteTaskResult> {
    const dispatch = await super.executeTask(...args);
    if (dispatch.status !== 'awaiting_approval' || !dispatch.approvalId) return dispatch;
    return waitForOperator(this.experiment, this.identity, args[0], dispatch.approvalId);
  }
}

export async function waitForOperator(db: Database.Database, identity: AuthService, taskId: string, approvalId: string,
  report = (url: string) => console.error(`Operator decision pending: ${url}`)): Promise<ExecuteTaskResult> {
  const audit = new AuditService(db);
  const approvals = new ApprovalService(db, { broadcastTaskEventById() {} }, audit);
  const approval = approvals.getLatestPendingForTask(taskId, { executionOnly: true });
  if (approval?.id !== approvalId) return { status: 'denied', reason: 'Execution approval no longer pending' };
  let resolved!: (value: ExecuteTaskResult) => void;
  const decision = new Promise<ExecuteTaskResult>((resolve) => { resolved = resolve; });
  class DecisionEngine extends ExecutionEngine {
    override async handleApprovalDecision(...args: Parameters<ExecutionEngine['handleApprovalDecision']>) {
      const wasPending = approvals.getApproval(approvalId)?.status === 'pending';
      try {
        const outcome = await super.handleApprovalDecision(...args);
        resolved(outcome ?? { status: 'denied', reason: 'Decision did not dispatch task' });
        return outcome;
      } catch (error) {
        if (wasPending && approvals.getApproval(approvalId)?.status !== 'pending') resolved({ status: 'denied', reason: 'Approval could not resume task' });
        throw error;
      }
    }
  }
  const auth = createAuthMiddleware(identity);
  const app = express();
  app.use(rateLimit({ windowMs: 60_000, limit: 60, standardHeaders: 'draft-8', legacyHeaders: false }));
  app.use(express.json({ limit: '16kb' }));
  app.use('/api/auth', (req, res, next) => {
    if (req.method === 'POST' && req.path === '/login' && req.get('X-Djimitflo-Session') !== 'browser') next();
    else res.sendStatus(404);
  }, createAuthRoutes(identity, auth, audit));
  app.use('/api/approvals', auth.requireAuth, (req, res, next) => {
    if ((req.method === 'GET' && req.path === `/${approvalId}`) ||
        (req.method === 'POST' && [`/${approvalId}/approve`, `/${approvalId}/deny`].includes(req.path))) next();
    else res.sendStatus(404);
  }, createApprovalRoutes(db, new DecisionEngine(db), auth));
  app.use(errorHandler);
  const server = app.listen(0, '127.0.0.1');
  const expiry = setTimeout(() => {
    approvals.getLatestPendingForTask(taskId, { executionOnly: true });
    if (approvals.getApproval(approvalId)?.status === 'expired') resolved({ status: 'denied', reason: 'Operator approval expired' });
  }, Math.max(0, Date.parse(approval.expires_at!) - Date.now()) + 5);
  try {
    await once(server, 'listening');
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error('Loopback listener unavailable');
    report(`http://127.0.0.1:${address.port}/api/approvals/${approvalId}`);
    return await decision;
  } finally {
    clearTimeout(expiry);
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}
