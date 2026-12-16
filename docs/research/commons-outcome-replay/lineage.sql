WITH RECURSIVE tree(root,id) AS (
 SELECT improvement_id,improvement_id FROM commons_proposal_reviews
 UNION SELECT tree.root,s.id FROM tree JOIN self_improvements s ON s.refined_from_id=tree.id
)
SELECT tree.root,r.thread_id,r.status AS review,r.reply_count,s.status AS proposal,
 r.posted_at AS review_posted,r.completed_at AS review_completed,g.created_at AS goal_created,
 tree.id AS descendant,g.id AS goal,g.status AS goal_status,l.id AS run,l.status AS run_status,
 json_extract(l.metadata,'$.pr_outcome.survived') AS recorded_survival,
 (SELECT count(*) FROM loop_events e WHERE e.loop_run_id=l.id AND e.event_type='checker_verdict_submitted') AS checker_events,
 (SELECT count(*) FROM worker_leases w WHERE w.loop_run_id=l.id AND w.role IN ('checker','security_checker') AND w.status='completed' AND json_extract(CASE WHEN json_valid(w.metadata) THEN w.metadata END,'$.verdict')='accepted') AS accepted_checker_leases,
 (SELECT count(*) FROM approvals a WHERE json_extract(a.metadata,'$.improvement_id')=tree.id
 OR json_extract(a.metadata,'$.goal_id')=g.id OR json_extract(a.metadata,'$.loop_run_id')=l.id
 OR EXISTS(SELECT 1 FROM worker_leases w WHERE w.loop_run_id=l.id AND
 json_extract(w.metadata,'$.execution_task_id')=a.task_id)) AS linked_approvals
FROM tree JOIN commons_proposal_reviews r ON r.improvement_id=tree.root
LEFT JOIN self_improvements s ON s.id=tree.root LEFT JOIN goals g ON g.improvement_id=tree.id
LEFT JOIN loop_runs l ON l.goal_id=g.id ORDER BY tree.root,tree.id,l.id
