import { createHash, createHmac, timingSafeEqual } from 'crypto';
import { realpathSync, statSync } from 'fs';
import { isAbsolute } from 'path';
import { Router, raw, type Request, type Response, type NextFunction } from 'express';
import { rateLimit } from 'express-rate-limit';
import { z } from 'zod';
import type { Database } from 'better-sqlite3';
import { IntegrationInboxService } from '../services/integration-inbox-service';
import { ComplianceAuditService } from '../services/compliance-audit-service';
import { GithubPrReviewService } from '../services/github-pr-review-service';
import { LoopService } from '../services/loop-service';
import { WorkItemService } from '../services/work-item-service';
import { markSyntheticRun } from '../services/synthetic-runs';
import { createError } from '../middleware/error-handler';
import type { DjimitSecTriggerService } from '../services/djimitsec-trigger-service';

const issuePayload = z.object({
  action: z.enum(['opened', 'labeled']),
  repository: z.object({ full_name: z.string().regex(/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/) }),
  issue: z.object({
    number: z.number().int().positive(), title: z.string().trim().min(1).max(256),
    body: z.string().max(200_000).nullable().optional(), html_url: z.string().max(2048).optional(),
    labels: z.array(z.union([z.string(), z.object({ name: z.string() })])).max(1000).default([]),
    user: z.object({ login: z.string().max(100) }).nullable().optional(),
  }),
  label: z.object({ name: z.string() }).nullable().optional(),
});

const pullRequestPayload = z.object({
  action: z.enum(['opened', 'synchronize', 'reopened']),
  repository: z.object({ full_name: z.string().regex(/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/) }),
  pull_request: z.object({
    number: z.number().int().positive(),
    title: z.string().trim().min(1).max(256),
    html_url: z.string().max(2048).optional(),
    head: z.object({ sha: z.string().regex(/^[0-9a-f]{40}$/), ref: z.string().min(1).max(256) }),
    base: z.object({ ref: z.string().min(1).max(256) }),
  }),
});

const STABLE_ANCHOR_FILES = ['package.json', 'README.md', 'AGENTS.md'];

/** GitHub sends every action of a subscribed event (closed, edited, ready_for_review, ...); only the ones we act on are validated. */
function unhandledAction(json: unknown, handled: readonly string[]): boolean {
  const action = (json as { action?: unknown } | null)?.action;
  return typeof action === 'string' && !handled.includes(action);
}

/** A real relative file the review loop_run can point its bookkeeping finding at. */
function stableAnchorFile(repositoryPath: string): string {
  const found = STABLE_ANCHOR_FILES.find((name) => statSync(`${repositoryPath}/${name}`, { throwIfNoEntry: false })?.isFile());
  if (!found) throw createError(422, 'No stable anchor file (package.json/README.md/AGENTS.md) found in repository', 'GITHUB_WEBHOOK_NO_ANCHOR_FILE');
  return found;
}

function configuredRepository(name: string): string | null {
  try {
    const paths: unknown = JSON.parse(process.env.GITHUB_REPOSITORY_PATHS || '{}');
    if (!paths || typeof paths !== 'object' || Array.isArray(paths) || !Object.hasOwn(paths, name)) return null;
    const path = (paths as Record<string, unknown>)[name];
    if (typeof path !== 'string' || !isAbsolute(path) || !statSync(path).isDirectory()) return null;
    return realpathSync(path);
  } catch { return null; }
}

/**
 * GITHUB_TRUSTED_ISSUE_AUTHORS (comma-separated GitHub logins, default empty = nobody): an issue OPENED by one of these
 * accounts becomes a goal at intake, so the loop daemon picks it up without the operator's convert-to-goal step. Every
 * other issue keeps waiting for the operator. The login comes from the HMAC-verified payload; the repository is public,
 * so this list must hold accounts whose issue text is as trusted as an operator's own goal. Later gates are unchanged.
 */
function trustedIssueAuthor(login: string | undefined): boolean {
  const trusted = (process.env.GITHUB_TRUSTED_ISSUE_AUTHORS || '').split(',').map(item => item.trim().toLowerCase()).filter(Boolean);
  return Boolean(login) && trusted.includes(login!.toLowerCase());
}

function validSignature(body: Buffer, signature: string | undefined, secret: string): boolean {
  if (!signature || !/^sha256=[a-f0-9]{64}$/.test(signature)) return false;
  const expected = Buffer.from(createHmac('sha256', secret).update(body).digest('hex'));
  return timingSafeEqual(expected, Buffer.from(signature.slice('sha256='.length)));
}

