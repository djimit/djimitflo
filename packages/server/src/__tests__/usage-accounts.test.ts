import Database from 'better-sqlite3';
import express from 'express';
import request from 'supertest';
import fs from 'node:fs';
import { afterEach, describe, expect, it } from 'vitest';
import { accountOfCall, accountOfLease, accountState, configuredDefaultModel, limitView, loadPlanLimits, parsePlanLimits, PLAN_LIMITS_PATH, usageAccounts, withAccountPct, windowSums, type UsageRecord } from '../services/usage-accounts';
import type { OllamaAccountUsage } from '../services/ollama-balance';
import { createUsageRoutes } from '../routes/usage';
import { errorHandler } from '../middleware/error-handler';

const NOW = Date.parse('2026-10-18T12:00:00Z');
const ago = (h: number) => new Date(NOW - h * 3_600_000).toISOString();

function db() {
  const d = new Database(':memory:');
  d.exec(`CREATE TABLE llm_model_calls (id INTEGER PRIMARY KEY AUTOINCREMENT, consumer TEXT NOT NULL, model TEXT NOT NULL, ok INTEGER NOT NULL, latency_ms INTEGER,
      out_chars INTEGER, shadow INTEGER NOT NULL DEFAULT 0, agree INTEGER, provider TEXT, tokens_in INTEGER, tokens_out INTEGER, task_kind TEXT, run_id TEXT, status TEXT,
      attempts INTEGER, purpose TEXT, experiment_id TEXT, cost_basis TEXT, list_price_cost REAL, marginal_cost REAL, created_at TEXT NOT NULL);
    CREATE TABLE loop_runs (id TEXT PRIMARY KEY, loop_name TEXT NOT NULL);
    CREATE TABLE worker_leases (id TEXT PRIMARY KEY, loop_run_id TEXT NOT NULL, role TEXT NOT NULL, runtime TEXT NOT NULL, status TEXT NOT NULL,
      metadata TEXT NOT NULL DEFAULT '{}', created_at TEXT NOT NULL);
    CREATE TABLE system_state (key TEXT PRIMARY KEY, value TEXT NOT NULL, updated_at TEXT NOT NULL);`);
  return d;
}
const call = (d: Database.Database, c: Record<string, unknown>) => d.prepare(`INSERT INTO llm_model_calls (consumer, model, ok, provider, tokens_in, tokens_out, status, purpose, cost_basis, list_price_cost, created_at)
  VALUES (@consumer, @model, @ok, @provider, @tokens_in, @tokens_out, @status, @purpose, @cost_basis, @list_price_cost, @created_at)`)
  .run({ ok: 1, provider: null, tokens_in: null, tokens_out: null, status: 'ok', purpose: null, cost_basis: null, list_price_cost: null, ...c });
let n = 0;
const lease = (d: Database.Database, runtime: string, meta: Record<string, unknown>, at: string, role = 'maker', status = 'completed') =>
  d.prepare('INSERT INTO worker_leases (id, loop_run_id, role, runtime, status, metadata, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)').run(`l${++n}`, 'run-1', role, runtime, status, JSON.stringify(meta), at);

const dbs: Database.Database[] = [];
afterEach(() => { for (const d of dbs.splice(0)) d.close(); });
const fresh = () => { const d = db(); dbs.push(d); d.prepare("INSERT INTO loop_runs VALUES ('run-1', 'self-improvement')").run(); return d; };
const noLimits = { limits: [], invalid: 0, account_plan: {}, source: 'test', error: null };

