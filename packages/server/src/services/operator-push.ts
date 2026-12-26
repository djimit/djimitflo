import type { Database } from 'better-sqlite3';
import { buildEvolutionEvidence } from './evolution-evidence';
import { detectStalls } from './stall-watch';
import { guardTick, listSchedulers, noteScheduler } from './scheduler-registry';
import { dependencyLaneQueue, laneMode } from './dependency-lane';
import { redactSecrets } from './secret-patterns';
import { decisionsInbox, openDecisionCounts, recordNeedsYouRanking, type DecisionsInbox } from './decisions-inbox';
import { dependencyHuman, openLoopPrSplit, optionalLabelling } from './needs-you-classes';
import { autoMergeEvidence } from './loop-auto-merge-state';
import { mergeAttribution } from './merge-attribution';

/**
 * UX-12 / UX-13 (Phase UX, operator 2026-10-04: channel = Telegram). Nothing reached the operator unless they opened
 * the dashboard: TelegramBotService.requestApproval/broadcastAlert had zero callers. Two pushes, both off by default:
 * - TELEGRAM_PUSH_ENABLED: one message per new approval (dedupe per id, TELEGRAM_PUSH_MAX_PER_HOUR, TELEGRAM_QUIET_HOURS)
 *   with Approve / Deny / Open buttons; the decision itself goes through the normal API as the mapped user (D3 identity,
 *   approve:task, SELF_APPROVAL_FORBIDDEN all enforced server-side).
 * - OPERATOR_DIGEST_ENABLED: one daily digest at OPERATOR_DIGEST_HOUR (UTC), with counts + dashboard links per section.
 * - TELEGRAM_TRIAGE_ENABLED (needs TELEGRAM_PUSH_ENABLED): one message per memory candidate waiting for review (a human
 *   decision; template duplicates are system dedup work and are not pushed) and, after those, per unlabelled D5 pre-screen
 *   rejection (optional labelling, marked as such), with one-tap buttons; at most TELEGRAM_TRIAGE_MAX_PER_PUSH per tick,
 *   same quiet hours and hourly cap as approvals (counted separately, so triage never crowds out an approval).
 *   The digest's "Waiting for you" counts human decisions only; labelling has its own optional line.
 * Privacy: message content leaves to Telegram — ids, titles, aggregates, pre-screen reasons and ≤ 400 chars of a memory
 *   candidate's content; secret patterns redacted, no hosts.
 */
export interface TriageButton { text: string; data: string }
/** Per-recipient progress of one message: recipients in `skip` already have it; `onDelivered` records each new one. */
export interface DeliveryProgress { skip?: readonly number[]; onDelivered?(recipient: number): void }
export interface PushSender {
  requestApproval(approvalId: string, text: string, openUrl?: string | null, progress?: DeliveryProgress): Promise<void>;
  broadcastAlert(text: string, progress?: DeliveryProgress): Promise<void>;
  requestTriage?(text: string, buttons: TriageButton[], openUrl?: string | null, progress?: DeliveryProgress): Promise<void>;
}
let sender: PushSender | null = null;
export const setPushSender = (s: PushSender | null): void => { sender = s; };

export const pushEnabled = (env: NodeJS.ProcessEnv = process.env): boolean => env.TELEGRAM_PUSH_ENABLED === 'true';
/** Sub-flag of TELEGRAM_PUSH_ENABLED: D5 label and memory-review one-tap messages. Default off. */
export const triageEnabled = (env: NodeJS.ProcessEnv = process.env): boolean => pushEnabled(env) && env.TELEGRAM_TRIAGE_ENABLED === 'true';
/** The flags of this module; the runbook drift test requires each to be documented. */
export const OPERATOR_PUSH_FLAGS = ['TELEGRAM_PUSH_ENABLED', 'TELEGRAM_PUSH_MAX_PER_HOUR', 'TELEGRAM_QUIET_HOURS', 'TELEGRAM_TRIAGE_ENABLED',
  'TELEGRAM_TRIAGE_MAX_PER_PUSH', 'OPERATOR_DIGEST_ENABLED', 'OPERATOR_DIGEST_HOUR'] as const;
