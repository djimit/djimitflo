import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import Database from 'better-sqlite3';
import express from 'express';
import request from 'supertest';
import { schema } from '../database/schema';
import { runMigrations } from '../database/migrate';
import { AgentCommunicationService } from '../services/agent-communication-service';
import { contributionReview } from '../services/commons-contribution-review';
import { createSwarmOrchestrationRoutes } from '../routes/swarm-orchestration';
import type { AuthMiddleware } from '../middleware/auth';

let db: Database.Database;
const now = Date.parse('2026-12-22T11:00:00Z');
const review = () => contributionReview(db, now)!;
beforeEach(() => {
  vi.stubEnv('COMMONS_CONTRIBUTION_REVIEW_MODE', 'shadow');
  db = new Database(':memory:');
  db.exec(schema);
  runMigrations(db);
  new AgentCommunicationService(db);
});
afterEach(() => { db.close(); vi.unstubAllEnvs(); });

it('keeps the existing permission and omits the extension unless explicitly shadowed', async () => {
  let allow = false;
  const auth = { requirePermission: (perm: string) => (_req, res, next) => {
    if (allow && perm === 'read:evidence') next();
    else res.sendStatus(403);
  } } as AuthMiddleware;
  const app = express().use(createSwarmOrchestrationRoutes(db, auth));
  const get = () => request(app).get('/social/commons');
  expect((await get()).status).toBe(403);
  allow = true;
  for (const mode of ['off', 'on', 'unknown']) {
    vi.stubEnv('COMMONS_CONTRIBUTION_REVIEW_MODE', mode);
    const response = await get();
    expect(response.status).toBe(200);
    expect(response.body).not.toHaveProperty('contribution_review');
  }
  vi.stubEnv('COMMONS_CONTRIBUTION_REVIEW_MODE', 'shadow');
  expect((await get()).body.contribution_review).toMatchObject({ counts: { responses: 0 }, queue: [] });
});

function proposal(id: string, refs: string[], status = 'needs_grounding') {
  db.prepare(`INSERT INTO self_improvements(id,type,title,description,rationale,source,status,evidence_refs_json,created_at,updated_at)
    VALUES (?, 'feature','private title','private description','why','reflection',?,?,'2026-12-16','2026-12-16')`)
    .run(id,status,JSON.stringify(refs));
}

function chain(decision: string) {
  db.prepare("INSERT INTO agents(id,name,status,description,capabilities) VALUES('b','B','active','fixture','[]')").run();
  const msg = db.prepare(`INSERT INTO agent_messages(id,from_agent,to_agent,type,payload_json,timestamp)
    VALUES(?,?,?,'result',?,?)`);
  for (const [id,f,t,action,parent,thread,date] of [
    ['q','a','b','question','','t','2026-12-15'], ['r','b','a','response','q','t','2026-12-16'],
    ['bad','b','a','response','q','other','2026-12-16'], ['l','a','b','learning','r','t','2026-12-17'],
    ['late','a','b','question','','t','2026-12-22'], ['later','b','a','response','late','t','2026-12-22'],
  ]) msg.run(id,f,t,JSON.stringify({ action:'social.'+action, reply_to:parent, thread_id:thread,
    params:{ answer:'private answer', improvement_id:'p' } }),date);
  db.exec(`INSERT INTO reflection_candidates(id,source_type,source_ref,lesson,status,sensitivity,metadata)
    VALUES('c','trace','message:l','lesson','candidate','normal','{"correlation_id":"t","agent_id":"a","peer_agent_id":"b"}')`);
  db.prepare(`INSERT INTO judgments(id,judgment,subject_type,subject_id,state_hash,mode,decision,answers_json,created_at)
    VALUES ('j','reflection_proposal_disposition','agent_message','l','h','shadow',?,?,'2026-12-17')`)
    .run(decision,JSON.stringify({ reason:decision, thread_id:'t', proposal_id:'p' }));
}

