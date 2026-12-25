import { agendaObservation } from './commons-agenda-observation';
import type { Database } from 'better-sqlite3';

// Snapshot of seven complete UTC question days. Only IDs bound through message,
// thread and participants can earn attribution. Proposal references alone cannot.
const countsSql = `WITH m AS MATERIALIZED (
 SELECT id,from_agent f,to_agent t,julianday(timestamp) at_time,
 json_extract(payload_json,'$.action') action,json_extract(payload_json,'$.thread_id') thread,
 json_extract(payload_json,'$.reply_to') parent,json_extract(payload_json,'$.params.improvement_id') pid,
 json_extract(payload_json,'$.params.topic_ref') topic,
 CASE WHEN json_type(payload_json,'$.params.answer')='text' THEN trim(json_extract(payload_json,'$.params.answer')) END answer
 FROM agent_messages WHERE timestamp >= :start AND julianday(timestamp) >= julianday(:start) AND julianday(timestamp)<=julianday(:now)
), r AS MATERIALIZED (
 SELECT b.* FROM m a JOIN m b ON b.parent=a.id AND b.f=a.t AND b.t=a.f
 AND b.thread=a.thread AND b.at_time>=a.at_time
 WHERE a.action='social.question' AND a.at_time<julianday(:end) AND a.t NOT IN ('commons','broadcast')
 AND a.t IN (SELECT id FROM agents) AND typeof(a.thread)='text' AND length(trim(a.thread))>0
 AND b.action='social.response' AND length(b.answer)>0
), l AS MATERIALIZED (
 SELECT m.* FROM m JOIN r ON m.parent=r.id AND m.f=r.t AND m.t=r.f AND m.thread=r.thread
 AND m.at_time>=r.at_time WHERE m.action='social.learning'
), ref AS MATERIALIZED (
 SELECT l.id lid,c.id,c.status FROM l JOIN reflection_candidates c ON c.source_type='trace' AND c.source_ref='message:'||l.id
 WHERE json_extract(c.metadata,'$.correlation_id')=l.thread AND json_extract(c.metadata,'$.agent_id')=l.f
 AND json_extract(c.metadata,'$.peer_agent_id')=l.t
), disposition AS MATERIALIZED (
 SELECT l.id lid,l.pid,l.topic,j.decision,json_extract(j.answers_json,'$.proposal_id') target
 FROM l JOIN judgments j ON j.subject_id=l.id AND j.subject_type='agent_message'
 AND j.judgment='reflection_proposal_disposition' AND json_extract(j.answers_json,'$.thread_id')=l.thread
 AND json_extract(j.answers_json,'$.reason')=j.decision
), g AS MATERIALIZED (
 SELECT l.id lid,l.pid,j.mode,j.decision,j.subject_id parked,json_extract(j.answers_json,'$.refinement_id') child
 FROM l JOIN judgments j ON j.subject_type='self_improvement' AND j.judgment='commons_grounding'
 AND j.state_hash=l.id AND json_extract(j.answers_json,'$.message_id')=l.id AND l.topic='proposal:'||j.subject_id
), bindings AS MATERIALIZED (
 SELECT DISTINCT s.id,s.status,d.lid FROM disposition d JOIN self_improvements s
 ON s.id=d.target AND s.id=d.pid AND s.source='reflection'
 WHERE d.decision IN ('created','pending_grounding') AND coalesce(d.topic,'') NOT LIKE 'proposal:%'
 AND (SELECT count(*) FROM disposition x WHERE x.lid=d.lid)=1
 AND NOT EXISTS (SELECT 1 FROM reflection_candidates c WHERE c.source_type='trace' AND c.source_ref='message:'||d.lid
                 AND NOT EXISTS (SELECT 1 FROM ref WHERE ref.id=c.id AND ref.lid=d.lid))
 AND NOT EXISTS (SELECT 1 FROM json_each(s.evidence_refs_json) e WHERE e.value LIKE 'reflection:%'
                 AND NOT EXISTS (SELECT 1 FROM ref WHERE ref.lid=d.lid AND e.value='reflection:'||ref.id))
 AND NOT EXISTS (SELECT 1 FROM ref WHERE ref.lid=d.lid AND NOT EXISTS (
   SELECT 1 FROM json_each(s.evidence_refs_json) WHERE value='reflection:'||ref.id))
 UNION
 SELECT DISTINCT s.id,s.status,g.lid FROM g JOIN self_improvements s ON s.id=g.child
 AND s.id=g.pid AND s.source='refinement' AND s.refined_from_id=g.parked
 WHERE g.mode='enforce' AND g.decision='yes'
 AND EXISTS(SELECT 1 FROM json_each(s.evidence_refs_json) WHERE value='commons-grounding:'||g.lid)
 AND EXISTS(SELECT 1 FROM json_each(s.evidence_refs_json) WHERE value='refinement-of:'||g.parked)
), p AS MATERIALIZED (
 SELECT id,status,count(*) origins,CASE WHEN count(*)=1 THEN min(lid) END lid
 FROM bindings GROUP BY id,status
), responders AS (
 SELECT r.f agent,count(DISTINCT r.id) responses,count(DISTINCT p.id) proposals,
   count(DISTINCT p.id) FILTER (WHERE p.status='verified') verified_status,count(DISTINCT goals.id) goals
 FROM r LEFT JOIN l ON l.parent=r.id LEFT JOIN p ON p.lid=l.id
 LEFT JOIN goals ON goals.improvement_id=p.id
 GROUP BY r.f ORDER BY r.f
), linked AS MATERIALIZED (
 SELECT goals.id FROM goals JOIN p ON goals.improvement_id=p.id
), runs AS MATERIALIZED (
 SELECT loop_runs.id,loop_runs.status FROM loop_runs JOIN linked ON loop_runs.goal_id=linked.id
), gaps AS (
 SELECT s.id,s.created_at,CASE
   WHEN s.refined_from_id IS NOT NULL THEN 'review_refinement'
   WHEN s.status='needs_more_evidence' THEN 'more_evidence'
   WHEN s.id IN (SELECT subject_id FROM judgments WHERE judgment='commons_grounding'
     AND subject_type='self_improvement' AND julianday(created_at)<=julianday(:now)) THEN 'check_grounding'
   WHEN 'proposal:'||s.id IN (SELECT topic FROM m WHERE action='social.question') THEN 'question_only'
   ELSE 'no_question' END reason
 FROM p JOIN self_improvements s ON s.id=p.id
 WHERE s.status IN ('needs_grounding','needs_more_evidence') AND s.refined_at IS NULL
 AND s.id NOT IN (SELECT improvement_id FROM goals WHERE improvement_id IS NOT NULL)
), ranked AS (
 SELECT *,row_number() OVER (PARTITION BY reason ORDER BY created_at,id) position FROM gaps
)
SELECT
 (SELECT json_group_array(json_object('reason',reason,'total',total,'ids',json(ids))) FROM (
   SELECT reason,count(*) total,json_group_array(id ORDER BY position) FILTER (
     WHERE position<=8 AND length(id) BETWEEN 1 AND 128 AND id NOT GLOB '*[^a-zA-Z0-9_-]*') ids
   FROM ranked GROUP BY reason ORDER BY reason
 )) gap_groups,
 (SELECT json_group_array(json_object('agent',agent,'responses',responses,'proposals',proposals,
   'verified_status',verified_status,'goals',goals)) FROM (SELECT * FROM responders LIMIT 50)) responder_rows,
 (SELECT count(*) FROM responders) responder_count,
 (SELECT count(*) FROM p WHERE origins>1) ambiguous_origins,
 (SELECT count(*) FROM r) responses,
 (SELECT count(DISTINCT parent) FROM l) responses_with_learning,
 (SELECT count(DISTINCT id) FROM ref) direct_reflections,
 (SELECT count(DISTINCT lid) FROM disposition WHERE decision='rate_limited') AS "decision/rate_limited",
 (SELECT count(*) FROM p) attributed,
 (SELECT count(*) FROM p WHERE status='verified') verified_status,
 (SELECT count(*) FROM linked) goals,
 (SELECT count(*) FROM runs) runs,
 (SELECT count(DISTINCT c.id) FROM memory_candidates c JOIN runs
   ON c.source_ref='loop:'||runs.id AND json_extract(c.metadata,'$.loop_run_id')=runs.id) loop_memory,
 (SELECT count(DISTINCT r.id) FROM r JOIN judgments j ON j.subject_id=r.id AND j.subject_type='agent_message'
   AND j.judgment='commons_contribution' AND j.mode='shadow') shadow_reviewed`;

