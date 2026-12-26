import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { beforeEach, expect, it, vi } from 'vitest';
import { DecisionsInboxPage, DependencyLaneSection, DraftPrsSection, RankingSection, RequeueAutoNote } from './DecisionsInboxPage';
import { renderToStaticMarkup } from 'react-dom/server';
import { api, type DraftPrs } from '../lib/api';
import { useAuthStore } from '../lib/auth-store';

// UX-4: actions are gated by role; these cases exercise them as an admin
beforeEach(() => { useAuthStore.setState({ user: { id: 'admin-fixture', email: 'admin@example.test', role: 'admin' } as never }); });

vi.mock('../hooks/usePendingApprovals', () => ({ usePendingApprovals: () => ({ count: 2 }) }));
const inbox = {
  requeue: [{ id: 'aaaaaaaa-1', title: 'Add unit tests for foo', status: 'regressed', updated_at: '2026-09-28T12:00:00Z', requeued_as: null }],
  prescreen: { items: [{ id: 'bbbbbbbb-1', title: 'Vague idea', status: 'needs_more_evidence', reason: 'names no concrete file', verdict_at: '2026-09-27T00:00:00Z', label: null }], labelled: 0, wrong: 0, false_rejection_pct: null, enforce_threshold: '>= 30 labelled and <= 5 % wrong (D5)' },
  telegram: [],
  autonomy: [{ cls: 'maker:test-gap:opencode', human_approved: 14, auto_approved: 8, denied: 0, expired: 1, verified: 10, regressed: 7, infra: 0, pending: 5, earned: false, why: '6 more human approvals' }],
  memory: [{ id: 'm1', title: 'djimit-unguarded-json-extract', content: 'Never JSON.parse model output without a guard', memory_type: 'engineering_rule', status: 'review_required', created_at: '' }],
  attribution_audit: {
    week_start: '2026-10-12T00:00:00.000Z', seed: 'car-audit:2026-10-12', size: 10, frame_n: 15,
    strata: { maker_failure: 4, reviewer_failure: 2, environment_failure: 1, verified: 8 },
    items: [
      { run_id: 'dddddddd-1', lane: 'test-gap', computed: 'reviewer_failure', reason: 'maker completed; no checker verdict', failed_gates: ['checker_verdict'], attributed_at: '2026-10-09T08:43:21Z', verdict: null, labelled_by: null, labelled_at: null },
      { run_id: 'eeeeeeee-1', lane: 'doc-drift-and-small-fix-loop', computed: 'verified', reason: 'all gates passed', failed_gates: [], attributed_at: '2026-10-09T08:27:37Z', verdict: 'correct', labelled_by: 'op', labelled_at: '2026-10-12T09:00:00Z' },
    ],
    audited: { total: 1, correct: 1, wrong: 0, unclear: 0 }, note: '',
  },
};
beforeEach(() => {
  vi.restoreAllMocks();
  vi.spyOn(api, 'getDecisionsInbox').mockResolvedValue(inbox as never);
  vi.spyOn(api, 'getAllApprovals').mockResolvedValue({ approvals: [] }); // the approval queue is embedded (W2)
  vi.spyOn(api, 'getDraftPrs').mockResolvedValue({ total: 0, unsettled: 0, by_settlement: null, closed_unmerged: 0, rows: [] });
  vi.spyOn(api, 'getE1LabelQueue').mockResolvedValue({ task: null, progress: { labelled: 0, tasks: 0, target: 30, max_tasks: 40 } });
  vi.spyOn(api, 'getRelevanceQueue').mockResolvedValue({ cards: [], progress: { protected: { labelled: 0, total: 340 }, relabel: { labelled: 0, total: 68, due: 0 }, al: { labelled: 0, total: 150 } }, today: { day: '2026-10-14', labels: 0, seconds: 0, median_seconds: null, target_seconds: 1800, remaining_seconds: 1800, est_cards_left: null } });
  vi.spyOn(api, 'getDependencyLane').mockResolvedValue({ mode: 'off', effective_mode: 'off', revoked_at: null, revoked_reason: null, max_per_day: 4, merged_24h: 0, open: 0, rows: [] });
});
const renderPage = () => render(<MemoryRouter><DecisionsInboxPage /></MemoryRouter>);

