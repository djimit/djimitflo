# Context retrieval decision record

Decision: reuse the existing retrieval evaluator and correct its accounting. Keep code search trials offline and separate from E1. No service, provider, agent or runtime flag is needed for an offline scorer correction. Reject external submission of internal source, automatic skill installation and any Jev contribution to governance. Reconsider additional indexes only after the registered paired experiment demonstrates incremental value over immutable Git search within the same access scope.

## Current capability and duplication matrix

| Capability and implementation | Consumer and state | Evidence / tests | Limitation and next action |
|---|---|---|---|
| Qdrant swarm, OKF, DjimitKB, experience in ContextInjectionService | task intake, IMPLEMENTED_UNVERIFIED end-to-end | context-injection-service.ts and routes/tasks.ts | distinguish source outage, empty retrieval and excluded store at each sink |
| Trust-first rankContextResults | snapshot injection, IMPLEMENTED_UNVERIFIED in production | retrieval-eval.test.ts pins raw and minmax | normalization depends on RETRIEVAL_NORMALISE_SCORES; production flag not measured here |
| Reciprocal rank fusion and blind operator labels | offline E1 scorer and decisions UI, IMPLEMENTED_UNVERIFIED as an improvement | retrieval-e1-rrf and e1-retrieval-labels tests | reuse frozen candidate exports, require 30 different eligible queries |
| Evidence digest and advisory snapshot | task intake, PARTIALLY_CONNECTED | persisted snapshot fields and degradation reason | hash proves text identity, not authorization, independent consumption or usefulness |
| Knowledge fitness and recoverable context replay | offline reports, IMPLEMENTED_UNVERIFIED for this task | docs/research/recoverable-context-replay | cached historical replay cannot measure causality on new tasks |
| Permissioned source search across repositories | MISSING from the delivered experiment | development probe reads fixed paths and fixed TS queries at a commit | bind to principal, allowed repo, path set, policy revision and freshness before adding a runtime consumer |
| Local embeddings | loopback Ollama commissioning probe, VERIFIED_OPERATIONAL for one model and payload | workstation.json | separate backend availability from successful task injection |
| JEV-114, cascade calibration, D5-NO | REJECTED for new governance use | NE-001 and docs/research/jev-evolution/JEV_EVOLUTION_VERDICT.md | leave existing trials and negative evidence intact |
| Outcome attribution to retrieval and 24h/7d/30d retention | UNKNOWN | no linked paired outcomes acquired | join immutable manifest to actual execution, independent verification and later regression before changing policy |

Current flow: task intake → existing retrieval sources → trust-first rank → advisory snapshot → task.
Target flow: scoped identity → immutable bounded candidate search → trust-first ranking → budgeted evidence manifest → execution receipt → independent verification → offline paired analysis. The target flow has no feedback path to authorization.

## Upstream comparison

