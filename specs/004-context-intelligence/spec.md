---
status: draft
created: 2026-12-07
---

# Context intelligence and retrieval evidence

Feature branch `research/context-intelligence-001`. An operator evaluating a retrieval change needs to trace the source material, the input supplied to an executor and the independently verified outcome. These observations have different meanings and can be missing independently.

## Acceptance criteria

1. A repeated candidate inside one source contributes once to fusion. Distinct relevant documents are counted within the original top-k positions. Tied fusion scores preserve frozen input order and repeated query IDs cannot satisfy the sample threshold.
2. Offline code discovery identifies the repository revision, source line and object hash, reports omissions and states the limits of lexical candidate selection. Git replacement objects and working-tree edits cannot change the measured snapshot.
3. Task intake preserves the original context digest and text through ordinary metadata updates. A client cannot supply retrospective context evidence for a legacy task. A local integration test observes the executor input and checks its completed admission trace for the same task.
4. Production reporting distinguishes an HTTP intake snapshot, a maker assignment hash, recorded contextual blocks and an engine admission. Independent verification and causal benefit require additional evidence.
5. The registered comparison keeps authorization, model versions, budgets and verification fixed. Transfer to external providers, production activation and promotion require their existing approvals.

The [implementation plan](plan.md) records delivery status and dependencies. The [experiment protocol](../../docs/research/context-intelligence/PROTOCOL.md) defines arms, exclusions, stopping rules and quantitative acceptance criteria.