it('requeues only with a reason, and labels a pre-screen rejection', async () => {
  const requeue = vi.spyOn(api, 'requeueProposal').mockResolvedValue({ id: 'c', created: true, goalCreated: true });
  const label = vi.spyOn(api, 'labelPrescreen').mockResolvedValue(undefined);
  renderPage();
  const button = await screen.findByRole('button', { name: 'Requeue' });
  expect((button as HTMLButtonElement).disabled).toBe(true);
  fireEvent.change(screen.getByLabelText('Reason for requeueing aaaaaaaa'), { target: { value: 'deps fixed in #514' } });
  fireEvent.click(button);
  await waitFor(() => expect(requeue).toHaveBeenCalledWith('aaaaaaaa-1', 'deps fixed in #514'));
  fireEvent.click(screen.getByRole('button', { name: 'wrong' }));
  await waitFor(() => expect(label).toHaveBeenCalledWith('bbbbbbbb-1', 'wrong'));
  expect(screen.getByText('2 approvals pending')).toBeTruthy();
  expect(screen.getByText('maker:test-gap:opencode')).toBeTruthy();
  expect(screen.getByText('6 more human approvals')).toBeTruthy();
  expect(screen.getByText('Empty — no Telegram user is recognised.')).toBeTruthy();
});

it('D5: a proposal the enforced pre-screen parked can be requeued from its row; an unparked rejection cannot', async () => {
  const items = [{ ...inbox.prescreen.items[0], id: 'cccccccc-1', reason: 'prescreen: names no concrete file' }, inbox.prescreen.items[0]];
  vi.spyOn(api, 'getDecisionsInbox').mockResolvedValue({ ...inbox, prescreen: { ...inbox.prescreen, items } } as never);
  const requeue = vi.spyOn(api, 'requeueProposal').mockResolvedValue({ id: 'c', created: true, goalCreated: true });
  renderPage();
  fireEvent.click(await screen.findByRole('button', { name: 'Requeue cccccccc' }));
  await waitFor(() => expect(requeue).toHaveBeenCalledWith('cccccccc-1', 'pre-screen rejection overridden by the operator'));
  expect(screen.queryByRole('button', { name: 'Requeue bbbbbbbb' })).toBeNull();
});

it('rejects a non-numeric Telegram id before calling the API', async () => {
  const set = vi.spyOn(api, 'setTelegramIdentity').mockResolvedValue(undefined);
  renderPage();
  fireEvent.change(await screen.findByLabelText('Telegram user id'), { target: { value: '@dennis' } });
  fireEvent.change(screen.getByLabelText('Djimitflo user id'), { target: { value: 'u1' } });
  fireEvent.click(screen.getByRole('button', { name: 'Add' }));
  expect((await screen.findByRole('alert')).textContent).toContain('digits');
  expect(set).not.toHaveBeenCalled();
});

it('promotes or rejects a memory waiting for review', async () => {
  const promote = vi.spyOn(api, 'promoteMemoryCandidate').mockResolvedValue({ candidate: {} as never, sinks: [] });
  const reject = vi.spyOn(api, 'rejectMemoryCandidate').mockResolvedValue({});
  renderPage();
  fireEvent.click(await screen.findByRole('button', { name: 'Promote' }));
  await waitFor(() => expect(promote).toHaveBeenCalledWith('m1'));
  fireEvent.click(await screen.findByRole('button', { name: 'Reject' }));
  await waitFor(() => expect(reject).toHaveBeenCalledWith('m1'));
});

const draftRow = (r: Partial<DraftPrs['rows'][number]> & { run_id: string; pr_number: number }): DraftPrs['rows'][number] => ({
  lane: 'test-gap', pr_url: `https://github.com/o/r/pull/${r.pr_number}`, age_days: 0, outcome: null, survived: null, auto_merge: null,
  settlement: 'OPEN_BLOCKED', settlement_reason: 'not_polled_yet', settlement_terminal: false, settlement_age_days: 0, ...r });
