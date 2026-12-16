# Paired regression-test skill trial

Protocol v1, recorded before task selection or maker execution. The two-task pilot is excluded.
The question is whether the same maker detects more hidden regressions when its normal
`write_test` goal includes the single procedure below. The endpoint is binary per task.
The score-point threshold of the separate OpenMythos artifact comparison uses a different scale.

## Population and freeze

Use 50 distinct eligible target files, one failure-derived gap per target. The checker
runs the existing failure-task miner, excludes the two pilot contracts, all historical
holdouts, prior experiment or gym exposures and duplicate targets. Before either arm
sees a task, the checker proves that a private witness passes on its reference and fails
on the selected mutant. Freeze ordered task keys, base commits, witness and mutant
digests, model digest, worker and gate versions, exact limits and the checker's identity.
Keep witness and mutant contents outside maker input and checkout. Sort eligible targets
by SHA-256 of their canonical target path and use the first 50. If fewer qualify, record
capacity and stop before collection. Keep the experiment's frozen task set out of other runs.

## Arms and budgets

A receives the normal gym goal. B receives the same goal plus one unchanged line:

```text
Pick one documented boundary and a near neighbor. Assert the exact observable result for both.
```

UTF-8 SHA-256 without a trailing newline:
`3f15b5ef45a732c67a52720b90e25399fc01dd791cca7cc6d570a9ce81406ade`.

Alternate AB and BA by frozen rank (25 of each). Use fresh isolated workspaces and
conversations, the same pinned local model and parameters, 40 maker steps and a
15-minute maker timeout for each arm. Use only existing local inference, with no paid
provider fallback. The checker must verify an identical enforceable token limit for
both arms and record its value before launch. The pilot's 300 output tokens were for
JSON examples. For the coding task set the cumulative completion-token limit to 16,000
per arm. If the runner cannot enforce or measure it, the trial remains unstarted.
The maximum is 100 attempts, 1.6 million completion tokens and 25 maker-hours.
There are no automatic retries or interim significance decisions.

## Scoring and decision

For a verified success, require an in-scope test, green reference execution, a hidden
mutant caught and all configured production checks passed. Record the goal digest and
fire check for each arm. A model timeout or exhausted budget counts as an unsuccessful
attempt. Missing instrumentation, oracle failure or a mismatched model, prompt or
gate makes the pair unevaluable. Preserve every attempt and stop with an inconclusive
result if any pair remains unevaluable. Never replace a pair after observing an outcome.

Report both-success, A-only, B-only and neither. Require all 50 pairs, at least five
net additional successes and a one-sided exact paired sign test p < 0.05 on discordant
pairs. Under the planning assumptions P(B-only)=0.25 and P(A-only)=0.05, summing the
multinomial probabilities of all tables meeting both criteria gives 80.67% power.
These probabilities are design assumptions. Also report counts and reasons for regressions,
elapsed time and total tokens per verified success. Unknown monetary cost or a zero
success denominator yields null. A positive trial can nominate a candidate for review.
Skill activation and specialist routing require their own decisions.

## Readiness on 6 December 2026

The read-only [capacity query](regression-test-skill-capacity.sql) follows the miner's
500-row window. It returns an upper bound before the checker validates checkout,
exposure and private witnesses. Production reported 42 candidate gaps on 41 distinct
targets. At least nine additional eligible targets are required. No tasks were claimed
and no holdout inputs were read. Recheck when new regression gaps enter the miner.