describe('account mapping', () => {
  it('maps ledger provider/model strings to provider accounts', () => {
    expect(accountOfCall('subscription-cli:claude', 'claude-sonnet')).toBe('claude_max');
    expect(accountOfCall('subscription-cli:codex', 'gpt-6')).toBe('chatgpt_pro');
    expect(accountOfCall('free-tier-cli:opencode', 'opencode/deepseek-v4.1-flash-free')).toBe('opencode_free');
    expect(accountOfCall('typesafe', 'jev-1.13.0', 'jev')).toBe('typesafe_jev');
    expect(accountOfCall('nvidia', 'nemotron')).toBe('nvidia');
    expect(accountOfCall('openai:https://integrate.api.nvidia.com/v1', 'moonshotai/kimi-k3')).toBe('nvidia');
    expect(accountOfCall('ollama:http://100.1.2.3:11434', 'kimi-k3:cloud')).toBe('ollama_cloud');
    expect(accountOfCall('ollama', 'glm-5.3')).toBe('ollama_cloud');
    expect(accountOfCall('llama-router', 'qwen3')).toBe('local_workstation');
    expect(accountOfCall('litellm', 'gpt-x')).toBe('other');
  });
  it('matches opencode/ by model prefix only at the start, not the end', () => {
    expect(accountOfCall('litellm', 'foo/opencode/')).toBe('other'); // endsWith mutant would map this to opencode_free
    expect(accountOfCall(null, 'opencode/x-free')).toBe('opencode_free');
  });
  it('maps typesafe and jev consumer independently (OR, not AND)', () => {
    expect(accountOfCall('typesafe', 'jev-1', 'panel')).toBe('typesafe_jev'); // provider typesafe, any consumer
    expect(accountOfCall('litellm', 'jev-1', 'jev')).toBe('typesafe_jev'); // consumer jev, any provider
    expect(accountOfCall('litellm', 'jev-1', 'panel')).toBe('other');
  });
  it('matches ollama by hostname, by ollama: prefix (not suffix) and by :cloud model suffix (not prefix)', () => {
    expect(accountOfCall('https://api.ollama.com/v1', 'm')).toBe('ollama_cloud'); // .ollama.com hostname
    expect(accountOfCall('https://ollama.com/api', 'm')).toBe('ollama_cloud'); // ollama.com hostname
    expect(accountOfCall('https://api.openai.com', 'm')).toBe('other'); // a URL host that is not ollama
    expect(accountOfCall('ollama:http://ws:11434', 'm')).toBe('ollama_cloud'); // ollama: prefix
    expect(accountOfCall('xollama:', 'm')).toBe('other'); // endsWith('ollama:') mutant would match
    expect(accountOfCall('litellm', 'kimi:cloud')).toBe('ollama_cloud'); // :cloud suffix
    expect(accountOfCall('litellm', ':cloudx')).toBe('other'); // startsWith(':cloud') mutant would match
    expect(accountOfCall('litellm', 'ollama/glm')).toBe('ollama_cloud'); // ollama/ prefix
    expect(accountOfCall('litellm', 'foollama:')).toBe('other'); // endsWith('ollama:') mutant would match
    expect(accountOfCall('%%not-a-url', 'm')).toBe('other'); // isOllamaHost throws → catch returns false (not ollama)
  });
  it('maps local workstation by provider name and by localhost/127.0.0.1 in the url', () => {
    expect(accountOfCall('local', 'm')).toBe('local_workstation'); // includes() only, regex misses → && mutant drops it
    expect(accountOfCall('remote', 'm')).toBe('local_workstation');
    expect(accountOfCall('llama.cpp', 'm')).toBe('local_workstation');
    expect(accountOfCall('http://127.0.0.1:8080', 'm')).toBe('local_workstation'); // regex only, includes() misses
    expect(accountOfCall('http://localhost:1234', 'm')).toBe('local_workstation');
  });
  it('maps lease runtimes; a claude/codex lease without a subscription marker is not attributed to the subscription', () => {
    expect(accountOfLease('opencode', 'ollama/kimi-k3', false)).toBe('ollama_cloud');
    expect(accountOfLease('opencode', 'opencode/x-free', false)).toBe('opencode_free');
    expect(accountOfLease('opencode', 'unmapped-model', false)).toBe('other');
    expect(accountOfLease('claude', null, true)).toBe('claude_max');
    expect(accountOfLease('claude', null, false)).toBe('other');
    expect(accountOfLease('codex', null, true)).toBe('chatgpt_pro');
    expect(accountOfLease('codex', null, false)).toBe('other');
    expect(accountOfLease('remote', null, false)).toBe('local_workstation');
    expect(accountOfLease('atomic', null, false)).toBe('local_workstation');
    expect(accountOfLease('mock', null, false)).toBeNull();
    expect(accountOfLease('manual', null, false)).toBeNull();
    expect(accountOfLease('something-else', null, false)).toBe('other');
  });
  it('configuredDefaultModel reads DJIMITFLO_<RUNTIME>_MODEL, sanitising non-alphanumerics', () => {
    expect(configuredDefaultModel('opencode', { DJIMITFLO_OPENCODE_MODEL: 'ollama/glm' })).toBe('ollama/glm');
    expect(configuredDefaultModel('opencode-cli', { DJIMITFLO_OPENCODE_CLI_MODEL: 'ollama/glm' })).toBe('ollama/glm'); // '-' → '_'
    expect(configuredDefaultModel('opencode-cli', {})).toBeNull(); // no replace mutant would look up the wrong key
    expect(configuredDefaultModel('opencode', { DJIMITFLO_OPENCODE_MODEL: '   ' })).toBeNull(); // trimmed to empty → null
  });
});

