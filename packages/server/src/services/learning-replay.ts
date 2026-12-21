import type { Database } from 'better-sqlite3';
import { z } from 'zod';
import { executionReceipt, taskTrace } from './execution-receipt';

const id = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._:/@+-]{0,159}$/);
const digest = z.string().regex(/^[a-f0-9]{64}$/);
const epoch = z.number().int().positive().max(8640000000000000);
const costs = z.object({
  currency: z.enum(['EUR', 'USD']),
  // Disjoint, audited invoice lines, including failed attempts and recovery.
  lines: z.array(z.object({ id, micros: z.number().int().nonnegative() }).strict()).min(1).max(64),
  complete: z.boolean(),
}).strict();
const sample = z.object({
  caseId: id, specialty: id, initialState: digest, lease: id, cost: costs.nullable(),
}).strict();
const trial = z.object({
  agent: id, version: id, agentBuild: digest, evaluator: digest, rubric: digest, permissions: digest,
  model: digest, budget: digest, corpus: digest, started: epoch, finished: epoch,
  cases: z.array(sample).min(30).max(200),
}).strict();
const experiment = z.object({ baseline: trial, candidate: trial, followups: z.array(trial).max(9) }).strict();
type Trial = z.infer<typeof trial>;
const day = 86_400_000;

export function recoverRouteVersion(db: Database, outcomeId: string): string | null {
  const row = db.prepare(`SELECT s.task_id,s.capability_id,s.artifact_digest,s.evidence_refs_json,
      json_extract(w.metadata,'$.skill_route') route
    FROM skill_outcomes s JOIN worker_leases w ON w.id=s.agent_id AND w.loop_run_id=s.task_id
    WHERE s.id=? AND s.skill_version IS NULL AND w.role='maker' AND w.status IN ('completed','failed')`).get(outcomeId) as
    { task_id: string; capability_id: string; artifact_digest: string; evidence_refs_json: string; route: string } | undefined;
  if (!row?.route || !id.safeParse(row.task_id).success) return null;
  try {
    const route = JSON.parse(row.route);
    const refs = z.array(z.string()).safeParse(JSON.parse(row.evidence_refs_json));
    if (!refs.success || !id.safeParse(route.version).success || !id.safeParse(route.capability_id).success
      || route.capability_id !== row.capability_id || route.artifact_digest !== row.artifact_digest
      || !/^sha256:[a-f0-9]{64}$/.test(row.artifact_digest)) return null;
    const only = (prefix: string, value: string) => {
      const matches = refs.data.filter(r => r.startsWith(prefix));
      return matches.length === 1 && matches[0] === prefix + value;
    };
    return only('loop_run:', row.task_id) && only('skill:', route.capability_id + '@' + route.version) ? route.version : null;
  } catch { return null; }
}

