import type { ClassState } from './loop-auto-merge-state';
import { prEvidenceTime } from './merge-survival';

// Reviewed historical evidence for the Decisions reader. PR #1256 deleted each component
// together with its test. A later revocation can refer to the loss of a different PR.
const retired = new Set([1200, 1201, 1206, 1228]);
const removalCommit = '3a4445b942cb88a7a0367f3b8103c72719aeb227';

export function reviewedRetention(url: string, regressed: boolean, decision: string | null, reason: string | null, at: string | null, revocation: ClassState) {
  const match = /^https:\/\/github\.com\/djimit\/djimitflo\/pull\/(\d+)$/.exec(url);
  if (!match) return regressed ? null : undefined;
  let source = Number(match[1]);
  if (!regressed) {
    if (decision !== 'revoked_hold' || revocation.state !== 'revoked' || !revocation.pr_url
        || !(prEvidenceTime(at) >= prEvidenceTime(revocation.revoked_at))) return undefined;
    const trigger = /^https:\/\/github\.com\/djimit\/djimitflo\/pull\/(\d+)$/.exec(revocation.pr_url);
    if (!trigger || revocation.reason !== `PR #${trigger[1]}: merge survival: its added lines were removed from main`
        || reason !== `class revoked: ${revocation.reason}`) return undefined;
    source = Number(trigger[1]);
  }
  if (!retired.has(source)) return regressed ? null : undefined;
  return { source_pr: source, cause: 'component_retired' as const, removal_commit: removalCommit };
}