describe('window sums', () => {
  const rec = (h: number, tokens: number | null, mirror = false): UsageRecord => ({ account: 'ollama_cloud', at: NOW - h * 3_600_000, tokens, ok: true, consumer: 'x',
    provider: 'ollama', model: 'm', mirror, limit_hit: false, error: null, list_price_cost: null, cost_basis: null });
  it('sums per window, skips mirrors, keeps unknown tokens apart and null when all are unknown', () => {
    const s = windowSums([rec(1, 100), rec(2, null), rec(1, 999, true), rec(10, 50), rec(24 * 6, 7), rec(24 * 9, 1000)], NOW);
    expect(s['5h']).toEqual({ calls: 2, tokens: 100, fresh_tokens: 100, cache_read_tokens: null, calls_without_tokens: 1 }); // no cache reported: total = fresh
    expect(s.today).toEqual({ calls: 3, tokens: 150, fresh_tokens: 150, cache_read_tokens: null, calls_without_tokens: 1 }); // 12:00Z → 10 h ago is still today
    expect(s['7d']).toEqual({ calls: 4, tokens: 157, fresh_tokens: 157, cache_read_tokens: null, calls_without_tokens: 1 });
    expect(s.month).toEqual({ calls: 5, tokens: 1157, fresh_tokens: 1157, cache_read_tokens: null, calls_without_tokens: 1 }); // 9 d ago = 9 Oct, same month
    expect(windowSums([rec(1, null)], NOW)['5h']).toMatchObject({ tokens: null, fresh_tokens: null });
    expect(windowSums([], NOW)['5h']).toEqual({ calls: 0, tokens: 0, fresh_tokens: 0, cache_read_tokens: null, calls_without_tokens: 0 });
  });
});

