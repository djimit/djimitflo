-- Aggregate pre-screen for the Commons procedure-use experiment, from inception.
-- Run on one read-only SQLite snapshot. A match still requires independent
-- receipt and content review, a sealed procedure, and fresh evaluation tasks.
WITH signal_goals AS (
  SELECT id, status, json_extract(metadata, '$.commons_signal.signature') AS signature
  FROM goals WHERE json_type(metadata, '$.commons_signal.signature') = 'text'
    AND length(trim(json_extract(metadata, '$.commons_signal.signature'))) > 0
), outcomes AS (
  SELECT g.id AS goal_id, g.status, g.signature, j.decision,
         json_extract(j.answers_json, '$.candidate_id') AS candidate_id,
         json_extract(j.answers_json, '$.receipt.verdict') AS receipt_verdict,
         json_extract(j.answers_json, '$.receipt.lease_id') AS lease_id
  FROM signal_goals g JOIN judgments j ON j.subject_id = g.id AND j.subject_type = 'goal'
  WHERE j.judgment = 'commons_signal_outcome' AND j.mode = 'on'
), linked AS (
  SELECT DISTINCT m.id, json_extract(m.metadata, '$.approver_type') AS approver_type,
         json_extract(m.metadata, '$.approver_user_id') AS reviewer FROM outcomes o JOIN memory_candidates m ON m.id = o.candidate_id
  WHERE o.status = 'completed' AND o.decision = 'verified' AND o.receipt_verdict = 'verified'
    AND m.store = 'procedural' AND m.memory_type = 'engineering_rule'
    AND m.status = 'promoted' AND m.promotion_status = 'promoted' AND m.sensitivity = 'normal'
    AND m.source_ref = 'signal:' || o.signature
    AND json_extract(m.metadata, '$.origin') = 'commons-signal-bridge'
    AND json_extract(m.metadata, '$.goal_id') = o.goal_id
    AND json_extract(m.metadata, '$.signal_signature') = o.signature
    AND json_extract(m.metadata, '$.receipt.lease_id') = o.lease_id
    AND json_extract(m.metadata, '$.skill_candidate') = 1
    AND json_extract(m.metadata, '$.trust_level') = 'validated'
    AND length(trim(json_extract(m.metadata, '$.promoted_by'))) > 0
)
SELECT (SELECT count(*) FROM signal_goals) AS tagged_goals,
       (SELECT count(*) FROM signal_goals g WHERE status IN ('failed','completed')
          AND NOT EXISTS (SELECT 1 FROM outcomes o WHERE o.goal_id = g.id)) AS terminal_without_outcome,
       (SELECT count(*) FROM outcomes) AS recorded_outcomes,
       (SELECT count(DISTINCT goal_id) FROM outcomes WHERE decision = 'verified') AS verified_goal_claims,
       (SELECT count(*) FROM linked) AS promoted_candidates_for_review,
       (SELECT count(*) FROM linked WHERE approver_type = 'human' AND length(trim(reviewer)) > 0) AS human_approved_subset;
