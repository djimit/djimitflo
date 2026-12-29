SELECT l.id AS run, json_extract(l.metadata,'$.pr_url') AS url,
       json_extract(l.metadata,'$.pr_outcome.merged_at') AS merged,
       json_extract(l.metadata,'$.pr_outcome.settled_at') AS settled,
       json_extract(l.metadata,'$.pr_outcome.survived') AS survived,
       (SELECT count(*) FROM loop_events e WHERE e.loop_run_id=l.id
        AND julianday(e.created_at)<julianday(json_extract(l.metadata,'$.pr_outcome.merged_at'))) AS prior_events,
       (SELECT count(*) FROM loop_events e WHERE e.loop_run_id=l.id AND e.event_type='retry_prepared'
        AND julianday(e.created_at)<julianday(json_extract(l.metadata,'$.pr_outcome.merged_at'))) AS retries
FROM loop_runs l WHERE json_extract(l.metadata,'$.pr_outcome.state')='merged'
AND json_type(l.metadata,'$.pr_outcome.survived') IN ('true','false')
AND julianday(json_extract(l.metadata,'$.pr_outcome.settled_at'))-julianday(json_extract(l.metadata,'$.pr_outcome.merged_at'))>=14
ORDER BY merged,l.id
