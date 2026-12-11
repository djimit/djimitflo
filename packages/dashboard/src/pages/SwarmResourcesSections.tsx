import { useEffect, useMemo, useState } from 'react';
import { AlertTriangle, Bot, BrainCircuit, CheckCircle2, Database, Network, Play, RefreshCw, ServerCog, ShieldCheck, Workflow } from 'lucide-react';
import { Link } from 'react-router-dom';
import { api, type AgentAssuranceSummary, type MemoryCandidateRecord, type RsiSafetyStatus, type SchedulerTickResult, type SpecialistPanelRecord, type SpecialistProfile, type SwarmRealityStatus, type WorkItemRecord } from '../lib/api';
import { useAuthStore } from '../lib/auth-store';

type ReviewDraft = {
  specialist_id: string;
  stance: 'support' | 'oppose' | 'uncertain' | 'needs_evidence';
  confidence: number;
  finding: string;
  recommendation: string;
  evidence_ref: string;
  limitations: string;
};

/**
 * Nav cut (UX-30): the backlog and memory-candidate triage of the former /swarm-resources page, now a section of /decisions.
 * Its mutation gate, assurance harness, control-plane snapshot and specialist panels are SwarmGovernanceSection (/governance?tab=swarm).
 */
export function BacklogTriageSection() {
  const canApprove = useAuthStore((state) => state.hasPermission('approve:task'));
  const [workItems, setWorkItems] = useState<WorkItemRecord[]>([]);
  const [memoryCandidates, setMemoryCandidates] = useState<MemoryCandidateRecord[]>([]);
  const [tickResult, setTickResult] = useState<SchedulerTickResult | null>(null);
  const [loading, setLoading] = useState(true);
  const [actionId, setActionId] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    void refresh();
  }, []);

  async function refresh() {
    setLoading(true);
    setError(null);
    try {
      const [backlog, memory] = await Promise.all([api.getWorkItems({ limit: 50 }), api.getMemoryCandidates(25)]);
      setWorkItems(backlog.work_items);
      setMemoryCandidates(memory.candidates);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to load backlog and memory candidates');
    } finally {
      setLoading(false);
    }
  }

  async function runAction(label: string, action: () => Promise<unknown>) {
    setActionId(label);
    setError(null);
    try {
      await action();
      await refresh();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Action failed');
    } finally {
      setActionId(null);
    }
  }

  async function runScheduler() {
    const result = await api.runSchedulerTick({ max_items: 10, plan_triaged: true });
    setTickResult(result);
  }

  return (
    <section id="backlog-triage" aria-labelledby="backlog-triage-heading" className="space-y-4">
      <div className="flex items-start justify-between gap-4">
        <div>
          <h2 id="backlog-triage-heading" className="text-lg font-semibold mb-1">Backlog and memory triage</h2>
          <p className="text-xs text-foreground-tertiary">Backlog work items to triage, turn into a goal or discard, and memory candidates (every status) for promotion to OKF.</p>
        </div>
        <div className="flex gap-2">
          <button
            onClick={() => void runAction('scheduler', runScheduler)}
            disabled={actionId !== null}
            className="inline-flex items-center gap-2 px-3 py-2 rounded-lg border border-accent/30 text-sm text-accent hover:bg-accent/10 disabled:opacity-50"
          >
            <Play className="h-4 w-4" />
            Scheduler Tick
          </button>
          <button
            onClick={() => void refresh()}
            disabled={loading || actionId !== null}
            className="p-2 hover:bg-background-elevated rounded-lg transition-colors disabled:opacity-50"
            title="Refresh"
          >
            <RefreshCw className={`w-5 h-5 text-foreground-secondary ${loading ? 'animate-spin' : ''}`} />
          </button>
        </div>
      </div>

      {error && (
        <div className="flex items-center gap-2 rounded-lg border border-status-error/20 bg-status-error/10 p-3 text-sm text-status-error">
          <AlertTriangle className="h-4 w-4 shrink-0" />
          {error}
        </div>
      )}

      {tickResult && (
        <div className="rounded border border-accent/20 bg-accent/5 p-3 text-sm text-foreground-secondary">
          Scheduler inspected {tickResult.inspected_loop_runs} loop run(s), created {tickResult.created_work_items.length} backlog candidate(s), planned {tickResult.planned_work_items.length} work item(s), prepared {tickResult.prepared_work_items.length} work item(s), skipped {tickResult.skipped_existing} duplicate(s), and created {tickResult.leases_created} lease(s).
        </div>
      )}

      <section className="bg-background-secondary border border-border rounded-lg p-5">
        <div className="flex items-center justify-between gap-4 mb-4">
          <h3 className="text-base font-semibold text-foreground">Backlog Work Items</h3>
          <div className="flex items-center gap-2 text-xs text-foreground-tertiary">
            <Database className="h-4 w-4" />
            Djimitflo DB canonical
          </div>
        </div>
        <div className="space-y-3">
          {workItems.filter((item) => !['discarded', 'done'].includes(item.status)).length ? workItems.filter((item) => !['discarded', 'done'].includes(item.status)).map((item) => (
            <WorkItemRow
              key={item.id}
              item={item}
              busy={actionId !== null}
              onTriage={() => void runAction(`triage-${item.id}`, () => api.updateWorkItem(item.id, { status: 'triaged' }))}
              onGoal={() => void runAction(`goal-${item.id}`, () => api.convertWorkItemToGoal(item.id))}
              onDiscard={() => void runAction(`discard-${item.id}`, () => api.updateWorkItem(item.id, { status: 'discarded' }))}
            />
          )) : (
            <p className="text-sm text-foreground-secondary">No actionable work items (discarded and done items are hidden).</p>
          )}
        </div>
      </section>

      <section className="bg-background-secondary border border-border rounded-lg p-5">
        <div className="flex items-center justify-between gap-4 mb-4">
          <h3 className="text-base font-semibold text-foreground">Memory Candidates</h3>
          <div className="text-xs text-foreground-tertiary">Candidate-only until reviewed or explicitly approved</div>
        </div>
        <div className="grid grid-cols-1 xl:grid-cols-2 gap-3">
          {memoryCandidates.length ? memoryCandidates.map((candidate) => (
            <div key={candidate.id} className="rounded border border-border bg-background p-4">
              <div className="flex items-start justify-between gap-3">
                <div className="min-w-0">
                  <div className="text-sm font-semibold text-foreground">{candidate.title}</div>
                  <div className="mt-1 text-xs text-foreground-secondary line-clamp-2">{candidate.content}</div>
                </div>
                <StatusBadge status={candidate.status} />
              </div>
              <div className="mt-3 flex flex-wrap gap-2 text-xs text-foreground-tertiary">
                <span>{candidate.memory_type}</span>
                <span>{candidate.promotion_status}</span>
                <span>{candidate.sensitivity}</span>
                {candidate.human_required && <span>human required</span>}
              </div>
              {candidate.promotion_status === 'proposed' && canApprove && (
                <div className="mt-3">
                  <button
                    onClick={() => void runAction(`promote-memory-${candidate.id}`, () => api.promoteMemoryCandidate(candidate.id))}
                    disabled={actionId !== null}
                    className="px-2 py-1 rounded border border-status-completed/20 text-xs text-status-completed hover:bg-status-completed/10 disabled:opacity-50"
                  >
                    Promote to OKF
                  </button>
                </div>
              )}
            </div>
          )) : (
            <p className="text-sm text-foreground-secondary">No memory candidates yet.</p>
          )}
        </div>
      </section>
    </section>
  );
}

