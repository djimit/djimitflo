# Djimit MCP control, evidence and observability plan

Status: phases 1-2 implemented locally; production activation and external sidecar
verification remain separate gates.

## Problem

OpenCode usage shows repeated failures around delegated tasks, fetches, GitHub
operations and runtime/plugin state. DjimitFlo already owns goals, loops,
leases, approvals, evidence and MCP governance. Adding another scheduler,
memory store or swarm would create a second authority instead of reducing the
observed failure surface.

## Decision

Extend the existing `@djimitflo/mcp-server` with small, read-only workflow
facades. DjimitFlo remains the work-control authority. Engram, Qdrant and
GraphStore remain persistence or derived projections; they do not become
independent work-state authorities.

Every future mutating capability must preserve the existing approval, lease,
provenance and idempotency gates. No automatic merge, publish, deploy,
message-send or production database write is introduced by this plan.

## Phase 1 — operational readiness (implemented locally)

Both read-only facades register only when the MCP process starts with `MCP_OBSERVABILITY_MODE=shadow`. Unset, off and unknown values omit both. Pending goals match the daemon queue (created and decomposed).

`djimitflo_get_operational_readiness` aggregates existing database signals:

- active loops, pending goals, running workers and pending approvals;
- execution-evidence presence;
- recent error/critical loop events;
- stale prepared/running leases;
- stale running MCP sidecars;
- database identity, mode, data freshness and read-only status.

Missing tables or columns return `null` and an `unknown_signals` entry. They are
never silently represented as zero. The tool does not probe or mutate external
systems.

Validation:

- MCP package type-check passes;
- MCP registration test passes;
- mission-control regression tests pass.

## Phase 2 — evidence and runtime contracts

The read-only `djimitflo_get_trace_health` façade is implemented locally. It
joins existing MCP tool counters, token-usage data quality and trace-table
coverage while preserving `null` plus `unknown_signals` for missing schema or
unprovisioned trace stores.

Add or reconcile read-only tools around existing services, not new storage:

1. exact-head and CI receipt lookup;
2. artifact digest and deployment provenance lookup;
3. live identity verification;
4. MCP server/tool registry drift and trace correlation;
5. task retry, lease, cancellation and orphan-state summaries;
6. model/provider usage joined to task outcome and quality evidence.

Each response must include database/runtime provenance and distinguish
`unknown`, `stale`, `failed`, `healthy`, `deployed` and `live-verified`.

## MCP Permissions catalog and release verification

The December 5 production check found 57 tools in the deployed runtime and 56
in its catalog. Only `djimitflo_scan_repository` was missing. Across ten
servers, all 148 stored tools had a decision. The runtime accounted for 53
`allowed` and three `requires_approval` entries. The other servers accounted
for 48 and 44 respectively. No stored decision was `denied`.

These entries document operator intent. Execution handlers check role
permissions. For example, applying a catalog sync requires `manage:config`
and a repository scan requires both `create:task` and `execute:task`.

- [x] Reproduce the old sync changing a reviewed denial to `allowed`.
- [x] Preserve existing decisions, risks, reasons and policy references during
  runtime sync. Initialize missing entries and reconcile historical tool IDs.
- [x] Show missing tool names in the read-only preview and unknown sync time on
  the dashboard. Distinguish an empty filtered view from an empty catalog.
