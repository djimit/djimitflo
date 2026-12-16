import { useEffect, useState } from 'react';
import type { ApprovalRequest } from '@djimitflo/shared';
import { CheckCircle, XCircle, Clock, AlertTriangle } from 'lucide-react';
import { api } from '../lib/api';
import { APPROVALS_CHANGED, minutesUntil } from '../hooks/usePendingApprovals';
import { ACTION_PERMISSIONS, needsText, permissionError, useCan } from '../lib/permissions';
import { useDialog } from './ConfirmDialog';

interface ApprovalCardProps {
  approval: ApprovalRequest;
  previous?: ApprovalRequest;
  onShowHistory?: () => void;
  onUpdated?: (approval: ApprovalRequest) => void;
}

export function ApprovalCard({ approval: incomingApproval, previous, onShowHistory, onUpdated }: ApprovalCardProps) {
  const [approval, setApproval] = useState(incomingApproval);
  const status = approval.status;
  const [processing, setProcessing] = useState(false);
  const dialog = useDialog();
  const [error, setError] = useState<string | null>(null);
  const canDecide = useCan(ACTION_PERMISSIONS.approveRequest);
  useEffect(() => setApproval(incomingApproval), [incomingApproval]);

  const handleApprove = async () => {
    setProcessing(true);
    setError(null);
    try {
      const updated = await api.approveRequestExplicit(approval.id);
      setApproval(updated);
      onUpdated?.(updated);
      window.dispatchEvent(new Event(APPROVALS_CHANGED));
    } catch (error) {
      setError(permissionError(error, ACTION_PERMISSIONS.approveRequest, 'Failed to approve request'));
    } finally {
      setProcessing(false);
    }
  };

  const handleDeny = async () => {
    // UX-25: a reason picker plus optional details instead of window.prompt
    const answer = await dialog.ask({ title: 'Deny this request', fields: [
      { name: 'reason', label: 'Reason', options: ['Out of scope', 'Not enough evidence', 'Too risky', 'Duplicate', 'Other'], required: true },
      { name: 'detail', label: 'Details', multiline: true },
    ], confirmLabel: 'Deny request' });
    if (answer === null) return;
    // 'Other' means the details are the reason; without details there is no reason
    const reason = answer.reason === 'Other' ? answer.detail : answer.detail ? `${answer.reason}: ${answer.detail}` : answer.reason;
    if (!reason.trim()) { setError('A denial reason is required.'); return; }

    setProcessing(true);
    setError(null);
    try {
      const updated = await api.denyRequestExplicit(approval.id, reason.trim());
      setApproval(updated);
      onUpdated?.(updated);
      window.dispatchEvent(new Event(APPROVALS_CHANGED));
    } catch (error) {
      setError(permissionError(error, ACTION_PERMISSIONS.approveRequest, 'Failed to deny request'));
    } finally {
      setProcessing(false);
    }
  };

  const riskConfig = getRiskConfig(approval.risk_level);
  const typeConfig = getTypeConfig(approval.request_type);

  return (
    <div className={`border rounded-lg p-4 ${
      status === 'pending'
        ? 'bg-status-paused/5 border-status-paused/20'
        : status === 'approved'
        ? 'bg-status-completed/5 border-status-completed/20'
        : 'bg-status-error/5 border-status-error/20'
    }`}>
      {dialog.element}
      {/* Header */}
      <div className="flex items-start justify-between mb-3">
        <div className="flex items-center gap-2">
          {typeConfig.icon}
          <div>
            <div className="text-sm font-semibold text-foreground">
              {approval.title || formatRequestType(approval.request_type)}
            </div>
            <div className="flex items-center gap-2 mt-1">
              <span className={`px-2 py-0.5 text-xs font-medium rounded border ${riskConfig.color}`}>
                {approval.risk_level} risk
              </span>
              <span className={`px-2 py-0.5 text-xs font-medium rounded border ${getStatusColor(status)}`}>
                {status}
              </span>
            </div>
          </div>
        </div>
        {status === 'pending' && approval.expires_at && (
          <div className={`flex items-center gap-1 text-xs ${(minutesUntil(approval.expires_at) ?? 99) <= 15 ? 'font-semibold text-status-error' : 'text-foreground-muted'}`}>
            <Clock className="w-3 h-3" />
            <span>Expires {formatExpiry(approval.expires_at)}</span>
          </div>
        )}
      </div>

      {/* Message */}
      <p className="text-sm text-foreground-secondary mb-3">
        {approval.request_message}
      </p>

      {/* What will actually run (autonomous worker executions) */}
      {approval.context && (
        <dl aria-label="Execution context" className="mb-3 grid grid-cols-[auto_1fr] gap-x-3 gap-y-1 rounded border border-border bg-background p-3 text-xs">
          {approval.context.proposal_title && (<><dt className="text-foreground-tertiary">Proposal</dt><dd className="text-foreground">{approval.context.proposal_title}</dd></>)}
          {approval.context.goal_objective && (<><dt className="text-foreground-tertiary">Goal</dt><dd className="text-foreground">{approval.context.goal_objective}</dd></>)}
          {(approval.context.lease_role || approval.context.runtime) && (<><dt className="text-foreground-tertiary">Worker</dt><dd className="text-foreground">{[approval.context.lease_role, approval.context.runtime].filter(Boolean).join(' · ')}</dd></>)}
          {approval.context.working_directory && (<><dt className="text-foreground-tertiary">Directory</dt><dd className="break-all font-mono text-foreground">{approval.context.working_directory}</dd></>)}
          {approval.context.prompt_preview && (<><dt className="text-foreground-tertiary">Instruction</dt><dd className="whitespace-pre-wrap text-foreground-secondary">{approval.context.prompt_preview}</dd></>)}
        </dl>
      )}

      {approval.context?.research && (
        <details className="mb-3 text-xs">
          <summary className="cursor-pointer">Current research evidence for the related run</summary>
          {status !== 'pending' && <p className="mt-2">These records can include evidence added after the decision.</p>}
          <dl className="mt-2 grid grid-cols-[auto_1fr] gap-x-3 gap-y-1">
            <dt>Current Commons review ({approval.context.research.review_scope})</dt>
            <dd>{approval.context.research.review_status} · {approval.context.research.replies} recorded replies</dd>
            <dt>Completed checker verdicts on this run</dt>
            <dd>{approval.context.research.accepted_checks} accepted · {approval.context.research.adverse_checks} requested changes, rejected or insufficient</dd>
            {previous && (<>
              <dt>Earlier request with the same role on this run</dt>
              <dd><a className="underline" href={'/tasks/' + encodeURIComponent(previous.task_id)}>{previous.status}</a>
                {' · execution input '}{compareInput(previous, approval)}</dd>
            </>)}
            {onShowHistory && (<><dt>Request history</dt><dd><button type="button" className="underline" onClick={onShowHistory}>View all visible requests</button></dd></>)}
            <dt>Goal token limit</dt><dd>{approval.context.research.goal_token_limit ?? 'Unknown'}</dd>
            <dt>Estimated cost of this action</dt><dd>Unknown</dd>
            <dt>Assigned checker runtime</dt><dd>{approval.context.research.checker_runtime ?? 'Unknown'}</dd>
            <dt>Execution record</dt><dd><a className="underline" href={`/tasks/${encodeURIComponent(approval.task_id)}`}>Open task and trace</a></dd>
          </dl>
        </details>
      )}

      {/* Request Data */}
      {Object.keys(approval.request_data).length > 0 && (
        <details className="mb-3">
          <summary className="text-xs text-foreground-tertiary cursor-pointer hover:text-foreground">
            View Details
          </summary>
          <pre className="mt-2 p-2 bg-background rounded text-xs text-foreground-secondary overflow-x-auto">
            {JSON.stringify(approval.request_data, null, 2)}
          </pre>
        </details>
      )}

      {/* Action Buttons (only for pending) */}
      {error && <p role="alert" className="mb-3 text-sm text-status-error">{error}</p>}
      {status === 'pending' && !canDecide && (
        <p className="pt-3 border-t border-border text-xs text-foreground-tertiary">{needsText(ACTION_PERMISSIONS.approveRequest)} to approve or deny.</p>
      )}
      {status === 'pending' && canDecide && (
        <div className="flex gap-2 pt-3 border-t border-border">
          <button
            onClick={handleApprove}
            disabled={processing}
            className="flex-1 flex items-center justify-center gap-2 px-4 py-2 bg-status-completed/10 text-status-completed border border-status-completed/20 rounded-lg hover:bg-status-completed/20 transition-colors disabled:opacity-50"
          >
            <CheckCircle className="w-4 h-4" />
            Approve
          </button>
          <button
            onClick={handleDeny}
            disabled={processing}
            className="flex-1 flex items-center justify-center gap-2 px-4 py-2 bg-status-error/10 text-status-error border border-status-error/20 rounded-lg hover:bg-status-error/20 transition-colors disabled:opacity-50"
          >
            <XCircle className="w-4 h-4" />
            Deny
          </button>
        </div>
      )}

      {/* Approved/Denied Info */}
      {status === 'approved' && approval.approved_by && (
        <div className="pt-3 border-t border-border text-xs text-foreground-tertiary">
          Approved by {approval.approved_by} at {new Date(approval.approved_at!).toLocaleString()}
        </div>
      )}
      {status === 'denied' && approval.denial_reason && (
        <div className="pt-3 border-t border-border">
          <div className="text-xs text-status-error font-medium mb-1">Denial Reason:</div>
          <div className="text-xs text-foreground-secondary">{approval.denial_reason}</div>
          {(approval.decided_by || approval.approved_by) && (
            <div className="text-xs text-foreground-tertiary mt-1">
              Denied by {approval.decided_by || approval.approved_by} at {new Date(approval.decided_at || approval.denied_at!).toLocaleString()}
            </div>
          )}
        </div>
      )}
    </div>
  );
}

