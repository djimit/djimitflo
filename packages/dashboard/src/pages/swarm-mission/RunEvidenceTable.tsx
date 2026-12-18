import { Link } from 'react-router-dom';
import type { LearningCurve } from '../../lib/api';

export function RunEvidenceTable({ runs }: { runs: LearningCurve['runs'] }) {
  if (!runs.length) return null;
  return (
    <div className="mt-4 overflow-x-auto">
      <div className="text-xs uppercase text-foreground-tertiary">Latest runs (binary status per run)</div>
      <table className="mt-1 w-full text-left text-sm">
        <thead className="text-xs uppercase text-foreground-tertiary">
          <tr>
            <th className="py-2 pr-4">Run</th>
            <th className="py-2 pr-4">Loop</th>
            <th className="py-2 pr-4">Date</th>
            <th className="py-2 pr-4">Run status</th>
            <th className="py-2 pr-4">Task evidence</th>
            <th className="py-2 pr-4">Retries</th>
            <th className="py-2 pr-4">Tokens</th>
            <th className="py-2 pr-4">Cost</th>
          </tr>
        </thead>
        <tbody>
          {runs.slice(-10).map((run) => (
            <tr key={run.run_id} className="border-t border-border">
              <td className="py-2 pr-4 font-mono text-xs"><Link to={`/goals-loops?run=${encodeURIComponent(run.run_id)}`} className="underline">{String(run.run_id || '').slice(0, 8)}</Link></td>
              <td className="py-2 pr-4 font-mono text-xs">{run.loop_name ?? '-'}</td>
              <td className="py-2 pr-4 text-xs text-foreground-tertiary">{run.created_at ? run.created_at.slice(0, 10) : '-'}</td>
              <td className="py-2 pr-4" data-testid="run-status">{run.status ?? (run.success ? 'completed' : 'not completed')}</td>
              <td className="py-2 pr-4">{run.run_class === 'gym'
                ? `Oracle: ${run.evidence?.gym_result ?? 'unrecorded'} · Diff: ${run.evidence?.diff_ref ?? 'unrecorded'}`
                : `Maker: ${run.evidence?.maker_lease ?? 'unrecorded'} · Checker: ${run.evidence?.checker_lease ?? 'unrecorded'} · Diff lines: ${run.evidence?.diff_lines ?? 'unrecorded'} · Checks: ${run.evidence?.checks_passed == null ? 'unrecorded' : run.evidence.checks_passed ? 'passed' : 'not all passed'}`}</td>
              <td className="py-2 pr-4">{run.retries ?? 0}</td>
              <td className="py-2 pr-4">{run.tokens == null ? 'unknown' : run.tokens.toLocaleString()}</td>
              <td className="py-2 pr-4">{run.dollars == null ? 'unknown' : `$${run.dollars.toFixed(4)} (inferred)`}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}