- [x] Verify the patch with 97 MCP tests, seven dashboard tests and CI on
  implementation commit `0aab46c6` in [PR 1409](https://github.com/djimit/djimitflo/pull/1409).
- [ ] Operator merges the reviewed head and deploys the resulting main artifact.
- [ ] On that artifact, run the [release catalog check](../release-validation.md#mcp-runtime-catalog).
  Record the before/after differences and the deployment identity. An operator
  with `manage:config` applies the reviewed runtime sync when needed.

## Swarm Mission Control proof checkout

The December 5 production inspection found the service working in `/app`.
Git could resolve the deployed commit in `/workspace/djimitflo`, the configured
loop checkout. Run Proof had persisted `/app` as its repository. Plan Capacity
uses worker leases and queue classes and has a separate execution path.

- [x] Reproduce the HTTP proof failure with a server working directory outside
  Git. Use the proof-specific checkout first, then the configured loop checkout.
  Verify real Git worktree creation at the expected source commit in isolation.
- [ ] After deployment, verify the release checkout inside the container using
  the [proof runbook](../proof-runbook.md#mission-control-checkout). For an
  operator-authorized real proof, record the run ID, source commit, maker and
  checker outcomes and deterministic checks. Worktree readiness alone does
  not establish a successful proof.

## Phase 3 — knowledge and skill evaluation

Use existing Engram, Qdrant, GraphStore and skill registries with additional
lineage rather than another database:

- source, hash, retrieval time and freshness;
- canonical versus derived status;
- conflict and duplicate candidates;
- projection freshness;
- skill version, content hash, task class, outcome and regression evidence.

Promotion remains a governed action and candidates remain candidates until an
independent gate is satisfied.

### General maker and task-specific skills

Use the existing maker for regression tests. Give it a versioned procedure when
a paired evaluation shows it helps. Retain the independent checker lease.
Reserve specialist councils for work that benefits from independent judgments
or parallel investigation. A skill supplies instructions within the maker's
current tool permissions. It cannot grant an approval.

This applies the modular skills described by [Anthropic](https://www.anthropic.com/research/equipping-agents-for-the-real-world-with-agent-skills)
to the architecture discussed in [Estari's article](https://medium.com/@UdaykiranEstari/anthropic-says-stop-building-ai-agents-heres-what-that-actually-means-54aa96e074e9).
Djimitflo's [PL-001 repair trial](../research/procedure-loop/PL-001_RESULT.md)
recorded 28 verified repairs without its procedure and 24 with it on 60 pairs.

- [x] Run a local regression-test pilot against two gym helper contracts. After
  correcting the whitespace contract, each arm verified 0/2 tasks. Keep the
  procedure experimental. The [six inference traces](../research/procedure-loop/regression-test-skill-smoke.json)
  include the original pair and both corrected runs.
- [ ] Before any larger trial, have an independent checker freeze unseen
  regression tasks, validate each reference and mutant with a witness, and
  exclude these pilot inputs and previously exposed evaluation tasks.
- [ ] Use the gym worker's existing `write_test`, procedure digest and production
  gates. Pair the same maker, model digest, base commit, token and time limits.
  Counterbalance order and isolate arm context. Count a success only if the
  submission stays in scope, passes the reference and required checks, and
  catches a hidden mutant. Keep unavailable checks unknown.
- [x] Record the [paired regression-test protocol](../research/procedure-loop/REGRESSION_SKILL_PROTOCOL.md)
  before collection. It fixes 50 distinct targets, the treatment digest, budgets,
  stop rule and paired decision threshold. A read-only count on 6 December found
  an upper bound of 41 targets. Wait for eligible new gaps before freezing the
  manifest or making a claim.
- [ ] After collection, publish the four paired outcome counts, regressions, time,
  tokens and cost per verified success. Nominate a candidate only if the
  registered criteria are met.

## Operator review of proof, context and task outcomes (6 December 2026)

The production snapshot on build `53c844c4` contained 63 tagged proof runs. Only three
had completed. Of 38 distilled rules linked to proof runs, 31 lacked both worker lease IDs.
Across seven days, 492 gym runs, 73 maintenance runs and 31 document runs had different
evidence contracts. ACE-001 (227 goals) and PL-001 (60 pairs) missed their registered
improvement criteria. These observations prioritize reliable attribution before more autonomy.

| Change | Acceptance evidence |
|---|---|
| Proof status and provenance | Read a blocked run through HTTP even when all fixture artifacts exist. Return stored status, actual completion time, last checkpoint, and a separate production verdict. Attach available maker, checker and capability IDs to proposed rules. Record nested success only after execution. |
| Context retrieval | Bound rendered excerpts, titles and provenance together. Skip an oversized block. Record disabled, unavailable, empty, budget-omitted and used external sources alongside the injected digest. |
| Proof lookup cost | Filter proof IDs and count in SQLite. A local synthetic 8,000-row count (four matches, 40 warm repetitions) took 2.47 ms median with JS filtering and 0.86 ms with SQLite filtering. The complete service read on the same mock proof with 8,000 unrelated runs and 8,000 leases took 98.2 ms before and 33.0 ms after (20 alternating samples per version, equal counts). Measure the HTTP route after release. |
| Task evidence | In Mission Control, link the run to its detail. Show maker and checker state, change size and deterministic checks for worker runs. Show recorded oracle outcome and diff reference for gym runs. Absent evidence stays unknown. |
| MCP comparison | Display the bundled handler's documented explicit role checks and their conditions beside each catalog decision. Unknown includes forwarded and external handlers. Catalog decisions remain advisory. |
| Skill comparison | On the existing default-off skill-evolution path require a mean gain of at least 0.25 score points, more improved than regressed pairs, a two-sided paired sign test p < 0.05, complete cases and the existing oracle checks. Persist the paired counts, effect, uncertainty test and runtime durations. Cost remains unknown without usage data. Re-evaluate historical candidates before activation. |

After operator merge and deployment, check a historical failed proof, inspect one new
independently verified memory candidate, and trace one maintenance task and one gym task
from Mission Control. Compare the candidate skill on independently frozen unseen tasks
before considering specialist routing. Establish the task-specific minimum worthwhile
gain and resource budget before collection. Retire a skill or council assignment if its
registered evaluation fails. No production trial was started by this change.

## Gates and risks

- Local tests do not prove the persistent OpenCode service has reloaded its
  current configuration.
- A local database snapshot does not prove fleet or production health.
- Usage and cost records are signals; they require data-quality checks before
  model-routing decisions.
- External MCP packages remain subject to pinning, review, provenance and
  removal strategy.
- Browser verification, if added later, must be allowlisted and read-mostly;
  it must not become an unrestricted code-execution path.

## Removal strategy

The readiness façade is additive and isolated in one MCP tool module. Remove it
by deleting the registration, module and tests; no migration or data rewrite is
required. Later facades must follow the same bounded-removal rule.
