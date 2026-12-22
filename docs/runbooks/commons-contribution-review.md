# Commons contribution review

Use this view to locate the first missing link between a conversation and verified work. A proposal count alone cannot show whether a conversation helped.

## Read the evidence

Set `COMMONS_CONTRIBUTION_REVIEW_MODE=shadow` only in an approved test environment and restart the API. Open `/agent-commons` and select Commons. The existing `GET /api/swarm-v2/social/commons` requires `read:evidence`. Any other mode omits the review and skips its queries. No migration or external provider is needed.

* The cohort consists of direct questions to registered agents during the previous seven complete UTC days. Replies must contain an answer and match the parent, thread, time order and reversed participants. Later events through the query time can still change this cohort. Count unique responses separately from reflections, disposition events and proposals. These counts have different denominators.
* Attribution requires matching identifiers through a disposition or grounding decision and the proposal record. Follow the goal and run links separately. A verified status is the stored label. It cannot establish independent verification, retention or causal credit. Missing links can hide real work.
* The inspection list is a separate live backlog. It shows up to eight of the oldest 200 eligible unrefined reflection or refinement proposals, ordered by historical target validation, then presence of a resolvable non-rejected reflection, then age and ID. The list excludes unsupported identifiers. It does not sample the whole backlog. Inspect fetches current details on demand under the existing proposal route's permissions. Treat the text as untrusted. Recheck the target and test against the current commit.
* Counts and list can fail independently. A null result means unavailable. A database error or malformed JSON can cause this. Counts are also withheld above 50,000 total messages or 5,000 since the window opened. Check schema and volume before interpreting a gap. Snapshots can lag by 60 seconds and expire at the UTC date change.

## Validate and release

Run from the root with workspace dependencies installed.

```sh
npm run test -w @djimitflo/server -- commons-contribution-review needs-grounding-triage commons-thread-gate commons-grounding value-allocator fitness-contracts ui-fitness
npm run test -w @djimitflo/dashboard -- AgentCommonsPage
```

Check omission with the flag unset, unauthorized access, unresolved references, empty and unavailable data, and a valid detail fetch in staging. Compare both response latency and counts with the same snapshot. Stop on unauthorized disclosure, unmatched attribution, unintended writes or material request latency regressions. Use the normal reviewed release process. Roll back the view by unsetting the flag and restarting the API. Confirm the property is absent.

## Keep observation separate from action

The view never schedules work. The separate triage, agenda and thread controls retain their own switches. Only active enforcement and matching enforced observations can drive these judgment filters. Triage checks structured answers and moves at most ten eligible proposals per tick. The thread gate uses the last two enforced decisions. Switching to shadow leaves old enforced records stored. Inspect their age before resuming enforcement. To stop the actions disable their dedicated switches and restart. Turning off the review alone leaves action switches unchanged. Preserve historic records during rollback.

For the next evaluation, freeze the eligible IDs and compare this ranking with age alone under the same review budget. Have an independent reviewer check file, test and duplicate status without seeing rank. Track accepted targets, verified outcomes, regressions and operator minutes per arm. Keep missing follow-up unknown. Require separate authorization for any automation.

## Find the next review in the seven-day cohort

Use **Where recent proposals stopped** before inspecting the independent backlog. The groups include attributed proposals still awaiting grounding or evidence without a linked goal. Refined parents are excluded. The same proposal may also appear in the all-dates backlog. Never sum these lists.

1. Inspect an existing refinement first. The standard refinement service excludes children from another automatic attempt.
2. For a first request for more evidence, check the prescreen and any required Commons review.
3. For a recorded grounding check, inspect the outcome and revalidate the file and test at the current commit. Even a negative or shadow observation counts as a recorded check.
4. For a question without a recorded check, trace the reply and learning before considering another request. A question alone can exclude the proposal from agenda selection.
5. Where no question was observed in the window, check agenda selection and file coverage. Earlier history can still exist.

Each group counts all matching proposals and exposes safe inspection IDs among its oldest eight. Missing counts also hide the diagnosis. The time window limits message observations. Proposal and goal states are current. None of these observations establish causation or grant authority to retry.

## Replay agenda selection offline

This experiment assumes the grounding agenda has a turn and reflection triage is off or shadow. An enforced installation needs a different eligibility snapshot. Do not feed a production decision from this output. No agent runs, proposal updates or production switches are required.

Use a clean trusted checkout at the intended revision, Node 22, workspace dependencies and an approved local copy of the database. Keep the database outside the checkout. The SQL returns untrusted text. Pipe it straight into the evaluator without displaying it or saving it to a log. The evaluator redacts known secret patterns before searching. This cannot guarantee complete secret detection. Use an isolated local host with no provider credentials.

```bash
set -eo pipefail
node --import tsx --test scripts/commons-agenda-replay.test.mjs
npm run test -w @djimitflo/server -- commons-grounding.test.ts commons-contribution-review.test.ts
sqlite3 -readonly -json "$SNAPSHOT" < scripts/commons-agenda-snapshot.sql |
  node --import tsx scripts/commons-agenda-replay.mjs --shadow
```

For an empty snapshot use an explicit JSON empty array after verifying the SQL succeeded. Empty stdin is a failed export. The evaluator rejects oversized input (64 proposals, 8192 characters per record, 512 KiB total), dirty package sources, non-regular tracked source entries and failed Git searches. Use the same checkout throughout. Discard a failed run. No persistent cache exists.