/** Telegram rejects callback_data over 64 bytes. */
export const CALLBACK_DATA_MAX_BYTES = 64;
const TRIAGE_KEY = 'triage:';
const STALL_KEY = 'stall:';
const publicBase = (env: NodeJS.ProcessEnv): string | null => { const b = (env.DJIMITFLO_PUBLIC_URL || '').replace(/\/+$/, ''); return /^https:\/\//.test(b) ? b : null; };

/** 'HH-HH' in UTC, wrapping midnight ('22-7' = 22:00..06:59). Malformed or empty = no quiet hours. */
export function inQuietHours(spec: string | undefined, now: Date): boolean {
  const m = /^\s*(\d{1,2})\s*-\s*(\d{1,2})\s*$/.exec(spec ?? '');
  if (!m) return false;
  const [from, to, h] = [Number(m[1]) % 24, Number(m[2]) % 24, now.getUTCHours()];
  return from === to ? false : from < to ? h >= from && h < to : h >= from || h < to;
}

const clean = (s: unknown, max = 160): string => redactSecrets(String(s ?? '')).redacted.replace(/\s+/g, ' ').trim().slice(0, max);
const ensureLog = (db: Database): void => {
  db.exec(`CREATE TABLE IF NOT EXISTS telegram_push_log (approval_id TEXT PRIMARY KEY, sent_at TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'delivered', attempts INTEGER NOT NULL DEFAULT 1, last_error TEXT);
    CREATE TABLE IF NOT EXISTS operator_digest_log (day TEXT PRIMARY KEY, sent_at TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'delivered', attempts INTEGER NOT NULL DEFAULT 1, last_error TEXT);`);
  for (const table of ['telegram_push_log', 'operator_digest_log']) {
    const columns = new Set((db.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>).map((c) => c.name));
    if (!columns.has('status')) db.exec(`ALTER TABLE ${table} ADD COLUMN status TEXT NOT NULL DEFAULT 'delivered'`);
    if (!columns.has('attempts')) db.exec(`ALTER TABLE ${table} ADD COLUMN attempts INTEGER NOT NULL DEFAULT 1`);
    if (!columns.has('last_error')) db.exec(`ALTER TABLE ${table} ADD COLUMN last_error TEXT`);
    if (!columns.has('delivered_to')) db.exec(`ALTER TABLE ${table} ADD COLUMN delivered_to TEXT`);
  }
};

const deliveryPending = (db: Database, table: 'telegram_push_log' | 'operator_digest_log', key: string, value: string, now: Date): void => {
  db.prepare(`INSERT INTO ${table} (${key}, sent_at, status, attempts, last_error) VALUES (?, ?, 'pending', 1, NULL)
    ON CONFLICT(${key}) DO UPDATE SET sent_at=excluded.sent_at, status='pending', attempts=${table}.attempts+1, last_error=NULL`).run(value, now.toISOString());
};
/** Recipients that already got this message survive a failed attempt, so a retry only reaches the ones that did not. */
const deliveryProgress = (db: Database, table: 'telegram_push_log' | 'operator_digest_log', key: string, value: string): DeliveryProgress => {
  const row = db.prepare(`SELECT delivered_to FROM ${table} WHERE ${key}=?`).get(value) as { delivered_to: string | null } | undefined;
  const skip = (() => { try { const v: unknown = JSON.parse(row?.delivered_to ?? '[]'); return Array.isArray(v) ? v.filter((x): x is number => typeof x === 'number') : []; } catch { return []; } })();
  const done = new Set(skip);
  return { skip, onDelivered: (recipient) => {
    done.add(recipient);
    db.prepare(`UPDATE ${table} SET delivered_to=? WHERE ${key}=?`).run(JSON.stringify([...done]), value);
  } };
};
const deliveryDone = (db: Database, table: 'telegram_push_log' | 'operator_digest_log', key: string, value: string): void => {
  db.prepare(`UPDATE ${table} SET status='delivered', last_error=NULL WHERE ${key}=?`).run(value);
};
const deliveryFailed = (db: Database, table: 'telegram_push_log' | 'operator_digest_log', key: string, value: string): void => {
  db.prepare(`UPDATE ${table} SET status='failed', last_error='TELEGRAM_DELIVERY_FAILED' WHERE ${key}=?`).run(value);
};

interface ApprovalLike { id: string; title?: string | null; risk_level?: string | null; action_type?: string | null; target_path?: string | null; expires_at?: string | null; metadata?: unknown; task_id?: string | null; request_data?: unknown }

const parse = (v: unknown): Record<string, unknown> => (typeof v === 'string' ? (() => { try { return JSON.parse(v) as Record<string, unknown>; } catch { return {}; } })() : (v ?? {}) as Record<string, unknown>);

/** TG-2: what the operator needs to decide, from approval → task → maker lease → loop run → goal → proposal. Null when unlinked. */
export interface ApprovalContext { goalTitle?: string; lane: string | null; proposal: string | null; files: string[]; run_id: string | null; role: string | null; why: string | null }
export function approvalContext(db: Database, a: ApprovalLike): ApprovalContext | null {
  try {
    const leaseId = /^loop-worker-(.+)-[0-9a-f]{8}$/.exec(String(a.task_id ?? ''))?.[1];
    if (!leaseId) return null;
    const lease = db.prepare('SELECT loop_run_id, role, finding_id FROM worker_leases WHERE id = ?').get(leaseId) as { loop_run_id: string; role: string; finding_id: string | null } | undefined;
    if (!lease) return null;
    const run = db.prepare('SELECT id, loop_name, goal_id, findings_json FROM loop_runs WHERE id = ?').get(lease.loop_run_id) as { id: string; loop_name: string; goal_id: string | null; findings_json: string | null } | undefined;
    const finding = ((parse(run?.findings_json) as unknown as Array<{ id?: string; file?: string }>) ?? []);
    const findingFile = Array.isArray(finding) ? finding.find((f) => f.id === lease.finding_id)?.file ?? null : null;
    const metadata = parse(a.metadata);
    const bound = run?.goal_id && metadata.goal_id === run.goal_id && metadata.loop_run_id === run.id && metadata.lease_id === leaseId;
    const proposal = run?.goal_id ? db.prepare(`SELECT s.title, s.grounding_json FROM goals g JOIN self_improvements s ON s.id = g.improvement_id WHERE g.id = ?`)
      .get(run.goal_id) as { title: string; grounding_json: string | null } | undefined : undefined;
    // Standalone objectives lack a proposal. Only display the bounded headline of a confirmed task.
    let goalTitle: string | undefined;
    if (bound && !proposal && process.env.TELEGRAM_GOAL_TITLE_ENABLED === 'true') {
      const row = db.prepare(`SELECT g.objective FROM goals g JOIN worker_leases w ON w.id=?
        WHERE g.id=? AND g.improvement_id IS NULL AND json_extract(w.metadata,'$.execution_task_id')=?`)
        .get(leaseId, run?.goal_id, a.task_id) as { objective: string } | undefined;
      goalTitle = row?.objective?.split(/[\r\n]/, 1)[0].trim();
    }
    const grounding = parse(proposal?.grounding_json);
    const files = [...new Set([grounding.artifactPath, findingFile, grounding.target].filter((f): f is string => typeof f === 'string' && f.length > 0))];
    const assessment = parse(parse(a.request_data).assessment);
    const rules = Array.isArray(assessment.matched_rules) ? (assessment.matched_rules as unknown[]).map(String) : [];
    const why = rules.length || assessment.explanation ? [rules.join(', '), assessment.explanation].filter(Boolean).join(' — ') : null;
    return { ...(goalTitle ? { goalTitle } : {}), lane: run?.loop_name ?? null, proposal: proposal?.title ?? null, files, run_id: run?.id ?? null, role: lease.role, why: why ? String(why) : null };
  } catch { return null; }
}

export function approvalMessage(a: ApprovalLike, ctx: ApprovalContext | null = null): string {
  const meta = parse(a.metadata);
  const lane = ctx?.lane ?? meta.loop_name ?? meta.lane ?? meta.loopName ?? null;
  const files = ctx?.files.length ? ctx.files : Array.isArray(meta.changed_files) ? meta.changed_files : Array.isArray(meta.scope) ? meta.scope : a.target_path ? [a.target_path] : [];
  const text = [
    'Approval needed',
    ctx?.proposal ? `Proposal: ${clean(ctx.proposal)}` : ctx?.goalTitle ? `Goal: ${clean(ctx.goalTitle)}` : `Title: ${clean(a.title)}`,
    lane ? `Lane: ${clean(lane, 60)}${ctx?.role ? ` (${clean(ctx.role, 20)})` : ''}` : null,
    files.length === 1 && files[0] === '(repository-wide objective; no single target file)' ? 'Scope: repository-wide. Review the full objective before approval.' :
    files.length ? `${ctx?.files.length ? 'File' : 'Scope'}: ${files.slice(0, 5).map((f) => clean(f, 100)).join(', ')}${files.length > 5 ? ` +${files.length - 5}` : ''}` : null,
    `Risk: ${clean(a.risk_level, 20) || 'unknown'}${a.action_type ? ` (${clean(a.action_type, 40)})` : ''}`,
    ctx?.why ? `Why ${a.risk_level ? `${clean(a.risk_level, 20)} ` : ''}risk: ${clean(ctx.why, 200)}` : null,
    ctx?.run_id ? `Run: ${clean(ctx.run_id, 40).slice(0, 8)}` : null,
    a.expires_at ? `Expires: ${clean(a.expires_at, 25)}` : null,
    `Id: ${clean(a.id, 40)}`,
  ].filter(Boolean).join('\n');
  return text.slice(0, 1000);
}

/** Earned auto-merge: one informational line (no buttons), same TELEGRAM_PUSH_ENABLED gate as approvals. Never throws. */
export async function pushNotice(text: string, env: NodeJS.ProcessEnv = process.env): Promise<boolean> {
  try {
    if (!pushEnabled(env) || !sender) return false;
    await sender.broadcastAlert(clean(text, 400));
    return true;
  } catch { return false; }
}

export type PushResult = 'disabled' | 'no_sender' | 'decided' | 'duplicate' | 'quiet' | 'capped' | 'sent' | 'failed';

/** Called after an approval is created. Never throws; the approval itself never depends on Telegram. */
export async function pushApproval(db: Database, a: ApprovalLike, env: NodeJS.ProcessEnv = process.env, now = new Date()): Promise<PushResult> {
  try {
    if (!pushEnabled(env)) return 'disabled';
    if (!sender) return 'no_sender';
    ensureLog(db);
    // TG-2 (prod 06-10): approvals auto-approved by a lane rule were pushed anyway; skip anything no longer pending
    const status = (() => { try { return (db.prepare('SELECT status FROM approvals WHERE id = ?').get(a.id) as { status: string } | undefined)?.status; } catch { return undefined; } })();
    if (status && status !== 'pending') return 'decided';
    const pendingCutoff = new Date(now.getTime() - 15 * 60_000).toISOString();
    if (db.prepare("SELECT 1 FROM telegram_push_log WHERE approval_id = ? AND (status='delivered' OR (status='pending' AND sent_at >= ?))").get(a.id, pendingCutoff)) return 'duplicate';
    if (inQuietHours(env.TELEGRAM_QUIET_HOURS, now)) return 'quiet';
    const cap = Math.max(1, Number(env.TELEGRAM_PUSH_MAX_PER_HOUR) || 6);
    const sentHour = (db.prepare(`SELECT COUNT(*) AS n FROM telegram_push_log WHERE status='delivered' AND sent_at >= ? AND approval_id NOT LIKE '${TRIAGE_KEY}%' AND approval_id NOT LIKE '${STALL_KEY}%'`).get(new Date(now.getTime() - 3_600_000).toISOString()) as { n: number }).n;
    if (sentHour >= cap) return 'capped';
    deliveryPending(db, 'telegram_push_log', 'approval_id', a.id, now);
    const base = publicBase(env);
    try {
      await sender.requestApproval(a.id, approvalMessage(a, approvalContext(db, a)), base ? `${base}/decisions#approvals` : null, deliveryProgress(db, 'telegram_push_log', 'approval_id', a.id));
      deliveryDone(db, 'telegram_push_log', 'approval_id', a.id);
    } catch (error) {
      deliveryFailed(db, 'telegram_push_log', 'approval_id', a.id);
      throw error;
    }
    return 'sent';
  } catch { return 'failed'; }
}

/** Retry unsent pending approvals from the durable queue, including after a process restart. */
export async function pushPendingApprovals(db: Database, env: NodeJS.ProcessEnv = process.env, now = new Date()): Promise<number> {
  if (!pushEnabled(env) || !sender || inQuietHours(env.TELEGRAM_QUIET_HOURS, now)) return 0;
  ensureLog(db);
  const cutoff = new Date(now.getTime() - 15 * 60_000).toISOString();
  const approvals = db.prepare(`SELECT a.* FROM approvals a LEFT JOIN telegram_push_log l ON l.approval_id=a.id
    WHERE a.status='pending' AND (l.approval_id IS NULL OR l.status='failed' OR (l.status='pending' AND l.sent_at < ?))
    ORDER BY a.created_at ASC LIMIT 20`).all(cutoff) as ApprovalLike[];
  let sent = 0;
  for (const approval of approvals) if (await pushApproval(db, approval, env, now) === 'sent') sent++;
  return sent;
}

/**
 * O1a: one informational line per NEW stall (the stall watch dedupes against its previous tick). Same TELEGRAM_PUSH_ENABLED
 * gate, quiet hours and TELEGRAM_PUSH_MAX_PER_HOUR as approvals, counted apart (a burst of stalls never crowds out an
 * approval). A stall dropped by quiet hours or the cap is not retried: its judgments row and the digest still carry it.
 */
export async function pushStall(db: Database, stall: { subsystem: string; since: string | null; detail: string }, env: NodeJS.ProcessEnv = process.env, now = new Date()): Promise<Exclude<PushResult, 'decided' | 'duplicate'>> {
  try {
    if (!pushEnabled(env)) return 'disabled';
    if (!sender) return 'no_sender';
    ensureLog(db);
    if (inQuietHours(env.TELEGRAM_QUIET_HOURS, now)) return 'quiet';
    const cap = Math.max(1, Number(env.TELEGRAM_PUSH_MAX_PER_HOUR) || 6);
    const sentHour = (db.prepare(`SELECT COUNT(*) AS n FROM telegram_push_log WHERE sent_at >= ? AND approval_id LIKE '${STALL_KEY}%'`).get(new Date(now.getTime() - 3_600_000).toISOString()) as { n: number }).n;
    if (sentHour >= cap) return 'capped';
    db.prepare('INSERT OR IGNORE INTO telegram_push_log (approval_id, sent_at) VALUES (?, ?)').run(`${STALL_KEY}${stall.subsystem}:${now.toISOString()}`, now.toISOString());
    await sender.broadcastAlert(clean(`Stall: ${stall.subsystem} since ${stall.since ?? 'never'} — ${stall.detail}`, 400));
    return 'sent';
  } catch { return 'failed'; }
}

// ─── one-tap triage: D5 pre-screen labels and memory review ──────────────────

/** human: a decision (memory review); false: optional ground-truth labelling */
export interface TriageMessage { key: string; text: string; buttons: TriageButton[]; open: string; human: boolean }

/** What waits for a one-tap answer: human decisions first (memory review), then optional labels (newest pre-screen verdict first). Ids, titles and reasons only, redacted. */
export function triageMessages(inbox: DecisionsInbox): TriageMessage[] {
  const labels = inbox.prescreen.items.filter((i) => !i.label).map((i) => ({
    key: `${TRIAGE_KEY}label:${i.id}`, open: '/decisions#prescreen', human: false,
    text: [
      'Optional labelling (D5)',
      i.verdict_mode === 'shadow' ? 'Shadow recommendation. Would rejecting this proposal have been correct?' : 'Would rejecting this proposal have been correct?',
      `Proposal: ${clean(i.title)}`,
      i.proposal_created_at ? `Created: ${clean(i.proposal_created_at, 10)}` : null,
      i.verdict_at ? `Reviewed: ${clean(i.verdict_at, 10)}` : null,
      `Reason: ${clean(i.reason, 300)}`, `Current status: ${clean(i.status, 40)}`, `Id: ${clean(i.id, 40)}`,
    ].filter(Boolean).join('\n'),
    buttons: [{ text: 'Correct rejection', data: `pl:${i.id}:o` }, { text: 'Wrong rejection', data: `pl:${i.id}:w` }],
  }));
  const memory = inbox.memory.filter((m) => !m.template_duplicate).map((m) => ({
    key: `${TRIAGE_KEY}memory:${m.id}`, open: '/decisions#memory', human: true,
    text: ['Memory review', `Title: ${clean(m.title)}`, `Type: ${clean(m.memory_type, 40)} (${clean(m.status, 30)})`, clean(m.content, 400), `Id: ${clean(m.id, 40)}`].join('\n'),
    buttons: [{ text: 'Promote', data: `mp:${m.id}` }, { text: 'Reject', data: `mr:${m.id}` }],
  }));
  // an id too long for Telegram's callback_data would produce a button that cannot be answered — leave it to the dashboard
  return [...memory, ...labels].filter((m) => m.buttons.every((b) => Buffer.byteLength(b.data, 'utf8') <= CALLBACK_DATA_MAX_BYTES));
}

/** sent = all messages sent this push; human = the human decisions among them (the rest is optional labelling) */
export type TriageResult = { result: 'disabled' | 'no_sender' | 'quiet' | 'capped' | 'sent' | 'nothing' | 'failed'; sent: number; human: number };

/** Sends up to TELEGRAM_TRIAGE_MAX_PER_PUSH (default 3) new triage messages. Each item is pushed once. Never throws. */
export async function pushTriage(db: Database, env: NodeJS.ProcessEnv = process.env, now = new Date()): Promise<TriageResult> {
  let sent = 0, human = 0;
  try {
    if (!triageEnabled(env)) return { result: 'disabled', sent, human };
    if (!sender?.requestTriage) return { result: 'no_sender', sent, human };
    ensureLog(db);
    if (inQuietHours(env.TELEGRAM_QUIET_HOURS, now)) return { result: 'quiet', sent, human };
    const cap = Math.max(1, Number(env.TELEGRAM_PUSH_MAX_PER_HOUR) || 6);
    const perPush = Math.min(20, Math.max(1, Number(env.TELEGRAM_TRIAGE_MAX_PER_PUSH) || 3));
    const sentHour = (db.prepare(`SELECT COUNT(*) AS n FROM telegram_push_log WHERE status='delivered' AND sent_at >= ? AND approval_id LIKE '${TRIAGE_KEY}%'`).get(new Date(now.getTime() - 3_600_000).toISOString()) as { n: number }).n;
    const budget = Math.min(perPush, cap - sentHour);
    if (budget <= 0) return { result: 'capped', sent, human };
    const pendingCutoff = new Date(now.getTime() - 15 * 60_000).toISOString();
    const seen = db.prepare("SELECT 1 FROM telegram_push_log WHERE approval_id = ? AND (status='delivered' OR (status='pending' AND sent_at >= ?))");
    const fresh = triageMessages(decisionsInbox(db, now.getTime()))
      .filter(m => m.human || env.TELEGRAM_D5_DIGEST_ONLY !== 'true')
      .filter((m) => !seen.get(m.key, pendingCutoff)).slice(0, budget);
    if (!fresh.length) return { result: 'nothing', sent, human };
    const base = publicBase(env);
    for (const m of fresh) {
      deliveryPending(db, 'telegram_push_log', 'approval_id', m.key, now);
      try {
        await sender.requestTriage(m.text, m.buttons, base ? `${base}${m.open}` : null, deliveryProgress(db, 'telegram_push_log', 'approval_id', m.key));
        deliveryDone(db, 'telegram_push_log', 'approval_id', m.key);
      } catch (error) {
        deliveryFailed(db, 'telegram_push_log', 'approval_id', m.key);
        throw error;
      }
      sent++; if (m.human) human++;
    }
    return { result: 'sent', sent, human };
  } catch { return { result: 'failed', sent, human }; }
}

// ─── UX-13 daily digest ──────────────────────────────────────────────────────

export interface Digest { at: string; text: string; data: Record<string, unknown> }

export function buildDigest(db: Database, now = Date.now(), env: NodeJS.ProcessEnv = process.env): Digest {
  const d1 = new Date(now - 86_400_000).toISOString();
  // Cockpit 3.0: a count that could not be read is null and reads 'unknown' — never a calm 0
  const one = (sql: string, ...args: unknown[]): number | null => { try { const v = Object.values(db.prepare(sql).get(...args) as Record<string, unknown>)[0]; return v === null || v === undefined ? null : Number(v); } catch { return null; } };
  const evidence = (() => { try { return buildEvolutionEvidence(db, env, now, 30); } catch { return null; } })();
  const stalls = (() => { try { return detectStalls(db, now, env); } catch { return null; } })();
  const sched = listSchedulers(now);
  // off by flag = not armed and the registry names the env flag that arms it (an operator choice, not a fault);
  // off unexpectedly = armed but not ticking, quarantined or failing (last_error outranks tick age, so a stale failed tick
  // reads 'failing', never 'armed_not_ticking'), or not armed with no flag that explains it
  const FLAG = /^[A-Z][A-Z0-9_]*$/;
  const BROKEN = new Set(['armed_not_ticking', 'quarantined', 'failing']);
  const offByFlag = sched.schedulers.filter((s) => !s.armed && FLAG.test(s.flag));
  const offUnexpected = sched.schedulers.filter((s) => (s.armed ? BROKEN.has(s.status) : !FLAG.test(s.flag)));
  const inbox = (() => { try { return decisionsInbox(db, now, env); } catch { return null; } })();
  const open: { requeue: number | null; labels: number | null; memory_review: number | null } = inbox ? openDecisionCounts(inbox) : { requeue: null, labels: null, memory_review: null };
  const base = publicBase(env);
  const link = (anchor: string) => (base ? `${base}/decisions#${anchor}` : `/decisions#${anchor}`);
  const prs = openLoopPrSplit(db, env); const dep = dependencyHuman(db, env, now);
  // human decisions only (needs-you-classes.ts), one count + deep link per /decisions section (links only with an https DJIMITFLO_PUBLIC_URL)
  const sections = [
    { key: 'approvals', label: 'approvals', anchor: 'approvals', count: one("SELECT COUNT(*) FROM approvals WHERE status = 'pending'") },
    { key: 'memory_review', label: 'memory reviews', anchor: 'memory', count: open.memory_review ?? null },
    { key: 'requeue', label: 'requeue candidates no system handles', anchor: 'requeue', count: open.requeue ?? null },
    { key: 'audit_batch', label: 'PRs in the weekly audit batch', anchor: 'audit-batch', count: prs.audit_batch },
    { key: 'open_prs', label: 'flagged loop PRs', anchor: 'draft-prs', count: prs.flagged_prs },
    ...(dep.tracked ? [{ key: 'dependency_human', label: 'Dependabot PRs the lane leaves to you', anchor: 'dependency-lane', count: dep.count }] : []),
  ].map((x) => ({ ...x, link: link(x.anchor) }));
  // optional ground-truth labelling: its own line, never in "Waiting for you"
  const ol = optionalLabelling(db, inbox, now);
  const optional = [
    { key: 'labels', label: 'D5', anchor: 'prescreen', count: ol.d5 }, { key: 'car', label: 'CAR', anchor: 'attribution-audit', count: ol.car },
    { key: 'e1', label: 'E1', anchor: 'e1-retrieval-labels', count: ol.e1 }, { key: 'di001', label: 'DI-001', anchor: 'discovery-relevance', count: ol.di001 },
  ].map((x) => ({ ...x, link: link(x.anchor) }));
  const lane = laneMode(env) === 'off' ? null : (() => { try { return dependencyLaneQueue(db, env, now); } catch { return null; } })();
  const am = (() => { try { return autoMergeEvidence(db, env, now); } catch { return null; } })();
  const merges = mergeAttribution(db, env, now); // re-20261105 C10: per-class merge counts on main (null = no readable checkout)
  const data = {
    verified_24h: one("SELECT COUNT(*) FROM self_improvements WHERE status = 'verified' AND updated_at >= ?", d1),
    regressed_24h: one("SELECT COUNT(*) FROM self_improvements WHERE status = 'regressed' AND updated_at >= ?", d1),
    new_proposals_24h: one('SELECT COUNT(*) FROM self_improvements WHERE created_at >= ?', d1),
    approvals_expired_24h: one("SELECT COUNT(*) FROM approvals WHERE status = 'expired' AND updated_at >= ?", d1),
    approvals_pending: one("SELECT COUNT(*) FROM approvals WHERE status = 'pending'"),
    // E1: settled = SETTLED_SURVIVED + SETTLED_REGRESSED (closed-unmerged, pending and anomalous PRs are not survival settlements)
    // U4d (A4): unreadable evidence is null and reads 'unknown' — never a calm 0
    loop_prs_settled: evidence?.merge.settlement?.settled ?? null,
    loop_prs_survived: evidence?.merge.settlement?.survived ?? null,
    drafts_unsettled: evidence?.drafts.unsettled ?? null,
    drafts_age_max_days: evidence?.drafts.age_days_max ?? null,
    gates: evidence ? Object.fromEntries(Object.entries(evidence.gates).map(([k, g]) => [k, (g as { state: string }).state])) : {},
    stalls: stalls ? stalls.map((s) => s.subsystem) : null,
    scheduler_health: sched.health,
    schedulers_by_status: sched.by_status,
    schedulers_off_by_flag: offByFlag.map((s) => ({ name: s.name, flag: s.flag })),
    schedulers_off_unexpected: offUnexpected.map((s) => ({ name: s.name, status: s.status })),
    needs_you: Object.fromEntries(sections.map((x) => [x.key, { count: x.count, link: x.link }])),
    optional_labelling: Object.fromEntries(optional.map((x) => [x.key, { count: x.count, link: x.link }])),
    dependency_lane: lane ? { mode: lane.effective_mode, open: lane.open, merged_24h: lane.merged_24h, revoked: !!lane.revoked_at } : null,
    auto_merge: am && am.mode !== 'off' ? { mode: am.mode, class: am.class.state, merged_24h: am.counts.merged_24h, audit_samples_open: am.counts.audit_samples_open } : null,
    merges_24h: merges,
  };
  const n = (v: number | null) => (v === null ? 'unknown' : String(v));
  const known = sections.filter((x) => x.count !== null);
  const waiting = `${known.length < sections.length ? '≥ ' : ''}${known.reduce((t, x) => t + (x.count as number), 0)}${known.length < sections.length ? ` (${sections.length - known.length} unknown)` : ''}`;
  const gates = Object.entries(data.gates).map(([k, s]) => `${k} ${s}`).join(', ') || 'unknown';
  const text = [
    `Djimitflo daily digest (${new Date(now).toISOString().slice(0, 10)})`,
    `Last 24 h: ${n(data.verified_24h)} verified, ${n(data.regressed_24h)} regressed, ${n(data.new_proposals_24h)} new proposals, ${n(data.approvals_expired_24h)} approvals expired`,
    `Waiting for you: ${waiting}`,
    ...sections.map((x) => `- ${n(x.count)} ${x.label}: ${x.link}`),
    `Optional labelling (not decisions): ${optional.map((x) => `${x.label} ${n(x.count)}`).join(', ')} — ${link('prescreen')}`,
    `Loop PRs unsettled: ${n(data.drafts_unsettled)}${data.drafts_age_max_days != null ? ` (oldest ${data.drafts_age_max_days} d)` : ''}`,
    `Loop PRs settled: ${n(data.loop_prs_settled)} (${n(data.loop_prs_survived)} survived)`,
    `Realm gates: ${gates}`,
    data.stalls === null ? 'Stalls: unknown (stall watch failed)' : data.stalls.length ? `Stalls: ${data.stalls.join(', ')}` : 'Stalls: none',
    `Scheduler health: ${data.scheduler_health}`,
    data.schedulers_off_unexpected.length ? `Schedulers off unexpectedly: ${data.schedulers_off_unexpected.length} (${data.schedulers_off_unexpected.map((s) => `${s.name} ${s.status}`).join(', ')})` : null,
    data.schedulers_off_by_flag.length ? `Schedulers off by flag: ${data.schedulers_off_by_flag.length} (${data.schedulers_off_by_flag.map((s) => s.name).join(', ')})` : null,
    data.dependency_lane ? `Dependency lane (${data.dependency_lane.mode}${data.dependency_lane.revoked ? ', act revoked' : ''}): ${data.dependency_lane.open} Dependabot PRs open, ${data.dependency_lane.merged_24h} merged in 24 h` : null,
    merges ? `Merges on main (24 h): ${merges.auto_merge} auto-merge, ${merges.agent_script} agent script, ${merges.human_ui} human UI` : 'Merges on main (24 h): unknown',
    data.auto_merge ? `Test-only auto-merge (${data.auto_merge.mode}): class ${data.auto_merge.class}, ${data.auto_merge.merged_24h} merged in 24 h, ${data.auto_merge.audit_samples_open} audit sample(s) waiting for you` : null,
  ].filter(Boolean).join('\n');
  return { at: new Date(now).toISOString(), text: redactSecrets(text).redacted, data };
}

export const digestEnabled = (env: NodeJS.ProcessEnv = process.env): boolean => env.OPERATOR_DIGEST_ENABLED === 'true';

/** One digest per UTC day at OPERATOR_DIGEST_HOUR (default 7). Returns whether it sent. Never throws. */
export async function maybeSendDigest(db: Database, env: NodeJS.ProcessEnv = process.env, now = new Date()): Promise<boolean> {
  try {
    if (!digestEnabled(env) || !sender) return false;
    const hour = Number.isInteger(Number(env.OPERATOR_DIGEST_HOUR)) && env.OPERATOR_DIGEST_HOUR !== '' && env.OPERATOR_DIGEST_HOUR !== undefined ? Number(env.OPERATOR_DIGEST_HOUR) % 24 : 7;
    ensureLog(db);
    const day = now.toISOString().slice(0, 10);
    const pendingCutoff = new Date(now.getTime() - 15 * 60_000).toISOString();
    // A failed or stale-pending attempt for today is retried on any later tick: a send that failed at 07:50 would
    // otherwise miss the hour gate at 08:05 and the day's digest would never arrive. A day with no row waits for the hour.
    const retry = !!db.prepare("SELECT 1 FROM operator_digest_log WHERE day = ? AND (status='failed' OR (status='pending' AND sent_at < ?))").get(day, pendingCutoff);
    if (!retry && now.getUTCHours() !== hour) return false;
    if (db.prepare("SELECT 1 FROM operator_digest_log WHERE day = ? AND (status='delivered' OR (status='pending' AND sent_at >= ?))").get(day, pendingCutoff)) return false;
    deliveryPending(db, 'operator_digest_log', 'day', day, now);
    try {
      await sender.broadcastAlert(buildDigest(db, now.getTime(), env).text, deliveryProgress(db, 'operator_digest_log', 'day', day));
      deliveryDone(db, 'operator_digest_log', 'day', day);
    } catch (error) {
      deliveryFailed(db, 'operator_digest_log', 'day', day);
      throw error;
    }
    return true;
  } catch { return false; }
}

let digestTimer: ReturnType<typeof setInterval> | null = null;
/** One 15-minute tick for the daily digest and the triage push; armed only when one of them is enabled. */
export function startOperatorDigest(db: Database): void {
  // UXE-01: reports to the scheduler registry; a separate statement, so the arming check below is unchanged. The registry
  // takes one flag name; TELEGRAM_PUSH_ENABLED (approval retries) and TELEGRAM_TRIAGE_ENABLED also arm this tick.
  noteScheduler('operator_digest', 'OPERATOR_DIGEST_ENABLED', pushEnabled() || digestEnabled() || triageEnabled(), 15 * 60_000);
  if (digestTimer || (!pushEnabled() && !digestEnabled() && !triageEnabled())) return;
  // ponytail: the Phase 3 shadow ranking rides this 15-min tick (once per day); its own scheduler if the digest is ever off
  digestTimer = setInterval(guardTick('operator_digest', () => { recordNeedsYouRanking(db); return maybeSendDigest(db).then(() => pushTriage(db)).then(() => pushPendingApprovals(db)); }), 15 * 60_000); digestTimer.unref?.();
}
