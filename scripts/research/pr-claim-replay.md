# Replay a PR evidence lookup

Run `npx tsx scripts/research/pr-claim-replay.ts frozen.json` from the repository root after installing the workspace dependencies and building the shared and agent-catalog workspaces. The input is a JSON object with an ISO timestamp `as_of` and an array `cases`. Each case has a unique string key, a claim of `merger` or `retention`, and the saved PR outcome object in `view`. Use a database snapshot from the time of interest when reconstructing what an operator could actually have seen.

Example input:

    {"as_of":"2026-03-16T00:00:00Z","cases":[{"key":"example","claim":"retention","view":{"state":"merged","merged_at":"2026-03-01T00:00:00Z","settled_at":"2026-03-15T00:00:00Z","survived":false}}]}

The example produces a false verdict, based on the dated survival record. The merger question reports true for a dated merge, false for a recorded closed-unmerged settlement, and null for an open or unknown result. A later reopening or merge can change the answer. The retention question requires the native 14-day settlement and rejects settlements dated after the cutoff. The report reads the supplied snapshot, does no inference and emits no writes. Ground-truth labels in the input are ignored.
