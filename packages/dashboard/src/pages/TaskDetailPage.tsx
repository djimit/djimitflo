import { useEffect, useLayoutEffect, useState, useRef, type ReactElement } from 'react';
import { useParams, useNavigate, Link } from 'react-router-dom';
import { ArrowLeft, Play, XCircle, CheckCircle, Clock, AlertTriangle, FileSearch, Download } from 'lucide-react';
import { useStore } from '../lib/store';
import { api, type RuntimeContract } from '../lib/api';
import { TaskStatus, WebSocketEventType, ExportFormat } from '@djimitflo/shared';
import type { Task, ExecutionEvent, ApprovalRequest, ExecutionEventPayload, ApprovalEventPayload, WebSocketMessage } from '@djimitflo/shared';
import { ExecutionTimeline } from '../components/ExecutionTimeline';
import { ApprovalCard } from '../components/ApprovalCard';
import { useWsSubscribe } from '../components/WebSocketProvider';
import { useDialog } from '../components/ConfirmDialog';
import { fmt, fmtDate } from '../lib/format';

export function TaskDetailPage() {
  const { taskId } = useParams<{ taskId: string }>();
  return taskId ? <ConfirmedTaskDetail key={taskId} taskId={taskId} /> : null;
}

function ConfirmedTaskDetail({ taskId }: { taskId: string }) {
  const dialog = useDialog();
  const navigate = useNavigate();
  const storeTask = useStore((state) => state.tasks.find(item => item.id === taskId));
  const agents = useStore((state) => state.agents);
  const subscribe = useWsSubscribe();
  
  const [task, setTask] = useState<Task | null>(null);
  const [executionEvents, setExecutionEvents] = useState<ExecutionEvent[]>([]);
  const [approvals, setApprovals] = useState<ApprovalRequest[]>([]);
  const [loading, setLoading] = useState(true);
  const [loadErrors, setLoadErrors] = useState<{ task: string | null; events: string | null; approvals: string | null }>({ task: null, events: null, approvals: null });
  const [executing, setExecuting] = useState(false);
  const [cancelling, setCancelling] = useState(false);
  const [actionError, setActionError] = useState<string | null>(null);
  const [exporting, setExporting] = useState<string | null>(null);
  const [showExportMenu, setShowExportMenu] = useState(false);
  const [copied, setCopied] = useState(false);
  const [executor, setExecutor] = useState('');
  const [runtimes, setRuntimes] = useState<Record<string, RuntimeContract>>({});
  const [runtimeError, setRuntimeError] = useState<string | null>(null);
  const exportMenuRef = useRef<HTMLDivElement>(null);
  const recoveryHold = task?.metadata?.execution_recovery_hold === true;

  const actionReady = useRef(false);
  useLayoutEffect(() => {
    actionReady.current = !loading && task?.id === taskId && !loadErrors.task;
    return () => { actionReady.current = false; };
  }, [loading, task?.id, taskId, loadErrors.task]);

  useEffect(() => {
    api.getRuntimeContracts().then(result => setRuntimes(result.runtimes))
      .catch(error => setRuntimeError(error instanceof Error ? error.message : 'Runtime discovery failed'));
  }, []);

  useEffect(() => {
    function handleClickOutside(e: MouseEvent) {
      if (exportMenuRef.current && !exportMenuRef.current.contains(e.target as Node)) {
        setShowExportMenu(false);
      }
    }
    document.addEventListener('mousedown', handleClickOutside);
    return () => document.removeEventListener('mousedown', handleClickOutside);
  }, []);

  useEffect(() => {
    let current = true;
    setLoading(true);
    // A cached task may signal that a refresh is needed. It cannot authorize
    // controls for a navigation whose task read has not succeeded.
    async function loadTaskDetails() {
      const message = (result: PromiseSettledResult<unknown>) => result.status === 'rejected' ? (result.reason instanceof Error ? result.reason.message : String(result.reason)) : null;
      const [taskResult, eventsResult, approvalsResult] = await Promise.allSettled([
        api.getTask(taskId),
        api.getExecutionEvents(taskId),
        api.getApprovals(taskId),
      ]);
      if (!current) return;
      const confirmed = taskResult.status === 'fulfilled' && taskResult.value.id === taskId;
      setTask(confirmed ? taskResult.value : null);
      setExecutionEvents(eventsResult.status === 'fulfilled' ? eventsResult.value.events.filter(event => event.task_id === taskId) : []);
      setApprovals(approvalsResult.status === 'fulfilled' ? approvalsResult.value.approvals.filter(approval => approval.task_id === taskId) : []);
      setLoadErrors({ task: confirmed ? null : message(taskResult) || 'Task identity could not be confirmed', events: message(eventsResult), approvals: message(approvalsResult) });
      setLoading(false);
    }

    void loadTaskDetails();
    return () => { current = false; };
  }, [taskId, storeTask]);

  useEffect(() => {
    if (!taskId) {
      return;
    }

    const unsubExecution = subscribe(WebSocketEventType.EXECUTION_EVENT, (message: WebSocketMessage) => {
      const payload = message.payload as ExecutionEventPayload;
      if (payload.event.task_id !== taskId) {
        return;
      }
      setExecutionEvents((current) => {
        const next = current.filter((event) => event.id !== payload.event.id);
        return [payload.event, ...next];
      });
    });

    const handleApprovalEvent = (message: WebSocketMessage) => {
      const payload = message.payload as ApprovalEventPayload;
      if (payload.approval.task_id !== taskId) {
        return;
      }
      setApprovals((current) => {
        const next = current.filter((approval) => approval.id !== payload.approval.id);
        return [payload.approval as ApprovalRequest, ...next];
      });
    };

    const unsubRequested = subscribe(WebSocketEventType.APPROVAL_REQUESTED, handleApprovalEvent);
    const unsubApproved = subscribe(WebSocketEventType.APPROVAL_GRANTED, handleApprovalEvent);
    const unsubDenied = subscribe(WebSocketEventType.APPROVAL_DENIED, handleApprovalEvent);
    const unsubExpired = subscribe(WebSocketEventType.APPROVAL_EXPIRED, handleApprovalEvent);

    return () => {
      unsubExecution();
      unsubRequested();
      unsubApproved();
      unsubDenied();
      unsubExpired();
    };
  }, [subscribe, taskId]);

  const handleExecute = async () => {
    if (!actionReady.current || recoveryHold) return;
    
    setExecuting(true);
    setActionError(null);
    try {
      const selectedExecutor = executor || String(task?.metadata?.executor || 'opencode');
      const result = await api.executeTask(taskId, selectedExecutor);
      if (result.status === 'awaiting_approval') {
        setTask((prev) => prev ? { ...prev, status: TaskStatus.AWAITING_APPROVAL } : prev);
      } else if (result.status === 'denied') {
        setTask((prev) => prev ? { ...prev, status: TaskStatus.CANCELLED } : prev);
      }
    } catch (error) {
      setActionError(`Could not execute task: ${error instanceof Error ? error.message : String(error)}`);
    } finally {
      setExecuting(false);
    }
  };

  const handleCancel = async () => {
    if (!actionReady.current || recoveryHold) return;
    
    if (!(await dialog.confirm('Cancel this task?', 'The running worker is stopped; this cannot be undone.', 'Cancel task'))) {
      return;
    }
    
    if (!actionReady.current) return;
    setCancelling(true);
    setActionError(null);
    try {
      await api.cancelTask(taskId);
      // Task status will be updated via WebSocket
    } catch (error) {
      setActionError(`Could not cancel task: ${error instanceof Error ? error.message : String(error)}`);
    } finally {
      setCancelling(false);
    }
  };

  if (loading) {
    return (
      <div className="p-8">
        <div className="animate-pulse">
          <div className="h-8 bg-background-secondary rounded w-1/4 mb-4"></div>
          <div className="h-64 bg-background-secondary rounded"></div>
        </div>
      </div>
    );
  }

  if (!task) {
    return (
      <div className="p-8">
        <div className="bg-background-secondary border border-border rounded-lg p-12 text-center">
          <XCircle className="w-16 h-16 text-status-error mx-auto mb-4" />
          {loadErrors.task && loadErrors.task !== 'Not found' ? (
            <div role="alert">
              <h2 className="text-2xl font-bold text-foreground mb-2">Could not load task</h2>
              <p className="text-foreground-secondary mb-6">{loadErrors.task} — the task may still exist; reload to retry.</p>
            </div>
          ) : (
            <>
              <h2 className="text-2xl font-bold text-foreground mb-2">Task Not Found</h2>
              <p className="text-foreground-secondary mb-6">
                The task you're looking for doesn't exist or has been deleted.
              </p>
            </>
          )}
          <button
            onClick={() => navigate('/tasks')}
            className="px-4 py-2 bg-accent text-white rounded-lg hover:bg-accent/90 transition-colors"
          >
            Back to Tasks
          </button>
        </div>
      </div>
    );
  }

  const agent = agents.find((a) => a.id === task.agent_id);
  const failure = task.status === 'failed' ? taskFailure(task) : null;
  const statusConfig = getStatusConfig(task.status);
  const priorityConfig = getPriorityConfig(task.priority);
  const riskConfig = getRiskConfig(task.risk_level);

  return (
    <div className="p-4 sm:p-8 space-y-6">
      {dialog.element}
      {/* Header */}
      <div className="flex items-center gap-4">
        <Link
          to="/tasks"
          className="p-2 hover:bg-background-elevated rounded-lg transition-colors"
        >
          <ArrowLeft className="w-5 h-5 text-foreground-secondary" />
        </Link>
        <div className="flex-1 min-w-0 break-words">
          <h1 className="text-3xl font-bold text-foreground">{task.title}</h1>
          <p className="text-foreground-secondary mt-1 flex flex-wrap items-center gap-2">Task ID: <code data-testid="task-id" className="select-all break-all text-sm">{task.id}</code>
            <button type="button" onClick={() => void navigator.clipboard?.writeText(task.id).then(() => setCopied(true), () => setCopied(false))} className="text-xs px-2 py-0.5 border border-border rounded hover:bg-background-elevated">{copied ? 'Copied' : 'Copy'}</button>
          </p>
          {typeof task.metadata?.model === 'string' && <p className="text-sm text-foreground-secondary mt-1">Model: {task.metadata.model}{typeof task.metadata.reasoningEffort === 'string' ? ` · Reasoning: ${task.metadata.reasoningEffort}` : ''}</p>}
        </div>
      </div>

      {failure && (
        <div role="alert" data-testid="task-failure" className="rounded-lg border border-status-error/30 bg-status-error/10 p-4 text-status-error">
          <p className="font-semibold">Task failed</p>
          <p className="mt-1 text-sm break-words">{failure.message ?? 'The executor recorded no failure reason.'}</p>
          <p className="mt-1 text-xs">
            Tokens: {failure.tokens === null ? 'not reported' : fmt(failure.tokens)}
            {task.execution_time_ms ? ` · Ran ${formatDuration(task.execution_time_ms)}` : ''}
            {task.failed_at ? ` · Failed at ${fmtDate(task.failed_at)}` : ''}
          </p>
        </div>
      )}

      {recoveryHold && (
        <div role="alert" className="rounded-lg border border-status-paused/30 bg-status-paused/10 p-4 text-status-paused">
          <p className="font-semibold">Execution recovery hold</p>
          <p className="mt-1 text-sm">The task is paused after interrupted execution. The provider outcome is unknown and the provider may still be running. Execute and Cancel are blocked until the execution is reconciled; no automatic replay or hold-clearing action is available here. Review and export remain available.</p>
        </div>
      )}

      {/* Status Bar */}
      <div className="bg-background-secondary border border-border rounded-lg p-6">
        <div className="flex flex-wrap items-center justify-between gap-4">
          <div className="flex flex-wrap items-center gap-4">
            <div className="flex items-center gap-2">
              {statusConfig.icon}
              <span className={`px-3 py-1 rounded-full text-sm font-medium border ${statusConfig.color}`}>
                {task.status.replace('_', ' ')}
              </span>
            </div>
            <div className={`px-3 py-1 rounded-full text-sm font-medium border ${priorityConfig.color}`}>
              {task.priority} priority
            </div>
            <div className={`px-3 py-1 rounded-full text-sm font-medium border ${riskConfig.color}`}>
              {task.risk_level} risk
            </div>
          </div>

          {/* Action Buttons */}
          <div className="flex flex-wrap items-center gap-2">
            {(task.status === 'pending' || task.status === 'paused' || task.status === 'queued') && (
              <label className="text-sm text-foreground-secondary">Runtime
                <select aria-label="Execution runtime" value={executor || String(task.metadata?.executor || 'opencode')} onChange={event => setExecutor(event.target.value)} className="ml-2 rounded border border-border bg-background p-2">
                  {Object.entries(runtimes).filter(([name]) => name !== 'manual').map(([name, contract]) => <option key={name} value={name} disabled={!contract.available}>{name}{contract.available ? '' : ' (unavailable)'}</option>)}
                </select>
              </label>
            )}
            {runtimeError && <span role="alert" className="text-sm text-status-error">{runtimeError}</span>}
            {actionError && <span role="alert" className="text-sm text-status-error">{actionError}</span>}
            {task.status === 'awaiting_approval' && (
              <span className="flex items-center gap-2 px-4 py-2 bg-status-paused/10 text-status-paused border border-status-paused/20 rounded-lg">
                <AlertTriangle className="w-4 h-4" />
                Awaiting Approval
              </span>
            )}
            {(task.status === 'pending' || task.status === 'paused' || task.status === 'queued') && (
              <button 
                onClick={handleExecute}
                disabled={recoveryHold || executing || !runtimes[executor || String(task.metadata?.executor || 'opencode')]?.available}
                className="flex items-center gap-2 px-4 py-2 bg-status-running/10 text-status-running border border-status-running/20 rounded-lg hover:bg-status-running/20 transition-colors disabled:opacity-50 disabled:cursor-not-allowed"
              >
                <Play className="w-4 h-4" />
                {executing ? 'Starting...' : 'Execute'}
              </button>
            )}
            {(task.status === 'running' || task.status === 'queued') && (
              <button 
                onClick={handleCancel}
                disabled={recoveryHold || cancelling}
                className="flex items-center gap-2 px-4 py-2 bg-status-error/10 text-status-error border border-status-error/20 rounded-lg hover:bg-status-error/20 transition-colors disabled:opacity-50 disabled:cursor-not-allowed"
              >
                <XCircle className="w-4 h-4" />
                {cancelling ? 'Cancelling...' : 'Cancel'}
              </button>
            )}
            <Link
              to={`/tasks/${taskId}/review`}
              className="flex items-center gap-2 px-4 py-2 bg-background-elevated text-foreground-secondary border border-border rounded-lg hover:bg-accent/10 hover:text-accent hover:border-accent/20 transition-colors"
            >
              <FileSearch className="w-4 h-4" />
              Review
            </Link>
            <div className="relative" ref={exportMenuRef}>
              <button
                onClick={() => setShowExportMenu(!showExportMenu)}
                disabled={!!exporting}
                className="flex items-center gap-2 px-4 py-2 bg-background-elevated text-foreground-secondary border border-border rounded-lg hover:bg-accent/10 hover:text-accent hover:border-accent/20 transition-colors disabled:opacity-50"
              >
                <Download className="w-4 h-4" />
                {exporting ? `Exporting...` : 'Export'}
              </button>
              {showExportMenu && (
                <div className="absolute right-0 mt-1 bg-background-elevated border border-border rounded-lg shadow-lg z-10 py-1 min-w-[140px]">
                  {[
                    { format: ExportFormat.JSON, label: 'JSON' },
                    { format: ExportFormat.CSV, label: 'CSV' },
                    { format: ExportFormat.MARKDOWN, label: 'Markdown' },
                  ].map(({ format, label }) => (
                    <button
                      key={format}
                      onClick={() => {
                        if (!actionReady.current) return;
                        setShowExportMenu(false);
                        setExporting(label);
                        api.exportTask(taskId, format).finally(() => setExporting(null));
                      }}
                      disabled={!!exporting}
                      className="w-full text-left px-4 py-2 text-sm hover:bg-background-secondary disabled:opacity-50"
                    >
                      {label}
                    </button>
                  ))}
                </div>
              )}
            </div>
          </div>
        </div>
      </div>

      {/* Main Content Grid */}
      <div className="grid grid-cols-1 lg:grid-cols-3 gap-6">
        {/* Left Column: Details */}
        <div className="lg:col-span-1 space-y-6">
          {/* Task Info */}
          <div className="bg-background-secondary border border-border rounded-lg p-6">
            <h2 className="text-lg font-semibold text-foreground mb-4">Details</h2>
            <div className="space-y-4">
              <div>
                <div className="text-sm text-foreground-tertiary mb-1">Description</div>
                <div className="text-sm text-foreground">{task.description}</div>
              </div>
              <div>
                <div className="text-sm text-foreground-tertiary mb-1">Agent</div>
                <div className="text-sm text-foreground font-medium">
                  {agent?.name || 'Unassigned'}
                </div>
              </div>
              <div>
                <div className="text-sm text-foreground-tertiary mb-1">Execution Mode</div>
                <div className="text-sm text-foreground capitalize">
                  {task.execution_mode.replace('_', ' ')}
                </div>
              </div>
              {/* UX-005: task → loop run → its review bundle, gates and evidence (existing /goals-loops?run= deep link) */}
              {typeof task.metadata?.loop_run_id === 'string' && task.metadata.loop_run_id && (
                <div>
                  <div className="text-sm text-foreground-tertiary mb-1">Loop run</div>
                  <Link to={`/goals-loops?run=${encodeURIComponent(task.metadata.loop_run_id)}`} className="text-sm text-accent underline">
                    <code>{task.metadata.loop_run_id}</code> · review bundle, gates and evidence
                  </Link>
                </div>
              )}
              {task.started_at && (
                <div>
                  <div className="text-sm text-foreground-tertiary mb-1">Started At</div>
                  <div className="text-sm text-foreground">
                    {new Date(task.started_at).toLocaleString()}
                  </div>
                </div>
              )}
              {task.completed_at && (
                <div>
                  <div className="text-sm text-foreground-tertiary mb-1">Completed At</div>
                  <div className="text-sm text-foreground">
                    {new Date(task.completed_at).toLocaleString()}
                  </div>
                </div>
              )}
              {task.execution_time_ms && (
                <div>
                  <div className="text-sm text-foreground-tertiary mb-1">Execution Time</div>
                  <div className="text-sm text-foreground">
                    {formatDuration(task.execution_time_ms)}
                  </div>
                </div>
              )}
              {task.token_usage && (
                <div>
                  <div className="text-sm text-foreground-tertiary mb-1">Token Usage</div>
                  <div className="text-sm text-foreground">
                    {task.token_usage.toLocaleString()} tokens
                  </div>
                </div>
              )}
            </div>
          </div>

          {/* Tags */}
          {task.tags.length > 0 && (
            <div className="bg-background-secondary border border-border rounded-lg p-6">
              <h2 className="text-lg font-semibold text-foreground mb-4">Tags</h2>
              <div className="flex flex-wrap gap-2">
                {task.tags.map((tag) => (
                  <span
                    key={tag}
                    className="px-3 py-1 bg-background-elevated text-foreground-secondary text-sm rounded-full border border-border"
                  >
                    {tag}
                  </span>
                ))}
              </div>
            </div>
          )}
        </div>

        {/* Right Column: Timeline & Approvals */}
        <div className="lg:col-span-2 space-y-6">
          {loadErrors.approvals && <p role="alert" className="text-sm text-status-error">Approvals could not be loaded: {loadErrors.approvals}. Pending approvals are unknown.</p>}
          {/* Approvals */}
          {approvals.length > 0 && (
            <div className="bg-background-secondary border border-border rounded-lg p-6">
              <h2 className="text-lg font-semibold text-foreground mb-4 flex items-center gap-2">
                <AlertTriangle className="w-5 h-5 text-status-paused" />
                Approvals
              </h2>
              <div className="space-y-3">
                {approvals.map((approval) => (
                  <ApprovalCard
                    key={approval.id}
                    approval={approval}
                    onUpdated={(updated) => {
                      setApprovals((current) => current.map((item) => (item.id === updated.id ? updated : item)));
                    }}
                  />
                ))}
              </div>
            </div>
          )}

          {/* Execution Timeline */}
          <div className="bg-background-secondary border border-border rounded-lg p-6">
            <h2 className="text-lg font-semibold text-foreground mb-4">Execution Timeline</h2>
            {/* the history read failure stays visible even after live events arrive: those are only events since page load */}
            {loadErrors.events && <p role="alert" className="mb-4 text-sm text-status-error">Execution events could not be loaded: {loadErrors.events}. Earlier history is unknown{executionEvents.length ? '; only live events received since this page opened are shown' : ', not empty'}.</p>}
            {(!loadErrors.events || executionEvents.length > 0) && <ExecutionTimeline events={executionEvents} />}
          </div>
        </div>
      </div>
    </div>
  );
}

