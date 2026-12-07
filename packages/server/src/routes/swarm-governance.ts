/**
 * Governance routes — proof runs, evolution, assurance, memory candidates.
 *
 * Extracted from swarms.ts (Phase B3 decomposition).
 * Handles: proof run lifecycle, evolution cycles, agent assurance (traces,
 * checkpoints, evals, reflections), memory candidate management.
 */

import { Router } from 'express';
import { AuditEventType, RiskLevel, ROLE_PERMISSIONS, WebSocketEventType, type UserRole } from '@djimitflo/shared';
import { AuditService } from '../services/audit-service';
import type { Database } from 'better-sqlite3';
import { createError } from '../middleware/error-handler';
import type { AuthMiddleware } from '../middleware/auth';
import { AgentAssuranceService } from '../services/agent-assurance-service';
import { MemoryCandidateService } from '../services/memory-candidate-service';
import { ProofRunService, type ProofRunSummary } from '../services/proof-run-service';
import { SwarmStatusService } from '../services/swarm-status-service';
import { KnowledgeRuntimeService } from '../services/knowledge-runtime-service';
import { CsSkillSwarmHarnessService } from '../services/cs-skill-swarm-harness-service';
import type { WebSocketService } from '../services/websocket-service';
import { param } from './params';

function boundedLimit(value: unknown, maximum = 500): number | undefined {
  if (value === undefined) return undefined;
  const limit = Number(value);
  if (!Number.isInteger(limit) || limit < 1 || limit > maximum) {
    throw createError(400, `limit must be an integer between 1 and ${maximum}`, 'VALIDATION_ERROR');
  }
  return limit;
}

function mapProofRunError(error: unknown): unknown {
  const message = error instanceof Error ? error.message : String(error);
  if (message === 'PROOF_RUN_NOT_FOUND') return createError(404, 'Proof run not found', 'PROOF_RUN_NOT_FOUND');
  if (message === 'PROOF_RUN_RUNTIME_UNSUPPORTED') return createError(400, 'Unsupported proof runtime', 'PROOF_RUN_RUNTIME_UNSUPPORTED');
  if (message.startsWith('PROOF_RUN_RUNTIME_FAILED')) return createError(503, message, 'PROOF_RUN_RUNTIME_FAILED');
  if (message === 'PROOF_RUN_VERIFICATION_BLOCKED') return createError(422, 'Proof run verification blocked', 'PROOF_RUN_VERIFICATION_BLOCKED');
  if (message === 'PROOF_RUN_COMPLETE_FAILED') return createError(500, 'Proof run completion failed', 'PROOF_RUN_COMPLETE_FAILED');
  return error;
}

function mapAssuranceError(error: unknown): unknown {
  const message = error instanceof Error ? error.message : String(error);
  if (message === 'ASSURANCE_SECRET_DETECTED') return createError(400, 'assurance input appears to contain a secret', 'ASSURANCE_SECRET_DETECTED');
  if (message === 'ASSURANCE_TRACE_REQUIRED') return createError(400, 'trace_id is required', 'ASSURANCE_TRACE_REQUIRED');
  if (message === 'ASSURANCE_SPAN_NAME_REQUIRED') return createError(400, 'span name is required', 'ASSURANCE_SPAN_NAME_REQUIRED');
  if (message === 'ASSURANCE_SPAN_TYPE_INVALID') return createError(400, 'span_type is invalid', 'ASSURANCE_SPAN_TYPE_INVALID');
  if (message === 'ASSURANCE_SPAN_STATUS_INVALID') return createError(400, 'span status is invalid', 'ASSURANCE_SPAN_STATUS_INVALID');
  if (message === 'ASSURANCE_LOOP_RUN_REQUIRED') return createError(400, 'loop_run_id is required', 'ASSURANCE_LOOP_RUN_REQUIRED');
  if (message === 'ASSURANCE_CHECKPOINT_LABEL_REQUIRED') return createError(400, 'checkpoint label is required', 'ASSURANCE_CHECKPOINT_LABEL_REQUIRED');
  if (message === 'ASSURANCE_LOOP_RUN_NOT_FOUND') return createError(404, 'Loop run not found', 'ASSURANCE_LOOP_RUN_NOT_FOUND');
  if (message === 'ASSURANCE_CHECKPOINT_NOT_FOUND') return createError(404, 'Checkpoint not found', 'ASSURANCE_CHECKPOINT_NOT_FOUND');
  if (message === 'ASSURANCE_EVAL_SUITE_REQUIRED') return createError(400, 'suite_name is required', 'ASSURANCE_EVAL_SUITE_REQUIRED');
  if (message === 'ASSURANCE_EVAL_TARGET_INVALID') return createError(400, 'target_type is invalid', 'ASSURANCE_EVAL_TARGET_INVALID');
  if (message === 'ASSURANCE_SCOPE_INVALID') return createError(400, 'capability scope is invalid', 'ASSURANCE_SCOPE_INVALID');
  if (message === 'ASSURANCE_RISK_INVALID') return createError(400, 'risk_class is invalid', 'ASSURANCE_RISK_INVALID');
  if (message === 'ASSURANCE_CAPABILITY_APPROVAL_REQUIRED') return createError(409, 'high-risk capability tokens require explicit approval', 'ASSURANCE_CAPABILITY_APPROVAL_REQUIRED');
  if (message === 'ASSURANCE_REFLECTION_SOURCE_INVALID') return createError(400, 'reflection source_type is invalid', 'ASSURANCE_REFLECTION_SOURCE_INVALID');
  if (message === 'ASSURANCE_REFLECTION_SOURCE_REQUIRED') return createError(400, 'reflection source_ref is required', 'ASSURANCE_REFLECTION_SOURCE_REQUIRED');
  if (message === 'ASSURANCE_REFLECTION_LESSON_REQUIRED') return createError(400, 'reflection lesson is required', 'ASSURANCE_REFLECTION_LESSON_REQUIRED');
  return error;
}