function getRiskConfig(riskLevel: string) {
  const configs: Record<string, { color: string }> = {
    low: { color: 'bg-risk-low/10 text-risk-low border-risk-low/20' },
    medium: { color: 'bg-risk-medium/10 text-risk-medium border-risk-medium/20' },
    high: { color: 'bg-risk-high/10 text-risk-high border-risk-high/20' },
    critical: { color: 'bg-risk-critical/10 text-risk-critical border-risk-critical/20' },
  };
  return configs[riskLevel] || configs.medium;
}

function getTypeConfig(_requestType: string) {
  const icon = <AlertTriangle className="w-5 h-5 text-status-paused" />;
  return { icon };
}

function getStatusColor(status: string): string {
  if (status === 'approved') return 'bg-status-completed/10 text-status-completed border-status-completed/20';
  if (status === 'denied') return 'bg-status-error/10 text-status-error border-status-error/20';
  if (status === 'expired') return 'bg-foreground-muted/10 text-foreground-muted border-foreground-muted/20';
  return 'bg-status-paused/10 text-status-paused border-status-paused/20';
}

function formatRequestType(requestType: string): string {
  return requestType
    .split('_')
    .map((word) => word.charAt(0).toUpperCase() + word.slice(1))
    .join(' ');
}

function formatExpiry(expiresAt: string): string {
  const now = new Date();
  const expiry = new Date(expiresAt);
  const diffMs = expiry.getTime() - now.getTime();
  const diffMins = Math.floor(diffMs / 60000);

  if (diffMins < 0) return 'expired';
  if (diffMins < 60) return `in ${diffMins}m`;
  if (diffMins < 1440) return `in ${Math.floor(diffMins / 60)}h`;
  return `in ${Math.floor(diffMins / 1440)}d`;
}

function compareInput(previous: ApprovalRequest, current: ApprovalRequest): string {
  const before = previous.metadata?.executionInputHash;
  const after = current.metadata?.executionInputHash;
  if (typeof before !== 'string' || !before || typeof after !== 'string' || !after) return 'unknown';
  return before === after ? 'unchanged' : 'changed';
}
