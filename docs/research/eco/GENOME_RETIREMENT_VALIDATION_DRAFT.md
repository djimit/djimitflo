# A21 genome retirement validation proposal

Status: draft, not registered, not armed. The currently exposed intervals are
descriptive only. No observation from this proposal changes the registry.

## Primary endpoint

Use one independently accepted, policy-compliant outcome per previously unseen
task after 7 days. A failed stage or an undelivered result does not count as a
success. Never substitute reviewer self-report, early confidence, or a judge
score for this endpoint. Record failures, ineligible tasks and missing
observations separately. Unverifiable cases count as non-success for both arms
in the primary analysis. Also publish best-case/worst-case bounds over all
unknowns per arm before any action. Require the conservative bound to support
any decision.

Pair the same task under the baseline and the candidate, using isolated
queues, equal budgets and permissions, a pinned model, and a frozen
task/stratum manifest. Randomize run order within each pair. A checker with a
separate lease reviews blinded outcome IDs against the same frozen tests.
No development task, reviewer data, or model output can enter both the
development and holdout sets. Keep the 1-day and 30-day views secondary.
Do not score units that have not yet reached their assessment window.

## Statistical decision to preregister

Define each pair difference as baseline success minus candidate success,
in [-1, 1]. A positive value favors retirement. Draft minimum material harm:
10 percentage points. For one fixed final look, a conservative one-sided
lower bound is mean difference minus sqrt(2 * ln(1 / alpha) / n), where n
counts independent pairs. If comparing K candidates or separately acting on
strata, divide the familywise alpha of 0.05 by the total number of planned
decisions. Use prespecified alpha spending if adopting interim looks instead.
No decision is possible from sparse, dependent or convenience observations.
Record cluster membership and use independent clusters as the analysis unit
if tasks are correlated.

Freeze alpha, the number of decisions, sample size, protected strata,
observation windows, and budget before collecting the holdout. For example,
under independent pairs and alpha 0.01, 4,000 pairs give a conservative
fixed-sample 80% power target to distinguish a 20-point true deficit from the
10-point margin. If the task budget does not reach the chosen sample size,
report insufficient evidence at the end of the observation window. Do not
keep looking until a limit is crossed. Validate type-I error and power offline
under the selected sample size, repeated looks, realistic clustering and
missingness before approving a run.

The decision is advisory and must include reproducible evidence, paired
outcomes, per-stratum counts, and cost per independently accepted outcome.
Promotion and release controls are unchanged.