describe('plan limits', () => {
  it('the repo seed file parses with no invalid entries and no invented numbers', () => {
    const p = loadPlanLimits(PLAN_LIMITS_PATH);
    expect(p.error).toBeNull();
    expect(p.invalid).toBe(0);
    expect(p.limits.length).toBeGreaterThan(0);
    expect(JSON.parse(fs.readFileSync(PLAN_LIMITS_PATH, 'utf8')).provider_plan_limits.length).toBe(p.limits.length);
    for (const l of p.limits) {
      expect(l.limit_text.length).toBeGreaterThan(0);
      if (l.limit !== null) expect(l.source_url && l.checked_at).toBeTruthy(); // a number only with a source and a date
    }
    // operator-picked plans (18-10) must each name an existing row of that account
    for (const [account, plan] of Object.entries(p.account_plan)) {
      expect(p.limits.some((l) => l.account === account && l.plan === plan)).toBe(true);
    }
  });
  it('rejects malformed entries', () => {
    expect(parsePlanLimits({ provider_plan_limits: [{ account: 'nope', plan: 'x', window: '5h', unit: 'tokens', limit: null }, { account: 'nvidia', plan: 'x', window: 'hourly', unit: 'tokens', limit: 1 }] }))
      .toEqual({ limits: [], invalid: 2, account_plan: {} });
  });
  it('rejects an entry per invalid field (isolation)', () => {
    const base = { account: 'nvidia', plan: 'x', window: '5h', unit: 'tokens', limit: null };
    expect(parsePlanLimits({ provider_plan_limits: [{ ...base, account: 'bogus' }] })).toMatchObject({ limits: [], invalid: 1 });
    expect(parsePlanLimits({ provider_plan_limits: [{ ...base, plan: 123 }] })).toMatchObject({ limits: [], invalid: 1 }); // plan non-string
    expect(parsePlanLimits({ provider_plan_limits: [{ ...base, window: 'hourly' }] })).toMatchObject({ limits: [], invalid: 1 }); // bad window
    expect(parsePlanLimits({ provider_plan_limits: [{ ...base, unit: 'kb' }] })).toMatchObject({ limits: [], invalid: 1 }); // bad unit
    expect(parsePlanLimits({ provider_plan_limits: [{ ...base, limit: 0 }] })).toMatchObject({ limits: [], invalid: 1 }); // limit must be > 0
    expect(parsePlanLimits({ provider_plan_limits: [{ ...base, limit: -5 }] })).toMatchObject({ limits: [], invalid: 1 }); // negative
    expect(parsePlanLimits({ provider_plan_limits: [{ ...base, limit: Infinity }] })).toMatchObject({ limits: [], invalid: 1 }); // non-finite
    expect(parsePlanLimits({ provider_plan_limits: [{ ...base, limit: '100' }] })).toMatchObject({ limits: [], invalid: 1 }); // non-number
    // valid: null limit and a positive number both pass
    expect(parsePlanLimits({ provider_plan_limits: [{ ...base, limit: null }] })).toMatchObject({ limits: [{ account: 'nvidia' }], invalid: 0 });
    expect(parsePlanLimits({ provider_plan_limits: [{ ...base, limit: 100 }] })).toMatchObject({ invalid: 0 });
  });
  it('account_plan keeps only real accounts with a non-empty, non-unknown, trimmed-truthy string', () => {
    expect(parsePlanLimits({ account_plan: { claude_max: 'Max 5x ($100/mo)' } }).account_plan).toEqual({ claude_max: 'Max 5x ($100/mo)' });
    expect(parsePlanLimits({ account_plan: { claude_max: '' } }).account_plan).toEqual({}); // empty
    expect(parsePlanLimits({ account_plan: { claude_max: 'unknown' } }).account_plan).toEqual({}); // unknown
    expect(parsePlanLimits({ account_plan: { claude_max: '   ' } }).account_plan).toEqual({}); // only spaces (trim falsy)
    expect(parsePlanLimits({ account_plan: { bogus: 'x' } }).account_plan).toEqual({}); // not a real account
    expect(parsePlanLimits({ account_plan: { claude_max: 123 } }).account_plan).toEqual({}); // non-string
  });
  it('loadPlanLimits reports an error and no limits when the file is unreadable', () => {
    const p = loadPlanLimits('/no/such/usage-plan-limits.json');
    expect(p.limits).toEqual([]);
    expect(p.invalid).toBe(0);
    expect(p.error).not.toBeNull();
    expect(p.source).toBe('docs/usage-plan-limits.json');
  });
  const sums = { '5h': { calls: 3, tokens: 500, calls_without_tokens: 1 }, today: { calls: 3, tokens: 500, calls_without_tokens: 1 },
    '7d': { calls: 4, tokens: 900, calls_without_tokens: 1 }, month: { calls: 4, tokens: 900, calls_without_tokens: 1 } };
  const base = { account: 'claude_max' as const, plan: 'Max', limit_text: 'see vendor', source_url: null, checked_at: null, confidence: null, note: null, exceed_behaviour: null };
  it('null limit: no bar, vendor text kept', () => {
    const v = limitView({ ...base, window: 'weekly', unit: 'tokens', limit: null }, sums);
    expect(v).toMatchObject({ comparable: false, used_pct: null, limit_text: 'see vendor', measured_window: '7d', used: 900 });
  });
  it('unit mismatch is labelled and never drawn as a bar', () => {
    const v = limitView({ ...base, window: '5h', unit: 'messages', limit: 200 }, sums);
    expect(v.comparable).toBe(false);
    expect(v.used_pct).toBeNull();
    expect(v.unit_note).toBe('vendor counts messages; we measure tokens — not comparable');
  });
  it('account_plan marks the configured plan active and the others as reference; session windows are labelled', () => {
    const v = limitView({ ...base, window: 'session', unit: 'unknown', limit: null }, sums, { claude_max: 'Max' });
    expect(v.active).toBe(true);
    expect(v.measured_window).toBe('5h');
    expect(v.unit_note).toMatch(/^session length not published/);
    expect(limitView({ ...base, window: 'weekly', unit: 'unknown', limit: null }, sums, { claude_max: 'Max 20x' }).active).toBe(false);
    expect(limitView({ ...base, window: 'weekly', unit: 'unknown', limit: null }, sums).active).toBeNull();
    expect(parsePlanLimits({ account_plan: { claude_max: 'Max 5x ($100/mo)', chatgpt_pro: 'unknown', bogus: 'x' } }).account_plan).toEqual({ claude_max: 'Max 5x ($100/mo)' });
  });
  it('tokens vs tokens draws a bar; requests compare with calls and a caveat', () => {
    expect(limitView({ ...base, window: '5h', unit: 'tokens', limit: 1000 }, sums)).toMatchObject({ comparable: true, used_pct: 50 });
    const r = limitView({ ...base, window: 'daily', unit: 'requests', limit: 30 }, sums);
    expect(r).toMatchObject({ comparable: true, used: 3, used_pct: 10, measured_unit: 'calls' });
    expect(r.unit_note).toMatch(/vendor counts requests; we count calls/);
  });
});