/** Nav cut (UX-30): the mutation gate, swarm reality check, assurance harness and specialist panels of the former /swarm-resources page. */
export function SwarmGovernanceSection() {
  const canManageRsiSafety = useAuthStore((state) => state.hasPermission('manage:config'));
  const [status, setStatus] = useState<SwarmRealityStatus | null>(null);
  const [rsiSafety, setRsiSafety] = useState<RsiSafetyStatus | null>(null);
  const [specialists, setSpecialists] = useState<SpecialistProfile[]>([]);
  const [specialistPanels, setSpecialistPanels] = useState<SpecialistPanelRecord[]>([]);
  const [assuranceSummary, setAssuranceSummary] = useState<AgentAssuranceSummary | null>(null);
  const [reviewDrafts, setReviewDrafts] = useState<Record<string, ReviewDraft>>({});
  const [loading, setLoading] = useState(true);
  const [actionId, setActionId] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    void refresh();
  }, []);

  async function refresh() {
    setLoading(true);
    setError(null);
    try {
      const [swarmStatus, safety, catalog, panels, assurance] = await Promise.all([
        api.getSwarmStatus(),
        api.getRsiSafetyStatus(),
        api.getSpecialistCatalog(),
        api.getSpecialistPanels(25),
        api.getAssuranceSummary(),
      ]);
      setStatus(swarmStatus);
      setRsiSafety(safety);
      setSpecialists(catalog.specialists);
      setSpecialistPanels(panels.panels);
      setAssuranceSummary(assurance);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to load swarm resources');
    } finally {
      setLoading(false);
    }
  }

  async function runAction(label: string, action: () => Promise<unknown>) {
    setActionId(label);
    setError(null);
    try {
      await action();
      await refresh();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Action failed');
    } finally {
      setActionId(null);
    }
  }

  async function runMemoryEval() {
    await api.runAssuranceEval({
      suite_name: 'memory-quality',
      target_type: 'memory',
      target_ref: 'dashboard',
    });
  }

  function draftFor(panel: SpecialistPanelRecord): ReviewDraft {
    const existing = reviewDrafts[panel.id];
    if (existing) return existing;
    const reviewed = new Set((panel.reviews || []).map((review) => review.specialist_id));
    const nextSpecialist = panel.panel.find((specialist) => !reviewed.has(specialist.id)) || panel.panel[0];
    return {
      specialist_id: nextSpecialist?.id || '',
      stance: 'needs_evidence',
      confidence: 0.7,
      finding: '',
      recommendation: '',
      evidence_ref: '',
      limitations: '',
    };
  }

  function updateDraft(panelId: string, patch: Partial<ReviewDraft>) {
    const panel = specialistPanels.find((candidate) => candidate.id === panelId);
    if (!panel) return;
    setReviewDrafts((current) => ({
      ...current,
      [panelId]: { ...draftFor(panel), ...patch },
    }));
  }

  async function submitReview(panel: SpecialistPanelRecord) {
    const draft = draftFor(panel);
    await api.submitSpecialistReview(panel.id, {
      specialist_id: draft.specialist_id,
      stance: draft.stance,
      confidence: draft.confidence,
      findings: draft.finding ? [draft.finding] : [],
      recommendations: draft.recommendation ? [draft.recommendation] : [],
      evidence_refs: draft.evidence_ref ? [draft.evidence_ref] : [],
      limitations: draft.limitations || undefined,
    });
    setReviewDrafts((current) => {
      const next = { ...current };
      delete next[panel.id];
      return next;
    });
  }

  const availableMemory = useMemo(() => {
    if (!status) return '0 GiB';
    return `${(status.resource_snapshot.free_memory_bytes / 1024 / 1024 / 1024).toFixed(1)} GiB`;
  }, [status]);

  return (
    <div className="p-8 space-y-6">
      <div className="flex items-start justify-between gap-4">
        <div>
          <h2 className="text-xl font-bold text-foreground">Swarm safety and panels</h2>
          <p className="text-foreground-secondary mt-2">Self-improvement mutation gate, swarm reality checks, the agent assurance harness and specialist review panels.</p>
        </div>
        <div className="flex gap-2">
          <button
            onClick={() => void refresh()}
            disabled={loading || actionId !== null}
            className="p-2 hover:bg-background-elevated rounded-lg transition-colors disabled:opacity-50"
            title="Refresh"
          >
            <RefreshCw className={`w-5 h-5 text-foreground-secondary ${loading ? 'animate-spin' : ''}`} />
          </button>
        </div>
      </div>

      {error && (
        <div className="flex items-center gap-2 rounded-lg border border-status-error/20 bg-status-error/10 p-3 text-sm text-status-error">
          <AlertTriangle className="h-4 w-4 shrink-0" />
          {error}
        </div>
      )}

      <section className="bg-background-secondary border border-border rounded-lg p-5 space-y-3" aria-labelledby="rsi-safety-heading">
        <div className="flex items-start justify-between gap-4">
          <div>
            <h3 id="rsi-safety-heading" className="text-lg font-semibold text-foreground">Self-improvement mutation gate</h3>
            <p className="mt-1 text-sm text-foreground-secondary">Controls whether the governed <code>/swarms/fix</code> workflow may create improvement work. This is not a platform-wide kill switch.</p>
          </div>
          {rsiSafety && (
            <span role="status" className={`shrink-0 rounded px-2 py-1 text-sm ${rsiSafety.enabled ? 'bg-status-success/10 text-status-success' : 'bg-status-error/10 text-status-error'}`}>
              Self-improvement mutations {rsiSafety.enabled ? 'allowed' : 'blocked'}
            </span>
          )}
        </div>
        {rsiSafety ? (
          <div className="flex flex-wrap items-center justify-between gap-3 text-sm">
            <span className="text-foreground-secondary">Daily mutations: {rsiSafety.mutationsToday}/{rsiSafety.mutationsLimit}</span>
            {canManageRsiSafety ? (
              <button
                onClick={() => void runAction('rsi-safety', () => api.setRsiSafetyEnabled(!rsiSafety.enabled))}
                disabled={loading || actionId !== null}
                className="inline-flex items-center gap-2 rounded-lg border border-accent/30 px-3 py-2 text-accent hover:bg-accent/10 disabled:opacity-50"
              >
                <ShieldCheck className="h-4 w-4" />
                {rsiSafety.enabled ? 'Disable self-improvement mutations' : 'Enable self-improvement mutations'}
              </button>
            ) : (
              <span className="text-foreground-tertiary">Changing this requires write:swarm_action.</span>
            )}
          </div>
        ) : (
          <p className="text-sm text-foreground-secondary">{loading ? 'Loading mutation gate…' : 'Mutation gate status unavailable.'}</p>
        )}
      </section>

      <div className="grid grid-cols-1 md:grid-cols-2 xl:grid-cols-4 gap-4">
        <Metric icon={<Bot className="h-5 w-5" />} label="Registry Agents" value={status?.registry_agent_count ?? 0} />
        <Metric icon={<CheckCircle2 className="h-5 w-5" />} label="Live Agents" value={status?.live_agent_count ?? 0} />
        <Metric icon={<Workflow className="h-5 w-5" />} label="Worker Leases" value={status?.worker_lease_count ?? 0} />
        <Metric icon={<ServerCog className="h-5 w-5" />} label="Active Execution" value={status?.active_execution_count ?? 0} />
      </div>

      <p className="text-sm text-foreground-secondary">
        Worker pools and concurrency: <Link to="/fleet?tab=workers" className="underline">Fleet · Worker pool</Link> · hosts, diagnostics and admin commands:{' '}
        <Link to="/fleet" className="underline">Fleet · Hosts</Link> · backlog and memory triage: <Link to="/decisions#backlog-triage" className="underline">Decisions</Link> · loop health: <Link to="/" className="underline">Cockpit</Link>.
      </p>

      <section className="bg-background-secondary border border-border rounded-lg p-5 space-y-4">
        <div className="flex items-center justify-between gap-4">
          <div>
            <h3 className="text-lg font-semibold text-foreground">Agent Assurance Harness</h3>
            <p className="mt-1 text-sm text-foreground-secondary">Causal traces, replay checkpoints, deterministic evals, scoped capabilities and governed reflection candidates.</p>
          </div>
          <button
            onClick={() => void runAction('memory-eval', runMemoryEval)}
            disabled={actionId !== null}
            className="inline-flex items-center gap-2 px-3 py-2 rounded-lg border border-accent/30 text-sm text-accent hover:bg-accent/10 disabled:opacity-50"
          >
            <ShieldCheck className="h-4 w-4" />
            Run Memory Eval
          </button>
        </div>
        <div className="grid grid-cols-2 md:grid-cols-4 xl:grid-cols-7 gap-3">
          <SmallStat label="Traces" value={assuranceSummary?.trace_count ?? 0} />
          <SmallStat label="Spans" value={assuranceSummary?.trace_span_count ?? 0} />
          <SmallStat label="Checkpoints" value={assuranceSummary?.checkpoint_count ?? 0} />
          <SmallStat label="Eval Runs" value={assuranceSummary?.eval_run_count ?? 0} />
          <SmallStat label="Active Caps" value={assuranceSummary?.active_capability_count ?? 0} />
          <SmallStat label="Pending Caps" value={assuranceSummary?.pending_capability_count ?? 0} />
          <SmallStat label="Reflections" value={assuranceSummary?.reflection_review_required_count ?? 0} />
        </div>
        <div className="grid grid-cols-1 xl:grid-cols-[0.7fr_1.3fr] gap-3">
          <div className="rounded border border-border bg-background p-3 text-sm text-foreground-secondary">
            Eval guardrails: {assuranceSummary?.guardrails.external_writes_from_evals ?? 0} external writes; replay lease copy is {assuranceSummary?.guardrails.replay_copies_worker_leases ? 'enabled' : 'blocked'}.
          </div>
          <div className="space-y-2">
            {assuranceSummary?.latest_evals?.length ? assuranceSummary.latest_evals.map((evalRun) => (
              <div key={evalRun.id} className="rounded border border-border bg-background p-3">
                <div className="flex items-center justify-between gap-3">
                  <div className="text-sm font-medium text-foreground">{evalRun.suite_name}</div>
                  <StatusBadge status={evalRun.status} />
                </div>
                <div className="mt-1 text-xs text-foreground-tertiary">{evalRun.target_type} · score {(evalRun.score * 100).toFixed(0)}% · {evalRun.created_at}</div>
              </div>
            )) : (
              <p className="text-sm text-foreground-secondary">No assurance evals recorded yet.</p>
            )}
          </div>
        </div>
      </section>

      {status?.reality_check.agent_count_is_registry_only && (
        <div className="rounded-lg border border-status-paused/20 bg-status-paused/10 p-4 text-sm text-status-paused">
          Registry agent count is not equal to live agents. Treat registry rows as inventory, not proof of active swarm execution.
        </div>
      )}

      <section className="bg-background-secondary border border-border rounded-lg p-5 space-y-4">
        <h3 className="text-lg font-semibold text-foreground">Control plane (VPS container)</h3>
        <p className="text-xs text-foreground-tertiary">CPU and memory of the container this server runs in — not the workstation (see Fleet hosts).</p>
        <div className="grid grid-cols-2 gap-3">
          <SmallStat label="CPU Threads" value={status?.resource_snapshot.cpu_threads ?? 0} />
          <SmallStat label="Free Memory" value={availableMemory} />
          <SmallStat label="Open Work Items" value={status?.task_count.open_work_items ?? 0} />
          <SmallStat label="Open Loops" value={status?.task_count.open_loop_runs ?? 0} />
        </div>
        <div>
          <div className="mb-2 flex items-center gap-2 text-sm font-medium text-foreground">
            <Network className="h-4 w-4 text-accent" />
            Stale Agents
          </div>
          <div className="space-y-2">
            {status?.stale_agents?.length ? status.stale_agents.map((agent) => (
              <div key={agent.id} className="rounded border border-border bg-background p-3 text-sm">
                <div className="font-medium text-foreground">{agent.name}</div>
                <div className="text-xs text-foreground-tertiary">{agent.status} · {agent.last_active_at || 'no heartbeat'}</div>
              </div>
            )) : (
              <p className="text-sm text-foreground-secondary">No stale active/idle agents.</p>
            )}
          </div>
        </div>
      </section>


      <section className="bg-background-secondary border border-border rounded-lg p-5 space-y-4">
        <div className="flex items-center justify-between gap-4">
          <div>
            <h3 className="text-lg font-semibold text-foreground">Specialist Swarm Panels</h3>
            <p className="mt-1 text-sm text-foreground-secondary">Independent expert reviews with preserved dissent; panels project to backlog before workers are leased.</p>
          </div>
          <div className="flex items-center gap-2 text-xs text-foreground-tertiary">
            <BrainCircuit className="h-4 w-4" />
            {specialists.length} specialist profiles
          </div>
        </div>

        <div className="grid grid-cols-1 2xl:grid-cols-2 gap-3">
          {specialistPanels.length ? specialistPanels.map((panel) => (
            <SpecialistPanelCard
              key={panel.id}
              panel={panel}
              draft={draftFor(panel)}
              busy={actionId !== null}
              onDraft={(patch) => updateDraft(panel.id, patch)}
              onSubmitReview={() => void runAction(`review-panel-${panel.id}`, () => submitReview(panel))}
              onBacklog={() => void runAction(`backlog-panel-${panel.id}`, () => api.projectSpecialistPanelToBacklog(panel.id))}
            />
          )) : (
            <p className="text-sm text-foreground-secondary">No specialist panels yet.</p>
          )}
        </div>
      </section>
    </div>
  );
}

