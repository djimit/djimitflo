-- Bind :start and :end to UTC ISO timestamps. All attempts within the
-- creation window, including retries. Current proposal status is descriptive.
WITH attempts AS (
  SELECT w.status, w.role, w.loop_run_id, i.id AS proposal, i.status AS outcome,
    CASE WHEN json_valid(w.metadata) THEN
      CASE WHEN json_type(w.metadata,'$.runtime_usage.total_tokens')='integer'
        AND json_extract(w.metadata,'$.runtime_usage.total_tokens') BETWEEN 0 AND 9007199254740991
        THEN json_extract(w.metadata,'$.runtime_usage.total_tokens') END END AS tokens,
    CASE WHEN json_valid(w.metadata) THEN json_extract(w.metadata,'$.timed_out') END AS timed_out
  FROM worker_leases w JOIN loop_runs r ON r.id=w.loop_run_id
  LEFT JOIN goals g ON g.id=r.goal_id LEFT JOIN self_improvements i ON i.id=g.improvement_id
  WHERE w.runtime='opencode' AND w.role IN ('maker','checker','security_checker')
    AND w.created_at>=:start AND w.created_at<:end
    AND coalesce(json_extract(nullif(r.metadata,''),'$.synthetic'),0)!=1
    AND NOT (r.loop_name='repo-maintenance-loop' AND EXISTS (
      SELECT 1 FROM worker_leases m WHERE m.loop_run_id=r.id AND m.role='maker' AND m.runtime='manual'))
), buckets AS (
  SELECT 'all' AS kind, * FROM attempts
  UNION ALL SELECT role || '/' || status || CASE WHEN timed_out=1 THEN '/timeout' ELSE '' END, * FROM attempts
)
SELECT kind, count(*) AS attempts, count(tokens) AS measured, sum(tokens) AS observed_tokens,
  count(DISTINCT CASE WHEN outcome='verified' THEN proposal END) AS linked_currently_verified,
  CASE WHEN kind='all' AND count(*)=count(tokens) AND count(proposal)=count(*)
    THEN 1.0*sum(tokens)/nullif(count(DISTINCT CASE WHEN outcome='verified' THEN proposal END),0)
  END AS window_tokens_per_linked_verified
FROM buckets GROUP BY kind ORDER BY kind
