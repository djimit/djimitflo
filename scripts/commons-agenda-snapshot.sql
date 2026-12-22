-- Read-only offline export for reflection_triage off or shadow only.
-- Stream directly into the local replay. A 65th record rejects the entire run.
WITH waiting AS (
 SELECT s.id,s.created_at,s.title||' '||s.description AS text,
   (SELECT substr(value,8) FROM json_each(s.evidence_refs_json)
    WHERE value GLOB 'signal:*' AND length(substr(value,8)) BETWEEN 8 AND 64
    AND substr(value,8) NOT GLOB '*[^0-9a-f]*' ORDER BY key LIMIT 1) AS signature
 FROM self_improvements s
 WHERE s.status='needs_grounding' AND s.refined_at IS NULL
 AND ('proposal:'||s.id) NOT IN (
   SELECT json_extract(payload_json,'$.params.topic_ref') FROM agent_messages
   WHERE json_extract(payload_json,'$.action')='social.question'
     AND json_type(payload_json,'$.params.topic_ref')='text')
 ORDER BY s.created_at DESC,s.id LIMIT 65
)
SELECT CASE WHEN length(text)<=8192 THEN text END AS text,
 (SELECT json_extract(answers_json,'$.source') FROM judgments
  WHERE judgment='commons_signal' AND subject_id=waiting.signature AND mode='on'
  ORDER BY created_at DESC LIMIT 1) AS seed
FROM waiting ORDER BY created_at DESC,id
