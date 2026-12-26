-- Read-only agenda candidates from closed invitations. Bound volume to one unanswered
-- thread per source family. Record-only evidence rooms do not invite discussion.
WITH questions AS (
 SELECT json_extract(payload_json,'$.thread_id') AS thread,
        json_extract(payload_json,'$.params.topic_ref') AS ref,
        json_extract(payload_json,'$.params.topic') AS topic,timestamp,status
 FROM agent_messages WHERE json_extract(payload_json,'$.action')='social.question'
), closed AS (
 SELECT thread,ref,topic,max(timestamp) AS last_invited
 FROM questions WHERE thread IS NOT NULL AND ref IS NOT NULL AND instr(ref,':')>1
 AND ref NOT LIKE 'evidence-room:%' AND thread NOT LIKE 'evidence-room:%'
 GROUP BY thread,ref,topic HAVING min(status='expired')=1
), unanswered AS (
 SELECT *,substr(ref,1,instr(ref,':')-1) AS family FROM closed c
 WHERE NOT EXISTS (SELECT 1 FROM agent_messages a WHERE json_extract(a.payload_json,'$.thread_id')=c.thread
 AND json_extract(a.payload_json,'$.action')='social.response')
), ranked AS (
 SELECT *,row_number() OVER (PARTITION BY family ORDER BY last_invited DESC,thread) AS position FROM unanswered
)
SELECT family,thread,topic,last_invited FROM ranked WHERE position=1 ORDER BY last_invited DESC LIMIT 6