const BY = { OPEN_BLOCKED: 0, MERGED_SURVIVAL_PENDING: 0, SETTLED_SURVIVED: 0, SETTLED_REGRESSED: 0, PIPELINE_ANOMALY: 0 };

it('UX-7: lists loop draft PRs with n, age and settlement, and says so honestly when there are none', async () => {
  vi.spyOn(api, 'getDraftPrs').mockResolvedValueOnce({ total: 2, unsettled: 1, by_settlement: { ...BY, SETTLED_SURVIVED: 1, PIPELINE_ANOMALY: 1 }, closed_unmerged: 0, rows: [
    draftRow({ run_id: 'r2', lane: 'mutation-gap', pr_number: 616, age_days: 1, outcome: 'merged', survived: true, settlement: 'SETTLED_SURVIVED', settlement_reason: 'survived', settlement_age_days: 2 }),
    draftRow({ run_id: 'r1', pr_number: 474, age_days: 8, settlement: 'PIPELINE_ANOMALY', settlement_reason: 'never_polled', settlement_age_days: 8 }),
  ] });
  const { unmount } = render(<DraftPrsSection />);
  expect(await screen.findByText('#616')).toBeTruthy();
  expect(screen.getByText('survived · 2 d')).toBeTruthy();
  expect(screen.getByText('pipeline anomaly · 8 d')).toBeTruthy();
  expect(screen.getByText('not polled')).toBeTruthy(); // GitHub state column, separate from the settlement
  expect(screen.getByText(/2 PRs \(n\), 1 not settled yet/)).toBeTruthy();
  unmount();
  render(<DraftPrsSection />);
  expect(await screen.findByText('The loop has opened no draft PR yet.')).toBeTruthy();
});

it("E1: the settlement column shows the settlement state, GitHub state has its own column, and merged-but-settling PRs count as not settled", async () => {
  vi.spyOn(api, 'getDraftPrs').mockResolvedValueOnce({ total: 3, unsettled: 2, by_settlement: { ...BY, OPEN_BLOCKED: 2, MERGED_SURVIVAL_PENDING: 1 }, closed_unmerged: 1, rows: [
    draftRow({ run_id: 'a', pr_number: 801, outcome: 'merged', settlement: 'MERGED_SURVIVAL_PENDING', settlement_reason: 'within_14d_window', settlement_age_days: 3 }),
    draftRow({ run_id: 'b', pr_number: 802, outcome: 'open', settlement_reason: 'open', settlement_age_days: 5 }),
    draftRow({ run_id: 'c', pr_number: 803, outcome: 'closed_unmerged', settlement_reason: 'closed_unmerged', settlement_terminal: true, settlement_age_days: 1 }),
  ] });
  render(<DraftPrsSection />);
  expect(await screen.findByText('merged, survival pending · 3 d')).toBeTruthy();
  expect(screen.getByText('merged')).toBeTruthy(); // GitHub state
  expect(screen.getByText('closed unmerged')).toBeTruthy();
  expect(screen.getByText('open/blocked (closed) · 1 d')).toBeTruthy();
  expect(screen.getByText(/3 PRs \(n\), 2 not settled yet/)).toBeTruthy();
  expect(screen.getByText(/open\/blocked 2 · merged, survival pending 1 · survived 0 · regressed 0 · pipeline anomaly 0 \(open\/blocked includes 1 closed unmerged\)/)).toBeTruthy();
});

it('D2: dismisses a requeue candidate (with the optional reason) without requiring a requeue', async () => {
  const dismiss = vi.spyOn(api, 'dismissRequeue').mockResolvedValue(undefined);
  const requeue = vi.spyOn(api, 'requeueProposal');
  renderPage();
  fireEvent.click(await screen.findByRole('button', { name: 'Dismiss aaaaaaaa' }));
  await waitFor(() => expect(dismiss).toHaveBeenCalledWith('aaaaaaaa-1', undefined));
  fireEvent.change(screen.getByLabelText('Reason for requeueing aaaaaaaa'), { target: { value: 'superseded by #700' } });
  fireEvent.click(screen.getByRole('button', { name: 'Dismiss aaaaaaaa' }));
  await waitFor(() => expect(dismiss).toHaveBeenLastCalledWith('aaaaaaaa-1', 'superseded by #700'));
  expect(requeue).not.toHaveBeenCalled();
  expect(await screen.findByText('Dismissed aaaaaaaa')).toBeTruthy();
});

