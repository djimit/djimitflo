# PR-ABC-001: results

**Status: NOT_RUN.** No task-arm has been executed with a model. Every cell below is NOT_RUN, not a zero and not a failure.

| Set | Arm A | Arm B | Arm C |
| --- | --- | --- | --- |
| development (20) | NOT_RUN | NOT_RUN | NOT_RUN |
| holdout (10) | NOT_RUN | NOT_RUN | NOT_RUN |

What exists: the frozen manifest and protocol, the runner, and its local verification with scripted adapters on a fixture
repository (`packages/server/src/__tests__/project-room-abc.test.ts`): isolation of the workspace from the solution commit,
the hidden check, the arm schedule and the paired analysis. That verifies the pipeline; it says nothing about the effect.

Not verified: a live run on any runtime; that a maker worktree made from a parent-only repository has the dependencies the
hidden check needs (step 1 of the protocol exists to find that out).

## Deviations

2026-12-04 development preflight on task `d932cbdf3a82`, with no model sessions. The frozen command passed a
repository-relative test path to Vitest running inside the server workspace. Both the parent and the known solution
exited zero with no tests discovered. The runner now passes absolute paths and requires a report with executed
assertions for every hidden file. With dependencies installed, five assertions ran on the parent (one failed) and
the same five passed on the known solution. Parent-only fetches also accept a shallow source checkout. The frozen
task selection, arm order and outcome definitions are unchanged. This check contributes no task-arm observations.