describe('withAccountPct', () => {
  const sums = { '5h': { calls: 1, tokens: 100, calls_without_tokens: 0 }, today: { calls: 1, tokens: 100, calls_without_tokens: 0 },
    '7d': { calls: 1, tokens: 100, calls_without_tokens: 0 }, month: { calls: 1, tokens: 100, calls_without_tokens: 0 } };
  const base = { account: 'ollama_cloud' as const, plan: 'P', limit_text: 't', source_url: null, checked_at: null, confidence: null, note: null, exceed_behaviour: null };
  const au = (over: Partial<OllamaAccountUsage> = {}): OllamaAccountUsage => ({
    source: 'ollama_balance_api', mode: 'on', fetched_at: ago(1), session: { used_pct: 100, resets_at: '2026-10-19T00:00:00Z' },
    weekly: { used_pct: 60, resets_at: '2026-10-20T00:00:00Z' }, credits: { balance_usd: 12.5 }, week: null, ...over,
  });
  it('fills the session window percent from the Ollama balance API', () => {
    const v = limitView({ ...base, window: 'session', unit: 'tokens', limit: 1000 }, sums);
    const filled = withAccountPct(v, au());
    expect(filled.used_pct).toBe(100);
    expect(filled.pct_source).toBe('ollama_balance_api');
    expect(filled.comparable).toBe(true);
    expect(filled.resets_at).toBe('2026-10-19T00:00:00Z');
    expect(filled.unit_note).toMatch(/balance API/);
  });
  it('fills the weekly window percent from the Ollama balance API', () => {
    const v = limitView({ ...base, window: 'weekly', unit: 'tokens', limit: 1000 }, sums);
    expect(withAccountPct(v, au()).used_pct).toBe(60);
  });
  it('leaves a non-session/weekly window untouched (the API only reports session and weekly)', () => {
    const v = limitView({ ...base, window: '5h', unit: 'tokens', limit: 1000 }, sums);
    expect(withAccountPct(v, au()).used_pct).toBe(10); // stays the ledger percent
  });
  it('leaves an inactive (reference) plan untouched', () => {
    const v = limitView({ ...base, window: 'session', unit: 'tokens', limit: 1000 }, sums, { ollama_cloud: 'Other plan' });
    expect(v.active).toBe(false);
    expect(withAccountPct(v, au()).pct_source).toBeUndefined();
  });
  it('leaves a null/absent account usage untouched', () => {
    const v = limitView({ ...base, window: 'session', unit: 'tokens', limit: 1000 }, sums);
    expect(withAccountPct(v, null).pct_source).toBeUndefined();
    expect(withAccountPct(v, undefined).pct_source).toBeUndefined();
  });
  it('leaves a window untouched when the API did not report it', () => {
    const v = limitView({ ...base, window: 'session', unit: 'tokens', limit: 1000 }, sums);
    expect(withAccountPct(v, au({ session: null })).pct_source).toBeUndefined();
  });
});

describe('accountState', () => {
  const rec = (over: Partial<UsageRecord>): UsageRecord => ({ account: 'claude_max', at: NOW - 3_600_000, tokens: 10, ok: false, consumer: 'lease:maker:x',
    provider: 'lease:claude', model: null, mirror: false, limit_hit: true, error: 'subscription_limit', list_price_cost: null, cost_basis: null, ...over });
  it('ollama balance API at 100% session is limit_reached, with credits and the latest reset', () => {
    const d = fresh();
    const au: OllamaAccountUsage = { source: 'ollama_balance_api', mode: 'on', fetched_at: ago(1),
      session: { used_pct: 100, resets_at: '2026-10-19T00:00:00Z' }, weekly: { used_pct: 40, resets_at: '2026-10-25T00:00:00Z' },
      credits: { balance_usd: 3.5 }, week: null };
    const s = accountState(d, 'ollama_cloud', [], NOW, {}, au);
    expect(s.state).toBe('limit_reached');
    expect(s.since).toBe(ago(1));
    expect(s.until).toBe('2026-10-19T00:00:00Z');
    expect(s.reason).toMatch(/session 100 % used/);
    expect(s.reason).toMatch(/purchased usage credits left: \$3\.50/);
  });
  it('ollama balance API at 100% weekly only is limit_reached with the weekly reset', () => {
    const d = fresh();
    const au: OllamaAccountUsage = { source: 'ollama_balance_api', mode: 'on', fetched_at: ago(1),
      session: { used_pct: 50, resets_at: '2026-10-19T00:00:00Z' }, weekly: { used_pct: 100, resets_at: '2026-10-25T00:00:00Z' }, credits: null, week: null };
    expect(accountState(d, 'ollama_cloud', [], NOW, {}, au)).toMatchObject({ state: 'limit_reached', until: '2026-10-25T00:00:00Z' });
  });
  it('ollama balance API below 100% with no ledger limit falls through to no_limit_recorded', () => {
    const d = fresh();
    const au: OllamaAccountUsage = { source: 'ollama_balance_api', mode: 'on', fetched_at: ago(1),
      session: { used_pct: 99, resets_at: '2026-10-19T00:00:00Z' }, weekly: null, credits: null, week: null };
    expect(accountState(d, 'ollama_cloud', [], NOW, {}, au).state).toBe('no_limit_recorded');
  });
  it('chatgpt_pro backoff from a recent limit hit, then clears after the backoff window', () => {
    const d = fresh();
    const hit = rec({ account: 'chatgpt_pro', at: NOW - 3_600_000, limit_at: NOW - 3_600_000 });
    const s = accountState(d, 'chatgpt_pro', [hit], NOW, {});
    expect(s.state).toBe('backoff');
    expect(s.until).toBe(new Date(NOW - 3_600_000 + 5 * 3_600_000).toISOString());
    expect(accountState(d, 'chatgpt_pro', [hit], NOW + 6 * 3_600_000, {}).state).toBe('no_limit_recorded');
  });
  it('opencode_free backoff from a recent limit hit', () => {
    const d = fresh();
    const hit = rec({ account: 'opencode_free', at: NOW - 3_600_000, limit_at: NOW - 3_600_000 });
    expect(accountState(d, 'opencode_free', [hit], NOW, {}).state).toBe('backoff');
  });
  it('a non-subscription account with no limit records is no_limit_recorded', () => {
    const d = fresh();
    expect(accountState(d, 'nvidia', [], NOW, {}).state).toBe('no_limit_recorded');
  });
});