it('attributes a bound chain and preserves unknown data separately from a measured zero', () => {
  chain('created');
  proposal('p',['reflection:c'],'verified');
  db.pragma('query_only = ON');
  const data = review();
  expect(data).toMatchObject({ start:'2026-12-15', end:'2026-12-22', queue:[],
    counts:{ responses:1, responses_with_learning:1, direct_reflections:1, attributed:1, verified_status:1, runs:0 } });
  expect(JSON.stringify(data)).not.toContain('private');
});

it.each(['duplicate','rate_limited'])('does not credit %s with an existing success', decision => {
  chain(decision);
  proposal('p',['reflection:c'],'verified');
  expect(review().counts).toMatchObject({ attributed:0, verified_status:0, 'decision/rate_limited':Number(decision==='rate_limited') });
});

it('bounds suggestions and resolves distinct references before ranking', () => {
  chain('pending_grounding');
  for (let i=0;i<12;i++) proposal('a'+i,['reflection:missing']);
  proposal('p',['reflection:c','reflection:c']);
  db.exec("UPDATE self_improvements SET refined_at='2026-12-17' WHERE id='a0'");
  const queue = review().queue!;
  expect(queue).toHaveLength(8);
  expect(queue[0]).toEqual({id:'p',status:'needs_grounding',age_days:6,refs:1,reason:'has_evidence'});
  expect(queue[1]).toMatchObject({id:'a1',refs:0,reason:'needs_evidence'});
});

it('fails independently on missing tables and refreshes after a minute', () => {
  expect(review().counts?.responses).toBe(0);
  db.exec('DROP TABLE memory_candidates');
  expect(contributionReview(db,now+59_999)?.counts?.responses).toBe(0);
  expect(contributionReview(db,now+60_000)).toMatchObject({counts:null,queue:[]});
});

it('reports oversized cohorts as unavailable instead of truncating', () => {
  db.exec(`WITH RECURSIVE n(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM n WHERE i<5001)
    INSERT INTO agent_messages(id,from_agent,to_agent,type,timestamp) SELECT i,'a','b','result','2026-12-17' FROM n`);
  expect(review()).toMatchObject({counts:null,queue:[]});
});

it('rejects a proposal with an unresolved reflection even when the disposition matches', () => {
  chain('created');
  proposal('p',['reflection:c','reflection:missing'],'verified');
  expect(review().counts).toMatchObject({attributed:0, verified_status:0});
});

it('permits a second learning in a thread without its own reflection or claimed reference', () => {
  chain('created');
  db.exec("UPDATE reflection_candidates SET source_ref='message:other'");
  proposal('p',[],'verified');
  expect(review().counts).toMatchObject({direct_reflections:0, attributed:1});
});

it('ranks a bound enforced refinement ahead of an older item and excludes shadow credit', () => {
  proposal('a',[]);
  for (const id of ['b','c']) {
    proposal(id,['refinement-of:parent','commons-grounding:'+id],'needs_more_evidence');
    db.prepare("UPDATE self_improvements SET source='refinement', refined_from_id='parent' WHERE id=?").run(id);
    db.prepare(`INSERT INTO judgments(id,judgment,subject_type,subject_id,state_hash,mode,decision,answers_json,created_at)
      VALUES (?,'commons_grounding','self_improvement','parent',?,?,'yes',?,'2026-12-17')`)
      .run(id,id,id==='c'?'enforce':'shadow',JSON.stringify({message_id:id,refinement_id:id}));
  }
  expect(review().queue?.map(r=>[r.id,r.reason])).toEqual([
    ['c','validated_target'], ['a','needs_evidence'], ['b','needs_evidence'],
  ]);
});

it('separates recent gaps from the oldest backlog and never counts a refined parent twice', () => {
  chain('created');
  proposal('p',['reflection:c']);
  for (let i=0;i<10;i++) proposal('a'+i,['reflection:c']);
  expect(review().queue?.some(row => row.id==='p')).toBe(false);
  expect(review().gaps).toEqual([{ reason:'no_question', total:1, ids:['p'] }]);
  db.exec("UPDATE agent_messages SET payload_json=json_set(payload_json,'$.params.topic_ref','proposal:p') WHERE id='late'");
  expect(contributionReview(db,now+60000)?.gaps).toEqual([{reason:'question_only', total:1, ids:['p']}]);
  db.exec("UPDATE self_improvements SET refined_at='2026-12-20' WHERE id='p'");
  expect(contributionReview(db,now+120000)?.gaps).toEqual([]);
});

