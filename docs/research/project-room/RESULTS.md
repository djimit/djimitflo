# PR-ABC-001: results

**Status: development smoke blocked before model execution.** The one-task live attempt on `d932cbdf3a82` produced three
evaluation errors. No task received a PASS or FAIL. The frozen holdout has not been opened.

| Set | Arm A | Arm B | Arm C |
| --- | --- | --- | --- |
| development (20) | 1 EVALUATION_ERROR, 19 NOT_RUN | 1 EVALUATION_ERROR, 19 NOT_RUN | 1 EVALUATION_ERROR, 19 NOT_RUN |
| holdout (10) | NOT_RUN | NOT_RUN | NOT_RUN |

The maker returned `LOOP_WORKER_EXECUTION_DENIED`. The two planner workflows stopped when the task execution policy
required approval. Their reported model usage was zero. Maker usage was unreported. The runner creates a new in-memory
database for each arm and closes it when the arm returns. An approval from those attempts cannot be resumed.
The first-attempt rows are in [dev-smoke-20261204.jsonl](dev-smoke-20261204.jsonl). Preserve them in the rows ledger if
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
