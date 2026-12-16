import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, afterEach, expect, it, vi } from 'vitest';
import type { ApprovalRequest } from '@djimitflo/shared';
import { ApprovalQueuePage } from './ApprovalQueuePage';
import { ApprovalCard } from '../components/ApprovalCard';
import { useAuthStore } from '../lib/auth-store';

/** UX-25: deny goes through the reason dialog: pick 'Other' and type the details (= the reason). */
async function denyWith(detail: string, deny = () => fireEvent.click(screen.getAllByRole('button', { name: 'Deny', exact: true })[0])) {
  deny();
  await screen.findByRole('dialog');
  fireEvent.change(screen.getByLabelText(/Reason/), { target: { value: 'Other' } });
  fireEvent.change(screen.getByLabelText(/Details/), { target: { value: detail } });
  fireEvent.click(screen.getByRole('button', { name: 'Deny request' }));
}


// UX-4: actions are gated by role; these cases exercise them as an admin
beforeEach(() => { useAuthStore.setState({ user: { id: 'admin-fixture', email: 'admin@example.test', role: 'admin' } as never }); });

const { subscribe } = vi.hoisted(() => ({ subscribe: vi.fn(() => () => {}) }));
vi.mock('../hooks/useWebSocket', () => ({ useWebSocket: () => ({ subscribe }) }));
afterEach(() => { cleanup(); vi.unstubAllGlobals(); });
const fixture = { id: 'approval', title: 'Review local artifact', status: 'pending', risk_level: 'low', request_type: 'high_risk_action', request_data: {}, request_message: 'Manual fixture', expires_at: null } as ApprovalRequest;
const denied = { ...fixture, status: 'denied', denial_reason: 'Evidence missing', decided_by: 'independent-checker', decided_at: '2026-09-09T10:00:00Z', denied_at: '2026-09-09T10:00:00Z', approved_by: null } as ApprovalRequest;
const ok = (body: unknown) => ({ ok: true, status: 200, json: async () => body });
const unavailable = () => ({ ok: false, status: 503, json: async () => ({ error: { message: 'Approval service unavailable' } }) });

it('shows request failure instead of claiming no approvals and can retry', async () => {
  vi.stubGlobal('fetch', vi.fn().mockResolvedValueOnce(unavailable()).mockResolvedValueOnce(ok({ approvals: [] })));
  render(<ApprovalQueuePage />);
  expect(await screen.findByRole('alert')).toHaveProperty('textContent', 'Approval service unavailable');
  expect(screen.queryByText(/No pending approvals/)).toBeNull();
  fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
  expect(await screen.findByText('No pending approvals in this queue.')).toBeTruthy();
  expect(screen.queryByText(/unblocked/)).toBeNull();
});

it('preserves denial title, reason and independent decision identity in history', async () => {
  vi.stubGlobal('fetch', vi.fn(async (url: string) => ok({ approvals: url.endsWith('status=denied') ? [denied] : [] })));
  render(<ApprovalQueuePage />);
  fireEvent.click(screen.getByRole('button', { name: 'Denied', exact: true }));
  expect(await screen.findByText('Evidence missing')).toBeTruthy();
  expect(screen.getByText('Review local artifact')).toBeTruthy();
  expect(screen.getByText(/Denied by independent-checker/)).toBeTruthy();
});

it('ignores a late previous-tab response', async () => {
  let release!: (value: unknown) => void;
  vi.stubGlobal('fetch', vi.fn((url: string) => url.endsWith('status=pending') ? new Promise(resolve => { release = resolve; }) : Promise.resolve(ok({ approvals: [denied] }))));
  render(<ApprovalQueuePage />);
  fireEvent.click(screen.getByRole('button', { name: 'Denied', exact: true }));
  await screen.findByText('Evidence missing');
  await act(async () => { release(ok({ approvals: [fixture] })); });
  expect(screen.getByText('Evidence missing')).toBeTruthy();
  expect(screen.queryByRole('button', { name: 'Deny', exact: true })).toBeNull();
});

it('refreshes the current tab when an old-tab denial finishes', async () => {
  let complete!: (value: unknown) => void;
  let decided = false;
  vi.stubGlobal('fetch', vi.fn(async (url: string, options?: RequestInit) => {
    if (options?.method === 'POST') return new Promise(resolve => { complete = resolve; });
    return ok({ approvals: url.endsWith('status=pending') ? (decided ? [] : [fixture]) : (decided ? [denied] : []) });
  }));
  render(<ApprovalQueuePage />);
  await screen.findByRole('button', { name: 'Deny', exact: true });
  await denyWith('Evidence missing');
  fireEvent.click(screen.getByRole('button', { name: 'Denied', exact: true }));
  await screen.findByText('No denied approvals found.');
  await act(async () => { decided = true; complete(ok(denied)); });
  expect(await screen.findByText('Evidence missing')).toBeTruthy();
});