describe('usageAccounts', () => {
  it('combines ledger + leases per account without double counting the maker mirror', () => {
    const d = fresh();
    call(d, { consumer: 'panel', model: 'kimi-k3:cloud', provider: 'ollama:http://ws:11434', tokens_in: 100, tokens_out: 20, purpose: 'panel:review', cost_basis: 'flat_subscription', created_at: ago(1) });
    call(d, { consumer: 'maker', model: 'ollama/kimi-k3', provider: 'opencode', tokens_in: 5000, created_at: ago(1) }); // mirror of the lease below
    lease(d, 'opencode', { model: 'ollama/kimi-k3', token_accounting: { version: 1, total_tokens: 5000, model_id: 'ollama/kimi-k3' } }, ago(1));
    lease(d, 'opencode', { model: 'ollama/glm-5.3' }, ago(2), 'checker'); // no tokens reported
    call(d, { consumer: 'jev', model: 'jev-1', provider: 'typesafe', tokens_in: 10, list_price_cost: 0.5, cost_basis: 'metered', created_at: ago(3) });
    const r = usageAccounts(d, { now: NOW, planLimits: noLimits });
    const ollama = r.accounts.find((a) => a.id === 'ollama_cloud')!;
    expect(ollama.windows['5h']).toEqual({ calls: 3, tokens: 5120, fresh_tokens: 5120, cache_read_tokens: null, calls_without_tokens: 1 });
    expect(ollama.consumers_7d.map((c) => c.consumer).sort()).toEqual(['lease:checker:self-improvement', 'lease:maker:self-improvement', 'panel:review']);
    expect(ollama.consumers_7d.find((c) => c.consumer === 'lease:checker:self-improvement')!.tokens).toBeNull();
    expect(ollama.state.state).toBe('no_limit_recorded');
    const jev = r.accounts.find((a) => a.id === 'typesafe_jev')!;
    expect(jev.cost).toMatchObject({ basis: 'metered', observed_bases: ['metered'], list_price_usd_month: 0.5, calls_without_list_price_month: 0 });
    expect(r.accounts.find((a) => a.id === 'claude_max')!.cost.list_price_usd_month).toBeNull(); // no calls → unknown, not $0
    expect(r.accounts.some((a) => a.id === 'other')).toBe(false);
  });
  it('limited state from inference_ollama_state, with the limit message as last limit hit', () => {
    const d = fresh();
    d.prepare('INSERT INTO system_state VALUES (?, ?, ?)').run('inference_ollama_state', JSON.stringify({ state: 'ollama_limited', detected_at: ago(2), error_class: 'weekly',
      source: 'panel', excerpt: 'reached your weekly usage limit' }), ago(2));
    call(d, { consumer: 'panel', model: 'kimi-k3:cloud', provider: 'ollama', ok: 0, status: 'you have reached your weekly usage limit, add usage credits', created_at: ago(2) });
    const o = usageAccounts(d, { now: NOW, planLimits: noLimits }).accounts.find((a) => a.id === 'ollama_cloud')!;
    expect(o.state).toMatchObject({ state: 'limited', since: ago(2), until: null });
    expect(o.state.reason).toMatch(/weekly usage limit/);
    expect(o.last_limit_hit?.message).toMatch(/weekly usage limit/);
    expect(o.last_error?.at).toBe(ago(2));
  });
  it('subscription backoff from a gym limit hit (mirror row counts as limit evidence, not as a call)', () => {
    const d = fresh();
    call(d, { consumer: 'evolution_gym', model: 'claude-cli', provider: 'subscription-cli:claude', ok: 0, status: 'subscription_limit', purpose: 'evolution_gym:subscription_maker', created_at: ago(1) });
    const c = usageAccounts(d, { now: NOW, env: {}, planLimits: noLimits }).accounts.find((a) => a.id === 'claude_max')!;
    expect(c.windows['5h'].calls).toBe(0);
    expect(c.state).toMatchObject({ state: 'backoff', since: ago(1), until: new Date(NOW + 4 * 3_600_000).toISOString() });
    expect(usageAccounts(d, { now: NOW + 5 * 3_600_000, env: {}, planLimits: noLimits }).accounts.find((a) => a.id === 'claude_max')!.state.state).toBe('no_limit_recorded');
  });
  it('lists unmapped providers under other and reports a missing table as missing', async () => {
    const d = fresh();
    call(d, { consumer: 'x', model: 'm', provider: 'litellm', created_at: ago(1) });
    d.exec('DROP TABLE worker_leases');
    const r = usageAccounts(d, { now: NOW, planLimits: noLimits });
    expect(r.sources).toEqual({ llm_model_calls: 'ok', worker_leases: 'missing' });
    expect(r.accounts.find((a) => a.id === 'other')!.providers_seen).toEqual(['litellm']);
    const auth = { requirePermission: () => (_req: unknown, _res: unknown, next: () => void) => next() } as never;
    const res = await request(express().use('/usage', createUsageRoutes(d, auth)).use(errorHandler)).get('/usage/accounts');
    expect(res.status).toBe(200);
    expect(res.body.accounts.length).toBeGreaterThan(0);
  });
  it('counts a call with only one token side reported; a non-failed call never marks a limit hit', () => {
    const d = fresh();
    call(d, { consumer: 'panel', model: 'kimi-k3:cloud', provider: 'ollama', tokens_in: 5, tokens_out: null, created_at: ago(1) }); // partial tokens
    call(d, { consumer: 'panel', model: 'glm:cloud', provider: 'ollama', ok: 1, status: 'subscription_limit', created_at: ago(1) }); // ok → not a limit hit
    call(d, { consumer: 'panel', model: 'qwen:cloud', provider: 'ollama', ok: 0, status: 'some transient error', created_at: ago(2) }); // failed but not a limit
    const o = usageAccounts(d, { now: NOW, planLimits: noLimits }).accounts.find((a) => a.id === 'ollama_cloud')!;
    expect(o.windows['5h'].tokens).toBe(5); // only the partial-token call counts its tokens
    expect(o.windows['5h'].calls_without_tokens).toBe(2); // the two calls without token totals
    expect(o.last_limit_hit).toBeNull(); // no limit_hit record
    expect(o.last_error?.message).toBe('some transient error');
  });
  it('a runtime_usage-only lease keeps cache reads null when prompt/completion are absent', () => {
    const d = fresh();
    lease(d, 'opencode', { model: 'ollama/glm-5.2:cloud', runtime_usage: { total_tokens: 50 } }, ago(1));
    const o = usageAccounts(d, { now: NOW, env: {}, planLimits: noLimits }).accounts.find((a) => a.id === 'ollama_cloud')!;
    expect(o.windows['5h']).toMatchObject({ calls: 1, tokens: 50, cache_read_tokens: null, fresh_tokens: 50 });
  });
  it('a runtime_usage lease with prompt but no completion falls back to the no-split branch (cache null)', () => {
    const d = fresh();
    lease(d, 'opencode', { model: 'ollama/glm-5.2:cloud', runtime_usage: { prompt_tokens: 100, total_tokens: 1000 } }, ago(1));
    const o = usageAccounts(d, { now: NOW, env: {}, planLimits: noLimits }).accounts.find((a) => a.id === 'ollama_cloud')!;
    expect(o.windows['5h']).toMatchObject({ calls: 1, tokens: 1000, cache_read_tokens: null }); // completion missing → no split
  });
  it('fills an ollama session limit bar with the balance API percent and filters limits to the account', () => {
    const d = fresh();
    call(d, { consumer: 'panel', model: 'kimi-k3:cloud', provider: 'ollama', tokens_in: 100, tokens_out: 20, created_at: ago(1) });
    const planLimits = { limits: [
      { account: 'ollama_cloud' as const, plan: 'P', window: 'session' as const, unit: 'tokens' as const, limit: 1_000_000, limit_text: 'session', source_url: null, checked_at: null, confidence: null, note: null, exceed_behaviour: null },
      { account: 'claude_max' as const, plan: 'Max', window: '5h' as const, unit: 'tokens' as const, limit: 500, limit_text: '5h', source_url: null, checked_at: null, confidence: null, note: null, exceed_behaviour: null },
    ], invalid: 0, account_plan: { ollama_cloud: 'P' }, source: 'test', error: null };
    const au: OllamaAccountUsage = { source: 'ollama_balance_api', mode: 'on', fetched_at: ago(1), session: { used_pct: 73, resets_at: '2026-10-19T00:00:00Z' },
      weekly: null, credits: null, week: null };
    const o = usageAccounts(d, { now: NOW, planLimits, ollamaAccountUsage: au }).accounts.find((a) => a.id === 'ollama_cloud')!;
    expect(o.limits).toHaveLength(1); // claude_max limit is filtered out
    expect(o.limits[0]).toMatchObject({ used_pct: 73, pct_source: 'ollama_balance_api', active: true });
    // claude_max account keeps its own ledger-based limit (no account usage)
    const c = usageAccounts(d, { now: NOW, planLimits }).accounts.find((a) => a.id === 'claude_max')!;
    expect(c.limits).toHaveLength(1);
    expect(c.limits[0].pct_source).toBeUndefined();
  });
});

