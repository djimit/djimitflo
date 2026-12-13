# Djimitflo context intelligence implementation plan

Owner: Djimitflo operator for promotion and independent reviewers for labels and verification. Delivery branch: research/context-intelligence-001, PR #1417. Production activation requires the existing release process.

## Evidence and decisions

- Adopt the corrected offline recall, RRF contribution, duplicate-query and tie-order accounting. The frozen protocol and scorer remain versioned independently.
- Keep fixed-commit lexical and TypeScript declaration discovery in local experiments. The five development queries span two files. The parser sees only lexical candidates. Identity, completeness and utility outside that scope remain unmeasured.
- Keep local embedding availability distinct from retrieval quality. The twelve loopback responses used one public string. GPU assignment, total cost, benefit to DjimitSec and retained task improvement remain open.
- Reject Jev governance and external submission of internal source. Reuse existing ranking, receipt and label services. Defer another MCP server, shared cache or persistent code index until measured need.
- The [assessment](../../docs/research/context-intelligence/ASSESSMENT.md), [pinned candidate matrix](../../docs/research/context-intelligence/candidates.json) and [registered protocol](../../docs/research/context-intelligence/PROTOCOL.md) contain the upstream analysis, observations, acceptance thresholds, recovery instructions and candidate decisions.

## Work and acceptance

| Order | Work | Evidence required to close | State |
|---|---|---|---|
| 1 | Unblock secret scanning and dependency audit | Only the 63 independently checked public revision/blob fingerprints from the original candidate inventory are scoped out. Reuse both Dependabot patches. Run Gitleaks and CI at the PR head. | Patches implemented; check current PR for remote status |
| 2 | Preserve the task intake snapshot | A normal metadata replacement retains the original hash and text. A replacement attempting to submit its own snapshot retains the original. Legacy tasks stay without a snapshot. | Implemented and covered by route regression |
| 3 | Verify delivery to the executor | Create through task intake, retrieve advisory local experience, edit metadata, inspect the task passed to the executor, await completion and read an engine admission and completed trace for the same task ID. | Exercised on SQLite with the local mock executor. Production and independent utility remain unverified |
| 4 | Measure the producer gap | Inventory HTTP, scheduler and worker producers separately. Join snapshots to their own task and execution receipt. Report missing observability explicitly. Obtain a real organically generated execution and independent checker outcome. | Producer inventory checked read-only. Independent outcome with recorded context remains open |
| 5 | Assemble independent labels | Freeze eligible real queries and candidate versions in the existing E1 workflow. Find missing evidence outside the candidate list. Keep absent-evidence cases, separate task families and a sealed holdout. E1 requires 30 eligible distinct queries; the broader paired pilot targets 100 independent tasks. | Requires operator labeling and independent verification |
| 6 | Evaluate document identity and safe retrieval | Preserve source-specific IDs in frozen E1 records. Evaluate a separate canonical-ID mapping with positive and collision cases. Verify repository and tenant isolation, provenance, read limits, symlink handling, partial failures and stale sources before a runtime consumer. | Offline design and testing; runtime rollout held |
| 7 | Compare retrieval policies | Follow the registered A–H comparisons, including deterministic, semantic, hybrid, local reranking and bounded allocation. Measure complete cost per verified task, recall, mandatory misses, latency and resource use. Exercise unavailable providers, cancellation and concurrency. Keep missing costs null. | Await paired inputs; GPU/reranker and cross-repository trials pending |
| 8 | Integrate and retain | Introduce authorized, default-off shadow telemetry before agent-facing retrieval changes. Link evidence presented to execution and independent outcomes. Evaluate duplicate-work reduction and regressions at 24 h, 7 d and 30 d before promotion. | Depends on isolation and outcome evidence |

The intake snapshot records what was attached at creation. A later edit to a task description can change future executor input. The local execution check covers the unchanged description after a metadata edit. It establishes neither model consumption nor a causal quality gain.

## Container release gate

The image scan on `2ee3af58` reported 16 HIGH findings in npm's bundled tar 7.5.21. Apply the operator-approved Dockerfile and tar 8 compatibility files from PR #1409 at `4d79a750`. The build installs tar 8.1.2 and runs offline archive packing, installation, clean installation, executable and diff checks. Acceptance requires a successful image build and Trivy image scan on the exact PR head. Remove the compatibility patch when every pinned npm caller supports tar 8 natively. Production promotion remains a separate operator action.

