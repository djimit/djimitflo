# OLLAMA-017. Additional mutation detections

A test improvement measured in isolation may already be covered by another test.
Keep this diagnostic separate from fitness, acceptance, scheduling and merge decisions.

## Shadow observation

Leave `MUTATION_PORTFOLIO_MODE` unset or off to disable. Only literal `shadow`
adds a best-effort observation after mutation gap proposal creation. No backfill.
Read the proposal ID, revision and sibling count with

```sql
SELECT subject_id, created_at, decision, answers_json
FROM judgments WHERE judgment = 'mutation_portfolio'
ORDER BY created_at DESC LIMIT 20;
```

The revision is local Git HEAD at observation, not a worker receipt. Search only
committed top-level server test files for quoted relative service paths. A mock
or comment can match. Aliases, transitive imports and other paths can escape.
No match does not establish a gap. Git failures yield unknown, failed writes
leave no observation. The synchronous search uses a 500 ms timeout per Git
data command plus safe-git checks. Disable if it delays proposal creation.
Rollback by unsetting the mode and restarting normally. No schema change.

## Offline check

Use isolated checkouts differing only in the named test. Pin dependencies,
service, environment and Stryker settings. Run the existing service config with
MUTATE_FILE set to the service, MUTATE_REPORT to a unique private absolute path
and MUTATE_TEST first to the named test, then a glob adding unchanged companions
(e.g. `packages/server/src/__tests__/{commons-falsifier,commons-falsifier.exports}.test.ts`).
Run each scope before and after the edit. Keep reports private as they contain source.

```sh
node_modules/.bin/stryker run stryker.service.config.mjs
node scripts/mutation-focus.mjs packages/server/src/services/commons-falsifier.ts \
  base.json edited.json wider-base.json wider-edited.json
```

The four-input mode compares source, mutation identities, test contents and
selected runner settings. It cannot authenticate reports or verify environment
parity. Only Killed counts. Exclude uniformly ignored mutants and reject errors,
timeouts or inconsistent populations. Count wider gains and losses separately
since interactions can change results. This differs from the official gate.

## Local observations

| Service and candidate | Extra tests | Standalone gains | Already caught | Wider before and after | Added | Lost |
| --- | ---: | ---: | ---: | --- | ---: | ---: |
| merge-survival maker | 2 | 237 | 189 | 411 to 459 of 595 | 48 | 0 |
| merge-survival focused | 2 | 154 | 136 | 411 to 429 of 595 | 18 | 0 |
| commons-falsifier #1567 | 1 | 55 | 10 | 317 to 362 of 532 | 45 | 0 |
| Same plus commons-investigation (exploratory) | 2 | 55 | 10 | 317 to 362 of 532 | 45 | 0 |

Merge rows reuse OLLAMA-016 reports. Commons compares 9151afdd and a428ad0e
with StrykerJS 10.0.0. Six Commons runs took 763.508 summed process wall seconds
with overlap. The rows share baselines and represent just two services. These
are selected suites, not all tests. Do not extrapolate to defects, intelligence
or savings. Before considering a routing change, compare independent tasks on
verified retained outcomes and include the audit cost and all failed attempts.
