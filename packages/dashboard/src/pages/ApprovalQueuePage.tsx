import { useCallback, useEffect, useRef, useState } from 'react';
import { AlertTriangle } from 'lucide-react';
import type { ApprovalRequest } from '@djimitflo/shared';
import { WebSocketEventType } from '@djimitflo/shared';
import { ApprovalCard } from '../components/ApprovalCard';
import { api } from '../lib/api';
import { parseTs } from '../lib/format';
import { useWsSubscribe } from '../components/WebSocketProvider';

type StatusFilter = 'pending' | 'approved' | 'denied' | 'all';

const TABS: { value: StatusFilter; label: string }[] = [
  { value: 'pending', label: 'Pending' },
  { value: 'approved', label: 'Approved' },
  { value: 'denied', label: 'Denied' },
  { value: 'all', label: 'All' },
];

// Sorting decision history requires a real calendar date. Date.parse accepts bare
// numbers as years or months and normalizes some impossible days into the next month.
function approvalInstant(value: string): number {
  const match = /^(\d{4}-\d{2}-\d{2})[ T](?:[01]\d|2[0-3]):[0-5]\d(?::[0-5]\d(?:\.\d+)?)?(?:Z|[+-]\d{2}:\d{2})?$/.exec(value);
  if (!match) return NaN;
  const day = new Date(match[1] + 'T00:00:00Z');
  return Number.isFinite(day.getTime()) && day.toISOString().startsWith(match[1] + 'T') ? parseTs(value) : NaN;
}

/** `embedded`: rendered as the first section of the Decisions inbox (W2: one inbox instead of two). */
export function ApprovalQueuePage({ embedded = false }: { embedded?: boolean } = {}) {
  const [approvals, setApprovals] = useState<ApprovalRequest[]>([]);
  const [loading, setLoading] = useState(true);
  const [tab, setTab] = useState<StatusFilter>('pending');
  const [error, setError] = useState<string | null>(null);
  const requestId = useRef(0);
  const currentTab = useRef<StatusFilter>(tab);
  currentTab.current = tab;
  const subscribe = useWsSubscribe();

  const load = useCallback(async (status: StatusFilter) => {
    const currentRequest = ++requestId.current;
    setLoading(true);
    setError(null);
    try {
      const result = await api.getAllApprovals(status === 'all' ? undefined : status);
      if (currentRequest === requestId.current) setApprovals(result.approvals);
    } catch (cause) {
      if (currentRequest === requestId.current) setError(cause instanceof Error ? cause.message : 'Approval queue unavailable');
    } finally {
      if (currentRequest === requestId.current) setLoading(false);
    }
  }, []);

  useEffect(() => {
    void load(tab);
    return () => { requestId.current += 1; };
  }, [tab, load]);

  useEffect(() => {
    const refresh = () => {
      void load(tab);
    };
    const unsubs = [
      subscribe(WebSocketEventType.APPROVAL_REQUESTED, refresh),
      subscribe(WebSocketEventType.APPROVAL_GRANTED, refresh),
      subscribe(WebSocketEventType.APPROVAL_DENIED, refresh),
      subscribe(WebSocketEventType.APPROVAL_EXPIRED, refresh),
    ];
    return () => unsubs.forEach(u => u());
  }, [subscribe, tab, load]);

  // The All tab receives history already filtered by the server for this operator.
  // Compare UTC instants: the API can return both SQLite and ISO timestamp strings.
  const previousById = new Map<string, ApprovalRequest>();
  if (tab === 'all') {
    const history = approvals.filter(r => r.context?.research && r.context.lease_role)
      .map(request => ({ request, at: approvalInstant(request.created_at) }))
      .filter(entry => Number.isFinite(entry.at))
      .sort((a, b) => a.at - b.at || a.request.id.localeCompare(b.request.id));
    const latestByRole = new Map<string, (typeof history)[number]>();
    for (const entry of history) {
      const { request, at } = entry;
      const key = JSON.stringify([request.context!.loop_run_id, request.context!.lease_role]);
      const latest = latestByRole.get(key);
      if (latest) {
        // Requests at the same instant share the same predecessor.
        const prior = latest.at === at ? previousById.get(latest.request.id) : latest.request;
        if (prior) previousById.set(request.id, prior);
      }
      latestByRole.set(key, entry);
    }
  }

  const isPendingTab = tab === 'pending';

  return (
    <div className={embedded ? 'space-y-4' : 'p-8 space-y-6'}>
      <div>
        {embedded
          ? <h2 id="approvals" className="text-lg font-semibold text-foreground">Approvals</h2>
          : <h1 className="text-3xl font-bold text-foreground">Approval Queue</h1>}
        <p className="text-foreground-secondary mt-2">
          Review requested actions and their recorded decisions.
        </p>
      </div>

      {/* Tabs */}
      <div className="flex flex-wrap gap-2">
        {TABS.map(t => (
          <button
            key={t.value}
            onClick={() => setTab(t.value)}
            className={`px-4 py-2 rounded-lg text-sm font-medium transition-colors ${
              tab === t.value
                ? 'bg-accent/10 text-accent border border-accent/20'
                : 'text-foreground-secondary hover:bg-background-elevated border border-transparent'
            }`}
          >
            {t.label}
          </button>
        ))}
      </div>

      {loading ? (
        <div className="bg-background-secondary border border-border rounded-lg p-8 text-foreground-secondary">
          Loading…
        </div>
      ) : error ? (
        <div className="rounded-lg border border-border bg-background-secondary p-6">
          <p role="alert" className="text-status-error">{error}</p>
          <button onClick={() => void load(tab)} className="mt-3 text-accent">Retry</button>
        </div>
      ) : approvals.length === 0 ? (
        <div className="bg-background-secondary border border-border rounded-lg p-12 text-center">
          <AlertTriangle className="w-12 h-12 text-status-completed mx-auto mb-4" />
          <p className="text-foreground-secondary">
            {isPendingTab
              ? 'No pending approvals in this queue.'
              : `No ${tab === 'all' ? '' : tab} approvals found.`}
          </p>
        </div>
      ) : (
        <div className="space-y-4">
          {approvals.map((approval) => (
              <ApprovalCard
                key={approval.id}
                approval={approval}
                previous={previousById.get(approval.id)}
                onShowHistory={tab === 'all' ? undefined : () => setTab('all')}
                onUpdated={() => {
                  void load(currentTab.current);
                }}
              />
          ))}
        </div>
      )}
    </div>
  );
}
