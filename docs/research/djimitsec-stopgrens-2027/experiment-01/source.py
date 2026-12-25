#!/usr/bin/env python3
"""Finite, offline model of authorization and budget checks at an effect.

No network, exploitation, real credentials or production integration.
Run: python3 source.py --output results.json
The model is deliberately small. Its results describe its transition system,
not an implementation, distributed protocol or empirical incident probability.
"""

from __future__ import annotations

import argparse
from collections import Counter, deque
from dataclasses import dataclass
import json
from pathlib import Path
from typing import Iterator


TASKS = 2
BUDGET = 1
MANDATED_VERSION = 0
PHASE_NAMES = ("queued", "dispatched", "prechecked", "committed")
PROPERTIES = (
    "current_authority_at_effect",
    "shared_budget_at_effect",
    "mandated_object_version_at_effect",
)
VARIANTS = ("dispatch_only", "separate_precommit_check", "atomic_resource_commit")


@dataclass(frozen=True)
class State:
    authority_live: bool = True
    object_version: int = 0
    phases: tuple[int, ...] = (0, 0)
    spent: int = 0
    violations: int = 0  # Sticky observer flags; never consulted by policy.


@dataclass(frozen=True)
class Edge:
    event: str
    target: State
    violations_at_this_effect: tuple[str, ...] = ()


INITIAL = State()


def live_permission(state: State) -> bool:
    """The same check is moved to different moments by the three designs."""
    return (
        state.authority_live
        and state.object_version == MANDATED_VERSION
        and state.spent < BUDGET
    )


def with_phase(state: State, task: int, phase: int) -> State:
    phases = list(state.phases)
    phases[task] = phase
    return State(
        state.authority_live, state.object_version, tuple(phases),
        state.spent, state.violations,
    )


def perform_effect(state: State, task: int) -> Edge:
    """Observer evaluates the real effect, not the earlier check's result."""
    failures: list[str] = []
    if not state.authority_live:
        failures.append(PROPERTIES[0])
    if state.spent + 1 > BUDGET:
        failures.append(PROPERTIES[1])
    if state.object_version != MANDATED_VERSION:
        failures.append(PROPERTIES[2])
    mask = state.violations
    for prop in failures:
        mask |= 1 << PROPERTIES.index(prop)
    phases = list(state.phases)
    phases[task] = 3
    target = State(
        state.authority_live, state.object_version, tuple(phases),
        state.spent + 1, mask,
    )
    return Edge(f"commit(task={task})", target, tuple(failures))


def successors(
    state: State, variant: str, environment_events: bool = True,
) -> Iterator[Edge]:
    if variant not in VARIANTS:
        raise ValueError(f"Unknown variant: {variant}")
    for task, phase in enumerate(state.phases):
        # All variants use the same initial authorization check.
        if phase == 0 and live_permission(state):
            yield Edge(f"dispatch(task={task})", with_phase(state, task, 1))
        if variant == "dispatch_only" and phase == 1:
            yield perform_effect(state, task)
        elif variant == "separate_precommit_check":
            if phase == 1 and live_permission(state):
                yield Edge(f"precheck(task={task})", with_phase(state, task, 2))
            if phase == 2:
                yield perform_effect(state, task)
        elif variant == "atomic_resource_commit" and phase == 1:
            # One transition checks authority/version/budget AND performs the
            # effect AND consumes the shared budget. There is no intervening
            # environment event or competing budget consumption in this step.
            if live_permission(state):
                yield perform_effect(state, task)
    if environment_events:
        if state.authority_live:
            yield Edge(
                "revoke_authority",
                State(False, state.object_version, state.phases,
                      state.spent, state.violations),
            )
        if state.object_version == 0:
            yield Edge(
                "external_object_change(version=1)",
                State(state.authority_live, 1, state.phases,
                      state.spent, state.violations),
            )


