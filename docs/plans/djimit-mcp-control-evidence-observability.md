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
