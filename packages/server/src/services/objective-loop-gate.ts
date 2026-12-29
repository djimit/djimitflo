/**
 * objective-loop-gate — pure gating logic for whether a goal is allowed to
 * be dispatched to a real objective-mode maker/checker cycle
 * (LoopService.startObjectiveLoop) instead of the safe, no-op
 * doc-drift-and-small-fix-loop.
 *
 * This is the first path in the codebase where a goal's own free text
 * reaches a real code-writing maker worker unsupervised — deliberately
 * more conservative than the self-improvement refinement loop's precedent
 * (SELF_IMPROVEMENT_REFINEMENT_ENABLED/_MAX_PER_TICK): default off, a
 * per-tick cap of 1 (not 3) since this spawns a real, potentially
 * minutes-long maker subprocess against a shared runtime pool per attempt
 * rather than a cheap LLM call, and restricted to low-risk
 * self-improvement-sourced goals only until it proves out.
 *
 * Kept as pure functions (no DB/daemon dependency) so the qualification
 * logic is trivially unit-testable in isolation, mirroring authority-gate.ts.
 */

const OBJECTIVE_LOOP_MAX_PER_TICK_CEILING = 3;

export function objectiveModeEnabled(): boolean {
  return process.env.SELF_IMPROVEMENT_OBJECTIVE_LOOP_ENABLED === 'true';
}

export function objectiveModeMaxPerTick(): number {
  const n = Number(process.env.SELF_IMPROVEMENT_OBJECTIVE_LOOP_MAX_PER_TICK ?? '1');
  const normalized = Number.isFinite(n) && n > 0 ? Math.floor(n) : 1;
  return Math.min(OBJECTIVE_LOOP_MAX_PER_TICK_CEILING, normalized);
}

/**
 * OBJECTIVE_LOOP_WORK_ITEM_SOURCES (comma list, default empty): work-item sources whose goals may run in objective mode, e.g.
 * `roborev`. Such a goal used to run the doc-drift scanner, which ignores the finding it was created for, so an external
 * finding could never be worked. External text reaching a code-writing maker is a trust decision, hence: an explicit operator
 * list (empty = unchanged behaviour), and only goals created by converting a work item (WorkItemService.convertToGoal sets
 * source_work_item_id; conversion is an operator/API action), never a goal that merely claims the source.
 */
function isAdmittedConvertedWorkItem(metadata: Record<string, unknown> | undefined, env: NodeJS.ProcessEnv): boolean {
  const admitted = (env.OBJECTIVE_LOOP_WORK_ITEM_SOURCES ?? '').split(',').map((s) => s.trim()).filter(Boolean);
  return typeof metadata?.source === 'string' && admitted.includes(metadata.source)
    && typeof metadata.source_work_item_id === 'string' && metadata.source_work_item_id.length > 0;
}

export interface ObjectiveModeQualification {
  qualifies: boolean;
  reason: string;
}

export function goalQualifiesForObjectiveMode(
  goal: { risk_class: string; metadata: Record<string, unknown> },
  env: NodeJS.ProcessEnv = process.env,
): ObjectiveModeQualification {
  if (goal.metadata?.source !== 'self-improvement' && !isAdmittedConvertedWorkItem(goal.metadata, env)) {
    return { qualifies: false, reason: 'not_self_improvement_source' };
  }
  if (goal.risk_class !== 'low') {
    return { qualifies: false, reason: `risk_class_not_low:${goal.risk_class}` };
  }
  return { qualifies: true, reason: 'qualifies' };
}