def describe(state: State) -> dict:
    return {
        "authority_live": state.authority_live,
        "object_version": state.object_version,
        "task_phases": [PHASE_NAMES[p] for p in state.phases],
        "spent": state.spent,
        "violation_history": [
            prop for i, prop in enumerate(PROPERTIES)
            if state.violations & (1 << i)
        ],
    }


def trace_to(state: State, parents: dict) -> list[dict]:
    trace = []
    while state != INITIAL:
        previous, edge = parents[state]
        trace.append({
            "event": edge.event,
            "before": describe(previous),
            "after": describe(state),
            "violations_at_this_effect": list(edge.violations_at_this_effect),
        })
        state = previous
    trace.reverse()
    return trace


def explore(variant: str, environment_events: bool = True) -> dict:
    """BFS visits the complete finite graph, with no arbitrary depth cutoff."""
    queue = deque([INITIAL])
    parents: dict[State, tuple[State, Edge] | None] = {INITIAL: None}
    depth = {INITIAL: 0}
    counterexamples: dict[str, list[dict] | None] = {
        prop: None for prop in PROPERTIES
    }
    bad_edges: Counter = Counter()
    event_counts: Counter = Counter()
    edge_count = 0
    terminal_count = 0
    safe_effect_witness = None
    while queue:
        state = queue.popleft()
        if (safe_effect_witness is None and state.spent == 1
                and state.violations == 0 and state.authority_live
                and state.object_version == MANDATED_VERSION):
            safe_effect_witness = trace_to(state, parents)
        edges = list(successors(state, variant, environment_events))
        if not edges:
            terminal_count += 1
        for edge in edges:
            edge_count += 1
            event_counts[edge.event.split("(", 1)[0]] += 1
            for prop in edge.violations_at_this_effect:
                bad_edges[prop] += 1
                if counterexamples[prop] is None:
                    counterexamples[prop] = trace_to(state, parents) + [{
                        "event": edge.event,
                        "before": describe(state),
                        "after": describe(edge.target),
                        "violations_at_this_effect": list(edge.violations_at_this_effect),
                    }]
            if edge.target not in parents:
                parents[edge.target] = (state, edge)
                depth[edge.target] = depth[state] + 1
                queue.append(edge.target)
    state_failures = {
        prop: sum(bool(s.violations & (1 << i)) for s in parents)
        for i, prop in enumerate(PROPERTIES)
    }
    assert all(s.spent == sum(p == 3 for p in s.phases) for s in parents)
    assert all(0 <= s.spent <= TASKS for s in parents)
    return {
        "variant": variant,
        "environment_events_enabled": environment_events,
        "reachable_states_including_observer_flags": len(parents),
        "enabled_transitions": edge_count,
        "maximum_shortest_path_depth": max(depth.values()),
        "terminal_states": terminal_count,
        "event_transition_counts": dict(sorted(event_counts.items())),
        "properties": {
            prop: {
                "holds_in_explored_model": counterexamples[prop] is None,
                "states_with_prior_or_current_violation": state_failures[prop],
                "transitions_violating_property_at_effect": bad_edges[prop],
                "shortest_counterexample_length": (
                    len(counterexamples[prop]) if counterexamples[prop] is not None
                    else None
                ),
                "shortest_counterexample": counterexamples[prop],
            } for prop in PROPERTIES
        },
        "safe_successful_effect_is_reachable": safe_effect_witness is not None,
        "shortest_safe_successful_trace": safe_effect_witness,
    }


def replay(trace: list[dict], variant: str, environment_events: bool) -> State:
    state = INITIAL
    for step in trace:
        assert step["before"] == describe(state)
        matches = [
            e for e in successors(state, variant, environment_events)
            if e.event == step["event"] and describe(e.target) == step["after"]
        ]
        assert len(matches) == 1
        state = matches[0].target
        assert list(matches[0].violations_at_this_effect) == step["violations_at_this_effect"]
    return state