describe('truth audit 2026-11-12', () => {
  it('an opencode lease on the configured default model (model null) is Ollama Cloud, not Other / unmapped', () => {
    const d = fresh();
    // prod: DJIMITFLO_OPENCODE_MODEL=ollama/glm-5.2:cloud; the lease has no metadata.model, the dispatch identity recorded model_id
    lease(d, 'opencode', { model_id: 'ollama/glm-5.2:cloud', token_accounting: { version: 1, total_tokens: 100, model_id: null } }, ago(1));
    // an older lease without the dispatch identity: the configured default for the runtime
    lease(d, 'opencode', { runtime_usage: { total_tokens: 50 } }, ago(2), 'checker');
    const r = usageAccounts(d, { now: NOW, env: { DJIMITFLO_OPENCODE_MODEL: 'ollama/glm-5.2:cloud' }, planLimits: noLimits });
    expect(r.accounts.find((a) => a.id === 'ollama_cloud')!.windows.month).toMatchObject({ calls: 2, tokens: 150 });
    expect(r.accounts.some((a) => a.id === 'other')).toBe(false);
    // no configured default and no recorded model: still unmapped (unknown is not guessed)
    expect(usageAccounts(d, { now: NOW, env: {}, planLimits: noLimits }).accounts.find((a) => a.id === 'other')!.windows.month.calls).toBe(1);
  });
  it('fresh input + output is the headline; cache reads are counted apart and stay in the provider total', () => {
    const d = fresh();
    // prod lease 79272d20: 28,179 in + 2,389 out = 30,568 fresh; 322,465 cache reads; 353,033 total
    lease(d, 'opencode', { model: 'ollama/glm-5.2:cloud', token_accounting: { version: 1, model_id: 'ollama/glm-5.2:cloud', input_tokens: 28179, output_tokens: 2389,
      cache_read_tokens: 322465, cache_write_tokens: 0, reasoning_tokens: 0, total_tokens: 353033 } }, ago(1));
    // a checker lease with only runtime_usage (opencode prompt_tokens exclude the cache): the rest of the total is cache
    lease(d, 'opencode', { model: 'ollama/glm-5.2:cloud', runtime_usage: { prompt_tokens: 100, completion_tokens: 20, total_tokens: 1000 } }, ago(1), 'checker');
    call(d, { consumer: 'panel', model: 'kimi-k3:cloud', provider: 'ollama', tokens_in: 70, tokens_out: 30, created_at: ago(1) }); // no cache reported
    const o = usageAccounts(d, { now: NOW, planLimits: noLimits }).accounts.find((a) => a.id === 'ollama_cloud')!;
    expect(o.windows['5h']).toEqual({ calls: 3, tokens: 354133, fresh_tokens: 30568 + 120 + 100, cache_read_tokens: 322465 + 880, calls_without_tokens: 0 });
    const maker = o.consumers_7d.find((c) => c.consumer === 'lease:maker:self-improvement')!;
    expect(maker).toMatchObject({ tokens: 353033, fresh_tokens: 30568, cache_read_tokens: 322465 });
    // a plan limit in tokens is compared with the provider total and says so
    const v = limitView({ account: 'ollama_cloud', plan: 'P', window: '5h', unit: 'tokens', limit: 1_000_000, limit_text: 't', source_url: null, checked_at: null,
      confidence: null, note: null, exceed_behaviour: null }, o.windows);
    expect(v).toMatchObject({ used: 354133, used_pct: 35.4 });
    expect(v.unit_note).toMatch(/total tokens incl\. 323[,.]?345 cache reads/);
  });
});