## Production evidence by producer

HTTP intake stores task metadata. Ordinary loop makers also have separate lease assignment receipts. Their file hash can exist with an empty set of contextual blocks. Proof-run retrieval has its own lease field. Count each separately. The [coverage query](../../docs/research/context-intelligence/producer-coverage.sql) groups distinct tasks by lease role and reports engine admissions. Use the existing executionReceipt verdict for independent verification. Repeated context or a completed task supplies no causal credit.

## Reproduction

Run the repository CI commands in AGENTS.md. For the delivery chain and offline scorer:

```sh
npm run test -w @djimitflo/server -- task-context-execution-chain.test.ts retrieval-eval.test.ts retrieval-e1-rrf.test.ts
node --test scripts/context-declaration-probe.test.mjs
npm run audit:ci
```

Rollback uses the repository release procedure. This patch requires no database migration. Existing historical snapshots or labels cannot be reconstructed by applying it.

## Commons outcomes eligible for procedural memory

Keep the existing Commons mode, independent checker and operator review. The receipt must observe a zero exit and a pass for each declared required script exactly once. Missing or malformed declarations on newer records cannot prove completeness. A legacy record without a declaration still needs a recorded pass. An explicitly skipped optional check must record a literal null exit or a zero exit. Missing or malformed exit fields leave the receipt unknown. An unknown outcome cannot create a procedural candidate.

Read-only sample on 2026-12-08, anchored at worker_leases.rowid 8140, maker rows newest first. Of the latest 200, the deployed receipt marked 1 verified, 56 failed and 143 unknown. Of those unknowns, 130 lacked an observed runtime, a complete trace and deterministic check results. All 130 were manual leases without an execution task ID. This patch cannot reconstruct their work. In 13 cases the only objection was an absent exit status for skipped optional checks.

For the comparison, select deployed receipts already verified or with that single objection. Replay their pseudonymized check names, declared requirements, statuses and exits in SQLite, holding the other passing receipt prerequisites fixed. On the newest 200, baseline and patch verified 1 and 14 of the 14 selected records. On the next 200 older makers, selected after fixing the rule, they verified 1 and 10 of 10. The older cohort is a retrospective check with possible repeated tasks. This measures receipt classification, not independent task correctness, retention, cost, or actual skill use. Seven negative controls exposing false positives on the original code abstain on the patch.

Reproduce the behavior locally with the following command. The fixtures cover the bridge through candidate creation, the checker, skipped checks and adverse records. The PR contains no production traces. Rolling back the commit restores the previous read-time classification. Any historical candidate created after activation remains subject to regular review.

```sh
npm run test -w @djimitflo/server -- commons-signal-bridge.test.ts loop-verification-completion.test.ts room-timeline.test.ts
```

Next evaluate verified candidates on fresh tasks and compare downstream use and verified outcomes with the same candidates withheld. Keep manual attestations separate from engine-observed runs. Promotion and repeated-task benefit require independent outcome evidence.

## Paired use of a reviewed procedure, 2026-12-08

**Primary Commons trial blocked.** A read-only count found no memory candidate with Commons bridge origin, no candidate marked as a skill candidate and no Commons outcome judgment. Among procedural records there were 29 with both statuses promoted and 30 with rejected status and promoted promotion_status. Exclude contradictory records. A trial requires a reviewed Commons candidate and fresh eligible tasks. Prior receipt reclassification supplies neither.

**Secondary local pilot complete.** Four other normal-sensitivity, human-approved procedural records came from dream-state. The [frozen protocol](../../docs/research/context-intelligence/procedure-pilot/protocol.md) selected the most recurrent infra/maker_completion rule. One pinned local model attempted four fresh, controlled Node recovery incidents twice. Every generated action was applied to a separate disposable checkout and graded by a new validation process. All paired input observation hashes matched. A separate deterministic check exercised all twelve case/action combinations and confirmed exactly one successful recovery per case.

| Measure | Without rule | With rule |
|---|---:|---:|
| Verified recoveries in four attempts | 2 | 2 |
| Input tokens | 1275 | 1559 |
| Output tokens | 44 | 44 |
| Measured attempt seconds per verified recovery | 1.27 | 3.03 |