// The manifest pins the experiment. Outcomes come from separate execution and checker records.
function grade(db: Database, lease: string, agent: string, now: number) {
  const r = executionReceipt(db, lease, now);
  if (!r || r.role !== 'maker' || !r.trace.admitted_event_runtime || !r.verification.independent
    || !r.verification.checks?.length || !r.source_revision || !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(r.source_revision)) return null;
  const actors = db.prepare(`SELECT t.agent_id maker, ct.agent_id reviewer, ct.id checker_task, l.status, c.status checker,
      c.completed_at checked, c.created_at reviewing, m.created_at started, m.completed_at made, l.completed_at finished
    FROM worker_leases m JOIN worker_leases c ON c.loop_run_id=m.loop_run_id
    JOIN loop_runs l ON l.id=m.loop_run_id
    JOIN tasks t ON t.id=json_extract(m.metadata,'$.execution_task_id')
    JOIN tasks ct ON ct.id=json_extract(c.metadata,'$.execution_task_id')
    WHERE m.id=? AND c.id=? AND ct.status='completed'
      AND json_extract(l.metadata,'$.proof_run_id') IS NULL
      AND coalesce(json_extract(l.metadata,'$.generated_by'),'')<>'proof-run-service'
      AND coalesce(json_extract(l.metadata,'$.proof_run_kind'),'')<>'commercial_demo'`).get(lease, r.verification.checker_lease_id) as
    { maker: string; reviewer: string; checker_task: string; status: string; checker: string; started: string; made: string; reviewing: string; checked: string; finished: string } | undefined;
  if (!actors || !id.safeParse(actors.reviewer).success || actors.maker !== agent || !actors.reviewer || actors.reviewer === agent || actors.checker !== 'completed') return null;
  const review = taskTrace(db, actors.checker_task, now);
  if (!review.admitted_event_runtime || review.state !== 'completed' || review.attempts !== 1 || r.trace.attempts !== 1) return null;
  const admitted = db.prepare(`SELECT timestamp FROM execution_events WHERE task_id=?
    AND json_extract(metadata,'$.source')='execution-engine' AND json_extract(metadata,'$.phase')='admitted'`);
  for (const [task, from, to] of [[r.trace.task_id, actors.started, actors.made], [actors.checker_task, actors.reviewing, actors.checked]] as const) {
    const event = admitted.get(task) as { timestamp: string } | undefined;
    if (!event || !(timestamp(from) <= timestamp(event.timestamp) && timestamp(event.timestamp) <= timestamp(to))) return null;
  }
  const checks = r.verification.checks;
  if (!checks.every(c => c.name?.trim() && (c.status === 'pass' && c.exit_status === 0
    || c.status === 'fail' && c.exit_status === 1))) return null;
  const pass = r.verdict === 'verified' && actors.status === 'completed' && checks.every(c => c.status === 'pass');
  const fail = r.verdict === 'failed' && actors.status === 'failed' && r.verification.checker_verdict === 'rejected'
    && ['completed', 'failed'].includes(r.trace.state) && ['completed', 'failed'].includes(r.lease_status)
    && checks.some(c => c.status === 'fail');
  if (!pass && !fail) return null;
  return { pass, names: checks.map(c => c.name).sort(), run: r.run_id, task: r.trace.task_id, source: r.source_revision, ...actors };
}

function timestamp(value: string) {
  if (typeof value !== 'string') return NaN;
  const utc = /^\d{4}-\d\d-\d\d \d\d:\d\d:\d\d$/.test(value) ? value.replace(' ', 'T') + 'Z' : value;
  const canonical = utc.replace(/(T\d\d:\d\d:\d\d)Z$/, '$1.000Z');
  const ms = Date.parse(canonical);
  return Number.isFinite(ms) && new Date(ms).toISOString() === canonical ? ms : NaN;
}

// Reviewed assignments are supplied separately from the result manifest. There is
// no production assignment issuer in this experiment. Never infer them from results.
const assignment = trial.omit({ cases: true, finished: true }).extend({
  task: id, lease: id, caseId: id, specialty: id, initialState: digest, assignedAt: epoch,
  sourceRevision: z.string().regex(/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/),
  checkNames: z.array(id).min(1).max(64),
}).strict();

