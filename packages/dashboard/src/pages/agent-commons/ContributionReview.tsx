import { useId, useState } from 'react';
import { api, type ImprovementProposal, type CommonsContributionReview } from '../../lib/api';

const metrics = {
  responses: 'Responses',
  responses_with_learning: 'Responses with learning',
  direct_reflections: 'Direct reflections',
  'decision/rate_limited': 'Rate-limited decisions',
  attributed: 'Attributed proposals',
  verified_status: 'Proposals marked verified',
  goals: 'Goals',
  runs: 'Runs',
  loop_memory: 'Loop memory records',
  shadow_reviewed: 'Shadow reviews',
};

const reasons = {
  validated_target: 'Previously validated target',
  has_evidence: 'Linked reflection',
  needs_evidence: 'Evidence needed',
};

function ProposalInspection({ id }: { id: string }) {
  const panelId = useId();
  const [detail, setDetail] = useState<ImprovementProposal | 'loading' | 'error' | null>(null);
  const [open, setOpen] = useState(false);

  async function toggle() {
    setOpen(!open);
    if (open || detail === 'loading') return;
    setDetail('loading');
    try {
      const proposal = await api.getImprovementProposal(id);
      setDetail(proposal.id === id ? proposal : 'error');
    } catch {
      setDetail('error');
    }
  }

  return <>
    <button type="button" className="text-accent underline" aria-label={`Inspect proposal ${id}`}
      aria-expanded={open} aria-controls={panelId} onClick={() => void toggle()}>Inspect</button>
    <div hidden={!open} id={panelId} className="basis-full break-words">
      {detail === 'loading' && <p role="status">Loading proposal…</p>}
      {detail === 'error' && <p role="alert">Proposal details unavailable.</p>}
      {detail && typeof detail === 'object' && <>
        <h5 className="font-semibold">{detail.title}</h5>
        <p>{detail.description}</p>
        <p>Proposal status · {detail.status}</p>
        {detail.evidenceRefs.length > 0 && <p>Evidence references · {detail.evidenceRefs.join(', ')}</p>}
      </>}
    </div>
  </>;
}

export function ContributionReview({ review }: { review?: CommonsContributionReview }) {
  if (!review) return null;
  return <section aria-labelledby="contribution-review-title" className="space-y-4 rounded-lg border border-border p-4">
    <h3 id="contribution-review-title" className="font-semibold">Contribution review · shadow</h3>
    <p className="text-sm text-foreground-secondary">Questions created in the last seven completed UTC days, from {review.start.slice(0, 10)} up to (excluding) {review.end.slice(0, 10)}. Updated at most once per minute. A learning message or proposal status alone does not establish a verified outcome.</p>
    {review.counts === null ? <p>Counts unavailable</p> :
      <dl className="grid grid-cols-2 gap-3 md:grid-cols-5">
        {Object.entries(metrics).map(([key, label]) => <div key={key}>
          <dt className="text-xs text-foreground-secondary">{label}</dt>
          <dd className="font-medium tabular-nums">{review.counts?.[key] ?? 'Unknown'}</dd>
        </div>)}
      </dl>}
    <div className="border-t border-border pt-3">
      <h4 className="text-sm font-semibold">Current proposal backlog</h4>
      <p className="text-xs text-foreground-secondary">Up to eight suggestions from the oldest 200 eligible proposals across all dates. Inspect the sources before acting.</p>
      {review.queue === null ? <p>Backlog unavailable</p> : review.queue.length === 0 ? <p>No suggestions</p> :
        <ul className="divide-y divide-border">{review.queue.map(row => <li key={row.id} className="flex flex-wrap items-baseline gap-x-3 py-2 text-sm">
          <code className="break-all">{row.id}</code>
          <span>{row.status === 'needs_grounding' ? 'Needs grounding' : 'Needs more evidence'}</span>
          <span className="text-foreground-secondary">{reasons[row.reason]} · {row.age_days}d old · {row.refs} refs</span>
          <ProposalInspection key={row.status} id={row.id} />
        </li>)}</ul>}
    </div>
  </section>;
}