it('rejects whitespace denial reasons locally without issuing a mutation', async () => {
  const fetch = vi.fn(); vi.stubGlobal('fetch', fetch);
  render(<ApprovalCard approval={fixture} />);
  await denyWith('   ');
  expect(await screen.findByRole('alert')).toHaveProperty('textContent', 'A denial reason is required.');
  expect(fetch).not.toHaveBeenCalled();
});

it('surfaces a denied mutation failure and retries with the real returned decision', async () => {
  const fetch = vi.fn().mockResolvedValueOnce(unavailable()).mockResolvedValueOnce(ok(denied));
  vi.stubGlobal('fetch', fetch);
  const updated = vi.fn(); render(<ApprovalCard approval={fixture} onUpdated={updated} />);
  await denyWith(' Evidence missing ');
  expect(await screen.findByRole('alert')).toHaveProperty('textContent', 'Approval service unavailable');
  expect(updated).not.toHaveBeenCalled();
  await denyWith(' Evidence missing ');
  await waitFor(() => expect(updated).toHaveBeenCalledWith(denied));
  expect(screen.getByText('Evidence missing')).toBeTruthy();
  expect(screen.queryByRole('alert')).toBeNull();
  expect(fetch).toHaveBeenLastCalledWith('/api/approvals/approval/deny', expect.objectContaining({ method: 'POST', body: JSON.stringify({ reason: 'Evidence missing' }) }));
});

it('updates decision state when new props arrive from a websocket refresh', () => {
  const view = render(<ApprovalCard approval={fixture} />);
  expect(screen.getByRole('button', { name: 'Deny', exact: true })).toBeTruthy();
  view.rerender(<ApprovalCard approval={denied} />);
  expect(screen.queryByRole('button', { name: 'Deny', exact: true })).toBeNull();
  expect(screen.getByText('Evidence missing')).toBeTruthy();
});

it('links tied requests to a strictly earlier visible request for the same run and role', async () => {
  const research = { review_status: 'completed', replies: 3, review_scope: 'proposal' as const,
    accepted_checks: 1, adverse_checks: 1, goal_token_limit: null, checker_runtime: null };
  const ctx = { kind: 'loop_worker' as const, goal_objective: 'Test retention', proposal_title: 'Study',
    loop_run_id: 'r', lease_role: 'maker', runtime: 'local', working_directory: null, prompt_preview: null, research };
  const old = { ...fixture, context: ctx, task_id: 'previous', metadata: { executionInputHash: 'first' }, created_at: '2026-03-01T10:00:00Z' };
  const current = { ...old, id: 'later', task_id: 'new', metadata: { executionInputHash: 'second' }, created_at: '2026-03-02T10:00:00Z' };
  const unrelated = { ...old, id: 'elsewhere', task_id: 'unrelated', context: { ...ctx, loop_run_id: 'other' }, created_at: '2026-03-02T09:00:00Z' };
  const tied = { ...current, id: 'sibling', task_id: 'sibling', created_at: '2026-03-02 10:00:00' };
  const invalid = { ...current, id: 'invalid', task_id: 'invalid', created_at: '1' };
  const impossible = { ...invalid, id: 'impossible', created_at: '2026-02-30T09:00:00Z' };
  const otherRole = { ...old, id: 'checker', task_id: 'checker', context: { ...ctx, lease_role: 'checker' }, created_at: '2026-03-02T09:30:00Z' };
  vi.stubGlobal('fetch', vi.fn(async (url: string) => ok({ approvals: url.endsWith('status=pending') ? [current] : [invalid, impossible, current, otherRole, unrelated, tied, old] })));
  render(<ApprovalQueuePage />);
  fireEvent.click(await screen.findByText('View all visible requests'));
  const links = await screen.findAllByText('Earlier request with the same role on this run');
  expect(links).toHaveLength(2);
  for (const link of links) {
    expect(link.nextElementSibling?.textContent).toContain('execution input changed');
    expect(link.nextElementSibling?.querySelector('a')?.getAttribute('href')).toBe('/tasks/previous');
  }
  expect(screen.getAllByText('Unknown').length).toBeGreaterThan(0);
});