The replay searches each row once and then simulates the same ordered results under three policies. Each round visits up to ten rows and stops at the first hit. A hit exits the simulated queue. An unsuccessful round emits no question. Newest-first restarts at the head. Rotation continues after the last row inspected. One pass skips previous misses for the rest of this fixed snapshot. Ties use proposal ID for reproducibility. The live selector only orders by creation time.

A pair means at least one of the proposed paths has a mechanical relative reference from a tracked test according to the direct-test selector. It can include mocks or false positives. Aliases and indirect coverage may be missed. The question counter represents opportunities. It does not measure delivery, relevance, passing tests or verified work.

### Exploratory result and decision

On 22 December 2026 three runs with source revision `4f5e826d` returned the same ordered classes for 24 inputs. All three policies reached six unique records and three hits after three rounds. The longer simulation used 24 rounds.

| Policy | Unique proposals inspected | Simulated lookups | Opportunities with test reference |
| --- | ---: | ---: | ---: |
| Newest first | 19 | 203 | 9 |
| Rotate | 24 | 154 | 11 |
| One pass | 24 | 24 | 11 |

The measured search and classification phase took 4047, 4056 and 4188 ms. This excludes input transfer and test index preparation. Repeats measure consistency on one workload. The one-pass variant was introduced after observing repeated misses. Treat this as exploratory. There is no estimate of production savings.

Keep live selection unchanged. For the next prospective comparison, freeze admission rules, record arrivals and compare paired windows with independent grading of target and test relevance. A future negative cache must expire on changes to repository revision or working tree, proposal text, seed, eligibility, scope or retrieval policy. Never reuse errors as misses. Require a bounded retry for unchanged misses, no lost opportunities on replay and no decline in independently verified outcomes before considering activation. Rollback of this offline experiment is to stop running it.

## Observe repeated searches without changing the agenda

With the existing review mode set to `shadow`, each attempted proposal search in the normal grounding selector updates the process-local **Grounding searches** panel. This needs actual agenda traffic. It adds no candidate search, model call, scheduled task or database write. The selector still performs every lookup and stops at its first hit. The inactive review mode does not start observations.

The detector compares the repository root, proposal ID, title, description, evidence references and resolved seed via an in-memory digest. Its deliberately simple hypothesis is that suppressing matching misses for one hour is harmless. A file appearing under the same root during this interval is a counterexample. No checkout identity is assumed or reused. A later hit counts as recovered even if the repository changed. The first miss starts a fixed one-hour window. Repeats never renew it. Incomplete searches clear their own entry. An incomplete search can still return a candidate under the existing best-effort policy.

The API exposes only aggregate counts, start time and rounded elapsed milliseconds for repeated misses. The timer includes seed resolution and candidate search. No actual savings are claimed. Each database handle retains up to 256 recent misses, evicts oldest first and starts over on restart, clock rollback or 24 hours of inactivity. Separate processes are not combined. Missing data can mean the dashboard and worker use different processes. Treat evictions and incomplete searches as missing coverage.

Check the dashboard after an hour of real traffic in an approved shadow environment. Record the deployment revision and process start with each sample. Use differences within one session only. A recovered hit rules out unconditional suppression. Even zero recoveries cannot authorize skipping searches. Stop observation by disabling the review and restarting the server. No database cleanup is required.

## Compare evidence before choosing agents or skipping searches

The six-hour window follows the same observations as the original hour. It has its own fixed expiries and 256-entry limit. This includes the four-hour gap between scheduled rounds. Never sum the two windows. A later hit in either window is a reason to investigate suppression risk. Missing traffic or a restart is insufficient evidence.

Response links are grouped by responder, ordered by agent ID and capped at 50 displayed groups. Count distinct proposals only if a single learning message can be linked. Ambiguous proposals remain in the cohort totals. The person or agent responding may be different from the author of the learning and from the executor. These figures confer no fitness, promotion or selection authority. A repository warning in the detail view is a short list of name matches. Check actual ownership manually.

The offline replay reports `named_calls` as a subset of the existing mechanical pairs. It requires the proposal to name a TypeScript function exported by a candidate and a named relative import used in a Vitest callback. It accepts aliases and checks identifier binding. It misses wrappers, re-exports, classes, namespace imports and other test frameworks. Static code can be skipped or unreachable. Only an independently checked assertion and executed test can establish behavior.

### Claim overlap

Run only on a complete authorized database snapshot. The query aggregates all claims and does not apply per-user visibility filters.

```bash
node --import tsx --test scripts/commons-agenda-replay.test.mjs scripts/commons-claim-overlap.test.mjs
sqlite3 -readonly -json "$SNAPSHOT" < scripts/commons-claim-overlap.sql
```

No result or an error means unavailable. The SQL limits claims, references, edges and traversal rows. It follows only incoming `supports` edges up to six hops. A positive unresolved depth count indicates cycles or truncation. No traversable edges means the independence question remains open. `created_from` is a producer label and can cover many events. Shared labels never establish common causation. Shared refs are a review signal only.

On 22 December 2026 the read-only sample had 100 supported claims, all with references. Of these, 78 shared a reference with another claim, all within their respective proof origins. The proof writer deliberately records multiple claims per run. No support ancestry was observable from the supplied references. Never infer independent votes from those 78 records. No claims were merged or rewritten.

### Next evaluation

Keep the existing selector. Before another trial, freeze the target repository and require a reviewer to name the owner, relevant source and failing behavior for each eligible proposal. Compare the selected target with that evidence, record abstentions, and only then compare verification and retention per unit of work. The current snapshot is exploratory and must not serve as a holdout.