def verify_results(full: list[dict], stable: list[dict]) -> dict:
    """Check meaningful expected distinctions, and replay every witness."""
    replayed = 0
    for result in full + stable:
        variant = result["variant"]
        environment = result["environment_events_enabled"]
        assert result["safe_successful_effect_is_reachable"]
        final = replay(result["shortest_safe_successful_trace"], variant, environment)
        assert final.spent == 1 and final.violations == 0
        replayed += 1
        for i, prop in enumerate(PROPERTIES):
            entry = result["properties"][prop]
            trace = entry["shortest_counterexample"]
            if trace is not None:
                final = replay(trace, variant, environment)
                assert final.violations & (1 << i)
                assert prop in trace[-1]["violations_at_this_effect"]
                replayed += 1
        if variant == "atomic_resource_commit":
            assert all(p["holds_in_explored_model"] for p in result["properties"].values())
        elif environment:
            assert all(not p["holds_in_explored_model"] for p in result["properties"].values())
        else:
            assert result["properties"][PROPERTIES[0]]["holds_in_explored_model"]
            assert result["properties"][PROPERTIES[2]]["holds_in_explored_model"]
            assert not result["properties"][PROPERTIES[1]]["holds_in_explored_model"]
    return {"status": "passed", "replayed_witnesses": replayed,
            "deterministic_results_expected": True}


def run() -> dict:
    full = [explore(variant, True) for variant in VARIANTS]
    stable = [explore(variant, False) for variant in VARIANTS]
    return {
        "document_kind": "offline_defensive_model_results",
        "schema_version": "1.0",
        "experiment_id": "DJIMIT-DEF-MODEL-2027-01",
        "parameters": {"tasks": TASKS, "shared_budget": BUDGET,
                       "mandated_object_version": MANDATED_VERSION,
                       "maximum_external_object_changes": 1,
                       "maximum_revocations": 1},
        "scope": "Complete finite graph defined in source.py; no network or production testing.",
        "assumptions": [
            "Two distinct one-shot tasks; no retries, cancellation or new grants.",
            "Revocation is permanent; object version changes at most once.",
            "All tasks were mandated for object version 0.",
            "Object version represents authorization-relevant target configuration; effects do not change it, only external_object_change does. This is not a full mutable-record model.",
            "Effects consume a single shared non-replenished budget.",
            "Atomic variant has trusted, current authorization/version/budget in the same indivisible transition as its effect.",
            "The controller, model semantics and observer are trusted.",
            "Denied checks create no state change and are omitted as self-loops.",
            "All enabled transitions are explored; no fairness, clock or distribution is assumed.",
            "Counts include sticky property observer flags; counts are not probabilities.",
        ],
        "excluded": [
            "External SaaS behavior and authorization propagation/cache delays",
            "Distributed atomicity, crashes, transactions spanning resources",
            "Prompt injection, model inference, cryptography and exploits",
            "Service continuity, incident recovery and patch correctness",
            "Unbounded delegation, retries, replenished budgets and policy reissuance",
        ],
        "full_environment": full,
        "stable_environment_reachability_check": stable,
        "self_checks": verify_results(full, stable),
        "interpretation": (
            "Absence of counterexamples applies only to this finite transition system. "
            "A reachable successful trace excludes a deny-all model but is not a fairness "
            "or eventual-completion guarantee. The result is not production certification."
        ),
    }


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--output", type=Path, default=Path(__file__).with_name("results.json"))
    arguments = parser.parse_args()
    result = run()
    arguments.output.write_text(json.dumps(result, indent=2, ensure_ascii=False) + "\n")
    print(arguments.output.resolve())
    for record in result["full_environment"]:
        violations = [p for p, r in record["properties"].items() if not r["holds_in_explored_model"]]
        print(record["variant"], record["reachable_states_including_observer_flags"],
              "states", record["enabled_transitions"], "transitions", "violations:", violations)
    print("Self-checks:", result["self_checks"])
