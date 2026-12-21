import type { Database } from 'better-sqlite3';
import { realRunSql } from './synthetic-runs';
import { TaskRouter, type RiskClass } from './task-router';

export const repairShadow = (env: NodeJS.ProcessEnv) => env.REPAIR_ROUTING_MODE === 'shadow';

interface Sample {
  objective: string | null;
  risk: RiskClass | null;
  timedOut: number | null;
  checks: string | null;
  retry: number | null;
  parent: string | null;
}

function failure(row: Sample) {
  if (row.timedOut === 1) return 'timeout';
  if (!row.checks) return;
  let checks: unknown;
  try { checks = JSON.parse(row.checks); } catch { return; }
  if (!Array.isArray(checks)) return;
  if (checks.some(c => c?.exit_status === 127 || c?.reason === 'missing_script')) return;
  const failures = checks.filter(c => c?.status === 'fail');
  if (failures.length && failures.every(c => c.timed_out === true)) return 'timeout';
  const failed = failures.filter(c => c.timed_out === false && Number.isInteger(c.exit_status) && c.exit_status > 0)
    .map(c => c.name);
  if (failed.includes('type-check')) return 'typecheck';
  if (failed.includes('test:changed') || failed.includes('test')) return 'test';
  return undefined;
}

/** Retrospective advice only. A lease is a sample, not a distinct goal or a verified repair. */
export function repairEvidence(db: Database, since: string, env: NodeJS.ProcessEnv, now: number) {
  if (!repairShadow(env)) return null;
  try {
    const rows = db.prepare(`WITH recent AS (
      SELECT w.id, w.created_at, l.goal_id, CASE WHEN json_valid(w.metadata) THEN w.metadata END AS m
      FROM worker_leases w JOIN loop_runs l ON l.id=w.loop_run_id
      WHERE w.role='maker' AND w.status='failed' AND ${realRunSql('l')}
        AND julianday(w.created_at) BETWEEN julianday(?) AND julianday(?)
      ORDER BY julianday(w.created_at) DESC, w.id LIMIT 501
    )
    SELECT CASE WHEN length(g.objective) <= 8192 THEN g.objective END AS objective, g.risk_class AS risk,
      (json_extract(m,'$.timed_out') IS 1 OR json_extract(m,'$.runtime_timed_out') IS 1) AS timedOut,
      json_extract(m,'$.deterministic_checks') AS checks, json_extract(m,'$.retry_attempt') AS retry,
      json_extract(m,'$.retry_of_maker_lease_id') AS parent
    FROM recent LEFT JOIN goals g ON g.id=recent.goal_id
    ORDER BY julianday(recent.created_at) DESC, recent.id`).all(since, new Date(now).toISOString()) as Sample[];
    const router = new TaskRouter();
    const counts = { sampled: Math.min(500, rows.length), truncated: rows.length > 500, insufficient: 0,
      diagnose: 0, repair: 0, defer: 0, timeouts: { execution: 0, check: 0 },
      failures: { timeout: 0, test: 0, typecheck: 0 } };
    for (const row of rows.slice(0, 500)) {
      const kind = failure(row);
      if (!kind || typeof row.objective !== 'string' || !row.objective.trim() || !row.risk ||
          (row.parent != null && !row.retry)) {
        counts.insufficient++;
        continue;
      }
      const preview = router.previewRepair({ description: row.objective, risk_class: row.risk },
        { failure: kind, retries: row.retry ?? 0 }, env);
      if (!preview) { counts.insufficient++; continue; }
      counts[preview.action]++;
      counts.failures[kind]++;
      if (kind === 'timeout') counts.timeouts[row.timedOut === 1 ? 'execution' : 'check']++;
    }
    return counts;
  } catch { return null; }
}