/** Truth audit 2026-11-12: the executor's failure reason lives in metadata.executionResult; tokens there when the column is empty. */
function taskFailure(task: Task): { message: string | null; tokens: number | null } {
  const result = task.metadata?.executionResult;
  const record = result && typeof result === 'object' && !Array.isArray(result) ? result as Record<string, unknown> : {};
  const metrics = record.metrics && typeof record.metrics === 'object' ? record.metrics as Record<string, unknown> : {};
  const message = typeof record.message === 'string' && record.message ? record.message
    : typeof record.error === 'string' && record.error ? record.error.split('\n')[0] : null;
  const tokens = typeof task.token_usage === 'number' ? task.token_usage
    : typeof metrics.tokenUsage === 'number' ? metrics.tokenUsage : null;
  return { message, tokens };
}

function getStatusConfig(status: string) {
  const configs: Record<string, { icon: ReactElement; color: string }> = {
    pending: {
      icon: <Clock className="w-5 h-5 text-status-idle" />,
      color: 'bg-status-idle/10 text-status-idle border-status-idle/20',
    },
    running: {
      icon: <Play className="w-5 h-5 text-status-running" />,
      color: 'bg-status-running/10 text-status-running border-status-running/20',
    },
    completed: {
      icon: <CheckCircle className="w-5 h-5 text-status-completed" />,
      color: 'bg-status-completed/10 text-status-completed border-status-completed/20',
    },
    failed: {
      icon: <XCircle className="w-5 h-5 text-status-error" />,
      color: 'bg-status-error/10 text-status-error border-status-error/20',
    },
    awaiting_approval: {
      icon: <AlertTriangle className="w-5 h-5 text-status-paused" />,
      color: 'bg-status-paused/10 text-status-paused border-status-paused/20',
    },
    cancelled: {
      icon: <XCircle className="w-5 h-5 text-foreground-muted" />,
      color: 'bg-background-elevated text-foreground-muted border-border',
    },
    denied: {
      icon: <XCircle className="w-5 h-5 text-status-error" />,
      color: 'bg-status-error/10 text-status-error border-status-error/20',
    },
  };
  return configs[status] || configs.pending;
}

