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

## Capturing a future controlled task

Use only a locally authorized scratch checkout with trusted Git administration whose **entire pinned base** and individually selected source files have been approved for this experiment. Keep the output in a user-private directory outside all participating Git checkouts. The capsule constructs its own Git index. It records a projection of the declared source files on the pinned base. The first check and its retry must both run in independently restored projections. Historical checks on an arbitrary dirty worktree cannot be certified retroactively.

```sh
python3 scripts/verification-replay-tree.py capture \
  --approved-checkout /private/scratch/public-fixture --base FULL_HEAD_SHA \
  --path src/example.ts --output /private/evidence/candidate.json
python3 scripts/verification-replay-tree.py restore \
  --approved-checkout /private/scratch/public-fixture \
  --artifact /private/evidence/candidate.json --expect-sha256 PINNED_MANIFEST_SHA256 \
  --output /private/evidence/independent-attempt-01
```

Record the capture's `manifest_sha256` in the independent task receipt before verification. Supply that same digest on every restore. Both operations require fresh output paths. Capture reads only caller-declared, already-tracked regular source files, with no symlink traversal. It supports up to 64 paths, 1 MiB per file and 4 MiB total on POSIX SHA-1 Git repositories. Obvious sensitive paths and key formats are refused. Explicit source classification remains required. The private JSON contains source bytes and belongs outside version control.

Restore reuses the authorized repository's base objects, validates the manifest, scope and projected tree, and creates a fresh checkout with its own local object store. The worktree shows the selected changes relative to the original base for changed-test discovery. Base history is shallow. External dependency mounts, ignored build products and other untracked files are excluded. A link escaping the private output directory, an absolute link or a link into Git metadata refuses restoration. The output reports unavailable links inside the capsule. If a check needs such a dependency, classify it as unavailable. Restoring a tree authenticates tracked inputs; a production retry also needs independently pinned dependencies, tooling, acceptance contract and authorization. No builds or model calls run from this CLI.

Capture and restore receipts identify the tree basis with `projected_tree_basis=raw_source_bytes`. The Git tree object overlays the selected working-file bytes and modes onto the base tree. Git applies repository attributes when staging. For example, with `*.ts text eol=lf`, changing only LF to CRLF can yield an empty staged diff while the raw tree ID changes. A verifier that needs to check each declared file should use the pinned manifest's source paths. An empty Git diff alone cannot establish that the declared bytes are unchanged. Existing format-1 manifests use this same raw-byte convention.

### Public Djimitflo checkout smoke

On 2026-12-11 a fresh depth-one checkout of the public Djimitflo repository at `53c844c48fd508433a1377e86e2c41c03c098e80` received a controlled comment edit to `packages/server/src/services/procedure-selector.ts`. After capture, the original source was changed again. Two independent fresh restores matched the original captured source bytes and a separately computed Git tree `35785537e7844f90a64b3693407bf0a530b828a3`. Both excluded an untracked fixture, preserved the diff against the base, and reported one unavailable neighbouring-repository symlink. No project code or verification workload was run. This demonstrates repeatability of materialization on this public tree; task correctness and historical fidelity remain unevaluated.