export function replay(db: Database, input: unknown, now: number, reviewed: unknown) {
  const rejected = (reason: string) => ({ decision: 'INSUFFICIENT' as const, reason });
  const parsed = experiment.safeParse(input);
  if (!parsed.success || !Number.isSafeInteger(now)) return rejected('invalid_manifest');
  const assignments = z.array(assignment).min(60).max(2200).safeParse(reviewed);
  if (!assignments.success) return rejected('missing_assignments');
  const bound = new Map(assignments.data.map(a => [a.task, a]));
  if (bound.size !== assignments.data.length) return rejected('duplicate_assignments');
  const { baseline, candidate, followups } = parsed.data;
  if (baseline.agent === candidate.agent || baseline.agentBuild === candidate.agentBuild) return rejected('same_agent');
  const expected = new Map(baseline.cases.map(item => [item.caseId, item]));
  const checkSets = new Map<string, string>();
  const tasks = new Set<string>(), runs = new Set<string>(), sources = new Map<string, string>();
  const invoice = new Set<string>(), currencies = new Set<string>();
  let complete = true;
  function observe(t: Trial) {
    if (t.finished < t.started || t.finished > now || t.cases.length !== expected.size
      || ['evaluator', 'rubric', 'permissions', 'model', 'budget', 'corpus'].some(k => t[k as keyof Trial] !== baseline[k as keyof Trial])) return null;
    const wins = new Set<string>();
    const seen = new Set<string>();
    let micros = 0, last = 0;
    for (const item of t.cases) {
      const match = expected.get(item.caseId);
      if (!match || seen.has(item.caseId) || match.specialty !== item.specialty || match.initialState !== item.initialState) return null;
      seen.add(item.caseId);
      const g = grade(db, item.lease, t.agent, now);
      if (!g?.task || runs.has(g.run) || tasks.has(g.task) || tasks.has(g.checker_task)
        || g.task === g.checker_task || [baseline.agent, candidate.agent].includes(g.reviewer)
        || sources.has(item.caseId) && sources.get(item.caseId) !== g.source) return null;
      const start = timestamp(g.started), end = timestamp(g.finished), checked = timestamp(g.checked);
      if (!(t.started <= start && start <= timestamp(g.made) && timestamp(g.made) <= timestamp(g.reviewing)
        && timestamp(g.reviewing) <= checked && checked <= end && end <= t.finished)) return null;
      const record = bound.get(g.task);
      const names = JSON.stringify(g.names);
      if (!record || record.assignedAt > start || record.lease !== item.lease || record.sourceRevision !== g.source
        || record.caseId !== item.caseId || record.specialty !== item.specialty || record.initialState !== item.initialState
        || new Set(record.checkNames).size !== record.checkNames.length || JSON.stringify([...record.checkNames].sort()) !== names
        || checkSets.has(item.caseId) && checkSets.get(item.caseId) !== names
        || Object.entries(t).some(([k, v]) => k !== 'cases' && k !== 'finished' && record[k as keyof typeof record] !== v)) return null;
      last = Math.max(last, end);
      checkSets.set(item.caseId, names);
      runs.add(g.run);
      tasks.add(g.task);
      tasks.add(g.checker_task);
      sources.set(item.caseId, g.source);
      if (g.pass) wins.add(item.caseId);
      if (!item.cost?.complete) complete = false;
      else {
        currencies.add(item.cost.currency);
        for (const line of item.cost.lines) {
          if (invoice.has(line.id)) complete = false;
          invoice.add(line.id);
          micros += line.micros;
        }
      }
    }
    return last === t.finished ? { wins, micros } : null;
  }
  const base = observe(baseline), next = observe(candidate);
  if (!base || !next) return rejected('unmatched_or_uncorroborated');
  const lost = baseline.cases.filter(c => base.wins.has(c.caseId) && !next.wins.has(c.caseId));
  const gained = candidate.cases.filter(c => next.wins.has(c.caseId) && !base.wins.has(c.caseId));
  const end = Math.max(baseline.finished, candidate.finished);
  const windows = [1, 7, 30].map(days => ({ days, state: now < end + (days + 1) * day ? 'PENDING' : 'UNKNOWN' }));
  const required = new Set([...base.wins, ...next.wins]);
  let regression = lost.length > 0;
  let incomplete = false;
  for (const repeat of followups) {
    const period = windows.find(w => repeat.started >= end + w.days * day && repeat.finished < end + (w.days + 1) * day);
    if (!period || repeat.agent !== candidate.agent || repeat.version !== candidate.version || repeat.agentBuild !== candidate.agentBuild) {
      incomplete = true;
      continue;
    }
    const result = observe(repeat);
    if (!result) { incomplete = true; continue; }
    if ([...required].some(name => !result.wins.has(name))) {
      period.state = 'REGRESSED';
      regression = true;
    } else if (period.state !== 'REGRESSED') period.state = 'OBSERVED';
  }
  if (runs.size !== bound.size) incomplete = true;
  if (incomplete) for (const w of windows) if (w.state === 'OBSERVED') w.state = 'UNKNOWN';
  const unit = (o: NonNullable<ReturnType<typeof observe>>) =>
    !incomplete && complete && currencies.size === 1 && o.wins.size && Number.isSafeInteger(o.micros) ? o.micros / o.wins.size : null;
  return {
    decision: regression ? 'REJECT' : incomplete ? 'INSUFFICIENT' : gained.length ? 'REVIEW_ONLY' : 'NO_GAIN',
    cases: expected.size, gained: gained.length, lost: lost.length, specialtiesLost: new Set(lost.map(x => x.specialty)).size,
    baselinePass: base.wins.size, candidatePass: next.wins.size, currency: currencies.size === 1 ? [...currencies][0] : null,
    baselineMicrosPerPass: unit(base), candidateMicrosPerPass: unit(next), windows, incomplete,
    retained: regression ? false : !incomplete && gained.length > 0 && windows.every(w => w.state === 'OBSERVED') ? true : null
  };
}