// For manual inspection only. Count distinct references that actually resolve.
// A prior validation concerns the recorded proposal, never the current checkout.
const queueSql = `WITH parked AS MATERIALIZED (
 SELECT id,status,created_at,refined_from_id,evidence_refs_json
 FROM self_improvements
 WHERE status IN ('needs_grounding','needs_more_evidence') AND refined_at IS NULL
   AND source IN ('reflection','refinement') AND julianday(created_at)<=julianday(:now)
   AND length(id) BETWEEN 1 AND 128 AND id NOT GLOB '*[^a-zA-Z0-9_-]*'
 ORDER BY created_at,id LIMIT 200
), evidence AS (
 SELECT p.id,count(DISTINCT c.id) refs FROM parked p JOIN json_each(p.evidence_refs_json) e
 JOIN reflection_candidates c ON c.id=substr(e.value,12)
 WHERE e.value='reflection:'||c.id AND c.status <> 'rejected' GROUP BY p.id
), scored AS (
 SELECT p.id,p.status,p.created_at,coalesce(e.refs,0) refs,
 EXISTS (SELECT 1 FROM judgments j WHERE j.subject_type='self_improvement' AND j.subject_id=p.refined_from_id
   AND j.judgment='commons_grounding' AND j.mode='enforce' AND j.decision='yes'
   AND json_extract(j.answers_json,'$.refinement_id')=p.id
   AND json_extract(j.answers_json,'$.message_id')=j.state_hash
   AND EXISTS(SELECT 1 FROM json_each(p.evidence_refs_json) WHERE value='commons-grounding:'||j.state_hash)
   AND EXISTS(SELECT 1 FROM json_each(p.evidence_refs_json) WHERE value='refinement-of:'||p.refined_from_id)) valid
 FROM parked p LEFT JOIN evidence e ON e.id=p.id
)
SELECT id,status,CAST(julianday(:now)-julianday(created_at) AS INTEGER) age_days,
 refs+valid refs, CASE WHEN valid THEN 'validated_target' WHEN refs>0 THEN 'has_evidence' ELSE 'needs_evidence' END reason
FROM scored ORDER BY valid DESC,(refs>0) DESC,created_at,id LIMIT 8`;