it('distinguishes manual review of an existing refinement from collecting first evidence', () => {
  chain('created');
  proposal('p',['reflection:c'],'needs_more_evidence');
  expect(review().gaps?.[0].reason).toBe('more_evidence');
  db.exec("UPDATE self_improvements SET refined_from_id='parent' WHERE id='p'");
  expect(contributionReview(db,now+60000)?.gaps?.[0].reason).toBe('review_refinement');
  db.exec('DROP TABLE memory_candidates');
  expect(contributionReview(db,now+120000)?.gaps).toBeNull();
});

it('separates recorded checks from questions and suppresses proposals already linked to a goal', () => {
  chain('created');
  proposal('p',['reflection:c']);
  db.exec(`INSERT INTO judgments(id,judgment,subject_type,subject_id,state_hash,mode,decision,answers_json,created_at)
    VALUES ('g','commons_grounding','agent_message','p','x','shadow','no','{}','2026-12-19')`);
  expect(review().gaps?.[0].reason).toBe('no_question');
  db.exec("UPDATE judgments SET subject_type='self_improvement' WHERE id='g'");
  expect(contributionReview(db,now+60000)?.gaps?.[0].reason).toBe('check_grounding');
  db.exec("INSERT INTO goals(id,objective,risk_class,status,improvement_id) VALUES('goal','verify','low','created','p')");
  expect(contributionReview(db,now+120000)).toMatchObject({gaps:[],counts:{goals:1}});
});

it('counts unsupported IDs without exposing an inspection link', () => {
  chain('created');
  proposal('p',['reflection:c']);
  db.exec(`UPDATE self_improvements SET id='../p';
    UPDATE agent_messages SET payload_json=json_set(payload_json,'$.params.improvement_id','../p') WHERE id='l';
    UPDATE judgments SET answers_json=json_set(answers_json,'$.proposal_id','../p') WHERE id='j'`);
  expect(review().gaps).toEqual([{reason:'no_question',total:1,ids:[]}]);
});

it('serves the cached review when rechecked at the same instant', () => {
  const first = review();
  db.exec('DROP TABLE memory_candidates');
  expect(contributionReview(db, now)?.counts).toEqual(first.counts);
});

it('refreshes the cache when the UTC day changes even within the minute', () => {
  const midnight = Date.parse('2026-12-23T00:00:00Z');
  contributionReview(db, midnight - 30_000);
  db.exec('DROP TABLE memory_candidates');
  expect(contributionReview(db, midnight + 10_000)?.counts).toBeNull();
});

it('recomputes when rechecked at an earlier instant on the same day', () => {
  review();
  db.exec('DROP TABLE memory_candidates');
  expect(contributionReview(db, now - 1_000)?.counts).toBeNull();
});

it('separates responder links from verified status and withholds ambiguous credit', () => {
  chain('created');
  proposal('p',[],'verified');
  db.exec("UPDATE reflection_candidates SET source_ref='message:other'");
  expect(review().responders).toEqual([{agent:'b',responses:1,proposals:1,verified_status:1,goals:0}]);
  db.exec(`INSERT INTO agent_messages(id,from_agent,to_agent,type,payload_json,timestamp)
    SELECT 'l2',from_agent,to_agent,type,payload_json,timestamp FROM agent_messages WHERE id='l';
    INSERT INTO judgments(id,judgment,subject_type,subject_id,state_hash,mode,decision,answers_json,created_at)
    SELECT 'j2',judgment,subject_type,'l2','h2',mode,decision,answers_json,created_at FROM judgments WHERE id='j'`);
  expect(contributionReview(db,now+60000)).toMatchObject({
    counts:{attributed:1,ambiguous_origins:1},
    responders:[{agent:'b',responses:1,proposals:0,verified_status:0,goals:0}],
  });
});