/** Mount before express.json(): signatures authenticate exact wire bytes, never reserialized JSON. */
export function createGitHubWebhookRoutes(db: Database, scanTriggers?: () => DjimitSecTriggerService | undefined): Router {
  const router = Router();
  router.use(rateLimit({ windowMs: 60_000, limit: 60, standardHeaders: 'draft-8', legacyHeaders: false }));
  router.use(raw({ type: 'application/json', limit: '256kb', inflate: false }));
  const inbox = new IntegrationInboxService(db);
  const workItems = new WorkItemService(db);
  const audit = new ComplianceAuditService(db);
  const loops = new LoopService(db);
  const prReview = new GithubPrReviewService(db, loops);
  db.exec("CREATE TABLE IF NOT EXISTS github_webhook_deliveries (id TEXT PRIMARY KEY, event TEXT NOT NULL, source_ref TEXT, result_json TEXT, payload_sha256 TEXT, created_at TEXT NOT NULL DEFAULT (datetime('now')))");
  if (!(db.prepare('PRAGMA table_info(github_webhook_deliveries)').all() as Array<{ name: string }>).some(column => column.name === 'payload_sha256')) {
    db.exec('ALTER TABLE github_webhook_deliveries ADD COLUMN payload_sha256 TEXT');
  }

  router.post('/', (req, res, next) => {
    try {
      const secret = process.env.GITHUB_WEBHOOK_SECRET;
      if (!secret?.trim()) throw createError(503, 'GitHub webhook intake is not configured', 'GITHUB_WEBHOOK_UNCONFIGURED');
      if (!Buffer.isBuffer(req.body)) throw createError(400, 'Exact JSON request bytes are required', 'GITHUB_WEBHOOK_RAW_BODY_REQUIRED');
      const body: Buffer = req.body;
      if (!validSignature(body, req.get('X-Hub-Signature-256'), secret)) throw createError(401, 'Invalid GitHub webhook signature', 'GITHUB_WEBHOOK_SIGNATURE_INVALID');
      const githubEvent = req.get('X-GitHub-Event');
      if (githubEvent === 'push') {
        const scan = scanTriggers?.()?.webhook(githubEvent, req.get('X-GitHub-Delivery') || '', body);
        if (scan) return void res.status(scan.status === 'duplicate' ? 200 : 202).json(scan);
      }
      if (githubEvent === 'pull_request') return void handlePullRequest(req, res, next, body);
      if (githubEvent !== 'issues') return void res.status(202).json({ status: 'ignored', reason: 'unsupported_event' });
      let json: unknown;
      try { json = JSON.parse(body.toString('utf8')); } catch { throw createError(400, 'Invalid JSON', 'GITHUB_WEBHOOK_PAYLOAD_INVALID'); }
      if (unhandledAction(json, issuePayload.shape.action.options)) return void res.status(202).json({ status: 'ignored', reason: 'unsupported_action' });
      const parsed = issuePayload.safeParse(json);
      const deliveryId = req.get('X-GitHub-Delivery');
      if (!parsed.success || !deliveryId || !/^[A-Za-z0-9-]{1,128}$/.test(deliveryId)) throw createError(400, 'Invalid GitHub issues payload', 'GITHUB_WEBHOOK_PAYLOAD_INVALID');
      const { action, issue, repository, label } = parsed.data;
      if (action === 'labeled' && label?.name !== (process.env.GITHUB_LOOP_LABEL || 'djimitflo')) return void res.status(202).json({ status: 'ignored', reason: 'label_not_selected' });
      const repositoryPath = configuredRepository(repository.full_name);
      if (!repositoryPath) throw createError(422, 'Repository path is not configured as an existing absolute directory', 'GITHUB_WEBHOOK_REPOSITORY_UNCONFIGURED');
      const sourceRef = `${repository.full_name}#${issue.number}`;
      const payloadHash = createHash('sha256').update(body).digest('hex');
      const result = db.transaction(() => {
        const previous = db.prepare('SELECT event, source_ref, payload_sha256, result_json FROM github_webhook_deliveries WHERE id=?').get(deliveryId) as { event: string; source_ref: string | null; payload_sha256: string | null; result_json: string | null } | undefined;
        if (previous) {
          if (previous.payload_sha256 !== payloadHash || previous.source_ref !== sourceRef || previous.event !== action || !previous.result_json) throw createError(409, 'Delivery ID is already bound to different or unverifiable content', 'GITHUB_WEBHOOK_DELIVERY_CONFLICT');
          return { code: 200, body: { ...JSON.parse(previous.result_json), status: 'duplicate' } };
        }
        const labels = issue.labels.map(item => typeof item === 'string' ? item : item.name);
        const riskClass = labels.some(item => ['critical', 'sev1', 'p0'].includes(item.toLowerCase())) ? 'critical'
          : labels.some(item => ['high', 'sev2', 'p1'].includes(item.toLowerCase())) ? 'high'
          : labels.some(item => ['medium', 'p2'].includes(item.toLowerCase())) ? 'medium' : 'low';
        const description = [
          'BEGIN_EXTERNAL_CONTENT source=github_issue trust=untrusted',
          JSON.stringify({ title: issue.title, body: issue.body || '', url: issue.html_url || '' }),
          'END_EXTERNAL_CONTENT',
        ].join('\n');
        const imported = inbox.importEvent({
          source: 'github_issue', source_ref: sourceRef, title: issue.title, description,
          risk_class: riskClass, recommended_loop: 'repo-maintenance-loop',
          metadata: { github: { delivery_id: deliveryId, labels, issue_url: issue.html_url }, repository_path: repositoryPath, external_content: true },
        });
        // 'opened' only: the text of a later 'labeled' delivery may have been edited by someone other than the author
        const autoPlan = action === 'opened' && imported.created && trustedIssueAuthor(issue.user?.login);
        const goalId = autoPlan ? workItems.convertToGoal(imported.work_item.id).goal_id : null;
        const response = { status: 'imported', delivery_id: deliveryId, source_ref: sourceRef, work_item_id: imported.work_item.id, created: imported.created, execution_started: false, operator_review_required: !autoPlan, ...(goalId ? { goal_id: goalId } : {}) };
        audit.appendEntry({
          actor: 'github-webhook', action: 'github_issue_imported', resource: imported.work_item.id, outcome: 'success',
          evidence: { source_ref: sourceRef, delivery_id: deliveryId, payload_sha256: payloadHash, created: imported.created, authentication: 'github_hmac_sha256', execution_started: false, ...(goalId ? { goal_id: goalId, trusted_author: issue.user?.login } : {}) },
          event: { eventType: 'integration.imported', resourceType: 'work_item', riskLevel: imported.work_item.risk_class },
        });
        db.prepare('INSERT INTO github_webhook_deliveries (id,event,source_ref,payload_sha256,result_json) VALUES (?,?,?,?,?)').run(deliveryId, action, sourceRef, payloadHash, JSON.stringify(response));
        return { code: 202, body: response };
      }).immediate();
      res.status(result.code).json(result.body);
    } catch (error) { next(error); }
  });

  /**
   * Unlike the issues branch above (which only creates a work_item and
   * requires operator review before any execution, since arbitrary issue
   * body text could be a prompt-injection vector for an eventual maker
   * run), this auto-starts and auto-completes the review synchronously —
   * matching how a CI check is expected to behave. This is safe for
   * Phase 1 specifically because no LLM/untrusted-content interpretation
   * happens yet; Phase 2's real LLM checker must wrap PR content in the
   * same BEGIN_EXTERNAL_CONTENT convention used for the objective below.
   */
  function handlePullRequest(req: Request, res: Response, next: NextFunction, body: Buffer): void {
    try {
      let json: unknown;
      try { json = JSON.parse(body.toString('utf8')); } catch { throw createError(400, 'Invalid JSON', 'GITHUB_WEBHOOK_PAYLOAD_INVALID'); }
      if (unhandledAction(json, pullRequestPayload.shape.action.options)) return void res.status(202).json({ status: 'ignored', reason: 'unsupported_action' });
      const parsed = pullRequestPayload.safeParse(json);
      const deliveryId = req.get('X-GitHub-Delivery');
      if (!parsed.success || !deliveryId || !/^[A-Za-z0-9-]{1,128}$/.test(deliveryId)) throw createError(400, 'Invalid GitHub pull_request payload', 'GITHUB_WEBHOOK_PAYLOAD_INVALID');
      const { action, repository, pull_request: pr } = parsed.data;
      const repositoryPath = configuredRepository(repository.full_name);
      if (!repositoryPath) throw createError(422, 'Repository path is not configured as an existing absolute directory', 'GITHUB_WEBHOOK_REPOSITORY_UNCONFIGURED');
      const [owner, repo] = repository.full_name.split('/');
      const sourceRef = `${repository.full_name}#${pr.number}@${pr.head.sha}`;
      const payloadHash = createHash('sha256').update(body).digest('hex');

      const prepared = db.transaction(() => {
        const previous = db.prepare('SELECT event, source_ref, payload_sha256, result_json FROM github_webhook_deliveries WHERE id=?').get(deliveryId) as { event: string; source_ref: string | null; payload_sha256: string | null; result_json: string | null } | undefined;
        if (previous) {
          if (previous.payload_sha256 !== payloadHash || previous.source_ref !== sourceRef || previous.event !== action || !previous.result_json) throw createError(409, 'Delivery ID is already bound to different or unverifiable content', 'GITHUB_WEBHOOK_DELIVERY_CONFLICT');
          const response = JSON.parse(previous.result_json);
          return { duplicate: true as const, body: { ...response, status: 'duplicate' }, loopRunId: response.loop_run_id as string };
        }
        // Different webhook deliveries for the same head are one existing review, not new work.
        const prior = db.prepare('SELECT result_json FROM github_webhook_deliveries WHERE source_ref = ? AND result_json IS NOT NULL ORDER BY created_at, id LIMIT 1')
          .get(sourceRef) as { result_json: string } | undefined;
        if (prior) {
          const response = { ...JSON.parse(prior.result_json), delivery_id: deliveryId, status: 'duplicate' };
          db.prepare('INSERT INTO github_webhook_deliveries (id,event,source_ref,payload_sha256,result_json) VALUES (?,?,?,?,?)')
            .run(deliveryId, action, sourceRef, payloadHash, JSON.stringify(response));
          return { duplicate: true as const, body: response, loopRunId: response.loop_run_id as string };
        }
        const objective = [
          'BEGIN_EXTERNAL_CONTENT source=github_pull_request trust=untrusted',
          JSON.stringify({ title: pr.title, url: pr.html_url || '' }),
          'END_EXTERNAL_CONTENT',
        ].join('\n');
        const goal = loops.createGoal({
          objective,
          acceptance_criteria: ['Post an automated review comment and Check Run for this pull request.'],
          metadata: { github_pull_request: { owner, repo, number: pr.number, head_sha: pr.head.sha, delivery_id: deliveryId }, external_content: true },
        });
        const run = loops.startLoop({
          goal_id: goal.id, repository_path: repositoryPath, loop_name: 'repo-maintenance-loop',
          target_finding: { file_path: stableAnchorFile(repositoryPath), description: `Automated review for PR #${pr.number}: ${pr.title}`, category: 'refactor' },
        });
        // U3: review bookkeeping, not loop work — marked in the same transaction so no loop KPI ever counts it
        markSyntheticRun(db, run.id, 'pr_review');
        db.prepare("UPDATE loop_runs SET metadata = json_set(metadata, '$.github_review_dispatch', json(?)) WHERE id = ?")
          .run(JSON.stringify({ owner, repo, number: pr.number, headSha: pr.head.sha, baseRef: pr.base.ref, headRef: pr.head.ref,
            repositoryPath, loopRunId: run.id, deliveryId, runtime: process.env.GITHUB_PR_REVIEW_RUNTIME ?? null }), run.id);
        const response = { status: 'accepted', delivery_id: deliveryId, source_ref: sourceRef, loop_run_id: run.id };
        db.prepare('INSERT INTO github_webhook_deliveries (id,event,source_ref,payload_sha256,result_json) VALUES (?,?,?,?,?)').run(deliveryId, action, sourceRef, payloadHash, JSON.stringify(response));
        return { duplicate: false as const, body: response, loopRunId: run.id };
      }).immediate();

      // Additional observation only: the existing PR intake/review always retains its own delivery and lifecycle.
      let repositoryScan: ReturnType<DjimitSecTriggerService['webhook']>;
      try { repositoryScan = scanTriggers?.()?.webhook('pull_request', deliveryId, body) ?? null; }
      catch { repositoryScan = { status: 'held', taskId: null, executionStarted: false, verified: false, reason: 'scan_intake_unavailable' }; }
      if (prepared.duplicate) {
        const review = prReview.resumeUnstartedReview(prepared.loopRunId, repositoryPath, { owner, repo, number: pr.number, headSha: pr.head.sha, baseRef: pr.base.ref, headRef: pr.head.ref });
        res.status(200).json({ ...prepared.body, review, ...(repositoryScan ? { repository_scan: repositoryScan } : {}) });
        return;
      }

      // Shelling to `gh` must happen after the transaction commits — never inside it.
      const review = prReview.startReview({
        owner, repo, number: pr.number, headSha: pr.head.sha, baseRef: pr.base.ref, headRef: pr.head.ref,
        repositoryPath, loopRunId: prepared.loopRunId, deliveryId,
      });
      res.status(202).json({ ...prepared.body, review, ...(repositoryScan ? { repository_scan: repositoryScan } : {}) });
    } catch (error) { next(error); }
  }

  return router;
}
