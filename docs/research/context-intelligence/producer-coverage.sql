-- Read-only SQLite query. One row per task created in the previous seven days.
-- The output groups tasks by linked lease role. Mixed roles keep a separate bucket.
-- A recorded assignment or block is evidence of preparation, independent of admission.
WITH recent AS (
  SELECT id, CASE WHEN json_valid(metadata) THEN metadata ELSE '{}' END AS meta
  FROM tasks WHERE julianday(created_at) BETWEEN julianday('now', '-7 days') AND julianday('now')
), leases AS (
  SELECT role, CASE WHEN json_valid(metadata) THEN metadata ELSE '{}' END AS meta FROM worker_leases
), per_task AS (
  SELECT t.id, CASE WHEN COUNT(l.role) = 0 THEN 'no_linked_lease'
                    WHEN COUNT(DISTINCT l.role) = 1 THEN MIN(l.role) ELSE 'multiple_roles' END AS lease_role,
         MAX(CASE WHEN length(json_extract(t.meta, '$.context_snapshot.sha256')) = 64 THEN 1 ELSE 0 END) AS intake_hash,
         MAX(CASE WHEN length(json_extract(l.meta, '$.assignment_receipt.assignment_sha256')) = 64 THEN 1 ELSE 0 END) AS assignment_hash,
         MAX(CASE WHEN EXISTS (SELECT 1 FROM json_each(l.meta, '$.assignment_receipt.blocks') b
                               WHERE b.type = 'object' AND length(json_extract(b.value, '$.sha256')) = 64)
                  THEN 1 ELSE 0 END) AS recorded_block,
         EXISTS (SELECT 1 FROM execution_events e WHERE e.task_id = t.id
                 AND json_extract(CASE WHEN json_valid(e.metadata) THEN e.metadata END, '$.source') = 'execution-engine'
                 AND json_extract(CASE WHEN json_valid(e.metadata) THEN e.metadata END, '$.phase') = 'admitted') AS admitted
  FROM recent t LEFT JOIN leases l ON json_extract(l.meta, '$.execution_task_id') = t.id
  GROUP BY t.id
)
SELECT lease_role, COUNT(*) AS tasks, SUM(intake_hash) AS intake_hashes,
       SUM(assignment_hash) AS assignment_hashes, SUM(recorded_block) AS tasks_with_recorded_blocks,
       SUM(admitted) AS admitted, SUM(admitted * recorded_block) AS admitted_with_recorded_blocks
FROM per_task GROUP BY lease_role ORDER BY lease_role;