function Metric({ icon, label, value }: { icon: React.ReactNode; label: string; value: number }) {
  return (
    <div className="rounded-lg border border-border bg-background-secondary p-4">
      <div className="flex items-center gap-2 text-sm text-foreground-secondary">{icon}<span>{label}</span></div>
      <div className="mt-2 text-2xl font-bold text-foreground">{value}</div>
    </div>
  );
}

function SmallStat({ label, value }: { label: string; value: string | number }) {
  return (
    <div className="rounded border border-border bg-background p-3">
      <div className="text-xs text-foreground-tertiary">{label}</div>
      <div className="mt-1 text-sm font-semibold text-foreground">{value}</div>
    </div>
  );
}

function WorkItemRow({
  item,
  busy,
  onTriage,
  onGoal,
  onDiscard,
}: {
  item: WorkItemRecord;
  busy: boolean;
  onTriage: () => void;
  onGoal: () => void;
  onDiscard: () => void;
}) {
  return (
    <div className="rounded border border-border bg-background p-4">
      <div className="flex items-start justify-between gap-3">
        <div className="min-w-0">
          <div className="text-sm font-semibold text-foreground">{item.title}</div>
          <div className="mt-1 text-xs text-foreground-secondary line-clamp-2">{item.description}</div>
        </div>
        <StatusBadge status={item.status} />
      </div>
      <div className="mt-3 flex flex-wrap gap-2 text-xs text-foreground-tertiary">
        <span>{item.risk_class} risk</span>
        <span>value {item.value_score}</span>
        <span>confidence {(item.confidence * 100).toFixed(0)}%</span>
        {item.recommended_loop && <span>{item.recommended_loop}</span>}
        {item.parent_goal_id && <span className="break-all">Goal ID: {item.parent_goal_id}</span>}
      </div>
      <div className="mt-3 flex flex-wrap gap-2">
        <button onClick={onTriage} disabled={busy || item.status !== 'candidate'} className="px-2 py-1 rounded border border-accent/20 text-xs text-accent hover:bg-accent/10 disabled:opacity-50">Triage</button>
        <button onClick={onGoal} disabled={busy || Boolean(item.parent_goal_id) || item.source === 'agent_board' || (item.status !== 'candidate' && item.status !== 'triaged')} className="px-2 py-1 rounded border border-status-completed/20 text-xs text-status-completed hover:bg-status-completed/10 disabled:opacity-50">Goal</button>
        <button onClick={onDiscard} disabled={busy || item.status === 'discarded'} className="px-2 py-1 rounded border border-status-error/20 text-xs text-status-error hover:bg-status-error/10 disabled:opacity-50">Discard</button>
      </div>
    </div>
  );
}