function mapMemoryCandidateError(error: unknown): unknown {
  const message = error instanceof Error ? error.message : String(error);
  if (message === 'MEMORY_CANDIDATE_NOT_FOUND') return createError(404, 'Memory candidate not found', 'MEMORY_CANDIDATE_NOT_FOUND');
  if (message === 'MEMORY_CANDIDATE_TITLE_REQUIRED') return createError(400, 'title is required', 'MEMORY_CANDIDATE_TITLE_REQUIRED');
  if (message === 'MEMORY_CANDIDATE_CONTENT_REQUIRED') return createError(400, 'content is required', 'MEMORY_CANDIDATE_CONTENT_REQUIRED');
  if (message === 'MEMORY_CANDIDATE_TYPE_INVALID') return createError(400, 'memory_type is invalid', 'MEMORY_CANDIDATE_TYPE_INVALID');
  if (message === 'MEMORY_CANDIDATE_SECRET_DETECTED') return createError(400, 'memory candidate appears to contain a secret', 'MEMORY_CANDIDATE_SECRET_DETECTED');
  if (message === 'MEMORY_PROMOTION_HUMAN_APPROVAL_REQUIRED') return createError(409, 'human approval is required before memory promotion', 'MEMORY_PROMOTION_HUMAN_APPROVAL_REQUIRED');
  if (message === 'MEMORY_PROMOTION_REVIEW_REQUIRED') return createError(409, 'review is required before memory promotion', 'MEMORY_PROMOTION_REVIEW_REQUIRED');
  if (message === 'MEMORY_PROMOTION_REJECTED_CANDIDATE') return createError(409, 'rejected memory candidate cannot be promoted', 'MEMORY_PROMOTION_REJECTED_CANDIDATE');
  if (message === 'MEMORY_PROMOTION_SINK_FAILED') return createError(502, 'memory promotion sink failed', 'MEMORY_PROMOTION_SINK_FAILED');
  if (message === 'MEMORY_REJECT_ALREADY_PROMOTED') return createError(409, 'a promoted memory cannot be rejected here', 'MEMORY_REJECT_ALREADY_PROMOTED');
  return error;
}

function mapCsSkillSwarmHarnessError(error: unknown): unknown {
  const message = error instanceof Error ? error.message : String(error);
  if (message === 'CS_SKILL_SWARM_RUNTIME_INVALID') return createError(400, 'Unsupported CS skill swarm runtime', 'CS_SKILL_SWARM_RUNTIME_INVALID');
  return error;
}

/** UX-1: the enum value ('proof_run.updated') — the literal 'PROOF_RUN_UPDATED' never matched a dashboard subscription. */
export function emitProofRunUpdated(wsService: WebSocketService | undefined, summary: ProofRunSummary) {
  if (!wsService) return;
  wsService.broadcastToAuthenticated({
    type: WebSocketEventType.PROOF_RUN_UPDATED,
    payload: { id: summary.id, status: summary.status, passed: summary.passed, rollback_safe: summary.rollback_safe, runtime: summary.runtime },
    timestamp: new Date().toISOString(),
  } as any);
}

