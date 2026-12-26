import type { ApprovalContext, AuthTokenPayload } from '@djimitflo/shared';
import { AuthorizationService } from './authorization-service';
export type { ApprovalContext } from '@djimitflo/shared';
import type { Database } from 'better-sqlite3';

/**
 * What a human needs to decide on a worker-execution approval: which goal/proposal it belongs to, what will run,
 * and where. The queue used to show only the policy text ("Matched policy: ..."), so an approval for an
 * autonomous maker looked identical to any other task and expired unseen (2026-09-21).
 */
export function approvalContext(db: Database, taskId: string, user?: AuthTokenPayload): ApprovalContext | null {
  try {
    const task = db.prepare('SELECT description, metadata FROM tasks WHERE id = ?').get(taskId) as { description: string | null; metadata: string | null } | undefined;
    if (!task) return null;
    const meta = JSON.parse(task.metadata || '{}') as { loop_run_id?: string; lease_id?: string; workingDirectory?: string };
    if (!meta.loop_run_id) return null;
    const run = db.prepare('SELECT goal_id FROM loop_runs WHERE id = ?').get(meta.loop_run_id) as { goal_id: string | null } | undefined;
    const goal = run?.goal_id ? db.prepare('SELECT objective, improvement_id FROM goals WHERE id = ?').get(run.goal_id) as { objective: string | null; improvement_id: string | null } | undefined : undefined;
    const proposal = goal?.improvement_id ? db.prepare('SELECT title FROM self_improvements WHERE id = ?').get(goal.improvement_id) as { title: string } | undefined : undefined;
    const lease = meta.lease_id ? db.prepare('SELECT role, runtime FROM worker_leases WHERE id = ?').get(meta.lease_id) as { role: string; runtime: string } | undefined : undefined;
    const research = process.env.COMMONS_APPROVAL_CONTEXT_MODE === 'shadow' && user && AuthorizationService.isPrivileged(user) && meta.lease_id && goal?.improvement_id
      ? researchContext(db, taskId, meta.loop_run_id, meta.lease_id) : undefined;
    return {
      ...(research ? { research } : {}),
      kind: 'loop_worker',
      goal_objective: goal?.objective ? goal.objective.slice(0, 400) : null,
      proposal_title: proposal?.title ?? null,
      loop_run_id: meta.loop_run_id,
      lease_role: lease?.role ?? null,
      runtime: lease?.runtime ?? null,
      working_directory: meta.workingDirectory ?? null,
      prompt_preview: task.description ? task.description.slice(0, 500) : null,
    };
  } catch {
    return null; // context is a convenience; never break the approval queue over it
  }
}

// Only the server-recorded execution task can acquire the review through a lease.
function researchContext(db: Database, taskId: string, runId: string, leaseId: string): ApprovalContext['research'] {
  try {
    return db.prepare(`SELECT review.status AS review_status, review.reply_count AS replies,
          (SELECT count(*) FROM worker_leases c WHERE c.loop_run_id=w.loop_run_id AND c.role IN ('checker','security_checker') AND c.status='completed' AND json_extract(CASE WHEN json_valid(c.metadata) THEN c.metadata END,'$.verdict')='accepted') AS accepted_checks,
          (SELECT count(*) FROM worker_leases c WHERE c.loop_run_id=w.loop_run_id AND c.role IN ('checker','security_checker') AND c.status='completed' AND json_extract(CASE WHEN json_valid(c.metadata) THEN c.metadata END,'$.verdict') IN ('needs_revision','rejected','insufficient_evidence')) AS adverse_checks,
          CASE WHEN review.improvement_id = proposal.id THEN 'proposal' ELSE 'parent' END AS review_scope,
          CASE WHEN json_valid(g.budget_json) THEN CASE WHEN json_type(g.budget_json,'$.max_tokens')='integer'
            AND json_extract(g.budget_json,'$.max_tokens')>0 THEN json_extract(g.budget_json,'$.max_tokens') END END AS goal_token_limit,
          (SELECT c.runtime FROM worker_leases c WHERE c.loop_run_id = w.loop_run_id AND c.role='checker'
            AND w.role='maker' AND json_extract(CASE WHEN json_valid(c.metadata) THEN c.metadata END,'$.maker_lease_id')=w.id AND c.status IN ('prepared','running')
            GROUP BY c.loop_run_id HAVING count(*)=1) AS checker_runtime
        FROM worker_leases w JOIN loop_runs r ON r.id=w.loop_run_id JOIN goals g ON g.id=r.goal_id
        JOIN self_improvements proposal ON proposal.id=g.improvement_id
        JOIN commons_proposal_reviews review ON review.improvement_id IN (proposal.id,proposal.refined_from_id)
        WHERE w.id=? AND w.loop_run_id=? AND json_extract(CASE WHEN json_valid(w.metadata) THEN w.metadata END,'$.execution_task_id')=?
        ORDER BY review.improvement_id=proposal.id DESC LIMIT 1`).get(leaseId, runId, taskId) as ApprovalContext['research'];
  } catch {
    return undefined; // A missing historical review table must preserve the basic approval context.
  }
}
