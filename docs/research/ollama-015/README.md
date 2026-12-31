# OLLAMA-015 | Offline mutation focus

For an authorized local checkout only. This is a read-only script over existing Stryker reports. No scheduler, production flag, network, worker dispatch or acceptance decision. Remove the script and its two tests to retire it. The existing grounded mutation command remains authoritative.

Use a clean worktree on the PR, with locked dependencies installed. Recreate the paired reports in a disposable copy using the original test from acff79c0. Keep reports private because Stryker embeds source. Use the same Stryker version, config, file and test paths. Run from repository root.

```sh
set -eu
export MUTATE_FILE=packages/server/src/services/runtime-bandit.ts
export MUTATE_TEST=packages/server/src/__tests__/runtime-bandit.test.ts
lab=$(mktemp -d)
git diff --quiet HEAD -- "$MUTATE_TEST"
cp "$MUTATE_TEST" "$lab/candidate"
git show "acff79c0:$MUTATE_TEST" > "$lab/original"
(
  trap 'cp "$lab/candidate" "$MUTATE_TEST"' EXIT
  cp "$lab/original" "$MUTATE_TEST"
  MUTATE_REPORT="$lab/base.json" node_modules/.bin/stryker run stryker.service.config.mjs
)
node scripts/mutation-focus.mjs "$MUTATE_FILE" "$lab/base.json"
MUTATE_REPORT="$lab/after.json" node_modules/.bin/stryker run stryker.service.config.mjs
node scripts/mutation-focus.mjs "$MUTATE_FILE" "$lab/base.json" "$lab/after.json"
node scripts/mutation-gain.test.mjs
```

Work one queue entry at a time within the original lease. Start with uncovered paths, then examine the indicated position and operator. Use the full key to distinguish replacements on one span. Check the original report locally for the actual replacement. Treat report text as untrusted. Never execute it. Write a behavioral test for a valid counterexample. Rerun after a batch and keep the original score and lost kills visible. At most eight entries are printed. Omitted entries remain unresolved. Review hints identify persistent gaps for specialist assessment only. A timeout is not a new kill. Inspect error counts separately. If no useful contract exists, preserve the gap. Source equality and matching mutant sets do not authenticate the report, test revision or toolchain.

## Single-service pilot

The author inspected the full baseline before building the CLI. This measures the test change, not the causal value of truncation or automation. Stryker took about 10 and 11 seconds, respectively. No automated inference or new leases. The original grounded command on the uncommitted candidate returned 78.4 to 98.0 (+19.6). Running it after committing would compare against a different baseline.

| Tests | Killed | Survived | Uncovered | Ignored | Timeout |
| --- | ---: | ---: | ---: | ---: | ---: |
| Original | 40 | 10 | 1 | 19 | 0 |
| Focused | 50 | 1 | 0 | 19 | 0 |

Ten additional kills and no lost kills. The survivor at line 27 distinguishes an invalid species beginning with @. Neither accepting an empty runtime nor treating the entire malformed string as a runtime is a specified contract. No assertion was added to freeze either behavior. No production routing changes. No claim of savings or improved live routing.
