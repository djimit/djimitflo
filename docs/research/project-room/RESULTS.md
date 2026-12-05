# PR-ABC-001: results

**Status: development smoke blocked before model execution.** The one-task live attempt on `d932cbdf3a82` produced three
evaluation errors. No task received a PASS or FAIL. The frozen holdout has not been opened.

| Set | Arm A | Arm B | Arm C |
| --- | --- | --- | --- |
| development (20) | 1 EVALUATION_ERROR, 19 NOT_RUN | 1 EVALUATION_ERROR, 19 NOT_RUN | 1 EVALUATION_ERROR, 19 NOT_RUN |
| holdout (10) | NOT_RUN | NOT_RUN | NOT_RUN |

The maker returned `LOOP_WORKER_EXECUTION_DENIED`. The two planner workflows stopped when the task execution policy
required approval. Their reported model usage was zero. Maker usage was unreported. The original runner created a new in-memory
database for each arm and closed it when the arm returned. An approval from those attempts cannot be resumed.
The attempt rows are in [dev-smoke-20261204.jsonl](dev-smoke-20261204.jsonl). Preserve them in the rows ledger if
the experiment resumes so the registered retry limit holds. There are no usable pairs.

Scripted adapters verify the workflow mechanics. The development preflight below verifies the hidden test in a
dependency-equipped checkout. A live maker reaching that check remains unverified.

## Deviations

2026-12-04 development preflight on task `d932cbdf3a82`, with no model sessions. The frozen command passed a
repository-relative test path to Vitest running inside the server workspace. Both the parent and the known solution
exited zero with no tests discovered. The runner now passes absolute paths and requires a report with executed
assertions for every hidden file. With dependencies installed, five assertions ran on the parent (one failed) and
the same five passed on the known solution. Parent-only fetches also accept a shallow source checkout. The frozen
task selection, arm order and outcome definitions are unchanged. This check contributes no task-arm observations.

On the registered development retry, the maker was refused because the local Codex version was 0.174.0 and
the admitted version was 0.146.0. Arm B was stopped before dispatch when the same discrepancy was found.
Its SQLite approval was still pending and no task was running. These two retry rows are in the ledger.
Arm C started its retry with an isolated Codex 0.146.0 installation and recorded that version before requesting
operator approval. Only completed attempts contribute an observation.

## Local operator review

For one development task, add `--approval-users /absolute/path/to/local/djimitflo.db` to the live runner. Use a
local account database controlled by the operator. Supply the existing rows ledger so the one-retry limit applies.
The runner reads current accounts through a query-only SQLite connection and uses a disposable signing key.
Run outside production with JWT_SECRET unset. Each arm keeps its own database under the private temporary run directory. Live runs lock the rows ledger before scheduling.
After an abrupt exit, reconcile the recorded attempt and verify its process has stopped before clearing the adjacent
`.running` file.

When execution requires approval, leave the runner running. From a second terminal run
`python3 docs/research/project-room/review-local.py --apply <printed-loopback-url>`.
The helper prompts for the local login with password echo disabled, displays the request, and asks for a decision.
Each request expires at its recorded deadline. The authenticated route dispatches the same task after approval.
A hard denial ends that arm. If the runner process stops, the local listener disappears and its evidence stays on disk.
