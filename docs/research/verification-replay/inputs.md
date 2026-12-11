# Exact-input verification replay

The population consists of maker leases from proposals currently classified as infrastructure failures whose specialist panels were created in the seven days through the supplied UTC time. A completed execution task and an explicitly timed-out `test:changed` are required. The window selects the panels' creation dates. Subsequent state transitions can change the counts, so historical reproduction requires the same database snapshot.

Read-only measurement on the production database, 2026-12-11, panel window ending 13:42:33 UTC:

| Observation | Count |
|---|---:|
| Eligible maker leases | 12 |
| Full recorded base commit, matching SHA-256 of stored patch, explicit untruncated and unredacted capture, and declared check names | 12 |
| Distinct (base, stored patch digest, ordered declared check names) | 3 |
| Recorded worktree HEAD | 0 |
| Replay verified against the original checked tree | unknown |

A repeated tuple is a candidate for investigating duplicate work. Separate runs can have different goal data, generated files, dependencies, configuration and execution environments. The count cannot authorize a re-run, a cache hit or deduplication.

```sh
python3 scripts/verification-replay-inputs.py /path/to/readonly-copy.sqlite --as-of 2026-12-11T13:42:33Z
python3 -m unittest discover -s scripts -p 'test_verification_replay*.py'
```

## Boundary for a future retry

- The existing maker capture in `loop-persistence-service.ts` uses an unstaged tracked diff, strips surrounding whitespace, has a new-file limit and can emit placeholders. `maker-diff-capture.ts` hashes the captured, possibly transformed text. Its valid digest cannot recover omitted bytes.
- PR #1423 records the checked-out Git HEAD for lease provenance. Uncommitted maker files can change under the same HEAD. The oracle replay harness also permits a historical base selected by date. Neither mechanism alone establishes exact pre-check inputs.
- `WorktreeManager.applySourceWorkingTreeDiff` already uses binary tracked diffs against HEAD. The offline Git contract test exercises that primitive on an explicit already-tracked file in an isolated repository, with staged and subsequent unstaged changes, compares complete projected tree IDs, and leaves an untracked file behind. Its existing general-purpose wrapper also copies untracked files and is unsuitable for automatic immutable retention.
- Production needs a scheduler-owned, repository-scoped allowlist before maker execution, a retained tree object for that authorized projection before the first check, and check execution on that sealed projection. Check digest, arguments, dependency/runtime identity, ownership, cancellation and retention must also match before a retry. The later draft-publication checkpoint is created after verification. Persisting a seal retrospectively on the surviving mutable worktree cannot establish which bytes the historical check saw.
- A new checker can independently evaluate a reconstructed historical candidate, labelled as a fresh experiment. Keep historical outcomes and production decisions unchanged. This probe records no verdict and executes no repository code.
