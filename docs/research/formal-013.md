# DJIMIT-FORMAL-013 | Learning history in shadow mode

Decision: local evaluation only. The operator question is whether a learning observation still matches its run, which attempts contributed measurements, and which skill and agent records can be linked. The primary experience index replaces the previous row and timestamps it with run creation. It cannot answer when a label changed. An additive SQLite table retains distinct observations from the point of activation. No new service, model, trigger or scheduler.

## Operations

* Leave LEARNING_HISTORY_MODE unset or off. Only the exact value shadow enables collection and a learning_history section in the existing authenticated GET /api/health/evolution-evidence response (manage:config). This is an all-history aggregate independent of the endpoint's day window. The existing five-minute cache separates shadow and off.
* On a local test database, index a run, change its status and inspect drift. Reindex to observe a new version. Identical consecutive observations are collapsed. There is no backfill. Before the first observation or with an incomplete schema expect UNAVAILABLE. Write failures or reaching 10,000 rows yield PARTIAL. The primary index continues. A run with more than 128 terminal makers is skipped with a write error. Do not treat partial counts as population totals.
* SQLite writes are synchronous, after the primary write. A crash, a concurrent writer or a failure can leave a gap. This is diagnostic history, not an atomic audit log. Per-handle error counters reset on restart. The run foreign key follows deletions when enabled. The table has no scheduled age purge. Keep the experiment local until retention, lock contention and dataset scope are reviewed.
* Roll back by unsetting the flag and restarting the test process. No new history writes or report section. Existing rows remain. To remove the implementation revert the feature commit. Dropping historical records requires a separate data decision.

## Interpretation

History stores observation time, run and lease identifiers, observed state, outcome, lesson count and digest, task references, bounded route identifiers and versions, artefact digest, and positive reported tokens per terminal maker. No lesson text, objective, prompts, vectors or exception bodies are copied. The primary experience store continues its existing behavior. Keep the SQLite file private.

Only the latest observation per run contributes to counts. A proof marker in recorded run history, current run or linked memory separates demos. A mismatch with the current run or indexed outcome, missing source, certification without completed state or failure outside the indexer's terminal failure states counts as drift. Demo takes priority. Neither group contributes to shadow success, failure, cost or comparison counts. A label and a lesson digest do not establish trust or causal value. No active memory, training, selection, promotion or retirement policy reads this output.

* with_memory_ref counts runs with a loop reference regardless of memory approval. with_lessons counts observations with nonblank lessons. No claim is made about their use or correctness.
* terminal_makers counts captured completed and failed maker leases. A lease is not proof of an execution. Zero and missing token reports remain unknown. complete_maker_tokens is null if any included run lacks makers or any maker lacks positive integer usage. It excludes checker and recovery costs.
* linked_skills requires the recorded maker lease, run ID and explicit run reference. version_matches also requires the recorded capability, route version reference and matching digest. This does not independently validate file contents or prove invocation. Genome labels are not treated as package versions.
* with_task_agent uses the current task's agent. paired_records joins existing skill comparisons through that agent, task, originating outcome, parent content hash and distinct evaluation IDs. Failed and inconclusive records remain visible. These are counts of recorded evaluations, not independent reviews. No automatic selection is warranted. Use the existing skill_route and opt-in off-policy evidence separately. A controlled comparison needs a fixed task, candidate set, permissions, source revision, evaluator, budget and independently verified outcome including regressions.
* embedding_errors counts final embedding failures in MemorySyncService for this database handle. A first 404 still uses the existing legacy endpoint. Diagnostic categories do not change receipt status, retries or routing. A transport category can also include unexpected client errors. Missing counters do not establish availability.

## Local verification

Run from the repository root with Node 22 and dependencies installed.

~~~sh
npm run test -w @djimitflo/server -- learning-history.test memory-sync-service.test memory-sync-off-pinned.test memory-delivery-receipts.test experience-retrieval.test evolution-evidence.test
node scripts/env-inventory.mjs --check
npm run type-check
npm run lint
node --import tsx scripts/formal-013-bench.ts
~~~

On the local Node 22.23.2 run, three passes per mode, the synthetic in-memory SQLite fixture indexed 10,001 runs with one maker each. Median total write time was 258.9 ms off and 529.4 ms shadow. At the cap all 10,001 primary rows remained, 10,000 observations were stored and the report returned PARTIAL. Median isolated report time fell from 5,070.2 ms in the initial query to 33.4 ms after materializing reused SQLite query results. This fixture has a simplified schema, no disk contention and no real inference. These are descriptive local timings. No production latency, retained learning or financial gain is inferred.