The model restored the tool eight times. Both tool failures recovered and both application defects persisted in each arm. The rule changed zero actions and added 71 input tokens per attempt. The first treatment call included a 2.82 s cold model load. Timing includes initial diagnosis and verification and excludes experiment setup. Energy and financial costs are unknown. This exploratory result concerns one model and four constructed incidents. The live maker, candidate routing, production success and retention remain unevaluated. Keep routine injection on hold. Resume the primary comparison once an eligible Commons candidate exists.

The [attempts](../../docs/research/context-intelligence/procedure-pilot/attempts.jsonl) omit raw prompts and memory. For the exact run use commit 9e9f80c4 and copy the pilot directory to a private working directory, supply the authorized 270-byte record as reviewed-rule.txt, run `shasum -a 256 -c prereg.sha256`, then `python3 pilot.py new-attempts.jsonl`. Node and the pinned model in local Ollama are required. The runner refuses an existing output file. A subsequent runner-only correction preserves timeout attempts as unevaluable, blocks HTTP redirects and leaves unmeasured model load time null. The frozen manifest identifies the original runner. The published attempts did not encounter a timeout.

## Revoked records and parked Commons proposals

Production was inspected read-only on 2026-12-09. All 30 rejected procedural rows whose promotion_status still says promoted carried the k4_cleanup marker. For their IDs, maker access logs and assignment receipts showed zero matches. The swarm-memory collection returned zero points for those exact candidate IDs. The canonical OKF memory directory held zero corresponding Markdown files. The tasks table held zero pending, queued or running tasks. None of the nine paused tasks had a context snapshot or literal candidate ID, title, source reference or content hash. These checks cover known identifiers and inspectable local records. They cannot establish whether an external copy, paraphrase or past process used the same text.

The patch checks both lifecycle fields when publishing and reading candidate-owned projections. For a candidate-owned vector or OKF hit, the projection must match the reviewed bytes and destination receipt. An existing content seal is checked. Reads never install a missing seal or expand a hit into a private canonical record. Of 202 currently promoted rows, 201 had a destination list, including 167 with OKF pass and two with Qdrant pending_async. A skipped destination or missing receipt supplies no publication entitlement. New task snapshots retain selected candidate IDs. Dispatch checks those IDs and existing maker assignment receipts again after a capacity wait and on fallback. Regression cases revoke a rule during the wait and check that the mock executor receives no call. Positive controls keep the rule eligible and verify that the executor receives the assignment. Historical snapshots with no resolvable identity remain unattributable. Rollback reverts the code and leaves all review decisions intact.

For parked Commons proposal a380a246 (expiring social questions), a claim lease could lapse and then lose its observed deadline when the delivery limit was reached. The local acceptance case compares readiness before and after dead-lettering, checks that the original deadline remains visible and that a late reply is refused. This resolves loss of an observation. Historical poll cadence, subscription state at expiry and network causality remain unknown. The actual change touches agent-communication-service.ts, which exceeds the 800-line target limit of validateGrounding. Keep this patch under normal PR review and retain the grounding limit. An integration test or an agent review does not promote a Commons candidate.

Proposal 59ab8728 supplies a gate-valid target and acceptance test. Replay of the original parked row in disposable SQLite, through recordCommonsGrounding, produced one proposed refinement with a panel ID. A repeat produced no second refinement. The target is packages/server/src/execution/executors/opencode-executor.ts and the acceptance file is packages/server/src/__tests__/opencode-executor.test.ts. Its real-child test separates time spent before dispatch from the executor deadline. The [read-only cohort query](../../docs/research/commons/maker-timeout-phases.sql) uses the signal recorded before the proposal. A later card of the same kind refers to different leases.

Of the original five tasks, four failed 600.092–600.752 s after task start with 600 s executor deadlines. One failed after 300.066 s with a 300 s deadline following 38,588.094 s before dispatch. All five lease budgets were 30 minutes. All five event streams were truncated. The observation supports leaving deadlines alone. Continuous activity until failure and the exact instant the JavaScript timer fired remain unknown. No production refinement or panel decision was written. At measurement time production had zero Commons-origin candidates, so the real paired reuse trial still has no eligible treatment.