export function createGovernanceRoutes(db: Database, auth?: AuthMiddleware, wsService?: WebSocketService): Router {
  const router = Router();
  const requirePermission = auth?.requirePermission ?? ((_perm: string) => (_req: any, _res: any, next: any) => next());
  const service = new SwarmStatusService(db);
  const assurance = new AgentAssuranceService(db);
  const proofRuns = new ProofRunService(db);
  const memoryCandidates = new MemoryCandidateService(db);
  const audit = new AuditService(db);
  const knowledgeRuntime = new KnowledgeRuntimeService(db);
  const csSkillSwarmHarness = new CsSkillSwarmHarnessService(db);

  // Proof runs
  router.post('/proof-runs', requirePermission('write:governance'), async (req, res, next) => {
    try {
      // AUTHZ-F1: the proof run completes its loop run with this ref (completeLoopRun's human gate). Like POST /loops/runs/:id/complete
      // it is the authenticated caller holding approve:task (operator:<id>), never a body string.
      const body = (req.body || {}) as { runtime?: string; skip_permissions?: boolean; human_approval_ref?: unknown };
      const actor = req.user?.sub || req.user?.email;
      const mayApprove = Boolean(actor && ROLE_PERMISSIONS[req.user?.role as UserRole]?.includes('approve:task'));
      const requested = typeof body.human_approval_ref === 'string' && body.human_approval_ref.trim() !== '';
      const summary = await proofRuns.create({ ...body, human_approval_ref: mayApprove && requested ? `operator:${actor}` : undefined });
      emitProofRunUpdated(wsService, summary); res.status(201).json(summary);
    } catch (error) { next(mapProofRunError(error)); }
  });

  router.get('/proof-runs/latest', requirePermission('read:evidence'), (_req, res, next) => {
    try { const latest = proofRuns.latest(); if (!latest) throw new Error('PROOF_RUN_NOT_FOUND'); res.json(latest); } catch (error) { next(mapProofRunError(error)); }
  });

  router.get('/proof-runs/:id', requirePermission('read:evidence'), (req, res, next) => {
    try { res.json(proofRuns.get(param(req, 'id'))); } catch (error) { next(mapProofRunError(error)); }
  });

  router.post('/proof-runs/:id/rollback', requirePermission('write:governance'), (req, res, next) => {
    try { const summary = proofRuns.rollback(param(req, 'id')); emitProofRunUpdated(wsService, summary); res.json(summary); } catch (error) { next(mapProofRunError(error)); }
  });

  // Evolution
  router.post('/evolution/run', requirePermission('write:governance'), (req, res, next) => {
    try { res.status(201).json(service.runEvolutionCycle(req.body || {})); } catch (error) { next(mapAssuranceError(error)); }
  });

  router.post('/evolution/close-loop', requirePermission('write:governance'), (req, res, next) => {
    try { res.status(201).json(knowledgeRuntime.closeLoop(req.body || {})); } catch (error) { next(error); }
  });

  // CS skill intelligence
  router.post('/cs-skill-intelligence/run', requirePermission('write:swarm_action'), async (req, res, next) => {
    try { res.status(201).json(await csSkillSwarmHarness.run(req.body || {})); } catch (error) { next(mapCsSkillSwarmHarnessError(error)); }
  });

  // Assurance
  router.get('/assurance/summary', requirePermission('read:evidence'), (_req, res, next) => {
    try { res.json(assurance.summary()); } catch (error) { next(error); }
  });

  router.post('/assurance/trace-spans', requirePermission('write:swarm_action'), (req, res, next) => {
    try { res.status(201).json(assurance.createTraceSpan(req.body || {})); } catch (error) { next(mapAssuranceError(error)); }
  });

  router.get('/assurance/traces/:traceId', requirePermission('read:evidence'), (req, res, next) => {
    try { res.json(assurance.getTrace(param(req, 'traceId'))); } catch (error) { next(mapAssuranceError(error)); }
  });

  router.post('/assurance/checkpoints', requirePermission('write:swarm_action'), (req, res, next) => {
    try { res.status(201).json(assurance.createCheckpoint(req.body || {})); } catch (error) { next(mapAssuranceError(error)); }
  });

  router.post('/assurance/checkpoints/:id/branch', requirePermission('write:swarm_action'), (req, res, next) => {
    try { res.status(201).json(assurance.branchCheckpoint(param(req, 'id'), req.body || {})); } catch (error) { next(mapAssuranceError(error)); }
  });

  router.post('/assurance/evals/run', requirePermission('write:swarm_action'), (req, res, next) => {
    try { res.status(201).json(assurance.runEval(req.body || {})); } catch (error) { next(mapAssuranceError(error)); }
  });

  router.get('/assurance/capability-tokens', requirePermission('read:evidence'), (req, res, next) => {
    try { res.json(assurance.listCapabilityTokens(boundedLimit(req.query.limit))); } catch (error) { next(mapAssuranceError(error)); }
  });

  router.post('/assurance/capability-tokens', requirePermission('write:swarm_action'), (req, res, next) => {
    try { res.status(201).json(assurance.issueCapabilityToken(req.body || {})); } catch (error) { next(mapAssuranceError(error)); }
  });

  router.get('/assurance/reflections', requirePermission('read:evidence'), (req, res, next) => {
    try { res.json(assurance.listReflections(boundedLimit(req.query.limit))); } catch (error) { next(mapAssuranceError(error)); }
  });

  router.post('/assurance/reflections', requirePermission('write:swarm_action'), (req, res, next) => {
    try { res.status(201).json(assurance.createReflection(req.body || {})); } catch (error) { next(mapAssuranceError(error)); }
  });

  // Memory candidates
  router.get('/memory/candidates', requirePermission('read:evidence'), (req, res, next) => {
    try { res.json({ candidates: memoryCandidates.list(boundedLimit(req.query.limit)) }); } catch (error) { next(error); }
  });

  router.post('/memory/candidates', requirePermission('write:claim'), (req, res, next) => {
    try { res.status(201).json(memoryCandidates.create(req.body || {})); } catch (error) { next(mapMemoryCandidateError(error)); }
  });

  router.post('/memory/candidates/:id/reject', requirePermission('approve:task'), (req, res, next) => {
    try {
      const actor = req.user?.sub || req.user?.email;
      if (!actor) throw createError(401, 'Authentication required', 'AUTH_REQUIRED');
      const out = memoryCandidates.reject(param(req, 'id'), actor, String(req.body?.reason ?? ''));
      audit.record({ event_type: AuditEventType.POLICY_UPDATED, action: 'memory_candidate_rejected', resource_type: 'memory_candidate', resource_id: param(req, 'id'),
        user_id: actor, risk_level: RiskLevel.MEDIUM, metadata: { reason: String(req.body?.reason ?? '').slice(0, 300) } });
      res.json(out);
    } catch (error) { next(mapMemoryCandidateError(error)); }
  });

  router.post('/memory/candidates/:id/promote', requirePermission('approve:task'), async (req, res, next) => {
    try {
      const approvedBy = req.user?.sub || req.user?.email;
      let out = memoryCandidates.promote(param(req, 'id'), {
        sinks: req.body?.sinks,
        human_approved: req.body?.human_approved === true && Boolean(approvedBy),
        approved_by: req.body?.human_approved === true ? approvedBy : undefined,
        actor: approvedBy,
        // P0-9: the human gate is satisfied only by the authenticated user id, never by a body or machine string
        approver_user_id: req.body?.human_approved === true ? req.user?.sub : undefined,
      });
      if (out.sinks.some(sink => sink.sink === 'qdrant' && sink.status !== 'pass') &&
          (!Array.isArray(req.body?.sinks) || req.body.sinks.includes('qdrant'))) {
        await memoryCandidates.upsertToSwarmMemory(out.candidate.id);
        const candidate = memoryCandidates.get(out.candidate.id);
        out = { candidate, sinks: candidate.metadata.promoted_sinks as Array<Record<string, unknown>> };
      }
      audit.record({ event_type: AuditEventType.POLICY_UPDATED, action: 'memory_candidate_promoted', resource_type: 'memory_candidate', resource_id: param(req, 'id'),
        user_id: approvedBy, risk_level: RiskLevel.MEDIUM, metadata: { human_approved: req.body?.human_approved === true, sinks: req.body?.sinks ?? null } });
      res.json(out);
    } catch (error) { next(mapMemoryCandidateError(error)); }
  });

  return router;
}
