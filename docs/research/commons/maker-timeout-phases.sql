-- Read-only falsifier for 59ab8728. Use the actual pre-proposal signal receipt.
-- An event-stream cap can hide later activity. Neither task.failed_at nor the
-- timestamp recorded when the lease wrapper collected the error is the timer firing.
WITH proposal AS (
  SELECT id, created_at, evidence_refs_json FROM self_improvements
  WHERE id = '59ab8728-50af-440f-b9e3-ae9064c81fb7'
), signal AS (
  SELECT j.id, j.answers_json FROM judgments j, proposal p
  WHERE j.judgment = 'commons_signal' AND j.mode = 'on'
    AND j.subject_id IN (
      SELECT substr(value, 8) FROM json_each(p.evidence_refs_json) WHERE value LIKE 'signal:%'
    ) AND j.created_at <= p.created_at
  ORDER BY j.created_at DESC, j.id DESC LIMIT 1
), cohort AS (
  SELECT s.id AS signal_id, substr(r.value, 7) AS lease_id
  FROM signal s, json_each(s.answers_json, '$.evidence_refs') r
  WHERE r.value LIKE 'lease:%'
)
SELECT c.signal_id, c.lease_id, w.created_at AS lease_created_at,
  min(CASE WHEN e.event_type = 'approval.granted' THEN e.timestamp END) AS approval_granted_at,
  t.started_at AS task_started_at,
  min(CASE WHEN e.event_type = 'tool.call' THEN e.timestamp END) AS first_observed_tool_call_at,
  max(CASE WHEN e.event_type = 'tool.call' THEN e.timestamp END) AS last_observed_tool_call_at,
  min(CASE WHEN e.event_type = 'stream.truncated' THEN e.timestamp END) AS stream_truncated_at,
  t.failed_at AS task_failed_at,
  json_extract(w.metadata, '$.runtime_timed_out_at') AS wrapper_observed_timeout_at,
  json_extract(w.budget_json, '$.max_runtime_minutes') AS lease_budget_minutes,
  json_extract(t.metadata, '$.timeoutMs') AS executor_deadline_ms,
  round((julianday(t.started_at) - julianday(w.created_at)) * 86400, 3) AS pre_dispatch_seconds,
  round((julianday(t.failed_at) - julianday(t.started_at)) * 86400, 3) AS task_seconds
FROM cohort c
LEFT JOIN worker_leases w ON w.id = c.lease_id
LEFT JOIN tasks t ON t.id = json_extract(w.metadata, '$.execution_task_id')
LEFT JOIN execution_events e ON e.task_id = t.id
GROUP BY c.signal_id, c.lease_id
ORDER BY c.lease_id;