Reviewed [Jevgrep at 52a499c](https://github.com/dzhng/jevgrep/tree/52a499c628ca64a159f7b6166c52fcfa51e9e1ec). Its directory previews, declaration extraction, bounded follow-up, cancellation, per-file snapshots and explicit omissions can be evaluated independently of its relevance oracle. Its batched bearer-authenticated System One client validates numeric responses; calibration depends on external labels. Scope cached evidence by tenant, principal, repository, policy, content, parser and model before any shared use. Pin installer content; exclude mutable installation paths. A public benchmark cannot authorize private source transfer.

The [original upstream experiment](https://github.com/dzhng/jevgrep/blob/52a499c628ca64a159f7b6166c52fcfa51e9e1ec/evals/results/relevance-threshold-2026-09-27.md) reports coding-model savings. Known relevance calls reduce the same run's combined saving to at most 8.03%. In the [separate ten-task accounting run](https://github.com/dzhng/jevgrep/blob/52a499c628ca64a159f7b6166c52fcfa51e9e1ec/evals/results/total-cost-2026-09-28.json), estimates total $5.6564 vs $7.6221, eight solved in each arm. Five tasks were cheaper. Removing pytest reduces savings from 25.79% to 2.84%. One attempt per tuned Python task, incomplete system costs and a reused baseline preclude a Djimitflo recommendation. See candidates.json for source pins, licensing and decisions on alternatives.

## Commissioning and recovery

At 53c844c4, literal search found 4/5 known file paths. A delimiter change for generic TypeScript declarations finds 5/5. These five deliberately selected development probes exercise two files. No AST or general retrieval-quality claim follows. Times include Git process startup, sequential repeated reads and uncontrolled OS page cache. See lexical.json and identifier.json for all 30 durations and line hashes. The local embedding check records 12 verified responses, a model digest and missing task and energy outcomes. Percentiles from these small commissioning samples cannot establish a service objective.

Run from repository root:

```sh
npm run test -w @djimitflo/server -- retrieval-eval.test.ts retrieval-e1-rrf.test.ts e1-retrieval-labels.test.ts
python3 scripts/context-intelligence-baseline.py literal 53c844c48fd508433a1377e86e2c41c03c098e80
python3 scripts/context-intelligence-baseline.py identifier 53c844c48fd508433a1377e86e2c41c03c098e80
ssh workstation python3 - < scripts/context-intelligence-probe.py
```

The literal probe exits 1 on the known miss. On backend failure the embedding probe emits UNAVAILABLE or PARTIAL and exits 1. Its fixed public payload goes only to loopback; a missed model never triggers installation. For disputed offline scores, retain the previous result with its scorer SHA, resolve duplicate query identities against the original frozen export and rescore explicitly. Roll back offline use by checking out the preceding scorer in a separate worktree. No database or live configuration migration is involved.

## Prioritized integration backlog

1. Close file access and privilege-boundary review before offering context search to new identities. Review path traversal, symlinks, file replacement, secret policy, response limits and cross-tenant caches. Test locally using inert fixtures. Treat every retrieved byte as data. Avoid raw prompts, identifiers and path labels in metrics.
2. Add per-source attempted/completed/unavailable and immutable scope/version identifiers to the existing snapshot path. Test degraded, timeout, cancellation, stale, oversized and contradictory-source cases. Link receipts to the existing task ID. Distinguish a missing association from zero.
3. Collect independently labeled real development cases and seal a separate holdout. A sampled result list is not an exhaustive reference set. Independently search for missed evidence, mandatory references and verified absences. Evaluate the full denominator before purchasing capacity.
4. Only then compare code structure, hybrid retrieval, budgeted selection and a local reranker. For any shared cache, validate same-scope reuse and cancellation under contention before measuring saved work. Enable learning only after an independent outcome and retained-benefit observation.

Decision status: offline correctness ADOPT; retrieval policy, model changes and shared caches EXPERIMENT subject to prerequisites; rollout HOLD; end-to-end efficacy INCONCLUSIVE.

## Structural probe

Run `node scripts/context-declaration-probe.mjs 53c844c48fd508433a1377e86e2c41c03c098e80 evaluateRetrieval`. A fixed service path, immutable Git object reads and the already installed TypeScript parser return exported top-level function declarations with source line and blob identities. Limits are 40 lexical candidates and 256 KiB per parsed blob. Parse failures and truncation mark a partial result. The lexical prefilter can miss escaped TypeScript identifiers and content Git treats as binary. Completion applies only to candidates surviving that prefilter. The lexical control script accepts only the inspected development snapshot. The model digest is observed around the batch; inference replies do not attest the loaded weights. The benchmark found the five known declarations with identical path, line and digest to the second lexical probe. See structural.json. Run `node --test scripts/context-declaration-probe.test.mjs` for dirty-tree isolation, comment exclusion and malformed source. This CLI is restricted to local research checkouts; an agent-facing service would require policy enforcement and further resource isolation.

The E1 frozen export constructs source-prefixed IDs and suffixes repeated occurrences. Consequently production-shaped E1 comparisons generally cannot accumulate votes for one document across two sources. Treat cross-source identity resolution as a separate experiment before interpreting an RRF comparison as evidence for canonical-document fusion. Preserve original IDs and frozen labels.