it('dependency lane: shows the Dependabot queue read-only with bump, age, checks and decision, and a revoked act mode', async () => {
  vi.spyOn(api, 'getDependencyLane').mockResolvedValueOnce({ mode: 'act', effective_mode: 'shadow', revoked_at: '2026-10-07T10:00:00Z', revoked_reason: 'main CI red after merging #652', max_per_day: 4, merged_24h: 1, open: 2, rows: [
    { pr_number: 239, title: 'bump postcss from 8.5.26 to 8.5.28', html_url: 'https://github.com/o/r/pull/239', bump: 'patch', age_days: 23, check_state: 'success', decision: 'would_merge', reason: 'act revoked', updated_at: '' },
    { pr_number: 291, title: 'bump the testing group', html_url: null, bump: 'major', age_days: 17, check_state: null, decision: 'skip_major', reason: 'vitest 4.1.11→5.0.1', updated_at: '' },
  ] });
  render(<DependencyLaneSection />);
  expect(await screen.findByText('#239')).toBeTruthy();
  expect(screen.getByText('would_merge')).toBeTruthy();
  expect(screen.getByText('skip_major')).toBeTruthy();
  expect(screen.getByText(/act revoked 2026-10-07T10:00: main CI red after merging #652/)).toBeTruthy();
  expect(screen.queryByRole('button')).toBeNull(); // read-only
});

it('earned auto-merge: audit-sample loop PRs are one weekly audit batch card with a count and links, not rows in the table', async () => {
  vi.spyOn(api, 'getDraftPrs').mockResolvedValueOnce({ total: 3, unsettled: 3, by_settlement: { ...BY, OPEN_BLOCKED: 3 }, closed_unmerged: 0, rows: [
    draftRow({ run_id: 'r5', pr_number: 705, auto_merge: 'audit_sample' }),
    draftRow({ run_id: 'r7', pr_number: 707, auto_merge: 'audit_sample' }),
    draftRow({ run_id: 'r6', pr_number: 706, auto_merge: 'merged' }),
  ] });
  render(<DraftPrsSection />);
  expect(await screen.findByText('Weekly audit batch (2)')).toBeTruthy();
  const card = document.getElementById('audit-batch')!;
  expect([...card.querySelectorAll('a')].map((a) => a.textContent)).toEqual(['#705', '#707']);
  const table = screen.getByRole('table', { name: 'Loop draft PRs and their settlement' });
  expect(table.textContent).toContain('#706');
  expect(table.textContent).not.toContain('#705'); expect(table.textContent).not.toContain('#707');
  expect(screen.getByText('merged')).toBeTruthy();
});

it('§16 step 4: the CAR audit sample shows the computed class and evidence; the operator judges it correct / wrong / unclear', async () => {
  const judge = vi.spyOn(api, 'adjudicateAttribution').mockResolvedValue(undefined);
  renderPage();
  expect(await screen.findByText('reviewer_failure')).toBeTruthy();
  expect(screen.getByText(/car-audit:2026-10-12/)).toBeTruthy();
  expect(screen.getByText(/1 audited/)).toBeTruthy();
  expect(screen.getByRole('button', { name: 'correct eeeeeeee' }).getAttribute('aria-pressed')).toBe('true');
  fireEvent.click(screen.getByRole('button', { name: 'wrong dddddddd' }));
  await waitFor(() => expect(judge).toHaveBeenCalledWith('dddddddd-1', 'wrong'));
});

it('Cockpit 3.0 Phase 3: shows the top 5 of the shadow ranking with reasons, and says it changes nothing', () => {
  const ranking = Array.from({ length: 7 }, (_, i) => ({ kind: 'requeue' as const, id: `p${i}`, title: `proposal ${i}`, expected_gain: i < 6 ? 0.8 : null,
    reversibility: 1, operator_minutes: 1, score: i < 6 ? 0.8 : null, evidence: [i < 6 ? 'earlier requeues verified 4/5 (30 d)' : 'INSUFFICIENT_EVIDENCE: x', 'assumed: 1 click'] }));
  const html = renderToStaticMarkup(<RankingSection ranking={ranking} />);
  expect(html).toContain('does not change what needs you');
  expect((html.match(/<li/g) ?? []).length).toBe(5);
  expect(html).toContain('earlier requeues verified 4/5');
  expect(html).not.toContain('proposal 5');
});

it('auto-requeue on: rows the policy handles say "system will handle"; held rows need you; labelling is grouped as optional', async () => {
  const requeue = [
    { ...inbox.requeue[0], id: 'aaaaaaaa-2', auto: { mode: 'on', action: 'requeue', cls: 'environment_failure', reason: 'auto: environment_failure is retryable' } },
    { ...inbox.requeue[0], id: 'aaaaaaaa-3', auto: { mode: 'on', action: 'hold', cls: 'infra_failed', reason: 'escalated' } },
  ];
  vi.spyOn(api, 'getDecisionsInbox').mockResolvedValue({ ...inbox, requeue,
    memory: [...inbox.memory, { ...inbox.memory[0], id: 'm2', template_duplicate: 1 }],
    totals: { prescreen_unlabelled: 1, requeue_auto: { mode: 'on', will_handle: 1, held: 1, by_action: { requeue: 1, hold: 1 } } } } as never);
  renderPage();
  expect((await screen.findByTestId('requeue-auto')).textContent).toContain('System will handle 1');
  expect(screen.getByText('system will requeue · environment failure')).toBeTruthy();
  expect(screen.getByText('needs you · infra failed')).toBeTruthy();
  expect(screen.getByText('template duplicate — system dedup, not counted')).toBeTruthy();
  const header = screen.getByTestId('optional-labelling-header');
  expect(header.textContent).toContain('Optional labelling');
  expect(header.textContent).toContain('1 D5 label(s) and 1 CAR audit(s) open');
  // the header sits before the labelling sections it groups
  expect(header.compareDocumentPosition(document.getElementById('prescreen')!) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
});

it('auto-requeue off or an older server: no policy note; a failed policy query reads unknown', async () => {
  renderPage();
  await screen.findByText('Add unit tests for foo');
  expect(screen.queryByTestId('requeue-auto')).toBeNull();
  const html = renderToStaticMarkup(<MemoryRouter><RequeueAutoNote auto={null} /></MemoryRouter>);
  expect(html).toContain('unknown');
});

it('links the reviewed source of a class hold and distinguishes an unreviewed loss', async () => {
  const sha = '3a4445b942cb88a7a0367f3b8103c72719aeb227';
  vi.spyOn(api, 'getDraftPrs').mockResolvedValueOnce({ total: 2, unsettled: 1, by_settlement: null, closed_unmerged: 0, rows: [
    draftRow({ run_id: 'held', pr_number: 1372, auto_merge: 'revoked_hold',
      retention_review: { source_pr: 1200, cause: 'component_retired', removal_commit: sha } }),
    draftRow({ run_id: 'loss', pr_number: 9999, settlement: 'SETTLED_REGRESSED', retention_review: null }),
  ] });
  render(<DraftPrsSection />);
  expect(await screen.findByText(/Class hold trigger/)).toBeTruthy();
  expect(screen.getByRole('link', { name: '#1200' }).getAttribute('href')).toBe('https://github.com/djimit/djimitflo/pull/1200');
  expect(screen.getByRole('link', { name: '3a4445b9' }).getAttribute('href')).toBe('https://github.com/djimit/djimitflo/commit/' + sha);
  expect(screen.getByText('Cause unreviewed')).toBeTruthy();
  expect(screen.getByText('revoked hold')).toBeTruthy();
});
