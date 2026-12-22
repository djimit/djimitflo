import type { Database } from 'better-sqlite3';
import { decideObserved, judgmentMode } from './judgment-service';
import { reflectionTriage } from './judgments/reflection-triage';

/**
 * Way out of `needs_grounding` (plan E2/E9c). Every Commons learning with a proposed_improvement becomes a `reflection`
 * proposal; most name no path, so the grounding gate parks them in needs_grounding, a status nothing consumed (prod
 * 2026-09-23: 118 + ~26 per night). Acts on the latest `reflection_triage` judgment per proposal:
 *   djimitflo_change (conf >= 0.6)          -> needs_more_evidence, where refinement asks for target + acceptance test (#293)
 *   other_system / aspiration (conf >= 0.8)  -> archived
 * Requires operator opt-in and current enforcement. Shadow observations never drive a status change.
 */
export const needsGroundingTriageEnabled = (): boolean => process.env.NEEDS_GROUNDING_TRIAGE_ENABLED === 'true'
  && judgmentMode('reflection_triage') === 'enforce';
const MAX_PER_RUN = 10;

export interface TriageResult { toRefinement: number; archived: number; skipped: number }

export class NeedsGroundingTriageService {
  private timer: ReturnType<typeof setInterval> | null = null;
  private initial: ReturnType<typeof setTimeout> | null = null;
  constructor(private readonly db: Database) {}

  start(intervalMs = 6 * 3600_000): void {
    if (this.timer || !needsGroundingTriageEnabled()) return;
    const run = () => { try { const r = this.run(); if (r.toRefinement || r.archived) console.log(`🧭 needs_grounding triage: refine=${r.toRefinement} archived=${r.archived}`); } catch (err) { console.warn('needs_grounding triage failed:', err instanceof Error ? err.message : String(err)); } };
    this.timer = setInterval(run, intervalMs); this.timer.unref?.();
    this.initial = setTimeout(run, 150_000); this.initial.unref?.();
  }
  stop(): void {
    if (this.timer) clearInterval(this.timer);
    if (this.initial) clearTimeout(this.initial);
    this.timer = null;
    this.initial = null;
  }

  run(): TriageResult {
    const result: TriageResult = { toRefinement: 0, archived: 0, skipped: 0 };
    if (!needsGroundingTriageEnabled()) return result;
    return this.db.transaction(() => {
      const rows = this.db.prepare(`
        SELECT s.id, j.decision, j.reason, j.answers_json, j.error FROM self_improvements s
        JOIN judgments j ON j.id = (
          SELECT id FROM judgments WHERE subject_id = s.id AND judgment = 'reflection_triage'
            AND subject_type = 'self_improvement' AND mode = 'enforce'
          ORDER BY created_at DESC, id DESC LIMIT 1
        )
        WHERE s.status = 'needs_grounding' AND s.refined_at IS NULL ORDER BY s.created_at, s.id`);
      // Bound the writes, not the first ten observations. Keep the read cursor closed during updates.
      const moves: Array<{ id: string; status: string }> = [];
      for (const row of rows.iterate() as Iterable<TriageRow>) {
        const status = destination(row);
        if (status) moves.push({ id: row.id, status });
        else result.skipped++;
        if (moves.length === MAX_PER_RUN) break;
      }
      const now = new Date().toISOString();
      const move = this.db.prepare("UPDATE self_improvements SET status = ?, updated_at = ? WHERE id = ? AND status = 'needs_grounding'");
      for (const { id, status } of moves) {
        const count = move.run(status, now, id).changes;
        if (status === 'archived') result.archived += count;
        else result.toRefinement += count;
      }
      return result;
    }).immediate();
  }
}

interface TriageRow { id: string; decision: string; reason: string | null; answers_json: string | null; error: string | null }

function destination(row: TriageRow) {
  if (row.error !== null || !row.answers_json) return null;
  try {
    // The human-readable reason rounds 0.799 to 0.80. Only use the original typed observation.
    const observed = decideObserved(reflectionTriage, JSON.parse(row.answers_json));
    if (observed.decision !== row.decision || observed.reason !== row.reason) return null;
    const kind = observed.answers.kind;
    if (row.decision === 'yes' && kind?.choice === 'djimitflo_change') return 'needs_more_evidence';
    if (row.decision === 'no' && (kind?.choice === 'other_system' || kind?.choice === 'aspiration')
      && (kind.confidence ?? 0) >= 0.8) return 'archived';
  } catch { /* malformed observations remain unresolved */ }
  return null;
}