type Suggestion = {
  id: string; status: 'needs_grounding' | 'needs_more_evidence'; age_days: number; refs: number;
  reason: 'validated_target' | 'has_evidence' | 'needs_evidence';
};
type Review = {
  mode: 'shadow'; start: string; end: string;
  responders: Array<{ agent: string; responses: number; proposals: number; verified_status: number; goals: number }> | null;
  agenda: ReturnType<typeof agendaObservation>;
  gaps: Array<{
    reason: 'review_refinement' | 'more_evidence' | 'check_grounding' | 'question_only' | 'no_question';
    total: number;
    ids: string[];
  }> | null;
  counts: Record<string, number> | null; queue: Suggestion[] | null;
};

const cache = new WeakMap<Database, { at: number; review: Review }>();
export function contributionReview(db: Database, now = Date.now()): Review | undefined {
  if (process.env.COMMONS_CONTRIBUTION_REVIEW_MODE !== 'shadow') return undefined;
  const stamp = new Date(now).toISOString();
  const end = stamp.slice(0, 10);
  const old = cache.get(db);
  if (old && old.review.end === end && now >= old.at && now - old.at < 60_000) return { ...old.review, agenda: agendaObservation(db,now) };
  const start = new Date(now - 7 * 86_400_000).toISOString().slice(0, 10);
  const review: Review = { mode: 'shadow', start, end, responders: null, agenda: agendaObservation(db,now), gaps: null, counts: null, queue: null };
  try {
    // Refuse an oversized interval instead of presenting truncated counts.
    const overflow = db.prepare('SELECT 1 FROM agent_messages LIMIT 1 OFFSET 50000').get()
      || db.prepare('SELECT 1 FROM agent_messages WHERE timestamp >= ? LIMIT 1 OFFSET 5000').get(start);
    if (!overflow) {
      const { gap_groups, responder_rows, ...counts } = db.prepare(countsSql).get({ start, end, now: stamp }) as
        Record<string, number> & { gap_groups: string; responder_rows: string };
      review.gaps = JSON.parse(gap_groups);
      review.responders = JSON.parse(responder_rows);
      review.counts = counts;
    }
  } catch { /* missing tables or invalid records: keep the cohort unknown */ }
  try {
    review.queue = db.prepare(queueSql).all({ now: stamp }) as Suggestion[];
  } catch { /* the backlog can be unavailable independently */ }
  cache.set(db, { at: now, review });
  return review;
}