function SpecialistPanelCard({
  panel,
  draft,
  busy,
  onDraft,
  onSubmitReview,
  onBacklog,
}: {
  panel: SpecialistPanelRecord;
  draft: ReviewDraft;
  busy: boolean;
  onDraft: (patch: Partial<ReviewDraft>) => void;
  onSubmitReview: () => void;
  onBacklog: () => void;
}) {
  const reviewed = new Set((panel.reviews || []).map((review) => review.specialist_id));
  const canReview = !['backlog_created', 'goal_created', 'cancelled'].includes(panel.status);
  const proposalId = panel.metadata?.self_improvement_id;
  const canBacklog = panel.status === 'consensus_ready' && panel.consensus.decision !== 'blocked';

  return (
    <div id={`panel-${panel.id}`} className="rounded border border-border bg-background p-4 space-y-3 scroll-mt-4">
      <div className="flex items-start justify-between gap-3">
        <div className="min-w-0">
          <div className="text-sm font-semibold text-foreground">{panel.topic}</div>
          <div className="mt-1 text-xs text-foreground-secondary line-clamp-2">{panel.question}</div>
          {typeof proposalId === 'string' && proposalId && <Link to={`/agent-commons?tab=timeline&ref=${encodeURIComponent(proposalId)}`} className="text-xs text-accent underline">Follow proposal</Link>}
        </div>
        <StatusBadge status={panel.status === 'goal_created' ? 'Goal authorized' : panel.status} />
      </div>

      <div className="grid grid-cols-2 md:grid-cols-4 gap-2">
        <SmallStat label="Risk" value={panel.risk_class} />
        <SmallStat label="Reviews" value={`${panel.consensus.submitted_reviews}/${panel.consensus.required_reviews}`} />
        <SmallStat label="Consensus" value={panel.consensus.consensus_level} />
        <SmallStat label="Decision" value={panel.consensus.decision} />
      </div>

      <div className="flex flex-wrap gap-2 text-xs text-foreground-tertiary">
        {panel.panel.map((specialist) => (
          <span key={specialist.id} className={`rounded border px-2 py-1 ${reviewed.has(specialist.id) ? 'border-status-completed/20 text-status-completed' : 'border-border'}`}>
            {specialist.title}
          </span>
        ))}
      </div>

      {(panel.consensus.dissent?.length ?? 0) > 0 && (
        <div className="rounded border border-status-paused/20 bg-status-paused/10 p-3 text-xs text-status-paused">
          Dissent: {panel.consensus.dissent.map((item) => `${item.specialist_title} ${item.stance}`).join(', ')}
        </div>
      )}

      {(panel.reviews || []).length > 0 && (
        <div className="space-y-2">
          {(panel.reviews || []).map((review) => (
            <div key={review.id} className="rounded border border-border bg-background-secondary p-2 text-xs text-foreground-secondary">
              <div className="font-medium text-foreground">{review.specialist_title} · {review.stance} · {Math.round(review.confidence * 100)}%</div>
              {review.findings.length > 0 && <div>Findings: {review.findings.join('; ')}</div>}
              {review.recommendations.length > 0 && <div>Recommendations: {review.recommendations.join('; ')}</div>}
              {review.evidence_refs.length > 0 && <div className="font-mono">Evidence: {review.evidence_refs.join(', ')}</div>}
              <div>Reviewer: {review.reviewer_actor || 'legacy/unverified'}</div>
            </div>
          ))}
        </div>
      )}

      {canReview && (
        <div className="grid grid-cols-1 md:grid-cols-2 gap-2">
          <select
            value={draft.specialist_id}
            onChange={(event) => onDraft({ specialist_id: event.target.value })}
            className="rounded border border-border bg-background-secondary px-3 py-2 text-sm text-foreground"
          >
            {panel.panel.map((specialist) => (
              <option key={specialist.id} value={specialist.id}>{specialist.title}</option>
            ))}
          </select>
          <div className="grid grid-cols-[1fr_96px] gap-2">
            <select
              value={draft.stance}
              onChange={(event) => onDraft({ stance: event.target.value as ReviewDraft['stance'] })}
              className="rounded border border-border bg-background-secondary px-3 py-2 text-sm text-foreground"
            >
              <option value="support">support</option>
              <option value="oppose">oppose</option>
              <option value="uncertain">uncertain</option>
              <option value="needs_evidence">needs_evidence</option>
            </select>
            <input
              type="number"
              min="0"
              max="1"
              step="0.05"
              value={draft.confidence}
              onChange={(event) => onDraft({ confidence: Number(event.target.value) })}
              className="rounded border border-border bg-background-secondary px-3 py-2 text-sm text-foreground"
            />
          </div>
          <input
            value={draft.finding}
            onChange={(event) => onDraft({ finding: event.target.value })}
            placeholder="Finding"
            className="rounded border border-border bg-background-secondary px-3 py-2 text-sm text-foreground"
          />
          <input
            value={draft.recommendation}
            onChange={(event) => onDraft({ recommendation: event.target.value })}
            placeholder="Recommendation"
            className="rounded border border-border bg-background-secondary px-3 py-2 text-sm text-foreground"
          />
          <input
            value={draft.evidence_ref}
            onChange={(event) => onDraft({ evidence_ref: event.target.value })}
            placeholder="Evidence reference"
            className="rounded border border-border bg-background-secondary px-3 py-2 text-sm text-foreground"
          />
          <input
            value={draft.limitations}
            onChange={(event) => onDraft({ limitations: event.target.value })}
            placeholder="Limitations"
            className="rounded border border-border bg-background-secondary px-3 py-2 text-sm text-foreground"
          />
        </div>
      )}

      <div className="flex flex-wrap gap-2">
        {canReview && (
          <button
            onClick={onSubmitReview}
            disabled={busy || !draft.specialist_id || !draft.finding.trim()}
            className="px-2 py-1 rounded border border-accent/20 text-xs text-accent hover:bg-accent/10 disabled:opacity-50"
          >
            Submit Review
          </button>
        )}
        <button
          onClick={onBacklog}
          disabled={busy || !canBacklog}
          className="px-2 py-1 rounded border border-status-completed/20 text-xs text-status-completed hover:bg-status-completed/10 disabled:opacity-50"
        >
          Project Backlog
        </button>
      </div>
    </div>
  );
}

function StatusBadge({ status }: { status: string }) {
  const tone = status === 'done'
    ? 'bg-status-completed/10 text-status-completed border-status-completed/20'
    : status === 'blocked'
      ? 'bg-status-error/10 text-status-error border-status-error/20'
      : status === 'discarded'
        ? 'bg-foreground-muted/10 text-foreground-muted border-foreground-muted/20'
        : 'bg-status-paused/10 text-status-paused border-status-paused/20';
  return <span className={`px-2 py-0.5 text-xs rounded border ${tone}`}>{status}</span>;
}