function getPriorityConfig(priority: string) {
  const configs: Record<string, { color: string }> = {
    low: { color: 'bg-risk-low/10 text-risk-low border-risk-low/20' },
    medium: { color: 'bg-risk-medium/10 text-risk-medium border-risk-medium/20' },
    high: { color: 'bg-risk-high/10 text-risk-high border-risk-high/20' },
    critical: { color: 'bg-risk-critical/10 text-risk-critical border-risk-critical/20' },
  };
  return configs[priority] || configs.medium;
}

function getRiskConfig(riskLevel: string) {
  const configs: Record<string, { color: string }> = {
    low: { color: 'bg-risk-low/10 text-risk-low border-risk-low/20' },
    medium: { color: 'bg-risk-medium/10 text-risk-medium border-risk-medium/20' },
    high: { color: 'bg-risk-high/10 text-risk-high border-risk-high/20' },
    critical: { color: 'bg-risk-critical/10 text-risk-critical border-risk-critical/20' },
  };
  return configs[riskLevel] || configs.low;
}

function formatDuration(ms: number): string {
  const seconds = Math.floor(ms / 1000);
  const minutes = Math.floor(seconds / 60);
  const hours = Math.floor(minutes / 60);

  if (hours > 0) {
    return `${hours}h ${minutes % 60}m`;
  }
  if (minutes > 0) {
    return `${minutes}m ${seconds % 60}s`;
  }
  return `${seconds}s`;
}
